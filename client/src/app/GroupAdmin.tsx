import { useEffect, useMemo, useState } from "react";
import { del, get, patch, post } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal, Toggle } from "../components/ui";
import { chatTitle, dayLabel, num, timeOf } from "../format";
import { errorText, useT, type TKey } from "../i18n";
import { sortedChats, useApp } from "../store";
import type { AntiSpam, Chat, Member, PermName, Perms, RightName, Rights, User } from "../types";
import { AntiSpamFields } from "./Security";

// Telegram-style tools for groups and channels: what an admin may do, a member's tag and
// restriction, what members may send, slow mode, rules and welcome, invite links and requests,
// recent admin actions, statistics, handing over ownership, and communities.

const RIGHTS: RightName[] = [
  "delete",
  "ban",
  "pin",
  "invite",
  "info",
  "calls",
  "topics",
  "promote",
];
const PERMS: PermName[] = ["send", "media", "voice", "links", "polls", "invite", "pin", "topics"];

function useAct() {
  const lang = useApp((s) => s.lang);
  return async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      if (done) useApp.getState().toast(done);
      return true;
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
      return false;
    }
  };
}

/** One member, as an admin sees them: message, admin rights, tag, restriction, removal, owner. */
export function MemberSheet({
  chat,
  member,
  onClose,
  onChanged,
}: {
  chat: Chat;
  member: Member;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const act = useAct();
  const my = chat.myRights || {};
  const owner = chat.role === "owner";
  const isAdmin = member.role === "admin";
  const target = member.role === "owner";
  // A new admin starts from the usual rights (all but promote), cut down to what I may give.
  const [rights, setRights] = useState<Rights>(
    () =>
      member.rights ||
      Object.fromEntries(RIGHTS.map((r) => [r, r !== "promote" && (owner || !!my[r])])),
  );
  // Only the owner changes someone who is already an admin.
  const mayEdit = !!my.promote && !target && (owner || !isAdmin);
  const [title, setTitle] = useState(member.title || "");
  const [transfer, setTransfer] = useState(false);
  const [password, setPassword] = useState("");
  const restricted =
    !!member.restrictedUntil &&
    (member.restrictedUntil === -1 || member.restrictedUntil > Date.now());
  const base = `/api/chats/${chat.id}/members/${member.user.id}`;
  const done = () => {
    onChanged();
    onClose();
  };
  return (
    <Modal title={member.user.displayName} onClose={onClose}>
      <div className="ga-head">
        <Avatar
          id={member.user.id}
          name={member.user.displayName}
          media={member.user.avatar}
          size={52}
        />
        <div className="grow">
          <b>{member.user.displayName}</b>
          <span className="ltr">@{member.user.username}</span>
        </div>
      </div>
      <div className="card-group">
        <button
          className="item"
          onClick={() => (onClose(), useApp.getState().openDirect(member.user.id))}
        >
          <Icon name="chat" size={18} />
          <div className="grow">{t("explore.message")}</div>
        </button>
      </div>

      {my.info && !target && (
        <>
          <div className="section-label">{t("ga.tag")}</div>
          <div className="ga-row">
            <input
              className="input"
              value={title}
              maxLength={24}
              placeholder={t("ga.tagHint")}
              onChange={(e) => setTitle(e.target.value)}
            />
            <button
              className="btn btn-sm"
              onClick={() => act(() => patch(base, { title }), t("common.saved")).then(onChanged)}
            >
              {t("common.save")}
            </button>
          </div>
        </>
      )}

      {mayEdit && (
        <>
          <div className="section-label">{t("ga.rights")}</div>
          <div className="card-group">
            {RIGHTS.filter((r) => owner || my[r]).map((r) => (
              <div className="item" key={r}>
                <div className="grow">{t(`ga.r.${r}` as TKey)}</div>
                <Toggle
                  checked={!!rights[r]}
                  onChange={(v) => setRights({ ...rights, [r]: v })}
                  label={t(`ga.r.${r}` as TKey)}
                />
              </div>
            ))}
            <div className="item ga-actions">
              {isAdmin && (
                <button
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    act(() => patch(base, { role: "admin", rights }), t("common.saved")).then(done)
                  }
                >
                  {t("ga.saveRights")}
                </button>
              )}
              <button
                className="btn btn-sm"
                onClick={() =>
                  act(() =>
                    patch(base, isAdmin ? { role: "member" } : { role: "admin", rights }),
                  ).then(done)
                }
              >
                {isAdmin ? t("room.removeAdmin") : t("room.makeAdmin")}
              </button>
            </div>
          </div>
        </>
      )}

      {my.ban && !target && (!isAdmin || owner) && (
        <>
          <div className="section-label">{t("ga.restrict")}</div>
          <div className="ga-chips">
            {restricted ? (
              <button onClick={() => act(() => patch(base, { restrictUntil: 0 })).then(done)}>
                {t("ga.unrestrict")}
              </button>
            ) : (
              [
                [3600_000, "ga.1h"],
                [86400_000, "ga.1d"],
                [7 * 86400_000, "ga.1w"],
                [-1, "ga.forever"],
              ].map(([ms, key]) => (
                <button
                  key={key}
                  onClick={() =>
                    act(() =>
                      patch(base, {
                        restrictUntil: (ms as number) < 0 ? -1 : Date.now() + (ms as number),
                      }),
                    ).then(done)
                  }
                >
                  {t(key as TKey)}
                </button>
              ))
            )}
          </div>
          <div className="card-group">
            <button
              className="item"
              style={{ color: "var(--danger)" }}
              onClick={() => act(() => del(base)).then(done)}
            >
              <Icon name="trash" size={18} />
              <div className="grow">{t("room.remove")}</div>
            </button>
          </div>
        </>
      )}

      {owner && !target && (
        <div className="card-group">
          {!transfer ? (
            <button className="item" onClick={() => setTransfer(true)}>
              <Icon name="shield" size={18} />
              <div className="grow">{t("ga.transfer")}</div>
            </button>
          ) : (
            <div className="item ga-transfer">
              <div className="grow">
                {t("ga.transferAsk", { name: member.user.displayName })}
                <input
                  type="password"
                  className="input"
                  placeholder={t("auth.password")}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                />
              </div>
              <button
                className="btn btn-sm btn-danger"
                disabled={!password}
                onClick={() =>
                  act(
                    () =>
                      post(`/api/chats/${chat.id}/transfer`, { userId: member.user.id, password }),
                    t("ga.transferred"),
                  ).then((ok) => ok && done())
                }
              >
                {t("ga.transferGo")}
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

/** Group / channel settings: what members may do, slow mode, welcome, rules, topics, comments. */
export function GroupSettings({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const act = useAct();
  const group = chat.type === "group";
  const [perms, setPerms] = useState<Perms>(chat.perms || {});
  const [slow, setSlow] = useState(chat.slowMode || 0);
  const [welcome, setWelcome] = useState(chat.welcome || "");
  const [rules, setRules] = useState(chat.rules || "");
  const [forum, setForum] = useState(!!chat.forum);
  const [signatures, setSignatures] = useState(!!chat.signatures);
  const [dm, setDm] = useState(!!chat.dmEnabled);
  const [linked, setLinked] = useState(chat.linkedChat || 0);
  const [antiSpam, setAntiSpam] = useState<AntiSpam>(chat.antiSpam || {});
  const chats = useApp((s) => s.chats);
  const groups = useMemo(
    () =>
      sortedChats(chats).filter(
        (c) => c.type === "group" && (c.role === "owner" || c.role === "admin") && !c.dmOf,
      ),
    [chats],
  );
  const save = () =>
    act(
      () =>
        patch<Chat>(`/api/chats/${chat.id}/settings`, {
          ...(group
            ? { perms, slowMode: slow, welcome, rules, forum, antiSpam }
            : { signatures, dmEnabled: dm, linkedChat: linked }),
        }).then((c) => useApp.getState().upsertChat(c)),
      t("common.saved"),
    ).then((ok) => ok && onClose());
  return (
    <Modal
      title={t("ga.settings")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary btn-block" onClick={save}>
          {t("common.save")}
        </button>
      }
    >
      {group ? (
        <>
          <div className="section-label">{t("ga.perms")}</div>
          <div className="card-group">
            {PERMS.map((p) => (
              <div className="item" key={p}>
                <div className="grow">{t(`ga.p.${p}` as TKey)}</div>
                <Toggle
                  checked={!!perms[p]}
                  onChange={(v) => setPerms({ ...perms, [p]: v })}
                  label={t(`ga.p.${p}` as TKey)}
                />
              </div>
            ))}
          </div>
          <div className="section-label">{t("ga.slow")}</div>
          <div className="ga-chips">
            {[0, 10, 30, 60, 300, 900, 3600].map((s) => (
              <button key={s} className={slow === s ? "on" : ""} onClick={() => setSlow(s)}>
                {s === 0
                  ? t("common.off")
                  : s < 60
                    ? t("ga.secs", { n: num(s, lang) })
                    : s < 3600
                      ? t("ga.mins", { n: num(s / 60, lang) })
                      : t("ga.1h")}
              </button>
            ))}
          </div>
          <div className="card-group">
            <div className="item">
              <div className="grow">
                {t("ga.forum")}
                <div className="muted">{t("ga.forumHint")}</div>
              </div>
              <Toggle checked={forum} onChange={setForum} label={t("ga.forum")} />
            </div>
          </div>
          <div className="section-label">{t("ga.welcome")}</div>
          <textarea
            className="input ga-text"
            rows={2}
            value={welcome}
            maxLength={500}
            placeholder={t("ga.welcomeHint")}
            onChange={(e) => setWelcome(e.target.value)}
          />
          <div className="section-label">{t("ga.rules")}</div>
          <textarea
            className="input ga-text"
            rows={4}
            value={rules}
            maxLength={2000}
            placeholder={t("ga.rulesHint")}
            onChange={(e) => setRules(e.target.value)}
          />
          <AntiSpamFields value={antiSpam} onChange={setAntiSpam} />
        </>
      ) : (
        <>
          <div className="card-group">
            <div className="item">
              <div className="grow">
                {t("ga.signatures")}
                <div className="muted">{t("ga.signaturesHint")}</div>
              </div>
              <Toggle checked={signatures} onChange={setSignatures} label={t("ga.signatures")} />
            </div>
            <div className="item">
              <div className="grow">
                {t("ga.dm")}
                <div className="muted">{t("ga.dmHint")}</div>
              </div>
              <Toggle checked={dm} onChange={setDm} label={t("ga.dm")} />
            </div>
          </div>
          <div className="section-label">{t("ga.discussion")}</div>
          <select
            className="select ga-select"
            value={linked}
            onChange={(e) => setLinked(Number(e.target.value))}
          >
            <option value={0}>{t("ga.noDiscussion")}</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.title}
              </option>
            ))}
          </select>
          <p className="muted ga-note">{t("ga.discussionHint")}</p>
        </>
      )}
    </Modal>
  );
}

/** The group rules: a member reads and accepts them before writing. */
export function RulesSheet({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const act = useAct();
  const reader = chat.role === "member" && !chat.rulesOk;
  return (
    <Modal
      title={t("ga.rules")}
      onClose={onClose}
      footer={
        reader ? (
          <button
            className="btn btn-primary btn-block"
            onClick={() =>
              act(() => post(`/api/chats/${chat.id}/rules/accept`)).then((ok) => {
                if (!ok) return;
                useApp.getState().upsertChat({ ...chat, rulesOk: true });
                onClose();
              })
            }
          >
            {t("ga.accept")}
          </button>
        ) : undefined
      }
    >
      <div className="ga-rules">{chat.rules}</div>
    </Modal>
  );
}

interface Link {
  code: string;
  name?: string;
  maxUses?: number;
  uses: number;
  expiresAt?: number;
  approval?: boolean;
  revoked?: boolean;
  requests?: number;
}

/** Invite links: several, named, limited, expiring or asking for approval; and join requests. */
export function LinksModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const act = useAct();
  const [links, setLinks] = useState<Link[] | null>(null);
  const [reqs, setReqs] = useState<{ user: User; at: number }[]>([]);
  const [name, setName] = useState("");
  const [limit, setLimit] = useState(0);
  const [days, setDays] = useState(0);
  const [approval, setApproval] = useState(false);
  const load = () => {
    get<Link[]>(`/api/chats/${chat.id}/links`)
      .then(setLinks)
      .catch(() => setLinks([]));
    get<{ user: User; at: number }[]>(`/api/chats/${chat.id}/requests`)
      .then(setReqs)
      .catch(() => {});
  };
  useEffect(load, [chat.id]);
  const url = (code: string) => `${location.origin}/join/${code}`;
  return (
    <Modal title={t("ga.links")} onClose={onClose}>
      {reqs.length > 0 && (
        <>
          <div className="section-label">{t("ga.requests")}</div>
          <div className="card-group">
            {reqs.map((r) => (
              <div className="item" key={r.user.id}>
                <Avatar id={r.user.id} name={r.user.displayName} media={r.user.avatar} size={34} />
                <div className="grow">
                  {r.user.displayName}
                  <div className="muted">{dayLabel(r.at, lang)}</div>
                </div>
                <button
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    act(() =>
                      post(`/api/chats/${chat.id}/requests/${r.user.id}`, { approve: true }),
                    ).then(load)
                  }
                >
                  {t("ga.approve")}
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    act(() =>
                      post(`/api/chats/${chat.id}/requests/${r.user.id}`, { approve: false }),
                    ).then(load)
                  }
                >
                  {t("ga.decline")}
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="section-label">{t("ga.newLink")}</div>
      <div className="ga-form">
        <input
          className="input"
          placeholder={t("ga.linkName")}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <label>
          {t("ga.limit")}
          <select
            className="select"
            value={limit}
            onChange={(e) => setLimit(Number(e.target.value))}
          >
            {[0, 1, 10, 50, 100, 1000].map((n) => (
              <option key={n} value={n}>
                {n ? num(n, lang) : t("ga.noLimit")}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("ga.expires")}
          <select className="select" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[0, 1, 7, 30].map((d) => (
              <option key={d} value={d}>
                {d ? t("ga.days", { n: d }) : t("ga.never")}
              </option>
            ))}
          </select>
        </label>
        <label className="ga-inline">
          <Toggle checked={approval} onChange={setApproval} label={t("ga.approval")} />
          {t("ga.approval")}
        </label>
        <button
          className="btn btn-primary"
          onClick={() =>
            act(() =>
              post(`/api/chats/${chat.id}/links`, {
                name,
                maxUses: limit,
                expiresAt: days ? Date.now() + days * 86400_000 : 0,
                approval,
              }),
            ).then((ok) => {
              if (ok) setName("");
              load();
            })
          }
        >
          {t("ga.create")}
        </button>
      </div>
      {links === null && <span className="spinner" />}
      <div className="card-group">
        {links?.map((l) => (
          <div className={`item${l.revoked ? " ga-revoked" : ""}`} key={l.code}>
            <Icon name="link" size={18} />
            <button
              className="grow"
              style={{ textAlign: "start", minWidth: 0 }}
              onClick={() => {
                navigator.clipboard?.writeText(url(l.code));
                useApp.getState().toast(t("common.copied"));
              }}
            >
              <div>{l.name || t("ga.unnamed")}</div>
              <div className="muted">
                {t("ga.used", { n: l.uses })}
                {l.maxUses ? ` / ${num(l.maxUses, lang)}` : ""}
                {l.expiresAt ? ` · ${t("ga.until", { d: dayLabel(l.expiresAt, lang) })}` : ""}
                {l.approval ? ` · ${t("ga.approval")}` : ""}
                {l.revoked ? ` · ${t("ga.revoked")}` : ""}
              </div>
            </button>
            {!l.revoked && (
              <button
                className="icon-btn"
                aria-label={t("ga.revoke")}
                onClick={() => act(() => del(`/api/chats/${chat.id}/links/${l.code}`)).then(load)}
              >
                <Icon name="trash" size={17} />
              </button>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}

interface LogEntry {
  id: number;
  action: string;
  actorName: string;
  targetName?: string;
  at: number;
  data?: Record<string, unknown>;
}

/** The last week of admin actions. */
export function LogModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [list, setList] = useState<LogEntry[] | null>(null);
  useEffect(() => {
    get<LogEntry[]>(`/api/chats/${chat.id}/log`)
      .then(setList)
      .catch(() => setList([]));
  }, [chat.id]);
  return (
    <Modal title={t("ga.log")} onClose={onClose}>
      {list === null && <span className="spinner" />}
      {list?.length === 0 && <div className="empty-line">{t("ga.logEmpty")}</div>}
      <div className="ga-log">
        {list?.map((e) => (
          <div className="ga-log-row" key={e.id}>
            <b>{e.actorName}</b>
            <span>
              {t(`ga.a.${e.action}` as TKey) === `ga.a.${e.action}`
                ? e.action
                : t(`ga.a.${e.action}` as TKey)}
              {e.targetName ? ` · ${e.targetName}` : ""}
              {typeof e.data?.text === "string" && e.data.text ? ` · “${e.data.text}”` : ""}
              {typeof e.data?.title === "string" && e.data.title ? ` · ${e.data.title}` : ""}
            </span>
            <em>
              {dayLabel(e.at, lang)} {timeOf(e.at, lang)}
            </em>
          </div>
        ))}
      </div>
    </Modal>
  );
}

interface Stats {
  days: { day: number; members: number; messages: number }[];
  hours: number[];
  top: { id: number; name?: string; text?: string; count: number }[];
}

/** Members and messages over 30 days, busy hours, the most active members or posts. */
export function StatsModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [st, setSt] = useState<Stats | null>(null);
  useEffect(() => {
    get<Stats>(`/api/chats/${chat.id}/stats`)
      .then(setSt)
      .catch(() => {});
  }, [chat.id]);
  const bars = (values: number[], labels: string[]) => {
    const max = Math.max(1, ...values);
    return (
      <div className="ga-bars" role="img">
        {values.map((v, i) => (
          <span
            key={i}
            title={`${labels[i]}: ${num(v, lang)}`}
            style={{ height: `${(v / max) * 100}%` }}
          />
        ))}
      </div>
    );
  };
  return (
    <Modal title={t("ga.stats")} onClose={onClose}>
      {!st && <span className="spinner" />}
      {st && (
        <>
          <div className="ga-kpis">
            <div>
              <b>{num(st.days[st.days.length - 1]?.members || 0, lang)}</b>
              <span>{t("ga.members")}</span>
            </div>
            <div>
              <b>
                {num(
                  st.days.reduce((n, d) => n + d.messages, 0),
                  lang,
                )}
              </b>
              <span>{t("ga.msgs30")}</span>
            </div>
          </div>
          <div className="section-label">{t("ga.growth")}</div>
          {bars(
            st.days.map((d) => d.members),
            st.days.map((d) => dayLabel(d.day, lang)),
          )}
          <div className="section-label">{t("ga.activity")}</div>
          {bars(
            st.days.map((d) => d.messages),
            st.days.map((d) => dayLabel(d.day, lang)),
          )}
          <div className="section-label">{t("ga.hours")}</div>
          {bars(
            st.hours,
            st.hours.map((_, h) => `${h}:00`),
          )}
          {st.top.length > 0 && (
            <>
              <div className="section-label">
                {chat.type === "channel" ? t("ga.topPosts") : t("ga.topMembers")}
              </div>
              <div className="card-group">
                {st.top.map((x) => (
                  <div className="item" key={x.id}>
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="ga-ellipsis">{x.name || x.text || "—"}</div>
                    </div>
                    <span className="item-value">
                      {num(x.count, lang)}{" "}
                      {chat.type === "channel" ? <Icon name="eye" size={13} /> : null}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  );
}

interface Community {
  id: number;
  title: string;
  description?: string;
  ownerId: number;
  chats: {
    id: number;
    type: string;
    title: string;
    avatar: string;
    memberCount: number;
    isMember: boolean;
  }[];
}

/** A community: its groups and channels, joined one by one or all at once. */
export function CommunityModal({ id, onClose }: { id: number; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const act = useAct();
  const meId = useApp((s) => s.me?.id);
  const [c, setC] = useState<Community | null>(null);
  useEffect(() => {
    get<Community>(`/api/communities/${id}`)
      .then(setC)
      .catch(() => setC(null));
  }, [id]);
  if (!c) return null;
  const missing = c.chats.filter((x) => !x.isMember).length;
  return (
    <Modal
      title={c.title}
      onClose={onClose}
      footer={
        missing > 0 ? (
          <button
            className="btn btn-primary btn-block"
            onClick={() =>
              act(() =>
                post<Community>(`/api/communities/${id}/join`).then((x) => {
                  setC(x);
                  return useApp.getState().loadChats();
                }),
              )
            }
          >
            {t("ga.joinAll", { n: missing })}
          </button>
        ) : undefined
      }
    >
      {c.description && <p className="muted">{c.description}</p>}
      <div className="card-group">
        {c.chats.map((x) => (
          <button
            className="item"
            key={x.id}
            onClick={() => {
              if (!x.isMember) return;
              onClose();
              useApp.getState().openChat(x.id);
            }}
          >
            <Avatar id={x.id} name={x.title} media={x.avatar} size={36} />
            <div className="grow">
              {x.title}
              <div className="muted">
                {x.type === "channel" ? t("ga.channel") : t("ga.group")} ·{" "}
                {num(x.memberCount, lang)}
              </div>
            </div>
            {x.isMember ? (
              <Icon name="check" size={16} />
            ) : (
              <span className="chip">{t("explore.join")}</span>
            )}
          </button>
        ))}
      </div>
      {c.ownerId === meId && (
        <button
          className="btn btn-sm btn-ghost"
          style={{ color: "var(--danger)" }}
          onClick={() =>
            act(() => del(`/api/communities/${id}`), t("ga.communityDeleted")).then(
              (ok) => ok && onClose(),
            )
          }
        >
          {t("ga.deleteCommunity")}
        </button>
      )}
    </Modal>
  );
}

/** New community: a name and the groups and channels I own. */
export function NewCommunityModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const act = useAct();
  const chats = useApp((s) => s.chats);
  const mine = useMemo(
    () => sortedChats(chats).filter((c) => c.type !== "direct" && c.role === "owner" && !c.dmOf),
    [chats],
  );
  const [title, setTitle] = useState("");
  const [picked, setPicked] = useState<number[]>([]);
  return (
    <Modal
      title={t("ga.newCommunity")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          disabled={!title.trim() || !picked.length}
          onClick={() =>
            act(
              () =>
                post(`/api/communities`, { title, chats: picked }).then(() =>
                  useApp.getState().loadChats(),
                ),
              t("ga.communityMade"),
            ).then((ok) => ok && onClose())
          }
        >
          {t("common.create")}
        </button>
      }
    >
      <input
        className="input"
        placeholder={t("ga.communityName")}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <div className="section-label">{t("ga.pickChats")}</div>
      {mine.length === 0 && <div className="empty-line">{t("ga.noOwned")}</div>}
      <div className="card-group">
        {mine.map((c) => {
          const on = picked.includes(c.id);
          return (
            <button
              className="item"
              key={c.id}
              onClick={() => setPicked(on ? picked.filter((x) => x !== c.id) : [...picked, c.id])}
            >
              <Avatar id={c.id} name={chatTitle(c, lang)} media={c.avatar} size={34} />
              <div className="grow">{chatTitle(c, lang)}</div>
              <span className={`mp-check${on ? " on" : ""}`}>
                {on && <Icon name="check" size={14} stroke={3} />}
              </span>
            </button>
          );
        })}
      </div>
    </Modal>
  );
}
