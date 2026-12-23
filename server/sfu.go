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
	"sync/atomic"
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
//
// A meeting (video conference) is a "call" room that belongs to no chat: its host starts it from the
// Calls tab, invites people (their phones ring) and shares its link. Anyone on this server with the
// link joins, or knocks first when the host turned on the waiting room.
//
// Big rooms: every device tells the server whose camera it is showing right now (the page of the
// grid on screen), and only those pictures are sent to it. Sound always reaches everyone, and only
// from people who are not muted.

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
	videoOK   bool           // cameras allowed in a voice chat (the server allows video calls)
	meeting   bool           // a video conference that belongs to no chat
	lobby     bool           // meeting: people with the link knock first
	invited   map[int64]bool // meeting: who the host invited (they join without knocking)
	peak      int
	emptyT    *time.Timer
	ended     bool
}

type gcPeer struct {
	uid      int64
	name     string
	avatar   string
	client   atomic.Pointer[Client] // replaced when the device's socket comes back (see resume)
	pc       *webrtc.PeerConnection
	admin    bool
	muted    bool
	video    bool
	screen   bool
	hand     int64
	joinedAt int64
	senders  map[string]*webrtc.RTPSender
	// view: whose camera and screen this device shows; nil (an older app) means everyone's.
	view map[int64]bool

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
	source string                      // mic | cam | screen
	local  *webrtc.TrackLocalStaticRTP // the microphone: one copy for everyone
	// outs: a camera or screen gets one copy per viewer, so it is sent only to those showing it.
	outs   map[int64]*webrtc.TrackLocalStaticRTP
	remote *webrtc.TrackRemote
	pub    *webrtc.PeerConnection
}

// wants: does this device show that person's picture right now?
func (p *gcPeer) wants(uid int64) bool {
	return p.view == nil || p.view[uid]
}

