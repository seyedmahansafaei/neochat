// Copyright © 2026 NeoAurora. All rights reserved.
//
// NeoChat is a self-hosted messenger shipped as a single binary:
// HTTP API + WebSocket realtime + embedded web/mobile client + SQLite + TURN relay for calls.
package main

import (
	"context"
	"database/sql"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/crypto/bcrypt"
)

var version = "2.9.3"

// defaultAdFeed is the NeoAurora license worker that serves network ads (override with -ad-feed).
var defaultAdFeed = "https://license.hossein-m466.workers.dev"

const copyright = "Copyright © 2026 NeoAurora. All rights reserved."

type Options struct {
	Addr       string
	DataDir    string
	TLSCert    string
	TLSKey     string
	SelfSigned bool
	Hosts      string
	PublicIP   string
	RelayPorts string
	HTTPPort   string
	AdFeed     string
}

type handlerFn func(w http.ResponseWriter, r *http.Request) error

func (fn handlerFn) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if err := fn(w, r); err != nil {
		writeErr(w, err)
	}
}

type Server struct {
	opts      Options
	db        *sql.DB
	mediaDir  string
	settings  atomic.Pointer[Settings]
	hub       *Hub
	appPush   appPushHub
	calls     *CallManager
	gcalls    *GroupCalls
	limiter   *limiter
	turn      *turnServer
	netads    *netAdsClient
	tlsm      *tlsManager
	outbound  *outboundState
	restartCh chan struct{}
	restartMu sync.Once
	localOnce sync.Once
	loc       *localState
	// The platform: the main site runs the tenants; a tenant points back to it and stops with quit.
	platform  *platform
	parent    *Server
	quit      chan struct{}
	site      atomic.Pointer[tenantInfo]
	httpsOn   bool
	started   time.Time
	setupMu   sync.Mutex
	dummyHash []byte
	blocks    blockSet
}

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	log.SetFlags(log.LstdFlags)
	args := os.Args[1:]
	cmd := "serve"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}

	fs := flag.NewFlagSet("neochat", flag.ExitOnError)
	var o Options
	fs.StringVar(&o.Addr, "addr", env("NEOCHAT_ADDR", ":8443"), "listen address (host:port)")
	fs.StringVar(&o.DataDir, "data", env("NEOCHAT_DATA", "./neochat-data"), "data directory (database, media, certificates)")
	fs.StringVar(&o.TLSCert, "tls-cert", env("NEOCHAT_TLS_CERT", ""), "TLS certificate file (PEM)")
	fs.StringVar(&o.TLSKey, "tls-key", env("NEOCHAT_TLS_KEY", ""), "TLS private key file (PEM)")
	selfSigned := fs.String("self-signed", env("NEOCHAT_SELF_SIGNED", "true"), "generate a self-signed certificate when no cert is given (true/false)")
	fs.StringVar(&o.Hosts, "hosts", env("NEOCHAT_HOSTS", ""), "extra hostnames/IPs for the self-signed certificate, comma separated")
	fs.StringVar(&o.PublicIP, "public-ip", env("NEOCHAT_PUBLIC_IP", ""), "IP address advertised by the TURN relay (default: auto-detect)")
	fs.StringVar(&o.RelayPorts, "turn-relay-ports", env("NEOCHAT_TURN_RELAY_PORTS", defaultRelayPorts), "UDP/TCP port range the TURN relay uses for call media, e.g. 49160-49359 (\"any\" = random ports)")
	fs.StringVar(&o.AdFeed, "ad-feed", env("NEOCHAT_AD_FEED", defaultAdFeed), "NeoAurora ad network endpoint")
	fs.StringVar(&o.HTTPPort, "http-redirect", env("NEOCHAT_HTTP_REDIRECT", ""), "also listen on this address with plain HTTP and redirect to HTTPS (e.g. :80)")
	backupOut := fs.String("out", "", "backup: file to write (default neochat-full-<date>.tar.gz, - for stdout)")
	noMedia := fs.Bool("no-media", false, "backup: leave media files out")
	insecure := fs.Bool("insecure", false, "restore: accept a self-signed certificate on the old server")
	fs.Usage = func() {
		fmt.Fprintf(os.Stderr, `NeoChat %s — self-hosted messenger by NeoAurora
`+copyright+`

Usage:
  neochat [serve] [flags]                    start the server
  neochat reset-password <username> <pass>   set a user's password
  neochat make-admin <username>              grant admin rights
  neochat tls status|self-signed|letsencrypt <domain> [email]
                                             switch the certificate (restart to apply)
  neochat tls domains|add <domain>|remove <domain>
                                             extra domains with their own certificate
  neochat backup [-out FILE|-] [-no-media]   write a full backup (.tar.gz)
  neochat restore [-insecure] <file|link|->  stage a backup; it replaces the data on next start
  neochat xray-config <link>                 show the Xray outbound a v2ray link becomes
  neochat platform-owner <username>          the main-site admin who may create brands
  neochat version

Flags:
`, version)
		fs.PrintDefaults()
	}
	fs.Parse(args)
	o.SelfSigned = *selfSigned == "true" || *selfSigned == "1"

	switch cmd {
	case "version":
		fmt.Println("neochat", version)
		fmt.Println(copyright)
		return
	case "serve":
	case "reset-password", "make-admin":
		runAdminCommand(cmd, o, fs.Args())
		return
	case "tls":
		runTLSCommand(o, fs.Args())
		return
	case "backup":
		runBackupCommand(o, *backupOut, *noMedia)
		return
	case "restore":
		runRestoreCommand(o, fs.Args(), *insecure)
		return
	case "xray-config":
		runXrayConfigCommand(fs.Args())
		return
	case "platform-owner":
		runPlatformOwnerCommand(o, fs.Args())
		return
	default:
		fs.Usage()
		os.Exit(2)
	}

	if err := serve(o); err != nil {
		log.Fatal(err)
	}
}

