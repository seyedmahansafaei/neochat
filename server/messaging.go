package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"
)

// 1.8 messaging: scheduled and repeating messages, "send when online", who read a message and
// when, drafts kept on the server for every device, and search inside one chat.

// ---------------------------------------------------------------------------- scheduled

type Scheduled struct {
	ID         int64    `json:"id"`
	ChatID     int64    `json:"chatId"`
	Text       string   `json:"text"`
	Entities   []Entity `json:"entities,omitempty"`
	Media      *Media   `json:"media,omitempty"`
	ReplyTo    int64    `json:"replyTo,omitempty"`
	Silent     bool     `json:"silent,omitempty"`
	SendAt     int64    `json:"sendAt"`
	Repeat     string   `json:"repeat,omitempty"` // "" | daily | weekly
	WhenOnline bool     `json:"whenOnline,omitempty"`
}

var repeatEvery = map[string]int64{"daily": dayMs, "weekly": 7 * dayMs}

func (s *Server) handleListScheduled(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	rows, err := s.db.Query(`SELECT id, chat_id, text, entities, media_id, reply_to, silent, send_at, repeat, when_online
FROM scheduled WHERE chat_id=? AND sender_id=? ORDER BY when_online DESC, send_at LIMIT 200`, id, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*Scheduled{}
	for rows.Next() {
		var x Scheduled
		var ents, mediaID string
		var silent, online int
		if err := rows.Scan(&x.ID, &x.ChatID, &x.Text, &ents, &mediaID, &x.ReplyTo, &silent, &x.SendAt, &x.Repeat, &online); err != nil {
			return err
		}
		x.Silent, x.WhenOnline = silent == 1, online == 1
		x.Entities = parseEntities(ents)
		if mediaID != "" {
			x.Media, _ = s.mediaByID(mediaID)
		}
		out = append(out, &x)
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

func (s *Server) handleCreateScheduled(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, role, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if typ == "channel" && !isAdminRole(role) {
		return errf(403, "forbidden", "only channel admins can post")
	}
	var req struct {
		Text       string   `json:"text"`
		Entities   []Entity `json:"entities"`
		MediaID    string   `json:"mediaId"`
		ReplyTo    int64    `json:"replyTo"`
		Silent     bool     `json:"silent"`
		SendAt     int64    `json:"sendAt"`
		Repeat     string   `json:"repeat"`
		WhenOnline bool     `json:"whenOnline"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	text := strings.TrimSpace(req.Text)
	if len([]rune(text)) > s.cfg().MaxMessageLen {
		return errf(400, "too_long", "message is too long")
	}
	if req.MediaID != "" && !s.ownsMedia(u.ID, req.MediaID, "") {
		return errf(400, "bad_request", "invalid attachment")
	}
	if text == "" && req.MediaID == "" {
		return errf(400, "bad_request", "message is empty")
	}
	ents, err := validEntities(text, req.Entities)
	if err != nil {
		return err
	}
	// The chat's rules are checked now (and again when it goes out); slow mode only counts then.
	kind := "text"
	if req.MediaID != "" {
		if md, err := s.mediaByID(req.MediaID); err == nil {
			kind = md.Kind
		}
	}
	if err := s.canDeliver(id, u, kind, text, req.MediaID != ""); err != nil {
		var ae *apiError
		if !errors.As(err, &ae) || ae.Code != "slow_mode" {
			return err
		}
	}
	if req.WhenOnline {
		if typ != "direct" {
			return errf(400, "bad_request", "send when online works in private chats")
		}
		req.SendAt, req.Repeat = nowMs(), ""
	} else if req.SendAt < nowMs()+30_000 || req.SendAt > nowMs()+366*dayMs {
		return errf(400, "bad_request", "pick a time from a minute to a year ahead")
	}
	if _, ok := repeatEvery[req.Repeat]; !ok {
		req.Repeat = ""
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM scheduled WHERE sender_id=?`, u.ID).Scan(&n)
	if n >= 100 {
		return errf(429, "rate_limited", "too many scheduled messages")
	}
	res, err := s.db.Exec(`INSERT INTO scheduled(chat_id, sender_id, text, entities, media_id, reply_to, silent, send_at, repeat, when_online, created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?)`, id, u.ID, text, ents, req.MediaID, req.ReplyTo, boolInt(req.Silent), req.SendAt, req.Repeat, boolInt(req.WhenOnline), nowMs())
	if err != nil {
		return err
	}
	sid, _ := res.LastInsertId()
	s.hub.sendTo(u.ID, "scheduled", map[string]int64{"chatId": id})
	writeJSON(w, 201, map[string]int64{"id": sid})
	return nil
}

func (s *Server) handleDeleteScheduled(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var chatID int64
	if err := s.db.QueryRow(`SELECT chat_id FROM scheduled WHERE id=? AND sender_id=?`, id, u.ID).Scan(&chatID); err != nil {
		return errNotFound
	}
	s.db.Exec(`DELETE FROM scheduled WHERE id=?`, id)
	s.hub.sendTo(u.ID, "scheduled", map[string]int64{"chatId": chatID})
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleSendScheduledNow sends a scheduled message at once (a repeating one also stays).
func (s *Server) handleSendScheduledNow(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var owner int64
	if s.db.QueryRow(`SELECT sender_id FROM scheduled WHERE id=?`, id).Scan(&owner) != nil || owner != u.ID {
		return errNotFound
	}
	s.sendScheduled(id, true)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// runScheduler sends what is due every few seconds, and "when online" messages once the other
// person is connected.
func (s *Server) runScheduler() {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-t.C:
			s.sendDueScheduled()
		case <-s.quit: // nil (never) on the main site
			return
		}
	}
}

func (s *Server) sendDueScheduled() {
	rows, err := s.db.Query(`SELECT sc.id, sc.when_online, sc.chat_id, sc.sender_id FROM scheduled sc
WHERE (sc.when_online=0 AND sc.send_at<=?) OR sc.when_online=1 ORDER BY sc.send_at LIMIT 200`, nowMs())
	if err != nil {
		return
	}
	type due struct {
		id, chat, sender int64
		online           bool
	}
	var list []due
	for rows.Next() {
		var d due
		var online int
		if rows.Scan(&d.id, &online, &d.chat, &d.sender) == nil {
			d.online = online == 1
			list = append(list, d)
		}
	}
	rows.Close()
	for _, d := range list {
		if d.online {
			peer, err := s.directPeer(d.chat, d.sender)
			if err != nil || !s.hub.online(peer.ID) {
				continue
			}
		}
		s.sendScheduled(d.id, false)
	}
}

// sendScheduled posts one scheduled message; a repeating one moves to its next time.
func (s *Server) sendScheduled(id int64, now bool) {
	var chatID, sender, replyTo, sendAt int64
	var text, ents, mediaID, repeat string
	var silent int
	err := s.db.QueryRow(`SELECT chat_id, sender_id, text, entities, media_id, reply_to, silent, send_at, repeat FROM scheduled WHERE id=?`, id).
		Scan(&chatID, &sender, &text, &ents, &mediaID, &replyTo, &silent, &sendAt, &repeat)
	if errors.Is(err, sql.ErrNoRows) || err != nil {
		return
	}
	period := repeatEvery[repeat]
	next := sendAt
	if period > 0 && !now {
		for next <= nowMs() {
			next += period
		}
		s.db.Exec(`UPDATE scheduled SET send_at=? WHERE id=?`, next, id)
	} else if period == 0 {
		s.db.Exec(`DELETE FROM scheduled WHERE id=?`, id)
	}
	s.hub.sendTo(sender, "scheduled", map[string]int64{"chatId": chatID})
	// The sender may have left, been banned or blocked since.
	if _, _, err := s.member(chatID, sender); err != nil {
		return
	}
	u, err := s.userByID(sender)
	if err != nil || u.Banned || u.Deleted {
		return
	}
	kind := "text"
	if mediaID != "" {
		md, err := s.mediaByID(mediaID)
		if err != nil || md.Expired {
			return
		}
		kind = md.Kind
	}
	// The rules of the chat when it goes out: the sender may have been restricted, demoted or blocked.
	if err := s.canDeliver(chatID, u, kind, text, mediaID != ""); err != nil {
		log.Printf("scheduled %d not sent: %v", id, err)
		return
	}
	if _, err := s.insertMessageOpts(chatID, sender, kind, text, mediaID, replyTo,
		msgOpts{ttl: s.chatTTL(chatID), entities: ents, silent: silent == 1}); err != nil {
		log.Printf("scheduled %d: %v", id, err)
	}
}

func parseEntities(raw string) []Entity {
	if raw == "" {
		return nil
	}
	var out []Entity
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil
	}
	return out
}

// ---------------------------------------------------------------------------- who read it

// logRead remembers when a member read up to a message, for "seen by" and "read at".
func (s *Server) logRead(chatID, uid, upto int64) {
	s.db.Exec(`INSERT INTO read_log(chat_id, user_id, upto_id, at) VALUES(?,?,?,?)`, chatID, uid, upto, nowMs())
}

// handleReaders lists who has read one of my messages and when: everyone in a group of up to 50,
// the other person in a private chat.
func (s *Server) handleReaders(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, err := s.messageByID(id)
	if err != nil {
		return err
	}
	typ, _, err := s.member(m.ChatID, u.ID)
	if err != nil {
		return err
	}
	if m.SenderID != u.ID || typ == "channel" || (typ == "group" && s.memberCount(m.ChatID) > 50) {
		return errf(400, "bad_request", "read receipts are shown for your own messages in small groups")
	}
	rows, err := s.db.Query(`SELECT `+userCols+`, MIN(rl.at) FROM read_log rl JOIN users u ON u.id=rl.user_id
JOIN chat_members cm ON cm.chat_id=rl.chat_id AND cm.user_id=rl.user_id
WHERE rl.chat_id=? AND rl.upto_id>=? AND rl.user_id<>? AND u.deleted=0
GROUP BY rl.user_id ORDER BY MIN(rl.at) DESC LIMIT 50`, m.ChatID, m.ID, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	type reader struct {
		User   *User `json:"user"`
		ReadAt int64 `json:"readAt"`
	}
	out := []reader{}
	for rows.Next() {
		var x User
		var admin, banned, deleted, hide int
		var at int64
		if err := rows.Scan(&x.ID, &x.Username, &x.DisplayName, &x.Bio, &x.Avatar, &admin, &banned, &deleted, &hide, &x.LastSeen, &x.CreatedAt, &x.IsBot, &x.Verified, &at); err != nil {
			return err
		}
		x.HideLastSeen = hide == 1
		p := s.public(&x, u.ID)
		// Someone hiding their last seen also hides when they read (like Telegram).
		if x.HideLastSeen {
			at = 0
		}
		out = append(out, reader{User: p, ReadAt: at})
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

// ---------------------------------------------------------------------------- drafts

// handleDraft keeps the unsent text of a chat for all my devices.
func (s *Server) handleDraft(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	var req struct {
		Text string `json:"text"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	text := req.Text
	if r := []rune(text); len(r) > s.cfg().MaxMessageLen {
		text = string(r[:s.cfg().MaxMessageLen])
	}
	if strings.TrimSpace(text) == "" {
		text = ""
	}
	res, err := s.db.Exec(`UPDATE chat_members SET draft=?, draft_at=? WHERE chat_id=? AND user_id=? AND draft<>?`, text, nowMs(), id, u.ID, text)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		s.hub.sendTo(u.ID, "draft", map[string]any{"chatId": id, "text": text, "at": nowMs()})
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) clearDraft(chatID, uid int64) {
	res, err := s.db.Exec(`UPDATE chat_members SET draft='', draft_at=? WHERE chat_id=? AND user_id=? AND draft<>''`, nowMs(), chatID, uid)
	if err != nil {
		return
	}
	if n, _ := res.RowsAffected(); n > 0 {
		s.hub.sendTo(uid, "draft", map[string]any{"chatId": chatID, "text": "", "at": nowMs()})
	}
}

// ---------------------------------------------------------------------------- search in a chat

// handleChatSearch finds messages in one chat by text and/or kind, newest first.
func (s *Server) handleChatSearch(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	kind := r.URL.Query().Get("kind")
	where := []string{"m.chat_id=?", "m.kind NOT IN ('system','locked')"}
	args := []any{id}
	if q != "" {
		esc := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(q)
		where = append(where, `m.text LIKE ? ESCAPE '\'`)
		args = append(args, "%"+esc+"%")
	}
	switch kind {
	case "photo":
		where = append(where, "m.kind='image'")
	case "video":
		where = append(where, "m.kind='video'")
	case "file":
		where = append(where, "m.kind='file'")
	case "voice":
		where = append(where, "m.kind='voice'")
	case "music":
		where = append(where, "m.kind='audio'")
	case "link":
		where = append(where, sharedLinkCond)
	}
	if q == "" && kind == "" {
		writeJSON(w, 200, map[string]any{"messages": []*Message{}})
		return nil
	}
	if before := int64(queryInt(r, "before", 0, 0, 1<<62)); before > 0 {
		where = append(where, "m.id<?")
		args = append(args, before)
	}
	args = append(args, 50)
	rows, err := s.db.Query(messageSelect+` WHERE `+strings.Join(where, " AND ")+` ORDER BY m.id DESC LIMIT ?`, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return err
		}
		out = append(out, m)
	}
	writeJSON(w, 200, map[string]any{"messages": out})
	return rows.Err()
}

// handleChatAt finds the first message of a chat at or after a moment (the calendar's day).
func (s *Server) handleChatAt(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	ts := int64(queryInt(r, "ts", 0, 0, 1<<62))
	var mid int64
	err = s.db.QueryRow(`SELECT COALESCE(MIN(id),0) FROM messages WHERE chat_id=? AND created_at>=?`, id, ts).Scan(&mid)
	if err == nil && mid == 0 {
		s.db.QueryRow(`SELECT COALESCE(MAX(id),0) FROM messages WHERE chat_id=?`, id).Scan(&mid)
	}
	writeJSON(w, 200, map[string]int64{"id": mid})
	return nil
}
