package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Full backups and moving to a new server (2.9).
//
// A backup is a .tar.gz with manifest.json first, then a consistent copy of the database
// (VACUUM INTO), the certificates (tls/: uploaded, self-signed, the Let's Encrypt cache and the
// extra domains) and, unless left out, every media file. The map tile cache is not included.
//
// Restoring is two steps so it can never leave a half-written data directory: the archive is
// unpacked and checked in <data>/.restore/, and only the next start swaps it in, moving the
// current data to <data>/.before-restore-<time>/ first.

const backupFormat = "neochat-backup"

type backupManifest struct {
	Format        string `json:"format"`
	FormatVersion int    `json:"formatVersion"`
	Version       string `json:"version"`
	Schema        int    `json:"schema"`
	CreatedAt     int64  `json:"createdAt"`
	Host          string `json:"host,omitempty"`
	Media         bool   `json:"media"`
	Users         int64  `json:"users"`
	Messages      int64  `json:"messages"`
	MediaFiles    int64  `json:"mediaFiles"`
	MediaBytes    int64  `json:"mediaBytes"`
	Tenants       int    `json:"tenants,omitempty"`
}

// restoreTop lists what an archive may contain; anything else in it is ignored.
var restoreTop = map[string]bool{"manifest.json": true, "neochat.db": true, "server.json": true, "tls": true, "media": true, "tenants": true}

func tarFile(tw *tar.Writer, name, src string) error {
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: int64(fi.Mode().Perm()), Size: fi.Size(), ModTime: fi.ModTime(), Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	_, err = io.CopyN(tw, f, fi.Size())
	return err
}

func tarBytes(tw *tar.Writer, name string, b []byte) error {
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(b)), ModTime: time.Now(), Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	_, err := tw.Write(b)
	return err
}

// tarDir adds a folder; files that vanish while it is read (media deleted meanwhile) are skipped.
func tarDir(tw *tar.Writer, root, prefix string) error {
	return filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		rel, _ := filepath.Rel(root, p)
		name := path.Join(prefix, filepath.ToSlash(rel))
		if d.IsDir() {
			if rel == "." {
				name = prefix
			}
			return tw.WriteHeader(&tar.Header{Name: name + "/", Mode: 0o700, Typeflag: tar.TypeDir, ModTime: time.Now()})
		}
		if !d.Type().IsRegular() {
			return nil
		}
		if err := tarFile(tw, name, p); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return nil
	})
}

func dirStats(root string) (files, bytes int64) {
	filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if fi, err := d.Info(); err == nil {
				files++
				bytes += fi.Size()
			}
		}
		return nil
	})
	return
}

// writeBackup streams a full backup to w. extra goes in as server.json (how the source ran).
func writeBackup(db *sql.DB, dataDir string, w io.Writer, withMedia bool, host string, extra any) (*backupManifest, error) {
	tmp := filepath.Join(dataDir, fmt.Sprintf(".backup-%d.db", time.Now().UnixNano()))
	defer os.Remove(tmp)
	if _, err := db.Exec(`VACUUM INTO ?`, tmp); err != nil {
		return nil, fmt.Errorf("database snapshot: %w", err)
	}
	m := &backupManifest{Format: backupFormat, FormatVersion: 1, Version: version, Schema: len(migrations), CreatedAt: nowMs(), Host: host, Media: withMedia}
	db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&m.Users)
	db.QueryRow(`SELECT COUNT(*) FROM messages`).Scan(&m.Messages)
	mediaDir := filepath.Join(dataDir, "media")
	m.MediaFiles, m.MediaBytes = dirStats(mediaDir)

	gz, _ := gzip.NewWriterLevel(w, gzip.BestSpeed) // media is mostly compressed already
	tw := tar.NewWriter(gz)
	raw, _ := json.MarshalIndent(m, "", "  ")
	if err := tarBytes(tw, "manifest.json", raw); err != nil {
		return nil, err
	}
	if err := tarFile(tw, "neochat.db", tmp); err != nil {
		return nil, err
	}
	if extra != nil {
		b, _ := json.MarshalIndent(extra, "", "  ")
		tarBytes(tw, "server.json", b)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "tls")); err == nil {
		if err := tarDir(tw, filepath.Join(dataDir, "tls"), "tls"); err != nil {
			return nil, err
		}
	}
	if withMedia {
		if err := tarDir(tw, mediaDir, "media"); err != nil {
			return nil, err
		}
	}
	// The platform's brands come along: each one's database (a consistent copy) and media.
	n, err := tarTenants(tw, dataDir, withMedia)
	if err != nil {
		return nil, err
	}
	if n > 0 {
		m.Tenants = n
		// The manifest went first; a second copy at the end records the brand count for tools.
		raw, _ := json.MarshalIndent(m, "", "  ")
		tarBytes(tw, "tenants/manifest.json", raw)
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	return m, gz.Close()
}

