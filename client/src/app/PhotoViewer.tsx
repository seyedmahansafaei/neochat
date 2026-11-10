import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { mediaUrl } from "../api";
import { useDragDismiss } from "../components/dragDismiss";
import { Icon } from "../components/Icon";
import { ZoomImage } from "../components/ZoomImage";
import { useT } from "../i18n";
import { useLayer } from "./nav";

/** A profile, group or channel photo full screen: pinch or double-tap to zoom, drag down to close. */
export function PhotoViewer({
  media,
  title,
  onClose,
}: {
  media: string;
  title?: string;
  onClose: () => void;
}) {
  const t = useT();
  const bg = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const zoomed = useRef(false);
  useLayer(true, onClose);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const drag = useDragDismiss({
    target: () => box.current,
    backdrop: () => bg.current,
    onClose,
    scale: true,
    canStart: (e) => !zoomed.current && !(e.target as HTMLElement).closest("button, .bar"),
  });
  return createPortal(
    <div className="viewer" onClick={(e) => e.target === e.currentTarget && onClose()} {...drag}>
      <div className="viewer-bg" ref={bg} />
      <div className="bar">
        <b style={{ fontSize: 15 }}>{title}</b>
        <button
          className="icon-btn filled"
          onClick={onClose}
          aria-label={t("common.close")}
          style={{ color: "#fff" }}
        >
          <Icon name="x" size={20} />
        </button>
      </div>
      <div className="viewer-media" ref={box}>
        <ZoomImage src={mediaUrl(media)} alt={title || ""} onTap={onClose} zoomed={zoomed} />
      </div>
    </div>,
    document.body,
  );
}
