package main

import (
	"cmp"
	"log"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// The best picture for each person in a room.
//
// A browser sends its camera in up to three sizes at once ("simulcast": small, medium, full) and
// its screen in two. Every device says how large it shows each person, the server watches how each
// device's link copes, and forwards to each one the largest size that is both useful and
// affordable. One person on a weak link no longer lowers the picture for everybody, and nobody
// downloads a full HD picture to show it as a stamp.
//
// It works the other way too: a size nobody is watching is not even encoded (see demand), so a
// phone in a big meeting is not busy with pictures that go nowhere.

// Ranks of the sizes: small, medium, full. A browser that sends one size sends the full one.
const (
	rankSmall = iota
	rankMedium
	rankFull
	ranks
)

func ridRank(rid string) int {
	switch rid {
	case "q":
		return rankSmall
	case "h":
		return rankMedium
	}
	return rankFull
}

// A guess at what a size costs, until its real bitrate was measured (bits per second).
func nominalRate(source string, rank int) float64 {
	if source == "screen" {
		return [ranks]float64{400_000, 700_000, 2_500_000}[rank]
	}
	return [ranks]float64{180_000, 800_000, 3_000_000}[rank]
}

// gcLayer is one size of a camera or a screen, as it arrives from its sender.
type gcLayer struct {
	rank   int
	remote *webrtc.TrackRemote
	pub    *webrtc.PeerConnection
	at     atomic.Int64 // when the last packet arrived (ms)
	bytes  atomic.Int64
	asked  atomic.Int64 // when a full picture was last asked for (ms)
	// Only the steering loop touches these.
	lastBytes int64
	rate      float64
}

// keyframe asks the sender for a full picture, at most a few times a second.
func (l *gcLayer) keyframe() {
	now := nowMs()
	last := l.asked.Load()
	if now-last < 250 || !l.asked.CompareAndSwap(last, now) {
		return
	}
	l.pub.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: uint32(l.remote.SSRC())}})
}

// alive: is this size arriving now? A screen where nothing moves sends rarely.
func (l *gcLayer) alive(source string, now int64) bool {
	quiet := int64(1200)
	if source == "screen" {
		quiet = 4000
	}
	return now-l.at.Load() < quiet
}

// gcOut is a camera or screen on its way to one viewer. The sizes are separate streams with their
// own numbering; here they become one unbroken stream, whichever of them it is made of.
type gcOut struct {
	local *webrtc.TrackLocalStaticRTP
	want  atomic.Pointer[gcLayer]
	sent  atomic.Int64
	give  int // the rank it was given last

	mu      sync.Mutex
	cur     *gcLayer
	started bool
	base    uint16 // the first packet of the current size
	seqOff  uint16
	tsOff   uint32
	lastSeq uint16
	lastTs  uint32
	lastAt  time.Time
}

// current is the size being sent right now, nil while waiting for one.
func (o *gcOut) current() *gcLayer {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.cur
}

// forward passes on a packet of one size, changing over to it when it is the wanted one and a full
// picture starts (a viewer cannot decode the middle of another stream).
func (o *gcOut) forward(l *gcLayer, pkt *rtp.Packet, key bool) {
	want := o.want.Load()
	o.mu.Lock()
	defer o.mu.Unlock()
	if want == nil {
		o.cur = nil // not shown now: starts again with a full picture
		return
	}
	now := time.Now()
	if o.cur != l {
		if want != l || !key {
			return
		}
		if o.started {
			o.seqOff = o.lastSeq + 1 - pkt.SequenceNumber
			step := uint32(now.Sub(o.lastAt).Milliseconds() * 90)
			o.tsOff = o.lastTs + max(step, 1500) - pkt.Timestamp
		}
		o.cur, o.base = l, pkt.SequenceNumber
	}
	if int16(pkt.SequenceNumber-o.base) < 0 {
		if o.base-pkt.SequenceNumber < 1000 {
			return // late, from before the change
		}
		o.base = pkt.SequenceNumber
	} else if pkt.SequenceNumber-o.base > 20_000 {
		o.base = pkt.SequenceNumber - 10_000 // the numbers go round; the mark follows
	}
	h := pkt.Header
	// The sender's header extensions belong to its own connection.
	h.Extension, h.Extensions, h.CSRC = false, nil, nil
	h.SequenceNumber += o.seqOff
	h.Timestamp += o.tsOff
	if !o.started || int16(h.SequenceNumber-o.lastSeq) > 0 {
		o.lastSeq, o.lastTs, o.lastAt, o.started = h.SequenceNumber, h.Timestamp, now, true
	}
	o.sent.Add(int64(len(pkt.Payload)))
	o.local.WriteRTP(&rtp.Packet{Header: h, Payload: pkt.Payload, PaddingSize: pkt.PaddingSize})
}

