package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

type platformRig struct {
	t      *testing.T
	root   *Server
	router http.Handler
}

func newPlatformRig(t *testing.T) *platformRig {
	t.Helper()
	dir := t.TempDir()
	db, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{db: db, limiter: newLimiter(), mediaDir: filepath.Join(dir, "media"), turn: &turnServer{}, opts: Options{DataDir: dir}}
	s.hub = newHub(s)
	s.calls = newCallManager(s)
	s.gcalls = newGroupCalls(s)
	if err := s.loadSettings(); err != nil {
		t.Fatal(err)
	}
	s.platform = newPlatform(s)
	t.Cleanup(func() {
		s.platform.mu.Lock()
		for _, tr := range s.platform.tenants {
			close(tr.srv.quit)
			tr.srv.db.Close()
		}
		s.platform.mu.Unlock()
		db.Close()
	})
	return &platformRig{t: t, root: s, router: s.platform.handler(s.routes())}
}

func (p *platformRig) do(host, method, path, token, body string) (int, map[string]any) {
	p.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Host = host
	r.Header.Set("Content-Type", "application/json")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	p.router.ServeHTTP(w, r)
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func (p *platformRig) login(host, user, pass string) string {
	p.t.Helper()
	code, out := p.do(host, "POST", "/api/auth/login", "", `{"username":"`+user+`","password":"`+pass+`"}`)
	if code != 200 {
		p.t.Fatalf("login %s on %s: %d %v", user, host, code, out)
	}
	return out["token"].(string)
}

// One process, two separate messengers: each brand has its own accounts, settings and admin panel,
// cannot reach the server-wide pages, and only the platform owner manages brands.
func TestPlatformBrandsAreIsolated(t *testing.T) {
	p := newPlatformRig(t)
	const main = "main.example.com"
	if code, _ := p.do(main, "POST", "/api/setup", "", `{"username":"boss","password":"bosspass123","appName":"NeoChat"}`); code != 200 {
		t.Fatal("setup failed")
	}
	owner := p.login(main, "boss", "bosspass123")
	// A second admin of the main site is not the platform owner.
	if _, err := p.root.createUser(authReq{Username: "helper1", Password: "helperpass1"}, true); err != nil {
		t.Fatal(err)
	}
	helper := p.login(main, "helper1", "helperpass1")

	create := `{"slug":"acme","name":"Acme Chat","domains":["chat.acme.test"],"adminUsername":"acmeadmin","adminPassword":"acmepass123","accentColor":"#ff5a2d","maxUsers":3}`
	if code, _ := p.do(main, "POST", "/api/platform/tenants", helper, create); code != 403 {
		t.Fatalf("another admin could create a brand: %d", code)
	}
	code, out := p.do(main, "POST", "/api/platform/tenants", owner, create)
	if code != 201 || out["slug"] != "acme" {
		t.Fatalf("create: %d %v", code, out)
	}
	if code, _ := p.do(main, "POST", "/api/platform/tenants", owner, strings.Replace(create, `"slug":"acme"`, `"slug":"acme2"`, 1)); code != 409 {
		t.Fatalf("a domain was given to two brands: %d", code)
	}

	const brand = "chat.acme.test"
	_, cfg := p.do(brand, "GET", "/api/config", "", "")
	if cfg["appName"] != "Acme Chat" || cfg["accentColor"] != "#ff5a2d" || cfg["tenant"] != true || cfg["setupRequired"] != false {
		t.Fatalf("brand config: %v", cfg)
	}
	_, mcfg := p.do(main, "GET", "/api/config", "", "")
	if mcfg["appName"] != "NeoChat" || mcfg["tenant"] != false {
		t.Fatalf("main config changed: %v", mcfg)
	}

	// Accounts never cross over.
	if code, _ := p.do(brand, "POST", "/api/auth/login", "", `{"username":"boss","password":"bosspass123"}`); code == 200 {
		t.Fatal("a main-site account signed in to the brand")
	}
	brandAdmin := p.login(brand, "acmeadmin", "acmepass123")
	if code, _ := p.do(main, "GET", "/api/me", brandAdmin, ""); code == 200 {
		t.Fatal("a brand session worked on the main site")
	}
	if code, _ := p.do(brand, "GET", "/api/admin/settings", brandAdmin, ""); code != 200 {
		t.Fatal("the brand admin has no admin panel")
	}
	for _, path := range []string{"/api/admin/tls", "/api/admin/outbound", "/api/admin/system", "/api/admin/backups", "/api/platform/tenants"} {
		if code, _ := p.do(brand, "GET", path, brandAdmin, ""); code != 404 {
			t.Fatalf("brand admin reached %s: %d", path, code)
		}
	}
	// Server-wide settings stay with the main site.
	p.do(brand, "PUT", "/api/admin/settings", brandAdmin, `{"turnPort":9999,"linkPreviews":"all","appName":"Acme 2"}`)
	tr, _ := p.root.platform.get("acme")
	if st := tr.srv.cfg(); st.TurnPort == 9999 || st.LinkPreviews == "all" || st.AppName != "Acme 2" {
		t.Fatalf("tenant settings: turn %d previews %s name %s", st.TurnPort, st.LinkPreviews, st.AppName)
	}

	// The account limit counts the admin: 3 allowed, so two sign-ups work and the third is refused.
	for i, name := range []string{"user_one", "user_two", "user_three"} {
		code, _ := p.do(brand, "POST", "/api/auth/register", "", `{"username":"`+name+`","password":"userpass123"}`)
		if want := map[bool]int{true: 200, false: 403}[i < 2]; code != want {
			t.Fatalf("sign-up %d: %d, want %d", i, code, want)
		}
	}

	// Suspending takes the brand offline; the main site keeps running.
	p.do(main, "PATCH", "/api/platform/tenants/acme", owner, `{"status":"suspended"}`)
	if code, _ := p.do(brand, "GET", "/api/config", "", ""); code != 503 {
		t.Fatalf("suspended brand answered %d", code)
	}
	p.do(main, "PATCH", "/api/platform/tenants/acme", owner, `{"status":"active"}`)

	// One-time sign-in for the owner into the brand's admin panel.
	_, acc := p.do(main, "POST", "/api/platform/tenants/acme/access", owner, `{"action":"signin"}`)
	code, sso := p.do(brand, "POST", "/api/auth/sso", "", `{"code":"`+acc["code"].(string)+`"}`)
	if code != 200 || sso["token"] == nil {
		t.Fatalf("sso: %d %v", code, sso)
	}
	if code, _ := p.do(brand, "POST", "/api/auth/sso", "", `{"code":"`+acc["code"].(string)+`"}`); code != 403 {
		t.Fatal("a sign-in link worked twice")
	}

	// The platform backup carries the brand, and a restore brings it back.
	var buf bytes.Buffer
	man, err := writeBackup(p.root.db, p.root.opts.DataDir, &buf, true, main, nil)
	if err != nil || man.Tenants != 1 {
		t.Fatalf("backup: %v %+v", err, man)
	}
	dst := t.TempDir()
	if _, err := stageRestore(dst, bytes.NewReader(buf.Bytes())); err != nil {
		t.Fatal(err)
	}
	if err := applyPendingRestore(dst); err != nil {
		t.Fatal(err)
	}
	tdb, err := openDB(filepath.Join(dst, "tenants", "acme"))
	if err != nil {
		t.Fatal(err)
	}
	var n int
	tdb.QueryRow(`SELECT COUNT(*) FROM users WHERE username='user_two'`).Scan(&n)
	tdb.Close()
	if n != 1 {
		t.Fatal("the brand's accounts were not in the backup")
	}

	// Deleting moves the folder aside and frees the domain.
	if code, _ := p.do(main, "DELETE", "/api/platform/tenants/acme", owner, `{"confirm":"nope"}`); code != 400 {
		t.Fatal("deleted without confirmation")
	}
	if code, _ := p.do(main, "DELETE", "/api/platform/tenants/acme", owner, `{"confirm":"acme"}`); code != 200 {
		t.Fatal("delete failed")
	}
	_, cfg = p.do(brand, "GET", "/api/config", "", "")
	if cfg["appName"] != "NeoChat" {
		t.Fatal("the deleted brand's domain still served it")
	}
	deadline := time.Now().Add(15 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(p.root.opts.DataDir, "tenants", "acme")); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the brand's folder was not moved aside")
		}
		time.Sleep(200 * time.Millisecond)
	}
	if ents, _ := os.ReadDir(filepath.Join(p.root.opts.DataDir, "tenants-deleted")); len(ents) != 1 {
		t.Fatal("the brand's data was not kept in tenants-deleted")
	}
	// Restarting the platform with no brands left still works.
	p.root.platform.mu.Lock()
	p.root.platform.tenants = map[string]*tenantRT{}
	p.root.platform.mu.Unlock()
}

