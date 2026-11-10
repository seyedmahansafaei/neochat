import { useEffect, useMemo, useRef, useState } from "react";
import { del, get, mediaUrl, patch, post, upload } from "../api";
import { Icon } from "../components/Icon";
import { Modal, pickFile, useDebounced } from "../components/ui";
import {
  EMOJI_TABS,
  loadEmoji,
  recentEmoji,
  searchEmoji,
  setSkinTone,
  skinTone,
  rememberEmoji,
  withTone,
  type EmojiRow,
} from "../emoji";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";
import type { Gif, Sticker, StickerPack } from "../types";

// The expression panel under the composer: every emoji (search in Persian and English, skin
// tones, recents), sticker packs and the server's GIF library, like Telegram's.

type Tab = "emoji" | "stickers" | "gifs";

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

const TAB_KEY = "neochat.expr.tab";
const STICKER_RECENT = "neochat.stickers.recent";

function readTab(): Tab {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return v === "stickers" || v === "gifs" ? v : "emoji";
  } catch {
    return "emoji";
  }
}

let packsCache: StickerPack[] | null = null;
export async function loadPacks(force = false): Promise<StickerPack[]> {
  if (!packsCache || force) packsCache = await get<StickerPack[]>("/api/stickers");
  return packsCache;
}

function recentStickers(): Sticker[] {
  try {
    return JSON.parse(localStorage.getItem(STICKER_RECENT) || "[]");
  } catch {
    return [];
  }
}
function rememberSticker(s: Sticker) {
  try {
    const list = [s, ...recentStickers().filter((x) => x.id !== s.id)].slice(0, 20);
    localStorage.setItem(STICKER_RECENT, JSON.stringify(list));
  } catch {
    /* not remembered */
  }
}

export function ExpressionPanel({
  onEmoji,
  onSend,
  onClose,
}: {
  onEmoji: (e: string) => void;
  /** Sends a sticker or a GIF ({sticker: id} or {gif: id}). */
  onSend: (body: { sticker?: number; gif?: number }) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<Tab>(readTab);
  useEffect(() => {
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      /* not remembered */
    }
  }, [tab]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // A tap anywhere else closes the panel, like Telegram (its own button and the sheets it
    // opens, such as the pack editor, do not count as outside).
    const down = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el || el.closest(".expr, [data-expr-toggle], .overlay, .em-tones-layer")) return;
      onClose();
    };
    window.addEventListener("keydown", key);
    document.addEventListener("pointerdown", down, true);
    return () => {
      window.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", down, true);
    };
  }, [onClose]);
  return (
    <div className="expr" role="dialog" aria-label={t("expr.title")}>
      <div className="expr-body">
        {tab === "emoji" && <EmojiTab onPick={onEmoji} />}
        {tab === "stickers" && <StickerTab onSend={(s) => onSend({ sticker: s.id })} />}
        {tab === "gifs" && <GifTab onSend={(g) => onSend({ gif: g.id })} />}
      </div>
      <div className="expr-tabs" role="tablist">
        {(["emoji", "stickers", "gifs"] as Tab[]).map((x) => (
          <button key={x} role="tab" aria-selected={tab === x} onClick={() => setTab(x)}>
            {t(`expr.${x}`)}
          </button>
        ))}
      </div>
    </div>
  );
}

