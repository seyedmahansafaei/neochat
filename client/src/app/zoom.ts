import { useEffect, useState } from "react";

/**
 * Looking closer at a shared screen: the wheel or two fingers zoom at the point under them, a
 * finger or the mouse then moves around, a double tap goes in and back out. Only the picture moves;
 * resets by itself when the picture changes.
 */
export function useZoom(ref: React.RefObject<HTMLElement>, on: boolean, key: unknown) {
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => {
    const el = ref.current;
    const box = el?.parentElement;
    if (!on || !el || !box) return;
    let s = 1;
    let x = 0;
    let y = 0;
    const fingers = new Map<number, { x: number; y: number }>();
    let moved = 0;
    let lastTap = 0;
    const put = (smooth = false) => {
      const r = box.getBoundingClientRect();
      const mx = ((s - 1) * r.width) / 2;
      const my = ((s - 1) * r.height) / 2;
      x = Math.max(-mx, Math.min(mx, x));
      y = Math.max(-my, Math.min(my, y));
      el.style.transition = smooth ? "transform 260ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
      el.style.transform = s === 1 ? "" : `translate(${x}px, ${y}px) scale(${s})`;
      setZoomed(s > 1);
    };
    const zoomAt = (cx: number, cy: number, next: number, smooth = false) => {
      next = Math.max(1, Math.min(8, next));
      const r = box.getBoundingClientRect();
      const px = cx - r.left - r.width / 2;
      const py = cy - r.top - r.height / 2;
      x = px - ((px - x) * next) / s;
      y = py - ((py - y) * next) / s;
      s = next;
      if (s === 1) x = y = 0;
      put(smooth);
    };
    // The picture itself lies under other layers, so the box around it listens.
    const mine = (e: Event) => !(e.target as HTMLElement).closest?.("button, .pip, input, .menu");
    const wheel = (e: WheelEvent) => {
      if (!mine(e)) return;
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, s * Math.exp(-e.deltaY / 400));
    };
    const down = (e: PointerEvent) => {
      if (!mine(e)) return;
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = 0;
      if (s > 1 || fingers.size > 1) e.stopPropagation(); // not a swipe that shrinks the call
    };
    const move = (e: PointerEvent) => {
      const was = fingers.get(e.pointerId);
      if (!was) return;
      const [a, b] = [...fingers.values()];
      const now = { x: e.clientX, y: e.clientY };
      moved += Math.hypot(now.x - was.x, now.y - was.y);
      if (b) {
        const other = was === a ? b : a;
        const before = Math.hypot(was.x - other.x, was.y - other.y) || 1;
        const after = Math.hypot(now.x - other.x, now.y - other.y);
        zoomAt((now.x + other.x) / 2, (now.y + other.y) / 2, (s * after) / before);
      } else if (s > 1) {
        x += now.x - was.x;
        y += now.y - was.y;
        put();
      }
      fingers.set(e.pointerId, now);
      if (s > 1 || b) e.stopPropagation();
    };
    const up = (e: PointerEvent) => {
      if (!fingers.delete(e.pointerId) || e.type === "pointercancel" || moved > 8) return;
      if (e.timeStamp - lastTap < 320) {
        zoomAt(e.clientX, e.clientY, s > 1 ? 1 : 2.5, true);
        lastTap = 0;
      } else lastTap = e.timeStamp;
    };
    box.addEventListener("wheel", wheel, { passive: false });
    box.addEventListener("pointerdown", down);
    box.addEventListener("pointermove", move);
    box.addEventListener("pointerup", up);
    box.addEventListener("pointercancel", up);
    return () => {
      box.removeEventListener("wheel", wheel);
      box.removeEventListener("pointerdown", down);
      box.removeEventListener("pointermove", move);
      box.removeEventListener("pointerup", up);
      box.removeEventListener("pointercancel", up);
      el.style.transform = "";
      el.style.transition = "";
      setZoomed(false);
    };
  }, [ref, on, key]);
  return zoomed;
}
