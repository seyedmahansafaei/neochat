package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"encoding/pem"
	"errors"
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

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"
)

// TLS is managed from the admin panel and hot-swapped: certificates are served through
// GetCertificate, so switching mode or uploading a certificate needs no restart.
//
// Modes of the main certificate:
//   self-signed  generated locally (works fully offline; browsers show a warning once)
//   custom       PEM certificate + key uploaded by the admin (e.g. from your own CA)
//   letsencrypt  automatic certificates for a domain (needs the domain to reach this server)
//
// Extra domains (2.9): any number of other names for the same site, each with its own certificate,
// Let's Encrypt or uploaded, whatever the main mode is. The certificate is chosen by SNI.

type tlsDomain struct {
	Name   string `json:"name"`
	Source string `json:"source"` // letsencrypt | custom
	Added  int64  `json:"added"`
	Tenant string `json:"tenant,omitempty"` // the brand this domain serves (platform), "" = main site
}

type tlsSettings struct {
	Mode    string      `json:"mode"`
	Domain  string      `json:"domain"`
	Email   string      `json:"email"`
	Hosts   string      `json:"hosts"` // extra names/IPs for the self-signed certificate
	Domains []tlsDomain `json:"domains,omitempty"`
}

// leState tracks one Let's Encrypt name: a failed order pauses new orders for that name only.
type leState struct {
	err     string
	retryAt time.Time
	issued  bool
}

type tlsManager struct {
	s    *Server
	dir  string
	mu   sync.RWMutex
	cfg  tlsSettings
	cert *tls.Certificate
	acme *autocert.Manager
	// In Let's Encrypt mode the self-signed certificate still answers requests by IP or another name,
	// and covers the pause after a failed order, so a DNS or firewall mistake never takes the app down.
	fallback *tls.Certificate
	custom   map[string]*tls.Certificate // extra domains with an uploaded certificate
	le       map[string]bool             // every name Let's Encrypt may issue for
	state    map[string]*leState
	err      string // problem with the main certificate
}

var domainRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

func cleanDomain(d string) string {
	d = strings.ToLower(strings.TrimSpace(d))
	d = strings.TrimPrefix(strings.TrimPrefix(d, "https://"), "http://")
	d, _, _ = strings.Cut(d, "/")
	if h, _, err := net.SplitHostPort(d); err == nil {
		d = h
	}
	return strings.TrimSuffix(d, ".")
}

