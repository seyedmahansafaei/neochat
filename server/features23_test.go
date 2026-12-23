package main

import (
	"archive/zip"
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func botCall(t *testing.T, s *Server, token, method, body string) map[string]any {
	t.Helper()
	r := httptest.NewRequest("POST", "/bot"+token+"/"+method, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, r)
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	return out
}

func TestFoldersNotesBusinessAndQuickReplies(t *testing.T) {
	s, gid := newGroupServer(t)
	code, _ := call(t, s, s.handleFolders, 1, "PUT", "/x", `[{"title":"Work","types":["group"],"include":[5],"unread":true},{"title":"  "}]`, nil)
	if code != 400 {
		t.Fatal("a folder without a name was kept")
	}
	call(t, s, s.handleFolders, 1, "PUT", "/x", `[{"title":"Work","types":["group","nonsense"],"include":[`+itoa(gid)+`],"noMuted":true}]`, nil)
	_, list := callList(t, s, s.handleFolders, 1, nil)
	if len(list) != 1 || list[0]["title"] != "Work" || len(list[0]["types"].([]any)) != 1 || list[0]["noMuted"] != true {
		t.Fatalf("folders: %v", list)
	}

	// A note, a private name and a birthday about someone; my own birthday seen by my contacts.
	if code, _ := call(t, s, s.handleSaveContact, 1, "PUT", "/x", `{"name":"Sara (design)","birthday":"13-40"}`, map[string]string{"id": "2"}); code != 400 {
		t.Fatal("bad birthday accepted")
	}
	call(t, s, s.handleSaveContact, 1, "PUT", "/x", `{"name":"Sara (design)","note":"likes tea","birthday":"03-21"}`, map[string]string{"id": "2"})
	s.ensureDirect(1, 2)
	dm, _, _ := s.ensureDirect(1, 2)
	s.insertMessage(dm, 2, "text", "hi", "", 0, "")
	s.insertMessage(dm, 1, "text", "hello", "", 0, "")
	call(t, s, s.handleMyBirthday, 2, "PUT", "/x", `{"birthday":"1995-07-01"}`, nil)
	_, notes := call(t, s, s.handleContactNotes, 1, "GET", "/x", "", nil)
	if n := notes["notes"].([]any); len(n) != 1 || n[0].(map[string]any)["note"] != "likes tea" {
		t.Fatalf("notes: %v", notes)
	}
	if b := notes["birthdays"].([]any); len(b) != 1 || b[0].(map[string]any)["birthday"] != "1995-07-01" {
		t.Fatalf("birthdays: %v", notes)
	}

	// A support account greets a newcomer once and answers outside its hours.
	call(t, s, s.handleBusiness, 3, "PUT", "/x", `{"greeting":{"on":true,"text":"Welcome! We reply within a day."},"away":{"on":true,"text":"We're closed now.","mode":"always"}}`, nil)
	chat, _, _ := s.ensureDirect(2, 3)
	send := func() {
		call(t, s, s.handleSendMessage, 2, "POST", "/x", `{"text":"hello?"}`, map[string]string{"id": itoa(chat)})
		time.Sleep(150 * time.Millisecond)
	}
	send()
	send()
	var greet, away int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND sender_id=3 AND text LIKE 'Welcome%'`, chat).Scan(&greet)
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND sender_id=3 AND text LIKE 'We''re closed%'`, chat).Scan(&away)
	if greet != 1 || away != 1 {
		t.Fatalf("greeting %d away %d", greet, away)
	}

	call(t, s, s.handleQuickReplies, 1, "PUT", "/x", `[{"shortcut":"/hours","text":"We're open 9–5."},{"shortcut":"price","text":"See the list."}]`, nil)
	_, qr := callList(t, s, s.handleQuickReplies, 1, nil)
	if len(qr) != 2 || qr[0]["shortcut"] != "hours" {
		t.Fatalf("quick replies: %v", qr)
	}
}

