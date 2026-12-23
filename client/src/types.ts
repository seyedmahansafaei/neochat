export interface User {
  isBot?: boolean;
  id: number;
  username: string;
  displayName: string;
  bio: string;
  avatar: string;
  isAdmin?: boolean;
  banned?: boolean;
  deleted?: boolean;
  hideLastSeen?: boolean;
  lastSeen: number;
  lastSeenHidden?: boolean;
  online: boolean;
  createdAt: number;
  /** I have blocked this person. */
  blocked?: boolean;
  /** The server's own account (login alerts, answers to reports). */
  official?: boolean;
  /** A server admin confirmed this is the real account: a blue tick next to the name. */
  verified?: boolean;
}

/** Formatting over a message's text (UTF-16 offsets), like Telegram's message entities. */
export interface Entity {
  t: "b" | "i" | "u" | "s" | "sp" | "code" | "pre" | "q" | "qx" | "link";
  o: number;
  l: number;
  u?: string;
}

export interface LinkPreview {
  url: string;
  site?: string;
  title?: string;
  description?: string;
  /** a media id on this server */
  image?: string;
  imageW?: number;
  imageH?: number;
}

export interface Media {
  id: string;
  kind: "image" | "video" | "audio" | "voice" | "file";
  mime: string;
  name: string;
  size: number;
  width?: number;
  height?: number;
  hasThumb?: boolean;
  /** When the file leaves the server (0/absent = never); expired = it already has. */
  expiresAt?: number;
  expired?: boolean;
}

export interface Reaction {
  emoji: string;
  users: number[];
}

export interface Message {
  /** A bot's buttons under the message. */
  markup?: unknown;
  id: number;
  chatId: number;
  senderId: number;
  sender: {
    id: number;
    username: string;
    displayName: string;
    avatar: string;
    verified?: boolean;
  };
  kind:
    | "text"
    | "image"
    | "video"
    | "audio"
    | "voice"
    | "file"
    | "system"
    | "call"
    | "locked"
    | "poll"
    | "todo"
    | "sticker"
    | "gif"
    | "round"
    | "contact"
    | "location";
  text: string;
  media?: Media;
  replyTo?: number;
  reply?: { id: number; kind: string; text: string; senderName: string; chatId?: number };
  editedAt?: number;
  createdAt: number;
  clientId?: string;
  /** Self-destruct: seconds after being seen; destroyAt once the countdown started. */
  ttl?: number;
  destroyAt?: number;
  /** View-once: 1 = not opened yet, 2 = opened (the file is gone). */
  once?: 1 | 2;
  /** "Forwarded from …" */
  fwdName?: string;
  /** The author of a forwarded message, when they allow linking to them. */
  fwdUser?: number;
  reactions?: Reaction[];
  /** The story this message answers (sent from the story viewer). */
  story?: StoryRef;
  entities?: Entity[];
  preview?: LinkPreview;
  /** Sent without a notification sound. */
  silent?: boolean;
  /** Photos and videos sent together share this id and show as one grid. */
  album?: string;
  /** The part of the answered message this reply quotes. */
  quote?: string;
  /** Forum groups: the topic (0/absent = General). */
  topicId?: number;
  /** Channel posts: views, the signature, and comments in the discussion group. */
  views?: number;
  author?: string;
  comments?: number;
  /** A comment on this channel post (lives in the discussion group). */
  threadOf?: number;
  extra?: PollData | TodoData | StickerData | GifData | ContactData | LocationData | VideoData;
  // client-only state for optimistic sends
  pending?: boolean;
  failed?: boolean;
  progress?: number;
  localUrl?: string;
  /** Deleted: plays its exit animation, then leaves the list. */
  removing?: boolean;
}

export type ChatType = "direct" | "group" | "channel";

export interface Chat {
  id: number;
  type: ChatType;
  title: string;
  handle: string;
  description: string;
  avatar: string;
  inviteCode?: string;
  ownerId: number;
  createdAt: number;
  lastMessageAt: number;
  role: "owner" | "admin" | "member";
  muted: boolean;
  archived: boolean;
  pinned: boolean;
  lastReadId: number;
  othersReadId: number;
  unread: number;
  memberCount: number;
  /** Self-destruct timer for new messages in this chat, seconds (0 = off). */
  ttl?: number;
  peer?: User;
  lastMessage?: Message;
  saved?: boolean;
  /** Marked unread by hand (cleared when the chat is read). */
  unreadMark?: boolean;
  /** Unread messages in a group that @mention me or reply to me. */
  mentions?: number;
  /** My messages with reactions I have not seen. */
  reactionsUnread?: number;
  /** This chat's wallpaper for me, JSON of {@link Wallpaper} ("" = the app's default). */
  wallpaper?: string;
  /** My unsent text here, the same on every device. */
  draft?: string;
  draftAt?: number;
  /** Groups and channels: my admin rights and tag, a restriction on me, the group's options. */
  myRights?: Rights;
  myTitle?: string;
  restrictedUntil?: number;
  rulesOk?: boolean;
  perms?: Perms;
  slowMode?: number;
  welcome?: string;
  rules?: string;
  forum?: boolean;
  linkedChat?: number;
  signatures?: boolean;
  dmEnabled?: boolean;
  dmOf?: number;
  dmUser?: number;
  community?: number;
  /** Join requests waiting (admins). */
  requests?: number;
  /** No forwarding, copying or saving in this chat. */
  protected?: boolean;
  /** The group's anti-spam rules (admins only). */
  antiSpam?: AntiSpam;
  /** I joined a group with a newcomer check and have not answered it yet. */
  needCaptcha?: boolean;
}

export type RightName =
  | "delete"
  | "ban"
  | "pin"
  | "invite"
  | "info"
  | "calls"
  | "promote"
  | "topics";
