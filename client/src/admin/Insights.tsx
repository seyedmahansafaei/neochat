import { useEffect, useMemo, useState } from "react";
import { get, post } from "../api";
import { Icon } from "../components/Icon";
import { Avatar } from "../components/ui";
import { num } from "../format";
import { errorText } from "../i18n";
import { useApp } from "../store";
import { RoomDetail, UserDetail } from "./Details";
import { useL } from "./l10n";

type L = (fa: string, en: string) => string;

interface Point {
  day: string;
  messages: number;
  active: number;
  signups: number;
  calls: number;
}

export interface InsightsData {
  dau: number;
  wau: number;
  mau: number;
  users: number;
  new7d: number;
  new30d: number;
  messages7d: number;
  messages30d: number;
  series: Point[];
  heat: number[][];
  kinds: { key: string; count: number }[];
  topRooms: {
    id: number;
    type: string;
    title: string;
    avatar: string;
    members: number;
    messages: number;
  }[];
  topPeople: { id: number; name: string; username: string; avatar: string; messages: number }[];
  calls: { total: number; answered: number; video: number; minutes: number };
  security: Record<string, number>;
  features: Record<string, number>;
}

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);

/** Who uses the server and how: active people, 30-day trends, busy hours, top rooms and people. */
export function Insights() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [d, setD] = useState<InsightsData | null>(null);
  const [user, setUser] = useState(0);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const load = () =>
      get<InsightsData>("/api/admin/insights")
        .then(setD)
        .catch(() => {});
    load();
    const id = setInterval(load, 60000);
    return () => clearInterval(id);
  }, []);
  if (!d) return null;
  const n = (v: number) => num(v, lang);
  const P = (v: number) => num(v, lang) + (lang === "fa" ? "٪" : "%");
  const kpis = [
    { k: L("فعال امروز", "Active today"), v: n(d.dau), s: L("۲۴ ساعت گذشته", "last 24 hours") },
    { k: L("فعال هفته", "Active this week"), v: n(d.wau), s: L("۷ روز گذشته", "last 7 days") },
    { k: L("فعال ماه", "Active this month"), v: n(d.mau), s: L("۳۰ روز گذشته", "last 30 days") },
    {
      k: L("ماندگاری", "Stickiness"),
      v: P(pct(d.dau, d.mau)),
      s: L("فعال امروز از فعال ماه", "daily of monthly active"),
    },
    {
      k: L("عضو جدید", "New people"),
      v: n(d.new7d),
      s: L(`${n(d.new30d)} در ۳۰ روز`, `${n(d.new30d)} in 30 days`),
    },
    {
      k: L("پیام در هفته", "Messages a week"),
      v: n(d.messages7d),
      s: L(`${n(d.messages30d)} در ۳۰ روز`, `${n(d.messages30d)} in 30 days`),
    },
  ];
  return (
    <>
      <h2 className="ins-title">{L("فعالیت", "Activity")}</h2>
      <div className="stat-grid ins-kpis">
        {kpis.map((t) => (
          <div className="stat" key={t.k}>
            <div className="k">{t.k}</div>
            <div className="v">{t.v}</div>
            <div className="s">{t.s}</div>
          </div>
        ))}
      </div>
      <Trend series={d.series} L={L} />
      <div className="ins-cols">
        <Heat heat={d.heat} L={L} />
        <Kinds kinds={d.kinds} L={L} />
      </div>
      <div className="ins-cols">
        <div className="chart-card">
          <h3>{L("گروه‌ها و کانال‌های پرکار هفته", "Busiest groups and channels this week")}</h3>
          {d.topRooms.length === 0 && (
            <div className="ins-empty">{L("هنوز خبری نیست", "Nothing yet")}</div>
          )}
          {d.topRooms.map((r, i) => (
            <button className="rank" key={r.id} onClick={() => setRoom(r.id)}>
              <span className="pos">{n(i + 1)}</span>
              <Avatar id={r.id} name={r.title} media={r.avatar} size={34} squircle />
              <span className="grow">
                <b>{r.title}</b>
                <small>
                  {r.type === "channel" ? L("کانال", "Channel") : L("گروه", "Group")} ·{" "}
                  {L(`${n(r.members)} عضو`, `${n(r.members)} members`)}
                </small>
              </span>
              <span className="cnt">{n(r.messages)}</span>
            </button>
          ))}
        </div>
        <div className="chart-card">
          <h3>{L("فعال‌ترین کاربران هفته", "Most active people this week")}</h3>
          {d.topPeople.length === 0 && (
            <div className="ins-empty">{L("هنوز خبری نیست", "Nothing yet")}</div>
          )}
          {d.topPeople.map((p, i) => (
            <button className="rank" key={p.id} onClick={() => setUser(p.id)}>
              <span className="pos">{n(i + 1)}</span>
              <Avatar id={p.id} name={p.name} media={p.avatar} size={34} />
              <span className="grow">
                <b>{p.name}</b>
                <small className="ltr">@{p.username}</small>
              </span>
              <span className="cnt">{n(p.messages)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="ins-cols three">
        <div className="chart-card">
          <h3>
            <Icon name="phone" size={15} /> {L("تماس‌های هفته", "Calls this week")}
          </h3>
          <div className="kv-list">
            <Row k={L("همه", "All")} v={n(d.calls.total)} />
            <Row
              k={L("جواب داده‌شده", "Answered")}
              v={`${n(d.calls.answered)} · ${P(pct(d.calls.answered, d.calls.total))}`}
            />
            <Row
              k={L("تصویری", "Video")}
              v={`${n(d.calls.video)} · ${P(pct(d.calls.video, d.calls.total))}`}
            />
            <Row k={L("دقیقه گفتگو", "Minutes talked")} v={n(d.calls.minutes)} />
            <Row k={L("تماس گروهی", "Group calls")} v={n(d.features.groupCalls7d || 0)} />
          </div>
        </div>
        <div className="chart-card">
          <h3>
            <Icon name="shield" size={15} /> {L("امنیت", "Security")}
          </h3>
          <div className="kv-list">
            <Row
              k={L("تأیید دو مرحله‌ای", "Two-step verification")}
              v={`${n(d.security.twoFactor)} · ${P(pct(d.security.twoFactor, d.users))}`}
            />
            <Row k={L("با کلید عبور", "With a passkey")} v={n(d.security.passkeys)} />
            <Row k={L("دستگاه‌های وارد شده", "Signed-in devices")} v={n(d.security.sessions)} />
            <Row k={L("مدیران", "Admins")} v={n(d.security.admins)} />
            <Row k={L("مسدود", "Suspended")} v={n(d.security.banned)} />
            <Row
              k={L("گزارش باز", "Open reports")}
              v={n(d.security.openReports)}
              alert={d.security.openReports > 0}
            />
          </div>
        </div>
        <div className="chart-card">
          <h3>
            <Icon name="sliders" size={15} /> {L("استفاده از امکانات", "Features in use")}
          </h3>
          <div className="kv-list">
            <Row k={L("استوری فعال", "Live stories")} v={n(d.features.stories)} />
            <Row k={L("چت مخفی فعال", "Active secret chats")} v={n(d.features.secretChats)} />
            <Row k={L("نظرسنجی در ماه", "Polls this month")} v={n(d.features.polls30d)} />
            <Row
              k={L("پست کانال در ماه", "Channel posts this month")}
              v={n(d.features.channelsPosts)}
            />
            <Row k={L("بسته استیکر", "Sticker packs")} v={n(d.features.stickerPacks)} />
            <Row k={L("گیف", "GIFs")} v={n(d.features.gifs)} />
            <Row k={L("موضوع انجمن", "Forum topics")} v={n(d.features.forumTopics)} />
            <Row k={L("ربات", "Bots")} v={n(d.features.bots || 0)} />
          </div>
        </div>
      </div>
      {user > 0 && <UserDetail id={user} onClose={() => setUser(0)} />}
      {room > 0 && <RoomDetail id={room} onClose={() => setRoom(0)} />}
    </>
  );
}

function Row({ k, v, alert }: { k: string; v: string; alert?: boolean }) {
  return (
    <div className={`kv-row${alert ? " alert" : ""}`}>
      <span>{k}</span>
      <b>{v}</b>
    </div>
  );
}

type Metric = "messages" | "active" | "signups" | "calls";

/** A 30-day line with a soft area under it; hover or touch a day to read its number. */
function Trend({ series, L }: { series: Point[]; L: L }) {
  const lang = useApp((s) => s.lang);
  const [metric, setMetric] = useState<Metric>("messages");
  const [hover, setHover] = useState(-1);
  const values = series.map((p) => p[metric]);
  const max = Math.max(1, ...values);
  const W = 600;
  const H = 160;
  const x = (i: number) => (i / Math.max(1, series.length - 1)) * W;
  const y = (v: number) => H - (v / max) * (H - 12) - 2;
  const line = values
    .map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`)
    .join("");
  const area = `${line}L${W},${H}L0,${H}Z`;
  const fmt = useMemo(
    () =>
      new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
        month: "short",
        day: "numeric",
      }),
    [lang],
  );
  const total = values.reduce((a, b) => a + b, 0);
  const metrics: [Metric, string][] = [
    ["messages", L("پیام", "Messages")],
    ["active", L("نویسنده فعال", "Active senders")],
    ["signups", L("ثبت‌نام", "Sign-ups")],
    ["calls", L("تماس", "Calls")],
  ];
  const h = hover >= 0 ? series[hover] : null;
  return (
    <div className="chart-card trend-card">
      <div className="trend-head">
        <h3>{L("۳۰ روز گذشته", "Last 30 days")}</h3>
        <div className="seg">
          {metrics.map(([id, label]) => (
            <button key={id} aria-pressed={metric === id} onClick={() => setMetric(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="trend-read">
        <b>{num(h ? h[metric] : total, lang)}</b>
        <span>{h ? fmt.format(new Date(h.day)) : L("مجموع ۳۰ روز", "30-day total")}</span>
      </div>
      <div className="trend" dir="ltr" onPointerLeave={() => setHover(-1)}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <path className="area" d={area} />
          <path className="line" d={line} vectorEffect="non-scaling-stroke" />
          {hover >= 0 && (
            <line
              className="cursor"
              x1={x(hover)}
              x2={x(hover)}
              y1={0}
              y2={H}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {hover >= 0 && (
          <i
            className="dot"
            style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(values[hover]) / H) * 100}%` }}
          />
        )}
        <div className="hit">
          {series.map((p, i) => (
            <span
              key={p.day}
              onPointerEnter={() => setHover(i)}
              onPointerDown={() => setHover(i)}
            />
          ))}
        </div>
      </div>
      <div className="trend-axis" dir="ltr">
        <span>{series[0] && fmt.format(new Date(series[0].day))}</span>
        <span>{series[15] && fmt.format(new Date(series[15].day))}</span>
        <span>{series[29] && fmt.format(new Date(series[29].day))}</span>
      </div>
    </div>
  );
}

