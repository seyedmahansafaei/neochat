import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { duration } from "../format";
import { useT } from "../i18n";
import { useApp } from "../store";

// Editing before sending: a photo editor (crop, rotate, draw, text, blur), a video editor
// (trim, cover, a smaller copy) and a voice message preview with trimming.

const MAX_SIDE = 2560;
const COLORS = [
  "#ffffff",
  "#000000",
  "#ff3b30",
  "#ff9f0a",
  "#ffd60a",
  "#34c759",
  "#0a84ff",
  "#bf5af2",
];

type Pt = { x: number; y: number };
interface Stroke {
  kind: "pen" | "blur";
  color: string;
  width: number;
  pts: Pt[];
}
interface TextItem {
  id: number;
  text: string;
  color: string;
  x: number;
  y: number;
  size: number;
}
type Tool = "crop" | "draw" | "text" | "blur";
type Crop = { x: number; y: number; w: number; h: number }; // 0..1 of the image

function canvasOf(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** Photo editor: returns the edited picture as a new file. */
export function PhotoEditor({
  file,
  onDone,
  onClose,
}: {
  file: File;
  onDone: (f: File) => void;
  onClose: () => void;
}) {
  const t = useT();
  const view = useRef<HTMLCanvasElement>(null);
  const [base, setBase] = useState<HTMLCanvasElement | null>(null);
  const [tool, setTool] = useState<Tool>("draw");
  const [color, setColor] = useState(COLORS[2]);
  const [size, setSize] = useState(2); // 1..3
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [texts, setTexts] = useState<TextItem[]>([]);
  const [crop, setCrop] = useState<Crop>({ x: 0, y: 0, w: 1, h: 1 });
  const [draft, setDraft] = useState("");
  const [history, setHistory] = useState<(() => void)[]>([]);
  const [busy, setBusy] = useState(false);
  const live = useRef<Stroke | null>(null);
  const drag = useRef<{ id: number; dx: number; dy: number } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ w: number; h: number } | null>(null);
  // The picture is fitted into the space between the bars, whatever its shape.
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el || !base) return;
    const measure = () => {
      const k = Math.min((el.clientWidth - 16) / base.width, (el.clientHeight - 16) / base.height);
      setFit({ w: Math.max(1, base.width * k), h: Math.max(1, base.height * k) });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [base]);

  useEffect(() => {
    createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions)
      .then((bmp) => {
        const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
        const c = canvasOf(Math.round(bmp.width * k), Math.round(bmp.height * k));
        c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
        setBase(c);
      })
      .catch(onClose);
  }, [file]); // eslint-disable-line react-hooks/exhaustive-deps

  const lineWidth = (b: HTMLCanvasElement, kind: Stroke["kind"], s: number) =>
    (Math.max(b.width, b.height) / (kind === "blur" ? 18 : 140)) * [0, 0.6, 1, 1.8][s];

  /** The picture with everything drawn on it (before cropping). */
  const compose = (b: HTMLCanvasElement, list: Stroke[], tx: TextItem[]) => {
    const out = canvasOf(b.width, b.height);
    const ctx = out.getContext("2d")!;
    ctx.drawImage(b, 0, 0);
    const blurs = list.filter((s) => s.kind === "blur");
    if (blurs.length) {
      // Pixelate: a tiny copy scaled back up, shown only where the blur brush went.
      const small = canvasOf(
        Math.max(1, Math.round(b.width / 28)),
        Math.max(1, Math.round(b.height / 28)),
      );
      small.getContext("2d")!.drawImage(b, 0, 0, small.width, small.height);
      const pix = canvasOf(b.width, b.height);
      const pc = pix.getContext("2d")!;
      pc.imageSmoothingEnabled = false;
      pc.drawImage(small, 0, 0, b.width, b.height);
      const mask = canvasOf(b.width, b.height);
      const mc = mask.getContext("2d")!;
      mc.lineCap = mc.lineJoin = "round";
      mc.strokeStyle = "#fff";
      for (const s of blurs) path(mc, s, b);
      pc.globalCompositeOperation = "destination-in";
      pc.drawImage(mask, 0, 0);
      ctx.drawImage(pix, 0, 0);
    }
    ctx.lineCap = ctx.lineJoin = "round";
    for (const s of list) if (s.kind === "pen") path(ctx, s, b);
    for (const x of tx) {
      const px = (x.size * b.width) / 12;
      ctx.font = `700 ${px}px Vazirmatn, system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = px / 7;
      ctx.strokeStyle = x.color === "#000000" ? "#fff" : "rgba(0,0,0,.55)";
      ctx.strokeText(x.text, x.x * b.width, x.y * b.height);
      ctx.fillStyle = x.color;
      ctx.fillText(x.text, x.x * b.width, x.y * b.height);
    }
    return out;
  };
  const path = (ctx: CanvasRenderingContext2D, s: Stroke, b: HTMLCanvasElement) => {
    ctx.lineWidth = s.width;
    if (s.kind === "pen") ctx.strokeStyle = s.color;
    ctx.beginPath();
    s.pts.forEach((p, i) =>
      i ? ctx.lineTo(p.x * b.width, p.y * b.height) : ctx.moveTo(p.x * b.width, p.y * b.height),
    );
    if (s.pts.length === 1) ctx.lineTo(s.pts[0].x * b.width + 0.1, s.pts[0].y * b.height);
    ctx.stroke();
  };

  const paint = () => {
    const v = view.current;
    if (!v || !base) return;
    const list = live.current ? [...strokes, live.current] : strokes;
    const img = compose(base, list, texts);
    v.width = img.width;
    v.height = img.height;
    v.getContext("2d")!.drawImage(img, 0, 0);
  };
  useLayoutEffect(paint, [base, strokes, texts]); // eslint-disable-line react-hooks/exhaustive-deps

  const at = (e: React.PointerEvent): Pt => {
    const r = view.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const push = (undo: () => void) => setHistory((h) => [...h, undo]);

  const onDown = (e: React.PointerEvent) => {
    if (!base || tool === "crop") return;
    const p = at(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool === "text") {
      const hit = [...texts]
        .reverse()
        .find((x) => Math.abs(x.x - p.x) < 0.15 && Math.abs(x.y - p.y) < 0.05 * x.size);
      if (hit) {
        drag.current = { id: hit.id, dx: p.x - hit.x, dy: p.y - hit.y };
        return;
      }
      if (!draft.trim()) return;
      const item: TextItem = {
        id: Date.now(),
        text: draft.trim(),
        color,
        x: p.x,
        y: p.y,
        size: size + 0.4,
      };
      setTexts((l) => [...l, item]);
      push(() => setTexts((l) => l.filter((x) => x.id !== item.id)));
      setDraft("");
      return;
    }
    live.current = {
      kind: tool === "blur" ? "blur" : "pen",
      color,
      width: lineWidth(base, tool === "blur" ? "blur" : "pen", size),
      pts: [p],
    };
    paint();
  };
  const onMove = (e: React.PointerEvent) => {
    if (drag.current) {
      const p = at(e);
      const d = drag.current;
      setTexts((l) => l.map((x) => (x.id === d.id ? { ...x, x: p.x - d.dx, y: p.y - d.dy } : x)));
      return;
    }
    if (!live.current) return;
    live.current.pts.push(at(e));
    paint();
  };
  const onUp = () => {
    drag.current = null;
    const s = live.current;
    live.current = null;
    if (!s) return;
    setStrokes((l) => [...l, s]);
    push(() => setStrokes((l) => l.filter((x) => x !== s)));
  };

  const rotate = () => {
    if (!base) return;
    // Rotating flattens the drawing into the picture first, so it turns with it.
    const flat = compose(base, strokes, texts);
    const c = canvasOf(flat.height, flat.width);
    const ctx = c.getContext("2d")!;
    ctx.translate(c.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(flat, 0, 0);
    const prev = { base, strokes, texts, crop };
    setBase(c);
    setStrokes([]);
    setTexts([]);
    setCrop({ x: 1 - crop.y - crop.h, y: crop.x, w: crop.h, h: crop.w });
    push(() => {
      setBase(prev.base);
      setStrokes(prev.strokes);
      setTexts(prev.texts);
      setCrop(prev.crop);
    });
  };

  const undo = () => {
    const last = history[history.length - 1];
    if (!last) return;
    last();
    setHistory((h) => h.slice(0, -1));
  };

  const save = async () => {
    if (!base) return;
    setBusy(true);
    const full = compose(base, strokes, texts);
    const cx = Math.round(crop.x * full.width);
    const cy = Math.round(crop.y * full.height);
    const cw = Math.max(1, Math.round(crop.w * full.width));
    const ch = Math.max(1, Math.round(crop.h * full.height));
    const out = canvasOf(cw, ch);
    out.getContext("2d")!.drawImage(full, cx, cy, cw, ch, 0, 0, cw, ch);
    const png = file.type === "image/png";
    const blob = await new Promise<Blob | null>((r) =>
      out.toBlob(r, png ? "image/png" : "image/jpeg", 0.92),
    );
    setBusy(false);
    if (!blob) return;
    const name = file.name.replace(/\.[^.]+$/, "") + (png ? ".png" : ".jpg");
    onDone(new File([blob], name, { type: blob.type }));
  };

  return createPortal(
    <div className="editor" role="dialog" aria-label={t("ed.photo")}>
      <div className="ed-top">
        <button className="ed-btn" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button
          className="ed-icon"
          onClick={undo}
          disabled={!history.length}
          aria-label={t("ed.undo")}
        >
          <Icon name="rotate" size={18} className="flip-x" />
        </button>
        <button className="ed-btn primary" onClick={save} disabled={!base || busy}>
          {busy ? <span className="spinner" /> : t("ed.done")}
        </button>
      </div>
      <div className="ed-stage" ref={stage}>
        {!base && <span className="spinner" />}
        <div className="ed-canvas-wrap" style={fit ? { width: fit.w, height: fit.h } : undefined}>
          <canvas
            ref={view}
            className={`ed-canvas tool-${tool}`}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
          />
          {base && tool === "crop" && <CropBox crop={crop} onChange={setCrop} />}
          {base && tool !== "crop" && (crop.w < 1 || crop.h < 1) && <CropShade crop={crop} />}
        </div>
      </div>
      <div className="ed-tools">
        {tool === "crop" ? (
          <div className="ed-row">
            <button className="ed-chip" onClick={rotate}>
              <Icon name="rotate" size={16} />
              {t("ed.rotate")}
            </button>
            {[
              ["ed.free", 0],
              ["1:1", 1],
              ["4:3", 4 / 3],
              ["16:9", 16 / 9],
            ].map(([label, ratio]) => (
              <button
                key={label as string}
                className="ed-chip"
                onClick={() => {
                  if (!ratio || !base) return setCrop({ x: 0, y: 0, w: 1, h: 1 });
                  const r = (ratio as number) * (base.height / base.width); // crop w/h in 0..1 units
                  const w = r >= 1 ? 1 : r;
                  const h = r >= 1 ? 1 / r : 1;
                  setCrop({ x: (1 - w) / 2, y: (1 - h) / 2, w, h });
                }}
              >
                {(label as string).startsWith("ed.") ? t(label as "ed.free") : (label as string)}
              </button>
            ))}
          </div>
        ) : (
          <div className="ed-row">
            {tool !== "blur" &&
              COLORS.map((c) => (
                <button
                  key={c}
                  className={`ed-color${c === color ? " on" : ""}`}
                  style={{ background: c }}
                  onClick={() => setColor(c)}
                  aria-label={c}
                />
              ))}
            <span className="ed-sizes">
              {[1, 2, 3].map((n) => (
                <button
                  key={n}
                  className={n === size ? "on" : ""}
                  onClick={() => setSize(n)}
                  aria-label={`${n}`}
                >
                  <i style={{ width: 4 + n * 4, height: 4 + n * 4 }} />
                </button>
              ))}
            </span>
          </div>
        )}
        {tool === "text" && (
          <input
            className="input ed-text-in"
            value={draft}
            maxLength={80}
            placeholder={t("ed.textHint")}
            onChange={(e) => setDraft(e.target.value)}
          />
        )}
        <div className="ed-tabs" role="tablist">
          {(
            [
              ["crop", "ed.crop"],
              ["draw", "ed.draw"],
              ["text", "ed.text"],
              ["blur", "ed.blur"],
            ] as [Tool, string][]
          ).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={tool === k} onClick={() => setTool(k)}>
              {t(label as "ed.crop")}
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function CropShade({ crop }: { crop: Crop }) {
  return (
    <div
      className="ed-crop shade"
      style={{
        left: `${crop.x * 100}%`,
        top: `${crop.y * 100}%`,
        width: `${crop.w * 100}%`,
        height: `${crop.h * 100}%`,
      }}
    />
  );
}

/** The crop frame: drag inside to move it, drag a corner to resize it. */
function CropBox({ crop, onChange }: { crop: Crop; onChange: (c: Crop) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const start = (e: React.PointerEvent, corner: string) => {
    e.stopPropagation();
    e.preventDefault();
    const parent = box.current!.parentElement!.getBoundingClientRect();
    const c0 = { ...crop };
    const x0 = e.clientX;
    const y0 = e.clientY;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) / parent.width;
      const dy = (ev.clientY - y0) / parent.height;
      let { x, y, w, h } = c0;
      const min = 0.08;
      if (corner === "move") {
        x = Math.min(1 - w, Math.max(0, x + dx));
        y = Math.min(1 - h, Math.max(0, y + dy));
      } else {
        if (corner.includes("l")) {
          const nx = Math.min(x + w - min, Math.max(0, x + dx));
          w += x - nx;
          x = nx;
        }
        if (corner.includes("r")) w = Math.min(1 - x, Math.max(min, w + dx));
        if (corner.includes("t")) {
          const ny = Math.min(y + h - min, Math.max(0, y + dy));
          h += y - ny;
          y = ny;
        }
        if (corner.includes("b")) h = Math.min(1 - y, Math.max(min, h + dy));
      }
      onChange({ x, y, w, h });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      ref={box}
      className="ed-crop"
      style={{
        left: `${crop.x * 100}%`,
        top: `${crop.y * 100}%`,
        width: `${crop.w * 100}%`,
        height: `${crop.h * 100}%`,
      }}
      onPointerDown={(e) => start(e, "move")}
    >
      {["tl", "tr", "bl", "br"].map((c) => (
        <span key={c} className={`ed-handle ${c}`} onPointerDown={(e) => start(e, c)} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------- video

export interface VideoEdit {
  start: number;
  end: number;
  cover?: Blob;
  coverUrl?: string;
}

const canReencode = () =>
  typeof MediaRecorder !== "undefined" &&
  "captureStream" in HTMLCanvasElement.prototype &&
  typeof AudioContext !== "undefined";

/** Video editor: trim points, a cover picked from a frame, and a smaller copy made here. */
export function VideoEditor({
  file,
  url,
  value,
  onDone,
  onClose,
}: {
  file: File;
  url: string;
  value?: VideoEdit;
  /** A new file when a smaller copy was made (already trimmed), and the trim/cover settings. */
  onDone: (edit: VideoEdit, replaced?: File) => void;
  onClose: () => void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const v = useRef<HTMLVideoElement>(null);
  const [dur, setDur] = useState(0);
  const [start, setStart] = useState(value?.start || 0);
  const [end, setEnd] = useState(value?.end || 0);
  const [cover, setCover] = useState<{ blob: Blob; url: string } | null>(
    value?.cover && value.coverUrl ? { blob: value.cover, url: value.coverUrl } : null,
  );
  const [quality, setQuality] = useState<0 | 720 | 480>(0);
  const [progress, setProgress] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const stop = useRef(false);

  const onMeta = () => {
    const d = v.current?.duration || 0;
    if (!isFinite(d)) return;
    setDur(d);
    if (!end) setEnd(d);
  };
  useEffect(() => {
    const el = v.current;
    if (!el) return;
    const tick = () => {
      if (el.currentTime >= end - 0.05 && end > 0 && !el.paused) {
        el.pause();
        el.currentTime = start;
      }
    };
    el.addEventListener("timeupdate", tick);
    return () => el.removeEventListener("timeupdate", tick);
  }, [start, end]);

  const grabCover = async () => {
    const el = v.current;
    if (!el || !el.videoWidth) return;
    const c = canvasOf(el.videoWidth, el.videoHeight);
    c.getContext("2d")!.drawImage(el, 0, 0);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.85));
    if (!blob) return;
    if (cover) URL.revokeObjectURL(cover.url);
    setCover({ blob, url: URL.createObjectURL(blob) });
  };

  /** Plays the clip into a canvas and records it smaller, in real time. */
  const reencode = async (height: number): Promise<File | null> => {
    const src = document.createElement("video");
    src.src = url;
    src.playsInline = true;
    src.crossOrigin = "anonymous";
    await new Promise((r) => (src.onloadedmetadata = r));
    const k = Math.min(1, height / Math.min(src.videoWidth, src.videoHeight));
    const c = canvasOf(
      Math.round((src.videoWidth * k) / 2) * 2,
      Math.round((src.videoHeight * k) / 2) * 2,
    );
    const ctx = c.getContext("2d")!;
    const ac = new AudioContext();
    const dest = ac.createMediaStreamDestination();
    try {
      ac.createMediaElementSource(src).connect(dest);
    } catch {
      /* no sound track */
    }
    const stream = new MediaStream([
      ...c.captureStream(30).getVideoTracks(),
      ...dest.stream.getAudioTracks(),
    ]);
    const types = [
      "video/mp4;codecs=avc1,mp4a.40.2",
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm",
    ];
    const mime = types.find((x) => MediaRecorder.isTypeSupported(x)) || "";
    const rec = new MediaRecorder(stream, {
      mimeType: mime || undefined,
      videoBitsPerSecond: height >= 720 ? 2_500_000 : 1_000_000,
      audioBitsPerSecond: 96_000,
    });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    src.currentTime = start;
    await new Promise((r) => (src.onseeked = r));
    const stopAt = end || src.duration;
    stop.current = false;
    rec.start(1000);
    await src.play();
    await new Promise<void>((resolve) => {
      const draw = () => {
        ctx.drawImage(src, 0, 0, c.width, c.height);
        setProgress(Math.min(1, (src.currentTime - start) / Math.max(0.1, stopAt - start)));
        if (stop.current || src.currentTime >= stopAt || src.ended) return resolve();
        requestAnimationFrame(draw);
      };
      draw();
    });
    src.pause();
    await new Promise((r) => {
      rec.onstop = r;
      rec.stop();
    });
    ac.close();
    if (stop.current) return null;
    const type = (mime || "video/webm").split(";")[0];
    const blob = new Blob(chunks, { type });
    const name = file.name.replace(/\.[^.]+$/, "") + (type.includes("mp4") ? ".mp4" : ".webm");
    return new File([blob], name, { type });
  };

  const done = async () => {
    const edit: VideoEdit = {
      start: start > 0.05 ? start : 0,
      end: end && dur && end < dur - 0.05 ? end : 0,
      cover: cover?.blob,
      coverUrl: cover?.url,
    };
    if (quality && canReencode()) {
      setProgress(0);
      try {
        const f = await reencode(quality);
        setProgress(null);
        if (!f) return;
        // The copy is already cut to the trim points.
        onDone({ start: 0, end: 0, cover: edit.cover, coverUrl: edit.coverUrl }, f);
      } catch {
        setProgress(null);
        useApp.getState().toast(t("ed.reencodeFailed"), "error");
      }
      return;
    }
    onDone(edit);
  };

  const pct = (x: number) => (dur ? (x / dur) * 100 : 0);
  return createPortal(
    <div className="editor" role="dialog" aria-label={t("ed.video")}>
      <div className="ed-top">
        <button className="ed-btn" onClick={() => ((stop.current = true), onClose())}>
          {t("common.cancel")}
        </button>
        <span />
        <button className="ed-btn primary" onClick={done} disabled={progress !== null}>
          {progress !== null ? `${Math.round(progress * 100)}%` : t("ed.done")}
        </button>
      </div>
      <div className="ed-stage">
        <video
          ref={v}
          src={url}
          playsInline
          preload="auto"
          className="ed-video"
          poster={cover?.url}
          onLoadedMetadata={onMeta}
          onDurationChange={onMeta}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
        />
      </div>
      <div className="ed-tools">
        <div className="ed-trim" dir="ltr">
          <button
            className="ed-icon"
            aria-label="play"
            onClick={() => {
              const el = v.current;
              if (!el) return;
              if (!el.paused) return el.pause();
              if (el.currentTime < start || el.currentTime >= end - 0.05) el.currentTime = start;
              el.play().catch(() => {});
            }}
          >
            <Icon name={playing ? "pause" : "play"} size={18} filled={!playing} />
          </button>
          <div className="ed-range">
            <span
              className="ed-sel"
              style={{ left: `${pct(start)}%`, width: `${pct(end - start)}%` }}
            />
            <input
              type="range"
              min={0}
              max={dur || 0}
              step={0.05}
              value={start}
              onChange={(e) => {
                const x = Math.min(Number(e.target.value), end - 0.5);
                setStart(Math.max(0, x));
                if (v.current) v.current.currentTime = Math.max(0, x);
              }}
              aria-label={t("ed.start")}
            />
            <input
              type="range"
              min={0}
              max={dur || 0}
              step={0.05}
              value={end}
              onChange={(e) => {
                const x = Math.max(Number(e.target.value), start + 0.5);
                setEnd(Math.min(dur, x));
                if (v.current) v.current.currentTime = Math.min(dur, x);
              }}
              aria-label={t("ed.end")}
            />
          </div>
          <span className="ed-time">{duration(Math.max(0, end - start), lang)}</span>
        </div>
        <div className="ed-row">
          <button className="ed-chip" onClick={grabCover}>
            <Icon name="image" size={15} />
            {cover ? t("ed.coverSet") : t("ed.cover")}
          </button>
          {canReencode() &&
            ([0, 720, 480] as const).map((q) => (
              <button
                key={q}
                className={`ed-chip${quality === q ? " on" : ""}`}
                onClick={() => setQuality(q)}
              >
                {q ? `${q}p` : t("ed.original")}
              </button>
            ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------- voice

/** Peaks of a recording, for drawing its waveform. */
async function peaks(buf: AudioBuffer, n: number) {
  const d = buf.getChannelData(0);
  const step = Math.max(1, Math.floor(d.length / n));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = i * step; j < Math.min(d.length, (i + 1) * step); j += 8)
      m = Math.max(m, Math.abs(d[j]));
    out.push(m);
  }
  const top = Math.max(0.01, ...out);
  return out.map((x) => Math.max(0.08, x / top));
}

/** A WAV file (mono, 16-bit) of part of a recording. */
function toWav(buf: AudioBuffer, from: number, to: number): Blob {
  const rate = Math.min(buf.sampleRate, 24000);
  const src = buf.getChannelData(0);
  const step = buf.sampleRate / rate;
  const a = Math.floor(from * buf.sampleRate);
  const b = Math.min(src.length, Math.floor(to * buf.sampleRate));
  const n = Math.max(0, Math.floor((b - a) / step));
  const view = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o: number, s: string) =>
    [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  view.setUint32(4, 36 + n * 2, true);
  str(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, src[a + Math.floor(i * step)]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([view], { type: "audio/wav" });
}

/** A finished hands-free recording: listen, cut the ends, then send or throw away. */
export function VoiceDraft({
  blob,
  onSend,
  onDiscard,
}: {
  blob: Blob;
  onSend: (b: Blob, name: string) => void;
  onDiscard: () => void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [buf, setBuf] = useState<AudioBuffer | null>(null);
  const [bars, setBars] = useState<number[]>([]);
  const [a, setA] = useState(0);
  const [b, setB] = useState(1);
  const [pos, setPos] = useState(0);
  const [playing, setPlaying] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const url = useRef("");
  useEffect(() => {
    url.current = URL.createObjectURL(blob);
    const el = new Audio(url.current);
    audio.current = el;
    el.ontimeupdate = () => setPos(el.currentTime);
    el.onpause = () => setPlaying(false);
    el.onplay = () => setPlaying(true);
    const ac = new AudioContext();
    blob
      .arrayBuffer()
      .then((x) => ac.decodeAudioData(x))
      .then(async (d) => {
        setBuf(d);
        setBars(await peaks(d, 48));
      })
      .catch(() => {})
      .finally(() => ac.close());
    return () => {
      el.pause();
      URL.revokeObjectURL(url.current);
    };
  }, [blob]);
  const dur = buf?.duration || 0;
  useEffect(() => {
    const el = audio.current;
    if (el && dur && playing && el.currentTime >= b * dur) {
      el.pause();
      el.currentTime = a * dur;
    }
  }, [pos, a, b, dur, playing]);
  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    if (dur && (el.currentTime < a * dur || el.currentTime >= b * dur - 0.05))
      el.currentTime = a * dur;
    el.play().catch(() => {});
  };
  const dragHandle = (which: "a" | "b") => (e: React.PointerEvent<HTMLSpanElement>) => {
    e.preventDefault();
    const track = e.currentTarget.parentElement!.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const f = Math.max(0, Math.min(1, (ev.clientX - track.left) / track.width));
      if (which === "a") setA(Math.min(f, b - 0.05));
      else setB(Math.max(f, a + 0.05));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const send = () => {
    audio.current?.pause();
    if (buf && (a > 0.01 || b < 0.99)) onSend(toWav(buf, a * dur, b * dur), "voice.wav");
    else onSend(blob, "");
  };
  return (
    <div className="voice-draft" dir="ltr">
      <button className="icon-btn" onClick={onDiscard} aria-label={t("common.delete")}>
        <Icon name="trash" size={19} />
      </button>
      <button className="vd-pp" onClick={toggle} aria-label="play">
        <Icon name={playing ? "pause" : "play"} size={16} filled={!playing} />
      </button>
      <div className="vd-track">
        <div className="vd-bars">
          {(bars.length ? bars : Array(48).fill(0.15)).map((h, i) => {
            const f = i / 48;
            return (
              <i
                key={i}
                className={f < a || f > b ? "out" : dur && f <= pos / dur ? "on" : ""}
                style={{ height: `${h * 100}%` }}
              />
            );
          })}
        </div>
        {buf && (
          <>
            <span
              className="vd-h"
              style={{ left: `${a * 100}%` }}
              onPointerDown={dragHandle("a")}
            />
            <span
              className="vd-h end"
              style={{ left: `${b * 100}%` }}
              onPointerDown={dragHandle("b")}
            />
          </>
        )}
      </div>
      <span className="vd-time">{duration(Math.max(0, (b - a) * dur), lang)}</span>
      <button className="send vd-send" onClick={send} aria-label={t("chat.send")}>
        <Icon name="plane" size={18} filled />
      </button>
    </div>
  );
}
