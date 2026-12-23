// How good calls look and sound: what to capture, which codec to send it with and how many bits it
// may take. Shared by one-to-one calls (call.ts) and group calls and meetings (gcall.ts).
//
// Media travels over WebRTC, the one real-time protocol every browser and phone has built in. It
// already measures the link many times a second and sends as much as the link takes, so the numbers
// here are not targets: they are ceilings high enough that a good link, camera and screen are never
// held back by the app.

/** auto: the best this device handles; max: up to 4K whatever the device; saver: little data. */
export type Quality = "auto" | "max" | "saver";

export function quality(): Quality {
  try {
    const v = localStorage.getItem("call.quality");
    return v === "max" || v === "saver" ? v : "auto";
  } catch {
    return "auto";
  }
}

export function setQuality(q: Quality) {
  try {
    localStorage.setItem("call.quality", q);
  } catch {
    /* for this visit only */
  }
}

const phone =
  /Android|iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const cores = navigator.hardwareConcurrency || 4;
/** A computer that can encode large pictures without hardware help. */
const strong = !phone && cores >= 8;

// --- what to capture ---------------------------------------------------------------------------

const size = (w: number, h: number, minFps?: number): MediaTrackConstraints => ({
  width: { ideal: w },
  height: { ideal: h },
  // Some cameras offer 4K at 5 frames a second; a smooth smaller picture is better than that.
  frameRate: minFps ? { min: minFps, ideal: 30 } : { ideal: 30 },
});

/**
 * Camera settings to try, best first. room: a group call, where the picture is seen on a tile or a
 * stage and is encoded in several sizes at once.
 */
export function cameraShapes(
  facing: "user" | "environment",
  room = false,
): MediaTrackConstraints[] {
  const q = quality();
  const uhd = size(3840, 2160, 24);
  const fhd = size(1920, 1080, 24);
  const list =
    q === "saver"
      ? [size(640, 360)]
      : q === "max" || (strong && !room)
        ? [uhd, fhd, size(1280, 720)]
        : [fhd, size(1280, 720)];
  return list.map((c) => ({ facingMode: facing, ...c }));
}

/**
 * What to capture of a screen: every pixel it has, as smoothly as this device can send it, with its
 * sound. The whole system's sound is asked for only where the browser can leave this call out of
 * it; elsewhere the others would hear themselves, so there a tab's sound is offered but not the
 * system's.
 */
export function screenOptions(): DisplayMediaStreamOptions {
  const q = quality();
  const fps = q === "saver" ? 10 : strong || q === "max" ? 60 : 30;
  const known = navigator.mediaDevices.getSupportedConstraints() as Record<string, boolean>;
  return {
    video: {
      frameRate: { ideal: fps, max: fps },
      ...(q === "saver" && { width: { max: 1920 }, height: { max: 1080 } }),
    },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      ...(known.restrictOwnAudio && { restrictOwnAudio: true }),
    },
    systemAudio: known.restrictOwnAudio ? "include" : "exclude",
    selfBrowserSurface: "exclude",
    surfaceSwitching: "include",
  } as DisplayMediaStreamOptions;
}

/** Opens the picker. A browser that rejects one of the wishes above is asked for the plain screen. */
export async function captureScreen(): Promise<MediaStream> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(screenOptions());
  } catch (e) {
    const n = (e as DOMException)?.name;
    if (n !== "TypeError" && n !== "OverconstrainedError" && n !== "NotSupportedError") throw e;
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
  }
  // "detail": text stays sharp, and codecs switch on their tools for screens.
  stream.getVideoTracks().forEach((tr) => (tr.contentHint = "detail"));
  stream.getAudioTracks().forEach((tr) => (tr.contentHint = "music"));
  return stream;
}

/** Closing the picker is not an error; the system refusing to capture is. */
export const pickerClosed = (e: unknown) =>
  (e as DOMException)?.name === "NotAllowedError" && !/system/i.test(String(e));

// --- how many bits -----------------------------------------------------------------------------

export type Codec = "av1" | "vp9" | "h264" | "h265" | "vp8";

/** Bits compared to VP8 and H.264 for the same picture. */
const thrift: Record<string, number> = { av1: 0.65, h265: 0.7, vp9: 0.75 };

/**
 * The ceiling for a picture of this size, in bits per second: enough that more would not be
 * visible. Still parts cost next to nothing, so a screen normally stays far below its ceiling.
 */
export function ceiling(
  what: "camera" | "screen",
  w: number,
  h: number,
  fps: number,
  codec = "vp8",
): number {
  const full = (w * h) / (1920 * 1080);
  const base = what === "screen" ? 12_000_000 : 7_000_000;
  const bits = base * Math.pow(full, 0.8) * Math.pow(Math.max(fps, 10) / 30, 0.6);
  const v = bits * (thrift[codec] || 1);
  if (quality() === "saver") return Math.min(v, what === "screen" ? 1_500_000 : 500_000);
  return Math.round(Math.max(150_000, Math.min(v, 60_000_000)));
}