func runAdminCommand(cmd string, o Options, args []string) {
	db, err := openDB(o.DataDir)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	if len(args) < 1 {
		log.Fatal("username required")
	}
	var res sql.Result
	switch cmd {
	case "reset-password":
		if len(args) < 2 || len(args[1]) < 6 {
			log.Fatal("usage: neochat reset-password <username> <new-password (min 6 chars)>")
		}
		hash, _ := bcrypt.GenerateFromPassword([]byte(args[1]), 11)
		res, err = db.Exec(`UPDATE users SET password_hash=?, banned=0 WHERE username=?`, string(hash), args[0])
		if err == nil {
			db.Exec(`DELETE FROM sessions WHERE user_id=(SELECT id FROM users WHERE username=?)`, args[0])
		}
	case "make-admin":
		res, err = db.Exec(`UPDATE users SET is_admin=1, banned=0 WHERE username=?`, args[0])
	}
	if err != nil {
		log.Fatal(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		log.Fatalf("user %q not found", args[0])
	}
	fmt.Println("done")
}

func serve(o Options) error {
	abs, err := filepath.Abs(o.DataDir)
	if err == nil {
		o.DataDir = abs
	}
	if err := os.MkdirAll(o.DataDir, 0o750); err != nil {
		return err
	}
	if err := applyPendingRestore(o.DataDir); err != nil {
		log.Printf("%v — starting with the current data", err)
	}
	if err := os.MkdirAll(filepath.Join(o.DataDir, "media"), 0o750); err != nil {
		return err
	}
	db, err := openDB(o.DataDir)
	if err != nil {
		return fmt.Errorf("database: %w", err)
	}
	defer db.Close()

	s := &Server{
		opts:      o,
		db:        db,
		mediaDir:  filepath.Join(o.DataDir, "media"),
		limiter:   newLimiter(),
		turn:      &turnServer{},
		started:   time.Now(),
		restartCh: make(chan struct{}),
	}
	s.dummyHash, _ = bcrypt.GenerateFromPassword([]byte(randomToken(16)), 11)
	s.hub = newHub(s)
	s.calls = newCallManager(s)
	s.gcalls = newGroupCalls(s)
	if err := s.loadSettings(); err != nil {
		return fmt.Errorf("settings: %w", err)
	}
	s.applyTURN()
	s.loadOutbound()
	pushClient = s.outboundClient(15 * time.Second)
	tiles.client = s.outboundClient(12 * time.Second)
	s.releaseReservedNames()
	s.netads = newNetAds(s, o.AdFeed)
	go s.netads.run()
	go s.runJobs()
	go s.runScheduler()
	go s.runDestroyer()
	go s.runAutoBackups()

	s.platform = newPlatform(s)
	srv := &http.Server{
		Addr:              o.Addr,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	// HTTPS is on unless explicitly disabled (-self-signed=false without a certificate, for development).
	s.httpsOn = o.SelfSigned || o.TLSCert != ""
	scheme := "http"
	if s.httpsOn {
		scheme = "https"
		s.tlsm = newTLSManager(s)
		srv.TLSConfig = s.tlsm.tlsConfig()
	}
	// Tenants share the certificates, the call relay and the outbound, so they open after those.
	s.platform.startAll()
	go s.runBilling()
	srv.Handler = securityHeaders(s.platform.handler(s.routes()))

	if o.HTTPPort != "" && scheme == "https" {
		go func() {
			_, port, _ := net.SplitHostPort(o.Addr)
			redirect := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				host := requestHostname(r)
				if port != "443" && port != "" {
					host = net.JoinHostPort(host, port)
				}
				http.Redirect(w, r, "https://"+host+r.URL.RequestURI(), http.StatusMovedPermanently)
			})
			log.Printf("http redirect listening on %s", o.HTTPPort)
			if err := http.ListenAndServe(o.HTTPPort, s.tlsm.httpHandler(redirect)); err != nil {
				log.Printf("http redirect: %v", err)
			}
		}()
	}

	go func() {
		_, port, _ := net.SplitHostPort(o.Addr)
		log.Printf("NeoChat %s ready — %s", version, copyright)
		log.Printf("  web app:     %s://%s:%s/", scheme, detectLocalIP(), port)
		log.Printf("  admin panel: %s://%s:%s/admin", scheme, detectLocalIP(), port)
		log.Printf("  data dir:    %s", o.DataDir)
		if scheme == "http" {
			log.Printf("  warning: TLS is off — browsers only allow calls (microphone/camera) on https or localhost")
		}
		var err error
		if scheme == "https" {
			err = srv.ListenAndServeTLS("", "")
		} else {
			err = srv.ListenAndServe()
		}
		if err != nil && err != http.ErrServerClosed {
			log.Fatal(err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	select {
	case <-stop:
	case <-s.restartCh:
	}
	log.Printf("shutting down…")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	srv.Shutdown(ctx)
	s.platform.stopAll()
	s.stopOutbound()
	db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	return nil
}

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	h := func(pattern string, fn handlerFn) { mux.Handle(pattern, fn) }

	h("GET /api/config", s.handleConfig)
	h("POST /api/setup", s.handleSetup)
	h("POST /api/auth/register", s.handleRegister)
	h("POST /api/auth/login", s.handleLogin)
	h("POST /api/auth/passkey/begin", s.handlePasskeyLoginBegin)
	h("POST /api/auth/passkey/finish", s.handlePasskeyLoginFinish)
	h("POST /api/auth/logout", s.authed(s.handleLogout))
	h("POST /api/auth/sso", s.handleSSO)

	h("GET /api/me", s.authed(s.handleMe))
	h("PATCH /api/me", s.authed(s.handleUpdateMe))
	h("POST /api/me/password", s.authed(s.handleChangePassword))
	h("GET /api/me/sessions", s.authed(s.handleSessions))
	h("DELETE /api/me/sessions/{id}", s.authed(s.handleRevokeSession))

	h("GET /api/search", s.authed(s.handleSearch))
	h("GET /api/users/{id}", s.authed(s.handleGetUser))
	h("GET /api/contacts", s.authed(s.handleContacts))
	h("GET /api/users/{id}/common", s.authed(s.handleCommonGroups))

	h("GET /api/chats", s.authed(s.handleListChats))
	h("POST /api/chats", s.authed(s.handleCreateRoom))
	h("POST /api/chats/direct", s.authed(s.handleDirect))
	h("GET /api/chats/{id}", s.authed(s.handleGetChat))
	h("PATCH /api/chats/{id}", s.authed(s.handleUpdateRoom))
	h("DELETE /api/chats/{id}", s.authed(s.handleDeleteRoom))
	h("PATCH /api/chats/{id}/prefs", s.authed(s.handlePrefs))
	h("GET /api/chats/{id}/marks", s.authed(s.handleChatMarks))
	h("POST /api/chats/{id}/reactions/seen", s.authed(s.handleReactionsSeen))
	h("PUT /api/chats/{id}/wallpaper", s.authed(s.handleWallpaper))
	h("PUT /api/chats/{id}/draft", s.authed(s.handleDraft))
	h("PATCH /api/chats/{id}/settings", s.authed(s.handleGroupSettings))
	h("POST /api/chats/{id}/rules/accept", s.authed(s.handleAcceptRules))
	h("GET /api/chats/{id}/log", s.authed(s.handleAdminLog))
	h("POST /api/chats/{id}/transfer", s.authed(s.handleTransfer))
	h("GET /api/chats/{id}/stats", s.authed(s.handleStats))
	h("GET /api/chats/{id}/topics", s.authed(s.handleTopics))
	h("POST /api/chats/{id}/topics", s.authed(s.handleCreateTopic))
	h("PATCH /api/topics/{tid}", s.authed(s.handleUpdateTopic))
	h("DELETE /api/topics/{tid}", s.authed(s.handleUpdateTopic))
	h("PUT /api/messages/{id}/vote", s.authed(s.handleVote))
	h("GET /api/messages/{id}/poll", s.authed(s.handleMyPoll))
	h("GET /api/messages/{id}/voters", s.authed(s.handleVoters))
	h("POST /api/messages/{id}/close", s.authed(s.handleClosePoll))
	h("PUT /api/messages/{id}/todo", s.authed(s.handleTodo))
	h("GET /api/messages/{id}/comments", s.authed(s.handleComments))
	h("POST /api/messages/{id}/comments", s.authed(s.handleComment))
	h("POST /api/chats/{id}/views", s.authed(s.handleViews))
	h("GET /api/chats/{id}/links", s.authed(s.handleListLinks))
	h("POST /api/chats/{id}/links", s.authed(s.handleCreateLink))
	h("DELETE /api/chats/{id}/links/{code}", s.authed(s.handleRevokeLink))
	h("GET /api/chats/{id}/requests", s.authed(s.handleJoinRequests))
	h("POST /api/chats/{id}/requests/{uid}", s.authed(s.handleAnswerRequest))
	h("POST /api/chats/{id}/dm", s.authed(s.handleChannelDM))
	h("POST /api/communities", s.authed(s.handleCreateCommunity))
	h("GET /api/communities/{id}", s.authed(s.handleGetCommunity))
	h("PATCH /api/communities/{id}", s.authed(s.handleUpdateCommunity))
	h("DELETE /api/communities/{id}", s.authed(s.handleUpdateCommunity))
	h("POST /api/communities/{id}/join", s.authed(s.handleJoinCommunity))
	h("GET /api/chats/{id}/search", s.authed(s.handleChatSearch))
	h("GET /api/chats/{id}/at", s.authed(s.handleChatAt))
	h("GET /api/chats/{id}/scheduled", s.authed(s.handleListScheduled))
	h("POST /api/chats/{id}/scheduled", s.authed(s.handleCreateScheduled))
	h("DELETE /api/scheduled/{id}", s.authed(s.handleDeleteScheduled))
	h("POST /api/scheduled/{id}/send", s.authed(s.handleSendScheduledNow))
	h("GET /api/messages/{id}/readers", s.authed(s.handleReaders))
	h("POST /api/users/{id}/block", s.authed(s.handleBlock))
	h("DELETE /api/users/{id}/block", s.authed(s.handleBlock))
	h("GET /api/me/blocked", s.authed(s.handleBlockedList))
	h("POST /api/chats/{id}/read", s.authed(s.handleRead))
	h("POST /api/chats/{id}/join", s.authed(s.handleJoinPublic))
	h("POST /api/chats/{id}/leave", s.authed(s.handleLeave))
	h("GET /api/chats/{id}/members", s.authed(s.handleMembers))
	h("POST /api/chats/{id}/members", s.authed(s.handleAddMember))
	h("PATCH /api/chats/{id}/members/{uid}", s.authed(s.handleUpdateMember))
	h("DELETE /api/chats/{id}/members/{uid}", s.authed(s.handleRemoveMember))
	h("GET /api/chats/{id}/messages", s.authed(s.handleListMessages))
	h("GET /api/chats/{id}/shared", s.authed(s.handleShared))
	h("POST /api/chats/{id}/messages", s.authed(s.handleSendMessage))
	h("PATCH /api/messages/{id}", s.authed(s.handleEditMessage))
	h("DELETE /api/messages/{id}", s.authed(s.handleDeleteMessage))
	h("GET /api/invite/{code}", s.authed(s.handleInvitePreview))
	h("POST /api/invite/{code}", s.authed(s.handleInviteJoin))

	h("POST /api/media", s.authed(s.handleUpload))
	// 2.1: privacy, security, reports, anti-spam and secret chats.
	h("GET /api/me/privacy", s.authed(s.handlePrivacy))
	h("PUT /api/me/privacy", s.authed(s.handlePrivacy))
	h("GET /api/me/security", s.authed(s.handleSecurity))
	h("PUT /api/me/security", s.authed(s.handleSecurity))
	h("POST /api/me/2fa/setup", s.authed(s.handle2FASetup))
	h("POST /api/me/2fa/enable", s.authed(s.handle2FAEnable))
	h("POST /api/me/2fa/disable", s.authed(s.handle2FADisable))
	h("POST /api/me/passkeys/begin", s.authed(s.handlePasskeyRegisterBegin))
	h("POST /api/me/passkeys", s.authed(s.handlePasskeyRegisterFinish))
	h("GET /api/me/passkeys", s.authed(s.handlePasskeys))
	h("DELETE /api/me/passkeys/{id}", s.authed(s.handleDeletePasskey))
	h("POST /api/me/delete", s.authed(s.handleDeleteAccount))
	h("PATCH /api/chats/{id}/protect", s.authed(s.handleProtect))
	h("GET /api/chats/{id}/captcha", s.authed(s.handleCaptcha))
	h("POST /api/chats/{id}/captcha", s.authed(s.handleCaptcha))
	h("POST /api/reports", s.authed(s.handleReport))
	h("GET /api/admin/reports", s.admin(s.handleAdminReports))
	h("POST /api/admin/reports/{id}", s.admin(s.handleResolveReport))
	h("POST /api/secret", s.authed(s.handleNewSecret))
	h("GET /api/secret", s.authed(s.handleSecretChats))
	h("POST /api/secret/{id}/accept", s.authed(s.handleAcceptSecret))
	h("POST /api/secret/{id}/messages", s.authed(s.handleSecretSend))
	h("GET /api/secret/{id}/messages", s.authed(s.handleSecretInbox))
	h("POST /api/secret/{id}/ack", s.authed(s.handleSecretAck))
	h("POST /api/secret/{id}/media-done", s.authed(s.handleSecretMediaDone))
	h("DELETE /api/secret/{id}", s.authed(s.handleCloseSecret))
	// 2.0: stickers, GIFs, live locations, close friends, story archive and highlights.
	h("GET /api/stickers", s.authed(s.handleStickers))
	h("POST /api/stickers/packs", s.authed(s.handleCreatePack))
	h("GET /api/stickers/packs/{id}", s.authed(s.handleGetPack))
	h("PATCH /api/stickers/packs/{id}", s.authed(s.handleUpdatePack))
	h("DELETE /api/stickers/packs/{id}", s.authed(s.handleDeletePack))
	h("POST /api/stickers/packs/{id}/stickers", s.authed(s.handleAddSticker))
	h("POST /api/stickers/packs/{id}/install", s.authed(s.handleInstallPack))
	h("DELETE /api/stickers/packs/{id}/install", s.authed(s.handleInstallPack))
	h("DELETE /api/stickers/{sid}", s.authed(s.handleDeleteSticker))
	h("GET /api/gifs", s.authed(s.handleGifs))
	h("POST /api/gifs", s.authed(s.handleCreateGif))
	h("POST /api/gifs/{id}/save", s.authed(s.handleSaveGif))
	h("DELETE /api/gifs/{id}/save", s.authed(s.handleSaveGif))
	h("DELETE /api/gifs/{id}", s.authed(s.handleDeleteGif))
	h("PUT /api/messages/{id}/location", s.authed(s.handleLiveLocation))
	h("GET /api/me/close-friends", s.authed(s.handleCloseFriends))
	h("PUT /api/me/close-friends", s.authed(s.handleCloseFriends))
	h("GET /api/stories/archive", s.authed(s.handleStoryArchive))
	h("GET /api/users/{id}/highlights", s.authed(s.handleHighlights))
	h("POST /api/highlights", s.authed(s.handleSaveHighlight))
	h("PUT /api/highlights/{id}", s.authed(s.handleSaveHighlight))
	h("DELETE /api/highlights/{id}", s.authed(s.handleDeleteHighlight))
	h("GET /api/me/storage", s.authed(s.handleMyStorage))
	h("GET /api/sync", s.authed(s.handleSync))
	h("POST /api/messages/forward", s.authed(s.handleForward))
	h("PUT /api/messages/{id}/reaction", s.authed(s.handleReaction))
	h("POST /api/messages/{id}/pin", s.authed(s.handlePin))
	h("DELETE /api/messages/{id}/pin", s.authed(s.handlePin))
	h("POST /api/messages/{id}/opened", s.authed(s.handleOpened))
	h("GET /api/chats/{id}/pins", s.authed(s.handlePins))
	h("PATCH /api/chats/{id}/ttl", s.authed(s.handleSetTTL))
	h("DELETE /api/me/media/{id}", s.authed(s.handleDeleteMyMedia))
	mux.HandleFunc("GET /media/{id}", s.handleServeMedia)
	mux.HandleFunc("GET /map/{z}/{x}/{y}", s.handleMapTile)
	mux.HandleFunc("GET /media/{id}/{variant}", s.handleServeMedia)

	h("GET /api/stories", s.authed(s.handleListStories))
	h("POST /api/stories", s.authed(s.handleCreateStory))
	h("DELETE /api/stories/{id}", s.authed(s.handleDeleteStory))
	h("POST /api/stories/{id}/view", s.authed(s.handleViewStory))
	h("PUT /api/stories/{id}/like", s.authed(s.handleLikeStory))
	h("GET /api/stories/{id}/viewers", s.authed(s.handleStoryViewers))
	h("POST /api/stories/{id}/reply", s.authed(s.handleReplyStory))

	h("GET /api/push/key", s.authed(s.handlePushKey))
	h("POST /api/push/subscribe", s.authed(s.handlePushSubscribe))
	h("POST /api/push/unsubscribe", s.authed(s.handlePushUnsubscribe))

	h("GET /api/calls", s.authed(s.handleCallHistory))
	h("GET /api/calls/ice", s.authed(s.handleICE))

	h("GET /api/ads", s.authed(s.handleActiveAds))
	h("POST /api/ads/{id}/impression", s.authed(s.handleAdImpression))
	mux.HandleFunc("GET /go/ad/{id}", s.handleAdClick)
	mux.HandleFunc("GET /go/net/{id}", s.handleNetAdClick)

	h("GET /api/folders", s.authed(s.handleFolders))
	h("PUT /api/folders", s.authed(s.handleFolders))
	h("GET /api/contact-notes", s.authed(s.handleContactNotes))
	h("PUT /api/contact-notes/{id}", s.authed(s.handleSaveContact))
	h("PUT /api/me/birthday", s.authed(s.handleMyBirthday))
	h("GET /api/me/business", s.authed(s.handleBusiness))
	h("PUT /api/me/business", s.authed(s.handleBusiness))
	h("GET /api/quick-replies", s.authed(s.handleQuickReplies))
	h("PUT /api/quick-replies", s.authed(s.handleQuickReplies))
	h("GET /api/bots", s.authed(s.handleMyBots))
	h("POST /api/bots", s.authed(s.handleCreateBot))
	h("PATCH /api/bots/{id}", s.authed(s.handleUpdateBot))
	h("DELETE /api/bots/{id}", s.authed(s.handleDeleteBot))
	h("GET /api/bots/{id}/commands", s.authed(s.handleBotCommands))
	h("POST /api/messages/{id}/callback", s.authed(s.handleBotCallback))
	h("GET /api/chats/{id}/webhooks", s.authed(s.handleChatWebhooks))
	h("POST /api/chats/{id}/webhooks", s.authed(s.handleChatWebhooks))
	h("DELETE /api/chats/{id}/webhooks", s.authed(s.handleChatWebhooks))
	h("POST /hooks/{token}", s.handleIncomingWebhook)
	h("POST /api/chats/{id}/export", s.authed(s.handleExportStart))
	h("GET /api/export/{ticket}", s.handleExportDownload)
	h("POST /api/import/telegram", s.authed(s.handleTelegramImport))
	h("GET /.well-known/openid-configuration", s.handleOIDCDiscovery)
	h("GET /oauth/jwks", s.handleOIDCJWKS)
	h("POST /oauth/token", s.handleOAuthToken)
	h("GET /oauth/userinfo", s.handleOAuthUserinfo)
	h("POST /oauth/userinfo", s.handleOAuthUserinfo)
	h("GET /api/oauth/client", s.authed(s.handleOAuthClientInfo))
	h("POST /api/oauth/authorize", s.authed(s.handleOAuthAuthorize))
	h("GET /api/admin/oauth-clients", s.admin(s.handleAdminOAuthClients))
	h("POST /api/admin/oauth-clients", s.admin(s.handleAdminOAuthClients))
	h("DELETE /api/admin/oauth-clients", s.admin(s.handleAdminOAuthClients))
	h("GET /api/group-calls", s.authed(s.handleGroupCalls))
	h("GET /api/group-calls/link/{code}", s.authed(s.handleGroupCallLink))
	h("GET /api/admin/stats", s.admin(s.handleAdminStats))
	h("GET /api/admin/insights", s.admin(s.handleAdminInsights))
	h("GET /api/admin/users/{id}", s.admin(s.handleAdminUserDetail))
	h("POST /api/admin/users/{id}/action", s.admin(s.handleAdminUserAction))
	h("GET /api/admin/rooms/{id}", s.admin(s.handleAdminRoomDetail))
	h("PATCH /api/admin/rooms/{id}", s.admin(s.handleAdminUpdateRoom))
	h("POST /api/admin/broadcast", s.admin(s.handleAdminBroadcast))
	h("GET /api/admin/audit", s.admin(s.handleAdminAudit))
	h("GET /api/admin/system", s.admin(s.mainOnly(s.handleAdminSystem)))
	h("GET /api/admin/users", s.admin(s.handleAdminUsers))
	h("PATCH /api/admin/users/{id}", s.admin(s.handleAdminUpdateUser))
	h("DELETE /api/admin/users/{id}", s.admin(s.handleAdminDeleteUser))
	h("GET /api/admin/rooms", s.admin(s.handleAdminRooms))
	h("DELETE /api/admin/rooms/{id}", s.admin(s.handleAdminDeleteRoom))
	h("GET /api/admin/settings", s.admin(s.handleAdminGetSettings))
	h("PUT /api/admin/settings", s.admin(s.handleAdminSaveSettings))
	h("GET /api/admin/ads", s.admin(s.handleAdminAds))
	h("POST /api/admin/ads", s.admin(s.handleAdminSaveAd))
	h("PUT /api/admin/ads/{id}", s.admin(s.handleAdminSaveAd))
	h("DELETE /api/admin/ads/{id}", s.admin(s.handleAdminDeleteAd))
	h("GET /api/admin/invites", s.admin(s.handleAdminInvites))
	h("POST /api/admin/invites", s.admin(s.handleAdminCreateInvite))
	h("DELETE /api/admin/invites/{code}", s.admin(s.handleAdminDeleteInvite))
	h("GET /api/admin/backup", s.admin(s.mainOnly(s.handleAdminBackup)))
	h("POST /api/admin/backup/ticket", s.admin(s.mainOnly(s.handleAdminBackupTicket)))
	h("GET /api/migrate/{ticket}", s.handleBackupDownload)
	h("POST /api/admin/restore", s.admin(s.mainOnly(s.handleAdminRestore)))
	h("DELETE /api/admin/restore", s.admin(s.mainOnly(s.handleAdminCancelRestore)))
	h("GET /api/admin/backups", s.admin(s.mainOnly(s.handleAdminBackups)))
	h("PUT /api/admin/backups", s.admin(s.mainOnly(s.handleAdminBackups)))
	h("POST /api/admin/backups", s.admin(s.mainOnly(s.handleAdminBackups)))
	h("DELETE /api/admin/backups/{name}", s.admin(s.mainOnly(s.handleAdminDeleteBackup)))
	h("GET /api/admin/outbound", s.admin(s.mainOnly(s.handleAdminOutbound)))
	h("PUT /api/admin/outbound", s.admin(s.mainOnly(s.handleAdminOutbound)))
	h("POST /api/admin/outbound/test", s.admin(s.mainOnly(s.handleAdminOutboundTest)))
	h("GET /api/admin/storage", s.admin(s.handleAdminStorage))
	h("POST /api/admin/storage/preview", s.admin(s.handleAdminStoragePreview))
	h("POST /api/admin/storage/cleanup", s.admin(s.handleAdminStorageCleanup))
	h("GET /api/admin/netads", s.admin(s.handleAdminNetAds))
	h("GET /api/admin/tls", s.admin(s.mainOnly(s.tlsAvailable(s.handleAdminTLS))))
	h("PUT /api/admin/tls", s.admin(s.mainOnly(s.tlsAvailable(s.handleAdminSaveTLS))))
	h("POST /api/admin/tls/domains", s.admin(s.mainOnly(s.tlsAvailable(s.handleAdminAddDomain))))
	h("DELETE /api/admin/tls/domains/{name}", s.admin(s.mainOnly(s.tlsAvailable(s.handleAdminRemoveDomain))))
	h("GET /api/admin/tls/domains/{name}/check", s.admin(s.mainOnly(s.handleAdminCheckDomain)))
	h("POST /api/admin/netads", s.admin(s.handleAdminNetAds))

	h("GET /api/platform/me", s.admin(s.handlePlatformMe))
	h("GET /api/platform/tenants", s.superAdmin(s.handlePlatformTenants))
	h("POST /api/platform/tenants", s.superAdmin(s.handlePlatformCreate))
	h("PATCH /api/platform/tenants/{slug}", s.superAdmin(s.handlePlatformUpdate))
	h("DELETE /api/platform/tenants/{slug}", s.superAdmin(s.handlePlatformDelete))
	h("POST /api/platform/tenants/{slug}/domains", s.superAdmin(s.handlePlatformDomain))
	h("DELETE /api/platform/tenants/{slug}/domains/{name}", s.superAdmin(s.handlePlatformDomain))
	h("POST /api/platform/tenants/{slug}/access", s.superAdmin(s.handlePlatformAccess))
	h("POST /api/platform/tenants/{slug}/backup", s.superAdmin(s.handlePlatformBackup))
	h("GET /api/platform/tenants/{slug}/logo", s.superAdmin(s.handlePlatformLogo))
	h("POST /api/platform/tenants/{slug}/logo", s.superAdmin(s.handlePlatformLogo))
	h("GET /api/platform/tenants/{slug}/usage", s.superAdmin(s.handlePlatformUsage))
	h("GET /api/platform/usage.csv", s.superAdmin(s.handlePlatformUsageCSV))
	h("GET /api/platform/tenants/{slug}/estimate", s.superAdmin(s.handlePlatformEstimate))
	h("GET /api/platform/billing", s.superAdmin(s.handlePlatformBilling))
	h("PUT /api/platform/billing", s.superAdmin(s.handlePlatformBilling))
	h("GET /api/platform/invoices", s.superAdmin(s.handlePlatformInvoices))
	h("POST /api/platform/invoices", s.superAdmin(s.handlePlatformInvoices))
	h("PATCH /api/platform/invoices/{id}", s.superAdmin(s.handlePlatformInvoice))
	h("GET /api/admin/invoices", s.admin(s.handleAdminInvoices))

	mux.HandleFunc("GET /api/ws", s.handleWS)
	mux.HandleFunc("GET /api/push/stream", s.handlePushStream)
	mux.HandleFunc("GET /manifest.webmanifest", s.handleManifest)
	mux.HandleFunc("GET /app-icon/{file}", s.handleAppIcon)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
	mux.Handle("GET /api/", handlerFn(func(w http.ResponseWriter, r *http.Request) error { return errNotFound }))
	mux.Handle("GET /", s.staticHandler())
	// The Bot API lives at /bot<token>/<method>, like Telegram's, which a route pattern can't
	// express (the token is glued to "bot").
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rest, ok := strings.CutPrefix(r.URL.Path, "/bot"); ok {
			if token, method, ok := strings.Cut(rest, "/"); ok && strings.Contains(token, ":") && method != "" && !strings.Contains(method, "/") {
				s.handleBotAPI(w, r, token, method)
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

// requestRestart stops the server cleanly; the service manager starts it again.
func (s *Server) requestRestart() {
	s.restartMu.Do(func() { close(s.restartCh) })
}
