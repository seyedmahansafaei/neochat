import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { Avatar, Menu, type MenuItem } from "../components/ui";
import { duration, num } from "../format";
import { type GCMode, type GCPart, useGroupCall } from "../gcall";
import { useT } from "../i18n";
import { useApp } from "../store";
import type { Chat } from "../types";
import { sizeName } from "../quality";
import { useMobile, useTick, useVideoShape } from "./hooks";
import { InvitePeopleModal, MeetingInvite } from "./Meeting";
import { useLayer } from "./nav";
import { burst, useReflow } from "./stageMotion";
import { useZoom } from "./zoom";

const REACTIONS = ["👍", "❤️", "😂", "🔥", "👏", "😮"];

/**
 * The order of the grid in a big call: whoever shows a screen, then the people who spoke most
 * recently, then by arrival; I stay on the first page. Re-sorted at most every two seconds so
 * tiles do not jump around while people talk over each other.
 */
function useGridOrder(parts: GCPart[], me: number | undefined, pageSize: number) {
  const speaking = useGroupCall((s) => s.speaking);
  const lastSpoke = useRef<Record<number, number>>({});
  const now = Date.now();
  for (const id of Object.keys(speaking)) lastSpoke.current[Number(id)] = now;
  const slot = Math.floor(now / 2000);
  return useMemo(() => {
    const others = parts
      .filter((p) => p.id !== me)
      .sort(
        (a, b) =>
          Number(!!b.screen) - Number(!!a.screen) ||
          (lastSpoke.current[b.id] || 0) - (lastSpoke.current[a.id] || 0) ||
          a.joined - b.joined,
      );
    const mine = parts.find((p) => p.id === me);
    if (mine) others.splice(Math.min(pageSize - 1, others.length), 0, mine);
    return others;
  }, [parts, me, pageSize, slot]); // eslint-disable-line react-hooks/exhaustive-deps
}

function Media({
  stream,
  muted,
  mirror,
  screen,
  stage,
}: {
  stream?: MediaStream;
  muted?: boolean;
  mirror?: boolean;
  /** A shared screen: always shown whole, never cropped to the tile. */
  screen?: boolean;
  /** The large picture: how sharp it arrives is shown, and a screen can be zoomed into. */
  stage?: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const shape = useVideoShape(ref, !!stage);
  useZoom(ref, !!stage && !!screen, stream);
  const sharp = shape && sizeName(shape.w, shape.h);
  // Until the first picture arrives the photo underneath is what one sees.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setReady(true), 3000);
    return () => window.clearTimeout(id);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el && el.srcObject !== (stream || null)) {
      el.srcObject = stream || null;
      if (stream) el.play().catch(() => {});
    }
  }, [stream]);
  return (
    <>
      <video
        ref={ref}
        autoPlay
        playsInline
        muted={muted ?? true}
        onLoadedData={() => setReady(true)}
        className={`${mirror ? "mirror" : screen ? "screen" : ""}${ready ? "" : " waiting"}`}
      />
      {ready && stage && screen && <span className="cp-sweep" aria-hidden="true" />}
      {sharp && (
        <span className="gc-hd" key={sharp} title={`${shape.w}×${shape.h}`}>
          {sharp}
        </span>
      )}
    </>
  );
}

/** Everyone's microphones, played by hidden audio elements. */
function Speakers() {
  const streams = useGroupCall((s) => s.streams);
  const me = useApp((s) => s.me?.id);
  return (
    <div hidden>
      {Object.entries(streams).map(([uid, v]) =>
        Number(uid) === me
          ? null
          : [v.mic, v.sound].map((of) => of && <Sound key={uid + of.id} stream={of} />),
      )}
    </div>
  );
}

function Sound({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.srcObject = stream;
      el.play().catch(() => {});
    }
  }, [stream]);
  return <audio ref={ref} autoPlay />;
}

export const modeKey = (mode: GCMode) =>
  mode === "call" ? "gc.videoChat" : mode === "live" ? "gc.liveStream" : "gc.voiceChat";