/** The voice: full-band Opus. Its share of the link comes before any picture's. */
export const voiceRate = () => (quality() === "saver" ? 24_000 : 64_000);
/** A shared screen's sound is music and film: stereo at a rate nobody can tell from the original. */
export const soundRate = () => (quality() === "saver" ? 48_000 : 192_000);

export async function tuneVoice(sender: RTCRtpSender | undefined, rate: number) {
  const p = sender?.getParameters();
  if (!sender || !p?.encodings?.length) return;
  p.encodings.forEach((e) => {
    e.maxBitrate = rate;
    e.priority = "high";
    e.networkPriority = "high";
  });
  await sender.setParameters(p).catch(() => {});
}

/** Reads it from parameters at hand: asking the sender again would make those unusable to set. */
export const codecOf = (p: RTCRtpSendParameters): string =>
  p.codecs?.[0]?.mimeType.split("/")[1]?.toLowerCase() || "vp8";

/** The size and frame rate a track really has. */
export function shapeOf(track: MediaStreamTrack) {
  const s = track.getSettings();
  return { w: s.width || 1280, h: s.height || 720, fps: s.frameRate || 30 };
}

/**
 * By how much to shrink a picture for a viewer who shows it in w × h pixels (0: not known). Only in
 * whole steps, so it does not change with every pixel a window is resized.
 */
export function shrink(src: { w: number; h: number }, view: { w: number; h: number } | null) {
  if (!view?.w || !view.h) return 1;
  const long = Math.max(src.w, src.h) / Math.max(view.w, view.h);
  const short = Math.min(src.w, src.h) / Math.min(view.w, view.h);
  // The view may show it whole or cropped to fill; keep enough pixels for both.
  const by = Math.min(long, short) * 1.05;
  return [4, 3, 2, 1.5].find((x) => by >= x) || 1;
}

// --- which codec -------------------------------------------------------------------------------

type Info = { supported: boolean; smooth: boolean; powerEfficient: boolean };
async function ability(kind: "encode" | "decode", codec: Codec, w: number, h: number, fps: number) {
  const mc = navigator.mediaCapabilities;
  const caps = (
    kind === "encode" ? RTCRtpSender.getCapabilities : RTCRtpReceiver.getCapabilities
  )?.("video")?.codecs;
  const has = !!caps?.some((c) => c.mimeType.toLowerCase() === `video/${codec}`);
  if (!has) return null;
  const video = {
    contentType: `video/${codec === "h264" ? "H264" : codec.toUpperCase()}`,
    width: w,
    height: h,
    bitrate: 5_000_000,
    framerate: fps,
  };
  try {
    const cfg = { type: "webrtc", video } as unknown as MediaDecodingConfiguration;
    return (
      kind === "encode"
        ? await mc.encodingInfo(cfg as unknown as MediaEncodingConfiguration)
        : await mc.decodingInfo(cfg)
    ) as Info;
  } catch {
    return { supported: true, smooth: true, powerEfficient: false };
  }
}

/** The codecs this device can play well at full HD; the room picks among those everybody has. */
export async function playable(): Promise<Codec[]> {
  const list: Codec[] = ["av1", "vp9", "h264", "vp8"];
  const ok = await Promise.all(list.map((c) => ability("decode", c, 1920, 1080, 30)));
  return list.filter((_, i) => ok[i]?.supported && ok[i]?.smooth);
}

/**
 * The best codecs for sending, best first; codecs not named keep the browser's own order after
 * these. AV1 and VP9 give a clearly better picture for the same bits, most of all for screens, but
 * without hardware help they need a strong computer; phones keep the codec their chip encodes.
 */
export function bestCodecs(what: "camera" | "screen" | "room"): Promise<Codec[]> {
  const key = `${what}:${quality()}`;
  return (known[key] ||= rankCodecs(what));
}
const known: Record<string, Promise<Codec[]>> = {};
async function rankCodecs(what: "camera" | "screen" | "room"): Promise<Codec[]> {
  const out: Codec[] = [];
  if (quality() === "saver" && phone) return out;
  const av1 = await ability("encode", "av1", 1920, 1080, 30);
  const vp9 = await ability("encode", "vp9", 1920, 1080, 30);
  const chip = (i: Info | null) => !!i?.supported && i.smooth && i.powerEfficient;
  const soft = (i: Info | null) => !!i?.supported && i.smooth && !phone;
  if (what === "screen") {
    if (chip(av1) || (soft(av1) && cores >= 4)) out.push("av1");
    if (chip(vp9) || soft(vp9)) out.push("vp9");
  } else {
    if (what === "camera" && chip(av1)) out.push("av1");
    if (chip(vp9) || (soft(vp9) && strong)) out.push("vp9");
  }
  return out;
}

