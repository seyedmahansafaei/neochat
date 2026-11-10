package main

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Personal organization: chat folders of one's own (kept on the server, so every device has the
// same), a private note, a private name and a birthday for each person, one's own birthday, and
// the tools of a support account (quick replies, a greeting for newcomers and an away message).

// ---------------------------------------------------------------------------- folders

type Folder struct {
	ID      int64    `json:"id"`
	Title   string   `json:"title"`
	Icon    string   `json:"icon"`
	Types   []string `json:"types"` // direct | group | channel | bot
	Include []int64  `json:"include"`
	Exclude []int64  `json:"exclude"`
	Unread  bool     `json:"unread"`  // only chats with something unread
	NoMuted bool     `json:"noMuted"` // leave muted chats out
}

type folderRules struct {
	Types   []string `json:"types"`
	Include []int64  `json:"include"`
	Exclude []int64  `json:"exclude"`
	Unread  bool     `json:"unread"`
	NoMuted bool     `json:"noMuted"`
}

const maxFolders = 20

func (s *Server) folders(uid int64) []Folder {
	out := []Folder{}
	rows, err := s.db.Query(`SELECT id, title, icon, rules FROM folders WHERE user_id=? ORDER BY pos, id`, uid)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var f Folder
		var raw string
		if rows.Scan(&f.ID, &f.Title, &f.Icon, &raw) != nil {
			continue
		}
		var r folderRules
		json.Unmarshal([]byte(raw), &r)
		f.Types, f.Include, f.Exclude, f.Unread, f.NoMuted = r.Types, r.Include, r.Exclude, r.Unread, r.NoMuted
		if f.Types == nil {
			f.Types = []string{}
		}
		if f.Include == nil {
			f.Include = []int64{}
		}
		if f.Exclude == nil {
			f.Exclude = []int64{}
		}
		out = append(out, f)
	}
	return out
}