func tarTenants(tw *tar.Writer, dataDir string, withMedia bool) (int, error) {
	root := filepath.Join(dataDir, "tenants")
	ents, err := os.ReadDir(root)
	if err != nil {
		return 0, nil
	}
	n := 0
	for _, e := range ents {
		dir := filepath.Join(root, e.Name())
		if !e.IsDir() || !slugRe.MatchString(e.Name()) {
			continue
		}
		if _, err := os.Stat(filepath.Join(dir, "neochat.db")); err != nil {
			continue
		}
		db, err := openDB(dir)
		if err != nil {
			return n, fmt.Errorf("tenant %s: %w", e.Name(), err)
		}
		tmp := filepath.Join(dataDir, fmt.Sprintf(".backup-%s-%d.db", e.Name(), time.Now().UnixNano()))
		_, err = db.Exec(`VACUUM INTO ?`, tmp)
		db.Close()
		if err != nil {
			os.Remove(tmp)
			return n, fmt.Errorf("tenant %s snapshot: %w", e.Name(), err)
		}
		err = tarFile(tw, "tenants/"+e.Name()+"/neochat.db", tmp)
		os.Remove(tmp)
		if err != nil {
			return n, err
		}
		if withMedia {
			if err := tarDir(tw, filepath.Join(dir, "media"), "tenants/"+e.Name()+"/media"); err != nil {
				return n, err
			}
		}
		n++
	}
	return n, nil
}

func (s *Server) serverInfo() map[string]any {
	return map[string]any{"addr": s.opts.Addr, "httpRedirect": s.opts.HTTPPort, "hosts": s.opts.Hosts, "publicIP": s.opts.PublicIP, "relayPorts": s.opts.RelayPorts}
}

// stageRestore unpacks and checks an archive into <data>/.restore and marks it ready.
func stageRestore(dataDir string, r io.Reader) (*backupManifest, error) {
	dir := filepath.Join(dataDir, ".restore")
	os.RemoveAll(dir)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	fail := func(err error) (*backupManifest, error) {
		os.RemoveAll(dir)
		return nil, err
	}
	gz, err := gzip.NewReader(r)
	if err != nil {
		return fail(errf(400, "bad_backup", "this is not a NeoChat backup (.tar.gz)"))
	}
	tr := tar.NewReader(gz)
	var man *backupManifest
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fail(errf(400, "bad_backup", "the backup is damaged or incomplete: "+err.Error()))
		}
		name := path.Clean(strings.TrimPrefix(h.Name, "./"))
		if name == "." || strings.HasPrefix(name, "/") || strings.HasPrefix(name, "../") || name == ".." || strings.Contains(name, "\\") {
			continue
		}
		top, _, _ := strings.Cut(name, "/")
		if !restoreTop[top] {
			continue
		}
		dst := filepath.Join(dir, filepath.FromSlash(name))
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(dst, 0o750); err != nil {
				return fail(err)
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(dst), 0o750); err != nil {
				return fail(err)
			}
			mode := os.FileMode(0o640)
			if strings.HasPrefix(name, "tls/") {
				mode = 0o600
			}
			f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return fail(err)
			}
			_, err = io.Copy(f, tr)
			f.Close()
			if err != nil {
				return fail(errf(400, "bad_backup", "the backup is damaged or incomplete: "+err.Error()))
			}
			if name == "manifest.json" {
				b, _ := os.ReadFile(dst)
				man = &backupManifest{}
				if json.Unmarshal(b, man) != nil || man.Format != backupFormat {
					return fail(errf(400, "bad_backup", "this is not a NeoChat backup"))
				}
			}
		}
	}
	if man == nil {
		return fail(errf(400, "bad_backup", "manifest.json is missing; this is not a NeoChat backup"))
	}
	if man.Schema > len(migrations) {
		return fail(errf(400, "backup_newer", fmt.Sprintf("the backup was made by NeoChat %s, newer than this server (%s); update first: neochat update", man.Version, version)))
	}
	dbPath := filepath.Join(dir, "neochat.db")
	if _, err := os.Stat(dbPath); err != nil {
		return fail(errf(400, "bad_backup", "the backup has no database"))
	}
	if err := checkDB(dbPath); err != nil {
		return fail(errf(400, "bad_backup", "the database in the backup is damaged: "+err.Error()))
	}
	if err := os.WriteFile(filepath.Join(dir, "READY"), []byte(time.Now().Format(time.RFC3339)), 0o640); err != nil {
		return fail(err)
	}
	return man, nil
}

