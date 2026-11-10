import { useState, type ReactNode } from "react";
import type { Entity } from "./types";

// Formatted text, like Telegram: the text stays plain and "entities" mark ranges of it (offsets in
// UTF-16 units, which is how JavaScript counts). In the message box people type light markers,
// which become entities on sending:
//   **bold**  __italic__  ++underline++  ~~strike~~  ||spoiler||  `code`  ```block```
//   [label](https://link)   and lines that start with "> " are a quote.

const PAIRS: [string, Entity["t"]][] = [
  ["**", "b"],
  ["__", "i"],
  ["++", "u"],
  ["~~", "s"],
  ["||", "sp"],
];
const linkRe = /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/;

/** Typed markers → plain text with entities. Text without markers comes back unchanged. */
export function parseMarkup(input: string): { text: string; entities: Entity[] } {
  let out = "";
  const ents: Entity[] = [];
  const open = new Map<string, number>();
  let i = 0;
  while (i < input.length) {
    if (input.startsWith("```", i)) {
      const end = input.indexOf("```", i + 3);
      if (end > i + 3) {
        const body = input
          .slice(i + 3, end)
          .replace(/^\n/, "")
          .replace(/\n$/, "");
        if (body) {
          ents.push({ t: "pre", o: out.length, l: body.length });
          out += body;
        }
        i = end + 3;
        continue;
      }
    }
    if (input[i] === "`") {
      const end = input.indexOf("`", i + 1);
      if (end > i + 1 && !input.slice(i + 1, end).includes("\n")) {
        const body = input.slice(i + 1, end);
        ents.push({ t: "code", o: out.length, l: body.length });
        out += body;
        i = end + 1;
        continue;
      }
    }
    if (input[i] === "[") {
      const m = linkRe.exec(input.slice(i));
      if (m) {
        ents.push({ t: "link", o: out.length, l: m[1].length, u: m[2] });
        out += m[1];
        i += m[0].length;
        continue;
      }
    }
    let matched = false;
    for (const [mark, t] of PAIRS) {
      if (!input.startsWith(mark, i)) continue;
      const start = open.get(mark);
      if (start !== undefined) {
        if (out.length > start) ents.push({ t, o: start, l: out.length - start });
        open.delete(mark);
        i += mark.length;
        matched = true;
      } else if (input.indexOf(mark, i + mark.length + 1) > 0) {
        open.set(mark, out.length);
        i += mark.length;
        matched = true;
      }
      break;
    }
    if (matched) continue;
    out += input[i];
    i++;
  }
  // Quotes: consecutive lines starting with "> " (the marker goes, later ranges shift back).
  const lines = out.split("\n");
  let pos = 0;
  let quoteStart = -1;
  let quoteLines = 0;
  const shift = (at: number, n: number) => {
    for (const e of ents) {
      if (e.o >= at + n) e.o -= n;
      else if (e.o + e.l > at) e.l = Math.max(0, e.l - n);
    }
  };
  const closeQuote = (end: number) => {
    if (quoteStart >= 0 && end > quoteStart)
      ents.push({ t: quoteLines > 4 ? "qx" : "q", o: quoteStart, l: end - quoteStart });
    quoteStart = -1;
    quoteLines = 0;
  };
  let text = "";
  lines.forEach((line, n) => {
    const isQuote = line.startsWith("> ");
    if (isQuote) {
      if (quoteStart < 0) quoteStart = text.length;
      quoteLines++;
      shift(pos, 2);
      line = line.slice(2);
    } else closeQuote(text.length > 0 ? text.length - 1 : 0);
    text += line + (n < lines.length - 1 ? "\n" : "");
    pos = text.length;
  });
  closeQuote(text.endsWith("\n") ? text.length - 1 : text.length);
  return { text, entities: ents.filter((e) => e.l > 0).sort((a, b) => a.o - b.o) };
}

const MARK: Partial<Record<Entity["t"], string>> = {
  b: "**",
  i: "__",
  u: "++",
  s: "~~",
  sp: "||",
  code: "`",
};

