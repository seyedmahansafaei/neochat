package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// 2.1, privacy and security: who sees my last seen and photo, who may call me or add me to groups,
// whether forwards link to me; chats whose messages cannot be forwarded or saved; two-step
// verification with an authenticator app; login alerts and session lifetimes; deleting an
// account; reports to the server's admins; and anti-spam for groups.

// ---------------------------------------------------------------------------- privacy

var privacyKeys = []string{"lastSeen", "photo", "calls", "groups", "forwards", "birthday"}

func validPrivacyKey(k string) bool {
	for _, x := range privacyKeys {
		if x == k {
			return true
		}
	}
	return false
}

type privacyRules struct {
	rules  map[string]string
	except map[string]map[int64]bool // key -> person -> allowed
}

var privacyCache sync.Map // user id -> *privacyRules

func (s *Server) privacyOf(uid int64) *privacyRules {
	if v, ok := privacyCache.Load(uid); ok {
		return v.(*privacyRules)
	}
	p := &privacyRules{rules: map[string]string{}, except: map[string]map[int64]bool{}}
	var raw string
	var hide int
	s.db.QueryRow(`SELECT privacy, hide_last_seen FROM users WHERE id=?`, uid).Scan(&raw, &hide)
	json.Unmarshal([]byte(raw), &p.rules)
	if _, set := p.rules["lastSeen"]; !set && hide == 1 {
		p.rules["lastSeen"] = "nobody" // the older on/off switch
	}
	rows, err := s.db.Query(`SELECT key, other_id, allow FROM privacy_exceptions WHERE user_id=?`, uid)
	if err == nil {
		for rows.Next() {
			var k string
			var other int64
			var allow int
			if rows.Scan(&k, &other, &allow) == nil {
				if p.except[k] == nil {
					p.except[k] = map[int64]bool{}
				}
				p.except[k][other] = allow == 1
			}
		}
		rows.Close()
	}
	privacyCache.Store(uid, p)
	return p
}

// wroteTo: owner has written to other in a private chat ("my contacts" on a server without
// phone books are the people I talk to).
func (s *Server) wroteTo(owner, other int64) bool {
	var ok int
	s.db.QueryRow(`SELECT 1 FROM chats c
	JOIN chat_members a ON a.chat_id=c.id AND a.user_id=?
	JOIN chat_members b ON b.chat_id=c.id AND b.user_id=?
	WHERE c.type='direct' AND EXISTS(SELECT 1 FROM messages m WHERE m.chat_id=c.id AND m.sender_id=?) LIMIT 1`,
		owner, other, owner).Scan(&ok)
	return ok == 1
}

// allows says whether owner lets viewer see or do key.
func (s *Server) allows(owner, viewer int64, key string) bool {
	if owner == viewer {
		return true
	}
	p := s.privacyOf(owner)
	if viewer > 0 {
		if allow, ok := p.except[key][viewer]; ok {
			return allow
		}
	}
	switch p.rules[key] {
	case "nobody":
		return false
	case "contacts":
		return viewer > 0 && s.wroteTo(owner, viewer)
	}
	return true
}

