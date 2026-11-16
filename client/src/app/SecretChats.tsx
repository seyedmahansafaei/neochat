import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { Avatar, Menu, Modal } from "../components/ui";
import { duration, listStamp, timeOf, ttlLabel } from "../format";
import { useT } from "../i18n";
import { grab, mediaProblem } from "../media";
import {
  acceptSecret,
  closeSecret,
  loadSecretMessages,
  markSecretSeen,
  markShown,
  refreshSecrets,
  retrySecretFile,
  sendSecret,
  sendSecretFile,
  setSecretTTL,
  startSecret,
  useSecret,
  type SecretChat,
  type SecretMsg,
} from "../secret";
import { useApp } from "../store";
import { recorderFormat, releaseMic } from "../voice";
import { ContactPicker } from "./Extras20";
import { useMobile } from "./hooks";
import { useLayer } from "./nav";

// The secret chats of this device: rows in the chat list (with requests to accept), the list of
// them with the button to start one, and the chat itself.

const unreadOf = (c: SecretChat, msgs: SecretMsg[] | undefined) =>
  (msgs || []).filter((m) => !m.out && m.kind !== "ttl" && m.at > c.seen).length;

function usePreview() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  return (m: SecretMsg | undefined) => {
    if (!m) return "";
    if (m.kind === "ttl")
      return m.ttl ? t("sc.timer", { t: ttlLabel(m.ttl, lang) }) : t("sc.ttlOff");
    if (m.kind === "file" && m.file) {
      const what = m.file.voice
        ? t("sc.voice")
        : m.file.type.startsWith("image/")
          ? t("sc.photo")
          : m.file.type.startsWith("video/")
            ? t("sc.video")
            : m.file.name;
      return m.text ? `${what} · ${m.text}` : what;
    }
    return m.text;
  };
}

/**
 * Secret chats as rows of the chat list (under "All" and "Private"), like any other chat but
 * green with a lock: requests are answered right here, and a long press (or right click) deletes.
 */