func newTLSManager(s *Server) *tlsManager {
	m := &tlsManager{s: s, dir: filepath.Join(s.opts.DataDir, "tls")}
	os.MkdirAll(m.dir, 0o700)
	var raw string
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key='tls'`).Scan(&raw)
	switch {
	case err == nil:
		json.Unmarshal([]byte(raw), &m.cfg)
	case errors.Is(err, sql.ErrNoRows):
		// First start: command-line flags decide the initial mode.
		m.cfg = tlsSettings{Mode: "self-signed", Hosts: s.opts.Hosts}
		if s.opts.TLSCert != "" {
			if err := m.importFiles(s.opts.TLSCert, s.opts.TLSKey); err != nil {
				log.Printf("tls: %v", err)
			} else {
				m.cfg.Mode = "custom"
			}
		}
	}
	if err := m.apply(); err != nil {
		log.Printf("tls: %v — falling back to self-signed", err)
		m.cfg.Mode = "self-signed"
		if err := m.apply(); err != nil {
			log.Printf("tls: %v", err)
		}
	}
	return m
}

func (m *tlsManager) customPaths() (string, string) {
	return filepath.Join(m.dir, "custom-cert.pem"), filepath.Join(m.dir, "custom-key.pem")
}

func (m *tlsManager) domainPaths(name string) (string, string) {
	d := filepath.Join(m.dir, "domains", name)
	return filepath.Join(d, "cert.pem"), filepath.Join(d, "key.pem")
}

func (m *tlsManager) importFiles(certPath, keyPath string) error {
	c, err := os.ReadFile(certPath)
	if err != nil {
		return err
	}
	k, err := os.ReadFile(keyPath)
	if err != nil {
		return err
	}
	return m.saveCustom(c, k)
}

func writePair(cp, kp string, certPEM, keyPEM []byte) error {
	if _, err := tls.X509KeyPair(certPEM, keyPEM); err != nil {
		return errf(400, "bad_certificate", "certificate and key do not match or are not valid PEM: "+err.Error())
	}
	if err := os.MkdirAll(filepath.Dir(cp), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(cp, certPEM, 0o644); err != nil {
		return err
	}
	return os.WriteFile(kp, keyPEM, 0o600)
}

func (m *tlsManager) saveCustom(certPEM, keyPEM []byte) error {
	cp, kp := m.customPaths()
	return writePair(cp, kp, certPEM, keyPEM)
}

// apply loads the certificates for the current settings.
func (m *tlsManager) apply() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.err = ""
	m.acme = nil
	m.fallback = nil
	m.cert = nil
	m.custom = map[string]*tls.Certificate{}
	m.le = map[string]bool{}
	if m.state == nil {
		m.state = map[string]*leState{}
	}
	selfSigned := func() (*tls.Certificate, error) {
		hosts := strings.Split(m.cfg.Hosts, ",")
		if m.cfg.Domain != "" {
			hosts = append(hosts, m.cfg.Domain)
		}
		cp, kp, err := ensureSelfSigned(m.s.opts.DataDir, hosts)
		if err != nil {
			return nil, err
		}
		c, err := tls.LoadX509KeyPair(cp, kp)
		if err != nil {
			return nil, err
		}
		return &c, nil
	}

	switch m.cfg.Mode {
	case "custom":
		cp, kp := m.customPaths()
		c, err := tls.LoadX509KeyPair(cp, kp)
		if err != nil {
			m.err = err.Error()
			return fmt.Errorf("custom certificate: %w", err)
		}
		m.cert = &c
	case "letsencrypt":
		if m.cfg.Domain == "" {
			return errf(400, "bad_request", "a domain is required for Let's Encrypt")
		}
		m.le[m.cfg.Domain] = true
	default:
		m.cfg.Mode = "self-signed"
		c, err := selfSigned()
		if err != nil {
			return err
		}
		m.cert = c
	}

	for _, d := range m.cfg.Domains {
		switch d.Source {
		case "custom":
			cp, kp := m.domainPaths(d.Name)
			c, err := tls.LoadX509KeyPair(cp, kp)
			if err != nil {
				m.state[d.Name] = &leState{err: "certificate: " + err.Error()}
				continue
			}
			m.custom[d.Name] = &c
		default:
			m.le[d.Name] = true
		}
	}

	if len(m.le) > 0 {
		m.acme = &autocert.Manager{
			Prompt:     autocert.AcceptTOS,
			Cache:      autocert.DirCache(filepath.Join(m.dir, "acme")),
			HostPolicy: m.hostPolicy,
			Email:      m.cfg.Email,
			// Orders go out through the international outbound when one is set (see outbound.go).
			Client: &acme.Client{DirectoryURL: autocert.DefaultACMEDirectory, HTTPClient: m.s.outboundClient(60 * time.Second)},
		}
		// autocert only offers http-01 after HTTPHandler has been called; without this, a server that is
		// not on port 443 could only be validated once some request happened to reach port 80.
		if m.s.opts.HTTPPort != "" {
			m.acme.HTTPHandler(nil)
		}
		if m.cert != nil && m.cfg.Mode == "self-signed" {
			m.fallback = m.cert
		} else if c, err := selfSigned(); err == nil {
			m.fallback = c
		}
	}
	return nil
}

func (m *tlsManager) hostPolicy(_ context.Context, host string) error {
	m.mu.RLock()
	ok := m.le[host]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("tls: %q is not one of this server's Let's Encrypt domains", host)
	}
	return nil
}

func (m *tlsManager) leStateLocked(name string) *leState {
	st := m.state[name]
	if st == nil {
		st = &leState{}
		m.state[name] = st
	}
	return st
}

func (m *tlsManager) getCertificate(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	name := strings.TrimSuffix(strings.ToLower(hello.ServerName), ".")
	challenge := len(hello.SupportedProtos) == 1 && hello.SupportedProtos[0] == acme.ALPNProto
	m.mu.RLock()
	am, cert, fb := m.acme, m.cert, m.fallback
	custom, isLE := m.custom[name], m.le[name]
	var retryAt time.Time
	if st := m.state[name]; st != nil {
		retryAt = st.retryAt
	}
	m.mu.RUnlock()

	if custom != nil && !challenge {
		return custom, nil
	}
	if am == nil || (!isLE && !challenge) {
		if cert != nil {
			return cert, nil
		}
		return fb, nil
	}
	if !challenge && fb != nil && time.Now().Before(retryAt) {
		return fb, nil
	}
	c, err := am.GetCertificate(hello)
	if !challenge {
		m.mu.Lock()
		st := m.leStateLocked(name)
		if err != nil {
			// Let's Encrypt allows only a few failed validations per hour; wait before ordering again.
			st.retryAt = time.Now().Add(10 * time.Minute)
			if st.err != err.Error() {
				log.Printf("tls: let's encrypt for %s failed: %v", name, err)
			}
			st.err = err.Error()
		} else if !st.issued {
			st.issued, st.err = true, ""
			log.Printf("tls: let's encrypt certificate ready for %s", name)
		}
		if name == m.cfg.Domain {
			m.err = st.err
		}
		m.mu.Unlock()
	}
	if err != nil && !challenge && fb != nil {
		return fb, nil
	}
	return c, err
}

// ecdsaHello asks autocert for the same ECDSA certificate a modern browser would get.
func ecdsaHello(name string) *tls.ClientHelloInfo {
	return &tls.ClientHelloInfo{
		ServerName:       name,
		CipherSuites:     []uint16{tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256},
		SignatureSchemes: []tls.SignatureScheme{tls.ECDSAWithP256AndSHA256},
		SupportedCurves:  []tls.CurveID{tls.CurveP256},
	}
}

// issueSoon starts the Let's Encrypt order for a name in the background, so the certificate is
// usually ready before the first visitor arrives.
var autoIssue = true // tests turn it off so they never contact Let's Encrypt

func (m *tlsManager) issueSoon(name string) {
	if !autoIssue {
		return
	}
	go func() {
		m.getCertificate(ecdsaHello(name))
	}()
}

func (m *tlsManager) tlsConfig() *tls.Config {
	return &tls.Config{
		MinVersion:     tls.VersionTLS12,
		GetCertificate: m.getCertificate,
		// acme-tls/1 lets Let's Encrypt validate over the HTTPS port itself (no port 80 needed).
		NextProtos: []string{"h2", "http/1.1", acme.ALPNProto},
	}
}

// httpHandler wraps the plain-HTTP listener so Let's Encrypt HTTP-01 challenges also work.
func (m *tlsManager) httpHandler(fallback http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.mu.RLock()
		am := m.acme
		m.mu.RUnlock()
		if am != nil {
			am.HTTPHandler(fallback).ServeHTTP(w, r)
			return
		}
		fallback.ServeHTTP(w, r)
	})
}

func certInfo(cert *tls.Certificate) map[string]any {
	if cert == nil || len(cert.Certificate) == 0 {
		return nil
	}
	x, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		return nil
	}
	return certInfoX(x)
}

func certInfoX(x *x509.Certificate) map[string]any {
	names := append([]string{}, x.DNSNames...)
	for _, ip := range x.IPAddresses {
		names = append(names, ip.String())
	}
	return map[string]any{
		"subject":  x.Subject.CommonName,
		"issuer":   x.Issuer.CommonName,
		"notAfter": x.NotAfter.UnixMilli(),
		"names":    names,
		"daysLeft": int(time.Until(x.NotAfter).Hours() / 24),
	}
}

// cachedLE reads an issued certificate from the autocert cache without starting an order.
func (m *tlsManager) cachedLE(name string) map[string]any {
	for _, key := range []string{name, name + "+rsa"} {
		data, err := os.ReadFile(filepath.Join(m.dir, "acme", key))
		if err != nil {
			continue
		}
		for len(data) > 0 {
			var b *pem.Block
			b, data = pem.Decode(data)
			if b == nil {
				break
			}
			if b.Type == "CERTIFICATE" {
				if x, err := x509.ParseCertificate(b.Bytes); err == nil {
					return certInfoX(x)
				}
			}
		}
	}
	return nil
}

func (m *tlsManager) status() map[string]any {
	m.mu.RLock()
	cfg, cert, am, errText := m.cfg, m.cert, m.acme, m.err
	custom := map[string]*tls.Certificate{}
	for k, v := range m.custom {
		custom[k] = v
	}
	states := map[string]leState{}
	for k, v := range m.state {
		states[k] = *v
	}
	m.mu.RUnlock()
	out := map[string]any{"mode": cfg.Mode, "domain": cfg.Domain, "email": cfg.Email, "hosts": cfg.Hosts, "error": errText, "https": m.s.httpsOn}
	if am != nil && cfg.Mode == "letsencrypt" && cfg.Domain != "" {
		// Through getCertificate, so viewing the page honours the pause after a failed order.
		if c, err := m.getCertificate(ecdsaHello(cfg.Domain)); err == nil {
			cert = c
		}
	}
	if ci := certInfo(cert); ci != nil {
		out["certificate"] = ci
	}
	domains := []map[string]any{}
	for _, d := range cfg.Domains {
		row := map[string]any{"name": d.Name, "source": d.Source, "added": d.Added, "tenant": d.Tenant}
		var ci map[string]any
		if d.Source == "custom" {
			ci = certInfo(custom[d.Name])
		} else {
			ci = m.cachedLE(d.Name)
		}
		if ci != nil {
			row["certificate"] = ci
		}
		st := states[d.Name]
		row["error"] = st.err
		switch {
		case ci != nil && ci["daysLeft"].(int) >= 0:
			row["state"] = "ok"
		case st.err != "":
			row["state"] = "error"
		default:
			row["state"] = "pending"
		}
		domains = append(domains, row)
	}
	out["domains"] = domains
	return out
}

func (m *tlsManager) save() error {
	m.mu.RLock()
	raw, _ := json.Marshal(m.cfg)
	m.mu.RUnlock()
	_, err := m.s.db.Exec(`INSERT INTO settings(key,value) VALUES('tls',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, string(raw))
	return err
}

