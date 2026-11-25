package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// callSess runs an authed handler as one of the person's devices (a session id).
func callSess(t *testing.T, s *Server, fn func(http.ResponseWriter, *http.Request, *User) error, uid, sid int64, method, body string, vals map[string]string) (int, any) {
	t.Helper()
	r := httptest.NewRequest(method, "/x", strings.NewReader(body))
	for k, v := range vals {
		r.SetPathValue(k, v)
	}
	r = r.WithContext(context.WithValue(r.Context(), ctxSession, sid))
	w := httptest.NewRecorder()
	u, err := s.userByID(uid)
	if err != nil {
		t.Fatal(err)
	}
	if err := fn(w, r, u); err != nil {
		if e, ok := err.(*apiError); ok {
			return e.Status, map[string]any{"error": e.Code}
		}
		t.Fatal(err)
	}
	var out any
	json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

// callPublic runs a handler that needs no sign-in.
func callPublic(t *testing.T, s *Server, fn func(http.ResponseWriter, *http.Request) error, host, body string) (int, map[string]any) {
	t.Helper()
	r := httptest.NewRequest("POST", "http://"+host+"/x", strings.NewReader(body))
	r.Host = host
	w := httptest.NewRecorder()
	if err := fn(w, r); err != nil {
		if e, ok := err.(*apiError); ok {
			return e.Status, map[string]any{"error": e.Code}
		}
		t.Fatal(err)
	}
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func TestPrivacyRulesExceptionsAndForwards(t *testing.T) {
	s, chat := newChatTestServer(t) // 1 owner and 2 sara share a private chat
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at, avatar, last_seen) VALUES('omid','Omid','x',0,'pic',5)`)
	s.db.Exec(`UPDATE users SET avatar='pic', last_seen=5 WHERE id IN (1,2)`)
	see := func(owner, viewer int64) *User {
		u, _ := s.userByID(owner)
		return s.public(u, viewer)
	}
	// Owner: last seen for people they wrote to; photo for nobody except Omid.
	call(t, s, s.handlePrivacy, 1, "PUT", "/x", `{"rules":{"lastSeen":"contacts","photo":"nobody","groups":"nobody","forwards":"nobody"},
		"exceptions":{"photo":[{"userId":3,"allow":true}]}}`, nil)
	if p := see(1, 2); p.LastSeen != 0 || p.Avatar != "" {
		t.Fatalf("before writing to Sara she saw %v", p)
	}
	s.insertMessage(chat, 1, "text", "hi", "", 0, "")
	if p := see(1, 2); p.LastSeen != 5 || p.Avatar != "" {
		t.Fatalf("a contact's view: %+v", p)
	}
	if p := see(1, 3); p.Avatar != "pic" || p.LastSeen != 0 {
		t.Fatalf("the photo exception: %+v", p)
	}
	// It works both ways: the owner hides it from Omid, so the owner does not see Omid's either.
	if p := see(3, 1); p.LastSeen != 0 || !p.LastSeenHidden {
		t.Fatalf("hiding my last seen still showed others': %+v", p)
	}
	if p := see(2, 1); p.LastSeen != 5 {
		t.Fatalf("someone I show it to stays visible: %+v", p)
	}
	// Nobody may add the owner to a group: refused when adding, left out when creating.
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at) VALUES('group','G',2,0)`)
	gid, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,2,'owner',0)`, gid)
	if code, _ := call(t, s, s.handleAddMember, 2, "POST", "/x", `{"userId":1}`, map[string]string{"id": itoa(gid)}); code != 403 {
		t.Fatalf("added against their privacy: %d", code)
	}
	_, room := call(t, s, s.handleCreateRoom, 2, "POST", "/x", `{"type":"group","title":"New","members":[1,3]}`, nil)
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM chat_members WHERE chat_id=?`, int64(room["id"].(float64))).Scan(&n)
	if n != 2 {
		t.Fatalf("room members %d (want Sara and Omid)", n)
	}
	// Forwards of the owner's message carry no link to them; Sara's do.
	m, _ := s.insertMessage(chat, 1, "text", "secret plan", "", 0, "")
	m2, _ := s.insertMessage(chat, 2, "text", "ok", "", 0, "")
	sv, _, _ := s.ensureDirect(2, 2)
	call(t, s, s.handleForward, 2, "POST", "/x", `{"ids":[`+itoa(m.ID)+`,`+itoa(m2.ID)+`],"to":[`+itoa(sv)+`]}`, nil)
	var u1, u2 int64
	s.db.QueryRow(`SELECT fwd_user FROM messages WHERE chat_id=? AND text='secret plan'`, sv).Scan(&u1)
	s.db.QueryRow(`SELECT fwd_user FROM messages WHERE chat_id=? AND text='ok'`, sv).Scan(&u2)
	if u1 != 0 || u2 != 2 {
		t.Fatalf("forward links: %d %d", u1, u2)
	}
	// A protected chat's messages are not forwarded at all.
	call(t, s, s.handleProtect, 2, "PATCH", "/x", `{"on":true}`, map[string]string{"id": itoa(chat)})
	_, out := call(t, s, s.handleForward, 2, "POST", "/x", `{"ids":[`+itoa(m2.ID)+`],"to":[`+itoa(sv)+`]}`, nil)
	if out["count"] != nil && out["count"].(float64) != 0 {
		t.Fatalf("a protected message was forwarded: %v", out)
	}
}

