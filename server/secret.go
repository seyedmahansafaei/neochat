package main

import (
	"encoding/base64"
	"net/http"
	"time"
)

// Secret chats: end-to-end encrypted between two devices. Each device makes its own key pair;
// the server only passes the public keys and the encrypted messages along, and deletes each
// message as soon as the other device has it. Nothing a secret chat says is ever readable here,
// not even its self-destruct timer, which travels inside the encrypted messages.

const secretBodyMax = 64 << 10

// secretFileName is the name every encrypted secret-chat upload carries (the real name is inside).
const secretFileName = "secret.bin"

type SecretChat struct {
	ID        int64  `json:"id"`
	Peer      *User  `json:"peer"`
	Mine      bool   `json:"mine"` // I started it
	State     string `json:"state"`
	MyKey     string `json:"myKey,omitempty"`
	TheirKey  string `json:"theirKey,omitempty"`
	CreatedAt int64  `json:"createdAt"`
	// ForMe: a request to me that no device of mine has accepted yet.
	ForMe bool `json:"forMe,omitempty"`
}

func sessionOf(r *http.Request) int64 {
	sid, _ := r.Context().Value(ctxSession).(int64)
	return sid
}

// validKey accepts a P-256 public key in raw form (65 bytes), base64.
func validKey(k string) bool {
	b, err := base64.StdEncoding.DecodeString(k)
	return err == nil && len(b) == 65 && b[0] == 4
}

