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
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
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
	steering  bool   // the loop that picks everyone's picture sizes runs (see steer)
	agreed    string // the codecs everyone was last told to choose from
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
	// size: how large it shows each camera (a rank, see sfu_layers.go); missing means full size.
	size     map[int64]int
	layered  bool     // sends its pictures in several sizes, and heeds gc_layers
	codecs   []string // the picture codecs it can play, beside VP8
	link     *gcLink
	sentRate float64
	demand   gcDemand
	// What this person may send right now, for the forwarding loops (see refresh).
	mayTalk, mayShow atomic.Bool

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
	source string // mic | cam | screen | sound (what a shared screen plays)
	mime   string
	local  *webrtc.TrackLocalStaticRTP // sound: one copy for everyone
	// outs: a camera or screen gets one copy per viewer, so it is sent only to those showing it,
	// each in the size that suits them.
	outs   map[int64]*gcOut
	fan    atomic.Pointer[[]*gcOut] // the same, for the forwarding loops
	layers [ranks]*gcLayer
	live   int // streams still arriving
	pub    *webrtc.PeerConnection
}

func (t *gcTrack) picture() bool { return t.source == "cam" || t.source == "screen" }

// refresh tells the forwarding loops who gets this picture now. Call with gc.mu held.
func (t *gcTrack) refresh() {
	list := make([]*gcOut, 0, len(t.outs))
	for _, o := range t.outs {
		list = append(list, o)
	}
	t.fan.Store(&list)
}

// refresh works out again what everyone may send. Call with gc.mu held.
func (gc *GroupCall) refresh() {
	for _, p := range gc.peers {
		p.mayTalk.Store(!p.muted && gc.canTalk(p))
		p.mayShow.Store(gc.canShow(p))
	}
}

// askFor is the largest size of that person's picture this device has use for.
func (p *gcPeer) askFor(uid int64, source string) int {
	if source == "screen" {
		return rankFull
	}
	if r, ok := p.size[uid]; ok {
		return r
	}
	return rankFull
}

// wants: does this device show that person's picture right now?
func (p *gcPeer) wants(uid int64) bool {
	return p.view == nil || p.view[uid]
}

