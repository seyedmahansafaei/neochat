import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { get, mediaUrl } from "../api";
import { useCall } from "../call";
import { Icon } from "../components/Icon";
import { Avatar, BrandLogo } from "../components/ui";
import { num } from "../format";
import { translate, useT } from "../i18n";
import { useExitGhost } from "../motion";
import { syncPush } from "../notify";
import { applyUpdate, persistStorage, useUpdate } from "../update";
import { isIOS, isStandalone } from "../pwa";
import { sortedChats, useApp, type Section } from "../store";
import type { Chat, RoomPreview } from "../types";
import { CallPipWindow } from "./CallPipWindow";
import { CallView } from "./CallView";
import { GroupCallLayer } from "./GroupCallView";
import { openCallLink, useGroupCall } from "../gcall";
import { ChatList, matchesFilter } from "./ChatList";
import { Conversation } from "./Conversation";
import { useMedia, useMobile } from "./hooks";
import { InfoPanel } from "./InfoPanel";
import { InstallGuide } from "./InstallGuide";
import { backWasSystemGesture, goBack, useLayer, useNativeSwipe } from "./nav";
import { CallsPane, ExplorePane } from "./Panes";
import { RoomPreviewModal } from "./RoomPreviewModal";
import { SettingsPane } from "./SettingsPane";
import { SharedPanel, SidebarAd } from "./SharedPanel";
import { StoryLayer } from "./Stories";
import { SecretLayer } from "./SecretChats";

function useUnreadTotal() {
  return useApp((s) =>
    Object.values(s.chats).reduce(
      (n, c) => n + (c.muted || c.archived ? 0 : c.unread > 0 ? 1 : 0),
      0,
    ),
  );
}

const sections: {
  id: Section;
  icon: string;
  key: "nav.chats" | "nav.calls" | "nav.explore" | "nav.contacts" | "nav.settings";
}[] = [
  { id: "chats", icon: "chat", key: "nav.chats" },
  { id: "calls", icon: "video", key: "nav.calls" },
  { id: "explore", icon: "users", key: "nav.contacts" },
  { id: "settings", icon: "settings", key: "nav.settings" },
];

/** The reference's icon rail: brand mark, section icons with a soft active tile and edge bar, me at the bottom. */
function Rail() {
  const t = useT();
  const section = useApp((s) => s.section);
  const me = useApp((s) => s.me)!;
  const unread = useUnreadTotal();
  const lang = useApp((s) => s.lang);
  const logo = useApp((s) => s.config?.logoMedia);
  const items: { id: Section; icon: string; key: (typeof sections)[number]["key"] }[] = [
    { id: "explore", icon: "eye", key: "nav.explore" },
    { id: "chats", icon: "group", key: "nav.chats" },
    { id: "calls", icon: "video", key: "nav.calls" },
    { id: "settings", icon: "settings", key: "nav.settings" },
  ];
  const nav = useRef<HTMLDivElement>(null);
  const [lens, setLens] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = nav.current;
    if (!el) return;
    const place = () =>
      setLens(el.querySelector<HTMLElement>('[aria-current="true"]')?.offsetTop ?? null);
    place();
    const ro = new ResizeObserver(place); // the buttons are centered: a new window height moves them
    ro.observe(el);
    return () => ro.disconnect();
  }, [section]);
  return (
    <nav className="rail" aria-label="main">
      <div className="rail-logo">{logo ? <img src={mediaUrl(logo)} alt="" /> : <BrandMark />}</div>
      <div className="rail-nav" ref={nav}>
        {lens !== null && (
          <span className="rail-lens" style={{ transform: `translateY(${lens}px)` }} />
        )}
        {me.isAdmin && (
          <button
            className="rail-btn"
            onClick={() => location.assign("/admin")}
            title={t("nav.admin")}
            aria-label={t("nav.admin")}
          >
            <Icon name="gauge" size={22} />
          </button>
        )}
        {items.map((n) => {
          const on = section === n.id;
          return (
            <button
              key={n.id}
              className="rail-btn"
              aria-current={on}
              onClick={() => useApp.setState({ section: n.id })}
              title={t(n.key)}
              aria-label={t(n.key)}
            >
              <Icon name={n.icon} size={22} filled={on} />
              {n.id === "chats" && unread > 0 && <span className="badge">{num(unread, lang)}</span>}
            </button>
          );
        })}
      </div>
      <button
        className="rail-me"
        onClick={() => useApp.setState({ section: "settings" })}
        aria-label={t("nav.settings")}
      >
        <Avatar id={me.id} name={me.displayName} media={me.avatar} size={38} />
      </button>
    </nav>
  );
}

