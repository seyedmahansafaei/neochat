package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
)

// Group calls, voice chats and live streams run through a small media server inside the binary
// (an SFU): every participant sends their microphone, camera and screen once to the server, which
// forwards them to everyone else. Nothing is decoded or stored on the server.
//
// Three kinds of room share one engine:
//   - "call":  a group video call, everyone may talk and show their camera or screen;
//   - "voice": a voice chat; in a group everyone may talk unless an admin mutes new people, in a
//     channel only admins and the people they let in talk, listeners raise their hand;
//   - "live":  a live stream, only admins publish, everyone else watches and comments.
//
// A live story is a "live" room that belongs to a person instead of a chat; the people who can see
// that person's stories can watch.

// GroupCall is one room.
type GroupCall struct {
	ID        string
	ChatID    int64 // 0 for a live story
	Owner     int64 // the person live, for a live story
	Mode      string
	Title     string
	StartedBy int64
	StartedAt int64
	logID     int64

	mu        sync.Mutex
	peers     map[int64]*gcPeer
	tracks    map[string]*gcTrack // "uid-source"
	speakers  map[int64]bool      // allowed to talk in voice/live rooms
	kicked    map[int64]bool
	admitted  map[int64]bool // guests let in from a call link
	knocks    map[int64]int64
	joinMuted bool
	link      string
	recording bool
	isChannel bool
	peak      int
	emptyT    *time.Timer
	ended     bool
}

type gcPeer struct {
	uid      int64
	name     string
	avatar   string
	client   *Client
	pc       *webrtc.PeerConnection
	admin    bool
	muted    bool
	video    bool
	screen   bool
	hand     int64
	joinedAt int64
	senders  map[string]*webrtc.RTPSender

	nmu         sync.Mutex
	negotiating bool
	again       bool
	remoteSet   bool
	pending     []webrtc.ICECandidateInit
	awayT       *time.Timer
}

type gcTrack struct {
	key    string
	uid    int64
	source string // mic | cam | screen
	local  *webrtc.TrackLocalStaticRTP
	remote *webrtc.TrackRemote
	pub    *webrtc.PeerConnection
}

// GroupCalls holds the rooms that are on.
type GroupCalls struct {
	s      *Server
	mu     sync.Mutex
	byID   map[string]*GroupCall
	byChat map[int64]*GroupCall
	byUser map[int64]*GroupCall // live stories
	byLink map[string]*GroupCall

	apiMu sync.Mutex
	api   *webrtc.API
	port  int
}

func newGroupCalls(s *Server) *GroupCalls {
	return &GroupCalls{s: s, byID: map[string]*GroupCall{}, byChat: map[int64]*GroupCall{},
		byUser: map[int64]*GroupCall{}, byLink: map[string]*GroupCall{}}
}

// sfuPort is the one UDP port all group-call media uses: the top of the call relay's port range,
// which the installer already opened in the firewall (the relay itself stops one port lower).
func (s *Server) sfuPort() int {
	if _, maxPort, ok := relayPortRange(s.opts.RelayPorts); ok {
		return int(maxPort)
	}
	return s.cfg().TurnPort + 1
}

func (g *GroupCalls) webrtcAPI() (*webrtc.API, error) {
	g.apiMu.Lock()
	defer g.apiMu.Unlock()
	if g.api != nil {
		return g.api, nil
	}
	s := g.s
	// The firewall-friendly port first; if the system refuses it (taken, or reserved as on some
	// Windows machines), the port after the call relay's, then any free port (fine on a LAN).
	var conn *net.UDPConn
	var err error
	for _, port := range []int{s.sfuPort(), s.cfg().TurnPort + 1, 0} {
		if conn, err = net.ListenUDP("udp4", &net.UDPAddr{Port: port}); err == nil {
			break
		}
		log.Printf("group calls: listen udp %d: %v", port, err)
	}
	if err != nil {
		return nil, err
	}
	port := conn.LocalAddr().(*net.UDPAddr).Port
	{
		ip := s.cfg().TurnPublicIP
		if ip == "" {
			ip = s.opts.PublicIP
		}
		if ip == "" {
			ip = detectLocalIP()
		}
		se := webrtc.SettingEngine{}
		se.SetICEUDPMux(webrtc.NewICEUDPMux(nil, conn))
		se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
		if parsed := net.ParseIP(ip); parsed != nil {
			se.SetNAT1To1IPs([]string{ip}, webrtc.ICECandidateTypeHost)
		}
		m := &webrtc.MediaEngine{}
		if err := m.RegisterDefaultCodecs(); err != nil {
			conn.Close()
			return nil, err
		}
		reg := &interceptor.Registry{}
		if err := webrtc.RegisterDefaultInterceptors(m, reg); err != nil {
			conn.Close()
			return nil, err
		}
		g.api = webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(reg), webrtc.WithSettingEngine(se))
		g.port = port
		log.Printf("group calls: media on udp %d, address %s", port, ip)
	}
	return g.api, nil
}

