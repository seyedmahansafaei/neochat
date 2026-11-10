package main

import (
	"net/http"
	"sync"
)

// Blocking, like Telegram: a blocked person's messages and calls do not reach you, and they no
// longer see your photo, your last seen or your stories. The whole table lives in memory too,
// since it is read on every message, call and profile.

type blockSet struct {
	once sync.Once
	mu   sync.RWMutex
	by   map[int64]map[int64]bool // user -> people they blocked
}

func (s *Server) blockList() *blockSet {
	b := &s.blocks
	b.once.Do(func() {
		b.by = map[int64]map[int64]bool{}
		rows, err := s.db.Query(`SELECT user_id, blocked_id FROM blocks`)
		if err != nil {
			return
		}
		defer rows.Close()
		for rows.Next() {
			var a, c int64
			if rows.Scan(&a, &c) == nil {
				if b.by[a] == nil {
					b.by[a] = map[int64]bool{}
				}
				b.by[a][c] = true
			}
		}
	})
	return b
}

// blocked reports whether user has blocked other.
func (s *Server) blocked(user, other int64) bool {
	b := s.blockList()
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.by[user][other]
}

func (s *Server) setBlocked(user, other int64, on bool) error {
	b := s.blockList()
	var err error
	if on {
		_, err = s.db.Exec(`INSERT OR IGNORE INTO blocks(user_id, blocked_id, created_at) VALUES(?,?,?)`, user, other, nowMs())
	} else {
		_, err = s.db.Exec(`DELETE FROM blocks WHERE user_id=? AND blocked_id=?`, user, other)
	}
	if err != nil {
		return err
	}
	b.mu.Lock()
	if on {
		if b.by[user] == nil {
			b.by[user] = map[int64]bool{}
		}
		b.by[user][other] = true
	} else {
		delete(b.by[user], other)
	}
	b.mu.Unlock()
	return nil
}

func (s *Server) handleBlock(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if id == u.ID {
		return errf(400, "bad_request", "you cannot block yourself")
	}
	other, err := s.userByID(id)
	if err != nil {
		return err
	}
	on := r.Method != http.MethodDelete
	if err := s.setBlocked(u.ID, id, on); err != nil {
		return err
	}
	// Both sides see the change at once: my view of them, their view of me (photo, last seen).
	s.hub.sendTo(u.ID, "user_update", s.public(other, u.ID))
	if me, err := s.userByID(u.ID); err == nil {
		s.hub.sendTo(id, "user_update", s.public(me, id))
	}
	writeJSON(w, 200, map[string]bool{"blocked": on})
	return nil
}

func (s *Server) handleBlockedList(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(`SELECT `+userCols+` FROM blocks b JOIN users u ON u.id=b.blocked_id
WHERE b.user_id=? AND u.deleted=0 ORDER BY b.created_at DESC`, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*User{}
	for rows.Next() {
		x, err := scanUser(rows)
		if err != nil {
			return err
		}
		out = append(out, s.public(x, u.ID))
	}
	writeJSON(w, 200, out)
	return rows.Err()
}