func TestPlatformReloadsBrandsOnStart(t *testing.T) {
	p := newPlatformRig(t)
	p.do("m", "POST", "/api/setup", "", `{"username":"boss","password":"bosspass123"}`)
	owner := p.login("m", "boss", "bosspass123")
	code, _ := p.do("m", "POST", "/api/platform/tenants", owner, `{"slug":"beta","name":"Beta","domains":["beta.test"],"adminUsername":"betaadmin","adminPassword":"betapass123"}`)
	if code != 201 {
		t.Fatal("create failed")
	}
	// A fresh platform (as after a restart) reads the registry and serves the brand again.
	p2 := newPlatform(p.root)
	p2.startAll()
	defer func() {
		for _, tr := range p2.tenants {
			close(tr.srv.quit)
			tr.srv.db.Close()
		}
	}()
	if p2.byHost["beta.test"] == nil || p2.tenants["beta"].srv.cfg().AppName != "Beta" {
		t.Fatal("brand not reloaded")
	}
}

// Logo from the owner's panel, monthly usage and the call cap.
func TestPlatformLogoUsageAndCallCap(t *testing.T) {
	p := newPlatformRig(t)
	p.do("m", "POST", "/api/setup", "", `{"username":"boss","password":"bosspass123"}`)
	owner := p.login("m", "boss", "bosspass123")
	if code, _ := p.do("m", "POST", "/api/platform/tenants", owner, `{"slug":"gamma","name":"Gamma","domains":["gamma.test"],"adminUsername":"gadmin","adminPassword":"gammapass123","maxCalls":1}`); code != 201 {
		t.Fatal("create failed")
	}
	tr, _ := p.root.platform.get("gamma")

	// Logo: a small PNG goes into the brand's own media and becomes its logo.
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "logo.png")
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	png.Encode(fw, img)
	mw.Close()
	r := httptest.NewRequest("POST", "/api/platform/tenants/gamma/logo", &body)
	r.Host = "m"
	r.Header.Set("Content-Type", mw.FormDataContentType())
	r.Header.Set("Authorization", "Bearer "+owner)
	w := httptest.NewRecorder()
	p.router.ServeHTTP(w, r)
	if w.Code != 200 || tr.srv.cfg().LogoMedia == "" {
		t.Fatalf("logo: %d %s", w.Code, w.Body.String())
	}
	if _, err := os.Stat(tr.srv.mediaPath(tr.srv.cfg().LogoMedia)); err != nil {
		t.Fatal("the logo is not in the brand's media folder")
	}
	if _, cfg := p.do("gamma.test", "GET", "/api/config", "", ""); cfg["logoMedia"] != tr.srv.cfg().LogoMedia {
		t.Fatal("the brand does not show its logo")
	}

	// Usage counts this month's messages and accounts.
	chat, _, err := tr.srv.ensureDirect(1, 1)
	if err == nil {
		tr.srv.insertMessage(chat, 1, "text", "hello", "", 0, "")
	}
	_, u := p.do("m", "GET", "/api/platform/tenants/gamma/usage?months=3", owner, "")
	months := u["months"].([]any)
	if len(months) != 3 || months[0].(map[string]any)["newUsers"].(float64) < 1 {
		t.Fatalf("usage: %v", u)
	}
	r = httptest.NewRequest("GET", "/api/platform/usage.csv", nil)
	r.Host = "m"
	r.Header.Set("Authorization", "Bearer "+owner)
	w = httptest.NewRecorder()
	p.router.ServeHTTP(w, r)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "gamma,Gamma,active") {
		t.Fatalf("csv: %d %s", w.Code, w.Body.String())
	}

	// The cap: with one call running, the next is refused.
	if tr.srv.callLimitReached() {
		t.Fatal("limit reached with no calls")
	}
	tr.srv.calls.mu.Lock()
	tr.srv.calls.calls["x"] = &Call{}
	tr.srv.calls.mu.Unlock()
	if !tr.srv.callLimitReached() {
		t.Fatal("the call cap was not applied")
	}
	if _, err := tr.srv.gcalls.start(1, 0, 1, "live", false); err == nil || err.Error() != "limit" {
		t.Fatalf("a group call started past the cap: %v", err)
	}
	if p.root.callLimitReached() {
		t.Fatal("the main site has no call cap")
	}
}

