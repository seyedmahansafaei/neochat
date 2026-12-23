package main

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Notifications for the NeoChat mobile app. The app has no Web Push, so it keeps one light
// connection to this server instead (GET /api/push/stream), which also works while international
// internet is cut. It is a subscription like any other: a row in push_subscriptions whose endpoint
// is "app:<session>", so muting, mentions, privacy and signing out work exactly as for Web Push.
//
// The connection is separate from /api/ws on purpose: it does not make the person look online.
//
//	app    -> {"t":"auth","d":{"token":"…","lang":"fa"}}
//	server -> {"t":"ready"}
//	server -> {"t":"push","d":{"id":7,"at":<ms>,"note":{title, body, chatId, tag, ring, …}}}
//	app    -> {"t":"ack","d":{"id":7}}   (a note without an ack is sent again on reconnect)
//	server -> {"t":"cancel","d":{"tag":"call-3"}}   (the call was answered elsewhere or ended)

const (
	appPushPrefix  = "app:"
	appPushKeep    = 100              // waiting notes per device
	appPushTTL     = 24 * time.Hour   // as long as Web Push keeps them
	appPushRingTTL = 60 * time.Second // nobody is calling any more after this
	appPushWait    = 5 * time.Minute  // the app pings every 2 minutes; silence means it is gone
)

type appNote struct {
	ID   int64       `json:"id"`
	At   int64       `json:"at"`
	Note pushPayload `json:"note"`
}

type appDevice struct {
	stream *appStream
	queue  []appNote
}

type appStream struct {
	send chan []byte
	once sync.Once
	done chan struct{}
}

func (a *appStream) close() { a.once.Do(func() { close(a.done) }) }

func (a *appStream) push(b []byte) {
	select {
	case a.send <- b:
	default:
		a.close() // too slow: it reconnects and gets what it has not acknowledged
	}
}

// appPushHub holds the connected phones and the notes they have not acknowledged. The zero value
// is ready to use.
type appPushHub struct {
	mu      sync.Mutex
	seq     int64
	devices map[int64]*appDevice // by session
}

func (h *appPushHub) device(session int64) *appDevice {
	if h.devices == nil {
		h.devices = map[int64]*appDevice{}
	}
	d := h.devices[session]
	if d == nil {
		d = &appDevice{}
		h.devices[session] = d
	}
	return d
}

func (h *appPushHub) notify(session int64, p pushPayload) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.seq++
	n := appNote{ID: h.seq, At: nowMs(), Note: p}
	d := h.device(session)
	d.queue = append(d.queue, n)
	if extra := len(d.queue) - appPushKeep; extra > 0 {
		d.queue = append([]appNote(nil), d.queue[extra:]...)
	}
	if d.stream != nil {
		d.stream.push(encodeEvent("push", n))
	}
}

func (h *appPushHub) ack(session, id int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.device(session)
	kept := d.queue[:0]
	for _, n := range d.queue {
		if n.ID != id {
			kept = append(kept, n)
		}
	}
	d.queue = kept
}

// cancel takes back a ringing note: from the queue, and from the screen of a connected phone.
func (h *appPushHub) cancel(session int64, tag string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.device(session)
	kept := d.queue[:0]
	for _, n := range d.queue {
		if !n.Note.Ring || n.Note.Tag != tag {
			kept = append(kept, n)
		}
	}
	d.queue = kept
	if d.stream != nil {
		d.stream.push(encodeEvent("cancel", map[string]string{"tag": tag}))
	}
}

// attach makes st the session's connection (an older one is dropped) and sends what waited.
func (h *appPushHub) attach(session int64, st *appStream) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.device(session)
	if d.stream != nil {
		d.stream.close()
	}
	d.stream = st
	st.push(encodeEvent("ready", nil))
	now := nowMs()
	kept := d.queue[:0]
	for _, n := range d.queue {
		ttl := appPushTTL
		if n.Note.Ring {
			ttl = appPushRingTTL
		}
		if now-n.At < ttl.Milliseconds() {
			kept = append(kept, n)
			st.push(encodeEvent("push", n))
		}
	}
	d.queue = kept
}