func (s *Server) handlePrivacy(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var req struct {
			Rules      map[string]string `json:"rules"`
			Exceptions map[string][]struct {
				UserID int64 `json:"userId"`
				Allow  bool  `json:"allow"`
			} `json:"exceptions"`
		}
		if err := readJSON(r, &req); err != nil {
			return err
		}
		rules := map[string]string{}
		for k, v := range req.Rules {
			if validPrivacyKey(k) && (v == "everyone" || v == "contacts" || v == "nobody") {
				rules[k] = v
			}
		}
		b, _ := json.Marshal(rules)
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		tx.Exec(`UPDATE users SET privacy=?, hide_last_seen=? WHERE id=?`, string(b), boolInt(rules["lastSeen"] == "nobody"), u.ID)
		tx.Exec(`DELETE FROM privacy_exceptions WHERE user_id=?`, u.ID)
		n := 0
		for k, list := range req.Exceptions {
			if !validPrivacyKey(k) {
				continue
			}
			for _, x := range list {
				if x.UserID == u.ID || n >= 500 {
					continue
				}
				n++
				tx.Exec(`INSERT OR REPLACE INTO privacy_exceptions(user_id, key, other_id, allow) VALUES(?,?,?,?)`, u.ID, k, x.UserID, boolInt(x.Allow))
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		privacyCache.Delete(u.ID)
		s.hub.broadcast("user_update", map[string]int64{"userId": u.ID})
	}
	p := s.privacyOf(u.ID)
	rules := map[string]string{}
	for _, k := range privacyKeys {
		rules[k] = p.rules[k]
		if rules[k] == "" && k == "birthday" {
			rules[k] = "contacts" // a birthday is for the people one talks to, unless chosen otherwise
		} else if rules[k] == "" {
			rules[k] = "everyone"
		}
	}
	type exc struct {
		User  *User `json:"user"`
		Allow bool  `json:"allow"`
	}
	ex := map[string][]exc{}
	for k, m := range p.except {
		for id, allow := range m {
			if x, err := s.userByID(id); err == nil && !x.Deleted {
				ex[k] = append(ex[k], exc{User: s.public(x, u.ID), Allow: allow})
			}
		}
	}
	writeJSON(w, 200, map[string]any{"rules": rules, "exceptions": ex})
	return nil
}

// ---------------------------------------------------------------------------- protected chats

// handleProtect turns "no forwarding, copying or saving" on or off: either person in a private
// chat, the owner or an admin who may change the info in a group or channel.
func (s *Server) handleProtect(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, _, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if typ != "direct" && !s.can(id, u.ID, "info") {
		return errForbidden
	}
	var req struct {
		On bool `json:"on"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	s.db.Exec(`UPDATE chats SET protected=? WHERE id=?`, boolInt(req.On), id)
	text := "protect_off"
	if req.On {
		text = "protect_on"
	}
	s.systemMessage(id, u.ID, text)
	ids, _ := s.memberIDs(id)
	s.hub.sendToMany(ids, "chat_update", map[string]int64{"chatId": id})
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) protectedChat(id int64) bool {
	var p int
	s.db.QueryRow(`SELECT protected FROM chats WHERE id=?`, id).Scan(&p)
	return p == 1
}

// ---------------------------------------------------------------------------- two-step verification

const totpStep = 30

func totpCode(secret string, counter int64) string {
	key, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(strings.ToUpper(secret))
	if err != nil {
		return ""
	}
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(counter))
	mac := hmac.New(sha1.New, key)
	mac.Write(msg[:])
	sum := mac.Sum(nil)
	off := sum[len(sum)-1] & 0x0f
	v := binary.BigEndian.Uint32(sum[off:off+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", v%1_000_000)
}

// validTOTP accepts the code of this 30-second step and of the ones right before and after it.
func validTOTP(secret, code string, now time.Time) bool {
	code = strings.ReplaceAll(strings.TrimSpace(code), " ", "")
	if len(code) != 6 || secret == "" {
		return false
	}
	c := now.Unix() / totpStep
	for _, d := range []int64{0, -1, 1} {
		if hmac.Equal([]byte(totpCode(secret, c+d)), []byte(code)) {
			return true
		}
	}
	return false
}

func newTOTPSecret() string {
	b := make([]byte, 20)
	rand.Read(b)
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b)
}

func recoveryCode() string {
	const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
	var sb strings.Builder
	for i := 0; i < 10; i++ {
		if i == 5 {
			sb.WriteByte('-')
		}
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		sb.WriteByte(alphabet[n.Int64()])
	}
	return sb.String()
}

func (s *Server) handleSecurity(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var req struct {
			SessionDays      *int `json:"sessionDays"`
			AutoDeleteMonths *int `json:"autoDeleteMonths"`
		}
		if err := readJSON(r, &req); err != nil {
			return err
		}
		if req.SessionDays != nil && (*req.SessionDays == 0 || *req.SessionDays == 7 || *req.SessionDays == 30 || *req.SessionDays == 90 || *req.SessionDays == 180) {
			s.db.Exec(`UPDATE users SET session_days=? WHERE id=?`, *req.SessionDays, u.ID)
		}
		if req.AutoDeleteMonths != nil && (*req.AutoDeleteMonths == 0 || *req.AutoDeleteMonths == 1 || *req.AutoDeleteMonths == 3 || *req.AutoDeleteMonths == 6 || *req.AutoDeleteMonths == 12) {
			s.db.Exec(`UPDATE users SET auto_delete_months=? WHERE id=?`, *req.AutoDeleteMonths, u.ID)
		}
	}
	var secret string
	var days, months, codes, keys int
	s.db.QueryRow(`SELECT totp_secret, session_days, auto_delete_months FROM users WHERE id=?`, u.ID).Scan(&secret, &days, &months)
	s.db.QueryRow(`SELECT COUNT(*) FROM recovery_codes WHERE user_id=? AND used=0`, u.ID).Scan(&codes)
	s.db.QueryRow(`SELECT COUNT(*) FROM passkeys WHERE user_id=?`, u.ID).Scan(&keys)
	writeJSON(w, 200, map[string]any{
		"twoFactor": secret != "", "recoveryLeft": codes, "sessionDays": days,
		"serverSessionDays": s.cfg().SessionDays, "autoDeleteMonths": months, "passkeys": keys,
	})
	return nil
}

func (s *Server) handle2FASetup(w http.ResponseWriter, r *http.Request, u *User) error {
	secret := newTOTPSecret()
	s.db.Exec(`UPDATE users SET totp_pending=? WHERE id=?`, secret, u.ID)
	issuer := s.cfg().AppName
	if issuer == "" {
		issuer = "NeoChat"
	}
	uri := "otpauth://totp/" + url.PathEscape(issuer+":"+u.Username) + "?secret=" + secret +
		"&issuer=" + url.QueryEscape(issuer) + "&algorithm=SHA1&digits=6&period=30"
	writeJSON(w, 200, map[string]string{"secret": secret, "uri": uri})
	return nil
}

func (s *Server) handle2FAEnable(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Code string `json:"code"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !s.limiter.allow("2fa:"+itoa(u.ID), 10, 10*time.Minute) {
		return errf(429, "rate_limited", "too many tries, wait a few minutes")
	}
	var pending string
	s.db.QueryRow(`SELECT totp_pending FROM users WHERE id=?`, u.ID).Scan(&pending)
	if !validTOTP(pending, req.Code, time.Now()) {
		return errf(400, "2fa_invalid", "this code is not right")
	}
	codes := make([]string, 10)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	tx.Exec(`UPDATE users SET totp_secret=?, totp_pending='' WHERE id=?`, pending, u.ID)
	tx.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, u.ID)
	for i := range codes {
		codes[i] = recoveryCode()
		tx.Exec(`INSERT INTO recovery_codes(user_id, code_hash) VALUES(?,?)`, u.ID, sha256Hex(codes[i]))
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"codes": codes})
	return nil
}