func checkDB(p string) error {
	db, err := sql.Open("sqlite", "file:"+url.PathEscape(filepath.ToSlash(p))+"?mode=ro")
	if err != nil {
		return err
	}
	defer db.Close()
	var res string
	if err := db.QueryRow(`PRAGMA quick_check`).Scan(&res); err != nil {
		return err
	}
	if res != "ok" {
		return errors.New(res)
	}
	return nil
}

// applyPendingRestore runs before the database is opened: a staged backup replaces the data.
func applyPendingRestore(dataDir string) error {
	dir := filepath.Join(dataDir, ".restore")
	if _, err := os.Stat(filepath.Join(dir, "READY")); err != nil {
		return nil
	}
	var man backupManifest
	if b, err := os.ReadFile(filepath.Join(dir, "manifest.json")); err == nil {
		json.Unmarshal(b, &man)
	}
	stamp := time.Now().Format("20060102-150405")
	aside := filepath.Join(dataDir, ".before-restore-"+stamp)
	if err := os.MkdirAll(aside, 0o750); err != nil {
		return err
	}
	move := []string{"neochat.db", "neochat.db-wal", "neochat.db-shm", "tls"}
	if man.Media {
		move = append(move, "media")
	}
	for _, n := range move {
		if _, err := os.Stat(filepath.Join(dataDir, n)); err == nil {
			if err := os.Rename(filepath.Join(dataDir, n), filepath.Join(aside, n)); err != nil {
				return fmt.Errorf("restore: move %s aside: %w", n, err)
			}
		}
	}
	for _, n := range []string{"neochat.db", "tls", "media"} {
		src := filepath.Join(dir, n)
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if n == "media" && !man.Media {
			continue
		}
		if err := os.Rename(src, filepath.Join(dataDir, n)); err != nil {
			return fmt.Errorf("restore: move %s in: %w", n, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "tenants")); err == nil {
		os.Remove(filepath.Join(dir, "tenants", "manifest.json"))
		old := filepath.Join(aside, "tenants")
		if _, err := os.Stat(filepath.Join(dataDir, "tenants")); err == nil {
			if err := os.Rename(filepath.Join(dataDir, "tenants"), old); err != nil {
				return fmt.Errorf("restore: move tenants aside: %w", err)
			}
		}
		if err := os.Rename(filepath.Join(dir, "tenants"), filepath.Join(dataDir, "tenants")); err != nil {
			return fmt.Errorf("restore: move tenants in: %w", err)
		}
		// A backup without media keeps each brand's files from before.
		if !man.Media {
			ents, _ := os.ReadDir(filepath.Join(dataDir, "tenants"))
			for _, e := range ents {
				from := filepath.Join(old, e.Name(), "media")
				to := filepath.Join(dataDir, "tenants", e.Name(), "media")
				if _, err := os.Stat(from); err == nil {
					os.RemoveAll(to)
					os.Rename(from, to)
				}
			}
		}
	}
	os.Rename(filepath.Join(dir, "manifest.json"), filepath.Join(dataDir, "last-restore.json"))
	os.RemoveAll(dir)
	// Keep only the newest copy of what was replaced.
	if old, err := filepath.Glob(filepath.Join(dataDir, ".before-restore-*")); err == nil {
		sort.Strings(old)
		for _, p := range old {
			if p != aside {
				os.RemoveAll(p)
			}
		}
	}
	log.Printf("restore: backup from %s (NeoChat %s, %d users, %d messages) is now live; the previous data is in %s",
		time.UnixMilli(man.CreatedAt).Format("2006-01-02 15:04"), man.Version, man.Users, man.Messages, aside)
	return nil
}

// ---------------------------------------------------------------------------- admin panel

type backupTicket struct {
	kind    string // full | file | tenant
	media   bool
	file    string
	tenant  string
	expires int64
}

func (s *Server) handleAdminBackupTicket(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Media   bool   `json:"media"`
		Migrate bool   `json:"migrate"`
		File    string `json:"file"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	t := backupTicket{kind: "full", media: req.Media, expires: nowMs() + 10*60_000}
	if req.Migrate {
		t.media = true
		t.expires = nowMs() + 6*3600_000
	}
	if req.File != "" {
		if filepath.Base(req.File) != req.File || !strings.HasSuffix(req.File, ".tar.gz") {
			return errNotFound
		}
		if _, err := os.Stat(filepath.Join(s.backupDir(), req.File)); err != nil {
			return errNotFound
		}
		t = backupTicket{kind: "file", file: req.File, expires: nowMs() + 10*60_000}
	}
	code := randomToken(24)
	s.local().backupTickets.Store(code, t)
	action := "backup_download"
	if req.Migrate {
		action = "migration_link"
	}
	s.audit(u.ID, action, "", nil)
	writeJSON(w, 200, map[string]any{"path": "/api/migrate/" + code, "expires": t.expires})
	return nil
}

// handleBackupDownload serves a ticket: a one-off download, or a migration link that a new server
// pulls with `neochat restore <url>` (valid for six hours).
func (s *Server) handleBackupDownload(w http.ResponseWriter, r *http.Request) error {
	v, ok := s.local().backupTickets.Load(r.PathValue("ticket"))
	if !ok || v.(backupTicket).expires < nowMs() {
		s.local().backupTickets.Delete(r.PathValue("ticket"))
		return errNotFound
	}
	t := v.(backupTicket)
	if !s.limiter.allow("backup-dl", 30, time.Hour) {
		return errf(429, "rate_limited", "too many downloads, try again later")
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Cache-Control", "no-store")
	if t.kind == "file" {
		f, err := os.Open(filepath.Join(s.backupDir(), t.file))
		if err != nil {
			return errNotFound
		}
		defer f.Close()
		w.Header().Set("Content-Disposition", `attachment; filename="`+t.file+`"`)
		http.ServeContent(w, r, t.file, time.Time{}, f)
		return nil
	}
	if t.kind == "tenant" && s.platform != nil {
		tr, err := s.platform.get(t.tenant)
		if err != nil {
			return err
		}
		name := fmt.Sprintf("neochat-%s-%s.tar.gz", t.tenant, time.Now().Format("20060102-1504"))
		w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
		if _, err := writeBackup(tr.srv.db, tr.srv.opts.DataDir, w, t.media, tr.info.Domains[0], nil); err != nil {
			log.Printf("backup %s: %v", t.tenant, err)
		}
		return nil
	}
	name := fmt.Sprintf("neochat-full-%s.tar.gz", time.Now().Format("20060102-1504"))
	if !t.media {
		name = fmt.Sprintf("neochat-data-%s.tar.gz", time.Now().Format("20060102-1504"))
	}
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	if _, err := writeBackup(s.db, s.opts.DataDir, w, t.media, requestHostname(r), s.serverInfo()); err != nil {
		log.Printf("backup: %v", err)
	}
	return nil
}

// supervised reports whether a service manager restarts NeoChat when it exits.
func supervised() bool {
	return os.Getenv("INVOCATION_ID") != "" || os.Getenv("NEOCHAT_SUPERVISED") == "1"
}

// handleAdminRestore takes an uploaded backup, stages it and restarts into it.
func (s *Server) handleAdminRestore(w http.ResponseWriter, r *http.Request, u *User) error {
	man, err := stageRestore(s.opts.DataDir, r.Body)
	if err != nil {
		return err
	}
	s.audit(u.ID, "restore_staged", man.Host, man)
	restart := supervised()
	writeJSON(w, 200, map[string]any{"manifest": man, "restarting": restart})
	if restart {
		go func() {
			time.Sleep(1500 * time.Millisecond)
			log.Printf("restore: restarting to apply the uploaded backup")
			s.requestRestart()
		}()
	}
	return nil
}

func (s *Server) handleAdminCancelRestore(w http.ResponseWriter, r *http.Request, u *User) error {
	os.RemoveAll(filepath.Join(s.opts.DataDir, ".restore"))
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// ---------------------------------------------------------------------------- automatic backups

type backupSettings struct {
	Auto bool `json:"auto"`
	Keep int  `json:"keep"`
	Hour int  `json:"hour"`
}

func (s *Server) backupDir() string { return filepath.Join(s.opts.DataDir, "backups") }

func (s *Server) backupCfg() backupSettings {
	cfg := backupSettings{Auto: false, Keep: 7, Hour: 4}
	var raw string
	if s.db.QueryRow(`SELECT value FROM settings WHERE key='backup'`).Scan(&raw) == nil {
		json.Unmarshal([]byte(raw), &cfg)
	}
	return cfg
}

func (s *Server) backupList() []map[string]any {
	list := []map[string]any{}
	ents, _ := os.ReadDir(s.backupDir())
	for _, e := range ents {
		if !strings.HasSuffix(e.Name(), ".tar.gz") {
			continue
		}
		if fi, err := e.Info(); err == nil {
			list = append(list, map[string]any{"name": e.Name(), "size": fi.Size(), "at": fi.ModTime().UnixMilli()})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i]["at"].(int64) > list[j]["at"].(int64) })
	return list
}

func (s *Server) handleAdminBackups(w http.ResponseWriter, r *http.Request, u *User) error {
	switch r.Method {
	case http.MethodPut:
		var req backupSettings
		if err := readJSON(r, &req); err != nil {
			return err
		}
		req.Keep = min(max(req.Keep, 1), 60)
		req.Hour = min(max(req.Hour, 0), 23)
		raw, _ := json.Marshal(req)
		if _, err := s.db.Exec(`INSERT INTO settings(key,value) VALUES('backup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, string(raw)); err != nil {
			return err
		}
	case http.MethodPost:
		if _, err := s.makeAutoBackup("manual"); err != nil {
			return err
		}
	}
	pending := false
	if _, err := os.Stat(filepath.Join(s.opts.DataDir, ".restore", "READY")); err == nil {
		pending = true
	}
	var last *backupManifest
	if b, err := os.ReadFile(filepath.Join(s.opts.DataDir, "last-restore.json")); err == nil {
		last = &backupManifest{}
		json.Unmarshal(b, last)
	}
	writeJSON(w, 200, map[string]any{"settings": s.backupCfg(), "backups": s.backupList(), "dir": s.backupDir(),
		"restorePending": pending, "lastRestore": last, "supervised": supervised()})
	return nil
}