/** One person: their shared screen, else their camera, else their photo. camera: never the screen. */
function Tile({ p, big, camera }: { p: GCPart; big?: boolean; camera?: boolean }) {
  const me = useApp((s) => s.me?.id);
  const speaking = useGroupCall((s) => !!s.speaking[p.id]);
  const remote = useGroupCall((s) => s.streams[p.id]);
  const local = useGroupCall((s) => (p.id === me ? s : null));
  const t = useT();
  const mine = p.id === me;
  const screen = camera
    ? null
    : mine
      ? local?.screenOn
        ? local.screen
        : null
      : p.screen
        ? remote?.screen
        : null;
  const cam = mine ? (local?.camOn ? local.local : null) : p.video ? remote?.cam : null;
  const stream = screen || cam;
  return (
    <div
      data-who={p.id}
      data-flip={(screen ? "s" : "c") + p.id}
      data-cam={p.video && (camera || !p.screen) ? p.id : undefined}
      className={`gc-tile${speaking ? " speaking" : ""}${stream ? " has-video" : ""}${big ? " big" : ""}`}
    >
      <div className="gc-face">
        <Avatar id={p.id} name={p.name} media={p.avatar} size={big ? 120 : 72} />
      </div>
      {stream && (
        <Media
          key={screen ? "screen" : "cam"}
          stream={stream}
          mirror={mine && !screen}
          screen={!!screen}
          stage={big}
        />
      )}
      <div className="gc-name">
        {!p.canTalk ? null : p.muted ? (
          <Icon name="mic-off" size={14} />
        ) : (
          <Icon name="mic" size={14} />
        )}
        <span>{mine ? t("gc.you") : p.name}</span>
        {p.admin && <em>{t("gc.admin")}</em>}
        {!!p.hand && (
          <b className="gc-wave" aria-label={t("gc.handUp")}>
            ✋
          </b>
        )}
      </div>
    </div>
  );
}

function People({ onClose }: { onClose: () => void }) {
  const t = useT();
  const info = useGroupCall((s) => s.info)!;
  const speaking = useGroupCall((s) => s.speaking);
  const me = useApp((s) => s.me?.id);
  const admin = useGroupCall.getState().admin;
  const [menu, setMenu] = useState<{ x: number; y: number; p: GCPart } | null>(null);
  useLayer(true, onClose);
  const list = [...info.participants].sort((a, b) => (b.hand || 0) - (a.hand || 0));
  const items = (p: GCPart): MenuItem[] => [
    {
      icon: "mic",
      label: t("gc.letTalk"),
      onClick: () => admin("speak", p.id, true),
      hidden: p.canTalk || info.mode === "call",
    },
    {
      icon: "mic-off",
      label: t("gc.stopTalk"),
      onClick: () => admin("speak", p.id, false),
      hidden: !p.canTalk || p.admin || info.mode === "call",
    },
    { icon: "mic-off", label: t("gc.mute"), onClick: () => admin("mute", p.id), hidden: p.muted },
    {
      icon: "logout",
      label: t("gc.remove"),
      onClick: () => admin("kick", p.id),
      danger: true,
      hidden: p.admin,
    },
  ];
  return (
    <div className="gc-sheet" role="dialog" aria-label={t("gc.people")}>
      <div className="gc-sheet-head">
        <b>{t("gc.people")}</b>
        <span>{info.participants.length}</span>
        <button className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
          <Icon name="x" size={20} />
        </button>
      </div>
      <div className="gc-sheet-list">
        {list.map((p) => (
          <div className={`gc-person${speaking[p.id] ? " speaking" : ""}`} key={p.id}>
            <Avatar id={p.id} name={p.name} media={p.avatar} size={40} />
            <span className="grow">
              <b>{p.id === me ? t("gc.you") : p.name}</b>
              <small>
                {p.hand
                  ? t("gc.handUp")
                  : p.admin
                    ? t("gc.admin")
                    : p.canTalk
                      ? speaking[p.id]
                        ? t("gc.speaking")
                        : t("gc.listening")
                      : t("gc.listener")}
              </small>
            </span>
            {!!p.hand && <span className="gc-hand">✋</span>}
            {p.canTalk && <Icon name={p.muted ? "mic-off" : "mic"} size={18} />}
            {info.admin && p.id !== me && (
              <button
                className="icon-btn"
                aria-label={t("common.more")}
                onClick={(e) => setMenu({ x: e.clientX, y: e.clientY, p })}
              >
                <Icon name="more" size={18} />
              </button>
            )}
          </div>
        ))}
      </div>
      {menu && <Menu x={menu.x} y={menu.y} items={items(menu.p)} onClose={() => setMenu(null)} />}
    </div>
  );
}