// subscribe sends a track to one more device. Call with gc.mu held.
func (g *GroupCalls) subscribe(t *gcTrack, o *gcPeer) bool {
	local := t.local
	if t.source != "mic" {
		l, err := webrtc.NewTrackLocalStaticRTP(t.remote.Codec().RTPCodecCapability, t.key, "u"+t.key)
		if err != nil {
			return false
		}
		local = l
	}
	// Always a new send-only slot: AddTrack would reuse one of the device's own three slots (mids
	// 0-2, still unanswered right after it joins), and the device keeps those for sending, so the
	// people already in the room were never heard or seen by whoever joined after them.
	tr, err := o.pc.AddTransceiverFromTrack(local, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
	if err != nil {
		return false
	}
	sender := tr.Sender()
	if t.source != "mic" {
		t.outs[o.uid] = local
	}
	o.senders[t.key] = sender
	go g.readRTCP(t, sender)
	return true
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
	// Tenants share the main site's media port: the ICE mux tells calls apart by their credentials.
	if s.isTenant() {
		api, err := s.parent.gcalls.webrtcAPI()
		if err != nil {
			return nil, err
		}
		g.api = api
		s.parent.gcalls.apiMu.Lock()
		g.port = s.parent.gcalls.port
		s.parent.gcalls.apiMu.Unlock()
		return api, nil
	}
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
	if gc != nil && gc.meeting {
		gc.mu.Lock()
		defer gc.mu.Unlock()
		if uid == gc.StartedBy {
			return true, true
		}
		if s.blocked(gc.StartedBy, uid) {
			return false, false
		}
		return gc.invited[uid] || gc.admitted[uid] || !gc.lobby, false
	}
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
	// In a voice chat (or a Space) whoever may talk may also show a camera or screen, when the
	// server allows video.
	if gc.Mode == "voice" {
		return gc.videoOK && gc.canTalk(p)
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
		Title     string          `json:"title"`
		Users     []int64         `json:"users"`
		Lobby     bool            `json:"lobby"`
		// Space: a voice chat where only the host, admins and those they let talk speak; everyone
		// else listens and raises a hand to ask.
		Space bool `json:"space"`
	}
	if json.Unmarshal(env.D, &d) != nil {
		return
	}
	switch env.T {
	case "gc_join":
		if d.Mode == "meeting" && d.Link == "" && d.ChatID == 0 && d.Owner == 0 {
			g.startMeeting(c, d.Title, d.Users, d.Lobby)
			return
		}
		if d.ID != "" {
			// Coming back to a room: one that ended meanwhile is not started again.
			gc := g.get(d.ID)
			if gc == nil {
				g.fail(c, "ended")
				return
			}
			gc.mu.Lock()
			d.ChatID, d.Owner, d.Link = gc.ChatID, gc.Owner, gc.link
			gc.mu.Unlock()
		}
		g.join(c, d.ChatID, d.Owner, d.Mode, d.Link, d.Space)
	case "gc_resume":
		g.resume(c, d.ID)
	case "gc_view":
		g.setView(c, d.ID, d.Users)
	case "gc_leave":
		if gc := g.get(d.ID); gc != nil {
			g.leave(gc, c.userID, c)
		}
	case "gc_signal":
		g.signal(c, d.ID, d.SDP, d.Candidate)
	case "gc_state":
		g.state(c, d.ID, d.Muted, d.Video, d.Screen, d.Hand)
	case "gc_admin":
		g.adminAction(c, d.ID, d.Action, d.User, d.On, d.Users)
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
func (g *GroupCalls) join(c *Client, chatID, owner int64, mode, link string, space bool) {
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
		if gc, err = g.start(c.userID, chatID, owner, mode, space); err != nil {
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
		// Their other device leaves the room; it must not try to come back and push this one out.
		if oc := old.client.Load(); oc != c && oc.session != c.session {
			oc.push(encodeEvent("gc_ended", map[string]string{"id": gc.ID, "reason": "elsewhere"}))
		}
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
	p := &gcPeer{uid: u.ID, name: u.DisplayName, avatar: u.Avatar, pc: pc, admin: admin,
		muted: true, joinedAt: nowMs(), senders: map[string]*webrtc.RTPSender{}}
	p.client.Store(c)
	if old != nil {
		// The same person again (a new connection after the network changed): their place stays.
		p.joinedAt, p.hand = old.joinedAt, old.hand
	}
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
		p.client.Load().push(encodeEvent("gc_signal", map[string]any{"id": gc.ID, "candidate": j}))
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed {
			g.remove(gc, p)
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
			g.subscribe(t, p)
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

// start opens a room in a chat (or a live story) and says so in the chat. space: only speakers
// talk (see GroupCall.joinMuted); listeners raise a hand.
func (g *GroupCalls) start(uid, chatID, owner int64, mode string, space bool) (*GroupCall, error) {
	s := g.s
	if s.callLimitReached() {
		return nil, errors.New("limit")
	}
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
		kicked: map[int64]bool{}, admitted: map[int64]bool{}, knocks: map[int64]int64{}, isChannel: isChannel,
		joinMuted: space && mode != "call", videoOK: s.cfg().VideoCallsEnabled}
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
		go s.notifyGroupCallStart(gc)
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
	t := &gcTrack{key: key, uid: p.uid, source: source, local: local, remote: remote, pub: p.pc,
		outs: map[int64]*webrtc.TrackLocalStaticRTP{}}
	gc.mu.Lock()
	if gc.ended || gc.peers[p.uid] != p {
		gc.mu.Unlock()
		return
	}
	gc.tracks[key] = t
	var targets []*gcPeer
	for _, o := range gc.peers {
		if o.uid != p.uid && g.subscribe(t, o) {
			targets = append(targets, o)
		}
	}
	gc.mu.Unlock()
	for _, o := range targets {
		g.negotiate(gc, o)
	}
	buf := make([]byte, 1500)
	var outs []*webrtc.TrackLocalStaticRTP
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
			// A picture goes only to the devices showing it.
			outs = outs[:0]
			for uid, l := range t.outs {
				if o := gc.peers[uid]; o != nil && o.wants(p.uid) {
					outs = append(outs, l)
				}
			}
		}
		gc.mu.Unlock()
		if !allowed {
			continue
		}
		if source != "mic" {
			for _, l := range outs {
				l.Write(buf[:n])
			}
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
	p.client.Load().push(encodeEvent("gc_signal", map[string]any{"id": gc.ID, "sdp": p.pc.LocalDescription()}))
}

func (g *GroupCalls) signal(c *Client, id string, sdp, cand json.RawMessage) {
	gc := g.get(id)
	if gc == nil {
		return
	}
	gc.mu.Lock()
	p := gc.peers[c.userID]
	gc.mu.Unlock()
	if p == nil || p.client.Load() != c {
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

func (g *GroupCalls) adminAction(c *Client, id, action string, target int64, on bool, users []int64) {
	gc := g.get(id)
	if gc == nil {
		return
	}
	gc.mu.Lock()
	me := gc.peers[c.userID]
	isAdmin := (me != nil && me.admin) || (gc.meeting && c.userID == gc.StartedBy)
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
			t.client.Load().push(encodeEvent("gc_muted", map[string]string{"id": gc.ID}))
		}
	case "kick":
		if t != nil && !t.admin {
			gc.kicked[target] = true
			gc.mu.Unlock()
			t.client.Load().push(encodeEvent("gc_ended", map[string]string{"id": gc.ID, "reason": "removed"}))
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
	case "lobby":
		if gc.meeting {
			gc.lobby = on
		}
	case "invite":
		if gc.meeting {
			gc.mu.Unlock()
			g.invite(gc, c.userID, users)
			g.broadcastState(gc)
			return
		}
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
	if p == nil || (c != nil && p.client.Load() != c) {
		return
	}
	g.remove(gc, p)
}

// remove takes out this very connection: a newer one of the same person stays.
func (g *GroupCalls) remove(gc *GroupCall, p *gcPeer) {
	gc.mu.Lock()
	current := gc.peers[p.uid] == p
	gc.mu.Unlock()
	if !current {
		return
	}
	g.dropPeer(gc, p, true)
	g.broadcastState(gc)
	g.announce(gc)
}

// dropPeer closes a connection. left: the person is gone, not just changing to a new connection.
func (g *GroupCalls) dropPeer(gc *GroupCall, p *gcPeer, left bool) {
	gc.mu.Lock()
	if gc.peers[p.uid] == p {
		delete(gc.peers, p.uid)
		for _, t := range gc.tracks {
			delete(t.outs, p.uid)
		}
	}
	if p.awayT != nil {
		p.awayT.Stop()
	}
	empty := len(gc.peers) == 0
	// A live story ends with its owner.
	ownerLeft := left && gc.Owner > 0 && p.uid == gc.Owner
	if empty && left && !ownerLeft && !gc.ended {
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
		p.client.Load().push(encodeEvent("gc_ended", map[string]string{"id": gc.ID, "reason": reason}))
		p.pc.Close()
	}
	secs := (nowMs() - gc.StartedAt) / 1000
	g.s.db.Exec(`UPDATE group_calls SET ended_at=?, peak=? WHERE id=?`, nowMs(), gc.peak, gc.logID)
	if gc.ChatID > 0 {
		g.s.systemMessage(gc.ChatID, gc.StartedBy, fmt.Sprintf("gcall_end:%s:%d", gc.Mode, secs))
	} else if gc.Owner > 0 {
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
		if p != nil && p.client.Load() == c {
			if p.awayT != nil {
				p.awayT.Stop()
			}
			p.awayT = time.AfterFunc(20*time.Second, func() { g.leave(gc, p.uid, c) })
		}
		gc.mu.Unlock()
	}
}

// resume: the device's socket came back while it was in the room. Its media usually never stopped,
// so the connection is kept and only what was said over the socket is repeated.
func (g *GroupCalls) resume(c *Client, id string) {
	gc := g.get(id)
	if gc == nil {
		c.push(encodeEvent("gc_ended", map[string]string{"id": id, "reason": "ended"}))
		return
	}
	gc.mu.Lock()
	p := gc.peers[c.userID]
	if p == nil {
		gc.mu.Unlock()
		c.push(encodeEvent("gc_rejoin", map[string]string{"id": id})) // away for too long
		return
	}
	if p.client.Load().session != c.session {
		gc.mu.Unlock()
		c.push(encodeEvent("gc_ended", map[string]string{"id": id, "reason": "elsewhere"}))
		return
	}
	p.client.Store(c)
	if p.awayT != nil {
		p.awayT.Stop()
		p.awayT = nil
	}
	gc.mu.Unlock()
	c.push(encodeEvent("gc_update", g.info(gc, p.uid)))
	// An offer or its answer may have been lost with the old socket.
	p.nmu.Lock()
	waiting := p.negotiating
	p.nmu.Unlock()
	if offer := p.pc.LocalDescription(); waiting && offer != nil {
		c.push(encodeEvent("gc_signal", map[string]any{"id": id, "sdp": offer}))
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
		"joinMuted": gc.joinMuted, "channel": gc.isChannel, "meeting": gc.meeting, "lobby": gc.lobby,
		"host": gc.StartedBy}
	// A meeting's link is for everyone in it to pass on, unless the host checks who comes in.
	if gc.meeting && !gc.lobby {
		out["link"] = gc.link
	}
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
	out := map[string]any{"id": gc.ID, "chatId": gc.ChatID, "owner": gc.Owner, "mode": gc.Mode, "title": gc.Title,
		"count": len(gc.peers), "startedAt": gc.StartedAt, "faces": faces, "ended": gc.ended,
		"space": gc.Mode == "voice" && gc.joinMuted}
	if gc.meeting {
		// Only the meeting's own people get its summary (see audience), so the link can go along.
		out["meeting"] = true
		out["link"] = gc.link
		out["host"] = gc.StartedBy
	}
	return out
}

// announce tells the chat's members (or the person's story viewers) that the room changed.
func (g *GroupCalls) announce(gc *GroupCall) {
	var ids []int64
	if gc.meeting {
		ids = gc.audience()
	} else if gc.ChatID > 0 {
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
		if gc.meeting {
			if gc.inAudience(u.ID) {
				out = append(out, gc.summary())
			}
			continue
		}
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

// ---------------------------------------------------------------------------- meetings

// startMeeting opens a video conference that belongs to no chat, puts its host in it and rings the
// people invited.
func (g *GroupCalls) startMeeting(c *Client, title string, users []int64, lobby bool) {
	s := g.s
	st := s.cfg()
	if !st.CallsEnabled || !st.GroupCallsEnabled || !st.VideoCallsEnabled {
		g.fail(c, "disabled")
		return
	}
	if !s.limiter.allow("gcmeet:"+itoa(c.userID), 20, time.Hour) {
		g.fail(c, "rate_limited")
		return
	}
	if s.callLimitReached() {
		g.fail(c, "limit")
		return
	}
	u, err := s.userByID(c.userID)
	if err != nil {
		g.fail(c, "invalid")
		return
	}
	title = trimLen(strings.TrimSpace(title), 80)
	if title == "" {
		title = u.DisplayName
	}
	gc := &GroupCall{ID: randomHex(8), Mode: "call", Title: title, StartedBy: c.userID, StartedAt: nowMs(),
		peers: map[int64]*gcPeer{}, tracks: map[string]*gcTrack{}, speakers: map[int64]bool{},
		kicked: map[int64]bool{}, admitted: map[int64]bool{}, knocks: map[int64]int64{},
		meeting: true, lobby: lobby, invited: map[int64]bool{}, link: randomHex(6)}
	g.mu.Lock()
	g.byID[gc.ID] = gc
	g.byLink[gc.link] = gc
	g.mu.Unlock()
	if res, err := s.db.Exec(`INSERT INTO group_calls(chat_id, owner_id, mode, started_by, started_at) VALUES(?,?,?,?,?)`,
		0, 0, "meeting", c.userID, gc.StartedAt); err == nil {
		gc.logID, _ = res.LastInsertId()
	}
	g.join(c, 0, 0, "call", gc.link, false)
	gc.mu.Lock()
	joined := gc.peers[c.userID] != nil
	gc.mu.Unlock()
	if !joined {
		// The host could not get in (room full, media server down): nothing is left behind.
		g.end(gc, "ended")
		return
	}
	g.invite(gc, c.userID, users)
}

// invite rings people for a meeting: on their open app, and as a ringing notification.
func (g *GroupCalls) invite(gc *GroupCall, from int64, users []int64) {
	s := g.s
	if len(users) == 0 {
		return
	}
	if len(users) > 200 {
		users = users[:200]
	}
	fu, err := s.userByID(from)
	if err != nil {
		return
	}
	max := s.cfg().GroupCallMax
	gc.mu.Lock()
	count := len(gc.invited)
	var fresh []int64
	for _, uid := range users {
		if uid == from || uid <= 0 || gc.invited[uid] || count >= max {
			continue
		}
		count++
		fresh = append(fresh, uid)
	}
	gc.mu.Unlock()
	if len(fresh) == 0 || !s.limiter.allow("gcinvite:"+itoa(from), 30, 10*time.Minute) {
		return
	}
	var rung []int64
	for _, uid := range fresh {
		if s.blocked(uid, from) || s.blocked(from, uid) {
			continue
		}
		if _, err := s.userByID(uid); err != nil {
			continue
		}
		rung = append(rung, uid)
	}
	gc.mu.Lock()
	for _, uid := range rung {
		gc.invited[uid] = true
	}
	gc.mu.Unlock()
	ev := map[string]any{"id": gc.ID, "link": gc.link, "title": gc.Title,
		"from": map[string]any{"id": fu.ID, "name": fu.DisplayName, "avatar": fu.Avatar}}
	for _, uid := range rung {
		s.hub.sendTo(uid, "gc_invite", ev)
		go s.pushMeeting(gc, fu, uid)
	}
	g.announce(gc)
}

// setView: the people whose camera this device shows now. Pictures that just came into view are
// asked for a full frame, so they appear at once instead of after the next one.
func (g *GroupCalls) setView(c *Client, id string, users []int64) {
	gc := g.get(id)
	if gc == nil {
		return
	}
	if len(users) > 40 {
		users = users[:40]
	}
	gc.mu.Lock()
	p := gc.peers[c.userID]
	if p == nil || p.client.Load() != c {
		gc.mu.Unlock()
		return
	}
	next := make(map[int64]bool, len(users))
	var added []*gcTrack
	for _, uid := range users {
		next[uid] = true
		if p.view != nil && p.view[uid] {
			continue
		}
		for _, t := range gc.tracks {
			if t.uid == uid && t.source != "mic" {
				added = append(added, t)
			}
		}
	}
	p.view = next
	gc.mu.Unlock()
	for _, t := range added {
		t.pub.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: uint32(t.remote.SSRC())}})
	}
}

// audience: everyone a meeting concerns (its host, who was invited or let in, who is in it).
func (gc *GroupCall) audience() []int64 {
	gc.mu.Lock()
	defer gc.mu.Unlock()
	seen := map[int64]bool{gc.StartedBy: true}
	ids := []int64{gc.StartedBy}
	add := func(uid int64) {
		if !seen[uid] {
			seen[uid] = true
			ids = append(ids, uid)
		}
	}
	for uid, ok := range gc.invited {
		if ok {
			add(uid)
		}
	}
	for uid, ok := range gc.admitted {
		if ok {
			add(uid)
		}
	}
	for uid := range gc.peers {
		add(uid)
	}
	return ids
}

func (gc *GroupCall) inAudience(uid int64) bool {
	gc.mu.Lock()
	defer gc.mu.Unlock()
	return uid == gc.StartedBy || gc.invited[uid] || gc.admitted[uid] || gc.peers[uid] != nil
}