// ---------------------------------------------------------------------------- who may do what

// access tells whether uid may join the room of a chat (or a person's live story), and whether
// they run it.
func (g *GroupCalls) access(chatID, owner, uid int64, gc *GroupCall) (ok, admin bool) {
	s := g.s
	if owner > 0 {
		if owner == uid {
			return true, true
		}
		if s.blocked(owner, uid) || s.blocked(uid, owner) {
			return false, false
		}
		for _, id := range s.directPartners(owner) {
			if id == uid {
				return true, false
			}
		}
		return false, false
	}
	typ, role, err := s.member(chatID, uid)
	if err != nil || typ == "direct" {
		if gc != nil {
			gc.mu.Lock()
			defer gc.mu.Unlock()
			return gc.admitted[uid], false
		}
		return false, false
	}
	return true, role == "owner" || (role == "admin" && s.can(chatID, uid, "calls"))
}

// canTalk: may this person's microphone reach the others?
func (gc *GroupCall) canTalk(p *gcPeer) bool {
	switch gc.Mode {
	case "call":
		return true
	case "voice":
		if p.admin || gc.speakers[p.uid] {
			return true
		}
		return gc.ChatID > 0 && !gc.joinMuted && !gc.isChannel
	}
	return p.admin || gc.speakers[p.uid]
}

// canShow: may this person's camera and screen reach the others?
func (gc *GroupCall) canShow(p *gcPeer) bool {
	if gc.Mode == "call" {
		return true
	}
	return p.admin || gc.speakers[p.uid]
}

// ---------------------------------------------------------------------------- websocket

func (g *GroupCalls) handle(c *Client, env wsEnvelope) {
	var d struct {
		ID        string          `json:"id"`
		ChatID    int64           `json:"chatId"`
		Owner     int64           `json:"owner"`
		Mode      string          `json:"mode"`
		Link      string          `json:"link"`
		SDP       json.RawMessage `json:"sdp"`
		Candidate json.RawMessage `json:"candidate"`
		Muted     *bool           `json:"muted"`
		Video     *bool           `json:"video"`
		Screen    *bool           `json:"screen"`
		Hand      *bool           `json:"hand"`
		Action    string          `json:"action"`
		User      int64           `json:"user"`
		Text      string          `json:"text"`
		Emoji     string          `json:"emoji"`
		On        bool            `json:"on"`
	}
	if json.Unmarshal(env.D, &d) != nil {
		return
	}
	switch env.T {
	case "gc_join":
		g.join(c, d.ChatID, d.Owner, d.Mode, d.Link)
	case "gc_leave":
		if gc := g.get(d.ID); gc != nil {
			g.leave(gc, c.userID, c)
		}
	case "gc_signal":
		g.signal(c, d.ID, d.SDP, d.Candidate)
	case "gc_state":
		g.state(c, d.ID, d.Muted, d.Video, d.Screen, d.Hand)
	case "gc_admin":
		g.adminAction(c, d.ID, d.Action, d.User, d.On)
	case "gc_comment", "gc_react":
		g.chatter(c, d.ID, env.T, d.Text, d.Emoji)
	case "gc_knock":
		g.knock(c, d.Link)
	}
}

func (g *GroupCalls) get(id string) *GroupCall {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.byID[id]
}

func (g *GroupCalls) fail(c *Client, reason string) {
	c.push(encodeEvent("gc_failed", map[string]string{"reason": reason}))
}