function Comments({ live }: { live: boolean }) {
  const t = useT();
  const comments = useGroupCall((s) => s.comments);
  const [text, setText] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [comments.length]);
  return (
    <div className={`gc-comments${live ? " live" : ""}`}>
      <div className="gc-comment-list" ref={ref}>
        {comments.map((c) => (
          <div className="gc-comment" key={c.key}>
            <b>{c.name}</b> {c.text}
          </div>
        ))}
      </div>
      <form
        className="gc-comment-form"
        onSubmit={(e) => {
          e.preventDefault();
          useGroupCall.getState().comment(text);
          setText("");
        }}
      >
        <input
          className="input"
          value={text}
          maxLength={300}
          placeholder={t("gc.commentPh")}
          onChange={(e) => setText(e.target.value)}
        />
        <button className="icon-btn" disabled={!text.trim()} aria-label={t("chat.send")}>
          <Icon name="send" size={20} className="flip-rtl" />
        </button>
      </form>
    </div>
  );
}

function Floating() {
  const floating = useGroupCall((s) => s.floating);
  const ref = useRef<HTMLDivElement>(null);
  const seen = useRef(0);
  useEffect(() => {
    const view = ref.current?.closest<HTMLElement>(".gc-view");
    for (const f of floating) {
      if (f.key <= seen.current) continue;
      seen.current = f.key;
      const tile = view?.querySelector(`[data-who="${f.user}"]`);
      if (view && tile && f.emoji) burst(f.emoji, tile, view);
    }
  }, [floating]);
  return (
    <div className="gc-floating" aria-hidden="true" ref={ref}>
      {floating.map((f) => (
        <span key={f.key} style={{ insetInlineEnd: `${12 + ((f.key * 37) % 60)}px` }}>
          {f.emoji}
        </span>
      ))}
    </div>
  );
}

function Knocks() {
  const t = useT();
  const knocks = useGroupCall((s) => (s.info?.admin ? s.info.knocks || [] : []));
  if (!knocks.length) return null;
  return (
    <div className="gc-knocks">
      {knocks.map((k) => (
        <div className="gc-knock" key={k.id}>
          <Avatar id={k.id} name={k.name} media={k.avatar} size={34} />
          <span className="grow">{t("gc.wantsIn").replace("{name}", k.name)}</span>
          <button
            className="btn btn-sm"
            onClick={() => useGroupCall.getState().admin("deny", k.id)}
          >
            {t("gc.decline")}
          </button>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => useGroupCall.getState().admin("admit", k.id)}
          >
            {t("gc.admit")}
          </button>
        </div>
      ))}
    </div>
  );
}

