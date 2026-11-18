import { useEffect, useState } from "react";
import { ChatToolRows, ContactCard } from "./ChatTools23";
import { useRoomCallActions } from "./RoomCallButton";
import { del, get, patch, post, upload } from "../api";
import { useCall } from "../call";
import { Icon } from "../components/Icon";
import {
  Avatar,
  ColHead,
  Menu,
  Modal,
  Toggle,
  VerifiedBadge,
  type MenuItem,
} from "../components/ui";
import { pickAvatar } from "./AvatarCropper";
import { chatTitle, chatVerified, num, presenceText, ttlLabel } from "../format";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";
import type { Chat, Member, Message, User } from "../types";
import { useMobile } from "./hooks";
import { askRemoveChat } from "./chatActions";
import { confirmAction } from "../components/sheet";
import { MediaViewer } from "./MediaViewer";
import { MemberPicker } from "./NewRoomModal";
import { ProfileHero, ProfileMedia } from "./ProfileView";
import { WallpaperSheet } from "./Wallpaper";
import { ReportSheet } from "./Security";
import { PhotoViewer } from "./PhotoViewer";
import { startSecret } from "../secret";
import {
  CommunityModal,
  GroupSettings,
  LinksModal,
  LogModal,
  MemberSheet,
  RulesSheet,
  StatsModal,
} from "./GroupAdmin";

