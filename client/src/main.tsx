import { registerServiceWorker } from "./update";
import { isIOS, isStandalone } from "./pwa";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installMotion } from "./motion";
import { setToken } from "./api";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/app.css";
import "./styles/mobile.css";
import "./styles/calls.css";
import "./styles/motion.css";
import "./styles/callfx.css";
import "./styles/appearance.css";
import "./styles/stories.css";
import "./styles/templates.css";
import "./styles/aurora.css";

// A one-time sign-in from the platform owner's panel (#sso=<code>) becomes a session first.
async function consumeSSO() {
  const m = location.hash.match(/^#sso=([A-Za-z0-9_-]+)$/);
  if (!m) return;
  history.replaceState(history.state, "", location.pathname + location.search);
  try {
    const res = await fetch("/api/auth/sso", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: m[1] }),
    });
    const data = await res.json();
    if (res.ok && data.token) setToken(data.token);
  } catch {
    /* the sign-in screen shows instead */
  }
}

consumeSSO().finally(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);

installMotion();

// The service worker caches the app shell and media so the messenger opens without a connection.
registerServiceWorker();

// No page zoom. iOS ignores user-scalable=no, so its pinch gestures and two-finger moves are
// stopped here; the photo viewer and the crop screen handle pinches themselves (pointer events
// still arrive). Double taps are covered by touch-action in base.css.
const noZoom = (e: Event) => e.preventDefault();
document.addEventListener("gesturestart", noZoom, { passive: false });
document.addEventListener("gesturechange", noZoom, { passive: false });
document.addEventListener(
  "touchmove",
  (e) => {
    if (e.touches.length > 1) e.preventDefault();
  },
  { passive: false },
);

// iOS does not shrink the page for the keyboard (Android does, see interactive-widget in
// index.html): it slides the page up instead, so the header leaves the screen. While the keyboard
// is up the phone screen is sized and placed to the visible part, so the header stays put and the
// message box sits right on the keyboard.
if (isIOS && window.visualViewport) {
  const vv = window.visualViewport;
  const root = document.documentElement;
  const sync = () => {
    const open = window.innerHeight - vv.height > 120;
    root.classList.toggle("kb-open", open);
    root.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
    root.style.setProperty("--vvtop", `${Math.round(open ? vv.offsetTop : 0)}px`);
  };
  vv.addEventListener("resize", sync);
  vv.addEventListener("scroll", sync);
  sync();
}

// Installed iOS app: some iOS versions size the page to the screen minus the status bar, so
// everything pinned to the bottom (the tab bar, the message box) floats a status bar's height above
// the home indicator with an empty band under it. iOS draws nothing in that band, so the tab bar and
// the message box drop their home-bar room instead (mobile.css, --ios-short).
if (isIOS && isStandalone()) {
  const root = document.documentElement;
  const fit = () => {
    const portrait = window.innerHeight >= window.innerWidth;
    const full = portrait
      ? Math.max(screen.width, screen.height)
      : Math.min(screen.width, screen.height);
    const short = Math.round(full - window.innerHeight);
    // Only the status bar's worth is the bug; anything else (split view, a keyboard) is real.
    root.style.setProperty("--ios-short", short > 0 && short <= 64 ? `${short}px` : "0px");
  };
  fit();
  window.addEventListener("resize", fit);
  window.addEventListener("orientationchange", () => window.setTimeout(fit, 300));
}

// iOS scrolls the whole page up to make room for the keyboard and sometimes leaves it there after
// the keyboard closes, which shows a band under the app. The app never scrolls as a page.
const settle = () =>
  window.setTimeout(() => {
    const el = document.activeElement as HTMLElement | null;
    // While typing, the page may sit higher on purpose so the field stays above the keyboard.
    if (el?.matches("input, textarea, [contenteditable]")) return;
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
  }, 120);
document.addEventListener("focusout", settle);
window.visualViewport?.addEventListener("resize", settle);

// The emoji panel's data (all emoji with Persian and English words) loads in the background, so
// the panel opens at once the first time.
window.setTimeout(() => {
  import("./emoji").then((m) => m.loadEmoji()).catch(() => {});
}, 5000);
