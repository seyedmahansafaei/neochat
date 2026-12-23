import { useEffect, useRef } from "react";
import { reducedMotion } from "../motion";
import { isIOS } from "../pwa";

/**
 * The living shape behind the photo in a call. While it rings, rings and sparks leave the photo;
 * while it connects, two arcs chase each other; the moment the call is on, a shock wave and a burst
 * of light; then the shape's edge is the other person's voice, drawn from its real frequencies.
 * One canvas, drawn only while it is on screen, and never over a video.
 */

export type OrbPhase = "ringing" | "connecting" | "active" | "ended";

const SIZE = 420; // CSS px; the photo in its middle is 140
const PHOTO = 70;
const BANDS = 14;
const TAU = Math.PI * 2;

/** The outline of the photo (a squircle), as a distance from the middle for each direction. */
const squircle = (a: number, r: number) =>
  r / (Math.abs(Math.cos(a)) ** 3.4 + Math.abs(Math.sin(a)) ** 3.4) ** (1 / 3.4);

/** Reads how loud each band of a voice is right now, 0 to 1; null where that is not possible. */
function listen(stream: MediaStream | null) {
  // iOS: feeding the call's sound into WebAudio can silence its player.
  if (!stream?.getAudioTracks().length || typeof AudioContext === "undefined" || isIOS) return null;
  try {
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    an.smoothingTimeConstant = 0.72;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.frequencyBinCount);
    return {
      read(into: Float32Array) {
        an.getByteFrequencyData(buf);
        // A voice lives in the lower bins (up to about 6 kHz); high bands take more bins each.
        for (let i = 0; i < BANDS; i++) {
          const from = Math.floor(1 + 62 * (i / BANDS) ** 1.6);
          const to = Math.max(from + 1, Math.floor(1 + 62 * ((i + 1) / BANDS) ** 1.6));
          let sum = 0;
          for (let j = from; j < to; j++) sum += buf[j];
          into[i] = Math.max(0, sum / (to - from) / 255 - 0.12) / 0.88;
        }
      },
      stop: () => void ctx.close().catch(() => {}),
    };
  } catch {
    return null;
  }
}

interface Spark {
  a: number;
  r: number;
  v: number;
  spin: number;
  life: number;
  size: number;
  hot: boolean;
}

