import { Intro } from "./app/Intro";
import { lazy, Suspense, useEffect, useState } from "react";
import { OAuthConsent } from "./app/OAuthConsent";
import { get, getToken, mediaUrl, setToken, setUnauthorizedHandler } from "./api";
import { AppShell } from "./app/AppShell";
import { isNightNow, useAppearance } from "./appearance";
import { LockScreen } from "./app/LockScreen";
import { useMedia, useTick } from "./app/hooks";
import { AuthScreen, SetupScreen } from "./auth/AuthScreens";
import { setIconSet } from "./components/Icon";
import { ActionSheet } from "./components/sheet";
import { Toasts } from "./components/ui";
import { useApp } from "./store";
import type { PublicConfig, User } from "./types";
import { connect, disconnect } from "./ws";
import "./call";
import { CropperHost } from "./app/AvatarCropper";

const AdminApp = lazy(() => import("./admin/AdminApp"));

/** Applies branding, language direction and theme to the document. */
function useDocumentTheme() {
  const config = useApp((s) => s.config);
  const lang = useApp((s) => s.lang);
  const theme = useApp((s) => s.theme);
  const userAccent = useAppearance((s) => s.accent);
  const night = useAppearance((s) => s.night);
  const nightFrom = useAppearance((s) => s.nightFrom);
  const nightTo = useAppearance((s) => s.nightTo);
  const prefersLight = useMedia("(prefers-color-scheme: light)");
  useTick(night ? 60_000 : 0); // the scheduled night starts and ends by the clock
  const resolved =
    theme === "auto"
      ? night
        ? isNightNow({ nightFrom, nightTo })
          ? "dark"
          : "light"
        : prefersLight
          ? "light"
          : "dark"
      : theme || "light";
  useEffect(() => {
    const root = document.documentElement;
    root.lang = lang || "fa";
    root.dir = lang === "en" ? "ltr" : "rtl";
    root.dataset.theme = resolved;
    // The site's (or brand's) template: aurora (styles/aurora.css), classic, glass or fluent
    // (styles/templates.css).
    root.dataset.template = config?.template || "classic";
    setIconSet(config?.template);
    // A color picked in Settings → Appearance wins over the server's brand color on this device.
    const accent = userAccent || config?.accentColor;
    if (accent) root.style.setProperty("--accent", accent);
    if (config?.appName) document.title = config.appName;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        "content",
        config?.template === "aurora"
          ? resolved === "light"
            ? "#dceaee"
            : "#060d17"
          : resolved === "light"
            ? "#dcdfe6"
            : "#0c0d10",
      );
  }, [config, lang, resolved, userAccent]);
}

function Scene() {
  const bg = useApp((s) => s.config?.backgroundMedia);
  return (
    <>
      <div
        className={`scene${bg ? " has-image" : ""}`}
        style={bg ? ({ "--bg-image": `url(${mediaUrl(bg)})` } as React.CSSProperties) : undefined}
      />
      {/* the moving light of the Aurora look (styles/aurora.css) */}
      <div className="sky" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
    </>
  );
}

export default function App() {
  const config = useApp((s) => s.config);
  const me = useApp((s) => s.me);
  const [bootError, setBootError] = useState(false);
  // Signed in, but the account is still being asked for: not yet the sign-in screen.
  const [booted, setBooted] = useState(() => !getToken());
  const isAdmin = location.pathname.startsWith("/admin");
  useDocumentTheme();

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setToken("");
      disconnect();
      useApp.setState({ me: null });
    });
    const boot = async () => {
      try {
        const cfg = await get<PublicConfig>("/api/config");
        useApp.getState().setConfig(cfg);
        try {
          localStorage.setItem("neochat.config", JSON.stringify(cfg));
        } catch {
          /* ignore */
        }
      } catch {
        // Offline start: use the last known config so cached chats can still be read.
        try {
          const cached = localStorage.getItem("neochat.config");
          if (cached) useApp.getState().setConfig(JSON.parse(cached));
          else setBootError(true);
        } catch {
          setBootError(true);
        }
      }
      if (getToken()) {
        try {
          useApp.getState().setMe(await get<User>("/api/me"));
        } catch (e) {
          // Network failure: keep the session and show cached data; 401 is handled above.
          if ((e as { status?: number }).status === 0) {
            const cachedMe = localStorage.getItem("neochat.me");
            if (cachedMe) useApp.getState().setMe(JSON.parse(cachedMe));
          }
        }
      }
    };
    boot().finally(() => setBooted(true));
  }, []);

  useEffect(() => {
    if (!me) return;
    try {
      localStorage.setItem("neochat.me", JSON.stringify(me));
    } catch {
      /* ignore */
    }
    connect();
  }, [me?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  let body: React.ReactNode;
  if (bootError && !config) {
    body = (
      <div className="auth">
        <div className="auth-card glass-window" style={{ textAlign: "center" }}>
          <h2>NeoChat</h2>
          <p style={{ color: "var(--text-2)" }}>
            Cannot reach the server · اتصال به سرور برقرار نشد
          </p>
          <button className="btn btn-primary" onClick={() => location.reload()}>
            ↻
          </button>
        </div>
      </div>
    );
  } else if (!config) {
    body = null;
  } else if (config.setupRequired) {
    body = <SetupScreen />;
  } else if (!me && !booted) {
    body = null;
  } else if (!me) {
    body = <AuthScreen />;
  } else if (location.pathname === "/oauth/authorize") {
    body = <OAuthConsent />;
  } else if (isAdmin) {
    body = (
      <Suspense fallback={null}>
        <AdminApp />
      </Suspense>
    );
  } else {
    body = (
      <>
        <AppShell />
        <LockScreen />
      </>
    );
  }

  return (
    <>
      <Scene />
      {body}
      {body && config && <Intro />}
      <Toasts />
      <ActionSheet />
      <CropperHost />
    </>
  );
}
