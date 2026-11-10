import { create } from "zustand";
import { mediaUrl } from "./api";
import { useApp } from "./store";
import type { Message } from "./types";
import { releaseMic } from "./voice";

// One music player for the whole app: audio files play here, keep playing while you move between
// chats, go to the next or previous file of the same chat, and show on the phone's lock screen.

interface PlayerState {
  track: Message | null;
  playing: boolean;
  pos: number;
  dur: number;
  play(m: Message): void;
  toggle(): void;
  next(): void;
  prev(): void;
  seek(sec: number): void;
  stop(): void;
}

const audio = typeof Audio !== "undefined" ? new Audio() : null;

/** The audio files of the track's chat, oldest first. */
function queueOf(m: Message) {
  return (useApp.getState().messages[m.chatId] || []).filter(
    (x) => x.kind === "audio" && x.media?.id && x.id > 0,
  );
}

function title(m: Message) {
  return (m.media?.name || m.text || "Audio").replace(/\.[a-z0-9]{2,4}$/i, "");
}

export const usePlayer = create<PlayerState>((set, get) => ({
  track: null,
  playing: false,
  pos: 0,
  dur: 0,
  play(m) {
    if (!audio || !m.media?.id) return;
    releaseMic();
    document.querySelectorAll("audio, video").forEach((x) => (x as HTMLMediaElement).pause());
    if (get().track?.id !== m.id) {
      audio.src = mediaUrl(m.media.id);
      set({ track: m, pos: 0, dur: 0 });
    }
    audio.play().catch(() => set({ playing: false }));
    const ms = navigator.mediaSession;
    if (ms && "MediaMetadata" in window) {
      const chat = useApp.getState().chats[m.chatId];
      ms.metadata = new MediaMetadata({
        title: title(m),
        artist: m.sender.displayName,
        album: chat?.title || "NeoChat",
      });
    }
  },
  toggle() {
    if (!audio || !get().track) return;
    if (audio.paused) get().play(get().track!);
    else audio.pause();
  },
  next() {
    const t = get().track;
    if (!t) return;
    const q = queueOf(t);
    const i = q.findIndex((x) => x.id === t.id);
    if (i >= 0 && i + 1 < q.length) get().play(q[i + 1]);
    else get().stop();
  },
  prev() {
    const t = get().track;
    if (!t || !audio) return;
    if (audio.currentTime > 3) return void (audio.currentTime = 0);
    const q = queueOf(t);
    const i = q.findIndex((x) => x.id === t.id);
    if (i > 0) get().play(q[i - 1]);
    else audio.currentTime = 0;
  },
  seek(sec) {
    if (audio && isFinite(sec)) audio.currentTime = sec;
  },
  stop() {
    audio?.pause();
    if (audio) audio.removeAttribute("src");
    set({ track: null, playing: false, pos: 0, dur: 0 });
    if (navigator.mediaSession) navigator.mediaSession.metadata = null;
  },
}));

export const trackTitle = title;

if (audio) {
  audio.preload = "auto";
  audio.addEventListener("play", () => usePlayer.setState({ playing: true }));
  audio.addEventListener("pause", () => usePlayer.setState({ playing: false }));
  audio.addEventListener("timeupdate", () => usePlayer.setState({ pos: audio.currentTime }));
  audio.addEventListener(
    "durationchange",
    () => isFinite(audio.duration) && usePlayer.setState({ dur: audio.duration }),
  );
  audio.addEventListener("ended", () => usePlayer.getState().next());
  const ms = typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
  if (ms) {
    const on = (a: MediaSessionAction, fn: MediaSessionActionHandler) => {
      try {
        ms.setActionHandler(a, fn);
      } catch {
        /* not supported here */
      }
    };
    on("play", () => usePlayer.getState().toggle());
    on("pause", () => audio.pause());
    on("nexttrack", () => usePlayer.getState().next());
    on("previoustrack", () => usePlayer.getState().prev());
    on("seekto", (d) => d.seekTime !== undefined && usePlayer.getState().seek(d.seekTime));
  }
}

// ---------------------------------------------------------------------------- voice messages

const RATE_KEY = "neochat.voice.rate";
export const RATES = [1, 1.5, 2];

export function voiceRate(): number {
  try {
    const n = Number(localStorage.getItem(RATE_KEY));
    return RATES.includes(n) ? n : 1;
  } catch {
    return 1;
  }
}

export function setVoiceRate(n: number) {
  try {
    localStorage.setItem(RATE_KEY, String(n));
  } catch {
    /* not remembered */
  }
  document
    .querySelectorAll<HTMLAudioElement>(".voice-box audio")
    .forEach((a) => (a.playbackRate = n));
}

/** Where each voice message was paused, so it goes on from there. */
export const voiceResume = new Map<number, number>();

/** After a voice message ends, the next one below it in the chat plays by itself. */
export function playNextVoice(from: HTMLElement) {
  const boxes = Array.from(
    document.querySelectorAll<HTMLElement>(".messages .voice-box[data-voice]"),
  );
  const i = boxes.indexOf(from);
  const next = boxes[i + 1];
  next?.querySelector<HTMLButtonElement>(".pp")?.click();
}