func TestTwoStepLoginAlertsSessionsAndDeletion(t *testing.T) {
	s, _ := newChatTestServer(t)
	hash, _ := bcrypt.GenerateFromPassword([]byte("secret-pass"), bcrypt.MinCost)
	s.db.Exec(`UPDATE users SET password_hash=? WHERE id=1`, string(hash))
	login := func(body string) (int, map[string]any) {
		return callPublic(t, s, s.handleLogin, "chat.local", body)
	}
	if code, _ := login(`{"username":"owner","password":"secret-pass"}`); code != 200 {
		t.Fatalf("login: %d", code)
	}
	// Two-step verification: set up, then a password alone is not enough.
	_, setup := call(t, s, s.handle2FASetup, 1, "POST", "/x", "", nil)
	secret := setup["secret"].(string)
	if !strings.HasPrefix(setup["uri"].(string), "otpauth://totp/") {
		t.Fatalf("uri %v", setup["uri"])
	}
	if code, _ := call(t, s, s.handle2FAEnable, 1, "POST", "/x", `{"code":"000000"}`, nil); code != 400 {
		t.Fatal("a wrong code turned it on")
	}
	now := totpCode(secret, time.Now().Unix()/totpStep)
	_, en := call(t, s, s.handle2FAEnable, 1, "POST", "/x", `{"code":"`+now+`"}`, nil)
	codes := en["codes"].([]any)
	if len(codes) != 10 {
		t.Fatalf("recovery codes %v", en)
	}
	if _, out := login(`{"username":"owner","password":"secret-pass"}`); out["error"] != "2fa_required" {
		t.Fatalf("password alone: %v", out)
	}
	if _, out := login(`{"username":"owner","password":"secret-pass","code":"123456"}`); out["error"] != "2fa_invalid" {
		t.Fatalf("wrong code: %v", out)
	}
	s.limiter = newLimiter()
	if code, _ := login(`{"username":"owner","password":"secret-pass","code":"` + totpCode(secret, time.Now().Unix()/totpStep) + `"}`); code != 200 {
		t.Fatal("a right code did not sign in")
	}
	rc := codes[0].(string)
	if code, _ := login(`{"username":"owner","password":"secret-pass","code":"` + rc + `"}`); code != 200 {
		t.Fatal("a recovery code did not sign in")
	}
	if _, out := login(`{"username":"owner","password":"secret-pass","code":"` + rc + `"}`); out["error"] != "2fa_invalid" {
		t.Fatal("a recovery code worked twice")
	}
	// Every sign-in after the first was announced by the server's account.
	var alerts int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE kind='system' AND text='login_alert'`).Scan(&alerts)
	if alerts != 2 {
		t.Fatalf("login alerts %d", alerts)
	}
	if sys, _ := s.userByUsername("system"); sys == nil || !s.public(sys, 1).Official {
		t.Fatal("the service account is not marked")
	}
	// A shorter sign-in lifetime of my own.
	call(t, s, s.handleSecurity, 1, "PUT", "/x", `{"sessionDays":7}`, nil)
	tok := randomToken(16)
	s.db.Exec(`INSERT INTO sessions(token_hash, user_id, created_at, last_used) VALUES(?,1,0,?)`, sha256Hex(tok), nowMs()-8*86400_000)
	if _, _, err := s.authenticate(tok); err == nil {
		t.Fatal("an 8-day-old sign-in survived a 7-day limit")
	}
	// Deleting the account: the group passes on, the name is freed, sign-ins end.
	res, _ := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at) VALUES('group','G',1,0)`)
	gid, _ := res.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0),(?,2,'member',1)`, gid, gid)
	if code, _ := call(t, s, s.handleDeleteAccount, 1, "POST", "/x", `{"password":"nope"}`, nil); code != 403 {
		t.Fatal("deleted with a wrong password")
	}
	call(t, s, s.handleDeleteAccount, 1, "POST", "/x", `{"password":"secret-pass"}`, nil)
	u, _ := s.userByID(1)
	var role string
	var sessions int
	s.db.QueryRow(`SELECT role FROM chat_members WHERE chat_id=? AND user_id=2`, gid).Scan(&role)
	s.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE user_id=1`).Scan(&sessions)
	if !u.Deleted || u.Username == "owner" || role != "owner" || sessions != 0 {
		t.Fatalf("after deletion: %+v role=%s sessions=%d", u, role, sessions)
	}
	// Accounts that asked to go after months away are removed by housekeeping.
	s.db.Exec(`UPDATE users SET auto_delete_months=1, last_seen=0, created_at=0 WHERE id=2`)
	s.autoDeleteAccounts()
	if u, _ := s.userByID(2); !u.Deleted {
		t.Fatal("an inactive account that asked to be deleted stayed")
	}
}

