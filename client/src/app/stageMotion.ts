import { useLayoutEffect, useRef } from "react";
import { reducedMotion } from "../motion";

/**
 * Motion of the pictures in calls and meetings. Everything here is one short animation of transform,
 * opacity or clip-path on elements that are already where they belong, so nothing can end up stuck
 * and a video keeps playing right through it.
 */

const SPRING = "cubic-bezier(0.22, 1.18, 0.36, 1)";
const GLIDE = "cubic-bezier(0.22, 1, 0.36, 1)";

/** "s5" (screen of person 5) and "c5" (their camera or photo) stand in for each other. */
const twin = (key: string) => (key[0] === "s" ? "c" : "s") + key.slice(1);

/** What a leaving tile looked like last: its picture stands still while it goes. */
function ghostOf(el: HTMLElement): HTMLElement {
  const ghost = el.cloneNode(true) as HTMLElement;
  const videos = el.querySelectorAll("video");
  ghost.querySelectorAll("video").forEach((v, i) => {
    const from = videos[i];
    const still = document.createElement("canvas");
    still.className = v.className;
    try {
      still.width = Math.min(640, from.videoWidth);
      still.height = Math.round((still.width * from.videoHeight) / from.videoWidth) || 1;
      still.getContext("2d")?.drawImage(from, 0, 0, still.width, still.height);
    } catch {
      /* no last frame: the tile's own colour does */
    }
    v.replaceWith(still);
  });
  ghost.removeAttribute("data-flip");
  ghost.removeAttribute("data-cam");
  ghost.removeAttribute("data-who");
  ghost.setAttribute("aria-hidden", "true");
  ghost.classList.add("gc-ghost");
  return ghost;
}

/**
 * Tiles (data-flip="s5" / "c5") glide to their new places whenever the layout changes: who comes
 * springs in, who leaves shrinks away, and a screen that starts grows out of its owner's tile.
 */
export function useReflow(ref: React.RefObject<HTMLElement>, key: string) {
  const was = useRef(new Map<string, { r: DOMRect; el: HTMLElement }>());
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const read = () => {
      const map = new Map<string, { r: DOMRect; el: HTMLElement }>();
      box.querySelectorAll<HTMLElement>("[data-flip]").forEach((el) => {
        map.set(el.dataset.flip!, { r: el.getBoundingClientRect(), el });
      });
      return map;
    };
    box.querySelectorAll<HTMLElement>("[data-flip]").forEach((el) => {
      for (const a of el.getAnimations()) if (a.id === "reflow") a.cancel();
    });
    const old = was.current;
    const now = (was.current = read());
    // A window that changed its size moves everything at once: that is no change to show.
    const ro = new ResizeObserver(() => {
      if (![...was.current.values()].some(({ el }) => el.getAnimations().length))
        was.current = read();
    });
    ro.observe(box);
    if (old.size && !reducedMotion() && document.visibilityState === "visible") {
      for (const [k, { r, el }] of now) {
        const from = old.get(k)?.r || old.get(twin(k))?.r;
        if (!r.width || !r.height) continue;
        if (!from?.width) {
          el.animate(
            [
              { opacity: 0, transform: "scale(0.6)", filter: "blur(8px)" },
              { opacity: 1, transform: "none", filter: "none" },
            ],
            { duration: 460, easing: SPRING, id: "reflow" },
          );
          continue;
        }
        const dx = from.left + from.width / 2 - r.left - r.width / 2;
        const dy = from.top + from.height / 2 - r.top - r.height / 2;
        const sx = from.width / r.width;
        const sy = from.height / r.height;
        // A change of shape is shown as a change of size, or faces and names would be stretched.
        const near = Math.abs(Math.log(sx)) < Math.abs(Math.log(sy)) ? sx : sy;
        if (Math.abs(dx) + Math.abs(dy) < 2 && Math.abs(sx - 1) + Math.abs(sy - 1) < 0.02) continue;
        el.animate(
          [
            { transform: `translate(${dx}px, ${dy}px) scale(${near})`, zIndex: 1 },
            { transform: "none", zIndex: 1 },
          ],
          { duration: 480, easing: GLIDE, id: "reflow" },
        );
      }
      const home = box.getBoundingClientRect();
      for (const [k, { r, el }] of old) {
        if (now.has(k) || now.has(twin(k)) || !r.width || el.isConnected) continue;
        const ghost = ghostOf(el);
        Object.assign(ghost.style, {
          left: `${r.left - home.left}px`,
          top: `${r.top - home.top}px`,
          width: `${r.width}px`,
          height: `${r.height}px`,
        });
        box.appendChild(ghost);
        ghost.animate(
          [
            { opacity: 1, transform: "none", filter: "none" },
            { opacity: 0, transform: "scale(0.7)", filter: "blur(10px)" },
          ],
          { duration: 320, easing: "ease-in", fill: "forwards" },
        ).onfinish = () => ghost.remove();
        window.setTimeout(() => ghost.remove(), 600); // also when the tab was hidden meanwhile
      }
    }
    return () => ro.disconnect();
  }, [ref, key]);
}

