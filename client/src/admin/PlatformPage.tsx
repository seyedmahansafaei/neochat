import { useCallback, useEffect, useRef, useState } from "react";
import { api, del, get, getToken, patch, post } from "../api";
import { Icon } from "../components/Icon";
import { Modal, Toggle } from "../components/ui";
import { fileSize, num } from "../format";
import { errorText } from "../i18n";
import { useApp } from "../store";
import { useL } from "./l10n";
import { BrandPrice, type Tariff } from "./BillingPage";
import { TemplatePicker, type Template } from "./TemplatePicker";

interface TenantDomain {
  name: string;
  state?: "ok" | "pending" | "error";
  error?: string;
  source?: string;
}

interface Tenant {
  slug: string;
  name: string;
  status: "active" | "suspended";
  created: number;
  maxUsers: number;
  maxStorageMB: number;
  maxCalls: number;
  calls: number;
  logoMedia: string;
  ads: boolean;
  note: string;
  domains: TenantDomain[];
  users: number;
  messages: number;
  rooms: number;
  online: number;
  storageBytes: number;
  appName: string;
  accentColor: string;
  admins: string[];
  price?: Tariff | null;
}

interface ListResp {
  tenants: Tenant[];
  https: boolean;
  dataDir: string;
}

/** Brands share this server's port, so their links keep the scheme and port of this page. */
const siteUrl = (domain?: string, path = "/") =>
  `${location.protocol}//${domain || ""}${location.port ? `:${location.port}` : ""}${path}`;

/** Fetches with the owner's token (an <img> cannot send it). */
async function authFetch(path: string, init: RequestInit = {}) {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.message || res.statusText);
  }
  return res;
}

async function uploadLogo(slug: string, file: File): Promise<Tenant> {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await authFetch(`/api/platform/tenants/${slug}/logo`, { method: "POST", body: form });
  return res.json();
}

/** The brand's logo (stored in the brand's own media), or its initial on the brand color. */
function BrandMark({ t, size = 46 }: { t: Tenant; size?: number }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    if (!t.logoMedia) {
      setSrc("");
      return;
    }
    let url = "";
    let live = true;
    authFetch(`/api/platform/tenants/${t.slug}/logo`)
      .then((r) => r.blob())
      .then((b) => {
        url = URL.createObjectURL(b);
        if (live) setSrc(url);
      })
      .catch(() => {});
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [t.slug, t.logoMedia]);
  return (
    <span
      className="tn-logo"
      style={{ background: t.accentColor || "var(--accent)", width: size, height: size }}
    >
      {src ? <img src={src} alt="" /> : (t.appName || t.name).slice(0, 1).toUpperCase()}
    </span>
  );
}

const COLORS = ["#ff5a2d", "#3390ec", "#00a388", "#7a5af8", "#e0457b", "#f2a33a", "#15172a"];

function genPassword() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  const abc = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(a, (b) => abc[b % abc.length]).join("");
}

