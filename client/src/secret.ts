import { create } from "zustand";
import { del, get, post } from "./api";
import { errorText } from "./i18n";
import { useApp } from "./store";
import type { User } from "./types";
import { onEvent } from "./ws";

// Secret chats: end-to-end encrypted between this device and one device of the other person.
// Each side makes an ECDH (P-256) key pair whose private half never leaves the browser
// (non-extractable, kept in IndexedDB); the shared AES-GCM key is derived on both devices. The
// server relays ciphertext and forgets each message once it is delivered. Messages live only in
// this device's storage and disappear with the self-destruct timer.

export interface SecretChat {
  id: number;
  peer: User;
  mine: boolean;
  state: "pending" | "active" | "closed";
  forMe?: boolean;
  /** Keys are on this device (false: storage was cleared, the chat cannot be read here). */
  ready: boolean;
  ttl: number;
  fingerprint?: string;
  createdAt: number;
}

export interface SecretMsg {
  key: string;
  chatId: number;
  out: boolean;
  kind: "text" | "ttl";
  text: string;
  ttl: number;
  at: number;
  /** When it is deleted (counting from when it was first on screen). */
  expiresAt?: number;
}

interface Stored {
  id: number;
  priv: CryptoKey;
  myKey: string;
  aes?: CryptoKey;
  ttl: number;
  fingerprint?: string;
}

interface SecretState {
  chats: SecretChat[];
  msgs: Record<number, SecretMsg[]>;
  open: number | null;
  listOpen: boolean;
}

export const useSecret = create<SecretState>(() => ({
  chats: [],
  msgs: {},
  open: null,
  listOpen: false,
}));

// ---------------------------------------------------------------------------- storage

let dbp: Promise<IDBDatabase> | null = null;
let dbUser = 0;
function db(): Promise<IDBDatabase> {
  const uid = useApp.getState().me?.id || 0;
  if (dbp && dbUser === uid) return dbp;
  dbUser = uid;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(`neochat-secret-${uid}`, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore("chats", { keyPath: "id" });
      const m = d.createObjectStore("msgs", { keyPath: "key" });
      m.createIndex("chat", "chatId");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx<T>(
  store: string,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r ? (r.result as T) : (undefined as T));
    t.onerror = () => reject(t.error);
  });
}

const getStored = (id: number) => tx<Stored | undefined>("chats", "readonly", (s) => s.get(id));
const putStored = (x: Stored) => tx("chats", "readwrite", (s) => void s.put(x));
const delStored = (id: number) => tx("chats", "readwrite", (s) => void s.delete(id));
const putMsg = (m: SecretMsg) => tx("msgs", "readwrite", (s) => void s.put(m));
const delMsg = (key: string) => tx("msgs", "readwrite", (s) => void s.delete(key));
const chatMsgs = (id: number) =>
  tx<SecretMsg[]>("msgs", "readonly", (s) => s.index("chat").getAll(id));

// ---------------------------------------------------------------------------- crypto

const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return { priv: pair.privateKey, pub: b64(raw) };
}

async function derive(priv: CryptoKey, theirs: string, id: number) {
  const pub = await crypto.subtle.importKey(
    "raw",
    unb64(theirs),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const hk = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode(`neochat-secret:${id}`),
      info: new TextEncoder().encode("messages"),
    },
    hk,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Both people compare this: the same 20 characters on both screens means nobody is in between. */
async function fingerprint(a: string, b: string) {
  const [x, y] = [a, b].sort();
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x + y)));
  const hex = Array.from(h.slice(0, 10), (n) => n.toString(16).padStart(2, "0")).join("");
  return hex.match(/.{4}/g)!.join(" ").toUpperCase();
}

async function seal(aes: CryptoKey, payload: object) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aes,
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return JSON.stringify({ v: 1, iv: b64(iv.buffer), ct: b64(ct) });
}

async function open(aes: CryptoKey, body: string) {
  const { iv, ct } = JSON.parse(body);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, aes, unb64(ct));
  return JSON.parse(new TextDecoder().decode(pt)) as {
    k: "text" | "ttl";
    t?: string;
    ttl: number;
    at: number;
  };
}

// ---------------------------------------------------------------------------- actions

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

interface ServerChat {
  id: number;
  peer: User;
  mine: boolean;
  state: "pending" | "active" | "closed";
  myKey?: string;
  theirKey?: string;
  forMe?: boolean;
  createdAt: number;
}

/** Loads my secret chats on this device and finishes key agreement where the other side answered. */
export async function refreshSecrets() {
  if (!useApp.getState().me || !window.crypto?.subtle) return;
  let list: ServerChat[];
  try {
    list = await get<ServerChat[]>("/api/secret");
  } catch {
    return;
  }
  const out: SecretChat[] = [];
  for (const c of list) {
    const st = c.forMe ? undefined : await getStored(c.id).catch(() => undefined);
    if (st && !st.aes && c.state === "active" && c.theirKey) {
      st.aes = await derive(st.priv, c.theirKey, c.id);
      st.fingerprint = await fingerprint(st.myKey, c.theirKey);
      await putStored(st);
    }
    out.push({
      id: c.id,
      peer: c.peer,
      mine: c.mine,
      state: c.state,
      forMe: c.forMe,
      ready: !!c.forMe || !!st,
      ttl: st?.ttl || 0,
      fingerprint: st?.fingerprint,
      createdAt: c.createdAt,
    });
    if (c.state === "active" && st?.aes) fetchInbox(c.id);
  }
  useSecret.setState({ chats: out });
}

