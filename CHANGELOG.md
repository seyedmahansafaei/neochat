# Changelog

All notable changes to NeoChat are documented in this file.

## [Unreleased]

### Added

- Aurora, a new look and the default for new installs: slow moving light in the brand color behind floating panes, in light and dark, on computers and phones. Existing sites keep their look until an admin picks it in Admin > Branding
- The NeoAurora mark as the built-in logo: browser tab, home screen, notifications, install prompt and the Android app. With another brand color it is white on a tile of that color; an uploaded logo still replaces it
- An opening: light gathers into the logo and bursts into the app. Once per start; a tap or key skips it, and it stays away when a message or call is being opened
- A wave of light with each new message, and a message of one emoji rains it down the chat. All of it follows "reduce motion"

### Fixed

- A message sent during a short network drop could stay on its clock forever; it is now tried again by itself
- After changing networks the app could look connected while receiving nothing; it now notices and reconnects
- The sign-in screen no longer flashes for people who are signed in

## [2.9.3] - 2026-11-25

Group calls work with three or more people again, keep playing when minimized, and ring the group. No database changes.

### Fixed

- In a group call, voice chat or meeting with three or more people, whoever joined later could not hear or see some of the people already in the room. The media relay put their sound and camera on the newcomer's own sending slots, which the app keeps for sending only. Everyone now hears and sees everyone
- Minimizing a group call stopped everyone's sound. It now keeps playing until you leave the call

### Changed

- Starting a call or voice chat in a group rings every member like an incoming call, in the app and as a notification, until they join, decline or about 45 seconds pass. Channels, Spaces and live streams still only announce themselves

## [2.9.2] - 2026-11-25

Two new templates for every site and brand, Glass and Minimal (Fluent), and the brand color now changes everything it should. No database changes.

### Added

