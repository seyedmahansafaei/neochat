import { create } from "zustand";
import { get, post, upload } from "./api";
import { translate } from "./i18n";
import { grab, mediaProblem } from "./media";
import { chime } from "./notify";
import { isIOS } from "./pwa";
import {
  bestCodecs,
  cameraShapes,
  captureScreen,
  ceiling,
  codecFirst,
  codecOf,
  pickerClosed,
  playable,
  quickStart,
  shapeOf,
  soundRate,
  stereo,
  tuneVoice,
  voiceRate,
} from "./quality";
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
  /** A meeting (video conference) that belongs to no chat. */
  meeting?: boolean;
  link?: string;
  host?: number;
  /** A Space: only the host, admins and people they let talk speak; the rest listen. */
  space?: boolean;
}

/** A room just started in one of my chats (I am a member and did not mute it). */
export interface GCStarted {
  id: string;
  chatId: number;
  mode: GCMode;
  space?: boolean;
  title: string;
  channel?: boolean;
  from: { id: number; name: string; avatar: string };
}

/** Someone rings me into their meeting. */
export interface GCInvite {
  id: string;
  link: string;
  title: string;
  from: { id: number; name: string; avatar: string };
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
  meeting?: boolean;
  lobby?: boolean;
  host?: number;
  /** The picture codecs everyone here can play, best first. */
  codecs?: string[];
}

export interface GCComment {
  key: number;
  user: number;
  name: string;
  text?: string;
  emoji?: string;
  at: number;
}

/** Each person's streams: microphone, camera, screen and what the shared screen plays. */
export type GCStreams = Record<
  number,
  { mic?: MediaStream; cam?: MediaStream; screen?: MediaStream; sound?: MediaStream }
>;

