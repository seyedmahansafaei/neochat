package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

type MessageSender struct {
	ID          int64  `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Avatar      string `json:"avatar"`
	Verified    bool   `json:"verified,omitempty"`
}

type ReplyPreview struct {
	ID         int64  `json:"id"`
	Kind       string `json:"kind"`
	Text       string `json:"text"`
	SenderName string `json:"senderName"`
	// ChatID is set when the answered message is in another chat.
	ChatID int64 `json:"chatId,omitempty"`
}

type Message struct {
	ID        int64          `json:"id"`
	ChatID    int64          `json:"chatId"`
	SenderID  int64          `json:"senderId"`
	Sender    *MessageSender `json:"sender"`
	Kind      string         `json:"kind"`
	Text      string         `json:"text"`
	Media     *Media         `json:"media,omitempty"`
	ReplyTo   int64          `json:"replyTo,omitempty"`
	Reply     *ReplyPreview  `json:"reply,omitempty"`
	EditedAt  int64          `json:"editedAt,omitempty"`
	CreatedAt int64          `json:"createdAt"`
	ClientID  string         `json:"clientId,omitempty"`
	// TTL (seconds) makes the message destroy itself that long after the recipient saw it;
	// DestroyAt is when that happens once the countdown started.
	TTL       int   `json:"ttl,omitempty"`
	DestroyAt int64 `json:"destroyAt,omitempty"`
	// Once: 1 = a view-once photo/video not opened yet, 2 = opened (the file is gone).
	Once    int    `json:"once,omitempty"`
	FwdName string `json:"fwdName,omitempty"`
	// FwdUser: the author of a forwarded message, when they allow the link.
	FwdUser   int64           `json:"fwdUser,omitempty"`
	Reactions []ReactionGroup `json:"reactions,omitempty"`
	// Story: the story this message answers (a reply sent from the story viewer).
	Story *StoryRef `json:"story,omitempty"`
	// Entities: bold, links, spoilers... over the text (UTF-16 offsets, like Telegram).
	Entities json.RawMessage `json:"entities,omitempty"`
	// Preview of the first link in the text, added by the server after sending.
	Preview json.RawMessage `json:"preview,omitempty"`
	// Silent: delivered without a notification sound.
	Silent bool `json:"silent,omitempty"`
	// Album: photos and videos sent together share this id and show as one grid.
	Album string `json:"album,omitempty"`
	// Quote: the part of the answered message this reply quotes.
	Quote string `json:"quote,omitempty"`
	// TopicID: the topic of a forum group (0 = General).
	TopicID int64 `json:"topicId,omitempty"`
	// Views of a channel post; Author signs it when the channel shows signatures.
	Views  int    `json:"views,omitempty"`
	Author string `json:"author,omitempty"`
	// ThreadOf: a comment on this channel post (the message lives in the discussion group).
	ThreadOf int64 `json:"threadOf,omitempty"`
	// Comments on a channel post.
	Comments int `json:"comments,omitempty"`
	// Extra: a poll or a checklist (public part).
	Extra json.RawMessage `json:"extra,omitempty"`
	// Markup: a bot's buttons under the message ({"inline_keyboard": [[...]]}).
	Markup json.RawMessage `json:"markup,omitempty"`
}

// msgOpts are the optional parts of a new message.
type msgOpts struct {
	clientID string
	ttl      int
	once     bool
	fwdName  string
	fwdUser  int64
	story    string // JSON of a StoryRef
	entities string // JSON array, validated
	silent   bool
	album    string
	quote    string
	topicID  int64
	author   string
	threadOf int64
	extra    string // JSON of a poll or a checklist
	// destroyAt: in groups and channels a self-destruct timer counts from sending.
	destroyAt int64
	markup    string
}

const messageSelect = `
SELECT m.id, m.chat_id, m.sender_id, m.kind, m.text, m.media_id, m.reply_to, m.edited_at, m.created_at,
	m.ttl, m.destroy_at, m.once, m.fwd_name, m.story, m.entities, m.preview, m.silent, m.album, m.quote,
	m.topic_id, m.views, m.author, m.thread_of, m.extra, m.fwd_user, m.markup,
	u.username, u.display_name, u.avatar, (u.verified=1 OR u.username='system'),
	COALESCE(md.kind,''), COALESCE(md.mime,''), COALESCE(md.name,''), COALESCE(md.size,0),
	COALESCE(md.width,0), COALESCE(md.height,0), COALESCE(md.has_thumb,0), COALESCE(md.expires_at,0), COALESCE(md.removed,0),
	COALESCE(r.id,0), COALESCE(r.kind,''), COALESCE(r.text,''), COALESCE(ru.display_name,''), COALESCE(r.chat_id,0)
FROM messages m
JOIN users u ON u.id=m.sender_id
LEFT JOIN media md ON md.id=m.media_id
LEFT JOIN messages r ON r.id=m.reply_to
LEFT JOIN users ru ON ru.id=r.sender_id`

func scanMessage(sc scanner) (*Message, error) {
	var m Message
	var snd MessageSender
	var mediaID string
	var md Media
	var hasThumb, removed int
	var rp ReplyPreview
	var story, entities, preview, extra, markup string
	var silent int
	var replyChat int64
	if err := sc.Scan(&m.ID, &m.ChatID, &m.SenderID, &m.Kind, &m.Text, &mediaID, &m.ReplyTo, &m.EditedAt, &m.CreatedAt,
		&m.TTL, &m.DestroyAt, &m.Once, &m.FwdName, &story, &entities, &preview, &silent, &m.Album, &m.Quote,
		&m.TopicID, &m.Views, &m.Author, &m.ThreadOf, &extra, &m.FwdUser, &markup,
		&snd.Username, &snd.DisplayName, &snd.Avatar, &snd.Verified,
		&md.Kind, &md.Mime, &md.Name, &md.Size, &md.Width, &md.Height, &hasThumb, &md.ExpiresAt, &removed,
		&rp.ID, &rp.Kind, &rp.Text, &rp.SenderName, &replyChat); err != nil {
		return nil, err
	}
	snd.ID = m.SenderID
	m.Sender = &snd
	if mediaID != "" && md.Kind != "" && m.Once != 2 {
		md.ID, md.HasThumb, md.Expired = mediaID, hasThumb == 1, removed == 1
		if m.Once == 1 {
			md.HasThumb = false // a view-once photo has no preview
		}
		m.Media = &md
	}
	if rp.ID > 0 {
		rp.Text = trimLen(rp.Text, 120)
		if replyChat != m.ChatID {
			rp.ChatID = replyChat
		}
		m.Reply = &rp
	}
	if entities != "" {
		m.Entities = json.RawMessage(entities)
	}
	if preview != "" {
		m.Preview = json.RawMessage(preview)
	}
	m.Silent = silent == 1
	if extra != "" {
		m.Extra = publicExtra(extra)
	}
	if markup != "" {
		m.Markup = json.RawMessage(markup)
	}
	if story != "" {
		var ref StoryRef
		if json.Unmarshal([]byte(story), &ref) == nil && ref.ID > 0 {
			m.Story = &ref
		}
	}
	return &m, nil
}

func (s *Server) messageByID(id int64) (*Message, error) {
	m, err := scanMessage(s.db.QueryRow(messageSelect+` WHERE m.id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errNotFound
	}
	if err == nil {
		s.attachReactions([]*Message{m})
	}
	return m, err
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	limit := queryInt(r, "limit", 50, 1, 200)
	before := int64(queryInt(r, "before", 0, 0, 1<<62))
	after := int64(queryInt(r, "after", 0, 0, 1<<62))
	// ?topic=N: one topic of a forum group (0 and absent: everything).
	where := ` WHERE m.chat_id=?`
	args := []any{id}
	if t := int64(queryInt(r, "topic", -1, -1, 1<<62)); t >= 0 && r.URL.Query().Has("topic") {
		where += ` AND m.topic_id=?`
		args = append(args, t)
	}
	var rows *sql.Rows
	switch {
	case after > 0:
		rows, err = s.db.Query(messageSelect+where+` AND m.id>? ORDER BY m.id ASC LIMIT ?`, append(args, after, limit)...)
	case before > 0:
		rows, err = s.db.Query(messageSelect+where+` AND m.id<? ORDER BY m.id DESC LIMIT ?`, append(args, before, limit)...)
	default:
		rows, err = s.db.Query(messageSelect+where+` ORDER BY m.id DESC LIMIT ?`, append(args, limit)...)
	}
	if err != nil {
		return err
	}
	defer rows.Close()
	list := []*Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return err
		}
		list = append(list, m)
	}
	s.attachReactions(list)
	s.attachComments(id, list)
	if after == 0 {
		// return oldest → newest
		for i, j := 0, len(list)-1; i < j; i, j = i+1, j-1 {
			list[i], list[j] = list[j], list[i]
		}
	}
	writeJSON(w, 200, map[string]any{"messages": list, "hasMore": after == 0 && len(list) == limit})
	return rows.Err()
}

