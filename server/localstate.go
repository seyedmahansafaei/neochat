package main

import (
	"crypto/rsa"
	"sync"
)

// localState holds the caches that belong to one site. With several brands in one process
// (tenants.go) every Server has its own: signing keys, the app icon, privacy rules, captchas and
// short-lived tickets must never be read by another brand's server, even when IDs happen to match.
type localState struct {
	icons struct {
		sync.Mutex
		m map[string][]byte
	}
	botWait       sync.Map // bot id -> chan struct{}
	botCallbacks  sync.Map // callback query id -> user id
	awaySent      sync.Map // chat id -> when the away message last went out
	webauthn      sync.Map // challenge (base64url) -> *webauthnChallenge
	exportTickets sync.Map // ticket -> exportJob
	backupTickets sync.Map // ticket -> backupTicket
	privacy       sync.Map // user id -> *privacyRules
	captchas      sync.Map // "chat:user" -> *captchaState
	ssoCodes      sync.Map // one-time sign-in from the platform panel -> ssoCode

	oidcMu  sync.Mutex
	oidcKey *rsa.PrivateKey
	vapidMu sync.Mutex
	vapid   *vapidKey
}

func (s *Server) local() *localState {
	s.localOnce.Do(func() {
		s.loc = &localState{}
		s.loc.icons.m = map[string][]byte{}
	})
	return s.loc
}
