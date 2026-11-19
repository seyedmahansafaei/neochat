import { useSheet, type SheetAction } from "../components/sheet";
import { useGroupCall } from "../gcall";
import { num } from "../format";
import { useT } from "../i18n";
import { useApp } from "../store";
import type { Chat } from "../types";

export interface RoomCallAction {
  icon: string;
  label: string;
  run: () => void;
}

/**
 * The call buttons of a group's or channel's profile, shaped like a person's (voice, video).
 * When a room is on, everyone gets Join (or Listen for a Space). Starting one is for the owner and
 * the admins given the "calls" right, and always goes through a sheet first, because it notifies
 * every member: a stray tap does nothing.
 */
export function canStartRoomCall(chat: Chat): boolean {
  return chat.role === "owner" || (chat.role === "admin" && !!chat.myRights?.calls);
}

export function useRoomCallActions(chat: Chat): RoomCallAction[] {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const config = useApp((s) => s.config);
  const active = useGroupCall((s) => s.active[chat.id]);
  if (chat.type === "direct" || !config?.groupCallsEnabled) return [];
  if (active)
    return [
      {
        icon: active.mode === "live" ? "live" : active.mode === "call" ? "video" : "phone",
        // a Space: I come in as a listener and raise a hand to talk
        label: active.space ? t("gc.listen") : t("gc.join"),
        run: () => useGroupCall.getState().join({ chatId: chat.id }),
      },
    ];
  if (!canStartRoomCall(chat)) return [];

  const gc = useGroupCall.getState();
  const ask = (title: string, actions: SheetAction[]) =>
    useSheet.getState().ask({
      title,
      message: t(chat.type === "channel" ? "gc.notifySubscribers" : "gc.notifyMembers", {
        n: num(chat.memberCount, lang),
      }),
      actions,
    });
  const video = !!config.videoCallsEnabled;
  const out: RoomCallAction[] = [];

  if (chat.type === "group") {
    out.push({
      icon: "phone",
      label: t("call.voice"),
      run: () =>
        ask(t("gc.askVoice", { name: chat.title }), [
          { label: t("gc.startVoice"), run: () => gc.join({ chatId: chat.id }, "voice") },
          { label: t("gc.startSpace"), run: () => gc.join({ chatId: chat.id }, "voice", true) },
        ]),
    });
    if (video)
      out.push({
        icon: "video",
        label: t("call.video"),
        run: () =>
          ask(t("gc.askVideo", { name: chat.title }), [
            { label: t("gc.startVideo"), run: () => gc.join({ chatId: chat.id }, "call") },
            { label: t("gc.startLive"), run: () => gc.join({ chatId: chat.id }, "live") },
          ]),
      });
  } else {
    out.push({
      icon: video ? "live" : "phone",
      label: video ? t("gc.goLive") : t("gc.voiceChat"),
      run: () =>
        ask(t("gc.askChannel", { name: chat.title }), [
          ...(video
            ? [{ label: t("gc.startLive"), run: () => gc.join({ chatId: chat.id }, "live") }]
            : []),
          { label: t("gc.startVoice"), run: () => gc.join({ chatId: chat.id }, "voice") },
          { label: t("gc.startSpace"), run: () => gc.join({ chatId: chat.id }, "voice", true) },
        ]),
    });
  }
  return out;
}