func TestPlatformInvoices(t *testing.T) {
	p := newPlatformRig(t)
	p.do("m", "POST", "/api/setup", "", `{"username":"boss","password":"bosspass123"}`)
	owner := p.login("m", "boss", "bosspass123")
	if code, _ := p.do("m", "POST", "/api/platform/tenants", owner, `{"slug":"delta","name":"Delta","domains":["delta.test"],"adminUsername":"dadmin","adminPassword":"deltapass123"}`); code != 201 {
		t.Fatal("create failed")
	}
	// No tariff yet: nothing to bill.
	month := time.Now().Format("2006-01")
	if _, out := p.do("m", "POST", "/api/platform/invoices", owner, `{"month":"`+month+`"}`); out["issued"].(float64) != 0 {
		t.Fatalf("billed without a tariff: %v", out)
	}
	if code, _ := p.do("m", "PUT", "/api/platform/billing", owner, `{"currency":"USD","default":{"base":10,"perAccount":2,"freeAccounts":0}}`); code != 200 {
		t.Fatal("billing settings")
	}
	if _, out := p.do("m", "POST", "/api/platform/invoices", owner, `{"month":"`+month+`"}`); out["issued"].(float64) != 1 {
		t.Fatalf("issue: %v", out)
	}
	_, out := p.do("m", "GET", "/api/platform/invoices", owner, "")
	list := out["invoices"].([]any)
	inv := list[0].(map[string]any)
	// 10 fixed + 2 for the one account (the brand's admin).
	if len(list) != 1 || inv["total"].(float64) != 12 || inv["currency"] != "USD" || inv["status"] != "unpaid" {
		t.Fatalf("invoice: %v", inv)
	}
	// Issuing again does not duplicate it.
	if _, out := p.do("m", "POST", "/api/platform/invoices", owner, `{"month":"`+month+`"}`); out["issued"].(float64) != 0 {
		t.Fatal("issued twice")
	}
	id := strconv.Itoa(int(inv["id"].(float64)))
	if _, out := p.do("m", "PATCH", "/api/platform/invoices/"+id, owner, `{"status":"paid"}`); out["status"] != "paid" || out["paidAt"].(float64) == 0 {
		t.Fatalf("mark paid: %v", out)
	}
	// A paid invoice is not worked out again.
	if _, out := p.do("m", "POST", "/api/platform/invoices", owner, `{"month":"`+month+`","replace":true}`); out["issued"].(float64) != 0 {
		t.Fatal("a paid invoice was replaced")
	}
	// The brand's own tariff wins over the default.
	p.do("m", "PATCH", "/api/platform/tenants/delta", owner, `{"price":{"base":50}}`)
	if _, out := p.do("m", "GET", "/api/platform/tenants/delta/estimate", owner, ""); out["estimate"].(map[string]any)["total"].(float64) != 50 {
		t.Fatalf("estimate: %v", out)
	}
	// The brand's admin sees its own invoices; the platform's routes stay closed to it.
	admin := p.login("delta.test", "dadmin", "deltapass123")
	if _, out := p.do("delta.test", "GET", "/api/admin/invoices", admin, ""); len(out["invoices"].([]any)) != 1 {
		t.Fatalf("brand invoices: %v", out)
	}
	if code, _ := p.do("delta.test", "GET", "/api/platform/invoices", admin, ""); code != 404 {
		t.Fatalf("a brand reached the platform invoices: %d", code)
	}
}

