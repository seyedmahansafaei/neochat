import { useEffect, useState } from "react";
import { ToolsSettings } from "./Tools";
import { del, get, patch, post, upload } from "../api";
import { clearAllCaches } from "../cache";
import { Icon } from "../components/Icon";
import { AppLockSettings } from "./AppLockSettings";
import { DataStorage } from "./DataStorage";
import { ChatAppearance } from "./ChatAppearance";
import { useMobile } from "./hooks";
import { goBack, useLayer } from "./nav";
import { MyStorage } from "./MyStorage";
import { confirmAction } from "../components/sheet";
import { Avatar, Modal, Toggle } from "../components/ui";
import { pickAvatar } from "./AvatarCropper";
import { listStamp, num } from "../format";
import { errorText, useT } from "../i18n";
import { androidApp } from "../androidapp";
import { disablePush, enablePush, getPref, setPref } from "../notify";
import { isStandalone, usePwa } from "../pwa";
import { useApp } from "../store";
import { type Quality, quality, setQuality } from "../quality";
import type { User } from "../types";
import { LargeTitleScreen } from "./Panes";
import { ArchiveModal, CloseFriendsModal } from "./StoryExtras";
import { PackEditor } from "./Expression";
import { PhotoViewer } from "./PhotoViewer";
import { PrivacySettings, SecuritySettings } from "./Security";

interface Session {
  id: number;
  userAgent: string;
  ip: string;
  createdAt: number;
  lastUsed: number;
  current: boolean;
}

const deviceName = (ua: string) => {
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  const br = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  return [br, os].filter(Boolean).join(" · ");
};

