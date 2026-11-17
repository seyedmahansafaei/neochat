package main

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
)

// Extra invite links (named, limited, expiring, needing approval) and join requests; a channel's
// private messages from readers; communities that group chats under one name.

type InviteLink struct {
	Code      string `json:"code"`
	ChatID    int64  `json:"chatId"`
	Name      string `json:"name,omitempty"`
	Creator   int64  `json:"creator"`
	MaxUses   int    `json:"maxUses,omitempty"`
	Uses      int    `json:"uses"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	Approval  bool   `json:"approval,omitempty"`
	Revoked   bool   `json:"revoked,omitempty"`
	Requests  int    `json:"requests,omitempty"`
	CreatedAt int64  `json:"createdAt"`
}

func (s *Server) handleListLinks(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if !s.memberMay(id, u.ID, "invite") {
		return errForbidden
	}
	rows, err := s.db.Query(`SELECT l.code, l.chat_id, l.name, l.creator, l.max_uses, l.uses, l.expires_at, l.approval, l.revoked, l.created_at,
	(SELECT COUNT(*) FROM join_requests j WHERE j.chat_id=l.chat_id AND j.link=l.code)
FROM invite_links l WHERE l.chat_id=? ORDER BY l.revoked, l.created_at DESC`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []InviteLink{}
	for rows.Next() {
		var l InviteLink
		var approval, revoked int
		if err := rows.Scan(&l.Code, &l.ChatID, &l.Name, &l.Creator, &l.MaxUses, &l.Uses, &l.ExpiresAt, &approval, &revoked, &l.CreatedAt, &l.Requests); err != nil {
			return err
		}
		l.Approval, l.Revoked = approval == 1, revoked == 1
		out = append(out, l)
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

func (s *Server) handleCreateLink(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, _, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if typ == "direct" || !s.memberMay(id, u.ID, "invite") {
		return errForbidden
	}
	var req struct {
		Name      string `json:"name"`
		MaxUses   int    `json:"maxUses"`
		ExpiresAt int64  `json:"expiresAt"`
		Approval  bool   `json:"approval"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.ExpiresAt != 0 && req.ExpiresAt < nowMs()+60_000 {
		return errf(400, "bad_request", "the link must stay valid for at least a minute")
	}
	l := InviteLink{Code: randomToken(9), ChatID: id, Name: trimLen(req.Name, 40), Creator: u.ID,
		MaxUses: min(max(req.MaxUses, 0), 100000), ExpiresAt: req.ExpiresAt, Approval: req.Approval, CreatedAt: nowMs()}
	if _, err := s.db.Exec(`INSERT INTO invite_links(code, chat_id, name, creator, max_uses, expires_at, approval, created_at) VALUES(?,?,?,?,?,?,?,?)`,
		l.Code, id, l.Name, u.ID, l.MaxUses, l.ExpiresAt, boolInt(l.Approval), l.CreatedAt); err != nil {
		return err
	}
	s.logAdmin(id, u.ID, "link_new", 0, map[string]any{"name": l.Name, "approval": l.Approval})
	writeJSON(w, 201, l)
	return nil
}