export function GroupCallView() {
  const t = useT();
  const mobile = useMobile();
  useTick(1000);
  const st = useGroupCall();
  const info = st.info!;
  const me = useApp((s) => s.me?.id);
  const [people, setPeople] = useState(false);
  const [reacts, setReacts] = useState(false);
  const [chat, setChat] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [page, setPage] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  useLayer(true, () => st.setMinimized(true));
  const mine = info.participants.find((p) => p.id === me);
  const canTalk = !!mine?.canTalk;
  const videoOK = useApp((s) => !!s.config?.videoCallsEnabled);
  // Like the server: in a voice chat (or a Space) whoever may talk may show a camera or screen,
  // when the server allows video.
  const canShow =
    info.mode === "call" || (info.mode === "voice" ? canTalk && videoOK : !!mine?.admin || canTalk);
  const live = info.mode === "live";
  const screens = typeof navigator.mediaDevices?.getDisplayMedia === "function" && !mobile;
  // The stage of a live stream: the person showing their screen, else a camera, else the host.
  const host = useMemo(() => {
    const ps = info.participants;
    return (
      ps.find((p) => p.screen) ||
      ps.find((p) => p.video && p.admin) ||
      ps.find((p) => p.admin) ||
      ps[0]
    );
  }, [info.participants]);
  const everyone = live ? info.participants.filter((p) => p.canTalk) : info.participants;
  // Big rooms are paged: a phone shows 6 at a time, a computer 9.
  const pageSize = mobile ? 6 : 9;
  const ordered = useGridOrder(everyone, me, pageSize);
  const pages = Math.max(1, Math.ceil(ordered.length / pageSize));
  const at = Math.min(page, pages - 1);
  const visible = ordered.slice(at * pageSize, at * pageSize + pageSize);
  // Someone else shows their screen: it takes the stage, and everyone moves to a strip beside it.
  const presenter = live ? undefined : ordered.find((p) => p.screen && p.id !== me);
  const count = info.participants.length;
  // Only the pictures on screen are sent to this device (see setView): the stage of a live stream,
  // or the page of the grid.
  const shown = [...new Set(live && host ? [host] : presenter ? [presenter, ...visible] : visible)]
    .filter((p) => p.id !== me && (p.video || p.screen))
    .map((p) => p.id);
  const shownKey = shown.join(",");
  const layout = `${shownKey}|${presenter?.id ?? ""}|${visible.length}|${info.participants
    .map((p) => `${p.video ? 1 : 0}${p.screen ? 1 : 0}`)
    .join("")}`;
  const body = useRef<HTMLDivElement>(null);
  useReflow(
    body,
    `${layout}|${visible.map((p) => p.id).join()}|${st.screenOn}|${chat}|${live && host?.id}`,
  );
  useEffect(() => {
    // How many lines each picture is shown with here, so it is sent neither blurry nor too big.
    const measure = () => {
      const lines: Record<number, number> = {};
      for (const id of shownKey ? shownKey.split(",").map(Number) : []) {
        const tiles = [...(body.current?.querySelectorAll(`[data-cam="${id}"]`) || [])];
        // Only their screen is on show: the smallest camera there is.
        if (!tiles.length) {
          lines[id] = 1;
          continue;
        }
        const px = tiles.map((el) => {
          // The size it has in the layout, not in the middle of an animation.
          const { offsetWidth: w, offsetHeight: h } = el as HTMLElement;
          return Math.max(h, (w * 9) / 16) * (window.devicePixelRatio || 1);
        });
        lines[id] = Math.round(Math.max(0, ...px));
      }
      useGroupCall.getState().setView(lines);
    };
    measure();
    if (!body.current) return;
    const ro = new ResizeObserver(measure);
    ro.observe(body.current);
    return () => ro.disconnect();
  }, [layout, shownKey]);
  const adminItems: MenuItem[] = [
    {
      icon: "link",
      label: info.link ? t("gc.copyLink") : t("gc.makeLink"),
      onClick: () => {
        if (!info.link) return st.admin("link");
        navigator.clipboard?.writeText(`${location.origin}/call/${info.link}`);
        useApp.getState().toast(t("gc.linkCopied"));
      },
      hidden: !info.admin && !info.link,
    },
    {
      icon: "user-plus",
      label: t("meet.invite"),
      onClick: () => setInviting(true),
      hidden: !info.meeting || !info.admin,
    },
    {
      icon: "lock",
      label: info.lobby ? t("meet.lobbyOff") : t("meet.lobbyOn"),
      onClick: () => st.admin("lobby", 0, !info.lobby),
      hidden: !info.meeting || !info.admin,
    },
    {
      icon: st.recordingLocal ? "pause" : "play",
      label: st.recordingLocal ? t("gc.stopRec") : t("gc.record"),
      onClick: () => st.toggleRecording(),
      hidden: !live || !mine?.admin || !info.chatId,
    },
    {
      icon: "mic-off",
      label: info.joinMuted ? t("gc.newCanTalk") : t("gc.newMuted"),
      onClick: () => st.admin("joinMuted", 0, !info.joinMuted),
      hidden: info.mode !== "voice" || info.channel,
    },
    {
      icon: "phone-down",
      label: t("gc.endAll"),
      onClick: () => confirm(t("gc.endAsk")) && st.end(),
      danger: true,
      hidden: !info.admin,
    },
  ];
  const hasMenu = adminItems.some((i) => !i.hidden);

  return createPortal(
    <div
      className={`gc-view mode-${info.mode}${info.participants.some((p) => p.video || p.screen) ? " busy" : ""}`}
      role="dialog"
      aria-label={info.title}
    >
      <header className="gc-top">
        <button
          className="icon-btn"
          onClick={() => st.setMinimized(true)}
          aria-label={t("gc.minimize")}
        >
          <Icon name="down" size={24} />
        </button>
        <div className="gc-title">
          <b>{info.title}</b>
          <span>
            {st.reconnecting && <i className="gc-lost">{t("call.reconnecting")} </i>}
            {live && <i className="gc-live-dot">{t("gc.live")}</i>}
            {info.meeting
              ? t("meet.label")
              : info.mode === "voice" && info.joinMuted
                ? t("gc.space")
                : t(modeKey(info.mode))}{" "}
            · {t("gc.count").replace("{n}", num(count, useApp.getState().lang))} ·{" "}
            {duration(Math.floor((Date.now() - info.startedAt) / 1000), useApp.getState().lang)}
            {info.recording && <i className="gc-rec"> · {t("gc.recording")}</i>}
          </span>
        </div>
        {hasMenu ? (
          <button
            className="icon-btn"
            onClick={(e) => setMenu({ x: e.clientX, y: e.clientY })}
            aria-label={t("common.more")}
          >
            <Icon name="more" size={22} />
          </button>
        ) : (
          <span style={{ width: 40 }} />
        )}
      </header>
      <Knocks />
      <div className="gc-body" ref={body}>
        {live && host ? (
          <div className="gc-stage">
            <Tile p={host} big />
            {/* A presenter is still seen: their camera sits in a corner of their screen. */}
            {(host.id === me ? st.screenOn && st.camOn : host.screen && host.video) && (
              <div className="gc-corner">
                <Tile p={host} camera />
              </div>
            )}
            <span className="gc-viewers">
              <Icon name="eye" size={14} /> {count}
            </span>
          </div>
        ) : (
          <div className="gc-grid-wrap">
            {presenter && (
              <div className="gc-stage">
                <Tile p={presenter} big key={`stage-${presenter.id}`} />
              </div>
            )}
            <div
              className={presenter ? "gc-grid gc-strip" : `gc-grid n${Math.min(visible.length, 9)}`}
            >
              {presenter?.video && <Tile p={presenter} camera key={`cam-${presenter.id}`} />}
              {visible
                .filter((p) => p !== presenter)
                .map((p) => (
                  <Tile p={p} key={p.id} />
                ))}
            </div>
            {pages > 1 && (
              <div className="gc-pager">
                <button
                  className="icon-btn"
                  disabled={at === 0}
                  onClick={() => setPage(at - 1)}
                  aria-label={t("gc.prevPage")}
                >
                  <Icon name="back" size={20} className="flip-rtl" />
                </button>
                <span>
                  {num(at + 1, useApp.getState().lang)} / {num(pages, useApp.getState().lang)}
                </span>
                <button
                  className="icon-btn"
                  disabled={at >= pages - 1}
                  onClick={() => setPage(at + 1)}
                  aria-label={t("gc.nextPage")}
                >
                  <Icon name="forward" size={20} className="flip-rtl" />
                </button>
              </div>
            )}
          </div>
        )}
        {(info.mode !== "call" || chat) && <Comments live={live} />}
      </div>
      <Floating />
      {reacts && (
        <div className="gc-react-row">
          {REACTIONS.map((e) => (
            <button
              key={e}
              onClick={() => {
                st.react(e);
                setReacts(false);
              }}
            >
              {e}
            </button>
          ))}
        </div>
      )}
      <footer className="gc-controls">
        {canTalk ? (
          <button className={`gc-btn${st.muted ? "" : " on"}`} onClick={st.toggleMic}>
            <Icon name={st.muted ? "mic-off" : "mic"} size={24} key={String(st.muted)} />
            <span>{st.muted ? t("gc.unmute") : t("gc.muteMe")}</span>
          </button>
        ) : (
          <button className={`gc-btn${st.hand ? " on" : ""}`} onClick={st.raiseHand}>
            <Icon name="hand" size={24} />
            <span>{st.hand ? t("gc.handDown") : t("gc.raiseHand")}</span>
          </button>
        )}
        {canShow && (
          <button className={`gc-btn${st.camOn ? " on" : ""}`} onClick={st.toggleCam}>
            <Icon name={st.camOn ? "video" : "video-off"} size={24} key={String(st.camOn)} />
            <span>{t("gc.camera")}</span>
          </button>
        )}
        {canShow && screens && (
          <button className={`gc-btn${st.screenOn ? " on" : ""}`} onClick={st.toggleScreen}>
            <Icon name="screen" size={24} />
            <span>{t("gc.screen")}</span>
          </button>
        )}
        {info.mode === "call" && (
          <button className={`gc-btn${chat ? " on" : ""}`} onClick={() => setChat(!chat)}>
            <Icon name="chat" size={24} />
            <span>{t("gc.chat")}</span>
          </button>
        )}
        <button className={`gc-btn${reacts ? " on" : ""}`} onClick={() => setReacts(!reacts)}>
          <Icon name="smile" size={24} />
          <span>{t("gc.react")}</span>
        </button>
        <button className={`gc-btn${people ? " on" : ""}`} onClick={() => setPeople(true)}>
          <Icon name="users" size={24} />
          <span>{t("gc.people")}</span>
        </button>
        <button className="gc-btn leave" onClick={st.leave}>
          <Icon name="phone-down" size={24} />
          <span>{t("gc.leave")}</span>
        </button>
      </footer>
      {people && <People onClose={() => setPeople(false)} />}
      {inviting && <InvitePeopleModal onClose={() => setInviting(false)} />}
      {menu && <Menu x={menu.x} y={menu.y} items={adminItems} onClose={() => setMenu(null)} />}
    </div>,
    document.body,
  );
}