func (s *Server) checkPassword(uid int64, password string) error {
	var hash string
	s.db.QueryRow(`SELECT password_hash FROM users WHERE id=?`, uid).Scan(&hash)
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) != nil {
		return errf(403, "wrong_password", "the password is not right")
	}
	return nil
}

func (s *Server) handle2FADisable(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Password string `json:"password"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !s.limiter.allow("pw:"+itoa(u.ID), 10, 10*time.Minute) {
		return errf(429, "rate_limited", "too many tries, wait a few minutes")
	}
	if err := s.checkPassword(u.ID, req.Password); err != nil {
		return err
	}
	s.db.Exec(`UPDATE users SET totp_secret='', totp_pending='' WHERE id=?`, u.ID)
	s.db.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, u.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// secondFactor checks the code of a password login when two-step verification is on: a code from
// the authenticator app or one of the unused recovery codes.
func (s *Server) secondFactor(uid int64, code string) error {
	var secret string
	s.db.QueryRow(`SELECT totp_secret FROM users WHERE id=?`, uid).Scan(&secret)
	if secret == "" {
		return nil
	}
	code = strings.TrimSpace(code)
	if code == "" {
		return errf(401, "2fa_required", "enter the code from your authenticator app")
	}
	if validTOTP(secret, code, time.Now()) {
		return nil
	}
	res, err := s.db.Exec(`UPDATE recovery_codes SET used=1 WHERE user_id=? AND code_hash=? AND used=0`, uid, sha256Hex(strings.ToLower(code)))
	if err == nil {
		if n, _ := res.RowsAffected(); n > 0 {
			return nil
		}
	}
	return errf(401, "2fa_invalid", "this code is not right")
}

// ---------------------------------------------------------------------------- login alerts

// systemUserID is the server's own account ("NeoChat"), which writes login alerts and answers to
// reports. Nobody can sign in to it: its name is reserved and it has no password.
func (s *Server) systemUserID() int64 {
	var id int64
	if s.db.QueryRow(`SELECT id FROM users WHERE username='system'`).Scan(&id) == nil {
		return id
	}
	res, err := s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('system', 'NeoChat', '!', ?)`, nowMs())
	if err != nil {
		s.db.QueryRow(`SELECT id FROM users WHERE username='system'`).Scan(&id)
		return id
	}
	id, _ = res.LastInsertId()
	return id
}

