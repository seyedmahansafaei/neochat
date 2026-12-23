import { getToken } from "./api";
import { clearChatNotifications, notifyMessage } from "./notify";
import { useApp } from "./store";
import { loadStories, loadStoriesSoon } from "./stories";
import type { Message, PublicConfig, User } from "./types";

type Listener = (d: any) => void;
const listeners = new Map<string, Set<Listener>>();
let socket: WebSocket | null = null;
let retry = 0;
let timer: number | undefined;
let wanted = false;
let everConnected = false;

export function onEvent(type: string, fn: Listener) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type)!.add(fn);
  return () => listeners.get(type)!.delete(fn);
}

export function wsSend(t: string, d: unknown): boolean {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ t, d }));
  return true;
}

let probe: number | undefined;

/**
 * Asks the server for a sign of life. A phone that changes networks keeps the old socket "open"
 * for minutes while nothing arrives on it, so silence means: drop it and connect anew.
 */
function checkAlive() {
  const ws = socket;
  if (!ws || probe || !wsSend("ping", null)) return;
  probe = window.setTimeout(() => {
    probe = undefined;
    if (socket !== ws) return;
    // close() waits for an answer that will not come, so the end is handled right away.
    ws.onclose = ws.onmessage = null;
    ws.close();
    dropped(ws);
  }, 8000);
}

function dropped(ws: WebSocket) {
  if (socket !== ws) return;
  socket = null;
  window.clearTimeout(probe);
  probe = undefined;
  useApp.setState({ connected: false });
  if (!wanted) return;
  // Exponential backoff with jitter, capped at 15s.
  const delay = Math.min(15000, 500 * 2 ** retry) * (0.7 + Math.random() * 0.6);
  retry++;
  window.clearTimeout(timer);
  timer = window.setTimeout(connect, delay);
}

/** Set by the Android app while it is in the background, see below. */
let suspended = false;

export function connect() {
  wanted = true;
  if (suspended) return;
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/ws`);
  socket = ws;
  ws.onopen = () => ws.send(JSON.stringify({ t: "auth", d: { token: getToken() } }));
  ws.onmessage = (e) => {
    window.clearTimeout(probe); // anything at all from the server is a sign of life
    probe = undefined;
    let msg: { t: string; d: any };
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    handle(msg.t, msg.d);
    listeners.get(msg.t)?.forEach((fn) => fn(msg.d));
  };
  ws.onclose = () => dropped(ws);
}

export function disconnect() {
  wanted = false;
  window.clearTimeout(timer);
  window.clearTimeout(probe);
  probe = undefined;
  socket?.close();
  socket = null;
  useApp.setState({ connected: false });
}

// The Android app stays alive in the background to receive notifications (server/apppush.go). It
// asks the page to drop this connection meanwhile, so the person is not shown as online, and to
// connect again when it comes back to the front.
window.addEventListener("neochat:suspend", () => {
  suspended = true;
  window.clearTimeout(timer);
  socket?.close();
});
window.addEventListener("neochat:resume", () => {
  if (!suspended) return;
  suspended = false;
  window.clearTimeout(timer);
  retry = 0;
  if (wanted) connect();
});

// Reconnect immediately when the network or the tab comes back.
window.addEventListener("online", () => {
  if (wanted && !socket) {
    window.clearTimeout(timer);
    retry = 0;
    connect();
  }
  checkAlive();
  useApp.getState().flushOutbox();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && wanted && !socket) {
    window.clearTimeout(timer);
    connect();
  }
  if (document.visibilityState === "visible") checkAlive();
  reportView();
});
window.addEventListener("pagehide", () => reportView());
setInterval(() => {
  checkAlive();
  reportView(true);
}, 30_000);

// --- the chat this device has on screen ---
// The server sends no push banner to a device for the chat it is showing (the message is right
// there), so it is told whenever that changes and every 30 s while it stays the same.
let lastView = -1;
function reportView(refresh = false) {
  const s = useApp.getState();
  const id = document.visibilityState === "visible" && s.me ? s.activeChatId || 0 : 0;
  if (!refresh && id === lastView) return;
  if (id && id !== lastView) clearChatNotifications(id);
  lastView = wsSend("view", { chatId: id }) ? id : -1;
}
useApp.subscribe((s, prev) => {
  if (s.activeChatId !== prev.activeChatId) reportView();
});

function handle(t: string, d: any) {
  const s = useApp.getState();
  switch (t) {
    case "ready": {
      retry = 0;
      useApp.setState({ connected: true });
      reportView(true);
      s.setMe(d.user as User);
      s.setConfig(d.config as PublicConfig);
      // Back after a disconnect: one request brings what was missed in every chat.
      const wasConnected = everConnected;
      everConnected = true;
      s.loadChats()
        .then(async () => {
          await useApp.getState().syncNow();
          const active = useApp.getState().activeChatId;
          if (active && (!wasConnected || useApp.getState().stale[active]))
            await useApp.getState().loadMessages(active);
          await useApp.getState().flushOutbox();
          useApp.getState().prefetchRecent();
        })
        .catch(() => {});
      s.loadAds();
      loadStories();
      break;
    }
    case "auth_error":
      wanted = false;
      s.logout();
      break;
    case "message": {
      const m = d as Message;
      s.applyMessage(m);
      if (m.senderId !== s.me?.id) notifyMessage(m);
      break;
    }
    case "message_edit":
      s.applyEdit(d);
      break;
    case "message_delete":
      s.applyDelete(d.chatId, d.id, d.lastMessageId);
      break;
    case "read":
      s.applyRead(d.chatId, d.userId, d.messageId);
      break;
    case "typing":
      s.applyTyping(d.chatId, d.userId, d.action);
      break;
    case "presence":
      s.applyPresence(d.userId, {
        online: d.online,
        lastSeen: d.lastSeen,
        lastSeenHidden: d.lastSeenHidden,
      });
      break;
    case "user_update":
      s.applyUser(d);
      break;
    case "chat_update":
      s.refreshChat(d.chatId);
      break;
    case "chat_removed":
      s.removeChat(d.chatId);
      break;
    case "reactions":
      s.applyReactions(d.chatId, d.messageId, d.reactions || []);
      break;
    case "message_ttl":
      s.applyTTL(d.chatId, d.items || []);
      break;
    case "pins":
      if (s.activeChatId === d.chatId || s.pins[d.chatId]) s.loadPins(d.chatId);
      break;
    case "config":
      s.setConfig(d);
      break;
    case "ads_changed":
      s.loadAds();
      break;
    case "stories":
    case "story_views":
      loadStoriesSoon();
      break;
    case "post_comments":
      s.patchMessage(d.chatId, d.messageId, { comments: d.count });
      break;
    case "join_requests": {
      const c = s.chats[d.chatId];
      if (c) s.upsertChat({ ...c, requests: d.count });
      break;
    }
    case "draft":
      // A draft typed on another device; the open chat keeps what is being typed here.
      if (s.activeChatId !== d.chatId)
        useApp.setState((st) => ({ drafts: { ...st.drafts, [d.chatId]: d.text || "" } }));
      break;
  }
}
