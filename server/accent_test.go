package main

import (
	"image/color"
	"path/filepath"
	"testing"
)

// The admin's color sticks, whatever it is, and the built-in icon follows it.
func TestAccentColorSticksAndColorsTheIcon(t *testing.T) {
	dir := t.TempDir()
	db, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := &Server{db: db, mediaDir: filepath.Join(dir, "media"), opts: Options{DataDir: dir}}
	if err := s.loadSettings(); err != nil {
		t.Fatal(err)
	}
	for _, c := range []string{"#0a84ff", "#7a5af8", "#30d158"} {
		st := s.cfg()
		st.AccentColor = c
		if err := s.saveSettings(st); err != nil {
			t.Fatal(err)
		}
		if err := s.loadSettings(); err != nil {
			t.Fatal(err)
		}
		if got := s.cfg().AccentColor; got != c {
			t.Fatalf("picked %s, kept %s", c, got)
		}
	}
	img := drawDefaultIcon(64, true, "#ff0000")
	if got := color.RGBAModel.Convert(img.At(63, 63)).(color.RGBA); got.R < 0xf0 || got.G > 0x20 {
		t.Fatalf("the icon is not drawn in the brand color: %v", got)
	}
}

// An install still on an old default accent moves to teal once, then keeps whatever is picked.
func TestOldDefaultAccentMovesOnce(t *testing.T) {
	dir := t.TempDir()
	db, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.Exec(`INSERT INTO settings(key,value) VALUES('settings','{"accentColor":"#0a84ff"}')`)
	s := &Server{db: db, mediaDir: filepath.Join(dir, "media"), opts: Options{DataDir: dir}}
	if err := s.loadSettings(); err != nil {
		t.Fatal(err)
	}
	if got := s.cfg().AccentColor; got != "#00a388" {
		t.Fatalf("old default kept: %s", got)
	}
	st := s.cfg()
	st.AccentColor = "#0a84ff"
	s.saveSettings(st)
	s.loadSettings()
	if got := s.cfg().AccentColor; got != "#0a84ff" {
		t.Fatalf("a deliberate pick was reset: %s", got)
	}
}

// The template is one of the looks, reaches every client, and a bad value falls back.
func TestTemplateSetting(t *testing.T) {
	dir := t.TempDir()
	db, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := &Server{db: db, mediaDir: filepath.Join(dir, "media"), opts: Options{DataDir: dir}}
	s.loadSettings()
	if s.cfg().Template != "aurora" {
		t.Fatalf("default: %q", s.cfg().Template)
	}
	for _, c := range []struct{ in, want string }{{"glass", "glass"}, {"fluent", "fluent"}, {"classic", "classic"}, {"neon", "aurora"}} {
		st := s.cfg()
		st.Template = c.in
		s.saveSettings(st)
		if got := s.cfg().Template; got != c.want {
			t.Fatalf("%s: got %s", c.in, got)
		}
	}
	st := s.cfg()
	st.Template = "glass"
	s.saveSettings(st)
	if s.publicConfig()["template"] != "glass" {
		t.Fatal("the template is not in the public config")
	}
}