/** The app's mark without its tile: a speech bubble in the accent color. */
function BrandMark() {
  return (
    <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
      <path
        d="M16 4.5C8.8 4.5 3 9.6 3 15.9c0 3.6 1.9 6.8 4.8 8.9l-1 4.5c-.2.8.7 1.4 1.4 1l5.3-3.1c.8.1 1.6.2 2.5.2 7.2 0 13-5.1 13-11.5S23.2 4.5 16 4.5Z"
        fill="var(--accent)"
      />
      <circle cx="10.8" cy="16" r="1.8" fill="#fff" />
      <circle cx="16" cy="16" r="1.8" fill="#fff" />
      <circle cx="21.2" cy="16" r="1.8" fill="#fff" />
    </svg>
  );
}

/** Floating black tab bar: icons, and the active tab opens into a lighter pill with its name. */
function TabCapsule({ hidden }: { hidden?: boolean }) {
  const t = useT();
  const section = useApp((s) => s.section);
  const unread = useUnreadTotal();
  const lang = useApp((s) => s.lang);
  const bar = useRef<HTMLElement>(null);
  const [lens, setLens] = useState<{ x: number; w: number } | null>(null);
  useLayoutEffect(() => {
    const el = bar.current?.querySelector<HTMLElement>('button[aria-current="true"]');
    if (el) setLens({ x: el.offsetLeft, w: el.offsetWidth });
  }, [section, lang]);
  return (
    <nav className={`capsule${hidden ? " away" : ""}`} ref={bar} aria-hidden={hidden}>
      {lens && (
        <span className="lens" style={{ transform: `translateX(${lens.x}px)`, width: lens.w }} />
      )}
      {sections.map((n) => (
        <button
          key={n.id}
          aria-current={section === n.id}
          aria-label={t(n.key)}
          onClick={() => useApp.setState({ section: n.id })}
        >
          <Icon name={n.icon === "video" ? "phone" : n.icon} size={22} stroke={1.7} />
          {section === n.id && <span className="tab-label">{t(n.key)}</span>}
          {n.id === "chats" && unread > 0 && <span className="badge">{num(unread, lang)}</span>}
        </button>
      ))}
    </nav>
  );
}

function Welcome() {
  const t = useT();
  const config = useApp((s) => s.config);
  return (
    <section className="welcome">
      <BrandLogo size={88} />
      <h2>{config?.appName}</h2>
      <p>{t("chat.select")}</p>
      <p className="small">{config?.welcomeText || t("chat.selectHint")}</p>
      <div className="welcome-foot">
        <SidebarAd />
        <span className="copy">{t("common.copyright")}</span>
      </div>
    </section>
  );
}

/** A new version finished installing in the background: reload when it suits the user. */
function UpdateBanner() {
  const t = useT();
  const ready = useUpdate((s) => s.ready);
  if (!ready) return null;
  return (
    <button className="update-banner" onClick={applyUpdate}>
      <Icon name="download" size={16} />
      {t("update.ready")}
      <b>{t("update.reload")}</b>
    </button>
  );
}

function OfflineBanner() {
  const t = useT();
  const connected = useApp((s) => s.connected);
  const [show, setShow] = useState(false);
  // Avoid flashing the banner during the first quick connect.
  useEffect(() => {
    if (connected) return setShow(false);
    const id = setTimeout(() => setShow(true), 1500);
    return () => clearTimeout(id);
  }, [connected]);
  if (!show) return null;
  return (
    <div className="offline-banner">
      <span className="spinner" />
      {navigator.onLine ? t("common.connecting") : t("common.offline")}
    </div>
  );
}

/** Top-level pages of the app itself, never read as a username. */
const RESERVED = new Set([
  "admin",
  "oauth",
  "join",
  "call",
  "login",
  "logout",
  "settings",
  "index",
]);

