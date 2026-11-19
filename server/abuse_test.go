package main

import "testing"

// Side doors around a chat's rules: forwards and scheduled messages follow the same rules as a
// typed message, and an admin can't hand out or take away more than they may.

func lockGroup(t *testing.T, s *Server, gid int64) {
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"perms":{"send":false,"media":false,"voice":false,"links":false,"polls":false,"invite":false}}`, map[string]string{"id": itoa(gid)})
}

func TestForwardFollowsTargetRules(t *testing.T) {
	s, gid := newGroupServer(t)
	lockGroup(t, s, gid)
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at) VALUES('group','Mine',3,0)`)
	mine, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,3,'owner',0)`, mine)
	src, _ := s.insertMessage(mine, 3, "text", "spam", "", 0, "")
	if code, _ := call(t, s, s.handleForward, 3, "POST", "/x", `{"ids":[`+itoa(src.ID)+`],"to":[`+itoa(gid)+`]}`, nil); code != 403 {
		t.Fatalf("a member forwarded into a group where only admins write: %d", code)
	}
	// The owner still can.
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'member',0)`, mine)
	if _, out := call(t, s, s.handleForward, 1, "POST", "/x", `{"ids":[`+itoa(src.ID)+`],"to":[`+itoa(gid)+`]}`, nil); out["count"] != float64(1) {
		t.Fatalf("the owner could not forward: %v", out)
	}

	// Someone blocked can't forward into the blocker's private chat.
	res, _ = s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at) VALUES('direct','',1,0)`)
	dm, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'member',0),(?,2,'member',0)`, dm, dm)
	call(t, s, s.handleBlock, 1, "POST", "/x", "", map[string]string{"id": "2"})
	msg, _ := s.insertMessage(gid, 2, "text", "hi", "", 0, "")
	if code, _ := call(t, s, s.handleForward, 2, "POST", "/x", `{"ids":[`+itoa(msg.ID)+`],"to":[`+itoa(dm)+`]}`, nil); code != 403 {
		t.Fatalf("a blocked person forwarded to the blocker: %d", code)
	}
}

func TestScheduledFollowsChatRules(t *testing.T) {
	s, gid := newGroupServer(t)
	gv := map[string]string{"id": itoa(gid)}
	body := `{"text":"later","sendAt":` + itoa(nowMs()+60_000) + `}`
	// Allowed at first, then the group is locked before it goes out.
	if code, _ := call(t, s, s.handleCreateScheduled, 3, "POST", "/x", body, gv); code != 201 {
		t.Fatalf("scheduling refused: %d", code)
	}
	var sid int64
	s.db.QueryRow(`SELECT id FROM scheduled WHERE sender_id=3`).Scan(&sid)
	lockGroup(t, s, gid)
	call(t, s, s.handleSendScheduledNow, 3, "POST", "/x", "", map[string]string{"id": itoa(sid)})
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND sender_id=3 AND text='later'`, gid).Scan(&n)
	if n != 0 {
		t.Fatal("a scheduled message went out into a locked group")
	}
	if code, _ := call(t, s, s.handleCreateScheduled, 3, "POST", "/x", body, gv); code != 403 {
		t.Fatalf("scheduling into a locked group allowed: %d", code)
	}
}

func TestAdminCannotEscalateOrStripAdmins(t *testing.T) {
	s, gid := newGroupServer(t)
	mv := func(uid int64) map[string]string { return map[string]string{"id": itoa(gid), "uid": itoa(uid)} }
	call(t, s, s.handleUpdateMember, 1, "PATCH", "/x", `{"role":"admin","rights":{"promote":true}}`, mv(2))
	call(t, s, s.handleUpdateMember, 1, "PATCH", "/x", `{"role":"admin"}`, mv(3))
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('sock','Sock','x',0)`)
	var sock int64
	s.db.QueryRow(`SELECT id FROM users WHERE username='sock'`).Scan(&sock)
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,?,'member',0)`, gid, sock)

	// The default rights are cut down to what the promoter has.
	call(t, s, s.handleUpdateMember, 2, "PATCH", "/x", `{"role":"admin"}`, mv(sock))
	if _, r, _ := s.member(gid, sock); r != "admin" {
		t.Fatalf("a promote-right admin could not make an admin: %q", r)
	}
	if s.can(gid, sock, "ban") || s.can(gid, sock, "delete") {
		t.Fatal("a new admin got rights the promoter does not have")
	}
	// Another admin's role is the owner's to change.
	if code, _ := call(t, s, s.handleUpdateMember, 2, "PATCH", "/x", `{"role":"member"}`, mv(3)); code != 403 {
		t.Fatalf("an admin demoted another admin: %d", code)
	}
	if _, r, _ := s.member(gid, 3); r != "admin" {
		t.Fatal("the owner's admin lost the role")
	}
	if code, _ := call(t, s, s.handleUpdateMember, 1, "PATCH", "/x", `{"role":"member"}`, mv(3)); code != 200 {
		t.Fatalf("the owner could not demote: %d", code)
	}
}

func TestAdminWithCallsRightRunsGroupCalls(t *testing.T) {
	s, gid := newGroupServer(t)
	mv := func(uid int64) map[string]string { return map[string]string{"id": itoa(gid), "uid": itoa(uid)} }
	call(t, s, s.handleUpdateMember, 1, "PATCH", "/x", `{"role":"admin","rights":{"calls":true}}`, mv(2))
	call(t, s, s.handleUpdateMember, 1, "PATCH", "/x", `{"role":"admin","rights":{"pin":true}}`, mv(3))
	g := newGroupCalls(s)
	if ok, admin := g.access(gid, 0, 1, nil); !ok || !admin {
		t.Fatal("the owner may not run a call")
	}
	if ok, admin := g.access(gid, 0, 2, nil); !ok || !admin {
		t.Fatal("an admin with the calls right may not run a call")
	}
	if ok, admin := g.access(gid, 0, 3, nil); !ok || admin {
		t.Fatal("an admin without the calls right runs a call")
	}
}