- Templates: Admin > Branding has a choice of three looks, drawn small in the brand color: Classic, Glass and Minimal (Fluent). Each brand picks its own, also in the new-brand form. They cover the app and the admin panel, on computers and phones, light and dark
- Glass: frosted, translucent panes over a soft backdrop made from the brand color (or the admin's background image). On phones it follows iOS's Liquid Glass: only the floating controls are glass (tab bar, round buttons, search, segments, the chat's top controls and the message box), with a bright specular edge, the current tab as a lens in the brand color, messages scrolling underneath with a soft fade instead of frosted bars, and your own messages in the brand color. With "reduce transparency" or without backdrop-filter support everything turns solid
- Minimal (Fluent): after Microsoft's Fluent 2, with a slim app bar, neutral layers, hairline strokes, quiet shadows and Segoe UI, keeping the app's rounded corners. Its icons are Microsoft's Fluent System Icons (MIT), loaded only on sites that use the template

### Fixed

- Picking blue (#0a84ff) or purple (#7a5af8) as the brand color was quietly turned back into teal on every save; any color now sticks. Installs still on those old default colors move to teal once
- The built-in app icon (used when no logo is uploaded) was always teal. It is now drawn in the brand color everywhere: admin panel, sign-in page, browser tab and the installed app's icon, for brands too
- The logo preview in Branding showed the old color until a reload

## [2.9.1] - 2026-11-25

The Brands section no longer disappears for main-site admins who are not the platform owner. No database changes.

### Fixed

- Only the platform owner (by default the main site's first admin) manages brands, but every other admin simply saw no Brands section and no reason why. Main-site admins now see the section with the owner's name and the command that makes their own account the owner
- `sudo neochat platform-owner <user>` was missing from the installed `neochat` command. It now works, and without a name it shows the current owner. The change applies at once, without a restart
- A banned first admin no longer stays the platform owner

## [2.9.0] - 2026-11-25

Brands (one server running separate messengers for different customers), extra domains, full backups with moving to a new server, an international outbound through v2ray, and a redesigned admin panel for phones. The main database gains an `invoices` table, added by itself on start; a backup made with 2.9.0 restores only on 2.9.0 or newer. The plan behind it is in `docs/PLATFORM_PLAN.md`.

### Added

- Brands (the platform): the platform owner, the main site's first admin, can run fully separate messengers on the same server, each with its own domains, name, color, accounts, chats, media and admin panel. Each brand has its own folder and database, so no request can reach another brand's data; the certificates, call relay, group-call media port and outbound are shared from the main site. Admin > Brands creates a brand (domains, admin account, color, tagline, language, registration, account and storage limits, required network ads), shows its usage, signs the owner in to the brand's admin panel with a one-time link, adds and removes domains, suspends, resets an admin password, downloads a brand's backup and removes a brand (its data moves to `tenants-deleted/`). A brand's admin does not see the server-wide pages (SSL, outbound, backups, system). `neochat platform-owner <user>` names another owner
- Brand extras: the owner uploads a brand's logo from the platform panel (it becomes the app icon and sign-in logo), sets how many calls a brand may run at once (1:1 and group together; more are refused with a clear message), and sees each brand's monthly usage for the last six months (new accounts, active people, messages, uploaded volume, calls and call minutes), with a CSV of one month for every brand for invoicing
- Brand invoices: a platform tariff (monthly fee, per account past the free ones, per GB of media, per call minute) with an optional tariff per brand; invoices are worked out from each brand's monthly usage, issued by hand or automatically on the 1st for the month before, marked paid or void, and printed or saved as PDF. A brand's admin sees and prints its own invoices in its panel
- Extra domains: the site can open on any number of other names, each with its own certificate (Let's Encrypt or uploaded), whatever the main certificate is. Admin > Domains & SSL lists them with their state and expiry and checks where each name's DNS points. A failed Let's Encrypt order pauses only that domain. From the terminal: `neochat domains`, or `neochat tls add|remove <domain>`
- Full backups: one `.tar.gz` with the database, every certificate (Let's Encrypt cache and extra domains included) and, if chosen, all media. Built while it downloads, so it needs no extra disk space. Admin > Backup & migration, or `sudo neochat backup`
- Restore and moving servers: a backup is unpacked and checked first (format, version, database integrity) and swapped in only at the next start; the replaced data is kept in `.before-restore-<time>`. Upload a backup in the admin panel (the server restarts into it under systemd), run `sudo neochat restore <file>`, or install a new server straight from a backup with `install --restore <file>`
- Migration links: the old server makes a six-hour link, and one command on the new server installs NeoChat and pulls the full backup from it
- Automatic daily backups of the database and certificates, keeping the last N copies, with download and delete in the admin panel
- International outbound: push notifications, Let's Encrypt, network ads and map tiles can leave through a SOCKS/HTTP proxy or a v2ray config. Paste a vless (Reality, WS, gRPC, XHTTP), vmess, trojan or shadowsocks link or an Xray JSON; NeoChat writes the config, runs Xray-core as a child process and restarts it if it stops. A test button times a request abroad. `sudo neochat xray` installs Xray-core (or takes a downloaded zip when the server has no internet)

### Changed

- The admin panel groups its sections (Overview, Community, Brand & revenue, Access, Server & network, Maintenance). On phones it opens on a settings-style list and every section is its own screen with a back button; the phone's back gesture, the browser's back button and a swipe from the edge all return to the list

## [2.8.2] - 2026-11-19

Security fixes, and group calls started from the chat header by the owner and admins given the right. No database changes.

### Added

- Groups and channels show call buttons in the chat header (Voice call and Video call in groups, Go live in channels), next to search, for the owner and for admins with the "Calls" right. While a call is on, everyone gets Join instead. Starting one still asks first, because it notifies the members
- Making a member an admin now shows the rights to give in the same step, "Calls" included, so a member can be made an admin who starts voice and video chats in that group or channel

### Security

- Forwarding messages into a chat skipped its rules: a restricted member, or any member of a group where only admins may write, could still post by forwarding, links and media bans and slow mode did not apply, and someone who had been blocked could forward into the blocker's private chat. Forwards now follow the same rules as a typed message
- Scheduled messages skipped a group's permissions and restrictions too, and still went out into a channel after the sender stopped being an admin. The rules are now checked when the message is scheduled and again when it is sent
- An admin with only the "Add admins" right could make an admin with the usual rights (ban, delete and more) that they did not have themselves, and could demote admins the owner had appointed so that they could then be removed. New admins now get at most the rights of the admin who adds them, and only the owner can change or demote an existing admin

## [2.8.1] - 2026-11-19

Call buttons in group profiles. No server or database changes.

### Fixed

- Group profiles on phones had no way to start a call, and on desktop it was hidden behind a "Voice chat" menu. Groups now show Voice call and Video call in the same place as a person's profile, and channels show Go live. Starting one opens a sheet that names the group, says how many members get notified and asks which kind of call (voice chat or Space; video chat or live), so a stray tap never notifies everyone. While a call is on, the button becomes Join (or Listen for a Space) for every member

## [2.8.0] - 2026-11-18

Group Spaces with notifications, a blue tick for verified accounts, and reserved usernames. The database updates itself on first start (one new column).

### Added

- Spaces in groups: admins start a Space from the group's voice chat menu. Members get a notification ("<name> started a Space") and join as listeners; the host and admins approve who speaks. Speakers can turn on their camera or share their screen when the server allows video
- Starting a voice chat, video chat or Space in a group or channel now notifies its members with a push notification that opens the chat and joins. The person who started it, members who muted the chat and people outside the group are not notified
- Blue tick for verified accounts: server admins verify an account from the admin panel (user list or user page, with a "Verified" filter and an audit log entry). The tick shows next to the name in the chat list, chat header, profile, member lists, search and group messages. The server's own NeoChat account is always verified

### Security

- Reserved usernames: names like `admin`, `support`, `moderator`, `system` and `neochat` can no longer be taken as a username, public link or bot username (case and `_` are ignored). Accounts and public links that already had one get a number added at the end (`admin` -> `admin1`), and each renamed person gets a note with the new name. Server admins and the first account made at setup keep theirs

## [2.7.2] - 2026-11-17

Smoother chats, links to people and channels, and notifications that open their chat. No database changes.

### Added

- Links like `chat.example.com/username` (or `/@username`) open that person's chat, or the channel or group (its preview with Join when you are not in it), like Telegram's links; links of this server inside messages open in the app, and Android opens them in the installed app

### Fixed

- "Typing…" no longer pops in: the row under the messages folds open and shut, and the status in the header and the chat list crossfades
- The keyboard closed after each message sent with the Send button
- Tapping a notification often did not open its chat on iPhone, and the chat did not show its newest messages; it now opens at the bottom with the latest messages

## [2.7.1] - 2026-11-17

A fix for the installed iPhone app. No server or database changes.

### Fixed

- Installed iPhone app: the bottom tab bar was cut in half on iOS versions that give the page less height than the screen

## [2.7.0] - 2026-11-16

Secret chats that are complete, an in-app map, and layout fixes. The database needs no change. The server now fetches map tiles from the internet (OpenStreetMap by default); where that is not reachable, an admin can set another tile service, or turn the map off, under Settings → Calls & network → Map.

### Added

- Secret chats carry photos, videos, files and voice messages, encrypted on the phone with a fresh key for each file; the server keeps only the ciphertext, and only until the other device has fetched it
- Secret chats are rows of the chat list, under All and Private, with their last message and unread count; a request is accepted or declined right in its row, and a long press or right click deletes a chat
- A real map for locations: the message shows the place on a map, a tap opens it full screen with zoom, and a place can be chosen by moving the map (also when the phone cannot tell its position). Map tiles come through the server, which fetches each tile once and keeps it

### Fixed

- A new secret chat seemed never to appear, and so could not be deleted, while the chat list was on Private: secret chats showed only under All
- The server's own account was offered for a secret chat, which then failed
- When the other person ended a secret chat it vanished without a word and its messages stayed in the browser's storage; now it says so and nothing is left on the device
- Desktop settings: the profile photo spilled over the name
- Installed app: the top row of Settings sat lower than on the other tabs, and on iPhone a large empty band showed under the tab bar
- The QR code button is gone from Settings for now

## [2.6.0] - 2026-11-15

Video meetings for many people, and calls that work on more phones. No new ports and no database changes: meetings use the group calls' media port opened since 2.5.0.

### Added

- Video meetings: a video conference that belongs to no chat. Start one from the Calls tab, give it a name and choose people to ring; their phones ring (in the app and as a ringing notification) and they join with one tap. The meeting has a link anyone on this server can use; with the waiting room on, people coming by link wait until the host lets them in. The host can ring more people, mute or remove someone, and end it for everyone. Meetings on now are listed at the top of the Calls tab for the people in them
- Big rooms stay smooth: each device receives only the cameras it shows (none while the call is tucked away or the app is in the background), and cameras send less as the room grows
- The group call grid is paged (6 on phones, 9 on computers), with whoever shows a screen and whoever spoke last first; video calls get a chat panel

### Fixed

- Video calls failed on many Android phones with "Microphone/camera access was denied" although HTTPS was on: the microphone and camera are now asked for separately, retried when the phone releases them late and tried with plainer settings; a camera that will not start no longer cancels the call, which goes on with voice
- The error now says what actually went wrong (refused by the browser, in use by another app, not found, a browser that cannot make calls)
- Switching between the front and back camera works on phones that open one camera at a time
- Calls on iPhone could stay silent: sound that arrived after the call started was never played; it now always plays, and sound the browser refuses to start begins at the next touch
- On phones the call buttons always fit on one row

## [2.5.1] - 2026-11-12

Fixes for one-to-one calls on phones. Nothing changes on the server side.

### Fixed

- After something covered the app for a moment during a video call (a system dialog, an alert, the app switcher), the screen could stop answering: tapping no longer brought back the call buttons, and after the call the chat would not scroll. A leftover invisible picture-in-picture layer caught every touch; it is now removed whenever the app comes back
- The call no longer goes silent or freezes after such an interruption: the sound and picture start again by themselves, the sound goes back to the speaker it was on, and a camera or microphone the phone took away comes back
- Turning a phone sideways no longer switches to the computer layout with the chat list and profile beside the call; the call fills the wide screen
- A picture of the other shape (a phone held upright seen on a phone turned sideways, or the other way round) is shown whole and upright instead of a cropped strip, and your own small view follows your camera's shape

## [2.5.0] - 2026-11-10

Two planned steps at once (2.2 and 2.3), a pass over how the app moves, and a round of fixes. The database upgrades itself on the first start. Group calls use one more UDP port: the top port of the call relay's range (49359 by default), which the installer already opened; on servers set up with random relay ports it is the call relay's port + 1.

### Added

- Group calls, voice chats and live streams through a small media server inside the binary (no extra software): group video calls, voice chats where listeners raise their hand and admins let them speak, and live streams in channels and groups with comments and floating reactions; admins mute or remove people, make a call link that asks the host before letting someone in, and can record their own live stream, which is posted to the chat when it ends
- Live story: go live for the people you talk to from the stories row
- Screen sharing in one-to-one video calls on computers
- Noise suppression and automatic volume for calls, each with an on/off switch in Settings
- Chat folders of your own (chat types, chosen chats, chats left out, only unread, without muted), kept on the server so every device has the same tabs
- A private name, a note and a birthday for each person; your own birthday with its own privacy rule; a reminder above the chat list on someone's birthday
- Tools for a support account: quick replies with "/", a greeting for new people (again after a quiet spell) and an away message, always or outside opening hours
- Bots: make one in Settings and get a token; programs talk to it with a subset of Telegram's Bot API at /bot<token>/ (getMe, getUpdates, webhooks, sendMessage and files, buttons under messages with callback answers, the "/" command menu, editing and deleting), so most existing bots work by changing the server address
- Incoming webhooks for channels and groups: anything sent to the address is posted (Slack, Mattermost and Discord style JSON, or plain text)
- Export a chat as a readable page or JSON, with its photos and files, in one ZIP
- Import a chat from Telegram Desktop's export (JSON, zipped) into a new group or one you run, with times, authors, replies, photos, videos, voice messages and files
- Several accounts on one device, switching without signing out
- Sign in with NeoChat: an OpenID Connect provider, so the organization's other systems (portal, wiki, GitLab, Grafana…) let people in with their NeoChat account; admins register each system in the admin panel
- Admin panel: daily, weekly and monthly active people, a 30-day chart of messages, active senders, sign-ups and calls, busy hours by weekday, what kinds of messages are sent, the busiest groups and the most active people, calls, security and feature use (counts only, never content); a window for each account (devices, two-step, passkeys, activity) with signing out everywhere and turning off two-step, a window for each group or channel with its members and handing it over to a new owner; announcements from the server's account to everyone or to people active lately; a log of every admin action
- Sheets, menus, confirmations, notices, the side panel and the "scroll down" button now leave with a short animation instead of vanishing
- On computers: an ink ripple under the mouse on rows, menu items and buttons; frosted-glass context menus and a softly blurred app behind dialogs; messages settle in when a chat opens; scrollbars appear only under the pointer
- Changing the theme opens the new one as a circle from where you clicked (in browsers that support it)
- Unread counters pop when they change, and photos and profile pictures fade in as they load

### Changed

- Profile photos are larger, and a tap opens them full screen
- Settings rows carry less explanatory text
- Reactions sit inside the bubble as pills, yours filled, with a small pop when added, like Telegram
- Hiding your own last seen also hides everyone else's from you
- The emoji panel opens at once and closes when you tap anywhere else

### Fixed

- Settings rows with a menu (like automatic deletion) no longer squeeze their label
- The privacy cards in Settings were squashed on phones
- The settings header on the installed iPhone app lined its buttons up differently from other screens
- Swiping from the edge on iPhone did not close a profile
- Less empty space under the bottom bar on iPhones with Face ID
- On computers, the pinned message and topic bars were hidden under the chat header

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
