export type Rgba = {
  r: number;
  g: number;
  b: number;
  a: number;
};

export interface OklchColor {
  l: number;
  c: number;
  h: number;
}

type Oklcha = OklchColor & { a: number };

const NAMED: Record<string, Rgba> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  black: { r: 0, g: 0, b: 0, a: 1 },
};
// The rest of CSS's named colours (`red`, `rebeccapurple`, …), as `name:rrggbb`.
for (const pair of (
  "aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc " +
  "bisque:ffe4c4 blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a burlywood:deb887 " +
  "cadetblue:5f9ea0 chartreuse:7fff00 chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed " +
  "cornsilk:fff8dc crimson:dc143c cyan:00ffff darkblue:00008b darkcyan:008b8b darkgoldenrod:b8860b " +
  "darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b darkmagenta:8b008b " +
  "darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a " +
  "darkseagreen:8fbc8f darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f " +
  "darkturquoise:00ced1 darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff dimgray:696969 " +
  "dimgrey:696969 dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 " +
  "fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 " +
  "green:008000 greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c " +
  "indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 lawngreen:7cfc00 " +
  "lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff " +
  "lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 " +
  "lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa " +
  "lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 " +
  "lime:00ff00 limegreen:32cd32 linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa " +
  "mediumblue:0000cd mediumorchid:ba55d3 mediumpurple:9370db mediumseagreen:3cb371 " +
  "mediumslateblue:7b68ee mediumspringgreen:00fa9a mediumturquoise:48d1cc mediumvioletred:c71585 " +
  "midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead " +
  "navy:000080 oldlace:fdf5e6 olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 " +
  "orchid:da70d6 palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093 " +
  "papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6 " +
  "purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f royalblue:4169e1 " +
  "saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee " +
  "sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd slategray:708090 slategrey:708090 " +
  "snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8 " +
  "tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 whitesmoke:f5f5f5 yellow:ffff00 " +
  "yellowgreen:9acd32"
).trim().split(" ")) {
  const [name, hex] = pair.split(":");
  const v = Number.parseInt(hex, 16);
  NAMED[name] = { r: v >> 16, g: (v >> 8) & 255, b: v & 255, a: 1 };
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, v));
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function parseHex(input: string): Rgba | null {
  let start = 1;
  let end = input.length;
  while (start < end && input.charCodeAt(start) <= 32) start++;
  while (end > start && input.charCodeAt(end - 1) <= 32) end--;
  const len = end - start;
  let r: number,
    g: number,
    b: number,
    a = 255;
  if (len === 3 || len === 4) {
    const n0 = hexNibble(input.charCodeAt(start));
    const n1 = hexNibble(input.charCodeAt(start + 1));
    const n2 = hexNibble(input.charCodeAt(start + 2));
    if ((n0 | n1 | n2) < 0) return null;
    r = (n0 << 4) | n0;
    g = (n1 << 4) | n1;
    b = (n2 << 4) | n2;
    if (len === 4) {
      const n3 = hexNibble(input.charCodeAt(start + 3));
      if (n3 < 0) return null;
      a = (n3 << 4) | n3;
    }
  } else if (len === 6 || len === 8) {
    const n0 = hexNibble(input.charCodeAt(start));
    const n1 = hexNibble(input.charCodeAt(start + 1));
    const n2 = hexNibble(input.charCodeAt(start + 2));
    const n3 = hexNibble(input.charCodeAt(start + 3));
    const n4 = hexNibble(input.charCodeAt(start + 4));
    const n5 = hexNibble(input.charCodeAt(start + 5));
    if ((n0 | n1 | n2 | n3 | n4 | n5) < 0) return null;
    r = (n0 << 4) | n1;
    g = (n2 << 4) | n3;
    b = (n4 << 4) | n5;
    if (len === 8) {
      const n6 = hexNibble(input.charCodeAt(start + 6));
      const n7 = hexNibble(input.charCodeAt(start + 7));
      if ((n6 | n7) < 0) return null;
      a = (n6 << 4) | n7;
    }
  } else {
    return null;
  }
  return { r, g, b, a: a / 255 };
}

