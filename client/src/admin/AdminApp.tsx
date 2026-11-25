import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { BrandLogo } from "../components/ui";
import { useMedia } from "../app/hooks";
import { useApp } from "../store";
import "./admin.css";
import { AdsPage } from "./AdsPage";
import { DashboardPage, SystemPage } from "./DashboardPage";
import { useL } from "./l10n";
import { COPYRIGHT } from "../ads";
import { InvitesPage, RoomsPage, UsersPage } from "./ManagePages";
import { SettingsPage } from "./SettingsPage";
import { TlsPage } from "./TlsPage";
import { ReportsPage } from "./ReportsPage";
import { AnnouncePage, AuditPage } from "./Insights";
import { OidcPage } from "./OidcPage";
import { BackupPage } from "./BackupPage";
import { OutboundPage } from "./OutboundPage";
import { PlatformPage } from "./PlatformPage";
import { BillingPage, TenantBillingPage } from "./BillingPage";
import { get } from "../api";

type Page =
  | "dashboard"
  | "users"
  | "reports"
  | "rooms"
  | "announce"
  | "ads"
  | "invites"
  | "branding"
  | "access"
  | "limits"
  | "calls"
  | "ssl"
  | "outbound"
  | "system"
  | "backup"
  | "oidc"
  | "audit"
  | "platform"
  | "invoices"
  | "billing";

interface NavItem {
  id: Page;
  icon: string;
  label: string;
  hint?: string;
}

/** The admin panel is one screen with a grouped sidebar on computers; on phones the groups become a
 *  settings-style home list and every section opens as its own screen with a back button, so the
 *  phone's back gesture and the browser's back button both return to the list. */
const PHONE_ADMIN = "(max-width: 900px)";

function pageFromHash(): Page | null {
  const h = location.hash.slice(1);
  return (h as Page) || null;
}