/** Messages by weekday and hour, the last 30 days: when people are here. */
function Heat({ heat, L }: { heat: number[][]; L: L }) {
  const lang = useApp((s) => s.lang);
  const max = Math.max(1, ...heat.flat());
  const names = useMemo(() => {
    const f = new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", { weekday: "short" });
    // 4 Jan 1970 was a Sunday.
    return Array.from({ length: 7 }, (_, i) => f.format(new Date(Date.UTC(1970, 0, 4 + i, 12))));
  }, [lang]);
  const order = lang === "fa" ? [6, 0, 1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 0];
  let best = [0, 0];
  heat.forEach((row, d) => row.forEach((v, h) => v > heat[best[0]][best[1]] && (best = [d, h])));
  const peak = heat[best[0]]?.[best[1]] || 0;
  return (
    <div className="chart-card">
      <h3>{L("ساعت‌های شلوغ", "Busy hours")}</h3>
      <div className="heat" dir="ltr">
        {order.map((d) => (
          <div className="heat-row" key={d}>
            <span className="wd">{names[d]}</span>
            {heat[d].map((v, h) => (
              <i
                key={h}
                title={`${names[d]} ${h}:00 · ${v}`}
                style={{ opacity: v ? 0.15 + (v / max) * 0.85 : 1 }}
                className={v ? "on" : ""}
              />
            ))}
          </div>
        ))}
        <div className="heat-row hours">
          <span className="wd" />
          {Array.from({ length: 24 }, (_, h) => (
            <em key={h}>{h % 6 === 0 ? num(h, lang) : ""}</em>
          ))}
        </div>
      </div>
      {peak > 0 && (
        <p className="ins-note">
          {L(
            `شلوغ‌ترین زمان: ${names[best[0]]} ساعت ${num(best[1], lang)}`,
            `Busiest: ${names[best[0]]} at ${best[1]}:00`,
          )}
        </p>
      )}
    </div>
  );
}

