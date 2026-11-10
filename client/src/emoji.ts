// All emoji for the emoji panel, loaded once from /emoji.json (built from emojibase and the
// Unicode CLDR Persian names), with recents and a remembered skin tone. Works offline once loaded
// (the service worker keeps it).

export interface EmojiRow {
  /** The emoji. */
  e: string;
  /** Tab: 0 smileys & people, 1 animals, 2 food, 3 travel, 4 activities, 5 objects, 6 symbols, 7 flags. */
  g: number;
  /** English words and Persian words, lowercased, for search. */
  en: string;
  fa: string;
  /** Five skin tones (light to dark), when the emoji has them. */
  skins?: string[];
}

export const EMOJI_TABS = ["😀", "🐻", "🍔", "✈️", "⚽", "💡", "❤️", "🏁"];

let data: EmojiRow[] | null = null;
let loading: Promise<EmojiRow[]> | null = null;

export function loadEmoji(): Promise<EmojiRow[]> {
  if (data) return Promise.resolve(data);
  if (!loading)
    loading = fetch("/emoji.json")
      .then((r) => r.json())
      .then((rows: [string, number, string, string, string[]?][]) => {
        data = rows.map(([e, g, en, fa, skins]) => ({ e, g, en, fa: fa.toLowerCase(), skins }));
        return data;
      })
      .catch((err) => {
        loading = null;
        throw err;
      });
  return loading;
}

const RECENT_KEY = "neochat.emoji.recent";
const TONE_KEY = "neochat.emoji.tone";

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private mode: nothing is remembered */
  }
};

export function recentEmoji(): string[] {
  try {
    return JSON.parse(read(RECENT_KEY) || "[]");
  } catch {
    return [];
  }
}

export function rememberEmoji(e: string) {
  const list = [e, ...recentEmoji().filter((x) => x !== e)].slice(0, 32);
  write(RECENT_KEY, JSON.stringify(list));
}

/** -1: no tone (the yellow default); 0..4: light to dark. */
export function skinTone(): number {
  const n = Number(read(TONE_KEY));
  return Number.isInteger(n) && n >= 0 && n <= 4 ? n : -1;
}

export function setSkinTone(n: number) {
  write(TONE_KEY, String(n));
}

export function withTone(row: EmojiRow, tone = skinTone()) {
  return tone >= 0 && row.skins ? row.skins[tone] : row.e;
}

/** Emoji whose English or Persian words start with (or contain) every word of the query. */
export function searchEmoji(rows: EmojiRow[], q: string): EmojiRow[] {
  const words = q.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored: [number, EmojiRow][] = [];
  for (const r of rows) {
    const hay = `${r.en} ${r.fa}`;
    let score = 0;
    let ok = true;
    for (const w of words) {
      const i = hay.indexOf(w);
      if (i < 0) {
        ok = false;
        break;
      }
      score += i === 0 || hay[i - 1] === " " ? 2 : 1;
    }
    if (ok) scored.push([score, r]);
  }
  return scored
    .sort((a, b) => b[0] - a[0])
    .map((x) => x[1])
    .slice(0, 120);
}
