import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { InlineKeyboard } from "./ChatTools23";
import { mediaUrl } from "../api";
import { useCall } from "../call";
import { Icon } from "../components/Icon";
import { Avatar, usePress, VerifiedBadge } from "../components/ui";
import { cancelDownload, saveFile, startDownload, useDownload } from "../downloads";
import { callInfo, compact, dateOf, duration, fileSize, systemText, timeOf } from "../format";
import { translate, useT } from "../i18n";
import { useApp } from "../store";
import type { Chat, Message } from "../types";
import { canPlay, releaseMic } from "../voice";
import { StoryQuote } from "./Stories";
import { PollContent, TodoContent } from "./PollsTodo";
import {
  ContactContent,
  GifContent,
  LocationContent,
  RoundContent,
  StickerContent,
} from "./Extras20";
import { AudioTrack } from "./Music";
import { playNextVoice, RATES, setVoiceRate, voiceRate, voiceResume } from "../player";
import type { VideoData } from "../types";
import { renderRich } from "../richtext";
import { haptic } from "../haptics";
import {
  ForwardLabel,
  LockedContent,
  OnceContent,
  react,
  Reactions,
  TtlBadge,
} from "./MessageExtras";

const urlRe = /(https?:\/\/[^\s<]+[^\s<.,:;"')\]!?])/g;

// A message of one to three emoji is shown big, without a bubble, like Telegram.
const emojiPart =
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3|[#*0-9])+$/u;
const hasEmoji = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;
const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;
export function emojiCount(text: string): number {
  const s = text.trim();
  if (!s || s.length > 40 || !hasEmoji.test(s)) return 0;
  const parts = segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : Array.from(s);
  const glyphs = parts.filter((g) => g.trim());
  if (glyphs.length > 3 || !glyphs.every((g) => emojiPart.test(g) && hasEmoji.test(g))) return 0;
  return glyphs.length;
}
const mentionRe = /(@[a-zA-Z][a-zA-Z0-9_]{3,31})/g;

/** Links open in a new tab; @usernames are tinted with the accent like the reference's mentions. */
function linkify(text: string): ReactNode[] {
  const parts = text.split(urlRe);
  return parts.flatMap((p, i) =>
    i % 2 === 1
      ? [
          <a key={i} href={p} target="_blank" rel="noopener noreferrer">
            {p}
          </a>,
        ]
      : p.split(mentionRe).map((q, j) =>
          j % 2 === 1 ? (
            <span key={`${i}-${j}`} className="mention">
              {q}
            </span>
          ) : (
            q
          ),
        ),
  );
}

/** Swipe a bubble toward the inline start to reply; it follows the finger, ticks at the threshold, springs back. */
function useSwipeReply(onReply: (() => void) | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  const st = useRef<{ x0: number; y0: number; locked?: "x" | "y"; passed: boolean } | null>(null);
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const sign = rtl ? 1 : -1;
  const TH = 64;
  const paint = (dx: number, animate: boolean) => {
    const el = ref.current;
    if (!el) return;
    el.style.transition = animate ? "transform 360ms cubic-bezier(0.32, 0.72, 0, 1)" : "none";
    el.style.transform = dx ? `translateX(${dx}px)` : "";
    const p = Math.min(1, Math.abs(dx) / TH);
    el.style.setProperty("--reply-p", String(p));
    el.style.setProperty("--reply-dx", `${dx}px`);
  };
  if (!onReply) return { ref, handlers: {} };
  return {
    ref,
    handlers: {
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType !== "touch") return;
        st.current = { x0: e.clientX, y0: e.clientY, passed: false };
      },
      onPointerMove: (e: React.PointerEvent) => {
        const s = st.current;
        if (!s) return;
        const dx = e.clientX - s.x0;
        const dy = e.clientY - s.y0;
        if (!s.locked) {
          if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
          s.locked = Math.abs(dx) > Math.abs(dy) * 1.4 ? "x" : "y";
          if (s.locked === "x") (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        }
        if (s.locked !== "x") return;
        let travel = sign * dx; // positive toward the inline start
        if (travel < 0) travel = 0;
        // resistance after the threshold, like a rubber band
        const shown = travel <= TH ? travel : TH + (travel - TH) * 0.25;
        paint(sign * shown, false);
        const passed = travel >= TH;
        if (passed !== s.passed) {
          s.passed = passed;
          if (passed) haptic("tick");
        }
      },
      onPointerUp: () => {
        const s = st.current;
        st.current = null;
        if (!s || s.locked !== "x") return;
        paint(0, true);
        if (s.passed) onReply();
      },
      onPointerCancel: () => {
        st.current = null;
        paint(0, true);
      },
    },
  };
}

interface Props {
  m: Message;
  chat: Chat;
  /** The run's last message, given to its first one so the meta line can show the run's ticks. */
  tail?: Message;
  first: boolean;
  fresh?: boolean;
  last: boolean;
  onMenu: (m: Message, x: number, y: number) => void;
  onOpenMedia: (m: Message) => void;
  onJumpTo: (id: number) => void;
  onReply?: (m: Message) => void;
  /** In a group run with its own sticky avatar (the run draws it, not the message). */
  noAvatar?: boolean;
  /** Photos and videos sent together: drawn as one grid, with the last one's caption. */
  album?: Message[];
  /** Selection mode (forwarding several messages): taps toggle instead of acting. */
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: (m: Message) => void;
  /** A channel post with a discussion group: opens its comments. */
  onComments?: (m: Message) => void;
}

export const MessageItem = memo(function MessageItem({
  m,
  chat,
  tail,
  first,
  last,
  fresh,
  onMenu,
  onOpenMedia,
  onJumpTo,
  onReply,
  noAvatar,
  album,
  selecting,
  selected,
  onToggleSelect,
  onComments,
}: Props) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const press = usePress((x, y) => onMenu(m, x, y));
  const swipe = useSwipeReply(
    onReply && m.id > 0 && m.kind !== "call" && !selecting ? () => onReply(m) : undefined,
  );
  const heartOk = useApp((s) => s.config?.reactionEmojis?.includes("❤️"));
  // Deleted: fade, shrink and fold the row away before the store drops it.
  useLayoutEffect(() => {
    const el = swipe.ref.current;
    if (!m.removing || !el) return;
    const h = el.offsetHeight;
    el.style.overflow = "hidden";
    el.style.pointerEvents = "none";
    el.animate(
      [
        { opacity: 1, transform: "scale(1)", height: `${h}px` },
        {
          opacity: 0,
          transform: "scale(0.88)",
          height: "0px",
          marginTop: "0px",
          marginBottom: "0px",
        },
      ],
      { duration: 240, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "forwards" },
    );
  }, [m.removing]); // eslint-disable-line react-hooks/exhaustive-deps
  const lastTap = useRef({ t: 0, x: 0, y: 0 });
  // Two quick taps on the text: a quick heart.
  const onBubbleUp = (e: React.PointerEvent) => {
    if (selecting || m.id < 0 || !heartOk || m.kind === "call") return;
    if ((e.target as HTMLElement).closest("button, a, img, video, input, form")) return;
    const now = e.timeStamp;
    const prev = lastTap.current;
    if (now - prev.t < 300 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 24) {
      lastTap.current = { t: 0, x: 0, y: 0 };
      const mine = m.reactions?.find((r) => meId && r.users.includes(meId))?.emoji;
      react(m, mine === "❤️" ? "" : "❤️");
      haptic("tap");
    } else lastTap.current = { t: now, x: e.clientX, y: e.clientY };
  };

  if (m.kind === "system")
    return <div className="sys-msg">{systemText(m, lang, chat.welcome)}</div>;
  const extra = m.kind === "poll" || m.kind === "todo";
  // Stickers and round videos float without a bubble, like Telegram.
  const bare = m.kind === "sticker" || m.kind === "round";
  const textless = extra || bare || m.kind === "contact" || m.kind === "location";

  const out = m.senderId === meId && chat.type !== "channel";
  const showSender = chat.type === "group" && !out && first;
  const showAvatar = chat.type === "group" && !out && !noAvatar;
  const read = out && m.id > 0 && chat.othersReadId >= m.id;
  // An album shows the caption of whichever photo carries one (the last, as sent).
  const caption = album?.length ? [...album].reverse().find((x) => x.text) || m : m;
  const mediaOnly =
    !!m.media &&
    !caption.text &&
    (m.kind === "image" || m.kind === "video") &&
    !m.reply &&
    !showSender;
  const jumbo =
    m.kind === "text" && !m.media && !m.reply && !m.story && !m.fwdName && !m.once
      ? emojiCount(m.text)
      : 0;

  const stamp = (
    <span className="stamp">
      {chat.type === "channel" && m.views ? (
        <span className="views">
          <Icon name="eye" size={12} />
          {compact(m.views, lang)}
        </span>
      ) : null}
      {m.author ? <bdi className="author">{m.author} · </bdi> : null}
      {m.editedAt ? `${t("chat.edited")} · ` : ""}
      <TtlBadge m={m} />
      {timeOf(m.createdAt, lang)}
      {out &&
        (m.failed ? (
          <Icon name="alert" size={14} className="failed" />
        ) : m.pending ? (
          <Icon name="clock" size={13} />
        ) : (
          <Icon name={read ? "checks" : "check"} size={15} className={read ? "read" : ""} />
        ))}
    </span>
  );

  // Desktop shows "Name, 12:04" above each run like the reference; phones keep the in-bubble stamp.
  const end = tail || m;
  const endRead = out && end.id > 0 && chat.othersReadId >= end.id;
  const meta = first && (
    <div className="msg-meta">
      <bdi className="who">
        {out ? t("common.you") : chat.type === "channel" ? chat.title : m.sender.displayName}
      </bdi>
      <span className="when">
        {lang === "fa" ? "، " : ", "}
        {timeOf(m.createdAt, lang)}
        {m.editedAt ? ` · ${t("chat.edited")}` : ""}
      </span>
      {out &&
        (end.failed ? (
          <Icon name="alert" size={13} className="failed" />
        ) : end.pending ? (
          <Icon name="clock" size={12} />
        ) : (
          <Icon name={endRead ? "checks" : "check"} size={14} className={endRead ? "read" : ""} />
        ))}
    </div>
  );

  return (
    <div
      className={`msg ${out ? "out" : "in"}${first ? " first" : ""}${last ? " last" : ""}${fresh ? " fresh" : ""}${fresh && out && m.pending ? " sending" : ""}${selecting ? " selecting" : ""}${selected ? " selected" : ""}`}
      data-id={m.id}
      data-ts={m.createdAt}
      ref={swipe.ref}
      {...swipe.handlers}
      {...(selecting ? {} : press)}
      onClickCapture={
        selecting
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleSelect?.(m);
            }
          : undefined
      }
      onClick={m.failed && !selecting ? () => onMenu(m, 0, 0) : undefined}
    >
      {selecting && (
        <span className="sel-check" aria-hidden="true">
          {selected && <Icon name="check" size={14} stroke={3} />}
        </span>
      )}
      <span className="reply-hint" aria-hidden="true">
        <Icon name="reply" size={20} />
      </span>
      {showAvatar && (
        <div className="avatar-slot">
          {last && (
            <Avatar id={m.senderId} name={m.sender.displayName} media={m.sender.avatar} size={30} />
          )}
        </div>
      )}
      <div className="msg-col">
        {meta}
        <div
          className={`bubble${extra ? " has-extra" : ""}${bare ? " bare-media" : ""}${mediaOnly && !m.once ? " media-only" : ""}${jumbo ? ` jumbo j${jumbo}` : ""}`}
          title={timeOf(m.createdAt, lang)}
          onPointerUp={onBubbleUp}
        >
          {m.fwdName && <ForwardLabel name={m.fwdName} userId={m.fwdUser} />}
          {showSender && (
            <div className="sender" style={{ ["--h" as string]: senderHue(m.senderId) }}>
              {m.sender.displayName}
              {m.sender.verified && <VerifiedBadge size={13} title={t("verified.badge")} />}
            </div>
          )}
          {m.story && (
            <StoryQuote
              story={m.story}
              owner={m.senderId === meId ? chat.peer : useApp.getState().me || undefined}
            />
          )}
          {m.reply && (
            <button
              className={`reply-quote${m.quote ? " quoted" : ""}`}
              onClick={() => {
                const other = m.reply!.chatId;
                if (other && other !== m.chatId) {
                  // An answer to a message of another chat opens that chat at the message.
                  useApp.getState().openChat(other);
                  useApp.setState({ jumpTo: { chatId: other, messageId: m.reply!.id } });
                } else onJumpTo(m.reply!.id);
              }}
            >
              <b>
                {m.reply.senderName}
                {m.reply.chatId && m.reply.chatId !== m.chatId && (
                  <Icon name="share" size={12} className="other-chat" />
                )}
              </b>
              <span>{m.quote || m.reply.text || t("chat.photo")}</span>
            </button>
          )}
          {m.kind === "call" ? (
            <CallBubble m={m} chat={chat} out={m.senderId === meId} />
          ) : m.kind === "locked" ? (
            <LockedContent m={m} />
          ) : m.once ? (
            <OnceContent m={m} out={m.senderId === meId} onOpen={() => onOpenMedia(m)} />
          ) : m.kind === "sticker" ? (
            <StickerContent m={m} />
          ) : m.kind === "gif" ? (
            <GifContent m={m} />
          ) : m.kind === "round" ? (
            <RoundContent m={m} />
          ) : m.kind === "contact" && m.extra ? (
            <ContactContent m={m} />
          ) : m.kind === "location" && m.extra ? (
            <LocationContent m={m} />
          ) : m.kind === "poll" && m.extra ? (
            <PollContent m={m} />
          ) : m.kind === "todo" && m.extra ? (
            <TodoContent m={m} />
          ) : album && album.length > 1 ? (
            <AlbumGrid list={album} onOpen={onOpenMedia} />
          ) : (
            <MediaContent m={m} onOpen={() => onOpenMedia(m)} />
          )}
          {caption.text && m.kind !== "call" && m.kind !== "locked" && !m.once && !textless && (
            <div className="text">{renderRich(caption.text, caption.entities, linkify)}</div>
          )}
          {m.preview && !m.media && (m.preview.title || m.preview.description) && (
            <LinkCard p={m.preview} />
          )}
          {m.failed && (
            <div style={{ fontSize: 12, color: "var(--danger)", marginTop: 2 }}>
              {t("chat.failed")}
            </div>
          )}
          {!!m.markup && <InlineKeyboard m={m} />}
          {!bare && !jumbo && !mediaOnly && <Reactions m={m} inside />}
          {stamp}
          {onComments && m.id > 0 && (
            <button className="comments-btn" onClick={() => onComments(m)}>
              <Icon name="chat" size={16} />
              <span className="grow">
                {m.comments ? t("cm.count", { n: compact(m.comments, lang) }) : t("cm.leave")}
              </span>
              <Icon name="forward" size={14} className="flip-rtl" />
            </button>
          )}
        </div>
        {(bare || !!jumbo || mediaOnly) && <Reactions m={m} />}
      </div>
    </div>
  );
});