export default function AdminApp() {
  const L = useL();
  const me = useApp((s) => s.me);
  const config = useApp((s) => s.config);
  const phone = useMedia(PHONE_ADMIN);
  const [hashPage, setHashPage] = useState<Page | null>(pageFromHash);
  const [dir, setDir] = useState<"push" | "pop">("push");
  const scroller = useRef<HTMLDivElement>(null);
  // The platform owner (main site only) also manages the brands running on this server.
  // Other admins of the main site see the section too, with who the owner is, so it never just vanishes.
  const [plat, setPlat] = useState<{ owner: boolean; ownerName: string } | null>(null);
  const owner = !!plat?.owner;
  const tenant = !!config?.tenant;
  useEffect(() => {
    if (!me?.isAdmin || tenant) return;
    get<{ owner: boolean; ownerName: string }>("/api/platform/me")
      .then(setPlat)
      .catch(() => setPlat(null));
  }, [me?.isAdmin, tenant]);

  useEffect(() => {
    const onNav = () => {
      setDir("pop");
      setHashPage(pageFromHash());
    };
    window.addEventListener("popstate", onNav);
    window.addEventListener("hashchange", onNav);
    return () => {
      window.removeEventListener("popstate", onNav);
      window.removeEventListener("hashchange", onNav);
    };
  }, []);

  const page: Page | null = hashPage ?? (phone ? null : "dashboard");

  const go = (p: Page) => {
    setDir("push");
    setHashPage(p);
    if (phone) history.pushState({ adminPage: p }, "", `#${p}`);
    else history.replaceState(history.state, "", `#${p}`);
    scroller.current?.scrollTo({ top: 0 });
  };
  const back = () => {
    setDir("pop");
    if (history.state?.adminPage) {
      history.back();
      return;
    }
    history.replaceState(null, "", location.pathname + location.search);
    setHashPage(null);
  };

  // Swipe from the leading edge goes back, like the messenger's own screens.
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const rtl = document.documentElement.dir === "rtl";
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    const edge = rtl ? innerWidth - t.clientX : t.clientX;
    swipe.current = edge < 28 ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const s = swipe.current;
    swipe.current = null;
    if (!s) return;
    const t = e.changedTouches[0];
    const dx = (t.clientX - s.x) * (rtl ? -1 : 1);
    if (dx > 80 && Math.abs(t.clientY - s.y) < 60) back();
  };

  if (!me?.isAdmin) {
    return (
      <div className="auth">
        <div className="auth-card glass-window" style={{ textAlign: "center" }}>
          <h2>{L("دسترسی ندارید", "Access denied")}</h2>
          <p style={{ color: "var(--text-2)" }}>
            {L("این بخش فقط برای مدیران سرور است.", "This area is for server administrators only.")}
          </p>
          <a className="btn btn-primary" href="/">
            {L("بازگشت به پیام‌رسان", "Back to messenger")}
          </a>
        </div>
      </div>
    );
  }

  // A brand's admin manages its own messenger; the machine itself (certificates, outbound,
  // backups, system) belongs to the main site.
  const mainOnly: Page[] = ["ssl", "outbound", "backup", "system"];
  const allGroups: { title: string; items: NavItem[] }[] = [
    ...(plat
      ? [
          {
            title: L("پلتفرم", "Platform"),
            items: [
              {
                id: "platform" as Page,
                icon: "grid-qr",
                label: L("برندها", "Brands"),
                hint: L("پیام‌رسان اختصاصی برای هر مشتری", "A dedicated messenger per customer"),
              },
              ...(owner
                ? [
                    {
                      id: "invoices" as Page,
                      icon: "doc",
                      label: L("صورتحساب برندها", "Brand invoices"),
                      hint: L("تعرفه، صدور و پرداخت", "Tariff, issuing and payments"),
                    },
                  ]
                : []),
            ],
          },
        ]
      : []),
    {
      title: L("نمای کلی", "Overview"),
      items: [
        {
          id: "dashboard",
          icon: "dashboard",
          label: L("داشبورد", "Dashboard"),
          hint: L("آمار و فعالیت", "Stats and activity"),
        },
        { id: "audit", icon: "clock", label: L("گزارش کار مدیران", "Admin log") },
      ],
    },
    {
      title: L("جامعه", "Community"),
      items: [
        { id: "users", icon: "users", label: L("کاربران", "Users") },
        { id: "reports", icon: "alert", label: L("گزارش‌ها", "Reports") },
        { id: "rooms", icon: "group", label: L("گروه‌ها و کانال‌ها", "Groups & channels") },
        { id: "announce", icon: "megaphone", label: L("اطلاعیه", "Announcements") },
        { id: "invites", icon: "ticket", label: L("کدهای دعوت", "Invite codes") },
      ],
    },
    {
      title: L("برند و درآمد", "Brand & revenue"),
      items: [
        { id: "branding", icon: "palette", label: L("برندینگ", "Branding") },
        { id: "ads", icon: "ad", label: L("تبلیغات", "Advertising") },
        ...(tenant
          ? [{ id: "billing" as Page, icon: "doc", label: L("صورتحساب‌ها", "Invoices") }]
          : []),
      ],
    },
    {
      title: L("دسترسی", "Access"),
      items: [
        { id: "access", icon: "shield", label: L("ثبت‌نام و امنیت", "Registration & security") },
        { id: "oidc", icon: "user-plus", label: L("ورود با نئوچت", "Sign in with NeoChat") },
      ],
    },
    {
      title: L("سرور و شبکه", "Server & network"),
      items: [
        {
          id: "ssl",
          icon: "globe",
          label: L("دامنه‌ها و SSL", "Domains & SSL"),
          hint: L("دامنه‌های اضافه و گواهی", "Extra domains and certificates"),
        },
        { id: "calls", icon: "phone", label: L("تماس و شبکه", "Calls & network") },
        {
          id: "outbound",
          icon: "compass",
          label: L("خروجی بین‌الملل", "International outbound"),
          hint: L("پروکسی و v2ray", "Proxy and v2ray"),
        },
        { id: "limits", icon: "sliders", label: L("محدودیت‌ها و ذخیره‌سازی", "Limits & storage") },
      ],
    },
    {
      title: L("نگهداری", "Maintenance"),
      items: [
        {
          id: "backup",
          icon: "database",
          label: L("پشتیبان و انتقال", "Backup & migration"),
          hint: L("انتقال به سرور جدید", "Move to a new server"),
        },
        { id: "system", icon: "server", label: L("سیستم", "System") },
      ],
    },
  ];
  const groups = allGroups
    .map((g) => ({ ...g, items: g.items.filter((n) => !(tenant && mainOnly.includes(n.id))) }))
    .filter((g) => g.items.length > 0);
  const all = groups.flatMap((g) => g.items);
  const current = all.find((n) => n.id === page);

  const content = page && (
    <div className="adm-page" key={page}>
      {page === "dashboard" && <DashboardPage />}
      {page === "users" && <UsersPage />}
      {page === "reports" && <ReportsPage />}
      {page === "rooms" && <RoomsPage />}
      {page === "ads" && <AdsPage />}
      {page === "invites" && <InvitesPage />}
      {(page === "branding" || page === "access" || page === "limits" || page === "calls") && (
        <SettingsPage section={page} />
      )}
      {page === "ssl" && <TlsPage />}
      {page === "outbound" && <OutboundPage />}
      {page === "system" && <SystemPage />}
      {page === "backup" && <BackupPage />}
      {page === "announce" && <AnnouncePage />}
      {page === "audit" && <AuditPage />}
      {page === "oidc" && <OidcPage />}
      {page === "platform" && owner && <PlatformPage />}
      {page === "platform" && plat && !owner && (
        <>
          <h1>{L("برندها و پلتفرم", "Brands & platform")}</h1>
          <div className="settings-section">
            <p style={{ padding: "12px 0 6px" }}>
              {L(
                `ساخت و مدیریت برندها فقط با مالک پلتفرم است: ${plat.ownerName ? `حساب «${plat.ownerName}»` : "اولین مدیر سایت"}. شما با حساب «${me?.username}» وارد شده‌اید.`,
                `Only the platform owner creates and manages brands: ${plat.ownerName ? `the account “${plat.ownerName}”` : "the site's first admin"}. You are signed in as “${me?.username}”.`,
              )}
            </p>
            <p style={{ paddingBottom: 8 }}>
              {L(
                "برای اینکه این حساب مالک پلتفرم شود، روی سرور اجرا کنید و بعد دوباره وارد پنل شوید:",
                "To make this account the platform owner, run this on the server, then open the panel again:",
              )}
            </p>
            <div className="cmd-box" dir="ltr">
              <code>sudo neochat platform-owner {me?.username}</code>
            </div>
          </div>
        </>
      )}
      {page === "invoices" && owner && <BillingPage />}
      {page === "billing" && tenant && <TenantBillingPage />}
      {!current && <p className="lead">{L("این بخش پیدا نشد.", "This section was not found.")}</p>}
    </div>
  );

  if (phone) {
    return (
      <div className="adm-phone" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
        <header className="adm-bar">
          {page ? (
            <button className="adm-back" onClick={back} aria-label={L("بازگشت", "Back")}>
              <Icon name="back" size={22} className="flip-rtl" />
              <span>{L("مدیریت", "Admin")}</span>
            </button>
          ) : (
            <a
              className="adm-back"
              href="/"
              aria-label={L("بازگشت به پیام‌رسان", "Back to messenger")}
            >
              <Icon name="back" size={22} className="flip-rtl" />
              <span>{L("پیام‌رسان", "Messenger")}</span>
            </a>
          )}
          <h1>{page ? current?.label : L("پنل مدیریت", "Admin panel")}</h1>
          <span className="adm-bar-end" />
        </header>
        <div className={`adm-scroll adm-${dir}`} ref={scroller} key={page || "home"}>
          {page ? (
            content
          ) : (
            <div className="adm-home">
              <div className="adm-hero">
                <BrandLogo size={56} />
                <div className="grow">
                  <b>{config?.appName}</b>
                  <span>
                    {me.displayName || me.username} · {L("مدیر سرور", "Server admin")}
                  </span>
                </div>
              </div>
              {groups.map((g) => (
                <section key={g.title} className="adm-group">
                  <h2>{g.title}</h2>
                  <div className="adm-list">
                    {g.items.map((n) => (
                      <button key={n.id} className="adm-row" onClick={() => go(n.id)}>
                        <span className="ic">
                          <Icon name={n.icon} size={18} />
                        </span>
                        <span className="grow">
                          <b>{n.label}</b>
                          {n.hint && <small>{n.hint}</small>}
                        </span>
                        <Icon name="forward" size={16} className="chev flip-rtl" />
                      </button>
                    ))}
                  </div>
                </section>
              ))}
              <a className="adm-row adm-exit" href="/">
                <span className="ic">
                  <Icon name="chat" size={18} />
                </span>
                <span className="grow">
                  <b>{L("بازگشت به پیام‌رسان", "Back to messenger")}</b>
                </span>
              </a>
              <p className="copyright">{COPYRIGHT}</p>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="admin-shell">
      <div className="admin-window glass-window">
        <nav className="pane panel admin-nav">
          <div className="brand">
            <BrandLogo size={40} />
            <div>
              <b>{config?.appName}</b>
              <span>{L("پنل مدیریت", "Admin panel")}</span>
            </div>
          </div>
          {groups.map((g) => (
            <div key={g.title} className="nav-group">
              <h3>{g.title}</h3>
              {g.items.map((n) => (
                <button
                  key={n.id}
                  className="side-item"
                  aria-current={page === n.id}
                  onClick={() => go(n.id)}
                >
                  <span className="ic">
                    <Icon name={n.icon} size={18} />
                  </span>
                  <span className="grow">{n.label}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="spacer" style={{ flex: 1 }} />
          <a className="side-item" href="/" style={{ color: "var(--text)" }}>
            <span className="ic">
              <Icon name="chat" size={18} />
            </span>
            <span className="grow">{L("بازگشت به پیام‌رسان", "Back to messenger")}</span>
          </a>
          <p className="copyright">{COPYRIGHT}</p>
        </nav>
        <main className="pane panel admin-main" ref={scroller}>
          {content}
        </main>
      </div>
    </div>
  );
}
