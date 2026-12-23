package main

import (
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// testPeer plays a browser in a group call: a pion PeerConnection driven by the server's events.
type testPeer struct {
	t      *testing.T
	s      *Server
	c      *Client
	pc     *webrtc.PeerConnection
	callID atomic.Value // string; set and read on different goroutines
	tracks chan string
	events chan map[string]any
}

func newTestPeer(t *testing.T, s *Server, uid int64, publish bool) *testPeer {
	c := &Client{hub: s.hub, userID: uid, session: uid, send: make(chan []byte, 512)}
	s.hub.add(c)
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	tp := &testPeer{t: t, s: s, c: c, pc: pc, tracks: make(chan string, 8), events: make(chan map[string]any, 64)}
	pc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		tp.tracks <- tr.StreamID()
		buf := make([]byte, 1500)
		for {
			if _, _, err := tr.Read(buf); err != nil {
				return
			}
		}
	})
	pc.OnICECandidate(func(cand *webrtc.ICECandidate) {
		if id := tp.callID.Load(); cand != nil && id != nil {
			tp.send("gc_signal", map[string]any{"id": id, "candidate": cand.ToJSON()})
		}
	})
	var mic *webrtc.TrackLocalStaticSample
	if publish {
		mic, _ = webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus}, "mic", "me")
		go func() {
			for i := 0; i < 1500; i++ {
				mic.WriteSample(media.Sample{Data: []byte{0xf8, 0xff, 0xfe}, Duration: 20 * time.Millisecond})
				time.Sleep(20 * time.Millisecond)
			}
		}()
	}
	go func() {
		first := true
		for raw := range c.send {
			var env struct {
				T string          `json:"t"`
				D json.RawMessage `json:"d"`
			}
			json.Unmarshal(raw, &env)
			switch env.T {
			case "gc_signal":
				var d struct {
					ID        string                     `json:"id"`
					SDP       *webrtc.SessionDescription `json:"sdp"`
					Candidate *webrtc.ICECandidateInit   `json:"candidate"`
				}
				json.Unmarshal(env.D, &d)
				tp.callID.Store(d.ID)
				if d.Candidate != nil {
					pc.AddICECandidate(*d.Candidate)
					continue
				}
				if d.SDP == nil {
					continue
				}
				if err := pc.SetRemoteDescription(*d.SDP); err != nil {
					t.Logf("offer: %v", err)
					continue
				}
				if first && mic != nil {
					pc.AddTrack(mic)
				}
				first = false
				ans, err := pc.CreateAnswer(nil)
				if err != nil {
					t.Logf("answer: %v", err)
					continue
				}
				pc.SetLocalDescription(ans)
				tp.send("gc_signal", map[string]any{"id": d.ID, "sdp": pc.LocalDescription()})
			default:
				var d map[string]any
				json.Unmarshal(env.D, &d)
				d["_t"] = env.T
				select {
				case tp.events <- d:
				default:
				}
			}
		}
	}()
	return tp
}

func (tp *testPeer) send(t string, d any) {
	b, _ := json.Marshal(d)
	tp.s.gcalls.handle(tp.c, wsEnvelope{T: t, D: b})
}

func (tp *testPeer) waitEvent(name string) map[string]any {
	tp.t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case e := <-tp.events:
			if e["_t"] == name {
				return e
			}
		case <-deadline:
			tp.t.Fatalf("no %s", name)
		}
	}
}

