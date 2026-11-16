import { useEffect, useMemo, useRef, useState } from "react";
import { get, mediaUrl, post, put } from "../api";
import { useCall } from "../call";
import { Icon } from "../components/Icon";
import { Avatar, Modal, SearchField, useDebounced } from "../components/ui";
import { num } from "../format";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";
import type { ContactData, GifData, LocationData, Message, StickerData, User } from "../types";
import { GifMedia, PackModal } from "./Expression";
import { MapPicker, MapScreen, MapView, mapsOn } from "./MapView";

// 2.0 message kinds: stickers, GIFs, round video messages, contact cards and locations.

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

export function StickerContent({ m }: { m: Message }) {
  const [pack, setPack] = useState(false);
  const d = m.extra as StickerData | undefined;
  const md = m.media;
  if (!md) return null;
  return (
    <>
      <button
        className="sticker-msg"
        onClick={() => d?.pack && setPack(true)}
        aria-label={m.text || "sticker"}
      >
        {md.kind === "video" ? (
          <video src={mediaUrl(md.id)} autoPlay loop muted playsInline />
        ) : (
          <img src={mediaUrl(md.id)} alt={m.text} loading="lazy" />
        )}
      </button>
      {pack && d && <PackModal id={d.pack} onClose={() => setPack(false)} />}
    </>
  );
}

export function GifContent({ m }: { m: Message }) {
  const md = m.media;
  if (!md) return null;
  return (
    <div className="gif-msg">
      <GifMedia media={md} />
      <span className="gif-tag">GIF</span>
    </div>
  );
}

/** Saves a GIF from a message to my GIFs. */
export function saveGif(m: Message) {
  const d = m.extra as GifData | undefined;
  if (!d) return;
  const s = useApp.getState();
  post(`/api/gifs/${d.id}/save`)
    .then(() => s.toast(s.lang === "fa" ? "به GIFهای شما اضافه شد" : "Added to your GIFs"))
    .catch(fail);
}

/** A round video message: plays silently in a loop; a tap plays it with sound from the start. */
export function RoundContent({ m }: { m: Message }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [loud, setLoud] = useState(false);
  const [p, setP] = useState(0);
  const src = m.localUrl || (m.media?.id ? mediaUrl(m.media.id) : "");
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    // Only plays while on screen.
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) v.play().catch(() => {});
      else {
        v.pause();
        if (!v.muted) {
          v.muted = true;
          setLoud(false);
        }
      }
    });
    io.observe(v);
    return () => io.disconnect();
  }, []);
  const toggle = () => {
    const v = ref.current;
    if (!v) return;
    if (loud) {
      v.muted = true;
      v.loop = true;
      setLoud(false);
      return;
    }
    document
      .querySelectorAll("audio, video")
      .forEach((x) => x !== v && !(x as HTMLMediaElement).muted && (x as HTMLMediaElement).pause());
    v.muted = false;
    v.loop = false;
    v.currentTime = 0;
    v.play().catch(() => {});
    setLoud(true);
  };
  return (
    <button
      className={`round-msg${loud ? " loud" : ""}`}
      onClick={toggle}
      aria-label="video message"
    >
      {src && (
        <video
          ref={ref}
          src={src}
          muted
          loop
          playsInline
          preload="metadata"
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            if (v.duration && isFinite(v.duration)) setP(v.currentTime / v.duration);
          }}
          onEnded={(e) => {
            const v = e.currentTarget;
            v.muted = true;
            v.loop = true;
            setLoud(false);
            v.play().catch(() => {});
          }}
        />
      )}
      <svg className="round-ring" viewBox="0 0 100 100" aria-hidden="true">
        <circle
          cx="50"
          cy="50"
          r="48"
          pathLength={1}
          style={{ strokeDasharray: `${loud ? p : 0} 1` }}
        />
      </svg>
      {!loud && (
        <span className="round-mute">
          <Icon name="speaker" size={12} />
        </span>
      )}
      {m.pending && m.progress !== undefined && (
        <div className="progress">
          <div className="ring" style={{ ["--p" as string]: m.progress }} />
        </div>
      )}
    </button>
  );
}

