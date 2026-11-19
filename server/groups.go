package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// Groups and channels like Telegram's: what each admin may do, what members may send, slow mode,
// time-limited restrictions, member tags, rules and a welcome, the log of admin actions, handing
// over ownership, and statistics.

// Rights of an admin. The owner has them all; a new admin gets all but "promote".
type Rights map[string]bool

var rightNames = []string{"delete", "ban", "pin", "invite", "info", "calls", "promote", "topics"}

func defaultAdminRights() Rights {
	r := Rights{}
	for _, n := range rightNames {
		r[n] = n != "promote"
	}
	return r
}

func parseRights(raw string) Rights {
	if raw == "" {
		return defaultAdminRights()
	}
	r := Rights{}
	if json.Unmarshal([]byte(raw), &r) != nil {
		return defaultAdminRights()
	}
	return r
}

// Perms: what ordinary members of a group may do.
type Perms map[string]bool

var permNames = []string{"send", "media", "voice", "links", "polls", "invite", "pin", "topics"}

func parsePerms(raw string) Perms {
	p := Perms{"send": true, "media": true, "voice": true, "links": true, "polls": true, "invite": true, "pin": false, "topics": true}
	if raw != "" {
		var saved Perms
		if json.Unmarshal([]byte(raw), &saved) == nil {
			for k, v := range saved {
				if _, ok := p[k]; ok {
					p[k] = v
				}
			}
		}
	}
	return p
}

// can reports whether uid may use an admin right in the chat.
func (s *Server) can(chatID, uid int64, right string) bool {
	var role, rights string
	if s.db.QueryRow(`SELECT role, rights FROM chat_members WHERE chat_id=? AND user_id=?`, chatID, uid).Scan(&role, &rights) != nil {
		return false
	}
	switch role {
	case "owner":
		return true
	case "admin":
		return parseRights(rights)[right]
	}
	return false
}

// memberMay reports whether uid may do something ordinary members may be allowed (pin, invite,
// create topics): admins by their rights, members by the group's permissions.
func (s *Server) memberMay(chatID, uid int64, perm string) bool {
	var role, rights, perms string
	if s.db.QueryRow(`SELECT cm.role, cm.rights, c.perms FROM chat_members cm JOIN chats c ON c.id=cm.chat_id
		WHERE cm.chat_id=? AND cm.user_id=?`, chatID, uid).Scan(&role, &rights, &perms) != nil {
		return false
	}
	switch role {
	case "owner":
		return true
	case "admin":
		return parseRights(rights)[perm] || parsePerms(perms)[perm]
	}
	return parsePerms(perms)[perm]
}

// checkCanPost applies a group's rules to a new message from a member: permissions, a personal
// restriction, slow mode and the group rules. Admins are never limited.
func (s *Server) checkCanPost(chatID int64, u *User, kind, text string, hasMedia bool) error {
	var role, perms, rules string
	var until, slow, rulesOK int64
	if err := s.db.QueryRow(`SELECT cm.role, cm.restricted_until, cm.rules_ok, c.perms, c.slow_mode, c.rules
		FROM chat_members cm JOIN chats c ON c.id=cm.chat_id WHERE cm.chat_id=? AND cm.user_id=?`, chatID, u.ID).
		Scan(&role, &until, &rulesOK, &perms, &slow, &rules); err != nil {
		return errNotFound
	}
	if role != "member" {
		return nil
	}
	if until == -1 || until > nowMs() {
		return errf(403, "restricted", "an admin has stopped you from sending messages here for now")
	}
	p := parsePerms(perms)
	switch {
	case !p["send"]:
		return errf(403, "restricted", "only admins can send messages in this group")
	case kind == "voice" && !p["voice"]:
		return errf(403, "restricted", "voice messages are not allowed in this group")
	case hasMedia && kind != "voice" && !p["media"]:
		return errf(403, "restricted", "photos, videos and files are not allowed in this group")
	case (kind == "poll" || kind == "todo") && !p["polls"]:
		return errf(403, "restricted", "polls are not allowed in this group")
	case !p["links"] && (strings.Contains(text, "http://") || strings.Contains(text, "https://")):
		return errf(403, "restricted", "links are not allowed in this group")
	}
	if rules != "" && rulesOK == 0 {
		return errf(403, "rules", "accept the group rules first")
	}
	if err := s.spamCheck(chatID, u.ID, text, hasMedia); err != nil {
		return err
	}
	if slow > 0 {
		var last int64
		s.db.QueryRow(`SELECT COALESCE(MAX(created_at),0) FROM messages WHERE chat_id=? AND sender_id=? AND kind<>'system'`, chatID, u.ID).Scan(&last)
		if wait := last + slow*1000 - nowMs(); wait > 0 {
			return errf(429, "slow_mode", fmt.Sprintf("slow mode: you can write again in %d s", (wait+999)/1000))
		}
	}
	return nil
}