func (s *Server) handleFolders(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var list []Folder
		if err := readJSON(r, &list); err != nil {
			return err
		}
		if len(list) > maxFolders {
			return errf(400, "bad_request", "at most 20 folders")
		}
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		tx.Exec(`DELETE FROM folders WHERE user_id=?`, u.ID)
		for i, f := range list {
			title := trimLen(strings.TrimSpace(f.Title), 24)
			if title == "" {
				return errf(400, "bad_request", "a folder needs a name")
			}
			types := []string{}
			for _, t := range f.Types {
				switch t {
				case "direct", "group", "channel", "bot":
					types = append(types, t)
				}
			}
			clip := func(ids []int64) []int64 {
				if len(ids) > 300 {
					ids = ids[:300]
				}
				if ids == nil {
					return []int64{}
				}
				return ids
			}
			rules, _ := json.Marshal(folderRules{Types: types, Include: clip(f.Include), Exclude: clip(f.Exclude), Unread: f.Unread, NoMuted: f.NoMuted})
			if _, err := tx.Exec(`INSERT INTO folders(user_id, title, icon, pos, rules) VALUES(?,?,?,?,?)`,
				u.ID, title, trimLen(f.Icon, 16), i, string(rules)); err != nil {
				return err
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		s.hub.sendTo(u.ID, "folders", nil)
	}
	writeJSON(w, 200, s.folders(u.ID))
	return nil
}

// ---------------------------------------------------------------------------- contacts

var birthdayRe = regexp.MustCompile(`^(\d{4}-)?(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`)

func validBirthday(b string) bool { return b == "" || birthdayRe.MatchString(b) }

type ContactNote struct {
	UserID   int64  `json:"userId"`
	Name     string `json:"name,omitempty"`
	Note     string `json:"note,omitempty"`
	Birthday string `json:"birthday,omitempty"`
}

// birthdayVisible: people see a birthday by the owner's "birthday" privacy rule, which defaults
// to the people they talk to.
func (s *Server) birthdayVisible(owner, viewer int64) bool {
	if owner == viewer {
		return true
	}
	p := s.privacyOf(owner)
	if allow, ok := p.except["birthday"][viewer]; ok {
		return allow
	}
	switch p.rules["birthday"] {
	case "everyone":
		return true
	case "nobody":
		return false
	}
	return s.wroteTo(owner, viewer)
}

// handleContactNotes: my notes about people, and the birthdays I may see of the people I talk to.
func (s *Server) handleContactNotes(w http.ResponseWriter, r *http.Request, u *User) error {
	notes := []ContactNote{}
	rows, err := s.db.Query(`SELECT user_id, name, note, birthday FROM contact_notes WHERE owner_id=?`, u.ID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var n ContactNote
		if rows.Scan(&n.UserID, &n.Name, &n.Note, &n.Birthday) == nil {
			notes = append(notes, n)
		}
	}
	rows.Close()
	type bday struct {
		UserID   int64  `json:"userId"`
		Birthday string `json:"birthday"`
	}
	bdays := []bday{}
	partners := s.directPartners(u.ID)
	if len(partners) > 0 {
		q := `SELECT id, birthday FROM users WHERE birthday<>'' AND deleted=0 AND id IN (` + strings.TrimSuffix(strings.Repeat("?,", len(partners)), ",") + `)`
		args := make([]any, len(partners))
		for i, id := range partners {
			args[i] = id
		}
		if rows, err := s.db.Query(q, args...); err == nil {
			for rows.Next() {
				var b bday
				if rows.Scan(&b.UserID, &b.Birthday) == nil && s.birthdayVisible(b.UserID, u.ID) {
					bdays = append(bdays, b)
				}
			}
			rows.Close()
		}
	}
	var mine string
	s.db.QueryRow(`SELECT birthday FROM users WHERE id=?`, u.ID).Scan(&mine)
	writeJSON(w, 200, map[string]any{"notes": notes, "birthdays": bdays, "myBirthday": mine})
	return nil
}

func (s *Server) handleSaveContact(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, err := s.userByID(id); err != nil || id == u.ID {
		return errNotFound
	}
	var n ContactNote
	if err := readJSON(r, &n); err != nil {
		return err
	}
	n.Name = trimLen(strings.TrimSpace(n.Name), 64)
	n.Note = trimLen(strings.TrimSpace(n.Note), 1000)
	if !validBirthday(n.Birthday) {
		return errf(400, "bad_request", "birthday is MM-DD or YYYY-MM-DD")
	}
	if n.Name == "" && n.Note == "" && n.Birthday == "" {
		s.db.Exec(`DELETE FROM contact_notes WHERE owner_id=? AND user_id=?`, u.ID, id)
	} else if _, err := s.db.Exec(`INSERT INTO contact_notes(owner_id, user_id, name, note, birthday) VALUES(?,?,?,?,?)
		ON CONFLICT(owner_id, user_id) DO UPDATE SET name=excluded.name, note=excluded.note, birthday=excluded.birthday`,
		u.ID, id, n.Name, n.Note, n.Birthday); err != nil {
		return err
	}
	n.UserID = id
	s.hub.sendTo(u.ID, "contacts", nil)
	writeJSON(w, 200, n)
	return nil
}

func (s *Server) handleMyBirthday(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Birthday string `json:"birthday"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !validBirthday(req.Birthday) {
		return errf(400, "bad_request", "birthday is MM-DD or YYYY-MM-DD")
	}
	s.db.Exec(`UPDATE users SET birthday=? WHERE id=?`, req.Birthday, u.ID)
	writeJSON(w, 200, req)
	return nil
}

// ---------------------------------------------------------------------------- support account

type Business struct {
	Greeting struct {
		On   bool   `json:"on"`
		Text string `json:"text"`
		// Days: someone counts as new again after this many days of silence (0 = only the first time).
		Days int `json:"days"`
	} `json:"greeting"`
	Away struct {
		On   bool   `json:"on"`
		Text string `json:"text"`
		// Mode: "always", or "hours" (outside the opening hours below).
		Mode string `json:"mode"`
		// TZ: the account's offset from UTC in minutes; Hours: per weekday (0 = Sunday)
		// "09:00-17:00", empty = closed all day.
		TZ    int       `json:"tz"`
		Hours [7]string `json:"hours"`
	} `json:"away"`
}

var hoursRe = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-4]):[0-5]\d$`)

func (s *Server) business(uid int64) *Business {
	var raw string
	if s.db.QueryRow(`SELECT business FROM users WHERE id=?`, uid).Scan(&raw) != nil || raw == "" {
		return nil
	}
	var b Business
	if json.Unmarshal([]byte(raw), &b) != nil {
		return nil
	}
	return &b
}

func (s *Server) handleBusiness(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var b Business
		if err := readJSON(r, &b); err != nil {
			return err
		}
		b.Greeting.Text = trimLen(strings.TrimSpace(b.Greeting.Text), 1000)
		b.Away.Text = trimLen(strings.TrimSpace(b.Away.Text), 1000)
		b.Greeting.Days = max(0, min(b.Greeting.Days, 365))
		b.Away.TZ = max(-840, min(b.Away.TZ, 840))
		if b.Away.Mode != "hours" {
			b.Away.Mode = "always"
		}
		for i, h := range b.Away.Hours {
			if h != "" && !hoursRe.MatchString(h) {
				b.Away.Hours[i] = ""
			}
		}
		if (b.Greeting.On && b.Greeting.Text == "") || (b.Away.On && b.Away.Text == "") {
			return errf(400, "bad_request", "write the message")
		}
		raw, _ := json.Marshal(b)
		s.db.Exec(`UPDATE users SET business=? WHERE id=?`, string(raw), u.ID)
	}
	b := s.business(u.ID)
	if b == nil {
		b = &Business{}
		b.Away.Mode = "always"
	}
	writeJSON(w, 200, b)
	return nil
}

