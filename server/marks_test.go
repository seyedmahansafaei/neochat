package main

import (
	"testing"
)

func TestMentionsReactionsUnreadMarkAndWallpaper(t *testing.T) {
	s, direct := newChatTestServer(t) // owner (1) and sara (2)
	s.db.Exec(`UPDATE users SET username='sara' WHERE id=2`)
	gid := int64(0)
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, created_at) VALUES('group','Team',0)`)
	gid, _ = res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0),(?,2,'member',0)`, gid, gid)

	mine, _ := s.insertMessage(gid, 2, "text", "my question", "", 0, "")
	s.insertMessage(gid, 1, "text", "hey @Sara look", "", 0, "")         // a mention (any case)
	s.insertMessage(gid, 1, "text", "@saraX is someone else", "", 0, "") // not a mention
	s.insertMessage(gid, 1, "text", "answer", "", mine.ID, "")           // a reply to her = a mention
	s.insertMessage(gid, 1, "text", "plain", "", 0, "")

	c, err := s.chatView(gid, 2)
	if err != nil {
		t.Fatal(err)
	}
	if c.Mentions != 2 {
		t.Fatalf("mentions in the list: want 2, got %d", c.Mentions)
	}
	gv := map[string]string{"id": itoa(gid)}
	_, marks := call(t, s, s.handleChatMarks, 2, "GET", "/x?after="+itoa(mine.ID), "", gv)
	if n := len(marks["mentions"].([]any)); n != 2 {
		t.Fatalf("mention ids: %v", marks)
	}

	// Reactions: new for the author until seen; the author's own reaction never counts.
	call(t, s, s.handleReaction, 1, "PUT", "/x", `{"emoji":"❤️"}`, map[string]string{"id": itoa(mine.ID)})
	call(t, s, s.handleReaction, 2, "PUT", "/x", `{"emoji":"❤️"}`, map[string]string{"id": itoa(mine.ID)})
	if c, _ := s.chatView(gid, 2); c.Reactions != 1 {
		t.Fatalf("unseen reactions: %d", c.Reactions)
	}
	call(t, s, s.handleReactionsSeen, 2, "POST", "/x", `{"messageIds":[`+itoa(mine.ID)+`]}`, gv)
	if c, _ := s.chatView(gid, 2); c.Reactions != 0 {
		t.Fatal("seen reactions still counted")
	}
	// Someone else marking can't clear them; a changed reaction is new again.
	call(t, s, s.handleReaction, 1, "PUT", "/x", `{"emoji":"👍"}`, map[string]string{"id": itoa(mine.ID)})
	call(t, s, s.handleReactionsSeen, 1, "POST", "/x", `{"messageIds":[`+itoa(mine.ID)+`]}`, gv)
	if c, _ := s.chatView(gid, 2); c.Reactions != 1 {
		t.Fatal("a changed reaction should be new to the author")
	}

	// Reading clears mentions and a hand-made unread mark.
	call(t, s, s.handlePrefs, 2, "PATCH", "/x", `{"unreadMark":true}`, gv)
	if c, _ := s.chatView(gid, 2); !c.UnreadMark {
		t.Fatal("unread mark not set")
	}
	last, _ := s.insertMessage(gid, 1, "text", "end", "", 0, "")
	call(t, s, s.handleRead, 2, "POST", "/x", `{"messageId":`+itoa(last.ID)+`}`, gv)
	if c, _ := s.chatView(gid, 2); c.UnreadMark || c.Mentions != 0 {
		t.Fatalf("after reading: mark %v mentions %d", c.UnreadMark, c.Mentions)
	}

	// Wallpaper: for both people in a private chat, validated.
	dv := map[string]string{"id": itoa(direct)}
	if code, _ := call(t, s, s.handleWallpaper, 1, "PUT", "/x", `{"kind":"color","color":"red"}`, dv); code != 400 {
		t.Fatal("a bad color was accepted")
	}
	if code, _ := call(t, s, s.handleWallpaper, 1, "PUT", "/x", `{"kind":"photo","media":"`+randomHex(16)+`"}`, dv); code != 400 {
		t.Fatal("a photo that is not mine was accepted")
	}
	call(t, s, s.handleWallpaper, 1, "PUT", "/x", `{"kind":"color","color":"#1E2A38","dim":200,"forBoth":true}`, dv)
	for _, uid := range []int64{1, 2} {
		c, _ := s.chatView(direct, uid)
		if c.Wallpaper != `{"kind":"color","color":"#1e2a38","dim":80}` {
			t.Fatalf("wallpaper for %d: %q", uid, c.Wallpaper)
		}
	}
	call(t, s, s.handleWallpaper, 2, "PUT", "/x", `{"kind":""}`, dv)
	if a, _ := s.chatView(direct, 2); a.Wallpaper != "" {
		t.Fatal("reset did not clear")
	}
	if b, _ := s.chatView(direct, 1); b.Wallpaper == "" {
		t.Fatal("a reset just for me cleared the other side too")
	}
}

func TestProfileTabsVoiceMusicFilesAndCommonGroups(t *testing.T) {
	s, direct := newChatTestServer(t)
	add := func(kind string) {
		id := randomHex(16)
		s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, created_at) VALUES(?,1,?,?,?,1,0)`, id, kind, "audio/mp4", "x", 0)
		s.insertMessage(direct, 1, kind, "", id, 0, "")
	}
	add("voice")
	add("voice")
	add("audio")
	add("file")
	dv := map[string]string{"id": itoa(direct)}
	for typ, want := range map[string]int{"voice": 2, "music": 1, "files": 1} {
		_, r := call(t, s, s.handleShared, 1, "GET", "/x?type="+typ, "", dv)
		if n := len(r["items"].([]any)); n != want {
			t.Fatalf("%s: want %d, got %d", typ, want, n)
		}
	}
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, created_at) VALUES('group','Both',0)`)
	gid, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0),(?,2,'member',0)`, gid, gid)
	res, _ = s.db.Exec(`INSERT INTO chats(type, title, created_at) VALUES('group','Only me',0)`)
	solo, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0)`, solo)
	_, groups := callList(t, s, s.handleCommonGroups, 1, map[string]string{"id": "2"})
	if len(groups) != 1 || groups[0]["title"] != "Both" {
		t.Fatalf("common groups: %v", groups)
	}
}
