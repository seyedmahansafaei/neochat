package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestFormattingQuotesAlbumsAndEdits(t *testing.T) {
	s, chat := newChatTestServer(t)
	cv := map[string]string{"id": itoa(chat)}
	// UTF-16 offsets: "سلام دنیا" is 9 units; bold on the second word.
	code, m := call(t, s, s.handleSendMessage, 1, "POST", "/x",
		`{"text":"سلام دنیا","entities":[{"t":"b","o":5,"l":4},{"t":"link","o":0,"l":4,"u":"https://example.com"}]}`, cv)
	if code != 201 || !strings.Contains(string(mustJSON(m["entities"])), `"t":"b"`) {
		t.Fatalf("formatted send: %d %v", code, m)
	}
	for _, bad := range []string{
		`{"text":"hi","entities":[{"t":"b","o":0,"l":5}]}`,                              // past the end
		`{"text":"hi","entities":[{"t":"blink","o":0,"l":1}]}`,                          // unknown kind
		`{"text":"hi","entities":[{"t":"link","o":0,"l":2,"u":"javascript:alert(1)"}]}`, // unsafe link
	} {
		if code, _ := call(t, s, s.handleSendMessage, 1, "POST", "/x", bad, cv); code != 400 {
			t.Fatalf("accepted bad formatting %s", bad)
		}
	}

	// A quoted reply keeps the quote; a reply to another chat the sender is in is kept too.
	first := int64(m["id"].(float64))
	_, r := call(t, s, s.handleSendMessage, 2, "POST", "/x", `{"text":"yes","replyTo":`+itoa(first)+`,"quote":"دنیا"}`, cv)
	if r["quote"] != "دنیا" {
		t.Fatalf("quote: %v", r)
	}
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, created_at) VALUES('group','G',0)`)
	gid, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0)`, gid)
	_, x := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"text":"about that","replyTo":`+itoa(first)+`}`, map[string]string{"id": itoa(gid)})
	if rp, ok := x["reply"].(map[string]any); !ok || rp["chatId"].(float64) != float64(chat) {
		t.Fatalf("cross-chat reply: %v", x)
	}
	// ...but not to a chat the sender is not in.
	res, _ = s.db.Exec(`INSERT INTO chats(type, title, created_at) VALUES('group','Secret',0)`)
	secret, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,2,'owner',0)`, secret)
	hidden, _ := s.insertMessage(secret, 2, "text", "hidden", "", 0, "")
	_, y := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"text":"peek","replyTo":`+itoa(hidden.ID)+`}`, map[string]string{"id": itoa(gid)})
	if y["reply"] != nil {
		t.Fatal("replied to a message of a chat the sender is not in")
	}

	// Albums: photos sent together share the id; a text-only message cannot carry one.
	photo := func() string {
		id := randomHex(16)
		s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, created_at) VALUES(?,1,'image','image/jpeg','p.jpg',1,0)`, id)
		return id
	}
	_, a := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"mediaId":"`+photo()+`","album":"al1"}`, cv)
	_, b := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"text":"x","album":"al1"}`, cv)
	if a["album"] != "al1" || b["album"] != nil {
		t.Fatalf("album: %v / %v", a["album"], b["album"])
	}

	// Editing can replace the photo with another photo, not with a file.
	aid := map[string]string{"id": itoa(int64(a["id"].(float64)))}
	p2 := photo()
	if code, e := call(t, s, s.handleEditMessage, 1, "PATCH", "/x", `{"text":"new","mediaId":"`+p2+`"}`, aid); code != 200 || e["media"].(map[string]any)["id"] != p2 {
		t.Fatalf("replace photo: %d %v", code, e)
	}
	doc := randomHex(16)
	s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, created_at) VALUES(?,1,'file','application/pdf','d.pdf',1,0)`, doc)
	if code, _ := call(t, s, s.handleEditMessage, 1, "PATCH", "/x", `{"text":"new","mediaId":"`+doc+`"}`, aid); code != 400 {
		t.Fatal("a photo was replaced by a document")
	}

	// Silent sends are marked.
	if _, sm := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"text":"shh","silent":true}`, cv); sm["silent"] != true {
		t.Fatal("silent flag lost")
	}
}