/** The large picture opens out of the small one that was tapped. */
export function growFrom(el: HTMLElement, from: DOMRect, mirrored: boolean) {
  if (reducedMotion()) return;
  const r = el.getBoundingClientRect();
  if (!r.width || !from.width) return;
  const left = Math.max(0, from.left - r.left);
  const right = Math.max(0, r.right - from.right);
  const top = Math.max(0, from.top - r.top);
  const bottom = Math.max(0, r.bottom - from.bottom);
  // A mirrored picture has its sides swapped, and its clip with it.
  const [a, b] = mirrored ? [left, right] : [right, left];
  el.animate(
    [
      { clipPath: `inset(${top}px ${a}px ${bottom}px ${b}px round 20px)` },
      { clipPath: "inset(0px 0px 0px 0px round 0px)" },
    ],
    { duration: 520, easing: GLIDE },
  );
}

/** A reaction goes off over the tile of whoever sent it. */
export function burst(emoji: string, over: Element, layer: HTMLElement) {
  if (reducedMotion() || document.visibilityState !== "visible") return;
  const r = over.getBoundingClientRect();
  const home = layer.getBoundingClientRect();
  if (!r.width) return;
  const x = r.left + r.width / 2 - home.left;
  const y = r.top + r.height / 2 - home.top;
  const reach = Math.min(190, Math.max(80, Math.min(r.width, r.height) * 0.62));
  const put = (size: number, frames: Keyframe[], opts: KeyframeAnimationOptions) => {
    const el = document.createElement("span");
    el.className = "gc-bit";
    el.setAttribute("aria-hidden", "true");
    if (size) {
      el.textContent = emoji;
      el.style.fontSize = `${size}px`;
    } else el.classList.add("ring");
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    layer.appendChild(el);
    const drop = () => el.remove();
    el.animate(frames, { fill: "both", ...opts }).onfinish = drop;
    window.setTimeout(drop, 2400);
  };
  const at = (dx: number, dy: number, s: number, turn = 0) =>
    `translate(-50%, -50%) translate(${dx}px, ${dy}px) scale(${s}) rotate(${turn}deg)`;
  put(
    0,
    [
      { transform: at(0, 0, 0.2), opacity: 0.9 },
      { transform: at(0, 0, reach / 42), opacity: 0 },
    ],
    { duration: 720, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
  );
  put(
    Math.min(92, reach * 0.6),
    [
      { transform: at(0, 24, 0, -24), opacity: 0 },
      { transform: at(0, 0, 1.25, 8), opacity: 1, offset: 0.22 },
      { transform: at(0, 0, 1, 0), opacity: 1, offset: 0.4 },
      { transform: at(0, -6, 1.04, -4), opacity: 1, offset: 0.72 },
      { transform: at(0, -46, 0.7, 0), opacity: 0 },
    ],
    { duration: 1500, easing: "ease-out" },
  );
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + Math.random() * 0.5;
    const d = reach * (0.7 + Math.random() * 0.6);
    const dx = Math.cos(a) * d;
    const dy = Math.sin(a) * d;
    const turn = (Math.random() - 0.5) * 260;
    put(
      13 + Math.random() * 13,
      [
        { transform: at(0, 0, 0), opacity: 0 },
        { transform: at(dx * 0.8, dy * 0.8, 1.1, turn * 0.6), opacity: 1, offset: 0.4 },
        // Then they fall, like anything thrown up.
        { transform: at(dx * 1.1, dy * 1.05 + 70, 0.5, turn), opacity: 0 },
      ],
      { duration: 1000 + Math.random() * 500, delay: 90, easing: "cubic-bezier(0.2, 0.8, 0.4, 1)" },
    );
  }
}
