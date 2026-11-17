import { useCallback, useEffect, useState } from "react";
import { del, get, patch, post } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal, VerifiedBadge } from "../components/ui";
import { fileSize, listStamp, num, presenceText } from "../format";
import { errorText } from "../i18n";
import { useApp } from "../store";
import type { User } from "../types";
import { useL } from "./l10n";

interface UserInfo {
  user: User;
  messages: number;
  direct: number;
  groups: number;
  channels: number;
  owned: number;
  usedBytes: number;
  files: number;
  quotaMB: number;
  twoFactor: boolean;
  passkeys: number;
  reports: number;
  stories: number;
  calls: number;
  sessions: { id: number; userAgent: string; ip: string; createdAt: number; lastUsed: number }[];
  activity: number[];
}

/** A short device name from a browser's user agent ("Safari on iPhone"). */
function deviceName(ua: string) {
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  const br = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "";
  return [br, os].filter(Boolean).join(" · ") || ua.slice(0, 40) || "—";
}

function Spark({ values }: { values: number[] }) {
  const max = Math.max(1, ...values);
  return (
    <div className="spark" dir="ltr">
      {values.map((v, i) => (
        <i
          key={i}
          style={{ height: `${Math.max(4, (v / max) * 100)}%` }}
          className={v ? "on" : ""}
          title={String(v)}
        />
      ))}
    </div>
  );
}

