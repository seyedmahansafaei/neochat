import { useEffect, useMemo, useRef, useState } from "react";
import { useGroupCall } from "../gcall";
import { createPortal } from "react-dom";
import { get, mediaUrl } from "../api";
import { useDragDismiss } from "../components/dragDismiss";
import { Icon } from "../components/Icon";
import { Avatar, Menu } from "../components/ui";
import { PhotoEditor } from "./Editors";
import { CloseFriendsModal } from "./StoryExtras";
import { num } from "../format";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";
import {
  closeStories,
  deleteStory,
  hasUnseen,
  lastAudience,
  likeStory,
  reactStory,
  storiesOf,
  live,
  markSeen,
  openStories,
  postStory,
  replyStory,
  stepStories,
  useStories,
} from "../stories";
import type { Story, StoryViewer } from "../types";
import { onEvent } from "../ws";
import { useTick } from "./hooks";
import { useLayer } from "./nav";
import { haptic } from "../haptics";

/** A photo stays on screen this long; a video plays to its end, at most a minute. */
const PHOTO_MS = 6000;
const MAX_VIDEO_S = 60;

const isRtl = () => document.documentElement.dir === "rtl";

const REACTS = ["❤️", "🔥", "😂", "😮", "😢", "👏"];

/** "5m", "3h" — how long ago a story was shared. */
function ago(ts: number, lang: "fa" | "en", now: string) {
  const d = Date.now() - ts;
  if (d < 60_000) return now;
  const rtf = new Intl.RelativeTimeFormat(lang === "fa" ? "fa-IR" : "en-US", { style: "narrow" });
  return d < 3_600_000
    ? rtf.format(-Math.floor(d / 60_000), "minute")
    : rtf.format(-Math.floor(d / 3_600_000), "hour");
}

/** Picks photos or videos (several at once) and opens the story editor with the first. */
export async function addStory() {
  const files = await new Promise<File[]>((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*,video/*";
    input.multiple = true;
    input.onchange = () => resolve(Array.from(input.files || []));
    input.click();
  });
  const ok = files
    .filter((f) => f.type.startsWith("image/") || f.type.startsWith("video/"))
    .slice(0, 10);
  if (!ok.length) {
    if (files.length) {
      const app = useApp.getState();
      app.toast(errorText(app.lang, { code: "bad_request" }), "error");
    }
    return;
  }
  useStories.setState({ draft: ok[0], queue: ok.slice(1) });
}

/** With a mouse the strip scrolls by dragging, like with a finger. */
function useDragScroll() {
  const st = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  return {
    onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      st.current = { x: e.clientX, left: e.currentTarget.scrollLeft, moved: false };
    },
    onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
      const s = st.current;
      if (!s) return;
      if (!(e.buttons & 1)) {
        st.current = null;
        return;
      }
      const dx = e.clientX - s.x;
      if (!s.moved && Math.abs(dx) < 6) return;
      s.moved = true;
      e.currentTarget.scrollLeft = s.left - dx;
    },
    onPointerUp() {
      if (st.current?.moved) {
        // The click that ends a drag does not open a story.
        const stop = (ev: Event) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        window.addEventListener("click", stop, { capture: true, once: true });
        window.setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 300);
      }
      st.current = null;
    },
  };
}

