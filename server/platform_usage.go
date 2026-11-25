package main

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strconv"
	"time"
)

// Platform extras: a brand's logo set from the owner's panel, a cap on simultaneous calls per
// brand, and monthly usage for billing.

// callLimitReached reports whether a brand already has as many calls running as its plan allows.
func (s *Server) callLimitReached() bool {
	t := s.tenantInfo()
	if t == nil || t.MaxCalls <= 0 {
		return false
	}
	return s.calls.activeCount()+s.gcalls.activeCount() >= t.MaxCalls
}

// handlePlatformLogo stores an uploaded picture in the brand's own media and makes it its logo.
// GET returns the brand's current logo, so the owner's panel can show it.
func (s *Server) handlePlatformLogo(w http.ResponseWriter, r *http.Request, u *User) error {
	t, err := s.platform.get(r.PathValue("slug"))
	if err != nil {
		return err
	}
	ts := t.srv
	if r.Method == http.MethodGet {
		id := ts.cfg().LogoMedia
		m, err := ts.mediaByID(id)
		if err != nil {
			return errNotFound
		}
		f, err := os.Open(ts.mediaPath(m.ID))
		if err != nil {
			return errNotFound
		}
		defer f.Close()
		w.Header().Set("Content-Type", m.Mime)
		w.Header().Set("Cache-Control", "private, max-age=300")
		http.ServeContent(w, r, "", time.UnixMilli(0), f)
		return nil
	}
	r.Body = http.MaxBytesReader(w, r.Body, 6<<20)
	mr, err := r.MultipartReader()
	if err != nil {
		return errf(400, "bad_request", "expected a picture")
	}
	for {
		part, err := mr.NextPart()
		if err != nil {
			return errf(400, "bad_request", "no picture in the upload (at most 5 MB)")
		}
		if part.FormName() != "file" {
			continue
		}
		var owner int64
		ts.db.QueryRow(`SELECT COALESCE(MIN(id),0) FROM users WHERE is_admin=1`).Scan(&owner)
		m, err := ts.storeFile(part, part.FileName(), part.Header.Get("Content-Type"), owner, "avatar", 0)
		if err != nil {
			return err
		}
		st := ts.cfg()
		st.LogoMedia = m.ID
		if err := ts.saveSettings(st); err != nil {
			return err
		}
		ts.local().icons.Lock()
		ts.local().icons.m = map[string][]byte{}
		ts.local().icons.Unlock()
		ts.hub.broadcast("config", ts.publicConfig())
		s.audit(u.ID, "tenant_logo", t.info.Slug, nil)
		writeJSON(w, 200, s.platform.tenantJSON(t))
		return nil
	}
}

type usageMonth struct {
	Month       string `json:"month"` // 2026-11
	NewUsers    int64  `json:"newUsers"`
	ActiveUsers int64  `json:"activeUsers"` // people who sent at least one message
	Messages    int64  `json:"messages"`
	UploadBytes int64  `json:"uploadBytes"`
	Calls       int64  `json:"calls"`
	CallMinutes int64  `json:"callMinutes"`
}

func monthStart(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, t.Location())
}

// usage counts one brand's activity per calendar month, newest first.
func (s *Server) usage(months int, now time.Time) []usageMonth {
	out := make([]usageMonth, 0, months)
	start := monthStart(now)
	for i := 0; i < months; i++ {
		from := start.AddDate(0, -i, 0)
		to := from.AddDate(0, 1, 0)
		a, b := from.UnixMilli(), to.UnixMilli()
		m := usageMonth{Month: from.Format("2006-01")}
		s.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_bot=0 AND password_hash<>'!' AND created_at>=? AND created_at<?`, a, b).Scan(&m.NewUsers)
		s.db.QueryRow(`SELECT COUNT(*), COUNT(DISTINCT sender_id) FROM messages WHERE created_at>=? AND created_at<?`, a, b).Scan(&m.Messages, &m.ActiveUsers)
		s.db.QueryRow(`SELECT COALESCE(SUM(size),0) FROM media WHERE created_at>=? AND created_at<?`, a, b).Scan(&m.UploadBytes)
		var ms int64
		s.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(CASE WHEN answered_at>0 AND ended_at>answered_at THEN ended_at-answered_at ELSE 0 END),0) FROM calls WHERE started_at>=? AND started_at<?`, a, b).Scan(&m.Calls, &ms)
		m.CallMinutes = (ms + 59_999) / 60_000
		out = append(out, m)
	}
	return out
}

func (s *Server) handlePlatformUsage(w http.ResponseWriter, r *http.Request, u *User) error {
	t, err := s.platform.get(r.PathValue("slug"))
	if err != nil {
		return err
	}
	months, _ := strconv.Atoi(r.URL.Query().Get("months"))
	months = min(max(months, 1), 24)
	if r.URL.Query().Get("months") == "" {
		months = 6
	}
	writeJSON(w, 200, map[string]any{"slug": t.info.Slug, "months": t.srv.usage(months, time.Now()), "storageBytes": t.srv.tenantStorageUsed()})
	return nil
}

// handlePlatformUsageCSV gives one month of every brand as a spreadsheet, for invoicing.
func (s *Server) handlePlatformUsageCSV(w http.ResponseWriter, r *http.Request, u *User) error {
	month := r.URL.Query().Get("month")
	at := time.Now()
	if month != "" {
		p, err := time.ParseInLocation("2006-01", month, time.Local)
		if err != nil {
			return errf(400, "bad_request", "month must look like 2026-11")
		}
		at = p
	}
	at = monthStart(at)
	// usage counts back from the month containing "now", so ask for exactly that one month.
	p := s.platform
	p.mu.RLock()
	list := make([]*tenantRT, 0, len(p.tenants))
	for _, t := range p.tenants {
		list = append(list, t)
	}
	p.mu.RUnlock()
	sort.Slice(list, func(i, j int) bool { return list[i].info.Slug < list[j].info.Slug })
	var buf bytes.Buffer
	buf.WriteString("\xEF\xBB\xBF") // Excel opens UTF-8 (Persian names) correctly with a BOM
	cw := csv.NewWriter(&buf)
	cw.Write([]string{"month", "slug", "name", "status", "accounts", "new_accounts", "active_people", "messages", "upload_mb", "storage_mb", "calls", "call_minutes", "max_accounts", "max_storage_mb", "max_calls"})
	for _, t := range list {
		info := *t.srv.tenantInfo()
		m := t.srv.usage(1, at)[0]
		var users int64
		t.srv.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_bot=0 AND password_hash<>'!'`).Scan(&users)
		cw.Write([]string{m.Month, info.Slug, info.Name, info.Status, itoa(users), itoa(m.NewUsers), itoa(m.ActiveUsers), itoa(m.Messages),
			fmt.Sprintf("%.1f", float64(m.UploadBytes)/(1<<20)), fmt.Sprintf("%.1f", float64(t.srv.tenantStorageUsed())/(1<<20)),
			itoa(m.Calls), itoa(m.CallMinutes), strconv.Itoa(info.MaxUsers), strconv.Itoa(info.MaxStorageMB), strconv.Itoa(info.MaxCalls)})
	}
	cw.Flush()
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="neochat-brands-`+at.Format("2006-01")+`.csv"`)
	w.Write(buf.Bytes())
	return nil
}
