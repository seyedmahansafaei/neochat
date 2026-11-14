import { create } from "zustand";
import { get, post, upload } from "./api";
import { translate } from "./i18n";
import { isIOS } from "./pwa";
import { useApp } from "./store";
import { releaseMic } from "./voice";
import { onEvent, wsSend } from "./ws";

// Group calls, voice chats and live streams. The device keeps one connection to the server's media
// relay: it sends its microphone, camera and screen once, and receives everyone else's. The server
// makes every offer; this side answers (and only swaps tracks, which needs no new offer).

export type GCMode = "call" | "voice" | "live";

export interface GCPart {
  id: number;
  name: string;
  avatar: string;
  admin?: boolean;
  muted: boolean;
  video?: boolean;
  screen?: boolean;
  hand?: number;
  canTalk: boolean;
  joined: number;
}

export interface GCSummary {
  id: string;
  chatId: number;
  owner: number;
  mode: GCMode;
  title: string;
  count: number;
  startedAt: number;
  faces: { id: number; name: string; avatar: string }[];
  ended?: boolean;
}

interface GCInfo {
  id: string;
  chatId: number;
  owner: number;
  mode: GCMode;
  title: string;
  startedAt: number;
  participants: GCPart[];
  admin: boolean;
  recording: boolean;
  joinMuted: boolean;
  channel: boolean;
  link?: string;
  knocks?: { id: number; name: string; avatar: string; at: number }[];
}

export interface GCComment {
  key: number;
  user: number;
  name: string;
  text?: string;
  emoji?: string;
  at: number;
}

/** Each person's streams: microphone, camera, screen. */
export type GCStreams = Record<
  number,
  { mic?: MediaStream; cam?: MediaStream; screen?: MediaStream }
>;

interface GCState {
  info: GCInfo | null;
  joining: boolean;
  minimized: boolean;
  muted: boolean;
  camOn: boolean;
  screenOn: boolean;
  hand: boolean;
  local: MediaStream | null;
  screen: MediaStream | null;
  streams: GCStreams;
  speaking: Record<number, boolean>;
  comments: GCComment[];
  floating: GCComment[];
  /** Rooms on in my chats (by chat id) and live stories (by person, key -owner). */
  active: Record<number, GCSummary>;
  waiting: { link: string; title: string } | null;
  recordingLocal: boolean;
  join(target: { chatId?: number; owner?: number; link?: string }, mode?: GCMode): Promise<void>;
  leave(): void;
  end(): void;
  toggleMic(): void;
  toggleCam(): Promise<void>;
  toggleScreen(): Promise<void>;
  raiseHand(): void;
  react(emoji: string): void;
  comment(text: string): void;
  admin(action: string, user?: number, on?: boolean): void;
  setMinimized(v: boolean): void;
  knock(link: string): void;
  toggleRecording(): void;
  loadActive(): Promise<void>;
}

const t = (k: Parameters<typeof translate>[1]) => translate(useApp.getState().lang, k);
const toast = (k: Parameters<typeof translate>[1], kind?: "error" | "info") =>
  useApp.getState().toast(t(k), kind);

let pc: RTCPeerConnection | null = null;
let first = true;
let pendingCands: RTCIceCandidateInit[] = [];
let meters: { stop(): void } | null = null;
let recorder: MediaRecorder | null = null;
let recChunks: Blob[] = [];
let commentKey = 1;

/** Audio processing the person chose in call settings (noise suppression, automatic gain). */
export function audioConstraints(): MediaTrackConstraints {
  let ns = true;
  let agc = true;
  try {
    ns = localStorage.getItem("call.ns") !== "0";
    agc = localStorage.getItem("call.agc") !== "0";
  } catch {
    /* defaults */
  }
  return { echoCancellation: true, noiseSuppression: ns, autoGainControl: agc };
}

const send = (tp: string, d: Record<string, unknown>) => {
  const id = useGroupCall.getState().info?.id;
  return wsSend(tp, { id, ...d });
};

function senderAt(i: number): RTCRtpSender | undefined {
  return pc?.getTransceivers()[i]?.sender;
}

