package main

import (
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"time"
)

// Stories, like Telegram's: a photo or video with an optional caption that stays for a day. The
// people its author talks to 1:1 see it (or everyone on the server, when the author picks that),
// the author sees who watched and who liked it, and a reply reaches the author as a direct message
// that shows the story it answers.

const (
	storyLife       = 24 * time.Hour
	storyArchive    = 30 * 24 * time.Hour
	storyCaptionMax = 400
	storiesPerDay   = 30
)

type Story struct {
	ID       int64  `json:"id"`
	UserID   int64  `json:"userId"`
	Media    *Media `json:"media"`
	Caption  string `json:"caption,omitempty"`
	Audience string `json:"audience"`
	// Close: only the author's close friends see it.
	Close     bool  `json:"close,omitempty"`
	CreatedAt int64 `json:"createdAt"`
	ExpiresAt int64 `json:"expiresAt"`
	// For the viewer: already watched, and liked.
	Seen  bool `json:"seen,omitempty"`
	Liked bool `json:"liked,omitempty"`
	// Reaction: the emoji the viewer answered with.
	Reaction string `json:"reaction,omitempty"`
	// For the author only.
	Views int `json:"views,omitempty"`
	Likes int `json:"likes,omitempty"`
}

type StoryGroup struct {
	User    *User    `json:"user"`
	Stories []*Story `json:"stories"`
}

// StoryRef is what a reply keeps of the story it answers (the story itself goes after a day).
type StoryRef struct {
	ID    int64  `json:"id"`
	Media string `json:"media"`
	Kind  string `json:"kind"`
	Thumb bool   `json:"thumb,omitempty"`
}

// The people with a 1:1 chat with the user (?): the audience of a "contacts" story.
const directPartnersSQL = `SELECT other.user_id FROM chat_members me
	JOIN chats c ON c.id=me.chat_id AND c.type='direct'
	JOIN chat_members other ON other.chat_id=me.chat_id AND other.user_id<>me.user_id
	WHERE me.user_id=?`

