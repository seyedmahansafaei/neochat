import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { useT } from "../i18n";
import { useApp } from "../store";
import { useLayer } from "./nav";

// The in-app map: square tiles from this server (it fetches and keeps them, see server/map.go),
// laid out with the Web Mercator projection every web map uses. Drag to move, wheel, pinch, double
// tap or the buttons to zoom. Small enough to need no map library.

const TILE = 256;

/** The red map marker; its tip is the exact point. */
function Marker({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size * 1.3} viewBox="0 0 24 31" aria-hidden="true">
      <path
        d="M12 30.5S1.5 19.6 1.5 11.8a10.5 10.5 0 0 1 21 0C22.5 19.6 12 30.5 12 30.5Z"
        fill="#ff3b30"
        stroke="#fff"
        strokeWidth="1.6"
      />
      <circle cx="12" cy="11.6" r="4" fill="#fff" />
    </svg>
  );
}
const MIN_Z = 3;
const MAX_Z = 19;

const worldX = (lng: number, z: number) => ((lng + 180) / 360) * TILE * 2 ** z;
const worldY = (lat: number, z: number) => {
  const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * TILE * 2 ** z;
};
const lngOf = (x: number, z: number) => (x / (TILE * 2 ** z)) * 360 - 180;
const latOf = (y: number, z: number) => {
  const n = Math.PI - (2 * Math.PI * y) / (TILE * 2 ** z);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
};

export const mapsOn = () => useApp.getState().config?.mapsEnabled !== false;

export interface LatLng {
  lat: number;
  lng: number;
}

export function MapView({
  center,
  pin,
  zoom = 15,
  interactive,
  onMove,
  className = "",
}: {
  /** Where the map opens (and follows while the person has not moved it). */
  center: LatLng;
  /** The red pin; none in pick mode, where the middle of the map is the choice. */
  pin?: LatLng | null;
  zoom?: number;
  interactive?: boolean;
  /** Pick mode: the middle of the map whenever it stops moving. */
  onMove?: (c: LatLng) => void;
  className?: string;
}) {
  const t = useT();
  const osm = useApp((s) => !!s.config?.mapOSM);
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState(() => ({
    z: zoom,
    x: worldX(center.lng, zoom),
    y: worldY(center.lat, zoom),
  }));
  const moved = useRef(false);
  const drag = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinch = useRef(0);
  const lastTap = useRef(0);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A live location keeps moving: the map follows until the person moves it themselves.
  useEffect(() => {
    if (moved.current) return;
    setView((v) => ({ ...v, x: worldX(center.lng, v.z), y: worldY(center.lat, v.z) }));
  }, [center.lat, center.lng]);

  const report = (v: typeof view) => onMove?.({ lat: latOf(v.y, v.z), lng: lngOf(v.x, v.z) });
  const zoomTo = (z: number) =>
    setView((v) => {
      const nz = Math.max(MIN_Z, Math.min(MAX_Z, z));
      if (nz === v.z) return v;
      const k = 2 ** (nz - v.z);
      const next = { z: nz, x: v.x * k, y: v.y * k };
      report(next);
      return next;
    });

  const n = 2 ** view.z;
  const left = view.x - size.w / 2;
  const top = view.y - size.h / 2;
  const tiles: { key: string; src: string; x: number; y: number }[] = [];
  if (size.w && size.h) {
    for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + size.h) / TILE); ty++) {
      if (ty < 0 || ty >= n) continue;
      for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + size.w) / TILE); tx++) {
        const wx = ((tx % n) + n) % n;
        tiles.push({
          key: `${view.z}/${tx}/${ty}`,
          src: `/map/${view.z}/${wx}/${ty}`,
          x: tx * TILE - left,
          y: ty * TILE - top,
        });
      }
    }
  }
  const pinAt = pin && {
    x: worldX(pin.lng, view.z) - left,
    y: worldY(pin.lat, view.z) - top,
  };

  const handlers = interactive
    ? {
        onPointerDown: (e: React.PointerEvent) => {
          if ((e.target as HTMLElement).closest("button, a")) return;
          (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
          drag.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (drag.current.size === 2) {
            const [a, b] = [...drag.current.values()];
            pinch.current = Math.hypot(a.x - b.x, a.y - b.y);
          }
          const now = Date.now();
          if (drag.current.size === 1 && now - lastTap.current < 300) zoomTo(view.z + 1);
          lastTap.current = now;
        },
        onPointerMove: (e: React.PointerEvent) => {
          const p = drag.current.get(e.pointerId);
          if (!p) return;
          if (drag.current.size === 2) {
            drag.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
            const [a, b] = [...drag.current.values()];
            const d = Math.hypot(a.x - b.x, a.y - b.y);
            if (pinch.current && Math.abs(Math.log2(d / pinch.current)) >= 0.6) {
              zoomTo(view.z + (d > pinch.current ? 1 : -1));
              pinch.current = d;
            }
            return;
          }
          const dx = e.clientX - p.x;
          const dy = e.clientY - p.y;
          drag.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          moved.current = true;
          setView((v) => ({
            ...v,
            x: v.x - dx,
            y: Math.max(0, Math.min(TILE * 2 ** v.z, v.y - dy)),
          }));
        },
        onPointerUp: (e: React.PointerEvent) => {
          drag.current.delete(e.pointerId);
          if (drag.current.size < 2) pinch.current = 0;
          if (!drag.current.size) report(view);
        },
        onPointerCancel: (e: React.PointerEvent) => drag.current.delete(e.pointerId),
        onWheel: (e: React.WheelEvent) => {
          moved.current = true;
          zoomTo(view.z + (e.deltaY < 0 ? 1 : -1));
        },
      }
    : {};

  return (
    <div
      ref={box}
      className={`map-view${interactive ? " interactive" : ""} ${className}`}
      {...handlers}
    >
      {tiles.map((tl) => (
        <img
          key={tl.key}
          className="map-tile"
          src={tl.src}
          alt=""
          draggable={false}
          style={{ transform: `translate(${tl.x}px, ${tl.y}px)` }}
        />
      ))}
      {pinAt && (
        <span className="map-pin" style={{ transform: `translate(${pinAt.x}px, ${pinAt.y}px)` }}>
          <Marker size={30} />
        </span>
      )}
      {onMove && (
        <span className="map-pin center" aria-hidden="true">
          <Marker />
        </span>
      )}
      {interactive && (
        <div className="map-zoom">
          <button onClick={() => zoomTo(view.z + 1)} aria-label={t("map.zoomIn")}>
            <Icon name="plus" size={18} />
          </button>
          <button onClick={() => zoomTo(view.z - 1)} aria-label={t("map.zoomOut")}>
            <Icon name="minus" size={18} />
          </button>
          {pin && (
            <button
              onClick={() => {
                moved.current = false;
                setView((v) => ({ ...v, x: worldX(pin.lng, v.z), y: worldY(pin.lat, v.z) }));
              }}
              aria-label={t("map.center")}
            >
              <Icon name="marker" size={17} />
            </button>
          )}
        </div>
      )}
      {osm && <span className="map-credit">© OpenStreetMap</span>}
    </div>
  );
}