export async function startSecret(peer: User) {
  try {
    const { priv, pub } = await keyPair();
    const c = await post<ServerChat>("/api/secret", { userId: peer.id, key: pub });
    await putStored({ id: c.id, priv, myKey: pub, ttl: 0 });
    await refreshSecrets();
    useSecret.setState({ open: c.id, listOpen: false });
  } catch (e) {
    fail(e);
  }
}

export async function acceptSecret(c: SecretChat) {
  try {
    const { priv, pub } = await keyPair();
    await post(`/api/secret/${c.id}/accept`, { key: pub });
    await putStored({ id: c.id, priv, myKey: pub, ttl: 0 });
    await refreshSecrets();
    useSecret.setState({ open: c.id, listOpen: false });
  } catch (e) {
    fail(e);
  }
}

export async function closeSecret(id: number) {
  try {
    await del(`/api/secret/${id}`);
  } catch {
    /* already gone on the server */
  }
  const msgs = await chatMsgs(id).catch(() => [] as SecretMsg[]);
  await Promise.all(msgs.map((m) => delMsg(m.key)));
  await delStored(id).catch(() => {});
  useSecret.setState((s) => ({
    chats: s.chats.filter((c) => c.id !== id),
    msgs: { ...s.msgs, [id]: [] },
    open: s.open === id ? null : s.open,
  }));
}

const keyOf = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

function addLocal(m: SecretMsg) {
  useSecret.setState((s) => {
    const list = (s.msgs[m.chatId] || []).filter((x) => x.key !== m.key);
    return { msgs: { ...s.msgs, [m.chatId]: [...list, m].sort((a, b) => a.at - b.at) } };
  });
  putMsg(m).catch(() => {});
}

export async function loadSecretMessages(id: number) {
  const list = await chatMsgs(id).catch(() => [] as SecretMsg[]);
  useSecret.setState((s) => ({ msgs: { ...s.msgs, [id]: list.sort((a, b) => a.at - b.at) } }));
}

export async function sendSecret(id: number, text: string) {
  const st = await getStored(id);
  if (!st?.aes) return;
  const at = Date.now();
  try {
    await post(`/api/secret/${id}/messages`, {
      body: await seal(st.aes, { k: "text", t: text, ttl: st.ttl, at }),
    });
    addLocal({ key: keyOf(), chatId: id, out: true, kind: "text", text, ttl: st.ttl, at });
  } catch (e) {
    fail(e);
  }
}

/** Sets the self-destruct timer for new messages on both devices (it travels encrypted). */
export async function setSecretTTL(id: number, ttl: number) {
  const st = await getStored(id);
  if (!st?.aes) return;
  const at = Date.now();
  try {
    await post(`/api/secret/${id}/messages`, { body: await seal(st.aes, { k: "ttl", ttl, at }) });
    st.ttl = ttl;
    await putStored(st);
    useSecret.setState((s) => ({ chats: s.chats.map((c) => (c.id === id ? { ...c, ttl } : c)) }));
    addLocal({ key: keyOf(), chatId: id, out: true, kind: "ttl", text: "", ttl, at });
  } catch (e) {
    fail(e);
  }
}

const fetching = new Set<number>();
async function fetchInbox(id: number) {
  if (fetching.has(id)) return;
  fetching.add(id);
  try {
    const st = await getStored(id);
    if (!st?.aes) return;
    const list = await get<{ id: number; body: string; at: number }[]>(
      `/api/secret/${id}/messages`,
    );
    const done: number[] = [];
    for (const x of list) {
      try {
        const p = await open(st.aes, x.body);
        if (p.k === "ttl") {
          st.ttl = p.ttl;
          await putStored(st);
          useSecret.setState((s) => ({
            chats: s.chats.map((c) => (c.id === id ? { ...c, ttl: p.ttl } : c)),
          }));
        }
        addLocal({
          key: `in${x.id}`,
          chatId: id,
          out: false,
          kind: p.k,
          text: p.t || "",
          ttl: p.ttl,
          at: p.at || x.at,
        });
      } catch {
        /* not for this key: dropped */
      }
      done.push(x.id);
    }
    if (done.length) await post(`/api/secret/${id}/ack`, { ids: done });
  } catch {
    /* tried again on the next event */
  } finally {
    fetching.delete(id);
  }
}

/** A message with a timer starts counting the first time it is on screen. */
export function markShown(m: SecretMsg) {
  if (!m.ttl || m.expiresAt) return;
  addLocal({ ...m, expiresAt: Date.now() + m.ttl * 1000 });
}

// Expired messages leave the screen and the device.
setInterval(() => {
  const now = Date.now();
  const { msgs } = useSecret.getState();
  let changed = false;
  const next: Record<number, SecretMsg[]> = {};
  for (const [id, list] of Object.entries(msgs)) {
    const keep = list.filter((m) => !m.expiresAt || m.expiresAt > now);
    if (keep.length !== list.length) {
      changed = true;
      list
        .filter((m) => m.expiresAt && m.expiresAt <= now)
        .forEach((m) => delMsg(m.key).catch(() => {}));
    }
    next[Number(id)] = keep;
  }
  if (changed) useSecret.setState({ msgs: next });
}, 1000);

onEvent("secret", () => {
  refreshSecrets();
});
onEvent("secret_message", (d: { chatId: number }) => {
  fetchInbox(d.chatId);
});
