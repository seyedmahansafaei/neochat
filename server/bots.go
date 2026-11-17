package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Bots: accounts run by a program. Anyone can make one in the app and gets a token; the program
// talks to the server with a subset of Telegram's Bot API at /bot<token>/<method>, so most
// existing bots work by changing only the server address. Updates arrive by getUpdates (long
// polling) or by a webhook. In groups a bot sees commands, mentions of it and replies to it.
//
// Channels can also have incoming webhooks: an address that posts whatever it receives.

var botUsernameRe = regexp.MustCompile(`(?i)^[a-z][a-z0-9_]{2,28}bot$`)

type botInfo struct {
	ID       int64
	Owner    int64
	Webhook  string
	Secret   string
	Commands string
	Username string
	Name     string
}

func (s *Server) botByToken(token string) (*botInfo, error) {
	var b botInfo
	err := s.db.QueryRow(`SELECT b.user_id, b.owner_id, b.webhook, b.webhook_secret, b.commands, u.username, u.display_name
		FROM bots b JOIN users u ON u.id=b.user_id WHERE b.token_hash=? AND u.deleted=0 AND u.banned=0`, sha256Hex(token)).
		Scan(&b.ID, &b.Owner, &b.Webhook, &b.Secret, &b.Commands, &b.Username, &b.Name)
	if err != nil {
		return nil, err
	}
	return &b, nil
}

func (s *Server) botByID(id int64) (*botInfo, error) {
	var b botInfo
	err := s.db.QueryRow(`SELECT b.user_id, b.owner_id, b.webhook, b.webhook_secret, b.commands, u.username, u.display_name
		FROM bots b JOIN users u ON u.id=b.user_id WHERE b.user_id=? AND u.deleted=0`, id).
		Scan(&b.ID, &b.Owner, &b.Webhook, &b.Secret, &b.Commands, &b.Username, &b.Name)
	if err != nil {
		return nil, errNotFound
	}
	return &b, nil
}

func newBotToken(id int64) string { return fmt.Sprintf("%d:%s", id, randomToken(26)) }

// ---------------------------------------------------------------------------- managing bots

type BotView struct {
	ID       int64           `json:"id"`
	Name     string          `json:"name"`
	Username string          `json:"username"`
	Avatar   string          `json:"avatar"`
	About    string          `json:"about"`
	Webhook  string          `json:"webhook"`
	Commands json.RawMessage `json:"commands"`
	Token    string          `json:"token,omitempty"`
}

func (s *Server) botView(id int64) (*BotView, error) {
	var v BotView
	var cmds string
	err := s.db.QueryRow(`SELECT u.id, u.display_name, u.username, u.avatar, u.bio, b.webhook, b.commands FROM bots b JOIN users u ON u.id=b.user_id WHERE b.user_id=?`, id).
		Scan(&v.ID, &v.Name, &v.Username, &v.Avatar, &v.About, &v.Webhook, &cmds)
	if err != nil {
		return nil, errNotFound
	}
	v.Commands = json.RawMessage(cmds)
	return &v, nil
}

func (s *Server) handleMyBots(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(`SELECT user_id FROM bots b JOIN users x ON x.id=b.user_id WHERE b.owner_id=? AND x.deleted=0 ORDER BY b.created_at`, u.ID)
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
	out := []*BotView{}
	for _, id := range ids {
		if v, err := s.botView(id); err == nil {
			out = append(out, v)
		}
	}
	writeJSON(w, 200, out)
	return nil
}

