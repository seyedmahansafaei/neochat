package main

import (
	"testing"

	"golang.org/x/crypto/bcrypt"
)

// a group: owner 1, member 2 (sara), member 3 (omid)
func newGroupServer(t *testing.T) (*Server, int64) {
	s, _ := newChatTestServer(t)
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('omid','Omid','x',0)`)
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at) VALUES('group','Team',1,0)`)
	gid, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0),(?,2,'member',0),(?,3,'member',0)`, gid, gid, gid)
	return s, gid
}

func TestRightsPermissionsSlowModeRulesAndRestrictions(t *testing.T) {
	s, gid := newGroupServer(t)
	gv := map[string]string{"id": itoa(gid)}
	send := func(uid int64, body string) (int, map[string]any) {
		return call(t, s, s.handleSendMessage, uid, "POST", "/x", body, gv)
	}

	// Members may not send links once the owner turns them off; admins still can.
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"perms":{"send":true,"media":true,"voice":true,"links":false,"polls":true,"invite":true}}`, gv)
	if code, e := send(2, `{"text":"see https://example.com"}`); code != 403 || e["error"] != "restricted" {
		t.Fatalf("link allowed: %d %v", code, e)
	}
	// An admin without the "delete" right can't remove others' messages; with it they can.
	call(t, s, s.handleUpdateMember, 1, "PATCH", "/x", `{"role":"admin","rights":{"ban":true}}`, map[string]string{"id": itoa(gid), "uid": "2"})
	m, _ := s.insertMessage(gid, 3, "text", "spam", "", 0, "")
	if code, _ := call(t, s, s.handleDeleteMessage, 2, "DELETE", "/x", "", map[string]string{"id": itoa(m.ID)}); code != 403 {
		t.Fatal("an admin without the delete right deleted a message")
	}
	if code, _ := send(2, `{"text":"admins may link https://example.com"}`); code != 201 {
		t.Fatal("an admin was held to member permissions")
	}
	// An admin cannot hand out rights they don't have (no "promote").
	if code, _ := call(t, s, s.handleUpdateMember, 2, "PATCH", "/x", `{"role":"admin"}`, map[string]string{"id": itoa(gid), "uid": "3"}); code != 403 {
		t.Fatal("an admin without promote made an admin")
	}

	// Slow mode: a member waits between messages (the earlier "spam" was long ago).
	s.db.Exec(`UPDATE messages SET created_at=0 WHERE id=?`, m.ID)
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"slowMode":60}`, gv)
	if code, _ := send(3, `{"text":"one"}`); code != 201 {
		t.Fatal("first message in slow mode refused")
	}
	if code, e := send(3, `{"text":"two"}`); code != 429 || e["error"] != "slow_mode" {
		t.Fatalf("slow mode not applied: %d %v", code, e)
	}
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"slowMode":0}`, gv)

	// Restriction for a time, lifted by an admin with the ban right.
	until := nowMs() + 3600_000
	call(t, s, s.handleUpdateMember, 2, "PATCH", "/x", `{"restrictUntil":`+itoa(until)+`}`, map[string]string{"id": itoa(gid), "uid": "3"})
	if code, _ := send(3, `{"text":"hello"}`); code != 403 {
		t.Fatal("a restricted member could send")
	}
	call(t, s, s.handleUpdateMember, 2, "PATCH", "/x", `{"restrictUntil":0}`, map[string]string{"id": itoa(gid), "uid": "3"})

	// Rules must be accepted first; new rules are accepted again.
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"rules":"Be kind"}`, gv)
	if code, e := send(3, `{"text":"hi"}`); code != 403 || e["error"] != "rules" {
		t.Fatalf("rules not required: %d %v", code, e)
	}
	call(t, s, s.handleAcceptRules, 3, "POST", "/x", "", gv)
	if code, _ := send(3, `{"text":"hi"}`); code != 201 {
		t.Fatal("accepted rules still blocked")
	}

	// Member tag shows in the members list; the log has the actions.
	call(t, s, s.handleUpdateMember, 1, "PATCH", "/x", `{"title":"Support"}`, map[string]string{"id": itoa(gid), "uid": "3"})
	_, members := callList(t, s, s.handleMembers, 1, gv)
	found := false
	for _, mm := range members {
		if mm["title"] == "Support" {
			found = true
		}
	}
	if !found {
		t.Fatal("member tag missing")
	}
	_, log := callList(t, s, s.handleAdminLog, 1, gv)
	if len(log) < 5 {
		t.Fatalf("admin log too short: %d", len(log))
	}
	if code, _ := callList(t, s, s.handleAdminLog, 3, gv); code != 403 {
		t.Fatal("a member read the admin log")
	}

	// Ownership moves with the right password only.
	hash, _ := bcrypt.GenerateFromPassword([]byte("secret-pass"), 4)
	s.db.Exec(`UPDATE users SET password_hash=? WHERE id=1`, string(hash))
	if code, _ := call(t, s, s.handleTransfer, 1, "POST", "/x", `{"userId":3,"password":"nope"}`, gv); code != 403 {
		t.Fatal("transfer without the password")
	}
	call(t, s, s.handleTransfer, 1, "POST", "/x", `{"userId":3,"password":"secret-pass"}`, gv)
	if _, role, _ := s.member(gid, 3); role != "owner" {
		t.Fatal("transfer did not make the new owner")
	}
	if _, role, _ := s.member(gid, 1); role != "admin" {
		t.Fatal("the old owner should stay as an admin")
	}
}

func TestTopicsPollsChecklistsLinksAndCommunities(t *testing.T) {
	s, gid := newGroupServer(t)
	gv := map[string]string{"id": itoa(gid)}

	// Topics: messages carry their topic; a closed topic takes messages only from admins.
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"forum":true}`, gv)
	_, tp := call(t, s, s.handleCreateTopic, 2, "POST", "/x", `{"title":"Design","icon":"🎨"}`, gv)
	tid := int64(tp["id"].(float64))
	_, m := call(t, s, s.handleSendMessage, 3, "POST", "/x", `{"text":"in design","topicId":`+itoa(tid)+`}`, gv)
	if m["topicId"].(float64) != float64(tid) {
		t.Fatalf("topic lost %v", m)
	}
	call(t, s, s.handleUpdateTopic, 1, "PATCH", "/x", `{"closed":true}`, map[string]string{"tid": itoa(tid)})
	if code, _ := call(t, s, s.handleSendMessage, 3, "POST", "/x", `{"text":"late","topicId":`+itoa(tid)+`}`, gv); code != 403 {
		t.Fatal("wrote into a closed topic")
	}

	// A quiz: the answer stays hidden until I vote; one vote only.
	_, q := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"poll":{"q":"2+2?","opts":["3","4"],"quiz":true,"correct":[1],"expl":"math"}}`, gv)
	if ex := q["extra"].(map[string]any); ex["correct"] != nil {
		t.Fatal("quiz answer leaked before voting")
	}
	qv := map[string]string{"id": itoa(int64(q["id"].(float64)))}
	_, mine := call(t, s, s.handleVote, 2, "PUT", "/x", `{"options":[0]}`, qv)
	if mine["correct"] == nil {
		t.Fatal("a voter should learn the right answer")
	}
	if code, _ := call(t, s, s.handleVote, 2, "PUT", "/x", `{"options":[1]}`, qv); code != 400 {
		t.Fatal("voted twice in a quiz")
	}
	msg, _ := s.messageByID(int64(q["id"].(float64)))
	if string(msg.Extra) == "" || !contains(string(msg.Extra), `"voters":1`) {
		t.Fatalf("counts not updated: %s", msg.Extra)
	}

	// A checklist: others may tick when allowed, not add.
	_, cl := call(t, s, s.handleSendMessage, 1, "POST", "/x", `{"todo":{"title":"Trip","items":[{"t":"tickets"},{"t":"hotel"}],"othersMark":true}}`, gv)
	cv := map[string]string{"id": itoa(int64(cl["id"].(float64)))}
	if code, _ := call(t, s, s.handleTodo, 2, "PUT", "/x", `{"toggle":1}`, cv); code != 200 {
		t.Fatal("tick refused")
	}
	if code, _ := call(t, s, s.handleTodo, 2, "PUT", "/x", `{"add":"food"}`, cv); code != 403 {
		t.Fatal("added to a checklist that does not allow it")
	}

	// Invite link with approval: a request, then the admin lets them in.
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('neda','Neda','x',0)`) // 4
	_, link := call(t, s, s.handleCreateLink, 1, "POST", "/x", `{"name":"site","approval":true}`, gv)
	code, j := call(t, s, s.handleInviteJoin, 4, "POST", "/x", "", map[string]string{"code": link["code"].(string)})
	if code != 202 || j["requested"] != true {
		t.Fatalf("join with approval: %d %v", code, j)
	}
	call(t, s, s.handleAnswerRequest, 1, "POST", "/x", `{"approve":true}`, map[string]string{"id": itoa(gid), "uid": "4"})
	if _, _, err := s.member(gid, 4); err != nil {
		t.Fatal("approved request did not join")
	}
	call(t, s, s.handleRevokeLink, 1, "DELETE", "/x", "", map[string]string{"id": itoa(gid), "code": link["code"].(string)})
	if code, _ := call(t, s, s.handleInvitePreview, 3, "GET", "/x", "", map[string]string{"code": link["code"].(string)}); code != 410 {
		t.Fatal("a revoked link still works")
	}

	// Community: chats the owner owns; others in one of them can join the rest.
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at) VALUES('channel','News',1,0)`)
	ch, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0)`, ch)
	code, com := call(t, s, s.handleCreateCommunity, 1, "POST", "/x", `{"title":"Club","chats":[`+itoa(gid)+`,`+itoa(ch)+`]}`, nil)
	if code != 201 {
		t.Fatalf("community: %d %v", code, com)
	}
	call(t, s, s.handleJoinCommunity, 3, "POST", "/x", "", map[string]string{"id": itoa(int64(com["id"].(float64)))})
	if _, _, err := s.member(ch, 3); err != nil {
		t.Fatal("joining the community did not join its channel")
	}

	// Channel comments go to the linked group; views count once per person.
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"linkedChat":`+itoa(gid)+`}`, map[string]string{"id": itoa(ch)})
	post, _ := s.insertMessage(ch, 1, "text", "news!", "", 0, "")
	call(t, s, s.handleComment, 3, "POST", "/x", `{"text":"nice"}`, map[string]string{"id": itoa(post.ID)})
	_, cm := call(t, s, s.handleComments, 3, "GET", "/x", "", map[string]string{"id": itoa(post.ID)})
	if n := len(cm["comments"].([]any)); n != 1 {
		t.Fatalf("comments %d", n)
	}
	// A group with rules: the commenter sees them and accepts them with the comment; the owner never does.
	s.db.Exec(`UPDATE chats SET rules='be kind' WHERE id=?`, gid)
	s.db.Exec(`UPDATE chat_members SET rules_ok=0 WHERE chat_id=? AND user_id=3`, gid)
	pv := map[string]string{"id": itoa(post.ID)}
	if _, cm := call(t, s, s.handleComments, 3, "GET", "/x", "", pv); cm["rules"] != "be kind" {
		t.Fatalf("rules not shown to a commenter: %v", cm["rules"])
	}
	if _, cm := call(t, s, s.handleComments, 1, "GET", "/x", "", pv); cm["rules"] != nil {
		t.Fatal("the owner was asked to accept the rules")
	}
	if code, _ := call(t, s, s.handleComment, 3, "POST", "/x", `{"text":"again"}`, pv); code != 403 {
		t.Fatalf("comment without accepting the rules: %d", code)
	}
	if code, _ := call(t, s, s.handleComment, 3, "POST", "/x", `{"text":"again","acceptRules":true}`, pv); code != 201 {
		t.Fatalf("comment accepting the rules: %d", code)
	}
	s.db.Exec(`UPDATE chats SET rules='' WHERE id=?`, gid)
	cvv := map[string]string{"id": itoa(ch)}
	call(t, s, s.handleViews, 3, "POST", "/x", `{"ids":[`+itoa(post.ID)+`]}`, cvv)
	call(t, s, s.handleViews, 3, "POST", "/x", `{"ids":[`+itoa(post.ID)+`]}`, cvv)
	if p, _ := s.messageByID(post.ID); p.Views != 1 {
		t.Fatalf("views %d", p.Views)
	}

	// Group self-destruct counts from sending.
	s.db.Exec(`UPDATE chats SET ttl_seconds=60 WHERE id=?`, gid)
	call(t, s, s.handleAcceptRules, 3, "POST", "/x", "", gv)
	_, td := call(t, s, s.handleSendMessage, 3, "POST", "/x", `{"text":"gone soon"}`, gv)
	if td["destroyAt"] == nil {
		t.Fatalf("group timer did not start at sending: %v", td)
	}
}

func TestChannelDirectMessages(t *testing.T) {
	s, _ := newChatTestServer(t)
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at, dm_enabled) VALUES('channel','News',1,0,1)`)
	ch, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0),(?,2,'member',0)`, ch, ch)
	code, c := call(t, s, s.handleChannelDM, 2, "POST", "/x", "", map[string]string{"id": itoa(ch)})
	if code != 200 || c["title"] != "News" {
		t.Fatalf("reader view %d %v", code, c)
	}
	dm := int64(c["id"].(float64))
	admin, _ := s.chatView(dm, 1)
	if admin.Title != "Sara · News" {
		t.Fatalf("admin view %q", admin.Title)
	}
	_, again := call(t, s, s.handleChannelDM, 2, "POST", "/x", "", map[string]string{"id": itoa(ch)})
	if int64(again["id"].(float64)) != dm {
		t.Fatal("a second conversation was made")
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