// join puts the device in the room, starting it when the chat has none and the person may.
func (g *GroupCalls) join(c *Client, chatID, owner int64, mode, link string) {
	s := g.s
	st := s.cfg()
	if !st.CallsEnabled || !st.GroupCallsEnabled {
		g.fail(c, "disabled")
		return
	}
	g.mu.Lock()
	var gc *GroupCall
	if link != "" {
		gc = g.byLink[link]
		if gc == nil {
			g.mu.Unlock()
			g.fail(c, "ended")
			return
		}
		chatID, owner = gc.ChatID, gc.Owner
	} else if owner > 0 {
		gc = g.byUser[owner]
	} else {
		gc = g.byChat[chatID]
	}
	g.mu.Unlock()
	ok, admin := g.access(chatID, owner, c.userID, gc)
	if !ok {
		g.fail(c, "forbidden")
		return
	}
	if gc != nil {
		gc.mu.Lock()
		kicked := gc.kicked[c.userID]
		gc.mu.Unlock()
		if kicked {
			g.fail(c, "forbidden")
			return
		}
	}
	api, err := g.webrtcAPI()
	if err != nil {
		g.fail(c, "unavailable")
		return
	}
	if gc == nil {
		if !admin {
			g.fail(c, "not_started")
			return
		}
		if gc, err = g.start(c.userID, chatID, owner, mode); err != nil {
			g.fail(c, err.Error())
			return
		}
	}
	gc.mu.Lock()
	if len(gc.peers) >= st.GroupCallMax && gc.peers[c.userID] == nil {
		gc.mu.Unlock()
		g.fail(c, "full")
		return
	}
	old := gc.peers[c.userID]
	gc.mu.Unlock()
	if old != nil {
		g.dropPeer(gc, old, false)
	}
	u, err := s.userByID(c.userID)
	if err != nil {
		g.fail(c, "invalid")
		return
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		g.fail(c, "unavailable")
		return
	}
	p := &gcPeer{uid: u.ID, name: u.DisplayName, avatar: u.Avatar, client: c, pc: pc, admin: admin,
		muted: true, joinedAt: nowMs(), senders: map[string]*webrtc.RTPSender{}}
	// mids 0, 1 and 2: what this device sends (microphone, camera, screen).
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo, webrtc.RTPCodecTypeVideo} {
		if _, err := pc.AddTransceiverFromKind(kind, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			pc.Close()
			g.fail(c, "unavailable")
			return
		}
	}
	pc.OnICECandidate(func(cand *webrtc.ICECandidate) {
		if cand == nil {
			return
		}
		j := cand.ToJSON()
		p.client.push(encodeEvent("gc_signal", map[string]any{"id": gc.ID, "candidate": j}))
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed {
			g.leave(gc, p.uid, p.client)
		}
	})
	pc.OnTrack(func(remote *webrtc.TrackRemote, recv *webrtc.RTPReceiver) {
		g.publish(gc, p, remote, recv)
	})

	gc.mu.Lock()
	if gc.ended {
		gc.mu.Unlock()
		pc.Close()
		g.fail(c, "ended")
		return
	}
	gc.peers[p.uid] = p
	delete(gc.knocks, p.uid)
	if gc.emptyT != nil {
		gc.emptyT.Stop()
		gc.emptyT = nil
	}
	if len(gc.peers) > gc.peak {
		gc.peak = len(gc.peers)
	}
	// Everything already being sent reaches the newcomer.
	for _, t := range gc.tracks {
		if t.uid != p.uid {
			if sender, err := pc.AddTrack(t.local); err == nil {
				p.senders[t.key] = sender
				go g.readRTCP(t, sender)
			}
		}
	}
	gc.mu.Unlock()
	c.push(encodeEvent("gc_joined", g.info(gc, p.uid)))
	g.negotiate(gc, p)
	g.broadcastState(gc)
	g.announce(gc)
	go func() {
		time.Sleep(1500 * time.Millisecond)
		g.keyframes(gc)
	}()
}

