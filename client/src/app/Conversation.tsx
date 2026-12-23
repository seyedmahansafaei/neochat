import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { GroupCallBanner } from "./GroupCallView";
import { adHref, adsFor, adTarget, closeChatTopAd, nextChatTopAd, trackImpression } from "../ads";
import { del, get, mediaUrl, post } from "../api";
import { useCall } from "../call";
import { Icon } from "../components/Icon";
import { startDownload } from "../downloads";
import { Avatar, Menu, VerifiedBadge, type MenuItem } from "../components/ui";
import { chatTitle, chatVerified, dayLabel, num, presenceText, timeOf, ttlLabel } from "../format";
import { useT } from "../i18n";
import { emojiRain, skyWave, useExitGhost } from "../motion";
import { useApp } from "../store";
import type { Ad, Chat, Message } from "../types";
import { Composer } from "./Composer";
import { ConnectingLabel } from "./ChatList";
import { useConnState, useMobile, useTick } from "./hooks";
import { askDeleteMessage } from "./chatActions";
import { goBack } from "./nav";
import { useStaged } from "./MediaPreview";
import { MediaViewer } from "./MediaViewer";
import { Members } from "./InfoPanel";
import { ForwardModal } from "./ForwardModal";
import { ReactionBar } from "./MessageExtras";
import { MessageItem } from "./MessageItem";
import { onEvent } from "../ws";
import { parseWallpaper, WallpaperLayer } from "./Wallpaper";
import {
  ChatSearchBar,
  QuoteSheet,
  ReadersSheet,
  SavedTags,
  ScheduledSheet,
  useScheduled,
} from "./ChatTools";
import { TopicBar, useTopics } from "./Topics";
import { CommentsView } from "./Comments";
import { RulesSheet } from "./GroupAdmin";
import { useRoomCallActions } from "./RoomCallButton";
import { saveGif } from "./Extras20";
import { CaptchaSheet, ReportSheet } from "./Security";
import { MusicBar } from "./Music";

const EMPTY: Message[] = [];
/** Channel posts already counted as seen in this session. */
const viewed = new Set<number>();
const GROUP_GAP = 5 * 60_000;