export function SettingsPane() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const theme = useApp((s) => s.theme);
  const me = useApp((s) => s.me)!;
  const config = useApp((s) => s.config);
  const pwa = usePwa();
  const [profile, setProfile] = useState({
    displayName: me.displayName,
    username: me.username,
    bio: me.bio,
  });
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [pwOpen, setPwOpen] = useState(false);
  const [myPhoto, setMyPhoto] = useState(false);
  const [lookOpen, setLookOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState(false);
  const isMobile = useMobile();
  const [notify, setNotify] = useState(
    getPref("notify") &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted",
  );
  const [sound, setSound] = useState(getPref("sound"));

  const loadSessions = () =>
    get<Session[]>("/api/me/sessions")
      .then(setSessions)
      .catch(() => {});
  useEffect(() => {
    loadSessions();
  }, []);

  const save = async (body: Partial<User> & Record<string, unknown>) => {
    setError("");
    try {
      const u = await patch<User>("/api/me", body);
      useApp.getState().setMe(u);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError(errorText(lang, e));
    }
  };

  const changePhoto = async () => {
    const f = await pickAvatar();
    if (!f) return;
    try {
      const m = await upload(f, { kind: "avatar" });
      save({ avatar: m.id });
    } catch (e) {
      setError(errorText(lang, e));
    }
  };

  const enableNotify = async (v: boolean) => {
    if (v && "Notification" in window && Notification.permission !== "granted") {
      const p = await Notification.requestPermission();
      if (p !== "granted") return;
    }
    setPref("notify", v);
    setNotify(v);
    if (v) enablePush();
    else disablePush();
  };

  const dirty =
    profile.displayName !== me.displayName ||
    profile.username !== me.username ||
    profile.bio !== me.bio;

  type Sub = "privacy" | "devices" | "notify" | "look" | "data" | "tools";
  const [sub, setSub] = useState<Sub | null>(null);
  // A settings page is one layer: back (button, swipe, Android key) returns to the list.
  useLayer(isMobile && !!sub, () => setSub(null));

  const profileForm = (
    <>
      <div className="section-label">{t("settings.profile")}</div>
      <div className="card-group form-group">
        <div className="field">
          <label>{t("auth.displayName")}</label>
          <input
            className="input"
            value={profile.displayName}
            onChange={(e) => setProfile({ ...profile, displayName: e.target.value })}
            maxLength={64}
          />
        </div>
        <div className="field">
          <label>{t("auth.username")}</label>
          <div className="input-prefix">
            <span>@</span>
            <input
              className="input ltr"
              dir="ltr"
              value={profile.username}
              onChange={(e) =>
                setProfile({
                  ...profile,
                  username: e.target.value.replace(/[^a-zA-Z0-9_]/g, ""),
                })
              }
              maxLength={32}
              autoCapitalize="none"
            />
          </div>
          <span className="hint">{t("auth.usernameHint")}</span>
        </div>
        <div className="field">
          <label>{t("settings.bio")}</label>
          <textarea
            className="textarea"
            value={profile.bio}
            onChange={(e) => setProfile({ ...profile, bio: e.target.value })}
            maxLength={300}
            rows={2}
          />
        </div>
        {(dirty || saved) && (
          <div style={{ display: "flex", justifyContent: "flex-end", paddingBottom: 14 }}>
            <button
              className="btn btn-primary btn-sm"
              disabled={!dirty}
              onClick={() => save(profile)}
            >
              {saved ? <Icon name="check" size={16} /> : null}
              {saved ? t("common.saved") : t("common.save")}
            </button>
          </div>
        )}
      </div>
    </>
  );

  // Each part is a page of its own on phones and a section of one long page on desktop.
  const privacy = (label: boolean) => (
    <>
      {label && <div className="section-label">{t("settings.privacy")}</div>}
      <div className="card-group">
        <button className="item" onClick={() => setPwOpen(true)}>
          <span className="item-icon" style={{ background: "#ff9f0a" }}>
            <Icon name="lock" size={18} />
          </span>
          <div className="grow">{t("settings.password")}</div>
          <Icon name="forward" size={18} className="flip-rtl chev" />
        </button>
      </div>
      <PrivacySettings />
      <SecuritySettings />
      <AppLockSettings />
      <StorySettings />
      <BlockedUsers />
    </>
  );

  const themeName = t(
    theme === "dark"
      ? "settings.themeDark"
      : theme === "light"
        ? "settings.themeLight"
        : "settings.themeAuto",
  );
  const look = (label: boolean) => (
    <>
      {label && <div className="section-label">{t("settings.appearance")}</div>}
      <div className="card-group">
        <button className="item" onClick={() => setLookOpen(true)}>
          <span className="item-icon" style={{ background: "#17a9c2" }}>
            <Icon name="palette" size={18} />
          </span>
          <div className="grow">{t("look.title")}</div>
          <Icon name="forward" size={18} className="flip-rtl chev" />
        </button>
        <div className="item">
          <span className="item-icon" style={{ background: "#0a84ff" }}>
            <Icon name="globe" size={18} />
          </span>
          <div className="grow">{t("settings.language")}</div>
          <div className="segmented" style={{ width: 170 }}>
            <button aria-pressed={lang === "fa"} onClick={() => useApp.getState().setLang("fa")}>
              فارسی
            </button>
            <button aria-pressed={lang === "en"} onClick={() => useApp.getState().setLang("en")}>
              English
            </button>
          </div>
        </div>
        <div className="item" style={{ flexWrap: "wrap" }}>
          <span className="item-icon" style={{ background: "#636366" }}>
            <Icon name="moon" size={18} />
          </span>
          <div className="grow">{t("settings.theme")}</div>
          <div className="segmented" style={{ width: 230 }}>
            {(["dark", "light", "auto"] as const).map((th) => (
              <button
                key={th}
                aria-pressed={theme === th}
                onClick={() => useApp.getState().setTheme(th)}
              >
                {t(
                  th === "dark"
                    ? "settings.themeDark"
                    : th === "light"
                      ? "settings.themeLight"
                      : "settings.themeAuto",
                )}
              </button>
            ))}
          </div>
        </div>
      </div>
    </>
  );

  const notifications = (label: boolean) => (
    <>
      {label && <div className="section-label">{t("settings.notifications")}</div>}
      <div className="card-group">
        <div className="item">
          <span className="item-icon" style={{ background: "#ff375f" }}>
            <Icon name="bell" size={18} />
          </span>
          <div className="grow">{t("settings.enableNotifications")}</div>
          <Toggle checked={notify} onChange={enableNotify} />
        </div>
        <div className="item">
          <span className="item-icon" style={{ background: "#30d158" }}>
            <Icon name="speaker" size={18} />
          </span>
          <div className="grow">{t("settings.sound")}</div>
          <Toggle
            checked={sound}
            onChange={(v) => {
              setPref("sound", v);
              setSound(v);
            }}
          />
        </div>
      </div>
      {label && <div className="section-label">{t("settings.callAudio")}</div>}
      <CallAudio />
    </>
  );

  const devices = (label: boolean) => (
    <>
      {label && <div className="section-label">{t("settings.sessions")}</div>}
      <div className="card-group">
        {sessions.map((s) => (
          <div key={s.id} className="item">
            <span className="item-icon" style={{ background: s.current ? "#30d158" : "#48484a" }}>
              <Icon name="server" size={18} />
            </span>
            <div className="grow">
              <div>
                {deviceName(s.userAgent)}{" "}
                {s.current && <span className="chip success">{t("settings.thisDevice")}</span>}
              </div>
              <div className="muted">
                <span className="ltr">{s.ip}</span> · {listStamp(s.lastUsed, lang)}
              </div>
            </div>
            {!s.current && (
              <button
                className="btn btn-sm"
                onClick={() => del(`/api/me/sessions/${s.id}`).then(loadSessions)}
              >
                {t("settings.terminate")}
              </button>
            )}
          </div>
        ))}
        {sessions.length > 1 && (
          <button
            className="item"
            style={{ color: "var(--danger)" }}
            onClick={() => del("/api/me/sessions/others").then(loadSessions)}
          >
            <Icon name="x" size={18} />
            {t("settings.terminateOthers")}
          </button>
        )}
      </div>
    </>
  );

  const installRow = androidApp ? (
    <button className="item" onClick={() => androidApp?.changeServer()}>
      <span className="item-icon" style={{ background: "#0a84ff" }}>
        <Icon name="globe" size={18} />
      </span>
      <div className="grow">
        <div>{t("settings.changeServer")}</div>
      </div>
    </button>
  ) : isStandalone() ? null : (
    <button className="item" onClick={() => (pwa.deferred ? pwa.install() : pwa.openGuide())}>
      <span className="item-icon" style={{ background: "#0a84ff" }}>
        <Icon name="download" size={18} />
      </span>
      <div className="grow">
        <div>{t("settings.install")}</div>
      </div>
    </button>
  );

  const data = (label: boolean) => (
    <>
      <MyStorage />
      <DataStorage />
      {label && <div className="section-label">{t("settings.storage")}</div>}
      <div className="card-group">
        <div className="item">
          <span className="item-icon" style={{ background: "#64d2ff" }}>
            <Icon name="database" size={18} />
          </span>
          <div className="grow muted">
            {t("settings.cacheInfo", { n: num(config?.clientCacheMessages ?? 200, lang) })}
          </div>
        </div>
        <button
          className="item"
          onClick={async () => {
            await clearAllCaches();
            useApp.getState().toast(t("settings.cacheCleared"));
          }}
        >
          <span className="item-icon" style={{ background: "#8e8e93" }}>
            <Icon name="trash" size={18} />
          </span>
          <div className="grow">{t("settings.clearCache")}</div>
        </button>
        {!isMobile && installRow}
      </div>
    </>
  );

  const adminRow = me.isAdmin && (
    <a className="item" href="/admin" style={{ color: "var(--text)" }}>
      <span className="item-icon" style={{ background: "var(--accent)" }}>
        <Icon name="dashboard" size={18} />
      </span>
      <div className="grow">{t("nav.admin")}</div>
      <Icon name="forward" size={18} className="flip-rtl chev" />
    </a>
  );
  const logoutRow = (
    <button
      className="item logout-item"
      onClick={() =>
        confirmAction({
          title: t("sheet.logoutTitle"),
          message: t("sheet.logoutBody"),
          label: t("settings.logout"),
          run: () => useApp.getState().logout(),
        })
      }
    >
      <Icon name="logout" size={18} />
      {t("settings.logout")}
    </button>
  );
  const footer = (
    <p className="settings-foot">
      {config?.appName} · {t("settings.version", { v: config?.version || "" })}
      <br />
      {t("common.copyright")} · {t("common.poweredBy")}
    </p>
  );

  /** A row of the phone's settings list that opens a page. */
  const navRow = (
    icon: string,
    color: string,
    label: string,
    onClick: () => void,
    value?: string,
    filled?: boolean,
  ) => (
    <button className="item" onClick={onClick}>
      <span className="pf-ic" style={{ background: color }}>
        <Icon name={icon} size={17} filled={filled} />
      </span>
      <div className="grow">{label}</div>
      {value && <span className="item-value">{value}</span>}
      <Icon name="forward" size={16} className="flip-rtl chev" />
    </button>
  );

  const subPages: Record<Sub, { title: string; body: React.ReactNode }> = {
    privacy: { title: t("settings.privacy"), body: privacy(false) },
    devices: { title: t("settings.devices"), body: devices(false) },
    notify: { title: t("settings.notifySounds"), body: notifications(false) },
    look: { title: t("settings.appearance"), body: look(false) },
    data: { title: t("settings.storage"), body: data(false) },
    tools: { title: t("tools.title"), body: <ToolsSettings label={false} /> },
  };

  return (
    <div className="settings-pane">
      <LargeTitleScreen title={t("settings.title")} grouped bare={isMobile}>
        <div className="settings-inner">
          {isMobile ? (
            <div className="pf-me">
              <div className="pf-me-top">
                <button
                  className={`pf-edit${editingProfile ? " on" : ""}`}
                  onClick={() => setEditingProfile((v) => !v)}
                >
                  {editingProfile ? t("profile.done") : t("common.edit")}
                </button>
              </div>
              <div className="avatar-edit">
                <button
                  className="hero-photo"
                  disabled={!me.avatar}
                  onClick={() => setMyPhoto(true)}
                  aria-label={t("profile.photo")}
                >
                  <Avatar id={me.id} name={me.displayName} media={me.avatar} size={140} />
                </button>
                <button
                  className="icon-btn accent"
                  onClick={changePhoto}
                  aria-label={t("settings.changePhoto")}
                >
                  <Icon name="camera" size={16} />
                </button>
              </div>
              <h2>{me.displayName}</h2>
              <div className="pf-me-sub">
                <span className="ltr">@{me.username}</span>
                {me.bio && <span className="pf-me-bio">{me.bio}</span>}
              </div>
            </div>
          ) : (
            <div className="me-card">
              <div className="avatar-edit">
                <button
                  className="hero-photo"
                  disabled={!me.avatar}
                  onClick={() => setMyPhoto(true)}
                  aria-label={t("profile.photo")}
                >
                  <Avatar id={me.id} name={me.displayName} media={me.avatar} size={120} />
                </button>
                <button
                  className="icon-btn accent"
                  onClick={changePhoto}
                  aria-label={t("settings.changePhoto")}
                >
                  <Icon name="camera" size={16} />
                </button>
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 24, fontWeight: 700 }}>{me.displayName}</div>
                <div className="ltr" style={{ color: "var(--text-2)" }}>
                  @{me.username}
                </div>
              </div>
            </div>
          )}
          {myPhoto && me.avatar && (
            <PhotoViewer
              media={me.avatar}
              title={me.displayName}
              onClose={() => setMyPhoto(false)}
            />
          )}

          {error && <div className="form-error">{error}</div>}
          {(!isMobile || editingProfile) && profileForm}

          {isMobile ? (
            <>
              <div className="card-group pf-links">
                {navRow(
                  "bookmark",
                  "#3478f6",
                  t("list.saved"),
                  () => useApp.getState().openDirect(me.id),
                  undefined,
                  true,
                )}
                {navRow(
                  "phone",
                  "#2fb85a",
                  t("call.history"),
                  () => useApp.setState({ section: "calls" }),
                  undefined,
                  true,
                )}
              </div>
              <div className="card-group pf-links">
                {navRow(
                  "bell",
                  "#ff375f",
                  t("settings.notifySounds"),
                  () => setSub("notify"),
                  notify ? t("common.on") : t("common.off"),
                )}
                {navRow("lock", "#5e5ce6", t("settings.privacy"), () => setSub("privacy"))}
                {navRow(
                  "server",
                  "#f2a33a",
                  t("settings.devices"),
                  () => setSub("devices"),
                  sessions.length ? num(sessions.length, lang) : undefined,
                )}
                {navRow(
                  "palette",
                  "#17a9c2",
                  t("settings.appearance"),
                  () => setSub("look"),
                  themeName,
                )}
                {navRow("database", "#9b6bf2", t("settings.storage"), () => setSub("data"))}
                {navRow("folder", "#0a84ff", t("tools.title"), () => setSub("tools"))}
              </div>
              {(installRow || adminRow) && (
                <div className="card-group pf-links">
                  {installRow}
                  {adminRow}
                </div>
              )}
              <div className="card-group pf-links">{logoutRow}</div>
            </>
          ) : (
            <>
              {privacy(true)}
              {look(true)}
              {notifications(true)}
              {devices(true)}
              {data(true)}
              <ToolsSettings label />
              <div className="card-group">
                {adminRow}
                {logoutRow}
              </div>
            </>
          )}
          {footer}
        </div>
        {pwOpen && <PasswordModal onClose={() => setPwOpen(false)} />}
        {lookOpen && <ChatAppearance onClose={() => setLookOpen(false)} />}
      </LargeTitleScreen>
      {isMobile && sub && (
        <div className="set-sub" key={sub}>
          <header className="set-sub-head">
            <button className="m-back" onClick={goBack} aria-label={t("common.back")}>
              <Icon name="back" size={21} className="flip-rtl" stroke={1.8} />
            </button>
            <h2>{subPages[sub].title}</h2>
            <span className="set-sub-side" />
          </header>
          <div className="set-sub-scroll">{subPages[sub].body}</div>
        </div>
      )}
    </div>
  );
}

function PasswordModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const min = useApp((s) => s.config?.minPasswordLen ?? 8);
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [next2, setNext2] = useState("");
  const [error, setError] = useState("");
  const submit = async () => {
    if (next !== next2) return setError(t("auth.passwordMismatch"));
    try {
      await post("/api/me/password", { current: cur, new: next });
      useApp.getState().toast(t("settings.passwordChanged"));
      onClose();
    } catch (e) {
      setError(errorText(lang, e));
    }
  };
  return (
    <Modal
      title={t("settings.password")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={submit} disabled={!cur || next.length < min}>
          {t("common.save")}
        </button>
      }
    >
      {error && <div className="form-error">{error}</div>}
      <div className="field">
        <label>{t("settings.currentPassword")}</label>
        <input
          className="input ltr"
          dir="ltr"
          type="password"
          value={cur}
          onChange={(e) => setCur(e.target.value)}
          autoComplete="current-password"
        />
      </div>
      <div className="field">
        <label>{t("settings.newPassword")}</label>
        <input
          className="input ltr"
          dir="ltr"
          type="password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          autoComplete="new-password"
        />
        <span className="hint">{t("auth.passwordHint", { n: min })}</span>
      </div>
      <div className="field">
        <label>{t("auth.passwordRepeat")}</label>
        <input
          className="input ltr"
          dir="ltr"
          type="password"
          value={next2}
          onChange={(e) => setNext2(e.target.value)}
          autoComplete="new-password"
        />
      </div>
    </Modal>
  );
}