interface GCState {
  info: GCInfo | null;
  joining: boolean;
  /** The connection to the room dropped and is being made again. */
  reconnecting: boolean;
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
  /** Meetings I was invited to (or host) that are on now, by id. */
  meetings: Record<string, GCSummary>;
  waiting: { link: string; title: string } | null;
  recordingLocal: boolean;
  invite: GCInvite | null;
  /** "<name> started a voice chat in <group>": shown for a while, with a button to join. */
  started: GCStarted | null;
  /** Joins a room; mode (and space: listeners raise a hand to talk) when this starts it. */
  join(
    target: { chatId?: number; owner?: number; link?: string },
    mode?: GCMode,
    space?: boolean,
  ): Promise<void>;
  /** Opens the chat of a room that just started and joins it (the notice's or notification's tap). */
  joinStarted(chatId: number): void;
  /** Starts a meeting (video conference), rings the people chosen and joins it. */
  startMeeting(title: string, users: number[], lobby: boolean): Promise<void>;
  /** The host rings more people into the meeting. */
  inviteMore(users: number[]): void;
  /**
   * Whose camera or screen this device shows now, and how many pixels high; the server sends only
   * those, each in the size that suits it.
   */
  setView(users: Record<number, number>): void;
  answerInvite(join: boolean): void;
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

/** Puts my current tracks on the slots the server reserved (mic, camera, screen, its sound). */
async function attachTracks() {
  const st = useGroupCall.getState();
  const mic = st.local?.getAudioTracks()[0] || null;
  const cam = (st.camOn && st.local?.getVideoTracks()[0]) || null;
  const scr = (st.screenOn && st.screen?.getVideoTracks()[0]) || null;
  const snd = (st.screenOn && st.screen?.getAudioTracks()[0]) || null;
  // The sizes are set before a track starts, so its first moments are not sent at the wrong one.
  await tuneSend(cam, scr);
  await Promise.all([
    senderAt(0)?.replaceTrack(mic),
    senderAt(1)?.replaceTrack(cam),
    senderAt(2)?.replaceTrack(scr),
    senderAt(3)?.replaceTrack(snd),
  ]);
  await tuneSend(cam, scr);
}

/**
 * The camera goes out in up to three sizes and a screen in two, and the server gives each viewer the
 * one that suits them. It says (gc_layers) which sizes anybody is watching right now; the others
 * are not even encoded. A bit per size: 1 small, 2 medium, 4 full.
 */
let wantCam = 7;
let wantScreen = 4;
/** One change at a time: setParameters refuses parameters read before another change. */
let tuning: Promise<void> = Promise.resolve();
function tuneSend(cam?: MediaStreamTrack | null, scr?: MediaStreamTrack | null) {
  tuning = tuning
    .then(async () => {
      await tuneVoice(senderAt(0), voiceRate());
      await tuneVoice(senderAt(3), soundRate());
      await tunePicture(senderAt(1), cam ?? senderAt(1)?.track, "camera", wantCam);
      await tunePicture(senderAt(2), scr ?? senderAt(2)?.track, "screen", wantScreen);
    })
    .catch(() => {});
  return tuning;
}

const RANK: Record<string, number> = { q: 0, h: 1, f: 2 };
async function tunePicture(
  sender: RTCRtpSender | undefined,
  track: MediaStreamTrack | null | undefined,
  what: "camera" | "screen",
  want: number,
) {
  if (!sender || !track) return;
  const p = sender.getParameters();
  if (!p.encodings?.length) return;
  const { w, h, fps } = shapeOf(track);
  const short = Math.min(w, h);
  const codec = codecOf(p);
  const many = p.encodings.length > 1;
  p.encodings.forEach((e) => {
    const rank = many ? (RANK[e.rid || "f"] ?? 2) : 2;
    // Medium is about 540 lines and small about 270, whatever the camera gives.
    const by = rank === 2 ? 1 : rank === 1 ? Math.max(2, short / 540) : Math.max(4, short / 270);
    const rate = rank === 0 ? 15 : what === "screen" && rank === 1 ? 10 : fps;
    e.scaleResolutionDownBy = by;
    e.maxFramerate = Math.ceil(rate);
    // The smaller ones are there for small tiles and weak links, so they stay light.
    const most = rank === 2 ? Infinity : rank === 1 ? 1_200_000 : 350_000;
    e.maxBitrate = Math.min(most, ceiling(what, w / by, h / by, rate, codec));
    e.active = !many || !!(want & (1 << rank));
    // VP9 and AV1 send separate sizes only when told that each of them is a plain stream.
    if (many && (codec === "vp9" || codec === "av1"))
      (e as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode = "L1T2";
  });
  // A screen is read, not watched: it keeps its resolution and gives up frame rate.
  (p as RTCRtpSendParameters & { degradationPreference?: string }).degradationPreference =
    what === "screen" ? "maintain-resolution" : "balanced";
  await sender.setParameters(p).catch((e) => console.warn("call quality", e));
}

onEvent("gc_layers", (d: { id: string; cam: number; screen: number }) => {
  if (d.id !== useGroupCall.getState().info?.id) return;
  wantCam = d.cam;
  wantScreen = d.screen;
  tuneSend();
});

/** What this device plays, and which codecs it sends well; asked once. */
let plays: Promise<string[]> | null = null;
let sends: Promise<{ cam: string[]; screen: string[] }> | null = null;
async function caps() {
  plays ||= playable();
  return { layers: true, codecs: await plays };
}
/** My codecs for this room: the best ones I can send and everybody in it can play. */
async function roomCodecs() {
  sends = Promise.all([bestCodecs("room"), bestCodecs("screen")]).then(([cam, screen]) => ({
    cam,
    screen,
  }));
  const { cam, screen } = await sends;
  const all = useGroupCall.getState().info?.codecs || ["vp8"];
  const only = (l: string[]) => [...l.filter((c) => all.includes(c)), "vp8"];
  return { cam: only(cam), screen: only(screen) };
}

// --- which pictures this device shows -----------------------------------------------------------

let wantView: Record<number, number> | null = null;
let sentView = "";
/** Nothing is shown while the call is tucked away or the app is in the background. */
function pushView() {
  const st = useGroupCall.getState();
  if (!st.info || wantView === null) return;
  const off = st.minimized || document.visibilityState === "hidden";
  const users = off ? [] : Object.keys(wantView).map(Number);
  const sizes: Record<number, string> = {};
  for (const u of users) {
    const px = wantView[u];
    // Not measured yet (0): the full picture. Otherwise the smallest size that is not blown up.
    sizes[u] = !px || px > 600 ? "f" : px > 290 ? "h" : "q";
  }
  const key = JSON.stringify(sizes);
  if (key === sentView) return;
  if (send("gc_view", { users, sizes })) sentView = key;
}
document.addEventListener("visibilitychange", pushView);

// --- meeting invitations ---------------------------------------------------------------------------

let ring: { stop(): void; kind: "invite" | "started" } | null = null;
function stopRing() {
  ring?.stop();
  ring = null;
}
/** Rings like an incoming call: for a meeting invitation, or a group call started in my group. */
function startRing(kind: "invite" | "started" = "invite") {
  stopRing();
  const beat = () => {
    chime();
    navigator.vibrate?.([300, 150, 300]);
  };
  beat();
  const id = window.setInterval(beat, 2500);
  // Nobody answered: the invitation (or the started room's notice) goes quiet and leaves.
  const quiet = window.setTimeout(() => {
    if (kind === "invite") useGroupCall.getState().answerInvite(false);
    else useGroupCall.setState({ started: null });
  }, 45_000);
  ring = {
    kind,
    stop() {
      window.clearInterval(id);
      window.clearTimeout(quiet);
      navigator.vibrate?.(0);
    },
  };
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
  const s = await grab([{ audio: audioConstraints() }, { audio: true }]);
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
    const m = /^u(\d+)-(mic|cam|screen|sound)$/.exec(sid);
    if (!m) return;
    const uid = Number(m[1]);
    const source = m[2] as "mic" | "cam" | "screen" | "sound";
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
    const s = conn.connectionState;
    if (s === "connected") {
      window.clearTimeout(rejoinTimer);
      downSince = 0;
      rejoining = false;
      useGroupCall.setState({ reconnecting: false });
    } else if (s === "disconnected") {
      // Often recovers by itself within a second or two; otherwise a new connection is made.
      useGroupCall.setState({ reconnecting: true });
      if (!downSince) downSince = Date.now();
      rejoinSoon(3000);
    } else if (s === "failed") rejoin();
  };
  return conn;
}

// --- coming back after the network dropped or changed (Wi-Fi <-> mobile data) ----------------------

const REJOIN_MS = 60_000;
let downSince = 0;
let rejoining = false;
let rejoinTimer: number | undefined;

function rejoinSoon(ms: number) {
  window.clearTimeout(rejoinTimer);
  rejoinTimer = window.setTimeout(() => {
    if (pc?.connectionState !== "connected") rejoin();
  }, ms);
}

/**
 * Takes my place in the room again over a new connection. The microphone, camera and shared screen
 * keep running meanwhile, so nothing has to be turned on again.
 */
async function rejoin() {
  const info = useGroupCall.getState().info;
  if (!info) return;
  if (!downSince) downSince = Date.now();
  if (Date.now() - downSince > REJOIN_MS) {
    toast("gc.lost", "error");
    useGroupCall.getState().leave();
    return;
  }
  useGroupCall.setState({ reconnecting: true });
  rejoinSoon(8000); // tried again if this one goes nowhere
  if (!useApp.getState().connected) return; // "ready" brings us back here
  const conn = await createPeer();
  if (useGroupCall.getState().info?.id !== info.id) return conn.close(); // left meanwhile
  pc?.close();
  pc = conn;
  first = true;
  pendingCands = [];
  signals = Promise.resolve();
  rejoining = true;
  useGroupCall.setState({ streams: {} });
  send("gc_join", { mode: info.mode, ...(await caps()) });
}

/** Signals are handled one at a time: two offers at once would answer each other's description. */
let signals: Promise<void> = Promise.resolve();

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
  const conn = pc;
  // This device sends with the first codec of the server's list, so the best one goes to the top.
  const mine = await roomCodecs();
  const isSound = (mid: string, lines: string[]) =>
    mid === "3" || lines.some((l) => /^a=(msid:|ssrc:\d+ msid:)u\d+-sound/.test(l));
  const soundMids = new Set<string>();
  let sdp = codecFirst(d.sdp.sdp || "", "1", mine.cam);
  sdp = quickStart(codecFirst(sdp, "2", mine.screen));
  sdp = stereo(sdp, (mid, lines) => isSound(mid, lines) && !!soundMids.add(mid));
  if (pc !== conn) return;
  await conn.setRemoteDescription({ type: "offer", sdp });
  if (first) {
    first = false;
    // The first four slots are what this device sends; they stay "send only" for the whole call
    // so a camera or screen can start later by swapping the track, without a new offer.
    conn
      .getTransceivers()
      .slice(0, 4)
      .forEach((tr) => (tr.direction = "sendonly"));
    await attachTracks();
  }
  for (const c of pendingCands.splice(0)) conn.addIceCandidate(c).catch(() => {});
  const answer = await conn.createAnswer();
  answer.sdp = stereo(answer.sdp || "", (mid) => soundMids.has(mid));
  await conn.setLocalDescription(answer);
  send("gc_signal", { sdp: { type: "answer", sdp: conn.localDescription!.sdp } });
  tuneSend(); // the codec may have changed, and with it what the picture needs
}

