import { mixSrgbCss, parseColorOr, withAlpha } from "@stella/theme";
import { CSS_POWERLESS_CHROMA, mixOklchCss } from "@stella/theme/color";

const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function isCanonicalHex(s: string): boolean {
  const len = s.length;
  if ((len !== 7 && len !== 9) || s.charCodeAt(0) !== 35) return false;
  for (let i = 1; i < len; i++) {
    const ch = s.charCodeAt(i);
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return false;
  }
  // #rrggbbff normalizes to #rrggbb (alpha >= 1)
  if (len === 9 && s.charCodeAt(7) === 102 && s.charCodeAt(8) === 102) return false;
  return true;
}

const byte = (v: number) => HEX_BYTE[Math.round(Math.max(0, Math.min(255, v)))]!;

/** Any CSS colour @stella/theme produces, as the engine's `#rrggbb` / `#rrggbbaa`. */
export function hex(css: string): string {
  if (isCanonicalHex(css)) return css;
  const c = parseColorOr(css);
  const rgb = `#${byte(c.r)}${byte(c.g)}${byte(c.b)}`;
  return c.a >= 1 ? rgb : `${rgb}${byte(c.a * 255)}`;
}

/** `color-mix(in srgb, a pct%, b)`. */
export const mix = (a: string, pct: number, b: string) => hex(mixSrgbCss(a, pct, b));

/** `color-mix(in oklch, a pct%, b)`. */
export const mixOklch = (a: string, pct: number, b: string) => hex(mixOklchCss(a, pct, b, CSS_POWERLESS_CHROMA));

export const alpha = (c: string, a: number) => hex(withAlpha(c, a));

/** `fg` alpha-composited over an opaque-or-not `bg`. */
export function over(fg: string, bg: string): string {
  const a = parseColorOr(fg);
  const b = parseColorOr(bg);
  const outA = a.a + b.a * (1 - a.a);
  if (outA <= 0) return "#00000000";
  const ch = (x: number, y: number) => (x * a.a + y * b.a * (1 - a.a)) / outA;
  return hex(`rgba(${ch(a.r, b.r)}, ${ch(a.g, b.g)}, ${ch(a.b, b.b)}, ${outA})`);
}