/** Settings → Privacy: the people I blocked, each with "Unblock". */
/** Stories (close friends, the archive and highlights) and my sticker packs. */
function StorySettings() {
  const t = useT();
  const [open, setOpen] = useState<"" | "friends" | "archive" | "packs">("");
  return (
    <>
      <div className="section-label">{t("story.section")}</div>
      <div className="card-group">
        <button className="item" onClick={() => setOpen("friends")}>
          <span className="item-icon" style={{ background: "#34c759" }}>
            <Icon name="heart" size={18} />
          </span>
          <div className="grow">{t("story.closeFriends")}</div>
          <Icon name="forward" size={18} className="flip-rtl chev" />
        </button>
        <button className="item" onClick={() => setOpen("archive")}>
          <span className="item-icon" style={{ background: "#ff9f0a" }}>
            <Icon name="archive" size={18} />
          </span>
          <div className="grow">{t("story.archive")}</div>
          <Icon name="forward" size={18} className="flip-rtl chev" />
        </button>
        <button className="item" onClick={() => setOpen("packs")}>
          <span className="item-icon" style={{ background: "#bf5af2" }}>
            <Icon name="smile" size={18} />
          </span>
          <div className="grow">{t("st.myPacks")}</div>
          <Icon name="forward" size={18} className="flip-rtl chev" />
        </button>
      </div>
      {open === "friends" && <CloseFriendsModal onClose={() => setOpen("")} />}
      {open === "archive" && <ArchiveModal onClose={() => setOpen("")} />}
      {open === "packs" && <PackEditor onClose={() => setOpen("")} />}
    </>
  );
}

