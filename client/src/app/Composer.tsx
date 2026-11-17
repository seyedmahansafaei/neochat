import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useOrg } from "../org";
import { Icon } from "../components/Icon";
import { Avatar, Menu } from "../components/ui";
import { duration, preview } from "../format";
import { useT } from "../i18n";
import { useApp } from "../store";
import type { Chat, Message } from "../types";
import { wsSend } from "../ws";
import { extensionFor, getMic, recorderFormat, releaseMicSoon } from "../voice";
import { useMedia } from "./hooks";
import { haptic } from "../haptics";
import { parseMarkup, toMarkup } from "../richtext";
import { del, get, post, upload } from "../api";
import { errorText } from "../i18n";
import { ScheduleModal } from "./ChatTools";
import type { Member } from "../types";
import { LockComposer } from "./LockComposer";
import { MediaPreview, useStaged } from "./MediaPreview";
import { PollComposer, TodoComposer } from "./PollsTodo";
import { ExpressionPanel, loadPacks, StickerImg } from "./Expression";
import type { Sticker } from "../types";

/** One emoji (with its tone or joined parts), for sticker suggestions. */
const ONE_EMOJI =
  /^\p{Extended_Pictographic}(?:\u{FE0F}|\p{Emoji_Modifier}|\u{200D}\p{Extended_Pictographic})*$/u;
const plain = (e: string) => e.replace(/\u{FE0F}/gu, "");
import { ContactPicker, LocationPicker } from "./Extras20";
import { VoiceDraft, type VideoEdit } from "./Editors";
import type { Message as Msg } from "../types";

const MODE_KEY = "neochat.rec.mode";
const ROUND_MAX = 60;
const readMode = (): "voice" | "video" => {
  try {
    return localStorage.getItem(MODE_KEY) === "video" ? "video" : "voice";
  } catch {
    return "voice";
  }
};

/** How far the finger slides toward the text to throw a recording away. */
const cancelDistance = () => Math.min(120, window.innerWidth * 0.3);

interface Props {
  chat: Chat;
  replyTo: Message | null;
  editing: Message | null;
  onCancel: () => void;
  onSent: () => void;
  /** ↑ in an empty box on a computer: edit my last message. */
  onEditLast?: () => void;
  /** The part of the answered message this reply quotes. */
  quote?: string;
  /** Forum groups: the topic new messages go to (0 = General). */
  topicId?: number;
}

/** Formatting the toolbar and the shortcuts put around the selected text. */
const WRAP: { key: string; icon: string; label: string; open: string; close: string }[] = [
  { key: "b", icon: "B", label: "fmt.bold", open: "**", close: "**" },
  { key: "i", icon: "I", label: "fmt.italic", open: "__", close: "__" },
  { key: "u", icon: "U", label: "fmt.underline", open: "++", close: "++" },
  { key: "x", icon: "S", label: "fmt.strike", open: "~~", close: "~~" },
  { key: "p", icon: "▒", label: "fmt.spoiler", open: "||", close: "||" },
  { key: "m", icon: "</>", label: "fmt.code", open: "`", close: "`" },
  { key: "k", icon: "🔗", label: "fmt.link", open: "[", close: "](https://)" },
];