// subscribe sends a track to one more device. Call with gc.mu held.
func (g *GroupCalls) subscribe(t *gcTrack, o *gcPeer) bool {
	local := t.local
	if t.picture() {
		l, err := webrtc.NewTrackLocalStaticRTP(t.codec(), t.key, "u"+t.key)
		if err != nil {
			return false
		}
		local = l
	}
	// The same person over a new connection: the stream of the old one makes way.
	if old := o.senders[t.key]; old != nil {
		o.pc.RemoveTrack(old)
		delete(o.senders, t.key)
	}
	// Always a new send-only slot: AddTrack would reuse one of the device's own four slots (mids
	// 0-3, still unanswered right after it joins), and the device keeps those for sending, so the
	// people already in the room were never heard or seen by whoever joined after them.
	tr, err := o.pc.AddTransceiverFromTrack(local, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
	if err != nil {
		return false
	}
	sender := tr.Sender()
	var out *gcOut
	if t.picture() {
		out = &gcOut{local: local, give: -1}
		if o.wants(t.uid) {
			out.want.Store(t.pick(rankFull, nowMs()))
		}
		t.outs[o.uid] = out
		t.refresh()
	}
	o.senders[t.key] = sender
	go g.readRTCP(o, out, sender)
	return true
}

// codec is what the sender uses for this picture.
func (t *gcTrack) codec() webrtc.RTPCodecCapability {
	for _, l := range t.layers {
		if l != nil && strings.EqualFold(l.remote.Codec().MimeType, t.mime) {
			return l.remote.Codec().RTPCodecCapability
		}
	}
	return webrtc.RTPCodecCapability{MimeType: t.mime, ClockRate: 90000}
}

// GroupCalls holds the rooms that are on.
type GroupCalls struct {
	s      *Server
	mu     sync.Mutex
	byID   map[string]*GroupCall
	byChat map[int64]*GroupCall
	byUser map[int64]*GroupCall // live stories
	byLink map[string]*GroupCall

	engMu  sync.Mutex
	engine *sfuEngine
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

func (g *GroupCalls) media() (*sfuEngine, error) {
	g.engMu.Lock()
	defer g.engMu.Unlock()
	if g.engine != nil {
		return g.engine, nil
	}
	s := g.s
	// Tenants share the main site's media port: the ICE mux tells calls apart by their credentials.
	if s.isTenant() {
		eng, err := s.parent.gcalls.media()
		if err != nil {
			return nil, err
		}
		g.engine = eng
		return eng, nil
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
		eng := &sfuEngine{port: port}
		m := &webrtc.MediaEngine{}
		reg := &interceptor.Registry{}
		// Watches every device's link (see gcLink). It only listens: packets are not held back here.
		watch, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
			return gcc.NewSendSideBWE(gcc.SendSideBWEPacer(gcc.NewNoOpPacer()),
				gcc.SendSideBWEInitialBitrate(3_000_000), gcc.SendSideBWEMaxBitrate(200_000_000))
		})
		if err == nil {
			watch.OnNewPeerConnection(func(_ string, est cc.BandwidthEstimator) { eng.est = est })
			reg.Add(watch)
			err = m.RegisterDefaultCodecs()
		}
		if err == nil {
			err = webrtc.ConfigureTWCCHeaderExtensionSender(m, reg)
		}
		if err == nil {
			// Full HD and sharper pictures are many packets a second: remember enough of them to
			// send lost ones again.
			err = webrtc.RegisterDefaultInterceptorsWithOptions(m, reg,
				webrtc.WithNackResponderOptions(nack.ResponderSize(4096)))
		}
		if err != nil {
			conn.Close()
			return nil, err
		}
		// Bursts (a full picture of a 4K screen) must fit; the system may allow less.
		conn.SetReadBuffer(8 << 20)
		conn.SetWriteBuffer(8 << 20)
		eng.api = webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(reg), webrtc.WithSettingEngine(se))
		g.engine = eng
		log.Printf("group calls: media on udp %d, address %s", port, ip)
	}
	return g.engine, nil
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
		// Sizes: how large each person in Users is shown: "q" small, "h" medium, "f" full.
		Sizes map[int64]string `json:"sizes"`
		// Layers: this device can send its pictures in several sizes. Codecs: what it can play.
		Layers bool     `json:"layers"`
		Codecs []string `json:"codecs"`
	}
	if json.Unmarshal(env.D, &d) != nil {
		return
	}
	switch env.T {
	case "gc_join":
		if d.Mode == "meeting" && d.Link == "" && d.ChatID == 0 && d.Owner == 0 {
			g.startMeeting(c, d.Title, d.Users, d.Lobby, gcCaps{d.Layers, d.Codecs})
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
		g.join(c, d.ChatID, d.Owner, d.Mode, d.Link, d.Space, gcCaps{d.Layers, d.Codecs})
	case "gc_resume":
		g.resume(c, d.ID)
	case "gc_view":
		g.setView(c, d.ID, d.Users, d.Sizes)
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

// gcCaps is what a device says about its video when it joins.
type gcCaps struct {
	layers bool
	codecs []string
}

// join puts the device in the room, starting it when the chat has none and the person may.
func (g *GroupCalls) join(c *Client, chatID, owner int64, mode, link string, space bool, caps gcCaps) {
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
	engine, err := g.media()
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
	pc, est, err := engine.connect()
	if err != nil {
		g.fail(c, "unavailable")
		return
	}
	p := &gcPeer{uid: u.ID, name: u.DisplayName, avatar: u.Avatar, pc: pc, admin: admin,
		muted: true, joinedAt: nowMs(), senders: map[string]*webrtc.RTPSender{},
		layered: caps.layers, codecs: caps.codecs[:min(len(caps.codecs), 8)], link: newLink(est)}
	p.client.Store(c)
	if old != nil {
		// The same person again (a new connection after the network changed): their place stays.
		p.joinedAt, p.hand = old.joinedAt, old.hand
	}
	// mids 0 to 3: what this device sends (microphone, camera, screen, the screen's sound).
	kinds := []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo, webrtc.RTPCodecTypeVideo, webrtc.RTPCodecTypeAudio}
	for _, kind := range kinds {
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
	gc.refresh()
	if !gc.steering {
		gc.steering = true
		go g.steer(gc)
	}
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

// publish forwards what a device sends to everyone else in the room. It runs once for each
// microphone and once for each size of a camera or screen.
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
			case "3":
				source = "sound"
			}
		}
	}
	if source == "" {
		return
	}
	key := trackKey(p.uid, source)
	mime := remote.Codec().MimeType
	gc.mu.Lock()
	if gc.ended || gc.peers[p.uid] != p {
		gc.mu.Unlock()
		return
	}
	t := gc.tracks[key]
	fresh := t == nil || t.pub != p.pc
	if fresh {
		t = &gcTrack{key: key, uid: p.uid, source: source, mime: mime, pub: p.pc, outs: map[int64]*gcOut{}}
		if !t.picture() {
			local, err := webrtc.NewTrackLocalStaticRTP(remote.Codec().RTPCodecCapability, key, "u"+key)
			if err != nil {
				gc.mu.Unlock()
				return
			}
			t.local = local
		}
	}
	layer := &gcLayer{rank: ridRank(remote.RID()), remote: remote, pub: p.pc}
	layer.at.Store(nowMs())
	t.layers[layer.rank] = layer
	t.live++
	var targets []*gcPeer
	if fresh {
		gc.tracks[key] = t
		for _, o := range gc.peers {
			if o.uid != p.uid && g.subscribe(t, o) {
				targets = append(targets, o)
			}
		}
	}
	gc.mu.Unlock()
	for _, o := range targets {
		g.negotiate(gc, o)
	}
	g.pump(gc, p, t, layer)
	g.unpublish(gc, key, t)
}