/**
 * The username or public handle a link points at, like Telegram's t.me links:
 * /hmrayserver, /@hmrayserver (and either with a trailing slash). Usernames start with a letter
 * and are 4 to 32 letters, digits or underscores (the server's rule).
 */
function handleFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/(@?)([A-Za-z][A-Za-z0-9_]{3,31})\/?$/);
  if (!m || (!m[1] && RESERVED.has(m[2].toLowerCase()))) return null;
  return m[2];
}

/**
 * Opens a username or public handle: a chat I am already in opens straight away, a channel or
 * group I am not in shows its preview with Join, a person opens our private chat.
 */
async function openHandle(name: string, preview: (room: RoomPreview) => void) {
  const s = useApp.getState();
  try {
    const r = await get<{ users: { id: number; username: string }[]; rooms: RoomPreview[] }>(
      `/api/search?q=${encodeURIComponent(name)}`,
    );
    const rm = r.rooms.find((x) => x.handle.toLowerCase() === name.toLowerCase());
    const u = r.users.find((x) => x.username.toLowerCase() === name.toLowerCase());
    if (rm) {
      if (rm.isMember) s.openChat(rm.id);
      else preview(rm);
    } else if (u) await s.openDirect(u.id);
    else s.toast(translate(s.lang, "link.noUser", { name }), "error");
  } catch {
    s.toast(translate(s.lang, "link.noUser", { name }), "error");
  }
}

/** Opened from a notification: that chat, fresh from the server, at its newest message. */
function openFromPush(chatId: number) {
  const s = useApp.getState();
  const show = () => {
    useApp.getState().openChat(chatId);
    // The copy on the phone may be from before the app slept; the newest messages are fetched and
    // the chat is shown at the bottom once they are in.
    useApp
      .getState()
      .loadMessages(chatId)
      .catch(() => {})
      .finally(() =>
        window.dispatchEvent(new CustomEvent("neochat:to-latest", { detail: chatId })),
      );
    window.dispatchEvent(new CustomEvent("neochat:to-latest", { detail: chatId }));
  };
  if (s.chats[chatId]) show();
  s.refreshChat(chatId).then((c) => c && !s.chats[chatId] && show());
}

/**
 * iOS sometimes drops the message the service worker posts on a notification tap (the page is
 * still waking up) and opens the installed app at its start page instead of the link. The worker
 * also leaves the tap in a small cache, which the app reads whenever it comes to the front.
 */
async function takePendingOpen(): Promise<{ chatId?: number; url?: string } | null> {
  if (!("caches" in window)) return null;
  try {
    const c = await caches.open("neochat-pending");
    const res = await c.match("/__pending-open");
    if (!res) return null;
    await c.delete("/__pending-open");
    const d = (await res.json()) as { chatId?: number; url?: string; at?: number };
    // Only a tap of the last minute; an old one must not pull the user away later.
    return d.at && Date.now() - d.at < 60_000 ? d : null;
  } catch {
    return null;
  }
}

/** "/?chat=<id>&gcall=1": the notification that a room started in a chat; tapping it joins. */
function roomFromUrl(url: string): number {
  const m = url.match(/^\/\?chat=(\d+)&gcall=1$/);
  return m ? Number(m[1]) : 0;
}

/** /c/<chat>/<message>: the chat opens at that message (if I am in that chat). */
function openMessageLink(chatId: number, messageId: number) {
  const s = useApp.getState();
  const open = () => {
    useApp.getState().openChat(chatId);
    useApp.setState({ jumpTo: { chatId, messageId } });
  };
  if (s.chats[chatId]) return open();
  s.refreshChat(chatId).then((c) =>
    c ? open() : useApp.getState().toast(translate(s.lang, "story.gone"), "error"),
  );
}

