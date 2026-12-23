package main

import (
	"strings"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

func TestStartsKeyframe(t *testing.T) {
	for _, c := range []struct {
		name, mime string
		p          []byte
		want       bool
	}{
		{"vp8 key", "video/VP8", []byte{0x10, 0x00, 0, 0}, true},
		{"vp8 delta", "video/VP8", []byte{0x10, 0x01, 0, 0}, false},
		{"vp8 key, long picture id", "video/VP8", []byte{0x90, 0x80, 0x81, 0x22, 0x00}, true},
		{"vp8 key, all extras", "video/VP8", []byte{0x90, 0xe0, 0x81, 0x22, 0x07, 0x20, 0x00}, true},
		{"vp8 second part", "video/VP8", []byte{0x11, 0x00, 0}, false},
		{"vp8 cut short", "video/VP8", []byte{0x90, 0x80}, false},
		{"vp9 key", "video/VP9", []byte{0x08, 0}, true},
		{"vp9 delta", "video/VP9", []byte{0x48, 0}, false},
		{"vp9 upper layer", "video/VP9", []byte{0xa8, 0x81, 0x01, 0x02}, false},
		{"av1 key", "video/AV1", []byte{0x18, 0}, true},
		{"av1 delta", "video/AV1", []byte{0x10, 0}, false},
		{"h264 idr", "video/H264", []byte{0x65, 0}, true},
		{"h264 delta", "video/H264", []byte{0x41, 0}, false},
		{"h264 sps in a bundle", "video/H264", []byte{24, 0, 2, 0x67, 0, 0, 1, 0x68}, true},
		{"h264 idr piece", "video/H264", []byte{28, 0x85}, true},
		{"h264 later piece", "video/H264", []byte{28, 0x05}, false},
		{"h265 vps", "video/H265", []byte{32 << 1, 1, 0}, true},
		{"h265 delta", "video/H265", []byte{1 << 1, 1, 0}, false},
		{"empty", "video/VP8", nil, false},
	} {
		if got := startsKeyframe(c.mime, c.p); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
	}
}

// Whatever sizes a viewer goes through, it sees one stream: no gap in the numbers, time goes on.
func TestForwardIsOneStream(t *testing.T) {
	local, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}, "x", "x")
	if err != nil {
		t.Fatal(err)
	}
	small, full := &gcLayer{rank: rankSmall}, &gcLayer{rank: rankFull}
	o := &gcOut{local: local}
	send := func(l *gcLayer, seq uint16, ts uint32, key bool) (bool, uint16, uint32) {
		before := o.sent.Load()
		o.forward(l, &rtp.Packet{Header: rtp.Header{SequenceNumber: seq, Timestamp: ts}, Payload: []byte{1}}, key)
		return o.sent.Load() > before, o.lastSeq, o.lastTs
	}
	if ok, _, _ := send(small, 1, 1, true); ok {
		t.Fatal("sent though nothing is wanted")
	}
	o.want.Store(small)
	if ok, _, _ := send(small, 10, 1000, false); ok {
		t.Fatal("started in the middle of a picture")
	}
	send(small, 65535, 1000, true)
	_, seq, ts := send(small, 0, 4000, false)
	o.want.Store(full)
	if ok, _, _ := send(full, 500, 77, false); ok {
		t.Fatal("changed over without a full picture")
	}
	if ok, s, _ := send(small, 1, 7000, false); !ok || s != seq+1 {
		t.Fatal("the old size must go on until the new one starts")
	}
	ok, s2, ts2 := send(full, 501, 3077, true)
	if !ok || s2 != seq+2 || int32(ts2-ts) <= 3000 {
		t.Fatalf("change over: %v seq %d after %d, time %d after %d", ok, s2, seq+1, ts2, ts)
	}
	if ok, _, _ := send(full, 499, 77, false); ok {
		t.Fatal("sent a late packet from before the change")
	}
	if ok, _, _ := send(small, 2, 9000, true); ok {
		t.Fatal("the old size still gets through")
	}
}

func TestAddSimulcast(t *testing.T) {
	sdp := "v=0\r\nm=audio 9 X 111\r\na=mid:0\r\nm=video 9 X 96\r\na=mid:1\r\nm=video 9 X 96\r\na=mid:2\r\nm=audio 9 X 111\r\na=mid:3\r\n"
	got := addSimulcast(sdp)
	if strings.Count(got, "a=simulcast:recv") != 2 || !strings.Contains(got, "a=mid:1\r\na=rid:q recv\r\na=rid:h recv\r\na=rid:f recv\r\na=simulcast:recv q;h;f\r\nm=video") ||
		!strings.Contains(got, "a=simulcast:recv h;f\r\nm=audio") || !strings.HasSuffix(got, "a=mid:3\r\n") {
		t.Fatalf("%q", got)
	}
	if addSimulcast(got) != got {
		t.Fatal("written twice")
	}
}

