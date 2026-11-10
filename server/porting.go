package main

import (
	"archive/zip"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Moving chats in and out: export a chat (JSON or a readable HTML page, with its files) as a ZIP,
// and bring a chat over from Telegram Desktop's export ("Export chat history", JSON format,
// zipped), the step an organization needs when it moves to NeoChat.

// ---------------------------------------------------------------------------- export

// exportTickets: a download address valid for a few minutes, so the browser downloads the ZIP
// itself (streamed, any size) instead of holding it in memory.
var exportTickets sync.Map // ticket -> exportJob

type exportJob struct {
	uid, chatID int64
	format      string
	media       bool
	expires     int64
}

func (s *Server) handleExportStart(w http.ResponseWriter, r *http.Request, u *User) error {
	chatID, err := pathID(r, "id")
	if err != nil {
		return err
	}
	_, role, err := s.member(chatID, u.ID)
	if err != nil {
		return err
	}
	var protected int
	s.db.QueryRow(`SELECT protected FROM chats WHERE id=?`, chatID).Scan(&protected)
	if protected == 1 && !isAdminRole(role) {
		return errf(403, "forbidden", "saving is turned off in this chat")
	}
	var req struct {
		Format string `json:"format"`
		Media  bool   `json:"media"`
	}
	readJSON(r, &req)
	if req.Format != "html" {
		req.Format = "json"
	}
	if !s.limiter.allow("export:"+itoa(u.ID), 10, time.Hour) {
		return errf(429, "rate_limited", "too many exports, try again later")
	}
	t := randomToken(24)
	exportTickets.Store(t, exportJob{uid: u.ID, chatID: chatID, format: req.Format, media: req.Media, expires: nowMs() + 5*60_000})
	writeJSON(w, 200, map[string]string{"url": "/api/export/" + t})
	return nil
}

type exportMsg struct {
	ID      int64  `json:"id"`
	Date    string `json:"date"`
	Unix    int64  `json:"date_unixtime"`
	From    string `json:"from"`
	FromID  int64  `json:"from_id"`
	Kind    string `json:"kind"`
	Text    string `json:"text"`
	File    string `json:"file,omitempty"`
	ReplyTo int64  `json:"reply_to_message_id,omitempty"`
	Edited  int64  `json:"edited_unixtime,omitempty"`
	FwdFrom string `json:"forwarded_from,omitempty"`
}

func (s *Server) handleExportDownload(w http.ResponseWriter, r *http.Request) error {
	v, ok := exportTickets.LoadAndDelete(r.PathValue("ticket"))
	if !ok || v.(exportJob).expires < nowMs() {
		return errNotFound
	}
	job := v.(exportJob)
	if _, _, err := s.member(job.chatID, job.uid); err != nil {
		return errNotFound
	}
	title := s.chatTitleFor(job.chatID, job.uid)
	name := fmt.Sprintf("NeoChat-%s-%s.zip", safeFileName(title), time.Now().Format("2006-01-02"))
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", attachmentHeader(name, "file"))
	zw := zip.NewWriter(w)
	defer zw.Close()
	rows, err := s.db.Query(messageSelect+` WHERE m.chat_id=? AND m.kind<>'system' ORDER BY m.id`, job.chatID)
	if err != nil {
		return err
	}
	var list []exportMsg
	var files []*Media
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			continue
		}
		e := exportMsg{ID: m.ID, Unix: m.CreatedAt / 1000, Date: time.UnixMilli(m.CreatedAt).Format("2006-01-02T15:04:05"),
			From: m.Sender.DisplayName, FromID: m.SenderID, Kind: m.Kind, Text: m.Text, ReplyTo: m.ReplyTo, FwdFrom: m.FwdName}
		if m.Kind == "locked" {
			e.Text = "" // the sealed text stays sealed
		}
		if m.EditedAt > 0 {
			e.Edited = m.EditedAt / 1000
		}
		if m.Media != nil && !m.Media.Expired {
			e.File = fmt.Sprintf("files/%d-%s", m.ID, safeFileName(firstNonEmpty(m.Media.Name, m.Media.ID+extFor(m.Media.Mime))))
			if job.media {
				md := *m.Media
				md.Name = e.File
				files = append(files, &md)
			}
		}
		list = append(list, e)
	}
	rows.Close()
	if job.format == "html" {
		f, _ := zw.Create("messages.html")
		writeExportHTML(f, title, list, job.media)
	} else {
		f, _ := zw.Create("result.json")
		enc := json.NewEncoder(f)
		enc.SetIndent("", " ")
		enc.Encode(map[string]any{"name": title, "id": job.chatID, "exported_at": time.Now().Format(time.RFC3339),
			"app": "NeoChat " + version, "messages": list})
	}
	for _, md := range files {
		src, err := os.Open(s.mediaPath(md.ID))
		if err != nil {
			continue
		}
		hdr := &zip.FileHeader{Name: md.Name, Method: zip.Store} // photos and videos are compressed already
		if f, err := zw.CreateHeader(hdr); err == nil {
			io.Copy(f, src)
		}
		src.Close()
	}
	return nil
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func extFor(mime string) string {
	switch {
	case strings.Contains(mime, "jpeg"):
		return ".jpg"
	case strings.Contains(mime, "png"):
		return ".png"
	case strings.Contains(mime, "webp"):
		return ".webp"
	case strings.Contains(mime, "gif"):
		return ".gif"
	case strings.Contains(mime, "mp4"):
		return ".mp4"
	case strings.Contains(mime, "webm"):
		return ".webm"
	case strings.Contains(mime, "ogg"):
		return ".ogg"
	case strings.Contains(mime, "mpeg"):
		return ".mp3"
	}
	return ""
}

