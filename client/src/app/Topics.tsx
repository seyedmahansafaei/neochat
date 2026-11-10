import { useEffect, useState } from "react";
import { del, get, patch, post } from "../api";
import { Icon } from "../components/Icon";
import { Menu, Modal } from "../components/ui";
import { num } from "../format";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";
import type { Chat, Topic } from "../types";
import { onEvent } from "../ws";

// Forum groups: the conversation is split into topics, picked from a row of chips under the
// header ("All", "General" and each topic), like Telegram's topics.

const ICONS = ["💬", "📌", "📣", "💡", "🎮", "🎵", "📷", "🛠", "📚", "🧪", "🏆", "❓"];

export function useTopics(chat: Chat) {
  const [list, setList] = useState<Topic[]>([]);
  useEffect(() => {
    if (!chat.forum) return setList([]);
    let live = true;
    const load = () =>
      get<Topic[]>(`/api/chats/${chat.id}/topics`)
        .then((l) => live && setList(l))
        .catch(() => {});
    load();
    const off = onEvent("topics", (d: { chatId: number }) => d.chatId === chat.id && load());
    // A new message moves its topic up and counts as unread.
    const off2 = onEvent("message", (d: { chatId: number; topicId?: number }) => {
      if (d.chatId === chat.id && d.topicId) load();
    });
    return () => {
      live = false;
      off();
      off2();
    };
  }, [chat.id, chat.forum]);
  return list;
}

export function TopicBar({
  chat,
  topics,
  value,
  onChange,
}: {
  chat: Chat;
  topics: Topic[];
  /** null: every topic; 0: General. */
  value: number | null;
  onChange: (id: number | null) => void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const [creating, setCreating] = useState(false);
  const [menu, setMenu] = useState<{ topic: Topic; x: number; y: number } | null>(null);
  const may =
    chat.role === "owner" ||
    (chat.role === "admin" && !!chat.myRights?.topics) ||
    (chat.role === "member" && !!chat.perms?.topics);
  const fail = (e: unknown) => useApp.getState().toast(errorText(lang, e), "error");
  return (
    <div className="topic-bar" role="tablist">
      <button role="tab" aria-selected={value === null} onClick={() => onChange(null)}>
        {t("topic.all")}
      </button>
      <button role="tab" aria-selected={value === 0} onClick={() => onChange(0)}>
        # {t("topic.general")}
      </button>
      {topics.map((x) => (
        <button
          key={x.id}
          role="tab"
          aria-selected={value === x.id}
          onClick={() => onChange(x.id)}
          onContextMenu={(e) => {
            if (!(x.createdBy === meId || may)) return;
            e.preventDefault();
            setMenu({ topic: x, x: e.clientX, y: e.clientY });
          }}
        >
          <span aria-hidden="true">{x.icon || "💬"}</span>
          {x.title}
          {x.closed && <Icon name="lock" size={12} />}
          {!!x.unread && value !== x.id && <span className="badge">{num(x.unread, lang)}</span>}
        </button>
      ))}
      {may && (
        <button className="topic-add" aria-label={t("topic.new")} onClick={() => setCreating(true)}>
          <Icon name="plus" size={15} />
        </button>
      )}
      {creating && (
        <TopicModal
          onClose={() => setCreating(false)}
          onSave={(title, icon) =>
            post<Topic>(`/api/chats/${chat.id}/topics`, { title, icon }).then((x) => onChange(x.id))
          }
        />
      )}
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            {
              icon: "pin",
              label: menu.topic.pinned ? t("topic.unpin") : t("topic.pin"),
              onClick: () =>
                patch(`/api/topics/${menu.topic.id}`, { pinned: !menu.topic.pinned }).catch(fail),
            },
            {
              icon: "lock",
              label: menu.topic.closed ? t("topic.reopen") : t("topic.close"),
              onClick: () =>
                patch(`/api/topics/${menu.topic.id}`, { closed: !menu.topic.closed }).catch(fail),
            },
            {
              icon: "trash",
              label: t("topic.delete"),
              danger: true,
              onClick: () => {
                if (!confirm(t("topic.deleteAsk", { name: menu.topic.title }))) return;
                del(`/api/topics/${menu.topic.id}`)
                  .then(() => value === menu.topic.id && onChange(null))
                  .catch(fail);
              },
            },
          ]}
        />
      )}
    </div>
  );
}

function TopicModal({
  onClose,
  onSave,
}: {
  onClose: () => void;
  onSave: (title: string, icon: string) => Promise<unknown>;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [title, setTitle] = useState("");
  const [icon, setIcon] = useState(ICONS[0]);
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={t("topic.new")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          disabled={!title.trim() || busy}
          onClick={() => {
            setBusy(true);
            onSave(title.trim(), icon)
              .then(onClose)
              .catch((e) => {
                setBusy(false);
                useApp.getState().toast(errorText(lang, e), "error");
              });
          }}
        >
          {t("common.create")}
        </button>
      }
    >
      <div className="topic-preview">
        <span>{icon}</span>
        <input
          className="input"
          placeholder={t("topic.name")}
          value={title}
          maxLength={64}
          onChange={(e) => setTitle(e.target.value)}
          autoFocus
        />
      </div>
      <div className="topic-icons">
        {ICONS.map((x) => (
          <button key={x} className={x === icon ? "on" : ""} onClick={() => setIcon(x)}>
            {x}
          </button>
        ))}
      </div>
    </Modal>
  );
}
