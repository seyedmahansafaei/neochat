import { useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { Avatar, Modal, Toggle } from "../components/ui";
import { num } from "../format";
import { useGroupCall } from "../gcall";
import { useT } from "../i18n";
import { useApp } from "../store";
import type { User } from "../types";
import { MemberPicker } from "./NewRoomModal";

/**
 * Meetings: video conferences that belong to no chat. The host starts one from the Calls tab,
 * the people chosen are rung, and its link lets anyone on this server join (or knock first, with
 * the waiting room on).
 */

/** Removes the ringing notification of a meeting invitation once it is answered. */
function clearInviteNotice(id: string) {
  navigator.serviceWorker?.ready
    .then((reg) => reg.getNotifications({ tag: `meet-${id}` }))
    .then((list) => list.forEach((n) => n.close()))
    .catch(() => {});
}

export function NewMeetingModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const me = useApp((s) => s.me);
  const [title, setTitle] = useState("");
  const [people, setPeople] = useState<User[]>([]);
  const [lobby, setLobby] = useState(false);
  const start = () => {
    useGroupCall.getState().startMeeting(
      title.trim() || t("meet.defaultTitle").replace("{name}", me?.displayName || ""),
      people.map((u) => u.id),
      lobby,
    );
    onClose();
  };
  return (
    <Modal
      title={t("meet.new")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary btn-block" onClick={start}>
          <Icon name="video" size={18} />
          {people.length
            ? t("meet.startRing").replace("{n}", num(people.length, useApp.getState().lang))
            : t("meet.start")}
        </button>
      }
    >
      <div className="field">
        <label htmlFor="meet-title">{t("meet.title")}</label>
        <input
          id="meet-title"
          className="input"
          value={title}
          maxLength={80}
          placeholder={t("meet.defaultTitle").replace("{name}", me?.displayName || "")}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div className="meet-option">
        <span className="grow">
          <b>{t("meet.lobby")}</b>
          <small>{t("meet.lobbyHint")}</small>
        </span>
        <Toggle checked={lobby} onChange={setLobby} label={t("meet.lobby")} />
      </div>
      <p className="meet-hint">{t("meet.inviteHint")}</p>
      <MemberPicker selected={people} onChange={setPeople} />
    </Modal>
  );
}

/** The host rings more people into the meeting on now. */
export function InvitePeopleModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [people, setPeople] = useState<User[]>([]);
  const participants = useGroupCall((s) => s.info?.participants);
  const pick = (list: User[]) =>
    setPeople(list.filter((u) => !participants?.some((p) => p.id === u.id)));
  return (
    <Modal
      title={t("meet.invite")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          disabled={!people.length}
          onClick={() => {
            useGroupCall.getState().inviteMore(people.map((u) => u.id));
            useApp
              .getState()
              .toast(t("meet.rung").replace("{n}", num(people.length, useApp.getState().lang)));
            onClose();
          }}
        >
          {t("meet.ring")}
        </button>
      }
    >
      <MemberPicker selected={people} onChange={pick} />
    </Modal>
  );
}

/** Someone rings me into their meeting: join or decline, like an incoming call. */
export function MeetingInvite() {
  const t = useT();
  const inv = useGroupCall((s) => s.invite);
  if (!inv) return null;
  const answer = (join: boolean) => {
    clearInviteNotice(inv.id);
    useGroupCall.getState().answerInvite(join);
  };
  return createPortal(
    <div className="meet-invite" role="alertdialog" aria-label={inv.title}>
      <Avatar id={inv.from.id} name={inv.from.name} media={inv.from.avatar} size={46} />
      <span className="grow">
        <b>{inv.title}</b>
        <small>{t("meet.invitedBy").replace("{name}", inv.from.name)}</small>
      </span>
      <button
        className="meet-round decline"
        onClick={() => answer(false)}
        aria-label={t("call.decline")}
      >
        <Icon name="phone-down" size={22} />
      </button>
      <button className="meet-round accept" onClick={() => answer(true)} aria-label={t("gc.join")}>
        <Icon name="video" size={22} />
      </button>
    </div>,
    document.body,
  );
}

/** Top of the Calls tab: start a meeting, and the meetings I was invited to that are on now. */
export function MeetingsSection({ big }: { big?: boolean }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meetings = useGroupCall((s) => s.meetings);
  const current = useGroupCall((s) => s.info?.id);
  const [creating, setCreating] = useState(false);
  const list = Object.values(meetings).sort((a, b) => b.startedAt - a.startedAt);
  return (
    <div className="cells meet-cells">
      <div
        className="chat-cell meet-new"
        role="button"
        tabIndex={0}
        onClick={() => setCreating(true)}
        onKeyDown={(e) => e.key === "Enter" && setCreating(true)}
      >
        <span className="meet-icon">
          <Icon name="video" size={big ? 24 : 21} />
        </span>
        <span className="cell-body">
          <span className="line1">
            <span className="title">{t("meet.new")}</span>
          </span>
          <span className="line2">
            <span className="sub one">{t("meet.newHint")}</span>
          </span>
        </span>
      </div>
      {list.map((m) => (
        <div key={m.id} className="chat-cell meet-live">
          <span className="meet-icon live">
            <Icon name="video" size={big ? 24 : 21} />
          </span>
          <span className="cell-body">
            <span className="line1">
              <span className="title">{m.title}</span>
            </span>
            <span className="line2">
              <span className="sub one">{t("gc.count").replace("{n}", num(m.count, lang))}</span>
            </span>
          </span>
          {m.id !== current && m.link && (
            <button
              className="btn btn-sm btn-primary"
              onClick={() => useGroupCall.getState().join({ link: m.link })}
            >
              {t("gc.join")}
            </button>
          )}
        </div>
      ))}
      {/* At the root: the list column is a transformed layer that would clip the sheet. */}
      {creating &&
        createPortal(<NewMeetingModal onClose={() => setCreating(false)} />, document.body)}
    </div>
  );
}
