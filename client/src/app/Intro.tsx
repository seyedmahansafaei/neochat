import { useLayoutEffect, useRef, useState } from "react";
import { BrandMark, ownColors } from "../components/BrandMark";
import { BrandLogo } from "../components/ui";
import { reducedMotion } from "../motion";
import { useApp } from "../store";

const SEEN = "neochat.intro";
/** The logo has formed: the app starts to come in. */
const OPEN = 1650;
/** Everything stands still again. */
const END = 2750;

/** Once per start of the app: not on a reload, nor when a message or a call is waiting. */
function wanted() {
  if (reducedMotion() || document.hidden || location.search || location.hash) return false;
  if (location.pathname !== "/") return false;
  try {
    if (sessionStorage.getItem(SEEN)) return false;
    sessionStorage.setItem(SEEN, "1");
  } catch {
    return false;
  }
  return true;
}

/**
 * The opening: light flies in from the edges, gathers into the logo, and bursts into the app,
 * whose panes then take their places (styles/aurora.css). A tap or a key skips it.
 */
export function Intro() {
  const config = useApp((s) => s.config);
  const [on, setOn] = useState(() => config?.template === "aurora" && wanted());
  const canvas = useRef<HTMLCanvasElement>(null);

  useLayoutEffect(() => {
    if (!on) return;
    const root = document.documentElement;
    let opened = 0;
    root.dataset.intro = "play";
    const open = () => {
      if (opened) return;
      opened = performance.now();
      root.dataset.intro = "enter";
      end = window.setTimeout(() => setOn(false), END - OPEN);
    };
    let end = 0;
    const timer = window.setTimeout(open, OPEN);
    window.addEventListener("pointerdown", open);
    window.addEventListener("keydown", open);
    const stop = canvas.current ? paint(canvas.current, () => opened) : () => {};
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(end);
      window.removeEventListener("pointerdown", open);
      window.removeEventListener("keydown", open);
      stop();
      delete root.dataset.intro;
    };
  }, [on]);

  if (!on) return null;
  return (
    <div className="intro" aria-hidden="true">
      <canvas ref={canvas} />
      <div className="intro-mark">
        <i />
        <i />
        {config?.logoMedia ? (
          <BrandLogo size={112} />
        ) : (
          <div className={`logo built${ownColors(config?.accentColor) ? "" : " tinted"}`}>
            <BrandMark size={112} accent={config?.accentColor} />
          </div>
        )}
        <b>{config?.appName}</b>
      </div>
    </div>
  );
}

/** Streaks of light spiral into the middle, then fly out past the edges. */
function paint(el: HTMLCanvasElement, openedAt: () => number) {
  const ctx = el.getContext("2d");
  if (!ctx) return () => {};
  const ratio = Math.min(2, devicePixelRatio);
  const w = (el.width = innerWidth * ratio);
  const h = (el.height = innerHeight * ratio);
  const reach = Math.hypot(w, h) * 0.58;
  const bits = Array.from({ length: 110 }, (_, i) => ({
    angle: Math.random() * Math.PI * 2,
    turn: 1.5 + Math.random() * 1.3,
    wait: Math.random() * 380,
    time: 620 + Math.random() * 280,
    far: 0.65 + Math.random() * 0.5,
    out: 0.5 + Math.random() * 0.9,
    width: (0.8 + Math.random() * 2.2) * ratio,
    color: i % 3,
  }));
  const from = performance.now();
  let frame = 0;
  let colors: string[] = [];
  const draw = (now: number) => {
    // Read on the first frame: only then has the page taken on its look and brand color.
    if (!colors.length) {
      const style = getComputedStyle(document.documentElement);
      colors = ["--accent", "--aurora-2", "--aurora-3"].map((n) => style.getPropertyValue(n));
    }
    const opened = openedAt();
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "round";
    let alive = false;
    for (const b of bits) {
      const p = Math.min(1, Math.max(0, (now - from - b.wait) / b.time));
      const q = opened ? Math.min(1, (now - opened) / 760) : 0;
      if (p < 1 || q < 1) alive = true;
      // Where the light is, and where it was a moment ago: a streak between the two.
      const at = (k: number): [number, number] => {
        const v = Math.min(1, Math.max(0, k));
        const r = reach * b.far * (1 - v * v * v);
        const a = b.angle + b.turn * v;
        return [w / 2 + Math.cos(a) * r, h / 2 + Math.sin(a) * r];
      };
      const fly = (k: number): [number, number] => {
        const v = Math.max(0, k);
        const r = 52 * ratio + reach * b.out * (1 - (1 - v) ** 3);
        const a = b.angle + b.turn + v * 0.5;
        return [w / 2 + Math.cos(a) * r, h / 2 + Math.sin(a) * r];
      };
      if (opened ? q >= 1 : p <= 0 || p >= 1) continue;
      const [x1, y1] = opened ? fly(q - 0.07) : at(p - 0.06);
      const [x2, y2] = opened ? fly(q) : at(p);
      ctx.globalAlpha = opened ? (1 - q) * 0.8 : Math.min(1, p * 3) * 0.85;
      ctx.strokeStyle = colors[b.color];
      ctx.lineWidth = b.width;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    if (alive) frame = requestAnimationFrame(draw);
  };
  frame = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(frame);
}