func TestBlockingDraftsSearchReadersAndScheduled(t *testing.T) {
	s, chat := newChatTestServer(t)
	cv := map[string]string{"id": itoa(chat)}
	s.db.Exec(`UPDATE users SET avatar='abc' WHERE id=1`)

	// Blocking: sara (2) blocks owner (1); owner can't message her and no longer sees her photo.
	call(t, s, s.handleBlock, 2, "POST", "/x", "", map[string]string{"id": "1"})
	if code, e := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"text":"hi"}`, cv); code != 403 || e["error"] != "blocked" {
		t.Fatalf("blocked send: %d %v", code, e)
	}
	sara, _ := s.userByID(2)
	s.db.Exec(`UPDATE users SET avatar='sara-photo' WHERE id=2`)
	sara, _ = s.userByID(2)
	if p := s.public(sara, 1); p.Avatar != "" || !p.LastSeenHidden {
		t.Fatalf("the blocker's photo/last seen leaked: %+v", p)
	}
	owner, _ := s.userByID(1)
	if p := s.public(owner, 2); !p.Blocked {
		t.Fatal("the blocker should see the person as blocked")
	}
	_, list := callList(t, s, s.handleBlockedList, 2, nil)
	if len(list) != 1 {
		t.Fatalf("blocked list %v", list)
	}
	call(t, s, s.handleBlock, 2, "DELETE", "/x", "", map[string]string{"id": "1"})
	if code, _ := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"text":"hi again"}`, cv); code != 201 {
		t.Fatal("unblocking did not restore messages")
	}

	// Drafts are kept for every device and cleared by sending.
	call(t, s, s.handleDraft, 1, "PUT", "/x", `{"text":"half written"}`, cv)
	if c, _ := s.chatView(chat, 1); c.Draft != "half written" {
		t.Fatalf("draft %q", c.Draft)
	}
	call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"text":"done"}`, cv)
	if c, _ := s.chatView(chat, 1); c.Draft != "" {
		t.Fatal("sending did not clear the draft")
	}

	// Search inside the chat, with LIKE wildcards taken literally.
	s.insertMessage(chat, 2, "text", "100% sure", "", 0, "")
	s.insertMessage(chat, 2, "text", "1000 sure", "", 0, "")
	_, r := call(t, s, s.handleChatSearch, 1, "GET", "/x?q="+"100%25", "", cv)
	if n := len(r["messages"].([]any)); n != 1 {
		t.Fatalf("search for 100%%: %d results", n)
	}

	// Readers: who read my message and when.
	mine, _ := s.insertMessage(chat, 1, "text", "read me", "", 0, "")
	call(t, s, s.handleRead, 2, "POST", "/x", `{"messageId":`+itoa(mine.ID)+`}`, cv)
	_, readers := callList(t, s, s.handleReaders, 1, map[string]string{"id": itoa(mine.ID)})
	if len(readers) != 1 || readers[0]["readAt"].(float64) <= 0 {
		t.Fatalf("readers %v", readers)
	}

	// Scheduled: refused in the past, sent when due, a daily one stays for tomorrow.
	if code, _ := call(t, s, s.handleCreateScheduled, 1, "POST", "/x", `{"text":"late","sendAt":1}`, cv); code != 400 {
		t.Fatal("a time in the past was accepted")
	}
	at := nowMs() + 60_000
	call(t, s, s.handleCreateScheduled, 1, "POST", "/x", `{"text":"once","sendAt":`+itoa(at)+`}`, cv)
	call(t, s, s.handleCreateScheduled, 1, "POST", "/x", `{"text":"every day","sendAt":`+itoa(at)+`,"repeat":"daily"}`, cv)
	s.db.Exec(`UPDATE scheduled SET send_at=?`, nowMs()-1)
	s.sendDueScheduled()
	var sent int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND text IN ('once','every day')`, chat).Scan(&sent)
	var left int
	var next int64
	s.db.QueryRow(`SELECT COUNT(*), COALESCE(MAX(send_at),0) FROM scheduled`).Scan(&left, &next)
	if sent != 2 || left != 1 || next < nowMs()+dayMs-60_000 {
		t.Fatalf("sent %d, left %d, next in %d ms", sent, left, next-nowMs())
	}
}

func TestMutedGroupStillGetsMentions(t *testing.T) {
	s, _ := newChatTestServer(t)
	s.db.Exec(`UPDATE users SET username='sara' WHERE id=2`)
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, created_at) VALUES('group','G',0)`)
	gid, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at,muted) VALUES(?,1,'owner',0,0),(?,2,'member',0,1)`, gid, gid)
	s.db.Exec(`INSERT INTO sessions(token_hash,user_id,created_at,last_used) VALUES('h',2,0,0)`)
	// The app's kind of subscription: a browser one with made-up keys is removed on the first push.
	s.db.Exec(`INSERT INTO push_subscriptions(user_id,session_id,endpoint,p256dh,auth,created_at) VALUES(2,1,'app:1','','',0)`)
	m1, _ := s.insertMessage(gid, 1, "text", "hello all", "", 0, "")
	m2, _ := s.insertMessage(gid, 1, "text", "ping @Sara!", "", 0, "")
	m3, _ := s.insertMessage(gid, 1, "text", "@sarah is not her", "", 0, "")
	if n := len(s.mentionedMutedSubs(m1)); n != 0 {
		t.Fatal("a plain message reached a muted member")
	}
	if n := len(s.mentionedMutedSubs(m2)); n != 1 {
		t.Fatal("a mention did not reach the muted member")
	}
	if n := len(s.mentionedMutedSubs(m3)); n != 0 {
		t.Fatal("@sarah counted as @sara")
	}
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}