/** Puts my current tracks on the three slots the server reserved (mic, camera, screen). */
async function attachTracks() {
  const st = useGroupCall.getState();
  const mic = st.local?.getAudioTracks()[0] || null;
  const cam = (st.camOn && st.local?.getVideoTracks()[0]) || null;
  const scr = (st.screenOn && st.screen?.getVideoTracks()[0]) || null;
  await Promise.all([
    senderAt(0)?.replaceTrack(mic),
    senderAt(1)?.replaceTrack(cam),
    senderAt(2)?.replaceTrack(scr),
  ]);
}

function canTalk() {
  const st = useGroupCall.getState();
  const me = useApp.getState().me?.id;
  return !!st.info?.participants.find((p) => p.id === me)?.canTalk;
}

async function ensureMic() {
  const st = useGroupCall.getState();
  if (st.local?.getAudioTracks().length) return;
  releaseMic();
  const s = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints() });
  const local = st.local || new MediaStream();
  s.getAudioTracks().forEach((tr) => local.addTrack(tr));
  useGroupCall.setState({ local });
  startMeters();
}

async function createPeer() {
  let iceServers: RTCIceServer[] = [];
  try {
    iceServers = (await get<{ iceServers: RTCIceServer[] }>("/api/calls/ice")).iceServers;
  } catch {
    /* the server is usually reachable directly */
  }
  const conn = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle" });
  conn.ontrack = (e) => {
    const sid = e.streams[0]?.id || "";
    const m = /^u(\d+)-(mic|cam|screen)$/.exec(sid);
    if (!m) return;
    const uid = Number(m[1]);
    const source = m[2] as "mic" | "cam" | "screen";
    const stream = e.streams[0];
    useGroupCall.setState((st) => ({
      streams: { ...st.streams, [uid]: { ...st.streams[uid], [source]: stream } },
    }));
    const drop = () =>
      useGroupCall.setState((st) => {
        const cur = st.streams[uid];
        if (!cur || cur[source] !== stream) return {};
        const next = { ...cur };
        delete next[source];
        return { streams: { ...st.streams, [uid]: next } };
      });
    e.track.addEventListener("ended", drop);
    stream.addEventListener("removetrack", () => !stream.getTracks().length && drop());
    if (source === "mic") startMeters();
  };
  conn.onicecandidate = (e) => {
    if (e.candidate) send("gc_signal", { candidate: e.candidate.toJSON() });
  };
  conn.onconnectionstatechange = () => {
    if (pc !== conn) return;
    if (conn.connectionState === "failed") {
      toast("gc.lost", "error");
      useGroupCall.getState().leave();
    }
  };
  return conn;
}

async function onSignal(d: {
  id: string;
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}) {
  const st = useGroupCall.getState();
  if (!pc || d.id !== st.info?.id) return;
  if (d.candidate) {
    if (!pc.remoteDescription) pendingCands.push(d.candidate);
    else pc.addIceCandidate(d.candidate).catch(() => {});
    return;
  }
  if (!d.sdp) return;
  await pc.setRemoteDescription(d.sdp);
  if (first) {
    first = false;
    // The first three slots are what this device sends; they stay "send only" for the whole call
    // so a camera or screen can start later by swapping the track, without a new offer.
    pc.getTransceivers()
      .slice(0, 3)
      .forEach((tr) => (tr.direction = "sendonly"));
    await attachTracks();
  }
  for (const c of pendingCands.splice(0)) pc.addIceCandidate(c).catch(() => {});
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  send("gc_signal", { sdp: { type: "answer", sdp: pc.localDescription!.sdp } });
}