func (s *Server) directPartners(uid int64) []int64 {
	rows, err := s.db.Query(directPartnersSQL+` LIMIT 5000`, uid)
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

// storyFrom selects a story with its file; storyVisible keeps the stories the viewer may see.
// Arguments of storyVisible: now, then the viewer five times; storySeeable (no expiry, for
// highlights): the viewer five times.
const (
	storyFrom = `SELECT s.id, s.user_id, s.caption, s.audience, s.close, s.created_at, s.expires_at,
	md.id, md.kind, md.mime, md.name, md.size, md.width, md.height, md.has_thumb, md.removed`
	storyJoin    = ` FROM stories s JOIN users u ON u.id=s.user_id JOIN media md ON md.id=s.media_id`
	storySeeable = ` u.deleted=0 AND u.banned=0 AND md.removed=0 AND
	(s.user_id=? OR s.audience='everyone' OR s.user_id IN (` + directPartnersSQL + `))
	AND s.user_id NOT IN (SELECT user_id FROM blocks WHERE blocked_id=?)
	AND (s.close=0 OR s.user_id=? OR s.user_id IN (SELECT user_id FROM close_friends WHERE friend_id=?))`
	storyVisible = ` s.expires_at>? AND` + storySeeable
)

func scanStory(sc scanner, extra ...any) (*Story, error) {
	var st Story
	var md Media
	var thumb, removed, closeOnly int
	dest := []any{&st.ID, &st.UserID, &st.Caption, &st.Audience, &closeOnly, &st.CreatedAt, &st.ExpiresAt,
		&md.ID, &md.Kind, &md.Mime, &md.Name, &md.Size, &md.Width, &md.Height, &thumb, &removed}
	if err := sc.Scan(append(dest, extra...)...); err != nil {
		return nil, err
	}
	md.HasThumb, md.Expired = thumb == 1, removed == 1
	st.Media = &md
	st.Close = closeOnly == 1
	return &st, nil
}

// visibleStory loads one story the viewer may see.
func (s *Server) visibleStory(r *http.Request, viewer int64) (*Story, error) {
	id, err := pathID(r, "id")
	if err != nil {
		return nil, err
	}
	st, err := scanStory(s.db.QueryRow(storyFrom+storyJoin+` WHERE s.id=? AND`+storyVisible,
		id, nowMs(), viewer, viewer, viewer, viewer, viewer))
	if err != nil {
		return nil, errNotFound
	}
	return st, nil
}

// handleListStories returns the stories the user may see, one group per person: their own first,
// then people with stories not watched yet (newest first), then the rest.
func (s *Server) handleListStories(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(storyFrom+`,
	EXISTS(SELECT 1 FROM story_views v WHERE v.story_id=s.id AND v.user_id=?),
	COALESCE((SELECT liked FROM story_views v WHERE v.story_id=s.id AND v.user_id=?), 0),
	COALESCE((SELECT reaction FROM story_views v WHERE v.story_id=s.id AND v.user_id=?), ''),
	CASE WHEN s.user_id=? THEN (SELECT COUNT(*) FROM story_views v WHERE v.story_id=s.id) ELSE 0 END,
	CASE WHEN s.user_id=? THEN (SELECT COUNT(*) FROM story_views v WHERE v.story_id=s.id AND v.liked=1) ELSE 0 END`+
		storyJoin+` WHERE`+storyVisible+` ORDER BY s.id LIMIT 2000`,
		u.ID, u.ID, u.ID, u.ID, u.ID, nowMs(), u.ID, u.ID, u.ID, u.ID, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	groups := map[int64]*StoryGroup{}
	var order []int64
	for rows.Next() {
		var seen, liked int
		var views, likes int
		var reaction string
		st, err := scanStory(rows, &seen, &liked, &reaction, &views, &likes)
		if err != nil {
			return err
		}
		st.Seen, st.Liked, st.Views, st.Likes = seen == 1 || st.UserID == u.ID, liked == 1, views, likes
		st.Reaction = reaction
		g := groups[st.UserID]
		if g == nil {
			g = &StoryGroup{Stories: []*Story{}}
			groups[st.UserID] = g
			order = append(order, st.UserID)
		}
		g.Stories = append(g.Stories, st)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()
	out := []*StoryGroup{}
	for _, id := range order {
		owner, err := s.userByID(id)
		if err != nil {
			continue
		}
		g := groups[id]
		g.User = s.public(owner, u.ID)
		out = append(out, g)
	}
	unseen := func(g *StoryGroup) bool {
		for _, st := range g.Stories {
			if !st.Seen {
				return true
			}
		}
		return false
	}
	latest := func(g *StoryGroup) int64 { return g.Stories[len(g.Stories)-1].CreatedAt }
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if (a.User.ID == u.ID) != (b.User.ID == u.ID) {
			return a.User.ID == u.ID
		}
		if unseen(a) != unseen(b) {
			return unseen(a)
		}
		return latest(a) > latest(b)
	})
	writeJSON(w, 200, out)
	return nil
}

// notifyStories tells everyone who can see the author's stories that they changed.
func (s *Server) notifyStories(uid int64, audience string) {
	data := map[string]int64{"userId": uid}
	if audience == "everyone" {
		s.hub.broadcast("stories", data)
		return
	}
	s.hub.sendToMany(append(s.directPartners(uid), uid), "stories", data)
}

func (s *Server) handleCreateStory(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		MediaID  string `json:"mediaId"`
		Caption  string `json:"caption"`
		Audience string `json:"audience"`
		// Close: for my close friends only.
		Close bool `json:"close"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	md, err := s.mediaByID(req.MediaID)
	if err != nil || md.OwnerID != u.ID || md.Expired || (md.Kind != "image" && md.Kind != "video") {
		return errf(400, "bad_request", "a story is a photo or a video you uploaded")
	}
	if req.Audience != "everyone" {
		req.Audience = "contacts"
	}
	if !s.limiter.allow("story:"+itoa(u.ID), storiesPerDay, 24*time.Hour) {
		return errf(429, "rate_limited", "too many stories today, try again later")
	}
	caption := trimLen(req.Caption, storyCaptionMax)
	now := nowMs()
	expires := now + storyLife.Milliseconds()
	if req.Close {
		req.Audience = "everyone" // close friends need not be people I chat with
	}
	res, err := s.db.Exec(`INSERT INTO stories(user_id, media_id, caption, audience, close, created_at, expires_at) VALUES(?,?,?,?,?,?,?)`,
		u.ID, md.ID, caption, req.Audience, boolInt(req.Close), now, expires)
	if err != nil {
		return err
	}
	// The file must outlive the story even on a server with a short file retention.
	if md.ExpiresAt > 0 && md.ExpiresAt < expires {
		s.db.Exec(`UPDATE media SET expires_at=? WHERE id=?`, expires, md.ID)
	}
	id, _ := res.LastInsertId()
	s.notifyStories(u.ID, req.Audience)
	md.ExpiresAt = 0
	st := &Story{ID: id, UserID: u.ID, Media: md, Caption: caption, Audience: req.Audience,
		Close: req.Close, CreatedAt: now, ExpiresAt: expires, Seen: true}
	s.notifyStoryMentions(st, u)
	writeJSON(w, 201, st)
	return nil
}

// handleDeleteStory removes a story (its author, or an admin) and its file with it, unless the
// same file was also sent in a chat.
func (s *Server) handleDeleteStory(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var owner int64
	var mediaID, audience string
	if err := s.db.QueryRow(`SELECT user_id, media_id, audience FROM stories WHERE id=?`, id).Scan(&owner, &mediaID, &audience); err != nil {
		return errNotFound
	}
	if owner != u.ID && !u.IsAdmin {
		return errForbidden
	}
	if _, err := s.db.Exec(`DELETE FROM stories WHERE id=?`, id); err != nil {
		return err
	}
	var used int
	s.db.QueryRow(`SELECT (SELECT COUNT(*) FROM messages WHERE media_id=?) + (SELECT COUNT(*) FROM stories WHERE media_id=?)`, mediaID, mediaID).Scan(&used)
	if used == 0 {
		s.removeMediaFiles(mediaID)
		s.db.Exec(`DELETE FROM media WHERE id=?`, mediaID)
	}
	s.notifyStories(owner, audience)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleViewStory records that the user watched a story; its author's viewer list updates live.
func (s *Server) handleViewStory(w http.ResponseWriter, r *http.Request, u *User) error {
	st, err := s.visibleStory(r, u.ID)
	if err != nil {
		return err
	}
	if st.UserID != u.ID {
		res, err := s.db.Exec(`INSERT OR IGNORE INTO story_views(story_id, user_id, viewed_at) VALUES(?,?,?)`, st.ID, u.ID, nowMs())
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			s.hub.sendTo(st.UserID, "story_views", map[string]int64{"storyId": st.ID})
		}
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) handleLikeStory(w http.ResponseWriter, r *http.Request, u *User) error {
	st, err := s.visibleStory(r, u.ID)
	if err != nil {
		return err
	}
	var req struct {
		Liked bool `json:"liked"`
		// Emoji: answer with any emoji instead of the heart ("" takes the reaction back).
		Emoji *string `json:"emoji"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if st.UserID == u.ID {
		return errf(400, "bad_request", "you cannot like your own story")
	}
	reaction := ""
	if req.Emoji != nil {
		reaction = trimLen(*req.Emoji, 16)
		req.Liked = reaction != ""
	} else if req.Liked {
		reaction = "❤️"
	}
	if _, err := s.db.Exec(`INSERT INTO story_views(story_id, user_id, viewed_at, liked, reaction) VALUES(?,?,?,?,?)
ON CONFLICT(story_id, user_id) DO UPDATE SET liked=excluded.liked, reaction=excluded.reaction`, st.ID, u.ID, nowMs(), boolInt(req.Liked), reaction); err != nil {
		return err
	}
	s.hub.sendTo(st.UserID, "story_views", map[string]int64{"storyId": st.ID})
	writeJSON(w, 200, map[string]bool{"liked": req.Liked})
	return nil
}

// handleStoryViewers lists who watched one of the user's stories, those who liked it first.
func (s *Server) handleStoryViewers(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var owner int64
	if s.db.QueryRow(`SELECT user_id FROM stories WHERE id=?`, id).Scan(&owner) != nil || owner != u.ID {
		return errNotFound
	}
	rows, err := s.db.Query(`SELECT `+userCols+`, v.viewed_at, v.liked, v.reaction FROM story_views v
JOIN users u ON u.id=v.user_id WHERE v.story_id=? AND u.deleted=0
ORDER BY v.liked DESC, v.viewed_at DESC LIMIT 1000`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	type viewer struct {
		User     *User  `json:"user"`
		ViewedAt int64  `json:"viewedAt"`
		Liked    bool   `json:"liked,omitempty"`
		Reaction string `json:"reaction,omitempty"`
	}
	out := []viewer{}
	for rows.Next() {
		var x User
		var admin, banned, deleted, hide, liked int
		var at int64
		var reaction string
		if err := rows.Scan(&x.ID, &x.Username, &x.DisplayName, &x.Bio, &x.Avatar, &admin, &banned, &deleted, &hide, &x.LastSeen, &x.CreatedAt, &x.IsBot, &x.Verified, &at, &liked, &reaction); err != nil {
			return err
		}
		x.HideLastSeen = hide == 1
		out = append(out, viewer{User: s.public(&x, u.ID), ViewedAt: at, Liked: liked == 1, Reaction: reaction})
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

// handleReplyStory sends the author a direct message that shows the story it answers.
func (s *Server) handleReplyStory(w http.ResponseWriter, r *http.Request, u *User) error {
	st, err := s.visibleStory(r, u.ID)
	if err != nil {
		return err
	}
	if st.UserID == u.ID {
		return errf(400, "bad_request", "you cannot reply to your own story")
	}
	var req struct {
		Text string `json:"text"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	text := strings.TrimSpace(req.Text)
	cfg := s.cfg()
	if text == "" {
		return errf(400, "bad_request", "message is empty")
	}
	if len([]rune(text)) > cfg.MaxMessageLen {
		return errf(400, "too_long", "message is too long")
	}
	if !s.limiter.allow("msg:"+itoa(u.ID), cfg.MessagesPerMinute, time.Minute) {
		return errf(429, "rate_limited", "you are sending messages too fast")
	}
	chatID, _, err := s.ensureDirect(u.ID, st.UserID)
	if err != nil {
		return err
	}
	ref, _ := json.Marshal(StoryRef{ID: st.ID, Media: st.Media.ID, Kind: st.Media.Kind, Thumb: st.Media.HasThumb})
	m, err := s.insertMessageOpts(chatID, u.ID, "text", text, "", 0,
		msgOpts{ttl: s.chatTTL(chatID), story: string(ref)})
	if err != nil {
		return err
	}
	writeJSON(w, 201, m)
	return nil
}

// expireStories removes stories a month after they ended (the author's archive keeps them until
// then), except the ones kept in a highlight.
func (s *Server) expireStories() {
	s.db.Exec(`DELETE FROM stories WHERE expires_at<=? AND id NOT IN (SELECT story_id FROM highlight_items)`,
		nowMs()-storyArchive.Milliseconds())
}
