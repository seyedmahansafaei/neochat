import { useEffect, useRef, useState } from "react";
import { get, post } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal } from "../components/ui";
import { dayLabel, preview, timeOf } from "../format";
import { errorText, useT } from "../i18n";
import { renderRich } from "../richtext";
import { useApp } from "../store";
import type { Message } from "../types";
import { onEvent } from "../ws";

// The comments of a channel post: they live in the channel's discussion group, and writing one
// joins that group, like Telegram's comments.

export function CommentsView({ postMsg, onClose }: { postMsg: Message; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const [list, setList] = useState<Message[] | null>(null);
  const [groupId, setGroupId] = useState(0);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  /** The discussion group's rules, until I accept them with my first comment. */
  const [rules, setRules] = useState("");
  const [accepted, setAccepted] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    get<{ comments: Message[]; groupId: number; rules?: string }>(
      `/api/messages/${postMsg.id}/comments`,
    )
      .then((r) => {
        setList(r.comments);
        setGroupId(r.groupId);
        setRules(r.rules || "");
      })
      .catch((e) => {
        useApp.getState().toast(errorText(lang, e), "error");
        onClose();
      });
  }, [postMsg.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const off = onEvent("message", (m: Message) => {
      if (m.chatId !== groupId || m.threadOf !== postMsg.id) return;
      setList((l) => (l && !l.some((x) => x.id === m.id) ? [...l, m] : l));
    });
    return () => {
      off();
    };
  }, [groupId, postMsg.id]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [list?.length]);
  const send = async () => {
    const v = text.trim();
    if (!v || busy || (rules && !accepted)) return;
    setBusy(true);
    try {
      const m = await post<Message>(`/api/messages/${postMsg.id}/comments`, {
        text: v,
        acceptRules: accepted || undefined,
      });
      setRules("");
      setList((l) => (l && !l.some((x) => x.id === m.id) ? [...l, m] : l));
      setText("");
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t("cm.title")}
      onClose={onClose}
      footer={
        <form
          className="cm-compose"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <input
            className="input"
            value={text}
            maxLength={4000}
            placeholder={t("cm.write")}
            onChange={(e) => setText(e.target.value)}
            enterKeyHint="send"
          />
          <button
            className="sq-btn send-btn"
            disabled={!text.trim() || busy || (!!rules && !accepted)}
            aria-label={t("chat.send")}
          >
            <Icon name="send" size={18} className="flip-rtl" />
          </button>
        </form>
      }
    >
      <div className="cm-post">
        <div className="cm-post-text">{preview(postMsg, lang, meId) || "—"}</div>
        <span className="muted">
          {dayLabel(postMsg.createdAt, lang)} {timeOf(postMsg.createdAt, lang)}
        </span>
      </div>
      {rules && (
        <div className="cm-rules">
          <b>{t("ga.rules")}</b>
          <div className="ga-rules">{rules}</div>
          <label className="ga-inline">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            {t("ga.accept")}
          </label>
        </div>
      )}
      {list === null && <span className="spinner" />}
      {list?.length === 0 && <div className="empty-line">{t("cm.none")}</div>}
      <div className="cm-list">
        {list?.map((m) => (
          <div className={`cm-item${m.senderId === meId ? " mine" : ""}`} key={m.id}>
            <Avatar id={m.senderId} name={m.sender.displayName} media={m.sender.avatar} size={32} />
            <div className="cm-body">
              <b>{m.sender.displayName}</b>
              <div className="cm-text">{renderRich(m.text, m.entities, (s) => [s])}</div>
              <span className="cm-time">{timeOf(m.createdAt, lang)}</span>
            </div>
          </div>
        ))}
        <div ref={end} />
      </div>
    </Modal>
  );
}