func TestReportsAndAntiSpam(t *testing.T) {
	s, gid := newGroupServer(t)
	gv := map[string]string{"id": itoa(gid)}
	s.db.Exec(`UPDATE users SET is_admin=1 WHERE id=1`)
	bad, _ := s.insertMessage(gid, 3, "text", "buy now", "", 0, "")
	if code, _ := call(t, s, s.handleReport, 2, "POST", "/x", `{"type":"message","id":`+itoa(bad.ID)+`,"reason":"spam"}`, nil); code != 201 {
		t.Fatal("report refused")
	}
	_, list := callList(t, s, s.handleAdminReports, 1, nil)
	if len(list) != 1 || list[0]["message"] == nil {
		t.Fatalf("queue: %v", list)
	}
	rid := itoa(int64(list[0]["id"].(float64)))
	call(t, s, s.handleResolveReport, 1, "POST", "/x", `{"action":"delete_message","response":"Removed, thanks"}`, map[string]string{"id": rid})
	if _, err := s.messageByID(bad.ID); err == nil {
		t.Fatal("the reported message stayed")
	}
	var notes int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE kind='system' AND text='report_reviewed'`).Scan(&notes)
	if notes != 1 {
		t.Fatal("the reporter heard nothing")
	}

	// Anti-spam: a check for people joining by themselves, no links for a day, banned words, flood.
	call(t, s, s.handleGroupSettings, 1, "PATCH", "/x", `{"antiSpam":{"captcha":true,"newbieHours":24,"flood":true,"words":["Casino"]}}`, gv)
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('nima','Nima','x',0)`)
	if err := s.addMember(gid, 4, 4); err != nil {
		t.Fatal(err)
	}
	send := func(uid int64, text string) int {
		code, _ := call(t, s, s.handleSendMessage, uid, "POST", "/x", `{"text":"`+text+`"}`, gv)
		return code
	}
	if send(4, "hello") != 403 {
		t.Fatal("wrote before the check")
	}
	_, q := call(t, s, s.handleCaptcha, 4, "GET", "/x", "", gv)
	v, _ := s.local().captchas.Load(itoa(gid) + ":4")
	if q["fa"] == nil || len(q["options"].([]any)) != 4 {
		t.Fatalf("captcha %v", q)
	}
	call(t, s, s.handleCaptcha, 4, "POST", "/x", `{"answer":"`+v.(*captchaState).answer+`"}`, gv)
	if send(4, "hello") != 201 {
		t.Fatal("still blocked after the check")
	}
	if send(4, "see https://spam.example") != 403 {
		t.Fatal("a newcomer sent a link")
	}
	if send(2, "best casino ever") != 403 {
		t.Fatal("a banned word went through")
	}
	s.db.Exec(`UPDATE chat_members SET joined_at=0 WHERE chat_id=? AND user_id=4`, gid)
	stopped := false
	for i := 0; i < 6; i++ {
		if send(4, "flood") == 429 {
			stopped = true
		}
	}
	if !stopped {
		t.Fatal("flood was not stopped")
	}
	if send(4, "again") != 403 {
		t.Fatal("the flooder was not restricted")
	}
}

