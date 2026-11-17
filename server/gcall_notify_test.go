package main

import (
	"encoding/json"
	"sort"
	"strings"
	"testing"
	"time"
)

// spaceGroup: users 1 (owner, starts the room), 2 (member), 3 (member who muted the group),
// 4 (outsider), 5 (member who blocked 1), 6 (banned member).
func spaceGroup(t *testing.T) (*Server, int64) {
	s, gid := newGroupServer(t)
	for _, n := range []string{"nima", "lale", "bahar"} {
		s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES(?,?,'x',0)`, n, n)
	}
	s.db.Exec(`UPDATE chat_members SET muted=1 WHERE chat_id=? AND user_id=3`, gid)
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,5,'member',0),(?,6,'member',0)`, gid, gid)
	s.db.Exec(`UPDATE users SET banned=1 WHERE id=6`)
	if err := s.setBlocked(5, 1, true); err != nil {
		t.Fatal(err)
	}
	return s, gid
}

func TestGroupCallAudienceIsMembersOnly(t *testing.T) {
	s, gid := spaceGroup(t)
	got := s.groupCallAudience(gid, 1)
	if len(got) != 1 || got[0] != 2 {
		t.Fatalf("starter 1: want only member 2, got %v", got)
	}
	// Someone else starting it: the owner hears, the starter does not.
	got = s.groupCallAudience(gid, 2)
	sort.Slice(got, func(i, j int) bool { return got[i] < got[j] })
	if len(got) != 2 || got[0] != 1 || got[1] != 5 {
		t.Fatalf("starter 2: want [1 5], got %v", got)
	}

	// Push goes to the audience's devices only, never an outsider's or a muted member's.
	for uid := int64(1); uid <= 6; uid++ {
		res, err := s.db.Exec(`INSERT INTO sessions(token_hash, user_id, created_at, last_used) VALUES(?,?,0,0)`, "h"+itoa(uid), uid)
		if err != nil {
			t.Fatal(err)
		}
		sid, _ := res.LastInsertId()
		if _, err := s.db.Exec(`INSERT INTO push_subscriptions(user_id, session_id, endpoint, p256dh, auth, lang, created_at)
VALUES(?,?,?,'k','a','en',0)`, uid, sid, "https://push.example/"+itoa(uid)); err != nil {
			t.Fatal(err)
		}
	}
	subs := s.groupCallSubs(gid, s.groupCallAudience(gid, 1))
	if len(subs) != 1 || subs[0].userID != 2 {
		t.Fatalf("push devices: %+v", subs)
	}
}

func TestGroupCallStartText(t *testing.T) {
	from := &User{ID: 1, DisplayName: "Ali"}
	p := gcallStartText(9, "voice", false, from, "Team", "en")
	if p.Title != "Team" || p.Body != "Ali started a voice chat" || p.URL != "/?chat=9&gcall=1" || p.ChatID != 9 {
		t.Fatalf("en: %+v", p)
	}
	if p := gcallStartText(9, "voice", true, from, "Team", "fa"); !strings.Contains(p.Body, "اسپیس") || !strings.HasPrefix(p.Body, "Ali") {
		t.Fatalf("fa space: %+v", p)
	}
	if p := gcallStartText(9, "call", false, from, "Team", "en"); p.Body != "Ali started a video chat" {
		t.Fatalf("call: %+v", p)
	}
}

func TestGroupCallStartSignalsMembersOnly(t *testing.T) {
	s, gid := spaceGroup(t)
	clients := map[int64]*Client{}
	for uid := int64(1); uid <= 6; uid++ {
		c := &Client{hub: s.hub, userID: uid, session: uid, send: make(chan []byte, 64)}
		s.hub.add(c)
		clients[uid] = c
	}
	gc, err := s.gcalls.start(1, gid, 0, "voice", true)
	if err != nil {
		t.Fatal(err)
	}
	if !gc.joinMuted {
		t.Fatal("a Space must let only speakers talk")
	}
	started := func(c *Client, wait time.Duration) map[string]any {
		deadline := time.After(wait)
		for {
			select {
			case raw := <-c.send:
				var env struct {
					T string          `json:"t"`
					D json.RawMessage `json:"d"`
				}
				json.Unmarshal(raw, &env)
				if env.T == "gc_started" {
					var d map[string]any
					json.Unmarshal(env.D, &d)
					return d
				}
			case <-deadline:
				return nil
			}
		}
	}
	d := started(clients[2], 3*time.Second)
	if d == nil || d["chatId"] != float64(gid) || d["space"] != true || d["title"] != "Team" {
		t.Fatalf("member 2: %v", d)
	}
	for _, uid := range []int64{1, 3, 4, 5, 6} {
		if d := started(clients[uid], 200*time.Millisecond); d != nil {
			t.Fatalf("user %d was told: %v", uid, d)
		}
	}
}
