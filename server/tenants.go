package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// The platform (2.10): one NeoChat process serves several fully separate messengers, each on its
// own domains with its own brand, accounts, chats, media and admin panel. Only the platform owner
// (the super admin of the main site) creates them.
//
// Every tenant is a complete Server with its own folder, <data>/tenants/<slug>/ (database, media),
// so no query can reach another tenant's data: it simply has no connection to that database.
// What a process can only have once is shared from the main server: the HTTPS port and
// certificates, the call relay (TURN) and group-call media port, and the international outbound.
// A router in front picks the tenant by the request's host name; any other name gets the main site.

type tenantInfo struct {
	Slug         string   `json:"slug"`
	Name         string   `json:"name"`
	Domains      []string `json:"domains"`
	Status       string   `json:"status"` // active | suspended
	Created      int64    `json:"created"`
	MaxUsers     int      `json:"maxUsers"`     // 0 = no limit
	MaxStorageMB int      `json:"maxStorageMB"` // 0 = no limit
	MaxCalls     int      `json:"maxCalls"`     // calls running at once (1:1 and group); 0 = no limit
	Ads          bool     `json:"ads"`          // network ads always on, the tenant cannot turn them off
	Note         string   `json:"note"`
	// Price is this brand's own tariff; nil means the platform's default tariff (billing.go).
	Price *tariff `json:"price,omitempty"`
}

type tenantRT struct {
	info    tenantInfo
	srv     *Server
	handler http.Handler
}

type platform struct {
	root    *Server
	mu      sync.RWMutex
	tenants map[string]*tenantRT
	byHost  map[string]*tenantRT
}

var slugRe = regexp.MustCompile(`^[a-z][a-z0-9-]{1,30}[a-z0-9]$`)

func (s *Server) rootServer() *Server {
	if s.parent != nil {
		return s.parent
	}
	return s
}

// isTenant reports whether this server is one of the platform's tenants (not the main site).
func (s *Server) isTenant() bool { return s.parent != nil }

func (s *Server) tenantInfo() *tenantInfo { return s.site.Load() }

// pause sleeps, and reports false once the server is being stopped (a tenant that was deleted).
func (s *Server) pause(d time.Duration) bool {
	if s.quit == nil {
		time.Sleep(d)
		return true
	}
	select {
	case <-s.quit:
		return false
	case <-time.After(d):
		return true
	}
}

func (s *Server) tenantsDir() string { return filepath.Join(s.opts.DataDir, "tenants") }

func newPlatform(root *Server) *platform {
	return &platform{root: root, tenants: map[string]*tenantRT{}, byHost: map[string]*tenantRT{}}
}

func (p *platform) load() []tenantInfo {
	var raw string
	var list []tenantInfo
	if p.root.db.QueryRow(`SELECT value FROM settings WHERE key='tenants'`).Scan(&raw) == nil {
		json.Unmarshal([]byte(raw), &list)
	}
	return list
}

