package main

import "testing"

func TestAdminVerifiesAccount(t *testing.T) {
	s, _ := newChatTestServer(t) // 1 owner, 2 sara
	s.db.Exec(`UPDATE users SET is_admin=1 WHERE id=1`)
	if code, out := call(t, s, s.handleAdminUpdateUser, 1, "PATCH", "/x", `{"verified":true}`, map[string]string{"id": "2"}); code != 200 {
		t.Fatalf("verify: %d %v", code, out)
	}
	u, _ := s.userByID(2)
	if !s.public(u, 1).Verified {
		t.Fatal("sara should show a blue tick")
	}
	call(t, s, s.handleAdminUpdateUser, 1, "PATCH", "/x", `{"verified":false}`, map[string]string{"id": "2"})
	u, _ = s.userByID(2)
	if s.public(u, 1).Verified {
		t.Fatal("tick should be gone")
	}
	if !s.public(mustUser(t, s, s.systemUserID()), 1).Verified {
		t.Fatal("the server's own account is always verified")
	}
}

func mustUser(t *testing.T, s *Server, id int64) *User {
	t.Helper()
	u, err := s.userByID(id)
	if err != nil {
		t.Fatal(err)
	}
	return u
}