/** A location full screen: the map to move around, and the outside map apps to open it in. */
export function MapScreen({
  title,
  at,
  links,
  onClose,
}: {
  title: string;
  at: LatLng;
  links: { name: string; href: string }[];
  onClose: () => void;
}) {
  const t = useT();
  useLayer(true, onClose);
  return createPortal(
    <div className="map-screen" role="dialog" aria-label={title}>
      <header className="map-head">
        <button className="icon-btn" onClick={onClose} aria-label={t("common.back")}>
          <Icon name="back" size={22} className="flip-rtl" />
        </button>
        <b className="grow">{title}</b>
      </header>
      <MapView center={at} pin={at} zoom={16} interactive />
      <footer className="map-foot">
        <span className="ltr">
          {at.lat.toFixed(5)}, {at.lng.toFixed(5)}
        </span>
        <div className="map-links">
          {links.map((l) => (
            <a key={l.name} href={l.href} target="_blank" rel="noopener noreferrer">
              {l.name}
            </a>
          ))}
        </div>
      </footer>
    </div>,
    document.body,
  );
}

/** Choosing a place by moving the map under a pin (also where the phone cannot tell its position). */
export function MapPicker({
  start,
  onPick,
  onClose,
}: {
  start: LatLng;
  onPick: (c: LatLng) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [at, setAt] = useState(start);
  useLayer(true, onClose);
  return createPortal(
    <div className="map-screen" role="dialog" aria-label={t("map.pick")}>
      <header className="map-head">
        <button className="icon-btn" onClick={onClose} aria-label={t("common.back")}>
          <Icon name="back" size={22} className="flip-rtl" />
        </button>
        <b className="grow">{t("map.pick")}</b>
      </header>
      <MapView center={start} zoom={16} interactive onMove={setAt} />
      <footer className="map-foot">
        <span className="ltr">
          {at.lat.toFixed(5)}, {at.lng.toFixed(5)}
        </span>
        <button className="btn btn-primary" onClick={() => onPick(at)}>
          <Icon name="marker" size={16} />
          {t("map.sendThis")}
        </button>
      </footer>
    </div>,
    document.body,
  );
}