// start opens a room in a chat (or a live story) and says so in the chat.
func (g *GroupCalls) start(uid, chatID, owner int64, mode string) (*GroupCall, error) {
	s := g.s
	var title string
	isChannel := false
	if owner > 0 {
		mode = "live"
		u, err := s.userByID(owner)
		if err != nil {
			return nil, errors.New("invalid")
		}
		title = u.DisplayName
	} else {
		var typ string
		if s.db.QueryRow(`SELECT type, title FROM chats WHERE id=?`, chatID).Scan(&typ, &title) != nil {
			return nil, errors.New("invalid")
		}
		isChannel = typ == "channel"
		switch mode {
		case "call", "voice", "live":
		default:
			mode = "voice"
		}
		if !s.cfg().VideoCallsEnabled && mode != "voice" {
			return nil, errors.New("disabled")
		}
	}
	gc := &GroupCall{ID: randomHex(8), ChatID: chatID, Owner: owner, Mode: mode, Title: title, StartedBy: uid,
		StartedAt: nowMs(), peers: map[int64]*gcPeer{}, tracks: map[string]*gcTrack{}, speakers: map[int64]bool{},
		kicked: map[int64]bool{}, admitted: map[int64]bool{}, knocks: map[int64]int64{}, isChannel: isChannel}
	g.mu.Lock()
	if owner > 0 {
		if g.byUser[owner] != nil {
			g.mu.Unlock()
			return g.byUser[owner], nil
		}
		g.byUser[owner] = gc
	} else {
		if g.byChat[chatID] != nil {
			g.mu.Unlock()
			return g.byChat[chatID], nil
		}
		g.byChat[chatID] = gc
	}
	g.byID[gc.ID] = gc
	g.mu.Unlock()
	if res, err := s.db.Exec(`INSERT INTO group_calls(chat_id, owner_id, mode, started_by, started_at) VALUES(?,?,?,?,?)`,
		chatID, owner, mode, uid, gc.StartedAt); err == nil {
		gc.logID, _ = res.LastInsertId()
	}
	if chatID > 0 {
		s.systemMessage(chatID, uid, "gcall_start:"+mode)
	} else {
		s.notifyStories(owner, "contacts")
	}
	return gc, nil
}

// publish forwards what a device sends to everyone else in the room.
func (g *GroupCalls) publish(gc *GroupCall, p *gcPeer, remote *webrtc.TrackRemote, recv *webrtc.RTPReceiver) {
	source := ""
	for _, t := range p.pc.GetTransceivers() {
		if t.Receiver() == recv {
			switch t.Mid() {
			case "0":
				source = "mic"
			case "1":
				source = "cam"
			case "2":
				source = "screen"
			}
		}
	}
	if source == "" {
		return
	}
	key := fmt.Sprintf("%d-%s", p.uid, source)
	local, err := webrtc.NewTrackLocalStaticRTP(remote.Codec().RTPCodecCapability, key, "u"+key)
	if err != nil {
		return
	}
	t := &gcTrack{key: key, uid: p.uid, source: source, local: local, remote: remote, pub: p.pc}
	gc.mu.Lock()
	if gc.ended || gc.peers[p.uid] != p {
		gc.mu.Unlock()
		return
	}
	gc.tracks[key] = t
	var targets []*gcPeer
	for _, o := range gc.peers {
		if o.uid != p.uid {
			if sender, err := o.pc.AddTrack(local); err == nil {
				o.senders[key] = sender
				targets = append(targets, o)
				go g.readRTCP(t, sender)
			}
		}
	}
	gc.mu.Unlock()
	for _, o := range targets {
		g.negotiate(gc, o)
	}
	buf := make([]byte, 1500)
	for {
		n, _, err := remote.Read(buf)
		if err != nil {
			break
		}
		gc.mu.Lock()
		allowed := !p.muted || source != "mic"
		if source == "mic" {
			allowed = allowed && gc.canTalk(p)
		} else {
			allowed = gc.canShow(p)
		}
		gc.mu.Unlock()
		if !allowed {
			continue
		}
		if _, err := local.Write(buf[:n]); err != nil && !errors.Is(err, io.ErrClosedPipe) {
			break
		}
	}
	g.unpublish(gc, key, t)
}