// startsKeyframe: does this packet begin a full picture?
func startsKeyframe(mime string, p []byte) bool {
	if len(p) < 2 {
		return false
	}
	switch strings.ToLower(mime) {
	case "video/vp8":
		if p[0]&0x10 == 0 || p[0]&0x07 != 0 {
			return false
		}
		i := 1
		if p[0]&0x80 != 0 {
			x := p[1]
			i = 2
			if x&0x80 != 0 {
				if len(p) <= i {
					return false
				}
				if p[i]&0x80 != 0 {
					i++
				}
				i++
			}
			if x&0x40 != 0 {
				i++
			}
			if x&0x30 != 0 {
				i++
			}
		}
		return len(p) > i && p[i]&0x01 == 0
	case "video/vp9":
		if p[0]&0x40 != 0 || p[0]&0x08 == 0 {
			return false
		}
		if p[0]&0x20 == 0 {
			return true
		}
		i := 1
		if p[0]&0x80 != 0 {
			if p[1]&0x80 != 0 {
				i++
			}
			i++
		}
		return len(p) > i && p[i]&0x0e == 0 // the lowest of its spatial layers
	case "video/av1":
		return p[0]&0x08 != 0
	case "video/h264":
		switch t := p[0] & 0x1f; t {
		case 5, 7:
			return true
		case 24:
			for i := 1; i+2 < len(p); {
				n := int(p[i])<<8 | int(p[i+1])
				if k := p[i+2] & 0x1f; k == 5 || k == 7 {
					return true
				}
				i += 2 + n
			}
		case 28:
			return p[1]&0x80 != 0 && (p[1]&0x1f == 5 || p[1]&0x1f == 7)
		}
	case "video/h265":
		full := func(t byte) bool { return t >= 16 && t <= 21 || t >= 32 && t <= 34 }
		switch t := p[0] >> 1 & 0x3f; t {
		case 48:
			for i := 2; i+2 < len(p); {
				n := int(p[i])<<8 | int(p[i+1])
				if full(p[i+2] >> 1 & 0x3f) {
					return true
				}
				i += 2 + n
			}
		case 49:
			return len(p) > 2 && p[2]&0x80 != 0 && full(p[2]&0x3f)
		default:
			return full(t)
		}
	}
	return false
}

// ---------------------------------------------------------------------------- the media engine

// sfuEngine is what all rooms (also those of tenant sites) share: one UDP port and one set of codecs.
type sfuEngine struct {
	api  *webrtc.API
	port int
	mu   sync.Mutex
	est  cc.BandwidthEstimator
}

// connect makes a connection together with the estimator that watches its way to the device.
func (e *sfuEngine) connect() (*webrtc.PeerConnection, cc.BandwidthEstimator, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.est = nil
	pc, err := e.api.NewPeerConnection(webrtc.Configuration{})
	return pc, e.est, err
}

// addSimulcast invites the browser to send its camera and screen in several sizes. The library
// writes this only once the other side offered it, but here the server makes the offers.
func addSimulcast(sdp string) string {
	rids := map[string][]string{"1": {"q", "h", "f"}, "2": {"h", "f"}}
	parts := strings.Split(sdp, "\r\nm=")
	for i, p := range parts {
		_, after, ok := strings.Cut(p, "\r\na=mid:")
		if !ok || strings.Contains(p, "\r\na=simulcast:") {
			continue
		}
		mid, _, _ := strings.Cut(after, "\r\n")
		list := rids[mid]
		if list == nil || !strings.HasPrefix(p, "video") {
			continue
		}
		p = strings.TrimSuffix(p, "\r\n")
		for _, r := range list {
			p += "\r\na=rid:" + r + " recv"
		}
		p += "\r\na=simulcast:recv " + strings.Join(list, ";")
		if i == len(parts)-1 {
			p += "\r\n"
		}
		parts[i] = p
	}
	return strings.Join(parts, "\r\nm=")
}

// ---------------------------------------------------------------------------- how much a link takes