// open says whether a support account is within its opening hours at t.
func (b *Business) open(t time.Time) bool {
	local := t.UTC().Add(time.Duration(b.Away.TZ) * time.Minute)
	h := b.Away.Hours[int(local.Weekday())]
	if h == "" {
		return false
	}
	now := local.Format("15:04")
	from, to := h[:5], h[6:]
	return now >= from && now < to
}

// awaySent remembers when the away message last went to a chat (once in 6 hours is enough).
var awaySent sync.Map

// businessReply answers a message to a support account by itself: the greeting for someone new
// (or back after a long silence), the away message when the account is closed.
func (s *Server) businessReply(chatID, from int64) {
	peer, err := s.directPeer(chatID, from)
	if err != nil || peer.ID == from {
		return
	}
	b := s.business(peer.ID)
	if b == nil || (!b.Greeting.On && !b.Away.On) {
		return
	}
	if b.Greeting.On {
		var before int
		var last int64
		s.db.QueryRow(`SELECT COUNT(*), COALESCE(MAX(created_at),0) FROM messages WHERE chat_id=? AND sender_id=? AND kind<>'system' AND id<(SELECT MAX(id) FROM messages WHERE chat_id=? AND sender_id=?)`,
			chatID, from, chatID, from).Scan(&before, &last)
		quiet := b.Greeting.Days > 0 && last > 0 && nowMs()-last > int64(b.Greeting.Days)*86400_000
		if before == 0 || quiet {
			s.insertMessage(chatID, peer.ID, "text", b.Greeting.Text, "", 0, "")
			return
		}
	}
	if b.Away.On && (b.Away.Mode == "always" || !b.open(time.Now())) {
		if v, ok := awaySent.Load(chatID); ok && nowMs()-v.(int64) < 6*3600_000 {
			return
		}
		awaySent.Store(chatID, nowMs())
		s.insertMessage(chatID, peer.ID, "text", b.Away.Text, "", 0, "")
	}
}

// ---------------------------------------------------------------------------- quick replies

type QuickReply struct {
	Shortcut string `json:"shortcut"`
	Text     string `json:"text"`
}

var shortcutRe = regexp.MustCompile(`^[\p{L}\p{N}_]{1,32}$`)

func (s *Server) handleQuickReplies(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var list []QuickReply
		if err := readJSON(r, &list); err != nil {
			return err
		}
		if len(list) > 100 {
			return errf(400, "bad_request", "at most 100 quick replies")
		}
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		tx.Exec(`DELETE FROM quick_replies WHERE user_id=?`, u.ID)
		seen := map[string]bool{}
		for _, q := range list {
			sc := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(q.Shortcut), "/"))
			text := trimLen(strings.TrimSpace(q.Text), 4000)
			if !shortcutRe.MatchString(sc) || text == "" || seen[sc] {
				return errf(400, "bad_request", "each quick reply needs a one-word shortcut and a text")
			}
			seen[sc] = true
			tx.Exec(`INSERT INTO quick_replies(user_id, shortcut, text) VALUES(?,?,?)`, u.ID, sc, text)
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		s.hub.sendTo(u.ID, "quick_replies", nil)
	}
	out := []QuickReply{}
	rows, err := s.db.Query(`SELECT shortcut, text FROM quick_replies WHERE user_id=? ORDER BY shortcut`, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var q QuickReply
		if rows.Scan(&q.Shortcut, &q.Text) == nil {
			out = append(out, q)
		}
	}
	writeJSON(w, 200, out)
	return nil
}
