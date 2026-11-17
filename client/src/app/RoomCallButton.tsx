import { useState } from "react";
import { Icon } from "../components/Icon";
import { Menu, type MenuItem } from "../components/ui";
import { useGroupCall } from "../gcall";
import { useT } from "../i18n";
import { useApp } from "../store";
import type { Chat } from "../types";

/** In a group's or channel's info: join the room that is on, or (admins) start one. */
export function RoomCallButton({ chat, admin }: { chat: Chat; admin: boolean }) {
  const t = useT();
  const config = useApp((s) => s.config);
  const active = useGroupCall((s) => s.active[chat.id]);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  if (!config?.groupCallsEnabled) return null;
  if (active)
    return (
      <button onClick={() => useGroupCall.getState().join({ chatId: chat.id })}>
        {/* a Space: I come in as a listener and raise a hand to talk */}
        <Icon
          name={active.mode === "live" ? "live" : active.mode === "call" ? "video" : "megaphone"}
          size={20}
        />
        {active.space ? t("gc.listen") : t("gc.join")}
      </button>
    );
  if (!admin) return null;
  const start = (mode: "call" | "voice" | "live") =>
    useGroupCall.getState().join({ chatId: chat.id }, mode);
  const items: MenuItem[] = [
    { icon: "megaphone", label: t("gc.startVoice"), onClick: () => start("voice") },
    {
      icon: "hand",
      label: t("gc.startSpace"),
      onClick: () => useGroupCall.getState().join({ chatId: chat.id }, "voice", true),
    },
    {
      icon: "video",
      label: t("gc.startVideo"),
      onClick: () => start("call"),
      hidden: chat.type === "channel" || !config.videoCallsEnabled,
    },
    {
      icon: "live",
      label: t("gc.startLive"),
      onClick: () => start("live"),
      hidden: !config.videoCallsEnabled,
    },
  ];
  return (
    <>
      <button onClick={(e) => setMenu({ x: e.clientX, y: e.clientY })}>
        <Icon name={chat.type === "channel" ? "live" : "megaphone"} size={20} />
        {chat.type === "channel" ? t("gc.goLive") : t("gc.voiceChat")}
      </button>
      {menu && <Menu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />}
    </>
  );
}
