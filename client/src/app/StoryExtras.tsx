import { useEffect, useMemo, useState } from "react";
import { del, get, mediaUrl, post, put } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal } from "../components/ui";
import { dayLabel } from "../format";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";
import { openAlbum } from "../stories";
import type { Highlight, Story, User } from "../types";

// Stories, part two: the close friends list, the archive of my past stories, and highlights
// kept on a profile.

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

/** The people who see my "close friends" stories. */
export function CloseFriendsModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const chats = useApp((s) => s.chats);
  const [picked, setPicked] = useState<number[] | null>(null);
  const [known, setKnown] = useState<User[]>([]);
  useEffect(() => {
    get<User[]>("/api/me/close-friends")
      .then((l) => {
        setKnown(l);
        setPicked(l.map((u) => u.id));
      })
      .catch(() => setPicked([]));
  }, []);
  const people = useMemo(() => {
    const list = Object.values(chats)
      .filter((c) => c.type === "direct" && !c.saved && c.peer)
      .map((c) => c.peer!);
    for (const u of known) if (!list.some((x) => x.id === u.id)) list.push(u);
    return list.sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [chats, known]);
  return (
    <Modal
      title={t("story.closeFriends")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          disabled={picked === null}
          onClick={() =>
            put("/api/me/close-friends", { ids: picked })
              .then(() => {
                useApp.getState().toast(t("common.saved"));
                onClose();
              })
              .catch(fail)
          }
        >
          {t("common.save")}
        </button>
      }
    >
      <p className="muted ga-note" style={{ marginTop: 0 }}>
        {t("story.closeHint")}
      </p>
      {picked === null && <span className="spinner" />}
      <div className="card-group">
        {picked &&
          people.map((u) => {
            const on = picked.includes(u.id);
            return (
              <button
                className="item"
                key={u.id}
                onClick={() => setPicked(on ? picked.filter((x) => x !== u.id) : [...picked, u.id])}
              >
                <Avatar id={u.id} name={u.displayName} media={u.avatar} size={34} />
                <div className="grow">{u.displayName}</div>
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

function Thumb({ s }: { s: Story }) {
  return s.media.kind === "video" ? (
    <video src={mediaUrl(s.media.id) + "#t=0.1"} muted playsInline preload="metadata" />
  ) : (
    <img src={mediaUrl(s.media.id, !!s.media.hasThumb)} alt="" loading="lazy" />
  );
}

/** My past stories: watch them again, and keep some on my profile as a highlight. */
export function ArchiveModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const me = useApp((s) => s.me)!;
  const [list, setList] = useState<Story[] | null>(null);
  const [hl, setHl] = useState<Highlight[]>([]);
  const [picking, setPicking] = useState<number[] | null>(null);
  const [title, setTitle] = useState("");
  const loadHl = () =>
    get<Highlight[]>(`/api/users/${me.id}/highlights`)
      .then(setHl)
      .catch(() => {});
  useEffect(() => {
    get<Story[]>("/api/stories/archive")
      .then(setList)
      .catch(() => setList([]));
    loadHl();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const play = (stories: Story[], i: number) => {
    onClose();
    openAlbum({ user: me, stories }, i);
  };
  return (
    <Modal
      title={t("story.archive")}
      onClose={onClose}
      wide
      footer={
        picking ? (
          <div className="ga-row" style={{ margin: 0, width: "100%" }}>
            <input
              className="input"
              placeholder={t("story.hlName")}
              value={title}
              maxLength={32}
              onChange={(e) => setTitle(e.target.value)}
            />
            <button
              className="btn btn-primary"
              disabled={!title.trim() || !picking.length}
              onClick={() =>
                post("/api/highlights", { title, stories: picking })
                  .then(() => {
                    setPicking(null);
                    setTitle("");
                    loadHl();
                    useApp.getState().toast(t("story.hlMade"));
                  })
                  .catch(fail)
              }
            >
              {t("common.create")}
            </button>
          </div>
        ) : (
          list &&
          list.length > 0 && (
            <button className="btn btn-block" onClick={() => setPicking([])}>
              <Icon name="plus" size={16} />
              {t("story.newHighlight")}
            </button>
          )
        )
      }
    >
      {hl.length > 0 && (
        <>
          <div className="section-label">{t("story.highlights")}</div>
          <div className="hl-row">
            {hl.map((h) => (
              <div className="hl-item" key={h.id}>
                <button
                  className="hl-ring"
                  onClick={() => play(h.stories, 0)}
                  disabled={!h.stories.length}
                >
                  {h.stories[0] && <Thumb s={h.stories[0]} />}
                </button>
                <span>{h.title}</span>
                <button
                  className="hl-del"
                  aria-label={t("common.delete")}
                  onClick={() => {
                    if (confirm(t("story.hlDeleteAsk", { name: h.title })))
                      del(`/api/highlights/${h.id}`).then(loadHl).catch(fail);
                  }}
                >
                  <Icon name="x" size={11} stroke={3} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="section-label">{picking ? t("story.pickForHl") : t("story.past")}</div>
      {list === null && <span className="spinner" />}
      {list?.length === 0 && <div className="empty-line">{t("story.archiveEmpty")}</div>}
      <div className="pf-grid arch-grid">
        {list?.map((s, i) => {
          const on = picking?.includes(s.id);
          return (
            <button
              key={s.id}
              className={on ? "on" : ""}
              onClick={() =>
                picking
                  ? setPicking(on ? picking.filter((x) => x !== s.id) : [...picking, s.id])
                  : play(list, i)
              }
            >
              <Thumb s={s} />
              <span className="arch-date">{dayLabel(s.createdAt, lang)}</span>
              {picking && (
                <span className={`mp-check${on ? " on" : ""}`}>
                  {on && <Icon name="check" size={14} stroke={3} />}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </Modal>
  );
}

/** Someone's highlights on their profile, as a row of circles. */
export function HighlightsRow({ user }: { user: User }) {
  const [hl, setHl] = useState<Highlight[]>([]);
  useEffect(() => {
    get<Highlight[]>(`/api/users/${user.id}/highlights`)
      .then((l) => setHl(l.filter((h) => h.stories.length)))
      .catch(() => setHl([]));
  }, [user.id]);
  if (!hl.length) return null;
  return (
    <div className="hl-row profile">
      {hl.map((h) => (
        <div className="hl-item" key={h.id}>
          <button className="hl-ring" onClick={() => openAlbum({ user, stories: h.stories }, 0)}>
            <Thumb s={h.stories[0]} />
          </button>
          <span>{h.title}</span>
        </div>
      ))}
    </div>
  );
}
