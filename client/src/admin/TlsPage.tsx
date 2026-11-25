import { useEffect, useState } from "react";
import { del, get, post, put } from "../api";
import { Icon } from "../components/Icon";
import { errorText } from "../i18n";
import { useApp } from "../store";
import { useL } from "./l10n";

interface CertInfo {
  subject: string;
  issuer: string;
  notAfter: number;
  names: string[];
  daysLeft: number;
}

interface ExtraDomain {
  name: string;
  source: "letsencrypt" | "custom";
  added: number;
  state: "ok" | "pending" | "error";
  error?: string;
  certificate?: CertInfo;
}

interface TlsStatus {
  mode: "self-signed" | "custom" | "letsencrypt" | "off";
  domain?: string;
  email?: string;
  hosts?: string;
  error?: string;
  https: boolean;
  certificate?: CertInfo;
  domains?: ExtraDomain[];
}

export function TlsPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [st, setSt] = useState<TlsStatus | null>(null);
  const [mode, setMode] = useState<TlsStatus["mode"]>("self-signed");
  const [form, setForm] = useState({ domain: "", email: "", hosts: "", cert: "", key: "" });
  const [busy, setBusy] = useState(false);

  const load = (s: TlsStatus) => {
    setSt(s);
    setMode(s.mode === "off" ? "self-signed" : s.mode);
    setForm((f) => ({
      ...f,
      domain: s.domain || "",
      email: s.email || "",
      hosts: s.hosts || "",
      cert: "",
      key: "",
    }));
  };
  useEffect(() => {
    get<TlsStatus>("/api/admin/tls")
      .then(load)
      .catch(() => {});
  }, []);

  const save = async (regenerate = false) => {
    setBusy(true);
    try {
      load(await put<TlsStatus>("/api/admin/tls", { mode, ...form, regenerate }));
      useApp
        .getState()
        .toast(
          L("گواهی اعمال شد — بدون نیاز به ری‌استارت", "Certificate applied — no restart needed"),
        );
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy(false);
    }
  };

  const readFile = (k: "cert" | "key") => async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) setForm({ ...form, [k]: await f.text() });
  };

  if (!st) return <span className="spinner" />;
  const c = st.certificate;
  const fmt = (ms: number) =>
    new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", { dateStyle: "long" }).format(ms);
  const modes = [
    {
      id: "self-signed",
      icon: "shield",
      title: L("خودامضا", "Self-signed"),
      desc: L("کاملاً آفلاین. مرورگر یک بار هشدار می‌دهد.", "Fully offline. Browsers warn once."),
    },
    {
      id: "custom",
      icon: "file",
      title: L("آپلود گواهی", "Upload certificate"),
      desc: L("گواهی سازمان یا هر CA دیگر (PEM).", "Your organization’s or any CA (PEM)."),
    },
    {
      id: "letsencrypt",
      icon: "globe",
      title: "Let's Encrypt",
      desc: L(
        "رایگان و خودکار؛ دامنه باید به این سرور اشاره کند.",
        "Free and automatic; the domain must point here.",
      ),
    },
  ] as const;

  return (
    <>
      <h1>{L("دامنه‌ها و SSL", "Domains & SSL")}</h1>
      <p className="lead">
        {L(
          "دامنه اصلی، دامنه‌های اضافه و گواهی امنیتی هر کدام. تماس صوتی و تصویری فقط روی HTTPS کار می‌کند.",
          "The main domain, extra domains and each one's certificate. Voice and video calls only work over HTTPS.",
        )}
      </p>

      {!st.https && (
        <div className="form-error">
          {L(
            "سرور با پرچم ‎-self-signed=false‎ و بدون گواهی اجرا شده (حالت توسعه). برای مدیریت SSL آن را بدون این پرچم اجرا کنید.",
            "The server runs in plain-HTTP development mode (-self-signed=false). Start it without that flag to manage SSL.",
          )}
        </div>
      )}

      {c && (
        <div className="settings-section">
          <h2>
            <Icon name="lock" size={18} />
            {L("گواهی فعلی", "Current certificate")}
            <span className={`chip ${c.daysLeft > 14 ? "success" : "danger"}`}>
              {L(`${c.daysLeft} روز اعتبار`, `${c.daysLeft} days left`)}
            </span>
          </h2>
          <dl className="kv" style={{ margin: "12px 0 16px" }}>
            <dt>{L("صادرکننده", "Issuer")}</dt>
            <dd>{c.issuer || "—"}</dd>
            <dt>{L("انقضا", "Expires")}</dt>
            <dd>{fmt(c.notAfter)}</dd>
            <dt>{L("نام‌ها", "Names")}</dt>
            <dd>
              {c.names.slice(0, 8).map((n) => (
                <span
                  key={n}
                  className="code"
                  style={{ margin: "0 4px 4px 0", display: "inline-block" }}
                >
                  {n}
                </span>
              ))}
            </dd>
          </dl>
        </div>
      )}
      {st.error && <div className="form-error">{st.error}</div>}

      <div className="settings-section">
        <h2>
          <Icon name="sliders" size={18} />
          {L("گواهی اصلی", "Main certificate")}
        </h2>
        <div className="stat-grid" style={{ marginTop: 12 }}>
          {modes.map((m) => (
            <button
              key={m.id}
              className="stat"
              style={{
                textAlign: "start",
                outline: mode === m.id ? "2px solid var(--accent)" : "none",
              }}
              onClick={() => setMode(m.id)}
              disabled={!st.https}
            >
              <div className="k">
                <Icon name={m.icon} size={16} />
                {m.title}
              </div>
              <div className="s" style={{ marginTop: 6 }}>
                {m.desc}
              </div>
            </button>
          ))}
        </div>

        {mode === "self-signed" && (
          <div className="field">
            <label>
              {L("نام‌ها/آی‌پی‌های اضافه (با کاما)", "Extra names / IPs (comma separated)")}
            </label>
            <input
              className="input ltr"
              dir="ltr"
              value={form.hosts}
              onChange={(e) => setForm({ ...form, hosts: e.target.value })}
              placeholder="chat.local, 10.0.0.5"
            />
            <span className="hint">
              {L("آی‌پی‌های محلی خودکار اضافه می‌شوند.", "Local IPs are included automatically.")}
            </span>
          </div>
        )}
        {mode === "custom" && (
          <div className="form-grid">
            <div className="field">
              <label>{L("گواهی (PEM، همراه زنجیره)", "Certificate (PEM, with chain)")}</label>
              <textarea
                className="textarea ltr code"
                dir="ltr"
                rows={6}
                value={form.cert}
                onChange={(e) => setForm({ ...form, cert: e.target.value })}
                placeholder="-----BEGIN CERTIFICATE-----"
              />
              <input type="file" accept=".pem,.crt,.cer" onChange={readFile("cert")} />
            </div>
            <div className="field">
              <label>{L("کلید خصوصی (PEM)", "Private key (PEM)")}</label>
              <textarea
                className="textarea ltr code"
                dir="ltr"
                rows={6}
                value={form.key}
                onChange={(e) => setForm({ ...form, key: e.target.value })}
                placeholder="-----BEGIN PRIVATE KEY-----"
              />
              <input type="file" accept=".pem,.key" onChange={readFile("key")} />
            </div>
          </div>
        )}
        {mode === "letsencrypt" && (
          <div className="form-grid">
            <div className="field">
              <label>{L("دامنه", "Domain")}</label>
              <input
                className="input ltr"
                dir="ltr"
                value={form.domain}
                onChange={(e) => setForm({ ...form, domain: e.target.value })}
                placeholder="chat.example.com"
              />
              <span className="hint">
                {L(
                  "سرور باید روی پورت ۴۴۳ (یا ۸۰) از اینترنت در دسترس باشد.",
                  "The server must be reachable on port 443 (or 80).",
                )}
              </span>
            </div>
            <div className="field">
              <label>{L("ایمیل (اختیاری)", "Email (optional)")}</label>
              <input
                className="input ltr"
                dir="ltr"
                type="email"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
              />
            </div>
          </div>
        )}
        <div style={{ display: "flex", gap: 10, paddingBottom: 16 }}>
          <button className="btn btn-primary" disabled={busy || !st.https} onClick={() => save()}>
            {busy ? <span className="spinner" /> : <Icon name="check" size={18} />}
            {L("اعمال", "Apply")}
          </button>
          {mode === "self-signed" && (
            <button className="btn" disabled={busy || !st.https} onClick={() => save(true)}>
              <Icon name="flip" size={16} />
              {L("ساخت دوباره گواهی", "Regenerate")}
            </button>
          )}
        </div>
      </div>
      {st.https && <DomainsSection st={st} onChange={load} />}
    </>
  );
}