/** The bar shown while the call screen is tucked away: tap to return. */
function GroupCallBar() {
  const t = useT();
  const info = useGroupCall((s) => s.info)!;
  const muted = useGroupCall((s) => s.muted);
  const speaking = useGroupCall((s) => Object.keys(s.speaking).length > 0);
  return createPortal(
    <div className={`gc-bar${speaking ? " speaking" : ""}`}>
      <button className="grow" onClick={() => useGroupCall.getState().setMinimized(false)}>
        <Icon
          name={info.mode === "live" ? "live" : info.mode === "call" ? "video" : "megaphone"}
          size={18}
        />
        <span>
          <b>{info.title}</b>
          <small>
            {info.mode === "voice" && info.joinMuted ? t("gc.space") : t(modeKey(info.mode))}
          </small>
        </span>
      </button>
      {info.participants.find((p) => p.id === useApp.getState().me?.id)?.canTalk && (
        <button
          className="icon-btn"
          onClick={useGroupCall.getState().toggleMic}
          aria-label={t("gc.unmute")}
        >
          <Icon name={muted ? "mic-off" : "mic"} size={20} />
        </button>
      )}
      <button
        className="icon-btn danger"
        onClick={useGroupCall.getState().leave}
        aria-label={t("gc.leave")}
      >
        <Icon name="phone-down" size={20} />
      </button>
    </div>,
    document.body,
  );
}