/** Who is talking: a level meter on every microphone (mine included), checked 5 times a second. */
function startMeters() {
  if (meters) return;
  const AC =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AC) return;
  const ctx = new AC();
  const nodes = new Map<string, { an: AnalyserNode; buf: Uint8Array }>();
  const timer = window.setInterval(() => {
    const st = useGroupCall.getState();
    const me = useApp.getState().me?.id || 0;
    const sources: [number, MediaStream | null | undefined][] = [
      [me, st.muted ? null : st.local],
      ...Object.entries(st.streams).map(
        ([k, v]) => [Number(k), v.mic] as [number, MediaStream | undefined],
      ),
    ];
    const speaking: Record<number, boolean> = {};
    for (const [uid, stream] of sources) {
      if (!stream?.getAudioTracks().length) continue;
      // iOS: other people's sound fed into WebAudio can go silent in its player, so their level
      // comes from the connection itself instead.
      if (isIOS && uid !== me) {
        const tr = stream.getAudioTracks()[0];
        const rx = pc?.getReceivers().find((r) => r.track === tr);
        const level = rx?.getSynchronizationSources?.()[0]?.audioLevel ?? 0;
        if (level > 0.05) speaking[uid] = true;
        continue;
      }
      const key = `${uid}:${stream.id}`;
      let n = nodes.get(key);
      if (!n) {
        try {
          const src = ctx.createMediaStreamSource(stream);
          const an = ctx.createAnalyser();
          an.fftSize = 512;
          src.connect(an);
          n = { an, buf: new Uint8Array(an.fftSize) };
          nodes.set(key, n);
        } catch {
          continue;
        }
      }
      n.an.getByteTimeDomainData(n.buf);
      let peak = 0;
      for (const v of n.buf) peak = Math.max(peak, Math.abs(v - 128));
      if (peak > 10) speaking[uid] = true;
    }
    const prev = st.speaking;
    const same =
      Object.keys(prev).length === Object.keys(speaking).length &&
      Object.keys(speaking).every((k) => prev[Number(k)]);
    if (!same) useGroupCall.setState({ speaking });
  }, 200);
  meters = {
    stop() {
      window.clearInterval(timer);
      ctx.close().catch(() => {});
    },
  };
}

function cleanup() {
  const st = useGroupCall.getState();
  st.local?.getTracks().forEach((tr) => tr.stop());
  st.screen?.getTracks().forEach((tr) => tr.stop());
  if (recorder && recorder.state !== "inactive") recorder.stop();
  pc?.close();
  pc = null;
  first = true;
  pendingCands = [];
  meters?.stop();
  meters = null;
  useGroupCall.setState({
    info: null,
    joining: false,
    minimized: false,
    local: null,
    screen: null,
    streams: {},
    speaking: {},
    comments: [],
    floating: [],
    camOn: false,
    screenOn: false,
    hand: false,
    muted: true,
  });
}

/** The host records their own live stream; it is posted to the chat when it stops. */
function startRecording() {
  const st = useGroupCall.getState();
  const video = st.screen?.getVideoTracks()[0] || st.local?.getVideoTracks()[0];
  const tracks = [...(video ? [video] : []), ...(st.local?.getAudioTracks() || [])];
  if (!tracks.length || typeof MediaRecorder === "undefined") return false;
  const type = ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"].find((m) =>
    MediaRecorder.isTypeSupported(m),
  );
  try {
    recorder = new MediaRecorder(new MediaStream(tracks), type ? { mimeType: type } : undefined);
  } catch {
    return false;
  }
  recChunks = [];
  const chatId = st.info?.chatId || 0;
  recorder.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
  recorder.onstop = async () => {
    const blob = new Blob(recChunks, { type: recorder?.mimeType || "video/webm" });
    recorder = null;
    useGroupCall.setState({ recordingLocal: false });
    if (!chatId || blob.size < 1000) return;
    toast("gc.recUploading");
    try {
      const ext = blob.type.includes("mp4") ? "mp4" : "webm";
      const m = await upload(blob, {
        name: `live-${new Date().toISOString().slice(0, 16)}.${ext}`,
      });
      await post(`/api/chats/${chatId}/messages`, { mediaId: m.id, text: "" });
      toast("gc.recPosted");
    } catch {
      toast("gc.recFailed", "error");
    }
  };
  recorder.start(2000);
  return true;
}

