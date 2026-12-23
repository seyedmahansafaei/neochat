package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type appEvent struct {
	T string `json:"t"`
	D struct {
		ID   int64       `json:"id"`
		Tag  string      `json:"tag"`
		Note pushPayload `json:"note"`
	} `json:"d"`
}

func appPhone(t *testing.T, url, token string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(url, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	c.WriteJSON(map[string]any{"t": "auth", "d": map[string]string{"token": token, "lang": "fa"}})
	return c
}

func appNext(t *testing.T, c *websocket.Conn, want string) appEvent {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	var ev appEvent
	if err := c.ReadJSON(&ev); err != nil {
		t.Fatalf("waiting for %s: %v", want, err)
	}
	if ev.T != want {
		t.Fatalf("want %s, got %+v", want, ev)
	}
	return ev
}

func appPushServer(t *testing.T) (*Server, string) {
	s := newCallTestServer(t)
	if _, err := s.db.Exec(`INSERT INTO sessions(token_hash, user_id, created_at, last_used) VALUES(?,2,?,?)`, sha256Hex("tok"), nowMs(), nowMs()); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(http.HandlerFunc(s.handlePushStream))
	t.Cleanup(ts.Close)
	return s, ts.URL
}

// The phone hears a call without looking online, and stops ringing when the caller gives up.
func TestAppPushRingsAndCancels(t *testing.T) {
	s, url := appPushServer(t)
	phone := appPhone(t, url, "tok")
	defer phone.Close()
	appNext(t, phone, "ready")
	if s.hub.online(2) {
		t.Fatal("the notification connection must not show the person online")
	}
	if !s.hasPush(2) {
		t.Fatal("the phone must count as reachable")
	}
	caller := &Client{hub: s.hub, userID: 1, session: 99, send: make(chan []byte, 64)}
	s.hub.add(caller)
	s.calls.invite(caller, 2, false, "r")
	id := nextEvent(t, caller, "call_created")["callId"].(string)
	n := appNext(t, phone, "push")
	if !n.D.Note.Ring || n.D.Note.Title != "Caller" || !strings.Contains(n.D.Note.Body, "تماس ورودی") {
		t.Fatalf("ring: %+v", n)
	}
	s.calls.finish(id, 1, "ended")
	if ev := appNext(t, phone, "cancel"); ev.D.Tag != n.D.Note.Tag {
		t.Fatalf("cancel: %+v", ev)
	}
}

// A note is kept until the phone acknowledges it, so a dropped connection loses nothing.
func TestAppPushResendsUntilAcknowledged(t *testing.T) {
	s, url := appPushServer(t)
	phone := appPhone(t, url, "tok")
	appNext(t, phone, "ready")
	s.pushService(2, "one", "یک")
	first := appNext(t, phone, "push")
	phone.Close()
	s.pushService(2, "two", "دو")

	phone = appPhone(t, url, "tok")
	defer phone.Close()
	appNext(t, phone, "ready")
	if again := appNext(t, phone, "push"); again.D.ID != first.D.ID || again.D.Note.Body != "یک" {
		t.Fatalf("resend: %+v", again)
	}
	second := appNext(t, phone, "push")
	if second.D.Note.Body != "دو" {
		t.Fatalf("second: %+v", second)
	}
	phone.WriteJSON(map[string]any{"t": "ack", "d": map[string]int64{"id": first.D.ID}})
	phone.WriteJSON(map[string]any{"t": "ack", "d": map[string]int64{"id": second.D.ID}})
	phone.WriteJSON(map[string]any{"t": "off"})
	for i := 0; s.hasPush(2) && i < 100; i++ {
		time.Sleep(20 * time.Millisecond)
	}
	if s.hasPush(2) {
		t.Fatal("switching notifications off must remove the subscription")
	}
}

func TestAppPushRefusesBadToken(t *testing.T) {
	_, url := appPushServer(t)
	phone := appPhone(t, url, "wrong")
	defer phone.Close()
	appNext(t, phone, "auth_error")
}