// canDeliver applies to every way a message reaches a chat (send, forward, scheduled) the rules
// the chat has for its sender: only admins post in channels, a group's permissions and
// restrictions, and a person who blocked the sender does not get their messages.
func (s *Server) canDeliver(chatID int64, u *User, kind, text string, hasMedia bool) error {
	typ, role, err := s.member(chatID, u.ID)
	if err != nil {
		return err
	}
	switch typ {
	case "channel":
		if !isAdminRole(role) {
			return errf(403, "forbidden", "only channel admins can post")
		}
	case "group":
		return s.checkCanPost(chatID, u, kind, text, hasMedia)
	case "direct":
		if peer, err := s.directPeer(chatID, u.ID); err == nil && peer.ID != u.ID && s.blocked(peer.ID, u.ID) {
			return errf(403, "blocked", "this person does not accept your messages")
		}
	}
	return nil
}

// logAdmin records an admin action for the group's "recent actions".
func (s *Server) logAdmin(chatID, actor int64, action string, target int64, data any) {
	raw := ""
	if data != nil {
		b, _ := json.Marshal(data)
		raw = string(b)
	}
	s.db.Exec(`INSERT INTO admin_log(chat_id, actor_id, action, target_id, data, at) VALUES(?,?,?,?,?,?)`, chatID, actor, action, target, raw, nowMs())
}

