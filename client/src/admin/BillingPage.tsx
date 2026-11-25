import { useCallback, useEffect, useState } from "react";
import { get, patch, post, put } from "../api";
import { Icon } from "../components/Icon";
import { Toggle } from "../components/ui";
import { errorText } from "../i18n";
import { useApp } from "../store";
import { useL } from "./l10n";

/** Billing for the platform's brands: tariffs, invoices issued from monthly usage, payments. */

export interface Tariff {
  base: number;
  perAccount: number;
  freeAccounts: number;
  perStorageGB: number;
  perCallMinute: number;
}

interface BillingSettings {
  currency: string;
  default: Tariff;
  autoIssue: boolean;
  dueDays: number;
  seller: string;
  footer: string;
}

interface InvoiceLine {
  kind: "base" | "accounts" | "storage" | "callMinutes";
  qty: number;
  unit: number;
  amount: number;
}

export interface Invoice {
  id: number;
  number: string;
  slug: string;
  name: string;
  month: string;
  currency: string;
  lines: InvoiceLine[];
  total: number;
  status: "unpaid" | "paid" | "void";
  note: string;
  issuedAt: number;
  dueAt: number;
  paidAt: number;
}

const EMPTY: Tariff = {
  base: 0,
  perAccount: 0,
  freeAccounts: 0,
  perStorageGB: 0,
  perCallMinute: 0,
};

const locale = (lang: string) => (lang === "fa" ? "fa-IR" : "en-US");
const amount = (n: number, lang: string) =>
  new Intl.NumberFormat(locale(lang), { maximumFractionDigits: 2 }).format(n);
const day = (ms: number, lang: string) =>
  new Intl.DateTimeFormat(locale(lang), { dateStyle: "medium" }).format(new Date(ms));
const monthName = (m: string, lang: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Intl.DateTimeFormat(locale(lang), { month: "long", year: "numeric" }).format(
    new Date(y, mo - 1, 15),
  );
};
const recentMonths = (n: number, skip = 0) => {
  const now = new Date();
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i - skip, 15);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  });
};

type LFn = (fa: string, en: string) => string;

const lineLabel = (k: InvoiceLine["kind"], L: LFn) =>
  ({
    base: L("هزینه ثابت ماهانه", "Monthly fee"),
    accounts: L("حساب کاربری", "Accounts"),
    storage: L("فضای رسانه (گیگابایت)", "Media storage (GB)"),
    callMinutes: L("دقیقه تماس", "Call minutes"),
  })[k];

const statusLabel = (s: Invoice["status"], L: LFn) =>
  ({ unpaid: L("پرداخت‌نشده", "Unpaid"), paid: L("پرداخت‌شده", "Paid"), void: L("باطل", "Void") })[
    s
  ];

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );

/** Opens a printable invoice in a new window (print it, or save it as PDF). */
function printInvoice(inv: Invoice, seller: string, footer: string, lang: string, L: LFn) {
  const w = window.open("", "_blank");
  if (!w) return;
  const rtl = lang === "fa";
  const rows = inv.lines
    .map(
      (l) =>
        `<tr><td>${esc(lineLabel(l.kind, L))}</td><td>${amount(l.qty, lang)}</td><td>${amount(l.unit, lang)}</td><td>${amount(l.amount, lang)}</td></tr>`,
    )
    .join("");
  w.document
    .write(`<!doctype html><html lang="${lang}" dir="${rtl ? "rtl" : "ltr"}"><head><meta charset="utf-8">
<title>${esc(inv.number)}</title>
<style>
body{font-family:Vazirmatn,Tahoma,system-ui,sans-serif;color:#15172a;max-width:720px;margin:32px auto;padding:0 20px}
header{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #15172a;padding-bottom:14px}
h1{margin:0;font-size:22px} .muted{color:#666;font-size:13px;line-height:1.8}
table{width:100%;border-collapse:collapse;margin:22px 0} th,td{padding:9px 6px;border-bottom:1px solid #ddd;text-align:start}
th{font-size:13px;color:#555} tfoot td{font-weight:700;font-size:16px;border-bottom:0}
.st{display:inline-block;padding:3px 10px;border-radius:99px;font-size:12px;background:${inv.status === "paid" ? "#dff5ea;color:#0a7a4b" : "#fdecea;color:#b3261e"}}
footer{margin-top:28px;white-space:pre-wrap;font-size:13px;color:#444}
@media print{button{display:none}}
</style></head><body>
<header><div><h1>${esc(seller || L("صورتحساب", "Invoice"))}</h1><div class="muted">${esc(L("صورتحساب", "Invoice"))} ${esc(inv.number)}</div></div>
<div class="muted">${esc(L("برای", "To"))}: <b>${esc(inv.name)}</b><br>${esc(L("دوره", "Period"))}: ${esc(monthName(inv.month, lang))}<br>
${esc(L("تاریخ صدور", "Issued"))}: ${day(inv.issuedAt, lang)}<br>${esc(L("مهلت پرداخت", "Due"))}: ${day(inv.dueAt, lang)}<br>
<span class="st">${esc(statusLabel(inv.status, L))}${inv.paidAt ? " · " + day(inv.paidAt, lang) : ""}</span></div></header>
<table><thead><tr><th>${esc(L("شرح", "Item"))}</th><th>${esc(L("تعداد", "Qty"))}</th><th>${esc(L("فی", "Unit price"))}</th><th>${esc(L("مبلغ", "Amount"))}</th></tr></thead>
<tbody>${rows}</tbody><tfoot><tr><td colspan="3">${esc(L("جمع کل", "Total"))}</td><td>${amount(inv.total, lang)} ${esc(inv.currency)}</td></tr></tfoot></table>
${inv.note ? `<p class="muted">${esc(inv.note)}</p>` : ""}
${footer ? `<footer>${esc(footer)}</footer>` : ""}
<p><button onclick="print()">${esc(L("چاپ / ذخیره PDF", "Print / save as PDF"))}</button></p>
</body></html>`);
  w.document.close();
}

function TariffFields({ v, onChange }: { v: Tariff; onChange: (v: Tariff) => void }) {
  const L = useL();
  const field = (k: keyof Tariff, label: string, step = 1) => (
    <div className="field">
      <label>{label}</label>
      <input
        className="input"
        type="number"
        min={0}
        step={step}
        value={v[k]}
        onChange={(e) => onChange({ ...v, [k]: Math.max(0, +e.target.value) })}
      />
    </div>
  );
  return (
    <div className="form-grid">
      {field("base", L("هزینه ثابت ماهانه", "Monthly fee"))}
      {field("perAccount", L("هر حساب کاربری", "Per account"))}
      {field("freeAccounts", L("حساب رایگان در هزینه ثابت", "Accounts included in the fee"))}
      {field("perStorageGB", L("هر گیگابایت فضای رسانه", "Per GB of media"), 0.01)}
      {field("perCallMinute", L("هر دقیقه تماس", "Per call minute"), 0.01)}
    </div>
  );
}