type DnsCheck = { addresses?: string[]; pointsHere?: boolean; error?: string };

function DomainsSection({ st, onChange }: { st: TlsStatus; onChange: (s: TlsStatus) => void }) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({
    name: "",
    source: "letsencrypt" as ExtraDomain["source"],
    cert: "",
    key: "",
  });
  const [busy, setBusy] = useState("");
  const [checks, setChecks] = useState<Record<string, DnsCheck>>({});
  const list = st.domains || [];

  const fail = (e: unknown) => useApp.getState().toast(errorText(lang, e), "error");
  const add = async () => {
    setBusy("add");
    try {
      onChange(await post<TlsStatus>("/api/admin/tls/domains", form));
      setForm({ name: "", source: "letsencrypt", cert: "", key: "" });
      setAdding(false);
      useApp
        .getState()
        .toast(
          form.source === "letsencrypt"
            ? L(
                "دامنه اضافه شد؛ گواهی در حال صدور است",
                "Domain added; the certificate is being issued",
              )
            : L("دامنه با گواهی آپلودشده اضافه شد", "Domain added with the uploaded certificate"),
        );
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const remove = async (name: string) => {
    if (!confirm(L(`دامنه ${name} حذف شود؟`, `Remove ${name}?`))) return;
    setBusy(name);
    try {
      onChange(await del<TlsStatus>(`/api/admin/tls/domains/${encodeURIComponent(name)}`));
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const check = async (name: string) => {
    setBusy("check:" + name);
    try {
      const r = await get<DnsCheck>(`/api/admin/tls/domains/${encodeURIComponent(name)}/check`);
      setChecks((c) => ({ ...c, [name]: r }));
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const refresh = async () => {
    setBusy("refresh");
    try {
      onChange(await get<TlsStatus>("/api/admin/tls"));
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const readFile = (k: "cert" | "key") => async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) setForm({ ...form, [k]: await f.text() });
  };
  const fmt = (ms: number) =>
    new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", { dateStyle: "medium" }).format(ms);
  const sep = lang === "fa" ? "، " : ", ";

  return (
    <div className="settings-section">
      <h2>
        <Icon name="globe" size={18} />
        <span style={{ flex: 1 }}>{L("دامنه‌های اضافه", "Extra domains")}</span>
        <button className="btn btn-sm" onClick={refresh} disabled={busy === "refresh"}>
          <Icon name="rotate" size={15} />
          {L("به‌روزرسانی", "Refresh")}
        </button>
      </h2>
      <p>
        {L(
          "سایت با هر کدام از این دامنه‌ها هم باز می‌شود و هر دامنه گواهی جداگانه خودش را دارد. رکورد A دامنه باید به آی‌پی این سرور اشاره کند.",
          "The site also opens on each of these names, and each gets its own certificate. Point the domain's A record at this server.",
        )}
      </p>
      {list.length === 0 && !adding && (
        <div className="ins-empty" style={{ paddingBottom: 12 }}>
          {L("هنوز دامنه اضافه‌ای ندارید.", "No extra domains yet.")}
        </div>
      )}
      <div className="dom-list">
        {list.map((d) => {
          const c = checks[d.name];
          return (
            <div className="dom-row" key={d.name}>
              <div className="dom-main">
                <a
                  className="dom-name"
                  href={`https://${d.name}/`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {d.name}
                </a>
                <div className="dom-meta">
                  <span
                    className={`chip ${d.state === "ok" ? "success" : d.state === "error" ? "danger" : ""}`}
                  >
                    {d.state === "ok"
                      ? L("فعال", "Active")
                      : d.state === "error"
                        ? L("خطا", "Error")
                        : L("در انتظار گواهی", "Waiting for certificate")}
                  </span>
                  <span className="muted">
                    {d.source === "letsencrypt"
                      ? "Let's Encrypt"
                      : L("گواهی آپلودشده", "Uploaded certificate")}
                  </span>
                  {d.certificate && (
                    <span className="muted">
                      {L("تا", "until")} {fmt(d.certificate.notAfter)}
                    </span>
                  )}
                </div>
                {d.error && d.state !== "ok" && <div className="dom-err">{d.error}</div>}
                {c && (
                  <div className={`dom-check ${c.pointsHere ? "ok" : "bad"}`}>
                    {c.error
                      ? c.error
                      : c.pointsHere
                        ? L(
                            `به این سرور اشاره می‌کند (${c.addresses?.join(sep)})`,
                            `Points to this server (${c.addresses?.join(sep)})`,
                          )
                        : L(
                            `به ${c.addresses?.join(sep)} اشاره می‌کند، نه این سرور`,
                            `Points to ${c.addresses?.join(sep)}, not this server`,
                          )}
                  </div>
                )}
              </div>
              <div className="dom-actions">
                <button
                  className="btn btn-sm"
                  onClick={() => check(d.name)}
                  disabled={busy === "check:" + d.name}
                >
                  {busy === "check:" + d.name ? (
                    <span className="spinner" />
                  ) : (
                    <Icon name="search" size={15} />
                  )}
                  DNS
                </button>
                <button
                  className="btn btn-sm btn-danger"
                  onClick={() => remove(d.name)}
                  disabled={busy === d.name}
                  aria-label={L("حذف", "Remove")}
                >
                  <Icon name="trash" size={15} />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {adding ? (
        <div className="dom-add">
          <div className="field">
            <label>{L("دامنه", "Domain")}</label>
            <input
              className="input ltr"
              dir="ltr"
              autoFocus
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="neo.example.ir"
            />
          </div>
          <div className="segmented" style={{ marginBottom: 12 }}>
            <button
              aria-pressed={form.source === "letsencrypt"}
              onClick={() => setForm({ ...form, source: "letsencrypt" })}
            >
              {L("Let's Encrypt (خودکار)", "Let's Encrypt (automatic)")}
            </button>
            <button
              aria-pressed={form.source === "custom"}
              onClick={() => setForm({ ...form, source: "custom" })}
            >
              {L("آپلود گواهی", "Upload certificate")}
            </button>
          </div>
          {form.source === "custom" ? (
            <div className="form-grid">
              <div className="field">
                <label>{L("گواهی (PEM، همراه زنجیره)", "Certificate (PEM, with chain)")}</label>
                <textarea
                  className="textarea ltr code"
                  dir="ltr"
                  rows={5}
                  value={form.cert}
                  onChange={(e) => setForm({ ...form, cert: e.target.value })}
                  placeholder="-----BEGIN CERTIFICATE-----"
                />
                <input type="file" accept=".pem,.crt,.cer" onChange={readFile("cert")} />
              </div>
              <div className="field">
                <label>{L("کلید خصوصی (PEM)", "Private key (PEM)")}</label>
                <textarea
                  className="textarea ltr code"
                  dir="ltr"
                  rows={5}
                  value={form.key}
                  onChange={(e) => setForm({ ...form, key: e.target.value })}
                  placeholder="-----BEGIN PRIVATE KEY-----"
                />
                <input type="file" accept=".pem,.key" onChange={readFile("key")} />
              </div>
            </div>
          ) : (
            <p className="hint" style={{ margin: "0 4px 12px" }}>
              {L(
                "Let's Encrypt دامنه را روی پورت ۴۴۳ یا ۸۰ همین سرور بررسی می‌کند؛ تمدید خودکار است.",
                "Let's Encrypt checks the domain on this server's port 443 or 80; renewal is automatic.",
              )}
            </p>
          )}
          <div style={{ display: "flex", gap: 10, paddingBottom: 14, flexWrap: "wrap" }}>
            <button
              className="btn btn-primary"
              onClick={add}
              disabled={busy === "add" || !form.name.trim()}
            >
              {busy === "add" ? <span className="spinner" /> : <Icon name="check" size={18} />}
              {L("افزودن دامنه", "Add domain")}
            </button>
            <button className="btn" onClick={() => setAdding(false)}>
              {L("انصراف", "Cancel")}
            </button>
          </div>
        </div>
      ) : (
        <div style={{ paddingBottom: 14 }}>
          <button className="btn btn-primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={18} />
            {L("افزودن دامنه", "Add a domain")}
          </button>
        </div>
      )}
    </div>
  );
}