func TestBotsWebhooksAndCallbacks(t *testing.T) {
	s, gid := newGroupServer(t)
	if code, _ := call(t, s, s.handleCreateBot, 1, "POST", "/x", `{"name":"Weather","username":"weather"}`, nil); code != 400 {
		t.Fatal("a bot username must end in bot")
	}
	_, created := call(t, s, s.handleCreateBot, 1, "POST", "/x", `{"name":"Weather","username":"weather_bot"}`, nil)
	token := created["token"].(string)
	botID := int64(created["id"].(float64))
	if me := botCall(t, s, token, "getMe", ""); me["ok"] != true || me["result"].(map[string]any)["username"] != "weather_bot" {
		t.Fatalf("getMe: %v", me)
	}
	if bad := botCall(t, s, "1:wrong", "getMe", ""); bad["ok"] != false || bad["error_code"].(float64) != 401 {
		t.Fatalf("bad token: %v", bad)
	}

	// Someone writes to the bot; the bot reads it with getUpdates and answers with a button.
	dm, _, _ := s.ensureDirect(2, botID)
	call(t, s, s.handleSendMessage, 2, "POST", "/x", `{"text":"/start"}`, map[string]string{"id": itoa(dm)})
	time.Sleep(100 * time.Millisecond)
	up := botCall(t, s, token, "getUpdates", `{"timeout":2}`)
	res := up["result"].([]any)
	if len(res) != 1 {
		t.Fatalf("updates: %v", up)
	}
	msg := res[0].(map[string]any)["message"].(map[string]any)
	if msg["text"] != "/start" || msg["chat"].(map[string]any)["type"] != "private" || msg["entities"] == nil {
		t.Fatalf("update: %v", msg)
	}
	chatID := itoa(int64(msg["chat"].(map[string]any)["id"].(float64)))
	sent := botCall(t, s, token, "sendMessage", `{"chat_id":`+chatID+`,"text":"Pick a city","reply_markup":{"inline_keyboard":[[{"text":"Tehran","callback_data":"thr"}]]}}`)
	if sent["ok"] != true {
		t.Fatalf("send: %v", sent)
	}
	mid := int64(sent["result"].(map[string]any)["message_id"].(float64))
	m, _ := s.messageByID(mid)
	if !strings.Contains(string(m.Markup), "Tehran") {
		t.Fatal("buttons lost")
	}
	// The person taps the button; the bot gets a callback query and answers it.
	upd := int64(res[0].(map[string]any)["update_id"].(float64))
	_, cb := call(t, s, s.handleBotCallback, 2, "POST", "/x", `{"data":"thr"}`, map[string]string{"id": itoa(mid)})
	up = botCall(t, s, token, "getUpdates", `{"offset":`+itoa(upd+1)+`}`)
	q := up["result"].([]any)[0].(map[string]any)["callback_query"].(map[string]any)
	if q["data"] != "thr" || q["id"] != cb["id"] {
		t.Fatalf("callback: %v", q)
	}
	if a := botCall(t, s, token, "answerCallbackQuery", `{"callback_query_id":"`+cb["id"].(string)+`","text":"Sunny"}`); a["ok"] != true {
		t.Fatalf("answer: %v", a)
	}
	// Sending to the person's id (not the chat's) works too, like Telegram's private chats.
	if r := botCall(t, s, token, "sendMessage", `{"chat_id":2,"text":"hi"}`); r["ok"] != true {
		t.Fatalf("by user id: %v", r)
	}
	// In a group the bot only hears commands, mentions and replies.
	s.addMember(gid, 1, botID)
	s.insertMessage(gid, 2, "text", "just chatting", "", 0, "")
	s.insertMessage(gid, 2, "text", "hey @weather_bot", "", 0, "")
	time.Sleep(100 * time.Millisecond)
	var queued int
	s.db.QueryRow(`SELECT COUNT(*) FROM bot_updates WHERE bot_id=? AND payload LIKE '%weather_bot%' AND payload LIKE '%"supergroup"%'`, botID).Scan(&queued)
	if queued != 1 {
		t.Fatalf("group updates: %d", queued)
	}
	// With a webhook, updates are posted to it.
	got := make(chan string, 4)
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got <- r.Header.Get("X-Telegram-Bot-Api-Secret-Token") + "|" + string(b)
	}))
	defer hook.Close()
	st := *s.settings.Load() // a copy: earlier messages may still be reading the settings
	st.LinkPreviews = "all"  // the test webhook is on this machine
	s.settings.Store(&st)
	botCall(t, s, token, "setWebhook", `{"url":"`+hook.URL+`","secret_token":"s3cret","drop_pending_updates":true}`)
	if g := botCall(t, s, token, "getUpdates", ""); g["ok"] != false {
		t.Fatal("getUpdates worked with a webhook set")
	}
	call(t, s, s.handleSendMessage, 2, "POST", "/x", `{"text":"/weather"}`, map[string]string{"id": itoa(dm)})
	select {
	case v := <-got:
		if !strings.HasPrefix(v, "s3cret|") || !strings.Contains(v, "/weather") {
			t.Fatalf("webhook: %s", v)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("webhook not called")
	}

	// A channel's incoming webhook posts what it receives.
	res2, _ := s.db.Exec(`INSERT INTO chats(type, title, owner_id, created_at) VALUES('channel','Alerts',1,0)`)
	ch, _ := res2.LastInsertId()
	s.db.Exec(`INSERT INTO chat_members(chat_id,user_id,role,joined_at) VALUES(?,1,'owner',0),(?,2,'member',0)`, ch, ch)
	if code, _ := call(t, s, s.handleChatWebhooks, 2, "POST", "/x", `{"name":"CI"}`, map[string]string{"id": itoa(ch)}); code != 403 {
		t.Fatal("a member made a webhook")
	}
	_, hooks := callList(t, s, s.handleChatWebhooks, 1, map[string]string{"id": itoa(ch)})
	if len(hooks) != 0 {
		t.Fatal("unexpected hooks")
	}
	r := httptest.NewRequest("POST", "/x", strings.NewReader(`{"name":"CI"}`))
	r.SetPathValue("id", itoa(ch))
	w := httptest.NewRecorder()
	u1, _ := s.userByID(1)
	s.handleChatWebhooks(w, r, u1)
	var hl []map[string]any
	json.Unmarshal(w.Body.Bytes(), &hl)
	tok := hl[0]["url"].(string)[strings.LastIndex(hl[0]["url"].(string), "/")+1:]
	hr := httptest.NewRequest("POST", "/hooks/"+tok, strings.NewReader(`{"text":"Disk 91% on db-1"}`))
	hr.Header.Set("Content-Type", "application/json")
	hw := httptest.NewRecorder()
	s.routes().ServeHTTP(hw, hr)
	var posted int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE chat_id=? AND text='Disk 91% on db-1' AND author='CI'`, ch).Scan(&posted)
	if hw.Code != 200 || posted != 1 {
		t.Fatalf("incoming webhook: %d %s", hw.Code, hw.Body.String())
	}
}

func TestExportAndTelegramImport(t *testing.T) {
	s, gid := newGroupServer(t)
	s.insertMessage(gid, 1, "text", "first", "", 0, "")
	s.insertMessage(gid, 2, "text", "second <b>", "", 0, "")
	_, start := call(t, s, s.handleExportStart, 2, "POST", "/x", `{"format":"html"}`, map[string]string{"id": itoa(gid)})
	link := start["url"].(string)
	r := httptest.NewRequest("GET", link, nil)
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, r)
	zr, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		t.Fatalf("export zip: %v %s", err, w.Body.String())
	}
	f, _ := zr.Open("messages.html")
	page, _ := io.ReadAll(f)
	if !strings.Contains(string(page), "second &lt;b&gt;") {
		t.Fatal("export misses messages")
	}
	// The address works once.
	w2 := httptest.NewRecorder()
	s.routes().ServeHTTP(w2, httptest.NewRequest("GET", link, nil))
	if w2.Code != 404 {
		t.Fatal("export link reused")
	}

	// A Telegram Desktop export: text with formatting parts, a reply, a photo.
	var zbuf bytes.Buffer
	zw := zip.NewWriter(&zbuf)
	j, _ := zw.Create("ChatExport_2026-01-01/result.json")
	j.Write([]byte(`{"name":"Old team","type":"private_supergroup","id":1,"messages":[
		{"id":10,"type":"message","date":"2024-01-01T10:00:00","date_unixtime":"1704103200","from":"Ali","text":"Hello team"},
		{"id":11,"type":"service","date":"2024-01-01T10:01:00","date_unixtime":"1704103260","actor":"Ali","action":"pin_message","text":""},
		{"id":12,"type":"message","date":"2024-01-01T10:02:00","date_unixtime":"1704103320","from":"Reza","reply_to_message_id":10,"text":["see ",{"type":"link","text":"https://example.com"}]},
		{"id":13,"type":"message","date":"2024-01-01T10:03:00","date_unixtime":"1704103380","from":"Ali","photo":"photos/photo_1.jpg","text":""}]}`))
	p, _ := zw.Create("ChatExport_2026-01-01/photos/photo_1.jpg")
	p.Write(tinyJPEG())
	zw.Close()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "export.zip")
	fw.Write(zbuf.Bytes())
	mw.Close()
	ir := httptest.NewRequest("POST", "/x", &body)
	ir.Header.Set("Content-Type", mw.FormDataContentType())
	iw := httptest.NewRecorder()
	u1, _ := s.userByID(1)
	if err := s.handleTelegramImport(iw, ir, u1); err != nil {
		t.Fatal(err)
	}
	var res map[string]any
	json.Unmarshal(iw.Body.Bytes(), &res)
	if res["messages"].(float64) != 3 || res["files"].(float64) != 1 {
		t.Fatalf("import: %v", res)
	}
	newChat := int64(res["chatId"].(float64))
	var text, from string
	var replyTo, at int64
	s.db.QueryRow(`SELECT text, fwd_name, reply_to, created_at FROM messages WHERE chat_id=? AND text LIKE 'see%'`, newChat).Scan(&text, &from, &replyTo, &at)
	if text != "see https://example.com" || from != "Reza" || replyTo == 0 || at != 1704103320000 {
		t.Fatalf("imported message: %q %q %d %d", text, from, replyTo, at)
	}
}

func tinyJPEG() []byte {
	b, _ := base64.StdEncoding.DecodeString("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=")
	return b
}

func TestOpenIDConnectSignIn(t *testing.T) {
	s, _ := newGroupServer(t)
	s.db.Exec(`UPDATE users SET is_admin=1 WHERE id=1`)
	_, made := call(t, s, s.handleAdminOAuthClients, 1, "POST", "/x", `{"name":"Wiki","redirectUris":["https://wiki.example.com/callback"]}`, nil)
	c := made["clients"].([]any)[0].(map[string]any)
	clientID, secret := c["id"].(string), c["secret"].(string)
	if code, _ := call(t, s, s.handleOAuthAuthorize, 2, "POST", "/x", `{"client_id":"`+clientID+`","redirect_uri":"https://evil.example/cb","scope":"openid"}`, nil); code != 400 {
		t.Fatal("unregistered return address accepted")
	}
	verifier := "a-long-random-verifier-string-for-pkce-0123456789"
	h := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(h[:])
	_, auth := call(t, s, s.handleOAuthAuthorize, 2, "POST", "/x", `{"client_id":"`+clientID+`","redirect_uri":"https://wiki.example.com/callback","scope":"openid profile","state":"xyz","nonce":"n1","code_challenge":"`+challenge+`","code_challenge_method":"S256"}`, nil)
	back, _ := url.Parse(auth["redirect"].(string))
	code := back.Query().Get("code")
	if code == "" || back.Query().Get("state") != "xyz" {
		t.Fatalf("redirect: %v", auth)
	}
	token := func(verifier string) (int, map[string]any) {
		form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {"https://wiki.example.com/callback"}, "code_verifier": {verifier}}
		r := httptest.NewRequest("POST", "http://chat.example/oauth/token", strings.NewReader(form.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.SetBasicAuth(clientID, secret)
		w := httptest.NewRecorder()
		s.routes().ServeHTTP(w, r)
		var out map[string]any
		json.Unmarshal(w.Body.Bytes(), &out)
		return w.Code, out
	}
	if st, _ := token("wrong"); st != 400 {
		t.Fatal("wrong PKCE verifier accepted")
	}
	// The code is single-use: a failed try burns it, so ask again.
	_, auth = call(t, s, s.handleOAuthAuthorize, 2, "POST", "/x", `{"client_id":"`+clientID+`","redirect_uri":"https://wiki.example.com/callback","scope":"openid profile","nonce":"n1","code_challenge":"`+challenge+`","code_challenge_method":"S256"}`, nil)
	back, _ = url.Parse(auth["redirect"].(string))
	code = back.Query().Get("code")
	st, tok := token(verifier)
	if st != 200 || tok["id_token"] == nil {
		t.Fatalf("token: %d %v", st, tok)
	}
	// The ID token is signed with the key the JWKS publishes.
	parts := strings.Split(tok["id_token"].(string), ".")
	jw := httptest.NewRecorder()
	s.routes().ServeHTTP(jw, httptest.NewRequest("GET", "/oauth/jwks", nil))
	var jwks struct {
		Keys []struct{ N, E string } `json:"keys"`
	}
	json.Unmarshal(jw.Body.Bytes(), &jwks)
	nb, _ := base64.RawURLEncoding.DecodeString(jwks.Keys[0].N)
	eb, _ := base64.RawURLEncoding.DecodeString(jwks.Keys[0].E)
	pub := &rsa.PublicKey{N: new(big.Int).SetBytes(nb), E: int(new(big.Int).SetBytes(eb).Int64())}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, digest[:], sig); err != nil {
		t.Fatalf("signature: %v", err)
	}
	claims, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var cl map[string]any
	json.Unmarshal(claims, &cl)
	if cl["sub"] != "2" || cl["aud"] != clientID || cl["nonce"] != "n1" || cl["preferred_username"] == nil {
		t.Fatalf("claims: %v", cl)
	}
	ur := httptest.NewRequest("GET", "/oauth/userinfo", nil)
	ur.Header.Set("Authorization", "Bearer "+tok["access_token"].(string))
	uw := httptest.NewRecorder()
	s.routes().ServeHTTP(uw, ur)
	if uw.Code != 200 || !strings.Contains(uw.Body.String(), `"sub":"2"`) {
		t.Fatalf("userinfo: %d %s", uw.Code, uw.Body.String())
	}
}