// serviceNote writes a note from the server's account to a user (kind system, the text names the
// event and extra carries its details, so each app shows it in its own language).
func (s *Server) serviceNote(uid int64, event string, extra any) {
	sys := s.systemUserID()
	if sys == 0 || sys == uid {
		return
	}
	chatID, created, err := s.ensureDirect(sys, uid)
	if err != nil {
		return
	}
	b, _ := json.Marshal(extra)
	if _, err := s.insertMessageOpts(chatID, sys, "system", event, "", 0, msgOpts{extra: string(b)}); err != nil {
		return
	}
	if created {
		s.hub.sendTo(uid, "chat_update", map[string]int64{"chatId": chatID})
	}
}

// loginAlert tells the account about a new sign-in when it is already signed in somewhere else.
func (s *Server) loginAlert(u *User, r *http.Request, method string) {
	var others int
	s.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE user_id=?`, u.ID).Scan(&others)
	if others <= 1 {
		return
	}
	s.serviceNote(u.ID, "login_alert", map[string]any{
		"type": "login", "device": trimLen(r.UserAgent(), 200), "ip": clientIP(r), "at": nowMs(), "method": method,
	})
	dev := deviceName(r.UserAgent())
	go s.pushService(u.ID, "New sign-in: "+dev+" · "+clientIP(r), "ورود تازه: "+dev+" · "+clientIP(r))
}

// ---------------------------------------------------------------------------- deleting an account

func (s *Server) handleDeleteAccount(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Password string `json:"password"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !s.limiter.allow("pw:"+itoa(u.ID), 10, 10*time.Minute) {
		return errf(429, "rate_limited", "too many tries, wait a few minutes")
	}
	if err := s.checkPassword(u.ID, req.Password); err != nil {
		return err
	}
	if u.IsAdmin {
		var admins int
		s.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_admin=1 AND deleted=0`).Scan(&admins)
		if admins <= 1 {
			return errf(400, "last_admin", "make someone else a server admin first")
		}
	}
	s.deleteAccount(u.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// deleteAccount wipes a person: name, photo, sign-ins and keys go; their messages stay in other
// people's chats as "Deleted account"; groups they own pass to an admin or the oldest member.
func (s *Server) deleteAccount(uid int64) {
	rows, err := s.db.Query(`SELECT chat_id FROM chat_members cm JOIN chats c ON c.id=cm.chat_id WHERE cm.user_id=? AND cm.role='owner' AND c.type<>'direct'`, uid)
	if err == nil {
		var owned []int64
		for rows.Next() {
			var id int64
			if rows.Scan(&id) == nil {
				owned = append(owned, id)
			}
		}
		rows.Close()
		for _, id := range owned {
			var heir int64
			s.db.QueryRow(`SELECT user_id FROM chat_members WHERE chat_id=? AND user_id<>?
			ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at LIMIT 1`, id, uid).Scan(&heir)
			if heir > 0 {
				s.db.Exec(`UPDATE chat_members SET role='owner' WHERE chat_id=? AND user_id=?`, id, heir)
				s.db.Exec(`UPDATE chats SET owner_id=? WHERE id=?`, heir, id)
			}
		}
	}
	s.db.Exec(`DELETE FROM chat_members WHERE user_id=? AND chat_id IN (SELECT id FROM chats WHERE type<>'direct')`, uid)
	s.db.Exec(`UPDATE users SET deleted=1, username='deleted_'||id, display_name='Deleted account', bio='', avatar='',
	password_hash='!', totp_secret='', totp_pending='', privacy='', is_admin=0 WHERE id=?`, uid)
	for _, q := range []string{
		`DELETE FROM sessions WHERE user_id=?`, `DELETE FROM passkeys WHERE user_id=?`,
		`DELETE FROM recovery_codes WHERE user_id=?`, `DELETE FROM push_subscriptions WHERE user_id=?`,
		`DELETE FROM close_friends WHERE user_id=? OR friend_id=?`, `DELETE FROM privacy_exceptions WHERE user_id=?`,
		`DELETE FROM user_sticker_packs WHERE user_id=?`, `DELETE FROM stories WHERE user_id=?`,
	} {
		if strings.Count(q, "?") == 2 {
			s.db.Exec(q, uid, uid)
		} else {
			s.db.Exec(q, uid)
		}
	}
	privacyCache.Delete(uid)
	s.hub.disconnectUser(uid)
	s.hub.broadcast("user_update", map[string]int64{"userId": uid})
}

// autoDeleteAccounts removes the accounts that asked to go after months without signing in.
func (s *Server) autoDeleteAccounts() {
	rows, err := s.db.Query(`SELECT u.id FROM users u WHERE u.deleted=0 AND u.auto_delete_months>0 AND
	MAX(u.last_seen, COALESCE((SELECT MAX(last_used) FROM sessions WHERE user_id=u.id),0), u.created_at)
		< ? - u.auto_delete_months*30*86400000`, nowMs())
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
	for _, id := range ids {
		s.deleteAccount(id)
	}
}

// ---------------------------------------------------------------------------- reports

var reportReasons = map[string]bool{"spam": true, "violence": true, "porn": true, "abuse": true, "copyright": true, "fake": true, "other": true}

func (s *Server) handleReport(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Type   string `json:"type"`
		ID     int64  `json:"id"`
		Reason string `json:"reason"`
		Note   string `json:"note"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !reportReasons[req.Reason] || req.ID <= 0 {
		return errf(400, "bad_request", "pick what is wrong")
	}
	switch req.Type {
	case "message":
		m, err := s.messageByID(req.ID)
		if err != nil {
			return err
		}
		if _, _, err := s.member(m.ChatID, u.ID); err != nil {
			return errNotFound
		}
	case "user":
		if _, err := s.userByID(req.ID); err != nil {
			return err
		}
	case "chat":
		var ok int
		if s.db.QueryRow(`SELECT 1 FROM chats WHERE id=? AND type<>'direct'`, req.ID).Scan(&ok) != nil {
			return errNotFound
		}
	default:
		return errf(400, "bad_request", "unknown report")
	}
	if !s.limiter.allow("report:"+itoa(u.ID), 20, time.Hour) {
		return errf(429, "rate_limited", "too many reports, try again later")
	}
	var dup int
	s.db.QueryRow(`SELECT 1 FROM reports WHERE reporter=? AND target_type=? AND target_id=? AND status='open'`, u.ID, req.Type, req.ID).Scan(&dup)
	if dup == 0 {
		s.db.Exec(`INSERT INTO reports(reporter, target_type, target_id, reason, note, created_at) VALUES(?,?,?,?,?,?)`,
			u.ID, req.Type, req.ID, req.Reason, trimLen(req.Note, 500), nowMs())
		s.hub.sendToMany(s.adminIDs(), "reports", map[string]bool{"open": true})
	}
	writeJSON(w, 201, map[string]bool{"ok": true})
	return nil
}

type reportView struct {
	ID         int64    `json:"id"`
	Reporter   *User    `json:"reporter"`
	Type       string   `json:"type"`
	TargetID   int64    `json:"targetId"`
	Reason     string   `json:"reason"`
	Note       string   `json:"note,omitempty"`
	Status     string   `json:"status"`
	CreatedAt  int64    `json:"createdAt"`
	Response   string   `json:"response,omitempty"`
	Message    *Message `json:"message,omitempty"`
	User       *User    `json:"user,omitempty"`
	ChatTitle  string   `json:"chatTitle,omitempty"`
	ChatType   string   `json:"chatType,omitempty"`
	ReportsFor int      `json:"reportsFor"`
}

func (s *Server) handleAdminReports(w http.ResponseWriter, r *http.Request, u *User) error {
	status := r.URL.Query().Get("status")
	if status != "resolved" {
		status = "open"
	}
	rows, err := s.db.Query(`SELECT id, reporter, target_type, target_id, reason, note, status, created_at, response,
	(SELECT COUNT(*) FROM reports x WHERE x.target_type=r.target_type AND x.target_id=r.target_id)
	FROM reports r WHERE (status='open')=? ORDER BY id DESC LIMIT 200`, status == "open")
	if err != nil {
		return err
	}
	var list []*reportView
	for rows.Next() {
		var v reportView
		var reporter int64
		if rows.Scan(&v.ID, &reporter, &v.Type, &v.TargetID, &v.Reason, &v.Note, &v.Status, &v.CreatedAt, &v.Response, &v.ReportsFor) == nil {
			v.Reporter = &User{ID: reporter}
			list = append(list, &v)
		}
	}
	rows.Close()
	out := []*reportView{}
	for _, v := range list {
		if x, err := s.userByID(v.Reporter.ID); err == nil {
			v.Reporter = s.public(x, u.ID)
		}
		switch v.Type {
		case "message":
			if m, err := s.messageByID(v.TargetID); err == nil {
				v.Message = m
				s.db.QueryRow(`SELECT title, type FROM chats WHERE id=?`, m.ChatID).Scan(&v.ChatTitle, &v.ChatType)
			}
		case "user":
			if x, err := s.userByID(v.TargetID); err == nil {
				v.User = s.public(x, u.ID)
				v.User.Banned = x.Banned
			}
		case "chat":
			s.db.QueryRow(`SELECT title, type FROM chats WHERE id=?`, v.TargetID).Scan(&v.ChatTitle, &v.ChatType)
		}
		out = append(out, v)
	}
	writeJSON(w, 200, out)
	return nil
}

// handleResolveReport acts on a report (remove the message, suspend the account, delete the
// group) or dismisses it; the reporter gets the answer in a note from the server.
func (s *Server) handleResolveReport(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var req struct {
		Action   string `json:"action"`
		Response string `json:"response"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	var typ, status string
	var target, reporter int64
	if s.db.QueryRow(`SELECT target_type, target_id, reporter, status FROM reports WHERE id=?`, id).Scan(&typ, &target, &reporter, &status) != nil {
		return errNotFound
	}
	switch req.Action {
	case "dismiss":
	case "delete_message":
		if typ != "message" {
			return errf(400, "bad_request", "not a message")
		}
		if m, err := s.messageByID(target); err == nil {
			s.deleteMessage(m.ChatID, m.ID)
		}
	case "ban_user":
		uid := target
		if typ == "message" {
			if m, err := s.messageByID(target); err == nil {
				uid = m.SenderID
			} else {
				return errNotFound
			}
		} else if typ != "user" {
			return errf(400, "bad_request", "not a person")
		}
		if x, err := s.userByID(uid); err != nil || x.IsAdmin {
			return errf(400, "bad_request", "this account cannot be suspended")
		}
		s.db.Exec(`UPDATE users SET banned=1 WHERE id=?`, uid)
		s.db.Exec(`DELETE FROM sessions WHERE user_id=?`, uid)
		s.hub.disconnectUser(uid)
	case "delete_chat":
		chatID := target
		if typ == "message" {
			if m, err := s.messageByID(target); err == nil {
				chatID = m.ChatID
			}
		} else if typ != "chat" {
			return errf(400, "bad_request", "not a group or channel")
		}
		var ctype string
		if s.db.QueryRow(`SELECT type FROM chats WHERE id=?`, chatID).Scan(&ctype) != nil || ctype == "direct" {
			return errf(400, "bad_request", "private chats cannot be deleted from here")
		}
		s.deleteChat(chatID)
	default:
		return errf(400, "bad_request", "unknown action")
	}
	s.audit(u.ID, "report_"+req.Action, typ+" #"+itoa(target), nil)
	resp := trimLen(req.Response, 500)
	// Every open report about the same thing is answered at once.
	s.db.Exec(`UPDATE reports SET status='resolved', response=?, resolved_by=?, resolved_at=?, action=?
	WHERE status='open' AND target_type=? AND target_id=?`, resp, u.ID, nowMs(), req.Action, typ, target)
	if status == "open" {
		rows, err := s.db.Query(`SELECT DISTINCT reporter FROM reports WHERE target_type=? AND target_id=? AND resolved_at>=?`, typ, target, nowMs()-5000)
		if err == nil {
			var who []int64
			for rows.Next() {
				var x int64
				if rows.Scan(&x) == nil {
					who = append(who, x)
				}
			}
			rows.Close()
			for _, x := range who {
				s.serviceNote(x, "report_reviewed", map[string]any{"type": "report", "action": req.Action, "response": resp})
			}
		}
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// ---------------------------------------------------------------------------- anti-spam

// AntiSpam: a check for newcomers, no links or media for their first hours, a flood guard and
// words that are not allowed.
type AntiSpam struct {
	Captcha     bool     `json:"captcha,omitempty"`
	NewbieHours int      `json:"newbieHours,omitempty"`
	Flood       bool     `json:"flood,omitempty"`
	Words       []string `json:"words,omitempty"`
}

func parseAntiSpam(raw string) AntiSpam {
	var a AntiSpam
	json.Unmarshal([]byte(raw), &a)
	return a
}

func cleanAntiSpam(a AntiSpam) AntiSpam {
	if a.NewbieHours < 0 || a.NewbieHours > 168 {
		a.NewbieHours = 0
	}
	var words []string
	for _, w := range a.Words {
		w = strings.ToLower(trimLen(strings.TrimSpace(w), 40))
		if w != "" && len(words) < 100 {
			words = append(words, w)
		}
	}
	a.Words = words
	return a
}

// spamCheck runs the group's anti-spam rules on a plain member's new message.
func (s *Server) spamCheck(chatID int64, uid int64, text string, hasMedia bool) error {
	var raw string
	var verified int
	var joined int64
	if s.db.QueryRow(`SELECT c.antispam, cm.verified, cm.joined_at FROM chats c JOIN chat_members cm ON cm.chat_id=c.id
	WHERE c.id=? AND cm.user_id=?`, chatID, uid).Scan(&raw, &verified, &joined) != nil || raw == "" {
		return nil
	}
	a := parseAntiSpam(raw)
	if a.Captcha && verified == 0 {
		return errf(403, "captcha", "answer the short check before writing")
	}
	if a.NewbieHours > 0 && nowMs()-joined < int64(a.NewbieHours)*3600_000 {
		if hasMedia || strings.Contains(text, "http://") || strings.Contains(text, "https://") || strings.Contains(text, "www.") {
			return errf(403, "newbie", "new members cannot send links or files yet")
		}
	}
	if len(a.Words) > 0 {
		low := strings.ToLower(text)
		for _, w := range a.Words {
			if strings.Contains(low, w) {
				return errf(403, "blocked_word", "this message has a word the group does not allow")
			}
		}
	}
	if a.Flood {
		var n int
		s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND sender_id=? AND created_at>?`, chatID, uid, nowMs()-10_000).Scan(&n)
		if n >= 5 {
			until := nowMs() + 10*60_000
			s.db.Exec(`UPDATE chat_members SET restricted_until=? WHERE chat_id=? AND user_id=?`, until, chatID, uid)
			s.hub.sendTo(uid, "chat_update", map[string]int64{"chatId": chatID})
			return errf(429, "flood", "too many messages at once: you can write again in 10 minutes")
		}
	}
	return nil
}

