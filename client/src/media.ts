import type { translate } from "./i18n";

// Getting the microphone and camera on every kind of phone: shared by one-to-one and group calls.

const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
export const errName = (e: unknown) => (e as { name?: string })?.name || "Error";

/**
 * One getUserMedia request that tries a few shapes before giving up. Many Android phones release
 * the microphone or camera a moment late (a voice message just recorded, the previous call, the
 * ringtone), so "busy" is retried after a short wait; settings a device cannot meet fall back to
 * plain ones. A refusal is final: asking again would only be refused again.
 */
export async function grab(shapes: MediaStreamConstraints[]): Promise<MediaStream> {
  let last: unknown = null;
  for (const c of shapes) {
    for (const delay of [0, 400, 1000]) {
      if (delay) await wait(delay);
      try {
        return await navigator.mediaDevices.getUserMedia(c);
      } catch (e) {
        last = e;
        const n = errName(e);
        if (n === "NotAllowedError" || n === "SecurityError") throw e;
        // Busy or interrupted: the same request again after a pause. Anything else: next shape.
        if (n !== "NotReadableError" && n !== "AbortError" && n !== "TrackStartError") break;
      }
    }
  }
  throw last;
}

/** What went wrong with the microphone or camera, in words the person can act on. */
export function mediaProblem(e: unknown, what: "mic" | "camera"): Parameters<typeof translate>[1] {
  if (!navigator.mediaDevices?.getUserMedia)
    return window.isSecureContext ? "call.unsupported" : "call.noMedia";
  const n = errName(e);
  if (n === "NotAllowedError" || n === "PermissionDeniedError" || n === "SecurityError")
    return what === "mic" ? "call.micDenied" : "call.camDenied";
  if (n === "NotReadableError" || n === "TrackStartError" || n === "AbortError")
    return "call.deviceBusy";
  if (n === "NotFoundError" || n === "DevicesNotFoundError")
    return what === "mic" ? "call.noMic" : "call.noCamera";
  return "call.noMedia";
}