func (g *GroupCalls) unpublish(gc *GroupCall, key string, t *gcTrack) {
	gc.mu.Lock()
	if gc.tracks[key] != t {
		gc.mu.Unlock()
		return
	}
	delete(gc.tracks, key)
	var targets []*gcPeer
	for _, o := range gc.peers {
		if sender := o.senders[key]; sender != nil {
			o.pc.RemoveTrack(sender)
			delete(o.senders, key)
			targets = append(targets, o)
		}
	}
	gc.mu.Unlock()
	for _, o := range targets {
		g.negotiate(gc, o)
	}
}

// readRTCP passes a viewer's request for a fresh picture back to the camera it watches.
func (g *GroupCalls) readRTCP(t *gcTrack, sender *webrtc.RTPSender) {
	for {
		pkts, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}
		for _, pk := range pkts {
			switch pk.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				t.pub.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: uint32(t.remote.SSRC())}})
			}
		}
	}
}

// keyframes asks every camera and screen for a full picture (after someone joins).
func (g *GroupCalls) keyframes(gc *GroupCall) {
	gc.mu.Lock()
	var list []*gcTrack
	for _, t := range gc.tracks {
		if t.source != "mic" {
			list = append(list, t)
		}
	}
	gc.mu.Unlock()
	for _, t := range list {
		t.pub.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: uint32(t.remote.SSRC())}})
	}
}

// negotiate sends the device a new offer; one at a time, a change during one makes another.
func (g *GroupCalls) negotiate(gc *GroupCall, p *gcPeer) {
	p.nmu.Lock()
	if p.negotiating {
		p.again = true
		p.nmu.Unlock()
		return
	}
	p.negotiating = true
	p.nmu.Unlock()
	offer, err := p.pc.CreateOffer(nil)
	if err == nil {
		err = p.pc.SetLocalDescription(offer)
	}
	if err != nil {
		p.nmu.Lock()
		p.negotiating = false
		p.nmu.Unlock()
		return
	}
	p.client.push(encodeEvent("gc_signal", map[string]any{"id": gc.ID, "sdp": p.pc.LocalDescription()}))
}

func (g *GroupCalls) signal(c *Client, id string, sdp, cand json.RawMessage) {
	gc := g.get(id)
	if gc == nil {
		return
	}
	gc.mu.Lock()
	p := gc.peers[c.userID]
	gc.mu.Unlock()
	if p == nil || p.client != c {
		return
	}
	if len(sdp) > 0 && string(sdp) != "null" {
		var desc webrtc.SessionDescription
		if json.Unmarshal(sdp, &desc) != nil || desc.Type != webrtc.SDPTypeAnswer {
			return
		}
		if err := p.pc.SetRemoteDescription(desc); err != nil {
			log.Printf("group call: answer: %v", err)
		}
		p.nmu.Lock()
		p.remoteSet = true
		pending := p.pending
		p.pending = nil
		again := p.again
		p.again = false
		p.negotiating = false
		p.nmu.Unlock()
		for _, c := range pending {
			p.pc.AddICECandidate(c)
		}
		if again {
			g.negotiate(gc, p)
		}
		return
	}
	if len(cand) > 0 && string(cand) != "null" {
		var ci webrtc.ICECandidateInit
		if json.Unmarshal(cand, &ci) != nil {
			return
		}
		p.nmu.Lock()
		if !p.remoteSet {
			p.pending = append(p.pending, ci)
			p.nmu.Unlock()
			return
		}
		p.nmu.Unlock()
		p.pc.AddICECandidate(ci)
	}
}

func (g *GroupCalls) state(c *Client, id string, muted, video, screen, hand *bool) {
	gc := g.get(id)
	if gc == nil {
		return
	}
	gc.mu.Lock()
	p := gc.peers[c.userID]
	if p == nil {
		gc.mu.Unlock()
		return
	}
	if muted != nil {
		p.muted = *muted
	}
	if video != nil {
		p.video = *video && gc.canShow(p)
	}
	if screen != nil {
		p.screen = *screen && gc.canShow(p)
	}
	if hand != nil {
		if *hand {
			if p.hand == 0 {
				p.hand = nowMs()
			}
		} else {
			p.hand = 0
		}
	}
	gc.mu.Unlock()
	g.broadcastState(gc)
}

