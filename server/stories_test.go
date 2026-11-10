package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// callList runs an authed handler whose answer is a JSON array.
func callList(t *testing.T, s *Server, fn func(http.ResponseWriter, *http.Request, *User) error, uid int64, vals map[string]string) (int, []map[string]any) {
	t.Helper()
	r := httptest.NewRequest("GET", "/x", nil)
	for k, v := range vals {
		r.SetPathValue(k, v)
	}
	w := httptest.NewRecorder()
	u, err := s.userByID(uid)
	if err != nil {
		t.Fatal(err)
	}
	if err := fn(w, r, u); err != nil {
		if e, ok := err.(*apiError); ok {
			return e.Status, nil
		}
		t.Fatal(err)
	}
	var out []map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("not a list: %s", w.Body.String())
	}
	return w.Code, out
}

func TestStoriesAudienceViewsLikesAndReplies(t *testing.T) {
	s, _ := newChatTestServer(t)                                                                                  // users 1 and 2 talk 1:1
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('omid','Omid','x',0)`) // 3: a stranger
	upload := func(uid int64, kind string) string {
		id := randomHex(16)
		if _, err := s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, created_at) VALUES(?,?,?,?,?,?,?)`,
			id, uid, kind, "image/jpeg", "a.jpg", 10, nowMs()); err != nil {
			t.Fatal(err)
		}
		return id
	}
	post := func(uid int64, kind, audience string) (int, map[string]any) {
		return call(t, s, s.handleCreateStory, uid, "POST", "/x",
			`{"mediaId":"`+upload(uid, kind)+`","caption":"hi","audience":"`+audience+`"}`, nil)
	}

	if code, _ := post(1, "file", ""); code != 400 {
		t.Fatal("a document became a story")
	}
	if code, _ := call(t, s, s.handleCreateStory, 1, "POST", "/x", `{"mediaId":"`+upload(2, "image")+`"}`, nil); code != 400 {
		t.Fatal("a story was made from someone else's file")
	}
	code, st := post(1, "image", "")
	if code != 201 || st["audience"] != "contacts" {
		t.Fatalf("create: %d %v", code, st)
	}
	sid := map[string]string{"id": itoa(int64(st["id"].(float64)))}

	groups := func(uid int64) []map[string]any {
		_, g := callList(t, s, s.handleListStories, uid, nil)
		return g
	}
	if g := groups(2); len(g) != 1 || g[0]["user"].(map[string]any)["id"].(float64) != 1 {
		t.Fatalf("the 1:1 contact should see one group: %v", g)
	}
	if g := groups(3); len(g) != 0 {
		t.Fatalf("a stranger saw a contacts story: %v", g)
	}
	if code, _ := call(t, s, s.handleViewStory, 3, "POST", "/x", "", sid); code != 404 {
		t.Fatal("a stranger could open a contacts story")
	}

	call(t, s, s.handleViewStory, 2, "POST", "/x", "", sid)
	call(t, s, s.handleViewStory, 2, "POST", "/x", "", sid) // counted once
	if g := groups(2); g[0]["stories"].([]any)[0].(map[string]any)["seen"] != true {
		t.Fatal("a watched story is not marked seen")
	}
	if code, _ := callList(t, s, s.handleStoryViewers, 2, sid); code != 404 {
		t.Fatal("only the author may list the viewers")
	}
	call(t, s, s.handleLikeStory, 2, "PUT", "/x", `{"liked":true}`, sid)
	_, viewers := callList(t, s, s.handleStoryViewers, 1, sid)
	if len(viewers) != 1 || viewers[0]["liked"] != true {
		t.Fatalf("viewers %v", viewers)
	}
	own := groups(1)[0]["stories"].([]any)[0].(map[string]any)
	if own["views"].(float64) != 1 || own["likes"].(float64) != 1 {
		t.Fatalf("author counts %v", own)
	}

	code, m := call(t, s, s.handleReplyStory, 2, "POST", "/x", `{"text":"nice"}`, sid)
	if code != 201 || m["story"].(map[string]any)["id"].(float64) != st["id"].(float64) {
		t.Fatalf("reply: %d %v", code, m)
	}
	if code, _ := call(t, s, s.handleReplyStory, 1, "POST", "/x", `{"text":"me"}`, sid); code != 400 {
		t.Fatal("the author replied to their own story")
	}

	// "Everyone" reaches people without a chat.
	if code, _ := post(3, "image", "everyone"); code != 201 {
		t.Fatal("everyone story")
	}
	if g := groups(1); len(g) != 2 || g[0]["user"].(map[string]any)["id"].(float64) != 1 {
		t.Fatalf("own stories first, then the stranger's public one: %v", g)
	}

	// Only the author (or an admin) deletes; the file goes with the story.
	if code, _ := call(t, s, s.handleDeleteStory, 2, "DELETE", "/x", "", sid); code != 403 {
		t.Fatal("someone else deleted the story")
	}
	mediaID := own["media"].(map[string]any)["id"].(string)
	if code, _ := call(t, s, s.handleDeleteStory, 1, "DELETE", "/x", "", sid); code != 200 {
		t.Fatal("delete")
	}
	if _, err := s.mediaByID(mediaID); err == nil {
		t.Fatal("the deleted story's file stayed")
	}
	if g := groups(2); len(g) != 1 {
		t.Fatalf("after delete the contact sees only the public story: %v", g)
	}

	// A day later it is gone.
	s.db.Exec(`UPDATE stories SET expires_at=?`, nowMs()-1)
	if g := groups(1); len(g) != 0 {
		t.Fatalf("an expired story is still listed: %v", g)
	}
	s.expireStories()
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM stories`).Scan(&n)
	if n == 0 {
		t.Fatal("an expired story left the author's archive at once")
	}
	s.db.Exec(`UPDATE stories SET expires_at=?`, nowMs()-storyArchive.Milliseconds()-1)
	s.expireStories()
	s.db.QueryRow(`SELECT COUNT(*) FROM stories`).Scan(&n)
	if n != 0 {
		t.Fatal("expired stories were not removed")
	}
	// The reply stays and still says what it answered.
	var story string
	s.db.QueryRow(`SELECT story FROM messages WHERE text='nice'`).Scan(&story)
	if !strings.Contains(story, `"kind":"image"`) {
		t.Fatalf("reply lost its story: %q", story)
	}
}

func TestPushSkipsTheDeviceShowingTheChat(t *testing.T) {
	s, chat := newChatTestServer(t)
	c := &Client{hub: s.hub, userID: 2, session: 7, send: make(chan []byte, 8)}
	s.hub.add(c)
	if s.hub.viewing(2, 7, chat) {
		t.Fatal("viewing before saying so")
	}
	s.dispatchWS(c, wsEnvelope{T: "view", D: json.RawMessage(`{"chatId":` + itoa(chat) + `}`)})
	if !s.hub.viewing(2, 7, chat) || s.hub.viewing(2, 8, chat) || s.hub.viewing(2, 7, chat+1) {
		t.Fatal("viewing should match this device and this chat only")
	}
	c.viewAt.Store(nowMs() - viewFresh.Milliseconds() - 1)
	if s.hub.viewing(2, 7, chat) {
		t.Fatal("a stale view (a frozen page) still blocks the banner")
	}
	s.dispatchWS(c, wsEnvelope{T: "view", D: json.RawMessage(`{"chatId":0}`)})
	if s.hub.viewing(2, 7, chat) {
		t.Fatal("leaving the chat did not count")
	}
}