function BlockedUsers() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [list, setList] = useState<User[] | null>(null);
  useEffect(() => {
    get<User[]>("/api/me/blocked")
      .then(setList)
      .catch(() => setList([]));
  }, []);
  return (
    <>
      <div className="section-label">{t("block.list")}</div>
      <div className="card-group">
        {list === null && (
          <div className="item">
            <span className="spinner" />
          </div>
        )}
        {list?.length === 0 && (
          <div className="item">
            <div className="grow muted">{t("block.none")}</div>
          </div>
        )}
        {list?.map((u) => (
          <div className="item" key={u.id}>
            <Avatar id={u.id} name={u.displayName} media={u.avatar} size={34} />
            <div className="grow">
              {u.displayName}
              <div className="muted ltr" style={{ textAlign: "start" }}>
                @{u.username}
              </div>
            </div>
            <button
              className="btn btn-sm"
              onClick={() =>
                del(`/api/users/${u.id}/block`)
                  .then(() => {
                    setList((l) => (l || []).filter((x) => x.id !== u.id));
                    useApp.getState().applyUser({ ...u, blocked: false });
                  })
                  .catch((e) => useApp.getState().toast(errorText(lang, e), "error"))
              }
            >
              {t("block.unblock")}
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

/** Noise suppression and automatic volume for calls (used from the next call on). */
function CallAudio() {
  const t = useT();
  const read = (k: string) => {
    try {
      return localStorage.getItem(k) !== "0";
    } catch {
      return true;
    }
  };
  const [ns, setNs] = useState(() => read("call.ns"));
  const [agc, setAgc] = useState(() => read("call.agc"));
  const write = (k: string, v: boolean) => {
    try {
      localStorage.setItem(k, v ? "1" : "0");
    } catch {
      /* this device only */
    }
  };
  const [q, setQ] = useState<Quality>(quality);
  return (
    <div className="card-group">
      <div className="item">
        <span className="item-icon" style={{ background: "#7c5cff" }}>
          <Icon name="video" size={18} />
        </span>
        <div className="grow">
          {t("settings.callQuality")}
          <small className="hint" style={{ display: "block", margin: 0 }}>
            {t(`settings.callQuality.${q}`)}
          </small>
        </div>
        <select
          className="input"
          style={{ width: "auto" }}
          aria-label={t("settings.callQuality")}
          value={q}
          onChange={(e) => {
            const v = e.target.value as Quality;
            setQuality(v);
            setQ(v);
          }}
        >
          {(["auto", "max", "saver"] as const).map((v) => (
            <option value={v} key={v}>
              {t(`call.quality.${v}`)}
            </option>
          ))}
        </select>
      </div>
      <div className="item">
        <span className="item-icon" style={{ background: "#0a84ff" }}>
          <Icon name="mic" size={18} />
        </span>
        <div className="grow">{t("settings.noiseSuppression")}</div>
        <Toggle
          checked={ns}
          onChange={(v) => {
            write("call.ns", v);
            setNs(v);
          }}
        />
      </div>
      <div className="item">
        <span className="item-icon" style={{ background: "#ff9f0a" }}>
          <Icon name="speaker" size={18} />
        </span>
        <div className="grow">{t("settings.autoGain")}</div>
        <Toggle
          checked={agc}
          onChange={(v) => {
            write("call.agc", v);
            setAgc(v);
          }}
        />
      </div>
    </div>
  );
}
