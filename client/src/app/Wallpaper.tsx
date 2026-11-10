import { useMemo, useState } from "react";
import { mediaUrl, put, upload } from "../api";
import { Icon } from "../components/Icon";
import { Modal, Toggle, pickFile } from "../components/ui";
import { errorText, useT } from "../i18n";
import { compressImage } from "../imagecompress";
import { useApp } from "../store";
import type { Chat, Wallpaper } from "../types";

/** Calm colors only, light and dark, so bubbles stay readable on every one. */
const COLORS = [
  "#efe9e1",
  "#e3ebe6",
  "#e1e6ee",
  "#ece4ea",
  "#e9e9ec",
  "#1d2329",
  "#1f2621",
  "#26212b",
  "#121214",
];

export function parseWallpaper(raw?: string): Wallpaper | null {
  if (!raw) return null;
  try {
    const w = JSON.parse(raw) as Wallpaper;
    return w && (w.kind === "pattern" || w.kind === "color" || w.kind === "photo") ? w : null;
  } catch {
    return null;
  }
}

/** The chat's own wallpaper behind its messages (nothing when it uses the app's default). */
export function WallpaperLayer({ wp }: { wp: Wallpaper | null }) {
  if (!wp) return null;
  return (
    <div
      className={`wp wp-${wp.kind}`}
      style={
        {
          "--wp-color": wp.color || undefined,
          "--dim": String((wp.dim || 0) / 100),
        } as React.CSSProperties
      }
      aria-hidden="true"
    >
      {wp.kind === "photo" && wp.media && (
        <div
          className={`wp-img${wp.blur ? " blur" : ""}`}
          style={{ backgroundImage: `url(${mediaUrl(wp.media)})` }}
        />
      )}
    </div>
  );
}

/** Chat info → Wallpaper: default, the pattern (tinted), a plain color or a photo. */
export function WallpaperSheet({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const start = useMemo(() => parseWallpaper(chat.wallpaper), [chat.wallpaper]);
  const [wp, setWp] = useState<Wallpaper | null>(start);
  const [forBoth, setForBoth] = useState(false);
  const [busy, setBusy] = useState(false);
  const peer = chat.type === "direct" && !chat.saved ? chat.peer : undefined;

  const choosePhoto = async () => {
    const f = await pickFile("image/*");
    if (!f) return;
    setBusy(true);
    try {
      const media = await upload(await compressImage(f), { kind: "avatar" });
      setWp({ kind: "photo", media: media.id, blur: false, dim: 15 });
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    setBusy(true);
    try {
      const c = await put<Chat>(`/api/chats/${chat.id}/wallpaper`, {
        ...(wp || { kind: "" }),
        forBoth: !!peer && forBoth,
      });
      useApp.getState().upsertChat(c);
      onClose();
    } catch (e) {
      useApp.getState().toast(errorText(lang, e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("wp.title")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary btn-block" onClick={apply} disabled={busy}>
          {busy ? <span className="spinner" /> : t("wp.apply")}
        </button>
      }
    >
      <div className="wp-preview">
        <WallpaperLayer wp={wp} />
        {!wp && <div className="wp-default" />}
        <span className="wp-b in">{t("wp.sampleIn")}</span>
        <span className="wp-b out">{t("wp.sampleOut")}</span>
      </div>
      <div className="wp-choices">
        <button className={`wp-chip${!wp ? " on" : ""}`} onClick={() => setWp(null)}>
          {t("wp.default")}
        </button>
        <button
          className={`wp-chip${wp?.kind === "pattern" ? " on" : ""}`}
          onClick={() => setWp({ kind: "pattern", color: wp?.color })}
        >
          {t("wp.pattern")}
        </button>
        <button className={`wp-chip${wp?.kind === "photo" ? " on" : ""}`} onClick={choosePhoto}>
          <Icon name="image" size={16} />
          {t("wp.photo")}
        </button>
      </div>
      <div className="wp-swatches" role="radiogroup" aria-label={t("wp.color")}>
        {COLORS.map((c) => (
          <button
            key={c}
            role="radio"
            aria-checked={wp?.color === c}
            aria-label={c}
            className={`wp-swatch${wp?.color === c ? " on" : ""}`}
            style={{ background: c }}
            onClick={() =>
              setWp(
                wp?.kind === "pattern"
                  ? { kind: "pattern", color: c }
                  : { kind: "color", color: c },
              )
            }
          />
        ))}
      </div>
      {wp?.kind === "photo" && (
        <div className="look-list">
          <div className="look-row">
            <span>{t("wp.blur")}</span>
            <Toggle
              checked={!!wp.blur}
              onChange={(v) => setWp({ ...wp, blur: v })}
              label={t("wp.blur")}
            />
          </div>
          <div className="look-row">
            <span>{t("wp.dim")}</span>
            <input
              type="range"
              min={0}
              max={80}
              value={wp.dim || 0}
              onChange={(e) => setWp({ ...wp, dim: Number(e.target.value) })}
              aria-label={t("wp.dim")}
            />
          </div>
        </div>
      )}
      {peer && (
        <div className="look-list">
          <div className="look-row">
            <span>{t("wp.forBoth", { name: peer.displayName })}</span>
            <Toggle checked={forBoth} onChange={setForBoth} label={t("wp.forBoth", { name: "" })} />
          </div>
        </div>
      )}
    </Modal>
  );
}
