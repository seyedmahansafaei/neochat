# Changelog

All notable changes to NeoChat are documented in this file.

## [2.1.0] - 2026-11-10

This release brings five planned steps at once (1.7 to 2.1). The database upgrades itself on the first start; nothing needs to be done by hand.

### Added

- Chat list and conversation: swipe a chat row either way with your own choice of action (pin, read/unread, mute, archive, delete), hold a row to peek at the chat without opening or reading it, jump buttons for unread @mentions and new reactions, a date that stays on top while scrolling, big emoji without a bubble, send and delete animations, grouped bubbles with the sender's avatar sticking to their last message, frosted glass bars on iPhone, a keyboard that slides the chat up smoothly, a wallpaper per chat (pattern, color or your own photo), night mode by the clock, short vibrations on Android, keyboard shortcuts on computers, and profile tabs (media, files, links, voice, music, groups in common, stories)
- Messaging: bold, italic, underline, strikethrough, spoiler, code and links on text (toolbar and shortcuts); @mention suggestions, and mentions that notify even in a muted group; blocking people; link previews made by the server; search inside a chat with a Persian calendar jump to a date; scheduled and repeating messages and "send when online"; silent messages; photo and video albums; quoting part of a message and replying in another chat; "seen by" in small groups and read time in private chats; links to a message; drafts shared between devices; replacing a sent message's photo or file; tags for Saved Messages
- Groups and channels: admin rights one by one and a tag next to a member's name; restricting a member for an hour, a day, a week or for good; what members may send; slow mode; a welcome message and group rules that members accept before writing; topics; polls and quizzes (anonymous or public, several answers, closing time, changing a vote); shared checklists; several invite links with a name, a limit, an expiry and admin approval, with join requests; a week of admin actions; statistics; handing over ownership with your password; view counts, author signatures and comments under channel posts; private messages to a channel's admins; communities that join several groups and channels
- Media and expression: every emoji with categories, skin tones, recent ones and Persian or English search (on phones too); sticker packs made from your own pictures, added from a sticker in a chat, offered for everyone by a server admin, and suggested when you type an emoji; a GIF library kept on the server (no Tenor, no internet); round video messages (a tap on the microphone switches to the camera); a photo editor before sending (crop, rotate, draw, text, blur); trimming a video, picking its cover and making a smaller copy; voice messages at 1.5× and 2×, playing one after another and going on from where they stopped; listening to a hands-free recording and trimming it before sending; a music player for audio files with next and previous and lock-screen controls; contact cards; your location, or your live location for up to 8 hours
- Stories, part two: several stories at once, drawing and text on a photo story, @mentions that tell the person, emoji reactions, a close friends list, an archive of your past stories (kept 30 days) and highlights on your profile
- Privacy: who sees your last seen and your profile photo, who may call you, who may add you to groups and whether forwards link to your account, each as everyone, your contacts (people you have written to) or nobody, with people always or never allowed
- Security: two-step verification with an authenticator app and ten recovery codes; signing in with a passkey (Face ID, fingerprint or the phone's lock); an alert from the server's "NeoChat" account for every new sign-in; signing out devices that have not been used for a week to six months; deleting your account, now or automatically after months away
- Chats that do not allow forwarding, copying or saving (screenshots cannot be blocked by a web app)
- Secret chats: end-to-end encrypted between this device and one device of the other person, with a self-destruct timer and a key both people can compare; the server only passes encrypted text along and deletes it as soon as it is delivered (text only for now)
- Reports: anyone can report a message, an account or a group; server admins see the queue in the admin panel, act on it or dismiss it, and the reporter gets the answer
- Anti-spam for groups: a quick check for people who join by themselves, no links or files from newcomers for a while, a flood guard and words that are not allowed

### Changed

- The bottom tab bar of the installed iPhone app sits lower, closer to the edge
- Expired stories stay in your archive for 30 days instead of disappearing at once

### Fixed

- Replies were hard to read in dark mode: the quoted part takes the bubble's own colors now

## [1.6.4] - 2026-11-08

### Added

- Stories, like Telegram's: share a photo or video (with a caption) for 24 hours, seen by the people you chat with 1:1 or by everyone on the server. A row above the chats shows yours (with a + to add one) and the people with stories, a colored ring while some are not watched yet. The viewer has progress bars, tap to go back and forth, hold to pause, swipe sideways for the next person and down to close; replies arrive as direct messages that show the story they answer, a heart likes it, and your own stories list who watched and who liked them. Stories and their files are removed after a day
- Photos in the viewer zoom with two fingers, a double tap or the mouse wheel, and can be dragged while zoomed

### Changed

- The keyboard's Enter key sends the message on phones too (it reads "Send"), and the keyboard stays open after sending; Shift+Enter still starts a new line on a computer
- The microphone stands where Send is while the message box is empty, like Telegram, so sliding toward the text to cancel has the whole width

### Fixed

- Pinching or double-tapping zoomed the whole installed app out of its layout: the app no longer zooms as a page
- A notification arrived for the chat that was open on screen (always in the installed iPhone app): the server no longer sends a push to a device for the chat it is showing, and opening a chat clears its notifications
- Hold-to-record voice: slide-to-cancel could not be reached and a slightly diagonal slide cancelled or locked by accident; the first clear direction now decides, the finger is kept even when it leaves the button, and a short tap on a phone explains the gesture instead of recording
- Escape in the photo viewer or a story also closed the chat behind it

## [1.6.3] - 2026-11-04

### Added

- Voice calls on phones: the screen turns black and ignores the cheek when the phone is raised to the ear, and comes back when it is lowered or swiped up (web apps cannot read the proximity sensor; this uses the phone's tilt, or a few seconds without a touch when the tilt is not available)
- Call tuning on install and update (and `neochat tune` / menu item 12): larger UDP buffers, BBR congestion control, MTU probing, more open files, a fixed relay media port range (49160-49359/udp) opened in the firewall, and the public address advertised automatically when the server is behind NAT

### Fixed

- A camera turned off in a video call came back on after returning to the call or to the app: turning it off now releases the camera and sends nothing; it comes back only from the button, and a camera that iOS stopped in the background is restarted only if it was on
- A thin band at the bottom of the installed app: the page behind the app has the app's color, the page scroll left by the iOS keyboard is reset, and the space under the message box no longer adds a margin on top of the home-bar space

## [1.6.2] - 2026-11-04

### Added

- A crop screen for profile, group and channel photos: move with a finger, pinch or use the slider to zoom, turn by 90°; the result is an upright square photo that looks the same in every place

### Fixed

- Video and voice calls could end the moment they started: a call left over on the server (its hang-up lost with a dropped connection, or taken over by the same person's other device) made every new call fail without a word. Starting a call now ends any earlier one, only the device that was in a call can rejoin it, and every refused call says why
- Calls no longer fail when the camera rejects the requested size or a voice-message microphone is still open: they retry with plain settings, then with sound only
- Phone photos turned 90° counter-clockwise in avatars and previews (the EXIF orientation was ignored on the server); existing previews are repaired once on startup, and photo sizes are reported upright

## [1.6.1] - 2026-11-04

### Changed

- Phone: the chat list title is the app's name; while the connection is down it reads "Connecting" (or "Waiting for network") with three small dots, in the list and in the chat header
- Phone: the unread count sits on the name's line, hairline dividers separate chats, the chat header has clear voice and video call buttons, and the tab bar is smaller at the same distance from the bottom
- Phone settings: a short list where each row opens its own page (notifications and sounds, privacy and security, devices, appearance, data and storage), with back by button or swipe
- The logo from Branding is used everywhere: browser tab, home-screen icon (real PNG sizes for iPhone and Android, including a maskable one), install guide and notifications

### Fixed

- Voice messages: hold to record, let go to send, slide to cancel, slide up (or tap) to keep recording hands-free; the microphone is not requested again for every message; recordings are AAC (M4A) where the browser can make it, so iPhones play them; length and seeking work for recordings from Chrome and Firefox
- The offline media cache limit evaluated to 0, so cached photos and videos were thrown away at once
- Unread counts doubled after reconnecting
- The build scripts stamp binaries with the version in the code instead of 1.0.0

## [1.6.0] - 2026-11-04

The whole NeoChat roadmap (five releases) plus a native-style phone design.

### Added

- Navigation: one history stack for every layer (chat, info, photo, sheets, call); back closes exactly one layer, no blank page from the iOS forward swipe, Android "press back again to exit", drag down to close photos and sheets
- Downloads: in-app download manager with progress and cancel; iOS share sheet (Save to Photos / Files); `?dl=1` attachments with correct Persian file names
- Calls: survive a 30 s network drop (server grace period, ICE restart from both sides), link-quality badge, screen kept awake, real audio-output picker; floating in-app call window, chat during a call, system and desktop picture-in-picture, switch voice to video mid-call, the other side's mic/camera state, swap pictures
- Storage: photos compressed on the phone (EXIF removed), disk guard, size-based file expiry fixed at upload, per-user quotas (block or remove oldest), "My storage" in Settings, admin storage dashboard with preview of rule changes
- Offline: persistent outbox with clock icon, saved drafts, recent chats prefetched, one-request sync after reconnecting (`GET /api/sync` with a change-event log), offline video seeking from the cache, size-based media cache, local message database with offline search, "Storage & data" page, update prompt instead of silent reloads
- Privacy and messaging: password-locked messages (AES-GCM on the device), self-destructing messages per chat, view-once photos and videos, app lock with code or Face ID / fingerprint, reactions, forwarding (no second copy of files), pinned messages, profile QR codes with themes
- Phone design: large titles with round actions, pill segments, contacts card grid, floating tab bar, photo profile, profile-style settings, chat appearance (bubble themes, color, pattern, text size, motion); soft off-black and off-white with shadows. Desktop unchanged.

## [1.0.0-rc.1] - 2026-07-21

### Added

- TLS wizard API with PEM validation, cert expiry checks, Caddyfile hints, and reverse-proxy documentation
- Backup & restore admin API (`/admin/backup/*`) with scheduled backup config
- Expanded health diagnostics: LiveKit/calls, MinIO/storage, jobs, cert expiry
- Prometheus-style `/api/v1/metrics` endpoint
- Security hardening: Helmet CSP, global rate limiting, Redis login lockout, trusted devices
- Plugin SDK `createPlugin` helper and admin plugin enable/disable API
- Maintenance mode with 503 for non-admin users
- Admin pages: Backup, Performance, Maintenance; enhanced TLS and Plugins
- Release documentation, GitHub templates, offline bundle checksums/SBOM note
- LiveKit enabled by default in Docker Compose for v1

### Changed

- Version bump from 0.3.0-alpha to 1.0.0-rc.1 across all workspaces
- `CALL_PROVIDER` defaults to `livekit` in compose and bootstrap env

## [0.3.0-alpha]

- Phase 3 messaging, E2E crypto, admin panel foundations
