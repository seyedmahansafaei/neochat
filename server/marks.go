package main

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
)

// The "@" and reaction jump buttons in a chat, and a wallpaper per chat.

// handleChatMarks lists, oldest first, the unread messages after `after` that mention me (in a
// group: @username or a reply to my message) and my messages with reactions I have not seen.
func (s *Server) handleChatMarks(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, _, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	after := int64(queryInt(r, "after", 0, 0, 1<<62))
	out := map[string][]int64{"mentions": {}, "reactions": {}}
	if typ == "group" {
		re := regexp.MustCompile(`(?i)@` + regexp.QuoteMeta(u.Username) + `([^a-z0-9_]|$)`)
		rows, err := s.db.Query(`SELECT m.id, m.text, COALESCE(r.sender_id,0) FROM messages m
LEFT JOIN messages r ON r.id=m.reply_to
WHERE m.chat_id=? AND m.id>? AND m.sender_id<>? AND m.kind<>'system' ORDER BY m.id LIMIT 2000`, id, after, u.ID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var mid, replyTo int64
			var text string
			if rows.Scan(&mid, &text, &replyTo) == nil && (replyTo == u.ID || re.MatchString(text)) {
				out["mentions"] = append(out["mentions"], mid)
			}
		}
		rows.Close()
	}
	rows, err := s.db.Query(`SELECT DISTINCT re.message_id FROM reactions re JOIN messages rm ON rm.id=re.message_id
WHERE re.seen=0 AND rm.chat_id=? AND rm.sender_id=? AND re.user_id<>? ORDER BY re.message_id LIMIT 500`, id, u.ID, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var mid int64
		if rows.Scan(&mid) == nil {
			out["reactions"] = append(out["reactions"], mid)
		}
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

// handleReactionsSeen marks the reactions on some of my messages in a chat as seen.
func (s *Server) handleReactionsSeen(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	var req struct {
		MessageIDs []int64 `json:"messageIds"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if len(req.MessageIDs) > 500 {
		req.MessageIDs = req.MessageIDs[:500]
	}
	changed := int64(0)
	for _, mid := range req.MessageIDs {
		res, err := s.db.Exec(`UPDATE reactions SET seen=1 WHERE seen=0 AND message_id=?
			AND message_id IN (SELECT id FROM messages WHERE id=? AND chat_id=? AND sender_id=?)`, mid, mid, id, u.ID)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		changed += n
	}
	if changed > 0 {
		s.hub.sendTo(u.ID, "chat_update", map[string]int64{"chatId": id})
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

type wallpaper struct {
	Kind  string `json:"kind"`            // "pattern" | "color" | "photo"
	Color string `json:"color,omitempty"` // #rrggbb for "color"
	Media string `json:"media,omitempty"` // an uploaded image for "photo"
	Blur  bool   `json:"blur,omitempty"`
	Dim   int    `json:"dim,omitempty"` // 0..80 %
}

var hexColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// handleWallpaper sets this chat's wallpaper for me, or in a private chat for both people.
// An empty kind goes back to the app's default.
func (s *Server) handleWallpaper(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, _, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	var req struct {
		wallpaper
		ForBoth bool `json:"forBoth"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	wp := req.wallpaper
	wp.Dim = min(max(wp.Dim, 0), 80)
	switch wp.Kind {
	case "":
		wp = wallpaper{}
	case "pattern":
		wp.Media, wp.Color = "", strings.ToLower(wp.Color)
		if wp.Color != "" && !hexColor.MatchString(wp.Color) {
			return errf(400, "bad_request", "invalid color")
		}
	case "color":
		if !hexColor.MatchString(wp.Color) {
			return errf(400, "bad_request", "invalid color")
		}
		wp.Media, wp.Color = "", strings.ToLower(wp.Color)
	case "photo":
		if !s.ownsMedia(u.ID, wp.Media, "image") {
			return errf(400, "bad_request", "the wallpaper must be a photo you uploaded")
		}
		wp.Color = ""
		s.keepMedia(wp.Media) // a wallpaper stays until it is changed
	default:
		return errf(400, "bad_request", "unknown wallpaper kind")
	}
	value := ""
	if wp.Kind != "" {
		b, _ := json.Marshal(wp)
		value = string(b)
	}
	targets := []int64{u.ID}
	if req.ForBoth && typ == "direct" {
		if peer, err := s.directPeer(id, u.ID); err == nil && peer.ID != u.ID {
			targets = append(targets, peer.ID)
		}
	}
	for _, uid := range targets {
		if _, err := s.db.Exec(`UPDATE chat_members SET wallpaper=? WHERE chat_id=? AND user_id=?`, value, id, uid); err != nil {
			return err
		}
		s.hub.sendTo(uid, "chat_update", map[string]int64{"chatId": id})
	}
	c, err := s.chatView(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, c)
	return nil
}
