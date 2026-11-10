import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { Avatar, Modal } from "../components/ui";
import { timeOf, ttlLabel } from "../format";
import { useT } from "../i18n";
import {
  acceptSecret,
  closeSecret,
  loadSecretMessages,
  markShown,
  refreshSecrets,
  sendSecret,
  setSecretTTL,
  startSecret,
  useSecret,
  type SecretChat,
  type SecretMsg,
} from "../secret";
import { useApp } from "../store";
import { ContactPicker } from "./Extras20";
import { useLayer } from "./nav";

// The secret chats of this device: a list (with requests to accept) and the chat itself.

/** A row at the top of the chat list while there are secret chats or requests. */
export function SecretEntry() {
  const t = useT();
  const chats = useSecret((s) => s.chats);
  useEffect(() => {
    refreshSecrets();
  }, []);
  if (!chats.length) return null;
  const requests = chats.filter((c) => c.forMe).length;
  return (
    <button className="secret-entry" onClick={() => useSecret.setState({ listOpen: true })}>
      <span className="se-icon">
        <Icon name="lock" size={16} />
      </span>
      <span className="grow">{t("sc.title")}</span>
      {requests > 0 && <span className="badge">{requests}</span>}
      <Icon name="forward" size={15} className="flip-rtl" />
    </button>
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
              disabled={c.forMe}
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
              !c.ready && (
                <button className="btn btn-sm" onClick={() => closeSecret(c.id)}>
                  {t("common.delete")}
                </button>
              )
            )}
          </div>
        ))}
      </div>
      {picking && (
        <ContactPicker
          title={t("sc.new")}
          onClose={() => setPicking(false)}
          onPick={(u) => startSecret(u)}
        />
      )}
    </Modal>
  );
}

const TTLS = [0, 5, 30, 60, 3600, 86400, 604800];

function SecretChatScreen({ id }: { id: number }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const chat = useSecret((s) => s.chats.find((c) => c.id === id)) as SecretChat | undefined;
  const msgs = useSecret((s) => s.msgs[id]) || [];
  const [text, setText] = useState("");
  const [info, setInfo] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const close = () => useSecret.setState({ open: null });
  useLayer(true, close);
  useEffect(() => {
    loadSecretMessages(id);
  }, [id]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [msgs.length]);
  useEffect(() => {
    if (document.visibilityState === "visible") msgs.forEach((m) => markShown(m));
  }, [msgs]);
  if (!chat) return null;
  const active = chat.state === "active" && chat.ready;
  const send = () => {
    const v = text.trim();
    if (!v || !active) return;
    sendSecret(id, v);
    setText("");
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
            <div className={`sc-msg${m.out ? " out" : ""}`} key={m.key}>
              <span className="sc-text" dir="auto">
                {m.text}
              </span>
              <span className="sc-time">
                {m.ttl ? <Icon name="clock" size={10} /> : null}
                {timeOf(m.at, lang)}
              </span>
            </div>
          ),
        )}
      </div>
      <form
        className="sc-compose"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <input
          className="input"
          value={text}
          disabled={!active}
          placeholder={active ? t("sc.write") : t("sc.notReady")}
          enterKeyHint="send"
          onChange={(e) => setText(e.target.value)}
        />
        <button className="send" disabled={!text.trim() || !active} aria-label={t("chat.send")}>
          <Icon name="plane" size={18} filled />
        </button>
      </form>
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
