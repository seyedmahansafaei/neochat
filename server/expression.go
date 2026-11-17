package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strings"
)

// 2.0, media and expression: sticker packs, a GIF library kept on this server, round video
// messages, contact cards, (live) locations, a cover and trim points for videos, and the second
// round of stories (close friends, emoji reactions, mentions, the archive and highlights).

const (
	stickerMaxBytes = 1 << 20
	gifMaxBytes     = 10 << 20
	packMaxStickers = 120
	liveMaxSeconds  = 8 * 3600
)

// ---------------------------------------------------------------------------- stickers

type Sticker struct {
	ID      int64  `json:"id"`
	PackID  int64  `json:"packId"`
	MediaID string `json:"mediaId"`
	Kind    string `json:"kind"` // image or video
	Emoji   string `json:"emoji,omitempty"`
}

type StickerPack struct {
	ID       int64      `json:"id"`
	Title    string     `json:"title"`
	OwnerID  int64      `json:"ownerId"`
	Official bool       `json:"official,omitempty"`
	Added    bool       `json:"added,omitempty"`
	Stickers []*Sticker `json:"stickers"`
}

func (s *Server) loadPack(id, uid int64) (*StickerPack, error) {
	var p StickerPack
	var official, added int
	err := s.db.QueryRow(`SELECT id, title, owner_id, official,
	EXISTS(SELECT 1 FROM user_sticker_packs WHERE pack_id=p.id AND user_id=?)
	FROM sticker_packs p WHERE id=?`, uid, id).Scan(&p.ID, &p.Title, &p.OwnerID, &official, &added)
	if err != nil {
		return nil, errNotFound
	}
	p.Official, p.Added = official == 1, added == 1 || official == 1
	p.Stickers = []*Sticker{}
	rows, err := s.db.Query(`SELECT st.id, st.pack_id, st.media_id, md.kind, st.emoji FROM stickers st
	JOIN media md ON md.id=st.media_id WHERE st.pack_id=? AND md.removed=0 ORDER BY st.pos, st.id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var x Sticker
		if rows.Scan(&x.ID, &x.PackID, &x.MediaID, &x.Kind, &x.Emoji) == nil {
			p.Stickers = append(p.Stickers, &x)
		}
	}
	return &p, rows.Err()
}

// handleStickers lists my packs (and the server's official ones) with their stickers.
func (s *Server) handleStickers(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(`SELECT id FROM sticker_packs WHERE official=1
	OR id IN (SELECT pack_id FROM user_sticker_packs WHERE user_id=?) ORDER BY official DESC, id`, u.ID)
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
	out := []*StickerPack{}
	for _, id := range ids {
		if p, err := s.loadPack(id, u.ID); err == nil {
			out = append(out, p)
		}
	}
	writeJSON(w, 200, out)
	return nil
}

func (s *Server) handleGetPack(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	p, err := s.loadPack(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, p)
	return nil
}

func (s *Server) handleCreatePack(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Title string `json:"title"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	title := trimLen(req.Title, 64)
	if title == "" {
		return errf(400, "bad_request", "the pack needs a name")
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM sticker_packs WHERE owner_id=?`, u.ID).Scan(&n)
	if n >= 50 {
		return errf(400, "bad_request", "too many sticker packs")
	}
	res, err := s.db.Exec(`INSERT INTO sticker_packs(owner_id, title, created_at) VALUES(?,?,?)`, u.ID, title, nowMs())
	if err != nil {
		return err
	}
	id, _ := res.LastInsertId()
	s.db.Exec(`INSERT OR IGNORE INTO user_sticker_packs(user_id, pack_id, added_at) VALUES(?,?,?)`, u.ID, id, nowMs())
	p, err := s.loadPack(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 201, p)
	return nil
}

// ownPack loads a pack its owner (or a server admin) may change.
func (s *Server) ownPack(r *http.Request, u *User) (int64, error) {
	id, err := pathID(r, "id")
	if err != nil {
		return 0, err
	}
	var owner int64
	if s.db.QueryRow(`SELECT owner_id FROM sticker_packs WHERE id=?`, id).Scan(&owner) != nil {
		return 0, errNotFound
	}
	if owner != u.ID && !u.IsAdmin {
		return 0, errForbidden
	}
	return id, nil
}

func (s *Server) handleUpdatePack(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := s.ownPack(r, u)
	if err != nil {
		return err
	}
	var req struct {
		Title    *string `json:"title"`
		Official *bool   `json:"official"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Title != nil && trimLen(*req.Title, 64) != "" {
		s.db.Exec(`UPDATE sticker_packs SET title=? WHERE id=?`, trimLen(*req.Title, 64), id)
	}
	// Official packs are offered to everyone on the server; only server admins decide that.
	if req.Official != nil && u.IsAdmin {
		s.db.Exec(`UPDATE sticker_packs SET official=? WHERE id=?`, boolInt(*req.Official), id)
	}
	p, err := s.loadPack(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, p)
	return nil
}

func (s *Server) handleDeletePack(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := s.ownPack(r, u)
	if err != nil {
		return err
	}
	s.db.Exec(`DELETE FROM stickers WHERE pack_id=?`, id)
	s.db.Exec(`DELETE FROM user_sticker_packs WHERE pack_id=?`, id)
	s.db.Exec(`DELETE FROM sticker_packs WHERE id=?`, id)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) handleAddSticker(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := s.ownPack(r, u)
	if err != nil {
		return err
	}
	var req struct {
		MediaID string `json:"mediaId"`
		Emoji   string `json:"emoji"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	md, err := s.mediaByID(req.MediaID)
	if err != nil || md.OwnerID != u.ID || md.Expired || (md.Kind != "image" && md.Kind != "video") {
		return errf(400, "bad_request", "a sticker is a picture or a short video you uploaded")
	}
	if md.Size > stickerMaxBytes {
		return errf(413, "too_large", "a sticker may be at most 1 MB")
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM stickers WHERE pack_id=?`, id).Scan(&n)
	if n >= packMaxStickers {
		return errf(400, "bad_request", "a pack holds at most 120 stickers")
	}
	// A sticker never expires with the chat files around it.
	s.db.Exec(`UPDATE media SET keep=1, expires_at=0 WHERE id=?`, md.ID)
	if _, err := s.db.Exec(`INSERT INTO stickers(pack_id, media_id, emoji, pos) VALUES(?,?,?,?)`,
		id, md.ID, trimLen(req.Emoji, 16), n); err != nil {
		return err
	}
	p, err := s.loadPack(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 201, p)
	return nil
}

func (s *Server) handleDeleteSticker(w http.ResponseWriter, r *http.Request, u *User) error {
	sid, err := pathID(r, "sid")
	if err != nil {
		return err
	}
	var owner int64
	if s.db.QueryRow(`SELECT p.owner_id FROM stickers st JOIN sticker_packs p ON p.id=st.pack_id WHERE st.id=?`, sid).Scan(&owner) != nil {
		return errNotFound
	}
	if owner != u.ID && !u.IsAdmin {
		return errForbidden
	}
	s.db.Exec(`DELETE FROM stickers WHERE id=?`, sid)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handleInstallPack adds someone's pack to my panel (POST) or takes it out (DELETE).
func (s *Server) handleInstallPack(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	if _, err := s.loadPack(id, u.ID); err != nil {
		return err
	}
	if r.Method == http.MethodDelete {
		s.db.Exec(`DELETE FROM user_sticker_packs WHERE user_id=? AND pack_id=?`, u.ID, id)
	} else {
		s.db.Exec(`INSERT OR IGNORE INTO user_sticker_packs(user_id, pack_id, added_at) VALUES(?,?,?)`, u.ID, id, nowMs())
	}
	p, err := s.loadPack(id, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, 200, p)
	return nil
}

// ---------------------------------------------------------------------------- GIFs

type Gif struct {
	ID      int64  `json:"id"`
	Media   *Media `json:"media"`
	Tags    string `json:"tags,omitempty"`
	Library bool   `json:"library,omitempty"`
	Saved   bool   `json:"saved,omitempty"`
	OwnerID int64  `json:"ownerId"`
}

const gifSelect = `SELECT g.id, g.tags, g.library, g.owner_id,
	EXISTS(SELECT 1 FROM saved_gifs sg WHERE sg.gif_id=g.id AND sg.user_id=?),
	md.id, md.kind, md.mime, md.name, md.size, md.width, md.height, md.has_thumb
	FROM gifs g JOIN media md ON md.id=g.media_id WHERE md.removed=0`

func scanGif(sc scanner) (*Gif, error) {
	var g Gif
	var md Media
	var library, saved, thumb int
	if err := sc.Scan(&g.ID, &g.Tags, &library, &g.OwnerID, &saved, &md.ID, &md.Kind, &md.Mime, &md.Name, &md.Size, &md.Width, &md.Height, &thumb); err != nil {
		return nil, err
	}
	g.Library, g.Saved, md.HasThumb = library == 1, saved == 1, thumb == 1
	g.Media = &md
	return &g, nil
}

// handleGifs searches the server's library and my saved GIFs by tag; mine come first.
func (s *Server) handleGifs(w http.ResponseWriter, r *http.Request, u *User) error {
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	where := ` AND (g.library=1 OR g.id IN (SELECT gif_id FROM saved_gifs WHERE user_id=?))`
	args := []any{u.ID, u.ID}
	if q != "" {
		where += ` AND lower(g.tags) LIKE ?`
		args = append(args, "%"+likeEscape(q)+"%")
	}
	rows, err := s.db.Query(gifSelect+where+` ORDER BY
	(SELECT at FROM saved_gifs sg WHERE sg.gif_id=g.id AND sg.user_id=?) DESC NULLS LAST, g.id DESC LIMIT 200`, append(args, u.ID)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*Gif{}
	for rows.Next() {
		g, err := scanGif(rows)
		if err != nil {
			return err
		}
		out = append(out, g)
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

func likeEscape(s string) string {
	return strings.NewReplacer(`%`, ``, `_`, ``).Replace(s)
}

// handleCreateGif keeps one of my uploads as a GIF (saved for me); a server admin may put it in
// the library everyone searches.
func (s *Server) handleCreateGif(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		MediaID string `json:"mediaId"`
		Tags    string `json:"tags"`
		Library bool   `json:"library"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	md, err := s.mediaByID(req.MediaID)
	if err != nil || md.OwnerID != u.ID || md.Expired || !(md.Mime == "image/gif" || md.Kind == "video") {
		return errf(400, "bad_request", "a GIF is an animated picture or a short video you uploaded")
	}
	if md.Size > gifMaxBytes {
		return errf(413, "too_large", "a GIF may be at most 10 MB")
	}
	s.db.Exec(`UPDATE media SET keep=1, expires_at=0 WHERE id=?`, md.ID)
	res, err := s.db.Exec(`INSERT INTO gifs(media_id, owner_id, library, tags, created_at) VALUES(?,?,?,?,?)`,
		md.ID, u.ID, boolInt(req.Library && u.IsAdmin), trimLen(req.Tags, 200), nowMs())
	if err != nil {
		return err
	}
	id, _ := res.LastInsertId()
	s.db.Exec(`INSERT OR IGNORE INTO saved_gifs(user_id, gif_id, at) VALUES(?,?,?)`, u.ID, id, nowMs())
	g, err := scanGif(s.db.QueryRow(gifSelect+` AND g.id=?`, u.ID, id))
	if err != nil {
		return err
	}
	writeJSON(w, 201, g)
	return nil
}

func (s *Server) handleSaveGif(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var exists int
	if s.db.QueryRow(`SELECT 1 FROM gifs WHERE id=?`, id).Scan(&exists) != nil {
		return errNotFound
	}
	if r.Method == http.MethodDelete {
		s.db.Exec(`DELETE FROM saved_gifs WHERE user_id=? AND gif_id=?`, u.ID, id)
	} else {
		s.db.Exec(`INSERT INTO saved_gifs(user_id, gif_id, at) VALUES(?,?,?) ON CONFLICT(user_id, gif_id) DO UPDATE SET at=excluded.at`, u.ID, id, nowMs())
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) handleDeleteGif(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	var owner int64
	if s.db.QueryRow(`SELECT owner_id FROM gifs WHERE id=?`, id).Scan(&owner) != nil {
		return errNotFound
	}
	if owner != u.ID && !u.IsAdmin {
		return errForbidden
	}
	s.db.Exec(`DELETE FROM saved_gifs WHERE gif_id=?`, id)
	s.db.Exec(`DELETE FROM gifs WHERE id=?`, id)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// ---------------------------------------------------------------------------- message extras

type LocationDef struct {
	Type      string  `json:"type"` // "location"
	Lat       float64 `json:"lat"`
	Lng       float64 `json:"lng"`
	Acc       float64 `json:"acc,omitempty"`
	Title     string  `json:"title,omitempty"`
	LiveUntil int64   `json:"liveUntil,omitempty"`
	UpdatedAt int64   `json:"updatedAt,omitempty"`
}

func validCoords(lat, lng float64) bool {
	return !math.IsNaN(lat) && !math.IsNaN(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
}

type VideoDef struct {
	Cover string  `json:"cover,omitempty"`
	Start float64 `json:"start,omitempty"`
	End   float64 `json:"end,omitempty"`
}

// extraSend holds the 2.0 parts of a send request.
type extraSend struct {
	Sticker  int64        `json:"sticker"`
	Gif      int64        `json:"gif"`
	Contact  int64        `json:"contact"`
	Location *LocationDef `json:"location"`
	Video    *VideoDef    `json:"video"`
}

func (x *extraSend) any() bool {
	return x.Sticker > 0 || x.Gif > 0 || x.Contact > 0 || x.Location != nil
}

// resolveExtra turns a sticker, GIF, contact or location into the message's kind, text, file and
// extra JSON. md is the uploaded file of the request (a video for a cover and trim points).
func (s *Server) resolveExtra(x *extraSend, u *User, md *Media, kind, text, mediaID string) (string, string, string, string, error) {
	switch {
	case x.Sticker > 0:
		var mid, emoji string
		var pack int64
		if s.db.QueryRow(`SELECT st.media_id, st.emoji, st.pack_id FROM stickers st JOIN media md ON md.id=st.media_id WHERE st.id=? AND md.removed=0`, x.Sticker).
			Scan(&mid, &emoji, &pack) != nil {
			return "", "", "", "", errf(400, "bad_request", "this sticker is gone")
		}
		b, _ := json.Marshal(map[string]any{"type": "sticker", "id": x.Sticker, "pack": pack})
		return "sticker", emoji, mid, string(b), nil
	case x.Gif > 0:
		var mid string
		if s.db.QueryRow(`SELECT g.media_id FROM gifs g JOIN media md ON md.id=g.media_id WHERE g.id=? AND md.removed=0`, x.Gif).Scan(&mid) != nil {
			return "", "", "", "", errf(400, "bad_request", "this GIF is gone")
		}
		b, _ := json.Marshal(map[string]any{"type": "gif", "id": x.Gif})
		return "gif", text, mid, string(b), nil
	case x.Contact > 0:
		c, err := s.userByID(x.Contact)
		if err != nil || c.Deleted || c.Banned {
			return "", "", "", "", errf(400, "bad_request", "this person is not on the server")
		}
		b, _ := json.Marshal(map[string]any{"type": "contact", "userId": c.ID, "username": c.Username, "name": c.DisplayName, "avatar": c.Avatar})
		return "contact", c.DisplayName, "", string(b), nil
	case x.Location != nil:
		l := x.Location
		if !validCoords(l.Lat, l.Lng) {
			return "", "", "", "", errf(400, "bad_request", "invalid location")
		}
		l.Type, l.Title, l.UpdatedAt = "location", trimLen(l.Title, 100), nowMs()
		if l.Acc < 0 || l.Acc > 100000 {
			l.Acc = 0
		}
		// LiveUntil arrives as seconds of sharing; it is kept as the moment sharing stops.
		if l.LiveUntil > 0 {
			l.LiveUntil = nowMs() + min(l.LiveUntil, liveMaxSeconds)*1000
		}
		b, _ := json.Marshal(l)
		return "location", l.Title, "", string(b), nil
	}
	if x.Video != nil && md != nil && md.Kind == "video" {
		v := *x.Video
		if v.Cover != "" {
			cv, err := s.mediaByID(v.Cover)
			if err != nil || cv.OwnerID != u.ID || cv.Kind != "image" {
				v.Cover = ""
			}
		}
		if v.Start < 0 || v.End < 0 || (v.End > 0 && v.End <= v.Start) {
			v.Start, v.End = 0, 0
		}
		if v.Cover != "" || v.Start > 0 || v.End > 0 {
			b, _ := json.Marshal(map[string]any{"type": "video", "cover": v.Cover, "start": v.Start, "end": v.End})
			return kind, text, mediaID, string(b), nil
		}
	}
	return kind, text, mediaID, "", nil
}

// handleLiveLocation moves a live location (its sender, while sharing) or stops it.
func (s *Server) handleLiveLocation(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	m, raw, err := s.loadExtra(id)
	if err != nil {
		return err
	}
	if m.SenderID != u.ID || m.Kind != "location" {
		return errForbidden
	}
	var l LocationDef
	if json.Unmarshal([]byte(raw), &l) != nil || l.LiveUntil <= nowMs() {
		return errf(400, "bad_request", "this location is not live")
	}
	var req struct {
		Lat  float64 `json:"lat"`
		Lng  float64 `json:"lng"`
		Acc  float64 `json:"acc"`
		Stop bool    `json:"stop"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Stop {
		l.LiveUntil = nowMs()
	} else {
		if !validCoords(req.Lat, req.Lng) {
			return errf(400, "bad_request", "invalid location")
		}
		l.Lat, l.Lng, l.Acc = req.Lat, req.Lng, max(0, min(req.Acc, 100000))
	}
	l.UpdatedAt = nowMs()
	b, _ := json.Marshal(l)
	s.db.Exec(`UPDATE messages SET extra=? WHERE id=?`, string(b), id)
	fresh, err := s.messageByID(id)
	if err != nil {
		return err
	}
	s.broadcastEdit(fresh)
	writeJSON(w, 200, fresh)
	return nil
}

// ---------------------------------------------------------------------------- stories, part two

func (s *Server) handleCloseFriends(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var req struct {
			IDs []int64 `json:"ids"`
		}
		if err := readJSON(r, &req); err != nil {
			return err
		}
		if len(req.IDs) > 500 {
			return errf(400, "bad_request", "too many close friends")
		}
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		tx.Exec(`DELETE FROM close_friends WHERE user_id=?`, u.ID)
		for _, id := range req.IDs {
			if id != u.ID {
				tx.Exec(`INSERT OR IGNORE INTO close_friends(user_id, friend_id) SELECT ?, id FROM users WHERE id=? AND deleted=0`, u.ID, id)
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		s.notifyStories(u.ID, "everyone")
	}
	rows, err := s.db.Query(`SELECT `+userCols+` FROM close_friends cf JOIN users u ON u.id=cf.friend_id
	WHERE cf.user_id=? AND u.deleted=0 ORDER BY u.display_name`, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*User{}
	for rows.Next() {
		x, err := scanUserCols(rows)
		if err != nil {
			return err
		}
		out = append(out, s.public(x, u.ID))
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

var mentionRe = regexp.MustCompile(`@([A-Za-z0-9_]{3,32})`)

// notifyStoryMentions tells up to five people named in a caption, when they can see the story,
// with a note in our private chat that shows the story.
func (s *Server) notifyStoryMentions(st *Story, author *User) {
	seen := map[string]bool{}
	n := 0
	for _, m := range mentionRe.FindAllStringSubmatch(st.Caption, -1) {
		name := strings.ToLower(m[1])
		if seen[name] || n >= 5 {
			continue
		}
		seen[name] = true
		target, err := s.userByUsername(name)
		if err != nil || target.ID == author.ID {
			continue
		}
		var ok int
		if s.db.QueryRow(`SELECT 1`+storyJoin+` WHERE s.id=? AND`+storyVisible, st.ID, nowMs(), target.ID, target.ID, target.ID, target.ID, target.ID).Scan(&ok) != nil {
			continue
		}
		chatID, _, err := s.ensureDirect(author.ID, target.ID)
		if err != nil {
			continue
		}
		ref, _ := json.Marshal(StoryRef{ID: st.ID, Media: st.Media.ID, Kind: st.Media.Kind, Thumb: st.Media.HasThumb})
		s.insertMessageOpts(chatID, author.ID, "system", "story_mention", "", 0, msgOpts{story: string(ref)})
		n++
	}
}

// handleStoryArchive lists my stories, current and past, while their files are still here.
func (s *Server) handleStoryArchive(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(storyFrom+storyJoin+` WHERE s.user_id=? AND md.removed=0 ORDER BY s.id DESC LIMIT 500`, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*Story{}
	for rows.Next() {
		st, err := scanStory(rows)
		if err != nil {
			return err
		}
		st.Seen = true
		out = append(out, st)
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

type Highlight struct {
	ID      int64    `json:"id"`
	Title   string   `json:"title"`
	Stories []*Story `json:"stories"`
}

// handleHighlights lists someone's highlights with the stories the viewer may see in them.
func (s *Server) handleHighlights(w http.ResponseWriter, r *http.Request, u *User) error {
	uid, err := pathID(r, "id")
	if err != nil {
		return err
	}
	rows, err := s.db.Query(`SELECT id, title FROM highlights WHERE user_id=? ORDER BY id DESC LIMIT 100`, uid)
	if err != nil {
		return err
	}
	var list []*Highlight
	for rows.Next() {
		h := &Highlight{Stories: []*Story{}}
		if rows.Scan(&h.ID, &h.Title) == nil {
			list = append(list, h)
		}
	}
	rows.Close()
	out := []*Highlight{}
	for _, h := range list {
		srows, err := s.db.Query(storyFrom+storyJoin+` JOIN highlight_items hi ON hi.story_id=s.id
		WHERE hi.highlight_id=? AND`+storySeeable+` ORDER BY hi.pos, s.id`, h.ID, u.ID, u.ID, u.ID, u.ID, u.ID)
		if err != nil {
			return err
		}
		for srows.Next() {
			if st, err := scanStory(srows); err == nil {
				st.Seen = true
				h.Stories = append(h.Stories, st)
			}
		}
		srows.Close()
		if len(h.Stories) > 0 || uid == u.ID {
			out = append(out, h)
		}
	}
	writeJSON(w, 200, out)
	return nil
}

// handleSaveHighlight creates (POST) or rewrites (PUT) one of my highlights.
func (s *Server) handleSaveHighlight(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Title   string  `json:"title"`
		Stories []int64 `json:"stories"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	title := trimLen(req.Title, 32)
	if title == "" || len(req.Stories) == 0 || len(req.Stories) > 100 {
		return errf(400, "bad_request", "a highlight needs a name and some stories")
	}
	var id int64
	if r.Method == http.MethodPut {
		hid, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var owner int64
		if s.db.QueryRow(`SELECT user_id FROM highlights WHERE id=?`, hid).Scan(&owner) != nil || owner != u.ID {
			return errNotFound
		}
		id = hid
		s.db.Exec(`UPDATE highlights SET title=? WHERE id=?`, title, id)
		s.db.Exec(`DELETE FROM highlight_items WHERE highlight_id=?`, id)
	} else {
		var n int
		s.db.QueryRow(`SELECT COUNT(*) FROM highlights WHERE user_id=?`, u.ID).Scan(&n)
		if n >= 50 {
			return errf(400, "bad_request", "too many highlights")
		}
		res, err := s.db.Exec(`INSERT INTO highlights(user_id, title, created_at) VALUES(?,?,?)`, u.ID, title, nowMs())
		if err != nil {
			return err
		}
		id, _ = res.LastInsertId()
	}
	for i, sid := range req.Stories {
		// Only my own stories; their files stay for as long as the highlight does.
		res, _ := s.db.Exec(`INSERT OR IGNORE INTO highlight_items(highlight_id, story_id, pos)
		SELECT ?, id, ? FROM stories WHERE id=? AND user_id=?`, id, i, sid, u.ID)
		if n, _ := res.RowsAffected(); n > 0 {
			s.db.Exec(`UPDATE media SET expires_at=0 WHERE id=(SELECT media_id FROM stories WHERE id=?)`, sid)
		}
	}
	writeJSON(w, 200, map[string]int64{"id": id})
	return nil
}

func (s *Server) handleDeleteHighlight(w http.ResponseWriter, r *http.Request, u *User) error {
	id, err := pathID(r, "id")
	if err != nil {
		return err
	}
	res, err := s.db.Exec(`DELETE FROM highlights WHERE id=? AND user_id=?`, id, u.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	s.db.Exec(`DELETE FROM highlight_items WHERE highlight_id=?`, id)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// scanUserCols reads a row selected with userCols.
func scanUserCols(sc scanner) (*User, error) {
	var x User
	var admin, banned, deleted, hide int
	if err := sc.Scan(&x.ID, &x.Username, &x.DisplayName, &x.Bio, &x.Avatar, &admin, &banned, &deleted, &hide, &x.LastSeen, &x.CreatedAt, &x.IsBot, &x.Verified); err != nil {
		return nil, err
	}
	x.IsAdmin, x.Banned, x.Deleted, x.HideLastSeen = admin == 1, banned == 1, deleted == 1, hide == 1
	return &x, nil
}

var _ = errors.Is
var _ = sql.ErrNoRows