/** The row above the chats: your story (or a + to add one), then people with stories. */
export function StoriesStrip() {
  const t = useT();
  const me = useApp((s) => s.me);
  const groups = useStories((s) => s.groups);
  const posting = useStories((s) => s.posting);
  const drag = useDragScroll();
  const active = useGroupCall((s) => s.active);
  const lives = Object.values(active).filter((a) => a.owner > 0);
  const config = useApp((s) => s.config);
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null);
  useTick(60_000); // stories run out of their day while the list is open
  if (!me) return null;
  const canLive = !!config?.groupCallsEnabled && !!config.videoCallsEnabled;
  const meLive = lives.some((l) => l.owner === me.id);
  const mine = live(groups.find((g) => g.user.id === me.id));
  const others = groups.filter((g) => g.user.id !== me.id && live(g).length);
  return (
    <div className="stories" {...drag}>
      <div className="story-wrap">
        <button
          className="story"
          onClick={() => (mine.length ? openStories(me.id) : addStory())}
          aria-label={mine.length ? t("story.mine") : t("story.add")}
        >
          <span className={`story-ring${mine.length ? " unseen" : " bare"}`}>
            <Avatar id={me.id} name={me.displayName} media={me.avatar} size={54} />
            {posting !== null && (
              <span className="story-posting" style={{ ["--p" as string]: posting }} />
            )}
          </span>
          <span className="name">{t("story.mine")}</span>
        </button>
        <button
          className="story-add"
          onClick={(e) => (canLive ? setAddMenu({ x: e.clientX, y: e.clientY }) : addStory())}
          aria-label={t("story.add")}
        >
          <Icon name="plus" size={12} stroke={3.2} />
        </button>
        {meLive && <span className="story-live">{t("gc.live")}</span>}
      </div>
      {lives
        .filter((l) => l.owner !== me.id)
        .map((l) => (
          <button
            key={"live" + l.owner}
            className="story"
            onClick={() => useGroupCall.getState().join({ owner: l.owner })}
            title={l.title}
          >
            <span className="story-ring live">
              <Avatar
                id={l.owner}
                name={l.title}
                media={l.faces.find((f) => f.id === l.owner)?.avatar}
                size={54}
              />
            </span>
            <span className="story-live">{t("gc.live")}</span>
            <span className="name">{l.title}</span>
          </button>
        ))}
      {others.map((g) => (
        <button
          key={g.user.id}
          className="story"
          onClick={() => openStories(g.user.id)}
          title={"@" + g.user.username}
        >
          <span className={`story-ring${hasUnseen(g) ? " unseen" : ""}`}>
            <Avatar id={g.user.id} name={g.user.displayName} media={g.user.avatar} size={54} />
          </span>
          <span className="name">{g.user.displayName}</span>
        </button>
      ))}
      {addMenu && (
        <Menu
          x={addMenu.x}
          y={addMenu.y}
          onClose={() => setAddMenu(null)}
          items={[
            { icon: "plus", label: t("story.add"), onClick: addStory },
            {
              icon: "live",
              label: t("gc.liveStory"),
              onClick: () => useGroupCall.getState().join({ owner: me.id }),
            },
          ]}
        />
      )}
    </div>
  );
}