export type Rights = Partial<Record<RightName, boolean>>;
export type PermName = "send" | "media" | "voice" | "links" | "polls" | "invite" | "pin" | "topics";
export type Perms = Partial<Record<PermName, boolean>>;

export interface PollData {
  type: "poll";
  q: string;
  opts: string[];
  multi?: boolean;
  anon?: boolean;
  quiz?: boolean;
  correct?: number[];
  expl?: string;
  closeAt?: number;
  revote?: boolean;
  closed?: boolean;
  votes: number[];
  voters: number;
}

export interface TodoData {
  type: "todo";
  title: string;
  items: { id: number; t: string; by: number; done?: number; at?: number }[];
  othersAdd?: boolean;
  othersMark?: boolean;
}

export interface Topic {
  id: number;
  chatId: number;
  title: string;
  icon?: string;
  closed?: boolean;
  pinned?: boolean;
  createdBy: number;
  lastMessageAt: number;
  unread?: number;
}

export interface Wallpaper {
  kind: "pattern" | "color" | "photo";
  color?: string;
  media?: string;
  blur?: boolean;
  /** 0..80, percent of darkening over a photo */
  dim?: number;
}

export interface PublicConfig {
  appName: string;
  tagline: string;
  logoMedia: string;
  backgroundMedia: string;
  accentColor: string;
  template?: "aurora" | "classic" | "glass" | "fluent";
  defaultLang: "fa" | "en";
  defaultTheme: "dark" | "light" | "auto";
  welcomeText: string;
  registration: "open" | "invite" | "closed";
  minPasswordLen: number;
  allowUserRooms: boolean;
  maxImageMB: number;
  maxVideoMB: number;
  maxFileMB: number;
  maxMessageLen: number;
  clientCacheMessages: number;
  mediaCacheDays: number;
  largeFileMB: number;
  largeFileDays: number;
  mediaRetentionDays: number;
  callsEnabled: boolean;
  groupCallsEnabled?: boolean;
  /** The in-app map (tiles through this server); off when the admin cleared its source. */
  mapsEnabled?: boolean;
  /** The map comes from OpenStreetMap, which asks to be credited on it. */
  mapOSM?: boolean;
  videoCallsEnabled: boolean;
  adsEnabled: boolean;
  adsChannelEvery: number;
  reactionEmojis: string[];
  setupRequired: boolean;
  /** One of the platform's brands (not the main site): server-wide admin pages are hidden. */
  tenant?: boolean;
  version: string;
  copyright: string;
}

export interface Ad {
  /** number for the server's own ads, "net:<id>" for NeoAurora network ads */
  id: number | string;
  source?: "network";
  badge?: string;
  title: string;
  body: string;
  image: string;
  link: string;
  cta: string;
  placement: "all" | "chatlist" | "channel" | "sidebar" | "chattop" | "admin";
  active: boolean;
  priority: number;
  startsAt: number;
  endsAt: number;
  impressions?: number;
  clicks?: number;
  createdAt?: number;
}

export interface RoomPreview {
  id: number;
  type: ChatType;
  title: string;
  handle: string;
  description: string;
  avatar: string;
  memberCount: number;
  isMember: boolean;
  /** Joining asks the admins first. */
  approval?: boolean;
}

export interface CallEntry {
  id: string;
  chatId: number;
  outgoing: boolean;
  peer: User;
  video: boolean;
  status: "ended" | "missed" | "rejected" | "cancelled";
  startedAt: number;
  answeredAt: number;
  endedAt: number;
}

export interface Member {
  user: User;
  role: "owner" | "admin" | "member";
  joinedAt: number;
  title?: string;
  rights?: Rights;
  restrictedUntil?: number;
}

export interface StoryRef {
  id: number;
  media: string;
  kind: string;
  thumb?: boolean;
}

export interface Story {
  id: number;
  userId: number;
  media: Media;
  caption?: string;
  audience: "contacts" | "everyone";
  createdAt: number;
  expiresAt: number;
  seen?: boolean;
  liked?: boolean;
  /** The emoji I answered with. */
  reaction?: string;
  /** For the author's close friends only. */
  close?: boolean;
  /** Only on the author's own stories. */
  views?: number;
  likes?: number;
}

export interface StoryGroup {
  user: User;
  stories: Story[];
}

export interface StoryViewer {
  user: User;
  viewedAt: number;
  liked?: boolean;
  reaction?: string;
}

// 2.0: stickers, GIFs, contact cards, locations, video cover and trim, highlights.
export interface StickerData {
  type: "sticker";
  id: number;
  pack: number;
}
export interface GifData {
  type: "gif";
  id: number;
}
export interface ContactData {
  type: "contact";
  userId: number;
  username: string;
  name: string;
  avatar?: string;
}
export interface LocationData {
  type: "location";
  lat: number;
  lng: number;
  acc?: number;
  title?: string;
  liveUntil?: number;
  updatedAt?: number;
}
export interface VideoData {
  type: "video";
  cover?: string;
  start?: number;
  end?: number;
}
export interface Sticker {
  id: number;
  packId: number;
  mediaId: string;
  kind: "image" | "video";
  emoji?: string;
}
export interface StickerPack {
  id: number;
  title: string;
  ownerId: number;
  official?: boolean;
  added?: boolean;
  stickers: Sticker[];
}
export interface Gif {
  id: number;
  media: Media;
  tags?: string;
  library?: boolean;
  saved?: boolean;
  ownerId: number;
}
export interface Highlight {
  id: number;
  title: string;
  stories: Story[];
}

export interface AntiSpam {
  captcha?: boolean;
  newbieHours?: number;
  flood?: boolean;
  words?: string[];
}
