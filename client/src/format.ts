import { translate, toFaDigits } from "./i18n";
import type { Chat, Message, User } from "./types";

type Lang = "fa" | "en";
const locale = (lang: Lang) => (lang === "fa" ? "fa-IR" : "en-US");

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

export function timeOf(ts: number, lang: Lang) {
  return new Intl.DateTimeFormat(locale(lang), {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(ts);
}

/** Chat-list style stamp: time today, weekday this week, date otherwise. */
export function listStamp(ts: number, lang: Lang) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  if (sameDay(d, now)) return timeOf(ts, lang);
  if (now.getTime() - ts < 6 * 864e5)
    return new Intl.DateTimeFormat(locale(lang), { weekday: "short" }).format(d);
  return new Intl.DateTimeFormat(locale(lang), { month: "short", day: "numeric" }).format(d);
}

export function dayLabel(ts: number, lang: Lang) {
  const d = new Date(ts);
  const now = new Date();
  if (sameDay(d, now)) return translate(lang, "chat.today");
  if (sameDay(d, new Date(now.getTime() - 864e5))) return translate(lang, "chat.yesterday");
  const opts: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" };
  if (d.getFullYear() !== now.getFullYear()) opts.year = "numeric";
  return new Intl.DateTimeFormat(locale(lang), opts).format(d);
}

export function presenceText(u: User | undefined, lang: Lang): string {
  if (!u) return "";
  if (u.online) return translate(lang, "presence.online");
  if (u.lastSeenHidden || !u.lastSeen) return translate(lang, "presence.recently");
  const diff = Date.now() - u.lastSeen;
  if (diff < 60_000) return translate(lang, "presence.justNow");
  const rtf = new Intl.RelativeTimeFormat(locale(lang), { numeric: "auto" });
  let t: string;
  if (diff < 3600_000) t = rtf.format(-Math.round(diff / 60_000), "minute");
  else if (diff < 86400_000) t = rtf.format(-Math.round(diff / 3600_000), "hour");
  else t = `${dayLabel(u.lastSeen, lang)} ${timeOf(u.lastSeen, lang)}`;
  return translate(lang, "presence.lastSeen", { t });
}

export function fileSize(bytes: number, lang: Lang) {
  const units = lang === "fa" ? ["بایت", "KB", "MB", "GB"] : ["B", "KB", "MB", "GB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  const s = `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
  return lang === "fa" ? toFaDigits(s) : s;
}

export function duration(sec: number, lang: Lang) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const h = Math.floor(m / 60);
  const out =
    h > 0
      ? `${h}:${String(m % 60).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${m}:${String(s).padStart(2, "0")}`;
  return lang === "fa" ? toFaDigits(out) : out;
}

export function num(n: number, lang: Lang) {
  return new Intl.NumberFormat(locale(lang)).format(n);
}

/** 950, 1.2K, 3.4M — view and comment counters. */
export function compact(n: number, lang: Lang) {
  return new Intl.NumberFormat(lang === "fa" ? "fa-IR" : "en", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(n);
}

/** Names I gave people (filled from my contact notes). */
export const customNames = new Map<number, string>();

export function chatTitle(c: Chat, lang: Lang) {
  if (c.saved) return translate(lang, "list.saved");
  if (c.type === "direct")
    return (c.peer && customNames.get(c.peer.id)) || c.peer?.displayName || c.peer?.username || "";
  return c.title;
}

/** A one-to-one chat with an account a server admin verified (shows a blue tick). */
export function chatVerified(c: Chat) {
  return c.type === "direct" && !c.saved && !!c.peer?.verified;
}

export function systemText(m: Message, lang: Lang, welcome?: string) {
  const name = m.sender?.displayName || "";
  const ev = m.text.split(":")[0];
  if (ev === "story_mention") return translate(lang, "sys.storyMention", { name });
  if (ev === "gcall_start" || ev === "gcall_end") {
    const [, mode, secs] = m.text.split(":");
    const what = translate(
      lang,
      mode === "call" ? "gc.videoChat" : mode === "live" ? "gc.liveStream" : "gc.voiceChat",
    );
    return ev === "gcall_start"
      ? translate(lang, "sys.gcStart", { name, what })
      : translate(lang, "sys.gcEnd", { what, time: duration(Number(secs) || 0, lang) });
  }
  if (ev === "protect_on" || ev === "protect_off")
    return translate(lang, ev === "protect_on" ? "sys.protectOn" : "sys.protectOff", { name });
  if (ev === "login_alert") {
    const x = (m.extra || {}) as unknown as {
      device?: string;
      ip?: string;
      at?: number;
      method?: string;
    };
    return translate(lang, "sys.loginAlert", {
      device: deviceLabel(x.device || ""),
      ip: x.ip || "?",
      time: x.at ? `${dateOf(x.at, lang)} ${timeOf(x.at, lang)}` : "",
    });
  }
  if (ev === "username_changed") {
    const x = (m.extra || {}) as unknown as { old?: string; new?: string };
    return translate(lang, "sys.usernameChanged", { old: x.old || "", new: x.new || "" });
  }
  if (ev === "report_reviewed") {
    const x = (m.extra || {}) as unknown as { action?: string; response?: string };
    const base = translate(
      lang,
      x.action === "dismiss" ? "sys.reportDismissed" : "sys.reportActed",
    );
    return x.response ? `${base} — ${x.response}` : base;
  }
  // A group's greeting for a newcomer; {name} becomes their name.
  if (ev === "welcome")
    return welcome ? welcome.split("{name}").join(name) : translate(lang, "sys.welcome", { name });
  const key = (
    {
      created: "sys.created",
      joined: "sys.joined",
      left: "sys.left",
      added: "sys.added",
      removed: "sys.removed",
      imported: "sys.imported",
    } as const
  )[ev as "created"];
  if (ev === "ttl") {
    const sec = Number(m.text.split(":")[1]) || 0;
    return sec
      ? translate(lang, "sys.ttlOn", { name, time: ttlLabel(sec, lang) })
      : translate(lang, "sys.ttlOff", { name });
  }
  return key ? translate(lang, key, { name }) : m.text;
}

/** "30 seconds", "1 hour", "1 week" for the self-destruct timer. */
export function ttlLabel(sec: number, lang: Lang) {
  const k =
    sec >= 604800
      ? "ttl.week"
      : sec >= 86400
        ? "ttl.day"
        : sec >= 3600
          ? "ttl.hour"
          : sec >= 60
            ? "ttl.minute"
            : "ttl.seconds";
  return translate(lang, k, { n: sec });
}

export function callInfo(m: Message): { status: string; video: boolean; duration: number } {
  try {
    return JSON.parse(m.text);
  } catch {
    return { status: "ended", video: false, duration: 0 };
  }
}

/** One-line preview of a message, used in the chat list and reply bars. */
export function preview(m: Message | undefined, lang: Lang, meId?: number): string {
  if (!m) return "";
  const t = (k: Parameters<typeof translate>[1]) => translate(lang, k);
  if (m.once) return `⏱ ${t(m.media?.kind === "video" ? "once.video" : "once.photo")}`;
  switch (m.kind) {
    case "locked":
      return `🔒 ${t("lock.locked")}`;
    case "system":
      return systemText(m, lang);
    case "call": {
      const c = callInfo(m);
      if (c.status === "ended")
        return `${c.video ? t("call.video") : t("call.voice")} · ${duration(c.duration, lang)}`;
      if (c.status === "missed" && m.senderId !== meId) return t("call.missed");
      return t(
        c.status === "rejected"
          ? "call.rejected"
          : c.status === "cancelled"
            ? "call.cancelled"
            : "call.missed",
      );
    }
    case "image":
      return `🖼 ${m.text || t("chat.photo")}`;
    case "video":
      return `🎬 ${m.text || t("chat.video")}`;
    case "voice":
      return `🎤 ${t("chat.voice")}`;
    case "audio":
      return `🎵 ${m.text || m.media?.name || t("chat.audio")}`;
    case "file":
      return `📎 ${m.text || m.media?.name || t("chat.file")}`;
    case "sticker":
      return `${m.text || "🙂"} ${t("chat.sticker")}`;
    case "gif":
      return "GIF";
    case "round":
      return `⏺ ${t("chat.round")}`;
    case "contact":
      return `👤 ${m.text}`;
    case "location":
      return `📍 ${t("loc.location")}`;
    case "poll":
      return `📊 ${m.text}`;
    case "todo":
      return `☑️ ${m.text}`;
  }
  return m.text;
}

export function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = [...parts[0]][0] || "";
  const second = parts.length > 1 ? [...parts[1]][0] || "" : "";
  return (first + second).toUpperCase();
}

/** A calendar date like "14 Azar" (the Persian calendar in Persian), with the year when it differs. */
export function dateOf(ts: number, lang: Lang) {
  const d = new Date(ts);
  const opts: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return new Intl.DateTimeFormat(locale(lang), opts).format(d);
}

/** When a file of this size, sent now, leaves the server under the admin's rules (0 = never). */
export function expiryFor(
  size: number,
  cfg: { largeFileMB?: number; largeFileDays?: number; mediaRetentionDays?: number } | null,
  from = Date.now(),
) {
  if (!cfg) return 0;
  const large = !!cfg.largeFileMB && size > cfg.largeFileMB * 1024 * 1024;
  const days = large ? cfg.largeFileDays || 0 : cfg.mediaRetentionDays || 0;
  return days > 0 ? from + days * 86_400_000 : 0;
}

/** "iPhone · Safari" from a browser's user agent, for login alerts. */
export function deviceLabel(ua: string) {
  const os =
    ["iPhone", "iPad", "Android", "Windows", "Mac OS", "Linux"].find((x) => ua.includes(x)) || "";
  const br = ["Edg/", "Firefox/", "Chrome/", "Safari/"].find((x) => ua.includes(x)) || "";
  const name = [os.replace("Mac OS", "Mac"), br.replace("Edg/", "Edge").replace("/", "")]
    .filter(Boolean)
    .join(" · ");
  return name || ua.slice(0, 40) || "?";
}
