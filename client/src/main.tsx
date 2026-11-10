import { registerServiceWorker } from "./update";
import { isIOS } from "./pwa";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installMotion } from "./motion";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/app.css";
import "./styles/mobile.css";
import "./styles/calls.css";
import "./styles/motion.css";
import "./styles/appearance.css";
import "./styles/stories.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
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