func (g *GroupCalls) adminAction(c *Client, id, action string, target int64, on bool) {
	gc := g.get(id)
	if gc == nil {
		return
	}
	gc.mu.Lock()
	me := gc.peers[c.userID]
	isAdmin := me != nil && me.admin
	gc.mu.Unlock()
	if !isAdmin {
		if gc.ChatID > 0 {
			_, admin := g.access(gc.ChatID, 0, c.userID, gc)
			isAdmin = admin
		}
		if !isAdmin {
			return
		}
	}
	gc.mu.Lock()
	t := gc.peers[target]
	switch action {
	case "speak": // let them talk (and show a camera) in a voice chat or live stream
		if on {
			gc.speakers[target] = true
		} else {
			delete(gc.speakers, target)
		}
		if t != nil {
			t.hand = 0
			if !on {
				t.muted = true
			}
		}
	case "mute":
		if t != nil {
			t.muted = true
			t.client.push(encodeEvent("gc_muted", map[string]string{"id": gc.ID}))
		}
	case "kick":
		if t != nil && !t.admin {
			gc.kicked[target] = true
			gc.mu.Unlock()
			t.client.push(encodeEvent("gc_ended", map[string]string{"id": gc.ID, "reason": "removed"}))
			g.dropPeer(gc, t, true)
			g.broadcastState(gc)
			g.announce(gc)
			return
		}
	case "admit":
		if _, ok := gc.knocks[target]; ok {
			gc.admitted[target] = true
			delete(gc.knocks, target)
			g.s.hub.sendTo(target, "gc_admitted", map[string]any{"id": gc.ID, "link": gc.link})
		}
	case "deny":
		if _, ok := gc.knocks[target]; ok {
			delete(gc.knocks, target)
			g.s.hub.sendTo(target, "gc_denied", map[string]any{"id": gc.ID})
		}
	case "joinMuted":
		gc.joinMuted = on
	case "record":
		gc.recording = on
	case "link":
		if gc.link == "" {
			gc.link = randomHex(6)
			g.mu.Lock()
			g.byLink[gc.link] = gc
			g.mu.Unlock()
		}
	case "end":
		gc.mu.Unlock()
		g.end(gc, "ended")
		return
	}
	gc.mu.Unlock()
	g.broadcastState(gc)
}

// knock: someone opened the call link and asks the admins to let them in.
func (g *GroupCalls) knock(c *Client, link string) {
	g.mu.Lock()
	gc := g.byLink[link]
	g.mu.Unlock()
	if gc == nil {
		g.fail(c, "ended")
		return
	}
	if ok, _ := g.access(gc.ChatID, gc.Owner, c.userID, gc); ok {
		c.push(encodeEvent("gc_admitted", map[string]any{"id": gc.ID, "link": link}))
		return
	}
	if !g.s.limiter.allow("gcknock:"+itoa(c.userID), 10, 10*time.Minute) {
		g.fail(c, "rate_limited")
		return
	}
	gc.mu.Lock()
	if gc.kicked[c.userID] {
		gc.mu.Unlock()
		g.fail(c, "forbidden")
		return
	}
	gc.knocks[c.userID] = nowMs()
	gc.mu.Unlock()
	c.push(encodeEvent("gc_waiting", map[string]any{"id": gc.ID, "title": gc.Title, "mode": gc.Mode}))
	g.broadcastState(gc)
}

// chatter: comments and floating reactions during a voice chat or a live stream (not stored).
func (g *GroupCalls) chatter(c *Client, id, kind, text, emoji string) {
	gc := g.get(id)
	if gc == nil || !g.s.limiter.allow("gcchat:"+itoa(c.userID), 40, time.Minute) {
		return
	}
	gc.mu.Lock()
	p := gc.peers[c.userID]
	var ids []int64
	for uid := range gc.peers {
		ids = append(ids, uid)
	}
	gc.mu.Unlock()
	if p == nil {
		return
	}
	data := map[string]any{"id": gc.ID, "user": p.uid, "name": p.name, "at": nowMs()}
	if kind == "gc_comment" {
		text = trimLen(strings.TrimSpace(text), 300)
		if text == "" {
			return
		}
		data["text"] = text
	} else {
		if emoji == "" || len(emoji) > 32 {
			return
		}
		data["emoji"] = emoji
	}
	g.s.hub.sendToMany(ids, kind, data)
}