// tlsAvailable rejects TLS management when the server runs in plain-HTTP development mode.
func (s *Server) tlsAvailable(fn authedFn) authedFn {
	return func(w http.ResponseWriter, r *http.Request, u *User) error {
		if s.tlsm == nil {
			writeJSON(w, 200, map[string]any{"mode": "off", "https": false, "domains": []any{}})
			return nil
		}
		return fn(w, r, u)
	}
}

func (s *Server) handleAdminTLS(w http.ResponseWriter, r *http.Request, u *User) error {
	writeJSON(w, 200, s.tlsm.status())
	return nil
}

func (s *Server) handleAdminSaveTLS(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		tlsSettings
		Cert       string `json:"cert"`
		Key        string `json:"key"`
		Regenerate bool   `json:"regenerate"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	m := s.tlsm
	req.Domain = cleanDomain(req.Domain)
	switch req.Mode {
	case "custom":
		if req.Cert != "" || req.Key != "" {
			if err := m.saveCustom([]byte(strings.TrimSpace(req.Cert)+"\n"), []byte(strings.TrimSpace(req.Key)+"\n")); err != nil {
				return err
			}
		} else if _, err := os.Stat(func() string { c, _ := m.customPaths(); return c }()); err != nil {
			return errf(400, "bad_request", "paste a certificate and private key first")
		}
	case "letsencrypt":
		if !domainRe.MatchString(req.Domain) {
			return errf(400, "bad_request", "enter the domain that points to this server")
		}
	case "self-signed":
		if req.Regenerate || req.Hosts != m.cfg.Hosts {
			os.Remove(filepath.Join(m.dir, "cert.pem"))
			os.Remove(filepath.Join(m.dir, "key.pem"))
		}
	default:
		return errf(400, "bad_request", "unknown mode")
	}
	m.mu.Lock()
	prev := m.cfg
	next := req.tlsSettings
	// The extra domains are managed on their own; this form only changes the main certificate.
	next.Domains = prev.Domains
	if req.Mode == "letsencrypt" {
		for _, d := range next.Domains {
			if d.Name == req.Domain {
				m.mu.Unlock()
				return errf(400, "bad_request", "this domain is already in the extra domains list")
			}
		}
	}
	m.cfg = next
	m.mu.Unlock()
	if err := m.apply(); err != nil {
		m.mu.Lock()
		m.cfg = prev
		m.mu.Unlock()
		m.apply()
		return err
	}
	if err := m.save(); err != nil {
		return err
	}
	if req.Mode == "letsencrypt" {
		m.issueSoon(req.Domain)
	}
	s.audit(u.ID, "tls_mode", req.Mode+" "+req.Domain, nil)
	writeJSON(w, 200, m.status())
	return nil
}

// addDomain adds or updates one extra domain.
func (m *tlsManager) addDomain(name, source string, certPEM, keyPEM []byte) error {
	name = cleanDomain(name)
	if !domainRe.MatchString(name) {
		return errf(400, "bad_request", "enter a domain name such as chat.example.com")
	}
	if source != "custom" {
		source = "letsencrypt"
	}
	m.mu.RLock()
	primary := m.cfg.Domain
	m.mu.RUnlock()
	if name == primary {
		return errf(400, "bad_request", "this is already the main domain")
	}
	if source == "custom" {
		cp, kp := m.domainPaths(name)
		if len(certPEM) > 0 || len(keyPEM) > 0 {
			if err := writePair(cp, kp, certPEM, keyPEM); err != nil {
				return err
			}
			c, _ := tls.X509KeyPair(certPEM, keyPEM)
			if x, err := x509.ParseCertificate(c.Certificate[0]); err == nil && x.VerifyHostname(name) != nil {
				return errf(400, "bad_certificate", "this certificate is not valid for "+name)
			}
		} else if _, err := os.Stat(cp); err != nil {
			return errf(400, "bad_request", "paste the certificate and private key for this domain")
		}
	}
	m.mu.Lock()
	prev := append([]tlsDomain{}, m.cfg.Domains...)
	found := false
	for i := range m.cfg.Domains {
		if m.cfg.Domains[i].Name == name {
			m.cfg.Domains[i].Source = source
			found = true
		}
	}
	if !found {
		if len(m.cfg.Domains) >= 100 {
			m.mu.Unlock()
			return errf(400, "bad_request", "at most 100 extra domains")
		}
		m.cfg.Domains = append(m.cfg.Domains, tlsDomain{Name: name, Source: source, Added: nowMs()})
	}
	sort.Slice(m.cfg.Domains, func(i, j int) bool { return m.cfg.Domains[i].Name < m.cfg.Domains[j].Name })
	delete(m.state, name)
	m.mu.Unlock()
	if err := m.apply(); err != nil {
		m.mu.Lock()
		m.cfg.Domains = prev
		m.mu.Unlock()
		m.apply()
		return err
	}
	if err := m.save(); err != nil {
		return err
	}
	if source == "letsencrypt" {
		m.issueSoon(name)
	}
	return nil
}

func (m *tlsManager) removeDomain(name string) error {
	name = cleanDomain(name)
	m.mu.Lock()
	keep := m.cfg.Domains[:0:0]
	for _, d := range m.cfg.Domains {
		if d.Name != name {
			keep = append(keep, d)
		}
	}
	if len(keep) == len(m.cfg.Domains) {
		m.mu.Unlock()
		return errNotFound
	}
	m.cfg.Domains = keep
	delete(m.state, name)
	m.mu.Unlock()
	os.RemoveAll(filepath.Join(m.dir, "domains", name))
	if err := m.apply(); err != nil {
		return err
	}
	return m.save()
}

func (s *Server) handleAdminAddDomain(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		Name   string `json:"name"`
		Source string `json:"source"`
		Cert   string `json:"cert"`
		Key    string `json:"key"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	var c, k []byte
	if strings.TrimSpace(req.Cert) != "" || strings.TrimSpace(req.Key) != "" {
		c, k = []byte(strings.TrimSpace(req.Cert)+"\n"), []byte(strings.TrimSpace(req.Key)+"\n")
	}
	if err := s.tlsm.addDomain(req.Name, req.Source, c, k); err != nil {
		return err
	}
	s.audit(u.ID, "domain_add", cleanDomain(req.Name), nil)
	writeJSON(w, 200, s.tlsm.status())
	return nil
}

