import type { EngineNative } from "@stella/node-shared/shared/engine-native";

export const FROST_BLUR = 26;
const FROST_SATURATE = 1.6;
/** CSS `saturate()` (Filter Effects, feColorMatrix type="saturate"). */
const SATURATE = ((v: number) => [
  0.213 + 0.787 * v, 0.715 - 0.715 * v, 0.072 - 0.072 * v,
  0.213 - 0.213 * v, 0.715 + 0.285 * v, 0.072 - 0.072 * v,
  0.213 - 0.213 * v, 0.715 - 0.715 * v, 0.072 + 0.928 * v,
])(FROST_SATURATE);
const TINT_LIGHT: [number, number, number, number] = [255, 255, 255, 0.46];
const TINT_DARK: [number, number, number, number] = [28, 28, 30, 0.4];

/** Mean luminance of RGBA pixels below one half. */
export const isDark = (px: Uint8Array): boolean => {
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!;
  return sum / (px.length / 4) / 255 < 0.5;
};

/** Saturates and tints RGBA pixels in place, as the frosted glass over an update. */
export const tintFrost = (raw: Uint8Array, dark: boolean): void => {
  const [tr, tg, tb, ta] = dark ? TINT_DARK : TINT_LIGHT;
  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = SATURATE as [number, number, number, number, number, number, number, number, number];
  const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let i = 0; i < raw.length; i += 4) {
    const r = raw[i]!;
    const g = raw[i + 1]!;
    const b = raw[i + 2]!;
    raw[i] = clamp(m0 * r + m1 * g + m2 * b) * (1 - ta) + tr * ta;
    raw[i + 1] = clamp(m3 * r + m4 * g + m5 * b) * (1 - ta) + tg * ta;
    raw[i + 2] = clamp(m6 * r + m7 * g + m8 * b) * (1 - ta) + tb * ta;
  }
};

/** The frost on the engine's image natives: the blur is a downscale to about the blur radius and a smooth upscale. */
export async function frostOnEngine(image: EngineNative["image"], file: string, scale: number, onDark: (dark: boolean) => void): Promise<{ jpeg: Uint8Array; dark: boolean }> {
  const info = image.probe(file);
  if (!info) throw new Error("not an image");
  const turned = info.orientation >= 5 && info.orientation <= 8;
  const w = turned ? info.height : info.width;
  const h = turned ? info.width : info.height;
  const thumb = image.decodeRgba(await image.transformAsync(file, { resize: { width: 16, height: 10, fit: "fill" } }, { format: "png" }));
  const dark = isDark(new Uint8Array(thumb.data));
  onDark(dark);
  const step = Math.max(8, Math.round((FROST_BLUR * scale) / 2));
  const small = image.decodeRgba(await image.transformAsync(file, { resize: { width: Math.max(1, Math.round(w / step)), height: Math.max(1, Math.round(h / step)), fit: "fill" } }, { format: "png" }));
  const raw = new Uint8Array(small.data);
  tintFrost(raw, dark);
  const tinted = image.encodeRgba(raw, small.width, small.height, "png", 100);
  const jpeg = await image.transformAsync(tinted, { resize: { width: Math.max(1, Math.round(w / 2)), height: Math.max(1, Math.round(h / 2)), fit: "fill" } }, { format: "jpeg", quality: 90 });
  return { jpeg: new Uint8Array(jpeg), dark };
}