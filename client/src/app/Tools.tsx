import { useEffect, useMemo, useState } from "react";
import { del, get, getToken, patch, post, put } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal, Toggle } from "../components/ui";
import { chatTitle } from "../format";
import { errorText, useT } from "../i18n";
import {
  addAccount,
  type Folder,
  forgetAccount,
  type QuickReply,
  savedAccounts,
  switchAccount,
  useOrg,
} from "../org";
import { sortedChats, useApp } from "../store";

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

type Tool = "folders" | "birthday" | "business" | "quick" | "bots" | "import" | "accounts";

/** Settings: chat folders, birthday, support account tools, bots, moving from Telegram, accounts. */
export function ToolsSettings({ label }: { label: boolean }) {
  const t = useT();
  const [open, setOpen] = useState<Tool | null>(null);
  const folders = useOrg((s) => s.folders.length);
  const row = (tool: Tool, icon: string, color: string, text: string, value?: string) => (
    <button className="item" onClick={() => setOpen(tool)}>
      <span className="item-icon" style={{ background: color }}>
        <Icon name={icon} size={17} />
      </span>
      <div className="grow">{text}</div>
      {value && <span className="item-value">{value}</span>}
      <Icon name="forward" size={16} className="flip-rtl chev" />
    </button>
  );
  const close = () => setOpen(null);
  return (
    <>
      {label && <div className="section-label">{t("tools.title")}</div>}
      <div className="card-group">
        {row(
          "folders",
          "folder",
          "#0a84ff",
          t("tools.folders"),
          folders ? String(folders) : undefined,
        )}
        {row("birthday", "gift", "#ff375f", t("tools.birthday"))}
        {row("business", "clock", "#34c759", t("tools.business"))}
        {row("quick", "reply", "#ff9f0a", t("tools.quick"))}
        {row("bots", "server", "#5e5ce6", t("tools.bots"))}
        {row("import", "download", "#17a9c2", t("tools.import"))}
        {row("accounts", "users", "#8e8e93", t("tools.accounts"))}
      </div>
      {open === "folders" && <FoldersModal onClose={close} />}
      {open === "birthday" && <BirthdayModal onClose={close} />}
      {open === "business" && <BusinessModal onClose={close} />}
      {open === "quick" && <QuickModal onClose={close} />}
      {open === "bots" && <BotsModal onClose={close} />}
      {open === "import" && <ImportModal onClose={close} />}
      {open === "accounts" && <AccountsModal onClose={close} />}
    </>
  );
}

// ---------------------------------------------------------------------------- folders

const TYPES = ["direct", "group", "channel", "bot"] as const;

function FoldersModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const folders = useOrg((s) => s.folders);
  const [editing, setEditing] = useState<Folder | null>(null);
  const save = (list: Folder[]) => useOrg.getState().saveFolders(list).catch(fail);
  const move = (i: number, d: number) => {
    const list = [...folders];
    const [x] = list.splice(i, 1);
    list.splice(i + d, 0, x);
    save(list);
  };
  if (editing)
    return (
      <FolderEditor
        folder={editing}
        onClose={() => setEditing(null)}
        onSave={(f) => {
          const list = f.id ? folders.map((x) => (x.id === f.id ? f : x)) : [...folders, f];
          save(list).then(() => setEditing(null));
        }}
      />
    );
  return (
    <Modal
      title={t("tools.folders")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary"
          disabled={folders.length >= 20}
          onClick={() =>
            setEditing({
              id: 0,
              title: "",
              icon: "",
              types: [],
              include: [],
              exclude: [],
              unread: false,
              noMuted: false,
            })
          }
        >
          <Icon name="plus" size={16} />
          {t("folder.new")}
        </button>
      }
    >
      {folders.length === 0 && <p className="muted">{t("folder.empty")}</p>}
      <div className="card-group">
        {folders.map((f, i) => (
          <div className="item" key={f.id}>
            <span className="item-icon" style={{ background: "#0a84ff" }}>
              <Icon name="folder" size={17} />
            </span>
            <button className="grow" style={{ textAlign: "start" }} onClick={() => setEditing(f)}>
              {f.title}
            </button>
            <button
              className="icon-btn"
              disabled={i === 0}
              onClick={() => move(i, -1)}
              aria-label={t("folder.up")}
            >
              <Icon name="arrow-up" size={16} />
            </button>
            <button
              className="icon-btn"
              onClick={() =>
                confirm(t("folder.deleteAsk")) && save(folders.filter((x) => x.id !== f.id))
              }
              aria-label={t("common.delete")}
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function ChatPicker({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const chats = useApp((s) => s.chats);
  const [q, setQ] = useState("");
  const list = useMemo(
    () =>
      sortedChats(chats)
        .filter((c) => !q || chatTitle(c, lang).toLowerCase().includes(q.toLowerCase()))
        .slice(0, 60),
    [chats, q, lang],
  );
  return (
    <div className="chat-picker">
      <input
        className="input"
        value={q}
        placeholder={t("common.search")}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="chat-picker-list">
        {list.map((c) => {
          const on = value.includes(c.id);
          return (
            <label key={c.id} className="chat-pick">
              <input
                type="checkbox"
                checked={on}
                onChange={() => onChange(on ? value.filter((x) => x !== c.id) : [...value, c.id])}
              />
              <Avatar
                id={c.peer?.id ?? c.id}
                name={chatTitle(c, lang)}
                media={c.peer?.avatar || c.avatar}
                size={28}
              />
              <span>{chatTitle(c, lang)}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

function FolderEditor({
  folder,
  onClose,
  onSave,
}: {
  folder: Folder;
  onClose: () => void;
  onSave: (f: Folder) => void;
}) {
  const t = useT();
  const [f, setF] = useState(folder);
  const [pick, setPick] = useState<"include" | "exclude" | null>(null);
  const typeLabel = (k: string) =>
    ({
      direct: t("nav.direct"),
      group: t("nav.groups"),
      channel: t("nav.channels"),
      bot: t("folder.bots"),
    })[k] || k;
  return (
    <Modal
      title={folder.id ? folder.title : t("folder.new")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" disabled={!f.title.trim()} onClick={() => onSave(f)}>
          {t("common.save")}
        </button>
      }
    >
      <div className="field">
        <label>{t("folder.name")}</label>
        <input
          className="input"
          maxLength={24}
          value={f.title}
          onChange={(e) => setF({ ...f, title: e.target.value })}
        />
      </div>
      <div className="section-label">{t("folder.includeTypes")}</div>
      <div className="chip-row">
        {TYPES.map((k) => {
          const on = f.types.includes(k);
          return (
            <button
              key={k}
              className={`chip${on ? " accent" : ""}`}
              aria-pressed={on}
              onClick={() =>
                setF({ ...f, types: on ? f.types.filter((x) => x !== k) : [...f.types, k] })
              }
            >
              {typeLabel(k)}
            </button>
          );
        })}
      </div>
      <div className="card-group">
        <button className="item" onClick={() => setPick(pick === "include" ? null : "include")}>
          <div className="grow">{t("folder.includeChats")}</div>
          <span className="item-value">{f.include.length || ""}</span>
        </button>
        {pick === "include" && (
          <ChatPicker value={f.include} onChange={(v) => setF({ ...f, include: v })} />
        )}
        <button className="item" onClick={() => setPick(pick === "exclude" ? null : "exclude")}>
          <div className="grow">{t("folder.excludeChats")}</div>
          <span className="item-value">{f.exclude.length || ""}</span>
        </button>
        {pick === "exclude" && (
          <ChatPicker value={f.exclude} onChange={(v) => setF({ ...f, exclude: v })} />
        )}
        <div className="item">
          <div className="grow">{t("folder.unreadOnly")}</div>
          <Toggle checked={f.unread} onChange={(v) => setF({ ...f, unread: v })} />
        </div>
        <div className="item">
          <div className="grow">{t("folder.noMuted")}</div>
          <Toggle checked={f.noMuted} onChange={(v) => setF({ ...f, noMuted: v })} />
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- birthday

function BirthdayModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const mine = useOrg((s) => s.myBirthday);
  const [value, setValue] = useState(mine.length === 5 ? `2000-${mine}` : mine);
  const [noYear, setNoYear] = useState(mine.length === 5);
  const save = async () => {
    const b = !value ? "" : noYear ? value.slice(5) : value;
    try {
      await put("/api/me/birthday", { birthday: b });
      useOrg.setState({ myBirthday: b });
      onClose();
    } catch (e) {
      fail(e);
    }
  };
  return (
    <Modal
      title={t("tools.birthday")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={save}>
          {t("common.save")}
        </button>
      }
    >
      <div className="field">
        <input
          className="input ltr"
          type="date"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
      <div className="card-group">
        <div className="item">
          <div className="grow">{t("bday.hideYear")}</div>
          <Toggle checked={noYear} onChange={setNoYear} />
        </div>
      </div>
      <p className="muted">{t("bday.who")}</p>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- support account

interface Business {
  greeting: { on: boolean; text: string; days: number };
  away: { on: boolean; text: string; mode: "always" | "hours"; tz: number; hours: string[] };
}

const WEEK = [0, 1, 2, 3, 4, 5, 6];

function BusinessModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [b, setB] = useState<Business | null>(null);
  useEffect(() => {
    get<Business>("/api/me/business")
      .then((x) =>
        setB({ ...x, away: { ...x.away, hours: x.away.hours || ["", "", "", "", "", "", ""] } }),
      )
      .catch(fail);
  }, []);
  const day = useMemo(() => {
    const f = new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", { weekday: "long" });
    return (d: number) => f.format(new Date(Date.UTC(1970, 0, 4 + d, 12)));
  }, [lang]);
  if (!b) return null;
  const save = async () => {
    try {
      // The opening hours are in this device's time zone.
      await put("/api/me/business", {
        ...b,
        away: { ...b.away, tz: -new Date().getTimezoneOffset() },
      });
      useApp.getState().toast(t("common.saved"));
      onClose();
    } catch (e) {
      fail(e);
    }
  };
  const setHours = (d: number, v: string) => {
    const hours = [...b.away.hours];
    hours[d] = v;
    setB({ ...b, away: { ...b.away, hours } });
  };
  return (
    <Modal
      title={t("tools.business")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={save}>
          {t("common.save")}
        </button>
      }
    >
      <div className="card-group">
        <div className="item">
          <div className="grow">{t("biz.greeting")}</div>
          <Toggle
            checked={b.greeting.on}
            onChange={(v) => setB({ ...b, greeting: { ...b.greeting, on: v } })}
          />
        </div>
      </div>
      {b.greeting.on && (
        <>
          <textarea
            className="input"
            rows={3}
            value={b.greeting.text}
            placeholder={t("biz.greetingPh")}
            onChange={(e) => setB({ ...b, greeting: { ...b.greeting, text: e.target.value } })}
          />
          <div className="field">
            <label>{t("biz.quietDays")}</label>
            <select
              className="select"
              value={b.greeting.days}
              onChange={(e) =>
                setB({ ...b, greeting: { ...b.greeting, days: Number(e.target.value) } })
              }
            >
              {[0, 7, 14, 28].map((d) => (
                <option key={d} value={d}>
                  {d ? t("biz.afterDays").replace("{n}", String(d)) : t("biz.firstOnly")}
                </option>
              ))}
            </select>
          </div>
        </>
      )}
      <div className="card-group">
        <div className="item">
          <div className="grow">{t("biz.away")}</div>
          <Toggle
            checked={b.away.on}
            onChange={(v) => setB({ ...b, away: { ...b.away, on: v } })}
          />
        </div>
      </div>
      {b.away.on && (
        <>
          <textarea
            className="input"
            rows={3}
            value={b.away.text}
            placeholder={t("biz.awayPh")}
            onChange={(e) => setB({ ...b, away: { ...b.away, text: e.target.value } })}
          />
          <div className="seg" style={{ margin: "10px 0" }}>
            {(["always", "hours"] as const).map((m) => (
              <button
                key={m}
                aria-pressed={b.away.mode === m}
                onClick={() => setB({ ...b, away: { ...b.away, mode: m } })}
              >
                {m === "always" ? t("biz.always") : t("biz.outsideHours")}
              </button>
            ))}
          </div>
          {b.away.mode === "hours" && (
            <div className="card-group">
              {WEEK.map((d) => {
                const [from, to] = (b.away.hours[d] || "").split("-");
                const open = !!b.away.hours[d];
                return (
                  <div className="item biz-day" key={d}>
                    <div className="grow">{day(d)}</div>
                    {open && (
                      <>
                        <input
                          className="input ltr"
                          type="time"
                          value={from}
                          onChange={(e) => setHours(d, `${e.target.value}-${to}`)}
                        />
                        <input
                          className="input ltr"
                          type="time"
                          value={to}
                          onChange={(e) => setHours(d, `${from}-${e.target.value}`)}
                        />
                      </>
                    )}
                    <Toggle checked={open} onChange={(v) => setHours(d, v ? "09:00-17:00" : "")} />
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

function QuickModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const saved = useOrg((s) => s.quick);
  const [list, setList] = useState<QuickReply[]>(
    saved.length ? saved : [{ shortcut: "", text: "" }],
  );
  const save = async () => {
    try {
      await useOrg.getState().saveQuick(list.filter((q) => q.shortcut.trim() || q.text.trim()));
      onClose();
    } catch (e) {
      fail(e);
    }
  };
  const set = (i: number, q: Partial<QuickReply>) =>
    setList(list.map((x, j) => (j === i ? { ...x, ...q } : x)));
  return (
    <Modal
      title={t("tools.quick")}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={() => setList([...list, { shortcut: "", text: "" }])}>
            <Icon name="plus" size={16} />
            {t("quick.add")}
          </button>
          <button className="btn btn-primary" onClick={save}>
            {t("common.save")}
          </button>
        </>
      }
    >
      <p className="muted">{t("quick.how")}</p>
      {list.map((q, i) => (
        <div className="quick-row" key={i}>
          <div className="quick-head">
            <span className="ltr">/</span>
            <input
              className="input ltr"
              value={q.shortcut}
              maxLength={32}
              placeholder="hours"
              onChange={(e) => set(i, { shortcut: e.target.value.replace(/\s/g, "") })}
            />
            <button
              className="icon-btn"
              onClick={() => setList(list.filter((_, j) => j !== i))}
              aria-label={t("common.delete")}
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
          <textarea
            className="input"
            rows={2}
            value={q.text}
            onChange={(e) => set(i, { text: e.target.value })}
          />
        </div>
      ))}
    </Modal>
  );
}

// ---------------------------------------------------------------------------- bots

interface BotView {
  id: number;
  name: string;
  username: string;
  avatar: string;
  about: string;
  webhook: string;
  commands: { command: string; description: string }[];
  token?: string;
}

function BotsModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [bots, setBots] = useState<BotView[]>([]);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [token, setTokenShown] = useState<{ id: number; token: string } | null>(null);
  const load = () => get<BotView[]>("/api/bots").then(setBots).catch(fail);
  useEffect(() => {
    load();
  }, []);
  const create = async () => {
    try {
      const b = await post<BotView>("/api/bots", { name, username });
      setTokenShown({ id: b.id, token: b.token! });
      setName("");
      setUsername("");
      load();
    } catch (e) {
      fail(e);
    }
  };
  const apiBase = `${location.origin}/bot`;
  return (
    <Modal title={t("tools.bots")} onClose={onClose} wide>
      <p className="muted">{t("bots.how")}</p>
      <div className="bot-new">
        <input
          className="input"
          placeholder={t("bots.name")}
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
        />
        <input
          className="input ltr"
          placeholder="my_helper_bot"
          value={username}
          maxLength={32}
          onChange={(e) => setUsername(e.target.value.replace(/[^a-zA-Z0-9_]/g, ""))}
        />
        <button
          className="btn btn-primary"
          disabled={!name.trim() || !/bot$/i.test(username)}
          onClick={create}
        >
          {t("common.create")}
        </button>
      </div>
      {token && (
        <div className="bot-token">
          <b>{t("bots.token")}</b>
          <code className="ltr">{token.token}</code>
          <p className="muted ltr" style={{ textAlign: "start" }}>
            {apiBase}
            {"<token>/getMe"}
          </p>
          <button
            className="btn btn-sm"
            onClick={() => {
              navigator.clipboard?.writeText(token.token);
              useApp.getState().toast(t("common.copied"));
            }}
          >
            <Icon name="copy" size={15} />
            {t("common.copy")}
          </button>
        </div>
      )}
      <div className="card-group">
        {bots.map((b) => (
          <div className="item" key={b.id}>
            <Avatar id={b.id} name={b.name} media={b.avatar} size={36} />
            <div className="grow">
              <div>{b.name}</div>
              <div className="muted ltr" style={{ textAlign: "start" }}>
                @{b.username}
                {b.webhook ? " · webhook" : ""}
              </div>
            </div>
            <button className="btn btn-sm" onClick={() => useApp.getState().openDirect(b.id)}>
              {t("bots.open")}
            </button>
            <button
              className="btn btn-sm"
              onClick={() =>
                confirm(t("bots.newTokenAsk")) &&
                patch<BotView>(`/api/bots/${b.id}`, { newToken: true })
                  .then((x) => setTokenShown({ id: b.id, token: x.token! }))
                  .catch(fail)
              }
            >
              {t("bots.newToken")}
            </button>
            <button
              className="icon-btn"
              aria-label={t("common.delete")}
              onClick={() =>
                confirm(t("bots.deleteAsk")) && del(`/api/bots/${b.id}`).then(load).catch(fail)
              }
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- import

function ImportModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const chats = useApp((s) => s.chats);
  const targets = sortedChats(chats).filter(
    (c) => c.type !== "direct" && (c.role === "owner" || c.role === "admin"),
  );
  const [target, setTarget] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const start = () => {
    if (!file) return;
    const form = new FormData();
    form.append("chatId", String(target));
    form.append("file", file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/import/telegram");
    xhr.setRequestHeader("Authorization", `Bearer ${getToken()}`);
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(e.loaded / e.total);
    xhr.onload = () => {
      setProgress(null);
      let r: { chatId?: number; messages?: number; message?: string } = {};
      try {
        r = JSON.parse(xhr.responseText);
      } catch {
        /* an error page */
      }
      if (xhr.status >= 200 && xhr.status < 300 && r.chatId) {
        useApp.getState().toast(t("import.done").replace("{n}", String(r.messages || 0)));
        useApp
          .getState()
          .loadChats()
          .then(() => useApp.getState().openChat(r.chatId!));
        onClose();
      } else useApp.getState().toast(r.message || t("import.failed"), "error");
    };
    xhr.onerror = () => {
      setProgress(null);
      useApp.getState().toast(t("import.failed"), "error");
    };
    xhr.send(form);
  };
  return (
    <Modal
      title={t("tools.import")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" disabled={!file || progress !== null} onClick={start}>
          {progress !== null ? `${Math.round(progress * 100)}%` : t("import.start")}
        </button>
      }
    >
      <ol className="import-steps">
        <li>{t("import.step1")}</li>
        <li>{t("import.step2")}</li>
        <li>{t("import.step3")}</li>
      </ol>
      <label className="btn" style={{ width: "100%" }}>
        <Icon name="attach" size={16} />
        {file ? file.name : t("import.pick")}
        <input
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(e) => setFile(e.target.files?.[0] || null)}
        />
      </label>
      <div className="field">
        <label>{t("import.into")}</label>
        <select
          className="select"
          value={target}
          onChange={(e) => setTarget(Number(e.target.value))}
        >
          <option value={0}>{t("import.newGroup")}</option>
          {targets.map((c) => (
            <option key={c.id} value={c.id}>
              {chatTitle(c, lang)}
            </option>
          ))}
        </select>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- accounts

function AccountsModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const me = useApp((s) => s.me);
  const [list, setList] = useState(() => savedAccounts().filter((a) => a.id !== me?.id));
  return (
    <Modal
      title={t("tools.accounts")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary"
          onClick={() => list.length < 4 && addAccount()}
          disabled={list.length >= 4}
        >
          <Icon name="plus" size={16} />
          {t("accounts.add")}
        </button>
      }
    >
      <div className="card-group">
        {me && (
          <div className="item">
            <Avatar id={me.id} name={me.displayName} media={me.avatar} size={36} />
            <div className="grow">
              <div>{me.displayName}</div>
              <div className="muted ltr" style={{ textAlign: "start" }}>
                @{me.username}
              </div>
            </div>
            <Icon name="check" size={18} />
          </div>
        )}
        {list.map((a) => (
          <div className="item" key={a.id}>
            <button className="grow acct" onClick={() => switchAccount(a)}>
              <Avatar id={a.id} name={a.displayName} media={a.avatar} size={36} />
              <span>
                <span>{a.displayName}</span>
                <span className="muted ltr">@{a.username}</span>
              </span>
            </button>
            <button
              className="icon-btn"
              aria-label={t("accounts.forget")}
              onClick={() => {
                forgetAccount(a.id);
                setList(list.filter((x) => x.id !== a.id));
              }}
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        ))}
      </div>
      <p className="muted">{t("accounts.how")}</p>
    </Modal>
  );
}