// leave takes someone out (their own leave, or their connection failed for good).
func (g *GroupCalls) leave(gc *GroupCall, uid int64, c *Client) {
	gc.mu.Lock()
	p := gc.peers[uid]
	gc.mu.Unlock()
	if p == nil || (c != nil && p.client != c) {
		return
	}
	g.dropPeer(gc, p, true)
	g.broadcastState(gc)
	g.announce(gc)
}

func (g *GroupCalls) dropPeer(gc *GroupCall, p *gcPeer, emptyCheck bool) {
	gc.mu.Lock()
	if gc.peers[p.uid] == p {
		delete(gc.peers, p.uid)
	}
	if p.awayT != nil {
		p.awayT.Stop()
	}
	empty := len(gc.peers) == 0
	// A live story ends with its owner.
	ownerLeft := gc.Owner > 0 && p.uid == gc.Owner
	if empty && emptyCheck && !ownerLeft && !gc.ended {
		gc.emptyT = time.AfterFunc(2*time.Minute, func() {
			gc.mu.Lock()
			still := len(gc.peers) == 0
			gc.mu.Unlock()
			if still {
				g.end(gc, "empty")
			}
		})
	}
	gc.mu.Unlock()
	p.pc.Close()
	if ownerLeft {
		g.end(gc, "ended")
	}
}

// end closes the room for everyone and writes how long it lasted in the chat.
func (g *GroupCalls) end(gc *GroupCall, reason string) {
	gc.mu.Lock()
	if gc.ended {
		gc.mu.Unlock()
		return
	}
	gc.ended = true
	peers := make([]*gcPeer, 0, len(gc.peers))
	for _, p := range gc.peers {
		peers = append(peers, p)
	}
	gc.peers = map[int64]*gcPeer{}
	if gc.emptyT != nil {
		gc.emptyT.Stop()
	}
	gc.mu.Unlock()
	g.mu.Lock()
	delete(g.byID, gc.ID)
	if gc.Owner > 0 {
		if g.byUser[gc.Owner] == gc {
			delete(g.byUser, gc.Owner)
		}
	} else if g.byChat[gc.ChatID] == gc {
		delete(g.byChat, gc.ChatID)
	}
	if gc.link != "" {
		delete(g.byLink, gc.link)
	}
	g.mu.Unlock()
	for _, p := range peers {
		p.client.push(encodeEvent("gc_ended", map[string]string{"id": gc.ID, "reason": reason}))
		p.pc.Close()
	}
	secs := (nowMs() - gc.StartedAt) / 1000
	g.s.db.Exec(`UPDATE group_calls SET ended_at=?, peak=? WHERE id=?`, nowMs(), gc.peak, gc.logID)
	if gc.ChatID > 0 {
		g.s.systemMessage(gc.ChatID, gc.StartedBy, fmt.Sprintf("gcall_end:%s:%d", gc.Mode, secs))
	} else {
		g.s.notifyStories(gc.Owner, "contacts")
	}
	g.announce(gc)
}

// clientGone: a dropped socket keeps its place for a short while (the page may be reloading).
func (g *GroupCalls) clientGone(c *Client) {
	g.mu.Lock()
	calls := make([]*GroupCall, 0, len(g.byID))
	for _, gc := range g.byID {
		calls = append(calls, gc)
	}
	g.mu.Unlock()
	for _, gc := range calls {
		gc.mu.Lock()
		p := gc.peers[c.userID]
		if p != nil && p.client == c {
			p.awayT = time.AfterFunc(20*time.Second, func() { g.leave(gc, p.uid, c) })
		}
		gc.mu.Unlock()
	}
}

// ---------------------------------------------------------------------------- state

type gcPart struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	Avatar  string `json:"avatar"`
	Admin   bool   `json:"admin,omitempty"`
	Muted   bool   `json:"muted"`
	Video   bool   `json:"video,omitempty"`
	Screen  bool   `json:"screen,omitempty"`
	Hand    int64  `json:"hand,omitempty"`
	CanTalk bool   `json:"canTalk"`
	Joined  int64  `json:"joined"`
}