function EmojiTab({ onPick }: { onPick: (e: string) => void }) {
  const t = useT();
  const [rows, setRows] = useState<EmojiRow[] | null>(null);
  const [q, setQ] = useState("");
  const [tone, setTone] = useState(skinTone);
  const [recent, setRecent] = useState(recentEmoji);
  const [tones, setTones] = useState<{ row: EmojiRow; x: number; y: number } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    loadEmoji()
      .then(setRows)
      .catch(() => setRows([]));
  }, []);
  const found = useMemo(() => (rows && q.trim() ? searchEmoji(rows, q) : null), [rows, q]);
  // The first categories draw at once, the rest a moment later: the panel opens without a pause.
  const [shown, setShown] = useState(1);
  useEffect(() => {
    if (!rows || shown >= EMOJI_TABS.length) return;
    const id = window.setTimeout(() => setShown((n) => n + 2), 30);
    return () => window.clearTimeout(id);
  }, [rows, shown]);
  const groups = useMemo(() => {
    const g: EmojiRow[][] = EMOJI_TABS.map(() => []);
    rows?.forEach((r) => g[r.g]?.push(r));
    return g;
  }, [rows]);
  const pick = (e: string) => {
    rememberEmoji(e);
    onPick(e);
  };
  const hold = useRef(0);
  const cell = (r: EmojiRow) => (
    <button
      key={r.e}
      className="em"
      onClick={() => {
        if (hold.current === -1) return void (hold.current = 0);
        pick(withTone(r, tone));
      }}
      onContextMenu={(ev) => {
        if (!r.skins) return;
        ev.preventDefault();
        const b = ev.currentTarget.getBoundingClientRect();
        setTones({ row: r, x: b.left + b.width / 2, y: b.top });
      }}
      onPointerDown={(ev) => {
        if (!r.skins || ev.pointerType === "mouse") return;
        const target = ev.currentTarget;
        window.clearTimeout(hold.current);
        hold.current = window.setTimeout(() => {
          const b = target.getBoundingClientRect();
          setTones({ row: r, x: b.left + b.width / 2, y: b.top });
          hold.current = -1;
        }, 420);
      }}
      onPointerUp={() => hold.current > 0 && window.clearTimeout(hold.current)}
      onPointerLeave={() => hold.current > 0 && window.clearTimeout(hold.current)}
      title={r.en.split(" ")[0]}
    >
      {withTone(r, tone)}
    </button>
  );
  const jump = (i: number) => {
    const go = () => {
      const el = scroller.current?.querySelector(`[data-g="${i}"]`) as HTMLElement | null;
      if (el && scroller.current) scroller.current.scrollTop = el.offsetTop - 44;
    };
    if (i >= shown) {
      setShown(EMOJI_TABS.length);
      return void requestAnimationFrame(() => requestAnimationFrame(go));
    }
    const el = scroller.current?.querySelector(`[data-g="${i}"]`) as HTMLElement | null;
    if (el && scroller.current) scroller.current.scrollTop = el.offsetTop - 44;
  };
  return (
    <>
      <div className="expr-search">
        <Icon name="search" size={15} />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("expr.searchEmoji")}
          aria-label={t("expr.searchEmoji")}
        />
      </div>
      <div className="expr-scroll" ref={scroller}>
        {rows === null && <span className="spinner" />}
        {found ? (
          found.length ? (
            <div className="em-grid">{found.map(cell)}</div>
          ) : (
            <div className="empty-line">{t("expr.noEmoji")}</div>
          )
        ) : (
          <>
            {recent.length > 0 && (
              <>
                <div className="em-head">{t("expr.recent")}</div>
                <div className="em-grid">
                  {recent.map((e) => (
                    <button
                      key={e}
                      className="em"
                      onClick={() => (pick(e), setRecent(recentEmoji()))}
                    >
                      {e}
                    </button>
                  ))}
                </div>
              </>
            )}
            {groups.map((list, i) =>
              list.length && i < shown ? (
                <div key={i} data-g={i}>
                  <div className="em-head">{t(`expr.g${i}` as "expr.g0")}</div>
                  <div className="em-grid">{list.map(cell)}</div>
                </div>
              ) : null,
            )}
          </>
        )}
      </div>
      {!found && (
        <div className="em-cats">
          {EMOJI_TABS.map((e, i) => (
            <button key={i} onClick={() => jump(i)} aria-label={t(`expr.g${i}` as "expr.g0")}>
              {e}
            </button>
          ))}
        </div>
      )}
      {tones && (
        <div className="em-tones-layer" onPointerDown={() => setTones(null)}>
          <div
            className="em-tones"
            style={{ left: tones.x, top: tones.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {[-1, 0, 1, 2, 3, 4].map((n) => (
              <button
                key={n}
                className={n === tone ? "on" : ""}
                onClick={() => {
                  setSkinTone(n);
                  setTone(n);
                  pick(withTone(tones.row, n));
                  setTones(null);
                }}
              >
                {withTone(tones.row, n)}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/** A sticker, still or animated. */
export function StickerImg({
  s,
  size = 72,
}: {
  s: Pick<Sticker, "mediaId" | "kind" | "emoji">;
  size?: number;
}) {
  return s.kind === "video" ? (
    <video
      src={mediaUrl(s.mediaId)}
      autoPlay
      loop
      muted
      playsInline
      style={{ width: size, height: size }}
    />
  ) : (
    <img
      src={mediaUrl(s.mediaId)}
      alt={s.emoji || ""}
      loading="lazy"
      style={{ width: size, height: size }}
    />
  );
}

function StickerTab({ onSend }: { onSend: (s: Sticker) => void }) {
  const t = useT();
  const [packs, setPacks] = useState<StickerPack[] | null>(packsCache);
  const [editing, setEditing] = useState(false);
  const recent = recentStickers();
  useEffect(() => {
    loadPacks(true)
      .then(setPacks)
      .catch(() => setPacks([]));
  }, []);
  const send = (s: Sticker) => {
    rememberSticker(s);
    onSend(s);
  };
  return (
    <>
      <div className="expr-scroll">
        {packs === null && <span className="spinner" />}
        {recent.length > 0 && (
          <>
            <div className="em-head">{t("expr.recent")}</div>
            <div className="st-grid">
              {recent.map((s) => (
                <button key={s.id} onClick={() => send(s)}>
                  <StickerImg s={s} />
                </button>
              ))}
            </div>
          </>
        )}
        {packs?.map((p) => (
          <div key={p.id}>
            <div className="em-head">{p.title}</div>
            <div className="st-grid">
              {p.stickers.map((s) => (
                <button key={s.id} onClick={() => send(s)} title={s.emoji}>
                  <StickerImg s={s} />
                </button>
              ))}
            </div>
          </div>
        ))}
        {packs?.length === 0 && (
          <div className="expr-empty">
            <p>{t("st.none")}</p>
          </div>
        )}
      </div>
      <div className="em-cats">
        <button className="expr-manage" onClick={() => setEditing(true)}>
          <Icon name="plus" size={16} />
          {t("st.manage")}
        </button>
      </div>
      {editing && (
        <PackEditor
          onClose={() => {
            setEditing(false);
            loadPacks(true)
              .then(setPacks)
              .catch(() => {});
          }}
        />
      )}
    </>
  );
}

/** Makes a picture sticker-sized (512 px, transparency kept). */
async function stickerFile(f: File): Promise<Blob> {
  if (!f.type.startsWith("image/") || f.type === "image/gif") return f;
  const bmp = await createImageBitmap(f);
  const scale = Math.min(1, 512 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
  const webp = await new Promise<Blob | null>((r) => c.toBlob(r, "image/webp", 0.9));
  if (webp && webp.type === "image/webp") return webp;
  return (await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"))) || f;
}

/** My sticker packs: make one, add pictures (each with an emoji), remove, delete. */
export function PackEditor({ onClose }: { onClose: () => void }) {
  const t = useT();
  const meId = useApp((s) => s.me?.id);
  const isAdmin = useApp((s) => !!s.me?.isAdmin);
  const [packs, setPacks] = useState<StickerPack[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [emoji, setEmoji] = useState("🙂");
  const [busy, setBusy] = useState(false);
  const reload = () =>
    loadPacks(true)
      .then((l) => setPacks(l.filter((p) => p.ownerId === meId)))
      .catch(() => setPacks([]));
  useEffect(() => {
    reload();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const pack = packs?.find((p) => p.id === open);
  const add = async () => {
    if (!pack) return;
    const f = await pickFile("image/png,image/webp,image/gif,image/jpeg,video/webm");
    if (!f) return;
    setBusy(true);
    try {
      const blob = await stickerFile(f);
      const md = await upload(blob, { name: f.name, kind: "sticker" });
      await post(`/api/stickers/packs/${pack.id}/stickers`, { mediaId: md.id, emoji });
      await reload();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={pack ? pack.title : t("st.myPacks")} onClose={onClose}>
      {!pack ? (
        <>
          <div className="ga-row">
            <input
              className="input"
              placeholder={t("st.packName")}
              value={title}
              maxLength={64}
              onChange={(e) => setTitle(e.target.value)}
            />
            <button
              className="btn btn-sm btn-primary"
              disabled={!title.trim()}
              onClick={() =>
                post<StickerPack>("/api/stickers/packs", { title })
                  .then((p) => {
                    setTitle("");
                    return reload().then(() => setOpen(p.id));
                  })
                  .catch(fail)
              }
            >
              {t("common.create")}
            </button>
          </div>
          {packs === null && <span className="spinner" />}
          <div className="card-group">
            {packs?.map((p) => (
              <button className="item" key={p.id} onClick={() => setOpen(p.id)}>
                {p.stickers[0] ? (
                  <StickerImg s={p.stickers[0]} size={36} />
                ) : (
                  <Icon name="smile" size={20} />
                )}
                <div className="grow">
                  {p.title}
                  <div className="muted">{t("st.count", { n: p.stickers.length })}</div>
                </div>
                <Icon name="forward" size={14} className="flip-rtl" />
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="ga-row">
            <input
              className="input st-emoji-in"
              value={emoji}
              maxLength={8}
              onChange={(e) => setEmoji(e.target.value)}
              aria-label={t("st.emoji")}
            />
            <button className="btn btn-sm btn-primary" disabled={busy} onClick={add}>
              {busy ? <span className="spinner" /> : <Icon name="plus" size={15} />}
              {t("st.add")}
            </button>
          </div>
          <p className="muted ga-note">{t("st.hint")}</p>
          <div className="st-grid edit">
            {pack.stickers.map((s) => (
              <div key={s.id} className="st-cell">
                <StickerImg s={s} />
                <span>{s.emoji}</span>
                <button
                  className="st-del"
                  aria-label={t("common.delete")}
                  onClick={() => del(`/api/stickers/${s.id}`).then(reload).catch(fail)}
                >
                  <Icon name="x" size={12} stroke={3} />
                </button>
              </div>
            ))}
          </div>
          <div className="ga-chips" style={{ marginTop: 12 }}>
            <button onClick={() => setOpen(null)}>{t("common.back")}</button>
            {isAdmin && (
              <button
                className={pack.official ? "on" : ""}
                onClick={() =>
                  patch(`/api/stickers/packs/${pack.id}`, { official: !pack.official })
                    .then(reload)
                    .catch(fail)
                }
              >
                {t("st.official")}
              </button>
            )}
            <button
              style={{ color: "var(--danger)" }}
              onClick={() => {
                if (!confirm(t("st.deleteAsk", { name: pack.title }))) return;
                del(`/api/stickers/packs/${pack.id}`)
                  .then(() => (setOpen(null), reload()))
                  .catch(fail);
              }}
            >
              {t("st.deletePack")}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** Someone's pack, opened from a sticker in the chat: add it to my panel or take it out. */
export function PackModal({ id, onClose }: { id: number; onClose: () => void }) {
  const t = useT();
  const [p, setP] = useState<StickerPack | null>(null);
  useEffect(() => {
    get<StickerPack>(`/api/stickers/packs/${id}`)
      .then(setP)
      .catch((e) => (fail(e), onClose()));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!p) return null;
  return (
    <Modal
      title={p.title}
      onClose={onClose}
      footer={
        !p.official && (
          <button
            className={`btn btn-block${p.added ? "" : " btn-primary"}`}
            onClick={() =>
              (p.added
                ? del<StickerPack>(`/api/stickers/packs/${id}/install`)
                : post<StickerPack>(`/api/stickers/packs/${id}/install`)
              )
                .then((x) => {
                  setP(x);
                  packsCache = null;
                  useApp.getState().toast(t(x.added ? "st.added" : "st.removed"));
                })
                .catch(fail)
            }
          >
            {p.added ? t("st.remove") : t("st.addPack", { n: p.stickers.length })}
          </button>
        )
      }
    >
      <div className="st-grid">
        {p.stickers.map((s) => (
          <span key={s.id} className="st-cell">
            <StickerImg s={s} />
          </span>
        ))}
      </div>
    </Modal>
  );
}

function GifTab({ onSend }: { onSend: (g: Gif) => void }) {
  const t = useT();
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 250);
  const [list, setList] = useState<Gif[] | null>(null);
  const [adding, setAdding] = useState<{ blob: File } | null>(null);
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const isAdmin = useApp((s) => !!s.me?.isAdmin);
  const [library, setLibrary] = useState(false);
  const load = () =>
    get<Gif[]>(`/api/gifs${dq.trim() ? `?q=${encodeURIComponent(dq.trim())}` : ""}`)
      .then(setList)
      .catch(() => setList([]));
  useEffect(() => {
    load();
  }, [dq]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <div className="expr-search">
        <Icon name="search" size={15} />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("gif.search")}
          aria-label={t("gif.search")}
        />
      </div>
      <div className="expr-scroll">
        {list === null && <span className="spinner" />}
        {list?.length === 0 && (
          <div className="expr-empty">
            <p>{dq ? t("gif.none") : t("gif.empty")}</p>
          </div>
        )}
        <div className="gif-grid">
          {list?.map((g) => (
            <button key={g.id} onClick={() => onSend(g)} title={g.tags}>
              <GifMedia media={g.media} />
            </button>
          ))}
        </div>
      </div>
      <div className="em-cats">
        <button
          className="expr-manage"
          onClick={async () => {
            const f = await pickFile("image/gif,video/mp4,video/webm");
            if (f) setAdding({ blob: f });
          }}
        >
          <Icon name="plus" size={16} />
          {t("gif.add")}
        </button>
      </div>
      {adding && (
        <Modal
          title={t("gif.add")}
          onClose={() => setAdding(null)}
          footer={
            <button
              className="btn btn-primary btn-block"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const md = await upload(adding.blob, { name: adding.blob.name, kind: "gif" });
                  await post("/api/gifs", { mediaId: md.id, tags, library });
                  setAdding(null);
                  setTags("");
                  load();
                } catch (e) {
                  fail(e);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? <span className="spinner" /> : t("common.save")}
            </button>
          }
        >
          <input
            className="input"
            placeholder={t("gif.tags")}
            value={tags}
            maxLength={200}
            onChange={(e) => setTags(e.target.value)}
          />
          {isAdmin && (
            <label
              className="ga-inline"
              style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 12 }}
            >
              <input
                type="checkbox"
                checked={library}
                onChange={(e) => setLibrary(e.target.checked)}
              />
              {t("gif.library")}
            </label>
          )}
        </Modal>
      )}
    </>
  );
}

/** A GIF: an animated picture or a short silent video that loops. */
export function GifMedia({ media }: { media: { id: string; mime?: string; kind?: string } }) {
  return media.kind === "video" || media.mime?.startsWith("video/") ? (
    <video src={mediaUrl(media.id)} autoPlay loop muted playsInline />
  ) : (
    <img src={mediaUrl(media.id)} alt="GIF" loading="lazy" />
  );
}
