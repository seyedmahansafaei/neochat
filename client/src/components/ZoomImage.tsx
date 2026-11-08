import { useEffect, useRef } from "react";

/**
 * A photo that zooms like Photos: pinch with two fingers (or turn the mouse wheel), double tap to
 * zoom in and back out, and drag it around while zoomed. A single tap calls onTap. While zoomed it
 * keeps the finger to itself, so the viewer's drag-down-to-close only works at normal size.
 * (The page itself never zooms in the app, so this is the only way to look closer at a photo.)
 */
export function ZoomImage({
  src,
  alt,
  onTap,
  zoomed,
}: {
  src: string;
  alt: string;
  onTap: () => void;
  zoomed: React.MutableRefObject<boolean>;
}) {
  const el = useRef<HTMLImageElement>(null);
  const view = useRef({ s: 1, x: 0, y: 0 });
  const pts = useRef(new Map<number, { x: number; y: number }>());
  /** Two fingers: where the pinch started. One finger while zoomed: where the drag started. */
  const pinch = useRef<{
    s: number;
    x: number;
    y: number;
    d: number;
    mx: number;
    my: number;
  } | null>(null);
  const pan = useRef<{ id: number; px: number; py: number; x: number; y: number } | null>(null);
  /** This touch sequence pinched or panned: its events are not the viewer's. */
  const owned = useRef(false);
  const tap = useRef({ t: 0, x: 0, y: 0, moved: false, last: 0, lx: 0, ly: 0, timer: 0 });

  useEffect(() => () => window.clearTimeout(tap.current.timer), []);

  const paint = (animate: boolean) => {
    const n = el.current;
    if (!n) return;
    const { s, x, y } = view.current;
    n.style.animation = "none"; // an entry animation would override the transform while it runs
    n.style.transition = animate ? "transform 260ms cubic-bezier(0.32, 0.72, 0, 1)" : "none";
    n.style.transform = s === 1 && !x && !y ? "" : `translate(${x}px, ${y}px) scale(${s})`;
    zoomed.current = s > 1.01;
  };

  /** The image's center on screen before our transform (its box, which the wrapper matches). */
  const center = () => {
    const n = el.current!;
    const r = (n.parentElement ?? n).getBoundingClientRect();
    return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  };

  /** Scale to s, keeping the photo's point under (px, py) where it is. */
  const zoomAround = (s: number, px: number, py: number) => {
    const { cx, cy } = center();
    const v = view.current;
    const qx = (px - cx - v.x) / v.s;
    const qy = (py - cy - v.y) / v.s;
    view.current = { s, x: px - cx - s * qx, y: py - cy - s * qy };
  };

  /** Back inside the limits: never smaller than the screen fit, never dragged past its edges. */
  const settle = () => {
    const n = el.current;
    if (!n) return;
    const v = view.current;
    if (v.s <= 1) view.current = { s: 1, x: 0, y: 0 };
    else {
      v.s = Math.min(v.s, 5);
      const mx = Math.max(0, (n.offsetWidth * v.s - window.innerWidth) / 2);
      const my = Math.max(0, (n.offsetHeight * v.s - window.innerHeight) / 2);
      v.x = Math.min(mx, Math.max(-mx, v.x));
      v.y = Math.min(my, Math.max(-my, v.y));
    }
    paint(true);
  };

  const startPinch = () => {
    const [a, b] = [...pts.current.values()];
    pinch.current = {
      ...view.current,
      d: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      mx: (a.x + b.x) / 2,
      my: (a.y + b.y) / 2,
    };
    pan.current = null;
  };

  const startPan = (id: number, p: { x: number; y: number }) => {
    pan.current = { id, px: p.x, py: p.y, x: view.current.x, y: view.current.y };
  };

  return (
    <img
      ref={el}
      src={src}
      alt={alt}
      draggable={false}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        const p = { x: e.clientX, y: e.clientY };
        pts.current.set(e.pointerId, p);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        if (pts.current.size === 1) {
          owned.current = zoomed.current;
          tap.current = { ...tap.current, t: e.timeStamp, x: p.x, y: p.y, moved: false };
          if (zoomed.current) startPan(e.pointerId, p);
        } else if (pts.current.size === 2) {
          owned.current = true;
          tap.current.moved = true;
          startPinch();
        }
        if (owned.current) e.stopPropagation();
      }}
      onPointerMove={(e) => {
        const p = pts.current.get(e.pointerId);
        if (!p) return;
        p.x = e.clientX;
        p.y = e.clientY;
        const tp = tap.current;
        if (Math.hypot(p.x - tp.x, p.y - tp.y) > 8) tp.moved = true;
        const g = pinch.current;
        if (g && pts.current.size >= 2) {
          const [a, b] = [...pts.current.values()];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          const s = Math.min(6, Math.max(0.7, (g.s * d) / g.d));
          // The point between the fingers at the start follows the fingers.
          const { cx, cy } = center();
          const qx = (g.mx - cx - g.x) / g.s;
          const qy = (g.my - cy - g.y) / g.s;
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          view.current = { s, x: mx - cx - s * qx, y: my - cy - s * qy };
          paint(false);
        } else if (pan.current && pan.current.id === e.pointerId) {
          const q = pan.current;
          view.current = { ...view.current, x: q.x + p.x - q.px, y: q.y + p.y - q.py };
          paint(false);
        }
        if (owned.current) e.stopPropagation();
      }}
      onPointerUp={(e) => end(e)}
      onPointerCancel={(e) => end(e)}
      // The viewer took the finger over (a drag down to close): forget it here, or the next touch
      // would look like a pinch.
      onLostPointerCapture={(e) => {
        if (!pts.current.delete(e.pointerId)) return;
        if (pts.current.size < 2) pinch.current = null;
        if (pan.current?.id === e.pointerId) pan.current = null;
        if (pts.current.size === 0) owned.current = false;
      }}
      onWheel={(e) => {
        const s = Math.min(5, Math.max(1, view.current.s * Math.exp(-e.deltaY * 0.0015)));
        zoomAround(s, e.clientX, e.clientY);
        settle();
      }}
    />
  );

  function end(e: React.PointerEvent) {
    if (!pts.current.delete(e.pointerId)) return;
    const wasOwned = owned.current;
    if (pinch.current && pts.current.size < 2) {
      pinch.current = null;
      settle();
      // One finger stays down: it carries on dragging the zoomed photo.
      const [rest] = [...pts.current.entries()];
      if (rest && zoomed.current) startPan(rest[0], rest[1]);
    }
    if (pan.current?.id === e.pointerId) {
      pan.current = null;
      settle();
    }
    if (pts.current.size === 0) {
      owned.current = false;
      const tp = tap.current;
      if (e.type === "pointerup" && !tp.moved && e.timeStamp - tp.t < 300) {
        const double = e.timeStamp - tp.last < 320 && Math.hypot(tp.x - tp.lx, tp.y - tp.ly) < 40;
        window.clearTimeout(tp.timer);
        if (double) {
          tp.last = 0;
          if (zoomed.current) view.current = { s: 1, x: 0, y: 0 };
          else zoomAround(2.5, tp.x, tp.y);
          settle();
        } else {
          tp.last = e.timeStamp;
          tp.lx = tp.x;
          tp.ly = tp.y;
          // Wait a moment: this may be the first half of a double tap.
          tp.timer = window.setTimeout(() => !zoomed.current && onTap(), 280);
        }
      }
    }
    if (wasOwned) e.stopPropagation();
  }
}
