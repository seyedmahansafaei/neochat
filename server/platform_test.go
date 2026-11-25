package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testCertPEM(t *testing.T, name string) ([]byte, []byte) {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(90 * 24 * time.Hour), DNSNames: []string{name},
	}
	der, err := x509.CreateCertificate(rand.Reader, &tpl, &tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	kd, _ := x509.MarshalECPrivateKey(key)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kd})
}

// Extra domains: an uploaded certificate is served for its own name, the main certificate for the
// rest, and Let's Encrypt names fall back to self-signed until they are issued.
func TestExtraDomainsPickTheirCertificate(t *testing.T) {
	s := newStorageTestServer(t)
	dir := t.TempDir()
	s.opts.DataDir = dir
	m := &tlsManager{s: s, dir: filepath.Join(dir, "tls"), cfg: tlsSettings{Mode: "self-signed"}}
	os.MkdirAll(m.dir, 0o700)
	if err := m.apply(); err != nil {
		t.Fatal(err)
	}
	autoIssue = false
	defer func() { autoIssue = true }()
	c, k := testCertPEM(t, "neo.example.ir")
	if err := m.addDomain("https://Neo.Example.IR/", "custom", c, k); err != nil {
		t.Fatal(err)
	}
	if err := m.addDomain("other.example.ir", "custom", c, k); err == nil {
		t.Fatal("a certificate for another name was accepted")
	}
	if err := m.addDomain("chat.example.com", "letsencrypt", nil, nil); err != nil {
		t.Fatal(err)
	}
	main := m.cert
	got, _ := m.getCertificate(&tls.ClientHelloInfo{ServerName: "neo.example.ir"})
	if got == nil || got == main {
		t.Fatal("the uploaded certificate was not served for its domain")
	}
	if got, _ := m.getCertificate(&tls.ClientHelloInfo{ServerName: "10.0.0.5"}); got != main {
		t.Fatal("other names must keep the main certificate")
	}
	if m.fallback == nil || !m.le["chat.example.com"] {
		t.Fatal("the Let's Encrypt domain is not set up")
	}
	st := m.status()
	if n := len(st["domains"].([]map[string]any)); n != 2 {
		t.Fatalf("want 2 extra domains, got %d", n)
	}
	// Survives a restart through the saved settings.
	m2 := newTLSManager(s)
	if len(m2.cfg.Domains) != 2 || m2.custom["neo.example.ir"] == nil {
		t.Fatalf("domains not reloaded: %+v", m2.cfg.Domains)
	}
	if err := m2.removeDomain("neo.example.ir"); err != nil {
		t.Fatal(err)
	}
	if got, _ := m2.getCertificate(&tls.ClientHelloInfo{ServerName: "neo.example.ir"}); got != m2.cert {
		t.Fatal("a removed domain still has its certificate")
	}
}

