package main

import (
	"encoding/json"
	"testing"
)

func TestStickersGifsContactsLocationsAndRoundVideos(t *testing.T) {
	s, chat := newChatTestServer(t)
	cv := map[string]string{"id": itoa(chat)}
	upload := func(uid int64, kind, mime string, size int) string {
		id := randomHex(16)
		if _, err := s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)`,
			id, uid, kind, mime, "a", size, nowMs(), nowMs()+1000); err != nil {
			t.Fatal(err)
		}
		return id
	}
	send := func(uid int64, body string) (int, map[string]any) {
		return call(t, s, s.handleSendMessage, uid, "POST", "/x", body, cv)
	}

	// A pack: made by user 1, a sticker that never expires; user 2 installs it and sends it.
	code, pack := call(t, s, s.handleCreatePack, 1, "POST", "/x", `{"title":"Cats"}`, nil)
	if code != 201 {
		t.Fatalf("pack: %d %v", code, pack)
	}
	pv := map[string]string{"id": itoa(int64(pack["id"].(float64)))}
	if code, _ := call(t, s, s.handleAddSticker, 2, "POST", "/x", `{"mediaId":"x"}`, pv); code != 403 {
		t.Fatal("someone else added to my pack")
	}
	big := upload(1, "image", "image/webp", stickerMaxBytes+1)
	if code, _ := call(t, s, s.handleAddSticker, 1, "POST", "/x", `{"mediaId":"`+big+`"}`, pv); code != 413 {
		t.Fatal("an oversized sticker was accepted")
	}
	mid := upload(1, "image", "image/webp", 2000)
	code, pack = call(t, s, s.handleAddSticker, 1, "POST", "/x", `{"mediaId":"`+mid+`","emoji":"😺"}`, pv)
	if code != 201 || len(pack["stickers"].([]any)) != 1 {
		t.Fatalf("add sticker: %d %v", code, pack)
	}
	if md, _ := s.mediaByID(mid); md.ExpiresAt != 0 {
		t.Fatal("a sticker's file still expires")
	}
	sid := int64(pack["stickers"].([]any)[0].(map[string]any)["id"].(float64))
	if _, list := callList(t, s, s.handleStickers, 2, nil); len(list) != 0 {
		t.Fatal("a pack showed up before it was installed")
	}
	call(t, s, s.handleInstallPack, 2, "POST", "/x", "", pv)
	if _, list := callList(t, s, s.handleStickers, 2, nil); len(list) != 1 {
		t.Fatal("install did not add the pack")
	}
	code, m := send(2, `{"sticker":`+itoa(sid)+`}`)
	if code != 201 || m["kind"] != "sticker" || m["text"] != "😺" || m["media"].(map[string]any)["id"] != mid {
		t.Fatalf("sticker message: %d %v", code, m)
	}

	// GIFs: my upload is saved for me; only a server admin fills the shared library.
	gm := upload(2, "image", "image/gif", 5000)
	code, g := call(t, s, s.handleCreateGif, 2, "POST", "/x", `{"mediaId":"`+gm+`","tags":"happy dance","library":true}`, nil)
	if code != 201 || g["library"] == true || g["saved"] != true {
		t.Fatalf("gif: %d %v", code, g)
	}
	gid := itoa(int64(g["id"].(float64)))
	if _, list := callList(t, s, s.handleGifs, 1, nil); len(list) != 0 {
		t.Fatal("someone else's saved GIF is in my list")
	}
	call(t, s, s.handleSaveGif, 1, "POST", "/x", "", map[string]string{"id": gid})
	if _, list := callList(t, s, s.handleGifs, 1, nil); len(list) != 1 {
		t.Fatal("saving a GIF did not keep it")
	}
	if code, m := send(1, `{"gif":`+gid+`}`); code != 201 || m["kind"] != "gif" {
		t.Fatalf("gif message: %d %v", code, m)
	}

	// A contact card and a live location that moves, then stops.
	if code, m := send(1, `{"contact":2}`); code != 201 || m["kind"] != "contact" || m["extra"].(map[string]any)["username"] != "sara" {
		t.Fatalf("contact: %d %v", code, m)
	}
	if code, _ := send(1, `{"location":{"lat":95,"lng":0}}`); code != 400 {
		t.Fatal("a location off the globe was accepted")
	}
	code, loc := send(1, `{"location":{"lat":35.7,"lng":51.4,"liveUntil":999999}}`)
	if code != 201 || loc["kind"] != "location" {
		t.Fatalf("location: %d %v", code, loc)
	}
	until := loc["extra"].(map[string]any)["liveUntil"].(float64)
	if until > float64(nowMs()+liveMaxSeconds*1000+1000) {
		t.Fatal("live sharing was not capped at 8 hours")
	}
	lv := map[string]string{"id": itoa(int64(loc["id"].(float64)))}
	if code, _ := call(t, s, s.handleLiveLocation, 2, "PUT", "/x", `{"lat":1,"lng":1}`, lv); code != 403 {
		t.Fatal("someone else moved my location")
	}
	_, moved := call(t, s, s.handleLiveLocation, 1, "PUT", "/x", `{"lat":35.8,"lng":51.5}`, lv)
	if moved["extra"].(map[string]any)["lat"] != 35.8 {
		t.Fatalf("live update: %v", moved)
	}
	call(t, s, s.handleLiveLocation, 1, "PUT", "/x", `{"stop":true}`, lv)
	if code, _ := call(t, s, s.handleLiveLocation, 1, "PUT", "/x", `{"lat":1,"lng":1}`, lv); code != 400 {
		t.Fatal("a stopped location still moved")
	}

	// A round video, and a video with a cover and trim points.
	vid := upload(1, "video", "video/webm", 9000)
	if code, m := send(1, `{"mediaId":"`+vid+`","kind":"round"}`); code != 201 || m["kind"] != "round" {
		t.Fatalf("round: %d %v", code, m)
	}
	vid2 := upload(1, "video", "video/mp4", 9000)
	cover := upload(1, "image", "image/jpeg", 100)
	code, m = send(1, `{"mediaId":"`+vid2+`","video":{"cover":"`+cover+`","start":1.5,"end":4}}`)
	if code != 201 || m["kind"] != "video" || m["extra"].(map[string]any)["cover"] != cover {
		t.Fatalf("video extras: %d %v", code, m)
	}
}

func TestStoriesCloseFriendsReactionsArchiveAndHighlights(t *testing.T) {
	s, _ := newChatTestServer(t) // 1 and 2 talk 1:1
	s.db.Exec(`INSERT INTO users(username, display_name, password_hash, created_at) VALUES('omid','Omid','x',0)`)
	upload := func(uid int64) string {
		id := randomHex(16)
		s.db.Exec(`INSERT INTO media(id, owner_id, kind, mime, name, size, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)`,
			id, uid, "image", "image/jpeg", "a.jpg", 10, nowMs(), nowMs()+1000)
		return id
	}
	groups := func(uid int64) []map[string]any {
		_, g := callList(t, s, s.handleListStories, uid, nil)
		return g
	}

	// Close friends only: Omid (not a chat partner) is a close friend and sees it; Sara does not.
	call(t, s, s.handleCloseFriends, 1, "PUT", "/x", `{"ids":[3]}`, nil)
	code, st := call(t, s, s.handleCreateStory, 1, "POST", "/x", `{"mediaId":"`+upload(1)+`","close":true,"caption":"hi @sara and @omid"}`, nil)
	if code != 201 || st["close"] != true {
		t.Fatalf("close story: %d %v", code, st)
	}
	if len(groups(3)) != 1 || len(groups(2)) != 0 {
		t.Fatal("close friends story reached the wrong people")
	}
	// Only Omid, who can see it, was told about the mention.
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE kind='system' AND text='story_mention'`).Scan(&n)
	if n != 1 {
		t.Fatalf("mentions told %d people", n)
	}
	sv := map[string]string{"id": itoa(int64(st["id"].(float64)))}

	// An emoji reaction shows in the author's viewer list.
	call(t, s, s.handleLikeStory, 3, "POST", "/x", `{"emoji":"🔥"}`, sv)
	_, viewers := callList(t, s, s.handleStoryViewers, 1, sv)
	if len(viewers) != 1 || viewers[0]["reaction"] != "🔥" {
		t.Fatalf("viewers: %v", viewers)
	}

	// After a day it leaves the list but stays in my archive, and a highlight keeps it for good.
	s.db.Exec(`UPDATE stories SET expires_at=?`, nowMs()-1)
	if len(groups(3)) != 0 {
		t.Fatal("an expired story is still listed")
	}
	if _, a := callList(t, s, s.handleStoryArchive, 1, nil); len(a) != 1 {
		t.Fatal("the archive lost the story")
	}
	code, h := call(t, s, s.handleSaveHighlight, 1, "POST", "/x", `{"title":"Trips","stories":[`+sv["id"]+`]}`, nil)
	if code != 200 {
		t.Fatalf("highlight: %d %v", code, h)
	}
	uv := map[string]string{"id": "1"}
	_, hl := callList(t, s, s.handleHighlights, 3, uv)
	if len(hl) != 1 || len(hl[0]["stories"].([]any)) != 1 {
		t.Fatalf("a close friend's highlights: %v", hl)
	}
	if _, hl := callList(t, s, s.handleHighlights, 2, uv); len(hl) != 0 {
		t.Fatal("highlights showed a close-friends story to someone else")
	}
	s.db.Exec(`UPDATE stories SET expires_at=?`, nowMs()-storyArchive.Milliseconds()-1)
	s.expireStories()
	s.db.QueryRow(`SELECT COUNT(*) FROM stories`).Scan(&n)
	if n != 1 {
		t.Fatal("a highlighted story was removed with the archive")
	}
	var exp int64
	s.db.QueryRow(`SELECT expires_at FROM media WHERE id=(SELECT media_id FROM stories)`).Scan(&exp)
	if exp != 0 {
		t.Fatal("a highlighted story's file still expires")
	}
	_ = json.Valid
}
