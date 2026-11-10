package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Sign in with NeoChat: the server is an OpenID Connect provider, so the organization's other
// systems (a portal, a wiki, Grafana, GitLab...) can let people in with their NeoChat account.
// Admins register each system (a client) with the addresses it may return to; people approve a
// system once. Only the authorization-code flow (with optional PKCE) is offered.

var oidcKeyMu sync.Mutex
var oidcKeyCache *rsa.PrivateKey

func (s *Server) oidcKey() (*rsa.PrivateKey, error) {
	oidcKeyMu.Lock()
	defer oidcKeyMu.Unlock()
	if oidcKeyCache != nil {
		return oidcKeyCache, nil
	}
	var pemText string
	if s.db.QueryRow(`SELECT value FROM settings WHERE key='oidc_key'`).Scan(&pemText) == nil {
		if blk, _ := pem.Decode([]byte(pemText)); blk != nil {
			if k, err := x509.ParsePKCS1PrivateKey(blk.Bytes); err == nil {
				oidcKeyCache = k
				return k, nil
			}
		}
	}
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, err
	}
	pemText = string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(k)}))
	if _, err := s.db.Exec(`INSERT OR REPLACE INTO settings(key, value) VALUES('oidc_key', ?)`, pemText); err != nil {
		return nil, err
	}
	oidcKeyCache = k
	return k, nil
}

func keyID(k *rsa.PublicKey) string {
	h := sha256.Sum256(k.N.Bytes())
	return b64.EncodeToString(h[:9])
}

func (s *Server) baseURL(r *http.Request) string {
	if r.TLS != nil || s.httpsOn || r.Header.Get("X-Forwarded-Proto") == "https" {
		return "https://" + r.Host
	}
	return "http://" + r.Host
}

func (s *Server) handleOIDCDiscovery(w http.ResponseWriter, r *http.Request) error {
	base := s.baseURL(r)
	writeJSON(w, 200, map[string]any{
		"issuer":                                base,
		"authorization_endpoint":                base + "/oauth/authorize",
		"token_endpoint":                        base + "/oauth/token",
		"userinfo_endpoint":                     base + "/oauth/userinfo",
		"jwks_uri":                              base + "/oauth/jwks",
		"response_types_supported":              []string{"code"},
		"grant_types_supported":                 []string{"authorization_code"},
		"subject_types_supported":               []string{"public"},
		"id_token_signing_alg_values_supported": []string{"RS256"},
		"scopes_supported":                      []string{"openid", "profile"},
		"token_endpoint_auth_methods_supported": []string{"client_secret_basic", "client_secret_post"},
		"claims_supported":                      []string{"sub", "name", "preferred_username", "picture", "iss", "aud", "exp", "iat", "nonce"},
		"code_challenge_methods_supported":      []string{"S256", "plain"},
	})
	return nil
}

func (s *Server) handleOIDCJWKS(w http.ResponseWriter, r *http.Request) error {
	k, err := s.oidcKey()
	if err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "use": "sig", "alg": "RS256", "kid": keyID(&k.PublicKey),
		"n": b64.EncodeToString(k.N.Bytes()), "e": b64.EncodeToString(big.NewInt(int64(k.E)).Bytes()),
	}}})
	return nil
}

type oauthClient struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Redirect []string `json:"redirectUris"`
	Created  int64    `json:"createdAt"`
	Secret   string   `json:"secret,omitempty"`
	hash     string
}

func (s *Server) oauthClientByID(id string) (*oauthClient, error) {
	var c oauthClient
	var uris string
	if s.db.QueryRow(`SELECT id, name, secret_hash, redirect_uris, created_at FROM oauth_clients WHERE id=?`, id).
		Scan(&c.ID, &c.Name, &c.hash, &uris, &c.Created) != nil {
		return nil, errNotFound
	}
	json.Unmarshal([]byte(uris), &c.Redirect)
	return &c, nil
}

func (c *oauthClient) allows(redirect string) bool {
	for _, u := range c.Redirect {
		if u == redirect {
			return true
		}
	}
	return false
}

// handleOAuthClientInfo: what the consent screen shows about a system asking to sign someone in.
func (s *Server) handleOAuthClientInfo(w http.ResponseWriter, r *http.Request, u *User) error {
	q := r.URL.Query()
	c, err := s.oauthClientByID(q.Get("client_id"))
	if err != nil {
		return errf(400, "bad_request", "this system is not registered on the server")
	}
	if !c.allows(q.Get("redirect_uri")) {
		return errf(400, "bad_request", "this return address is not registered for the system")
	}
	var granted int
	s.db.QueryRow(`SELECT COUNT(*) FROM oauth_grants WHERE user_id=? AND client_id=?`, u.ID, c.ID).Scan(&granted)
	host := ""
	if pu, err := url.Parse(q.Get("redirect_uri")); err == nil {
		host = pu.Host
	}
	writeJSON(w, 200, map[string]any{"name": c.Name, "host": host, "granted": granted > 0})
	return nil
}

