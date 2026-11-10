import { useEffect, useMemo, useRef, useState } from "react";
import { del, get, post } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal } from "../components/ui";
import { dayLabel, preview, timeOf } from "../format";
import { errorText, toFaDigits, useT } from "../i18n";
import { useApp } from "../store";
import type { Chat, Message, User } from "../types";
import { onEvent } from "../ws";

type Lang = "fa" | "en";

// ---------------------------------------------------------------------------- calendar

const persianParts = new Intl.DateTimeFormat("en-u-ca-persian-nu-latn", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const dayOf = (d: Date, persian: boolean) =>
  persian
    ? Number(persianParts.formatToParts(d).find((p) => p.type === "day")!.value)
    : d.getDate();
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** Every day of the month (Persian in Persian, Gregorian otherwise) that contains `anchor`. */
function monthOf(anchor: Date, persian: boolean): Date[] {
  let first = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  while (dayOf(first, persian) !== 1) first = addDays(first, -1);
  const days = [first];
  for (let d = addDays(first, 1); dayOf(d, persian) !== 1; d = addDays(d, 1)) days.push(d);
  return days;
}

/** Pick a day of the chat; its first message opens. Persian calendar in Persian. */
export function CalendarPopover({
  lang,
  onPick,
  onClose,
}: {
  lang: Lang;
  onPick: (dayStart: Date) => void;
  onClose: () => void;
}) {
  const persian = lang === "fa";
  const [anchor, setAnchor] = useState(() => new Date());
  const days = useMemo(() => monthOf(anchor, persian), [anchor, persian]);
  const title = new Intl.DateTimeFormat(persian ? "fa-IR-u-ca-persian" : "en-US", {
    month: "long",
    year: "numeric",
  }).format(days[0]);
  // Persian weeks start on Saturday, English ones on Sunday.
  const offset = persian ? (days[0].getDay() + 1) % 7 : days[0].getDay();
  const heads = persian ? ["ش", "ی", "د", "س", "چ", "پ", "ج"] : ["S", "M", "T", "W", "T", "F", "S"];
  const today = new Date();
  const same = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const num = (n: number) => (persian ? toFaDigits(String(n)) : String(n));
  return (
    <div className="cal-pop" role="dialog" onClick={(e) => e.stopPropagation()}>
      <div className="cal-head">
        <button
          className="icon-btn"
          onClick={() => setAnchor(addDays(days[0], -1))}
          aria-label="previous month"
        >
          <Icon name="back" size={18} className="flip-rtl" />
        </button>
        <b>{title}</b>
        <button
          className="icon-btn"
          onClick={() => setAnchor(addDays(days[days.length - 1], 1))}
          disabled={days[days.length - 1] >= today}
          aria-label="next month"
        >
          <Icon name="forward" size={18} className="flip-rtl" />
        </button>
      </div>
      <div className="cal-grid">
        {heads.map((h, i) => (
          <span key={`h${i}`} className="cal-wd">
            {h}
          </span>
        ))}
        {Array.from({ length: offset }, (_, i) => (
          <span key={`e${i}`} />
        ))}
        {days.map((d) => (
          <button
            key={d.getTime()}
            className={`cal-day${same(d, today) ? " today" : ""}`}
            disabled={d > today}
            onClick={() => {
              onPick(d);
              onClose();
            }}
          >
            {num(dayOf(d, persian))}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------- search in a chat

const KINDS = ["photo", "video", "file", "link", "voice"] as const;

/** The header's search mode: results by text and/or kind, up/down through them, a calendar. */
export function ChatSearchBar({
  chat,
  onJump,
  onClose,
}: {
  chat: Chat;
  onJump: (id: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<(typeof KINDS)[number] | "">("");
  const [results, setResults] = useState<Message[] | null>(null);
  const [at, setAt] = useState(-1);
  const [list, setList] = useState(false);
  const [calendar, setCalendar] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  useEffect(() => {
    if (!q.trim() && !kind) {
      setResults(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      get<{ messages: Message[] }>(
        `/api/chats/${chat.id}/search?q=${encodeURIComponent(q.trim())}&kind=${kind}`,
      )
        .then((r) => {
          if (!live) return;
          setResults(r.messages);
          setAt(r.messages.length ? 0 : -1);
          if (r.messages.length) onJump(r.messages[0].id);
        })
        .catch(() => live && setResults([]));
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [q, kind, chat.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = (i: number) => {
    if (!results || i < 0 || i >= results.length) return;
    setAt(i);
    onJump(results[i].id);
  };
  const n = results?.length ?? 0;
  const count = (x: number) => (lang === "fa" ? toFaDigits(String(x)) : String(x));

  return (
    <div className="chat-search" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div className="cs-row">
        <button className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
          <Icon name="x" size={19} />
        </button>
        <input
          ref={input}
          className="cs-input"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("search.inChat")}
          enterKeyHint="search"
          onKeyDown={(e) => {
            if (e.key === "Enter") go(e.shiftKey ? at - 1 : at + 1);
          }}
        />
        {results !== null && (
          <button className="cs-count" onClick={() => setList(!list)} aria-expanded={list}>
            {n ? `${count(at + 1)}/${count(n)}` : t("search.none")}
          </button>
        )}
        <button
          className="icon-btn"
          onClick={() => go(at + 1)}
          disabled={!n || at >= n - 1}
          aria-label={t("search.older")}
        >
          <Icon name="down" size={18} className="rot180" />
        </button>
        <button
          className="icon-btn"
          onClick={() => go(at - 1)}
          disabled={!n || at <= 0}
          aria-label={t("search.newer")}
        >
          <Icon name="down" size={18} />
        </button>
        <button
          className="icon-btn"
          onClick={() => setCalendar(!calendar)}
          aria-label={t("search.byDate")}
        >
          <Icon name="clock" size={18} />
        </button>
      </div>
      <div className="cs-kinds">
        {KINDS.map((k) => (
          <button
            key={k}
            className={kind === k ? "on" : ""}
            onClick={() => setKind(kind === k ? "" : k)}
          >
            {t(`search.k.${k}`)}
          </button>
        ))}
      </div>
      {list && results && n > 0 && (
        <div className="cs-list">
          {results.map((m, i) => (
            <button
              key={m.id}
              className={i === at ? "on" : ""}
              onClick={() => {
                go(i);
                setList(false);
              }}
            >
              <b>{m.senderId === meId ? t("common.you") : m.sender.displayName}</b>
              <span>{preview(m, lang, meId)}</span>
              <em>{dayLabel(m.createdAt, lang)}</em>
            </button>
          ))}
        </div>
      )}
      {calendar && (
        <CalendarPopover
          lang={lang}
          onClose={() => setCalendar(false)}
          onPick={(d) =>
            get<{ id: number }>(`/api/chats/${chat.id}/at?ts=${d.getTime()}`)
              .then((r) => r.id && onJump(r.id))
              .catch(() => {})
          }
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------- seen by

export function ReadersSheet({ message, onClose }: { message: Message; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [list, setList] = useState<{ user: User; readAt: number }[] | null>(null);
  useEffect(() => {
    get<{ user: User; readAt: number }[]>(`/api/messages/${message.id}/readers`)
      .then(setList)
      .catch(() => setList([]));
  }, [message.id]);
  return (
    <Modal title={t("seen.title")} onClose={onClose}>
      {list === null && <span className="spinner" />}
      {list?.length === 0 && <div className="empty-line">{t("seen.nobody")}</div>}
      <div className="readers">
        {list?.map((r) => (
          <div className="reader" key={r.user.id}>
            <Avatar id={r.user.id} name={r.user.displayName} media={r.user.avatar} size={38} />
            <span className="grow">{r.user.displayName}</span>
            <span className="when">
              {r.readAt
                ? `${dayLabel(r.readAt, lang)} ${timeOf(r.readAt, lang)}`
                : t("seen.hidden")}
            </span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- quote (phone)

/** On a phone: the message's text to select a part of, which the reply then quotes. */
export function QuoteSheet({
  message,
  onQuote,
  onClose,
}: {
  message: Message;
  onQuote: (q: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const take = () => {
    const sel = window.getSelection();
    const text =
      sel && box.current && sel.anchorNode && box.current.contains(sel.anchorNode)
        ? sel.toString().trim()
        : "";
    onQuote(text || message.text);
    onClose();
  };
  return (
    <Modal
      title={t("quote.title")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary btn-block" onClick={take}>
          {t("quote.use")}
        </button>
      }
    >
      <p className="quote-hint">{t("quote.hint")}</p>
      <div className="quote-src" ref={box}>
        {message.text}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- scheduled

export interface ScheduledItem {
  id: number;
  chatId: number;
  text: string;
  sendAt: number;
  repeat?: "daily" | "weekly";
  whenOnline?: boolean;
  media?: { name: string };
}

/** The chat's scheduled messages of mine, kept fresh by the server's "scheduled" event. */
export function useScheduled(chatId: number) {
  const [list, setList] = useState<ScheduledItem[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      get<ScheduledItem[]>(`/api/chats/${chatId}/scheduled`)
        .then((l) => live && setList(l))
        .catch(() => {});
    load();
    const off = onEvent("scheduled", (d: { chatId: number }) => d.chatId === chatId && load());
    return () => {
      live = false;
      off();
    };
  }, [chatId]);
  return list;
}

export function ScheduledSheet({ list, onClose }: { list: ScheduledItem[]; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const act = (p: Promise<unknown>) =>
    p.catch((e) => useApp.getState().toast(errorText(lang, e), "error"));
  return (
    <Modal title={t("sched.title")} onClose={onClose}>
      {list.length === 0 && <div className="empty-line">{t("sched.none")}</div>}
      <div className="sched-list">
        {list.map((s) => (
          <div className="sched-row" key={s.id}>
            <div className="grow">
              <div className="sched-text">{s.text || s.media?.name || t("chat.file")}</div>
              <div className="sched-when">
                {s.whenOnline
                  ? t("sched.whenOnline")
                  : `${dayLabel(s.sendAt, lang)} ${timeOf(s.sendAt, lang)}`}
                {s.repeat && ` · ${t(s.repeat === "daily" ? "sched.daily" : "sched.weekly")}`}
              </div>
            </div>
            <button
              className="icon-btn"
              onClick={() => act(post(`/api/scheduled/${s.id}/send`))}
              aria-label={t("sched.sendNow")}
              title={t("sched.sendNow")}
            >
              <Icon name="plane" size={18} className="flip-rtl" />
            </button>
            <button
              className="icon-btn"
              onClick={() => act(del(`/api/scheduled/${s.id}`))}
              aria-label={t("common.delete")}
            >
              <Icon name="trash" size={18} />
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/** Pick when a message goes out, and whether it repeats. */
export function ScheduleModal({
  onSchedule,
  onClose,
}: {
  onSchedule: (sendAt: number, repeat: "" | "daily" | "weekly") => void;
  onClose: () => void;
}) {
  const t = useT();
  const pad = (n: number) => String(n).padStart(2, "0");
  const local = (d: Date) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const [when, setWhen] = useState(() => local(new Date(Date.now() + 60 * 60_000)));
  const [repeat, setRepeat] = useState<"" | "daily" | "weekly">("");
  const at = new Date(when).getTime();
  const ok = Number.isFinite(at) && at > Date.now() + 30_000;
  return (
    <Modal
      title={t("sched.new")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          disabled={!ok}
          onClick={() => {
            onSchedule(at, repeat);
            onClose();
          }}
        >
          {t("sched.schedule")}
        </button>
      }
    >
      <label className="field">
        <span>{t("sched.when")}</span>
        <input
          type="datetime-local"
          className="input"
          value={when}
          min={local(new Date(Date.now() + 60_000))}
          onChange={(e) => setWhen(e.target.value)}
        />
      </label>
      <label className="field">
        <span>{t("sched.repeat")}</span>
        <select
          className="select"
          value={repeat}
          onChange={(e) => setRepeat(e.target.value as "" | "daily" | "weekly")}
        >
          <option value="">{t("sched.once")}</option>
          <option value="daily">{t("sched.daily")}</option>
          <option value="weekly">{t("sched.weekly")}</option>
        </select>
      </label>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- saved tags

/** Saved Messages: the reactions I put on them work as tags; one tap filters by it. */
export function SavedTags({
  messages,
  meId,
  value,
  onChange,
}: {
  messages: Message[];
  meId: number;
  value: string;
  onChange: (tag: string) => void;
}) {
  const t = useT();
  const tags = useMemo(() => {
    const count = new Map<string, number>();
    for (const m of messages)
      for (const r of m.reactions || [])
        if (r.users.includes(meId)) count.set(r.emoji, (count.get(r.emoji) || 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1]);
  }, [messages, meId]);
  if (!tags.length) return null;
  return (
    <div className="saved-tags" role="toolbar" aria-label={t("tags.title")}>
      <button className={!value ? "on" : ""} onClick={() => onChange("")}>
        {t("tags.all")}
      </button>
      {tags.map(([emoji, n]) => (
        <button
          key={emoji}
          className={value === emoji ? "on" : ""}
          onClick={() => onChange(value === emoji ? "" : emoji)}
        >
          {emoji} <span>{n}</span>
        </button>
      ))}
    </div>
  );
}
