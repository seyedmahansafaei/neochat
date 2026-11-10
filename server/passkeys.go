package main

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Passkeys (WebAuthn): signing in with Face ID, a fingerprint or the phone's lock instead of a
// password. The browser does the cryptography; the server keeps each passkey's public key and
// checks the signature of every sign-in. Attestation is not checked (it would tie the server to
// device makers' certificates); a passkey only proves it holds the key registered here.

var b64url = base64.RawURLEncoding

type webauthnChallenge struct {
	uid   int64 // registration: the account adding a passkey; sign-in: 0
	kind  string
	until time.Time
}

var webauthnChallenges sync.Map // challenge (base64url) -> *webauthnChallenge

func newChallenge(kind string, uid int64) string {
	c := b64url.EncodeToString([]byte(randomToken(32)))
	webauthnChallenges.Store(c, &webauthnChallenge{uid: uid, kind: kind, until: time.Now().Add(5 * time.Minute)})
	return c
}

func takeChallenge(c, kind string) (*webauthnChallenge, bool) {
	v, ok := webauthnChallenges.LoadAndDelete(c)
	if !ok {
		return nil, false
	}
	ch := v.(*webauthnChallenge)
	return ch, ch.kind == kind && time.Now().Before(ch.until)
}

// rpID is the site's host name; origin is what the browser reports as the page's origin.
func rpID(r *http.Request) string {
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return strings.ToLower(host)
}

func expectedOrigin(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	return scheme + "://" + strings.ToLower(r.Host)
}

type clientData struct {
	Type      string `json:"type"`
	Challenge string `json:"challenge"`
	Origin    string `json:"origin"`
}

func checkClientData(raw []byte, r *http.Request, typ string) (string, error) {
	var cd clientData
	if json.Unmarshal(raw, &cd) != nil || cd.Type != typ {
		return "", errf(400, "passkey_invalid", "the passkey answer is not valid")
	}
	if !strings.EqualFold(cd.Origin, expectedOrigin(r)) {
		return "", errf(400, "passkey_origin", "the passkey was made for another address")
	}
	return cd.Challenge, nil
}

// ---------------------------------------------------------------------------- CBOR (the subset WebAuthn uses)

type cborReader struct {
	b []byte
	i int
}

var errCBOR = errors.New("bad cbor")

func (r *cborReader) head() (byte, uint64, error) {
	if r.i >= len(r.b) {
		return 0, 0, errCBOR
	}
	ib := r.b[r.i]
	r.i++
	major, info := ib>>5, ib&0x1f
	var n uint64
	switch {
	case info < 24:
		n = uint64(info)
	case info == 24:
		if r.i+1 > len(r.b) {
			return 0, 0, errCBOR
		}
		n = uint64(r.b[r.i])
		r.i++
	case info == 25:
		if r.i+2 > len(r.b) {
			return 0, 0, errCBOR
		}
		n = uint64(binary.BigEndian.Uint16(r.b[r.i:]))
		r.i += 2
	case info == 26:
		if r.i+4 > len(r.b) {
			return 0, 0, errCBOR
		}
		n = uint64(binary.BigEndian.Uint32(r.b[r.i:]))
		r.i += 4
	case info == 27:
		if r.i+8 > len(r.b) {
			return 0, 0, errCBOR
		}
		n = binary.BigEndian.Uint64(r.b[r.i:])
		r.i += 8
	default:
		return 0, 0, errCBOR // indefinite lengths are not used by authenticators
	}
	return major, n, nil
}