func (s *Server) handleCreateBot(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Name     string `json:"name"`
		Username string `json:"username"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	name := trimLen(strings.TrimSpace(req.Name), 64)
	username := strings.TrimPrefix(strings.TrimSpace(req.Username), "@")
	if name == "" {
		return errf(400, "bad_request", "give the bot a name")
	}
	if !botUsernameRe.MatchString(username) {
		return errf(400, "bad_request", "a bot's username ends in \"bot\", like weather_bot")
	}
	if isReservedName(username) {
		return errf(400, "bad_request", "this username is reserved")
	}
	if !s.limiter.allow("botnew:"+itoa(u.ID), 10, 24*time.Hour) {
		return errf(429, "rate_limited", "too many new bots today")
	}
	var mine int
	s.db.QueryRow(`SELECT COUNT(*) FROM bots b JOIN users x ON x.id=b.user_id WHERE b.owner_id=? AND x.deleted=0`, u.ID).Scan(&mine)
	if mine >= 20 {
		return errf(400, "bad_request", "at most 20 bots per person")
	}
	if s.handleTaken(username, 0) {
		return errf(409, "username_taken", "this username is already taken")
	}
	res, err := s.db.Exec(`INSERT INTO users(username, display_name, password_hash, is_bot, created_at) VALUES(?,?,'!',1,?)`, username, name, nowMs())
	if err != nil {
		return errf(409, "username_taken", "this username is already taken")
	}
	id, _ := res.LastInsertId()
	token := newBotToken(id)
	if _, err := s.db.Exec(`INSERT INTO bots(user_id, owner_id, token_hash, created_at) VALUES(?,?,?,?)`, id, u.ID, sha256Hex(token), nowMs()); err != nil {
		return err
	}
	v, _ := s.botView(id)
	v.Token = token
	writeJSON(w, 201, v)
	return nil
}

func (s *Server) ownBot(r *http.Request, u *User) (*botInfo, error) {
	id, err := pathID(r, "id")
	if err != nil {
		return nil, err
	}
	b, err := s.botByID(id)
	if err != nil || b.Owner != u.ID {
		return nil, errNotFound
	}
	return b, nil
}

func (s *Server) handleUpdateBot(w http.ResponseWriter, r *http.Request, u *User) error {
	b, err := s.ownBot(r, u)
	if err != nil {
		return err
	}
	var req struct {
		Name   *string `json:"name"`
		About  *string `json:"about"`
		Avatar *string `json:"avatar"`
		Token  bool    `json:"newToken"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Name != nil {
		if n := trimLen(strings.TrimSpace(*req.Name), 64); n != "" {
			s.db.Exec(`UPDATE users SET display_name=? WHERE id=?`, n, b.ID)
		}
	}
	if req.About != nil {
		s.db.Exec(`UPDATE users SET bio=? WHERE id=?`, trimLen(*req.About, 300), b.ID)
	}
	if req.Avatar != nil && (*req.Avatar == "" || s.ownsMedia(u.ID, *req.Avatar, "image")) {
		s.db.Exec(`UPDATE users SET avatar=? WHERE id=?`, *req.Avatar, b.ID)
		s.keepMedia(*req.Avatar)
	}
	v, _ := s.botView(b.ID)
	if req.Token {
		v.Token = newBotToken(b.ID)
		s.db.Exec(`UPDATE bots SET token_hash=? WHERE user_id=?`, sha256Hex(v.Token), b.ID)
	}
	if bu, err := s.userByID(b.ID); err == nil {
		s.broadcastUserUpdate(bu)
	}
	writeJSON(w, 200, v)
	return nil
}