// pump passes the packets of one stream on until it ends.
func (g *GroupCalls) pump(gc *GroupCall, p *gcPeer, t *gcTrack, layer *gcLayer) {
	buf := make([]byte, 1500)
	mime, pt := t.mime, layer.remote.PayloadType()
	var pkt rtp.Packet
	for {
		n, _, err := layer.remote.Read(buf)
		if err != nil {
			return
		}
		layer.at.Store(nowMs())
		layer.bytes.Add(int64(n))
		if !t.picture() {
			// A microphone reaches others when its owner may talk, a screen's sound when they may show.
			if t.source == "mic" && p.mayTalk.Load() || t.source == "sound" && p.mayShow.Load() {
				if _, err := t.local.Write(buf[:n]); err != nil && !errors.Is(err, io.ErrClosedPipe) {
					return
				}
			}
			continue
		}
		if now := layer.remote.PayloadType(); now != pt {
			pt, mime = now, layer.remote.Codec().MimeType
			gc.mu.Lock()
			changed := !strings.EqualFold(t.mime, mime)
			t.mime = mime
			gc.mu.Unlock()
			if changed {
				g.recode(gc, t)
			}
		}
		if !p.mayShow.Load() {
			continue
		}
		// A new packet each time: its header keeps what the last one had.
		pkt = rtp.Packet{}
		if pkt.Unmarshal(buf[:n]) != nil {
			continue
		}
		key := startsKeyframe(mime, pkt.Payload)
		for _, o := range *t.fan.Load() {
			o.forward(layer, &pkt, key)
		}
	}
}

func (g *GroupCalls) unpublish(gc *GroupCall, key string, t *gcTrack) {
	gc.mu.Lock()
	t.live--
	if gc.tracks[key] != t || t.live > 0 {
		gc.mu.Unlock()
		return
	}
	delete(gc.tracks, key)
	var targets []*gcPeer
	for _, o := range gc.peers {
		delete(t.outs, o.uid)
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
func (g *GroupCalls) readRTCP(p *gcPeer, out *gcOut, sender *webrtc.RTPSender) {
	for {
		pkts, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}
		for _, pk := range pkts {
			switch pk.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				if out == nil {
					continue
				}
				p.link.pleas.Add(1)
				if l := out.current(); l != nil {
					l.keyframe()
				} else if l := out.want.Load(); l != nil {
					l.keyframe()
				}
			}
		}
	}
}

// keyframes asks every camera and screen for a full picture (after someone joins).
func (g *GroupCalls) keyframes(gc *GroupCall) {
	gc.mu.Lock()
	defer gc.mu.Unlock()
	now := nowMs()
	for _, t := range gc.tracks {
		if !t.picture() {
			continue
		}
		for _, l := range t.layers {
			if l != nil && l.alive(t.source, now) {
				l.keyframe()
			}
		}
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
	p.client.Load().push(encodeEvent("gc_signal", map[string]any{"id": gc.ID, "sdp": p.offer()}))
}

// offer is the current offer as the device should see it.
func (p *gcPeer) offer() *webrtc.SessionDescription {
	d := p.pc.LocalDescription()
	p.nmu.Lock()
	first := !p.remoteSet
	p.nmu.Unlock()
	if d == nil || !p.layered || !first {
		return d
	}
	return &webrtc.SessionDescription{Type: d.Type, SDP: addSimulcast(d.SDP)}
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
			t.refresh()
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
	if offer := p.offer(); waiting && offer != nil {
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
		"host": gc.StartedBy, "codecs": gc.commonCodecs()}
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
	gc.refresh()
	ids := make([]int64, 0, len(gc.peers))
	for uid := range gc.peers {
		ids = append(ids, uid)
	}
	gc.mu.Unlock()
	for _, uid := range ids {
		g.s.hub.sendTo(uid, "gc_update", g.info(gc, uid))
	}
	g.agree(gc)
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
func (g *GroupCalls) startMeeting(c *Client, title string, users []int64, lobby bool, caps gcCaps) {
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
	g.join(c, 0, 0, "call", gc.link, false, caps)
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
func (g *GroupCalls) setView(c *Client, id string, users []int64, sizes map[int64]string) {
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
	size := map[int64]int{}
	for _, uid := range users {
		next[uid] = true
		if v, ok := sizes[uid]; ok {
			size[uid] = ridRank(v)
		}
	}
	p.view, p.size = next, size
	gc.mu.Unlock()
	g.steerOnce(gc, time.Now(), false) // at once, not at the next round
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