// ---------------------------------------------------------------------------- passkeys

func cborHead(major byte, n int) []byte {
	switch {
	case n < 24:
		return []byte{major<<5 | byte(n)}
	case n < 256:
		return []byte{major<<5 | 24, byte(n)}
	default:
		return []byte{major<<5 | 25, byte(n >> 8), byte(n)}
	}
}

func cborInt(v int) []byte {
	if v >= 0 {
		return cborHead(0, v)
	}
	return cborHead(1, -1-v)
}

func cborBytes(b []byte) []byte { return append(cborHead(2, len(b)), b...) }
func cborText(s string) []byte  { return append(cborHead(3, len(s)), s...) }

func TestPasskeyRegisterAndSignIn(t *testing.T) {
	s, _ := newChatTestServer(t)
	host := "chat.local"
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	x, y := key.PublicKey.X.FillBytes(make([]byte, 32)), key.PublicKey.Y.FillBytes(make([]byte, 32))
	cose := append(cborHead(5, 5), cborInt(1)...)
	cose = append(cose, cborInt(2)...)
	cose = append(cose, cborInt(3)...)
	cose = append(cose, cborInt(-7)...)
	cose = append(cose, cborInt(-1)...)
	cose = append(cose, cborInt(1)...)
	cose = append(cose, cborInt(-2)...)
	cose = append(cose, cborBytes(x)...)
	cose = append(cose, cborInt(-3)...)
	cose = append(cose, cborBytes(y)...)
	rp := sha256.Sum256([]byte(host))
	credID := []byte("credential-0001")
	var ad bytes.Buffer
	ad.Write(rp[:])
	ad.WriteByte(0x45) // user present, verified, attested credential
	binary.Write(&ad, binary.BigEndian, uint32(0))
	ad.Write(make([]byte, 16))
	binary.Write(&ad, binary.BigEndian, uint16(len(credID)))
	ad.Write(credID)
	ad.Write(cose)
	att := append(cborHead(5, 3), cborText("fmt")...)
	att = append(att, cborText("none")...)
	att = append(att, cborText("attStmt")...)
	att = append(att, cborHead(5, 0)...)
	att = append(att, cborText("authData")...)
	att = append(att, cborBytes(ad.Bytes())...)
	enc := base64.RawURLEncoding.EncodeToString

	// Register: the challenge comes from the server and must come back in the client data.
	reg := func(origin string) (int, any) {
		r := httptest.NewRequest("POST", "http://"+host+"/x", nil)
		r.Host = host
		w := httptest.NewRecorder()
		u, _ := s.userByID(1)
		s.handlePasskeyRegisterBegin(w, r, u)
		var opts map[string]any
		json.Unmarshal(w.Body.Bytes(), &opts)
		cd, _ := json.Marshal(map[string]string{"type": "webauthn.create", "challenge": opts["challenge"].(string), "origin": origin})
		body, _ := json.Marshal(map[string]string{"id": enc(credID), "clientDataJSON": enc(cd), "attestationObject": enc(att)})
		r2 := httptest.NewRequest("POST", "http://"+host+"/x", bytes.NewReader(body))
		r2.Host = host
		w2 := httptest.NewRecorder()
		if err := s.handlePasskeyRegisterFinish(w2, r2, u); err != nil {
			return err.(*apiError).Status, nil
		}
		return w2.Code, nil
	}
	if code, _ := reg("http://evil.example"); code != 400 {
		t.Fatal("a passkey made for another site was accepted")
	}
	if code, _ := reg("http://" + host); code != 201 {
		t.Fatalf("register: %d", code)
	}
	// Sign in with it, and a forged signature fails.
	signIn := func(forge bool, count uint32) (int, map[string]any) {
		_, begin := callPublic(t, s, s.handlePasskeyLoginBegin, host, "")
		cd, _ := json.Marshal(map[string]string{"type": "webauthn.get", "challenge": begin["challenge"].(string), "origin": "http://" + host})
		var a bytes.Buffer
		a.Write(rp[:])
		a.WriteByte(0x05)
		binary.Write(&a, binary.BigEndian, count)
		h := sha256.Sum256(cd)
		digest := sha256.Sum256(append(a.Bytes(), h[:]...))
		sig, _ := ecdsa.SignASN1(rand.Reader, key, digest[:])
		if forge {
			sig[len(sig)-1] ^= 1
		}
		body, _ := json.Marshal(map[string]string{"id": enc(credID), "clientDataJSON": enc(cd), "authenticatorData": enc(a.Bytes()),
			"signature": enc(sig), "userHandle": userHandle(1)})
		return callPublic(t, s, s.handlePasskeyLoginFinish, host, string(body))
	}
	if code, _ := signIn(true, 1); code != 401 {
		t.Fatal("a forged signature signed in")
	}
	code, out := signIn(false, 5)
	if code != 200 || out["token"] == nil {
		t.Fatalf("passkey sign-in: %d %v", code, out)
	}
	if code, _ := signIn(false, 5); code != 401 {
		t.Fatal("a repeated counter (a cloned key) signed in")
	}
}