const loudAt: Record<number, number> = {};
const levels: Record<number, number> = {};
/** How loud somebody is, for their tile's glow: written straight to the page, 8 times a second. */
function showLevel(uid: number, level: number) {
  const next = Math.min(1, level);
  // Quiet stays quiet: nothing to redraw.
  if (Math.abs(next - (levels[uid] || 0)) < 0.04) return;
  levels[uid] = next;
  document
    .querySelectorAll<HTMLElement>(`[data-who="${uid}"]`)
    .forEach((el) => el.style.setProperty("--level", next.toFixed(2)));
}

/** Who is talking: a level meter on every microphone (mine included), checked 8 times a second. */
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
        showLevel(uid, level * 1.6);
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
      showLevel(uid, peak / 90);
    }
    // Between two words nobody stops speaking: the ring stays for a moment.
    const now = Date.now();
    for (const uid of Object.keys(speaking)) loudAt[Number(uid)] = now;
    for (const uid of Object.keys(st.speaking))
      if (now - (loudAt[Number(uid)] || 0) < 450) speaking[Number(uid)] = true;
    const prev = st.speaking;
    const same =
      Object.keys(prev).length === Object.keys(speaking).length &&
      Object.keys(speaking).every((k) => prev[Number(k)]);
    if (!same) useGroupCall.setState({ speaking });
  }, 120);
  meters = {
    stop() {
      window.clearInterval(timer);
      ctx.close().catch(() => {});
    },
  };
}

