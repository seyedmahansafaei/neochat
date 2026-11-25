package main

import (
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"

	_ "modernc.org/sqlite"
)

// migrations are applied in order; PRAGMA user_version tracks progress.
var migrations = []string{
	`
CREATE TABLE settings (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE users (
	id             INTEGER PRIMARY KEY AUTOINCREMENT,
	username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
	display_name   TEXT NOT NULL,
	bio            TEXT NOT NULL DEFAULT '',
	avatar         TEXT NOT NULL DEFAULT '',
	password_hash  TEXT NOT NULL,
	is_admin       INTEGER NOT NULL DEFAULT 0,
	banned         INTEGER NOT NULL DEFAULT 0,
	deleted        INTEGER NOT NULL DEFAULT 0,
	hide_last_seen INTEGER NOT NULL DEFAULT 0,
	last_seen      INTEGER NOT NULL DEFAULT 0,
	created_at     INTEGER NOT NULL
);

CREATE TABLE sessions (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	token_hash TEXT NOT NULL UNIQUE,
	user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	user_agent TEXT NOT NULL DEFAULT '',
	ip         TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	last_used  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE chats (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	type        TEXT NOT NULL CHECK (type IN ('direct','group','channel')),
	title       TEXT NOT NULL DEFAULT '',
	handle      TEXT UNIQUE COLLATE NOCASE,
	description TEXT NOT NULL DEFAULT '',
	avatar      TEXT NOT NULL DEFAULT '',
	invite_code TEXT UNIQUE,
	owner_id    INTEGER NOT NULL DEFAULT 0,
	direct_key  TEXT UNIQUE,
	created_at  INTEGER NOT NULL,
	last_msg_id INTEGER NOT NULL DEFAULT 0,
	last_msg_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE chat_members (
	chat_id      INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	role         TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
	joined_at    INTEGER NOT NULL,
	last_read_id INTEGER NOT NULL DEFAULT 0,
	muted        INTEGER NOT NULL DEFAULT 0,
	archived     INTEGER NOT NULL DEFAULT 0,
	pinned       INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX idx_members_user ON chat_members(user_id);

CREATE TABLE messages (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id    INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	sender_id  INTEGER NOT NULL,
	kind       TEXT NOT NULL DEFAULT 'text',
	text       TEXT NOT NULL DEFAULT '',
	media_id   TEXT NOT NULL DEFAULT '',
	reply_to   INTEGER NOT NULL DEFAULT 0,
	edited_at  INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_messages_chat ON messages(chat_id, id);
CREATE INDEX idx_messages_created ON messages(created_at);
CREATE INDEX idx_messages_media ON messages(media_id) WHERE media_id <> '';

CREATE TABLE media (
	id         TEXT PRIMARY KEY,
	owner_id   INTEGER NOT NULL,
	kind       TEXT NOT NULL,
	mime       TEXT NOT NULL,
	name       TEXT NOT NULL DEFAULT '',
	size       INTEGER NOT NULL,
	width      INTEGER NOT NULL DEFAULT 0,
	height     INTEGER NOT NULL DEFAULT 0,
	has_thumb  INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_media_created ON media(created_at);

CREATE TABLE ads (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	title       TEXT NOT NULL,
	body        TEXT NOT NULL DEFAULT '',
	image       TEXT NOT NULL DEFAULT '',
	link        TEXT NOT NULL DEFAULT '',
	cta         TEXT NOT NULL DEFAULT '',
	placement   TEXT NOT NULL DEFAULT 'all',
	active      INTEGER NOT NULL DEFAULT 1,
	priority    INTEGER NOT NULL DEFAULT 0,
	starts_at   INTEGER NOT NULL DEFAULT 0,
	ends_at     INTEGER NOT NULL DEFAULT 0,
	impressions INTEGER NOT NULL DEFAULT 0,
	clicks      INTEGER NOT NULL DEFAULT 0,
	created_at  INTEGER NOT NULL
);

CREATE TABLE calls (
	id          TEXT PRIMARY KEY,
	chat_id     INTEGER NOT NULL,
	caller_id   INTEGER NOT NULL,
	callee_id   INTEGER NOT NULL,
	video       INTEGER NOT NULL DEFAULT 0,
	status      TEXT NOT NULL,
	started_at  INTEGER NOT NULL,
	answered_at INTEGER NOT NULL DEFAULT 0,
	ended_at    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_calls_caller ON calls(caller_id);
CREATE INDEX idx_calls_callee ON calls(callee_id);

CREATE TABLE invites (
	code       TEXT PRIMARY KEY,
	note       TEXT NOT NULL DEFAULT '',
	created_by INTEGER NOT NULL,
	uses       INTEGER NOT NULL DEFAULT 0,
	max_uses   INTEGER NOT NULL DEFAULT 1,
	expires_at INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
`,
	`
CREATE TABLE push_subscriptions (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	endpoint   TEXT NOT NULL UNIQUE,
	p256dh     TEXT NOT NULL,
	auth       TEXT NOT NULL,
	lang       TEXT NOT NULL DEFAULT 'en',
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_push_user ON push_subscriptions(user_id);
CREATE INDEX idx_push_session ON push_subscriptions(session_id);
`,
	// Storage rules: each file carries its own expiry (decided at upload by its size), a file whose
	// bytes were removed keeps its row so the message still shows its name and size, profile and
	// brand images are kept out of expiry and quotas, and each user may get their own quota.
	`
ALTER TABLE media ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN removed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN keep INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_media_owner ON media(owner_id);
CREATE INDEX idx_media_expires ON media(expires_at) WHERE expires_at > 0 AND removed = 0;
ALTER TABLE users ADD COLUMN quota_mb INTEGER NOT NULL DEFAULT -1;

UPDATE media SET keep = 1 WHERE id IN (
	SELECT avatar FROM users WHERE avatar <> ''
	UNION SELECT avatar FROM chats WHERE avatar <> ''
	UNION SELECT image FROM ads WHERE image <> ''
	UNION SELECT json_extract(value, '$.logoMedia') FROM settings WHERE key = 'settings'
	UNION SELECT json_extract(value, '$.backgroundMedia') FROM settings WHERE key = 'settings');

-- Servers that already had a media retention keep it for their existing files.
UPDATE media SET expires_at = created_at + 86400000 *
	(SELECT CAST(json_extract(value, '$.mediaRetentionDays') AS INTEGER) FROM settings WHERE key = 'settings')
WHERE keep = 0 AND COALESCE(
	(SELECT CAST(json_extract(value, '$.mediaRetentionDays') AS INTEGER) FROM settings WHERE key = 'settings'), 0) > 0;
`,
	// Offline sync, reactions, pins, forwarding and messages that destroy themselves or open once.
	`
CREATE TABLE events (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id    INTEGER NOT NULL,
	kind       TEXT NOT NULL,
	message_id INTEGER NOT NULL DEFAULT 0,
	user_id    INTEGER NOT NULL DEFAULT 0,
	data       TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_events_chat ON events(chat_id, id);
CREATE INDEX idx_events_created ON events(created_at);

ALTER TABLE messages ADD COLUMN client_id TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_messages_client ON messages(sender_id, client_id) WHERE client_id <> '';
ALTER TABLE messages ADD COLUMN ttl INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN destroy_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_messages_destroy ON messages(destroy_at) WHERE destroy_at > 0;
ALTER TABLE messages ADD COLUMN once INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN fwd_name TEXT NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN ttl_seconds INTEGER NOT NULL DEFAULT 0;

CREATE TABLE reactions (
	message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	user_id    INTEGER NOT NULL,
	emoji      TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (message_id, user_id)
);
CREATE TABLE pins (
	chat_id    INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	pinned_by  INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (chat_id, message_id)
);
`,
	// Stories: a photo or video for 24 hours, seen by the people one talks to 1:1 (or everyone on
	// the server); who saw it and who liked it; and replies to a story, which are direct messages.
	`
CREATE TABLE stories (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	media_id   TEXT NOT NULL,
	caption    TEXT NOT NULL DEFAULT '',
	audience   TEXT NOT NULL DEFAULT 'contacts' CHECK (audience IN ('contacts','everyone')),
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX idx_stories_user ON stories(user_id, id);
CREATE INDEX idx_stories_expires ON stories(expires_at);

CREATE TABLE story_views (
	story_id  INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
	user_id   INTEGER NOT NULL,
	viewed_at INTEGER NOT NULL,
	liked     INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (story_id, user_id)
);

ALTER TABLE messages ADD COLUMN story TEXT NOT NULL DEFAULT '';
`,
	// 1.7: a chat marked unread by hand, a wallpaper per chat (JSON), and which reactions the
	// author of the message has seen (for the "new reactions" jump button and badge).
	`
ALTER TABLE chat_members ADD COLUMN unread_mark INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_members ADD COLUMN wallpaper TEXT NOT NULL DEFAULT '';
ALTER TABLE reactions ADD COLUMN seen INTEGER NOT NULL DEFAULT 1;
CREATE INDEX idx_reactions_unseen ON reactions(message_id) WHERE seen = 0;
`,
	// 1.8: formatted text (entities), link previews, silent sends, albums, quoted replies, drafts
	// kept on the server, blocked people, scheduled messages and when each member read up to where.
	`
ALTER TABLE messages ADD COLUMN entities TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN preview TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN silent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN album TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN quote TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_members ADD COLUMN draft TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_members ADD COLUMN draft_at INTEGER NOT NULL DEFAULT 0;

CREATE TABLE blocks (
	user_id    INTEGER NOT NULL,
	blocked_id INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, blocked_id)
);

CREATE TABLE scheduled (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	sender_id   INTEGER NOT NULL,
	text        TEXT NOT NULL DEFAULT '',
	entities    TEXT NOT NULL DEFAULT '',
	media_id    TEXT NOT NULL DEFAULT '',
	reply_to    INTEGER NOT NULL DEFAULT 0,
	silent      INTEGER NOT NULL DEFAULT 0,
	send_at     INTEGER NOT NULL,
	repeat      TEXT NOT NULL DEFAULT '',
	when_online INTEGER NOT NULL DEFAULT 0,
	created_at  INTEGER NOT NULL
);
CREATE INDEX idx_scheduled_due ON scheduled(send_at);

CREATE TABLE read_log (
	chat_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	upto_id INTEGER NOT NULL,
	at      INTEGER NOT NULL
);
CREATE INDEX idx_read_log ON read_log(chat_id, upto_id);

CREATE TABLE link_previews (
	url        TEXT PRIMARY KEY,
	data       TEXT NOT NULL,
	fetched_at INTEGER NOT NULL
);
`,
	// 1.9 groups and channels: admin rights, member permissions and restrictions, slow mode,
	// member tags, rules and welcome, topics, linked discussion groups (comments), post views and
	// signatures, polls and checklists, invite links with join requests, the admin log, messages to
	// a channel, and communities.
	`
ALTER TABLE chat_members ADD COLUMN rights TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_members ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_members ADD COLUMN restricted_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_members ADD COLUMN rules_ok INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN perms TEXT NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN slow_mode INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN welcome TEXT NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN rules TEXT NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN forum INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN linked_chat INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN signatures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN dm_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN dm_of INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN dm_user INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN community INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN topic_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN views INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN author TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN thread_of INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN extra TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_messages_topic ON messages(chat_id, topic_id, id) WHERE topic_id > 0;
CREATE INDEX idx_messages_thread ON messages(thread_of) WHERE thread_of > 0;

CREATE TABLE topics (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	title       TEXT NOT NULL,
	icon        TEXT NOT NULL DEFAULT '',
	closed      INTEGER NOT NULL DEFAULT 0,
	pinned      INTEGER NOT NULL DEFAULT 0,
	created_by  INTEGER NOT NULL,
	created_at  INTEGER NOT NULL,
	last_msg_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_topics_chat ON topics(chat_id);

CREATE TABLE poll_votes (
	message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	user_id    INTEGER NOT NULL,
	options    TEXT NOT NULL,
	at         INTEGER NOT NULL,
	PRIMARY KEY (message_id, user_id)
);

CREATE TABLE post_views (
	message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	user_id    INTEGER NOT NULL,
	PRIMARY KEY (message_id, user_id)
);

CREATE TABLE invite_links (
	code       TEXT PRIMARY KEY,
	chat_id    INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	name       TEXT NOT NULL DEFAULT '',
	creator    INTEGER NOT NULL,
	max_uses   INTEGER NOT NULL DEFAULT 0,
	uses       INTEGER NOT NULL DEFAULT 0,
	expires_at INTEGER NOT NULL DEFAULT 0,
	approval   INTEGER NOT NULL DEFAULT 0,
	revoked    INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_links_chat ON invite_links(chat_id);

CREATE TABLE join_requests (
	chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	user_id INTEGER NOT NULL,
	link    TEXT NOT NULL DEFAULT '',
	at      INTEGER NOT NULL,
	PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE admin_log (
	id        INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id   INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	actor_id  INTEGER NOT NULL,
	action    TEXT NOT NULL,
	target_id INTEGER NOT NULL DEFAULT 0,
	data      TEXT NOT NULL DEFAULT '',
	at        INTEGER NOT NULL
);
CREATE INDEX idx_admin_log ON admin_log(chat_id, at);

CREATE TABLE communities (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	title       TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	owner_id    INTEGER NOT NULL,
	created_at  INTEGER NOT NULL
);
`,
	// 2.0: sticker packs, a GIF library, close friends for stories, story reactions, mentions,
	// the archive and highlights.
	`
CREATE TABLE sticker_packs (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	owner_id   INTEGER NOT NULL,
	title      TEXT NOT NULL,
	official   INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE TABLE stickers (
	id       INTEGER PRIMARY KEY AUTOINCREMENT,
	pack_id  INTEGER NOT NULL REFERENCES sticker_packs(id) ON DELETE CASCADE,
	media_id TEXT NOT NULL,
	emoji    TEXT NOT NULL DEFAULT '',
	pos      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_stickers_pack ON stickers(pack_id, pos);
CREATE TABLE user_sticker_packs (
	user_id  INTEGER NOT NULL,
	pack_id  INTEGER NOT NULL REFERENCES sticker_packs(id) ON DELETE CASCADE,
	added_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, pack_id)
);
CREATE TABLE gifs (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	media_id   TEXT NOT NULL,
	owner_id   INTEGER NOT NULL,
	library    INTEGER NOT NULL DEFAULT 0,
	tags       TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);
CREATE TABLE saved_gifs (
	user_id INTEGER NOT NULL,
	gif_id  INTEGER NOT NULL REFERENCES gifs(id) ON DELETE CASCADE,
	at      INTEGER NOT NULL,
	PRIMARY KEY (user_id, gif_id)
);
CREATE TABLE close_friends (
	user_id   INTEGER NOT NULL,
	friend_id INTEGER NOT NULL,
	PRIMARY KEY (user_id, friend_id)
);
CREATE TABLE highlights (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	title      TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE highlight_items (
	highlight_id INTEGER NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,
	story_id     INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
	pos          INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (highlight_id, story_id)
);
ALTER TABLE stories ADD COLUMN close INTEGER NOT NULL DEFAULT 0;
ALTER TABLE story_views ADD COLUMN reaction TEXT NOT NULL DEFAULT '';
`,
	// 2.1: privacy rules and exceptions, two-step verification, passkeys, session lifetime and
	// self-deletion, protected chats, anti-spam, reports, forwards that link to their author, and
	// secret chats (only ciphertext, kept until delivered).
	`
ALTER TABLE users ADD COLUMN privacy TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN totp_secret TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN totp_pending TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN session_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN auto_delete_months INTEGER NOT NULL DEFAULT 0;
CREATE TABLE privacy_exceptions (
	user_id  INTEGER NOT NULL,
	key      TEXT NOT NULL,
	other_id INTEGER NOT NULL,
	allow    INTEGER NOT NULL,
	PRIMARY KEY (user_id, key, other_id)
);
CREATE TABLE recovery_codes (
	user_id   INTEGER NOT NULL,
	code_hash TEXT NOT NULL,
	used      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_recovery_user ON recovery_codes(user_id);
CREATE TABLE passkeys (
	id         TEXT PRIMARY KEY,
	user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	public_key BLOB NOT NULL,
	alg        INTEGER NOT NULL,
	sign_count INTEGER NOT NULL DEFAULT 0,
	name       TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	last_used  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_passkeys_user ON passkeys(user_id);
CREATE TABLE reports (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	reporter    INTEGER NOT NULL,
	target_type TEXT NOT NULL,
	target_id   INTEGER NOT NULL,
	reason      TEXT NOT NULL,
	note        TEXT NOT NULL DEFAULT '',
	status      TEXT NOT NULL DEFAULT 'open',
	created_at  INTEGER NOT NULL,
	response    TEXT NOT NULL DEFAULT '',
	action      TEXT NOT NULL DEFAULT '',
	resolved_by INTEGER NOT NULL DEFAULT 0,
	resolved_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_reports_status ON reports(status, id);
ALTER TABLE chats ADD COLUMN protected INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN antispam TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_members ADD COLUMN verified INTEGER NOT NULL DEFAULT 1;
ALTER TABLE messages ADD COLUMN fwd_user INTEGER NOT NULL DEFAULT 0;
CREATE TABLE secret_chats (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	a_user     INTEGER NOT NULL,
	a_session  INTEGER NOT NULL,
	a_key      TEXT NOT NULL,
	b_user     INTEGER NOT NULL,
	b_session  INTEGER NOT NULL DEFAULT 0,
	b_key      TEXT NOT NULL DEFAULT '',
	state      TEXT NOT NULL DEFAULT 'pending',
	created_at INTEGER NOT NULL,
	closed_at  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_secret_a ON secret_chats(a_user);
CREATE INDEX idx_secret_b ON secret_chats(b_user);
CREATE TABLE secret_messages (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id    INTEGER NOT NULL REFERENCES secret_chats(id) ON DELETE CASCADE,
	to_session INTEGER NOT NULL,
	body       TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_secret_inbox ON secret_messages(chat_id, to_session);
`,
	// 2.2: what server admins did (the admin panel's log).
	`
CREATE TABLE admin_audit (
	id       INTEGER PRIMARY KEY AUTOINCREMENT,
	actor_id INTEGER NOT NULL,
	action   TEXT NOT NULL,
	target   TEXT NOT NULL DEFAULT '',
	detail   TEXT NOT NULL DEFAULT '',
	at       INTEGER NOT NULL
);
CREATE INDEX idx_admin_audit_at ON admin_audit(at);
ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0;
CREATE TABLE group_calls (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id    INTEGER NOT NULL DEFAULT 0,
	owner_id   INTEGER NOT NULL DEFAULT 0,
	mode       TEXT NOT NULL,
	started_by INTEGER NOT NULL,
	started_at INTEGER NOT NULL,
	ended_at   INTEGER NOT NULL DEFAULT 0,
	peak       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_group_calls_started ON group_calls(started_at);
`,
	// 2.3: folders, notes about people, birthdays, support accounts, bots, channel webhooks,
	// and sign-in with NeoChat for other systems (OpenID Connect).
	`
CREATE TABLE folders (
	id      INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	title   TEXT NOT NULL,
	icon    TEXT NOT NULL DEFAULT '',
	pos     INTEGER NOT NULL DEFAULT 0,
	rules   TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_folders_user ON folders(user_id, pos);
CREATE TABLE contact_notes (
	owner_id INTEGER NOT NULL,
	user_id  INTEGER NOT NULL,
	name     TEXT NOT NULL DEFAULT '',
	note     TEXT NOT NULL DEFAULT '',
	birthday TEXT NOT NULL DEFAULT '',
	PRIMARY KEY (owner_id, user_id)
);
ALTER TABLE users ADD COLUMN birthday TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN business TEXT NOT NULL DEFAULT '';
CREATE TABLE quick_replies (
	id       INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id  INTEGER NOT NULL,
	shortcut TEXT NOT NULL,
	text     TEXT NOT NULL,
	UNIQUE (user_id, shortcut)
);
CREATE TABLE bots (
	user_id        INTEGER PRIMARY KEY,
	owner_id       INTEGER NOT NULL,
	token_hash     TEXT NOT NULL UNIQUE,
	webhook        TEXT NOT NULL DEFAULT '',
	webhook_secret TEXT NOT NULL DEFAULT '',
	commands       TEXT NOT NULL DEFAULT '[]',
	created_at     INTEGER NOT NULL
);
CREATE INDEX idx_bots_owner ON bots(owner_id);
CREATE TABLE bot_updates (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	bot_id     INTEGER NOT NULL,
	payload    TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_bot_updates ON bot_updates(bot_id, id);
ALTER TABLE messages ADD COLUMN markup TEXT NOT NULL DEFAULT '';
CREATE TABLE chat_webhooks (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id    INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
	token      TEXT NOT NULL UNIQUE,
	name       TEXT NOT NULL,
	created_by INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	uses       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE oauth_clients (
	id            TEXT PRIMARY KEY,
	name          TEXT NOT NULL,
	secret_hash   TEXT NOT NULL,
	redirect_uris TEXT NOT NULL,
	created_at    INTEGER NOT NULL
);
CREATE TABLE oauth_codes (
	code_hash    TEXT PRIMARY KEY,
	client_id    TEXT NOT NULL,
	user_id      INTEGER NOT NULL,
	redirect_uri TEXT NOT NULL,
	scope        TEXT NOT NULL,
	nonce        TEXT NOT NULL DEFAULT '',
	challenge    TEXT NOT NULL DEFAULT '',
	expires_at   INTEGER NOT NULL
);
CREATE TABLE oauth_tokens (
	token_hash TEXT PRIMARY KEY,
	client_id  TEXT NOT NULL,
	user_id    INTEGER NOT NULL,
	scope      TEXT NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE TABLE oauth_grants (
	user_id   INTEGER NOT NULL,
	client_id TEXT NOT NULL,
	scope     TEXT NOT NULL,
	at        INTEGER NOT NULL,
	PRIMARY KEY (user_id, client_id)
);
`,
	`ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;
`,
	`CREATE TABLE invoices (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	number     TEXT NOT NULL UNIQUE,
	slug       TEXT NOT NULL,
	name       TEXT NOT NULL,
	month      TEXT NOT NULL,
	currency   TEXT NOT NULL,
	lines      TEXT NOT NULL,
	total      REAL NOT NULL,
	status     TEXT NOT NULL DEFAULT 'unpaid',
	note       TEXT NOT NULL DEFAULT '',
	issued_at  INTEGER NOT NULL,
	due_at     INTEGER NOT NULL,
	paid_at    INTEGER NOT NULL DEFAULT 0,
	UNIQUE (slug, month)
);
`,
}

func openDB(dataDir string) (*sql.DB, error) {
	path := filepath.Join(dataDir, "neochat.db")
	dsn := "file:" + url.PathEscape(filepath.ToSlash(path)) +
		"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(8000)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	if err := db.Ping(); err != nil {
		return nil, err
	}
	if err := migrate(db); err != nil {
		return nil, err
	}
	return db, nil
}

func migrate(db *sql.DB) error {
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		return err
	}
	for i := version; i < len(migrations); i++ {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(migrations[i]); err != nil {
			tx.Rollback()
			return fmt.Errorf("migration %d: %w", i+1, err)
		}
		if _, err := tx.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, i+1)); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}