// handleOAuthAuthorize: the person approved; a one-time code goes back to the system.
func (s *Server) handleOAuthAuthorize(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		ClientID    string `json:"client_id"`
		RedirectURI string `json:"redirect_uri"`
		Scope       string `json:"scope"`
		State       string `json:"state"`
		Nonce       string `json:"nonce"`
		Challenge   string `json:"code_challenge"`
		Method      string `json:"code_challenge_method"`
		ResponseTyp string `json:"response_type"`
		Deny        bool   `json:"deny"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	c, err := s.oauthClientByID(req.ClientID)
	if err != nil || !c.allows(req.RedirectURI) {
		return errf(400, "bad_request", "this system or its return address is not registered")
	}
	back, _ := url.Parse(req.RedirectURI)
	q := back.Query()
	if req.State != "" {
		q.Set("state", req.State)
	}
	if req.Deny {
		q.Set("error", "access_denied")
	} else if req.ResponseTyp != "" && req.ResponseTyp != "code" {
		q.Set("error", "unsupported_response_type")
	} else if !strings.Contains(" "+req.Scope+" ", " openid ") {
		q.Set("error", "invalid_scope")
	} else {
		if req.Challenge != "" && req.Method == "" {
			req.Method = "plain"
		}
		challenge := ""
		if req.Challenge != "" {
			challenge = req.Method + ":" + req.Challenge
		}
		code := randomToken(32)
		if _, err := s.db.Exec(`INSERT INTO oauth_codes(code_hash, client_id, user_id, redirect_uri, scope, nonce, challenge, expires_at) VALUES(?,?,?,?,?,?,?,?)`,
			sha256Hex(code), c.ID, u.ID, req.RedirectURI, trimLen(req.Scope, 200), trimLen(req.Nonce, 200), trimLen(challenge, 200), nowMs()+120_000); err != nil {
			return err
		}
		s.db.Exec(`INSERT OR REPLACE INTO oauth_grants(user_id, client_id, scope, at) VALUES(?,?,?,?)`, u.ID, c.ID, req.Scope, nowMs())
		q.Set("code", code)
	}
	back.RawQuery = q.Encode()
	writeJSON(w, 200, map[string]string{"redirect": back.String()})
	return nil
}

func oauthError(w http.ResponseWriter, status int, code, desc string) error {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, status, map[string]string{"error": code, "error_description": desc})
	return nil
}

// handleOAuthToken: the system trades the code for an ID token and an access token.
func (s *Server) handleOAuthToken(w http.ResponseWriter, r *http.Request) error {
	r.ParseForm()
	if !s.limiter.allow("oauthtok:"+clientIP(r), 60, time.Minute) {
		return oauthError(w, 429, "slow_down", "too many requests")
	}
	if r.PostForm.Get("grant_type") != "authorization_code" {
		return oauthError(w, 400, "unsupported_grant_type", "only authorization_code is supported")
	}
	id, secret, basic := r.BasicAuth()
	if basic {
		id, _ = url.QueryUnescape(id)
		secret, _ = url.QueryUnescape(secret)
	} else {
		id, secret = r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	}
	c, err := s.oauthClientByID(id)
	if err != nil || subtle.ConstantTimeCompare([]byte(sha256Hex(secret)), []byte(c.hash)) != 1 {
		return oauthError(w, 401, "invalid_client", "unknown client or wrong secret")
	}
	var uid, exp int64
	var redirect, scope, nonce, challenge, clientID string
	codeHash := sha256Hex(r.PostForm.Get("code"))
	if s.db.QueryRow(`SELECT client_id, user_id, redirect_uri, scope, nonce, challenge, expires_at FROM oauth_codes WHERE code_hash=?`, codeHash).
		Scan(&clientID, &uid, &redirect, &scope, &nonce, &challenge, &exp) != nil {
		return oauthError(w, 400, "invalid_grant", "the code is not valid")
	}
	s.db.Exec(`DELETE FROM oauth_codes WHERE code_hash=?`, codeHash) // one use only
	if clientID != c.ID || exp < nowMs() || redirect != r.PostForm.Get("redirect_uri") {
		return oauthError(w, 400, "invalid_grant", "the code is not valid")
	}
	if method, want, ok := strings.Cut(challenge, ":"); ok {
		verifier := r.PostForm.Get("code_verifier")
		got := verifier
		if method == "S256" {
			h := sha256.Sum256([]byte(verifier))
			got = b64.EncodeToString(h[:])
		}
		if verifier == "" || subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
			return oauthError(w, 400, "invalid_grant", "code_verifier does not match")
		}
	}
	u, err := s.userByID(uid)
	if err != nil || u.Banned || u.Deleted {
		return oauthError(w, 400, "invalid_grant", "the account is not available")
	}
	access := randomToken(32)
	s.db.Exec(`DELETE FROM oauth_tokens WHERE expires_at<?`, nowMs())
	s.db.Exec(`INSERT INTO oauth_tokens(token_hash, client_id, user_id, scope, expires_at) VALUES(?,?,?,?,?)`,
		sha256Hex(access), c.ID, uid, scope, nowMs()+3600_000)
	idToken, err := s.signIDToken(r, c.ID, u, nonce)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"access_token": access, "token_type": "Bearer", "expires_in": 3600,
		"id_token": idToken, "scope": scope})
	return nil
}

func (s *Server) userClaims(r *http.Request, u *User) map[string]any {
	c := map[string]any{"sub": itoa(u.ID), "name": u.DisplayName, "preferred_username": u.Username}
	if u.Avatar != "" {
		c["picture"] = s.baseURL(r) + "/media/" + u.Avatar
	}
	return c
}

func (s *Server) signIDToken(r *http.Request, aud string, u *User, nonce string) (string, error) {
	k, err := s.oidcKey()
	if err != nil {
		return "", err
	}
	now := time.Now().Unix()
	claims := s.userClaims(r, u)
	claims["iss"], claims["aud"], claims["iat"], claims["exp"], claims["auth_time"] = s.baseURL(r), aud, now, now+3600, now
	if nonce != "" {
		claims["nonce"] = nonce
	}
	head, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": keyID(&k.PublicKey)})
	body, _ := json.Marshal(claims)
	signing := b64.EncodeToString(head) + "." + b64.EncodeToString(body)
	h := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, h[:])
	if err != nil {
		return "", err
	}
	return signing + "." + b64.EncodeToString(sig), nil
}

func (s *Server) handleOAuthUserinfo(w http.ResponseWriter, r *http.Request) error {
	token := bearer(r)
	var uid, exp int64
	if token == "" || s.db.QueryRow(`SELECT user_id, expires_at FROM oauth_tokens WHERE token_hash=?`, sha256Hex(token)).Scan(&uid, &exp) != nil || exp < nowMs() {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		return oauthError(w, 401, "invalid_token", "the access token is not valid")
	}
	u, err := s.userByID(uid)
	if err != nil || u.Banned || u.Deleted {
		return oauthError(w, 401, "invalid_token", "the account is not available")
	}
	writeJSON(w, 200, s.userClaims(r, u))
	return nil
}

// ---------------------------------------------------------------------------- admin

func (s *Server) handleAdminOAuthClients(w http.ResponseWriter, r *http.Request, u *User) error {
	var created *oauthClient
	switch r.Method {
	case http.MethodPost:
		var req struct {
			Name     string   `json:"name"`
			Redirect []string `json:"redirectUris"`
		}
		if err := readJSON(r, &req); err != nil {
			return err
		}
		name := trimLen(strings.TrimSpace(req.Name), 64)
		var uris []string
		for _, x := range req.Redirect {
			x = strings.TrimSpace(x)
			pu, err := url.Parse(x)
			if x == "" || err != nil || (pu.Scheme != "https" && pu.Scheme != "http") || pu.Host == "" || pu.Fragment != "" {
				continue
			}
			uris = append(uris, x)
		}
		if name == "" || len(uris) == 0 {
			return errf(400, "bad_request", "give a name and at least one return address (https://...)")
		}
		c := &oauthClient{ID: strings.ToLower(randomHex(10)), Name: name, Redirect: uris, Created: nowMs(), Secret: randomToken(32)}
		raw, _ := json.Marshal(uris)
		if _, err := s.db.Exec(`INSERT INTO oauth_clients(id, name, secret_hash, redirect_uris, created_at) VALUES(?,?,?,?,?)`,
			c.ID, c.Name, sha256Hex(c.Secret), string(raw), c.Created); err != nil {
			return err
		}
		s.audit(u.ID, "oidc_client", c.Name, nil)
		created = c
	case http.MethodDelete:
		id := r.URL.Query().Get("id")
		s.db.Exec(`DELETE FROM oauth_clients WHERE id=?`, id)
		s.db.Exec(`DELETE FROM oauth_tokens WHERE client_id=?`, id)
		s.db.Exec(`DELETE FROM oauth_grants WHERE client_id=?`, id)
		s.audit(u.ID, "oidc_client_delete", id, nil)
	}
	rows, err := s.db.Query(`SELECT id FROM oauth_clients ORDER BY created_at`)
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	list := []*oauthClient{}
	for _, id := range ids {
		if c, err := s.oauthClientByID(id); err == nil {
			if created != nil && c.ID == created.ID {
				c.Secret = created.Secret // shown once
			}
			list = append(list, c)
		}
	}
	writeJSON(w, 200, map[string]any{"clients": list, "issuer": s.baseURL(r)})
	return nil
}