/** Entities → markers again, so a formatted message can be edited in the plain message box. */
export function toMarkup(text: string, entities?: Entity[]): string {
  if (!entities?.length) return text;
  const ins: { at: number; s: string; end: boolean }[] = [];
  for (const e of entities) {
    if (e.t === "link") {
      ins.push({ at: e.o, s: "[", end: false });
      ins.push({ at: e.o + e.l, s: `](${e.u})`, end: true });
    } else if (e.t === "pre") {
      ins.push({ at: e.o, s: "```\n", end: false });
      ins.push({ at: e.o + e.l, s: "\n```", end: true });
    } else if (e.t === "q" || e.t === "qx") {
      ins.push({ at: e.o, s: "> ", end: false });
      for (let k = e.o; k < e.o + e.l; k++)
        if (text[k] === "\n") ins.push({ at: k + 1, s: "> ", end: false });
    } else if (MARK[e.t]) {
      ins.push({ at: e.o, s: MARK[e.t]!, end: false });
      ins.push({ at: e.o + e.l, s: MARK[e.t]!, end: true });
    }
  }
  // Closing markers before opening ones at the same place, so ranges stay nested.
  ins.sort((a, b) => b.at - a.at || Number(a.end) - Number(b.end));
  let out = text;
  for (const x of ins) out = out.slice(0, x.at) + x.s + out.slice(x.at);
  return out;
}

function Spoiler({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState(false);
  return (
    <span
      className={`spoiler${shown ? " shown" : ""}`}
      onClick={(e) => {
        if (shown) return;
        e.stopPropagation();
        setShown(true);
      }}
    >
      {children}
    </span>
  );
}

function LongQuote({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <blockquote
      className={`rq expandable${open ? " open" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        setOpen(!open);
      }}
    >
      {children}
    </blockquote>
  );
}

/** Renders text with its entities; plain stretches still get auto-links and @mentions. */
export function renderRich(
  text: string,
  entities: Entity[] | undefined,
  plain: (s: string) => ReactNode[],
): ReactNode[] {
  if (!entities?.length) return plain(text);
  const blocks = entities
    .filter((e) => e.t === "pre" || e.t === "q" || e.t === "qx")
    .sort((a, b) => a.o - b.o);
  const inline = entities.filter((e) => !(e.t === "pre" || e.t === "q" || e.t === "qx"));
  const out: ReactNode[] = [];
  let at = 0;
  const pushInline = (from: number, to: number, key: string) => {
    if (to <= from) return;
    const cuts = new Set([from, to]);
    for (const e of inline) {
      if (e.o > from && e.o < to) cuts.add(e.o);
      if (e.o + e.l > from && e.o + e.l < to) cuts.add(e.o + e.l);
    }
    const points = [...cuts].sort((a, b) => a - b);
    for (let k = 0; k < points.length - 1; k++) {
      const a = points[k];
      const b = points[k + 1];
      const seg = text.slice(a, b);
      const on = inline.filter((e) => e.o <= a && e.o + e.l >= b);
      let node: ReactNode = on.some((e) => e.t === "link" || e.t === "code") ? seg : plain(seg);
      const has = (t: Entity["t"]) => on.find((e) => e.t === t);
      if (has("code")) node = <code className="rc">{node}</code>;
      if (has("s")) node = <del>{node}</del>;
      if (has("u")) node = <u>{node}</u>;
      if (has("i")) node = <em>{node}</em>;
      if (has("b")) node = <strong>{node}</strong>;
      const link = has("link");
      if (link)
        node = (
          <a href={link.u} target="_blank" rel="noopener noreferrer">
            {node}
          </a>
        );
      if (has("sp")) node = <Spoiler>{node}</Spoiler>;
      out.push(<span key={`${key}-${a}`}>{node}</span>);
    }
  };
  blocks.forEach((b, n) => {
    if (b.o < at) return; // overlapping blocks: the first wins
    // The line break before a block belongs to the block too.
    pushInline(at, text[b.o - 1] === "\n" && b.o - 1 >= at ? b.o - 1 : b.o, `t${n}`);
    const inner: ReactNode[] = [];
    const saved = out.length;
    pushInline(b.o, b.o + b.l, `b${n}`);
    inner.push(...out.splice(saved));
    if (b.t === "pre")
      out.push(
        <pre key={`p${n}`} className="rpre">
          {text.slice(b.o, b.o + b.l)}
        </pre>,
      );
    else if (b.t === "qx") out.push(<LongQuote key={`q${n}`}>{inner}</LongQuote>);
    else
      out.push(
        <blockquote key={`q${n}`} className="rq">
          {inner}
        </blockquote>,
      );
    at = b.o + b.l;
    // The line break after a block belongs to the block.
    if (text[at] === "\n") at++;
  });
  pushInline(at, text.length, "end");
  return out;
}