// A full backup restored into an empty data directory brings back accounts, media and certificates.
func TestBackupRestoreRoundTrip(t *testing.T) {
	s, chat := newChatTestServer(t)
	src := t.TempDir()
	s.opts.DataDir = src
	os.MkdirAll(filepath.Join(src, "media", "ab"), 0o750)
	os.WriteFile(filepath.Join(src, "media", "ab", "abcdef"), []byte("photo bytes"), 0o640)
	os.MkdirAll(filepath.Join(src, "tls"), 0o700)
	os.WriteFile(filepath.Join(src, "tls", "custom-cert.pem"), []byte("cert"), 0o600)
	s.insertMessage(chat, 1, "text", "hello from the old server", "", 0, "")

	var buf bytes.Buffer
	man, err := writeBackup(s.db, src, &buf, true, "old.example.com", s.serverInfo())
	if err != nil {
		t.Fatal(err)
	}
	if man.Users != 2 || man.Messages < 1 || man.MediaFiles != 1 {
		t.Fatalf("manifest counts: %+v", man)
	}

	dst := t.TempDir()
	// Existing data on the new server is moved aside, not deleted.
	os.WriteFile(filepath.Join(dst, "neochat.db"), []byte("old"), 0o640)
	if _, err := stageRestore(dst, bytes.NewReader(buf.Bytes())); err != nil {
		t.Fatal(err)
	}
	if err := applyPendingRestore(dst); err != nil {
		t.Fatal(err)
	}
	db, err := openDB(dst)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM messages WHERE text='hello from the old server'`).Scan(&n)
	if n != 1 {
		t.Fatal("the message did not come back")
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "media", "ab", "abcdef")); string(b) != "photo bytes" {
		t.Fatal("media did not come back")
	}
	if _, err := os.Stat(filepath.Join(dst, "tls", "custom-cert.pem")); err != nil {
		t.Fatal("certificates did not come back")
	}
	aside, _ := filepath.Glob(filepath.Join(dst, ".before-restore-*", "neochat.db"))
	if len(aside) != 1 {
		t.Fatal("the previous database was not kept")
	}
	if _, err := os.Stat(filepath.Join(dst, ".restore")); !os.IsNotExist(err) {
		t.Fatal("the staging folder was left behind")
	}
}

func TestRestoreRejectsBadArchives(t *testing.T) {
	dst := t.TempDir()
	if _, err := stageRestore(dst, strings.NewReader("not a backup")); err == nil {
		t.Fatal("garbage was accepted")
	}
	s := newStorageTestServer(t)
	src := t.TempDir()
	var buf bytes.Buffer
	if _, err := writeBackup(s.db, src, &buf, false, "", nil); err != nil {
		t.Fatal(err)
	}
	// A backup from a newer schema must not be restored by an older binary.
	saved := migrations
	migrations = migrations[:len(migrations)-1]
	defer func() { migrations = saved }()
	if _, err := stageRestore(dst, bytes.NewReader(buf.Bytes())); err == nil || !strings.Contains(err.Error(), "newer") {
		t.Fatalf("a newer backup was accepted: %v", err)
	}
}

func TestShareLinksBecomeXrayOutbounds(t *testing.T) {
	vmess := base64.StdEncoding.EncodeToString([]byte(`{"v":"2","ps":"de","add":"1.2.3.4","port":"443","id":"11111111-2222-3333-4444-555555555555","aid":"0","net":"ws","type":"none","host":"cdn.example.com","path":"/ws","tls":"tls","sni":"cdn.example.com"}`))
	cases := []struct {
		link, proto, network, security string
	}{
		{"vless://11111111-2222-3333-4444-555555555555@example.com:443?type=tcp&security=reality&sni=www.microsoft.com&pbk=PUBKEY&sid=ab&fp=chrome&flow=xtls-rprx-vision#Germany", "vless", "tcp", "reality"},
		{"vless://uuid@example.com:8443?type=ws&security=tls&path=%2Fchat&host=cdn.example.com", "vless", "ws", "tls"},
		{"vless://uuid@example.com:443?type=grpc&serviceName=gun&security=tls", "vless", "grpc", "tls"},
		{"vmess://" + vmess, "vmess", "ws", "tls"},
		{"trojan://secret@example.com:443?sni=example.com#tr", "trojan", "tcp", "tls"},
		{"ss://" + base64.RawURLEncoding.EncodeToString([]byte("aes-256-gcm:pass")) + "@example.com:8388#ss", "shadowsocks", "", ""},
		{`{"outbounds":[{"protocol":"freedom"},{"protocol":"vless","settings":{}}]}`, "vless", "", ""},
	}
	for _, c := range cases {
		raw, err := xrayOutbound(c.link)
		if err != nil {
			t.Fatalf("%s: %v", c.link, err)
		}
		var ob struct {
			Tag, Protocol string
			Stream        struct{ Network, Security string } `json:"streamSettings"`
		}
		json.Unmarshal(raw, &ob)
		if ob.Tag != "proxy" || ob.Protocol != c.proto || ob.Stream.Network != c.network || ob.Stream.Security != c.security {
			t.Fatalf("%s: got %s", c.link, raw)
		}
	}
	raw, _ := xrayOutbound(cases[0].link)
	if !strings.Contains(string(raw), `"publicKey":"PUBKEY"`) || !strings.Contains(string(raw), `"flow":"xtls-rprx-vision"`) {
		t.Fatalf("reality details lost: %s", raw)
	}
	if _, err := xrayOutbound("http://nope"); err == nil {
		t.Fatal("an unsupported link was accepted")
	}
	if sum := linkSummary(cases[0].link); sum["address"] != "example.com:443" || sum["name"] != "Germany" {
		t.Fatalf("summary: %v", sum)
	}
}

func TestProxySettingFollowsChanges(t *testing.T) {
	s := newStorageTestServer(t)
	s.opts.DataDir = t.TempDir()
	s.loadOutbound()
	if p, _ := s.outboundProxy(nil); p != nil {
		t.Fatal("direct by default")
	}
	if err := s.applyOutbound(outboundSettings{Mode: "proxy", Proxy: "127.0.0.1:10808"}); err != nil {
		t.Fatal(err)
	}
	if p, _ := s.outboundProxy(nil); p == nil || p.String() != "socks5://127.0.0.1:10808" {
		t.Fatalf("proxy not applied: %v", p)
	}
	if err := s.applyOutbound(outboundSettings{Mode: "proxy", Proxy: "ftp://x:1"}); err == nil {
		t.Fatal("a bad proxy was accepted")
	}
}