/** The platform owner's page: every brand running on this server, and making new ones. */
export function PlatformPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [data, setData] = useState<ListResp | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ t: Tenant; user: string; pass: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const fail = useCallback(
    (e: unknown) => useApp.getState().toast(errorText(lang, e), "error"),
    [lang],
  );
  const load = useCallback(() => {
    get<ListResp>("/api/platform/tenants").then(setData).catch(fail);
  }, [fail]);
  useEffect(load, [load]);

  const replace = (t: Tenant) =>
    setData((d) => d && { ...d, tenants: d.tenants.map((x) => (x.slug === t.slug ? t : x)) });

  if (!data) return <span className="spinner" />;
  const totals = data.tenants.reduce(
    (a, t) => ({
      users: a.users + t.users,
      online: a.online + t.online,
      bytes: a.bytes + t.storageBytes,
    }),
    { users: 0, online: 0, bytes: 0 },
  );
  const current = data.tenants.find((t) => t.slug === open);

  return (
    <>
      <h1>{L("برندها و پلتفرم", "Brands & platform")}</h1>
      <p className="lead">
        {L(
          "روی همین سرور برای هر مشتری یک پیام‌رسان کاملاً جدا بسازید: دامنه، برند، کاربران، داده و پنل مدیریت خودش. فقط شما (مالک پلتفرم) این بخش را می‌بینید.",
          "Run a fully separate messenger for each customer on this server: its own domain, brand, accounts, data and admin panel. Only you, the platform owner, see this page.",
        )}
      </p>

      <div className="stat-grid">
        <div className="stat">
          <div className="k">
            <Icon name="grid-qr" size={15} />
            {L("برندها", "Brands")}
          </div>
          <div className="v">{num(data.tenants.length, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">
            <Icon name="users" size={15} />
            {L("کاربران همه برندها", "Accounts, all brands")}
          </div>
          <div className="v">{num(totals.users, lang)}</div>
          <div className="s">
            {num(totals.online, lang)} {L("آنلاین", "online")}
          </div>
        </div>
        <div className="stat">
          <div className="k">
            <Icon name="database" size={15} />
            {L("فضای رسانه", "Media storage")}
          </div>
          <div className="v" style={{ fontSize: 22 }}>
            {fileSize(totals.bytes, lang)}
          </div>
        </div>
      </div>

      {created && (
        <div className="settings-section" style={{ borderColor: "var(--accent)" }}>
          <h2>
            <Icon name="check" size={18} />
            {L(`«${created.t.name}» ساخته شد`, `“${created.t.name}” is ready`)}
          </h2>
          <dl className="kv" style={{ margin: "10px 0 12px" }}>
            <dt>{L("آدرس", "Address")}</dt>
            <dd>
              <span className="code">{siteUrl(created.t.domains[0]?.name)}</span>
            </dd>
            <dt>{L("پنل مدیریت", "Admin panel")}</dt>
            <dd>
              <span className="code">{siteUrl(created.t.domains[0]?.name, "/admin")}</span>
            </dd>
            <dt>{L("مدیر", "Admin")}</dt>
            <dd>
              <span className="code">{created.user}</span>
            </dd>
            <dt>{L("رمز", "Password")}</dt>
            <dd>
              <span className="code">{created.pass}</span>
            </dd>
          </dl>
          <p>
            {L(
              "رکورد A دامنه را به آی‌پی همین سرور ببرید؛ گواهی Let's Encrypt خودکار صادر می‌شود. رمز را الان ذخیره کنید، دوباره نمایش داده نمی‌شود.",
              "Point the domain's A record at this server; the Let's Encrypt certificate is issued by itself. Save the password now, it is not shown again.",
            )}
          </p>
          <div style={{ paddingBottom: 14 }}>
            <button className="btn" onClick={() => setCreated(null)}>
              {L("بستن", "Close")}
            </button>
          </div>
        </div>
      )}

      <div className="toolbar">
        <UsageCsv />
        <div className="grow" style={{ flex: 1 }} />
        <button className="btn btn-primary" onClick={() => setCreating(true)}>
          <Icon name="plus" size={18} />
          {L("برند جدید", "New brand")}
        </button>
      </div>

      {data.tenants.length === 0 ? (
        <div className="settings-section">
          <p style={{ padding: "8px 0" }}>
            {L(
              "هنوز برندی نساخته‌اید. با «برند جدید» اولین پیام‌رسان اختصاصی را بسازید.",
              "No brands yet. Make the first dedicated messenger with “New brand”.",
            )}
          </p>
        </div>
      ) : (
        <div className="tn-list">
          {data.tenants.map((t) => (
            <button key={t.slug} className="tn-card" onClick={() => setOpen(t.slug)}>
              <BrandMark t={t} />
              <span className="grow">
                <span className="tn-title">
                  <b>{t.appName || t.name}</b>
                  {t.status === "suspended" && (
                    <span className="chip danger">{L("غیرفعال", "Suspended")}</span>
                  )}
                </span>
                <span className="tn-dom">{t.domains.map((d) => d.name).join(" · ")}</span>
                <span className="tn-meta">
                  {num(t.users, lang)}
                  {t.maxUsers ? `/${num(t.maxUsers, lang)}` : ""} {L("کاربر", "accounts")} ·{" "}
                  {num(t.online, lang)} {L("آنلاین", "online")} · {fileSize(t.storageBytes, lang)}
                </span>
              </span>
              <Icon name="forward" size={16} className="flip-rtl" />
            </button>
          ))}
        </div>
      )}

      {creating && (
        <CreateBrand
          onClose={() => setCreating(false)}
          onCreated={(t, user, pass) => {
            setCreating(false);
            setCreated({ t, user, pass });
            load();
          }}
        />
      )}
      {current && (
        <BrandDetail
          t={current}
          onClose={() => setOpen(null)}
          onChange={replace}
          onDeleted={() => {
            setOpen(null);
            load();
          }}
        />
      )}
    </>
  );
}

function CreateBrand({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (t: Tenant, user: string, pass: string) => void;
}) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [f, setF] = useState({
    name: "",
    slug: "",
    domains: "",
    adminUsername: "admin",
    adminPassword: genPassword(),
    accentColor: COLORS[0],
    template: "classic" as Template,
    tagline: "",
    defaultLang: lang,
    registration: "open",
    maxUsers: 0,
    maxStorageGB: 0,
    maxCalls: 0,
    ads: true,
    note: "",
  });
  const [logo, setLogo] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));

  const submit = async () => {
    setBusy(true);
    try {
      let t = await post<Tenant>("/api/platform/tenants", {
        ...f,
        domains: f.domains.split(/[\s,،]+/).filter(Boolean),
        maxStorageMB: Math.round(f.maxStorageGB * 1024),
      });
      if (logo) {
        try {
          t = await uploadLogo(t.slug, logo);
        } catch (e) {
          useApp.getState().toast(errorText(lang, e), "error");
        }
      }
      onCreated(t, f.adminUsername, f.adminPassword);
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={L("برند جدید", "New brand")}
      onClose={onClose}
      wide
      footer={
        <button
          className="btn btn-primary"
          onClick={submit}
          disabled={busy || !f.name.trim() || !f.slug.trim() || !f.domains.trim()}
        >
          {busy ? <span className="spinner" /> : <Icon name="check" size={18} />}
          {L("ساخت برند", "Create brand")}
        </button>
      }
    >
      <div className="form-grid">
        <div className="field">
          <label>{L("نام برند (نام اپ)", "Brand name (app name)")}</label>
          <input
            className="input"
            value={f.name}
            onChange={(e) => set("name", e.target.value)}
            placeholder={L("مثلاً پیام‌رسان آکمه", "e.g. Acme Chat")}
            autoFocus
          />
        </div>
        <div className="field">
          <label>{L("نام کوتاه (انگلیسی)", "Short name (latin)")}</label>
          <input
            className="input ltr"
            dir="ltr"
            value={f.slug}
            onChange={(e) => set("slug", e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
            placeholder="acme"
          />
          <span className="hint">
            {L(
              "نام پوشه داده؛ بعداً عوض نمی‌شود.",
              "The data folder's name; it cannot change later.",
            )}
          </span>
        </div>
      </div>
      <div className="field">
        <label>{L("دامنه‌ها", "Domains")}</label>
        <input
          className="input ltr"
          dir="ltr"
          value={f.domains}
          onChange={(e) => set("domains", e.target.value)}
          placeholder="chat.acme.com, acme-chat.ir"
        />
        <span className="hint">
          {L(
            "با کاما جدا کنید. رکورد A هر دامنه باید به آی‌پی این سرور اشاره کند.",
            "Separate with commas. Each domain's A record must point to this server.",
          )}
        </span>
      </div>
      <div className="form-grid">
        <div className="field">
          <label>{L("نام کاربری مدیر برند", "Brand admin username")}</label>
          <input
            className="input ltr"
            dir="ltr"
            value={f.adminUsername}
            onChange={(e) => set("adminUsername", e.target.value)}
          />
        </div>
        <div className="field">
          <label>{L("رمز مدیر", "Admin password")}</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="input ltr"
              dir="ltr"
              value={f.adminPassword}
              onChange={(e) => set("adminPassword", e.target.value)}
            />
            <button
              className="btn btn-sm"
              type="button"
              onClick={() => set("adminPassword", genPassword())}
              aria-label={L("رمز تازه", "New password")}
            >
              <Icon name="rotate" size={15} />
            </button>
          </div>
        </div>
      </div>
      <div className="field">
        <label>{L("رنگ برند", "Brand color")}</label>
        <div className="color-swatches">
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              style={{ background: c }}
              aria-pressed={f.accentColor === c}
              aria-label={c}
              onClick={() => set("accentColor", c)}
            />
          ))}
          <input
            type="color"
            value={f.accentColor}
            onChange={(e) => set("accentColor", e.target.value)}
          />
        </div>
      </div>
      <div className="field">
        <label>{L("قالب", "Template")}</label>
        <TemplatePicker
          value={f.template}
          accent={f.accentColor}
          onChange={(t) => set("template", t)}
        />
      </div>
      <div className="field">
        <label>{L("لوگو (اختیاری)", "Logo (optional)")}</label>
        <div className="image-pick">
          <span
            className="preview"
            style={logo ? { backgroundImage: `url(${URL.createObjectURL(logo)})` } : undefined}
          />
          <label className="btn btn-sm">
            <Icon name="image" size={15} />
            {logo ? L("تغییر", "Change") : L("انتخاب تصویر", "Choose a picture")}
            <input
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => setLogo(e.target.files?.[0] || null)}
            />
          </label>
        </div>
        <span className="hint">
          {L(
            "آیکون اپ، صفحه ورود و نصب روی گوشی از همین لوگو ساخته می‌شود.",
            "The app icon, sign-in page and home-screen icon are made from it.",
          )}
        </span>
      </div>
      <div className="form-grid">
        <div className="field">
          <label>{L("شعار (اختیاری)", "Tagline (optional)")}</label>
          <input
            className="input"
            value={f.tagline}
            onChange={(e) => set("tagline", e.target.value)}
          />
        </div>
        <div className="field">
          <label>{L("زبان پیش‌فرض", "Default language")}</label>
          <select
            className="input"
            value={f.defaultLang}
            onChange={(e) => set("defaultLang", e.target.value as typeof f.defaultLang)}
          >
            <option value="fa">فارسی</option>
            <option value="en">English</option>
          </select>
        </div>
        <div className="field">
          <label>{L("ثبت‌نام", "Registration")}</label>
          <select
            className="input"
            value={f.registration}
            onChange={(e) => set("registration", e.target.value)}
          >
            <option value="open">{L("آزاد", "Open")}</option>
            <option value="invite">{L("فقط با دعوت", "Invite only")}</option>
            <option value="closed">{L("بسته", "Closed")}</option>
          </select>
        </div>
        <div className="field">
          <label>{L("حداکثر کاربر (۰ = نامحدود)", "Max accounts (0 = no limit)")}</label>
          <input
            className="input"
            type="number"
            min={0}
            value={f.maxUsers}
            onChange={(e) => set("maxUsers", Math.max(0, +e.target.value))}
          />
        </div>
        <div className="field">
          <label>
            {L("فضای رسانه، گیگابایت (۰ = نامحدود)", "Media storage, GB (0 = no limit)")}
          </label>
          <input
            className="input"
            type="number"
            min={0}
            step={0.5}
            value={f.maxStorageGB}
            onChange={(e) => set("maxStorageGB", Math.max(0, +e.target.value))}
          />
        </div>
        <div className="field">
          <label>{L("تماس هم‌زمان (۰ = نامحدود)", "Calls at once (0 = no limit)")}</label>
          <input
            className="input"
            type="number"
            min={0}
            value={f.maxCalls}
            onChange={(e) => set("maxCalls", Math.max(0, +e.target.value))}
          />
        </div>
      </div>
      <div className="switch-row">
        <div className="grow">
          <div>{L("تبلیغات شبکه همیشه روشن", "Network ads always on")}</div>
          <div className="muted">
            {L("مدیر برند نمی‌تواند خاموششان کند.", "The brand's admin cannot turn them off.")}
          </div>
        </div>
        <Toggle checked={f.ads} onChange={(v) => set("ads", v)} />
      </div>
      <div className="field">
        <label>{L("یادداشت (فقط برای شما)", "Note (only you see it)")}</label>
        <input className="input" value={f.note} onChange={(e) => set("note", e.target.value)} />
      </div>
    </Modal>
  );
}