function Waiting() {
  const t = useT();
  const waiting = useGroupCall((s) => s.waiting)!;
  return createPortal(
    <div className="gc-wait" role="status">
      <span className="spinner" />
      <span className="grow">
        <b>{waiting.title || t("gc.callLink")}</b>
        <small>{t("gc.waitingHost")}</small>
      </span>
      <button className="btn btn-sm" onClick={() => useGroupCall.setState({ waiting: null })}>
        {t("common.cancel")}
      </button>
    </div>,
    document.body,
  );
}

/** Mounted once by the app shell: the call screen, its tucked-away bar, or the wait for a host. */
export function GroupCallLayer() {
  const on = useGroupCall((s) => !!s.info);
  const min = useGroupCall((s) => s.minimized);
  const waiting = useGroupCall((s) => !!s.waiting);
  const joining = useGroupCall((s) => s.joining);
  let layer: React.ReactNode = null;
  if (waiting) layer = <Waiting />;
  else if (!on)
    layer = joining
      ? createPortal(
          <div className="gc-wait" role="status">
            <span className="spinner" />
          </div>,
          document.body,
        )
      : null;
  else layer = min ? <GroupCallBar /> : <GroupCallView />;
  return (
    <>
      {/* Sound plays for as long as I am in the room, also with the call tucked away. */}
      {on && <Speakers />}
      {layer}
      <MeetingInvite />
      <RoomStarted />
    </>
  );
}

