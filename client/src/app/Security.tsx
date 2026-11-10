import { useEffect, useState } from "react";
import { del, get, post, put } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal, Toggle } from "../components/ui";
import { dayLabel } from "../format";
import { errorText, useT, type TKey } from "../i18n";
import { qrSvgPath } from "../qr";
import { useApp } from "../store";
import type { AntiSpam, Chat, User } from "../types";
import { addPasskey, cancelled, passkeysSupported } from "../webauthn";
import { ContactPicker } from "./Extras20";

// 2.1 screens: privacy rules with exceptions, two-step verification, passkeys, how long
// sign-ins last, deleting the account, reporting, and a group's newcomer check.

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

type Rule = "everyone" | "contacts" | "nobody";
const KEYS = ["lastSeen", "photo", "calls", "groups", "forwards"] as const;
type Key = (typeof KEYS)[number];
interface PrivacyData {
  rules: Record<Key, Rule>;
  exceptions: Partial<Record<Key, { user: User; allow: boolean }[]>>;
}

const ICONS: Record<Key, [string, string]> = {
  lastSeen: ["clock", "#5e5ce6"],
  photo: ["image", "#ff9f0a"],
  calls: ["phone", "#34c759"],
  groups: ["group", "#0a84ff"],
  forwards: ["share", "#bf5af2"],
};