export function Composer({
  chat,
  replyTo,
  editing,
  onCancel,
  onSent,
  onEditLast,
  quote,
  topicId,
}: Props) {
  const [locking, setLocking] = useState(false);
  const [extra, setExtra] = useState<"" | "poll" | "todo" | "contact" | "location">("");
  /** The microphone button records voice or (Telegram's round) video; a tap switches. */
  const [mode, setModeState] = useState<"voice" | "video">(readMode);
  const setMode = (m: "voice" | "video") => {
    setModeState(m);
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* not remembered */
    }
  };
  /** A finished hands-free voice recording, waiting to be heard, trimmed and sent. */
  const [voiceDraft, setVoiceDraft] = useState<Blob | null>(null);
  const t = useT();
  const lang = useApp((s) => s.lang);
  const config = useApp((s) => s.config);
  const draft = useApp((s) => s.drafts[chat.id] || "");
  const [text, setText] = useState(draft);
  /** Typing a single emoji offers my stickers made for it, like Telegram. */
  const [suggest, setSuggest] = useState<Sticker[]>([]);
  useEffect(() => {
    const v = text.trim();
    if (!v || v.length > 8 || !ONE_EMOJI.test(v) || editing) return setSuggest([]);
    let live = true;
    loadPacks()
      .then((packs) => {
        if (!live) return;
        const list = packs
          .flatMap((p) => p.stickers)
          .filter((x) => x.emoji && plain(x.emoji).includes(plain(v)));
        setSuggest(list.slice(0, 12));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [text, editing]);
  const [attachMenu, setAttachMenu] = useState<{ x: number; y: number } | null>(null);
  const stagedFor = useStaged((s) => (s.items.length ? s.chatId : null));
  const [emoji, setEmoji] = useState(false);
  const [rec, setRec] = useState<{
    start: number;
    recorder: MediaRecorder;
    chunks: Blob[];
    /** Hands-free: the finger is up and the trash and send buttons are shown. */
    locked: boolean;
    /** A round video message: the camera's stream. */
    video?: MediaStream;
  } | null>(null);
  const recRef = useRef(rec);
  recRef.current = rec;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [recTime, setRecTime] = useState(0);
  /** The press on the microphone button while it is held. */
  const hold = useRef<{
    id: number;
    x0: number;
    y0: number;
    t0: number;
    released: boolean;
    /** The system took the touch (a permission question, an alert), not the finger. */
    cancelled: boolean;
    done: boolean;
  } | null>(null);
  const [slide, setSlide] = useState({ x: 0, y: 0 });
  /** Selected text in the box: the formatting toolbar shows above it. */
  const [sel, setSel] = useState<{ start: number; end: number } | null>(null);
  /** The @mention being typed (in groups) and the members it could be. */
  const [mention, setMention] = useState<{ q: string; at: number; pick: number } | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [sendMenu, setSendMenu] = useState<{ x: number; y: number } | null>(null);
  const [scheduling, setScheduling] = useState(false);
  /** Editing a photo/file message: the file that replaces it. */
  const [newMedia, setNewMedia] = useState<{ id: string; name: string } | null>(null);
  const sendPress = useRef(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const lastTyping = useRef(0);
  const coarse = useMedia("(pointer: coarse)");
  /** The Enter key of the last keydown was held with Shift (a new line on a computer). */
  const shiftEnter = useRef(false);
  const sendRef = useRef<() => void>(() => {});

  // Switching chats restores that chat's draft.
  useEffect(() => {
    setText(useApp.getState().drafts[chat.id] || "");
    setEmoji(false);
  }, [chat.id]);
  useEffect(() => {
    if (editing) {
      setText(toMarkup(editing.text, editing.entities));
      setNewMedia(null);
      ta.current?.focus();
    }
  }, [editing]);
  useEffect(() => {
    if (replyTo) ta.current?.focus();
  }, [replyTo]);
  useEffect(() => {
    if (!editing) useApp.getState().setDraft(chat.id, text);
  }, [text, chat.id, editing]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 180) + "px";
  }, [text]);

  useEffect(() => {
    if (!rec) return;
    const id = setInterval(() => setRecTime((Date.now() - rec.start) / 1000), 200);
    return () => clearInterval(id);
  }, [rec]);

  const typing = (action = "typing") => {
    const now = Date.now();
    if (now - lastTyping.current > 3000) {
      lastTyping.current = now;
      wsSend("typing", { chatId: chat.id, action });
    }
  };

  const send = async (opts: { silent?: boolean } = {}) => {
    const raw = text.trim();
    if (!raw && !(editing && (editing.media || newMedia))) return;
    const { text: value, entities } = parseMarkup(raw);
    if (editing) {
      try {
        await useApp
          .getState()
          .editMessage(editing.id, value, { entities, mediaId: newMedia?.id || undefined });
      } catch (e) {
        useApp.getState().toast(errorText(lang, e), "error");
      }
      setNewMedia(null);
      setText(useApp.getState().drafts[chat.id] || "");
      onCancel();
      return;
    }
    if (!value) return;
    useApp
      .getState()
      .sendText(chat.id, value, replyTo, { entities, silent: opts.silent, quote, topicId });
    haptic("tick");
    setText("");
    useApp.getState().setDraft(chat.id, "");
    lastTyping.current = 0;
    onCancel();
    onSent();
  };

  sendRef.current = send;

  // The keyboard's Enter key sends, like Telegram (the key itself reads "Send"). Android keyboards
  // often report Enter only as a line break while a word is still being typed, so that is caught
  // here too; Shift+Enter on a hardware keyboard still starts a new line.
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    const onBeforeInput = (e: InputEvent) => {
      if (e.inputType !== "insertLineBreak" && e.inputType !== "insertParagraph") return;
      if (shiftEnter.current) return;
      e.preventDefault();
      sendRef.current();
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [rec?.locked]);

  // Picked, pasted and dropped files open the send preview first.
  const sendFiles = (files: FileList | File[]) => useStaged.getState().add(chat.id, files);

  // Like Telegram: the reply goes on the first file, the caption under the last one.
  const sendStaged = (
    list: File[],
    caption: string,
    opts: { original: boolean; once: boolean },
    videos?: (VideoEdit | undefined)[],
  ) => {
    typing("uploading");
    // Two or more photos/videos (kept as photos) go as one album, like Telegram.
    const visual = (f: File) => /^(image|video)\//.test(f.type) && !opts.original && !opts.once;
    const album =
      list.filter(visual).length > 1
        ? `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
        : "";
    list.forEach((f, i) =>
      useApp.getState().sendFile(chat.id, f, {
        replyTo: i === 0 ? replyTo : null,
        caption: i === list.length - 1 ? caption : undefined,
        original: opts.original && f.type.startsWith("image/"),
        once: opts.once,
        album: album && visual(f) ? album : undefined,
        topicId,
        video: videos?.[i]
          ? { start: videos[i]!.start, end: videos[i]!.end, cover: videos[i]!.cover }
          : undefined,
      }),
    );
    if (caption && caption === text.trim()) {
      setText("");
      useApp.getState().setDraft(chat.id, "");
    }
    onCancel();
    onSent();
  };

  const sendExtra = (body: Record<string, unknown>) => {
    post<Msg>(`/api/chats/${chat.id}/messages`, {
      ...body,
      replyTo: replyTo?.id || 0,
      topicId,
    })
      .then((m) => useApp.getState().applyMessage(m))
      .catch((e) => useApp.getState().toast(errorText(lang, e), "error"));
    haptic("tick");
    onCancel();
    onSent();
  };
  const insertEmoji = (e: string) => {
    const el = ta.current;
    if (!el) return setText((v) => v + e);
    const a = el.selectionStart ?? text.length;
    const b = el.selectionEnd ?? text.length;
    const next = text.slice(0, a) + e + text.slice(b);
    setText(next);
    requestAnimationFrame(() => {
      el.selectionStart = el.selectionEnd = a + e.length;
    });
  };

  const pick = (accept: string) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = true;
    input.onchange = () => input.files && sendFiles(input.files);
    input.click();
  };

  /** Starts recording; `h` is the press when the microphone button is being held down. */
  const startRec = async (h: NonNullable<typeof hold.current> | null) => {
    if (recRef.current) return;
    const asVideo = modeRef.current === "video";
    let stream: MediaStream;
    try {
      stream = asVideo
        ? await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true },
            video: {
              facingMode: "user",
              width: { ideal: 480 },
              height: { ideal: 480 },
              aspectRatio: 1,
            },
          })
        : await getMic();
    } catch {
      hold.current = null;
      useApp.getState().toast(t(asVideo ? "round.noCamera" : "voice.noMic"), "error");
      return;
    }
    const closeCam = () => asVideo && stream.getTracks().forEach((x) => x.stop());
    // Slid away to cancel while the permission question was on screen.
    if (h?.done) {
      releaseMicSoon();
      closeCam();
      return;
    }
    const vmime = asVideo
      ? [
          "video/mp4;codecs=avc1,mp4a.40.2",
          "video/mp4",
          "video/webm;codecs=vp9,opus",
          "video/webm;codecs=vp8,opus",
          "video/webm",
        ].find((x) => MediaRecorder.isTypeSupported(x)) || ""
      : "";
    const mime = asVideo ? vmime : recorderFormat();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(
        stream,
        mime
          ? asVideo
            ? { mimeType: mime, videoBitsPerSecond: 1_000_000, audioBitsPerSecond: 64000 }
            : { mimeType: mime, audioBitsPerSecond: 48000 }
          : undefined,
      );
    } catch {
      recorder = new MediaRecorder(stream);
    }
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    // One piece at the end: Safari's sliced MP4 pieces do not always join into a playable file.
    recorder.start();
    // Let go before the microphone was ready. A system question took the touch: record
    // hands-free. On a phone a plain tap only says how it works, like Telegram; on a computer a
    // click records hands-free.
    if (h?.released && !h.cancelled && coarse) {
      hold.current = null;
      releaseMicSoon();
      closeCam();
      recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      useApp.getState().toast(t("voice.holdHint"));
      return;
    }
    const locked = !h || h.released;
    if (locked) hold.current = null;
    setRec({ start: Date.now(), recorder, chunks, locked, video: asVideo ? stream : undefined });
    setRecTime(0);
    haptic("tap");
  };

  const stopRec = (sendIt: boolean, preview = false) => {
    const r = recRef.current;
    hold.current = null;
    setSlide({ x: 0, y: 0 });
    if (!r) return;
    const { recorder, chunks, start, video } = r;
    recorder.onstop = () => {
      releaseMicSoon();
      video?.getTracks().forEach((x) => x.stop());
      if ((!sendIt && !preview) || Date.now() - start < 700) return;
      const type = recorder.mimeType || chunks[0]?.type || (video ? "video/webm" : "audio/webm");
      const blob = new Blob(chunks, { type });
      haptic("tick");
      if (video) {
        useApp.getState().sendFile(chat.id, blob, {
          kind: "round",
          name: `round.${type.includes("mp4") ? "mp4" : "webm"}`,
          replyTo,
          topicId,
        });
        onCancel();
        onSent();
        return;
      }
      if (preview) {
        setVoiceDraft(blob);
        return;
      }
      useApp.getState().sendFile(chat.id, blob, {
        kind: "voice",
        name: `voice.${extensionFor(type)}`,
        replyTo,
        topicId,
      });
      onCancel();
      onSent();
    };
    if (recorder.state !== "inactive") recorder.stop();
    else recorder.onstop?.(new Event("stop"));
    setRec(null);
  };

  // Hold to record, let go to send, slide toward the text to cancel, slide up to keep recording
  // hands-free. The finger's first clear direction decides which of the two it is, so a slightly
  // diagonal slide neither cancels nor locks by accident.
  const onMicDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || recRef.current || editing) return;
    e.preventDefault();
    const rtl = document.documentElement.dir === "rtl";
    const h = {
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      t0: Date.now(),
      released: false,
      cancelled: false,
      done: false,
    };
    hold.current = h;
    // Keep the events even when the finger leaves the button.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* not capturable: the window listeners still see the moves */
    }
    let axis: "x" | "y" | null = null;
    const cancelAt = cancelDistance();
    const finish = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    const lock = () => {
      hold.current = null;
      setSlide({ x: 0, y: 0 });
      setRec((r) => (r ? { ...r, locked: true } : r));
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== h.id || h.done || h.released) return;
      const x = Math.max(0, (rtl ? 1 : -1) * (ev.clientX - h.x0)); // toward the text field
      const y = Math.max(0, h.y0 - ev.clientY); // upward
      if (!axis && Math.max(x, y) > 14) axis = x > y ? "x" : "y";
      setSlide({ x: axis === "x" ? x : 0, y: axis === "y" ? y : 0 });
      if (axis === "x" && x > cancelAt) {
        h.done = true;
        finish();
        haptic("tick");
        stopRec(false);
      } else if (axis === "y" && y > 80 && recRef.current) {
        h.done = true;
        finish();
        haptic("tick");
        lock();
      }
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== h.id) return;
      finish();
      if (h.done) return;
      h.released = true;
      h.cancelled = ev.type === "pointercancel";
      if (!recRef.current) {
        // A tap in video mode never opened the camera: it only switches back to voice.
        if (modeRef.current === "video" && coarse && Date.now() - h.t0 < 300) {
          h.done = true;
          setMode("voice");
          haptic("tick");
          useApp.getState().toast(t("round.switchedVoice"));
        }
        return; // the microphone is not ready yet: startRec decides
      }
      if (h.cancelled) {
        // A system alert took the touch: keep the recording instead of losing it.
        lock();
      } else if (Date.now() - h.t0 < 300) {
        // A tap, not a hold: a computer records hands-free, a phone switches voice and video.
        if (coarse) {
          stopRec(false);
          const next = modeRef.current === "voice" ? "video" : "voice";
          setMode(next);
          haptic("tick");
          useApp
            .getState()
            .toast(t(next === "video" ? "round.switchedVideo" : "round.switchedVoice"));
        } else lock();
      } else stopRec(true);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    // The camera opens only for a real hold, so a tap that switches modes never lights it.
    if (modeRef.current === "video" && coarse)
      window.setTimeout(() => !h.released && !h.done && startRec(h), 280);
    else startRec(h);
  };

  // Leaving the chat (or the app) never leaves the microphone recording.
  useEffect(
    () => () => {
      const r = recRef.current;
      if (r && r.recorder.state !== "inactive") {
        r.recorder.onstop = () => {
          releaseMicSoon();
          r.video?.getTracks().forEach((x) => x.stop());
        };
        r.recorder.stop();
      }
    },
    [chat.id],
  );

  useEffect(() => {
    if (rec?.video && recTime >= ROUND_MAX) stopRec(true);
  }, [recTime]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (rec) {
      const id = setInterval(
        () => wsSend("typing", { chatId: chat.id, action: "recording" }),
        3000,
      );
      return () => clearInterval(id);
    }
  }, [rec, chat.id]);

  // Paste images straight from the clipboard.
  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      sendFiles(files);
    }
  };

  // ---- formatting -------------------------------------------------------------------------
  const readSel = () => {
    const el = ta.current;
    if (!el || document.activeElement !== el) return setSel(null);
    setSel(
      el.selectionStart !== el.selectionEnd
        ? { start: el.selectionStart, end: el.selectionEnd }
        : null,
    );
  };
  const wrap = (open: string, close: string) => {
    const el = ta.current;
    if (!el) return;
    const a = el.selectionStart;
    const b = el.selectionEnd;
    const next = text.slice(0, a) + open + text.slice(a, b) + close + text.slice(b);
    setText(next);
    requestAnimationFrame(() => {
      el.focus();
      // A link puts the caret where the address goes; the others keep the text selected.
      if (open === "[") el.setSelectionRange(b + 3, b + close.length - 1);
      else el.setSelectionRange(a + open.length, b + open.length);
      readSel();
    });
  };

  // ---- "/" : my quick replies, and a bot's commands in a chat with it ------------------------
  const quick = useOrg((s) => s.quick);
  const [botCmds, setBotCmds] = useState<{ command: string; description: string }[]>([]);
  const botId = chat.type === "direct" && chat.peer?.isBot ? chat.peer.id : 0;
  useEffect(() => {
    if (!botId) return setBotCmds([]);
    get<{ command: string; description: string }[]>(`/api/bots/${botId}/commands`)
      .then((c) => setBotCmds(Array.isArray(c) ? c : []))
      .catch(() => setBotCmds([]));
  }, [botId]);
  const slashQ = !editing ? /^\/([\p{L}\p{N}_]*)$/u.exec(text)?.[1]?.toLowerCase() : undefined;
  const slashItems =
    slashQ === undefined
      ? []
      : [
          ...botCmds
            .filter((c) => c.command.startsWith(slashQ))
            .map((c) => ({
              key: "c" + c.command,
              title: "/" + c.command,
              sub: c.description,
              value: "/" + c.command,
            })),
          ...quick
            .filter((q) => q.shortcut.startsWith(slashQ))
            .map((q) => ({
              key: "q" + q.shortcut,
              title: "/" + q.shortcut,
              sub: q.text,
              value: q.text,
            })),
        ].slice(0, 8);

  // ---- @mentions in groups -----------------------------------------------------------------
  const findMention = (value: string, caret: number) => {
    if (chat.type !== "group") return setMention(null);
    const m = /(^|\s)@([a-zA-Z0-9_]{0,32})$/.exec(value.slice(0, caret));
    if (!m) return setMention(null);
    setMention({ q: m[2].toLowerCase(), at: caret - m[2].length - 1, pick: 0 });
    if (!members)
      get<Member[]>(`/api/chats/${chat.id}/members`)
        .then(setMembers)
        .catch(() => setMembers([]));
  };
  const meId = useApp((s) => s.me?.id);
  const candidates = mention
    ? (members || [])
        .filter(
          (x) =>
            x.user.id !== meId &&
            (x.user.username.toLowerCase().startsWith(mention.q) ||
              x.user.displayName.toLowerCase().includes(mention.q)),
        )
        .slice(0, 6)
    : [];
  const insertMention = (username: string) => {
    if (!mention) return;
    const el = ta.current;
    const caret = el?.selectionStart ?? text.length;
    const next = text.slice(0, mention.at) + "@" + username + " " + text.slice(caret);
    setText(next);
    setMention(null);
    const pos = mention.at + username.length + 2;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(pos, pos);
    });
  };

  // ---- the send button's menu: without sound, scheduled, when online ----------------------
  const peerOffline = chat.type === "direct" && !chat.saved && !!chat.peer && !chat.peer.online;
  const schedule = (sendAt: number, repeat: "" | "daily" | "weekly", whenOnline = false) => {
    const { text: value, entities } = parseMarkup(text.trim());
    if (!value) return;
    post(`/api/chats/${chat.id}/scheduled`, {
      text: value,
      entities,
      sendAt,
      repeat,
      whenOnline,
      replyTo: replyTo?.id || 0,
    })
      .then(() => {
        useApp.getState().toast(t("sched.done"));
        setText("");
        useApp.getState().setDraft(chat.id, "");
        onCancel();
      })
      .catch((e) => useApp.getState().toast(errorText(lang, e), "error"));
  };

  // ---- replacing the file of a message being edited ---------------------------------------
  const replaceFile = () => {
    if (!editing?.media) return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = editing.kind === "image" || editing.kind === "video" ? "image/*,video/*" : "*/*";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      try {
        const md = await upload(f, { kind: editing.kind === "file" ? "file" : undefined });
        setNewMedia({ id: md.id, name: f.name });
      } catch (e) {
        useApp.getState().toast(errorText(lang, e), "error");
      }
    };
    input.click();
  };

  // ---- a person I blocked: no message box, an "Unblock" bar instead ------------------------
  if (chat.type === "direct" && chat.peer?.blocked) {
    const peer = chat.peer;
    return (
      <div className="composer-wrap">
        <div className="blocked-bar">
          <span>{t("block.bar")}</span>
          <button
            className="btn btn-sm"
            onClick={() =>
              del(`/api/users/${peer.id}/block`)
                .then(() => {
                  useApp.getState().applyUser({ ...peer, blocked: false });
                  useApp.getState().toast(t("block.undone"));
                })
                .catch((e) => useApp.getState().toast(errorText(lang, e), "error"))
            }
          >
            {t("block.unblock")}
          </button>
        </div>
      </div>
    );
  }

  const bar = editing || replyTo;
  return (
    <div className="composer-wrap" style={{ position: "relative" }}>
      {bar && (
        <div className="composer-bar">
          <Icon name={editing ? "edit" : "reply"} size={18} />
          <div className="grow">
            <b>{editing ? t("chat.editing") : replyTo!.sender.displayName}</b>
            <span>
              {newMedia
                ? `${t("edit.newFile")}: ${newMedia.name}`
                : !editing && quote
                  ? `“${quote}”`
                  : preview(editing || replyTo!, lang)}
            </span>
          </div>
          {editing?.media && (
            <button className="btn btn-sm btn-ghost" onClick={replaceFile}>
              <Icon name="attach" size={15} />
              {t("edit.replaceFile")}
            </button>
          )}
          <button
            className="icon-btn"
            style={{ width: 32, height: 32 }}
            onClick={() => {
              if (editing) setText(useApp.getState().drafts[chat.id] || "");
              onCancel();
            }}
            aria-label={t("common.cancel")}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
      )}
      {suggest.length > 0 && !emoji && (
        <div className="st-suggest glass-float" role="listbox" aria-label={t("expr.stickers")}>
          {suggest.map((x) => (
            <button
              key={x.id}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                sendExtra({ sticker: x.id });
                setText("");
                useApp.getState().setDraft(chat.id, "");
              }}
            >
              <StickerImg s={x} size={64} />
            </button>
          ))}
        </div>
      )}
      {emoji && (
        <ExpressionPanel onEmoji={insertEmoji} onSend={sendExtra} onClose={() => setEmoji(false)} />
      )}
      <div
        className={`composer${rec?.locked ? " recording" : ""}${rec && !rec.locked ? " holding" : ""}`}
      >
        {voiceDraft ? (
          <VoiceDraft
            blob={voiceDraft}
            onDiscard={() => setVoiceDraft(null)}
            onSend={(b, name) => {
              const type = b.type || "audio/webm";
              useApp.getState().sendFile(chat.id, b, {
                kind: "voice",
                name: name || `voice.${extensionFor(type)}`,
                replyTo,
                topicId,
              });
              setVoiceDraft(null);
              onCancel();
              onSent();
            }}
          />
        ) : rec?.locked ? (
          <div className="field-pill">
            <button
              className="icon-btn"
              onClick={() => stopRec(false)}
              aria-label={t("common.cancel")}
            >
              <Icon name="trash" size={20} />
            </button>
            <div className="rec-indicator">
              <span className="dot" />
              <span style={{ fontVariantNumeric: "tabular-nums" }}>{duration(recTime, lang)}</span>
              <span>{t("chat.recording")}</span>
            </div>
            {!rec.video && (
              <button
                className="icon-btn rec-stop"
                onClick={() => stopRec(false, true)}
                aria-label={t("voice.preview")}
              >
                <span className="stop-square" />
              </button>
            )}
            <button className="send" onClick={() => stopRec(true)} aria-label={t("chat.send")}>
              <Icon name="plane" size={19} filled />
            </button>
          </div>
        ) : (
          <div className="field-pill">
            {rec && (
              <div className="rec-hold" aria-live="polite">
                <span className="dot" />
                <span className="rec-time">{duration(recTime, lang)}</span>
                <span
                  className="rec-cancel"
                  style={{
                    transform: `translateX(${(document.documentElement.dir === "rtl" ? 1 : -1) * Math.min(slide.x, cancelDistance()) * 0.6}px)`,
                    opacity: Math.max(0.15, 1 - slide.x / (cancelDistance() * 1.15)),
                  }}
                >
                  <Icon name="back" size={15} className="flip-rtl" />
                  {t("voice.slideCancel")}
                </span>
              </div>
            )}
            <textarea
              ref={ta}
              rows={1}
              value={text}
              placeholder={t("chat.placeholder")}
              maxLength={config?.maxMessageLen}
              enterKeyHint="send"
              onChange={(e) => {
                setText(e.target.value);
                if (e.target.value) typing();
                findMention(e.target.value, e.target.selectionStart);
              }}
              onSelect={readSel}
              onBlur={() => setTimeout(readSel, 0)}
              onPaste={onPaste}
              onKeyDown={(e) => {
                // @mention list: arrows choose, Enter or Tab inserts, Escape closes.
                if (mention && candidates.length) {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    const d = e.key === "ArrowDown" ? 1 : -1;
                    setMention({
                      ...mention,
                      pick: (mention.pick + d + candidates.length) % candidates.length,
                    });
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    insertMention(candidates[mention.pick % candidates.length].user.username);
                    return;
                  }
                  if (e.key === "Escape") {
                    setMention(null);
                    return;
                  }
                }
                // Ctrl/⌘ + B I U, Shift+X strike, Shift+P spoiler, Shift+M code, K link.
                if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                  const k = e.key.toLowerCase();
                  const f = WRAP.find(
                    (w) => w.key === k && (["x", "p", "m"].includes(k) ? e.shiftKey : !e.shiftKey),
                  );
                  if (f && (k !== "k" || ta.current!.selectionStart !== ta.current!.selectionEnd)) {
                    e.preventDefault();
                    e.stopPropagation();
                    wrap(f.open, f.close);
                    return;
                  }
                }
                shiftEnter.current = e.key === "Enter" && e.shiftKey;
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
                if (e.key === "Escape" && bar) onCancel();
                if (e.key === "ArrowUp" && !text && !editing && !coarse && onEditLast) {
                  e.preventDefault();
                  onEditLast();
                }
              }}
            />
            <div className="tools">
              <button
                className={`icon-btn${emoji ? " on" : ""}`}
                data-expr-toggle
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (!emoji && coarse) ta.current?.blur();
                  setEmoji(!emoji);
                }}
                aria-label={t("expr.title")}
                aria-pressed={emoji}
              >
                <Icon name="smile" size={20} />
              </button>
              <button
                className="icon-btn"
                aria-label={t("chat.attach")}
                disabled={!!editing && !editing.media}
                onClick={(e) => {
                  if (editing) return replaceFile();
                  const r = e.currentTarget.getBoundingClientRect();
                  setAttachMenu({ x: lang === "fa" ? r.left : r.right - 210, y: r.top - 290 });
                }}
              >
                <Icon name="attach" size={20} />
              </button>
            </div>
            {text.trim() || editing ? (
              <button
                key="send"
                className="send"
                // The keyboard stays open after sending, like Telegram: the tap never takes the
                // focus from the field, and the field is focused again inside the tap itself
                // (iOS only keeps the keyboard up for a focus made during the user's gesture),
                // since the button under the finger is swapped for the mic as the text clears.
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (Date.now() - sendPress.current < 600) return; // the long press opened the menu
                  const typing = document.activeElement === ta.current;
                  if (text.trim() || newMedia) send();
                  if (typing || !coarse) ta.current?.focus({ preventScroll: true });
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (!editing && text.trim()) setSendMenu({ x: e.clientX, y: e.clientY });
                }}
                onTouchStart={(e) => {
                  const touch = e.touches[0];
                  const x = touch.clientX;
                  const y = touch.clientY;
                  window.clearTimeout(sendPress.current);
                  sendPress.current = window.setTimeout(() => {
                    if (editing || !text.trim()) return;
                    haptic("tap");
                    sendPress.current = Date.now();
                    setSendMenu({ x, y });
                  }, 450);
                }}
                onTouchEnd={() => {
                  if (sendPress.current < 1e9) window.clearTimeout(sendPress.current);
                }}
                aria-label={t("chat.send")}
              >
                <Icon name={editing ? "check" : "plane"} size={19} filled={!editing} stroke={2.4} />
                <span className="send-label">{t(editing ? "common.save" : "chat.send")}</span>
              </button>
            ) : (
              <button
                key="mic"
                className="send mic-btn"
                onPointerDown={onMicDown}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (coarse || recRef.current) return;
                  const next = mode === "voice" ? "video" : "voice";
                  setMode(next);
                  useApp
                    .getState()
                    .toast(t(next === "video" ? "round.switchedVideo" : "round.switchedVoice"));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    startRec(null);
                  }
                }}
                aria-label={t(mode === "video" ? "round.hold" : "voice.hold")}
                title={t(mode === "video" ? "round.hold" : "voice.hold")}
              >
                <Icon name={mode === "video" ? "camera" : "mic"} size={21} stroke={2.1} />
                {rec && !rec.locked && (
                  <span
                    className="rec-lock"
                    style={{ transform: `translateY(${-Math.min(slide.y, 80) * 0.45}px)` }}
                    title={t("voice.slideLock")}
                  >
                    <Icon name="lock" size={13} />
                    <Icon name="down" size={11} stroke={2.4} className="up" />
                  </span>
                )}
              </button>
            )}
          </div>
        )}
      </div>
      {rec?.video && (
        <div className="round-rec" aria-live="polite">
          <video
            autoPlay
            muted
            playsInline
            ref={(el) => {
              if (el && el.srcObject !== rec.video) el.srcObject = rec.video!;
            }}
          />
          <svg className="round-ring" viewBox="0 0 100 100" aria-hidden="true">
            <circle
              cx="50"
              cy="50"
              r="48"
              pathLength={1}
              style={{ strokeDasharray: `${Math.min(1, recTime / ROUND_MAX)} 1` }}
            />
          </svg>
          <span className="round-time">{duration(recTime, lang)}</span>
        </div>
      )}
      {locking && <LockComposer chat={chat} onClose={() => setLocking(false)} />}
      {stagedFor === chat.id && (
        <MediaPreview
          chatId={chat.id}
          initialCaption={text.trim()}
          onSend={sendStaged}
          allowOnce={chat.type === "direct" && !chat.saved}
        />
      )}
      {sel && !rec && (
        <div className="fmt-bar glass-float" role="toolbar" aria-label="format">
          {WRAP.map((w) => (
            <button
              key={w.key}
              className={`fmt-${w.key}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => wrap(w.open, w.close)}
              aria-label={t(w.label as "fmt.bold")}
              title={t(w.label as "fmt.bold")}
            >
              {w.icon}
            </button>
          ))}
        </div>
      )}
      {slashItems.length > 0 && !mention && (
        <div className="mention-pop slash-pop glass-float" role="listbox">
          {slashItems.map((x) => (
            <button
              key={x.key}
              role="option"
              aria-selected={false}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setText(x.value);
                requestAnimationFrame(() => ta.current?.focus());
              }}
            >
              <span className="grow">
                <b className="ltr">{x.title}</b>
                <span>{x.sub}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {mention && candidates.length > 0 && (
        <div className="mention-pop glass-float" role="listbox">
          {candidates.map((x, i) => (
            <button
              key={x.user.id}
              role="option"
              aria-selected={i === mention.pick % candidates.length}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertMention(x.user.username)}
            >
              <Avatar id={x.user.id} name={x.user.displayName} media={x.user.avatar} size={30} />
              <span className="grow">
                <b>{x.user.displayName}</b>
                <span className="ltr">@{x.user.username}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {sendMenu && (
        <Menu
          x={sendMenu.x}
          y={sendMenu.y - 140}
          onClose={() => setSendMenu(null)}
          items={[
            { icon: "bell-off", label: t("send.silent"), onClick: () => send({ silent: true }) },
            { icon: "clock", label: t("send.schedule"), onClick: () => setScheduling(true) },
            {
              icon: "users",
              label: t("send.whenOnline"),
              onClick: () => schedule(Date.now(), "", true),
              hidden: !peerOffline,
            },
          ]}
        />
      )}
      {scheduling && (
        <ScheduleModal
          onClose={() => setScheduling(false)}
          onSchedule={(at, r) => schedule(at, r)}
        />
      )}
      {attachMenu && (
        <Menu
          x={attachMenu.x}
          y={attachMenu.y}
          onClose={() => setAttachMenu(null)}
          items={[
            { icon: "image", label: t("chat.photoVideo"), onClick: () => pick("image/*,video/*") },
            { icon: "file", label: t("chat.file"), onClick: () => pick("*/*") },
            { icon: "lock", label: t("lock.new"), onClick: () => setLocking(true) },
            {
              icon: "poll",
              label: t("poll.poll"),
              onClick: () => setExtra("poll"),
              hidden:
                chat.saved ||
                (chat.type === "group" && chat.role === "member" && chat.perms?.polls === false),
            },
            { icon: "checklist", label: t("todo.todo"), onClick: () => setExtra("todo") },
            { icon: "users", label: t("cc.contact"), onClick: () => setExtra("contact") },
            { icon: "pin", label: t("loc.location"), onClick: () => setExtra("location") },
          ]}
        />
      )}
      {extra === "poll" && (
        <PollComposer chatId={chat.id} topicId={topicId} onClose={() => (setExtra(""), onSent())} />
      )}
      {extra === "contact" && (
        <ContactPicker onClose={() => setExtra("")} onPick={(u) => sendExtra({ contact: u.id })} />
      )}
      {extra === "location" && (
        <LocationPicker
          onClose={() => setExtra("")}
          onSend={(loc) => sendExtra({ location: loc })}
        />
      )}
      {extra === "todo" && (
        <TodoComposer chatId={chat.id} topicId={topicId} onClose={() => (setExtra(""), onSent())} />
      )}
    </div>
  );
}