// ---------------------------------------------------------------------------- secret chats

func TestSecretChatRelay(t *testing.T) {
	s, _ := newChatTestServer(t)
	key := func() string {
		k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		b := append([]byte{4}, append(k.PublicKey.X.FillBytes(make([]byte, 32)), k.PublicKey.Y.FillBytes(make([]byte, 32))...)...)
		return base64.StdEncoding.EncodeToString(b)
	}
	// Owner on device 11 asks Sara; any of Sara's devices may take it, then only that one sees it.
	_, c := callSess(t, s, s.handleNewSecret, 1, 11, "POST", `{"userId":2,"key":"`+key()+`"}`, nil)
	id := itoa(int64(c.(map[string]any)["id"].(float64)))
	iv := map[string]string{"id": id}
	_, list := callSess(t, s, s.handleSecretChats, 2, 21, "GET", "", nil)
	if l := list.([]any); len(l) != 1 || l[0].(map[string]any)["forMe"] != true {
		t.Fatalf("request for Sara: %v", list)
	}
	if code, _ := callSess(t, s, s.handleSecretSend, 1, 11, "POST", `{"body":"x"}`, iv); code != 400 {
		t.Fatal("sent before it was accepted")
	}
	callSess(t, s, s.handleAcceptSecret, 2, 21, "POST", `{"key":"`+key()+`"}`, iv)
	if code, _ := callSess(t, s, s.handleAcceptSecret, 2, 22, "POST", `{"key":"`+key()+`"}`, iv); code != 409 {
		t.Fatal("a second device took the same chat")
	}
	if _, l := callSess(t, s, s.handleSecretChats, 2, 22, "GET", "", nil); len(l.([]any)) != 0 {
		t.Fatal("Sara's other device still sees it")
	}
	callSess(t, s, s.handleSecretSend, 1, 11, "POST", `{"body":"ciphertext-1"}`, iv)
	if code, _ := callSess(t, s, s.handleSecretInbox, 2, 22, "GET", "", iv); code != 404 {
		t.Fatal("another device read the inbox")
	}
	_, inbox := callSess(t, s, s.handleSecretInbox, 2, 21, "GET", "", iv)
	msgs := inbox.([]any)
	if len(msgs) != 1 || msgs[0].(map[string]any)["body"] != "ciphertext-1" {
		t.Fatalf("inbox %v", inbox)
	}
	mid := itoa(int64(msgs[0].(map[string]any)["id"].(float64)))
	callSess(t, s, s.handleSecretAck, 2, 21, "POST", `{"ids":[`+mid+`]}`, iv)
	var left int
	s.db.QueryRow(`SELECT COUNT(*) FROM secret_messages`).Scan(&left)
	if left != 0 {
		t.Fatal("the server kept a delivered secret message")
	}
	callSess(t, s, s.handleCloseSecret, 2, 21, "DELETE", "", iv)
	if code, _ := callSess(t, s, s.handleSecretSend, 1, 11, "POST", `{"body":"y"}`, iv); code != 400 {
		t.Fatal("sent into a closed secret chat")
	}
}