func (r *cborReader) value(depth int) (any, error) {
	if depth > 16 {
		return nil, errCBOR
	}
	major, n, err := r.head()
	if err != nil {
		return nil, err
	}
	switch major {
	case 0:
		return int64(n), nil
	case 1:
		return -1 - int64(n), nil
	case 2, 3:
		if uint64(len(r.b)-r.i) < n {
			return nil, errCBOR
		}
		v := r.b[r.i : r.i+int(n)]
		r.i += int(n)
		if major == 3 {
			return string(v), nil
		}
		return v, nil
	case 4:
		if n > 1000 {
			return nil, errCBOR
		}
		out := make([]any, 0, n)
		for k := uint64(0); k < n; k++ {
			v, err := r.value(depth + 1)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		return out, nil
	case 5:
		if n > 1000 {
			return nil, errCBOR
		}
		out := map[any]any{}
		for k := uint64(0); k < n; k++ {
			key, err := r.value(depth + 1)
			if err != nil {
				return nil, err
			}
			v, err := r.value(depth + 1)
			if err != nil {
				return nil, err
			}
			out[key] = v
		}
		return out, nil
	case 7:
		switch n {
		case 20:
			return false, nil
		case 21:
			return true, nil
		case 22, 23:
			return nil, nil
		}
	}
	return nil, errCBOR
}

func cborDecode(b []byte) (any, int, error) {
	r := &cborReader{b: b}
	v, err := r.value(0)
	return v, r.i, err
}

// ---------------------------------------------------------------------------- authenticator data and keys

type authData struct {
	rpHash  []byte
	flags   byte
	count   uint32
	credID  []byte
	coseKey []byte
}

func parseAuthData(b []byte, withCredential bool) (*authData, error) {
	if len(b) < 37 {
		return nil, errCBOR
	}
	a := &authData{rpHash: b[:32], flags: b[32], count: binary.BigEndian.Uint32(b[33:37])}
	if !withCredential {
		return a, nil
	}
	if a.flags&0x40 == 0 || len(b) < 55 {
		return nil, errCBOR
	}
	n := int(binary.BigEndian.Uint16(b[53:55]))
	if len(b) < 55+n {
		return nil, errCBOR
	}
	a.credID = b[55 : 55+n]
	_, used, err := cborDecode(b[55+n:])
	if err != nil {
		return nil, err
	}
	a.coseKey = b[55+n : 55+n+used]
	return a, nil
}

func coseAlg(key []byte) (int64, map[any]any, error) {
	v, _, err := cborDecode(key)
	if err != nil {
		return 0, nil, err
	}
	m, ok := v.(map[any]any)
	if !ok {
		return 0, nil, errCBOR
	}
	alg, _ := m[int64(3)].(int64)
	return alg, m, nil
}

// verifySignature checks a WebAuthn signature over authenticatorData || SHA-256(clientDataJSON).
func verifySignature(key []byte, data, sig []byte) bool {
	alg, m, err := coseAlg(key)
	if err != nil {
		return false
	}
	switch alg {
	case -7: // ES256
		x, _ := m[int64(-2)].([]byte)
		y, _ := m[int64(-3)].([]byte)
		if len(x) != 32 || len(y) != 32 {
			return false
		}
		pub := &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(x), Y: new(big.Int).SetBytes(y)}
		h := sha256.Sum256(data)
		return ecdsa.VerifyASN1(pub, h[:], sig)
	case -257: // RS256
		n, _ := m[int64(-1)].([]byte)
		e, _ := m[int64(-2)].([]byte)
		if len(n) < 256 || len(e) == 0 || len(e) > 4 {
			return false
		}
		pub := &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
		h := sha256.Sum256(data)
		return rsa.VerifyPKCS1v15(pub, crypto.SHA256, h[:], sig) == nil
	case -8: // EdDSA
		x, _ := m[int64(-2)].([]byte)
		if len(x) != ed25519.PublicKeySize {
			return false
		}
		return ed25519.Verify(ed25519.PublicKey(x), data, sig)
	}
	return false
}

// ---------------------------------------------------------------------------- handlers

func userHandle(uid int64) string {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], uint64(uid))
	return b64url.EncodeToString(b[:])
}

