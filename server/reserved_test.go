package main

import "testing"

func TestReservedNames(t *testing.T) {
	for _, n := range []string{"admin", "Admin", "ad_min", "SUPPORT", "neochat", "system", "adminbot"} {
		if validateUsername(n) == nil && len(n) >= 4 {
			t.Errorf("%q should be reserved", n)
		}
	}
	for _, n := range []string{"admin1", "sara", "supporter", "weather_bot"} {
		if err := validateUsername(n); err != nil {
			t.Errorf("%q should be free: %v", n, err)
		}
	}
}

func TestReleaseReservedNames(t *testing.T) {
	s := newStorageTestServer(t) // user 1 "owner"
	add := func(u, d string, admin int) {
		if _, err := s.db.Exec(`INSERT INTO users(username, display_name, password_hash, is_admin, created_at) VALUES(?,?,'x',?,0)`, u, d, admin); err != nil {
			t.Fatal(err)
		}
	}
	add("admin", "Real", 1)
	add("Support", "Fake", 0)
	add("support1", "Taken", 0)
	add("neo_chat", "Fake2", 0)
	s.db.Exec(`INSERT INTO chats(type, title, handle, created_at) VALUES('group','G','moderator',0)`)
	s.systemUserID()

	s.releaseReservedNames()

	name := func(d string) (n string) {
		s.db.QueryRow(`SELECT username FROM users WHERE display_name=?`, d).Scan(&n)
		return
	}
	for d, want := range map[string]string{"Real": "admin", "Fake": "Support2", "Taken": "support1", "Fake2": "neo_chat1", "NeoChat": "system"} {
		if got := name(d); got != want {
			t.Errorf("%s: %q, want %q", d, got, want)
		}
	}
	var h string
	s.db.QueryRow(`SELECT handle FROM chats WHERE title='G'`).Scan(&h)
	if h != "moderator1" {
		t.Errorf("group link: %q", h)
	}
	var notes int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE kind='system' AND text='username_changed'`).Scan(&notes)
	if notes != 2 {
		t.Errorf("notes = %d, want 2", notes)
	}
}