/** Puts these codecs first in what this transceiver offers or answers. */
export function prefer(tr: RTCRtpTransceiver, order: string[], kind: "audio" | "video" = "video") {
  if (!order.length || !tr.setCodecPreferences) return;
  const all = RTCRtpReceiver.getCapabilities?.(kind)?.codecs;
  if (!all) return;
  const rank = (mime: string) => {
    const i = order.indexOf(mime.split("/")[1].toLowerCase());
    return i < 0 ? order.length : i;
  };
  try {
    tr.setCodecPreferences(
      all
        .map((c, i) => ({ c, i }))
        .sort((a, b) => rank(a.c.mimeType) - rank(b.c.mimeType) || a.i - b.i)
        .map((x) => x.c),
    );
  } catch {
    /* the browser's own order stays */
  }
}

// --- session descriptions ------------------------------------------------------------------------

/** Runs over the media sections of a session description. */
function sections(sdp: string, change: (lines: string[], mid: string) => string[]): string {
  const parts = sdp.split(/\r\n(?=m=)/);
  return parts
    .map((p, i) => {
      if (!i && !p.startsWith("m=")) return p;
      const end = p.endsWith("\r\n") ? "\r\n" : "";
      const lines = p.split("\r\n").filter(Boolean);
      const mid = lines.find((l) => l.startsWith("a=mid:"))?.slice(6) || "";
      return change(lines, mid).join("\r\n") + end;
    })
    .join("\r\n");
}

/**
 * In the other side's description: start with this many kilobits a second instead of the usual 300,
 * so the picture is sharp from the first second. The browser corrects it within a moment either way.
 */
export function quickStart(sdp: string): string {
  if (quality() === "saver") return sdp;
  const kbps = phone ? 1200 : 2000;
  return sections(sdp, (lines) => {
    if (!lines[0].startsWith("m=video")) return lines;
    for (const l of [...lines]) {
      const m = /^a=rtpmap:(\d+) (VP8|VP9|AV1|H264|H265)\//i.exec(l);
      if (!m) continue;
      const at = lines.findIndex((x) => x.startsWith(`a=fmtp:${m[1]} `));
      if (at < 0)
        lines.splice(lines.indexOf(l) + 1, 0, `a=fmtp:${m[1]} x-google-start-bitrate=${kbps}`);
      else if (!lines[at].includes("x-google-start"))
        lines[at] += `;x-google-start-bitrate=${kbps}`;
    }
    return lines;
  });
}

/** Moves codecs to the front of the other side's list, for one of its media sections. */
export function codecFirst(sdp: string, mid: string, order: string[]): string {
  if (!order.length) return sdp;
  return sections(sdp, (lines, id) => {
    if (id !== mid) return lines;
    const head = lines[0].split(" ");
    const pts = head.slice(3);
    const name: Record<string, string> = {};
    const apt: Record<string, string> = {};
    for (const l of lines) {
      const m = /^a=rtpmap:(\d+) ([^/]+)\//.exec(l);
      if (m) name[m[1]] = m[2].toLowerCase();
      const f = /^a=fmtp:(\d+) apt=(\d+)/.exec(l);
      if (f) apt[f[1]] = f[2];
    }
    const rank = (pt: string) => {
      const i = order.indexOf(name[apt[pt] || pt] || "");
      return i < 0 ? order.length : i;
    };
    const sorted = pts.map((pt, i) => ({ pt, i }));
    sorted.sort((a, b) => rank(a.pt) - rank(b.pt) || a.i - b.i);
    lines[0] = [...head.slice(0, 3), ...sorted.map((x) => x.pt)].join(" ");
    return lines;
  });
}

/** Stereo for a shared screen's sound (Opus is mono unless a description says otherwise). */
export function stereo(sdp: string, is: (mid: string, lines: string[]) => boolean): string {
  return sections(sdp, (lines, mid) => {
    if (!lines[0].startsWith("m=audio") || !is(mid, lines)) return lines;
    const pt = lines.map((l) => /^a=rtpmap:(\d+) opus\//i.exec(l)?.[1]).find(Boolean);
    return lines.map((l) =>
      pt && l.startsWith(`a=fmtp:${pt} `) && !l.includes("stereo=1")
        ? `${l};stereo=1;sprop-stereo=1;maxaveragebitrate=${soundRate()}`
        : l,
    );
  });
}

/** "4K", "2K", "Full HD", "HD" for a picture of this size, or "" below that. */
export function sizeName(w: number, h: number): string {
  const px = w * h;
  return px >= 3200 * 1800
    ? "4K"
    : px >= 2300 * 1260
      ? "2K"
      : px >= 1700 * 900
        ? "Full HD"
        : px >= 1150 * 640
          ? "HD"
          : "";
}