func (p *platform) saveLocked() error {
	list := make([]tenantInfo, 0, len(p.tenants))
	for _, t := range p.tenants {
		list = append(list, t.info)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Created < list[j].Created })
	raw, _ := json.Marshal(list)
	_, err := p.root.db.Exec(`INSERT INTO settings(key,value) VALUES('tenants',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, string(raw))
	return err
}

// startAll opens every tenant at startup.
func (p *platform) startAll() {
	for _, info := range p.load() {
		if err := p.start(info); err != nil {
			log.Printf("platform: tenant %s: %v", info.Slug, err)
		}
	}
	if n := len(p.tenants); n > 0 {
		log.Printf("platform: %d tenant(s) running", n)
	}
}

func (p *platform) start(info tenantInfo) error {
	srv, err := openTenantServer(p.root, info)
	if err != nil {
		return err
	}
	t := &tenantRT{info: info, srv: srv, handler: srv.routes()}
	p.mu.Lock()
	p.tenants[info.Slug] = t
	for _, d := range info.Domains {
		p.byHost[d] = t
	}
	p.mu.Unlock()
	return nil
}

// openTenantServer builds a complete Server on the tenant's folder, sharing the process-wide parts.
func openTenantServer(root *Server, info tenantInfo) (*Server, error) {
	o := root.opts
	o.DataDir = filepath.Join(root.tenantsDir(), info.Slug)
	if err := os.MkdirAll(filepath.Join(o.DataDir, "media"), 0o750); err != nil {
		return nil, err
	}
	db, err := openDB(o.DataDir)
	if err != nil {
		return nil, fmt.Errorf("database: %w", err)
	}
	s := &Server{
		opts:      o,
		db:        db,
		mediaDir:  filepath.Join(o.DataDir, "media"),
		limiter:   newLimiter(),
		turn:      root.turn,
		started:   time.Now(),
		restartCh: make(chan struct{}),
		parent:    root,
		quit:      make(chan struct{}),
		outbound:  root.outbound,
		tlsm:      root.tlsm,
		httpsOn:   root.httpsOn,
	}
	inf := info
	s.site.Store(&inf)
	s.dummyHash = root.dummyHash
	s.hub = newHub(s)
	s.calls = newCallManager(s)
	s.gcalls = newGroupCalls(s)
	if err := s.loadSettings(); err != nil {
		db.Close()
		return nil, err
	}
	s.releaseReservedNames()
	s.netads = newNetAds(s, o.AdFeed)
	go s.netads.run()
	go s.runJobs()
	go s.runScheduler()
	go s.runDestroyer()
	return s, nil
}

// stop shuts a tenant down: background work ends, devices are disconnected, the database closes.
func (s *Server) stopSite() {
	if s.quit != nil {
		select {
		case <-s.quit:
			return
		default:
			close(s.quit)
		}
	}
	s.hub.closeAll()
	go func() {
		time.Sleep(5 * time.Second) // let running requests and jobs finish
		s.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
		s.db.Close()
	}()
}

func (p *platform) stopAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, t := range p.tenants {
		close(t.srv.quit)
		t.srv.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	}
}

func hostOnly(h string) string {
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	return strings.TrimSuffix(strings.ToLower(h), ".")
}

// handler routes each request to the tenant that owns its host name.
func (p *platform) handler(main http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := hostOnly(r.Host)
		p.mu.RLock()
		t := p.byHost[host]
		p.mu.RUnlock()
		if t == nil {
			main.ServeHTTP(w, r)
			return
		}
		if t.srv.tenantInfo().Status == "suspended" {
			suspendedPage(w, r)
			return
		}
		t.handler.ServeHTTP(w, r)
	})
}

func suspendedPage(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeErr(w, errf(503, "suspended", "this service is suspended"))
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(503)
	fmt.Fprint(w, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Suspended</title>`+
		`<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#15172a;background:#edf0f5">`+
		`<div style="text-align:center;padding:24px"><h1 style="font-size:22px">این سرویس موقتاً غیرفعال است</h1><p style="color:#5c5d63">This service is temporarily suspended.</p>`+
		`<p style="color:#a9abb2;font-size:12px">`+copyright+`</p></div>`)
}

// ---------------------------------------------------------------------------- limits

