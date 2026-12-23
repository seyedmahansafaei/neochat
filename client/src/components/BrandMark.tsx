/** The brand's mark, piece by piece (the same drawing as public/icon.svg, on a 512 grid). */
const PIECES: { d: string; c: string[] }[] = [
  {
    d: "M187.8 86.5L187.8 191.1C178.8 188.3 172.2 181.7 172.2 174.1L172.2 103.6C172.2 96 178.8 89.4 187.8 86.5Z",
    c: ["#68dcc6", "#52a3dc"],
  },
  {
    d: "M217.9 114L217.9 212.4C208.9 209.6 202.3 203 202.3 195.4L202.3 131C202.3 123.4 208.9 116.8 217.9 114Z",
    c: ["#68dcc6", "#52a3dc"],
  },
  {
    d: "M248.4 131L248.4 195.4L232.8 195.4L232.8 148.1C232.8 140.5 239.4 133.9 248.4 131Z",
    c: ["#68dcc6", "#52a3dc"],
  },
  {
    d: "M279 153.7L279 195.4L263.3 195.4L263.3 170.8C263.3 163.2 270 156.6 279 153.7Z",
    c: ["#68dcc6", "#52a3dc"],
  },
  {
    d: "M309.7 170.8L309.7 195.4L294.1 195.4L294.1 187.8C294.1 180.3 300.7 173.6 309.7 170.8Z",
    c: ["#68dcc6", "#52a3dc"],
  },
  {
    d: "M234 201.8L318.7 201.8C331 201.8 339.6 212 339.6 224.3L339.6 289.1C334.8 271.1 323.5 261.7 306.4 261.7L252 261.7C240.6 261.7 234 253.6 234 242.3Z",
    c: ["#64dec4", "#5fd0c8", "#50aede"],
  },
  {
    d: "M309.3 274L309.3 316.1C309.3 327.5 302.6 335.1 291.3 335.1L256.7 335.1C244.4 335.1 237.3 339.8 233.5 349.7L233.5 297.2C233.5 283.5 243 274 256.7 274Z",
    c: ["#4798e0", "#2244c8", "#3b249c"],
  },
  {
    d: "M217.9 237.5L217.9 375.8C208.9 372.9 202.3 366.3 202.3 358.7L202.3 254.6C202.3 247 208.9 240.4 217.9 237.5Z",
    c: ["#4798e0", "#2244c8", "#3b249c"],
  },
  {
    d: "M248.4 351.2L248.4 399C239.4 396.1 232.8 389.5 232.8 381.9L232.8 368.2C232.8 360.6 239.4 354 248.4 351.2Z",
    c: ["#4a72d8", "#3b249c"],
  },
  {
    d: "M279 344.5L279 425C270 422.2 263.3 415.5 263.3 408L263.3 361.6C263.3 354 270 347.4 279 344.5Z",
    c: ["#4a72d8", "#3b249c"],
  },
];

/** The color the built-in mark keeps its own colors for; any other brand color tints it. */
const OWN = "#00a388";

/** Whether the mark is shown in its own colors with this brand color. */
export const ownColors = (accent?: string) => !accent || accent.toLowerCase() === OWN;

/** The mark without its tile; each piece can be moved on its own (class "bm", --i). */
export function BrandMark({ size, accent }: { size: number; accent?: string }) {
  const own = ownColors(accent);
  return (
    <svg
      className="brand-mark"
      width={size}
      height={size}
      viewBox="76 76 360 360"
      aria-hidden="true"
    >
      <defs>
        {PIECES.map((p, i) => (
          <linearGradient key={i} id={`bm${i}`} x1="0" y1="0" x2="0" y2="1">
            {p.c.map((c, k) => (
              <stop key={k} offset={k / (p.c.length - 1)} stopColor={c} />
            ))}
          </linearGradient>
        ))}
      </defs>
      {PIECES.map((p, i) => (
        <path
          key={i}
          className="bm"
          style={{ "--i": i } as React.CSSProperties}
          d={p.d}
          fill={own ? `url(#bm${i})` : "currentColor"}
        />
      ))}
    </svg>
  );
}
