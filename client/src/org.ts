import { create } from "zustand";
import { get, getToken, put, setToken } from "./api";
import { customNames } from "./format";
import { useApp } from "./store";
import type { Chat, User } from "./types";
import { onEvent } from "./ws";

// Personal organization kept on the server: my chat folders, my notes and private names for
// people, their birthdays, my quick replies. And the accounts saved on this device.

export interface Folder {
  id: number;
  title: string;
  icon: string;
  types: string[];
  include: number[];
  exclude: number[];
  unread: boolean;
  noMuted: boolean;
}

export interface ContactNote {
  userId: number;
  name?: string;
  note?: string;
  birthday?: string;
}

export interface QuickReply {
  shortcut: string;
  text: string;
}

interface OrgState {
  folders: Folder[];
  notes: Record<number, ContactNote>;
  birthdays: Record<number, string>;
  myBirthday: string;
  quick: QuickReply[];
  loadFolders(): Promise<void>;
  saveFolders(list: Folder[]): Promise<void>;
  loadNotes(): Promise<void>;
  saveNote(uid: number, n: Omit<ContactNote, "userId">): Promise<void>;
  loadQuick(): Promise<void>;
  saveQuick(list: QuickReply[]): Promise<void>;
}

/** Chats re-render with the private names once they are known. */
function refreshTitles(notes: Record<number, ContactNote>) {
  customNames.clear();
  for (const n of Object.values(notes)) if (n.name) customNames.set(n.userId, n.name);
  useApp.setState((s) => ({ chats: { ...s.chats } }));
}

export const useOrg = create<OrgState>((set) => ({
  folders: [],
  notes: {},
  birthdays: {},
  myBirthday: "",
  quick: [],
  async loadFolders() {
    try {
      set({ folders: await get<Folder[]>("/api/folders") });
    } catch {
      /* keeps the last list */
    }
  },
  async saveFolders(list) {
    set({ folders: await put<Folder[]>("/api/folders", list) });
  },
  async loadNotes() {
    try {
      const r = await get<{
        notes: ContactNote[];
        birthdays: { userId: number; birthday: string }[];
        myBirthday: string;
      }>("/api/contact-notes");
      const notes: Record<number, ContactNote> = {};
      r.notes.forEach((n) => (notes[n.userId] = n));
      const birthdays: Record<number, string> = {};
      r.birthdays.forEach((b) => (birthdays[b.userId] = b.birthday));
      set({ notes, birthdays, myBirthday: r.myBirthday });
      refreshTitles(notes);
    } catch {
      /* keeps the last list */
    }
  },
  async saveNote(uid, n) {
    const saved = await put<ContactNote>(`/api/contact-notes/${uid}`, n);
    set((s) => {
      const notes = { ...s.notes };
      if (saved.name || saved.note || saved.birthday) notes[uid] = saved;
      else delete notes[uid];
      refreshTitles(notes);
      return { notes };
    });
  },
  async loadQuick() {
    try {
      set({ quick: await get<QuickReply[]>("/api/quick-replies") });
    } catch {
      /* keeps the last list */
    }
  },
  async saveQuick(list) {
    set({ quick: await put<QuickReply[]>("/api/quick-replies", list) });
  },
}));

/** Does a chat belong to one of my folders? */
export function inFolder(c: Chat, id: number) {
  const f = useOrg.getState().folders.find((x) => x.id === id);
  if (!f) return true;
  if (f.exclude.includes(c.id)) return false;
  if (f.noMuted && c.muted) return false;
  if (f.unread && !(c.unread > 0 || c.unreadMark)) return false;
  if (f.include.includes(c.id)) return true;
  const type = c.type === "direct" ? (c.peer?.isBot ? "bot" : "direct") : c.type;
  return f.types.includes(type);
}

/** The birthday a person has today (theirs, or the one I noted for them). */
export function birthdayToday(uid: number) {
  const st = useOrg.getState();
  const b = st.notes[uid]?.birthday || st.birthdays[uid];
  if (!b) return false;
  const d = new Date();
  const md = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return b.endsWith(md);
}

// ---------------------------------------------------------------------------- accounts

export interface SavedAccount {
  id: number;
  username: string;
  displayName: string;
  avatar: string;
  token: string;
}

const ACCOUNTS = "neochat.accounts";

export function savedAccounts(): SavedAccount[] {
  try {
    return JSON.parse(localStorage.getItem(ACCOUNTS) || "[]");
  } catch {
    return [];
  }
}

function writeAccounts(list: SavedAccount[]) {
  try {
    localStorage.setItem(ACCOUNTS, JSON.stringify(list.slice(0, 5)));
  } catch {
    /* private mode: one account only */
  }
}

/** Remembers the account signed in now, so it can be switched back to. */
export function rememberAccount(me: User) {
  const token = getToken();
  if (!token) return;
  const list = savedAccounts().filter((a) => a.id !== me.id);
  list.unshift({
    id: me.id,
    username: me.username,
    displayName: me.displayName,
    avatar: me.avatar,
    token,
  });
  writeAccounts(list);
}

export function switchAccount(a: SavedAccount) {
  const me = useApp.getState().me;
  if (me) rememberAccount(me);
  setToken(a.token);
  location.replace("/");
}

/** Signs in to another account without signing this one out. */
export function addAccount() {
  const me = useApp.getState().me;
  if (me) rememberAccount(me);
  setToken("");
  location.replace("/");
}

export function forgetAccount(id: number) {
  writeAccounts(savedAccounts().filter((a) => a.id !== id));
}

onEvent("ready", (d: { user: User }) => {
  rememberAccount(d.user);
  const st = useOrg.getState();
  st.loadFolders();
  st.loadNotes();
  st.loadQuick();
});
onEvent("folders", () => useOrg.getState().loadFolders());
onEvent("contacts", () => useOrg.getState().loadNotes());
onEvent("quick_replies", () => useOrg.getState().loadQuick());
onEvent("bot_answer", (d: { text: string; alert: boolean; url: string }) => {
  if (d.url && /^https?:\/\//.test(d.url)) window.open(d.url, "_blank", "noopener");
  if (!d.text) return;
  if (d.alert) window.alert(d.text);
  else useApp.getState().toast(d.text);
});