func (s *Server) tenantUserLimit() error {
	t := s.tenantInfo()
	if t == nil || t.MaxUsers <= 0 {
		return nil
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_bot=0 AND password_hash<>'!'`).Scan(&n)
	if n >= t.MaxUsers {
		return errf(403, "user_limit", "this service has reached its account limit")
	}
	return nil
}

func (s *Server) tenantStorageUsed() int64 {
	var used int64
	s.db.QueryRow(`SELECT COALESCE(SUM(size),0) FROM media`).Scan(&used)
	return used
}

func (s *Server) tenantStorageLimit(incoming int64) error {
	t := s.tenantInfo()
	if t == nil || t.MaxStorageMB <= 0 {
		return nil
	}
	if s.tenantStorageUsed()+max(incoming, 0) > int64(t.MaxStorageMB)<<20 {
		return errf(507, "storage_full", "this service has used all of its storage")
	}
	return nil
}

// tenantSettings keeps a tenant admin from changing what belongs to the whole server: the call
// relay, the map source, fetching internal sites and the disk guard. Network ads stay on when the
// platform owner requires them.
func (s *Server) tenantSettings(st Settings) Settings {
	if !s.isTenant() {
		return st
	}
	root := s.parent.cfg()
	st.TurnEnabled, st.TurnPort, st.TurnPublicIP = root.TurnEnabled, root.TurnPort, root.TurnPublicIP
	st.MapTiles = root.MapTiles
	st.MinFreeDiskMB = root.MinFreeDiskMB
	if st.LinkPreviews == "all" {
		st.LinkPreviews = "public"
	}
	if t := s.tenantInfo(); t != nil && t.Ads {
		st.AdsEnabled = true
	}
	return st
}

// mainOnly guards the admin pages that manage the machine itself; tenants never see them.
func (s *Server) mainOnly(fn authedFn) authedFn {
	return func(w http.ResponseWriter, r *http.Request, u *User) error {
		if s.isTenant() {
			return errNotFound
		}
		return fn(w, r, u)
	}
}

// ---------------------------------------------------------------------------- super admin

// platformOwner is the one account that manages the platform: the main site's first admin (the
// account made at setup), unless `neochat platform-owner <user>` named another.
func (s *Server) platformOwner() int64 {
	var raw string
	if s.db.QueryRow(`SELECT value FROM settings WHERE key='platform_owner'`).Scan(&raw) == nil {
		var id int64
		fmt.Sscan(raw, &id)
		if id > 0 {
			return id
		}
	}
	var id int64
	s.db.QueryRow(`SELECT COALESCE(MIN(id),0) FROM users WHERE is_admin=1 AND banned=0 AND deleted=0`).Scan(&id)
	return id
}

func (s *Server) superAdmin(fn authedFn) handlerFn {
	return s.authed(func(w http.ResponseWriter, r *http.Request, u *User) error {
		if s.isTenant() || s.platform == nil {
			return errNotFound
		}
		if !u.IsAdmin || u.ID != s.platformOwner() {
			return errForbidden
		}
		return fn(w, r, u)
	})
}

func (p *platform) get(slug string) (*tenantRT, error) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	t := p.tenants[slug]
	if t == nil {
		return nil, errNotFound
	}
	return t, nil
}

// domainOwner names who uses a host already: "" if nobody.
func (p *platform) domainOwner(name string) string {
	root := p.root
	if root.tlsm != nil {
		root.tlsm.mu.RLock()
		mainDomain := root.tlsm.cfg.Domain
		owner := ""
		for _, d := range root.tlsm.cfg.Domains {
			if d.Name == name && d.Tenant == "" {
				owner = "the main site"
			}
		}
		root.tlsm.mu.RUnlock()
		if name == mainDomain {
			return "the main site"
		}
		if owner != "" {
			return owner
		}
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	if t := p.byHost[name]; t != nil {
		return t.info.Slug
	}
	return ""
}

func (p *platform) tenantJSON(t *tenantRT) map[string]any {
	info := *t.srv.tenantInfo()
	s := t.srv
	st := s.cfg()
	var users, messages, rooms int64
	s.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_bot=0 AND password_hash<>'!'`).Scan(&users)
	s.db.QueryRow(`SELECT COUNT(*) FROM messages`).Scan(&messages)
	s.db.QueryRow(`SELECT COUNT(*) FROM chats WHERE type<>'direct'`).Scan(&rooms)
	var admins []string
	if rows, err := s.db.Query(`SELECT username FROM users WHERE is_admin=1 ORDER BY id LIMIT 5`); err == nil {
		for rows.Next() {
			var n string
			rows.Scan(&n)
			admins = append(admins, n)
		}
		rows.Close()
	}
	domains := []map[string]any{}
	certs := map[string]map[string]any{}
	if p.root.tlsm != nil {
		for _, d := range p.root.tlsm.status()["domains"].([]map[string]any) {
			certs[d["name"].(string)] = d
		}
	}
	for _, d := range info.Domains {
		row := map[string]any{"name": d}
		if c := certs[d]; c != nil {
			row["state"], row["error"], row["source"] = c["state"], c["error"], c["source"]
		}
		domains = append(domains, row)
	}
	return map[string]any{
		"slug": info.Slug, "name": info.Name, "status": info.Status, "created": info.Created,
		"maxUsers": info.MaxUsers, "maxStorageMB": info.MaxStorageMB, "maxCalls": info.MaxCalls, "ads": info.Ads, "note": info.Note,
		"calls":   s.calls.activeCount() + s.gcalls.activeCount(),
		"domains": domains, "users": users, "messages": messages, "rooms": rooms,
		"online": s.hub.onlineCount(), "storageBytes": s.tenantStorageUsed(),
		"appName": st.AppName, "accentColor": st.AccentColor, "template": st.Template, "logoMedia": st.LogoMedia,
		"admins": admins, "price": info.Price,
	}
}

