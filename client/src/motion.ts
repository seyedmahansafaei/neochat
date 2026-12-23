import { useCallback, useRef } from "react";
import { flushSync } from "react-dom";

/**
 * Motion helpers shared by the whole app (styles live in styles/motion.css):
 *  - exit animations: React removes a closed sheet/menu/toast at once, so a short-lived copy of
 *    it plays the way out — every close animates, however it was triggered;
 *  - the ink ripple under the mouse on rows and buttons (desktop);
 *  - the circular reveal when the theme changes;
 *  - photos fading in as they finish loading.
 */

export function reducedMotion(): boolean {
  return (
    document.documentElement.dataset.motion === "reduced" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

interface GhostOptions {
  /** How long the exit lasts; the copy is removed after it. */
  ms?: number;
  /** Skip the exit when the parent already holds a replacement matching this selector. */
  unlessReplacedBy?: string;
}

const SCROLLERS = ".modal-body, .screen-scroll, .shared-scroll, .messages, .menu";

function spawnGhost(node: HTMLElement, opts: GhostOptions) {
  const parent = node.parentNode;
  if (!parent || !node.isConnected || reducedMotion()) return;
  // A very large tree is not worth copying for a 200ms fade.
  if (node.getElementsByTagName("*").length > 3000) return;

  const ghost = node.cloneNode(true) as HTMLElement;
  ghost.classList.add("closing");
  ghost.setAttribute("aria-hidden", "true");
  ghost.setAttribute("inert", "");
  ghost.removeAttribute("id");
  ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
  ghost.querySelectorAll<HTMLMediaElement>("video, audio").forEach((m) => {
    m.removeAttribute("autoplay");
    m.muted = true;
    m.preload = "none";
  });

  // What a copy loses: drawn canvases and scroll positions.
  const fromCanvas = node.querySelectorAll("canvas");
  const toCanvas = ghost.querySelectorAll("canvas");
  fromCanvas.forEach((c, i) => {
    try {
      if (c.width && c.height) toCanvas[i]?.getContext("2d")?.drawImage(c, 0, 0);
    } catch {
      /* a tainted or WebGL canvas stays blank */
    }
  });
  const scrolls: [number, number][] = [];
  const fromScroll = [node, ...node.querySelectorAll<HTMLElement>(SCROLLERS)];
  fromScroll.forEach((s, i) => s.scrollTop && scrolls.push([i, s.scrollTop]));

  parent.insertBefore(ghost, node);
  if (scrolls.length) {
    const toScroll = [ghost, ...ghost.querySelectorAll<HTMLElement>(SCROLLERS)];
    scrolls.forEach(([i, top]) => toScroll[i] && (toScroll[i].scrollTop = top));
  }

  const drop = () => ghost.remove();
  window.setTimeout(drop, opts.ms ?? 220);
  requestAnimationFrame(() => {
    // Still there: it was not a removal after all (a re-attached ref), so no exit to play.
    if (node.isConnected) return drop();
    if (opts.unlessReplacedBy) {
      const p = ghost.parentElement;
      const other = p && Array.from(p.querySelectorAll(`:scope > ${opts.unlessReplacedBy}`));
      if (other?.some((n) => n !== ghost && !n.classList.contains("closing"))) drop();
    }
  });
}

/**
 * A ref for an element that should animate out when React removes it. Style the exit under the
 * `.closing` class the copy carries.
 */
export function useExitGhost<T extends HTMLElement = HTMLDivElement>(opts: GhostOptions = {}) {
  const node = useRef<T | null>(null);
  const o = useRef(opts);
  o.current = opts;
  return useCallback((el: T | null) => {
    if (el) {
      node.current = el;
      return;
    }
    const old = node.current;
    node.current = null;
    if (old) spawnGhost(old, o.current);
  }, []);
}

/* ---------- ripple ---------- */

const RIPPLE =
  ".chat-cell, .row, .menu button, .card-group > .item, .btn, .ft-row, .rail-btn, .tile, " +
  ".as-group button, .as-cancel, .segmented button, .conv-head .tabs button";

function ripple(e: PointerEvent) {
  if (e.pointerType !== "mouse" || e.button !== 0 || reducedMotion()) return;
  const host = (e.target as Element | null)?.closest?.<HTMLElement>(RIPPLE);
  if (!host || host.matches(":disabled, [aria-disabled='true']")) return;
  // A control inside a row (a toggle, a small button) answers for itself.
  const inner = (e.target as Element).closest("button, a, input, label, [role='switch']");
  if (inner && inner !== host && host.contains(inner)) return;

  const r = host.getBoundingClientRect();
  const x = e.clientX - r.left;
  const y = e.clientY - r.top;
  const size = 2 * Math.hypot(Math.max(x, r.width - x), Math.max(y, r.height - y));

  const box = document.createElement("span");
  box.className = "ripple-box";
  const ink = document.createElement("span");
  ink.className = "ripple-ink";
  ink.style.cssText = `width:${size}px;height:${size}px;left:${x - size / 2}px;top:${y - size / 2}px`;
  box.appendChild(ink);
  host.appendChild(box);

  const grow = ink.animate([{ transform: "scale(0.12)" }, { transform: "scale(1)" }], {
    duration: Math.min(620, 320 + size * 0.5),
    easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
    fill: "forwards",
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", release, true);
    window.removeEventListener("dragstart", release, true);
    // Let the ink travel a little before it fades, so a quick click still reads as a ripple.
    const wait = Math.max(0, 140 - (Number(grow.currentTime) || 0));
    window.setTimeout(() => {
      const fade = box.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: 320,
        easing: "ease-out",
        fill: "forwards",
      });
      fade.onfinish = fade.oncancel = () => box.remove();
    }, wait);
  };
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
  window.addEventListener("dragstart", release, true);
  window.setTimeout(release, 4000);
}

/* ---------- theme reveal ---------- */

const pointer = { x: window.innerWidth / 2, y: window.innerHeight / 2 };

type ViewTransition = { ready: Promise<void>; finished: Promise<void> };

/** Runs a theme change; where the browser can, the new theme spreads out from the last click. */
export function themeReveal(change: () => void) {
  const start = (
    document as Document & { startViewTransition?: (cb: () => void) => ViewTransition }
  ).startViewTransition;
  if (!start || reducedMotion() || document.hidden) return change();
  const root = document.documentElement;
  const { x, y } = pointer;
  const radius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  root.classList.add("theme-reveal");
  let vt: ViewTransition;
  try {
    vt = start.call(document, () => flushSync(change));
  } catch {
    root.classList.remove("theme-reveal");
    return change();
  }
  vt.ready
    .then(() => {
      root.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        {
          duration: 520,
          easing: "cubic-bezier(0.4, 0, 0.2, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    })
    .catch(() => {});
  vt.finished.finally(() => root.classList.remove("theme-reveal")).catch(() => {});
}

/* ---------- the Aurora look ---------- */

let lastWave = 0;

/** A new message lights up the chat: from the message box for mine, from above for theirs. */
export function skyWave(mine: boolean) {
  if (document.documentElement.dataset.template !== "aurora") return;
  if (reducedMotion() || document.hidden || Date.now() - lastWave < 900) return;
  const conv = document.querySelector<HTMLElement>(".conv");
  if (!conv) return;
  lastWave = Date.now();
  const wave = document.createElement("span");
  wave.className = "sky-wave";
  const light = wave.appendChild(document.createElement("i"));
  light.style[mine ? "bottom" : "top"] = "-30%";
  conv.prepend(wave);
  const far = mine ? "-120%" : "120%";
  light
    .animate(
      [
        { opacity: 0, transform: "translateY(0) scale(0.7)" },
        { opacity: 0.85, offset: 0.25 },
        { opacity: 0, transform: `translateY(${far}) scale(1.25)` },
      ],
      { duration: 1500, easing: "cubic-bezier(0.22, 0.7, 0.3, 1)" },
    )
    .finished.catch(() => {})
    .finally(() => wave.remove());
}

const ONE_EMOJI =
  /^\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}\uFE0F]?(\u200D\p{Extended_Pictographic}\uFE0F?)*$/u;

/** A message that is one emoji and nothing else fills the chat with it for a moment. */
export function emojiRain(text: string) {
  const emoji = text.trim();
  if (!ONE_EMOJI.test(emoji) || reducedMotion() || document.hidden) return;
  const conv = document.querySelector<HTMLElement>(".conv");
  if (!conv || conv.querySelector(".emoji-rain")) return;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  canvas.className = "emoji-rain";
  canvas.setAttribute("aria-hidden", "true");
  const ratio = Math.min(2, devicePixelRatio);
  const w = conv.clientWidth;
  const h = conv.clientHeight;
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  conv.append(canvas);
  // Drawn once and copied: text is slow to draw on every frame.
  const stamp = document.createElement("canvas");
  stamp.width = stamp.height = 64 * ratio;
  const pen = stamp.getContext("2d")!;
  pen.font = `${46 * ratio}px sans-serif`;
  pen.textAlign = "center";
  pen.textBaseline = "middle";
  pen.fillText(emoji, 32 * ratio, 35 * ratio);
  const bits = Array.from({ length: 26 }, () => ({
    x: w * (0.1 + Math.random() * 0.8),
    vx: (Math.random() - 0.5) * 220,
    vy: -h * (0.95 + Math.random() * 0.75),
    size: 24 + Math.random() * 34,
    turn: (Math.random() - 0.5) * 5,
    wait: Math.random() * 0.45,
  }));
  const LAST = 2.6;
  const from = performance.now();
  const draw = (now: number) => {
    const t = (now - from) / 1000;
    if (t > LAST || !canvas.isConnected) return canvas.remove();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const b of bits) {
      const s = t - b.wait;
      if (s < 0) continue;
      ctx.globalAlpha = Math.max(0, Math.min(1, (LAST - t) * 1.6));
      const a = b.turn * s;
      const x = (b.x + b.vx * s) * ratio;
      const y = (h + b.size + b.vy * s + h * 0.85 * s * s) * ratio;
      ctx.setTransform(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), x, y);
      const d = b.size * ratio;
      ctx.drawImage(stamp, -d / 2, -d / 2, d, d);
    }
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

/* ---------- install ---------- */

const faded = new WeakSet<HTMLImageElement>();

export function installMotion() {
  const away = () => document.documentElement.classList.toggle("away", document.hidden);
  document.addEventListener("visibilitychange", away);
  away();
  document.addEventListener("pointerdown", ripple, { capture: true, passive: true });
  document.addEventListener(
    "pointerdown",
    (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
    },
    { capture: true, passive: true },
  );
  // Photos and avatars fade in when they arrive instead of popping into place.
  document.addEventListener(
    "load",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || faded.has(img)) return;
      faded.add(img);
      if (img.naturalWidth < 48 || reducedMotion() || !img.closest(".bubble, .avatar")) return;
      img.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: "ease-out" });
    },
    true,
  );
}