func (s *Server) handleDeleteBot(w http.ResponseWriter, r *http.Request, u *User) error {
	b, err := s.ownBot(r, u)
	if err != nil {
		return err
	}
	s.db.Exec(`UPDATE users SET deleted=1, banned=1, username=?, display_name='Deleted Bot', avatar='' WHERE id=?`,
		fmt.Sprintf("deleted_%d_%s", b.ID, randomHex(3)), b.ID)
	s.db.Exec(`DELETE FROM bots WHERE user_id=?`, b.ID)
	s.db.Exec(`DELETE FROM bot_updates WHERE bot_id=?`, b.ID)
	s.db.Exec(`DELETE FROM chat_members WHERE user_id=? AND chat_id IN (SELECT id FROM chats WHERE type<>'direct')`, b.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleBotCommands: the "/" menu of a bot, for the people who talk to it.
func (s *Server) handleBotCommands(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	b, err := s.botByID(id)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(b.Commands))
	return nil
}

// ---------------------------------------------------------------------------- updates

// botWait wakes long-polling getUpdates calls when an update arrives.
var botWait sync.Map // bot id -> chan struct{}

func botSignal(id int64) chan struct{} {
	ch, _ := botWait.LoadOrStore(id, make(chan struct{}))
	return ch.(chan struct{})
}

func (s *Server) botEnqueue(botID int64, update map[string]any) {
	b, _ := json.Marshal(update)
	res, err := s.db.Exec(`INSERT INTO bot_updates(bot_id, payload, created_at) VALUES(?,?,?)`, botID, string(b), nowMs())
	if err != nil {
		return
	}
	// Old updates nobody fetched go away (Telegram keeps them for 24 hours).
	s.db.Exec(`DELETE FROM bot_updates WHERE bot_id=? AND created_at<?`, botID, nowMs()-24*3600_000)
	id, _ := res.LastInsertId()
	if ch, ok := botWait.LoadAndDelete(botID); ok {
		close(ch.(chan struct{}))
	}
	if bi, err := s.botByID(botID); err == nil && bi.Webhook != "" {
		go s.deliverWebhook(bi, id)
	}
}

var webhookMu sync.Map // bot id -> *sync.Mutex (one delivery at a time keeps the order)

func (s *Server) deliverWebhook(b *botInfo, upTo int64) {
	mu, _ := webhookMu.LoadOrStore(b.ID, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	defer mu.(*sync.Mutex).Unlock()
	client := previewClient(s.cfg().LinkPreviews == "all")
	client.Timeout = 10 * time.Second
	for {
		var id int64
		var payload string
		if s.db.QueryRow(`SELECT id, payload FROM bot_updates WHERE bot_id=? AND id<=? ORDER BY id LIMIT 1`, b.ID, upTo).Scan(&id, &payload) != nil {
			return
		}
		var up map[string]any
		json.Unmarshal([]byte(payload), &up)
		up["update_id"] = id
		body, _ := json.Marshal(up)
		req, err := http.NewRequest("POST", b.Webhook, bytes.NewReader(body))
		if err != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		if b.Secret != "" {
			req.Header.Set("X-Telegram-Bot-Api-Secret-Token", b.Secret)
		}
		resp, err := client.Do(req)
		if err != nil {
			return // tried again with the next update, or by the retry loop
		}
		io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
		resp.Body.Close()
		if resp.StatusCode >= 300 {
			return
		}
		s.db.Exec(`DELETE FROM bot_updates WHERE id=?`, id)
	}
}

// retryWebhooks runs every minute: updates a webhook did not take are sent again.
func (s *Server) retryWebhooks() {
	rows, err := s.db.Query(`SELECT DISTINCT b.user_id FROM bots b JOIN bot_updates q ON q.bot_id=b.user_id WHERE b.webhook<>''`)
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
		if b, err := s.botByID(id); err == nil {
			s.deliverWebhook(b, 1<<62)
		}
	}
}

func tgUser(id int64, name, username string, bot bool) map[string]any {
	first, last, _ := strings.Cut(name, " ")
	u := map[string]any{"id": id, "is_bot": bot, "first_name": first, "username": username}
	if last != "" {
		u["last_name"] = last
	}
	return u
}

func (s *Server) tgChat(chatID int64) map[string]any {
	var typ, title, handle string
	s.db.QueryRow(`SELECT type, title, COALESCE(handle,'') FROM chats WHERE id=?`, chatID).Scan(&typ, &title, &handle)
	c := map[string]any{"id": chatID}
	switch typ {
	case "direct":
		c["type"] = "private"
	case "channel":
		c["type"] = "channel"
	default:
		c["type"] = "supergroup"
	}
	if title != "" {
		c["title"] = title
	}
	if handle != "" {
		c["username"] = handle
	}
	return c
}

// tgMessage turns a message into the shape the Bot API uses.
func (s *Server) tgMessage(m *Message) map[string]any {
	var bot int
	s.db.QueryRow(`SELECT is_bot FROM users WHERE id=?`, m.SenderID).Scan(&bot)
	out := map[string]any{
		"message_id": m.ID,
		"from":       tgUser(m.SenderID, m.Sender.DisplayName, m.Sender.Username, bot == 1),
		"chat":       s.tgChat(m.ChatID),
		"date":       m.CreatedAt / 1000,
	}
	if m.EditedAt > 0 {
		out["edit_date"] = m.EditedAt / 1000
	}
	if m.Text != "" && m.Kind != "system" {
		key := "text"
		if m.Media != nil {
			key = "caption"
		}
		out[key] = m.Text
		// Commands are marked like Telegram does, which most bot libraries rely on.
		if strings.HasPrefix(m.Text, "/") {
			cmd, _, _ := strings.Cut(m.Text, " ")
			out["entities"] = []map[string]any{{"type": "bot_command", "offset": 0, "length": len(utf16Units(cmd))}}
		}
	}
	if m.Media != nil {
		f := map[string]any{"file_id": m.Media.ID, "file_unique_id": m.Media.ID, "file_size": m.Media.Size}
		switch m.Kind {
		case "voice":
			f["mime_type"] = m.Media.Mime
			out["voice"] = f
		default:
			switch m.Media.Kind {
			case "image":
				f["width"], f["height"] = m.Media.Width, m.Media.Height
				out["photo"] = []map[string]any{f}
			case "video":
				f["width"], f["height"], f["mime_type"] = m.Media.Width, m.Media.Height, m.Media.Mime
				out["video"] = f
			case "audio":
				f["mime_type"], f["file_name"] = m.Media.Mime, m.Media.Name
				out["audio"] = f
			default:
				f["mime_type"], f["file_name"] = m.Media.Mime, m.Media.Name
				out["document"] = f
			}
		}
	}
	if m.Reply != nil && m.Reply.ChatID == 0 {
		if r, err := s.messageByID(m.ReplyTo); err == nil {
			rm := s.tgMessage(r)
			delete(rm, "reply_to_message")
			out["reply_to_message"] = rm
		}
	}
	if len(m.Markup) > 0 {
		out["reply_markup"] = json.RawMessage(m.Markup)
	}
	return out
}

func utf16Units(s string) []uint16 {
	var out []uint16
	for _, r := range s {
		if r >= 0x10000 {
			out = append(out, 0, 0)
		} else {
			out = append(out, 0)
		}
	}
	return out
}

// botFanout hands a new message to the bots in its chat: everything in a private chat with the
// bot; in groups only commands, mentions of the bot and replies to it (Telegram's privacy mode).
func (s *Server) botFanout(m *Message) {
	if m.Kind == "system" {
		return
	}
	rows, err := s.db.Query(`SELECT u.id, u.username FROM chat_members cm JOIN users u ON u.id=cm.user_id
		WHERE cm.chat_id=? AND u.is_bot=1 AND u.deleted=0 AND u.id<>?`, m.ChatID, m.SenderID)
	if err != nil {
		return
	}
	type bot struct {
		id       int64
		username string
	}
	var bots []bot
	for rows.Next() {
		var b bot
		if rows.Scan(&b.id, &b.username) == nil {
			bots = append(bots, b)
		}
	}
	rows.Close()
	if len(bots) == 0 {
		return
	}
	var typ string
	s.db.QueryRow(`SELECT type FROM chats WHERE id=?`, m.ChatID).Scan(&typ)
	var tg map[string]any
	for _, b := range bots {
		if typ != "direct" {
			mention := strings.Contains(strings.ToLower(m.Text), "@"+strings.ToLower(b.username))
			command := strings.HasPrefix(m.Text, "/")
			reply := false
			if m.ReplyTo > 0 {
				var to int64
				s.db.QueryRow(`SELECT sender_id FROM messages WHERE id=?`, m.ReplyTo).Scan(&to)
				reply = to == b.id
			}
			if !mention && !command && !reply && typ != "channel" {
				continue
			}
		}
		if tg == nil {
			tg = s.tgMessage(m)
		}
		key := "message"
		if typ == "channel" {
			key = "channel_post"
		}
		s.botEnqueue(b.id, map[string]any{key: tg})
	}
}

// handleBotCallback: someone tapped a button under a bot's message.
func (s *Server) handleBotCallback(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, err := s.messageByID(id)
	if err != nil {
		return err
	}
	if _, _, err := s.member(m.ChatID, u.ID); err != nil {
		return errNotFound
	}
	var req struct {
		Data string `json:"data"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if _, err := s.botByID(m.SenderID); err != nil {
		return errf(400, "bad_request", "not a bot's message")
	}
	if !s.limiter.allow("botcb:"+itoa(u.ID), 60, time.Minute) {
		return errf(429, "rate_limited", "slow down")
	}
	qid := fmt.Sprintf("%d%s", u.ID, randomHex(6))
	botCallbacks.Store(qid, u.ID)
	s.botEnqueue(m.SenderID, map[string]any{"callback_query": map[string]any{
		"id": qid, "from": tgUser(u.ID, u.DisplayName, u.Username, false), "message": s.tgMessage(m),
		"chat_instance": itoa(m.ChatID), "data": trimLen(req.Data, 64),
	}})
	writeJSON(w, 200, map[string]string{"id": qid})
	return nil
}

var botCallbacks sync.Map // callback query id -> user id

// ---------------------------------------------------------------------------- the Bot API

type botParams struct {
	vals map[string]json.RawMessage
	form *multipart.Form
}

func readBotParams(r *http.Request) (*botParams, error) {
	p := &botParams{vals: map[string]json.RawMessage{}}
	for k, v := range r.URL.Query() {
		b, _ := json.Marshal(v[0])
		p.vals[k] = b
	}
	ct := r.Header.Get("Content-Type")
	switch {
	case strings.HasPrefix(ct, "application/json"):
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			return nil, err
		}
		if len(bytes.TrimSpace(body)) > 0 {
			var m map[string]json.RawMessage
			if err := json.Unmarshal(body, &m); err != nil {
				return nil, errf(400, "bad_request", "Bad Request: can't parse JSON")
			}
			for k, v := range m {
				p.vals[k] = v
			}
		}
	case strings.HasPrefix(ct, "multipart/form-data"):
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			return nil, err
		}
		p.form = r.MultipartForm
		for k, v := range r.MultipartForm.Value {
			b, _ := json.Marshal(v[0])
			p.vals[k] = b
		}
	default:
		r.ParseForm()
		for k, v := range r.PostForm {
			b, _ := json.Marshal(v[0])
			p.vals[k] = b
		}
	}
	return p, nil
}

func (p *botParams) str(k string) string {
	raw, ok := p.vals[k]
	if !ok {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return strings.Trim(string(raw), `"`)
}

func (p *botParams) int(k string) int64 {
	v, _ := strconv.ParseInt(p.str(k), 10, 64)
	return v
}

func (p *botParams) bool(k string) bool {
	v := p.str(k)
	return v == "true" || v == "1"
}

// obj reads a parameter that is JSON, sent either as an object or as a JSON string (forms).
func (p *botParams) obj(k string, v any) bool {
	raw, ok := p.vals[k]
	if !ok {
		return false
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		raw = []byte(s)
	}
	return json.Unmarshal(raw, v) == nil
}

type botError struct {
	code int
	desc string
}

func (e *botError) Error() string { return e.desc }

func botErr(code int, desc string) error { return &botError{code, desc} }

// handleBotAPI answers /bot<token>/<method>.
func (s *Server) handleBotAPI(w http.ResponseWriter, r *http.Request, token, method string) {
	reply := func(code int, v any, err error) {
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			desc := err.Error()
			if be, ok := err.(*botError); ok {
				code = be.code
			} else if ae, ok := err.(*apiError); ok {
				code, desc = ae.Status, "Bad Request: "+ae.Message
			} else {
				code = 500
			}
			w.WriteHeader(code)
			json.NewEncoder(w).Encode(map[string]any{"ok": false, "error_code": code, "description": desc})
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": v})
	}
	b, err := s.botByToken(token)
	if err != nil {
		reply(401, nil, botErr(401, "Unauthorized"))
		return
	}
	if !s.limiter.allow("botapi:"+itoa(b.ID), 1800, time.Minute) {
		reply(429, nil, botErr(429, "Too Many Requests: retry after 5"))
		return
	}
	p, err := readBotParams(r)
	if err != nil {
		reply(400, nil, err)
		return
	}
	res, err := s.botMethod(r.Context(), b, strings.ToLower(method), p)
	reply(200, res, err)
}

func (s *Server) botMethod(ctx context.Context, b *botInfo, method string, p *botParams) (any, error) {
	switch method {
	case "getme":
		var avatar string
		s.db.QueryRow(`SELECT avatar FROM users WHERE id=?`, b.ID).Scan(&avatar)
		me := tgUser(b.ID, b.Name, b.Username, true)
		me["can_join_groups"], me["can_read_all_group_messages"], me["supports_inline_queries"] = true, false, false
		return me, nil
	case "logout", "close":
		return true, nil
	case "getupdates":
		if b.Webhook != "" {
			return nil, botErr(409, "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first")
		}
		offset, limit, timeout := p.int("offset"), p.int("limit"), p.int("timeout")
		if limit <= 0 || limit > 100 {
			limit = 100
		}
		timeout = max(0, min(timeout, 50))
		if offset > 0 {
			s.db.Exec(`DELETE FROM bot_updates WHERE bot_id=? AND id<?`, b.ID, offset)
		}
		deadline := time.Now().Add(time.Duration(timeout) * time.Second)
		for {
			wake := botSignal(b.ID)
			rows, err := s.db.Query(`SELECT id, payload FROM bot_updates WHERE bot_id=? AND id>=? ORDER BY id LIMIT ?`, b.ID, offset, limit)
			if err != nil {
				return nil, err
			}
			out := []map[string]any{}
			for rows.Next() {
				var id int64
				var payload string
				if rows.Scan(&id, &payload) == nil {
					var up map[string]any
					json.Unmarshal([]byte(payload), &up)
					up["update_id"] = id
					out = append(out, up)
				}
			}
			rows.Close()
			if len(out) > 0 || time.Now().After(deadline) {
				return out, nil
			}
			select {
			case <-wake:
			case <-time.After(time.Until(deadline)):
			case <-ctx.Done():
				return []map[string]any{}, nil
			}
		}
	case "setwebhook":
		link := strings.TrimSpace(p.str("url"))
		if link != "" {
			u, err := url.Parse(link)
			if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
				return nil, botErr(400, "Bad Request: invalid webhook URL specified")
			}
		}
		secret := trimLen(p.str("secret_token"), 256)
		s.db.Exec(`UPDATE bots SET webhook=?, webhook_secret=? WHERE user_id=?`, link, secret, b.ID)
		if p.bool("drop_pending_updates") {
			s.db.Exec(`DELETE FROM bot_updates WHERE bot_id=?`, b.ID)
		}
		return true, nil
	case "deletewebhook":
		s.db.Exec(`UPDATE bots SET webhook='', webhook_secret='' WHERE user_id=?`, b.ID)
		if p.bool("drop_pending_updates") {
			s.db.Exec(`DELETE FROM bot_updates WHERE bot_id=?`, b.ID)
		}
		return true, nil
	case "getwebhookinfo":
		var pending int
		s.db.QueryRow(`SELECT COUNT(*) FROM bot_updates WHERE bot_id=?`, b.ID).Scan(&pending)
		return map[string]any{"url": b.Webhook, "has_custom_certificate": false, "pending_update_count": pending}, nil
	case "setmycommands":
		var cmds []struct {
			Command     string `json:"command"`
			Description string `json:"description"`
		}
		if !p.obj("commands", &cmds) || len(cmds) > 100 {
			return nil, botErr(400, "Bad Request: commands must be a list")
		}
		for i := range cmds {
			cmds[i].Command = trimLen(strings.ToLower(strings.TrimPrefix(cmds[i].Command, "/")), 32)
			cmds[i].Description = trimLen(cmds[i].Description, 256)
		}
		raw, _ := json.Marshal(cmds)
		s.db.Exec(`UPDATE bots SET commands=? WHERE user_id=?`, string(raw), b.ID)
		return true, nil
	case "getmycommands":
		return json.RawMessage(b.Commands), nil
	case "deletemycommands":
		s.db.Exec(`UPDATE bots SET commands='[]' WHERE user_id=?`, b.ID)
		return true, nil
	case "getchat":
		chatID, err := s.botChat(b, p.int("chat_id"))
		if err != nil {
			return nil, err
		}
		return s.tgChat(chatID), nil
	case "sendchataction":
		chatID, err := s.botChat(b, p.int("chat_id"))
		if err != nil {
			return nil, err
		}
		ids, _ := s.memberIDs(chatID)
		s.hub.sendToMany(ids, "typing", map[string]any{"chatId": chatID, "userId": b.ID, "action": "typing"})
		return true, nil
	case "sendmessage", "sendphoto", "senddocument", "sendvideo", "sendaudio", "sendvoice", "sendanimation":
		return s.botSend(b, method, p)
	case "editmessagetext", "editmessagereplymarkup", "editmessagecaption":
		chatID, err := s.botChat(b, p.int("chat_id"))
		if err != nil {
			return nil, err
		}
		m, err := s.messageByID(p.int("message_id"))
		if err != nil || m.ChatID != chatID || m.SenderID != b.ID {
			return nil, botErr(400, "Bad Request: message to edit not found")
		}
		text := m.Text
		if method != "editmessagereplymarkup" {
			text = p.str("text")
			if method == "editmessagecaption" {
				text = p.str("caption")
			}
			text = trimLen(text, s.cfg().MaxMessageLen)
		}
		markup := botMarkup(p)
		s.db.Exec(`UPDATE messages SET text=?, markup=?, edited_at=? WHERE id=?`, text, markup, nowMs(), m.ID)
		m, _ = s.messageByID(m.ID)
		ids, _ := s.memberIDs(chatID)
		s.hub.sendToMany(ids, "message_edit", m)
		return s.tgMessage(m), nil
	case "deletemessage":
		chatID, err := s.botChat(b, p.int("chat_id"))
		if err != nil {
			return nil, err
		}
		m, err := s.messageByID(p.int("message_id"))
		if err != nil || m.ChatID != chatID {
			return nil, botErr(400, "Bad Request: message to delete not found")
		}
		_, role, _ := s.member(chatID, b.ID)
		if m.SenderID != b.ID && !isAdminRole(role) {
			return nil, botErr(400, "Bad Request: message can't be deleted")
		}
		s.deleteMessage(chatID, m.ID)
		return true, nil
	case "answercallbackquery":
		qid := p.str("callback_query_id")
		uid, ok := botCallbacks.LoadAndDelete(qid)
		if !ok {
			return nil, botErr(400, "Bad Request: query is too old and response timeout expired or query ID is invalid")
		}
		s.hub.sendTo(uid.(int64), "bot_answer", map[string]any{"id": qid, "text": trimLen(p.str("text"), 200),
			"alert": p.bool("show_alert"), "url": p.str("url")})
		return true, nil
	case "getfile":
		id := p.str("file_id")
		md, err := s.mediaByID(id)
		if err != nil || !s.botSeesMedia(b.ID, id) {
			return nil, botErr(400, "Bad Request: invalid file_id")
		}
		return map[string]any{"file_id": id, "file_unique_id": id, "file_size": md.Size, "file_path": id}, nil
	}
	return nil, botErr(404, "Not Found: method not found")
}

// botChat: the chat a bot means. Bots usually reply to chat.id; some write to a person's id
// instead (their private chat with the bot).
func (s *Server) botChat(b *botInfo, id int64) (int64, error) {
	if id > 0 {
		if _, _, err := s.member(id, b.ID); err == nil {
			return id, nil
		}
		var chatID int64
		key := directKey(b.ID, id)
		if s.db.QueryRow(`SELECT id FROM chats WHERE direct_key=?`, key).Scan(&chatID) == nil {
			return chatID, nil
		}
	}
	return 0, botErr(400, "Bad Request: chat not found")
}

func (s *Server) botSeesMedia(botID int64, id string) bool {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages m JOIN chat_members cm ON cm.chat_id=m.chat_id AND cm.user_id=? WHERE m.media_id=?`, botID, id).Scan(&n)
	return n > 0
}

// botMarkup keeps the inline keyboard of a message (buttons with a link or callback data).
func botMarkup(p *botParams) string {
	var mk struct {
		Inline [][]struct {
			Text         string `json:"text"`
			URL          string `json:"url,omitempty"`
			CallbackData string `json:"callback_data,omitempty"`
		} `json:"inline_keyboard"`
	}
	if !p.obj("reply_markup", &mk) || len(mk.Inline) == 0 {
		return ""
	}
	if len(mk.Inline) > 12 {
		mk.Inline = mk.Inline[:12]
	}
	for i, row := range mk.Inline {
		if len(row) > 8 {
			row = row[:8]
		}
		for j := range row {
			row[j].Text = trimLen(row[j].Text, 64)
			row[j].CallbackData = trimLen(row[j].CallbackData, 64)
			if row[j].URL != "" && !strings.HasPrefix(row[j].URL, "https://") && !strings.HasPrefix(row[j].URL, "http://") && !strings.HasPrefix(row[j].URL, "tg://") {
				row[j].URL = ""
			}
		}
		mk.Inline[i] = row
	}
	b, _ := json.Marshal(mk)
	return string(b)
}

func (s *Server) botSend(b *botInfo, method string, p *botParams) (any, error) {
	chatID, err := s.botChat(b, p.int("chat_id"))
	if err != nil {
		return nil, err
	}
	typ, role, _ := s.member(chatID, b.ID)
	if typ == "channel" && !isAdminRole(role) {
		return nil, botErr(403, "Forbidden: bot is not an admin of the channel")
	}
	if typ == "direct" {
		if peer, err := s.directPeer(chatID, b.ID); err == nil && s.blocked(peer.ID, b.ID) {
			return nil, botErr(403, "Forbidden: bot was blocked by the user")
		}
	}
	if !s.limiter.allow("botsend:"+itoa(chatID), 60, time.Minute) {
		return nil, botErr(429, "Too Many Requests: retry after 3")
	}
	text := p.str("text")
	if method != "sendmessage" {
		text = p.str("caption")
	}
	text = trimLen(text, s.cfg().MaxMessageLen)
	kind := "text"
	mediaID := ""
	if method != "sendmessage" {
		field := strings.TrimPrefix(method, "send")
		if field == "animation" {
			field = "animation"
		}
		var fh []*multipart.FileHeader
		if p.form != nil {
			fh = p.form.File[field]
		}
		switch {
		case len(fh) > 0:
			f, err := fh[0].Open()
			if err != nil {
				return nil, err
			}
			requested := ""
			if field == "voice" {
				requested = "voice"
			} else if field == "document" {
				requested = "file"
			}
			md, err := s.storeFile(f, fh[0].Filename, fh[0].Header.Get("Content-Type"), b.ID, requested, fh[0].Size)
			f.Close()
			if err != nil {
				return nil, err
			}
			mediaID = md.ID
		case p.str(field) != "":
			// A file_id of a file the bot has already seen.
			id := p.str(field)
			if _, err := s.mediaByID(id); err != nil || !s.botSeesMedia(b.ID, id) {
				return nil, botErr(400, "Bad Request: wrong file identifier/HTTP URL specified")
			}
			mediaID = id
		default:
			return nil, botErr(400, "Bad Request: there is no "+field+" in the request")
		}
		if md, err := s.mediaByID(mediaID); err == nil {
			kind = md.Kind
		}
	} else if strings.TrimSpace(text) == "" {
		return nil, botErr(400, "Bad Request: message text is empty")
	}
	replyTo := p.int("reply_to_message_id")
	var rp struct {
		MessageID int64 `json:"message_id"`
	}
	if p.obj("reply_parameters", &rp) && rp.MessageID > 0 {
		replyTo = rp.MessageID
	}
	if replyTo > 0 {
		if rm, err := s.messageByID(replyTo); err != nil || rm.ChatID != chatID {
			replyTo = 0
		}
	}
	m, err := s.insertMessageOpts(chatID, b.ID, kind, text, mediaID, replyTo,
		msgOpts{silent: p.bool("disable_notification"), markup: botMarkup(p)})
	if err != nil {
		return nil, err
	}
	return s.tgMessage(m), nil
}

// ---------------------------------------------------------------------------- channel webhooks

type ChatWebhook struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	URL       string `json:"url"`
	Uses      int64  `json:"uses"`
	CreatedAt int64  `json:"createdAt"`
}

func (s *Server) webhookAdmin(r *http.Request, u *User) (int64, error) {
	chatID, err := pathID(r, "id")
	if err != nil {
		return 0, err
	}
	typ, role, err := s.member(chatID, u.ID)
	if err != nil {
		return 0, err
	}
	if typ == "direct" || !isAdminRole(role) {
		return 0, errForbidden
	}
	return chatID, nil
}

func (s *Server) handleChatWebhooks(w http.ResponseWriter, r *http.Request, u *User) error {
	chatID, err := s.webhookAdmin(r, u)
	if err != nil {
		return err
	}
	base := "https://" + r.Host
	if r.TLS == nil && !s.httpsOn {
		base = "http://" + r.Host
	}
	if r.Method == http.MethodPost {
		var req struct {
			Name string `json:"name"`
		}
		readJSON(r, &req)
		name := trimLen(strings.TrimSpace(req.Name), 64)
		if name == "" {
			name = "Webhook"
		}
		var n int
		s.db.QueryRow(`SELECT COUNT(*) FROM chat_webhooks WHERE chat_id=?`, chatID).Scan(&n)
		if n >= 10 {
			return errf(400, "bad_request", "at most 10 webhooks per chat")
		}
		s.db.Exec(`INSERT INTO chat_webhooks(chat_id, token, name, created_by, created_at) VALUES(?,?,?,?,?)`,
			chatID, randomToken(24), name, u.ID, nowMs())
	}
	if r.Method == http.MethodDelete {
		wid, _ := strconv.ParseInt(r.URL.Query().Get("hook"), 10, 64)
		s.db.Exec(`DELETE FROM chat_webhooks WHERE id=? AND chat_id=?`, wid, chatID)
	}
	rows, err := s.db.Query(`SELECT id, name, token, uses, created_at FROM chat_webhooks WHERE chat_id=? ORDER BY id`, chatID)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []ChatWebhook{}
	for rows.Next() {
		var h ChatWebhook
		var token string
		if rows.Scan(&h.ID, &h.Name, &token, &h.Uses, &h.CreatedAt) == nil {
			h.URL = base + "/hooks/" + token
			out = append(out, h)
		}
	}
	writeJSON(w, 200, out)
	return nil
}

// handleIncomingWebhook posts what a server, a monitor or a script sends: JSON {"text": ...}
// (Slack and Mattermost style), {"content": ...} (Discord style), or plain text.
func (s *Server) handleIncomingWebhook(w http.ResponseWriter, r *http.Request) error {
	var id, chatID, by int64
	var name string
	if s.db.QueryRow(`SELECT id, chat_id, created_by, name FROM chat_webhooks WHERE token=?`, r.PathValue("token")).Scan(&id, &chatID, &by, &name) != nil {
		return errNotFound
	}
	if !s.limiter.allow("hook:"+itoa(id), 30, time.Minute) {
		return errf(429, "rate_limited", "too many messages, slow down")
	}
	// The person who made it must still run the chat.
	if _, role, err := s.member(chatID, by); err != nil || !isAdminRole(role) {
		return errForbidden
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil {
		return err
	}
	text := ""
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") || (len(body) > 0 && body[0] == '{') {
		var v struct {
			Text    string `json:"text"`
			Content string `json:"content"`
			Message string `json:"message"`
		}
		if json.Unmarshal(body, &v) != nil {
			return errf(400, "bad_request", "invalid JSON")
		}
		text = v.Text
		if text == "" {
			text = v.Content
		}
		if text == "" {
			text = v.Message
		}
	} else if strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
		vals, _ := url.ParseQuery(string(body))
		text = vals.Get("text")
		if text == "" {
			if pl := vals.Get("payload"); pl != "" {
				var v struct {
					Text string `json:"text"`
				}
				json.Unmarshal([]byte(pl), &v)
				text = v.Text
			}
		}
	} else {
		text = string(body)
	}
	text = trimLen(strings.TrimSpace(text), s.cfg().MaxMessageLen)
	if text == "" {
		return errf(400, "bad_request", "nothing to post")
	}
	m, err := s.insertMessageOpts(chatID, by, "text", text, "", 0, msgOpts{author: name})
	if err != nil {
		return err
	}
	s.db.Exec(`UPDATE chat_webhooks SET uses=uses+1 WHERE id=?`, id)
	writeJSON(w, 200, map[string]any{"ok": true, "id": m.ID})
	return nil
}

func directKey(a, b int64) string {
	if a > b {
		a, b = b, a
	}
	return fmt.Sprintf("%d:%d", a, b)
}