export function ContactContent({ m }: { m: Message }) {
  const t = useT();
  const d = m.extra as ContactData;
  const meId = useApp((s) => s.me?.id);
  const callsOn = useApp((s) => !!s.config?.callsEnabled);
  return (
    <div className="contact-card">
      <div className="cc-top">
        <Avatar id={d.userId} name={d.name} media={d.avatar} size={44} />
        <div className="grow">
          <b>{d.name}</b>
          <span className="ltr">@{d.username}</span>
        </div>
      </div>
      {d.userId !== meId && (
        <div className="cc-actions">
          <button onClick={() => useApp.getState().openDirect(d.userId)}>
            {t("explore.message")}
          </button>
          {callsOn && (
            <button
              onClick={() =>
                get<User>(`/api/users/${d.userId}`)
                  .then((u) => useCall.getState().start(u, false))
                  .catch(fail)
              }
            >
              {t("call.voice")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Map links that work without the app knowing any map service. */
function mapLinks(lat: number, lng: number) {
  const ll = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  return [
    {
      name: "OpenStreetMap",
      href: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}`,
    },
    { name: "Google Maps", href: `https://www.google.com/maps/search/?api=1&query=${ll}` },
    { name: "Neshan", href: `https://neshan.org/maps/@${ll},16z` },
  ];
}

export function LocationContent({ m }: { m: Message }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const d = m.extra as LocationData;
  const [now, setNow] = useState(Date.now());
  const live = !!d.liveUntil && d.liveUntil > now;
  useEffect(() => {
    if (!d.liveUntil || d.liveUntil < Date.now()) return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [d.liveUntil]);
  // My live location keeps moving while this message is on screen and sharing is on.
  useLiveSharing(m, live && m.senderId === meId);
  const ago = d.updatedAt ? Math.max(0, Math.round((now - d.updatedAt) / 60_000)) : 0;
  const left = live ? Math.max(1, Math.round((d.liveUntil! - now) / 60_000)) : 0;
  const coords = `${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}`;
  const [full, setFull] = useState(false);
  const at = { lat: d.lat, lng: d.lng };
  return (
    <div className={`loc-card${live ? " live" : ""}`}>
      {mapsOn() ? (
        // The real map, from this server; a tap opens it full screen.
        <button
          className="loc-map has-map"
          onClick={() => setFull(true)}
          aria-label={t("map.open")}
        >
          <MapView center={at} pin={at} zoom={15} />
          {live && <span className="loc-pulse" aria-hidden="true" />}
        </button>
      ) : (
        <a
          className="loc-map"
          href={`geo:${d.lat},${d.lng}`}
          onClick={(e) => {
            // Phones open their map app with geo:; computers get a web map.
            if (!/Android|iPhone|iPad/i.test(navigator.userAgent)) {
              e.preventDefault();
              window.open(mapLinks(d.lat, d.lng)[0].href, "_blank", "noopener");
            }
          }}
        >
          <span className="loc-grid" aria-hidden="true" />
          <span className="loc-pin">
            <Icon name="pin" size={20} />
          </span>
          {live && <span className="loc-pulse" aria-hidden="true" />}
        </a>
      )}
      {full && (
        <MapScreen
          title={live ? t("loc.live") : d.title || t("loc.location")}
          at={at}
          links={mapLinks(d.lat, d.lng)}
          onClose={() => setFull(false)}
        />
      )}
      <div className="loc-info">
        <b>{live ? t("loc.live") : d.title || t("loc.location")}</b>
        <span className="ltr">{coords}</span>
        {live ? (
          <span>
            {ago ? t("loc.updatedAgo", { n: num(ago, lang) }) : t("loc.updatedNow")} ·{" "}
            {t("loc.left", { n: num(left, lang) })}
          </span>
        ) : d.liveUntil ? (
          <span>{t("loc.ended")}</span>
        ) : d.acc ? (
          <span>{t("loc.accuracy", { n: num(Math.round(d.acc), lang) })}</span>
        ) : null}
        <div className="loc-links">
          {mapLinks(d.lat, d.lng).map((l) => (
            <a key={l.name} href={l.href} target="_blank" rel="noopener noreferrer">
              {l.name}
            </a>
          ))}
          {live && m.senderId === meId && (
            <button
              onClick={() => put(`/api/messages/${m.id}/location`, { stop: true }).catch(fail)}
            >
              {t("loc.stop")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Sends my position to a live location every half minute while it is shared and on screen. */
function useLiveSharing(m: Message, on: boolean) {
  useEffect(() => {
    if (!on || !navigator.geolocation || m.id < 0) return;
    let last = 0;
    const id = navigator.geolocation.watchPosition(
      (p) => {
        if (Date.now() - last < 30_000) return;
        last = Date.now();
        put(`/api/messages/${m.id}/location`, {
          lat: p.coords.latitude,
          lng: p.coords.longitude,
          acc: p.coords.accuracy,
        }).catch(() => {});
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 20_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [on, m.id]);
}

/** Pick a person to send as a contact card. */
export function ContactPicker({
  onPick,
  onClose,
  title,
  exclude,
}: {
  onPick: (u: User) => void;
  onClose: () => void;
  title?: string;
  /** People who cannot be picked here (left out of the list). */
  exclude?: (u: User) => boolean;
}) {
  const t = useT();
  const chats = useApp((s) => s.chats);
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 250);
  const [found, setFound] = useState<User[]>([]);
  const people = useMemo(
    () =>
      Object.values(chats)
        .filter((c) => c.type === "direct" && !c.saved && c.peer)
        .map((c) => c.peer!)
        .filter(
          (u) => !dq || `${u.displayName} ${u.username}`.toLowerCase().includes(dq.toLowerCase()),
        ),
    [chats, dq],
  );
  useEffect(() => {
    if (dq.trim().length < 2) return setFound([]);
    get<{ users: User[] }>(`/api/search?q=${encodeURIComponent(dq.trim())}`)
      .then((r) => setFound(r.users || []))
      .catch(() => setFound([]));
  }, [dq]);
  const list = [...people, ...found.filter((u) => !people.some((p) => p.id === u.id))].filter(
    (u) => !exclude?.(u),
  );
  return (
    <Modal title={title || t("cc.pick")} onClose={onClose}>
      <SearchField value={q} onChange={setQ} placeholder={t("common.search")} />
      <div className="card-group" style={{ marginTop: 10 }}>
        {list.map((u) => (
          <button className="item" key={u.id} onClick={() => (onPick(u), onClose())}>
            <Avatar id={u.id} name={u.displayName} media={u.avatar} size={36} />
            <div className="grow">
              {u.displayName}
              <div className="muted ltr" style={{ textAlign: "start" }}>
                @{u.username}
              </div>
            </div>
          </button>
        ))}
        {!list.length && <div className="empty-line">{t("cc.none")}</div>}
      </div>
    </Modal>
  );
}

/** Send my location now, or share it live for a while. */
export function LocationPicker({
  onSend,
  onClose,
}: {
  onSend: (loc: { lat: number; lng: number; acc?: number; liveUntil?: number }) => void;
  onClose: () => void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const [pos, setPos] = useState<GeolocationPosition | null>(null);
  const [err, setErr] = useState("");
  const [picking, setPicking] = useState(false);
  const pickOnMap = mapsOn() && (
    <div className="card-group">
      <button className="item" onClick={() => setPicking(true)}>
        <span className="item-icon" style={{ background: "#0a84ff" }}>
          <Icon name="marker" size={17} />
        </span>
        <div className="grow">
          {t("map.pick")}
          <div className="muted">{t("map.pickHint")}</div>
        </div>
      </button>
    </div>
  );
  const picker = picking && (
    <MapPicker
      start={
        pos
          ? { lat: pos.coords.latitude, lng: pos.coords.longitude }
          : { lat: 35.6997, lng: 51.338 } // nothing known yet: Tehran
      }
      onPick={(c) => {
        onSend({ lat: c.lat, lng: c.lng });
        onClose();
      }}
      onClose={() => setPicking(false)}
    />
  );
  useEffect(() => {
    if (!navigator.geolocation) return setErr(t("loc.unsupported"));
    const id = navigator.geolocation.watchPosition(
      setPos,
      (e) => setErr(e.code === 1 ? t("loc.denied") : t("loc.failed")),
      {
        enableHighAccuracy: true,
        timeout: 20_000,
      },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const send = (live = 0) => {
    if (!pos) return;
    onSend({
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      acc: pos.coords.accuracy,
      liveUntil: live || undefined,
    });
    onClose();
  };
  return (
    <Modal title={t("loc.send")} onClose={onClose}>
      {err ? (
        <>
          <div className="form-error">{err}</div>
          {pickOnMap}
        </>
      ) : !pos ? (
        <>
          <div className="loc-wait">
            <span className="spinner" /> {t("loc.finding")}
          </div>
          {pickOnMap}
        </>
      ) : (
        <>
          {mapsOn() && (
            <div className="loc-preview">
              <MapView
                center={{ lat: pos.coords.latitude, lng: pos.coords.longitude }}
                pin={{ lat: pos.coords.latitude, lng: pos.coords.longitude }}
                zoom={16}
              />
            </div>
          )}
          <div className="card-group">
            <button className="item" onClick={() => send()}>
              <span className="item-icon" style={{ background: "#ff3b30" }}>
                <Icon name="pin" size={17} />
              </span>
              <div className="grow">
                {t("loc.current")}
                <div className="muted">
                  {t("loc.accuracy", { n: num(Math.round(pos.coords.accuracy), lang) })}
                </div>
              </div>
            </button>
          </div>
          <div className="section-label">{t("loc.shareLive")}</div>
          <div className="ga-chips">
            {[
              [900, "loc.15m"],
              [3600, "loc.1h"],
              [8 * 3600, "loc.8h"],
            ].map(([s, k]) => (
              <button key={k} onClick={() => send(s as number)}>
                {t(k as "loc.1h")}
              </button>
            ))}
          </div>
          <p className="muted ga-note">{t("loc.liveHint")}</p>
          {pickOnMap}
        </>
      )}
      {picker}
    </Modal>
  );
}