export const useGroupCall = create<GCState>((set, getState) => ({
  info: null,
  joining: false,
  minimized: false,
  muted: true,
  camOn: false,
  screenOn: false,
  hand: false,
  local: null,
  screen: null,
  streams: {},
  speaking: {},
  comments: [],
  floating: [],
  active: {},
  waiting: null,
  recordingLocal: false,

  async join(target, mode) {
    if (getState().info || getState().joining) {
      set({ minimized: false });
      return;
    }
    set({ joining: true, waiting: null });
    try {
      pc = await createPeer();
    } catch {
      set({ joining: false });
      toast("gc.failed", "error");
      return;
    }
    if (!wsSend("gc_join", { ...target, mode })) {
      cleanup();
      toast("gc.offline", "error");
    }
  },

  leave() {
    if (getState().info) send("gc_leave", {});
    cleanup();
  },

  end() {
    send("gc_admin", { action: "end" });
    cleanup();
  },

  toggleMic() {
    const st = getState();
    if (!st.info) return;
    if (st.muted && !canTalk()) {
      toast("gc.askToTalk");
      return;
    }
    const next = !st.muted;
    const unmute = async () => {
      try {
        await ensureMic();
      } catch {
        toast("gc.noMic", "error");
        return;
      }
      getState()
        .local?.getAudioTracks()
        .forEach((tr) => (tr.enabled = true));
      await attachTracks();
      set({ muted: false });
      send("gc_state", { muted: false });
    };
    if (!next) unmute();
    else {
      getState()
        .local?.getAudioTracks()
        .forEach((tr) => (tr.enabled = false));
      set({ muted: true });
      send("gc_state", { muted: true });
    }
  },

  async toggleCam() {
    const st = getState();
    if (!st.info) return;
    if (st.camOn) {
      st.local?.getVideoTracks().forEach((tr) => {
        tr.stop();
        st.local?.removeTrack(tr);
      });
      set({ camOn: false, local: st.local ? new MediaStream(st.local.getTracks()) : null });
      await attachTracks();
      send("gc_state", { video: false });
      return;
    }
    try {
      const cam = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 24, max: 30 } },
      });
      const local = new MediaStream([...(st.local?.getTracks() || []), ...cam.getVideoTracks()]);
      set({ camOn: true, local });
      await attachTracks();
      send("gc_state", { video: true });
    } catch {
      toast("gc.noCam", "error");
    }
  },

  async toggleScreen() {
    const st = getState();
    if (!st.info) return;
    if (st.screenOn) {
      st.screen?.getTracks().forEach((tr) => tr.stop());
      set({ screenOn: false, screen: null });
      await attachTracks();
      send("gc_state", { screen: false });
      return;
    }
    try {
      const screen = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 15 },
        audio: false,
      });
      screen.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (getState().screen === screen) getState().toggleScreen();
      });
      set({ screenOn: true, screen });
      await attachTracks();
      send("gc_state", { screen: true });
    } catch {
      /* the person closed the picker */
    }
  },

  raiseHand() {
    const hand = !getState().hand;
    set({ hand });
    send("gc_state", { hand });
  },

  react(emoji) {
    send("gc_react", { emoji });
  },

  comment(text) {
    if (text.trim()) send("gc_comment", { text });
  },

  admin(action, user, on) {
    send("gc_admin", { action, user, on });
  },

  setMinimized(v) {
    set({ minimized: v });
  },

  knock(link) {
    set({ waiting: { link, title: "" } });
    if (!wsSend("gc_knock", { link })) {
      set({ waiting: null });
      toast("gc.offline", "error");
    }
  },

  toggleRecording() {
    const st = getState();
    if (st.recordingLocal) {
      recorder?.stop();
      send("gc_admin", { action: "record", on: false });
      return;
    }
    if (startRecording()) {
      set({ recordingLocal: true });
      send("gc_admin", { action: "record", on: true });
      toast("gc.recStarted");
    } else toast("gc.recUnavailable", "error");
  },

  async loadActive() {
    try {
      const list = await get<GCSummary[]>("/api/group-calls");
      const active: Record<number, GCSummary> = {};
      list.forEach((c) => (active[c.chatId || -c.owner] = c));
      set({ active });
    } catch {
      /* stays as it was */
    }
  },
}));