// A newcomer's check: pick the named emoji among four.
var captchaEmoji = []struct{ e, en, fa string }{
	{"🍎", "apple", "سیب"}, {"🚗", "car", "ماشین"}, {"🐱", "cat", "گربه"}, {"🌙", "moon", "ماه"},
	{"⚽", "ball", "توپ"}, {"🌲", "tree", "درخت"}, {"🎈", "balloon", "بادکنک"}, {"🔑", "key", "کلید"},
	{"☕", "coffee", "قهوه"}, {"🐟", "fish", "ماهی"}, {"⭐", "star", "ستاره"}, {"🍌", "banana", "موز"},
}

type captchaState struct {
	answer string
	tries  int
	until  time.Time
}

var captchas sync.Map // "chat:user" -> *captchaState

func (s *Server) handleCaptcha(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var verified int
	if s.db.QueryRow(`SELECT verified FROM chat_members WHERE chat_id=? AND user_id=?`, id, u.ID).Scan(&verified) != nil {
		return errNotFound
	}
	key := itoa(id) + ":" + itoa(u.ID)
	if r.Method == http.MethodPost {
		var req struct {
			Answer string `json:"answer"`
		}
		if err := readJSON(r, &req); err != nil {
			return err
		}
		v, ok := captchas.Load(key)
		st, _ := v.(*captchaState)
		if !ok || time.Now().After(st.until) {
			return errf(400, "captcha_expired", "the check expired, try a new one")
		}
		st.tries++
		if req.Answer != st.answer {
			if st.tries >= 3 {
				captchas.Delete(key)
			}
			return errf(400, "captcha_wrong", "that was not it, try again")
		}
		captchas.Delete(key)
		s.db.Exec(`UPDATE chat_members SET verified=1 WHERE chat_id=? AND user_id=?`, id, u.ID)
		writeJSON(w, 200, map[string]bool{"ok": true})
		return nil
	}
	if verified == 1 {
		writeJSON(w, 200, map[string]bool{"done": true})
		return nil
	}
	perm := make([]int, len(captchaEmoji))
	for i := range perm {
		perm[i] = i
	}
	for i := len(perm) - 1; i > 0; i-- {
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		j := int(n.Int64())
		perm[i], perm[j] = perm[j], perm[i]
	}
	opts := perm[:4]
	n, _ := rand.Int(rand.Reader, big.NewInt(4))
	pick := captchaEmoji[opts[n.Int64()]]
	captchas.Store(key, &captchaState{answer: pick.e, until: time.Now().Add(5 * time.Minute)})
	options := make([]string, 4)
	for i, o := range opts {
		options[i] = captchaEmoji[o].e
	}
	writeJSON(w, 200, map[string]any{"en": pick.en, "fa": pick.fa, "options": options})
	return nil
}

func (s *Server) adminIDs() []int64 {
	rows, err := s.db.Query(`SELECT id FROM users WHERE is_admin=1 AND deleted=0`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	return ids
}