func (s *Server) handleRevokeLink(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	code := r.PathValue("code")
	if !s.memberMay(id, u.ID, "invite") {
		return errForbidden
	}
	res, err := s.db.Exec(`UPDATE invite_links SET revoked=1 WHERE code=? AND chat_id=?`, code, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	s.logAdmin(id, u.ID, "link_revoke", 0, map[string]string{"code": code})
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// extraLink finds a usable extra invite link: not revoked, not expired, not used up.
func (s *Server) extraLink(code string) (*InviteLink, error) {
	var l InviteLink
	var approval, revoked int
	err := s.db.QueryRow(`SELECT code, chat_id, name, max_uses, uses, expires_at, approval, revoked FROM invite_links WHERE code=?`, code).
		Scan(&l.Code, &l.ChatID, &l.Name, &l.MaxUses, &l.Uses, &l.ExpiresAt, &approval, &revoked)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	l.Approval = approval == 1
	if revoked == 1 || (l.ExpiresAt > 0 && nowMs() > l.ExpiresAt) || (l.MaxUses > 0 && l.Uses >= l.MaxUses) {
		return nil, errf(410, "link_expired", "this invite link has expired")
	}
	return &l, nil
}

func (s *Server) handleJoinRequests(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if !s.memberMay(id, u.ID, "invite") {
		return errForbidden
	}
	rows, err := s.db.Query(`SELECT `+userCols+`, j.at, j.link FROM join_requests j JOIN users u ON u.id=j.user_id WHERE j.chat_id=? AND u.deleted=0 ORDER BY j.at`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	type req struct {
		User *User  `json:"user"`
		At   int64  `json:"at"`
		Link string `json:"link,omitempty"`
	}
	out := []req{}
	for rows.Next() {
		var x User
		var admin, banned, deleted, hide int
		var q req
		if err := rows.Scan(&x.ID, &x.Username, &x.DisplayName, &x.Bio, &x.Avatar, &admin, &banned, &deleted, &hide, &x.LastSeen, &x.CreatedAt, &x.IsBot, &x.Verified, &q.At, &q.Link); err != nil {
			return err
		}
		q.User = s.public(&x, u.ID)
		out = append(out, q)
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

func (s *Server) handleAnswerRequest(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	uid, err := pathID(r, "uid")
	if err != nil {
		return err
	}
	if !s.memberMay(id, u.ID, "invite") {
		return errForbidden
	}
	var req struct {
		Approve bool `json:"approve"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	var link string
	if s.db.QueryRow(`SELECT link FROM join_requests WHERE chat_id=? AND user_id=?`, id, uid).Scan(&link) != nil {
		return errNotFound
	}
	s.db.Exec(`DELETE FROM join_requests WHERE chat_id=? AND user_id=?`, id, uid)
	if req.Approve {
		if err := s.addMember(id, uid, uid); err != nil && !strings.Contains(err.Error(), "already") {
			return err
		}
		if link != "" {
			s.db.Exec(`UPDATE invite_links SET uses=uses+1 WHERE code=?`, link)
		}
	}
	s.logAdmin(id, u.ID, map[bool]string{true: "request_ok", false: "request_no"}[req.Approve], uid, nil)
	s.notifyRequests(id)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) notifyRequests(chatID int64) {
	rows, err := s.db.Query(`SELECT user_id FROM chat_members WHERE chat_id=? AND role IN ('owner','admin')`, chatID)
	if err != nil {
		return
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	var n int64
	s.db.QueryRow(`SELECT COUNT(*) FROM join_requests WHERE chat_id=?`, chatID).Scan(&n)
	s.hub.sendToMany(ids, "join_requests", map[string]int64{"chatId": chatID, "count": n})
}

// ---------------------------------------------------------------------------- channel DMs

// handleChannelDM opens (or creates) a private conversation between a reader and the channel's
// admins. The reader sees it as the channel; the admins see the reader's name.
func (s *Server) handleChannelDM(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, role, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	var enabled int
	var title, avatar string
	var owner int64
	s.db.QueryRow(`SELECT dm_enabled, title, avatar, owner_id FROM chats WHERE id=?`, id).Scan(&enabled, &title, &avatar, &owner)
	if typ != "channel" || enabled == 0 || isAdminRole(role) {
		return errf(400, "bad_request", "this channel does not take messages")
	}
	var chatID int64
	if s.db.QueryRow(`SELECT id FROM chats WHERE dm_of=? AND dm_user=?`, id, u.ID).Scan(&chatID) != nil {
		res, err := s.db.Exec(`INSERT INTO chats(type, title, avatar, owner_id, created_at, last_msg_at, dm_of, dm_user) VALUES('group',?,?,?,?,?,?,?)`,
			title, avatar, owner, nowMs(), nowMs(), id, u.ID)
		if err != nil {
			return err
		}
		chatID, _ = res.LastInsertId()
		s.db.Exec(`INSERT INTO chat_members(chat_id, user_id, role, joined_at) VALUES(?,?,'member',?)`, chatID, u.ID, nowMs())
		s.db.Exec(`INSERT OR IGNORE INTO chat_members(chat_id, user_id, role, joined_at)
			SELECT ?, user_id, CASE role WHEN 'owner' THEN 'owner' ELSE 'admin' END, ? FROM chat_members WHERE chat_id=? AND role IN ('owner','admin')`,
			chatID, nowMs(), id)
		ids, _ := s.memberIDs(chatID)
		s.hub.sendToMany(ids, "chat_update", map[string]int64{"chatId": chatID})
	}
	c, err := s.chatView(chatID, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, c)
	return nil
}

// ---------------------------------------------------------------------------- communities

type Community struct {
	ID          int64           `json:"id"`
	Title       string          `json:"title"`
	Description string          `json:"description,omitempty"`
	OwnerID     int64           `json:"ownerId"`
	Chats       []communityChat `json:"chats"`
}

type communityChat struct {
	ID       int64  `json:"id"`
	Type     string `json:"type"`
	Title    string `json:"title"`
	Avatar   string `json:"avatar"`
	Members  int    `json:"memberCount"`
	IsMember bool   `json:"isMember"`
}

func (s *Server) loadCommunity(id, viewer int64) (*Community, error) {
	var c Community
	if err := s.db.QueryRow(`SELECT id, title, description, owner_id FROM communities WHERE id=?`, id).Scan(&c.ID, &c.Title, &c.Description, &c.OwnerID); err != nil {
		return nil, errNotFound
	}
	rows, err := s.db.Query(`SELECT c.id, c.type, c.title, c.avatar, (SELECT COUNT(*) FROM chat_members x WHERE x.chat_id=c.id),
	EXISTS(SELECT 1 FROM chat_members y WHERE y.chat_id=c.id AND y.user_id=?) FROM chats c WHERE c.community=? ORDER BY c.type DESC, c.title`, viewer, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	c.Chats = []communityChat{}
	in := false
	for rows.Next() {
		var x communityChat
		var member int
		if err := rows.Scan(&x.ID, &x.Type, &x.Title, &x.Avatar, &x.Members, &member); err != nil {
			return nil, err
		}
		x.IsMember = member == 1
		in = in || x.IsMember
		c.Chats = append(c.Chats, x)
	}
	// Only people already in one of its chats see a community.
	if !in && c.OwnerID != viewer {
		return nil, errNotFound
	}
	return &c, nil
}

func (s *Server) handleGetCommunity(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	c, err := s.loadCommunity(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, c)
	return nil
}

// addCommunityChats puts chats the user manages into a community.
func (s *Server) addCommunityChats(community, uid int64, chats []int64) error {
	for _, id := range chats {
		typ, role, err := s.member(id, uid)
		if err != nil || typ == "direct" || role != "owner" {
			return errf(400, "bad_request", "only groups and channels you own can join a community")
		}
	}
	for _, id := range chats {
		s.db.Exec(`UPDATE chats SET community=? WHERE id=?`, community, id)
		s.notifyChatUpdate(id)
	}
	return nil
}

func (s *Server) handleCreateCommunity(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Title       string  `json:"title"`
		Description string  `json:"description"`
		Chats       []int64 `json:"chats"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	title := trimLen(req.Title, 64)
	if title == "" || len(req.Chats) == 0 {
		return errf(400, "bad_request", "a community needs a name and at least one chat")
	}
	res, err := s.db.Exec(`INSERT INTO communities(title, description, owner_id, created_at) VALUES(?,?,?,?)`, title, trimLen(req.Description, 300), u.ID, nowMs())
	if err != nil {
		return err
	}
	id, _ := res.LastInsertId()
	if err := s.addCommunityChats(id, u.ID, req.Chats); err != nil {
		s.db.Exec(`DELETE FROM communities WHERE id=?`, id)
		return err
	}
	c, err := s.loadCommunity(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 201, c)
	return nil
}

func (s *Server) handleUpdateCommunity(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var owner int64
	if s.db.QueryRow(`SELECT owner_id FROM communities WHERE id=?`, id).Scan(&owner) != nil || owner != u.ID {
		return errNotFound
	}
	if r.Method == http.MethodDelete {
		rows, _ := s.db.Query(`SELECT id FROM chats WHERE community=?`, id)
		var ids []int64
		for rows != nil && rows.Next() {
			var c int64
			if rows.Scan(&c) == nil {
				ids = append(ids, c)
			}
		}
		if rows != nil {
			rows.Close()
		}
		s.db.Exec(`UPDATE chats SET community=0 WHERE community=?`, id)
		s.db.Exec(`DELETE FROM communities WHERE id=?`, id)
		for _, c := range ids {
			s.notifyChatUpdate(c)
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
		return nil
	}
	var req struct {
		Title       *string `json:"title"`
		Description *string `json:"description"`
		Add         []int64 `json:"add"`
		Remove      []int64 `json:"remove"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Title != nil && trimLen(*req.Title, 64) != "" {
		s.db.Exec(`UPDATE communities SET title=? WHERE id=?`, trimLen(*req.Title, 64), id)
	}
	if req.Description != nil {
		s.db.Exec(`UPDATE communities SET description=? WHERE id=?`, trimLen(*req.Description, 300), id)
	}
	if len(req.Add) > 0 {
		if err := s.addCommunityChats(id, u.ID, req.Add); err != nil {
			return err
		}
	}
	for _, c := range req.Remove {
		s.db.Exec(`UPDATE chats SET community=0 WHERE id=? AND community=?`, c, id)
		s.notifyChatUpdate(c)
	}
	c, err := s.loadCommunity(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, c)
	return nil
}

// handleJoinCommunity joins every chat of a community the user can see.
func (s *Server) handleJoinCommunity(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	c, err := s.loadCommunity(id, u.ID)
	if err != nil {
		return err
	}
	for _, x := range c.Chats {
		if !x.IsMember {
			s.addMember(x.ID, u.ID, u.ID)
		}
	}
	c, _ = s.loadCommunity(id, u.ID)
	writeJSON(w, 200, c)
	return nil
}