function DeepLinks() {
  const [room, setRoom] = useState<{ room: RoomPreview; invite?: string } | null>(null);
  useEffect(() => {
    const path = decodeURIComponent(location.pathname);
    const join = path.match(/^\/join\/([\w-]+)/);
    const handle = handleFromPath(path);
    const msgLink = path.match(/^\/c\/(\d+)\/(\d+)/);
    const callLink = path.match(/^\/call\/([\w-]+)/);
    if (msgLink) openMessageLink(Number(msgLink[1]), Number(msgLink[2]));
    if (callLink) openCallLink(callLink[1]);
    if (join) {
      get<RoomPreview>(`/api/invite/${join[1]}`)
        .then((r) => setRoom({ room: r, invite: join[1] }))
        .catch(() => useApp.getState().toast("Invite link is invalid", "error"));
    } else if (handle) {
      openHandle(handle, (room) => setRoom({ room }));
    }
    // Opened from a notification while the app was closed: /?chat=<id>.
    const fromPush = Number(new URLSearchParams(location.search).get("chat"));
    const room = roomFromUrl(location.pathname + location.search);
    if (room) {
      takePendingOpen(); // the same tap, left for iOS
      useGroupCall.getState().joinStarted(room);
    } else if (fromPush) {
      takePendingOpen(); // the same tap, left for iOS
      openFromPush(fromPush);
    }
    if (join || handle || fromPush || msgLink || callLink)
      history.replaceState(history.state, "", "/");
  }, []);

  // A link to a message of this server, clicked inside the app, opens it here instead of a tab.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey) return;
      let url: URL;
      try {
        url = new URL(a.href);
      } catch {
        return;
      }
      const call = url.origin === location.origin && url.pathname.match(/^\/call\/([\w-]+)/);
      if (call) {
        e.preventDefault();
        openCallLink(call[1]);
        return;
      }
      const m = url.origin === location.origin && url.pathname.match(/^\/c\/(\d+)\/(\d+)/);
      if (m) {
        e.preventDefault();
        openMessageLink(Number(m[1]), Number(m[2]));
        return;
      }
      // A link to a person or a channel of this server (/name or /@name) opens it here.
      const name = url.origin === location.origin && !url.search && handleFromPath(url.pathname);
      if (!name) return;
      e.preventDefault();
      openHandle(name, (room) => setRoom({ room }));
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  // Tapping a notification while the app is open in the background.
  useEffect(() => {
    syncPush();
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type === "open-chat" && e.data.chatId) {
        // the same tap is also left in the cache for iOS; it is handled here, so it is dropped
        takePendingOpen();
        openFromPush(e.data.chatId);
      }
      const call =
        e.data?.type === "open-url" && String(e.data.url || "").match(/^\/call\/([\w-]+)$/);
      if (call) {
        takePendingOpen();
        openCallLink(call[1]);
      }
      const room = e.data?.type === "open-url" && roomFromUrl(String(e.data.url || ""));
      if (room) {
        takePendingOpen();
        useGroupCall.getState().joinStarted(room);
      }
    };
    sw.addEventListener("message", onMsg);
    // The tap the message did not bring (iOS): read when the app starts or comes to the front.
    const pending = () => {
      if (document.visibilityState !== "visible") return;
      takePendingOpen().then((d) => {
        const call = d?.url && d.url.match(/^\/call\/([\w-]+)$/);
        const room = d?.url && roomFromUrl(d.url);
        if (call) openCallLink(call[1]);
        else if (room) useGroupCall.getState().joinStarted(room);
        else if (d?.chatId) openFromPush(d.chatId);
      });
    };
    // a moment later, so a message that does arrive is handled first and the cache is empty
    const later = () => window.setTimeout(pending, 400);
    later();
    document.addEventListener("visibilitychange", later);
    window.addEventListener("focus", later);
    return () => {
      sw.removeEventListener("message", onMsg);
      document.removeEventListener("visibilitychange", later);
      window.removeEventListener("focus", later);
    };
  }, []);
  return room ? (
    <RoomPreviewModal room={room.room} invite={room.invite} onClose={() => setRoom(null)} />
  ) : null;
}