func TestShare(t *testing.T) {
	cam := func(ask, prev int) *gcAsk {
		return &gcAsk{source: "cam", ask: ask, prev: prev, cost: [ranks]float64{200, 800, 3000}}
	}
	// Little room: everyone small. More: the large tile first.
	a, b := cam(rankFull, -1), cam(rankMedium, -1)
	share([]*gcAsk{b, a}, 500, false)
	if a.give != rankSmall || b.give != rankSmall {
		t.Fatalf("%d %d", a.give, b.give)
	}
	share([]*gcAsk{b, a}, 3300, false)
	if a.give != rankFull || b.give != rankSmall {
		t.Fatalf("%d %d", a.give, b.give)
	}
	// Never more than asked for, however much room there is.
	share([]*gcAsk{b, a}, 1e9, false)
	if a.give != rankFull || b.give != rankMedium {
		t.Fatalf("%d %d", a.give, b.give)
	}
	// A screen goes before cameras.
	s := &gcAsk{source: "screen", ask: rankFull, prev: -1, cost: [ranks]float64{0, 1000, 4000}}
	share([]*gcAsk{a, s}, 4300, false)
	if s.give != rankFull || a.give != rankSmall {
		t.Fatalf("%d %d", s.give, a.give)
	}
	// Who has a size keeps it until the link objects.
	k := cam(rankFull, rankFull)
	share([]*gcAsk{k}, 1000, false)
	if k.give != rankFull {
		t.Fatal("taken away without a reason")
	}
	share([]*gcAsk{k}, 1000, true)
	if k.give != rankMedium {
		t.Fatalf("after a cut: %d", k.give)
	}
}

// A wire of a certain width: the budget settles near it, and finds the room again when it widens.
func TestLinkBudget(t *testing.T) {
	l := newLink(nil)
	now := time.Now()
	width := 2_000_000.0
	const wanted = 8_000_000.0
	run := func(d time.Duration) (cuts int) {
		for end := now.Add(d); now.Before(end); now = now.Add(steerEvery) {
			sent := min(l.budget, wanted)
			loss := max(0, 1-width/sent)
			if l.step(now, sent, wanted, false, loss) {
				cuts++
			}
		}
		return cuts
	}
	run(30 * time.Second)
	if cuts := run(2 * time.Minute); cuts > 12 || l.budget > 3*width || l.budget < width/3 {
		t.Fatalf("narrow: budget %.0f, %d cuts in two minutes", l.budget, cuts)
	}
	width = 1e9
	run(40 * time.Second)
	if l.budget < wanted {
		t.Fatalf("wide again: %.0f", l.budget)
	}
	if cuts := run(time.Minute); cuts != 0 {
		t.Fatalf("%d cuts on a wide wire", cuts)
	}
}

// A connection that always loses a little is not strangled for it.
func TestLinkAlwaysLossy(t *testing.T) {
	l := newLink(nil)
	now := time.Now()
	for i := 0; i < 600; i++ {
		l.step(now, min(l.budget, 4e6), 4e6, false, 0.03)
		now = now.Add(steerEvery)
	}
	if l.budget < 4e6 {
		t.Fatalf("budget %.0f after 4 minutes", l.budget)
	}
}

// Whoever joins without a codec takes it out of use; it comes back when they leave.
func TestCommonCodecs(t *testing.T) {
	gc := &GroupCall{peers: map[int64]*gcPeer{1: {codecs: []string{"vp8", "vp9", "av1", "h264"}}, 2: {codecs: []string{"av1", "h264", "vp9"}}}}
	if got := strings.Join(gc.commonCodecs(), " "); got != "av1 vp9 h264 vp8" {
		t.Fatal(got)
	}
	gc.peers[3] = &gcPeer{codecs: []string{"h264"}}
	if got := strings.Join(gc.commonCodecs(), " "); got != "h264 vp8" {
		t.Fatal(got)
	}
	gc.peers[4] = &gcPeer{} // an older app
	if got := strings.Join(gc.commonCodecs(), " "); got != "vp8" {
		t.Fatal(got)
	}
}
