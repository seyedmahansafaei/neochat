package main

import (
	"testing"
	"time"
)

func TestAdminInsightsDetailsBroadcastAndLog(t *testing.T) {
	s, gid := newGroupServer(t)
	s.db.Exec(`UPDATE users SET is_admin=1 WHERE id=1`)
	for i := 0; i < 3; i++ {
		s.insertMessage(gid, 2, "text", "hi", "", 0, "")
	}
	code, out := call(t, s, s.handleAdminInsights, 1, "GET", "/x", "", nil)
	if code != 200 {
		t.Fatalf("insights: %d %v", code, out)
	}
	if out["messages7d"].(float64) < 3 || len(out["series"].([]any)) != 30 || len(out["heat"].([]any)) != 7 {
		t.Fatalf("insights: %v", out)
	}
	if top := out["topPeople"].([]any); len(top) == 0 || top[0].(map[string]any)["id"].(float64) != 2 {
		t.Fatalf("top senders: %v", top)
	}
	if rooms := out["topRooms"].([]any); len(rooms) != 1 {
		t.Fatalf("top rooms: %v", rooms)
	}

	_, d := call(t, s, s.handleAdminUserDetail, 1, "GET", "/x", "", map[string]string{"id": "2"})
	if d["messages"].(float64) < 3 || d["groups"].(float64) != 1 {
		t.Fatalf("user detail: %v", d)
	}
	s.db.Exec(`UPDATE users SET totp_secret='abc' WHERE id=2`)
	s.db.Exec(`INSERT INTO sessions(token_hash, user_id, created_at, last_used) VALUES('t2', 2, 0, 0)`)
	call(t, s, s.handleAdminUserAction, 1, "POST", "/x", `{"action":"reset2fa"}`, map[string]string{"id": "2"})
	call(t, s, s.handleAdminUserAction, 1, "POST", "/x", `{"action":"signout"}`, map[string]string{"id": "2"})
	var secret string
	var sessions int
	s.db.QueryRow(`SELECT totp_secret FROM users WHERE id=2`).Scan(&secret)
	s.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE user_id=2`).Scan(&sessions)
	if secret != "" || sessions != 0 {
		t.Fatal("two-step or sessions stayed")
	}

	gv := map[string]string{"id": itoa(gid)}
	_, rd := call(t, s, s.handleAdminRoomDetail, 1, "GET", "/x", "", gv)
	if rd["memberCount"].(float64) < 2 || len(rd["members"].([]any)) < 2 {
		t.Fatalf("room detail: %v", rd)
	}
	if code, _ := call(t, s, s.handleAdminUpdateRoom, 1, "PATCH", "/x", `{"ownerId":99}`, gv); code != 400 {
		t.Fatal("handed to a stranger")
	}
	call(t, s, s.handleAdminUpdateRoom, 1, "PATCH", "/x", `{"ownerId":2}`, gv)
	if _, role, _ := s.member(gid, 2); role != "owner" {
		t.Fatal("owner not moved")
	}

	if code, b := call(t, s, s.handleAdminBroadcast, 1, "POST", "/x", `{"text":"Maintenance tonight"}`, nil); code != 200 || b["sent"].(float64) < 2 {
		t.Fatalf("broadcast: %d %v", code, b)
	}
	deadline := time.Now().Add(3 * time.Second)
	var got int
	for time.Now().Before(deadline) {
		s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE text='Maintenance tonight' AND sender_id=?`, s.systemUserID()).Scan(&got)
		if got >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got < 2 {
		t.Fatalf("announcement reached %d", got)
	}

	_, log := callList(t, s, s.handleAdminAudit, 1, nil)
	actions := map[string]bool{}
	for _, e := range log {
		actions[e["action"].(string)] = true
	}
	for _, a := range []string{"user_reset2fa", "user_signout", "room_owner", "broadcast"} {
		if !actions[a] {
			t.Fatalf("log misses %s: %v", a, log)
		}
	}
}
