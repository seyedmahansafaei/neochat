import { useEffect, useState } from "react";
import { del, get, post } from "../api";
import { Icon } from "../components/Icon";
import { Modal } from "../components/ui";
import { errorText, useT } from "../i18n";
import { birthdayToday, useOrg } from "../org";
import { useApp } from "../store";
import type { Chat, Message, User } from "../types";

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

/** In a person's info: my private name and note for them, and their birthday. */
export function ContactCard({ user }: { user: User }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const note = useOrg((s) => s.notes[user.id]);
  const theirs = useOrg((s) => s.birthdays[user.id]);
  const [edit, setEdit] = useState(false);
  const bday = note?.birthday || theirs;
  const fmt = (b: string) => {
    const [y, m, d] = b.length === 5 ? ["2000", ...b.split("-")] : b.split("-");
    const s = new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      month: "long",
      day: "numeric",
      ...(b.length > 5 ? { year: "numeric" } : {}),
    }).format(new Date(Number(y), Number(m) - 1, Number(d)));
    return s;
  };
  return (
    <>
      <div className="card-group contact-card">
        {note?.name && (
          <div className="item">
            <div className="grow">
              <div className="muted">{t("contact.realName")}</div>
              <div>{user.displayName}</div>
            </div>
          </div>
        )}
        {bday && (
          <div className="item">
            <span className="item-icon" style={{ background: "#ff375f" }}>
              <Icon name="gift" size={17} />
            </span>
            <div className="grow">
              {fmt(bday)}
              {birthdayToday(user.id) && <span className="chip accent">{t("contact.today")}</span>}
            </div>
          </div>
        )}
        {note?.note && (
          <div className="item">
            <div className="grow contact-note">{note.note}</div>
          </div>
        )}
        <button className="item" onClick={() => setEdit(true)}>
          <span className="item-icon" style={{ background: "#8e8e93" }}>
            <Icon name="edit" size={17} />
          </span>
          <div className="grow">{note ? t("contact.edit") : t("contact.add")}</div>
        </button>
      </div>
      {edit && <ContactEditor user={user} onClose={() => setEdit(false)} />}
    </>
  );
}

function ContactEditor({ user, onClose }: { user: User; onClose: () => void }) {
  const t = useT();
  const note = useOrg((s) => s.notes[user.id]);
  const [name, setName] = useState(note?.name || "");
  const [text, setText] = useState(note?.note || "");
  const [bday, setBday] = useState(
    note?.birthday ? (note.birthday.length === 5 ? `2000-${note.birthday}` : note.birthday) : "",
  );
  const save = async () => {
    try {
      await useOrg.getState().saveNote(user.id, {
        name: name.trim(),
        note: text.trim(),
        birthday: bday ? bday.slice(5) : "",
      });
      onClose();
    } catch (e) {
      fail(e);
    }
  };
  return (
    <Modal
      title={user.displayName}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={save}>
          {t("common.save")}
        </button>
      }
    >
      <div className="field">
        <label>{t("contact.name")}</label>
        <input
          className="input"
          maxLength={64}
          value={name}
          placeholder={user.displayName}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="field">
        <label>{t("contact.note")}</label>
        <textarea
          className="input"
          rows={3}
          maxLength={1000}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      <div className="field">
        <label>{t("tools.birthday")}</label>
        <input
          className="input ltr"
          type="date"
          value={bday}
          onChange={(e) => setBday(e.target.value)}
        />
      </div>
      <p className="muted">{t("contact.private")}</p>
    </Modal>
  );
}