function cleanup() {
  wantView = null;
  sentView = "";
  wantCam = 7;
  wantScreen = 4;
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
  window.clearTimeout(rejoinTimer);
  downSince = 0;
  rejoining = false;
  signals = Promise.resolve();
  useGroupCall.setState({
    info: null,
    joining: false,
    reconnecting: false,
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
  reconnecting: false,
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
  meetings: {},
  waiting: null,
  recordingLocal: false,
  invite: null,
  started: null,

  async startMeeting(title, users, lobby) {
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
    if (!wsSend("gc_join", { mode: "meeting", title, users, lobby, ...(await caps()) })) {
      cleanup();
      toast("gc.offline", "error");
    }
  },

  inviteMore(users) {
    if (users.length) send("gc_admin", { action: "invite", users });
  },

  setView(users) {
    wantView = users;
    pushView();
  },

  answerInvite(join) {
    const inv = getState().invite;
    stopRing();
    set({ invite: null });
    if (join && inv) getState().join({ link: inv.link });
  },

  async join(target, mode, space) {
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
    if (!wsSend("gc_join", { ...target, mode, space: !!space, ...(await caps()) })) {
      cleanup();
      toast("gc.offline", "error");
    }
  },

  joinStarted(chatId) {
    if (getState().started?.chatId === chatId) set({ started: null });
    const go = () => {
      useApp.getState().openChat(chatId);
      getState().join({ chatId });
    };
    // Opened from a notification: the connection may still be coming up.
    if (useApp.getState().connected) return go();
    const off = useApp.subscribe((st) => {
      if (st.connected) {
        off();
        go();
      }
    });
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
      } catch (e) {
        toast(mediaProblem(e, "mic"), "error");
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
      const cam = await grab([
        ...cameraShapes("user", true).map((video) => ({ video })),
        { video: { facingMode: "user" } },
        { video: true },
      ]);
      const now = getState();
      if (now.info?.id !== st.info.id || now.camOn) {
        cam.getTracks().forEach((tr) => tr.stop()); // left, or tapped twice, while it started
        return;
      }
      const local = new MediaStream([...(now.local?.getTracks() || []), ...cam.getVideoTracks()]);
      set({ camOn: true, local });
      await attachTracks();
      send("gc_state", { video: true });
    } catch (e) {
      toast(mediaProblem(e, "camera"), "error");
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
      const room = st.info.id;
      const screen = await captureScreen();
      // The call may have ended, or another share started, while the picker was open.
      if (getState().info?.id !== room || getState().screenOn) {
        screen.getTracks().forEach((tr) => tr.stop());
        return;
      }
      screen.getVideoTracks().forEach((tr) => {
        tr.addEventListener("ended", () => {
          if (getState().screen === screen) getState().toggleScreen();
        });
      });
      set({ screenOn: true, screen });
      await attachTracks();
      send("gc_state", { screen: true });
    } catch (e) {
      if (!pickerClosed(e)) toast("call.shareFailed", "error");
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
    pushView();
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
      const meetings: Record<string, GCSummary> = {};
      list.forEach((c) => {
        if (c.meeting) meetings[c.id] = c;
        else active[c.chatId || -c.owner] = c;
      });
      set({ active, meetings });
    } catch {
      /* stays as it was */
    }
  },
}));