/** "<name> started a voice chat in <group>", for a while after it starts, with a button to join. */
function RoomStarted() {
  const t = useT();
  const d = useGroupCall((s) => s.started);
  if (!d) return null;
  const lang = useApp.getState().lang;
  // "Ali started a voice chat": the mode's name in lower case inside the English sentence.
  const what = d.space
    ? t("gc.space")
    : lang === "fa"
      ? t(modeKey(d.mode))
      : t(modeKey(d.mode)).toLowerCase();
  return createPortal(
    <div className="meet-invite" role="alertdialog" aria-label={d.title}>
      <Avatar id={d.from.id} name={d.from.name} media={d.from.avatar} size={46} />
      <span className="grow">
        <b>{d.title}</b>
        <small>
          {t("gc.startedIn").replace("{name}", d.from.name).replace("{what}", what)}
          {d.space && ` · ${t("gc.spaceHint")}`}
        </small>
      </span>
      <button
        className="meet-round decline"
        onClick={() => useGroupCall.setState({ started: null })}
        aria-label={t("gc.notNow")}
      >
        <Icon name="x" size={22} />
      </button>
      <button
        className="meet-round accept"
        onClick={() => useGroupCall.getState().joinStarted(d.chatId)}
        aria-label={d.space ? t("gc.listen") : t("gc.join")}
      >
        <Icon
          name={d.mode === "call" ? "video" : d.mode === "live" ? "live" : "megaphone"}
          size={22}
        />
      </button>
    </div>,
    document.body,
  );
}

/** Above a chat's messages while a room is on there: who is in it, and a button to join. */
export function GroupCallBanner({ chat }: { chat: Chat }) {
  const t = useT();
  const a = useGroupCall((s) => s.active[chat.id]);
  const inIt = useGroupCall((s) => s.info?.chatId === chat.id);
  if (!a || inIt) return null;
  return (
    <button className="gc-banner" onClick={() => useGroupCall.getState().join({ chatId: chat.id })}>
      <Icon
        name={a.mode === "live" ? "live" : a.mode === "call" ? "video" : "megaphone"}
        size={18}
      />
      <span className="grow">
        <b>{a.space ? t("gc.space") : t(modeKey(a.mode))}</b>
        <small>
          {t("gc.count").replace("{n}", num(a.count, useApp.getState().lang))}
          {a.space && ` · ${t("gc.spaceHint")}`}
        </small>
      </span>
      <span className="gc-faces">
        {a.faces.map((f) => (
          <Avatar key={f.id} id={f.id} name={f.name} media={f.avatar} size={24} />
        ))}
      </span>
      <span className="btn btn-sm btn-primary">{a.space ? t("gc.listen") : t("gc.join")}</span>
    </button>
  );
}