/** Above the chat list on someone's birthday: a nudge to write to them. */
export function BirthdayStrip() {
  const t = useT();
  const chats = useApp((s) => s.chats);
  useOrg((s) => s.birthdays);
  useOrg((s) => s.notes);
  const today = Object.values(chats).filter(
    (c) => c.type === "direct" && c.peer && !c.saved && birthdayToday(c.peer.id),
  );
  if (!today.length) return null;
  return (
    <div className="bday-strip">
      <Icon name="gift" size={18} />
      <span className="grow">
        {t("contact.bdayToday").replace("{name}", today.map((c) => c.peer!.displayName).join("، "))}
      </span>
      <button
        className="btn btn-sm btn-primary"
        onClick={() => useApp.getState().openChat(today[0].id)}
      >
        {t("contact.sayHappy")}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------- chat export

export function ExportModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const [format, setFormat] = useState<"html" | "json">("html");
  const [media, setMedia] = useState(true);
  const start = async () => {
    try {
      const r = await post<{ url: string }>(`/api/chats/${chat.id}/export`, { format, media });
      const a = document.createElement("a");
      a.href = r.url;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
      onClose();
    } catch (e) {
      fail(e);
    }
  };
  return (
    <Modal
      title={t("export.title")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={start}>
          <Icon name="download" size={16} />
          {t("export.start")}
        </button>
      }
    >
      <div className="seg" style={{ marginBottom: 12 }}>
        <button aria-pressed={format === "html"} onClick={() => setFormat("html")}>
          {t("export.html")}
        </button>
        <button aria-pressed={format === "json"} onClick={() => setFormat("json")}>
          JSON
        </button>
      </div>
      <label className="check-row">
        <input type="checkbox" checked={media} onChange={(e) => setMedia(e.target.checked)} />
        {t("export.media")}
      </label>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- channel webhooks

interface Hook {
  id: number;
  name: string;
  url: string;
  uses: number;
}

export function WebhooksModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const [list, setList] = useState<Hook[]>([]);
  const [name, setName] = useState("");
  useEffect(() => {
    get<Hook[]>(`/api/chats/${chat.id}/webhooks`).then(setList).catch(fail);
  }, [chat.id]);
  const copy = (url: string) => {
    navigator.clipboard?.writeText(url);
    useApp.getState().toast(t("common.copied"));
  };
  return (
    <Modal title={t("hooks.title")} onClose={onClose} wide>
      <p className="muted">{t("hooks.how")}</p>
      <div className="bot-new">
        <input
          className="input"
          placeholder={t("hooks.name")}
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
        />
        <button
          className="btn btn-primary"
          onClick={() =>
            post<Hook[]>(`/api/chats/${chat.id}/webhooks`, { name })
              .then((l) => {
                setList(l);
                setName("");
              })
              .catch(fail)
          }
        >
          {t("common.create")}
        </button>
      </div>
      <div className="card-group">
        {list.map((h) => (
          <div className="item" key={h.id}>
            <div className="grow" style={{ minWidth: 0 }}>
              <div>{h.name}</div>
              <code className="ltr hook-url">{h.url}</code>
            </div>
            <button className="icon-btn" onClick={() => copy(h.url)} aria-label={t("common.copy")}>
              <Icon name="copy" size={16} />
            </button>
            <button
              className="icon-btn"
              aria-label={t("common.delete")}
              onClick={() =>
                del<Hook[]>(`/api/chats/${chat.id}/webhooks?hook=${h.id}`).then(setList).catch(fail)
              }
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
        ))}
      </div>
      <pre className="hook-example ltr">{`curl -X POST -H 'Content-Type: application/json' \\\n  -d '{"text":"Backup finished ✅"}' \\\n  ${list[0]?.url || location.origin + "/hooks/…"}`}</pre>
    </Modal>
  );
}

/** Rows in a chat's info: export it, and (admins of groups and channels) its webhooks. */
export function ChatToolRows({ chat }: { chat: Chat }) {
  const t = useT();
  const [open, setOpen] = useState<"export" | "hooks" | null>(null);
  const admin = chat.role === "owner" || chat.role === "admin";
  return (
    <>
      <div className="card-group">
        <button className="item" onClick={() => setOpen("export")}>
          <span className="item-icon" style={{ background: "#17a9c2" }}>
            <Icon name="download" size={17} />
          </span>
          <div className="grow">{t("export.title")}</div>
        </button>
        {chat.type !== "direct" && admin && (
          <button className="item" onClick={() => setOpen("hooks")}>
            <span className="item-icon" style={{ background: "#5e5ce6" }}>
              <Icon name="link" size={17} />
            </span>
            <div className="grow">{t("hooks.title")}</div>
          </button>
        )}
      </div>
      {open === "export" && <ExportModal chat={chat} onClose={() => setOpen(null)} />}
      {open === "hooks" && <WebhooksModal chat={chat} onClose={() => setOpen(null)} />}
    </>
  );
}

// ---------------------------------------------------------------------------- bot buttons

interface Markup {
  inline_keyboard?: { text: string; url?: string; callback_data?: string }[][];
}

/** The buttons a bot put under its message. */
export function InlineKeyboard({ m }: { m: Message }) {
  const mk = m.markup as Markup | undefined;
  const [busy, setBusy] = useState("");
  if (!mk?.inline_keyboard?.length) return null;
  return (
    <div className="ikb">
      {mk.inline_keyboard.map((row, i) => (
        <div className="ikb-row" key={i}>
          {row.map((b, j) =>
            b.url ? (
              <a key={j} className="ikb-btn" href={b.url} target="_blank" rel="noopener noreferrer">
                {b.text}
                <Icon name="external" size={12} />
              </a>
            ) : (
              <button
                key={j}
                className={`ikb-btn${busy === b.callback_data ? " busy" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setBusy(b.callback_data || "");
                  post(`/api/messages/${m.id}/callback`, { data: b.callback_data || "" })
                    .catch(fail)
                    .finally(() => window.setTimeout(() => setBusy(""), 800));
                }}
              >
                {b.text}
              </button>
            ),
          )}
        </div>
      ))}
    </div>
  );
}

/** A face for the "who is this" of a bot in its chat header. */
export function BotBadge() {
  const t = useT();
  return <span className="chip">{t("bots.bot")}</span>;
}