function BrandDetail({
  t,
  onClose,
  onChange,
  onDeleted,
}: {
  t: Tenant;
  onClose: () => void;
  onChange: (t: Tenant) => void;
  onDeleted: () => void;
}) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [busy, setBusy] = useState("");
  const [domain, setDomain] = useState("");
  const [limits, setLimits] = useState({
    maxUsers: t.maxUsers,
    maxStorageGB: t.maxStorageMB / 1024,
    maxCalls: t.maxCalls,
    name: t.name,
    note: t.note,
  });
  const [pw, setPw] = useState<{ user: string; pass: string } | null>(null);
  const base = `/api/platform/tenants/${t.slug}`;

  const run = async (key: string, fn: () => Promise<Tenant | void>) => {
    setBusy(key);
    try {
      const r = await fn();
      if (r) onChange(r);
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy("");
    }
  };
  const signIn = () =>
    run("signin", async () => {
      const r = await post<{ url: string }>(`${base}/access`, { action: "signin" });
      window.open(r.url, "_blank", "noopener");
    });
  const backup = (media: boolean) =>
    run("backup", async () => {
      const r = await post<{ path: string }>(`${base}/backup`, { media });
      const a = document.createElement("a");
      a.href = r.path;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
  const remove = () => {
    const typed = prompt(
      L(
        `برای حذف «${t.name}» نام کوتاه آن (${t.slug}) را بنویسید. داده‌ها پاک نمی‌شوند و به پوشه tenants-deleted منتقل می‌شوند.`,
        `To remove “${t.name}”, type its short name (${t.slug}). Its data is not erased; it moves to the tenants-deleted folder.`,
      ),
    );
    if (typed !== t.slug) return;
    run("delete", async () => {
      await api("DELETE", base, { confirm: t.slug });
      onDeleted();
    });
  };

  return (
    <Modal title={t.appName || t.name} onClose={onClose} wide>
      <div className="ud">
        <div className="ud-hero">
          <BrandMark t={t} size={64} />
          <div className="grow">
            <h3>{t.appName || t.name}</h3>
            <span className="muted">
              {t.slug} · {L("ساخته شده", "created")}{" "}
              {new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
                dateStyle: "medium",
              }).format(t.created)}
            </span>
            <label className="btn btn-sm" style={{ alignSelf: "flex-start", marginTop: 6 }}>
              {busy === "logo" ? <span className="spinner" /> : <Icon name="image" size={15} />}
              {t.logoMedia ? L("تغییر لوگو", "Change logo") : L("افزودن لوگو", "Add a logo")}
              <input
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) run("logo", () => uploadLogo(t.slug, file));
                }}
              />
            </label>
          </div>
        </div>
        <div className="ud-stats">
          <div>
            <b>{num(t.users, lang)}</b>
            <span>{L("کاربر", "accounts")}</span>
          </div>
          <div>
            <b>{num(t.online, lang)}</b>
            <span>{L("آنلاین", "online")}</span>
          </div>
          <div>
            <b>{num(t.messages, lang)}</b>
            <span>{L("پیام", "messages")}</span>
          </div>
          <div>
            <b>{num(t.rooms, lang)}</b>
            <span>{L("گروه و کانال", "groups & channels")}</span>
          </div>
          <div>
            <b style={{ fontSize: 15 }}>{fileSize(t.storageBytes, lang)}</b>
            <span>
              {L("رسانه", "media")}
              {t.maxStorageMB ? ` / ${fileSize(t.maxStorageMB * 1048576, lang)}` : ""}
            </span>
          </div>
          <div>
            <b>
              {num(t.calls, lang)}
              {t.maxCalls ? `/${num(t.maxCalls, lang)}` : ""}
            </b>
            <span>{L("تماس فعال", "calls now")}</span>
          </div>
        </div>
        <Usage slug={t.slug} />
        <BrandPrice<Tenant> slug={t.slug} price={t.price} onChange={onChange} />

        <div className="ud-actions">
          <button className="btn btn-primary" onClick={signIn} disabled={busy === "signin"}>
            {busy === "signin" ? <span className="spinner" /> : <Icon name="dashboard" size={16} />}
            {L("ورود به پنل مدیریت برند", "Open the brand's admin panel")}
          </button>
          <a className="btn" href={siteUrl(t.domains[0]?.name)} target="_blank" rel="noreferrer">
            <Icon name="external" size={16} />
            {L("دیدن سایت", "Visit")}
          </a>
          <button
            className={`btn ${t.status === "active" ? "btn-danger" : ""}`}
            disabled={busy === "status"}
            onClick={() =>
              run("status", () =>
                patch<Tenant>(base, { status: t.status === "active" ? "suspended" : "active" }),
              )
            }
          >
            <Icon name={t.status === "active" ? "pause" : "play"} size={16} />
            {t.status === "active" ? L("غیرفعال کردن", "Suspend") : L("فعال کردن", "Activate")}
          </button>
        </div>

        <div className="ud-sec">
          <h4>{L("دامنه‌ها", "Domains")}</h4>
          {t.domains.map((d) => (
            <div className="sess-row" key={d.name}>
              <div className="grow">
                <b className="ltr" style={{ direction: "ltr", textAlign: "start" }}>
                  {d.name}
                </b>
                <small>
                  {d.state === "ok"
                    ? L("گواهی فعال", "Certificate active")
                    : d.state === "error"
                      ? d.error || L("خطای گواهی", "Certificate error")
                      : d.state
                        ? L(
                            "در انتظار گواهی (DNS را بررسی کنید)",
                            "Waiting for a certificate (check DNS)",
                          )
                        : L(
                            "HTTPS در این سرور مدیریت نمی‌شود",
                            "HTTPS is not managed on this server",
                          )}
                </small>
              </div>
              {t.domains.length > 1 && (
                <button
                  className="btn btn-sm btn-danger"
                  aria-label={L("حذف", "Remove")}
                  onClick={() =>
                    confirm(L(`دامنه ${d.name} حذف شود؟`, `Remove ${d.name}?`)) &&
                    run("dom", () => del<Tenant>(`${base}/domains/${encodeURIComponent(d.name)}`))
                  }
                >
                  <Icon name="trash" size={15} />
                </button>
              )}
            </div>
          ))}
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <input
              className="input ltr"
              dir="ltr"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="chat.example.com"
            />
            <button
              className="btn"
              disabled={!domain.trim() || busy === "dom"}
              onClick={() =>
                run("dom", async () => {
                  const r = await post<Tenant>(`${base}/domains`, { name: domain });
                  setDomain("");
                  return r;
                })
              }
            >
              <Icon name="plus" size={16} />
              {L("افزودن", "Add")}
            </button>
          </div>
        </div>

        <div className="ud-sec">
          <h4>{L("نام و محدودیت‌ها", "Name and limits")}</h4>
          <div className="form-grid">
            <div className="field">
              <label>{L("نام داخلی", "Internal name")}</label>
              <input
                className="input"
                value={limits.name}
                onChange={(e) => setLimits({ ...limits, name: e.target.value })}
              />
            </div>
            <div className="field">
              <label>{L("حداکثر کاربر (۰ = نامحدود)", "Max accounts (0 = no limit)")}</label>
              <input
                className="input"
                type="number"
                min={0}
                value={limits.maxUsers}
                onChange={(e) => setLimits({ ...limits, maxUsers: Math.max(0, +e.target.value) })}
              />
            </div>
            <div className="field">
              <label>{L("فضای رسانه، گیگابایت", "Media storage, GB")}</label>
              <input
                className="input"
                type="number"
                min={0}
                step={0.5}
                value={limits.maxStorageGB}
                onChange={(e) =>
                  setLimits({ ...limits, maxStorageGB: Math.max(0, +e.target.value) })
                }
              />
            </div>
            <div className="field">
              <label>{L("تماس هم‌زمان (۰ = نامحدود)", "Calls at once (0 = no limit)")}</label>
              <input
                className="input"
                type="number"
                min={0}
                value={limits.maxCalls}
                onChange={(e) => setLimits({ ...limits, maxCalls: Math.max(0, +e.target.value) })}
              />
            </div>
            <div className="field">
              <label>{L("یادداشت", "Note")}</label>
              <input
                className="input"
                value={limits.note}
                onChange={(e) => setLimits({ ...limits, note: e.target.value })}
              />
            </div>
          </div>
          <div className="switch-row">
            <div className="grow">
              <div>{L("تبلیغات شبکه همیشه روشن", "Network ads always on")}</div>
            </div>
            <Toggle
              checked={t.ads}
              onChange={(v) => run("ads", () => patch<Tenant>(base, { ads: v }))}
            />
          </div>
          <button
            className="btn"
            disabled={busy === "limits"}
            onClick={() =>
              run("limits", () =>
                patch<Tenant>(base, {
                  name: limits.name,
                  note: limits.note,
                  maxUsers: limits.maxUsers,
                  maxStorageMB: Math.round(limits.maxStorageGB * 1024),
                  maxCalls: limits.maxCalls,
                }),
              )
            }
          >
            <Icon name="check" size={16} />
            {L("ذخیره", "Save")}
          </button>
        </div>

        <div className="ud-sec">
          <h4>{L("پشتیبانی", "Support")}</h4>
          <p className="muted" style={{ fontSize: 13, margin: "0 0 8px" }}>
            {L("مدیران:", "Admins:")} {t.admins.join("، ") || "—"}
          </p>
          {pw ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input
                className="input ltr"
                dir="ltr"
                style={{ flex: 1, minWidth: 120 }}
                value={pw.user}
                onChange={(e) => setPw({ ...pw, user: e.target.value })}
                placeholder={L("نام کاربری", "username")}
              />
              <input
                className="input ltr"
                dir="ltr"
                style={{ flex: 1, minWidth: 120 }}
                value={pw.pass}
                onChange={(e) => setPw({ ...pw, pass: e.target.value })}
              />
              <button
                className="btn btn-primary"
                disabled={busy === "pw" || pw.pass.length < 8}
                onClick={() =>
                  run("pw", async () => {
                    await post(`${base}/access`, {
                      action: "password",
                      username: pw.user,
                      password: pw.pass,
                    });
                    useApp
                      .getState()
                      .toast(
                        L(`رمز ${pw.user}: ${pw.pass}`, `Password for ${pw.user}: ${pw.pass}`),
                      );
                    setPw(null);
                  })
                }
              >
                {L("ثبت رمز", "Set password")}
              </button>
            </div>
          ) : (
            <div className="ud-actions">
              <button
                className="btn"
                onClick={() => setPw({ user: t.admins[0] || "", pass: genPassword() })}
              >
                <Icon name="lock" size={16} />
                {L("تعیین رمز مدیر", "Reset an admin password")}
              </button>
              <button className="btn" onClick={() => backup(true)} disabled={busy === "backup"}>
                <Icon name="download" size={16} />
                {L("پشتیبان کامل این برند", "Full backup of this brand")}
              </button>
              <button className="btn" onClick={() => backup(false)} disabled={busy === "backup"}>
                <Icon name="database" size={16} />
                {L("فقط داده", "Data only")}
              </button>
            </div>
          )}
          <p className="hint" style={{ margin: "8px 4px 0" }}>
            {L(
              "پشتیبان یک برند روی هر سرور نئوچت مستقل هم بازگردانی می‌شود؛ یعنی می‌توانید مشتری را به سرور خودش منتقل کنید.",
              "A brand's backup also restores on any standalone NeoChat server, so a customer can move to a server of their own.",
            )}
          </p>
        </div>

        <div className="ud-sec">
          <h4>{L("حذف", "Remove")}</h4>
          <button className="btn btn-danger" onClick={remove} disabled={busy === "delete"}>
            <Icon name="trash" size={16} />
            {L("حذف این برند", "Remove this brand")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

interface UsageMonth {
  month: string;
  newUsers: number;
  activeUsers: number;
  messages: number;
  uploadBytes: number;
  calls: number;
  callMinutes: number;
}

/** The last six months of one brand, for billing and seeing who grows. */
function Usage({ slug }: { slug: string }) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [months, setMonths] = useState<UsageMonth[] | null>(null);
  useEffect(() => {
    get<{ months: UsageMonth[] }>(`/api/platform/tenants/${slug}/usage?months=6`)
      .then((r) => setMonths(r.months))
      .catch(() => setMonths([]));
  }, [slug]);
  const monthName = (m: string) => {
    const [y, mo] = m.split("-").map(Number);
    return new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      month: "short",
      year: "numeric",
    }).format(new Date(y, mo - 1, 15));
  };
  return (
    <div className="ud-sec">
      <h4>{L("مصرف ماهانه", "Monthly usage")}</h4>
      {!months ? (
        <span className="spinner" />
      ) : (
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>{L("ماه", "Month")}</th>
                <th>{L("حساب جدید", "New accounts")}</th>
                <th>{L("افراد فعال", "Active people")}</th>
                <th>{L("پیام", "Messages")}</th>
                <th>{L("آپلود", "Uploaded")}</th>
                <th>{L("تماس", "Calls")}</th>
                <th>{L("دقیقه تماس", "Call minutes")}</th>
              </tr>
            </thead>
            <tbody>
              {months.map((m) => (
                <tr key={m.month}>
                  <td style={{ whiteSpace: "nowrap" }}>{monthName(m.month)}</td>
                  <td>{num(m.newUsers, lang)}</td>
                  <td>{num(m.activeUsers, lang)}</td>
                  <td>{num(m.messages, lang)}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{fileSize(m.uploadBytes, lang)}</td>
                  <td>{num(m.calls, lang)}</td>
                  <td>{num(m.callMinutes, lang)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** One month of every brand as a spreadsheet (CSV), for invoices. */
function UsageCsv() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const now = new Date();
  const opts = [0, 1, 2].map((i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 15);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  });
  const sel = useRef<HTMLSelectElement>(null);
  const download = async () => {
    try {
      const month = sel.current?.value || opts[0];
      const res = await authFetch(`/api/platform/usage.csv?month=${month}`);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = `neochat-brands-${month}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    }
  };
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <select className="input" ref={sel} defaultValue={opts[0]} style={{ width: "auto" }}>
        {opts.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </select>
      <button className="btn" onClick={download}>
        <Icon name="download" size={16} />
        {L("گزارش مصرف (CSV)", "Usage report (CSV)")}
      </button>
    </div>
  );
}