/** The story editor and the viewer, above everything else. */
export function StoryLayer() {
  const open = useStories((s) => !!s.open);
  const draft = useStories((s) => s.draft);
  return (
    <>
      {draft && <StoryComposer file={draft} />}
      {open && <StoryPlayer />}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Viewer: progress bars, tap the sides to go back and forth, hold to pause, swipe sideways for the
// next person and down to close. Replies and likes for other people's stories, viewers for yours.

function StoryPlayer() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const open = useStories((s) => s.open)!;
  const album = useStories((s) => s.album);
  const group = useStories((s) =>
    (s.album ? [s.album] : s.groups).find((g) => g.user.id === s.open?.user),
  );
  const list = storiesOf(group, !!album);
  const index = Math.min(open.index, list.length - 1);
  const story: Story | undefined = list[index];
  const mine = !!story && story.userId === meId;
  const isVideo = story?.media.kind === "video";

  const [hold, setHold] = useState(false);
  const [typing, setTyping] = useState(false);
  const [panel, setPanel] = useState<null | "viewers" | "delete">(null);
  const [ready, setReady] = useState<number | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [text, setText] = useState("");
  const [hidden, setHidden] = useState(document.visibilityState === "hidden");
  const halted = hold || typing || !!panel || hidden;

  const fill = useRef<HTMLElement | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const bg = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const progress = useRef(0);
  /** The step this story already advanced on (the video's end and the timer both try). */
  const advanced = useRef<unknown>(null);

  useLayer(true, closeStories); // back closes the viewer
  useEffect(() => {
    if (!story) closeStories();
  }, [story]);
  useEffect(() => {
    const f = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", f);
    return () => document.removeEventListener("visibilitychange", f);
  }, []);

  const advance = () => {
    if (advanced.current === open) return;
    advanced.current = open;
    stepStories(1);
  };

  const paint = () => {
    if (fill.current) fill.current.style.transform = `scaleX(${Math.min(1, progress.current)})`;
  };

  // Every step (also the same story again, at the very start) begins from zero.
  useEffect(() => {
    progress.current = 0;
    paint();
    setText("");
    setPanel(null);
    if (video.current && isVideo) video.current.currentTime = 0;
  }, [open, story?.id]);

  useEffect(() => {
    if (story && ready === story.id && !mine) markSeen(story);
  }, [ready, story?.id, mine]);

  // The clock: a photo's six seconds, or the video's own time.
  useEffect(() => {
    const v = video.current;
    if (!isVideo) v?.pause();
    if (!story || (ready !== story.id && failed !== story.id)) return;
    if (halted) {
      v?.pause();
      return;
    }
    if (isVideo && v && failed !== story.id) {
      v.play().catch(() => {
        // Sound needs a tap on some phones: play without it rather than not at all.
        if (!v.muted) {
          v.muted = true;
          setMuted(true);
          v.play().catch(() => {});
        }
      });
    }
    let last = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      if (isVideo && v && failed !== story.id) {
        const total = Math.min(Number.isFinite(v.duration) ? v.duration : MAX_VIDEO_S, MAX_VIDEO_S);
        progress.current = total ? Math.min(v.currentTime, total) / total : 0;
      } else progress.current += (now - last) / PHOTO_MS;
      last = now;
      paint();
      if (progress.current >= 1) return advance();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [story?.id, ready, failed, halted, open]);

  // The next photo loads while this one is on screen.
  useEffect(() => {
    const next = list[index + 1];
    if (next?.media.kind === "image") new Image().src = mediaUrl(next.media.id);
  }, [story?.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.("input, textarea")) {
        if (e.key === "Escape") (e.target as HTMLElement).blur();
        return;
      }
      if (e.key === "Escape") closeStories();
      else if (e.key === "ArrowRight") stepStories(isRtl() ? -1 : 1);
      else if (e.key === "ArrowLeft") stepStories(isRtl() ? 1 : -1);
      else if (e.key === " ") {
        e.preventDefault();
        setHold((h) => !h);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const drag = useDragDismiss({
    target: () => card.current,
    backdrop: () => bg.current,
    onClose: closeStories,
    scale: true,
    canStart: (e) =>
      !typing && !panel && !(e.target as HTMLElement).closest("button, input, .story-panel"),
  });

  // Tap the start side to go back and the rest to go on; hold to pause; swipe for the next person.
  const press = useRef<{ x: number; y: number; timer: number; held: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, input, .story-panel, .story-foot")) return;
    if (typing) {
      input.current?.blur();
      return;
    }
    const p = { x: e.clientX, y: e.clientY, timer: 0, held: false };
    p.timer = window.setTimeout(() => {
      p.held = true;
      setHold(true);
    }, 200);
    press.current = p;
  };
  const onUp = (e: React.PointerEvent) => {
    const p = press.current;
    press.current = null;
    if (!p) return;
    window.clearTimeout(p.timer);
    if (p.held) setHold(false);
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      // Like turning a page: the finger moving toward the start brings the next person.
      stepStories((isRtl() ? dx > 0 : dx < 0) ? 1 : -1, true);
      return;
    }
    if (p.held || Math.hypot(dx, dy) > 10) return;
    const r = card.current!.getBoundingClientRect();
    const at = (e.clientX - r.left) / r.width;
    stepStories((isRtl() ? at > 0.7 : at < 0.3) ? -1 : 1);
  };
  const onCancel = () => {
    const p = press.current;
    press.current = null;
    if (!p) return;
    window.clearTimeout(p.timer);
    if (p.held) setHold(false);
  };

  if (!story || !group) return null;
  const owner = group.user;
  const src = mediaUrl(story.media.id);
  const loading = ready !== story.id && failed !== story.id;

  const sendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    setText("");
    input.current?.blur();
    try {
      await replyStory(story, value);
      useApp.getState().toast(t("story.replySent"));
    } catch (err) {
      setText(value);
      useApp.getState().toast(errorText(lang, err), "error");
    }
  };

  return createPortal(
    <div className={`story-viewer${hold ? " held" : ""}`} {...drag}>
      <div className="story-bg" ref={bg} />
      <div className="story-card" ref={card}>
        <div
          className="story-stage"
          onPointerDown={onDown}
          onPointerUp={onUp}
          onPointerCancel={onCancel}
          onContextMenu={(e) => e.preventDefault()}
        >
          {story.media.hasThumb && !isVideo && (
            <div
              className="story-blur"
              style={{ backgroundImage: `url(${mediaUrl(story.media.id, true)})` }}
            />
          )}
          {!isVideo && (
            <img
              key={story.id}
              src={src}
              alt=""
              draggable={false}
              onLoad={() => setReady(story.id)}
              onError={() => setFailed(story.id)}
            />
          )}
          <video
            ref={video}
            className={isVideo ? "" : "off"}
            src={isVideo ? src : undefined}
            playsInline
            muted={muted}
            preload="auto"
            onLoadedData={() => isVideo && setReady(story.id)}
            onError={() => isVideo && setFailed(story.id)}
            onEnded={() => isVideo && advance()}
          />
          {loading && <span className="spinner story-spinner" />}
          {failed === story.id && (
            <div className="story-failed">
              <Icon name="alert" size={26} />
              <span>{t("story.gone")}</span>
            </div>
          )}
        </div>

        <div className="story-top">
          <div className="story-bars">
            {list.map((s, i) => (
              <span key={s.id} className={i < index ? "done" : i === index ? "on" : ""}>
                <i
                  ref={
                    i === index
                      ? (el) => {
                          fill.current = el;
                        }
                      : undefined
                  }
                />
              </span>
            ))}
          </div>
          <div className="story-head">
            <Avatar id={owner.id} name={owner.displayName} media={owner.avatar} size={36} />
            <div className="who">
              <b>{mine ? t("story.yours") : owner.displayName}</b>
              <span>
                {ago(story.createdAt, lang, t("story.now"))}
                {story.audience === "everyone" && <Icon name="globe" size={12} />}
              </span>
            </div>
            {isVideo && (
              <button
                className="story-icon"
                onClick={() => {
                  setMuted(!muted);
                  if (video.current) video.current.muted = !muted;
                }}
                aria-label={t("story.sound")}
              >
                <Icon name={muted ? "speaker-off" : "speaker"} size={21} />
              </button>
            )}
            {mine && (
              <button
                className="story-icon"
                onClick={() => setPanel("delete")}
                aria-label={t("story.delete")}
              >
                <Icon name="trash" size={20} />
              </button>
            )}
            <button className="story-icon" onClick={closeStories} aria-label={t("common.close")}>
              <Icon name="x" size={22} />
            </button>
          </div>
        </div>

        {story.caption && <div className="story-caption">{story.caption}</div>}

        <div className="story-foot">
          {mine ? (
            <button className="story-views" onClick={() => setPanel("viewers")}>
              <Icon name="eye" size={18} />
              <span>{story.views ? t("story.views", { n: story.views }) : t("story.noViews")}</span>
              {!!story.likes && (
                <>
                  <Icon name="heart" size={16} filled className="liked" />
                  <span>{num(story.likes, lang)}</span>
                </>
              )}
            </button>
          ) : album ? null : (
            <>
              {!text && !typing && (
                <div className="story-reacts" role="group" aria-label={t("story.react")}>
                  {REACTS.map((e) => (
                    <button
                      key={e}
                      className={story.reaction === e ? "on" : ""}
                      onClick={() => {
                        haptic("tap");
                        reactStory(story, story.reaction === e ? "" : e);
                      }}
                    >
                      {e}
                    </button>
                  ))}
                </div>
              )}
              <form className="story-reply" onSubmit={sendReply}>
                <input
                  ref={input}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={t("story.reply")}
                  enterKeyHint="send"
                  maxLength={useApp.getState().config?.maxMessageLen}
                  onFocus={() => setTyping(true)}
                  onBlur={() => setTyping(false)}
                />
                {text.trim() ? (
                  <button
                    type="submit"
                    className="story-send"
                    onMouseDown={(e) => e.preventDefault()}
                    aria-label={t("chat.send")}
                  >
                    <Icon name="plane" size={19} filled stroke={2.4} className="flip-rtl" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`story-like${story.liked ? " on" : ""}`}
                    onClick={() => {
                      haptic("tap");
                      likeStory(story, !story.liked);
                    }}
                    aria-label={t("story.like")}
                    aria-pressed={!!story.liked}
                  >
                    {story.reaction && story.reaction !== "❤️" ? (
                      <span className="story-react-on">{story.reaction}</span>
                    ) : (
                      <Icon name="heart" size={26} filled={story.liked} stroke={1.9} />
                    )}
                  </button>
                )}
              </form>
            </>
          )}
        </div>

        {panel === "viewers" && <ViewersPanel story={story} onClose={() => setPanel(null)} />}
        {panel === "delete" && (
          <div className="story-panel story-confirm" onClick={(e) => e.stopPropagation()}>
            <b>{t("story.deleteAsk")}</b>
            <button
              className="danger"
              onClick={async () => {
                try {
                  await deleteStory(story);
                  useApp.getState().toast(t("story.deleted"));
                } catch (err) {
                  useApp.getState().toast(errorText(lang, err), "error");
                }
                setPanel(null);
              }}
            >
              {t("story.delete")}
            </button>
            <button onClick={() => setPanel(null)}>{t("common.cancel")}</button>
          </div>
        )}
      </div>
      {/* On a computer: arrows beside the story. */}
      <button
        className="story-nav prev"
        onClick={() => stepStories(-1)}
        aria-label={t("common.back")}
      >
        <Icon name="back" size={22} className="flip-rtl" />
      </button>
      <button
        className="story-nav next"
        onClick={() => stepStories(1)}
        aria-label={t("common.next")}
      >
        <Icon name="forward" size={22} className="flip-rtl" />
      </button>
    </div>,
    document.body,
  );
}

/** Who watched one of your stories, those who liked it first; it updates while it is open. */
function ViewersPanel({ story, onClose }: { story: Story; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [list, setList] = useState<StoryViewer[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      get<StoryViewer[]>(`/api/stories/${story.id}/viewers`)
        .then((l) => alive && setList(l))
        .catch(() => alive && setList([]));
    load();
    const off = onEvent("story_views", (d) => d?.storyId === story.id && load());
    return () => {
      alive = false;
      off();
    };
  }, [story.id]);
  return (
    <div className="story-panel story-viewers" onClick={(e) => e.stopPropagation()}>
      <div className="story-panel-head">
        <b>{t("story.viewers")}</b>
        <button className="story-icon" onClick={onClose} aria-label={t("common.close")}>
          <Icon name="x" size={20} />
        </button>
      </div>
      <div className="story-panel-list">
        {list === null && <span className="spinner" />}
        {list?.length === 0 && <div className="story-panel-empty">{t("story.noViews")}</div>}
        {list?.map((v) => (
          <div className="story-viewer-row" key={v.user.id}>
            <Avatar id={v.user.id} name={v.user.displayName} media={v.user.avatar} size={40} />
            <div className="grow">
              <b>{v.user.displayName}</b>
              <span>{ago(v.viewedAt, lang, t("story.now"))}</span>
            </div>
            {v.reaction && v.reaction !== "❤️" ? (
              <span className="viewer-react">{v.reaction}</span>
            ) : (
              v.liked && <Icon name="heart" size={20} filled className="liked" />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Editor: the picked photo or video full screen, a caption, who sees it, and Share.

function StoryComposer({ file }: { file: File }) {
  const t = useT();
  const posting = useStories((s) => s.posting);
  const [caption, setCaption] = useState("");
  const [audience, setAudience] = useState(lastAudience);
  const [long, setLong] = useState(false);
  const [edited, setEdited] = useState<File | null>(null);
  const [editing, setEditing] = useState(false);
  const [friends, setFriends] = useState(false);
  const queued = useStories((s) => s.queue.length);
  useEffect(() => setEdited(null), [file]);
  const current = edited || file;
  const url = useMemo(() => URL.createObjectURL(current), [current]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  const video = file.type.startsWith("video/");
  const busy = posting !== null;
  const cancel = () => !busy && useStories.setState({ draft: null, queue: [] });
  useLayer(true, cancel);

  return createPortal(
    <div className="story-viewer story-composer">
      <div className="story-bg" />
      <div className="story-card">
        <div className="story-stage">
          {video ? (
            <video
              src={url}
              autoPlay
              loop
              muted
              playsInline
              onLoadedMetadata={(e) => setLong(e.currentTarget.duration > MAX_VIDEO_S + 0.5)}
            />
          ) : (
            <img src={url} alt="" />
          )}
        </div>
        <div className="story-top">
          <div className="story-head">
            <button
              className="story-icon"
              onClick={cancel}
              disabled={busy}
              aria-label={t("common.cancel")}
            >
              <Icon name="x" size={22} />
            </button>
            <div className="who">
              <b>{t("story.new")}</b>
              {queued > 0 && <span>{t("story.more", { n: queued })}</span>}
            </div>
            {!video && (
              <button
                className="story-icon"
                onClick={() => setEditing(true)}
                disabled={busy}
                aria-label={t("ed.edit")}
              >
                <Icon name="edit" size={20} />
              </button>
            )}
          </div>
        </div>
        <div className="story-foot composer-foot">
          {long && <div className="story-note">{t("story.tooLong")}</div>}
          <div className="story-audience" role="radiogroup">
            {(["contacts", "close", "everyone"] as const).map((a) => (
              <button
                key={a}
                role="radio"
                aria-checked={audience === a}
                className={audience === a ? "on" : ""}
                onClick={() => setAudience(a)}
                disabled={busy}
              >
                <Icon
                  name={a === "contacts" ? "users" : a === "close" ? "heart" : "globe"}
                  size={16}
                />
                {t(
                  a === "contacts"
                    ? "story.contacts"
                    : a === "close"
                      ? "story.close"
                      : "story.everyone",
                )}
              </button>
            ))}
          </div>
          <div className="story-note">
            {t(
              audience === "contacts"
                ? "story.audienceContacts"
                : audience === "close"
                  ? "story.audienceClose"
                  : "story.audienceEveryone",
            )}
            {audience === "close" && (
              <button className="story-link" onClick={() => setFriends(true)}>
                {t("story.editClose")}
              </button>
            )}
          </div>
          <form
            className="story-reply"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) postStory(current, caption.trim(), audience);
            }}
          >
            <input
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              placeholder={t("story.captionHint")}
              maxLength={400}
              enterKeyHint="send"
              disabled={busy}
            />
            <button
              type="submit"
              className="story-share"
              disabled={busy}
              aria-label={t("story.share")}
            >
              {busy ? (
                <span className="story-progress" style={{ ["--p" as string]: posting ?? 0 }} />
              ) : (
                <>
                  <span>{t("story.share")}</span>
                  <Icon name="plane" size={17} filled stroke={2.4} className="flip-rtl" />
                </>
              )}
            </button>
          </form>
        </div>
      </div>
      {editing && (
        <PhotoEditor
          file={current}
          onClose={() => setEditing(false)}
          onDone={(f) => {
            setEdited(f);
            setEditing(false);
          }}
        />
      )}
      {friends && <CloseFriendsModal onClose={() => setFriends(false)} />}
    </div>,
    document.body,
  );
}

/** The story a reply answers, at the top of the message; it opens the story while it lasts. */
export function StoryQuote({
  story,
  owner,
}: {
  story: { id: number; media: string; kind: string; thumb?: boolean };
  /** Whose story it is (the reply's other side). */
  owner?: { id: number; displayName: string };
}) {
  const t = useT();
  const meId = useApp((s) => s.me?.id);
  const ownerId = owner?.id;
  const [noThumb, setNoThumb] = useState(false);
  const open = () => {
    if (!ownerId || !openStories(ownerId, story.id)) useApp.getState().toast(t("story.gone"));
  };
  return (
    <button className="reply-quote story-quote" onClick={open}>
      <span className="story-quote-thumb">
        {story.kind === "image" && !noThumb ? (
          <img src={mediaUrl(story.media, !!story.thumb)} alt="" onError={() => setNoThumb(true)} />
        ) : (
          <Icon name={story.kind === "video" ? "play" : "image"} size={16} />
        )}
      </span>
      <span className="grow">
        <b>{ownerId === meId ? t("story.yours") : owner?.displayName || t("story.label")}</b>
        <span>{t("story.label")}</span>
      </span>
    </button>
  );
}