onEvent("gc_joined", async (d: GCInfo) => {
  const me = useApp.getState().me?.id;
  const mine = d.participants.find((p) => p.id === me);
  sentView = "";
  if (rejoining) {
    const st = useGroupCall.getState();
    useGroupCall.setState({ info: d });
    pushView();
    send("gc_state", { muted: st.muted, video: st.camOn, screen: st.screenOn, hand: st.hand });
    return;
  }
  useGroupCall.setState({ info: d, joining: false, minimized: false, muted: true });
  pushView();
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
  signals = signals.then(() => onSignal(d)).catch(() => {});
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
  toast(
    d.reason === "removed" ? "gc.removed" : d.reason === "elsewhere" ? "gc.elsewhere" : "gc.ended",
  );
});
onEvent("gc_rejoin", (d: { id: string }) => {
  if (useGroupCall.getState().info?.id === d.id) rejoin();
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
      limit: "call.limit",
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
  if (d.meeting) {
    useGroupCall.setState((st) => {
      const meetings = { ...st.meetings };
      if (d.ended) delete meetings[d.id];
      else meetings[d.id] = d;
      return { meetings };
    });
    return;
  }
  useGroupCall.setState((st) => {
    const active = { ...st.active };
    const key = d.chatId || -d.owner;
    if (d.ended) delete active[key];
    else active[key] = d;
    return { active };
  });
});
let startedTimer = 0;
onEvent("gc_started", (d: GCStarted) => {
  const st = useGroupCall.getState();
  if (st.info?.chatId === d.chatId) return; // already in it
  window.clearTimeout(startedTimer);
  // The chat on screen shows the room's banner already; elsewhere a notice comes up.
  // A call or voice chat in a group rings every member, like an incoming call, until they join,
  // decline or it goes unanswered. Channels, Spaces and live streams only announce themselves.
  const rings = !d.channel && !d.space && d.mode !== "live";
  if (rings && !st.info && !st.invite) {
    useGroupCall.setState({ started: d });
    startRing("started");
    return;
  }
  if (useApp.getState().activeChatId === d.chatId && document.visibilityState === "visible") {
    chime();
    return;
  }
  useGroupCall.setState({ started: d });
  chime();
  startedTimer = window.setTimeout(() => {
    if (useGroupCall.getState().started?.id === d.id) useGroupCall.setState({ started: null });
  }, 30_000);
});
onEvent("gc_active", (d: GCSummary) => {
  // The room ended before I joined: its notice goes.
  if (d.ended && useGroupCall.getState().started?.id === d.id)
    useGroupCall.setState({ started: null });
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
onEvent("gc_invite", (d: GCInvite) => {
  const st = useGroupCall.getState();
  if (st.info?.id === d.id) return; // already in it
  useGroupCall.setState({ invite: d });
  // In another call already: the invitation shows, without ringing over that call.
  if (!st.info) startRing();
});
onEvent("gc_active", (d: GCSummary) => {
  // The meeting I was rung for ended before I answered.
  const inv = useGroupCall.getState().invite;
  if (d.ended && inv?.id === d.id) {
    stopRing();
    useGroupCall.setState({ invite: null });
  }
});
// The ringing stops once its notice goes (joined, declined, ended) or I am in a room.
useGroupCall.subscribe((st) => {
  if (!ring) return;
  if (st.info || st.joining || (ring.kind === "started" ? !st.started : !st.invite)) stopRing();
});
onEvent("ready", () => {
  useGroupCall.getState().loadActive();
  // The socket came back during a group call: the server is told this is still me.
  if (useGroupCall.getState().info) {
    sentView = "";
    send("gc_resume", {});
    pushView();
    if (downSince && pc?.connectionState !== "connected") rejoin();
  }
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