func (s *Server) handlePasskeyRegisterBegin(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(`SELECT id FROM passkeys WHERE user_id=?`, u.ID)
	if err != nil {
		return err
	}
	exclude := []map[string]string{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			exclude = append(exclude, map[string]string{"type": "public-key", "id": id})
		}
	}
	rows.Close()
	name := s.cfg().AppName
	if name == "" {
		name = "NeoChat"
	}
	writeJSON(w, 200, map[string]any{
		"challenge": newChallenge("register", u.ID),
		"rp":        map[string]string{"name": name, "id": rpID(r)},
		"user":      map[string]string{"id": userHandle(u.ID), "name": u.Username, "displayName": u.DisplayName},
		"pubKeyCredParams": []map[string]any{
			{"type": "public-key", "alg": -7}, {"type": "public-key", "alg": -8}, {"type": "public-key", "alg": -257},
		},
		"timeout":                120000,
		"attestation":            "none",
		"authenticatorSelection": map[string]any{"residentKey": "required", "requireResidentKey": true, "userVerification": "preferred"},
		"excludeCredentials":     exclude,
	})
	return nil
}

func (s *Server) handlePasskeyRegisterFinish(w http.ResponseWriter, r *http.Request, u *User) error {
	var req struct {
		ID                string `json:"id"`
		ClientDataJSON    string `json:"clientDataJSON"`
		AttestationObject string `json:"attestationObject"`
		Name              string `json:"name"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	cdRaw, err1 := b64url.DecodeString(req.ClientDataJSON)
	att, err2 := b64url.DecodeString(req.AttestationObject)
	if err1 != nil || err2 != nil {
		return errf(400, "passkey_invalid", "the passkey answer is not valid")
	}
	challenge, err := checkClientData(cdRaw, r, "webauthn.create")
	if err != nil {
		return err
	}
	ch, ok := takeChallenge(challenge, "register")
	if !ok || ch.uid != u.ID {
		return errf(400, "passkey_expired", "this took too long, try again")
	}
	v, _, err := cborDecode(att)
	m, isMap := v.(map[any]any)
	if err != nil || !isMap {
		return errf(400, "passkey_invalid", "the passkey answer is not valid")
	}
	raw, _ := m["authData"].([]byte)
	ad, err := parseAuthData(raw, true)
	if err != nil {
		return errf(400, "passkey_invalid", "the passkey answer is not valid")
	}
	want := sha256.Sum256([]byte(rpID(r)))
	if !bytes.Equal(ad.rpHash, want[:]) || ad.flags&0x01 == 0 {
		return errf(400, "passkey_invalid", "the passkey answer is not valid")
	}
	alg, _, err := coseAlg(ad.coseKey)
	if err != nil || (alg != -7 && alg != -8 && alg != -257) {
		return errf(400, "passkey_unsupported", "this kind of passkey is not supported")
	}
	credID := b64url.EncodeToString(ad.credID)
	name := trimLen(req.Name, 60)
	if name == "" {
		name = deviceName(r.UserAgent())
	}
	if _, err := s.db.Exec(`INSERT INTO passkeys(id, user_id, public_key, alg, sign_count, name, created_at, last_used) VALUES(?,?,?,?,?,?,?,0)`,
		credID, u.ID, ad.coseKey, alg, ad.count, name, nowMs()); err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			return errf(409, "passkey_exists", "this passkey is already added")
		}
		return err
	}
	writeJSON(w, 201, map[string]string{"id": credID, "name": name})
	return nil
}

// deviceName makes a short label from a browser's user agent ("iPhone", "Windows · Chrome").
func deviceName(ua string) string {
	os := "Device"
	for _, x := range []string{"iPhone", "iPad", "Android", "Mac OS", "Windows", "Linux"} {
		if strings.Contains(ua, x) {
			os = strings.Replace(x, "Mac OS", "Mac", 1)
			break
		}
	}
	for _, b := range []string{"Edg/", "Firefox/", "Chrome/", "Safari/"} {
		if strings.Contains(ua, b) {
			return os + " · " + strings.Trim(strings.Replace(b, "Edg/", "Edge", 1), "/")
		}
	}
	return os
}

func (s *Server) handlePasskeys(w http.ResponseWriter, r *http.Request, u *User) error {
	rows, err := s.db.Query(`SELECT id, name, created_at, last_used FROM passkeys WHERE user_id=? ORDER BY created_at`, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	type pk struct {
		ID        string `json:"id"`
		Name      string `json:"name"`
		CreatedAt int64  `json:"createdAt"`
		LastUsed  int64  `json:"lastUsed,omitempty"`
	}
	out := []pk{}
	for rows.Next() {
		var x pk
		if rows.Scan(&x.ID, &x.Name, &x.CreatedAt, &x.LastUsed) == nil {
			out = append(out, x)
		}
	}
	writeJSON(w, 200, out)
	return rows.Err()
}

func (s *Server) handleDeletePasskey(w http.ResponseWriter, r *http.Request, u *User) error {
	res, err := s.db.Exec(`DELETE FROM passkeys WHERE id=? AND user_id=?`, r.PathValue("id"), u.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) handlePasskeyLoginBegin(w http.ResponseWriter, r *http.Request) error {
	if !s.limiter.allow("pkbegin:"+clientIP(r), 60, 15*time.Minute) {
		return errf(429, "rate_limited", "too many tries, wait a few minutes")
	}
	writeJSON(w, 200, map[string]any{
		"challenge":        newChallenge("login", 0),
		"rpId":             rpID(r),
		"timeout":          120000,
		"userVerification": "preferred",
		"allowCredentials": []any{},
	})
	return nil
}

func (s *Server) handlePasskeyLoginFinish(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		ID                string `json:"id"`
		ClientDataJSON    string `json:"clientDataJSON"`
		AuthenticatorData string `json:"authenticatorData"`
		Signature         string `json:"signature"`
		UserHandle        string `json:"userHandle"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if !s.limiter.allow("pklogin:"+clientIP(r), 30, 15*time.Minute) {
		return errf(429, "rate_limited", "too many tries, wait a few minutes")
	}
	bad := errf(401, "passkey_invalid", "this passkey could not sign you in")
	cdRaw, e1 := b64url.DecodeString(req.ClientDataJSON)
	adRaw, e2 := b64url.DecodeString(req.AuthenticatorData)
	sig, e3 := b64url.DecodeString(req.Signature)
	if e1 != nil || e2 != nil || e3 != nil {
		return bad
	}
	challenge, err := checkClientData(cdRaw, r, "webauthn.get")
	if err != nil {
		return err
	}
	if _, ok := takeChallenge(challenge, "login"); !ok {
		return errf(400, "passkey_expired", "this took too long, try again")
	}
	var uid int64
	var key []byte
	var count uint32
	if s.db.QueryRow(`SELECT user_id, public_key, sign_count FROM passkeys WHERE id=?`, req.ID).Scan(&uid, &key, &count) != nil {
		return bad
	}
	if req.UserHandle != "" && req.UserHandle != userHandle(uid) {
		return bad
	}
	ad, err := parseAuthData(adRaw, false)
	want := sha256.Sum256([]byte(rpID(r)))
	if err != nil || !bytes.Equal(ad.rpHash, want[:]) || ad.flags&0x01 == 0 {
		return bad
	}
	h := sha256.Sum256(cdRaw)
	if !verifySignature(key, append(append([]byte{}, adRaw...), h[:]...), sig) {
		return bad
	}
	// A counter that goes backwards means a copied key.
	if count > 0 && ad.count > 0 && ad.count <= count {
		return bad
	}
	s.db.Exec(`UPDATE passkeys SET sign_count=?, last_used=? WHERE id=?`, ad.count, nowMs(), req.ID)
	u, err := s.userByID(uid)
	if err != nil || u.Deleted {
		return bad
	}
	if u.Banned {
		return errf(403, "banned", "this account has been suspended")
	}
	if err := s.newSession(w, r, u); err != nil {
		return err
	}
	s.loginAlert(u, r, "passkey")
	return nil
}
