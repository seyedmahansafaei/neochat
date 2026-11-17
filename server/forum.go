package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
)

// Topics in forum groups, polls and quizzes, shared checklists, comments under channel posts
// (kept in the linked discussion group) and how many people saw each channel post.

// ---------------------------------------------------------------------------- topics

type Topic struct {
	ID        int64  `json:"id"`
	ChatID    int64  `json:"chatId"`
	Title     string `json:"title"`
	Icon      string `json:"icon,omitempty"`
	Closed    bool   `json:"closed,omitempty"`
	Pinned    bool   `json:"pinned,omitempty"`
	CreatedBy int64  `json:"createdBy"`
	LastMsgAt int64  `json:"lastMessageAt"`
	Unread    int    `json:"unread,omitempty"`
}

func (s *Server) handleTopics(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, _, err := s.member(id, u.ID); err != nil {
		return err
	}
	rows, err := s.db.Query(`SELECT t.id, t.chat_id, t.title, t.icon, t.closed, t.pinned, t.created_by, t.last_msg_at,
	(SELECT COUNT(*) FROM messages m WHERE m.chat_id=t.chat_id AND m.topic_id=t.id AND m.sender_id<>?
		AND m.id>(SELECT last_read_id FROM chat_members WHERE chat_id=t.chat_id AND user_id=?))
FROM topics t WHERE t.chat_id=? ORDER BY t.pinned DESC, t.last_msg_at DESC, t.id DESC`, u.ID, u.ID, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []Topic{}
	for rows.Next() {
		var t Topic
		var closed, pinned int
		if err := rows.Scan(&t.ID, &t.ChatID, &t.Title, &t.Icon, &closed, &pinned, &t.CreatedBy, &t.LastMsgAt, &t.Unread); err != nil {
			return err
		}
		t.Closed, t.Pinned = closed == 1, pinned == 1
		out = append(out, t)
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

func (s *Server) handleCreateTopic(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, _, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	if typ != "group" || !s.memberMay(id, u.ID, "topics") {
		return errForbidden
	}
	var req struct {
		Title string `json:"title"`
		Icon  string `json:"icon"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	title := trimLen(req.Title, 64)
	if title == "" {
		return errf(400, "bad_request", "the topic needs a name")
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM topics WHERE chat_id=?`, id).Scan(&n)
	if n >= 200 {
		return errf(400, "bad_request", "too many topics")
	}
	res, err := s.db.Exec(`INSERT INTO topics(chat_id, title, icon, created_by, created_at, last_msg_at) VALUES(?,?,?,?,?,?)`,
		id, title, trimLen(req.Icon, 8), u.ID, nowMs(), nowMs())
	if err != nil {
		return err
	}
	tid, _ := res.LastInsertId()
	s.logAdmin(id, u.ID, "topic_new", 0, map[string]any{"id": tid, "title": title})
	s.notifyTopics(id)
	writeJSON(w, 201, Topic{ID: tid, ChatID: id, Title: title, Icon: req.Icon, CreatedBy: u.ID, LastMsgAt: nowMs()})
	return nil
}

// handleUpdateTopic renames, closes/reopens, pins or deletes a topic (its creator or an admin).
func (s *Server) handleUpdateTopic(w http.ResponseWriter, r *http.Request, u *User) error {
	tid, err := pathID(r, "tid")
	if err != nil {
		return err
	}
	var chatID, creator int64
	if s.db.QueryRow(`SELECT chat_id, created_by FROM topics WHERE id=?`, tid).Scan(&chatID, &creator) != nil {
		return errNotFound
	}
	if creator != u.ID && !s.can(chatID, u.ID, "topics") {
		return errForbidden
	}
	if r.Method == http.MethodDelete {
		s.db.Exec(`DELETE FROM messages WHERE chat_id=? AND topic_id=?`, chatID, tid)
		s.db.Exec(`DELETE FROM topics WHERE id=?`, tid)
		s.logAdmin(chatID, u.ID, "topic_delete", 0, map[string]int64{"id": tid})
		s.notifyTopics(chatID)
		s.notifyChatUpdate(chatID)
		writeJSON(w, 200, map[string]bool{"ok": true})
		return nil
	}
	var req struct {
		Title  *string `json:"title"`
		Icon   *string `json:"icon"`
		Closed *bool   `json:"closed"`
		Pinned *bool   `json:"pinned"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Title != nil && trimLen(*req.Title, 64) != "" {
		s.db.Exec(`UPDATE topics SET title=? WHERE id=?`, trimLen(*req.Title, 64), tid)
	}
	if req.Icon != nil {
		s.db.Exec(`UPDATE topics SET icon=? WHERE id=?`, trimLen(*req.Icon, 8), tid)
	}
	if req.Closed != nil {
		s.db.Exec(`UPDATE topics SET closed=? WHERE id=?`, boolInt(*req.Closed), tid)
	}
	if req.Pinned != nil {
		s.db.Exec(`UPDATE topics SET pinned=? WHERE id=?`, boolInt(*req.Pinned), tid)
	}
	s.logAdmin(chatID, u.ID, "topic_edit", 0, map[string]any{"id": tid, "closed": req.Closed})
	s.notifyTopics(chatID)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) notifyTopics(chatID int64) {
	ids, _ := s.memberIDs(chatID)
	s.hub.sendToMany(ids, "topics", map[string]int64{"chatId": chatID})
}

// validTopic checks a topic for a new message: it must be in the chat and, unless the sender
// manages topics, still open.
func (s *Server) validTopic(chatID, topicID, uid int64) error {
	if topicID == 0 {
		return nil
	}
	var closed int
	if err := s.db.QueryRow(`SELECT closed FROM topics WHERE id=? AND chat_id=?`, topicID, chatID).Scan(&closed); err != nil {
		return errf(400, "bad_request", "this topic does not exist")
	}
	if closed == 1 && !s.can(chatID, uid, "topics") {
		return errf(403, "topic_closed", "this topic is closed")
	}
	return nil
}

// ---------------------------------------------------------------------------- polls and checklists

type PollDef struct {
	Type     string   `json:"type"` // "poll"
	Question string   `json:"q"`
	Options  []string `json:"opts"`
	Multi    bool     `json:"multi,omitempty"`
	Anon     bool     `json:"anon,omitempty"`
	Quiz     bool     `json:"quiz,omitempty"`
	Correct  []int    `json:"correct,omitempty"`
	Expl     string   `json:"expl,omitempty"`
	CloseAt  int64    `json:"closeAt,omitempty"`
	Revote   bool     `json:"revote,omitempty"`
	Closed   bool     `json:"closed,omitempty"`
	Votes    []int    `json:"votes"`
	Voters   int      `json:"voters"`
}

type TodoItem struct {
	ID   int    `json:"id"`
	Text string `json:"t"`
	By   int64  `json:"by"`
	Done int64  `json:"done,omitempty"` // who ticked it
	At   int64  `json:"at,omitempty"`
}

type TodoDef struct {
	Type       string     `json:"type"` // "todo"
	Title      string     `json:"title"`
	Items      []TodoItem `json:"items"`
	OthersAdd  bool       `json:"othersAdd,omitempty"`
	OthersMark bool       `json:"othersMark,omitempty"`
	NextID     int        `json:"next"`
}

// publicExtra hides a quiz's answer and explanation until the poll closes (each voter learns
// them from their own vote).
func publicExtra(raw string) json.RawMessage {
	var head struct {
		Type string `json:"type"`
	}
	if json.Unmarshal([]byte(raw), &head) != nil {
		return nil
	}
	if head.Type != "poll" {
		return json.RawMessage(raw)
	}
	var p PollDef
	if json.Unmarshal([]byte(raw), &p) != nil {
		return nil
	}
	if p.CloseAt > 0 && nowMs() >= p.CloseAt {
		p.Closed = true
	}
	if p.Quiz && !p.Closed {
		p.Correct, p.Expl = nil, ""
	}
	b, _ := json.Marshal(p)
	return b
}

func validPoll(p *PollDef) error {
	p.Type = "poll"
	p.Question = trimLen(p.Question, 300)
	if p.Question == "" {
		return errf(400, "bad_request", "the poll needs a question")
	}
	var opts []string
	for _, o := range p.Options {
		if o = trimLen(o, 100); o != "" {
			opts = append(opts, o)
		}
	}
	if len(opts) < 2 || len(opts) > 12 {
		return errf(400, "bad_request", "a poll has 2 to 12 answers")
	}
	p.Options = opts
	if p.Quiz {
		p.Multi = false
		if len(p.Correct) != 1 || p.Correct[0] < 0 || p.Correct[0] >= len(opts) {
			return errf(400, "bad_request", "a quiz needs one right answer")
		}
	} else {
		p.Correct, p.Expl = nil, ""
	}
	p.Expl = trimLen(p.Expl, 200)
	p.Votes, p.Voters, p.Closed = make([]int, len(opts)), 0, false
	if p.CloseAt != 0 && (p.CloseAt < nowMs()+60_000 || p.CloseAt > nowMs()+366*dayMs) {
		return errf(400, "bad_request", "the closing time must be from a minute to a year ahead")
	}
	return nil
}

func validTodo(t *TodoDef, uid int64) error {
	t.Type = "todo"
	t.Title = trimLen(t.Title, 200)
	if t.Title == "" {
		return errf(400, "bad_request", "the checklist needs a title")
	}
	var items []TodoItem
	for _, it := range t.Items {
		if txt := trimLen(it.Text, 200); txt != "" {
			items = append(items, TodoItem{ID: len(items) + 1, Text: txt, By: uid})
		}
	}
	if len(items) == 0 || len(items) > 30 {
		return errf(400, "bad_request", "a checklist has 1 to 30 items")
	}
	t.Items, t.NextID = items, len(items)+1
	return nil
}

func (s *Server) loadExtra(id int64) (*Message, string, error) {
	var raw string
	if err := s.db.QueryRow(`SELECT extra FROM messages WHERE id=?`, id).Scan(&raw); err != nil {
		return nil, "", errNotFound
	}
	m, err := s.messageByID(id)
	return m, raw, err
}

// handleVote records my answers (or takes them back with an empty list, when the poll allows).
func (s *Server) handleVote(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, raw, err := s.loadExtra(id)
	if err != nil {
		return err
	}
	if _, _, err := s.member(m.ChatID, u.ID); err != nil {
		return err
	}
	var p PollDef
	if m.Kind != "poll" || json.Unmarshal([]byte(raw), &p) != nil {
		return errf(400, "bad_request", "not a poll")
	}
	if p.Closed || (p.CloseAt > 0 && nowMs() >= p.CloseAt) {
		return errf(400, "poll_closed", "this poll is closed")
	}
	var req struct {
		Options []int `json:"options"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	seen := map[int]bool{}
	var opts []int
	for _, o := range req.Options {
		if o < 0 || o >= len(p.Options) || seen[o] {
			return errf(400, "bad_request", "invalid answer")
		}
		seen[o] = true
		opts = append(opts, o)
	}
	if len(opts) > 1 && !p.Multi {
		return errf(400, "bad_request", "pick one answer")
	}
	var prev string
	err = s.db.QueryRow(`SELECT options FROM poll_votes WHERE message_id=? AND user_id=?`, id, u.ID).Scan(&prev)
	voted := err == nil
	if voted && (!p.Revote || p.Quiz) {
		return errf(400, "already_voted", "you have already voted")
	}
	if !errors.Is(err, sql.ErrNoRows) && err != nil {
		return err
	}
	if len(opts) == 0 {
		s.db.Exec(`DELETE FROM poll_votes WHERE message_id=? AND user_id=?`, id, u.ID)
	} else {
		b, _ := json.Marshal(opts)
		s.db.Exec(`INSERT INTO poll_votes(message_id, user_id, options, at) VALUES(?,?,?,?)
ON CONFLICT(message_id, user_id) DO UPDATE SET options=excluded.options, at=excluded.at`, id, u.ID, string(b), nowMs())
	}
	s.recountPoll(m, &p)
	return s.writeMyPoll(w, id, u.ID)
}

func (s *Server) recountPoll(m *Message, p *PollDef) {
	p.Votes, p.Voters = make([]int, len(p.Options)), 0
	rows, err := s.db.Query(`SELECT options FROM poll_votes WHERE message_id=?`, m.ID)
	if err == nil {
		for rows.Next() {
			var raw string
			var opts []int
			if rows.Scan(&raw) == nil && json.Unmarshal([]byte(raw), &opts) == nil {
				p.Voters++
				for _, o := range opts {
					if o >= 0 && o < len(p.Votes) {
						p.Votes[o]++
					}
				}
			}
		}
		rows.Close()
	}
	b, _ := json.Marshal(p)
	s.db.Exec(`UPDATE messages SET extra=? WHERE id=?`, string(b), m.ID)
	if fresh, err := s.messageByID(m.ID); err == nil {
		s.broadcastEdit(fresh)
	}
}

// handleMyPoll: my answers, and for a quiz I answered (or any closed poll) the right one.
func (s *Server) handleMyPoll(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, err := s.messageByID(id)
	if err != nil {
		return err
	}
	if _, _, err := s.member(m.ChatID, u.ID); err != nil {
		return err
	}
	return s.writeMyPoll(w, id, u.ID)
}

func (s *Server) writeMyPoll(w http.ResponseWriter, id, uid int64) error {
	var raw, mine string
	s.db.QueryRow(`SELECT extra FROM messages WHERE id=?`, id).Scan(&raw)
	s.db.QueryRow(`SELECT options FROM poll_votes WHERE message_id=? AND user_id=?`, id, uid).Scan(&mine)
	var p PollDef
	json.Unmarshal([]byte(raw), &p)
	out := map[string]any{"my": []int{}}
	if mine != "" {
		var opts []int
		json.Unmarshal([]byte(mine), &opts)
		out["my"] = opts
	}
	if p.Quiz && (mine != "" || p.Closed || (p.CloseAt > 0 && nowMs() >= p.CloseAt)) {
		out["correct"], out["expl"] = p.Correct, p.Expl
	}
	writeJSON(w, 200, out)
	return nil
}

// handleVoters lists who chose an answer of a poll that is not anonymous.
func (s *Server) handleVoters(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, raw, err := s.loadExtra(id)
	if err != nil {
		return err
	}
	if _, _, err := s.member(m.ChatID, u.ID); err != nil {
		return err
	}
	var p PollDef
	if json.Unmarshal([]byte(raw), &p) != nil || p.Anon {
		return errForbidden
	}
	opt := queryInt(r, "option", 0, 0, 11)
	rows, err := s.db.Query(`SELECT `+userCols+`, v.options FROM poll_votes v JOIN users u ON u.id=v.user_id WHERE v.message_id=? ORDER BY v.at`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*User{}
	for rows.Next() {
		var x User
		var admin, banned, deleted, hide int
		var opts string
		if err := rows.Scan(&x.ID, &x.Username, &x.DisplayName, &x.Bio, &x.Avatar, &admin, &banned, &deleted, &hide, &x.LastSeen, &x.CreatedAt, &x.IsBot, &x.Verified, &opts); err != nil {
			return err
		}
		var list []int
		json.Unmarshal([]byte(opts), &list)
		for _, o := range list {
			if o == opt {
				out = append(out, s.public(&x, u.ID))
				break
			}
		}
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

func (s *Server) handleClosePoll(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, raw, err := s.loadExtra(id)
	if err != nil {
		return err
	}
	if m.SenderID != u.ID && !s.can(m.ChatID, u.ID, "delete") {
		return errForbidden
	}
	var p PollDef
	if m.Kind != "poll" || json.Unmarshal([]byte(raw), &p) != nil {
		return errf(400, "bad_request", "not a poll")
	}
	p.Closed = true
	s.recountPoll(m, &p)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleTodo ticks an item or adds one, as the checklist's author allows.
func (s *Server) handleTodo(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, raw, err := s.loadExtra(id)
	if err != nil {
		return err
	}
	if _, _, err := s.member(m.ChatID, u.ID); err != nil {
		return err
	}
	var t TodoDef
	if m.Kind != "todo" || json.Unmarshal([]byte(raw), &t) != nil {
		return errf(400, "bad_request", "not a checklist")
	}
	var req struct {
		Toggle int    `json:"toggle"`
		Add    string `json:"add"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	author := m.SenderID == u.ID
	if req.Toggle > 0 {
		if !author && !t.OthersMark {
			return errForbidden
		}
		for i := range t.Items {
			if t.Items[i].ID == req.Toggle {
				if t.Items[i].Done != 0 {
					t.Items[i].Done, t.Items[i].At = 0, 0
				} else {
					t.Items[i].Done, t.Items[i].At = u.ID, nowMs()
				}
			}
		}
	}
	if add := trimLen(req.Add, 200); add != "" {
		if !author && !t.OthersAdd {
			return errForbidden
		}
		if len(t.Items) >= 30 {
			return errf(400, "bad_request", "a checklist has at most 30 items")
		}
		t.Items = append(t.Items, TodoItem{ID: t.NextID, Text: add, By: u.ID})
		t.NextID++
	}
	b, _ := json.Marshal(t)
	s.db.Exec(`UPDATE messages SET extra=? WHERE id=?`, string(b), id)
	fresh, err := s.messageByID(id)
	if err != nil {
		return err
	}
	s.broadcastEdit(fresh)
	writeJSON(w, 200, fresh)
	return nil
}

// ---------------------------------------------------------------------------- comments and views

// attachComments adds comment counts to the posts of a channel with a discussion group.
func (s *Server) attachComments(chatID int64, list []*Message) {
	var typ string
	var linked int64
	if s.db.QueryRow(`SELECT type, linked_chat FROM chats WHERE id=?`, chatID).Scan(&typ, &linked) != nil || typ != "channel" || linked == 0 || len(list) == 0 {
		return
	}
	ids := make([]string, 0, len(list))
	byID := map[int64]*Message{}
	for _, m := range list {
		ids = append(ids, itoa(m.ID))
		byID[m.ID] = m
	}
	rows, err := s.db.Query(`SELECT thread_of, COUNT(*) FROM messages WHERE thread_of IN (` + strings.Join(ids, ",") + `) GROUP BY thread_of`)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var n int
		if rows.Scan(&id, &n) == nil && byID[id] != nil {
			byID[id].Comments = n
		}
	}
}

// postAndGroup returns a channel post and its channel's discussion group.
func (s *Server) postAndGroup(id int64) (*Message, int64, error) {
	m, err := s.messageByID(id)
	if err != nil {
		return nil, 0, err
	}
	var typ string
	var group int64
	if s.db.QueryRow(`SELECT type, linked_chat FROM chats WHERE id=?`, m.ChatID).Scan(&typ, &group) != nil || typ != "channel" || group == 0 {
		return nil, 0, errf(400, "bad_request", "this channel has no comments")
	}
	return m, group, nil
}

func (s *Server) handleComments(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	post, group, err := s.postAndGroup(id)
	if err != nil {
		return err
	}
	if _, _, err := s.member(post.ChatID, u.ID); err != nil {
		return err
	}
	rows, err := s.db.Query(messageSelect+` WHERE m.chat_id=? AND m.thread_of=? ORDER BY m.id LIMIT 500`, group, id)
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
	// The discussion group's rules: a subscriber accepts them before the first comment.
	var rules, role string
	var ok int
	s.db.QueryRow(`SELECT rules FROM chats WHERE id=?`, group).Scan(&rules)
	// Not yet in the group (role ""), or a plain member who has not accepted: show them.
	s.db.QueryRow(`SELECT role, rules_ok FROM chat_members WHERE chat_id=? AND user_id=?`, group, u.ID).Scan(&role, &ok)
	if role == "owner" || role == "admin" {
		ok = 1
	}
	out := map[string]any{"post": post, "groupId": group, "comments": list}
	if rules != "" && ok == 0 {
		out["rules"] = rules
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

// handleComment posts a comment; a subscriber who is not in the discussion group joins it.
func (s *Server) handleComment(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	post, group, err := s.postAndGroup(id)
	if err != nil {
		return err
	}
	if _, _, err := s.member(post.ChatID, u.ID); err != nil {
		return err
	}
	var req struct {
		Text     string   `json:"text"`
		Entities []Entity `json:"entities"`
		ReplyTo  int64    `json:"replyTo"`
		// AcceptRules: the commenter read the discussion group's rules shown with the comments.
		AcceptRules bool `json:"acceptRules"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	text := strings.TrimSpace(req.Text)
	if text == "" || len([]rune(text)) > s.cfg().MaxMessageLen {
		return errf(400, "bad_request", "write a comment")
	}
	if _, _, err := s.member(group, u.ID); err != nil {
		if err := s.addMember(group, u.ID, u.ID); err != nil {
			return err
		}
	}
	if req.AcceptRules {
		s.db.Exec(`UPDATE chat_members SET rules_ok=1 WHERE chat_id=? AND user_id=?`, group, u.ID)
	}
	if err := s.checkCanPost(group, u, "text", text, false); err != nil {
		return err
	}
	ents, err := validEntities(text, req.Entities)
	if err != nil {
		return err
	}
	m, err := s.insertMessageOpts(group, u.ID, "text", text, "", req.ReplyTo, msgOpts{threadOf: id, entities: ents})
	if err != nil {
		return err
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE thread_of=?`, id).Scan(&n)
	ids, _ := s.memberIDs(post.ChatID)
	s.hub.sendToMany(ids, "post_comments", map[string]int64{"chatId": post.ChatID, "messageId": id, "count": int64(n)})
	writeJSON(w, 201, m)
	return nil
}

// handleViews counts each subscriber once per channel post they scrolled past.
func (s *Server) handleViews(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	typ, _, err := s.member(id, u.ID)
	if err != nil {
		return err
	}
	var req struct {
		IDs []int64 `json:"ids"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	out := map[string]int{}
	if typ != "channel" {
		writeJSON(w, 200, map[string]any{"views": out})
		return nil
	}
	if len(req.IDs) > 100 {
		req.IDs = req.IDs[:100]
	}
	for _, mid := range req.IDs {
		res, err := s.db.Exec(`INSERT OR IGNORE INTO post_views(message_id, user_id)
			SELECT id, ? FROM messages WHERE id=? AND chat_id=?`, u.ID, mid, id)
		if err != nil {
			continue
		}
		if n, _ := res.RowsAffected(); n > 0 {
			s.db.Exec(`UPDATE messages SET views=views+1 WHERE id=?`, mid)
		}
		var v int
		if s.db.QueryRow(`SELECT views FROM messages WHERE id=? AND chat_id=?`, mid, id).Scan(&v) == nil {
			out[itoa(mid)] = v
		}
	}
	writeJSON(w, 200, map[string]any{"views": out})
	return nil
}