func (s *Server) handleNewSecret(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		UserID int64  `json:"userId"`
		Key    string `json:"key"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !validKey(req.Key) || req.UserID == u.ID {
		return errf(400, "bad_request", "invalid secret chat")
	}
	peer, err := s.userByID(req.UserID)
	if err != nil || peer.Deleted || peer.Banned || peer.Username == "system" {
		return errNotFound
	}
	if s.blocked(peer.ID, u.ID) {
		return errf(403, "blocked", "this person does not accept your messages")
	}
	if !s.limiter.allow("secret:"+itoa(u.ID), 20, time.Hour) {
		return errf(429, "rate_limited", "too many secret chats, try again later")
	}
	res, err := s.db.Exec(`INSERT INTO secret_chats(a_user, a_session, a_key, b_user, created_at) VALUES(?,?,?,?,?)`,
		u.ID, sessionOf(r), req.Key, peer.ID, nowMs())
	if err != nil {
		return err
	}
	id, _ := res.LastInsertId()
	s.hub.sendTo(peer.ID, "secret", map[string]int64{"id": id})
	writeJSON(w, 201, &SecretChat{ID: id, Peer: s.public(peer, u.ID), Mine: true, State: "pending", MyKey: req.Key, CreatedAt: nowMs()})
	return nil
}

func (s *Server) handleSecretChats(w http.ResponseWriter, r *http.Request, u *User) error {
	sid := sessionOf(r)
	rows, err := s.db.Query(`SELECT id, a_user, a_session, a_key, b_user, b_session, b_key, state, created_at FROM secret_chats
	WHERE state<>'closed' AND (a_session=? OR b_session=? OR (b_user=? AND b_session=0)) ORDER BY id DESC LIMIT 200`, sid, sid, u.ID)
	if err != nil {
		return err
	}
	type row struct {
		c          SecretChat
		a, b       int64
		aSid, bSid int64
		aKey, bKey string
	}
	var list []row
	for rows.Next() {
		var x row
		if rows.Scan(&x.c.ID, &x.a, &x.aSid, &x.aKey, &x.b, &x.bSid, &x.bKey, &x.c.State, &x.c.CreatedAt) == nil {
			list = append(list, x)
		}
	}
	rows.Close()
	out := []*SecretChat{}
	for _, x := range list {
		c := x.c
		peerID := x.b
		if x.aSid == sid {
			c.Mine, c.MyKey, c.TheirKey = true, x.aKey, x.bKey
		} else {
			peerID = x.a
			c.TheirKey = x.aKey
			if x.bSid == sid {
				c.MyKey = x.bKey
			} else {
				c.ForMe = true
			}
		}
		p, err := s.userByID(peerID)
		if err != nil {
			continue
		}
		c.Peer = s.public(p, u.ID)
		out = append(out, &c)
	}
	writeJSON(w, 200, out)
	return nil
}

// secretSide loads a chat for this device: the other device's session and user.
func (s *Server) secretSide(r *http.Request, u *User) (id, otherUser, otherSession int64, state string, err error) {
	id, err = pathID(r, "id")
	if err != nil {
		return
	}
	sid := sessionOf(r)
	var a, as, b, bs int64
	if s.db.QueryRow(`SELECT a_user, a_session, b_user, b_session, state FROM secret_chats WHERE id=?`, id).Scan(&a, &as, &b, &bs, &state) != nil {
		err = errNotFound
		return
	}
	switch {
	case as == sid && a == u.ID:
		otherUser, otherSession = b, bs
	case bs == sid && b == u.ID:
		otherUser, otherSession = a, as
	default:
		err = errNotFound
	}
	return
}

func (s *Server) handleAcceptSecret(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var req struct {
		Key string `json:"key"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !validKey(req.Key) {
		return errf(400, "bad_request", "invalid key")
	}
	res, err := s.db.Exec(`UPDATE secret_chats SET b_session=?, b_key=?, state='active' WHERE id=? AND b_user=? AND b_session=0 AND state='pending'`,
		sessionOf(r), req.Key, id, u.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errf(409, "secret_taken", "this secret chat was already accepted or closed")
	}
	var a int64
	s.db.QueryRow(`SELECT a_user FROM secret_chats WHERE id=?`, id).Scan(&a)
	s.hub.sendTo(a, "secret", map[string]int64{"id": id})
	s.hub.sendTo(u.ID, "secret", map[string]int64{"id": id}) // my other devices drop the request
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) handleSecretSend(w http.ResponseWriter, r *http.Request, u *User) error {
	id, other, otherSession, state, err := s.secretSide(r, u)
	if err != nil {
		return err
	}
	if state != "active" || otherSession == 0 {
		return errf(400, "secret_inactive", "this secret chat is not open")
	}
	var req struct {
		Body string `json:"body"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Body == "" || len(req.Body) > secretBodyMax {
		return errf(400, "bad_request", "invalid message")
	}
	if !s.limiter.allow("msg:"+itoa(u.ID), s.cfg().MessagesPerMinute, time.Minute) {
		return errf(429, "rate_limited", "you are sending messages too fast")
	}
	res, err := s.db.Exec(`INSERT INTO secret_messages(chat_id, to_session, body, created_at) VALUES(?,?,?,?)`, id, otherSession, req.Body, nowMs())
	if err != nil {
		return err
	}
	mid, _ := res.LastInsertId()
	s.hub.sendTo(other, "secret_message", map[string]int64{"chatId": id})
	s.sendSecretPush(other, otherSession)
	writeJSON(w, 201, map[string]int64{"id": mid, "at": nowMs()})
	return nil
}

func (s *Server) handleSecretInbox(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _, _, _, err := s.secretSide(r, u)
	if err != nil {
		return err
	}
	rows, err := s.db.Query(`SELECT id, body, created_at FROM secret_messages WHERE chat_id=? AND to_session=? ORDER BY id LIMIT 500`, id, sessionOf(r))
	if err != nil {
		return err
	}
	defer rows.Close()
	type msg struct {
		ID   int64  `json:"id"`
		Body string `json:"body"`
		At   int64  `json:"at"`
	}
	out := []msg{}
	for rows.Next() {
		var x msg
		if rows.Scan(&x.ID, &x.Body, &x.At) == nil {
			out = append(out, x)
		}
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

// handleSecretAck: the device has the messages, so the server forgets them.
func (s *Server) handleSecretAck(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _, _, _, err := s.secretSide(r, u)
	if err != nil {
		return err
	}
	var req struct {
		IDs []int64 `json:"ids"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	for _, mid := range req.IDs {
		s.db.Exec(`DELETE FROM secret_messages WHERE id=? AND chat_id=? AND to_session=?`, mid, id, sessionOf(r))
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleSecretMediaDone: the other device has fetched an encrypted file of this chat, so the
// server drops its copy at once (it only ever held ciphertext). Only the sender's uploads made for
// secret chats can be removed this way.
func (s *Server) handleSecretMediaDone(w http.ResponseWriter, r *http.Request, u *User) error {
	_, other, _, _, err := s.secretSide(r, u)
	if err != nil {
		return err
	}
	var req struct {
		MediaID string `json:"mediaId"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	m, err := s.mediaByID(req.MediaID)
	if err != nil {
		return errNotFound
	}
	if m.OwnerID != other || m.Keep || m.Name != secretFileName {
		return errForbidden
	}
	s.dropMedia(m.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleCloseSecret ends a secret chat for both sides (also declines a request).
func (s *Server) handleCloseSecret(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	sid := sessionOf(r)
	var a, as, b, bs int64
	if s.db.QueryRow(`SELECT a_user, a_session, b_user, b_session FROM secret_chats WHERE id=?`, id).Scan(&a, &as, &b, &bs) != nil {
		return errNotFound
	}
	if !(a == u.ID && as == sid) && !(b == u.ID && (bs == sid || bs == 0)) {
		return errNotFound
	}
	s.db.Exec(`UPDATE secret_chats SET state='closed', closed_at=? WHERE id=?`, nowMs(), id)
	s.db.Exec(`DELETE FROM secret_messages WHERE chat_id=?`, id)
	s.hub.sendToMany([]int64{a, b}, "secret", map[string]int64{"id": id})
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// expireSecrets drops what nobody picked up in a week and chats whose device signed out.
func (s *Server) expireSecrets() {
	s.db.Exec(`DELETE FROM secret_messages WHERE created_at<?`, nowMs()-7*86400_000)
	s.db.Exec(`UPDATE secret_chats SET state='closed', closed_at=? WHERE state<>'closed' AND
	(a_session NOT IN (SELECT id FROM sessions) OR (b_session<>0 AND b_session NOT IN (SELECT id FROM sessions)))`, nowMs())
	s.db.Exec(`DELETE FROM secret_chats WHERE state='closed' AND closed_at<?`, nowMs()-30*86400_000)
}