export function SecretRows() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const isMobile = useMobile();
  const chats = useSecret((s) => s.chats);
  const msgs = useSecret((s) => s.msgs);
  const preview = usePreview();
  const [menu, setMenu] = useState<{ x: number; y: number; c: SecretChat } | null>(null);
  const press = useRef<number>();
  useEffect(() => {
    refreshSecrets();
  }, []);
  if (!chats.length) return null;
  const sorted = [...chats].sort((a, b) => {
    const la = msgs[a.id]?.at(-1)?.at || a.createdAt;
    const lb = msgs[b.id]?.at(-1)?.at || b.createdAt;
    return Number(!!b.forMe) - Number(!!a.forMe) || lb - la;
  });
  const askDelete = (c: SecretChat) => {
    if (confirm(c.forMe ? t("sc.declineAsk") : t("sc.closeAsk"))) closeSecret(c.id);
  };
  return (
    <div className="secret-rows">
      {sorted.map((c) => {
        const last = msgs[c.id]?.at(-1);
        const unread = unreadOf(c, msgs[c.id]);
        const sub = c.forMe
          ? t("sc.request")
          : !c.ready
            ? t("sc.keysGone")
            : c.state === "pending"
              ? t("sc.waiting")
              : preview(last) || t("sc.active");
        return (
          <div className="cell-wrap" key={c.id}>
            <div
              className={`chat-cell secret-cell${unread ? " unread" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => {
                if (c.forMe) return;
                if (!c.ready) return askDelete(c);
                useSecret.setState({ open: c.id });
              }}
              onKeyDown={(e) => e.key === "Enter" && !c.forMe && useSecret.setState({ open: c.id })}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, c });
              }}
              onPointerDown={(e) => {
                const { clientX: x, clientY: y } = e;
                window.clearTimeout(press.current);
                press.current = window.setTimeout(() => setMenu({ x, y, c }), 550);
              }}
              onPointerUp={() => window.clearTimeout(press.current)}
              onPointerLeave={() => window.clearTimeout(press.current)}
              onPointerCancel={() => window.clearTimeout(press.current)}
            >
              <span className="secret-av">
                <Avatar
                  id={c.peer.id}
                  name={c.peer.displayName}
                  media={c.peer.avatar}
                  size={isMobile ? 52 : 46}
                />
                <span className="secret-lock" aria-hidden="true">
                  <Icon name="lock" size={11} />
                </span>
              </span>
              <span className="cell-body">
                <span className="line1">
                  <span className="title secret-title">{c.peer.displayName}</span>
                  <span className="time">{listStamp(last?.at || c.createdAt, lang)}</span>
                </span>
                <span className="line2">
                  <span className="sub one">{sub}</span>
                  {unread > 0 && <span className="badge">{unread}</span>}
                </span>
              </span>
              {c.forMe && (
                <span className="secret-answer">
                  <button
                    className="btn btn-sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      askDelete(c);
                    }}
                  >
                    {t("ga.decline")}
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={(e) => {
                      e.stopPropagation();
                      acceptSecret(c);
                    }}
                  >
                    {t("ga.approve")}
                  </button>
                </span>
              )}
            </div>
          </div>
        );
      })}
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            {
              icon: "trash",
              label: menu.c.forMe ? t("ga.decline") : t("sc.close"),
              danger: true,
              onClick: () => askDelete(menu.c),
            },
          ]}
        />
      )}
    </div>
  );
}

export function SecretLayer() {
  const listOpen = useSecret((s) => s.listOpen);
  const open = useSecret((s) => s.open);
  return (
    <>
      {listOpen && <SecretList />}
      {open !== null && <SecretChatScreen id={open} />}
    </>
  );
}

/** From the "new" menu: what secret chats are, the ones on this device, and starting one. */
function SecretList() {
  const t = useT();
  const chats = useSecret((s) => s.chats);
  const [picking, setPicking] = useState(false);
  const close = () => useSecret.setState({ listOpen: false });
  return (
    <Modal
      title={t("sc.title")}
      onClose={close}
      footer={
        <button className="btn btn-primary btn-block" onClick={() => setPicking(true)}>
          <Icon name="lock" size={16} />
          {t("sc.new")}
        </button>
      }
    >
      <p className="muted ga-note" style={{ marginTop: 0 }}>
        {t("sc.about")}
      </p>
      {chats.length === 0 && <div className="empty-line">{t("sc.none")}</div>}
      <div className="card-group">
        {chats.map((c) => (
          <div className="item" key={c.id}>
            <Avatar id={c.peer.id} name={c.peer.displayName} media={c.peer.avatar} size={36} />
            <button
              className="grow"
              style={{ textAlign: "start" }}
              disabled={c.forMe || !c.ready}
              onClick={() => useSecret.setState({ open: c.id, listOpen: false })}
            >
              <div>
                <Icon name="lock" size={12} /> {c.peer.displayName}
              </div>
              <div className="muted">
                {c.forMe
                  ? t("sc.request")
                  : !c.ready
                    ? t("sc.keysGone")
                    : c.state === "pending"
                      ? t("sc.waiting")
                      : c.ttl
                        ? t("sc.timer", { t: ttlLabel(c.ttl, useApp.getState().lang) })
                        : t("sc.active")}
              </div>
            </button>
            {c.forMe ? (
              <>
                <button className="btn btn-sm btn-primary" onClick={() => acceptSecret(c)}>
                  {t("ga.approve")}
                </button>
                <button className="btn btn-sm" onClick={() => closeSecret(c.id)}>
                  {t("ga.decline")}
                </button>
              </>
            ) : (
              <button
                className="icon-btn"
                aria-label={t("sc.close")}
                onClick={() => confirm(t("sc.closeAsk")) && closeSecret(c.id)}
              >
                <Icon name="trash" size={18} />
              </button>
            )}
          </div>
        ))}
      </div>
      {picking && (
        <ContactPicker
          title={t("sc.new")}
          onClose={() => setPicking(false)}
          // The server's own account sends notices; it cannot hold a secret chat.
          exclude={(u) => u.username === "system"}
          onPick={(u) => startSecret(u)}
        />
      )}
    </Modal>
  );
}

const TTLS = [0, 5, 30, 60, 3600, 86400, 604800];
/** One empty list for every render, so effects that watch the messages do not run each time. */
const NO_MSGS: SecretMsg[] = [];

/** An object URL for a blob, freed when the message leaves the screen. */
function useBlobUrl(blob?: Blob) {
  const url = useMemo(() => (blob ? URL.createObjectURL(blob) : ""), [blob]);
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  return url;
}

const sizeText = (n: number) =>
  n > 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

function SecretFileView({ m, onPhoto }: { m: SecretMsg; onPhoto: (url: string) => void }) {
  const t = useT();
  const f = m.file!;
  const url = useBlobUrl(f.blob);
  if (!f.blob) {
    return (
      <button className="sc-file" disabled={!f.failed} onClick={() => retrySecretFile(m)}>
        {f.failed ? <Icon name="alert" size={20} /> : <span className="spinner" />}
        <span className="grow">
          <b>{f.voice ? t("sc.voice") : f.name}</b>
          <small>{f.failed ? t("sc.fileFailed") : t("sc.decrypting")}</small>
        </span>
      </button>
    );
  }
  const status = f.sending ? (
    <span className="sc-sending">
      <span className="spinner" /> {t("sc.encrypting")}
    </span>
  ) : f.failed ? (
    <span className="sc-sending failed">
      <Icon name="alert" size={12} /> {t("sc.sendFailed")}
    </span>
  ) : null;
  if (f.voice || f.type.startsWith("audio/"))
    return (
      <div className="sc-media">
        <audio src={url} controls preload="metadata" />
        {status}
      </div>
    );
  if (f.type.startsWith("image/"))
    return (
      <div className="sc-media">
        <button className="sc-photo" onClick={() => onPhoto(url)} aria-label={t("sc.photo")}>
          <img src={url} alt="" />
        </button>
        {status}
      </div>
    );
  if (f.type.startsWith("video/"))
    return (
      <div className="sc-media">
        <video src={url} controls playsInline preload="metadata" />
        {status}
      </div>
    );
  return (
    <div className="sc-media">
      <a className="sc-file" href={url} download={f.name}>
        <Icon name="file" size={20} />
        <span className="grow">
          <b>{f.name}</b>
          <small>{sizeText(f.size)}</small>
        </span>
        <Icon name="download" size={18} />
      </a>
      {status}
    </div>
  );
}

/** Tap to start recording a voice message, tap again to send it (or the bin to drop it). */
function useRecorder(onDone: (blob: Blob, secs: number) => void) {
  const t = useT();
  const [rec, setRec] = useState<{ started: number } | null>(null);
  const r = useRef<{
    mr: MediaRecorder;
    stream: MediaStream;
    chunks: Blob[];
    send: boolean;
  } | null>(null);
  const start = async () => {
    releaseMic();
    let stream: MediaStream;
    try {
      stream = await grab([{ audio: true }]);
    } catch (e) {
      useApp.getState().toast(t(mediaProblem(e, "mic")), "error");
      return;
    }
    const type = recorderFormat();
    const mr = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const cur = { mr, stream, chunks: [] as Blob[], send: true };
    r.current = cur;
    const started = Date.now();
    mr.ondataavailable = (e) => e.data.size && cur.chunks.push(e.data);
    mr.onstop = () => {
      stream.getTracks().forEach((tr) => tr.stop());
      const secs = Math.round((Date.now() - started) / 1000);
      if (cur.send && cur.chunks.length && secs >= 1)
        onDone(new Blob(cur.chunks, { type: mr.mimeType || type || "audio/webm" }), secs);
    };
    mr.start(500);
    setRec({ started });
  };
  const stop = (send: boolean) => {
    if (r.current) {
      r.current.send = send;
      if (r.current.mr.state !== "inactive") r.current.mr.stop();
      r.current = null;
    }
    setRec(null);
  };
  useEffect(() => () => stop(false), []);
  return { rec, start, stop };
}

function SecretChatScreen({ id }: { id: number }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const chat = useSecret((s) => s.chats.find((c) => c.id === id)) as SecretChat | undefined;
  const msgs = useSecret((s) => s.msgs[id]) || NO_MSGS;
  const [text, setText] = useState("");
  const [info, setInfo] = useState(false);
  const [photo, setPhoto] = useState("");
  const [, setTick] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const close = () => useSecret.setState({ open: null });
  useLayer(true, close);
  const voice = useRecorder((blob, secs) =>
    sendSecretFile(id, blob, `voice.${blob.type.includes("mp4") ? "m4a" : "webm"}`, {
      voice: true,
      dur: secs,
    }),
  );
  useEffect(() => {
    loadSecretMessages(id);
  }, [id]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [msgs.length]);
  useEffect(() => {
    if (document.visibilityState !== "visible") return;
    msgs.forEach((m) => markShown(m));
    markSecretSeen(id);
  }, [msgs, id]);
  // The recording timer.
  useEffect(() => {
    if (!voice.rec) return;
    const i = window.setInterval(() => setTick((n) => n + 1), 500);
    return () => window.clearInterval(i);
  }, [voice.rec]);
  if (!chat) return null;
  const active = chat.state === "active" && chat.ready;
  const send = () => {
    const v = text.trim();
    if (!v || !active) return;
    sendSecret(id, v);
    setText("");
  };
  const pickFiles = (files: FileList | null) => {
    if (!files) return;
    for (const f of Array.from(files)) sendSecretFile(id, f, f.name);
  };
  return createPortal(
    <div className="secret-screen" role="dialog" aria-label={t("sc.title")}>
      <header className="sc-head">
        <button className="icon-btn" onClick={close} aria-label={t("common.back")}>
          <Icon name="back" size={20} className="flip-rtl" />
        </button>
        <Avatar id={chat.peer.id} name={chat.peer.displayName} media={chat.peer.avatar} size={36} />
        <button className="grow sc-who" onClick={() => setInfo(true)}>
          <b>
            <Icon name="lock" size={13} /> {chat.peer.displayName}
          </b>
          <span>{chat.ttl ? t("sc.timer", { t: ttlLabel(chat.ttl, lang) }) : t("sc.e2e")}</span>
        </button>
        <select
          className="select sc-ttl"
          value={chat.ttl}
          disabled={!active}
          aria-label={t("sc.timerLabel")}
          onChange={(e) => setSecretTTL(id, Number(e.target.value))}
        >
          {TTLS.map((s) => (
            <option key={s} value={s}>
              {s ? ttlLabel(s, lang) : t("ttl.off")}
            </option>
          ))}
        </select>
      </header>
      <div className="sc-list" ref={list}>
        <div className="sc-note">
          <Icon name="lock" size={14} />
          {chat.state === "pending"
            ? t("sc.waitingLong", { name: chat.peer.displayName })
            : t("sc.noteE2E")}
        </div>
        {msgs.map((m: SecretMsg) =>
          m.kind === "ttl" ? (
            <div className="sys-msg" key={m.key}>
              {m.ttl ? t("sc.ttlSet", { t: ttlLabel(m.ttl, lang) }) : t("sc.ttlOff")}
            </div>
          ) : (
            <div
              className={`sc-msg${m.out ? " out" : ""}${m.kind === "file" ? " has-file" : ""}`}
              key={m.key}
            >
              {m.kind === "file" && m.file && <SecretFileView m={m} onPhoto={setPhoto} />}
              {m.text && (
                <span className="sc-text" dir="auto">
                  {m.text}
                </span>
              )}
              <span className="sc-time">
                {m.ttl ? <Icon name="clock" size={10} /> : null}
                {m.file?.voice && m.file.dur ? `${duration(m.file.dur, lang)} · ` : ""}
                {timeOf(m.at, lang)}
              </span>
            </div>
          ),
        )}
      </div>
      {voice.rec ? (
        <div className="sc-compose sc-recording">
          <button
            className="icon-btn"
            onClick={() => voice.stop(false)}
            aria-label={t("common.delete")}
          >
            <Icon name="trash" size={20} />
          </button>
          <span className="grow sc-rec-time">
            <i className="sc-rec-dot" />
            {duration(Math.floor((Date.now() - voice.rec.started) / 1000), lang)}
          </span>
          <button className="send" onClick={() => voice.stop(true)} aria-label={t("chat.send")}>
            <Icon name="plane" size={18} filled />
          </button>
        </div>
      ) : (
        <form
          className="sc-compose"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <button
            type="button"
            className="icon-btn"
            disabled={!active}
            onClick={() => fileInput.current?.click()}
            aria-label={t("sc.attach")}
          >
            <Icon name="attach" size={20} />
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              pickFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <input
            className="input"
            value={text}
            disabled={!active}
            placeholder={active ? t("sc.write") : t("sc.notReady")}
            enterKeyHint="send"
            onChange={(e) => setText(e.target.value)}
          />
          {text.trim() || typeof MediaRecorder === "undefined" ? (
            <button className="send" disabled={!text.trim() || !active} aria-label={t("chat.send")}>
              <Icon name="plane" size={18} filled />
            </button>
          ) : (
            <button
              type="button"
              className="send"
              disabled={!active}
              onClick={voice.start}
              aria-label={t("sc.record")}
            >
              <Icon name="mic" size={18} />
            </button>
          )}
        </form>
      )}
      {photo && (
        <div className="sc-viewer" role="dialog" onClick={() => setPhoto("")}>
          <img src={photo} alt="" />
        </div>
      )}
      {info && (
        <Modal title={t("sc.keyTitle")} onClose={() => setInfo(false)}>
          <p className="muted" style={{ marginTop: 0 }}>
            {t("sc.keyHint", { name: chat.peer.displayName })}
          </p>
          <div className="sc-fp ltr">{chat.fingerprint || "—"}</div>
          <button
            className="btn btn-block"
            style={{ color: "var(--danger)", marginTop: 14 }}
            onClick={() => {
              if (confirm(t("sc.closeAsk"))) closeSecret(id);
            }}
          >
            {t("sc.close")}
          </button>
        </Modal>
      )}
    </div>,
    document.body,
  );
}