// gcLink follows how much one device's connection can take. There is no limit of its own: the
// budget keeps growing until the link itself objects (packets queue up or get lost).
type gcLink struct {
	est     cc.BandwidthEstimator
	budget  float64
	queued  int     // checks in a row that found packets queueing
	lossy   int     // and that found many of them lost
	leaky   int     // and that found some lost, more than this link always loses
	usual   float64 // what it loses even when little is sent, as some wireless links do
	peak    [4]float64
	pleas   atomic.Int32 // full pictures the device begged for: it cannot make out what arrives
	stuck   float64      // the same, fading over a few seconds
	holdTil time.Time    // no growing before this
	back    time.Duration
	cutAt   time.Time
	cutLoss float64
}

func newLink(est cc.BandwidthEstimator) *gcLink {
	return &gcLink{est: est, budget: 1_000_000, back: 4 * time.Second}
}

// signals reads what the estimator saw: are packets queueing on the way, how many are lost.
func (l *gcLink) signals() (queueing bool, loss float64) {
	e, ok := l.est.(*gcc.SendSideBWE)
	if !ok {
		return false, 0
	}
	st := e.GetStats()
	loss, _ = st["averageLoss"].(float64)
	return st["usage"] == "overuse", loss
}

// check moves the budget, and says whether the link just objected; sent is the rate going out now,
// wanted what everything asked for costs.
func (l *gcLink) check(now time.Time, sent, wanted float64) bool {
	queueing, loss := l.signals()
	l.stuck = l.stuck*0.85 + float64(l.pleas.Swap(0))
	return l.step(now, sent, wanted, queueing, loss)
}

func (l *gcLink) step(now time.Time, sent, wanted float64, queueing bool, loss float64) bool {
	if queueing {
		l.queued++
	} else if l.queued > 0 {
		l.queued--
	}
	if loss > 0.25 {
		l.lossy += 2 // far too much for this link: do not wait
	} else if loss > 0.08 {
		l.lossy++
	} else {
		l.lossy = 0
	}
	// A full queue no longer grows, so it does not count as queueing: it shows as a steady loss.
	if loss > l.usual+0.015 {
		l.leaky++
	} else {
		l.leaky = 0
		if loss < l.usual {
			l.usual = loss
		}
	}
	copy(l.peak[1:], l.peak[:3])
	l.peak[0] = sent
	sent = slices.Max(l.peak[:])
	// Every new picture starts with a burst that may lose a few packets: only what lasts counts.
	bad := l.lossy >= 3 || l.queued >= 3 || l.leaky >= 6 || (l.queued >= 2 || l.stuck > 2) && loss > 0.02
	if bad && now.Sub(l.cutAt) > 1500*time.Millisecond && sent > 0 {
		// A cut soon after the last one means the link's limit was found: try again later each time.
		// (Cuts within a few seconds are one and the same jam.)
		since := now.Sub(l.cutAt)
		if l.leaky >= 6 && l.cutLoss > 0 && since < l.back+10*time.Second && loss > l.cutLoss*0.7 {
			l.usual = min(loss, 0.08) // sending less did not help: that is how this link is
		}
		l.cutLoss = loss
		if l.cutAt.IsZero() || since > l.back+20*time.Second {
			l.back = 4 * time.Second
		} else if since > 5*time.Second {
			l.back = min(l.back*2, 16*time.Second)
		}
		// What arrived is what the link takes; the rest was lost on the way.
		took := 0.75 * sent
		if loss > 0.1 {
			took = 0.9 * sent * (1 - min(loss, 0.95))
		}
		l.budget = max(100_000, min(0.75*l.budget, took))
		l.cutAt, l.holdTil, l.queued, l.lossy, l.leaky, l.stuck = now, now.Add(l.back), 0, 0, 0, 0
		return true
	}
	if !bad && now.After(l.holdTil) {
		grow := 1.35 // a new link: small pictures first, then quickly whatever it takes
		if !l.cutAt.IsZero() {
			grow = 1.18
		}
		l.budget = min(l.budget*grow, max(wanted*1.5, 3_000_000))
	}
	return false
}

// ---------------------------------------------------------------------------- who gets which size

// gcAsk is one picture a device shows and how much of it is useful there.
type gcAsk struct {
	source string
	ask    int
	cost   [ranks]float64
	prev   int // what it had until now, -1 for none
	give   int
}

