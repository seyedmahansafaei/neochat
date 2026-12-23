import { useEffect, useState } from "react";
import { get } from "../api";
import type { User } from "../types";
import { useApp } from "../store";

export function useMedia(query: string) {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const fn = () => setMatch(mq.matches);
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, [query]);
  return match;
}

/**
 * The phone layout: narrow screens, and a phone turned sideways (a touch screen this short is never
 * a tablet or a computer). Without the second part, turning the phone to watch a video call wide
 * switched to the computer layout with the chat list and profile beside it.
 * Keep in sync with the same media queries in the stylesheets.
 */
export const PHONE_QUERY = "(max-width: 760px), (pointer: coarse) and (max-height: 520px)";
export const useMobile = () => useMedia(PHONE_QUERY);

/**
 * The link to the server as the titles show it: "ok", or after a short grace (so a quick reconnect
 * never flashes) "connecting" while the network is there and "offline" while it is not.
 */
export function useConnState(): "ok" | "connecting" | "offline" {
  const connected = useApp((s) => s.connected);
  const [late, setLate] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    if (connected) return setLate(false);
    const id = setTimeout(() => setLate(true), 1200);
    return () => clearTimeout(id);
  }, [connected]);
  useEffect(() => {
    const on = () => setOnline(navigator.onLine);
    window.addEventListener("online", on);
    window.addEventListener("offline", on);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", on);
    };
  }, []);
  if (connected || !late) return "ok";
  return online ? "connecting" : "offline";
}

/** People the user talks to, online first — refreshed on presence changes. */
export function useContacts() {
  const [list, setList] = useState<User[]>([]);
  const chats = useApp((s) => s.chats);
  const directCount = Object.values(chats).filter((c) => c.type === "direct").length;
  useEffect(() => {
    get<User[]>("/api/contacts")
      .then(setList)
      .catch(() => {});
  }, [directCount]);
  // keep presence fresh from chat peers (which receive realtime presence events)
  const peers = new Map<number, User>();
  for (const c of Object.values(chats)) if (c.peer) peers.set(c.peer.id, c.peer);
  return list
    .map((u) => ({ ...u, ...(peers.get(u.id) || {}) }))
    .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeen - a.lastSeen);
}

/** Re-render every `ms` so relative times ("5 minutes ago", call timers) stay current. */
export function useTick(ms = 30_000) {
  const [, set] = useState(0);
  useEffect(() => {
    if (ms <= 0) return; // 0 = paused
    const id = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

/**
 * The shape of what a <video> is showing right now. It changes when either phone turns sideways
 * (the camera then sends wide frames), so the views follow it instead of keeping the first shape.
 */
export function useVideoShape(ref: React.RefObject<HTMLVideoElement>, on: boolean) {
  const [shape, setShape] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return setShape(null);
    const read = () => {
      const w = el.videoWidth;
      const h = el.videoHeight;
      setShape((s) => (!w || !h ? null : s && s.w === w && s.h === h ? s : { w, h }));
    };
    read();
    el.addEventListener("loadedmetadata", read);
    el.addEventListener("resize", read);
    return () => {
      el.removeEventListener("loadedmetadata", read);
      el.removeEventListener("resize", read);
    };
  }, [ref, on]);
  return shape;
}