func (s *Server) handlePlatformTenants(w http.ResponseWriter, r *http.Request, u *User) error {
	p := s.platform
	p.mu.RLock()
	list := make([]*tenantRT, 0, len(p.tenants))
	for _, t := range p.tenants {
		list = append(list, t)
	}
	p.mu.RUnlock()
	sort.Slice(list, func(i, j int) bool { return list[i].info.Created > list[j].info.Created })
	out := make([]map[string]any, 0, len(list))
	for _, t := range list {
		out = append(out, p.tenantJSON(t))
	}
	writeJSON(w, 200, map[string]any{"tenants": out, "https": s.tlsm != nil, "dataDir": s.tenantsDir()})
	return nil
}

type tenantCreateReq struct {
	Slug          string   `json:"slug"`
	Name          string   `json:"name"`
	Domains       []string `json:"domains"`
	AdminUsername string   `json:"adminUsername"`
	AdminPassword string   `json:"adminPassword"`
	AccentColor   string   `json:"accentColor"`
	Template      string   `json:"template"`
	Tagline       string   `json:"tagline"`
	DefaultLang   string   `json:"defaultLang"`
	Registration  string   `json:"registration"`
	MaxUsers      int      `json:"maxUsers"`
	MaxStorageMB  int      `json:"maxStorageMB"`
	MaxCalls      int      `json:"maxCalls"`
	Ads           bool     `json:"ads"`
	Note          string   `json:"note"`
}

func (p *platform) create(req tenantCreateReq) (*tenantRT, error) {
	req.Slug = strings.ToLower(strings.TrimSpace(req.Slug))
	if !slugRe.MatchString(req.Slug) {
		return nil, errf(400, "bad_slug", "the short name must be 3-32 lowercase letters, digits or dashes, starting with a letter")
	}
	req.Name = trimLen(strings.TrimSpace(req.Name), 40)
	if req.Name == "" {
		return nil, errf(400, "bad_request", "enter the brand name")
	}
	var domains []string
	for _, d := range req.Domains {
		d = cleanDomain(d)
		if d == "" {
			continue
		}
		if !domainRe.MatchString(d) {
			return nil, errf(400, "bad_request", d+" is not a domain name")
		}
		if who := p.domainOwner(d); who != "" {
			return nil, errf(409, "domain_taken", d+" is already used by "+who)
		}
		domains = append(domains, d)
	}
	if len(domains) == 0 {
		return nil, errf(400, "bad_request", "add at least one domain for this brand")
	}
	p.mu.RLock()
	_, exists := p.tenants[req.Slug]
	p.mu.RUnlock()
	dir := filepath.Join(p.root.tenantsDir(), req.Slug)
	if _, err := os.Stat(dir); exists || err == nil {
		return nil, errf(409, "slug_taken", "this short name is already used")
	}
	if len(req.AdminPassword) < 8 {
		return nil, errf(400, "weak_password", "the admin password needs at least 8 characters")
	}
	if err := validateUsername(strings.TrimSpace(req.AdminUsername)); err != nil && !usernameRe.MatchString(strings.TrimSpace(req.AdminUsername)) {
		return nil, err
	}

	info := tenantInfo{Slug: req.Slug, Name: req.Name, Domains: domains, Status: "active", Created: nowMs(),
		MaxUsers: max(req.MaxUsers, 0), MaxStorageMB: max(req.MaxStorageMB, 0), MaxCalls: max(req.MaxCalls, 0), Ads: req.Ads, Note: trimLen(req.Note, 500)}
	srv, err := openTenantServer(p.root, info)
	if err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	fail := func(err error) (*tenantRT, error) {
		srv.stopSite()
		go func() { time.Sleep(6 * time.Second); os.RemoveAll(dir) }()
		return nil, err
	}
	// The brand starts from the main site's server-wide settings, with its own look and name.
	st := srv.tenantSettings(defaultSettings())
	st.AppName = req.Name
	if hexColorRe.MatchString(req.AccentColor) {
		st.AccentColor = req.AccentColor
	}
	if validTemplate(req.Template) {
		st.Template = req.Template
	}
	if t := trimLen(strings.TrimSpace(req.Tagline), 80); t != "" {
		st.Tagline = t
	}
	if req.DefaultLang == "en" || req.DefaultLang == "fa" {
		st.DefaultLang = req.DefaultLang
	}
	switch req.Registration {
	case "open", "invite", "closed":
		st.Registration = req.Registration
	}
	st.CallsEnabled = p.root.cfg().CallsEnabled
	if err := srv.saveSettings(st); err != nil {
		return fail(err)
	}
	if _, err := srv.createUser(authReq{Username: strings.TrimSpace(req.AdminUsername), Password: req.AdminPassword}, true); err != nil {
		return fail(err)
	}
	t := &tenantRT{info: info, srv: srv, handler: srv.routes()}
	p.mu.Lock()
	p.tenants[info.Slug] = t
	for _, d := range domains {
		p.byHost[d] = t
	}
	err = p.saveLocked()
	p.mu.Unlock()
	if err != nil {
		return nil, err
	}
	for _, d := range domains {
		p.addCert(d, info.Slug)
	}
	log.Printf("platform: created %s (%s) on %s", info.Slug, info.Name, strings.Join(domains, ", "))
	return t, nil
}