const kindLabel = (k: string, L: L) =>
  ({
    text: L("متن", "Text"),
    image: L("عکس", "Photo"),
    video: L("ویدیو", "Video"),
    file: L("فایل", "File"),
    voice: L("پیام صوتی", "Voice"),
    audio: L("موسیقی", "Music"),
    round: L("ویدیو دایره‌ای", "Round video"),
    sticker: L("استیکر", "Sticker"),
    gif: L("گیف", "GIF"),
    poll: L("نظرسنجی", "Poll"),
    todo: L("چک‌لیست", "Checklist"),
    location: L("موقعیت", "Location"),
    contact: L("مخاطب", "Contact"),
    call: L("تماس", "Call"),
    locked: L("پیام پولی/قفل", "Locked"),
  })[k] || k;

function Kinds({ kinds, L }: { kinds: InsightsData["kinds"]; L: L }) {
  const lang = useApp((s) => s.lang);
  const total = kinds.reduce((a, k) => a + k.count, 0);
  const max = Math.max(1, ...kinds.map((k) => k.count));
  return (
    <div className="chart-card">
      <h3>{L("نوع پیام‌ها در ماه", "What people send, this month")}</h3>
      {kinds.length === 0 && (
        <div className="ins-empty">{L("هنوز پیامی نیست", "No messages yet")}</div>
      )}
      {kinds.slice(0, 9).map((k) => (
        <div className="sc-row" key={k.key}>
          <span className="grow">{kindLabel(k.key, L)}</span>
          <span className="sc-meter wide">
            <i style={{ width: `${(k.count / max) * 100}%` }} />
          </span>
          <span className="ins-num">
            {num(pct(k.count, total), lang)}
            {lang === "fa" ? "٪" : "%"}
          </span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------- announcements

interface AuditEntry {
  id: number;
  action: string;
  target: string;
  detail?: Record<string, unknown>;
  at: number;
  actor: string;
  username: string;
}

/** A message from the server's own "NeoChat" account to everyone, like a service notice. */
export function AnnouncePage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const appName = useApp((s) => s.config?.appName) || "NeoChat";
  const [text, setText] = useState("");
  const [days, setDays] = useState(0);
  const [busy, setBusy] = useState(false);
  const [past, setPast] = useState<AuditEntry[]>([]);
  const load = () =>
    get<AuditEntry[]>("/api/admin/audit")
      .then((l) => setPast(l.filter((e) => e.action === "broadcast")))
      .catch(() => {});
  useEffect(() => {
    load();
  }, []);
  const send = async () => {
    if (!confirm(L("این پیام برای همه فرستاده شود؟", "Send this to everyone?"))) return;
    setBusy(true);
    try {
      const r = await post<{ sent: number }>("/api/admin/broadcast", { text, activeDays: days });
      useApp
        .getState()
        .toast(
          L(`برای ${num(r.sent, lang)} نفر فرستاده شد`, `Sent to ${num(r.sent, lang)} people`),
        );
      setText("");
      load();
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h1>{L("اطلاعیه", "Announcements")}</h1>
      <p className="lead">
        {L(
          `پیامی از طرف حساب رسمی «${appName}» به گفتگوی خصوصی همه می‌رسد.`,
          `A message from the official “${appName}” account arrives in everyone's private chats.`,
        )}
      </p>
      <div className="chart-card announce">
        <textarea
          className="input"
          rows={5}
          value={text}
          maxLength={4000}
          placeholder={L("متن اطلاعیه…", "Write the announcement…")}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="announce-bar">
          <div className="seg">
            {[
              [0, L("همه", "Everyone")],
              [7, L("فعال در ۷ روز", "Active in 7 days")],
              [30, L("فعال در ۳۰ روز", "Active in 30 days")],
            ].map(([v, label]) => (
              <button key={v} aria-pressed={days === v} onClick={() => setDays(v as number)}>
                {label}
              </button>
            ))}
          </div>
          <button className="btn btn-primary" disabled={!text.trim() || busy} onClick={send}>
            <Icon name="send" size={16} className="flip-rtl" />
            {L("فرستادن", "Send")}
          </button>
        </div>
      </div>
      {past.length > 0 && (
        <div className="chart-card">
          <h3>{L("اطلاعیه‌های قبلی", "Earlier announcements")}</h3>
          {past.map((e) => (
            <div className="audit-row" key={e.id}>
              <span className="grow">{e.target}</span>
              <span className="muted">
                {L(
                  `${num(Number(e.detail?.sent || 0), lang)} نفر`,
                  `${num(Number(e.detail?.sent || 0), lang)} people`,
                )}
              </span>
              <span className="muted">{stamp(e.at, lang)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

const stamp = (ts: number, lang: string) =>
  new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ts));

const actionLabel = (a: string, L: L) =>
  ({
    user_update: L("ویرایش حساب", "Account edited"),
    user_delete: L("حذف حساب", "Account deleted"),
    user_signout: L("خروج از همه دستگاه‌ها", "Signed out everywhere"),
    user_reset2fa: L("خاموش کردن تأیید دو مرحله‌ای", "Two-step turned off"),
    user_removePasskeys: L("حذف کلیدهای عبور", "Passkeys removed"),
    room_delete: L("حذف گروه/کانال", "Room deleted"),
    room_owner: L("تغییر مالک", "Owner changed"),
    settings: L("تغییر تنظیمات", "Settings changed"),
    invite_create: L("ساخت کد دعوت", "Invite created"),
    invite_delete: L("حذف کد دعوت", "Invite deleted"),
    ad_save: L("ذخیره تبلیغ", "Ad saved"),
    ad_delete: L("حذف تبلیغ", "Ad deleted"),
    broadcast: L("اطلاعیه", "Announcement"),
    storage_cleanup: L("پاک‌سازی فایل‌ها", "Storage cleanup"),
    report_dismiss: L("رد گزارش", "Report dismissed"),
    report_delete_message: L("حذف پیام گزارش‌شده", "Reported message removed"),
    report_ban_user: L("مسدود کردن از گزارش", "Suspended from a report"),
    report_delete_chat: L("حذف روم از گزارش", "Room removed from a report"),
  })[a] || a;

function detailText(e: AuditEntry, L: L) {
  const d = e.detail;
  if (!d) return "";
  const parts: string[] = [];
  if (typeof d.banned === "boolean")
    parts.push(d.banned ? L("مسدود", "suspended") : L("رفع مسدودی", "unsuspended"));
  if (typeof d.admin === "boolean")
    parts.push(d.admin ? L("مدیر شد", "made admin") : L("حذف مدیر", "admin removed"));
  if (typeof d.verified === "boolean")
    parts.push(
      d.verified ? L("تیک آبی گرفت", "verified") : L("تیک آبی برداشته شد", "tick removed"),
    );
  if (typeof d.quotaMB === "number") parts.push(L(`سهمیه ${d.quotaMB}MB`, `quota ${d.quotaMB} MB`));
  if (typeof d.name === "string") parts.push(L(`نام: ${d.name}`, `name: ${d.name}`));
  if (d.password) parts.push(L("رمز تازه", "new password"));
  if (typeof d.files === "number") parts.push(L(`${d.files} فایل`, `${d.files} files`));
  return parts.join(" · ");
}

/** Every admin action, newest first: who did what to which account, room or setting. */
export function AuditPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [list, setList] = useState<AuditEntry[] | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    get<AuditEntry[]>("/api/admin/audit")
      .then(setList)
      .catch(() => setList([]));
  }, []);
  const shown = (list || []).filter(
    (e) =>
      !q ||
      [e.actor, e.username, e.target, actionLabel(e.action, L)].some((v) =>
        v.toLowerCase().includes(q.toLowerCase()),
      ),
  );
  return (
    <>
      <h1>{L("گزارش کار مدیران", "Admin log")}</h1>
      <p className="lead">
        {L("هر کاری که مدیران سرور انجام داده‌اند.", "Everything server admins have done.")}
      </p>
      <div className="toolbar">
        <input
          className="input"
          style={{ maxWidth: 320 }}
          value={q}
          placeholder={L("جستجو", "Search")}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div className="table-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>{L("زمان", "When")}</th>
              <th>{L("مدیر", "Admin")}</th>
              <th>{L("کار", "Action")}</th>
              <th>{L("روی", "On")}</th>
              <th>{L("جزئیات", "Details")}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((e) => (
              <tr key={e.id}>
                <td style={{ whiteSpace: "nowrap", fontSize: 13 }}>{stamp(e.at, lang)}</td>
                <td>
                  {e.actor}
                  <div className="ltr muted" style={{ fontSize: 12, textAlign: "start" }}>
                    @{e.username}
                  </div>
                </td>
                <td>
                  <span className="chip">{actionLabel(e.action, L)}</span>
                </td>
                <td style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis" }}>
                  {e.target}
                </td>
                <td className="muted" style={{ fontSize: 13 }}>
                  {detailText(e, L)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list && shown.length === 0 && (
          <div className="empty">{L("چیزی ثبت نشده", "Nothing logged yet")}</div>
        )}
      </div>
    </>
  );
}