// handleUpdateMemberFull changes someone's role, admin rights, tag or restriction.
func (s *Server) handleUpdateMember(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	uid, err := pathID(r, "uid")
	if err != nil {
		return err
	}
	typ, role, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	_, targetRole, err := s.member(id, uid)
	if err != nil {
		return err
	}
	if typ == "direct" || targetRole == "owner" {
		return errForbidden
	}
	var req struct {
		Role          string  `json:"role"`
		Rights        Rights  `json:"rights"`
		Title         *string `json:"title"`
		RestrictUntil *int64  `json:"restrictUntil"` // 0 lifts it, -1 forever, else a time
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Role != "" || req.Rights != nil {
		if !s.can(id, u.ID, "promote") || uid == u.ID {
			return errForbidden
		}
		if req.Role == "" {
			req.Role = targetRole
		}
		if req.Role != "admin" && req.Role != "member" {
			return errf(400, "bad_request", "role must be admin or member")
		}
		// Only the owner changes or demotes someone who is already an admin, so an admin can't
		// strip the others (and then remove them).
		if targetRole == "admin" && role != "owner" {
			return errForbidden
		}
		// An admin may only give rights they have themselves, the default set included.
		rights := ""
		if req.Role == "admin" {
			wanted := req.Rights
			if wanted == nil {
				wanted = defaultAdminRights()
			}
			given := Rights{}
			for _, n := range rightNames {
				given[n] = wanted[n] && (role == "owner" || s.can(id, u.ID, n))
			}
			b, _ := json.Marshal(given)
			rights = string(b)
		}
		if _, err := s.db.Exec(`UPDATE chat_members SET role=?, rights=? WHERE chat_id=? AND user_id=? AND role<>'owner'`, req.Role, rights, id, uid); err != nil {
			return err
		}
		s.logAdmin(id, u.ID, "role", uid, map[string]any{"role": req.Role, "rights": req.Rights})
	}
	if req.Title != nil {
		if !s.can(id, u.ID, "info") {
			return errForbidden
		}
		t := trimLen(*req.Title, 24)
		s.db.Exec(`UPDATE chat_members SET title=? WHERE chat_id=? AND user_id=?`, t, id, uid)
		s.logAdmin(id, u.ID, "tag", uid, map[string]string{"title": t})
	}
	if req.RestrictUntil != nil {
		if !s.can(id, u.ID, "ban") || targetRole == "admin" && role != "owner" {
			return errForbidden
		}
		until := *req.RestrictUntil
		if until != -1 && until != 0 && until < nowMs() {
			until = 0
		}
		s.db.Exec(`UPDATE chat_members SET restricted_until=? WHERE chat_id=? AND user_id=?`, until, id, uid)
		s.logAdmin(id, u.ID, "restrict", uid, map[string]int64{"until": until})
	}
	s.hub.sendTo(uid, "chat_update", map[string]int64{"chatId": id})
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleGroupSettings changes what members may do and the group's options.
func (s *Server) handleGroupSettings(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, _, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if typ == "direct" || !s.can(id, u.ID, "info") {
		return errForbidden
	}
	var req struct {
		Perms      Perms     `json:"perms"`
		SlowMode   *int      `json:"slowMode"`
		Welcome    *string   `json:"welcome"`
		Rules      *string   `json:"rules"`
		Forum      *bool     `json:"forum"`
		Signatures *bool     `json:"signatures"`
		DmEnabled  *bool     `json:"dmEnabled"`
		LinkedChat *int64    `json:"linkedChat"`
		AntiSpam   *AntiSpam `json:"antiSpam"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	changes := map[string]any{}
	if req.AntiSpam != nil && typ == "group" {
		a := cleanAntiSpam(*req.AntiSpam)
		b, _ := json.Marshal(a)
		s.db.Exec(`UPDATE chats SET antispam=? WHERE id=?`, string(b), id)
		changes["antiSpam"] = a
	}
	if req.Perms != nil {
		p := Perms{}
		for _, n := range permNames {
			p[n] = req.Perms[n]
		}
		b, _ := json.Marshal(p)
		s.db.Exec(`UPDATE chats SET perms=? WHERE id=?`, string(b), id)
		changes["perms"] = p
	}
	if req.SlowMode != nil {
		v := min(max(*req.SlowMode, 0), 3600)
		s.db.Exec(`UPDATE chats SET slow_mode=? WHERE id=?`, v, id)
		changes["slowMode"] = v
	}
	if req.Welcome != nil {
		s.db.Exec(`UPDATE chats SET welcome=? WHERE id=?`, trimLen(*req.Welcome, 500), id)
		changes["welcome"] = true
	}
	if req.Rules != nil {
		rules := trimLen(*req.Rules, 2000)
		var old string
		s.db.QueryRow(`SELECT rules FROM chats WHERE id=?`, id).Scan(&old)
		s.db.Exec(`UPDATE chats SET rules=? WHERE id=?`, rules, id)
		if rules != old {
			// New rules are accepted again by everyone.
			s.db.Exec(`UPDATE chat_members SET rules_ok=0 WHERE chat_id=?`, id)
		}
		changes["rules"] = true
	}
	if req.Forum != nil && typ == "group" {
		s.db.Exec(`UPDATE chats SET forum=? WHERE id=?`, boolInt(*req.Forum), id)
		changes["forum"] = *req.Forum
	}
	if req.Signatures != nil && typ == "channel" {
		s.db.Exec(`UPDATE chats SET signatures=? WHERE id=?`, boolInt(*req.Signatures), id)
		changes["signatures"] = *req.Signatures
	}
	if req.DmEnabled != nil && typ == "channel" {
		s.db.Exec(`UPDATE chats SET dm_enabled=? WHERE id=?`, boolInt(*req.DmEnabled), id)
		changes["dm"] = *req.DmEnabled
	}
	if req.LinkedChat != nil && typ == "channel" {
		group := *req.LinkedChat
		if group > 0 {
			gt, _, err := s.member(group, u.ID)
			if err != nil || gt != "group" || !s.can(group, u.ID, "info") {
				return errf(400, "bad_request", "pick a group you manage as the discussion group")
			}
		}
		var old int64
		s.db.QueryRow(`SELECT linked_chat FROM chats WHERE id=?`, id).Scan(&old)
		if old > 0 {
			s.db.Exec(`UPDATE chats SET linked_chat=0 WHERE id=?`, old)
			s.notifyChatUpdate(old)
		}
		s.db.Exec(`UPDATE chats SET linked_chat=? WHERE id=?`, group, id)
		if group > 0 {
			s.db.Exec(`UPDATE chats SET linked_chat=? WHERE id=?`, id, group)
			s.notifyChatUpdate(group)
		}
		changes["linked"] = group
	}
	if len(changes) > 0 {
		s.logAdmin(id, u.ID, "settings", 0, changes)
	}
	s.notifyChatUpdate(id)
	c, err := s.chatView(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, c)
	return nil
}

func (s *Server) handleAcceptRules(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	s.db.Exec(`UPDATE chat_members SET rules_ok=1 WHERE chat_id=? AND user_id=?`, id, u.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleAdminLog lists the last week of admin actions in a group or channel.
func (s *Server) handleAdminLog(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	_, role, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if !isAdminRole(role) {
		return errForbidden
	}
	rows, err := s.db.Query(`SELECT l.id, l.action, l.target_id, l.data, l.at, l.actor_id, COALESCE(a.display_name,''), COALESCE(t.display_name,'')
FROM admin_log l LEFT JOIN users a ON a.id=l.actor_id LEFT JOIN users t ON t.id=l.target_id
WHERE l.chat_id=? AND l.at>? ORDER BY l.id DESC LIMIT 300`, id, nowMs()-7*dayMs)
	if err != nil {
		return err
	}
	defer rows.Close()
	type entry struct {
		ID         int64           `json:"id"`
		Action     string          `json:"action"`
		TargetID   int64           `json:"targetId,omitempty"`
		Data       json.RawMessage `json:"data,omitempty"`
		At         int64           `json:"at"`
		ActorID    int64           `json:"actorId"`
		ActorName  string          `json:"actorName"`
		TargetName string          `json:"targetName,omitempty"`
	}
	out := []entry{}
	for rows.Next() {
		var e entry
		var data string
		if err := rows.Scan(&e.ID, &e.Action, &e.TargetID, &data, &e.At, &e.ActorID, &e.ActorName, &e.TargetName); err != nil {
			return err
		}
		if data != "" {
			e.Data = json.RawMessage(data)
		}
		out = append(out, e)
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

// handleTransfer hands a group or channel to another member; the owner confirms with their password.
func (s *Server) handleTransfer(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, role, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if typ == "direct" || role != "owner" {
		return errForbidden
	}
	var req struct {
		UserID   int64  `json:"userId"`
		Password string `json:"password"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	var hash string
	s.db.QueryRow(`SELECT password_hash FROM users WHERE id=?`, u.ID).Scan(&hash)
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(req.Password)) != nil {
		return errf(403, "bad_password", "the password is not right")
	}
	if _, _, err := s.member(id, req.UserID); err != nil || req.UserID == u.ID {
		return errf(400, "bad_request", "pick a member of this group")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	tx.Exec(`UPDATE chat_members SET role='admin', rights=? WHERE chat_id=? AND user_id=?`, mustRights(defaultAdminRights()), id, u.ID)
	tx.Exec(`UPDATE chat_members SET role='owner', rights='' WHERE chat_id=? AND user_id=?`, id, req.UserID)
	tx.Exec(`UPDATE chats SET owner_id=? WHERE id=?`, req.UserID, id)
	if err := tx.Commit(); err != nil {
		return err
	}
	s.logAdmin(id, u.ID, "transfer", req.UserID, nil)
	s.notifyChatUpdate(id)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func mustRights(r Rights) string {
	b, _ := json.Marshal(r)
	return string(b)
}

// handleStats: members and messages over the last 30 days, busy hours, the most active members
// (groups) and the most viewed posts (channels). Admins only.
func (s *Server) handleStats(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, role, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if typ == "direct" || !isAdminRole(role) {
		return errForbidden
	}
	now := time.Now()
	start := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).AddDate(0, 0, -29)
	type day struct {
		Day      int64 `json:"day"`
		Members  int   `json:"members"`
		Messages int   `json:"messages"`
	}
	days := make([]day, 30)
	for i := range days {
		d := start.AddDate(0, 0, i)
		days[i].Day = d.UnixMilli()
		end := d.AddDate(0, 0, 1).UnixMilli()
		s.db.QueryRow(`SELECT COUNT(*) FROM chat_members WHERE chat_id=? AND joined_at<?`, id, end).Scan(&days[i].Members)
		s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND kind<>'system' AND created_at>=? AND created_at<?`, id, d.UnixMilli(), end).Scan(&days[i].Messages)
	}
	hours := make([]int, 24)
	rows, err := s.db.Query(`SELECT created_at FROM messages WHERE chat_id=? AND kind<>'system' AND created_at>=?`, id, start.UnixMilli())
	if err == nil {
		for rows.Next() {
			var at int64
			if rows.Scan(&at) == nil {
				hours[time.UnixMilli(at).Hour()]++
			}
		}
		rows.Close()
	}
	type top struct {
		Name  string `json:"name"`
		Count int    `json:"count"`
		ID    int64  `json:"id"`
		Text  string `json:"text,omitempty"`
	}
	tops := []top{}
	if typ == "channel" {
		rows, err = s.db.Query(`SELECT id, text, views FROM messages WHERE chat_id=? AND kind<>'system' ORDER BY views DESC LIMIT 10`, id)
		if err == nil {
			for rows.Next() {
				var t top
				if rows.Scan(&t.ID, &t.Text, &t.Count) == nil {
					t.Text = trimLen(t.Text, 80)
					tops = append(tops, t)
				}
			}
			rows.Close()
		}
	} else {
		rows, err = s.db.Query(`SELECT u.id, u.display_name, COUNT(*) FROM messages m JOIN users u ON u.id=m.sender_id
WHERE m.chat_id=? AND m.kind<>'system' AND m.created_at>=? GROUP BY u.id ORDER BY COUNT(*) DESC LIMIT 10`, id, start.UnixMilli())
		if err == nil {
			for rows.Next() {
				var t top
				if rows.Scan(&t.ID, &t.Name, &t.Count) == nil {
					tops = append(tops, t)
				}
			}
			rows.Close()
		}
	}
	writeJSON(w, 200, map[string]any{"days": days, "hours": hours, "top": tops})
	return nil
}
