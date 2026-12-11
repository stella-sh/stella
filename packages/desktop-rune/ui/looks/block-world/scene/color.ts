export type Lch = readonly [l: number, c: number, h: number];

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const encode = (x: number) => {
  const v = clamp01(x);
  return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
};

/** An OKLCH colour as a packed sRGB integer. */
export function rgb([l, c, h]: Lch): number {
  const hr = (h * Math.PI) / 180;
  const a = c * Math.cos(hr);
  const b = c * Math.sin(hr);
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return (
    (encode(4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S) << 16) |
    (encode(-1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S) << 8) |
    encode(-0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S)
  );
}

export const hex = (color: number) => `#${color.toString(16).padStart(6, "0")}`;
export const css = (lch: Lch) => hex(rgb(lch));

/** The colour with its chroma scaled and another colour's cast laid over it, mixed in Oklab so no hue passes through its neighbours. */
export function cast([l, c, h]: Lch, keep: number, [, tc, th]: Lch): Lch {
  const a = c * Math.cos((h * Math.PI) / 180) * keep + tc * Math.cos((th * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180) * keep + tc * Math.sin((th * Math.PI) / 180);
  return [l, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360];
}