/** One account for admins: numbers, devices and security, with the actions an admin needs. */
export function UserDetail({
  id,
  onClose,
  onChanged,
}: {
  id: number;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const [d, setD] = useState<UserInfo | null>(null);
  const load = useCallback(
    () =>
      get<UserInfo>(`/api/admin/users/${id}`)
        .then(setD)
        .catch(() => {}),
    [id],
  );
  useEffect(() => {
    load();
  }, [load]);
  const n = (v: number) => num(v, lang);
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      if (done) useApp.getState().toast(done);
      load();
      onChanged?.();
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    }
  };
  const action = (a: string, ask: string, done: string) =>
    confirm(ask) && run(() => post(`/api/admin/users/${id}/action`, { action: a }), done);
  const u = d?.user;
  return (
    <Modal title={L("حساب کاربر", "Account")} onClose={onClose} wide>
      {!d || !u ? (
        <span className="spinner" />
      ) : (
        <div className="ud">
          <div className="ud-hero">
            <Avatar id={u.id} name={u.displayName} media={u.avatar} size={72} online={u.online} />
            <div className="grow">
              <h3>
                {u.displayName}
                {u.verified && <VerifiedBadge size={18} title={L("تأییدشده", "Verified")} />}{" "}
                {u.isAdmin && <span className="chip accent">{L("مدیر", "admin")}</span>}{" "}
                {u.banned && <span className="chip danger">{L("مسدود", "suspended")}</span>}
              </h3>
              <div className="ltr muted">@{u.username}</div>
              <div className="muted">
                {presenceText({ ...u, lastSeenHidden: false }, lang)} ·{" "}
                {L(
                  `عضو از ${listStamp(u.createdAt, lang)}`,
                  `joined ${listStamp(u.createdAt, lang)}`,
                )}
              </div>
            </div>
          </div>
          <div className="ud-stats">
            {[
              [L("پیام", "Messages"), n(d.messages)],
              [L("گفتگوی خصوصی", "Private chats"), n(d.direct)],
              [L("گروه", "Groups"), n(d.groups)],
              [L("کانال", "Channels"), n(d.channels)],
              [L("سازنده", "Owns"), n(d.owned)],
              [L("تماس", "Calls"), n(d.calls)],
              [L("استوری فعال", "Live stories"), n(d.stories)],
              [L("گزارش علیه او", "Reports about"), n(d.reports)],
            ].map(([k, v]) => (
              <div key={k}>
                <b>{v}</b>
                <span>{k}</span>
              </div>
            ))}
          </div>
          <div className="ud-sec">
            <h4>{L("پیام در ۱۴ روز", "Messages, 14 days")}</h4>
            <Spark values={d.activity} />
          </div>
          <div className="ud-sec">
            <h4>{L("فضا", "Storage")}</h4>
            <div className="kv-row">
              <span>{L(`${n(d.files)} فایل`, `${n(d.files)} files`)}</span>
              <b>
                {fileSize(d.usedBytes, lang)} /{" "}
                {d.quotaMB < 0
                  ? L("پیش‌فرض سرور", "server default")
                  : d.quotaMB === 0
                    ? "∞"
                    : fileSize(d.quotaMB * 1024 * 1024, lang)}
              </b>
            </div>
          </div>
          <div className="ud-sec">
            <h4>{L("امنیت", "Security")}</h4>
            <div className="kv-row">
              <span>{L("تأیید دو مرحله‌ای", "Two-step verification")}</span>
              {d.twoFactor ? (
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    action(
                      "reset2fa",
                      L(
                        "تأیید دو مرحله‌ای این حساب خاموش شود؟ (برای کسی که گوشی و کدهای بازیابی را گم کرده)",
                        "Turn off two-step verification for this account? (for someone who lost their phone and recovery codes)",
                      ),
                      L("خاموش شد", "Turned off"),
                    )
                  }
                >
                  {L("روشن · خاموش کن", "On · turn off")}
                </button>
              ) : (
                <b className="muted">{L("خاموش", "Off")}</b>
              )}
            </div>
            <div className="kv-row">
              <span>{L("کلید عبور", "Passkeys")}</span>
              {d.passkeys > 0 ? (
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    action(
                      "removePasskeys",
                      L("کلیدهای عبور حذف شوند؟", "Remove the passkeys?"),
                      L("حذف شد", "Removed"),
                    )
                  }
                >
                  {n(d.passkeys)} · {L("حذف", "remove")}
                </button>
              ) : (
                <b className="muted">{L("ندارد", "None")}</b>
              )}
            </div>
          </div>
          <div className="ud-sec">
            <div className="ud-sec-head">
              <h4>
                {L(`دستگاه‌ها (${n(d.sessions.length)})`, `Devices (${n(d.sessions.length)})`)}
              </h4>
              {d.sessions.length > 0 && (
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    action(
                      "signout",
                      L("از همه دستگاه‌ها خارج شود؟", "Sign out of every device?"),
                      L("از همه دستگاه‌ها خارج شد", "Signed out everywhere"),
                    )
                  }
                >
                  <Icon name="logout" size={15} />
                  {L("خروج از همه", "Sign out all")}
                </button>
              )}
            </div>
            {d.sessions.map((s) => (
              <div className="sess-row" key={s.id}>
                <Icon name="globe" size={16} />
                <span className="grow">
                  <b>{deviceName(s.userAgent)}</b>
                  <small className="ltr">{s.ip || "—"}</small>
                </span>
                <span className="muted">{listStamp(s.lastUsed, lang)}</span>
              </div>
            ))}
            {d.sessions.length === 0 && (
              <div className="ins-empty">
                {L("هیچ دستگاهی وارد نیست", "Not signed in anywhere")}
              </div>
            )}
          </div>
          {u.id !== meId && (
            <div className="ud-actions">
              <button
                className="btn"
                onClick={() => run(() => patch(`/api/admin/users/${id}`, { isAdmin: !u.isAdmin }))}
              >
                {u.isAdmin ? L("حذف مدیر", "Revoke admin") : L("مدیر کن", "Make admin")}
              </button>
              <button
                className="btn"
                onClick={() =>
                  run(() => patch(`/api/admin/users/${id}`, { verified: !u.verified }))
                }
              >
                {u.verified
                  ? L("حذف تیک آبی", "Remove blue tick")
                  : L("تیک آبی بده", "Give blue tick")}
              </button>
              <button
                className="btn"
                onClick={() => run(() => patch(`/api/admin/users/${id}`, { banned: !u.banned }))}
              >
                {u.banned ? L("رفع مسدودی", "Unsuspend") : L("مسدود کن", "Suspend")}
              </button>
              <button
                className="btn btn-danger"
                onClick={() =>
                  confirm(L(`حساب @${u.username} حذف شود؟`, `Delete @${u.username}?`)) &&
                  run(() => del(`/api/admin/users/${id}`)).then(onClose)
                }
              >
                <Icon name="trash" size={15} />
                {L("حذف حساب", "Delete account")}
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

interface RoomInfo {
  id: number;
  type: "group" | "channel";
  title: string;
  handle: string;
  avatar: string;
  description: string;
  ownerId: number;
  createdAt: number;
  lastMessageAt: number;
  protected: boolean;
  memberCount: number;
  messages: number;
  messages7d: number;
  mediaBytes: number;
  reports: number;
  members: {
    id: number;
    name: string;
    username: string;
    avatar: string;
    role: string;
    messages: number;
  }[];
}

/** One group or channel: its numbers and members (never its messages), hand it over or remove it. */
export function RoomDetail({
  id,
  onClose,
  onChanged,
}: {
  id: number;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [d, setD] = useState<RoomInfo | null>(null);
  const [user, setUser] = useState(0);
  const load = useCallback(
    () =>
      get<RoomInfo>(`/api/admin/rooms/${id}`)
        .then(setD)
        .catch(() => {}),
    [id],
  );
  useEffect(() => {
    load();
  }, [load]);
  const n = (v: number) => num(v, lang);
  const role = (r: string) =>
    r === "owner" ? L("مالک", "owner") : r === "admin" ? L("مدیر", "admin") : "";
  const makeOwner = async (uid: number, name: string) => {
    if (!confirm(L(`«${name}» مالک شود؟`, `Make ${name} the owner?`))) return;
    try {
      await patch(`/api/admin/rooms/${id}`, { ownerId: uid });
      useApp.getState().toast(L("مالک عوض شد", "Owner changed"));
      load();
      onChanged?.();
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    }
  };
  return (
    <Modal
      title={d?.type === "channel" ? L("کانال", "Channel") : L("گروه", "Group")}
      onClose={onClose}
      wide
    >
      {!d ? (
        <span className="spinner" />
      ) : (
        <div className="ud">
          <div className="ud-hero">
            <Avatar id={d.id} name={d.title} media={d.avatar} size={72} squircle />
            <div className="grow">
              <h3>
                {d.title}{" "}
                {d.protected && <span className="chip">{L("محافظت‌شده", "protected")}</span>}
              </h3>
              <div className="ltr muted">{d.handle ? "@" + d.handle : L("خصوصی", "private")}</div>
              <div className="muted">
                {L(
                  `ساخته ${listStamp(d.createdAt, lang)}`,
                  `created ${listStamp(d.createdAt, lang)}`,
                )}
                {d.lastMessageAt > 0 &&
                  L(
                    ` · آخرین پیام ${listStamp(d.lastMessageAt, lang)}`,
                    ` · last message ${listStamp(d.lastMessageAt, lang)}`,
                  )}
              </div>
            </div>
          </div>
          {d.description && <p className="ud-desc">{d.description}</p>}
          <div className="ud-stats">
            {[
              [L("عضو", "Members"), n(d.memberCount)],
              [L("پیام", "Messages"), n(d.messages)],
              [L("پیام هفته", "This week"), n(d.messages7d)],
              [L("رسانه", "Media"), fileSize(d.mediaBytes, lang)],
              [L("گزارش باز", "Open reports"), n(d.reports)],
            ].map(([k, v]) => (
              <div key={k}>
                <b>{v}</b>
                <span>{k}</span>
              </div>
            ))}
          </div>
          <div className="ud-sec">
            <h4>{L("اعضا", "Members")}</h4>
            {d.members.map((m) => (
              <div className="sess-row" key={m.id}>
                <button className="ud-person" onClick={() => setUser(m.id)}>
                  <Avatar id={m.id} name={m.name} media={m.avatar} size={32} />
                  <span className="grow">
                    <b>
                      {m.name} {role(m.role) && <span className="chip accent">{role(m.role)}</span>}
                    </b>
                    <small className="ltr">@{m.username}</small>
                  </span>
                </button>
                <span className="muted">{L(`${n(m.messages)} پیام`, `${n(m.messages)} msgs`)}</span>
                {m.role !== "owner" && (
                  <button className="btn btn-sm btn-ghost" onClick={() => makeOwner(m.id, m.name)}>
                    {L("مالک کن", "Make owner")}
                  </button>
                )}
              </div>
            ))}
            {d.memberCount > d.members.length && (
              <div className="ins-empty">
                {L(
                  `و ${n(d.memberCount - d.members.length)} نفر دیگر`,
                  `and ${n(d.memberCount - d.members.length)} more`,
                )}
              </div>
            )}
          </div>
          <div className="ud-actions">
            <button
              className="btn btn-danger"
              onClick={() =>
                confirm(L(`«${d.title}» برای همه حذف شود؟`, `Delete “${d.title}” for everyone?`)) &&
                del(`/api/admin/rooms/${id}`)
                  .then(() => {
                    onChanged?.();
                    onClose();
                  })
                  .catch((e) => useApp.getState().toast(errorText(lang, e), "error"))
              }
            >
              <Icon name="trash" size={15} />
              {L("حذف برای همه", "Delete for everyone")}
            </button>
          </div>
        </div>
      )}
      {user > 0 && <UserDetail id={user} onClose={() => setUser(0)} />}
    </Modal>
  );
}