onEvent("gc_joined", async (d: GCInfo) => {
  const me = useApp.getState().me?.id;
  const mine = d.participants.find((p) => p.id === me);
  useGroupCall.setState({ info: d, joining: false, minimized: false, muted: true });
  // People who may talk get their microphone ready (still muted) so unmuting is instant.
  if (mine?.canTalk && d.mode !== "live") {
    try {
      await ensureMic();
      useGroupCall
        .getState()
        .local?.getAudioTracks()
        .forEach((tr) => (tr.enabled = false));
      await attachTracks();
    } catch {
      /* listens only */
    }
  }
  // A live stream's host goes on air with the camera and the microphone.
  if (d.mode === "live" && mine?.admin && d.participants.length === 1) {
    try {
      await ensureMic();
      await attachTracks();
      useGroupCall.setState({ muted: false });
      wsSend("gc_state", { id: d.id, muted: false });
      await useGroupCall.getState().toggleCam();
    } catch {
      /* the host can turn them on by hand */
    }
  }
});
onEvent("gc_signal", (d) => {
  onSignal(d).catch(() => {});
});
onEvent("gc_update", (d: GCInfo) => {
  const st = useGroupCall.getState();
  if (st.info?.id !== d.id) return;
  const me = useApp.getState().me?.id;
  const mine = d.participants.find((p) => p.id === me);
  // An admin let me talk: get the microphone ready (I unmute myself, like Telegram).
  if (mine?.canTalk && !st.info.participants.find((p) => p.id === me)?.canTalk) {
    toast("gc.youCanTalk");
    useGroupCall.setState({ hand: false });
    ensureMic()
      .then(() => {
        useGroupCall
          .getState()
          .local?.getAudioTracks()
          .forEach((tr) => (tr.enabled = false));
        return attachTracks();
      })
      .catch(() => {});
  }
  if (mine && !mine.canTalk && !st.muted) {
    st.local?.getAudioTracks().forEach((tr) => (tr.enabled = false));
    useGroupCall.setState({ muted: true });
  }
  // Streams of people who left go away.
  const ids = new Set(d.participants.map((p) => p.id));
  const streams: GCStreams = {};
  for (const [k, v] of Object.entries(st.streams)) if (ids.has(Number(k))) streams[Number(k)] = v;
  useGroupCall.setState({ info: d, streams });
});
onEvent("gc_muted", () => {
  const st = useGroupCall.getState();
  st.local?.getAudioTracks().forEach((tr) => (tr.enabled = false));
  useGroupCall.setState({ muted: true });
  toast("gc.mutedByAdmin");
});
onEvent("gc_ended", (d: { id: string; reason: string }) => {
  if (useGroupCall.getState().info?.id !== d.id) return;
  cleanup();
  toast(d.reason === "removed" ? "gc.removed" : "gc.ended");
});
onEvent("gc_failed", (d: { reason: string }) => {
  cleanup();
  const key = (
    {
      not_started: "gc.notStarted",
      forbidden: "gc.forbidden",
      full: "gc.full",
      ended: "gc.ended",
      disabled: "gc.disabled",
      rate_limited: "gc.tooMany",
    } as Record<string, Parameters<typeof translate>[1]>
  )[d.reason];
  toast(key || "gc.failed", "error");
});
onEvent("gc_comment", (d: Omit<GCComment, "key">) => {
  useGroupCall.setState((st) => ({
    comments: [...st.comments.slice(-60), { ...d, key: commentKey++ }],
  }));
});
onEvent("gc_react", (d: Omit<GCComment, "key">) => {
  const c = { ...d, key: commentKey++ };
  useGroupCall.setState((st) => ({ floating: [...st.floating.slice(-20), c] }));
  window.setTimeout(
    () => useGroupCall.setState((st) => ({ floating: st.floating.filter((x) => x.key !== c.key) })),
    2600,
  );
});
onEvent("gc_active", (d: GCSummary) => {
  useGroupCall.setState((st) => {
    const active = { ...st.active };
    const key = d.chatId || -d.owner;
    if (d.ended) delete active[key];
    else active[key] = d;
    return { active };
  });
});
onEvent("gc_waiting", (d: { title: string }) => {
  useGroupCall.setState((st) => ({ waiting: st.waiting && { ...st.waiting, title: d.title } }));
});
onEvent("gc_admitted", (d: { link: string }) => {
  useGroupCall.setState({ waiting: null });
  useGroupCall.getState().join({ link: d.link });
});
onEvent("gc_denied", () => {
  useGroupCall.setState({ waiting: null });
  toast("gc.denied", "error");
});
onEvent("ready", () => {
  useGroupCall.getState().loadActive();
});

/** Opens a call link (/call/<code>): joins when I may, else asks the host to let me in. */
export function openCallLink(code: string) {
  const go = () =>
    get<GCSummary & { member: boolean }>(`/api/group-calls/link/${code}`)
      .then((r) => {
        if (r.member) useGroupCall.getState().join({ link: code });
        else useGroupCall.getState().knock(code);
      })
      .catch(() => toast("gc.ended", "error"));
  if (useApp.getState().connected) return go();
  const off = useApp.subscribe((st) => {
    if (st.connected) {
      off();
      go();
    }
  });
}