export function PrivacySettings() {
  const t = useT();
  const [data, setData] = useState<PrivacyData | null>(null);
  const [open, setOpen] = useState<Key | null>(null);
  useEffect(() => {
    get<PrivacyData>("/api/me/privacy")
      .then(setData)
      .catch(() => {});
  }, []);
  const save = (next: PrivacyData) => {
    setData(next);
    const exceptions: Record<string, { userId: number; allow: boolean }[]> = {};
    for (const k of KEYS)
      exceptions[k] = (next.exceptions[k] || []).map((x) => ({
        userId: x.user.id,
        allow: x.allow,
      }));
    put<PrivacyData>("/api/me/privacy", { rules: next.rules, exceptions })
      .then((d) => {
        setData(d);
        const me = useApp.getState().me;
        if (me) useApp.getState().setMe({ ...me, hideLastSeen: d.rules.lastSeen === "nobody" });
      })
      .catch(fail);
  };
  return (
    <>
      <div className="section-label">{t("pv.title")}</div>
      <div className="card-group">
        {KEYS.map((k) => {
          const n = (data?.exceptions[k] || []).length;
          return (
            <button className="item" key={k} onClick={() => setOpen(k)} disabled={!data}>
              <span className="item-icon" style={{ background: ICONS[k][1] }}>
                <Icon name={ICONS[k][0]} size={17} />
              </span>
              <div className="grow">{t(`pv.${k}` as TKey)}</div>
              <span className="item-value">
                {data ? t(`pv.${data.rules[k]}` as TKey) : ""}
                {n ? ` (+${n})` : ""}
              </span>
              <Icon name="forward" size={18} className="flip-rtl chev" />
            </button>
          );
        })}
      </div>
      {open && data && (
        <RuleSheet k={open} data={data} onSave={save} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

function RuleSheet({
  k,
  data,
  onSave,
  onClose,
}: {
  k: Key;
  data: PrivacyData;
  onSave: (d: PrivacyData) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [rule, setRule] = useState<Rule>(data.rules[k]);
  const [list, setList] = useState(data.exceptions[k] || []);
  const [picking, setPicking] = useState<null | boolean>(null);
  const allow = list.filter((x) => x.allow);
  const deny = list.filter((x) => !x.allow);
  const people = (items: typeof list, yes: boolean) => (
    <>
      <div className="section-label">{t(yes ? "pv.alwaysAllow" : "pv.neverAllow")}</div>
      <div className="card-group">
        {items.map((x) => (
          <div className="item" key={x.user.id}>
            <Avatar id={x.user.id} name={x.user.displayName} media={x.user.avatar} size={32} />
            <div className="grow">{x.user.displayName}</div>
            <button
              className="icon-btn"
              aria-label={t("common.remove")}
              onClick={() => setList(list.filter((y) => y.user.id !== x.user.id))}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
        ))}
        <button className="item" onClick={() => setPicking(yes)}>
          <Icon name="plus" size={17} />
          <div className="grow" style={{ color: "var(--accent-text)" }}>
            {t("pv.addPeople")}
          </div>
        </button>
      </div>
    </>
  );
  return (
    <Modal
      title={t(`pv.${k}` as TKey)}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          onClick={() => {
            onSave({
              rules: { ...data.rules, [k]: rule },
              exceptions: { ...data.exceptions, [k]: list },
            });
            onClose();
          }}
        >
          {t("common.save")}
        </button>
      }
    >
      <p className="muted ga-note" style={{ marginTop: 0 }}>
        {t(`pv.${k}Hint` as TKey)}
      </p>
      <div className="card-group">
        {(["everyone", "contacts", "nobody"] as Rule[]).map((r) => (
          <button
            className="item"
            key={r}
            role="radio"
            aria-checked={rule === r}
            onClick={() => setRule(r)}
          >
            <div className="grow">{t(`pv.${r}` as TKey)}</div>
            {rule === r && <Icon name="check" size={17} />}
          </button>
        ))}
      </div>
      <p className="muted ga-note">{t("pv.contactsMean")}</p>
      {rule !== "everyone" && people(allow, true)}
      {rule !== "nobody" && people(deny, false)}
      {picking !== null && (
        <ContactPicker
          title={t("pv.addPeople")}
          onClose={() => setPicking(null)}
          onPick={(u) =>
            setList([...list.filter((x) => x.user.id !== u.id), { user: u, allow: picking }])
          }
        />
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------- security

interface SecurityInfo {
  twoFactor: boolean;
  recoveryLeft: number;
  sessionDays: number;
  serverSessionDays: number;
  autoDeleteMonths: number;
  passkeys: number;
}
interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsed?: number;
}

export function SecuritySettings() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [info, setInfo] = useState<SecurityInfo | null>(null);
  const [keys, setKeys] = useState<Passkey[]>([]);
  const [sheet, setSheet] = useState<"" | "2fa" | "off" | "delete">("");
  const load = () => {
    get<SecurityInfo>("/api/me/security")
      .then(setInfo)
      .catch(() => {});
    get<Passkey[]>("/api/me/passkeys")
      .then(setKeys)
      .catch(() => {});
  };
  useEffect(load, []);
  const update = (body: Partial<SecurityInfo>) =>
    put<SecurityInfo>("/api/me/security", body).then(setInfo).catch(fail);
  return (
    <>
      <div className="section-label">{t("sec.title")}</div>
      <div className="card-group">
        <button
          className="item"
          onClick={() => setSheet(info?.twoFactor ? "off" : "2fa")}
          disabled={!info}
        >
          <span className="item-icon" style={{ background: "#34c759" }}>
            <Icon name="shield" size={17} />
          </span>
          <div className="grow">
            {t("sec.twoFactor")}
            <div className="muted">
              {info?.twoFactor
                ? t("sec.twoFactorOn", { n: info.recoveryLeft })
                : t("sec.twoFactorHint")}
            </div>
          </div>
          <span className="item-value">{info?.twoFactor ? t("common.on") : t("common.off")}</span>
        </button>
        {passkeysSupported() && (
          <button
            className="item"
            onClick={() =>
              addPasskey()
                .then(() => {
                  useApp.getState().toast(t("sec.passkeyAdded"));
                  load();
                })
                .catch((e) => !cancelled(e) && fail(e))
            }
          >
            <span className="item-icon" style={{ background: "#0a84ff" }}>
              <Icon name="lock" size={17} />
            </span>
            <div className="grow">
              {t("sec.addPasskey")}
              <div className="muted">{t("sec.passkeyHint")}</div>
            </div>
            <Icon name="plus" size={17} />
          </button>
        )}
        {keys.map((k) => (
          <div className="item" key={k.id}>
            <Icon name="lock" size={17} />
            <div className="grow">
              {k.name}
              <div className="muted">
                {t("sec.added", { d: dayLabel(k.createdAt, lang) })}
                {k.lastUsed ? ` · ${t("sec.used", { d: dayLabel(k.lastUsed, lang) })}` : ""}
              </div>
            </div>
            <button
              className="icon-btn"
              aria-label={t("common.delete")}
              onClick={() =>
                confirm(t("sec.removePasskey")) &&
                del(`/api/me/passkeys/${k.id}`).then(load).catch(fail)
              }
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
        ))}
        <div className="item">
          <span className="item-icon" style={{ background: "#8e8e93" }}>
            <Icon name="clock" size={17} />
          </span>
          <div className="grow">
            {t("sec.sessionDays")}
            <div className="muted">{t("sec.sessionHint")}</div>
          </div>
          <select
            className="select"
            value={info?.sessionDays || 0}
            onChange={(e) => update({ sessionDays: Number(e.target.value) })}
          >
            {[0, 7, 30, 90, 180].map((d) => (
              <option key={d} value={d}>
                {d
                  ? t("ga.days", { n: d })
                  : t("sec.serverDefault", { n: info?.serverSessionDays || 30 })}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="section-label">{t("sec.account")}</div>
      <div className="card-group">
        <div className="item">
          <div className="grow">
            {t("sec.autoDelete")}
            <div className="muted">{t("sec.autoDeleteHint")}</div>
          </div>
          <select
            className="select"
            value={info?.autoDeleteMonths || 0}
            onChange={(e) => update({ autoDeleteMonths: Number(e.target.value) })}
          >
            {[0, 1, 3, 6, 12].map((m) => (
              <option key={m} value={m}>
                {m ? t("sec.months", { n: m }) : t("ga.never")}
              </option>
            ))}
          </select>
        </div>
        <button
          className="item"
          style={{ color: "var(--danger)" }}
          onClick={() => setSheet("delete")}
        >
          <Icon name="trash" size={17} />
          <div className="grow">{t("sec.deleteAccount")}</div>
        </button>
      </div>
      {sheet === "2fa" && <TwoFactorSetup onClose={() => (setSheet(""), load())} />}
      {sheet === "off" && (
        <PasswordSheet
          title={t("sec.twoFactorOff")}
          note={t("sec.twoFactorOffHint")}
          action={t("sec.turnOff")}
          run={(password) => post("/api/me/2fa/disable", { password })}
          onDone={() => (setSheet(""), load())}
          onClose={() => setSheet("")}
        />
      )}
      {sheet === "delete" && (
        <PasswordSheet
          title={t("sec.deleteAccount")}
          note={t("sec.deleteHint")}
          action={t("sec.deleteForever")}
          danger
          run={(password) => post("/api/me/delete", { password })}
          onDone={() => useApp.getState().logout()}
          onClose={() => setSheet("")}
        />
      )}
    </>
  );
}

function PasswordSheet({
  title,
  note,
  action,
  danger,
  run,
  onDone,
  onClose,
}: {
  title: string;
  note: string;
  action: string;
  danger?: boolean;
  run: (password: string) => Promise<unknown>;
  onDone: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <button
          className={`btn btn-block ${danger ? "btn-danger" : "btn-primary"}`}
          disabled={!pw || busy}
          onClick={() => {
            setBusy(true);
            run(pw)
              .then(onDone)
              .catch((e) => (setBusy(false), fail(e)));
          }}
        >
          {action}
        </button>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        {note}
      </p>
      <input
        className="input"
        type="password"
        placeholder={t("auth.password")}
        value={pw}
        autoComplete="current-password"
        onChange={(e) => setPw(e.target.value)}
      />
    </Modal>
  );
}

function TwoFactorSetup({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  useEffect(() => {
    post<{ secret: string; uri: string }>("/api/me/2fa/setup")
      .then(setSetup)
      .catch((e) => (fail(e), onClose()));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const qr = setup ? qrSvgPath(setup.uri) : null;
  if (codes)
    return (
      <Modal
        title={t("sec.codesTitle")}
        onClose={onClose}
        footer={
          <button className="btn btn-primary btn-block" onClick={onClose}>
            {t("sec.savedCodes")}
          </button>
        }
      >
        <p className="muted" style={{ marginTop: 0 }}>
          {t("sec.codesHint")}
        </p>
        <div className="rc-grid ltr">
          {codes.map((c) => (
            <code key={c}>{c}</code>
          ))}
        </div>
        <button
          className="btn btn-sm"
          style={{ marginTop: 10 }}
          onClick={() => {
            navigator.clipboard?.writeText(codes.join("\n"));
            useApp.getState().toast(t("common.copied"));
          }}
        >
          <Icon name="copy" size={15} />
          {t("common.copy")}
        </button>
      </Modal>
    );
  return (
    <Modal
      title={t("sec.twoFactor")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          disabled={code.replace(/\D/g, "").length !== 6}
          onClick={() =>
            post<{ codes: string[] }>("/api/me/2fa/enable", { code: code.replace(/\D/g, "") })
              .then((r) => setCodes(r.codes))
              .catch(fail)
          }
        >
          {t("sec.turnOn")}
        </button>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        {t("sec.scan")}
      </p>
      {qr && setup && (
        <>
          <a className="tf-qr" href={setup.uri} aria-label={t("sec.openApp")}>
            <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} shapeRendering="crispEdges">
              <rect x={-2} y={-2} width={qr.size + 4} height={qr.size + 4} fill="#fff" />
              <path d={qr.d} fill="#000" />
            </svg>
          </a>
          <div
            className="tf-secret ltr"
            onClick={() => navigator.clipboard?.writeText(setup.secret)}
          >
            {setup.secret.match(/.{1,4}/g)!.join(" ")}
          </div>
        </>
      )}
      <input
        className="input ltr tf-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        placeholder="000 000"
        maxLength={7}
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
    </Modal>
  );
}

// ---------------------------------------------------------------------------- reports

const REASONS = ["spam", "abuse", "violence", "porn", "fake", "copyright", "other"];

export function ReportSheet({
  type,
  id,
  onClose,
}: {
  type: "message" | "user" | "chat";
  id: number;
  onClose: () => void;
}) {
  const t = useT();
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  return (
    <Modal
      title={t("rp.title")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-danger btn-block"
          disabled={!reason}
          onClick={() =>
            post("/api/reports", { type, id, reason, note })
              .then(() => {
                useApp.getState().toast(t("rp.sent"));
                onClose();
              })
              .catch(fail)
          }
        >
          {t("rp.send")}
        </button>
      }
    >
      <div className="card-group">
        {REASONS.map((r) => (
          <button
            className="item"
            key={r}
            role="radio"
            aria-checked={reason === r}
            onClick={() => setReason(r)}
          >
            <div className="grow">{t(`rp.${r}` as TKey)}</div>
            {reason === r && <Icon name="check" size={17} />}
          </button>
        ))}
      </div>
      <textarea
        className="input ga-text"
        rows={2}
        maxLength={500}
        placeholder={t("rp.note")}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        style={{ marginTop: 12 }}
      />
      <p className="muted ga-note">{t("rp.hint")}</p>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- anti-spam

/** A newcomer's check: tap the named picture. */
export function CaptchaSheet({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [q, setQ] = useState<{ en: string; fa: string; options: string[] } | null>(null);
  const load = () =>
    get<{ en: string; fa: string; options: string[] }>(`/api/chats/${chat.id}/captcha`)
      .then(setQ)
      .catch(fail);
  useEffect(() => {
    load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal title={t("as.checkTitle")} onClose={onClose}>
      <p style={{ marginTop: 0 }}>{q ? t("as.tap", { name: lang === "fa" ? q.fa : q.en }) : ""}</p>
      <div className="cap-grid">
        {q?.options.map((o) => (
          <button
            key={o}
            onClick={() =>
              post(`/api/chats/${chat.id}/captcha`, { answer: o })
                .then(() => {
                  useApp.getState().upsertChat({ ...chat, needCaptcha: false });
                  useApp.getState().toast(t("as.passed"));
                  onClose();
                })
                .catch((e) => {
                  fail(e);
                  load();
                })
            }
          >
            {o}
          </button>
        ))}
      </div>
    </Modal>
  );
}

/** A group's anti-spam options, inside its admin settings. */
export function AntiSpamFields({
  value,
  onChange,
}: {
  value: AntiSpam;
  onChange: (a: AntiSpam) => void;
}) {
  const t = useT();
  return (
    <>
      <div className="section-label">{t("as.title")}</div>
      <div className="card-group">
        <div className="item">
          <div className="grow">
            {t("as.captcha")}
            <div className="muted">{t("as.captchaHint")}</div>
          </div>
          <Toggle
            checked={!!value.captcha}
            onChange={(v) => onChange({ ...value, captcha: v })}
            label={t("as.captcha")}
          />
        </div>
        <div className="item">
          <div className="grow">
            {t("as.flood")}
            <div className="muted">{t("as.floodHint")}</div>
          </div>
          <Toggle
            checked={!!value.flood}
            onChange={(v) => onChange({ ...value, flood: v })}
            label={t("as.flood")}
          />
        </div>
        <div className="item">
          <div className="grow">
            {t("as.newbie")}
            <div className="muted">{t("as.newbieHint")}</div>
          </div>
          <select
            className="select"
            value={value.newbieHours || 0}
            onChange={(e) => onChange({ ...value, newbieHours: Number(e.target.value) })}
          >
            {[0, 1, 6, 24, 72, 168].map((h) => (
              <option key={h} value={h}>
                {h ? t("as.hours", { n: h }) : t("common.off")}
              </option>
            ))}
          </select>
        </div>
      </div>
      <textarea
        className="input ga-text"
        rows={2}
        placeholder={t("as.words")}
        value={(value.words || []).join(", ")}
        onChange={(e) =>
          onChange({
            ...value,
            words: e.target.value
              .split(/[,،\n]/)
              .map((w) => w.trim())
              .filter(Boolean),
          })
        }
      />
    </>
  );
}
