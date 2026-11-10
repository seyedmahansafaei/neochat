package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

// The admin panel, part two: activity insights (daily/weekly/monthly active people, 30-day
// trends, the busiest hours, what kinds of messages are sent, the busiest groups, security and
// feature use), a detail view for each account and group with more actions, announcements from
// the server's account to everyone, and a log of what admins did. Message text is never shown.

// audit records an admin action for the admin log.
func (s *Server) audit(actor int64, action, target string, detail any) {
	b, _ := json.Marshal(detail)
	if string(b) == "null" {
		b = []byte("")
	}
	s.db.Exec(`INSERT INTO admin_audit(actor_id, action, target, detail, at) VALUES(?,?,?,?,?)`,
		actor, action, trimLen(target, 120), string(b), nowMs())
}

func (s *Server) handleAdminInsights(w http.ResponseWriter, r *http.Request, u *User) error {
	now := time.Now()
	_, offSec := now.Zone()
	off := int64(offSec) * 1000
	day := int64(86400_000)
	ago := func(d int) int64 { return now.Add(-time.Duration(d) * 24 * time.Hour).UnixMilli() }
	out := map[string]any{}
	n := func(q string, args ...any) int64 {
		var v int64
		s.db.QueryRow(q, args...).Scan(&v)
		return v
	}
	active := func(since int64) int64 {
		return n(`SELECT COUNT(*) FROM users u WHERE u.deleted=0 AND u.username<>'system' AND (u.last_seen>?
		OR EXISTS(SELECT 1 FROM sessions x WHERE x.user_id=u.id AND x.last_used>?))`, since, since)
	}
	out["dau"], out["wau"], out["mau"] = active(ago(1)), active(ago(7)), active(ago(30))
	out["users"] = n(`SELECT COUNT(*) FROM users WHERE deleted=0 AND username<>'system'`)
	out["new7d"] = n(`SELECT COUNT(*) FROM users WHERE deleted=0 AND created_at>?`, ago(7))
	out["new30d"] = n(`SELECT COUNT(*) FROM users WHERE deleted=0 AND created_at>?`, ago(30))
	out["messages7d"] = n(`SELECT COUNT(*) FROM messages WHERE created_at>?`, ago(7))
	out["messages30d"] = n(`SELECT COUNT(*) FROM messages WHERE created_at>?`, ago(30))

	// 30 days, one bucket per local day.
	type point struct {
		Day      string `json:"day"`
		Messages int64  `json:"messages"`
		Active   int64  `json:"active"`
		Signups  int64  `json:"signups"`
		Calls    int64  `json:"calls"`
	}
	first := (now.UnixMilli()+off)/day - 29
	series := make([]point, 30)
	for i := range series {
		series[i].Day = time.UnixMilli((first+int64(i))*day - off).Format("2006-01-02")
	}
	fill := func(q string, set func(p *point, v int64)) {
		rows, err := s.db.Query(q, off, day, ago(31))
		if err != nil {
			return
		}
		defer rows.Close()
		for rows.Next() {
			var d, v int64
			if rows.Scan(&d, &v) == nil && d >= first && d < first+30 {
				set(&series[d-first], v)
			}
		}
	}
	fill(`SELECT (created_at+?)/?, COUNT(*) FROM messages WHERE created_at>? GROUP BY 1`, func(p *point, v int64) { p.Messages = v })
	fill(`SELECT (created_at+?)/?, COUNT(DISTINCT sender_id) FROM messages WHERE created_at>? GROUP BY 1`, func(p *point, v int64) { p.Active = v })
	fill(`SELECT (created_at+?)/?, COUNT(*) FROM users WHERE created_at>? GROUP BY 1`, func(p *point, v int64) { p.Signups = v })
	fill(`SELECT (started_at+?)/?, COUNT(*) FROM calls WHERE started_at>? GROUP BY 1`, func(p *point, v int64) { p.Calls = v })
	out["series"] = series

	// Busiest hours: 7 weekdays (0 = Sunday) × 24 hours, last 30 days, local time.
	heat := make([][]int64, 7)
	for i := range heat {
		heat[i] = make([]int64, 24)
	}
	if rows, err := s.db.Query(`SELECT CAST(strftime('%w', (created_at+?)/1000, 'unixepoch') AS INTEGER),
		CAST(strftime('%H', (created_at+?)/1000, 'unixepoch') AS INTEGER), COUNT(*)
		FROM messages WHERE created_at>? GROUP BY 1, 2`, off, off, ago(30)); err == nil {
		for rows.Next() {
			var wd, h int
			var v int64
			if rows.Scan(&wd, &h, &v) == nil && wd >= 0 && wd < 7 && h >= 0 && h < 24 {
				heat[wd][h] = v
			}
		}
		rows.Close()
	}
	out["heat"] = heat

	type kv struct {
		Key   string `json:"key"`
		Count int64  `json:"count"`
	}
	kinds := []kv{}
	if rows, err := s.db.Query(`SELECT kind, COUNT(*) FROM messages WHERE created_at>? AND kind<>'system' GROUP BY kind ORDER BY 2 DESC`, ago(30)); err == nil {
		for rows.Next() {
			var x kv
			if rows.Scan(&x.Key, &x.Count) == nil {
				kinds = append(kinds, x)
			}
		}
		rows.Close()
	}
	out["kinds"] = kinds

	type room struct {
		ID       int64  `json:"id"`
		Type     string `json:"type"`
		Title    string `json:"title"`
		Avatar   string `json:"avatar"`
		Members  int64  `json:"members"`
		Messages int64  `json:"messages"`
	}
	rooms := []room{}
	if rows, err := s.db.Query(`SELECT c.id, c.type, c.title, c.avatar, (SELECT COUNT(*) FROM chat_members x WHERE x.chat_id=c.id), COUNT(m.id)
		FROM messages m JOIN chats c ON c.id=m.chat_id WHERE m.created_at>? AND c.type<>'direct'
		GROUP BY c.id ORDER BY 6 DESC LIMIT 8`, ago(7)); err == nil {
		for rows.Next() {
			var x room
			if rows.Scan(&x.ID, &x.Type, &x.Title, &x.Avatar, &x.Members, &x.Messages) == nil {
				rooms = append(rooms, x)
			}
		}
		rows.Close()
	}
	out["topRooms"] = rooms

	type person struct {
		ID       int64  `json:"id"`
		Name     string `json:"name"`
		Username string `json:"username"`
		Avatar   string `json:"avatar"`
		Messages int64  `json:"messages"`
	}
	people := []person{}
	if rows, err := s.db.Query(`SELECT u.id, u.display_name, u.username, u.avatar, COUNT(m.id) FROM messages m JOIN users u ON u.id=m.sender_id
		WHERE m.created_at>? AND m.kind<>'system' AND u.username<>'system' GROUP BY u.id ORDER BY 5 DESC LIMIT 8`, ago(7)); err == nil {
		for rows.Next() {
			var x person
			if rows.Scan(&x.ID, &x.Name, &x.Username, &x.Avatar, &x.Messages) == nil {
				people = append(people, x)
			}
		}
		rows.Close()
	}
	out["topPeople"] = people

	var calls7, answered7, video7, minutes7 int64
	s.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(answered_at>0),0), COALESCE(SUM(video),0),
		COALESCE(SUM(CASE WHEN answered_at>0 AND ended_at>answered_at THEN ended_at-answered_at ELSE 0 END),0)/60000
		FROM calls WHERE started_at>?`, ago(7)).Scan(&calls7, &answered7, &video7, &minutes7)
	out["calls"] = map[string]int64{"total": calls7, "answered": answered7, "video": video7, "minutes": minutes7}

	out["security"] = map[string]int64{
		"twoFactor":   n(`SELECT COUNT(*) FROM users WHERE deleted=0 AND totp_secret<>''`),
		"passkeys":    n(`SELECT COUNT(DISTINCT user_id) FROM passkeys`),
		"admins":      n(`SELECT COUNT(*) FROM users WHERE deleted=0 AND is_admin=1`),
		"banned":      n(`SELECT COUNT(*) FROM users WHERE deleted=0 AND banned=1`),
		"openReports": n(`SELECT COUNT(*) FROM reports WHERE status='open'`),
		"sessions":    n(`SELECT COUNT(*) FROM sessions`),
	}
	out["features"] = map[string]int64{
		"stories":       n(`SELECT COUNT(*) FROM stories WHERE expires_at>?`, now.UnixMilli()),
		"secretChats":   n(`SELECT COUNT(*) FROM secret_chats WHERE state='active'`),
		"stickerPacks":  n(`SELECT COUNT(*) FROM sticker_packs`),
		"gifs":          n(`SELECT COUNT(*) FROM gifs`),
		"polls30d":      n(`SELECT COUNT(*) FROM messages WHERE kind='poll' AND created_at>?`, ago(30)),
		"groupCalls7d":  n(`SELECT COUNT(*) FROM group_calls WHERE started_at>?`, ago(7)),
		"bots":          n(`SELECT COUNT(*) FROM users WHERE is_bot=1 AND deleted=0`),
		"communities":   n(`SELECT COUNT(*) FROM communities`),
		"forumTopics":   n(`SELECT COUNT(*) FROM topics`),
		"channelsPosts": n(`SELECT COUNT(*) FROM messages m JOIN chats c ON c.id=m.chat_id WHERE c.type='channel' AND m.created_at>?`, ago(30)),
	}
	writeJSON(w, 200, out)
	return nil
}

// handleAdminUserDetail: one account for admins — numbers and devices, never message text.
func (s *Server) handleAdminUserDetail(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	x, err := s.userByID(id)
	if err != nil {
		return err
	}
	n := func(q string, args ...any) int64 {
		var v int64
		s.db.QueryRow(q, args...).Scan(&v)
		return v
	}
	var quota int64
	var secret string
	s.db.QueryRow(`SELECT quota_mb, totp_secret FROM users WHERE id=?`, id).Scan(&quota, &secret)
	type session struct {
		ID        int64  `json:"id"`
		UserAgent string `json:"userAgent"`
		IP        string `json:"ip"`
		CreatedAt int64  `json:"createdAt"`
		LastUsed  int64  `json:"lastUsed"`
	}
	sessions := []session{}
	if rows, err := s.db.Query(`SELECT id, user_agent, ip, created_at, last_used FROM sessions WHERE user_id=? ORDER BY last_used DESC LIMIT 50`, id); err == nil {
		for rows.Next() {
			var v session
			if rows.Scan(&v.ID, &v.UserAgent, &v.IP, &v.CreatedAt, &v.LastUsed) == nil {
				sessions = append(sessions, v)
			}
		}
		rows.Close()
	}
	now := time.Now()
	_, offSec := now.Zone()
	off := int64(offSec) * 1000
	day := int64(86400_000)
	first := (now.UnixMilli()+off)/day - 13
	activity := make([]int64, 14)
	if rows, err := s.db.Query(`SELECT (created_at+?)/?, COUNT(*) FROM messages WHERE sender_id=? AND created_at>? GROUP BY 1`,
		off, day, id, now.Add(-15*24*time.Hour).UnixMilli()); err == nil {
		for rows.Next() {
			var d, v int64
			if rows.Scan(&d, &v) == nil && d >= first && d < first+14 {
				activity[d-first] = v
			}
		}
		rows.Close()
	}
	pub := *x
	pub.Online = s.hub.online(id)
	writeJSON(w, 200, map[string]any{
		"user":      &pub,
		"messages":  n(`SELECT COUNT(*) FROM messages WHERE sender_id=?`, id),
		"direct":    n(`SELECT COUNT(*) FROM chat_members cm JOIN chats c ON c.id=cm.chat_id WHERE cm.user_id=? AND c.type='direct'`, id),
		"groups":    n(`SELECT COUNT(*) FROM chat_members cm JOIN chats c ON c.id=cm.chat_id WHERE cm.user_id=? AND c.type='group'`, id),
		"channels":  n(`SELECT COUNT(*) FROM chat_members cm JOIN chats c ON c.id=cm.chat_id WHERE cm.user_id=? AND c.type='channel'`, id),
		"owned":     n(`SELECT COUNT(*) FROM chats WHERE owner_id=? AND type<>'direct'`, id),
		"usedBytes": n(`SELECT COALESCE(SUM(size),0) FROM media WHERE owner_id=? AND removed=0 AND keep=0`, id),
		"files":     n(`SELECT COUNT(*) FROM media WHERE owner_id=? AND removed=0`, id),
		"quotaMB":   quota,
		"twoFactor": secret != "",
		"passkeys":  n(`SELECT COUNT(*) FROM passkeys WHERE user_id=?`, id),
		"reports":   n(`SELECT COUNT(*) FROM reports WHERE (target_type='user' AND target_id=?) OR (target_type='message' AND target_id IN (SELECT id FROM messages WHERE sender_id=?))`, id, id),
		"stories":   n(`SELECT COUNT(*) FROM stories WHERE user_id=? AND expires_at>?`, id, nowMs()),
		"calls":     n(`SELECT COUNT(*) FROM calls WHERE caller_id=? OR callee_id=?`, id, id),
		"sessions":  sessions,
		"activity":  activity,
	})
	return nil
}

// handleAdminUserAction: sign an account out everywhere, or turn off its two-step verification
// (for someone who lost their phone and their recovery codes).
func (s *Server) handleAdminUserAction(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	x, err := s.userByID(id)
	if err != nil {
		return err
	}
	var req struct {
		Action string `json:"action"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	switch req.Action {
	case "signout":
		s.db.Exec(`DELETE FROM sessions WHERE user_id=?`, id)
		s.hub.disconnectUser(id)
	case "reset2fa":
		s.db.Exec(`UPDATE users SET totp_secret='', totp_pending='' WHERE id=?`, id)
		s.db.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, id)
	case "removePasskeys":
		s.db.Exec(`DELETE FROM passkeys WHERE user_id=?`, id)
	default:
		return errf(400, "bad_request", "unknown action")
	}
	s.audit(u.ID, "user_"+req.Action, "@"+x.Username, nil)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) handleAdminRoomDetail(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var typ, title, handle, avatar, desc string
	var owner, created, last int64
	var protected int
	if s.db.QueryRow(`SELECT type, title, COALESCE(handle,''), avatar, description, owner_id, created_at, last_msg_at, protected FROM chats WHERE id=? AND type<>'direct'`, id).
		Scan(&typ, &title, &handle, &avatar, &desc, &owner, &created, &last, &protected) != nil {
		return errNotFound
	}
	n := func(q string, args ...any) int64 {
		var v int64
		s.db.QueryRow(q, args...).Scan(&v)
		return v
	}
	type member struct {
		ID       int64  `json:"id"`
		Name     string `json:"name"`
		Username string `json:"username"`
		Avatar   string `json:"avatar"`
		Role     string `json:"role"`
		Messages int64  `json:"messages"`
	}
	members := []member{}
	if rows, err := s.db.Query(`SELECT u.id, u.display_name, u.username, u.avatar, cm.role,
		(SELECT COUNT(*) FROM messages m WHERE m.chat_id=cm.chat_id AND m.sender_id=u.id)
		FROM chat_members cm JOIN users u ON u.id=cm.user_id WHERE cm.chat_id=?
		ORDER BY CASE cm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, 6 DESC LIMIT 100`, id); err == nil {
		for rows.Next() {
			var x member
			if rows.Scan(&x.ID, &x.Name, &x.Username, &x.Avatar, &x.Role, &x.Messages) == nil {
				members = append(members, x)
			}
		}
		rows.Close()
	}
	writeJSON(w, 200, map[string]any{
		"id": id, "type": typ, "title": title, "handle": handle, "avatar": avatar, "description": desc,
		"ownerId": owner, "createdAt": created, "lastMessageAt": last, "protected": protected == 1,
		"memberCount": n(`SELECT COUNT(*) FROM chat_members WHERE chat_id=?`, id),
		"messages":    n(`SELECT COUNT(*) FROM messages WHERE chat_id=?`, id),
		"messages7d":  n(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND created_at>?`, id, time.Now().Add(-7*24*time.Hour).UnixMilli()),
		"mediaBytes":  n(`SELECT COALESCE(SUM(md.size),0) FROM messages m JOIN media md ON md.id=m.media_id WHERE m.chat_id=? AND md.removed=0`, id),
		"reports":     n(`SELECT COUNT(*) FROM reports WHERE status='open' AND ((target_type='chat' AND target_id=?) OR (target_type='message' AND target_id IN (SELECT id FROM messages WHERE chat_id=?)))`, id, id),
		"members":     members,
	})
	return nil
}

// handleAdminUpdateRoom hands a group or channel to another member (a server admin's rescue when
// the owner is gone).
func (s *Server) handleAdminUpdateRoom(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var req struct {
		OwnerID int64 `json:"ownerId"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	var title string
	var old int64
	if s.db.QueryRow(`SELECT title, owner_id FROM chats WHERE id=? AND type<>'direct'`, id).Scan(&title, &old) != nil {
		return errNotFound
	}
	if req.OwnerID > 0 && req.OwnerID != old {
		if _, _, err := s.member(id, req.OwnerID); err != nil {
			return errf(400, "bad_request", "the new owner must be a member")
		}
		s.db.Exec(`UPDATE chat_members SET role='admin' WHERE chat_id=? AND user_id=?`, id, old)
		s.db.Exec(`UPDATE chat_members SET role='owner' WHERE chat_id=? AND user_id=?`, id, req.OwnerID)
		s.db.Exec(`UPDATE chats SET owner_id=? WHERE id=?`, req.OwnerID, id)
		s.audit(u.ID, "room_owner", title, map[string]int64{"from": old, "to": req.OwnerID})
		ids, _ := s.memberIDs(id)
		s.hub.sendToMany(ids, "chat_update", map[string]int64{"chatId": id})
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleAdminBroadcast sends an announcement from the server's "NeoChat" account to everyone (or
// to the people active in the last N days).
func (s *Server) handleAdminBroadcast(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Text       string `json:"text"`
		ActiveDays int    `json:"activeDays"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	text := strings.TrimSpace(req.Text)
	if text == "" || len([]rune(text)) > s.cfg().MaxMessageLen {
		return errf(400, "bad_request", "write the announcement")
	}
	if !s.limiter.allow("broadcast:"+itoa(u.ID), 10, time.Hour) {
		return errf(429, "rate_limited", "too many announcements, try again later")
	}
	sys := s.systemUserID()
	q := `SELECT id FROM users WHERE deleted=0 AND banned=0 AND id<>? AND is_bot=0`
	args := []any{sys}
	if req.ActiveDays > 0 {
		q += ` AND last_seen>?`
		args = append(args, time.Now().Add(-time.Duration(req.ActiveDays)*24*time.Hour).UnixMilli())
	}
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	// Written in the background: on a big server this is thousands of chats.
	go func() {
		for _, id := range ids {
			chatID, created, err := s.ensureDirect(sys, id)
			if err != nil {
				continue
			}
			if _, err := s.insertMessageOpts(chatID, sys, "text", text, "", 0, msgOpts{}); err == nil && created {
				s.hub.sendTo(id, "chat_update", map[string]int64{"chatId": chatID})
			}
		}
	}()
	s.audit(u.ID, "broadcast", trimLen(text, 80), map[string]int{"sent": len(ids)})
	writeJSON(w, 200, map[string]int{"sent": len(ids)})
	return nil
}

func (s *Server) handleAdminAudit(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(`SELECT a.id, a.action, a.target, a.detail, a.at, COALESCE(x.display_name,''), COALESCE(x.username,'')
		FROM admin_audit a LEFT JOIN users x ON x.id=a.actor_id ORDER BY a.id DESC LIMIT 300`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type entry struct {
		ID       int64           `json:"id"`
		Action   string          `json:"action"`
		Target   string          `json:"target"`
		Detail   json.RawMessage `json:"detail,omitempty"`
		At       int64           `json:"at"`
		Actor    string          `json:"actor"`
		Username string          `json:"username"`
	}
	out := []entry{}
	for rows.Next() {
		var e entry
		var detail string
		if rows.Scan(&e.ID, &e.Action, &e.Target, &detail, &e.At, &e.Actor, &e.Username) == nil {
			if detail != "" {
				e.Detail = json.RawMessage(detail)
			}
			out = append(out, e)
		}
	}
	writeJSON(w, 200, out)
	return rows.Err()
}
