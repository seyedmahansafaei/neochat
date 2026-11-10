package main

import (
	"encoding/json"
	"net/url"
	"unicode/utf16"
)

// Entity marks formatting over a message's text, like Telegram's message entities. Offsets and
// lengths count UTF-16 code units, which is what the web client's strings use.
type Entity struct {
	T string `json:"t"` // b i u s sp code pre q qx link
	O int    `json:"o"`
	L int    `json:"l"`
	U string `json:"u,omitempty"` // link target
}

var entityKinds = map[string]bool{
	"b": true, "i": true, "u": true, "s": true, "sp": true,
	"code": true, "pre": true, "q": true, "qx": true, "link": true,
}

// validEntities checks the entities against the text and returns them as JSON ("" when none).
func validEntities(text string, list []Entity) (string, error) {
	if len(list) == 0 {
		return "", nil
	}
	if len(list) > 100 {
		return "", errf(400, "bad_request", "too much formatting")
	}
	size := len(utf16.Encode([]rune(text)))
	out := make([]Entity, 0, len(list))
	for _, e := range list {
		if !entityKinds[e.T] || e.O < 0 || e.L <= 0 || e.O+e.L > size {
			return "", errf(400, "bad_request", "invalid formatting")
		}
		if e.T == "link" {
			u, err := url.Parse(e.U)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || len(e.U) > 2048 {
				return "", errf(400, "bad_request", "invalid link")
			}
		} else {
			e.U = ""
		}
		out = append(out, e)
	}
	b, _ := json.Marshal(out)
	return string(b), nil
}