// info is the room as one participant sees it (admins also see who knocks).
func (g *GroupCalls) info(gc *GroupCall, viewer int64) map[string]any {
	gc.mu.Lock()
	defer gc.mu.Unlock()
	parts := make([]gcPart, 0, len(gc.peers))
	isAdmin := false
	for _, p := range gc.peers {
		if p.uid == viewer {
			isAdmin = p.admin
		}
		parts = append(parts, gcPart{ID: p.uid, Name: p.name, Avatar: p.avatar, Admin: p.admin, Muted: p.muted || !gc.canTalk(p),
			Video: p.video, Screen: p.screen, Hand: p.hand, CanTalk: gc.canTalk(p), Joined: p.joinedAt})
	}
	sort.Slice(parts, func(i, j int) bool {
		if parts[i].Admin != parts[j].Admin {
			return parts[i].Admin
		}
		return parts[i].Joined < parts[j].Joined
	})
	out := map[string]any{"id": gc.ID, "chatId": gc.ChatID, "owner": gc.Owner, "mode": gc.Mode, "title": gc.Title,
		"startedAt": gc.StartedAt, "participants": parts, "admin": isAdmin, "recording": gc.recording,
		"joinMuted": gc.joinMuted, "channel": gc.isChannel}
	if isAdmin {
		out["link"] = gc.link
		knocks := []map[string]any{}
		for uid, at := range gc.knocks {
			if u, err := g.s.userByID(uid); err == nil {
				knocks = append(knocks, map[string]any{"id": uid, "name": u.DisplayName, "avatar": u.Avatar, "at": at})
			}
		}
		out["knocks"] = knocks
	}
	return out
}

func (g *GroupCalls) broadcastState(gc *GroupCall) {
	gc.mu.Lock()
	ids := make([]int64, 0, len(gc.peers))
	for uid := range gc.peers {
		ids = append(ids, uid)
	}
	gc.mu.Unlock()
	for _, uid := range ids {
		g.s.hub.sendTo(uid, "gc_update", g.info(gc, uid))
	}
}

// summary is what a chat shows above its messages: a room is on, with so many people.
func (gc *GroupCall) summary() map[string]any {
	gc.mu.Lock()
	defer gc.mu.Unlock()
	faces := []map[string]any{}
	for _, p := range gc.peers {
		if len(faces) < 3 {
			faces = append(faces, map[string]any{"id": p.uid, "name": p.name, "avatar": p.avatar})
		}
	}
	return map[string]any{"id": gc.ID, "chatId": gc.ChatID, "owner": gc.Owner, "mode": gc.Mode, "title": gc.Title,
		"count": len(gc.peers), "startedAt": gc.StartedAt, "faces": faces, "ended": gc.ended}
}

// announce tells the chat's members (or the person's story viewers) that the room changed.
func (g *GroupCalls) announce(gc *GroupCall) {
	var ids []int64
	if gc.ChatID > 0 {
		ids, _ = g.s.memberIDs(gc.ChatID)
	} else {
		ids = append(g.s.directPartners(gc.Owner), gc.Owner)
	}
	g.s.hub.sendToMany(ids, "gc_active", gc.summary())
}

// handleGroupCalls lists the rooms on in my chats and the live stories I can watch.
func (s *Server) handleGroupCalls(w http.ResponseWriter, r *http.Request, u *User) error {
	g := s.gcalls
	g.mu.Lock()
	list := make([]*GroupCall, 0, len(g.byID))
	for _, gc := range g.byID {
		list = append(list, gc)
	}
	g.mu.Unlock()
	out := []map[string]any{}
	for _, gc := range list {
		if ok, _ := g.access(gc.ChatID, gc.Owner, u.ID, nil); ok {
			out = append(out, gc.summary())
		}
	}
	writeJSON(w, 200, out)
	return nil
}

// handleGroupCallLink tells what a call link opens, before asking to be let in.
func (s *Server) handleGroupCallLink(w http.ResponseWriter, r *http.Request, u *User) error {
	g := s.gcalls
	g.mu.Lock()
	gc := g.byLink[r.PathValue("code")]
	g.mu.Unlock()
	if gc == nil {
		return errf(404, "not_found", "this call has ended")
	}
	ok, _ := g.access(gc.ChatID, gc.Owner, u.ID, gc)
	sum := gc.summary()
	sum["member"] = ok
	writeJSON(w, 200, sum)
	return nil
}

func (g *GroupCalls) activeCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.byID)
}