// insertMessage stores a message, bumps the chat and fans it out to every member.
func (s *Server) insertMessage(chatID, senderID int64, kind, text, mediaID string, replyTo int64, clientID string) (*Message, error) {
	return s.insertMessageOpts(chatID, senderID, kind, text, mediaID, replyTo, msgOpts{clientID: clientID})
}

func (s *Server) insertMessageOpts(chatID, senderID int64, kind, text, mediaID string, replyTo int64, o msgOpts) (*Message, error) {
	clientID := o.clientID
	ts := nowMs()
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	res, err := tx.Exec(`INSERT INTO messages(chat_id, sender_id, kind, text, media_id, reply_to, created_at, client_id, ttl, once, fwd_name, story, entities, silent, album, quote, topic_id, author, thread_of, extra, destroy_at, fwd_user, markup) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		chatID, senderID, kind, text, mediaID, replyTo, ts, clientID, o.ttl, boolInt(o.once), o.fwdName, o.story, o.entities, boolInt(o.silent), o.album, o.quote,
		o.topicID, o.author, o.threadOf, o.extra, o.destroyAt, o.fwdUser, o.markup)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	if _, err := tx.Exec(`UPDATE chats SET last_msg_id=?, last_msg_at=? WHERE id=?`, id, ts, chatID); err != nil {
		return nil, err
	}
	if o.topicID > 0 {
		tx.Exec(`UPDATE topics SET last_msg_at=? WHERE id=?`, ts, o.topicID)
	}
	// Your own message counts as read; un-archive the chat for everyone like Telegram does.
	if _, err := tx.Exec(`UPDATE chat_members SET last_read_id=? WHERE chat_id=? AND user_id=?`, id, chatID, senderID); err != nil {
		return nil, err
	}
	if kind != "system" {
		if _, err := tx.Exec(`UPDATE chat_members SET archived=0 WHERE chat_id=? AND archived=1 AND muted=0`, chatID); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	m, err := s.messageByID(id)
	if err != nil {
		return nil, err
	}
	m.ClientID = clientID
	ids, _ := s.memberIDs(chatID)
	s.hub.sendToMany(ids, "message", m)
	go s.pushMessage(m)
	if kind != "system" {
		go s.botFanout(m)
		s.clearDraft(chatID, senderID)
		if m.Text != "" && kind != "locked" {
			go s.attachPreview(m)
		}
	}
	return m, nil
}

// systemMessage records room events ("created", "joined", "added:<id>", ...) that clients render localized.
func (s *Server) systemMessage(chatID, actorID int64, event string) {
	s.insertMessage(chatID, actorID, "system", event, "", 0, "")
}

func (s *Server) handleSendMessage(w http.ResponseWriter, r *http.Request, u *User) error {
	chatID, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, role, err := s.member(chatID, u.ID)
	if err != nil {
		return err
	}
	if typ == "channel" && !isAdminRole(role) {
		return errf(403, "forbidden", "only channel admins can post")
	}
	st := s.cfg()
	if !s.limiter.allow("msg:"+itoa(u.ID), st.MessagesPerMinute, time.Minute) {
		return errf(429, "rate_limited", "you are sending messages too fast")
	}
	var req struct {
		Text     string `json:"text"`
		MediaID  string `json:"mediaId"`
		ReplyTo  int64  `json:"replyTo"`
		ClientID string `json:"clientId"`
		// Kind "locked": text is an encrypted envelope only the password opens.
		Kind string `json:"kind"`
		// Once: a photo or video that can be opened a single time (private chats only).
		Once     bool     `json:"once"`
		Entities []Entity `json:"entities"`
		Silent   bool     `json:"silent"`
		Album    string   `json:"album"`
		Quote    string   `json:"quote"`
		TopicID  int64    `json:"topicId"`
		Poll     *PollDef `json:"poll"`
		Todo     *TodoDef `json:"todo"`
		extraSend
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	req.ClientID = trimLen(req.ClientID, 64)
	// A retry from the offline outbox of a message the server already has: answer with it.
	if req.ClientID != "" {
		var existing int64
		if s.db.QueryRow(`SELECT id FROM messages WHERE sender_id=? AND client_id=? AND chat_id=?`, u.ID, req.ClientID, chatID).Scan(&existing) == nil {
			m, err := s.messageByID(existing)
			if err != nil {
				return err
			}
			m.ClientID = req.ClientID
			writeJSON(w, 200, m)
			return nil
		}
	}
	text := strings.TrimSpace(req.Text)
	limit := st.MaxMessageLen
	if req.Kind == "locked" {
		limit = st.MaxMessageLen*2 + 512 // the encrypted envelope is larger than the text
	}
	if len([]rune(text)) > limit {
		return errf(400, "too_long", "message is too long")
	}
	kind := "text"
	var md *Media
	if req.MediaID != "" {
		md, err = s.mediaByID(req.MediaID)
		if err != nil || md.OwnerID != u.ID || md.Expired {
			return errf(400, "bad_request", "invalid attachment")
		}
		kind = md.Kind
	} else if text == "" && req.Poll == nil && req.Todo == nil && !req.extraSend.any() {
		return errf(400, "bad_request", "message is empty")
	}
	// A round video message is a video recorded in the app.
	if req.Kind == "round" && md != nil && md.Kind == "video" {
		kind = "round"
	}
	if req.Kind == "locked" {
		if !validLockbox(text) || (md != nil && md.Kind != "file") {
			return errf(400, "bad_request", "invalid locked message")
		}
		kind = "locked"
	}
	// A poll or a checklist: its question or title is the text (previews, search, push).
	extra := ""
	if req.Poll != nil || req.Todo != nil {
		if req.Poll != nil {
			if typ == "direct" && req.Poll.Quiz {
				return errf(400, "bad_request", "quizzes are for groups and channels")
			}
			if err := validPoll(req.Poll); err != nil {
				return err
			}
			kind, text = "poll", req.Poll.Question
			b, _ := json.Marshal(req.Poll)
			extra = string(b)
		} else {
			if err := validTodo(req.Todo, u.ID); err != nil {
				return err
			}
			kind, text = "todo", req.Todo.Title
			b, _ := json.Marshal(req.Todo)
			extra = string(b)
		}
	}
	if extra == "" {
		mediaID := req.MediaID
		kind, text, mediaID, extra, err = s.resolveExtra(&req.extraSend, u, md, kind, text, mediaID)
		if err != nil {
			return err
		}
		req.MediaID = mediaID
	}
	if typ == "group" {
		hasMedia := md != nil || kind == "sticker" || kind == "gif"
		if err := s.checkCanPost(chatID, u, kind, text, hasMedia); err != nil {
			return err
		}
		if err := s.validTopic(chatID, req.TopicID, u.ID); err != nil {
			return err
		}
	} else {
		req.TopicID = 0
	}
	if req.Once {
		if typ != "direct" || md == nil || (md.Kind != "image" && md.Kind != "video") {
			return errf(400, "bad_request", "view-once works for photos and videos in private chats")
		}
		s.hideThumb(md.ID)
	}
	// A reply may answer a message of another chat the sender is in (Telegram's "reply in another chat").
	if req.ReplyTo > 0 {
		var rc int64
		if err := s.db.QueryRow(`SELECT chat_id FROM messages WHERE id=?`, req.ReplyTo).Scan(&rc); err != nil {
			req.ReplyTo = 0
		} else if rc != chatID {
			if _, _, err := s.member(rc, u.ID); err != nil {
				req.ReplyTo = 0
			}
		}
	}
	if typ == "direct" {
		if peer, err := s.directPeer(chatID, u.ID); err == nil && peer.ID != u.ID && s.blocked(peer.ID, u.ID) {
			return errf(403, "blocked", "this person does not accept your messages")
		}
	}
	ents, err := validEntities(text, req.Entities)
	if err != nil {
		return err
	}
	album := ""
	if req.Album != "" && md != nil && (md.Kind == "image" || md.Kind == "video") && len(req.Album) <= 40 {
		album = req.Album
	}
	quote := ""
	if req.ReplyTo > 0 {
		quote = trimLen(req.Quote, 1024)
	}
	author := ""
	var signatures int
	if typ == "channel" && s.db.QueryRow(`SELECT signatures FROM chats WHERE id=?`, chatID).Scan(&signatures) == nil && signatures == 1 {
		author = u.DisplayName
	}
	ttl := s.chatTTL(chatID)
	var destroyAt int64
	if ttl > 0 && typ != "direct" {
		// In groups and channels the timer counts from sending (there is no single reader).
		destroyAt = nowMs() + int64(ttl)*1000
	}
	m, err := s.insertMessageOpts(chatID, u.ID, kind, text, req.MediaID, req.ReplyTo,
		msgOpts{clientID: req.ClientID, ttl: ttl, once: req.Once, entities: ents,
			silent: req.Silent, album: album, quote: quote, topicID: req.TopicID, author: author,
			extra: extra, destroyAt: destroyAt})
	if err != nil {
		return err
	}
	writeJSON(w, 201, m)
	if typ == "direct" {
		go s.businessReply(chatID, u.ID)
	}
	return nil
}

func (s *Server) loadOwnedMessage(r *http.Request, u *User) (*Message, string, string, error) {
	id, err := pathID(r, "id")
	if err != nil {
		return nil, "", "", err
	}
	m, err := s.messageByID(id)
	if err != nil {
		return nil, "", "", err
	}
	typ, role, err := s.member(m.ChatID, u.ID)
	if err != nil {
		return nil, "", "", errNotFound
	}
	return m, typ, role, nil
}

func (s *Server) handleEditMessage(w http.ResponseWriter, r *http.Request, u *User) error {
	m, _, _, err := s.loadOwnedMessage(r, u)
	if err != nil {
		return err
	}
	if m.SenderID != u.ID || m.Kind == "system" || m.Kind == "call" || m.Kind == "locked" || m.Once > 0 {
		return errForbidden
	}
	var req struct {
		Text     string   `json:"text"`
		Entities []Entity `json:"entities"`
		// MediaID replaces the photo, video or file of the message (same kind of attachment).
		MediaID string `json:"mediaId"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	text := strings.TrimSpace(req.Text)
	if text == "" && m.Media == nil {
		return errf(400, "bad_request", "message is empty")
	}
	if len([]rune(text)) > s.cfg().MaxMessageLen {
		return errf(400, "too_long", "message is too long")
	}
	ents, err := validEntities(text, req.Entities)
	if err != nil {
		return err
	}
	kind, mediaID := m.Kind, ""
	if m.Media != nil {
		mediaID = m.Media.ID
	}
	if req.MediaID != "" && req.MediaID != mediaID {
		md, err := s.mediaByID(req.MediaID)
		if m.Media == nil || err != nil || md.OwnerID != u.ID || md.Expired {
			return errf(400, "bad_request", "invalid attachment")
		}
		visual := func(k string) bool { return k == "image" || k == "video" }
		if visual(m.Kind) != visual(md.Kind) || m.Kind == "voice" || md.Kind == "voice" {
			return errf(400, "bad_request", "a photo or video can only be replaced by a photo or video, a file by a file")
		}
		kind, mediaID = md.Kind, md.ID
	}
	if _, err := s.db.Exec(`UPDATE messages SET text=?, entities=?, kind=?, media_id=?, preview='', edited_at=? WHERE id=?`,
		text, ents, kind, mediaID, nowMs(), m.ID); err != nil {
		return err
	}
	m, err = s.messageByID(m.ID)
	if err != nil {
		return err
	}
	s.broadcastEdit(m)
	if m.Text != "" {
		go s.attachPreview(m)
	}
	writeJSON(w, 200, m)
	return nil
}

func (s *Server) handleDeleteMessage(w http.ResponseWriter, r *http.Request, u *User) error {
	m, typ, role, err := s.loadOwnedMessage(r, u)
	if err != nil {
		return err
	}
	// Anyone can delete their own messages; admins with the right can delete anything in groups/channels.
	if m.SenderID != u.ID && !(typ != "direct" && isAdminRole(role) && s.can(m.ChatID, u.ID, "delete")) {
		return errForbidden
	}
	if err := s.deleteMessage(m.ChatID, m.ID); err != nil {
		return err
	}
	if m.SenderID != u.ID {
		s.logAdmin(m.ChatID, u.ID, "delete", m.SenderID, map[string]string{"text": trimLen(m.Text, 120)})
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) deleteMessage(chatID, id int64) error {
	if _, err := s.db.Exec(`DELETE FROM messages WHERE id=?`, id); err != nil {
		return err
	}
	var lastID, lastAt int64
	s.db.QueryRow(`SELECT COALESCE(MAX(id),0) FROM messages WHERE chat_id=?`, chatID).Scan(&lastID)
	if lastID > 0 {
		s.db.QueryRow(`SELECT created_at FROM messages WHERE id=?`, lastID).Scan(&lastAt)
	}
	s.db.Exec(`UPDATE chats SET last_msg_id=?, last_msg_at=CASE WHEN ?>0 THEN ? ELSE last_msg_at END WHERE id=?`, lastID, lastAt, lastAt, chatID)
	s.logEvent(chatID, "delete", id, 0, "")
	ids, _ := s.memberIDs(chatID)
	s.hub.sendToMany(ids, "message_delete", map[string]int64{"chatId": chatID, "id": id, "lastMessageId": lastID})
	return nil
}