// share splits a budget over the pictures: everyone small first, then larger ones, screens before
// cameras and large tiles before small ones. A picture's bitrate goes up and down with what it
// shows, so nobody is moved to a smaller one because of that: only when their link objected (cut).
func share(asks []*gcAsk, budget float64, cut bool) {
	least := func(a *gcAsk) int {
		if a.source == "screen" {
			return rankMedium // there is no smaller size of a screen
		}
		return rankSmall
	}
	var used float64
	for _, a := range asks {
		a.give = min(a.ask, least(a))
		if !cut {
			a.give = max(a.give, min(a.ask, a.prev))
		}
		used += a.cost[a.give]
	}
	order := slices.Clone(asks)
	slices.SortStableFunc(order, func(a, b *gcAsk) int {
		if (a.source == "screen") != (b.source == "screen") {
			if a.source == "screen" {
				return -1
			}
			return 1
		}
		return b.ask - a.ask
	})
	for _, a := range order {
		for r := a.ask; r > a.give; r-- {
			extra := a.cost[r] - a.cost[a.give]
			room := budget
			if r > a.prev && a.prev >= 0 {
				room *= 0.88 // going up needs some room to spare, or it would go up and down all the time
			}
			if used+extra <= room {
				used += extra
				a.give = r
				break
			}
		}
	}
}

// demand remembers which sizes one sender was told to send.
type gcDemand struct {
	mask  [2]int // camera, screen: a bit per rank
	spare [2]time.Time
	since [2][ranks]time.Time
	told  bool
}

const steerEvery = 400 * time.Millisecond

// steer runs as long as the room: it moves every viewer to the best size its link takes, and tells
// every sender which sizes are of use.
func (g *GroupCalls) steer(gc *GroupCall) {
	tick := time.NewTicker(steerEvery)
	defer tick.Stop()
	for now := range tick.C {
		if !g.steerOnce(gc, now, true) {
			return
		}
	}
}

// steerOnce is one round. measure: also read how much was sent since the last regular round.
func (g *GroupCalls) steerOnce(gc *GroupCall, now time.Time, measure bool) bool {
	gc.mu.Lock()
	defer gc.mu.Unlock()
	if gc.ended {
		return false
	}
	ms := now.UnixMilli()
	for _, t := range gc.tracks {
		for _, l := range t.layers {
			if l == nil || !measure {
				continue
			}
			b := l.bytes.Load()
			r := float64(b-l.lastBytes) * 8 / steerEvery.Seconds()
			l.lastBytes = b
			if r > 0 {
				l.rate += (r - l.rate) * 0.3
			}
		}
	}
	type need struct{ mask, viewers int }
	needs := map[string]*need{}
	// In a fixed order, so that people of equal standing do not take turns getting the better picture.
	peers := make([]*gcPeer, 0, len(gc.peers))
	for _, p := range gc.peers {
		peers = append(peers, p)
	}
	slices.SortFunc(peers, func(a, b *gcPeer) int { return cmp.Compare(a.uid, b.uid) })
	for _, p := range peers {
		var asks []*gcAsk
		var keys []string
		var sent, wanted float64
		for _, o := range peers {
			if o == p {
				continue
			}
			for _, src := range [...]string{"cam", "screen"} {
				key := trackKey(o.uid, src)
				t := gc.tracks[key]
				if !p.wants(o.uid) {
					if t != nil && t.outs[p.uid] != nil {
						t.outs[p.uid].want.Store(nil)
					}
					continue
				}
				a := &gcAsk{source: src, ask: p.askFor(o.uid, src), prev: -1}
				for r := range a.cost {
					a.cost[r] = nominalRate(src, r)
					if t != nil && t.layers[r] != nil && t.layers[r].rate > 0 {
						a.cost[r] = t.layers[r].rate
					}
				}
				if on := src == "cam" && o.video || src == "screen" && o.screen; !on {
					a.cost = [ranks]float64{}
				}
				wanted += a.cost[a.ask]
				if t != nil && t.outs[p.uid] != nil {
					a.prev = t.outs[p.uid].give
				}
				if measure && t != nil && t.outs[p.uid] != nil {
					n := t.outs[p.uid].sent.Swap(0)
					sent += float64(n) * 8 / steerEvery.Seconds()
				}
				asks, keys = append(asks, a), append(keys, key)
			}
		}
		cut := false
		if measure {
			p.sentRate += (sent - p.sentRate) * 0.6
			cut = p.link.check(now, p.sentRate, wanted)
		}
		share(asks, p.link.budget, cut)
		for i, a := range asks {
			n := needs[keys[i]]
			if n == nil {
				n = &need{}
				needs[keys[i]] = n
			}
			n.mask |= 1 << a.give
			n.viewers++
			t := gc.tracks[keys[i]]
			if t == nil || t.outs[p.uid] == nil {
				continue
			}
			out := t.outs[p.uid]
			out.give = a.give
			l := t.pick(a.give, ms)
			out.want.Store(l)
			if l != nil && out.current() != l {
				l.keyframe()
			}
		}
	}
	for _, p := range gc.peers {
		if !p.layered {
			continue
		}
		d := &p.demand
		next, changed := d.mask, !d.told
		for i, src := range [...]string{"cam", "screen"} {
			key := trackKey(p.uid, src)
			mask := 0
			if n := needs[key]; n != nil {
				mask = n.mask
				if n.viewers > 2 {
					mask |= 1 // a small one at hand for whoever's link gives way
				}
			}
			// A size that was asked for and never comes (the sender's own link is too weak for it):
			// the next smaller one is needed as well.
			t := gc.tracks[key]
			for r := rankFull; r > 0; r-- {
				if mask&(1<<r) == 0 || d.mask[i]&(1<<r) == 0 {
					d.since[i][r] = now
					continue
				}
				if t != nil && t.layers[r] != nil && t.layers[r].alive(src, ms) {
					d.since[i][r] = now
				} else if now.Sub(d.since[i][r]) > 2*time.Second && t != nil {
					mask |= 1 << (r - 1)
				}
			}
			if src == "screen" {
				if mask&1 != 0 {
					mask = mask&^1 | 1<<rankMedium
				}
			}
			extra := d.mask[i] &^ mask
			if extra == 0 {
				d.spare[i] = now
			}
			// More at once; less only after a while, so turning a page back costs nothing.
			if now.Sub(d.spare[i]) < 10*time.Second && d.told {
				mask |= d.mask[i]
			}
			if mask != d.mask[i] {
				next[i], changed = mask, true
			}
		}
		if changed {
			d.mask, d.told = next, true
			p.client.Load().push(encodeEvent("gc_layers", map[string]any{"id": gc.ID, "cam": next[0], "screen": next[1]}))
		}
	}
	return true
}