function parseChannel(token: string): number | null {
  const t = token.trim();
  if (!t) return null;
  if (t.endsWith("%")) {
    const pct = Number.parseFloat(t.slice(0, -1));
    return Number.isFinite(pct) ? clampByte((pct / 100) * 255) : null;
  }
  const n = Number.parseFloat(t);
  return Number.isFinite(n) ? clampByte(n) : null;
}

function parseAlpha(token: string | undefined): number {
  if (token === undefined) return 1;
  const t = token.trim();
  if (t.endsWith("%")) {
    const pct = Number.parseFloat(t.slice(0, -1));
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 1;
  }
  const n = Number.parseFloat(t);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
}

function parseRgbFunction(input: string): Rgba | null {
  const match = input.trim().match(/^rgba?\((.+)\)$/i);
  if (!match) return null;
  const body = match[1].replace(/\s*\/\s*/g, ",");
  const parts = body.split(/[,\s]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const r = parseChannel(parts[0]);
  const g = parseChannel(parts[1]);
  const b = parseChannel(parts[2]);
  if (r === null || g === null || b === null) return null;
  return { r, g, b, a: parseAlpha(parts[3]) };
}

/** A number, a percentage of `pct100` (what 100% means for it), or `none` (0). */
function parseNumber(token: string | undefined, pct100: number): number | null {
  if (token === undefined) return null;
  const t = token.trim().toLowerCase();
  if (t === "none") return 0;
  if (t.endsWith("%")) {
    const pct = Number.parseFloat(t.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * pct100 : null;
  }
  const n = Number.parseFloat(t);
  return Number.isFinite(n) && /^[-+.\d]/u.test(t) ? n : null;
}

/** An angle in degrees (`deg`, `rad`, `grad`, `turn` or a bare number). */
function parseHue(token: string | undefined): number | null {
  if (token === undefined) return null;
  const t = token.trim().toLowerCase();
  if (t === "none") return 0;
  const n = Number.parseFloat(t);
  if (!Number.isFinite(n)) return null;
  if (t.endsWith("grad")) return n * 0.9;
  if (t.endsWith("rad")) return (n * 180) / Math.PI;
  if (t.endsWith("turn")) return n * 360;
  return n;
}

/** `hsl()`, `hwb()`, `oklch()` and `oklab()`, in either comma or space syntax. */
function parseColorFunction(input: string): Rgba | null {
  const match = input.trim().match(/^(hsla?|hwb|oklch|oklab)\((.+)\)$/iu);
  if (!match) return null;
  const fn = match[1].toLowerCase();
  const parts = match[2].replace(/\s*\/\s*/gu, ",").split(/[,\s]+/u).filter(Boolean);
  if (parts.length < 3) return null;
  const a = parseAlpha(parts[3]);
  const rgb = (r: number, g: number, b: number): Rgba => ({ r: clampByte(r * 255), g: clampByte(g * 255), b: clampByte(b * 255), a });
  if (fn === "oklch" || fn === "oklab") {
    const l = parseNumber(parts[0], 1);
    if (l === null) return null;
    const L = parts[0].trim().endsWith("%") ? l : l > 1 ? l / 100 : l;
    if (fn === "oklch") {
      const c = parseNumber(parts[1], 0.4);
      const h = parseHue(parts[2]);
      if (c === null || h === null) return null;
      const o = oklchToRgb({ l: L, c: Math.max(0, c), h });
      return rgb(o.r, o.g, o.b);
    }
    const x = parseNumber(parts[1], 0.4);
    const y = parseNumber(parts[2], 0.4);
    if (x === null || y === null) return null;
    const o = oklchToRgb({ l: L, c: Math.hypot(x, y), h: (Math.atan2(y, x) * 180) / Math.PI });
    return rgb(o.r, o.g, o.b);
  }
  const h = parseHue(parts[0]);
  const p = parseNumber(parts[1], 100);
  const q = parseNumber(parts[2], 100);
  if (h === null || p === null || q === null) return null;
  const hue = (((h % 360) + 360) % 360) / 360;
  const chan = (n: number, s: number, l: number) => {
    const k = (n + hue * 12) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  const s1 = Math.max(0, Math.min(1, p / 100));
  const l1 = Math.max(0, Math.min(1, q / 100));
  if (fn === "hwb") {
    // hwb(h w b): the pure hue, whitened by w and blackened by b.
    if (s1 + l1 >= 1) {
      const g = s1 / (s1 + l1);
      return rgb(g, g, g);
    }
    const f = (n: number) => chan(n, 1, 0.5) * (1 - s1 - l1) + s1;
    return rgb(f(0), f(8), f(4));
  }
  return rgb(chan(0, s1, l1), chan(8, s1, l1), chan(4, s1, l1));
}

export function parseColor(input: string | null | undefined): Rgba | null {
  if (!input) return null;
  const s = input.trim();
  const named = NAMED[s.toLowerCase()];
  if (named) return { ...named };
  if (s.startsWith("#")) return parseHex(s);
  return parseRgbFunction(s) ?? parseColorFunction(s);
}

export function parseColorOr(
  input: string | null | undefined,
  fallback: Rgba = { r: 128, g: 128, b: 128, a: 1 },
): Rgba {
  return parseColor(input) ?? { ...fallback };
}

const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

function byteHex(v: number): string {
  return HEX_BYTE[Math.round(clampByte(v))]!;
}

export function formatColor(c: Rgba): string {
  const r = Math.round(clampByte(c.r));
  const g = Math.round(clampByte(c.g));
  const b = Math.round(clampByte(c.b));
  if (c.a >= 1) return `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;
  const a = Math.round(Math.max(0, c.a) * 10000) / 10000;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function toHex(c: Rgba): string {
  return `#${byteHex(c.r)}${byteHex(c.g)}${byteHex(c.b)}`;
}

export function withAlpha(color: string, alpha: number): string {
  const c = parseColorOr(color);
  return formatColor({ ...c, a: c.a * Math.max(0, Math.min(1, alpha)) });
}

function linearToSrgb(c: number): number {
  if (c <= 0.0031308) return c * 12.92;
  return 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function srgbToLinear(c: number): number {
  if (c <= 0.04045) return c / 12.92;
  return Math.pow((c + 0.055) / 1.055, 2.4);
}

export function rgbToOklch(r: number, g: number, b: number): OklchColor {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l_ = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m_ = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s_ = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

  const l = Math.cbrt(l_);
  const m = Math.cbrt(m_);
  const s = Math.cbrt(s_);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bOk = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  const C = Math.sqrt(a * a + bOk * bOk);
  let H = Math.atan2(bOk, a) * (180 / Math.PI);
  if (H < 0) H += 360;

  return { l: L, c: C, h: H };
}

/**
 * Chromium clips an out-of-gamut `oklch()` value per channel rather than
 * gamut-mapping it as CSS Color 4 describes.
 */
export function oklchToRgb(oklch: OklchColor): {
  r: number;
  g: number;
  b: number;
} {
  const { l: L, c: C, h: H } = oklch;

  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);

  const l = L + 0.3963377774 * a + 0.2158037573 * b;
  const m = L - 0.1055613458 * a - 0.0638541728 * b;
  const s = L - 0.0894841775 * a - 1.291485548 * b;

  const l3 = l * l * l;
  const m3 = m * m * m;
  const s3 = s * s * s;

  const lr = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const lg = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const lb = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;

  const clip = (v: number) => Math.max(0, Math.min(1, v));
  return {
    r: clip(linearToSrgb(Math.max(0, lr))),
    g: clip(linearToSrgb(Math.max(0, lg))),
    b: clip(linearToSrgb(Math.max(0, lb))),
  };
}

export function hexToOklch(color: string): OklchColor {
  const { r, g, b } = parseColorOr(color);
  return rgbToOklch(r / 255, g / 255, b / 255);
}

function oklchToHex(oklch: OklchColor): string {
  const { r, g, b } = oklchToRgb(oklch);
  return toHex({ r: r * 255, g: g * 255, b: b * 255, a: 1 });
}

function toOklcha(c: Rgba): Oklcha {
  return { ...rgbToOklch(c.r / 255, c.g / 255, c.b / 255), a: c.a };
}

function fromOklcha(c: Oklcha): Rgba {
  const { r, g, b } = oklchToRgb(c);
  return { r: r * 255, g: g * 255, b: b * 255, a: c.a };
}

const POWERLESS_CHROMA = 1e-4;
/** Chromium's CSS `color-mix(in oklch, …)` treats an sRGB colour's hue as missing below this chroma (#38383a mixes with #0a84ff at #0a84ff's hue). */
export const CSS_POWERLESS_CHROMA = 0.02;

/**
 * `color-mix(in srgb, a <weightA>%, b)` — premultiplied-alpha interpolation of
 * gamma-encoded sRGB, exactly as the browser does it. `weightA` is a 0–1
 * fraction; `b` gets the remainder.
 */
export function mixSrgb(a: Rgba, b: Rgba, weightA: number): Rgba {
  const pA = Math.max(0, Math.min(1, weightA));
  const pB = 1 - pA;
  const alpha = a.a * pA + b.a * pB;
  if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const wa = (a.a * pA) / alpha;
  const wb = (b.a * pB) / alpha;
  return {
    r: a.r * wa + b.r * wb,
    g: a.g * wa + b.g * wb,
    b: a.b * wa + b.b * wb,
    a: alpha,
  };
}

/**
 * `color-mix(in oklch, a <weightA>%, b)` — premultiplied L and C, hue along
 * the shorter arc, and a missing/powerless hue (fully transparent or
 * achromatic input) inherits the other color's hue.
 */
export function mixOklch(a: Rgba, b: Rgba, weightA: number, powerlessChroma = POWERLESS_CHROMA): Rgba {
  const pA = Math.max(0, Math.min(1, weightA));
  const pB = 1 - pA;
  const A = toOklcha(a);
  const B = toOklcha(b);
  const alpha = A.a * pA + B.a * pB;
  if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const wa = (A.a * pA) / alpha;
  const wb = (B.a * pB) / alpha;

  const hueMissingA = A.a <= 0 || A.c < powerlessChroma;
  const hueMissingB = B.a <= 0 || B.c < powerlessChroma;
  let h: number;
  if (hueMissingA && hueMissingB) h = 0;
  else if (hueMissingA) h = B.h;
  else if (hueMissingB) h = A.h;
  else {
    let d = B.h - A.h;
    if (d > 180) d -= 360;
    else if (d < -180) d += 360;
    h = A.h + d * pB;
  }

  return fromOklcha({
    l: A.l * wa + B.l * wb,
    c: A.c * wa + B.c * wb,
    h: ((h % 360) + 360) % 360,
    a: alpha,
  });
}

export function mixSrgbCss(a: string, pct: number, b: string): string {
  return formatColor(mixSrgb(parseColorOr(a), parseColorOr(b), pct / 100));
}

export function mixOklchCss(a: string, pct: number, b: string, powerlessChroma = POWERLESS_CHROMA): string {
  return formatColor(mixOklch(parseColorOr(a), parseColorOr(b), pct / 100, powerlessChroma));
}

export function relativeOklch(
  color: string,
  adjust: (c: OklchColor) => OklchColor,
): string {
  const src = parseColorOr(color);
  const next = adjust(toOklcha(src));
  return formatColor(fromOklcha({ ...next, a: src.a }));
}

function scaleStepHex(seed: string, step: 8 | 10, isDark: boolean): string {
  const base = hexToOklch(seed);
  if (step === 10) {
    return oklchToHex({
      l: isDark ? 0.75 : 0.45,
      c: base.c * (isDark ? 0.9 : 0.95),
      h: base.h,
    });
  }
  return oklchToHex({
    l: base.l,
    c: base.c,
    h: base.h,
  });
}

export interface GradientSeeds {
  primary: string;
  success: string;
  warning: string;
  info: string;
  interactive: string;
}

export interface GradientTokens {
  textInteractive: string;
  surfaceInfoStrong: string;
  surfaceSuccessStrong: string;
  surfaceWarningStrong: string;
  surfaceBrandBase: string;
}

export function generateGradientTokens(
  seeds: GradientSeeds,
  isDark: boolean,
): GradientTokens {
  return {
    textInteractive: scaleStepHex(seeds.interactive, isDark ? 10 : 8, isDark),
    surfaceInfoStrong: scaleStepHex(seeds.info, 8, isDark),
    surfaceSuccessStrong: scaleStepHex(seeds.success, 8, isDark),
    surfaceWarningStrong: scaleStepHex(seeds.warning, 8, isDark),
    surfaceBrandBase: scaleStepHex(seeds.primary, 8, isDark),
  };
}