func TestPlatformMeNamesTheOwner(t *testing.T) {
	p := newPlatformRig(t)
	p.do("m", "POST", "/api/setup", "", `{"username":"boss","password":"bosspass123"}`)
	owner := p.login("m", "boss", "bosspass123")
	p.do("m", "POST", "/api/auth/register", "", `{"username":"second","password":"secondpass123"}`)
	p.root.db.Exec(`UPDATE users SET is_admin=1 WHERE username='second'`)
	other := p.login("m", "second", "secondpass123")
	if _, out := p.do("m", "GET", "/api/platform/me", owner, ""); out["owner"] != true {
		t.Fatalf("owner: %v", out)
	}
	_, out := p.do("m", "GET", "/api/platform/me", other, "")
	if out["owner"] != false || out["ownerName"] != "boss" {
		t.Fatalf("another admin: %v", out)
	}
	if code, _ := p.do("m", "GET", "/api/platform/tenants", other, ""); code != 403 {
		t.Fatalf("another admin reached the brands: %d", code)
	}
	// A banned first admin no longer owns the platform.
	p.root.db.Exec(`UPDATE users SET banned=1 WHERE username='boss'`)
	if _, out := p.do("m", "GET", "/api/platform/me", other, ""); out["owner"] != true {
		t.Fatalf("after banning the first admin: %v", out)
	}
}