func TestGroupCallForwardsMediaAndRules(t *testing.T) {
	s, gid := newGroupServer(t)
	s.opts.RelayPorts = "52100-52110"

	// A member cannot start a room; the owner can.
	m := newTestPeer(t, s, 3, false)
	m.send("gc_join", map[string]any{"chatId": gid, "mode": "voice"})
	if e := m.waitEvent("gc_failed"); e["reason"] != "not_started" {
		t.Fatalf("member started a call: %v", e)
	}

	a := newTestPeer(t, s, 1, true)
	a.send("gc_join", map[string]any{"chatId": gid, "mode": "call"})
	j := a.waitEvent("gc_joined")
	if j["mode"] != "call" || j["admin"] != true {
		t.Fatalf("joined: %v", j)
	}
	a.send("gc_state", map[string]any{"id": j["id"], "muted": false})

	b := newTestPeer(t, s, 2, false)
	b.send("gc_join", map[string]any{"chatId": gid})
	b.waitEvent("gc_joined")
	select {
	case id := <-b.tracks:
		if id != "u1-mic" {
			t.Fatalf("stream %s", id)
		}
	case <-time.After(12 * time.Second):
		t.Fatal("the owner's microphone never reached the member")
	}

	// The chat says the call started; the list of rooms shows it.
	var started int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND text='gcall_start:call'`, gid).Scan(&started)
	if started != 1 {
		t.Fatal("no start notice")
	}
	_, list := callList(t, s, s.handleGroupCalls, 2, nil)
	if len(list) != 1 || list[0]["count"].(float64) != 2 {
		t.Fatalf("active: %v", list)
	}

	// A call link: an outsider knocks, the admin lets them in.
	a.send("gc_admin", map[string]any{"id": j["id"], "action": "link"})
	u := a.waitEvent("gc_update")
	for u["link"] == nil || u["link"] == "" {
		u = a.waitEvent("gc_update")
	}
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('guest','Guest','x',0)`)
	var guestID int64
	s.db.QueryRow(`SELECT id FROM users WHERE username='guest'`).Scan(&guestID)
	g := newTestPeer(t, s, guestID, false)
	g.send("gc_join", map[string]any{"link": u["link"]})
	g.send("gc_knock", map[string]any{"link": u["link"]})
	g.waitEvent("gc_waiting")
	a.send("gc_admin", map[string]any{"id": j["id"], "action": "admit", "user": guestID})
	g.waitEvent("gc_admitted")
	g.send("gc_join", map[string]any{"link": u["link"]})
	g.waitEvent("gc_joined")

	// Ending it closes it for everyone and writes how long it lasted.
	a.send("gc_admin", map[string]any{"id": j["id"], "action": "end"})
	b.waitEvent("gc_ended")
	var ended int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND text LIKE 'gcall_end:call:%'`, gid).Scan(&ended)
	if ended != 1 || s.gcalls.activeCount() != 0 {
		t.Fatal("call not ended")
	}
	a.pc.Close()
	b.pc.Close()
	g.pc.Close()
}

func TestMeeting(t *testing.T) {
	s, _ := newGroupServer(t)
	s.opts.RelayPorts = "52120-52130"

	// The host starts a meeting with a waiting room and invites person 2.
	b := newTestPeer(t, s, 2, false)
	a := newTestPeer(t, s, 1, true)
	a.send("gc_join", map[string]any{"mode": "meeting", "title": "Weekly", "users": []int64{2}, "lobby": true})
	j := a.waitEvent("gc_joined")
	if j["meeting"] != true || j["admin"] != true || j["title"] != "Weekly" || j["link"] == "" {
		t.Fatalf("joined: %v", j)
	}
	link := j["link"].(string)

	// Person 2's app rings, and they get in without knocking.
	inv := b.waitEvent("gc_invite")
	if inv["link"] != link || inv["title"] != "Weekly" {
		t.Fatalf("invite: %v", inv)
	}
	b.send("gc_join", map[string]any{"link": link})
	if e := b.waitEvent("gc_joined"); e["meeting"] != true || e["admin"] == true {
		t.Fatalf("invited join: %v", e)
	}

	// The meeting is listed for its own people only.
	if _, list := callList(t, s, s.handleGroupCalls, 2, nil); len(list) != 1 || list[0]["meeting"] != true {
		t.Fatalf("invited list: %v", list)
	}
	if _, list := callList(t, s, s.handleGroupCalls, 3, nil); len(list) != 0 {
		t.Fatalf("stranger sees the meeting: %v", list)
	}

	// Someone else with the link waits for the host while the waiting room is on.
	c := newTestPeer(t, s, 3, false)
	c.send("gc_join", map[string]any{"link": link})
	if e := c.waitEvent("gc_failed"); e["reason"] != "forbidden" {
		t.Fatalf("stranger walked in: %v", e)
	}
	c.send("gc_knock", map[string]any{"link": link})
	c.waitEvent("gc_waiting")
	a.send("gc_admin", map[string]any{"id": j["id"], "action": "admit", "user": 3})
	c.waitEvent("gc_admitted")
	c.send("gc_join", map[string]any{"link": link})
	c.waitEvent("gc_joined")

	// A device that shows nobody's picture is sent none; sound is not affected.
	b.send("gc_view", map[string]any{"id": j["id"], "users": []int64{}})
	gc := s.gcalls.get(j["id"].(string))
	gc.mu.Lock()
	p := gc.peers[2]
	shows := p.wants(1)
	gc.mu.Unlock()
	if shows {
		t.Fatal("view ignored")
	}

	// Without the host, the meeting goes on; ending it closes it for everyone.
	a.send("gc_admin", map[string]any{"id": j["id"], "action": "end"})
	b.waitEvent("gc_ended")
	if s.gcalls.activeCount() != 0 {
		t.Fatal("meeting not ended")
	}
	a.pc.Close()
	b.pc.Close()
	c.pc.Close()
}

// Three people in a room: everyone hears everyone, and nothing already being sent lands on a
// newcomer's own slots (mids 0-3), which browsers keep for sending only.
func TestGroupCallThreeWay(t *testing.T) {
	s, gid := newGroupServer(t)
	s.opts.RelayPorts = "52140-52150"

	want := func(tp *testPeer, ids ...string) {
		t.Helper()
		got := map[string]bool{}
		deadline := time.After(12 * time.Second)
		for {
			done := true
			for _, id := range ids {
				done = done && got[id]
			}
			if done {
				return
			}
			select {
			case id := <-tp.tracks:
				got[id] = true
			case <-deadline:
				t.Fatalf("got %v, want %v", got, ids)
			}
		}
	}

	a := newTestPeer(t, s, 1, true)
	a.send("gc_join", map[string]any{"chatId": gid, "mode": "call"})
	id := a.waitEvent("gc_joined")["id"]
	a.send("gc_state", map[string]any{"id": id, "muted": false})

	b := newTestPeer(t, s, 2, true)
	b.send("gc_join", map[string]any{"chatId": gid})
	b.waitEvent("gc_joined")
	b.send("gc_state", map[string]any{"id": id, "muted": false})
	want(b, "u1-mic")
	want(a, "u2-mic")

	c := newTestPeer(t, s, 3, true)
	c.send("gc_join", map[string]any{"chatId": gid})
	c.waitEvent("gc_joined")
	c.send("gc_state", map[string]any{"id": id, "muted": false})
	want(c, "u1-mic", "u2-mic")
	want(a, "u3-mic")
	want(b, "u3-mic")

	gc := s.gcalls.get(id.(string))
	gc.mu.Lock()
	for uid, p := range gc.peers {
		for key, sender := range p.senders {
			for _, tr := range p.pc.GetTransceivers() {
				if tr.Sender() == sender && (tr.Mid() == "0" || tr.Mid() == "1" || tr.Mid() == "2" || tr.Mid() == "3") {
					t.Errorf("%s reaches %d on its own slot %s", key, uid, tr.Mid())
				}
			}
		}
	}
	gc.mu.Unlock()
	a.pc.Close()
	b.pc.Close()
	c.pc.Close()
}

// A socket that drops for a moment keeps its place: the same device takes it over again, and a new
// connection of the same person replaces the old one without ending the room or losing their turn.
func TestGroupCallResume(t *testing.T) {
	s, gid := newGroupServer(t)
	s.opts.RelayPorts = "52100-52110"
	a := newTestPeer(t, s, 1, true)
	a.send("gc_join", map[string]any{"chatId": gid, "mode": "call"})
	id := a.waitEvent("gc_joined")["id"].(string)
	gc := s.gcalls.get(id)
	peer := func() *gcPeer {
		gc.mu.Lock()
		defer gc.mu.Unlock()
		return gc.peers[1]
	}
	old := peer()

	client := func(session int64) (*testPeer, *Client) {
		c := &Client{hub: s.hub, userID: 1, session: session, send: make(chan []byte, 512)}
		s.hub.add(c)
		tp := &testPeer{t: t, s: s, c: c, events: make(chan map[string]any, 64)}
		go func() {
			for raw := range c.send {
				var env struct {
					T string         `json:"t"`
					D map[string]any `json:"d"`
				}
				json.Unmarshal(raw, &env)
				if env.D != nil {
					env.D["_t"] = env.T
					tp.events <- env.D
				}
			}
		}()
		return tp, c
	}

	s.gcalls.clientGone(a.c)
	back, c2 := client(1)
	back.send("gc_resume", map[string]any{"id": id})
	back.waitEvent("gc_update")
	if p := peer(); p != old || p.client.Load() != c2 || p.awayT != nil {
		t.Fatal("the device did not get its place back")
	}
	back.send("gc_state", map[string]any{"id": id, "muted": false})
	if back.waitEvent("gc_update"); peer().muted {
		t.Fatal("state from the new socket was ignored")
	}

	// Another device of the same person asks to resume: told that the call is elsewhere.
	other, _ := client(77)
	other.send("gc_resume", map[string]any{"id": id})
	if e := other.waitEvent("gc_ended"); e["reason"] != "elsewhere" {
		t.Fatalf("resume from another device: %v", e)
	}

	// A new connection after the network changed: same room, same place in line.
	back.send("gc_join", map[string]any{"id": id})
	back.waitEvent("gc_joined")
	if p := peer(); p == old || p.joinedAt != old.joinedAt {
		t.Fatal("rejoining did not replace the connection")
	}
	s.gcalls.remove(gc, old) // the old connection reports its failure late
	if peer() == nil {
		t.Fatal("the old connection's end removed the new one")
	}

	s.gcalls.end(gc, "ended")
	back.send("gc_resume", map[string]any{"id": id})
	back.waitEvent("gc_ended")
	back.send("gc_join", map[string]any{"id": id})
	if e := back.waitEvent("gc_failed"); e["reason"] != "ended" {
		t.Fatalf("an ended room was started again: %v", e)
	}
}
