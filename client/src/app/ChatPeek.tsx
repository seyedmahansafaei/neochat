import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { get, mediaUrl } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, type MenuItem } from "../components/ui";
import { chatTitle, presenceText, preview, timeOf } from "../format";
import { useT } from "../i18n";
import { useApp } from "../store";
import type { Chat, Message } from "../types";
import { useLayer } from "./nav";

/**
 * Telegram's long-press preview of a chat: its last messages in a card over a blurred list, with
 * the chat's actions below. Looking does not mark anything read; tapping the card opens the chat.
 */
export function ChatPeek({
  chat,
  items,
  onClose,
}: {
  chat: Chat;
  items: MenuItem[];
  onClose: () => void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const cached = useApp((s) => s.messages[chat.id]);
  const [list, setList] = useState<Message[] | null>(cached ? cached.slice(-14) : null);
  useLayer(true, onClose);

  useEffect(() => {
    if (cached?.length) return;
    let live = true;
    // Read straight from the server without touching the store: a peek is not an open.
    get<{ messages: Message[] }>(`/api/chats/${chat.id}/messages?limit=14`)
      .then((r) => live && setList(r.messages))
      .catch(() => live && setList([]));
    return () => {
      live = false;
    };
  }, [chat.id, cached?.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const title = chatTitle(chat, lang);
  const open = () => {
    onClose();
    useApp.getState().openChat(chat.id);
  };
  const status =
    chat.type === "direct" ? (chat.saved ? "" : presenceText(chat.peer, lang)) : chat.handle;

  return createPortal(
    <div className="peek-layer" onClick={onClose}>
      <div className="peek-card" onClick={(e) => (e.stopPropagation(), open())}>
        <div className="peek-head">
          <Avatar
            id={chat.saved ? -1 : (chat.peer?.id ?? chat.id)}
            name={title}
            media={chat.saved ? undefined : (chat.peer?.avatar ?? chat.avatar)}
            size={36}
            icon={chat.saved ? "bookmark" : undefined}
          />
          <div className="grow">
            <b>{title}</b>
            {status && <span>{status}</span>}
          </div>
        </div>
        <div className="peek-msgs">
          {list === null && <span className="spinner" />}
          {list?.length === 0 && <div className="peek-empty">{t("chat.empty")}</div>}
          {list
            ?.filter((m) => m.kind !== "system")
            .map((m) => {
              const out = m.senderId === meId && chat.type !== "channel";
              const photo = m.kind === "image" && m.media?.id && !m.once ? m.media : null;
              return (
                <div key={m.clientId || m.id} className={`peek-msg ${out ? "out" : "in"}`}>
                  {photo && (
                    <img src={mediaUrl(photo.id, !!photo.hasThumb)} alt="" loading="lazy" />
                  )}
                  {(!photo || m.text) && (
                    <span className="t">
                      {chat.type === "group" && !out && <b>{m.sender.displayName}</b>}
                      {photo ? m.text : preview(m, lang, meId)}
                    </span>
                  )}
                  <span className="s">{timeOf(m.createdAt, lang)}</span>
                </div>
              );
            })}
        </div>
      </div>
      <div className="peek-menu" role="menu" onClick={(e) => e.stopPropagation()}>
        {items
          .filter((i) => !i.hidden)
          .map((i) => (
            <button
              key={i.label}
              role="menuitem"
              className={i.danger ? "danger" : ""}
              onClick={() => {
                onClose();
                i.onClick();
              }}
            >
              <span>{i.label}</span>
              <Icon name={i.icon || "more"} size={20} />
            </button>
          ))}
      </div>
    </div>,
    // Inside the phone screen, so it uses the phone's colors and bubbles.
    document.querySelector(".phone") || document.body,
  );
}
