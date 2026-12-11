/** Colour in OKLab, where the sky's ramps are mixed so a blend of two hours never goes grey or muddy. */
export type Lab = readonly [l: number, a: number, b: number];

const toLinear = (u: number) => (u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
const toGamma = (u: number) => (u <= 0.0031308 ? 12.92 * u : 1.055 * u ** (1 / 2.4) - 0.055);

export function lab(hex: string): Lab {
  const n = parseInt(hex.slice(1, 7), 16);
  const r = toLinear(((n >> 16) & 255) / 255);
  const g = toLinear(((n >> 8) & 255) / 255);
  const b = toLinear((n & 255) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

function linear([L, a, b]: Lab): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}

/** Two hex digits for a value from 0 to 1. */
const digits = (u: number) =>
  Math.round(Math.min(1, Math.max(0, u)) * 255)
    .toString(16)
    .padStart(2, "0");

/** `#rrggbb`, or `#rrggbbaa` with `alpha` below 1. */
export function hex(c: Lab, alpha = 1): string {
  const [r, g, b] = linear(c);
  return `#${digits(toGamma(r))}${digits(toGamma(g))}${digits(toGamma(b))}${alpha >= 1 ? "" : digits(alpha)}`;
}

/** WCAG relative luminance. */
export function luminance(c: Lab): number {
  const [r, g, b] = linear(c);
  const clamp = (u: number) => Math.min(1, Math.max(0, u));
  return 0.2126 * clamp(r) + 0.7152 * clamp(g) + 0.0722 * clamp(b);
}

export const contrast = (a: Lab, b: Lab) => {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

export const mix = (a: Lab, b: Lab, t: number): Lab => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** `c` with lightness `l` and its chroma scaled. */
export const tone = (c: Lab, l: number, chroma = 1): Lab => [l, c[1] * chroma, c[2] * chroma];

/** `c` darkened (or lightened) just enough for its luminance to sit at or under (over) `limit`, keeping its hue. */
export function bound(c: Lab, limit: number, side: "under" | "over"): Lab {
  const now = luminance(c);
  if (side === "under" ? now <= limit : now >= limit) return c;
  let lo = side === "under" ? 0 : c[0];
  let hi = side === "under" ? c[0] : 1;
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) / 2;
    // Past the gamut's edge chroma only clips, so it eases off as a colour is pushed toward white.
    const k = side === "over" ? 1 - 0.55 * Math.max(0, (mid - c[0]) / (1 - c[0] + 1e-6)) : 1;
    if (luminance(tone(c, mid, k)) > limit) hi = mid;
    else lo = mid;
  }
  const l = side === "under" ? lo : hi;
  return tone(c, l, side === "over" ? 1 - 0.55 * Math.max(0, (l - c[0]) / (1 - c[0] + 1e-6)) : 1);
}

export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (lo: number, hi: number, x: number) => {
  const t = clamp((x - lo) / (hi - lo));
  return t * t * (3 - 2 * t);
};

/** A table of rows keyed by their first number, read at `x`: numbers interpolate, colours mix in OKLab. */
export function keyed<T extends readonly (number | Lab)[]>(rows: readonly (readonly [number, ...T])[], x: number): T {
  let i = 0;
  while (i < rows.length - 2 && x > rows[i + 1]![0]) i++;
  const a = rows[i]!;
  const b = rows[Math.min(rows.length - 1, i + 1)]!;
  const t = b[0] === a[0] ? 0 : clamp((x - a[0]) / (b[0] - a[0]));
  return a.slice(1).map((v, k) => {
    const w = b[k + 1]!;
    return typeof v === "number" ? lerp(v, w as number, t) : mix(v, w as Lab, t);
  }) as unknown as T;
}
