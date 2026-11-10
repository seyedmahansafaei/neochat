import { Icon } from "../components/Icon";
import { duration, fileSize } from "../format";
import { useT } from "../i18n";
import { trackTitle, usePlayer } from "../player";
import { useApp } from "../store";
import type { Message } from "../types";

/** The music bar under the chat header while an audio file plays. */
export function MusicBar() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const { track, playing, pos, dur } = usePlayer();
  if (!track) return null;
  return (
    <div className="music-bar" role="region" aria-label={t("music.player")}>
      <button
        className="icon-btn"
        onClick={() => usePlayer.getState().prev()}
        aria-label={t("music.prev")}
      >
        <Icon name="back" size={16} className="flip-rtl" />
      </button>
      <button
        className="icon-btn"
        onClick={() => usePlayer.getState().toggle()}
        aria-label={playing ? "pause" : "play"}
      >
        <Icon name={playing ? "pause" : "play"} size={17} filled={!playing} />
      </button>
      <button
        className="icon-btn"
        onClick={() => usePlayer.getState().next()}
        aria-label={t("music.next")}
      >
        <Icon name="forward" size={16} className="flip-rtl" />
      </button>
      <button
        className="grow mb-title"
        onClick={() => {
          useApp.getState().openChat(track.chatId);
          useApp.setState({ jumpTo: { chatId: track.chatId, messageId: track.id } });
        }}
      >
        <b dir="auto">{trackTitle(track)}</b>
        <span>
          {track.sender.displayName} · {duration(pos, lang)}
          {dur ? ` / ${duration(dur, lang)}` : ""}
        </span>
      </button>
      <button
        className="icon-btn"
        onClick={() => usePlayer.getState().stop()}
        aria-label={t("common.close")}
      >
        <Icon name="x" size={16} />
      </button>
      <span className="mb-progress" style={{ width: dur ? `${(pos / dur) * 100}%` : 0 }} />
    </div>
  );
}

/** An audio file in a chat: plays in the music player. */
export function AudioTrack({ m }: { m: Message }) {
  const lang = useApp((s) => s.lang);
  const active = usePlayer((s) => s.track?.id === m.id);
  const playing = usePlayer((s) => s.track?.id === m.id && s.playing);
  const pos = usePlayer((s) => (s.track?.id === m.id ? s.pos : 0));
  const dur = usePlayer((s) => (s.track?.id === m.id ? s.dur : 0));
  return (
    <div className="audio-track">
      <button
        className="pp"
        onClick={() => (active ? usePlayer.getState().toggle() : usePlayer.getState().play(m))}
        aria-label={playing ? "pause" : "play"}
        disabled={!m.media?.id}
      >
        <Icon name={playing ? "pause" : "play"} size={18} filled={!playing} />
      </button>
      <div className="grow">
        <b dir="auto">{trackTitle(m)}</b>
        <span>
          {active && dur
            ? `${duration(pos, lang)} / ${duration(dur, lang)}`
            : m.media
              ? fileSize(m.media.size, lang)
              : ""}
        </span>
        {active && (
          <span
            className="at-bar"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              let f = (e.clientX - r.left) / r.width;
              if (getComputedStyle(e.currentTarget).direction === "rtl") f = 1 - f;
              usePlayer.getState().seek(Math.max(0, Math.min(1, f)) * dur);
            }}
          >
            <i style={{ width: dur ? `${(pos / dur) * 100}%` : 0 }} />
          </span>
        )}
      </div>
    </div>
  );
}