export function Conversation({
  chat,
  filesHidden,
  onShowFiles,
}: {
  chat: Chat;
  filesHidden?: boolean;
  onShowFiles?: () => void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const me = useApp((s) => s.me)!;
  const messages = useApp((s) => s.messages[chat.id]) || EMPTY;
  const hasMore = useApp((s) => s.hasMore[chat.id]);
  const typing = useApp((s) => s.typing[chat.id]);
  const ads = useApp((s) => s.ads);
  const config = useApp((s) => s.config);
  const isMobile = useMobile();
  const conn = useConnState();
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const loadingOlder = useRef(false);
  const prevHeight = useRef(0);
  const prevLen = useRef(0);
  const [showDown, setShowDown] = useState(false);
  const downExit = useExitGhost<HTMLButtonElement>({ ms: 180 });
  const convRef = useRef<HTMLElement>(null);
  const wallpaper = useMemo(() => parseWallpaper(chat.wallpaper), [chat.wallpaper]);
  const topRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ m: Message; x: number; y: number; quote?: string } | null>(
    null,
  );
  // 1.8: quoted replies, "seen by", reply in another chat, search, scheduled, saved tags.
  const [quote, setQuote] = useState("");
  const [quoting, setQuoting] = useState<Message | null>(null);
  const [readers, setReaders] = useState<Message | null>(null);
  const [elsewhere, setElsewhere] = useState<Message | null>(null);
  const [searching, setSearching] = useState(false);
  const [schedOpen, setSchedOpen] = useState(false);
  const [tag, setTag] = useState("");
  const scheduled = useScheduled(chat.id);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [viewer, setViewer] = useState<Message | null>(null);
  // Selection mode for forwarding several messages, and the forward sheet itself.
  const [selected, setSelected] = useState<number[] | null>(null);
  const [forwarding, setForwarding] = useState<Message[] | null>(null);
  const pins = useApp((s) => s.pins[chat.id]);
  const [pinIdx, setPinIdx] = useState(0);
  useEffect(() => setSelected(null), [chat.id]);
  const toggleSelect = useCallback(
    (m: Message) =>
      setSelected((sel) =>
        !sel ? sel : sel.includes(m.id) ? sel.filter((x) => x !== m.id) : [...sel, m.id],
      ),
    [],
  );
  const [dragging, setDragging] = useState(false);
  const [unreadAnchor, setUnreadAnchor] = useState(0);
  const [view, setView] = useState<"messages" | "members">("messages");
  /** Forum groups: the topic shown (null: all of them, 0: General). */
  const [topic, setTopic] = useState<number | null>(null);
  const [commentsOf, setCommentsOf] = useState<Message | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [reporting, setReporting] = useState<Message | null>(null);
  const [captchaOpen, setCaptchaOpen] = useState(false);
  const topics = useTopics(chat);
  // Messages newer than the moment the chat opened get a pop-in animation; history renders still.
  const openedAt = useMemo(() => Date.now(), [chat.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useTick(30_000);

  const title = chatTitle(chat, lang);
  // Members of a group may be restricted (for a while or for good), kept out by the group's
  // permissions, or asked to accept the rules first.
  const restricted =
    !!chat.restrictedUntil && (chat.restrictedUntil === -1 || chat.restrictedUntil > Date.now());
  const plainMember = chat.type === "group" && chat.role === "member";
  const sendOff = plainMember && chat.perms?.send === false;
  const needRules = plainMember && !!chat.rules && !chat.rulesOk;
  const topicClosed =
    !!topic &&
    !!topics.find((x) => x.id === topic)?.closed &&
    !(chat.role === "owner" || (chat.role === "admin" && chat.myRights?.topics));
  const official = chat.type === "direct" && !!chat.peer?.official;
  const canPost =
    !official &&
    !chat.needCaptcha &&
    (chat.type !== "channel" || chat.role !== "member") &&
    !restricted &&
    !sendOff &&
    !needRules &&
    !topicClosed;

  // Remember where unread messages started when the chat was opened.
  useEffect(() => {
    setUnreadAnchor(chat.unread > 0 ? chat.lastReadId : 0);
    setReplyTo(null);
    setEditing(null);
    setView("messages");
    setSearching(false);
    setTag("");
    setTopic(null);
    setCommentsOf(null);
    atBottom.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id]);

  useEffect(() => {
    if (!replyTo) setQuote("");
  }, [replyTo]);
  useEffect(() => {
    if (topic === null) return;
    atBottom.current = true;
    useApp
      .getState()
      .loadTopic(chat.id, topic)
      .then(() => {
        const el = scroller.current;
        if (el) el.scrollTop = el.scrollHeight;
      })
      .catch(() => {});
  }, [chat.id, topic]);

  // Channel posts count a view once each subscriber has scrolled past them.
  useEffect(() => {
    const sc = scroller.current;
    if (chat.type !== "channel" || !sc) return;
    const pending = new Set<number>();
    let timer = 0;
    const flushViews = () => {
      timer = 0;
      const ids = [...pending];
      pending.clear();
      if (!ids.length) return;
      post<{ views: Record<string, number> }>(`/api/chats/${chat.id}/views`, { ids })
        .then((r) => {
          for (const [id, n] of Object.entries(r.views))
            useApp.getState().patchMessage(chat.id, Number(id), { views: n });
        })
        .catch(() => ids.forEach((id) => viewed.delete(id)));
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const id = Number((e.target as HTMLElement).dataset.id);
          io.unobserve(e.target);
          if (id > 0 && !viewed.has(id)) {
            viewed.add(id);
            pending.add(id);
          }
        }
        if (pending.size && !timer) timer = window.setTimeout(flushViews, 1200);
      },
      { root: sc, threshold: 0.6 },
    );
    let raf = 0;
    const watch = () => {
      raf = 0;
      sc.querySelectorAll<HTMLElement>(".msg[data-id]").forEach((el) => {
        const id = Number(el.dataset.id);
        if (id > 0 && !viewed.has(id)) io.observe(el);
      });
    };
    watch();
    const mo = new MutationObserver(() => {
      if (!raf) raf = requestAnimationFrame(watch);
    });
    mo.observe(sc, { childList: true, subtree: true });
    return () => {
      io.disconnect();
      mo.disconnect();
      cancelAnimationFrame(raf);
      if (timer) {
        window.clearTimeout(timer);
        flushViews();
      }
    };
  }, [chat.id, chat.type]);
  const pendingReply = useApp((s) => s.pendingReply);
  useEffect(() => {
    if (pendingReply?.chatId !== chat.id) return;
    setReplyTo(pendingReply.message);
    useApp.setState({ pendingReply: null });
  }, [pendingReply, chat.id]);
  useEffect(() => {
    const open = (e: Event) => (e as CustomEvent<number>).detail === chat.id && setSearching(true);
    window.addEventListener("neochat:search-chat", open);
    return () => window.removeEventListener("neochat:search-chat", open);
  }, [chat.id]);

  // Phone: the header and the message box are glass over the list. Their heights become the
  // list's padding, and while the newest message is in view it stays in view whenever a bar or
  // the list changes size (a reply bar, a second line of text, the keyboard).
  useLayoutEffect(() => {
    const conv = convRef.current;
    const sc = scroller.current;
    if (!isMobile || !conv || !sc) return;
    const measure = () => {
      const stick = atBottom.current;
      conv.style.setProperty("--top-h", `${topRef.current?.offsetHeight ?? 0}px`);
      conv.style.setProperty("--bot-h", `${bottomRef.current?.offsetHeight ?? 0}px`);
      if (stick) sc.scrollTop = sc.scrollHeight;
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (topRef.current) ro.observe(topRef.current);
    if (bottomRef.current) ro.observe(bottomRef.current);
    ro.observe(sc);
    return () => ro.disconnect();
  }, [isMobile, chat.id]);

  // Unread mentions and new reactions to my messages, for the "@" and heart buttons. What the chat
  // had when it opened is kept, since opening it reads it.
  const opened = useMemo(
    () => ({
      mentions: chat.mentions || 0,
      reactions: chat.reactionsUnread || 0,
      anchor: chat.lastReadId,
    }),
    [chat.id], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [marks, setMarks] = useState<{ mentions: number[]; reactions: number[] }>({
    mentions: [],
    reactions: [],
  });
  useEffect(() => {
    setMarks({ mentions: [], reactions: [] });
    if (!opened.mentions && !opened.reactions) return;
    let live = true;
    get<{ mentions: number[]; reactions: number[] }>(
      `/api/chats/${chat.id}/marks?after=${opened.anchor}`,
    )
      .then((r) => live && setMarks({ mentions: r.mentions || [], reactions: r.reactions || [] }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [chat.id, opened]);
  const seenQueue = useRef<number[]>([]);
  const seenTimer = useRef(0);
  /** These messages were seen: off the lists; reactions on them are reported as seen. */
  const dropMarks = useCallback(
    (ids: number[]) => {
      setMarks((mk) => {
        const react = mk.reactions.filter((x) => ids.includes(x));
        if (react.length) {
          seenQueue.current.push(...react);
          window.clearTimeout(seenTimer.current);
          seenTimer.current = window.setTimeout(() => {
            const messageIds = seenQueue.current.splice(0);
            post(`/api/chats/${chat.id}/reactions/seen`, { messageIds }).catch(() => {});
          }, 500);
        }
        return {
          mentions: mk.mentions.filter((x) => !ids.includes(x)),
          reactions: mk.reactions.filter((x) => !ids.includes(x)),
        };
      });
    },
    [chat.id],
  );
  // A reaction to one of my messages while the chat is open joins the list; if the message is on
  // screen the observer below drops it again at once.
  useEffect(() => {
    const off = onEvent(
      "reactions",
      (d: { chatId: number; messageId: number; reactions?: { users: number[] }[] }) => {
        if (d.chatId !== chat.id) return;
        const m = useApp.getState().messages[chat.id]?.find((x) => x.id === d.messageId);
        const others = (d.reactions || []).some((r) => r.users.some((u) => u !== me.id));
        if (m && m.senderId === me.id && others)
          setMarks((mk) =>
            mk.reactions.includes(m.id) ? mk : { ...mk, reactions: [...mk.reactions, m.id] },
          );
      },
    );
    return () => {
      off();
    };
  }, [chat.id, me.id]);
  // Messages that become (mostly) visible leave the lists.
  useEffect(() => {
    const root = scroller.current;
    const ids = [...marks.mentions, ...marks.reactions];
    if (!root || !ids.length) return;
    const io = new IntersectionObserver(
      (entries) => {
        const seen = entries
          .filter(
            (e) =>
              e.isIntersecting &&
              (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= root.clientHeight * 0.4),
          )
          .map((e) => Number((e.target as HTMLElement).dataset.id));
        if (seen.length) dropMarks(seen);
      },
      {
        root,
        threshold: [0.5, 1],
        // Under a glass bar is not "seen": only the part between the header and the message box.
        rootMargin: `-${parseFloat(getComputedStyle(root).paddingTop) || 0}px 0px -${
          parseFloat(getComputedStyle(root).paddingBottom) || 0
        }px 0px`,
      },
    );
    ids.forEach((id) => {
      const el = root.querySelector(`.msg[data-id="${id}"]`);
      if (el) io.observe(el);
    });
    return () => io.disconnect();
  }, [marks, messages, dropMarks]);

  // Scroll handling: stick to bottom unless the user scrolled up; keep position when older messages prepend.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (loadingOlder.current && prevHeight.current) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
      loadingOlder.current = false;
      prevHeight.current = 0;
    } else if (atBottom.current) {
      const grew = messages.length - prevLen.current;
      // one to three new messages slide into view like Telegram; first load and big jumps land instantly
      if (prevLen.current > 0 && grew > 0 && grew <= 3)
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      else el.scrollTop = el.scrollHeight;
    }
    prevLen.current = messages.length;
  }, [messages]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const sep = el.querySelector(".unread-sep") as HTMLElement | null;
    if (sep) {
      const topBar = parseFloat(getComputedStyle(el).paddingTop) || 0;
      el.scrollTop = sep.offsetTop - 80 - topBar;
      atBottom.current = false;
    } else el.scrollTop = el.scrollHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id, messages.length > 0]);

  // A message that arrives while the chat is open lights it up; one lone emoji rains down.
  const newest = messages[messages.length - 1];
  const newestKey = newest && (newest.clientId || String(newest.id));
  const seenKey = useRef<string>();
  const seenAt = useRef(0);
  useEffect(() => {
    if (!newest || newestKey === seenKey.current) return;
    seenKey.current = newestKey;
    // Not older ones that became the last because a newer one was deleted.
    if (newest.createdAt < Math.max(openedAt, seenAt.current)) return;
    seenAt.current = newest.createdAt;
    if (newest.kind === "system") return;
    skyWave(newest.senderId === me.id);
    if (newest.kind === "text" && newest.text) emojiRain(newest.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newestKey]);

  // Opened from a notification: the newest message is shown, also once the fresh ones arrive
  // (the copy on the phone may be from before the app slept).
  useEffect(() => {
    const toLatest = (e: Event) => {
      if ((e as CustomEvent<number>).detail !== chat.id) return;
      atBottom.current = true;
      const go = () => {
        const el = scroller.current;
        if (el) el.scrollTop = el.scrollHeight;
      };
      go();
      requestAnimationFrame(go);
      // the push screen slides in and images settle; land on the bottom after that too
      window.setTimeout(go, 480);
    };
    window.addEventListener("neochat:to-latest", toLatest);
    return () => window.removeEventListener("neochat:to-latest", toLatest);
  }, [chat.id]);

  // Mark as read whenever the newest message is visible.
  useEffect(() => {
    const read = () => {
      if (atBottom.current && document.visibilityState === "visible")
        useApp.getState().markRead(chat.id);
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [chat.id, messages]);

  const lastSeenId = useRef(0);
  useEffect(() => {
    const newest = messages[messages.length - 1];
    if (!newest || newest.id <= lastSeenId.current) return;
    const before = lastSeenId.current;
    lastSeenId.current = newest.id;
    if (!before || atBottom.current || chat.type !== "group" || newest.senderId === me.id) return;
    const re = new RegExp(`@${me.username}(?![a-z0-9_])`, "i");
    const toMe =
      re.test(newest.text) ||
      (!!newest.replyTo && messages.some((x) => x.id === newest.replyTo && x.senderId === me.id));
    if (toMe) setMarks((mk) => ({ ...mk, mentions: [...mk.mentions, newest.id] }));
  }, [messages, chat.type, me.id, me.username]);

  const jumpMark = (kind: "mentions" | "reactions") => {
    const id = marks[kind][0];
    if (!id) return;
    dropMarks([id]);
    jumpTo(id);
  };

  // The day label stuck at the top fades out once scrolling stops, like Telegram's.
  const idle = useRef(0);
  const markScrolling = (el: HTMLDivElement) => {
    el.classList.add("scrolling");
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(() => el.classList.remove("scrolling"), 1200);
    const top = el.getBoundingClientRect().top;
    el.querySelectorAll<HTMLElement>(".day-sep").forEach((d) =>
      d.classList.toggle("stuck", d.getBoundingClientRect().top <= top + 8),
    );
  };

  const onScroll = () => {
    const el = scroller.current!;
    markScrolling(el);
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    atBottom.current = distance < 80;
    setShowDown(distance > 400);
    if (atBottom.current) useApp.getState().markRead(chat.id);
    if (el.scrollTop < 300 && hasMore && !loadingOlder.current && messages.length) {
      loadingOlder.current = true;
      prevHeight.current = el.scrollHeight;
      useApp
        .getState()
        .loadMessages(chat.id, true)
        .catch(() => (loadingOlder.current = false));
    }
  };

  const scrollDown = () => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const jumpTo = useCallback(
    async (id: number) => {
      let el = scroller.current?.querySelector(`[data-id="${id}"]`) as HTMLElement | null;
      // Older than what is loaded: page back through the history until it shows up.
      for (let i = 0; !el && i < 40; i++) {
        const s = useApp.getState();
        if (s.hasMore[chat.id] === false) break;
        try {
          await s.loadMessages(chat.id, true);
        } catch {
          break;
        }
        await new Promise((r) => requestAnimationFrame(r));
        el = scroller.current?.querySelector(`[data-id="${id}"]`) as HTMLElement | null;
      }
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      const b = el.querySelector(".bubble") as HTMLElement | null;
      b?.animate(
        [{ transform: "scale(1)" }, { transform: "scale(1.04)" }, { transform: "scale(1)" }],
        { duration: 400, easing: "ease-out" },
      );
    },
    [chat.id],
  );

  // A search result or the pinned bar asked for a message in this chat.
  const jumpReq = useApp((s) => s.jumpTo);
  const loadedCount = useApp((s) => s.messages[chat.id]?.length ?? 0);
  useEffect(() => {
    if (!jumpReq || jumpReq.chatId !== chat.id || !loadedCount) return;
    useApp.setState({ jumpTo: null });
    const id = jumpReq.messageId;
    window.setTimeout(() => jumpTo(id), 120);
  }, [jumpReq, chat.id, loadedCount, jumpTo]);

  const onMenu = useCallback((m: Message, x: number, y: number) => {
    if (m.failed) {
      useApp.getState().retry(m);
      return;
    }
    if (m.id < 0) return;
    const sel = window.getSelection();
    const inBubble =
      sel && !sel.isCollapsed
        ? (sel.anchorNode?.parentElement?.closest(".msg") as HTMLElement | null)?.dataset.id ===
          String(m.id)
        : false;
    setMenu({
      m,
      x: x || window.innerWidth / 2,
      y: y || window.innerHeight / 2,
      quote: inBubble ? sel!.toString().trim() : "",
    });
  }, []);

  const menuItems = (m: Message, picked = ""): MenuItem[] => {
    const mine = m.senderId === me.id;
    const showReaders =
      mine &&
      m.id > 0 &&
      m.kind !== "system" &&
      ((chat.type === "group" && chat.memberCount <= 50) ||
        (chat.type === "direct" && !chat.saved));
    const admin = chat.role !== "member" && chat.type !== "direct";
    const canForward =
      m.kind !== "call" && m.kind !== "system" && !m.once && !m.media?.expired && !chat.protected;
    const pinned = !!pins?.some((p) => p.id === m.id);
    const canPin = chat.type === "direct" || chat.role !== "member";
    return [
      {
        icon: "reply",
        label: picked ? t("msg.quote") : t("chat.reply"),
        onClick: () => {
          setReplyTo(m);
          setQuote(picked);
        },
        hidden: !canPost,
      },
      {
        icon: "edit",
        label: t("msg.quote"),
        onClick: () => setQuoting(m),
        hidden: !canPost || !isMobile || !m.text || m.kind === "locked" || m.kind === "call",
      },
      {
        icon: "share",
        label: t("msg.replyElsewhere"),
        onClick: () => setElsewhere(m),
        hidden: m.kind === "call" || m.kind === "system" || m.kind === "locked" || !!chat.protected,
      },
      {
        icon: "link",
        label: t("msg.copyLink"),
        onClick: () => {
          navigator.clipboard?.writeText(`${location.origin}/c/${chat.id}/${m.id}`);
          useApp.getState().toast(t("common.copied"));
        },
        hidden: chat.type === "direct",
      },
      {
        icon: "checks",
        label: chat.type === "direct" ? t("msg.readAt") : t("msg.seenBy"),
        onClick: () => setReaders(m),
        hidden: !showReaders,
      },
      {
        icon: "share",
        label: t("fwd.forward"),
        onClick: () => setForwarding([m]),
        hidden: !canForward,
      },
      {
        icon: "pin",
        label: t(pinned ? "pin.unpin" : "pin.pin"),
        onClick: () =>
          (pinned ? del(`/api/messages/${m.id}/pin`) : post(`/api/messages/${m.id}/pin`))
            .then(() => useApp.getState().loadPins(chat.id))
            .catch(() => {}),
        hidden: !canPin || m.kind === "system",
      },
      {
        icon: "checks",
        label: t("fwd.select"),
        onClick: () => setSelected([m.id]),
        hidden: !canForward,
      },
      {
        icon: "copy",
        label: t("chat.copy"),
        onClick: () => navigator.clipboard?.writeText(m.text),
        hidden: !m.text || m.kind === "call" || !!chat.protected,
      },
      {
        icon: "download",
        label: t("chat.download"),
        onClick: () => startDownload(m.media!),
        hidden: !m.media?.id || !!chat.protected,
      },
      {
        icon: "alert",
        label: t("rp.report"),
        onClick: () => setReporting(m),
        hidden: mine || m.id < 0 || m.kind === "system" || !!chat.peer?.official,
      },
      {
        icon: "edit",
        label: t("common.edit"),
        onClick: () => setEditing(m),
        hidden:
          !mine || m.kind === "call" || m.kind === "system" || m.kind === "locked" || !!m.once,
      },
      {
        icon: "bookmark",
        label: t("gif.save"),
        onClick: () => saveGif(m),
        hidden: m.kind !== "gif" || m.id < 0,
      },
      {
        icon: "trash",
        label: t("common.delete"),
        danger: true,
        onClick: () => askDeleteMessage(m.id),
        hidden: !(mine || admin),
      },
    ];
  };

  // Group consecutive messages, insert day separators, the unread marker and sponsored posts in channels.
  // The server already drops local ads when the admin disables them; network ads always come through.
  const channelAds = useMemo(() => adsFor(ads, "channel"), [ads]);
  const items = useMemo(() => {
    const out: React.ReactNode[] = [];
    // Saved Messages filtered by a tag (a reaction I put on them).
    const list = tag
      ? messages.filter((x) => x.reactions?.some((r) => r.emoji === tag && r.users.includes(me.id)))
      : topic !== null && chat.forum
        ? messages.filter((x) => (x.topicId || 0) === topic)
        : messages;
    let skipTo = 0;
    let prev: Message | undefined;
    let sinceAd = 0;
    let adIdx = 0;
    // In a group, one person's consecutive messages share one avatar that stays at the bottom of
    // the screen while the run scrolls by, like Telegram.
    let run: { key: string; sender: Message["sender"]; items: React.ReactNode[] } | null = null;
    const flush = () => {
      if (!run) return;
      const r = run;
      run = null;
      out.push(
        <div key={r.key} className="run">
          <div className="run-av">
            <div className="run-av-stick">
              <Avatar
                id={r.sender.id}
                name={r.sender.displayName}
                media={r.sender.avatar}
                size={30}
              />
            </div>
          </div>
          <div className="run-col">{r.items}</div>
        </div>,
      );
    };
    list.forEach((m, i) => {
      if (i < skipTo) return;
      // Photos and videos sent together are one item (an album grid).
      let span = 1;
      while (
        m.album &&
        i + span < list.length &&
        list[i + span].album === m.album &&
        list[i + span].senderId === m.senderId
      )
        span++;
      skipTo = i + span;
      const album = span > 1 ? list.slice(i, i + span) : undefined;
      const last = list[i + span - 1];
      const next = list[i + span];
      if (!prev || dayLabel(prev.createdAt, lang) !== dayLabel(m.createdAt, lang)) {
        flush();
        out.push(
          <div key={`d${m.id}`} className="day-sep">
            {dayLabel(m.createdAt, lang)}
          </div>,
        );
      }
      if (
        unreadAnchor &&
        m.id > unreadAnchor &&
        (!prev || prev.id <= unreadAnchor) &&
        m.senderId !== me.id
      ) {
        flush();
        out.push(
          <div key="unread" className="unread-sep">
            {t("chat.newMessages")}
          </div>,
        );
      }
      const groupStart =
        !prev ||
        prev.senderId !== m.senderId ||
        prev.kind === "system" ||
        m.createdAt - prev.createdAt > GROUP_GAP;
      const groupEnd =
        !next ||
        next.senderId !== m.senderId ||
        next.kind === "system" ||
        next.createdAt - last.createdAt > GROUP_GAP;
      let tail: Message | undefined;
      if (groupStart) {
        let j = i;
        while (
          j + 1 < list.length &&
          list[j + 1].senderId === m.senderId &&
          list[j + 1].kind !== "system" &&
          list[j + 1].createdAt - list[j].createdAt <= GROUP_GAP
        )
          j++;
        tail = list[j];
      }
      const inRun = chat.type === "group" && m.senderId !== me.id && m.kind !== "system";
      const item = (
        <MessageItem
          key={m.clientId || m.id}
          m={m}
          chat={chat}
          tail={tail}
          first={groupStart}
          last={groupEnd}
          fresh={m.createdAt >= openedAt}
          onMenu={onMenu}
          onOpenMedia={setViewer}
          onJumpTo={jumpTo}
          onReply={canPost ? setReplyTo : undefined}
          noAvatar={inRun}
          album={album}
          selecting={!!selected}
          selected={!!selected?.includes(m.id)}
          onToggleSelect={toggleSelect}
          onComments={chat.type === "channel" && chat.linkedChat ? setCommentsOf : undefined}
        />
      );
      if (inRun) {
        if (groupStart || !run || run.sender.id !== m.senderId) {
          flush();
          run = { key: `run${m.clientId || m.id}`, sender: m.sender, items: [] };
        }
        run!.items.push(item);
        if (groupEnd) flush();
      } else {
        flush();
        out.push(item);
      }
      prev = last;
      if (chat.type === "channel" && channelAds.length && m.id > 0) {
        sinceAd++;
        if (sinceAd >= (config?.adsChannelEvery || 20) && next) {
          sinceAd = 0;
          const ad = channelAds[adIdx++ % channelAds.length];
          out.push(<SponsoredPost key={`ad${m.id}`} ad={ad} />);
        }
      }
    });
    flush();
    return out;
  }, [
    messages,
    lang,
    chat,
    unreadAnchor,
    me.id,
    onMenu,
    jumpTo,
    canPost,
    channelAds,
    config?.adsChannelEvery,
    t,
    tag,
    topic,
  ]);

  const typers = Object.entries(typing || {}).filter(([, v]) => v.until > Date.now());
  let status: string;
  let statusOn = false;
  if (typers.length) {
    const a = typers[0][1].action;
    status = t(
      a === "recording"
        ? "presence.recording"
        : a === "uploading"
          ? "presence.uploading"
          : "presence.typing",
    );
    statusOn = true;
  } else if (chat.type === "direct") {
    status = chat.saved ? "" : presenceText(chat.peer, lang);
    statusOn = !!chat.peer?.online;
  } else {
    status = t(chat.type === "channel" ? "presence.subscribers" : "presence.members", {
      n: num(chat.memberCount, lang),
    });
  }

  const call = (video: boolean) => chat.peer && useCall.getState().start(chat.peer, video);
  const canCall = chat.type === "direct" && !chat.saved && !!config?.callsEnabled;
  // Groups and channels: start a voice chat / video call (owner and admins with the calls
  // right), or join the one that is on.
  const roomCalls = useRoomCallActions(chat);
  const openInfo = () => useApp.setState((s) => ({ infoOpen: !s.infoOpen }));
  const admin = chat.role === "owner" || chat.role === "admin";
  const hasMembers = chat.type === "group" || (chat.type === "channel" && admin);
  const typerNames = typers.map(([uid]) => {
    const id = Number(uid);
    if (chat.peer?.id === id) return chat.peer.displayName;
    for (let k = messages.length - 1; k >= 0; k--)
      if (messages[k].senderId === id) return messages[k].sender.displayName;
    return "";
  });
  // The row stays mounted and folds open and shut; while it fades out it keeps the last name.
  const lastTyping = useRef("");
  if (typers.length)
    lastTyping.current = typerNames[0]
      ? t("conv.isTyping", { name: typerNames[0].split(" ")[0] })
      : status;
  const typingLabel = lastTyping.current;

  return (
    <section
      className={`pane panel conv${wallpaper ? " has-wp" : ""}${chat.protected ? " protected" : ""}`}
      onContextMenuCapture={(e) => {
        // A protected chat offers no "save image" or "copy" from the browser's own menu.
        if (chat.protected && (e.target as HTMLElement).closest("img, video, .text"))
          e.preventDefault();
      }}
      ref={convRef}
      onDragOver={(e) => {
        if (canPost && e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (!canPost) return;
        if (e.dataTransfer.files.length) useStaged.getState().add(chat.id, e.dataTransfer.files);
      }}
    >
      {/* On a phone the bars float over the messages as frosted glass; elsewhere these wrappers
          take no part in the layout (display: contents). */}
      <WallpaperLayer wp={wallpaper} />
      <div className="conv-top" ref={topRef}>
        {searching ? (
          <ChatSearchBar chat={chat} onJump={jumpTo} onClose={() => setSearching(false)} />
        ) : isMobile ? (
          <header
            className={`conv-head m-conv-head${canCall || roomCalls.length ? " has-calls" : ""}`}
          >
            <button className="m-back" onClick={goBack} aria-label={t("common.back")}>
              <Icon name="back" size={21} className="flip-rtl" stroke={1.8} />
            </button>
            <button className="who" onClick={openInfo}>
              <div className="title">
                {title}
                {chatVerified(chat) && <VerifiedBadge size={15} title={t("verified.badge")} />}
              </div>
              {conn !== "ok" ? (
                <div className="status">
                  <ConnectingLabel state={conn} />
                </div>
              ) : (
                status && (
                  <div key={status} className={`status${statusOn ? " on" : ""}`}>
                    {status}
                  </div>
                )
              )}
            </button>
            {canCall && (
              <div className="m-call-btns">
                {config?.videoCallsEnabled && (
                  <button
                    className="m-call"
                    onClick={() => call(true)}
                    aria-label={t("call.video")}
                  >
                    <Icon name="video" size={21} />
                  </button>
                )}
                <button className="m-call" onClick={() => call(false)} aria-label={t("call.voice")}>
                  <Icon name="phone" size={20} />
                </button>
              </div>
            )}
            {!canCall && roomCalls.length > 0 && (
              <div className="m-call-btns">
                {[...roomCalls].reverse().map((a) => (
                  <button key={a.label} className="m-call" onClick={a.run} aria-label={a.label}>
                    <Icon name={a.icon} size={a.icon === "phone" ? 20 : 21} />
                  </button>
                ))}
              </div>
            )}
            <button className="m-head-avatar" onClick={openInfo} aria-label={t("chat.info")}>
              <Avatar
                id={chat.saved ? -1 : (chat.peer?.id ?? chat.id)}
                name={title}
                media={chat.saved ? undefined : (chat.peer?.avatar ?? chat.avatar)}
                size={44}
                online={chat.type === "direct" && !chat.saved && chat.peer?.online}
                icon={chat.saved ? "bookmark" : undefined}
              />
            </button>
          </header>
        ) : (
          <header className="conv-head">
            <button className="who" onClick={openInfo}>
              <span className="title">
                {title}
                {chatVerified(chat) && <VerifiedBadge size={15} title={t("verified.badge")} />}
              </span>
              {chat.type === "direct" && status && (
                <span key={status} className={`status${statusOn ? " on" : ""}`}>
                  {status}
                </span>
              )}
            </button>
            {hasMembers && (
              <div className="tabs" role="tablist">
                <button
                  role="tab"
                  aria-selected={view === "messages"}
                  onClick={() => setView("messages")}
                >
                  {t("conv.messages")}
                </button>
                <button
                  role="tab"
                  aria-selected={view === "members"}
                  onClick={() => setView("members")}
                >
                  {chat.type === "channel" ? t("room.subscribers") : t("conv.participants")}
                </button>
              </div>
            )}
            <button
              className="sq-btn ghost"
              onClick={() => setSearching(true)}
              aria-label={t("search.inChat")}
              title={t("search.inChat")}
            >
              <Icon name="search" size={17} />
            </button>
            {canCall && (
              <div className="head-actions">
                {config?.videoCallsEnabled && (
                  <button
                    className="sq-btn call-btn"
                    onClick={() => call(true)}
                    aria-label={t("call.video")}
                    title={t("call.video")}
                  >
                    <Icon name="video" size={19} />
                  </button>
                )}
                <button
                  className="sq-btn call-btn"
                  onClick={() => call(false)}
                  aria-label={t("call.voice")}
                  title={t("call.voice")}
                >
                  <Icon name="phone" size={18} />
                </button>
              </div>
            )}
            {!canCall && roomCalls.length > 0 && (
              <div className="head-actions">
                {[...roomCalls].reverse().map((a) => (
                  <button
                    key={a.label}
                    className="sq-btn call-btn"
                    onClick={a.run}
                    aria-label={a.label}
                    title={a.label}
                  >
                    <Icon name={a.icon} size={a.icon === "phone" ? 18 : 19} />
                  </button>
                ))}
              </div>
            )}
            {filesHidden && onShowFiles && (
              <button className="sq-btn" onClick={onShowFiles} aria-label={t("conv.showFiles")}>
                <Icon name="folder" size={18} />
              </button>
            )}
          </header>
        )}
        {selected && (
          <div className="select-bar">
            <button className="btn btn-sm btn-ghost" onClick={() => setSelected(null)}>
              {t("common.cancel")}
            </button>
            <b>{t("fwd.selected", { n: selected.length })}</b>
            <button
              className="btn btn-sm btn-primary"
              disabled={!selected.length}
              onClick={() => {
                const list = (useApp.getState().messages[chat.id] || []).filter((m) =>
                  selected.includes(m.id),
                );
                setForwarding(list);
              }}
            >
              <Icon name="share" size={15} />
              {t("fwd.forward")}
            </button>
          </div>
        )}
        {!selected && <GroupCallBanner chat={chat} />}
        {!selected && pins && pins.length > 0 && (
          <button
            className="pinned-bar"
            onClick={() => {
              const p = pins[pinIdx % pins.length];
              useApp.setState({ jumpTo: { chatId: chat.id, messageId: p.id } });
              setPinIdx((i) => (i + 1) % pins.length);
            }}
          >
            <span className="pin-rail">
              {pins.slice(0, 4).map((p, i) => (
                <i key={p.id} className={i === pinIdx % Math.min(4, pins.length) ? "on" : ""} />
              ))}
            </span>
            <span className="grow">
              <b>
                {t("pin.pinned")}
                {pins.length > 1 && ` ${(pinIdx % pins.length) + 1}/${pins.length}`}
              </b>
              <span>
                {(() => {
                  const p = pins[pinIdx % pins.length];
                  return p.kind === "locked"
                    ? t("lock.locked")
                    : p.text || (p.media ? p.media.name || t("chat.file") : "");
                })()}
              </span>
            </span>
            <Icon name="pin" size={16} />
          </button>
        )}
        {chat.forum && chat.type === "group" && (
          <TopicBar chat={chat} topics={topics} value={topic} onChange={setTopic} />
        )}
        <MusicBar />
        {chat.type === "group" && !!chat.ttl && (
          <div className="ttl-pill" role="status">
            <Icon name="clock" size={13} />
            {t("ttl.groupOn", { time: ttlLabel(chat.ttl, lang) })}
          </div>
        )}
        {chat.saved && <SavedTags messages={messages} meId={me.id} value={tag} onChange={setTag} />}
        <ChatTopAd chatId={chat.id} />
      </div>

      {view === "members" && !isMobile && (
        <div className="members-view">
          <Members chat={chat} bare />
        </div>
      )}
      <div
        className="messages"
        ref={scroller}
        onScroll={onScroll}
        hidden={view === "members" && !isMobile}
      >
        <div className="spacer" />
        {hasMore && messages.length > 0 && (
          <div className="sys-msg" style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
            {t("chat.loadingOlder")}
          </div>
        )}
        {messages.length === 0 && (
          <div className="empty" style={{ margin: "auto" }}>
            <div className="empty-icon">
              <Icon name="chat" size={30} />
            </div>
            <h3>{t("chat.empty")}</h3>
            <p>{t("chat.emptyHint")}</p>
          </div>
        )}
        {items}
      </div>

      {showDown && (
        <button
          ref={downExit}
          className="scroll-down glass-float"
          onClick={scrollDown}
          aria-label={t("chat.scrollDown")}
        >
          <Icon name="down" size={20} />
          {chat.unread > 0 && (
            <span className="badge" key={chat.unread}>
              {num(chat.unread, lang)}
            </span>
          )}
        </button>
      )}
      {marks.mentions.length > 0 && (
        <button
          className="scroll-down glass-float jump-mention"
          style={{ ["--stack" as string]: showDown ? 1 : 0 }}
          onClick={() => jumpMark("mentions")}
          aria-label={t("list.mentioned")}
        >
          <span className="at">@</span>
          <span className="badge">{num(marks.mentions.length, lang)}</span>
        </button>
      )}
      {marks.reactions.length > 0 && (
        <button
          className="scroll-down glass-float jump-react"
          style={{
            ["--stack" as string]: (showDown ? 1 : 0) + (marks.mentions.length > 0 ? 1 : 0),
          }}
          onClick={() => jumpMark("reactions")}
          aria-label={t("list.newReactions")}
        >
          <Icon name="heart" size={19} filled />
          <span className="badge">{num(marks.reactions.length, lang)}</span>
        </button>
      )}

      <div className="conv-bottom" ref={bottomRef}>
        {scheduled.length > 0 && (
          <button className="sched-pill" onClick={() => setSchedOpen(true)}>
            <Icon name="clock" size={15} />
            {t("sched.count", { n: scheduled.length })}
          </button>
        )}
        {view === "messages" && (
          <div className={`typing-wrap${typers.length ? " on" : ""}`} aria-live="polite">
            <div className="typing-clip">
              <div className="typing-row" aria-hidden={!typers.length}>
                <span className="typing-dots">
                  <i />
                  <i />
                  <i />
                </span>
                <span>{typingLabel}</span>
              </div>
            </div>
          </div>
        )}

        {view === "members" && !isMobile ? null : canPost ? (
          <Composer
            chat={chat}
            topicId={chat.forum ? topic || 0 : undefined}
            replyTo={replyTo}
            editing={editing}
            onCancel={() => (setReplyTo(null), setEditing(null))}
            quote={quote}
            onSent={() => (atBottom.current = true)}
            onEditLast={() => {
              const m = [...messages]
                .reverse()
                .find(
                  (x) =>
                    x.senderId === me.id &&
                    x.id > 0 &&
                    x.kind !== "call" &&
                    x.kind !== "locked" &&
                    !x.once,
                );
              if (m && m.text) setEditing(m);
            }}
          />
        ) : official ? (
          <div className="readonly-bar">
            <span className="muted">{t("sec.serviceChat")}</span>
          </div>
        ) : chat.role && chat.type === "group" ? (
          <div className="readonly-bar">
            {chat.needCaptcha ? (
              <button className="btn btn-primary" onClick={() => setCaptchaOpen(true)}>
                {t("as.answer")}
              </button>
            ) : needRules ? (
              <button className="btn btn-primary" onClick={() => setRulesOpen(true)}>
                {t("ga.readRules")}
              </button>
            ) : (
              <span className="muted">
                {restricted
                  ? chat.restrictedUntil === -1
                    ? t("ga.cantWrite")
                    : t("ga.cantWriteUntil", {
                        d: `${dayLabel(chat.restrictedUntil!, lang)} ${timeOf(chat.restrictedUntil!, lang)}`,
                      })
                  : topicClosed
                    ? t("topic.closedBar")
                    : t("ga.onlyAdmins")}
              </span>
            )}
          </div>
        ) : chat.role ? (
          <div className="readonly-bar">
            {chat.type === "channel" && chat.dmEnabled && chat.role === "member" && (
              <button
                className="btn btn-sm"
                onClick={() =>
                  post<Chat>(`/api/chats/${chat.id}/dm`)
                    .then((c) => {
                      useApp.getState().upsertChat(c);
                      useApp.getState().openChat(c.id);
                    })
                    .catch(() => {})
                }
              >
                <Icon name="chat" size={16} />
                {t("ga.messageChannel")}
              </button>
            )}
            <button
              className="btn btn-sm"
              onClick={() => useApp.getState().setPrefs(chat.id, { muted: !chat.muted })}
            >
              <Icon name={chat.muted ? "bell" : "bell-off"} size={16} />
              {chat.muted ? t("list.unmute") : t("list.mute")}
            </button>
          </div>
        ) : (
          <div className="readonly-bar">
            <button
              className="btn btn-primary"
              onClick={() =>
                post(`/api/chats/${chat.id}/join`).then(() =>
                  useApp.getState().refreshChat(chat.id),
                )
              }
            >
              {t("chat.join")}
            </button>
          </div>
        )}
      </div>

      {dragging && (
        <div
          className="overlay"
          style={{ position: "absolute", borderRadius: "inherit", pointerEvents: "none" }}
        >
          <div className="empty">
            <div className="empty-icon">
              <Icon name="attach" size={30} />
            </div>
            <h3>{t("chat.attach")}</h3>
          </div>
        </div>
      )}
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu.m, menu.quote)}
          onClose={() => setMenu(null)}
          header={
            menu.m.kind !== "system" && menu.m.id > 0 ? (
              <ReactionBar m={menu.m} onDone={() => setMenu(null)} />
            ) : undefined
          }
        />
      )}
      {readers && <ReadersSheet message={readers} onClose={() => setReaders(null)} />}
      {quoting && (
        <QuoteSheet
          message={quoting}
          onClose={() => setQuoting(null)}
          onQuote={(q) => {
            setReplyTo(quoting);
            setQuote(q);
          }}
        />
      )}
      {elsewhere && (
        <ForwardModal
          messages={[elsewhere]}
          title={t("msg.pickChat")}
          onClose={() => setElsewhere(null)}
          onPick={(id) => {
            useApp.setState({ pendingReply: { chatId: id, message: elsewhere } });
            useApp.getState().openChat(id);
          }}
        />
      )}
      {schedOpen && <ScheduledSheet list={scheduled} onClose={() => setSchedOpen(false)} />}
      {forwarding && (
        <ForwardModal
          messages={forwarding}
          onClose={() => {
            setForwarding(null);
            setSelected(null);
          }}
        />
      )}
      {viewer && <MediaViewer message={viewer} onClose={() => setViewer(null)} />}
      {commentsOf && <CommentsView postMsg={commentsOf} onClose={() => setCommentsOf(null)} />}
      {rulesOpen && <RulesSheet chat={chat} onClose={() => setRulesOpen(false)} />}
      {reporting && (
        <ReportSheet type="message" id={reporting.id} onClose={() => setReporting(null)} />
      )}
      {captchaOpen && <CaptchaSheet chat={chat} onClose={() => setCaptchaOpen(false)} />}
    </section>
  );
}

/** Slim, closable banner under the chat header — appears now and then, like Telegram's sponsored bar. */
function ChatTopAd({ chatId }: { chatId: number }) {
  const t = useT();
  const [ad, setAd] = useState<Ad | null>(null);
  useEffect(() => {
    // Wait a moment after opening the chat so it never competes with the first read.
    const id = setTimeout(() => setAd(nextChatTopAd(useApp.getState().ads)), 2500);
    return () => clearTimeout(id);
  }, [chatId]);
  useEffect(() => {
    if (ad) trackImpression(ad);
  }, [ad]);
  if (!ad) return null;
  const close = () => {
    closeChatTopAd();
    setAd(null);
  };
  return (
    <div className="chat-top-ad" role="complementary">
      <a
        href={adHref(ad)}
        target={adTarget(ad)}
        rel="noopener noreferrer"
        onClick={() => setAd(null)}
      >
        <span className="tag">{ad.badge || t("chat.sponsored")}</span>
        <span className="t">{ad.title}</span>
        {ad.body && <span className="b">{ad.body}</span>}
      </a>
      {ad.link && ad.cta && (
        <a
          className="btn btn-sm btn-primary"
          href={adHref(ad)}
          target={adTarget(ad)}
          rel="noopener noreferrer"
          onClick={() => setAd(null)}
        >
          {ad.cta}
        </a>
      )}
      <button className="icon-btn" onClick={close} aria-label={t("common.close")}>
        <Icon name="x" size={16} />
      </button>
    </div>
  );
}

function SponsoredPost({ ad }: { ad: Ad }) {
  const t = useT();
  useEffect(() => trackImpression(ad), [ad]);
  return (
    <div className="sponsored">
      {ad.image && <img src={mediaUrl(ad.image)} alt="" loading="lazy" />}
      <div className="c">
        <div className="tag">{ad.badge || t("chat.sponsored")}</div>
        <div className="t">{ad.title}</div>
        {ad.body && <div className="b">{ad.body}</div>}
        {ad.link && (
          <a
            className="btn btn-primary"
            href={adHref(ad)}
            target={adTarget(ad)}
            rel="noopener noreferrer"
          >
            {ad.cta || t("explore.open")}
            <Icon name="external" size={16} />
          </a>
        )}
      </div>
    </div>
  );
}
