package main

import (
	"context"
	"encoding/json"
	"errors"
	"html"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// Link previews: the first link of a message gets a card (site, title, description, picture),
// fetched by the server after the message is sent and kept, so every reader sees it without
// contacting the site. In "public" mode only addresses on the internet are fetched; "all" also
// allows the internal sites of an isolated network; "off" turns previews off.

type LinkPreview struct {
	URL         string `json:"url"`
	Site        string `json:"site,omitempty"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	Image       string `json:"image,omitempty"` // a media id on this server
	ImageW      int    `json:"imageW,omitempty"`
	ImageH      int    `json:"imageH,omitempty"`
}

var (
	metaTagRe  = regexp.MustCompile(`(?is)<meta\s[^>]*>`)
	attrRe     = regexp.MustCompile(`(?is)([a-z][a-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	titleTagRe = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	previewSem = make(chan struct{}, 4) // at most four sites fetched at a time
)

// previewClient refuses, at connection time, addresses that are not on the internet (unless the
// admin allowed internal sites), so a message cannot make the server probe its own network.
func previewClient(allowInternal bool) *http.Client {
	dialer := &net.Dialer{
		Timeout: 4 * time.Second,
		Control: func(network, address string, _ syscall.RawConn) error {
			if allowInternal {
				return nil
			}
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return err
			}
			ip := net.ParseIP(host)
			if ip == nil || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
				ip.IsUnspecified() || ip.IsMulticast() || ip.IsInterfaceLocalMulticast() {
				return errors.New("address not allowed for previews")
			}
			return nil
		},
	}
	return &http.Client{
		Timeout: 6 * time.Second,
		Transport: &http.Transport{
			DialContext:           dialer.DialContext,
			TLSHandshakeTimeout:   4 * time.Second,
			ResponseHeaderTimeout: 5 * time.Second,
			MaxIdleConns:          4,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 4 {
				return errors.New("too many redirects")
			}
			return nil
		},
	}
}

func (s *Server) attachPreview(m *Message) {
	mode := s.cfg().LinkPreviews
	if mode == "off" {
		return
	}
	link := linkRe.FindString(m.Text)
	if link == "" {
		return
	}
	p := s.linkPreview(link, mode == "all")
	if p == nil {
		return
	}
	data, _ := json.Marshal(p)
	res, err := s.db.Exec(`UPDATE messages SET preview=? WHERE id=? AND preview=''`, string(data), m.ID)
	if err != nil {
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return
	}
	if fresh, err := s.messageByID(m.ID); err == nil {
		s.broadcastEdit(fresh)
	}
}

// linkPreview returns the card for a link from the cache, fetching it when it is new or older
// than a week. nil when the page has nothing to show.
func (s *Server) linkPreview(link string, allowInternal bool) *LinkPreview {
	var data string
	var at int64
	if s.db.QueryRow(`SELECT data, fetched_at FROM link_previews WHERE url=?`, link).Scan(&data, &at) == nil &&
		nowMs()-at < 7*dayMs {
		var p LinkPreview
		if json.Unmarshal([]byte(data), &p) == nil && (p.Title != "" || p.Description != "") {
			return &p
		}
		return nil
	}
	previewSem <- struct{}{}
	p := s.fetchPreview(link, allowInternal)
	<-previewSem
	stored := "{}"
	if p != nil {
		b, _ := json.Marshal(p)
		stored = string(b)
	}
	s.db.Exec(`INSERT INTO link_previews(url, data, fetched_at) VALUES(?,?,?)
ON CONFLICT(url) DO UPDATE SET data=excluded.data, fetched_at=excluded.fetched_at`, link, stored, nowMs())
	return p
}

func (s *Server) fetchPreview(link string, allowInternal bool) *LinkPreview {
	page, err := url.Parse(link)
	if err != nil || (page.Scheme != "http" && page.Scheme != "https") {
		return nil
	}
	client := previewClient(allowInternal)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", link, nil)
	req.Header.Set("User-Agent", "NeoChat-LinkPreview/1.0 (+https://github.com/neoauroraproject/neochat)")
	req.Header.Set("Accept", "text/html")
	res, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	ct, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if res.StatusCode != 200 || (ct != "text/html" && ct != "application/xhtml+xml") {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(res.Body, 512<<10))
	doc := string(body)
	if i := strings.Index(strings.ToLower(doc), "</head>"); i > 0 {
		doc = doc[:i]
	}
	meta := map[string]string{}
	for _, tag := range metaTagRe.FindAllString(doc, 200) {
		attrs := map[string]string{}
		for _, a := range attrRe.FindAllStringSubmatch(tag, -1) {
			attrs[strings.ToLower(a[1])] = a[2] + a[3]
		}
		key := strings.ToLower(attrs["property"])
		if key == "" {
			key = strings.ToLower(attrs["name"])
		}
		if key != "" && meta[key] == "" {
			meta[key] = strings.TrimSpace(html.UnescapeString(attrs["content"]))
		}
	}
	first := func(keys ...string) string {
		for _, k := range keys {
			if v := meta[k]; v != "" {
				return v
			}
		}
		return ""
	}
	p := &LinkPreview{URL: link}
	p.Title = trimLen(first("og:title", "twitter:title"), 200)
	if p.Title == "" {
		if t := titleTagRe.FindStringSubmatch(doc); t != nil {
			p.Title = trimLen(html.UnescapeString(strings.Join(strings.Fields(t[1]), " ")), 200)
		}
	}
	p.Description = trimLen(first("og:description", "twitter:description", "description"), 300)
	p.Site = trimLen(first("og:site_name"), 80)
	if p.Site == "" {
		p.Site = strings.TrimPrefix(res.Request.URL.Hostname(), "www.")
	}
	if p.Title == "" && p.Description == "" {
		return nil
	}
	if img := first("og:image", "og:image:url", "twitter:image"); img != "" {
		if u, err := res.Request.URL.Parse(img); err == nil {
			p.Image, p.ImageW, p.ImageH = s.savePreviewImage(client, u.String())
		}
	}
	return p
}

// savePreviewImage keeps the page's picture on this server (at most 2 MB) and returns its media id.
func (s *Server) savePreviewImage(client *http.Client, link string) (string, int, int) {
	res, err := client.Get(link)
	if err != nil {
		return "", 0, 0
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", 0, 0
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 2<<20+1))
	if err != nil || len(body) > 2<<20 || len(body) == 0 {
		return "", 0, 0
	}
	mimeType := http.DetectContentType(body)
	if !imageMimes[mimeType] {
		return "", 0, 0
	}
	id := randomHex(16)
	dir := filepath.Join(s.mediaDir, id[:2])
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", 0, 0
	}
	path := filepath.Join(dir, id)
	if err := os.WriteFile(path, body, 0o640); err != nil {
		return "", 0, 0
	}
	w, h, thumb := s.makeThumb(path)
	if _, err := s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, width, height, has_thumb, created_at, keep) VALUES(?,0,'image',?,?,?,?,?,?,?,1)`,
		id, mimeType, "preview", len(body), w, h, boolInt(thumb), nowMs()); err != nil {
		os.Remove(path)
		log.Printf("preview image: %v", err)
		return "", 0, 0
	}
	return id, w, h
}