/** Keeps the last value mounted for `ms` after it becomes undefined, so screens can animate out. */
function useLeaving<T>(value: T | undefined, ms: number) {
  const last = useRef<T | undefined>(value);
  const [leaving, setLeaving] = useState<T | undefined>();
  useEffect(() => {
    if (value) {
      last.current = value;
      setLeaving(undefined);
      return;
    }
    if (!last.current) return;
    setLeaving(last.current);
    last.current = undefined;
    const id = setTimeout(() => setLeaving(undefined), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return leaving;
}

/**
 * Interactive edge swipe-back for phones. The conversation tracks the finger 1:1, the list below slides
 * in with parallax, and the release uses the flick's velocity (projected 180ms ahead) to commit or cancel.
 */
function useEdgeBack(
  root: React.RefObject<HTMLDivElement>,
  enabled: boolean,
  onCommit: () => void,
) {
  useEffect(() => {
    const el = root.current;
    if (!enabled || !el) return;
    const rtl = document.documentElement.dir === "rtl";
    const sign = rtl ? -1 : 1; // trailing direction: +x in LTR, -x in RTL
    let st: {
      id: number;
      x0: number;
      y0: number;
      t0: number;
      last: number;
      lastT: number;
      v: number;
      locked?: boolean;
    } | null = null;
    // The profile, when open, is the screen on top: it slides off over the conversation.
    const screens = () => {
      const info = el.querySelector<HTMLElement>(".push-screen.top:not(.leaving)");
      if (info)
        return { top: info, under: null as HTMLElement | null, bar: null as HTMLElement | null };
      return {
        top: el.querySelector<HTMLElement>(".push-screen:not(.top):not(.leaving)"),
        under: el.querySelector<HTMLElement>(".tab-screen"),
        bar: el.querySelector<HTMLElement>(".capsule"),
      };
    };
    const paint = (dist: number, animate: boolean) => {
      const { top, under } = screens();
      const W = el.clientWidth;
      const tr = animate ? "transform 320ms cubic-bezier(0.32, 0.72, 0, 1)" : "none";
      if (top) {
        top.style.animation = "none";
        top.style.transition = tr;
        top.style.transform = `translateX(${sign * dist}px)`;
      }
      if (under) {
        under.style.transition = tr;
        // from the resting offset (-28% toward the leading side) back to 0
        under.style.transform = `translateX(${-sign * 0.28 * W * (1 - dist / W)}px)`;
      }
    };
    const down = (e: PointerEvent) => {
      if (
        e.pointerType !== "touch" ||
        document.querySelector(".overlay, .viewer, .call-panel.full")
      )
        return;
      const edge = rtl ? el.clientWidth - e.clientX : e.clientX;
      if (edge > 28) return;
      const { top } = screens();
      if (!top) return;
      st = {
        id: e.pointerId,
        x0: e.clientX,
        y0: e.clientY,
        t0: e.timeStamp,
        last: e.clientX,
        lastT: e.timeStamp,
        v: 0,
      };
    };
    const move = (e: PointerEvent) => {
      if (!st || e.pointerId !== st.id) return;
      const dx = sign * (e.clientX - st.x0);
      const dy = e.clientY - st.y0;
      if (!st.locked) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (dx <= 0 || Math.abs(dy) > Math.abs(dx)) {
          st = null;
          return;
        }
        st.locked = true;
        el.setPointerCapture(e.pointerId);
      }
      const dt = Math.max(1, e.timeStamp - st.lastT);
      st.v = (sign * (e.clientX - st.last)) / dt; // px/ms toward trailing
      st.last = e.clientX;
      st.lastT = e.timeStamp;
      paint(Math.max(0, Math.min(dx, el.clientWidth)), false);
    };
    const up = (e: PointerEvent) => {
      if (!st || e.pointerId !== st.id) return;
      const s = st;
      st = null;
      if (!s.locked) return;
      const W = el.clientWidth;
      const dist = Math.max(0, sign * (s.last - s.x0));
      const commit = dist + s.v * 180 > W * 0.4;
      paint(commit ? W : 0, true);
      // Only transform/transition are reset: clearing the inline `animation: none` would replay the slide-in.
      const reset = () => {
        const { top, under } = screens();
        [top, under].forEach((n) => {
          if (n) {
            n.style.transform = "";
            n.style.transition = "";
          }
        });
      };
      if (commit) {
        navigator.vibrate?.(6);
        window.setTimeout(() => {
          onCommit();
          window.setTimeout(reset, 160); // after React drops the pushed state, so the parallax rule applies again
        }, 300);
      } else window.setTimeout(reset, 340);
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
  }, [root, enabled, onCommit]);
}

export function AppShell() {
  const isMobile = useMobile();
  const wide = useMedia("(min-width: 1280px)");
  const section = useApp((s) => s.section);
  const activeId = useApp((s) => s.activeChatId);
  const chat = useApp((s) => (s.activeChatId ? s.chats[s.activeChatId] : undefined));
  const infoOpen = useApp((s) => s.infoOpen);
  const callPhase = useCall((s) => s.phase);
  const callMin = useCall((s) => s.minimized);
  const callChatOpen = useCall((s) => s.chatOpen);
  const callChatId = useCall((s) => s.chatId);
  const callChat = useApp((s) => (callChatId ? s.chats[callChatId] : undefined));
  const nativeSwipe = useNativeSwipe();
  const phoneRef = useRef<HTMLDivElement>(null);
  const swiped = useRef(false);
  const swipedInfo = useRef(false);
  const leavingChat = useLeaving<Chat>(chat, 340);
  useEffect(() => {
    if (chat) swiped.current = false;
  }, [chat]);
  const commitSwipe = useCallback(() => {
    // The screen already left under the finger: skip its exit animation.
    if (useApp.getState().infoOpen) swipedInfo.current = true;
    else swiped.current = true;
    goBack();
  }, []);
  // Safari (not installed) has its own back swipe that already drives the history stack; so does an
  // installed iOS app whose system gesture could not be claimed. Ours runs everywhere else.
  const ownSwipe = !(isIOS && (!isStandalone() || nativeSwipe));
  useEdgeBack(phoneRef, isMobile && ownSwipe && !!chat, commitSwipe);
  const showInfo = infoOpen && chat ? chat : undefined;
  useEffect(() => {
    if (showInfo) swipedInfo.current = false;
  }, [showInfo]);
  const leavingInfo = useLeaving<Chat>(showInfo, 340);
  // The shared-files column stays open on wide screens; narrower ones slide it over the chat on demand.
  const [filesOpen, setFilesOpenState] = useState(() => {
    try {
      return localStorage.getItem("neochat.files") !== "0";
    } catch {
      return true;
    }
  });
  const setFilesOpen = useCallback((v: boolean) => {
    setFilesOpenState(v);
    try {
      localStorage.setItem("neochat.files", v ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, []);
  const [peek, setPeek] = useState(false);
  useEffect(() => setPeek(false), [activeId]);
  const sideOpen = wide ? filesOpen : peek;

  // Ask once to keep our offline data even when the phone runs low on space.
  useEffect(() => {
    persistStorage();
  }, []);

  // Computer shortcuts, like Telegram Desktop: Ctrl/⌘+K or Ctrl/⌘+F searches the chat list,
  // Alt+↑/↓ moves to the previous/next chat of the current folder.
  useEffect(() => {
    if (isMobile) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const chatOpen = useApp.getState().activeChatId;
      if (mod && !e.altKey && !e.shiftKey && (e.key === "f" || e.key === "F") && chatOpen) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("neochat:search-chat", { detail: chatOpen }));
        return;
      }
      if (mod && !e.altKey && (e.key === "k" || e.key === "K" || e.key === "f" || e.key === "F")) {
        const input = document.querySelector<HTMLInputElement>(".col-list .search-row input");
        if (!input) return;
        e.preventDefault();
        if (useApp.getState().section !== "chats") useApp.setState({ section: "chats" });
        input.focus();
        input.select();
        return;
      }
      if (e.altKey && !mod && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const s = useApp.getState();
        const list = sortedChats(s.chats).filter((c) => matchesFilter(c, s.filter));
        if (!list.length) return;
        e.preventDefault();
        const i = list.findIndex((c) => c.id === s.activeChatId);
        const next =
          i < 0 ? 0 : Math.min(list.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)));
        s.openChat(list[next].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMobile]);

  // Escape closes the top layer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A sheet, the photo viewer or a story closes itself first; the chat stays.
      if (e.key === "Escape" && !document.querySelector(".overlay, .viewer, .story-viewer")) {
        const s = useApp.getState();
        if (s.infoOpen) useApp.setState({ infoOpen: false });
        else if (s.activeChatId) s.openChat(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Each phone screen is a layer in the history stack: back closes exactly the top one.
  useLayer(isMobile && !!activeId, () => {
    // The system swipe already slid the screen away; don't play our exit on top of it.
    if (backWasSystemGesture()) swiped.current = true;
    useApp.getState().openChat(null);
  });
  useLayer(isMobile && !!activeId && infoOpen, () => {
    if (backWasSystemGesture()) swipedInfo.current = true;
    useApp.setState({ infoOpen: false });
  });
  const callFull =
    isMobile &&
    !callMin &&
    (callPhase === "outgoing" || callPhase === "connecting" || callPhase === "active");
  useLayer(callFull, () => useCall.getState().setMinimized(true));

  useEffect(() => {
    if (activeId && !chat) useApp.getState().openChat(null);
  }, [activeId, chat]);

  const sideExit = useExitGhost<HTMLElement>({ ms: 300, unlessReplacedBy: ".col-side" });
  const scrimExit = useExitGhost({ ms: 260, unlessReplacedBy: ".side-scrim" });

  const listPane =
    section === "calls" ? <CallsPane /> : section === "explore" ? <ExplorePane /> : <ChatList />;

  if (isMobile) {
    const stackChat = chat || (swiped.current ? undefined : leavingChat);
    const stackInfo = showInfo || (swipedInfo.current ? undefined : leavingInfo);
    return (
      <div className={`phone${chat ? " pushed" : ""}`} ref={phoneRef}>
        <div className="phone-glass" />
        <div key={section} className="tab-screen">
          {section === "settings" ? <SettingsPane /> : listPane}
        </div>
        {stackChat && (
          <div className={`push-screen${chat ? "" : " leaving"}`} key={stackChat.id}>
            <Conversation chat={stackChat} />
          </div>
        )}
        {stackInfo && (
          <div className={`push-screen top${showInfo ? "" : " leaving"}`}>
            <InfoPanel chat={stackInfo} />
          </div>
        )}
        <TabCapsule hidden={!!chat} />
        {/* The chat list and chat titles say "Connecting" themselves. */}
        {section !== "chats" && !chat && <OfflineBanner />}
        <UpdateBanner />
        <DeepLinks />
        <InstallGuide />
        <StoryLayer />
        <SecretLayer />
        <GroupCallLayer />
        {callPhase !== "idle" && <CallView />}
        <CallPipWindow />
      </div>
    );
  }

  // Desktop: the reference's card — rail, list, gray center panel and the shared-files column.
  const inCall = callPhase !== "idle" && !callMin;
  let center: React.ReactNode;
  if (inCall) center = <CallView embedded />;
  else if (section === "settings") center = <SettingsPane />;
  else if (chat)
    center = (
      <Conversation
        key={chat.id}
        chat={chat}
        filesHidden={!sideOpen}
        onShowFiles={() => (wide ? setFilesOpen(true) : setPeek(true))}
      />
    );
  else center = <Welcome />;

  let side: React.ReactNode = null;
  if (inCall && callChatOpen && callChat) {
    // Chat with the same person beside the call; nothing else closes.
    side = (
      <Conversation
        key={`call-${callChat.id}`}
        chat={callChat}
        filesHidden
        onShowFiles={() => {}}
      />
    );
  } else if (chat && !inCall && section !== "settings") {
    if (showInfo) side = <InfoPanel chat={showInfo} />;
    else if (sideOpen)
      side = (
        <SharedPanel chat={chat} onHide={() => (wide ? setFilesOpen(false) : setPeek(false))} />
      );
  }

  return (
    <div className="dash">
      <div className={`dash-card${wide ? "" : " compact"}${side ? " has-side" : ""}`}>
        <Rail />
        <section className="col-list">{listPane}</section>
        <main className="col-main">{center}</main>
        {side && !wide && (
          <div
            ref={scrimExit}
            className="side-scrim"
            onClick={() =>
              inCall && callChatOpen
                ? useCall.getState().setChatOpen(false)
                : showInfo
                  ? useApp.setState({ infoOpen: false })
                  : setPeek(false)
            }
          />
        )}
        {side && (
          <aside
            ref={sideExit}
            className="col-side"
            key={inCall && callChatOpen ? "call-chat" : showInfo ? "info" : "files"}
          >
            {side}
          </aside>
        )}
      </div>
      {callPhase !== "idle" && callMin && <CallView />}
      <CallPipWindow />
      <OfflineBanner />
      <UpdateBanner />
      <DeepLinks />
      <InstallGuide />
      <StoryLayer />
      <SecretLayer />
      <GroupCallLayer />
    </div>
  );
}