func safeFileName(s string) string {
	s = strings.Map(func(r rune) rune {
		if strings.ContainsRune(`/\:*?"<>|`, r) || r < 32 {
			return '_'
		}
		return r
	}, s)
	return trimLen(strings.TrimSpace(s), 80)
}

func (s *Server) chatTitleFor(chatID, viewer int64) string {
	var typ, title string
	s.db.QueryRow(`SELECT type, title FROM chats WHERE id=?`, chatID).Scan(&typ, &title)
	if typ == "direct" {
		if p, err := s.directPeer(chatID, viewer); err == nil {
			return p.DisplayName
		}
	}
	if title == "" {
		title = "Chat"
	}
	return title
}

func writeExportHTML(w io.Writer, title string, list []exportMsg, withMedia bool) {
	esc := html.EscapeString
	fmt.Fprintf(w, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>%s</title>
<style>body{font:15px/1.5 system-ui,-apple-system,"Vazirmatn",sans-serif;max-width:760px;margin:0 auto;padding:24px 16px;background:#f4f4f6;color:#111}
h1{font-size:22px}.m{background:#fff;border-radius:14px;padding:10px 14px;margin:8px 0}.h{display:flex;gap:8px;font-size:13px;color:#666}
.h b{color:#0a64d6}.t{white-space:pre-wrap;word-wrap:break-word;margin-top:2px}.r{font-size:12.5px;color:#888;border-inline-start:3px solid #ccd;padding-inline-start:8px;margin:4px 0}
img,video{max-width:100%%;border-radius:10px;margin-top:6px}footer{color:#888;font-size:12px;margin-top:24px}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}.m{background:#1c1c1f}.h{color:#999}}</style></head><body dir="auto"><h1>%s</h1>`, esc(title), esc(title))
	for _, e := range list {
		fmt.Fprintf(w, `<div class="m" id="m%d"><div class="h"><b>%s</b><span>%s</span></div>`, e.ID, esc(e.From), esc(strings.Replace(e.Date, "T", " ", 1)))
		if e.FwdFrom != "" {
			fmt.Fprintf(w, `<div class="r">↪ %s</div>`, esc(e.FwdFrom))
		}
		if e.ReplyTo > 0 {
			fmt.Fprintf(w, `<div class="r"><a href="#m%d">↩︎</a></div>`, e.ReplyTo)
		}
		if e.File != "" {
			switch {
			case !withMedia:
				fmt.Fprintf(w, `<div class="r">📎 %s</div>`, esc(path.Base(e.File)))
			case e.Kind == "image":
				fmt.Fprintf(w, `<img src="%s" loading="lazy" alt="">`, esc(e.File))
			case e.Kind == "video" || e.Kind == "round":
				fmt.Fprintf(w, `<video src="%s" controls preload="none"></video>`, esc(e.File))
			case e.Kind == "voice" || e.Kind == "audio":
				fmt.Fprintf(w, `<audio src="%s" controls preload="none"></audio>`, esc(e.File))
			default:
				fmt.Fprintf(w, `<div><a href="%s">📎 %s</a></div>`, esc(e.File), esc(path.Base(e.File)))
			}
		}
		if e.Text != "" {
			fmt.Fprintf(w, `<div class="t">%s</div>`, esc(e.Text))
		}
		io.WriteString(w, `</div>`)
	}
	fmt.Fprintf(w, `<footer>NeoChat %s · %s</footer></body></html>`, esc(version), esc(copyright))
}

// ---------------------------------------------------------------------------- Telegram import

type tgExport struct {
	Name     string            `json:"name"`
	Type     string            `json:"type"`
	Messages []tgExportMessage `json:"messages"`
	Chats    json.RawMessage   `json:"chats"`
}

type tgExportMessage struct {
	ID        int64           `json:"id"`
	Type      string          `json:"type"`
	Date      string          `json:"date"`
	DateUnix  string          `json:"date_unixtime"`
	From      *string         `json:"from"`
	Text      json.RawMessage `json:"text"`
	Photo     string          `json:"photo"`
	File      string          `json:"file"`
	FileName  string          `json:"file_name"`
	MediaType string          `json:"media_type"`
	MimeType  string          `json:"mime_type"`
	ReplyTo   int64           `json:"reply_to_message_id"`
	Forwarded string          `json:"forwarded_from"`
}

// tgText flattens Telegram's text (a string, or a list of strings and {type, text} parts).
func tgText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var parts []json.RawMessage
	if json.Unmarshal(raw, &parts) != nil {
		return ""
	}
	var b strings.Builder
	for _, p := range parts {
		var t string
		if json.Unmarshal(p, &t) == nil {
			b.WriteString(t)
			continue
		}
		var o struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(p, &o) == nil {
			b.WriteString(o.Text)
		}
	}
	return b.String()
}

// handleTelegramImport takes a zipped Telegram Desktop export of one chat and adds its history
// to a group or channel I run (or to a new group made for it). Each message keeps its time and
// shows its original author; photos, videos, voice messages and files come along.
func (s *Server) handleTelegramImport(w http.ResponseWriter, r *http.Request, u *User) error {
	if !s.limiter.allow("tgimport:"+itoa(u.ID), 5, time.Hour) {
		return errf(429, "rate_limited", "too many imports, try again later")
	}
	mr, err := r.MultipartReader()
	if err != nil {
		return errf(400, "bad_request", "send the export as a ZIP file")
	}
	var chatID int64
	var tmp string
	defer func() {
		if tmp != "" {
			os.Remove(tmp)
		}
	}()
	limit := max(s.limitFor("file"), 512<<20)
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return errf(400, "bad_request", "upload failed")
		}
		switch part.FormName() {
		case "chatId":
			b, _ := io.ReadAll(io.LimitReader(part, 32))
			chatID, _ = strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
		case "file":
			f, err := os.CreateTemp(s.opts.DataDir, "tgimport-*.zip")
			if err != nil {
				return err
			}
			tmp = f.Name()
			n, err := io.Copy(f, io.LimitReader(part, limit+1))
			f.Close()
			if err != nil {
				return errf(400, "bad_request", "upload failed")
			}
			if n > limit {
				return errf(413, "too_large", fmt.Sprintf("the export may be at most %d MB", limit>>20))
			}
		}
	}
	if tmp == "" {
		return errf(400, "bad_request", "send the export as a ZIP file")
	}
	zr, err := zip.OpenReader(tmp)
	if err != nil {
		return errf(400, "bad_request", "this is not a ZIP file")
	}
	defer zr.Close()
	var result *zip.File
	files := map[string]*zip.File{}
	for _, f := range zr.File {
		name := strings.ReplaceAll(f.Name, "\\", "/")
		files[name] = f
		if path.Base(name) == "result.json" && (result == nil || len(name) < len(result.Name)) {
			result = f
		}
	}
	if result == nil {
		return errf(400, "bad_request", "result.json was not found: in Telegram Desktop choose Export chat history, format JSON, then zip the folder")
	}
	base := path.Dir(strings.ReplaceAll(result.Name, "\\", "/"))
	rc, err := result.Open()
	if err != nil {
		return err
	}
	var ex tgExport
	err = json.NewDecoder(io.LimitReader(rc, 512<<20)).Decode(&ex)
	rc.Close()
	if err != nil {
		return errf(400, "bad_request", "result.json could not be read; export in JSON format")
	}
	if len(ex.Chats) > 0 && ex.Messages == nil {
		return errf(400, "bad_request", "this is a whole-account export; export a single chat instead")
	}
	// Where the history goes.
	if chatID > 0 {
		typ, role, err := s.member(chatID, u.ID)
		if err != nil {
			return err
		}
		if typ != "direct" && !isAdminRole(role) {
			return errf(403, "forbidden", "only admins can import into this chat")
		}
	} else {
		title := trimLen(strings.TrimSpace(ex.Name), 100)
		if title == "" {
			title = "Telegram"
		}
		res, err := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at, last_msg_at) VALUES('group',?,?,?,?)`, title, u.ID, nowMs(), nowMs())
		if err != nil {
			return err
		}
		chatID, _ = res.LastInsertId()
		s.db.Exec(`INSERT INTO chat_members(chat_id, user_id, role, joined_at) VALUES(?,?,'owner',?)`, chatID, u.ID, nowMs())
	}
	idMap := map[int64]int64{}
	imported, withFiles, skipped := 0, 0, 0
	maxLen := s.cfg().MaxMessageLen
	for _, m := range ex.Messages {
		if m.Type != "message" {
			continue
		}
		ts := int64(0)
		if v, err := strconv.ParseInt(m.DateUnix, 10, 64); err == nil {
			ts = v * 1000
		} else if t, err := time.ParseInLocation("2006-01-02T15:04:05", m.Date, time.Local); err == nil {
			ts = t.UnixMilli()
		}
		if ts == 0 {
			continue
		}
		text := trimLen(tgText(m.Text), maxLen)
		kind := "text"
		mediaID := ""
		rel := m.Photo
		if rel == "" {
			rel = m.File
		}
		if rel != "" && !strings.HasPrefix(rel, "(") {
			if zf := files[path.Join(base, rel)]; zf != nil {
				requested := ""
				if m.MediaType == "voice_message" {
					requested = "voice"
				}
				if src, err := zf.Open(); err == nil {
					name := m.FileName
					if name == "" {
						name = path.Base(rel)
					}
					md, err := s.storeFile(src, name, m.MimeType, u.ID, requested, int64(zf.UncompressedSize64))
					src.Close()
					if err == nil {
						mediaID, kind = md.ID, md.Kind
						if m.MediaType == "video_message" && kind == "video" {
							kind = "round"
						}
						withFiles++
					} else {
						skipped++
					}
				}
			} else {
				skipped++
			}
		}
		if text == "" && mediaID == "" {
			continue
		}
		from := ""
		if m.From != nil {
			from = trimLen(*m.From, 64)
		}
		if m.Forwarded != "" {
			from = trimLen(m.Forwarded, 64)
		}
		res, err := s.db.Exec(`INSERT INTO messages(chat_id, sender_id, kind, text, media_id, reply_to, created_at, fwd_name) VALUES(?,?,?,?,?,?,?,?)`,
			chatID, u.ID, kind, text, mediaID, idMap[m.ReplyTo], ts, from)
		if err != nil {
			continue
		}
		id, _ := res.LastInsertId()
		idMap[m.ID] = id
		imported++
	}
	var lastID, lastAt int64
	s.db.QueryRow(`SELECT id, created_at FROM messages WHERE chat_id=? ORDER BY created_at DESC, id DESC LIMIT 1`, chatID).Scan(&lastID, &lastAt)
	s.db.Exec(`UPDATE chats SET last_msg_id=?, last_msg_at=? WHERE id=?`, lastID, max(lastAt, nowMs()), chatID)
	s.db.Exec(`UPDATE chat_members SET last_read_id=? WHERE chat_id=? AND user_id=?`, lastID, chatID, u.ID)
	s.systemMessage(chatID, u.ID, fmt.Sprintf("imported:%d", imported))
	ids, _ := s.memberIDs(chatID)
	s.hub.sendToMany(ids, "chat_update", map[string]int64{"chatId": chatID})
	writeJSON(w, 200, map[string]any{"chatId": chatID, "messages": imported, "files": withFiles, "skipped": skipped})
	return nil
}