func TestSecretFilesAndMapTiles(t *testing.T) {
	s, _ := newChatTestServer(t)
	key := func() string {
		k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		b := append([]byte{4}, append(k.PublicKey.X.FillBytes(make([]byte, 32)), k.PublicKey.Y.FillBytes(make([]byte, 32))...)...)
		return base64.StdEncoding.EncodeToString(b)
	}
	_, c := callSess(t, s, s.handleNewSecret, 1, 11, "POST", `{"userId":2,"key":"`+key()+`"}`, nil)
	iv := map[string]string{"id": itoa(int64(c.(map[string]any)["id"].(float64)))}
	callSess(t, s, s.handleAcceptSecret, 2, 21, "POST", `{"key":"`+key()+`"}`, iv)

	// The sender's encrypted upload goes once the other device has it; nothing else of theirs can.
	for _, m := range [][2]string{{"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", secretFileName}, {"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "holiday.jpg"}} {
		s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, created_at) VALUES(?,1,'file','application/octet-stream',?,10,0)`, m[0], m[1])
	}
	if code, out := callSess(t, s, s.handleSecretMediaDone, 2, 21, "POST", `{"mediaId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`, iv); code != 403 {
		_, err := s.mediaByID("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
		t.Fatalf("a secret chat removed an ordinary file: %d %v (%v)", code, out, err)
	}
	if code, _ := callSess(t, s, s.handleSecretMediaDone, 2, 22, "POST", `{"mediaId":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}`, iv); code != 404 {
		t.Fatal("another device of the receiver removed the file")
	}
	if code, _ := callSess(t, s, s.handleSecretMediaDone, 2, 21, "POST", `{"mediaId":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}`, iv); code != 200 {
		t.Fatal("the receiving device could not drop the delivered file")
	}
	if _, err := s.mediaByID("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"); err == nil {
		if m, _ := s.mediaByID("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"); !m.Expired {
			t.Fatal("the delivered encrypted file is still served")
		}
	}

	// Map tiles: fetched once from the provider, then served from the server's disk.
	hits := 0
	png := []byte("\x89PNG\r\n\x1a\nfake-tile")
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "image/png")
		w.Write(png)
	}))
	defer up.Close()
	st := s.cfg()
	st.MapTiles = up.URL + "/{z}/{x}/{y}.png"
	s.settings.Store(&st)
	s.opts.DataDir = t.TempDir()
	get := func(z, x, y string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/map/"+z+"/"+x+"/"+y, nil)
		r.SetPathValue("z", z)
		r.SetPathValue("x", x)
		r.SetPathValue("y", y)
		w := httptest.NewRecorder()
		s.handleMapTile(w, r)
		return w
	}
	for i := 0; i < 2; i++ {
		if w := get("3", "4", "2"); w.Code != 200 || !bytes.Equal(w.Body.Bytes(), png) {
			t.Fatalf("tile: %d %q", w.Code, w.Body.String())
		}
	}
	if hits != 1 {
		t.Fatalf("the provider was asked %d times for one tile", hits)
	}
	if w := get("3", "8", "2"); w.Code != 404 {
		t.Fatal("a tile outside the world was fetched")
	}
	st.MapTiles = ""
	s.settings.Store(&st)
	if w := get("3", "4", "2"); w.Code != 404 {
		t.Fatal("the map answered while turned off")
	}
	if !validMapTiles("") || validMapTiles("ftp://x/{z}/{x}/{y}") || validMapTiles("https://x/tiles") {
		t.Fatal("map tile address check")
	}
}