// addCert asks for a Let's Encrypt certificate for a tenant's domain (when HTTPS is managed here).
func (p *platform) addCert(name, slug string) {
	m := p.root.tlsm
	if m == nil {
		return
	}
	if err := m.addDomain(name, "letsencrypt", nil, nil); err != nil {
		log.Printf("platform: certificate for %s: %v", name, err)
		return
	}
	m.setDomainTenant(name, slug)
}

func (s *Server) handlePlatformCreate(w http.ResponseWriter, r *http.Request, u *User) error {
	var req tenantCreateReq
	if err := readJSON(r, &req); err != nil {
		return err
	}
	t, err := s.platform.create(req)
	if err != nil {
		return err
	}
	s.audit(u.ID, "tenant_create", t.info.Slug, nil)
	writeJSON(w, 201, s.platform.tenantJSON(t))
	return nil
}

func (s *Server) handlePlatformUpdate(w http.ResponseWriter, r *http.Request, u *User) error {
	p := s.platform
	t, err := p.get(r.PathValue("slug"))
	if err != nil {
		return err
	}
	var req struct {
		Name         *string `json:"name"`
		Status       *string `json:"status"`
		MaxUsers     *int    `json:"maxUsers"`
		MaxStorageMB *int    `json:"maxStorageMB"`
		MaxCalls     *int    `json:"maxCalls"`
		Ads          *bool   `json:"ads"`
		Note         *string `json:"note"`
		Price        *tariff `json:"price"`
		DefaultPrice bool    `json:"defaultPrice"` // back to the platform's default tariff
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	p.mu.Lock()
	info := *t.srv.tenantInfo()
	if req.Name != nil && strings.TrimSpace(*req.Name) != "" {
		info.Name = trimLen(strings.TrimSpace(*req.Name), 40)
	}
	if req.Status != nil && (*req.Status == "active" || *req.Status == "suspended") {
		info.Status = *req.Status
	}
	if req.MaxUsers != nil {
		info.MaxUsers = max(*req.MaxUsers, 0)
	}
	if req.MaxStorageMB != nil {
		info.MaxStorageMB = max(*req.MaxStorageMB, 0)
	}
	if req.MaxCalls != nil {
		info.MaxCalls = max(*req.MaxCalls, 0)
	}
	if req.Ads != nil {
		info.Ads = *req.Ads
	}
	if req.Note != nil {
		info.Note = trimLen(*req.Note, 500)
	}
	if req.Price != nil {
		pr := req.Price.clean()
		info.Price = &pr
	}
	if req.DefaultPrice {
		info.Price = nil
	}
	t.info = info
	t.srv.site.Store(&info)
	err = p.saveLocked()
	p.mu.Unlock()
	if err != nil {
		return err
	}
	if info.Ads && !t.srv.cfg().AdsEnabled {
		t.srv.saveSettings(t.srv.tenantSettings(t.srv.cfg()))
	}
	if info.Status == "suspended" {
		t.srv.hub.closeAll()
	}
	s.audit(u.ID, "tenant_update", info.Slug, req)
	writeJSON(w, 200, p.tenantJSON(t))
	return nil
}

func (s *Server) handlePlatformDomain(w http.ResponseWriter, r *http.Request, u *User) error {
	p := s.platform
	t, err := p.get(r.PathValue("slug"))
	if err != nil {
		return err
	}
	if r.Method == http.MethodPost {
		var req struct {
			Name string `json:"name"`
		}
		if err := readJSON(r, &req); err != nil {
			return err
		}
		d := cleanDomain(req.Name)
		if !domainRe.MatchString(d) {
			return errf(400, "bad_request", "enter a domain name such as chat.example.com")
		}
		if who := p.domainOwner(d); who != "" {
			return errf(409, "domain_taken", d+" is already used by "+who)
		}
		p.mu.Lock()
		info := *t.srv.tenantInfo()
		info.Domains = append(append([]string{}, info.Domains...), d)
		t.info = info
		t.srv.site.Store(&info)
		p.byHost[d] = t
		err = p.saveLocked()
		p.mu.Unlock()
		if err != nil {
			return err
		}
		p.addCert(d, info.Slug)
		s.audit(u.ID, "tenant_domain_add", info.Slug+" "+d, nil)
	} else {
		d := cleanDomain(r.PathValue("name"))
		p.mu.Lock()
		info := *t.srv.tenantInfo()
		keep := []string{}
		for _, x := range info.Domains {
			if x != d {
				keep = append(keep, x)
			}
		}
		if len(keep) == len(info.Domains) {
			p.mu.Unlock()
			return errNotFound
		}
		if len(keep) == 0 {
			p.mu.Unlock()
			return errf(400, "bad_request", "a brand needs at least one domain; add another first")
		}
		info.Domains = keep
		t.info = info
		t.srv.site.Store(&info)
		delete(p.byHost, d)
		err = p.saveLocked()
		p.mu.Unlock()
		if err != nil {
			return err
		}
		if s.tlsm != nil {
			s.tlsm.removeDomain(d)
		}
		s.audit(u.ID, "tenant_domain_remove", info.Slug+" "+d, nil)
	}
	writeJSON(w, 200, p.tenantJSON(t))
	return nil
}

// handlePlatformAccess resets a tenant admin's password, or gives the platform owner a one-time
// sign-in to the tenant's admin panel as its first admin.
func (s *Server) handlePlatformAccess(w http.ResponseWriter, r *http.Request, u *User) error {
	t, err := s.platform.get(r.PathValue("slug"))
	if err != nil {
		return err
	}
	var req struct {
		Action   string `json:"action"` // password | signin
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	ts := t.srv
	switch req.Action {
	case "password":
		if len(req.Password) < 8 {
			return errf(400, "weak_password", "the password needs at least 8 characters")
		}
		hash, err := hashPassword(req.Password)
		if err != nil {
			return err
		}
		res, err := ts.db.Exec(`UPDATE users SET password_hash=?, banned=0, is_admin=1 WHERE username=?`, hash, strings.TrimSpace(req.Username))
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errf(404, "not_found", "no account with this username in "+t.info.Name)
		}
		s.audit(u.ID, "tenant_admin_password", t.info.Slug+" "+req.Username, nil)
		writeJSON(w, 200, map[string]bool{"ok": true})
	case "signin":
		var uid int64
		ts.db.QueryRow(`SELECT COALESCE(MIN(id),0) FROM users WHERE is_admin=1 AND banned=0`).Scan(&uid)
		if uid == 0 {
			return errf(404, "not_found", "this brand has no admin account")
		}
		code := randomToken(24)
		ts.local().ssoCodes.Store(code, ssoCode{uid: uid, until: time.Now().Add(2 * time.Minute)})
		s.audit(u.ID, "tenant_signin", t.info.Slug, nil)
		// Brands share the main site's port, so the link keeps the scheme and port in use now.
		scheme, port := "https", ""
		if r.TLS == nil && !s.httpsOn {
			scheme = "http"
		}
		if _, p, err := net.SplitHostPort(r.Host); err == nil && p != "443" && p != "80" {
			port = ":" + p
		}
		writeJSON(w, 200, map[string]any{"url": scheme + "://" + t.srv.tenantInfo().Domains[0] + port + "/admin#sso=" + code, "code": code})
	default:
		return errf(400, "bad_request", "unknown action")
	}
	return nil
}

type ssoCode struct {
	uid   int64
	until time.Time
}

// handleSSO turns a one-time code from the platform panel into a session on this tenant.
func (s *Server) handleSSO(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		Code string `json:"code"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	v, ok := s.local().ssoCodes.LoadAndDelete(req.Code)
	if !ok || time.Now().After(v.(ssoCode).until) {
		return errf(403, "invalid_code", "this sign-in link has expired")
	}
	u, err := s.userByID(v.(ssoCode).uid)
	if err != nil {
		return err
	}
	return s.newSession(w, r, u)
}

func (s *Server) handlePlatformBackup(w http.ResponseWriter, r *http.Request, u *User) error {
	t, err := s.platform.get(r.PathValue("slug"))
	if err != nil {
		return err
	}
	var req struct {
		Media bool `json:"media"`
	}
	readJSON(r, &req)
	code := randomToken(24)
	s.local().backupTickets.Store(code, backupTicket{kind: "tenant", tenant: t.info.Slug, media: req.Media, expires: nowMs() + 10*60_000})
	s.audit(u.ID, "tenant_backup", t.info.Slug, nil)
	writeJSON(w, 200, map[string]any{"path": "/api/migrate/" + code})
	return nil
}

// handlePlatformDelete takes a tenant offline and moves its folder to tenants-deleted/; nothing is
// erased, so a mistake can be undone by hand.
func (s *Server) handlePlatformDelete(w http.ResponseWriter, r *http.Request, u *User) error {
	p := s.platform
	slug := r.PathValue("slug")
	var req struct {
		Confirm string `json:"confirm"`
	}
	readJSON(r, &req)
	if req.Confirm != slug {
		return errf(400, "confirm", "type the short name to confirm")
	}
	p.mu.Lock()
	t := p.tenants[slug]
	if t == nil {
		p.mu.Unlock()
		return errNotFound
	}
	delete(p.tenants, slug)
	for _, d := range t.info.Domains {
		delete(p.byHost, d)
	}
	err := p.saveLocked()
	p.mu.Unlock()
	if err != nil {
		return err
	}
	if s.tlsm != nil {
		for _, d := range t.info.Domains {
			s.tlsm.removeDomain(d)
		}
	}
	t.srv.stopSite()
	go func() {
		time.Sleep(7 * time.Second)
		dst := filepath.Join(s.opts.DataDir, "tenants-deleted", fmt.Sprintf("%s-%s", slug, time.Now().Format("20060102-150405")))
		os.MkdirAll(filepath.Dir(dst), 0o750)
		if err := os.Rename(filepath.Join(s.tenantsDir(), slug), dst); err != nil {
			log.Printf("platform: move %s aside: %v", slug, err)
		}
	}()
	s.audit(u.ID, "tenant_delete", slug, nil)
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

// handlePlatformMe tells a main-site admin whether they own the platform, and if not who does, so
// the panel can say why the brands are not theirs to manage.
func (s *Server) handlePlatformMe(w http.ResponseWriter, r *http.Request, u *User) error {
	if s.isTenant() || s.platform == nil {
		return errNotFound
	}
	id := s.platformOwner()
	var name string
	s.db.QueryRow(`SELECT username FROM users WHERE id=?`, id).Scan(&name)
	out := map[string]any{"owner": id == u.ID, "ownerName": name}
	if id == u.ID {
		s.platform.mu.RLock()
		out["tenants"] = len(s.platform.tenants)
		s.platform.mu.RUnlock()
	}
	writeJSON(w, 200, out)
	return nil
}

// runPlatformOwnerCommand:  neochat platform-owner <username>
func runPlatformOwnerCommand(o Options, args []string) {
	db, err := openDB(o.DataDir)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	if len(args) < 1 {
		s := &Server{db: db}
		var name string
		db.QueryRow(`SELECT username FROM users WHERE id=?`, s.platformOwner()).Scan(&name)
		if name == "" {
			fmt.Println("no platform owner yet: the first admin of the main site becomes it")
		} else {
			fmt.Println("platform owner:", name)
		}
		fmt.Println("change it with: neochat platform-owner <username>")
		return
	}
	var id int64
	if err := db.QueryRow(`SELECT id FROM users WHERE username=? AND is_admin=1`, args[0]).Scan(&id); err != nil {
		log.Fatalf("%s is not an admin of the main site", args[0])
	}
	if _, err := db.Exec(`INSERT INTO settings(key,value) VALUES('platform_owner',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, fmt.Sprint(id)); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("done: %s now manages the brands (sign in again to the admin panel to see them)\n", args[0])
}

// siteTag shows which brand a log line or a stopped server belongs to.
func (s *Server) siteTag() string {
	if t := s.tenantInfo(); t != nil {
		return t.Slug
	}
	return "main"
}