/** The card of the first link in a message: site, title, description and picture. */
function LinkCard({ p }: { p: NonNullable<Message["preview"]> }) {
  const wide = !!p.image && (p.imageW || 0) >= 400 && (p.imageW || 0) >= (p.imageH || 0);
  return (
    <a
      className={`link-card${wide ? " wide" : ""}`}
      href={p.url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
    >
      <span className="lc-text">
        {p.site && <b className="lc-site">{p.site}</b>}
        {p.title && <span className="lc-title">{p.title}</span>}
        {p.description && <span className="lc-desc">{p.description}</span>}
      </span>
      {p.image && <img src={mediaUrl(p.image, !wide)} alt="" loading="lazy" />}
    </a>
  );
}

/** Photos and videos sent together, in one grid like Telegram's albums. */
function AlbumGrid({ list, onOpen }: { list: Message[]; onOpen: (m: Message) => void }) {
  const n = list.length;
  return (
    <div className={`album a${Math.min(n, 5)}`}>
      {list.map((x) => {
        const md = x.media;
        const src =
          x.localUrl || (md?.id ? mediaUrl(md.id, x.kind === "image" && !!md.hasThumb) : "");
        return (
          <button key={x.clientId || x.id} className="album-tile" onClick={() => onOpen(x)}>
            {x.kind === "video" ? (
              <>
                {src && (
                  <video
                    src={src + (x.localUrl ? "" : "#t=0.1")}
                    preload="metadata"
                    muted
                    playsInline
                  />
                )}
                <span className="play">
                  <Icon name="play" size={18} filled />
                </span>
              </>
            ) : (
              src && <img src={src} alt="" loading="lazy" decoding="async" />
            )}
            {x.pending && x.progress !== undefined && (
              <div className="progress">
                <div className="ring" style={{ ["--p" as string]: x.progress }} />
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

// Sender names get a hue only; saturation/lightness come from the theme so they stay calm and readable.
const senderHues = [28, 150, 196, 258, 318, 344, 212, 80];
const senderHue = (id: number) => senderHues[Math.abs(id) % senderHues.length];

function MediaContent({ m, onOpen }: { m: Message; onOpen: () => void }) {
  const md = m.media;
  const dl = useDownload(md?.id);
  if (!md) return null;
  if (md.expired) return <ExpiredMedia m={m} onOpen={onOpen} />;
  const src = m.localUrl || (md.id ? mediaUrl(md.id) : "");
  const progress =
    m.pending && m.progress !== undefined ? (
      <div className="progress">
        <div className="ring" style={{ ["--p" as string]: m.progress }} />
      </div>
    ) : null;

  if (m.kind === "image") {
    const ratio = md.width && md.height ? `${md.width} / ${md.height}` : undefined;
    return (
      <button
        className="media-box"
        onClick={onOpen}
        style={{ aspectRatio: ratio, width: md.width ? Math.min(380, md.width) : undefined }}
      >
        <img
          src={m.localUrl || mediaUrl(md.id, !!md.hasThumb)}
          alt={md.name}
          loading="lazy"
          decoding="async"
        />
        {progress || (md.id && <DownloadOverlay id={md.id} />)}
        <ExpiryChip at={md.expiresAt} />
      </button>
    );
  }
  if (m.kind === "video") {
    const vx = m.extra as VideoData | undefined;
    const from = vx?.start || 0.1;
    return (
      <button className="media-box" onClick={onOpen} style={{ width: 320, aspectRatio: "16 / 10" }}>
        {vx?.cover ? (
          <img src={mediaUrl(vx.cover)} alt="" loading="lazy" />
        ) : (
          src && (
            <video
              src={src + (m.localUrl ? "" : `#t=${from}${vx?.end ? `,${vx.end}` : ""}`)}
              preload="metadata"
              muted
              playsInline
            />
          )
        )}
        {progress ||
          (dl?.state === "loading" ? (
            <DownloadOverlay id={md.id} />
          ) : (
            <span className="play">
              <Icon name="play" size={24} filled />
            </span>
          ))}
        <ExpiryChip at={md.expiresAt} />
      </button>
    );
  }
  if (m.kind === "audio") return <AudioTrack m={m} />;
  if (m.kind === "voice") return <VoicePlayer m={m} src={src} />;
  return <FileBox m={m} />;
}

const WEEK = 7 * 86_400_000;

/** "On the server until 14 Azar" — shown only in the last week, so it reads as a heads-up. */
function ExpiryChip({ at, inline }: { at?: number; inline?: boolean }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  if (!at || at - Date.now() > WEEK || at < Date.now()) return null;
  return (
    <span className={`expiry-chip${inline ? " inline" : ""}`}>
      <Icon name="clock" size={11} />
      {t("storage.until", { d: dateOf(at, lang) })}
    </span>
  );
}

/**
 * A file whose bytes left the server. Its message stays with the name and size; a photo the
 * phone still has in its media cache keeps showing.
 */
function ExpiredMedia({ m, onOpen }: { m: Message; onOpen: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const md = m.media!;
  const [gone, setGone] = useState(m.kind !== "image");
  if (!gone)
    return (
      <button className="media-box" onClick={onOpen}>
        <img src={mediaUrl(md.id, !!md.hasThumb)} alt={md.name} onError={() => setGone(true)} />
      </button>
    );
  return (
    <div className="file-box expired">
      <span className="fi">
        <Icon name="clock" size={20} />
      </span>
      <span className="grow">
        <span className="n" style={{ display: "block" }}>
          {md.name || t("chat.file")}
        </span>
        <span className="s">
          {fileSize(md.size, lang)} · {t("storage.expired")}
        </span>
      </span>
    </div>
  );
}

/** A small ring for upload or download progress, sized to sit in the file icon. */
function Ring({ p }: { p: number }) {
  return (
    <div
      className="ring"
      style={{
        ["--p" as string]: p,
        width: 34,
        height: 34,
        WebkitMask: "radial-gradient(circle, transparent 13px, #000 14px)",
        mask: "radial-gradient(circle, transparent 13px, #000 14px)",
      }}
    />
  );
}

/** Download ring over a photo or video while the file itself is being saved. */
function DownloadOverlay({ id }: { id: string }) {
  const job = useDownload(id);
  if (job?.state !== "loading") return null;
  return (
    <span
      className="progress dl"
      role="button"
      aria-label="cancel"
      onClick={(e) => {
        e.stopPropagation();
        cancelDownload(id);
      }}
    >
      <div className="ring" style={{ ["--p" as string]: job.progress }} />
      <Icon name="x" size={16} />
    </span>
  );
}

function FileBox({ m }: { m: Message }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const md = m.media!;
  const job = useDownload(md.id);
  const loading = job?.state === "loading";
  const done = job?.state === "done";
  const onClick = () => {
    if (m.pending || !md.id) return;
    if (loading) cancelDownload(md.id);
    else if (done) saveFile(md);
    else startDownload(md);
  };
  return (
    <button
      className={`file-box${done ? " done" : ""}`}
      onClick={onClick}
      aria-label={loading ? t("common.cancel") : done ? t("dl.save") : t("chat.download")}
    >
      <span className="fi">
        {m.pending ? (
          <Ring p={m.progress || 0} />
        ) : loading ? (
          <>
            <Ring p={job.progress} />
            <Icon name="x" size={14} className="fi-x" />
          </>
        ) : (
          <Icon name={done ? "check" : "download"} size={22} />
        )}
      </span>
      <span className="grow">
        <span className="n" style={{ display: "block" }}>
          {md.name || t("chat.file")}
        </span>
        <span className="s">
          {loading
            ? `${fileSize(md.size * job.progress, lang)} / ${fileSize(md.size, lang)}`
            : fileSize(md.size, lang)}
          {done && ` · ${t("dl.done")}`}
        </span>
        <ExpiryChip at={md.expiresAt} inline />
      </span>
    </button>
  );
}

function VoicePlayer({ m, src }: { m: Message; src: string }) {
  const lang = useApp((s) => s.lang);
  const ref = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);
  const [rate, setRate] = useState(voiceRate);
  const box = useRef<HTMLDivElement>(null);
  // A stable pseudo-waveform derived from the message id (real analysis would need decoding the audio).
  const bars = Array.from(
    { length: 32 },
    (_, i) => 0.25 + Math.abs(Math.sin(m.id * 0.37 + i * 1.7) * Math.cos(i * 0.6 + m.id)) * 0.75,
  );
  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    // Recordings from Chrome and Firefox carry no length in the file, so the player reports
    // Infinity until the end: no progress and no seeking. Jumping far ahead makes it read the
    // whole (small) file and learn the real length; then it goes back to the start.
    let probing = false;
    const onTime = () => {
      if (probing) {
        if (isFinite(a.duration)) {
          probing = false;
          setDur(a.duration);
          a.currentTime = 0;
        }
        return;
      }
      setPos(a.currentTime);
    };
    const onMeta = () => {
      if (isFinite(a.duration) && a.duration > 0) {
        setDur(a.duration);
        if (probing) {
          probing = false;
          a.currentTime = 0;
        }
      } else if (!probing && a.duration === Infinity) {
        probing = true;
        a.currentTime = 1e7;
      }
    };
    const onEnd = () => {
      setPlaying(false);
      setPos(0);
      voiceResume.delete(m.id);
      if (isFinite(a.duration)) setDur(a.duration);
      if (box.current) playNextVoice(box.current);
    };
    a.addEventListener("timeupdate", onTime);
    a.addEventListener("loadedmetadata", onMeta);
    a.addEventListener("durationchange", onMeta);
    a.addEventListener("ended", onEnd);
    return () => {
      a.removeEventListener("timeupdate", onTime);
      a.removeEventListener("loadedmetadata", onMeta);
      a.removeEventListener("durationchange", onMeta);
      a.removeEventListener("ended", onEnd);
    };
  }, []);
  const toggle = () => {
    const a = ref.current;
    if (!a) return;
    if (!a.paused) {
      a.pause();
      return;
    }
    // While the microphone is open, iOS plays through the earpiece at a whisper.
    releaseMic();
    document.querySelectorAll("audio").forEach((x) => x !== a && x.pause());
    if (a.ended || (dur && a.currentTime >= dur - 0.05)) a.currentTime = 0;
    // Goes on from where it was paused, even after scrolling away.
    const resume = voiceResume.get(m.id);
    if (resume && !a.currentTime) a.currentTime = resume;
    a.playbackRate = voiceRate();
    a.play().catch((e: DOMException) => {
      if (e?.name === "AbortError") return;
      const st = useApp.getState();
      st.toast(
        translate(st.lang, canPlay(m.media?.mime || "") ? "voice.playFailed" : "voice.unsupported"),
        "error",
      );
    });
  };
  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    const a = ref.current;
    if (!a || !dur) return;
    const r = e.currentTarget.getBoundingClientRect();
    let f = (e.clientX - r.left) / r.width;
    if (getComputedStyle(e.currentTarget).direction === "rtl") f = 1 - f;
    a.currentTime = Math.max(0, Math.min(1, f)) * dur;
  };
  const frac = dur ? pos / dur : 0;
  return (
    <div className="voice-box" dir="ltr" ref={box} data-voice={m.id}>
      <audio
        ref={ref}
        src={src}
        preload="metadata"
        onPause={(e) => {
          setPlaying(false);
          const a = e.currentTarget;
          if (!a.ended && a.currentTime > 0.5) voiceResume.set(m.id, a.currentTime);
        }}
        onPlay={() => setPlaying(true)}
      />
      <button className="pp" onClick={toggle} aria-label="play">
        <Icon
          name={playing ? "pause" : "play"}
          size={18}
          filled={!playing}
          stroke={playing ? 3 : 1.8}
        />
      </button>
      <div className="bars" onClick={seek}>
        {bars.map((h, i) => (
          <i
            key={i}
            className={i / bars.length < frac ? "on" : ""}
            style={{ height: `${h * 100}%` }}
          />
        ))}
      </div>
      <span className="d">{duration(playing || pos ? pos : dur, lang)}</span>
      {(playing || rate !== 1) && (
        <button
          className="rate"
          onClick={() => {
            const n = RATES[(RATES.indexOf(rate) + 1) % RATES.length];
            setVoiceRate(n);
            setRate(n);
          }}
          aria-label="speed"
        >
          {n2s(rate)}×
        </button>
      )}
    </div>
  );
}

function CallBubble({ m, chat, out }: { m: Message; chat: Chat; out: boolean }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const c = callInfo(m);
  const missed = c.status !== "ended";
  const label =
    c.status === "ended"
      ? out
        ? t("call.outgoing")
        : t("call.incoming")
      : c.status === "rejected"
        ? t("call.rejected")
        : c.status === "cancelled"
          ? t("call.cancelled")
          : t("call.missed");
  return (
    <button
      className="call-msg"
      onClick={() => chat.peer && useCall.getState().start(chat.peer, c.video)}
    >
      <span className={`ci${missed ? " missed" : ""}`}>
        <Icon name={c.video ? "video" : "phone"} size={18} />
      </span>
      <span className="grow">
        <span className="t" style={{ display: "block" }}>
          {label}
        </span>
        <span className="s">
          {c.status === "ended"
            ? duration(c.duration, lang)
            : c.video
              ? t("call.video")
              : t("call.voice")}
        </span>
      </span>
    </button>
  );
}

const n2s = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