// pick is the size to send when rank would be right: the best one arriving that is not larger, or
// else the smallest one that is.
func (t *gcTrack) pick(rank int, now int64) *gcLayer {
	var any *gcLayer
	for r := rank; r >= 0; r-- {
		if l := t.layers[r]; l != nil {
			if l.alive(t.source, now) {
				return l
			}
			if any == nil {
				any = l
			}
		}
	}
	for r := rank + 1; r < ranks; r++ {
		if l := t.layers[r]; l != nil {
			if l.alive(t.source, now) {
				return l
			}
			if any == nil {
				any = l
			}
		}
	}
	return any
}

func trackKey(uid int64, source string) string { return itoa(uid) + "-" + source }

// commonCodecs lists the picture codecs every device in the room can play, best first. Call with
// gc.mu held.
func (gc *GroupCall) commonCodecs() []string {
	out := []string{}
	for _, c := range []string{"av1", "vp9", "h264", "vp8"} {
		ok := true
		for _, p := range gc.peers {
			ok = ok && (c == "vp8" || slices.Contains(p.codecs, c))
		}
		if ok {
			out = append(out, c)
		}
	}
	return out
}

// agree: somebody came or left, and the room's best codecs may be others now. Senders choose theirs
// when they answer an offer, so each gets a new one (after gc_update, which carries the list).
func (g *GroupCalls) agree(gc *GroupCall) {
	gc.mu.Lock()
	now := strings.Join(gc.commonCodecs(), " ")
	changed := gc.agreed != "" && gc.agreed != now
	if len(gc.peers) > 0 {
		gc.agreed = now
	}
	var senders []*gcPeer
	if changed {
		for _, p := range gc.peers {
			if p.layered {
				senders = append(senders, p)
			}
		}
	}
	gc.mu.Unlock()
	for _, p := range senders {
		g.negotiate(gc, p)
	}
}

// recode: the sender changed its codec. A viewer's stream is tied to one codec, so everyone gets a
// new one in its place.
func (g *GroupCalls) recode(gc *GroupCall, t *gcTrack) {
	gc.mu.Lock()
	if gc.tracks[t.key] != t {
		gc.mu.Unlock()
		return
	}
	var targets []*gcPeer
	for uid := range t.outs {
		o := gc.peers[uid]
		if o == nil {
			delete(t.outs, uid)
			continue
		}
		if g.subscribe(t, o) {
			targets = append(targets, o)
		}
	}
	t.refresh()
	gc.mu.Unlock()
	log.Printf("group call %s: %s now sends %s", gc.ID, t.key, t.mime)
	for _, o := range targets {
		g.negotiate(gc, o)
	}
}