func (s *Server) handleAdminDeleteBackup(w http.ResponseWriter, r *http.Request, u *User) error {
	name := r.PathValue("name")
	if filepath.Base(name) != name || !strings.HasSuffix(name, ".tar.gz") {
		return errNotFound
	}
	if err := os.Remove(filepath.Join(s.backupDir(), name)); err != nil {
		return errNotFound
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// makeAutoBackup writes a backup without media (database + certificates) into <data>/backups.
func (s *Server) makeAutoBackup(tag string) (string, error) {
	if err := os.MkdirAll(s.backupDir(), 0o750); err != nil {
		return "", err
	}
	name := fmt.Sprintf("neochat-%s-%s.tar.gz", tag, time.Now().Format("20060102-1504"))
	p := filepath.Join(s.backupDir(), name)
	f, err := os.Create(p + ".part")
	if err != nil {
		return "", err
	}
	_, err = writeBackup(s.db, s.opts.DataDir, f, false, "", s.serverInfo())
	f.Close()
	if err != nil {
		os.Remove(p + ".part")
		return "", err
	}
	if err := os.Rename(p+".part", p); err != nil {
		return "", err
	}
	keep := s.backupCfg().Keep
	if list := s.backupList(); len(list) > keep {
		for _, b := range list[keep:] {
			os.Remove(filepath.Join(s.backupDir(), b["name"].(string)))
		}
	}
	return name, nil
}

func (s *Server) runAutoBackups() {
	for {
		now := time.Now()
		cfg := s.backupCfg()
		next := time.Date(now.Year(), now.Month(), now.Day(), cfg.Hour, 30, 0, 0, now.Location())
		if !next.After(now) {
			next = next.Add(24 * time.Hour)
		}
		time.Sleep(time.Until(next))
		if s.backupCfg().Auto {
			if name, err := s.makeAutoBackup("auto"); err != nil {
				log.Printf("backup: automatic backup failed: %v", err)
			} else {
				log.Printf("backup: wrote %s", name)
			}
		}
	}
}

// ---------------------------------------------------------------------------- command line

// runBackupCommand:  neochat backup [-data DIR] [-out FILE|-] [-no-media]
func runBackupCommand(o Options, out string, noMedia bool) {
	db, err := openDB(o.DataDir)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	var w io.Writer = os.Stdout
	name := out
	if name == "" {
		name = fmt.Sprintf("neochat-full-%s.tar.gz", time.Now().Format("20060102-1504"))
	}
	if name != "-" {
		f, err := os.Create(name + ".part")
		if err != nil {
			log.Fatal(err)
		}
		defer f.Close()
		w = f
	}
	m, err := writeBackup(db, o.DataDir, w, !noMedia, "", map[string]any{"addr": o.Addr, "httpRedirect": o.HTTPPort, "hosts": o.Hosts})
	if err != nil {
		os.Remove(name + ".part")
		log.Fatal(err)
	}
	if name != "-" {
		w.(*os.File).Close()
		if err := os.Rename(name+".part", name); err != nil {
			log.Fatal(err)
		}
		fmt.Fprintf(os.Stderr, "wrote %s (%d users, %d messages, %d media files)\n", name, m.Users, m.Messages, m.MediaFiles)
	}
}

// runRestoreCommand:  neochat restore [-data DIR] [-insecure] <file | https://old-server/api/migrate/... | ->
// The backup is staged; it replaces the data when NeoChat starts next.
func runRestoreCommand(o Options, args []string, insecure bool) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "usage: neochat restore [-insecure] <backup.tar.gz | migration link | ->")
		os.Exit(2)
	}
	if err := os.MkdirAll(o.DataDir, 0o750); err != nil {
		log.Fatal(err)
	}
	src := args[0]
	var r io.Reader
	switch {
	case src == "-":
		r = os.Stdin
	case strings.HasPrefix(src, "https://") || strings.HasPrefix(src, "http://"):
		c := &http.Client{Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: &tls.Config{InsecureSkipVerify: insecure}}}
		res, err := c.Get(src)
		if err != nil {
			if strings.Contains(err.Error(), "certificate") {
				fmt.Fprintln(os.Stderr, "the old server's certificate is not trusted (self-signed?); run again with -insecure if you trust this link")
				os.Exit(3)
			}
			log.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			log.Fatalf("the old server answered %s; the link may have expired (it lasts six hours)", res.Status)
		}
		fmt.Fprintln(os.Stderr, "downloading the backup from the old server…")
		r = res.Body
	default:
		f, err := os.Open(src)
		if err != nil {
			log.Fatal(err)
		}
		defer f.Close()
		r = f
	}
	m, err := stageRestore(o.DataDir, r)
	if err != nil {
		var ae *apiError
		if errors.As(err, &ae) {
			log.Fatal(ae.Message)
		}
		log.Fatal(err)
	}
	fmt.Printf("backup checked: NeoChat %s, made %s, %d users, %d messages, %d media files%s\n",
		m.Version, time.UnixMilli(m.CreatedAt).Format("2006-01-02 15:04"), m.Users, m.Messages, m.MediaFiles,
		map[bool]string{true: "", false: " (no media in this backup)"}[m.Media])
	fmt.Println("it replaces the current data when NeoChat starts next; restart NeoChat to apply")
}