function InvoiceTable({
  invoices,
  seller,
  footer,
  onStatus,
}: {
  invoices: Invoice[];
  seller: string;
  footer: string;
  onStatus?: (inv: Invoice, s: Invoice["status"]) => void;
}) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  if (invoices.length === 0)
    return <p style={{ padding: "8px 0" }}>{L("صورتحسابی نیست.", "No invoices.")}</p>;
  return (
    <div className="table-wrap">
      <table className="tbl">
        <thead>
          <tr>
            <th>{L("شماره", "Number")}</th>
            {onStatus && <th>{L("برند", "Brand")}</th>}
            <th>{L("دوره", "Period")}</th>
            <th>{L("مبلغ", "Amount")}</th>
            <th>{L("وضعیت", "Status")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {invoices.map((inv) => {
            const late = inv.status === "unpaid" && inv.dueAt < Date.now();
            return (
              <tr key={inv.id}>
                <td className="ltr" dir="ltr" style={{ whiteSpace: "nowrap" }}>
                  {inv.number}
                </td>
                {onStatus && <td>{inv.name}</td>}
                <td style={{ whiteSpace: "nowrap" }}>{monthName(inv.month, lang)}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {amount(inv.total, lang)} {inv.currency}
                </td>
                <td>
                  <span
                    className={`chip ${inv.status === "paid" ? "success" : inv.status === "void" ? "" : "danger"}`}
                  >
                    {late ? L("سررسید گذشته", "Overdue") : statusLabel(inv.status, L)}
                  </span>
                </td>
                <td style={{ whiteSpace: "nowrap", textAlign: "end" }}>
                  <button
                    className="btn btn-sm"
                    title={L("چاپ", "Print")}
                    onClick={() => printInvoice(inv, seller, footer, lang, L)}
                  >
                    <Icon name="doc" size={15} />
                  </button>
                  {onStatus && inv.status !== "paid" && (
                    <button className="btn btn-sm" onClick={() => onStatus(inv, "paid")}>
                      <Icon name="check" size={15} />
                      {L("پرداخت شد", "Paid")}
                    </button>
                  )}
                  {onStatus && inv.status === "paid" && (
                    <button className="btn btn-sm" onClick={() => onStatus(inv, "unpaid")}>
                      {L("برگشت", "Undo")}
                    </button>
                  )}
                  {onStatus && inv.status === "unpaid" && (
                    <button className="btn btn-sm" onClick={() => onStatus(inv, "void")}>
                      {L("باطل", "Void")}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The platform owner's billing page: tariff, issuing, and every brand's invoices. */
export function BillingPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [cfg, setCfg] = useState<BillingSettings | null>(null);
  const [list, setList] = useState<{ invoices: Invoice[]; unpaid: number } | null>(null);
  const [filter, setFilter] = useState("");
  const [month, setMonth] = useState(recentMonths(1, 1)[0]);
  const [busy, setBusy] = useState("");
  const fail = useCallback(
    (e: unknown) => useApp.getState().toast(errorText(lang, e), "error"),
    [lang],
  );
  const load = useCallback(() => {
    get<{ invoices: Invoice[]; unpaid: number; billing: BillingSettings }>(
      `/api/platform/invoices${filter ? `?status=${filter}` : ""}`,
    )
      .then((r) => {
        setList(r);
        setCfg((c) => c || r.billing);
      })
      .catch(fail);
  }, [filter, fail]);
  useEffect(load, [load]);

  if (!cfg || !list) return <span className="spinner" />;
  const save = async () => {
    setBusy("save");
    try {
      setCfg(await put<BillingSettings>("/api/platform/billing", cfg));
      useApp.getState().toast(L("ذخیره شد", "Saved"), "info");
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const issue = async (replace: boolean) => {
    setBusy("issue");
    try {
      const r = await post<{ issued: number }>("/api/platform/invoices", { month, replace });
      useApp
        .getState()
        .toast(
          L(`${amount(r.issued, lang)} صورتحساب صادر شد`, `${r.issued} invoice(s) issued`),
          "info",
        );
      load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const setStatus = (inv: Invoice, status: Invoice["status"]) =>
    patch<Invoice>(`/api/platform/invoices/${inv.id}`, { status }).then(load).catch(fail);

  return (
    <>
      <h1>{L("صورتحساب برندها", "Brand invoices")}</h1>
      <p className="lead">
        {L(
          "تعرفه را تعیین کنید تا صورتحساب هر برند از روی مصرف ماهانه‌اش ساخته شود. تعداد حساب‌ها و فضای رسانه هنگام صدور شمرده می‌شوند و دقیقه تماس از همان ماه.",
          "Set a tariff and each brand's invoice is worked out from its monthly usage. Accounts and media are counted when the invoice is issued; call minutes come from the month itself.",
        )}
      </p>

      <div className="stat-grid">
        <div className="stat">
          <div className="k">
            <Icon name="doc" size={15} />
            {L("پرداخت‌نشده", "Unpaid")}
          </div>
          <div className="v" style={{ fontSize: 22 }}>
            {amount(list.unpaid, lang)} {cfg.currency}
          </div>
        </div>
      </div>

      <div className="settings-section">
        <h2>{L("تعرفه پیش‌فرض", "Default tariff")}</h2>
        <p className="hint" style={{ marginBottom: 10 }}>
          {L(
            "برای برندی که تعرفه اختصاصی ندارد. هر قیمت صفر یعنی آن مورد حساب نمی‌شود.",
            "For brands without their own tariff. A zero price leaves that item out.",
          )}
        </p>
        <TariffFields v={cfg.default} onChange={(d) => setCfg({ ...cfg, default: d })} />
        <div className="form-grid">
          <div className="field">
            <label>{L("واحد پول", "Currency")}</label>
            <input
              className="input"
              value={cfg.currency}
              onChange={(e) => setCfg({ ...cfg, currency: e.target.value })}
            />
          </div>
          <div className="field">
            <label>{L("مهلت پرداخت (روز)", "Days to pay")}</label>
            <input
              className="input"
              type="number"
              min={1}
              max={90}
              value={cfg.dueDays}
              onChange={(e) => setCfg({ ...cfg, dueDays: +e.target.value })}
            />
          </div>
          <div className="field">
            <label>{L("نام صادرکننده", "Issued by")}</label>
            <input
              className="input"
              value={cfg.seller}
              onChange={(e) => setCfg({ ...cfg, seller: e.target.value })}
              placeholder="NeoAurora"
            />
          </div>
        </div>
        <div className="field">
          <label>{L("روش پرداخت (پایین صورتحساب)", "How to pay (printed at the bottom)")}</label>
          <textarea
            className="input"
            rows={3}
            value={cfg.footer}
            onChange={(e) => setCfg({ ...cfg, footer: e.target.value })}
          />
        </div>
        <div className="switch-row">
          <div className="grow">
            <div>{L("صدور خودکار", "Issue automatically")}</div>
            <div className="hint">
              {L(
                "اول هر ماه صورتحساب ماه قبل همه برندها صادر می‌شود.",
                "On the 1st of each month, last month's invoices are issued for every brand.",
              )}
            </div>
          </div>
          <Toggle checked={cfg.autoIssue} onChange={(v) => setCfg({ ...cfg, autoIssue: v })} />
        </div>
        <div style={{ paddingBottom: 14 }}>
          <button className="btn btn-primary" onClick={save} disabled={busy === "save"}>
            {busy === "save" ? <span className="spinner" /> : <Icon name="check" size={16} />}
            {L("ذخیره", "Save")}
          </button>
        </div>
      </div>

      <div className="settings-section">
        <h2>{L("صدور دستی", "Issue now")}</h2>
        <div className="toolbar" style={{ flexWrap: "wrap" }}>
          <select
            className="input"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            style={{ width: "auto" }}
          >
            {recentMonths(4).map((m) => (
              <option key={m} value={m}>
                {monthName(m, lang)}
              </option>
            ))}
          </select>
          <button className="btn btn-primary" onClick={() => issue(false)} disabled={!!busy}>
            <Icon name="plus" size={16} />
            {L("صدور برای همه برندها", "Issue for every brand")}
          </button>
          <button className="btn" onClick={() => issue(true)} disabled={!!busy}>
            <Icon name="rotate" size={16} />
            {L("محاسبه دوباره پرداخت‌نشده‌ها", "Recompute unpaid ones")}
          </button>
        </div>
      </div>

      <div className="settings-section">
        <div className="toolbar">
          <h2 style={{ flex: 1 }}>{L("صورتحساب‌ها", "Invoices")}</h2>
          <select
            className="input"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            style={{ width: "auto" }}
          >
            <option value="">{L("همه", "All")}</option>
            <option value="unpaid">{statusLabel("unpaid", L)}</option>
            <option value="paid">{statusLabel("paid", L)}</option>
            <option value="void">{statusLabel("void", L)}</option>
          </select>
        </div>
        <InvoiceTable
          invoices={list.invoices}
          seller={cfg.seller}
          footer={cfg.footer}
          onStatus={setStatus}
        />
      </div>
    </>
  );
}

/** A brand's tariff and what it owes for this month so far, inside the brand's detail. */
export function BrandPrice<T>({
  slug,
  price,
  onChange,
}: {
  slug: string;
  price?: Tariff | null;
  onChange: (t: T) => void;
}) {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [own, setOwn] = useState(!!price);
  const [v, setV] = useState<Tariff>(price || EMPTY);
  const [est, setEst] = useState<Invoice | null>(null);
  const [busy, setBusy] = useState(false);
  const loadEst = useCallback(() => {
    get<{ estimate: Invoice; price: Tariff; own: boolean }>(
      `/api/platform/tenants/${slug}/estimate`,
    )
      .then((r) => {
        setEst(r.estimate);
        if (!r.own) setV(r.price);
      })
      .catch(() => setEst(null));
  }, [slug]);
  useEffect(loadEst, [loadEst]);
  const save = async () => {
    setBusy(true);
    try {
      onChange(
        await patch<T>(
          `/api/platform/tenants/${slug}`,
          own ? { price: v } : { defaultPrice: true },
        ),
      );
      loadEst();
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ud-sec">
      <h4>{L("تعرفه و صورتحساب", "Tariff and billing")}</h4>
      {est && (
        <p style={{ margin: "0 0 10px" }}>
          {L("برآورد این ماه تا امروز:", "This month so far:")}{" "}
          <b>
            {amount(est.total, lang)} {est.currency}
          </b>
        </p>
      )}
      <div className="switch-row">
        <div className="grow">
          <div>{L("تعرفه اختصاصی", "Own tariff")}</div>
          <div className="hint">
            {L("خاموش: تعرفه پیش‌فرض پلتفرم", "Off: the platform's default tariff")}
          </div>
        </div>
        <Toggle checked={own} onChange={setOwn} />
      </div>
      {own && <TariffFields v={v} onChange={setV} />}
      <button className="btn" onClick={save} disabled={busy}>
        <Icon name="check" size={16} />
        {L("ذخیره تعرفه", "Save tariff")}
      </button>
    </div>
  );
}

/** A brand admin's view of the invoices of their own messenger. */
export function TenantBillingPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [data, setData] = useState<{ invoices: Invoice[]; seller: string; footer: string } | null>(
    null,
  );
  useEffect(() => {
    get<{ invoices: Invoice[]; seller: string; footer: string }>("/api/admin/invoices")
      .then(setData)
      .catch((e) => useApp.getState().toast(errorText(lang, e), "error"));
  }, [lang]);
  if (!data) return <span className="spinner" />;
  return (
    <>
      <h1>{L("صورتحساب‌ها", "Invoices")}</h1>
      <p className="lead">
        {L(
          "صورتحساب‌های ماهانه این سرویس. هر کدام را می‌توانید چاپ یا به PDF ذخیره کنید.",
          "This service's monthly invoices. Print any of them or save it as PDF.",
        )}
      </p>
      {data.footer && (
        <div className="settings-section">
          <h2>{L("روش پرداخت", "How to pay")}</h2>
          <p style={{ whiteSpace: "pre-wrap", paddingBottom: 12 }}>{data.footer}</p>
        </div>
      )}
      <div className="settings-section">
        <InvoiceTable invoices={data.invoices} seller={data.seller} footer={data.footer} />
      </div>
    </>
  );
}