// setDomainTenant marks an extra domain as belonging to one of the platform's brands.
func (m *tlsManager) setDomainTenant(name, slug string) {
	m.mu.Lock()
	for i := range m.cfg.Domains {
		if m.cfg.Domains[i].Name == name {
			m.cfg.Domains[i].Tenant = slug
		}
	}
	m.mu.Unlock()
	m.save()
}

func (m *tlsManager) domainTenant(name string) string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, d := range m.cfg.Domains {
		if d.Name == cleanDomain(name) {
			return d.Tenant
		}
	}
	return ""
}

func (s *Server) handleAdminRemoveDomain(w http.ResponseWriter, r *http.Request, u *User) error {
	if t := s.tlsm.domainTenant(r.PathValue("name")); t != "" {
		return errf(400, "tenant_domain", "this domain belongs to the brand "+t+"; manage it in Platform")
	}
	if err := s.tlsm.removeDomain(r.PathValue("name")); err != nil {
		return err
	}
	s.audit(u.ID, "domain_remove", r.PathValue("name"), nil)
	writeJSON(w, 200, s.tlsm.status())
	return nil
}

// handleAdminCheckDomain looks the name up and says whether it points to this server.
func (s *Server) handleAdminCheckDomain(w http.ResponseWriter, r *http.Request, u *User) error {
	name := cleanDomain(r.PathValue("name"))
	if !domainRe.MatchString(name) {
		return errf(400, "bad_request", "not a domain name")
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupHost(ctx, name)
	out := map[string]any{"name": name, "addresses": addrs}
	if err != nil {
		out["error"] = "the name does not resolve yet; add an A record that points to this server"
		writeJSON(w, 200, out)
		return nil
	}
	mine := map[string]bool{}
	if ifs, err := net.InterfaceAddrs(); err == nil {
		for _, a := range ifs {
			if ipn, ok := a.(*net.IPNet); ok {
				mine[ipn.IP.String()] = true
			}
		}
	}
	for _, ip := range []string{s.cfg().TurnPublicIP, s.opts.PublicIP} {
		if ip != "" {
			mine[ip] = true
		}
	}
	if host, _, err := net.SplitHostPort(r.Host); err == nil {
		mine[host] = true
	} else {
		mine[r.Host] = true
	}
	// The name the admin is using right now resolves to this server by definition.
	if hostAddrs, err := net.DefaultResolver.LookupHost(ctx, requestHostname(r)); err == nil {
		for _, a := range hostAddrs {
			mine[a] = true
		}
	}
	here := false
	for _, a := range addrs {
		if mine[a] {
			here = true
		}
	}
	out["pointsHere"] = here
	writeJSON(w, 200, out)
	return nil
}

// runTLSCommand switches the certificate mode from the terminal (used by the installer):
//
//	neochat tls [-data DIR] status | self-signed | letsencrypt <domain> [email]
//	neochat tls domains | add <domain> | remove <domain>
//
// The server reads the settings when it starts, so restart it afterwards.
func runTLSCommand(o Options, args []string) {
	if err := os.MkdirAll(o.DataDir, 0o750); err != nil {
		log.Fatal(err)
	}
	db, err := openDB(o.DataDir)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	cfg := tlsSettings{Mode: "self-signed"}
	var raw string
	if err := db.QueryRow(`SELECT value FROM settings WHERE key='tls'`).Scan(&raw); err == nil {
		json.Unmarshal([]byte(raw), &cfg)
	}
	mode := "status"
	if len(args) > 0 {
		mode = args[0]
	}
	usage := "usage: neochat tls status | self-signed | letsencrypt <domain> [email] | domains | add <domain> | remove <domain>"
	switch mode {
	case "status":
		fmt.Println(cfg.Mode, cfg.Domain)
		return
	case "domains":
		for _, d := range cfg.Domains {
			fmt.Println(d.Name, d.Source)
		}
		return
	case "self-signed":
		cfg.Mode = "self-signed"
	case "letsencrypt":
		if len(args) < 2 || !domainRe.MatchString(cleanDomain(args[1])) {
			log.Fatal("usage: neochat tls letsencrypt <domain> [email]")
		}
		cfg.Mode = "letsencrypt"
		cfg.Domain = cleanDomain(args[1])
		if len(args) > 2 {
			cfg.Email = strings.TrimSpace(args[2])
		}
	case "add":
		if len(args) < 2 || !domainRe.MatchString(cleanDomain(args[1])) {
			log.Fatal("usage: neochat tls add <domain>")
		}
		name := cleanDomain(args[1])
		if name == cfg.Domain {
			log.Fatal("this is already the main domain")
		}
		for _, d := range cfg.Domains {
			if d.Name == name {
				fmt.Println("already added")
				return
			}
		}
		cfg.Domains = append(cfg.Domains, tlsDomain{Name: name, Source: "letsencrypt", Added: nowMs()})
	case "remove":
		if len(args) < 2 {
			log.Fatal("usage: neochat tls remove <domain>")
		}
		name := cleanDomain(args[1])
		keep := cfg.Domains[:0:0]
		for _, d := range cfg.Domains {
			if d.Name != name {
				keep = append(keep, d)
			}
		}
		if len(keep) == len(cfg.Domains) {
			log.Fatalf("%s is not in the list", name)
		}
		cfg.Domains = keep
	default:
		log.Fatal(usage)
	}
	b, _ := json.Marshal(cfg)
	if _, err := db.Exec(`INSERT INTO settings(key,value) VALUES('tls',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, string(b)); err != nil {
		log.Fatal(err)
	}
	fmt.Println("done; restart NeoChat to apply")
}