export function InfoPanel({ chat }: { chat: Chat }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const config = useApp((s) => s.config);
  const isMobile = useMobile();
  const [editing, setEditing] = useState(false);
  const [wallpaper, setWallpaper] = useState(false);
  const [viewer, setViewer] = useState<Message | null>(null);
  const [reporting, setReporting] = useState(false);
  const [photoOpen, setPhotoOpen] = useState(false);
  const heroPhoto = chat.saved ? "" : (chat.peer?.avatar ?? chat.avatar);
  const [tool, setTool] = useState<
    "" | "settings" | "links" | "log" | "stats" | "rules" | "community"
  >("");
  const admin = chat.role === "owner" || chat.role === "admin";
  const rights = chat.myRights || {};
  const isRoom = chat.type !== "direct";
  const title = chatTitle(chat, lang);
  const roomCalls = useRoomCallActions(chat, admin);
  const close = () => useApp.setState({ infoOpen: false });

  const inviteLink = chat.inviteCode ? `${location.origin}/join/${chat.inviteCode}` : "";
  const publicLink = chat.handle ? `${location.origin}/@${chat.handle}` : "";

  const copy = (s: string) => {
    navigator.clipboard?.writeText(s);
    useApp.getState().toast(t("common.copied"));
  };

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    }
  };

  const leave = () => askRemoveChat(chat, close);
  const peer = chat.type === "direct" && !chat.saved ? chat.peer : undefined;
  const toggleBlock = () => {
    if (!peer) return;
    const run = () =>
      (peer.blocked ? del(`/api/users/${peer.id}/block`) : post(`/api/users/${peer.id}/block`))
        .then(() => {
          useApp.getState().applyUser({ ...peer, blocked: !peer.blocked });
          useApp.getState().toast(t(peer.blocked ? "block.undone" : "block.done"));
        })
        .catch((e) => useApp.getState().toast(errorText(lang, e), "error"));
    if (peer.blocked) run();
    else
      confirmAction({
        title: t("block.ask", { name: peer.displayName }),
        label: t("block.block"),
        run,
      });
  };
  const searchHere = () => {
    close();
    window.setTimeout(
      () => window.dispatchEvent(new CustomEvent("neochat:search-chat", { detail: chat.id })),
      300,
    );
  };
  const remove = () => askRemoveChat(chat, close);

  return (
    <aside className="pane panel info-pane">
      {!isMobile && (
        <ColHead
          title={t("shared.details")}
          onBack={close}
          backLabel={t("common.back")}
          trailing={
            isRoom &&
            admin && (
              <button
                className="sq-btn ghost"
                onClick={() => setEditing(true)}
                aria-label={t("room.editInfo")}
              >
                <Icon name="edit" size={16} />
              </button>
            )
          }
        />
      )}
      {isMobile ? (
        <ProfileHero
          chat={chat}
          title={title}
          status={
            chat.type === "direct"
              ? chat.saved
                ? ""
                : presenceText(chat.peer, lang)
              : t(chat.type === "channel" ? "presence.subscribers" : "presence.members", {
                  n: num(chat.memberCount, lang),
                })
          }
          online={chat.type === "direct" && !chat.saved && chat.peer?.online}
          onBack={close}
          onEdit={isRoom && admin ? () => setEditing(true) : undefined}
          more={[
            { icon: "search", label: t("search.inChat"), onClick: searchHere },
            {
              icon: chat.pinned ? "pin" : "pin",
              label: chat.pinned ? t("list.unpin") : t("list.pin"),
              onClick: () => useApp.getState().setPrefs(chat.id, { pinned: !chat.pinned }),
            },
            {
              icon: "archive",
              label: chat.archived ? t("list.unarchive") : t("list.archive"),
              onClick: () => useApp.getState().setPrefs(chat.id, { archived: !chat.archived }),
            },
            {
              icon: isRoom ? "logout" : "trash",
              label: isRoom ? t("room.leave") : t("list.deleteChat"),
              danger: true,
              onClick: isRoom ? leave : remove,
            },
          ]}
        />
      ) : (
        <>
          <div
            className="info-top"
            style={{ display: "flex", justifyContent: "space-between", padding: "10px 10px 0" }}
          >
            <button className="icon-btn" onClick={close} aria-label={t("common.close")}>
              <Icon
                name={isMobile ? "back" : "x"}
                size={20}
                className={isMobile ? "flip-rtl" : ""}
              />
            </button>
            {isRoom && admin && (
              <button
                className="icon-btn"
                onClick={() => setEditing(true)}
                aria-label={t("room.editInfo")}
              >
                <Icon name="edit" size={19} />
              </button>
            )}
          </div>
          <div className="info-hero">
            <button
              className="hero-photo"
              disabled={!heroPhoto}
              onClick={() => setPhotoOpen(true)}
              aria-label={t("profile.photo")}
            >
              <Avatar
                id={chat.saved ? -1 : (chat.peer?.id ?? chat.id)}
                name={title}
                media={heroPhoto || undefined}
                size={148}
                icon={chat.saved ? "bookmark" : undefined}
              />
            </button>
            <h3>
              {title}
              {chatVerified(chat) && <VerifiedBadge size={18} title={t("verified.badge")} />}
            </h3>
            <div className="s">
              {chat.type === "direct"
                ? chat.saved
                  ? ""
                  : presenceText(chat.peer, lang)
                : t(chat.type === "channel" ? "presence.subscribers" : "presence.members", {
                    n: num(chat.memberCount, lang),
                  })}
            </div>
          </div>
          <div className="info-actions">
            {chat.type === "direct" && !chat.saved && config?.callsEnabled && (
              <>
                <button onClick={() => chat.peer && useCall.getState().start(chat.peer, false)}>
                  <Icon name="phone" size={20} />
                  {t("call.voice")}
                </button>
                {config.videoCallsEnabled && (
                  <button onClick={() => chat.peer && useCall.getState().start(chat.peer, true)}>
                    <Icon name="video" size={20} />
                    {t("call.video")}
                  </button>
                )}
              </>
            )}
            {roomCalls.map((a) => (
              <button key={a.label} onClick={a.run}>
                <Icon name={a.icon} size={20} />
                {a.label}
              </button>
            ))}
            <button onClick={() => useApp.getState().setPrefs(chat.id, { muted: !chat.muted })}>
              <Icon name={chat.muted ? "bell" : "bell-off"} size={20} />
              {chat.muted ? t("list.unmute") : t("list.mute")}
            </button>
            {isRoom && (
              <button onClick={leave}>
                <Icon name="logout" size={20} />
                {t("room.leave")}
              </button>
            )}
          </div>
        </>
      )}
      <div className="info-body">
        {chat.type === "direct" && !chat.saved && chat.peer && !chat.peer.isBot && (
          <ContactCard user={chat.peer} />
        )}
        {!chat.saved && <ChatToolRows chat={chat} />}
        {!chat.saved && (chat.type === "direct" || chat.role !== "member") && (
          <div className="card-group">
            <div className="item">
              <span className="item-icon" style={{ background: "#5e5ce6" }}>
                <Icon name="clock" size={17} />
              </span>
              <div className="grow">{t("ttl.title")}</div>
              <select
                className="select"
                value={chat.ttl || 0}
                onChange={async (e) => {
                  const seconds = Number(e.target.value);
                  try {
                    await patch(`/api/chats/${chat.id}/ttl`, { seconds });
                    useApp.getState().upsertChat({ ...chat, ttl: seconds });
                  } catch (err) {
                    useApp.getState().toast(errorText(lang, err), "error");
                  }
                }}
              >
                {[0, 30, 60, 3600, 86400, 604800].map((v) => (
                  <option key={v} value={v}>
                    {v ? ttlLabel(v, lang) : t("ttl.off")}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
        {!chat.saved && !chat.peer?.official && (chat.type === "direct" || chat.myRights?.info) && (
          <div className="card-group">
            <div className="item">
              <span className="item-icon" style={{ background: "#ff3b30" }}>
                <Icon name="shield" size={17} />
              </span>
              <div className="grow">{t("sec.protect")}</div>
              <Toggle
                checked={!!chat.protected}
                label={t("sec.protect")}
                onChange={(on) =>
                  act(() =>
                    patch(`/api/chats/${chat.id}/protect`, { on }).then(() => {
                      useApp.getState().upsertChat({ ...chat, protected: on });
                      if (on) useApp.getState().toast(t("sec.protectHint"));
                    }),
                  )
                }
              />
            </div>
            {peer && window.crypto?.subtle && (
              <button className="item" onClick={() => startSecret(peer)}>
                <span className="item-icon" style={{ background: "#34c759" }}>
                  <Icon name="lock" size={17} />
                </span>
                <div className="grow">{t("sc.start")}</div>
              </button>
            )}
          </div>
        )}
        <div className="card-group">
          <button className="item" onClick={() => setWallpaper(true)}>
            <span className="item-icon">
              <Icon name="palette" size={17} />
            </span>
            <div className="grow">{t("wp.title")}</div>
            <span className="item-value">{chat.wallpaper ? t("wp.custom") : t("wp.default")}</span>
          </button>
        </div>
        {(chat.peer?.bio || chat.description || chat.peer?.username || publicLink || inviteLink) &&
          !chat.saved && (
            <div className="card-group">
              {chat.type === "direct" && chat.peer && (
                <button className="item" onClick={() => copy("@" + chat.peer!.username)}>
                  <div className="grow">
                    <div className="ltr" style={{ textAlign: "start" }}>
                      @{chat.peer.username}
                    </div>
                    <div className="muted">{t("auth.username")}</div>
                  </div>
                  <Icon name="copy" size={16} />
                </button>
              )}
              {(chat.peer?.bio || chat.description) && (
                <div className="item">
                  <div className="grow">
                    <div style={{ whiteSpace: "pre-wrap" }}>
                      {chat.peer?.bio || chat.description}
                    </div>
                    <div className="muted">
                      {chat.type === "direct" ? t("settings.bio") : t("room.description")}
                    </div>
                  </div>
                </div>
              )}
              {publicLink && (
                <button className="item" onClick={() => copy(publicLink)}>
                  <Icon name="link" size={18} />
                  <div className="grow">
                    <div
                      className="ltr"
                      style={{ textAlign: "start", overflow: "hidden", textOverflow: "ellipsis" }}
                    >
                      @{chat.handle}
                    </div>
                    <div className="muted">{t("room.handle")}</div>
                  </div>
                  <Icon name="copy" size={16} />
                </button>
              )}
              {inviteLink && (
                <div className="item">
                  <Icon name="lock" size={18} />
                  <button
                    className="grow"
                    style={{ textAlign: "start", minWidth: 0 }}
                    onClick={() => copy(inviteLink)}
                  >
                    <div
                      className="ltr"
                      style={{
                        textAlign: "start",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontSize: 13,
                      }}
                    >
                      {inviteLink}
                    </div>
                    <div className="muted">{t("room.inviteLink")}</div>
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      act(() =>
                        patch<Chat>(`/api/chats/${chat.id}`, { resetInvite: true }).then((c) =>
                          useApp.getState().upsertChat(c),
                        ),
                      )
                    }
                  >
                    {t("room.resetLink")}
                  </button>
                </div>
              )}
            </div>
          )}

        {isRoom && !chat.dmOf && (chat.rules || chat.community || admin) && (
          <div className="card-group">
            {chat.rules && (
              <button className="item" onClick={() => setTool("rules")}>
                <span className="item-icon" style={{ background: "#ff9f0a" }}>
                  <Icon name="doc" size={17} />
                </span>
                <div className="grow">{t("ga.rules")}</div>
              </button>
            )}
            {!!chat.community && (
              <button className="item" onClick={() => setTool("community")}>
                <span className="item-icon" style={{ background: "#30b0c7" }}>
                  <Icon name="users" size={17} />
                </span>
                <div className="grow">{t("ga.community")}</div>
              </button>
            )}
            {admin && (rights.info || chat.role === "owner") && (
              <button className="item" onClick={() => setTool("settings")}>
                <span className="item-icon" style={{ background: "#8e8e93" }}>
                  <Icon name="sliders" size={17} />
                </span>
                <div className="grow">{t("ga.settings")}</div>
              </button>
            )}
            {admin && rights.invite && (
              <button className="item" onClick={() => setTool("links")}>
                <span className="item-icon" style={{ background: "#0a84ff" }}>
                  <Icon name="link" size={17} />
                </span>
                <div className="grow">{t("ga.links")}</div>
                {!!chat.requests && <span className="badge">{num(chat.requests, lang)}</span>}
              </button>
            )}
            {admin && (
              <button className="item" onClick={() => setTool("log")}>
                <span className="item-icon" style={{ background: "#5e5ce6" }}>
                  <Icon name="clock" size={17} />
                </span>
                <div className="grow">{t("ga.log")}</div>
              </button>
            )}
            {admin && (
              <button className="item" onClick={() => setTool("stats")}>
                <span className="item-icon" style={{ background: "#34c759" }}>
                  <Icon name="gauge" size={17} />
                </span>
                <div className="grow">{t("ga.stats")}</div>
              </button>
            )}
          </div>
        )}

        {!chat.saved && <ProfileMedia chat={chat} />}

        <Members chat={chat} />

        <div className="card-group">
          {peer && (
            <button className="item" style={{ color: "var(--danger)" }} onClick={toggleBlock}>
              <Icon name="shield" size={18} />
              {peer.blocked ? t("block.unblock") : t("block.block")}
            </button>
          )}
          {chat.type === "direct" && (
            <button className="item" style={{ color: "var(--danger)" }} onClick={remove}>
              <Icon name="trash" size={18} />
              {t("list.deleteChat")}
            </button>
          )}
          {!chat.saved && !chat.peer?.official && chat.role !== "owner" && (
            <button
              className="item"
              style={{ color: "var(--danger)" }}
              onClick={() => setReporting(true)}
            >
              <Icon name="alert" size={18} />
              {t("rp.report")}
            </button>
          )}
          {isRoom && chat.role === "owner" && (
            <button className="item" style={{ color: "var(--danger)" }} onClick={remove}>
              <Icon name="trash" size={18} />
              {t("room.delete")}
            </button>
          )}
          {isRoom && (
            <button className="item" style={{ color: "var(--danger)" }} onClick={leave}>
              <Icon name="logout" size={18} />
              {t("room.leave")}
            </button>
          )}
        </div>
      </div>

      {editing && <EditRoomModal chat={chat} onClose={() => setEditing(false)} />}
      {wallpaper && <WallpaperSheet chat={chat} onClose={() => setWallpaper(false)} />}
      {photoOpen && heroPhoto && (
        <PhotoViewer media={heroPhoto} title={title} onClose={() => setPhotoOpen(false)} />
      )}
      {reporting && (
        <ReportSheet
          type={peer ? "user" : "chat"}
          id={peer ? peer.id : chat.id}
          onClose={() => setReporting(false)}
        />
      )}
      {tool === "settings" && <GroupSettings chat={chat} onClose={() => setTool("")} />}
      {tool === "links" && <LinksModal chat={chat} onClose={() => setTool("")} />}
      {tool === "log" && <LogModal chat={chat} onClose={() => setTool("")} />}
      {tool === "stats" && <StatsModal chat={chat} onClose={() => setTool("")} />}
      {tool === "rules" && <RulesSheet chat={chat} onClose={() => setTool("")} />}
      {tool === "community" && !!chat.community && (
        <CommunityModal id={chat.community} onClose={() => setTool("")} />
      )}
      {viewer && <MediaViewer message={viewer} onClose={() => setViewer(null)} />}
    </aside>
  );
}

/** Members of a group (or a channel, for its admins) with role chips and the admin actions menu. */
export function Members({ chat, bare }: { chat: Chat; bare?: boolean }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [memberMenu, setMemberMenu] = useState<{ m: Member; x: number; y: number } | null>(null);
  const [sheet, setSheet] = useState<Member | null>(null);
  const meId = useApp((s) => s.me?.id);
  const [adding, setAdding] = useState(false);
  const admin = chat.role === "owner" || chat.role === "admin";
  const visible = chat.type === "group" || (chat.type === "channel" && admin);

  const loadMembers = () => {
    if (visible)
      get<Member[]>(`/api/chats/${chat.id}/members`)
        .then(setMembers)
        .catch(() => setMembers(null));
  };
  useEffect(loadMembers, [chat.id, chat.memberCount, admin]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    }
  };

  const memberItems = (m: Member): MenuItem[] => [
    {
      icon: "chat",
      label: t("explore.message"),
      onClick: () => useApp.getState().openDirect(m.user.id),
    },
    {
      icon: "shield",
      label: m.role === "admin" ? t("room.removeAdmin") : t("room.makeAdmin"),
      onClick: () =>
        act(() =>
          patch(`/api/chats/${chat.id}/members/${m.user.id}`, {
            role: m.role === "admin" ? "member" : "admin",
          }).then(loadMembers),
        ),
      hidden: chat.role !== "owner" || m.role === "owner",
    },
    {
      icon: "trash",
      label: t("room.remove"),
      danger: true,
      onClick: () => act(() => del(`/api/chats/${chat.id}/members/${m.user.id}`).then(loadMembers)),
      hidden: !admin || m.role === "owner" || (m.role === "admin" && chat.role !== "owner"),
    },
  ];

  if (!members) return null;
  return (
    <>
      {!bare && (
        <div className="section-label" style={{ display: "flex", alignItems: "center" }}>
          <span style={{ flex: 1 }}>
            {chat.type === "channel" ? t("room.subscribers") : t("room.members")} ·{" "}
            {num(members.length, lang)}
          </span>
        </div>
      )}
      <div
        className={bare ? "member-list" : "card-group"}
        style={bare ? undefined : { padding: 4 }}
      >
        {(chat.type === "group" || admin) && (
          <button className="row add-row" onClick={() => setAdding(true)}>
            <span className="add-ic">
              <Icon name="user-plus" size={19} />
            </span>
            <span className="title">{t("room.addMember")}</span>
          </button>
        )}
        {members.map((m) => (
          <button
            key={m.user.id}
            className="row"
            onClick={(e) => {
              if (m.user.id === meId) return;
              // Admins get the full sheet (rights, tag, restriction); others a short menu.
              if (admin) setSheet(m);
              else setMemberMenu({ m, x: e.clientX, y: e.clientY });
            }}
          >
            <Avatar
              id={m.user.id}
              name={m.user.displayName}
              media={m.user.avatar}
              size={40}
              online={m.user.online}
            />
            <div className="grow">
              <div className="title">
                {m.user.displayName}
                {m.user.verified && <VerifiedBadge size={14} title={t("verified.badge")} />}
              </div>
              <div className="sub">
                {m.restrictedUntil && (m.restrictedUntil === -1 || m.restrictedUntil > Date.now())
                  ? t("ga.restricted")
                  : presenceText(m.user, lang)}
              </div>
            </div>
            {(m.title || m.role !== "member") && (
              <span className={`chip${m.role !== "member" ? " accent" : ""}`}>
                {m.title || (m.role === "owner" ? t("room.owner") : t("room.admin"))}
              </span>
            )}
          </button>
        ))}
      </div>
      {memberMenu && (
        <Menu
          x={memberMenu.x}
          y={memberMenu.y}
          items={memberItems(memberMenu.m)}
          onClose={() => setMemberMenu(null)}
        />
      )}
      {sheet && (
        <MemberSheet
          chat={chat}
          member={sheet}
          onClose={() => setSheet(null)}
          onChanged={loadMembers}
        />
      )}
      {adding && <AddMembersModal chat={chat} onClose={() => (setAdding(false), loadMembers())} />}
    </>
  );
}

function AddMembersModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [sel, setSel] = useState<User[]>([]);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    for (const u of sel) {
      try {
        await post(`/api/chats/${chat.id}/members`, { userId: u.id });
      } catch (e) {
        useApp.getState().toast(`${u.displayName}: ${errorText(lang, e)}`, "error");
      }
    }
    setBusy(false);
    onClose();
  };
  return (
    <Modal
      title={t("room.addMembers")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" disabled={!sel.length || busy} onClick={submit}>
          {t("room.addMembers")}
        </button>
      }
    >
      <MemberPicker selected={sel} onChange={setSel} />
    </Modal>
  );
}

function EditRoomModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [title, setTitle] = useState(chat.title);
  const [description, setDescription] = useState(chat.description);
  const [handle, setHandle] = useState(chat.handle);
  const [avatar, setAvatar] = useState(chat.avatar);
  const [error, setError] = useState("");
  const save = async () => {
    try {
      const c = await patch<Chat>(`/api/chats/${chat.id}`, { title, description, handle, avatar });
      useApp.getState().upsertChat(c);
      onClose();
    } catch (e) {
      setError(errorText(lang, e));
    }
  };
  const photo = async () => {
    const f = await pickAvatar();
    if (f) setAvatar((await upload(f, { kind: "avatar" })).id);
  };
  return (
    <Modal
      title={t("room.editInfo")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={save}>
          {t("common.save")}
        </button>
      }
    >
      {error && <div className="form-error">{error}</div>}
      <div style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}>
        <button onClick={photo} style={{ position: "relative" }}>
          <Avatar id={chat.id} name={title} media={avatar} size={88} />
          <span
            className="icon-btn accent"
            style={{ position: "absolute", bottom: 0, insetInlineEnd: 0, width: 30, height: 30 }}
          >
            <Icon name="camera" size={16} />
          </span>
        </button>
      </div>
      <div className="field">
        <label>{t("room.name")}</label>
        <input
          className="input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={80}
        />
      </div>
      <div className="field">
        <label>{t("room.description")}</label>
        <textarea
          className="textarea"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={500}
        />
      </div>
      <div className="field">
        <label>
          {t("room.handle")} ({t("common.optional")})
        </label>
        <div className="input-prefix">
          <span>@</span>
          <input
            className="input ltr"
            dir="ltr"
            value={handle}
            onChange={(e) => setHandle(e.target.value.replace(/[^a-zA-Z0-9_]/g, ""))}
            maxLength={32}
          />
        </div>
        <span className="hint">{handle ? t("room.publicHint") : t("room.privateHint")}</span>
      </div>
    </Modal>
  );
}