func (h *appPushHub) detach(session int64, st *appStream) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if d := h.devices[session]; d != nil && d.stream == st {
		d.stream = nil
	}
}

// forget drops everything held for a session (signed out, or notifications switched off).
func (h *appPushHub) forget(session int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if d := h.devices[session]; d != nil && d.stream != nil {
		d.stream.close()
	}
	delete(h.devices, session)
}

func appSession(endpoint string) (int64, bool) {
	raw, ok := strings.CutPrefix(endpoint, appPushPrefix)
	if !ok {
		return 0, false
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	return id, err == nil
}

// cancelAppRing stops the ringing of a call on the person's phones.
func (s *Server) cancelAppRing(uid int64, tag string) {
	for _, x := range s.pushSubs(`SELECT id, endpoint, p256dh, auth, lang, user_id, session_id FROM push_subscriptions WHERE user_id=? AND endpoint LIKE 'app:%'`, uid) {
		if sid, ok := appSession(x.endpoint); ok {
			s.appPush.cancel(sid, tag)
		}
	}
}

func (s *Server) handlePushStream(w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(4 << 10)
	// As on /api/ws, the first frame authenticates; tokens never travel in the URL.
	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	var env wsEnvelope
	if err := conn.ReadJSON(&env); err != nil || env.T != "auth" {
		return
	}
	var auth struct {
		Token string `json:"token"`
		Lang  string `json:"lang"`
	}
	json.Unmarshal(env.D, &auth)
	u, sid, err := s.authenticate(auth.Token)
	if err != nil {
		conn.SetWriteDeadline(time.Now().Add(wsWriteWait))
		conn.WriteJSON(map[string]any{"t": "auth_error", "d": map[string]string{"message": err.Error()}})
		return
	}
	if auth.Lang != "fa" {
		auth.Lang = "en"
	}
	if _, err := s.db.Exec(`
INSERT INTO push_subscriptions(user_id, session_id, endpoint, p256dh, auth, lang, created_at) VALUES(?,?,?,'','',?,?)
ON CONFLICT(endpoint) DO UPDATE SET lang=excluded.lang`, u.ID, sid, appPushPrefix+itoa(sid), auth.Lang, nowMs()); err != nil {
		log.Printf("app push: %v", err)
		return
	}

	st := &appStream{send: make(chan []byte, appPushKeep+16), done: make(chan struct{})}
	s.appPush.attach(sid, st)
	defer s.appPush.detach(sid, st)
	defer st.close()
	go func() {
		defer conn.Close()
		for {
			select {
			case b := <-st.send:
				conn.SetWriteDeadline(time.Now().Add(wsWriteWait))
				if conn.WriteMessage(websocket.TextMessage, b) != nil {
					return
				}
			case <-st.done:
				return
			}
		}
	}()

	conn.SetReadDeadline(time.Now().Add(appPushWait))
	conn.SetPingHandler(func(data string) error {
		// A sign-in that was ended from another device closes here.
		var n int
		if s.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE id=?`, sid).Scan(&n) == nil && n == 0 {
			s.appPush.forget(sid)
			return websocket.ErrCloseSent
		}
		conn.SetReadDeadline(time.Now().Add(appPushWait))
		return conn.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(wsWriteWait))
	})
	for {
		var in wsEnvelope
		if conn.ReadJSON(&in) != nil {
			return
		}
		conn.SetReadDeadline(time.Now().Add(appPushWait))
		switch in.T {
		case "ack":
			var d struct {
				ID int64 `json:"id"`
			}
			if json.Unmarshal(in.D, &d) == nil {
				s.appPush.ack(sid, d.ID)
			}
		case "off": // notifications were switched off in the app's settings
			s.db.Exec(`DELETE FROM push_subscriptions WHERE endpoint=?`, appPushPrefix+itoa(sid))
			s.appPush.forget(sid)
			return
		}
	}
}