export function CallOrb({ phase, stream }: { phase: OrbPhase; stream: MediaStream | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const now = useRef(phase);
  now.current = phase;
  const voice = useRef<ReturnType<typeof listen>>(null);

  useEffect(() => {
    if (phase !== "active") return;
    const l = (voice.current = listen(stream));
    return () => {
      voice.current = null;
      l?.stop();
    };
  }, [phase, stream]);

  useEffect(() => {
    const cv = ref.current;
    const g = cv?.getContext("2d");
    if (!cv || !g) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = cv.height = SIZE * dpr;
    // The theme's colours, as the browser resolves them.
    const css = getComputedStyle(cv);
    const one = css.color;
    const two = css.borderTopColor;

    const bands = new Float32Array(BANDS);
    const soft = new Float32Array(BANDS);
    const sparks: Spark[] = [];
    let was = now.current;
    let shock = -1; // seconds since the call was answered
    let gone = 0;
    let wake = was === "active" ? 1 : 0; // how much of the voice shape is there
    let last = performance.now();
    let start = last;
    let loud = 0;
    let frame = 0;
    let skip = false;

    const outline = (r: number, bump: (a: number) => number) => {
      g.beginPath();
      for (let i = 0; i <= 160; i++) {
        const a = (i / 160) * TAU;
        const d = squircle(a, r) + bump(a);
        g.lineTo(Math.cos(a) * d, Math.sin(a) * d);
      }
      g.closePath();
    };
    /** The voice around the edge: low sounds at the bottom, high ones at the top, both sides alike. */
    const heard = (a: number) => {
      const up = (1 - Math.sin(a)) / 2; // 0 at the bottom, 1 at the top
      const at = up * (BANDS - 1);
      const i = Math.floor(at);
      const f = (1 - Math.cos((at - i) * Math.PI)) / 2; // round between two bands, no corners
      return soft[i] * (1 - f) + (soft[i + 1] ?? soft[i]) * f;
    };
    const burst = (n: number) => {
      for (let i = 0; i < n; i++) {
        sparks.push({
          a: Math.random() * TAU,
          r: PHOTO + Math.random() * 12,
          v: 70 + Math.random() * 190,
          spin: (Math.random() - 0.5) * 1.4,
          life: 1,
          size: 1.2 + Math.random() * 2.6,
          hot: Math.random() < 0.5,
        });
      }
    };

    const draw = (t: number) => {
      frame = requestAnimationFrame(draw);
      // Silence needs no more than half the frames.
      skip = !skip && loud < 0.02 && shock < 0 && now.current === "active";
      if (skip) return;
      const dt = Math.min(0.05, (t - last) / 1000);
      last = t;
      const s = (t - start) / 1000;
      const is = now.current;
      if (is !== was) {
        if (is === "active") {
          shock = 0;
          burst(54);
        }
        if (is === "ended") gone = 0.001;
        was = is;
        start = t;
      }
      if (shock >= 0) shock = shock > 1.4 ? -1 : shock + dt;
      if (gone) gone = Math.min(1, gone + dt * 1.9);
      wake += ((is === "active" ? 1 : 0) - wake) * Math.min(1, dt * 5);

      if (voice.current) voice.current.read(bands);
      else bands.fill(0);
      let sum = 0;
      for (let i = 0; i < BANDS; i++) {
        // A loud band lifts the ones beside it, so the edge is a wave and not a row of thorns.
        const near = (bands[i - 1] ?? bands[i]) + (bands[i + 1] ?? bands[i]);
        const to = bands[i] * 0.5 + near * 0.25;
        // Up at once, down slowly: that is how a voice looks alive instead of nervous.
        soft[i] += (to - soft[i]) * Math.min(1, dt * (to > soft[i] ? 24 : 6));
        sum += soft[i];
      }
      loud = sum / BANDS;

      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, SIZE, SIZE);
      g.translate(SIZE / 2, SIZE / 2);
      if (gone) {
        const k = 1 - gone * gone;
        g.scale(k, k);
      }
      const show = gone ? 1 - gone : 1;
      const fill = g.createLinearGradient(-120, -120, 120, 120);
      fill.addColorStop(0, one);
      fill.addColorStop(1, two);
      g.fillStyle = fill;
      g.strokeStyle = fill;

      // --- the voice: three skins, the outer ones looser and lighter
      if (wake > 0.02) {
        for (let k = 2; k >= 0; k--) {
          const wide = 16 + k * 26;
          const rest = 5 + k * 6 + Math.sin(s * 1.5 + k) * 2;
          g.globalAlpha = show * wake * [0.42, 0.22, 0.11][k] * (0.55 + Math.min(0.45, loud * 2.4));
          outline(PHOTO, (a) => {
            const swim =
              Math.sin(a * 3 + s * (0.9 + k * 0.3)) * (2 + k * 1.6) +
              Math.sin(a * 5 - s * (1.3 - k * 0.2)) * (1.2 + k);
            return wake * (rest + swim + heard(a) * wide * 1.7);
          });
          g.fill();
        }
        g.globalAlpha = show * wake * 0.7;
        g.lineWidth = 1.5;
        outline(PHOTO + 3, (a) => heard(a) * 24);
        g.stroke();
      }

      // --- ringing: rings leave the photo one after the other
      if (is === "ringing") {
        for (let i = 0; i < 4; i++) {
          const f = (s / 3.2 + i / 4) % 1;
          if (s < 3.2 && f > s / 3.2) continue; // the first ones start at the photo as well
          const ease = 1 - (1 - f) ** 2;
          g.globalAlpha = (1 - f) ** 1.6 * 0.6;
          g.lineWidth = 3.2 * (1 - f) + 0.6;
          outline(PHOTO + ease * 112, (a) => Math.sin(a * 4 + s * 2 + i) * 5 * f);
          g.stroke();
          g.globalAlpha *= 0.16;
          g.fill();
        }
        if (Math.random() < dt * 16) {
          sparks.push({
            a: Math.random() * TAU,
            r: PHOTO + 8,
            v: 22 + Math.random() * 34,
            spin: 0.35 + Math.random() * 0.5,
            life: 1,
            size: 1 + Math.random() * 1.8,
            hot: Math.random() < 0.5,
          });
        }
      }

      // --- connecting: two arcs look for each other
      if (is === "connecting") {
        g.lineCap = "round";
        for (let i = 0; i < 2; i++) {
          const dir = i ? -1 : 1;
          const at = s * 3.1 * dir + i * Math.PI;
          const long = 1.1 + Math.sin(s * 2.4 + i) * 0.6;
          g.globalAlpha = 0.85 - i * 0.35;
          g.lineWidth = 4 - i;
          g.beginPath();
          for (let j = 0; j <= 28; j++) {
            const a = at + (j / 28) * long * dir;
            const d = squircle(a, PHOTO + 13 + i * 13);
            g.lineTo(Math.cos(a) * d, Math.sin(a) * d);
          }
          g.stroke();
        }
      }

      // --- the moment it connects
      if (shock >= 0) {
        for (let i = 0; i < 2; i++) {
          const f = Math.min(1, Math.max(0, shock - i * 0.13) / 0.95);
          if (!f || f === 1) continue;
          const ease = 1 - (1 - f) ** 3;
          g.globalAlpha = (1 - f) ** 1.4 * 0.9;
          g.lineWidth = 12 * (1 - f) + 0.5;
          outline(PHOTO + ease * 130, () => 0);
          g.stroke();
        }
      }

      for (let i = sparks.length - 1; i >= 0; i--) {
        const p = sparks[i];
        p.life -= dt / (p.v > 60 ? 1.1 : 2.6);
        p.r += p.v * dt;
        p.a += p.spin * dt;
        if (p.v > 60) p.v *= 1 - 1.7 * dt;
        if (p.life <= 0 || p.r > SIZE / 2) {
          sparks.splice(i, 1);
          continue;
        }
        g.globalAlpha = show * Math.min(1, p.life * 1.6);
        g.fillStyle = p.hot ? two : one;
        g.beginPath();
        g.arc(Math.cos(p.a) * p.r, Math.sin(p.a) * p.r, p.size * (0.5 + p.life / 2), 0, TAU);
        g.fill();
      }
      g.globalAlpha = 1;
      if (gone === 1) cancelAnimationFrame(frame);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);

  return <canvas ref={ref} className="cp-orb" aria-hidden="true" />;
}

/** Where less motion is asked for, there is no orb (the plain glow stays). */
export const orbOn = () => !reducedMotion();
