import type { ThemeColors } from "./types";
import { generateGradientTokens, parseColor } from "./color";

export type RGB = { r: number; g: number; b: number };

export type GradientMode = "soft" | "flat";
export type GradientColor = "relative" | "strong";

export const BASE_POSITIONS = [
  { x: 0.16, y: 0.14 },
  { x: 0.86, y: 0.16 },
  { x: 0.18, y: 0.88 },
  { x: 0.88, y: 0.88 },
  { x: 0.52, y: 0.54 },
] as const;

export const FALLBACK_BACKGROUND: RGB = { r: 248, g: 247, b: 247 };

const FALLBACK_BLOB: RGB = { r: 120, g: 120, b: 120 };

export const RENDER_SCALE = 0.6;

export const OVERLAY_ALPHA = 0.25;

export function parseThemeColor(color: string): RGB | null {
  const parsed = parseColor(color);
  if (!parsed || parsed.a === 0) return null;
  return {
    r: Math.round(parsed.r),
    g: Math.round(parsed.g),
    b: Math.round(parsed.b),
  };
}

export function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return {
    r: Math.round(a.r * (1 - t) + b.r * t),
    g: Math.round(a.g * (1 - t) + b.g * t),
    b: Math.round(a.b * (1 - t) + b.b * t),
  };
}

export const rgbToCss = ({ r, g, b }: RGB) => `rgb(${r}, ${g}, ${b})`;

export function buildGradientPalette(
  colors: ThemeColors,
  isDark: boolean,
  colorMode: GradientColor,
): RGB[] {
  const tokens = generateGradientTokens(
    {
      primary: colors.primary,
      success: colors.success,
      warning: colors.warning,
      info: colors.info,
      interactive: colors.interactive,
    },
    isDark,
  );

  const bg = parseThemeColor(colors.background) ?? FALLBACK_BACKGROUND;

  if (colorMode === "relative") {
    const tokenColors = [
      tokens.textInteractive,
      tokens.surfaceInfoStrong,
      tokens.surfaceSuccessStrong,
      tokens.surfaceWarningStrong,
      tokens.surfaceBrandBase,
    ];
    const strength = isDark ? 0.32 : 0.5;
    return tokenColors.map((token) =>
      mixRgb(bg, parseThemeColor(token) ?? FALLBACK_BLOB, strength),
    );
  }

  const brandColor =
    parseThemeColor(tokens.surfaceBrandBase) ??
    parseThemeColor(colors.primary) ??
    FALLBACK_BLOB;
  const accentColor =
    parseThemeColor(tokens.textInteractive) ??
    parseThemeColor(colors.interactive) ??
    brandColor;
  const strength = isDark ? 0.55 : 0.85;

  return [
    mixRgb(bg, brandColor, strength),
    mixRgb(bg, accentColor, strength),
    mixRgb(bg, brandColor, strength * 0.85),
    mixRgb(bg, accentColor, strength * 0.88),
    mixRgb(bg, brandColor, strength * 0.9),
  ];
}

export interface Blob {
  x: number;
  y: number;
  radius: number;
  alpha: number;
  color: RGB;
}

function hashSeed(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateBlobs(
  colors: RGB[],
  mode: GradientMode,
  seedKey: string,
): Blob[] {
  if (mode === "flat") {
    return [{ x: 0.5, y: 0.5, radius: 3, alpha: 0.5, color: colors[0] }];
  }

  const rand = seededRandom(hashSeed(seedKey));
  const range = (min: number, max: number) => min + rand() * (max - min);

  return BASE_POSITIONS.map((base, index) => ({
    x: range(base.x - 0.04, base.x + 0.04),
    y: range(base.y - 0.04, base.y + 0.04),
    radius: range(0.7, 0.95) * 0.65,
    alpha: range(0.25, 0.4),
    color: colors[index % colors.length],
  }));
}

const NOISE_SIZE = 64;
const NOISE_MASK = NOISE_SIZE - 1;

function generateBlueNoiseDither(size: number): Float64Array {
  const data = new Float64Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const noise = Math.fround(
        (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1,
      );
      data[y * size + x] = (noise - 0.5) * (1.5 / 255) * 255;
    }
  }
  return data;
}

const blueNoiseDither = generateBlueNoiseDither(NOISE_SIZE);

export function gradientBufferSize(
  width: number,
  height: number,
  scale: number = RENDER_SCALE,
): { w: number; h: number } {
  return { w: Math.round(width * scale), h: Math.round(height * scale) };
}

export function renderGradientPixels(
  pixels: Uint8ClampedArray,
  w: number,
  h: number,
  bg: RGB,
  blobs: readonly Blob[],
  overlayAlpha: number = OVERLAY_ALPHA,
): void {
  if (w === 0 || h === 0) return;
  const maxDim = Math.max(w, h);
  const aspect = maxDim / w;
  const invW = 1 / w;
  const invH = 1 / h;
  const bgR = bg.r;
  const bgG = bg.g;
  const bgB = bg.b;

  const nBlobs = blobs.length;
  const bx = new Float64Array(nBlobs);
  const by = new Float64Array(nBlobs);
  const bRad = new Float64Array(nBlobs);
  const bRad2 = new Float64Array(nBlobs);
  const bInvRad = new Float64Array(nBlobs);
  const bAlpha = new Float64Array(nBlobs);
  const bR = new Float64Array(nBlobs);
  const bG = new Float64Array(nBlobs);
  const bB = new Float64Array(nBlobs);
  for (let i = 0; i < nBlobs; i++) {
    const blob = blobs[i]!;
    const rad = blob.radius * aspect;
    bx[i] = blob.x;
    by[i] = blob.y;
    bRad[i] = rad;
    bRad2[i] = rad * rad;
    bInvRad[i] = rad > 0 ? 1 / rad : 0;
    bAlpha[i] = blob.alpha;
    bR[i] = blob.color.r;
    bG[i] = blob.color.g;
    bB[i] = blob.color.b;
  }

  // Active blobs for the current scanline (skip blobs vertically outside radius).
  const activeIdx = new Int32Array(nBlobs);
  const activeDy2 = new Float64Array(nBlobs);

  let idx = 0;
  for (let y = 0; y < h; y++) {
    const yn = y * invH;
    const noiseRow = (y & NOISE_MASK) * NOISE_SIZE;
    let activeCount = 0;
    for (let i = 0; i < nBlobs; i++) {
      const dy = yn - by[i]!;
      const dy2 = dy * dy;
      if (dy2 < bRad2[i]!) {
        activeIdx[activeCount] = i;
        activeDy2[activeCount] = dy2;
        activeCount++;
      }
    }

    for (let x = 0; x < w; x++) {
      const xn = x * invW;
      let r = bgR;
      let g = bgG;
      let b = bgB;

      for (let a = 0; a < activeCount; a++) {
        const i = activeIdx[a]!;
        const dx = xn - bx[i]!;
        const d2 = dx * dx + activeDy2[a]!;
        if (d2 >= bRad2[i]!) continue;

        const t = Math.sqrt(d2) * bInvRad[i]!;
        const falloff = 1 - t * t * t * (t * (t * 6 - 15) + 10);
        const strength = falloff * bAlpha[i]!;

        r += (bR[i]! - r) * strength;
        g += (bG[i]! - g) * strength;
        b += (bB[i]! - b) * strength;
      }

      r += (bgR - r) * overlayAlpha;
      g += (bgG - g) * overlayAlpha;
      b += (bgB - b) * overlayAlpha;

      const dither255 = blueNoiseDither[noiseRow + (x & NOISE_MASK)]!;
      pixels[idx] = Math.round(r + dither255);
      pixels[idx + 1] = Math.round(g + dither255);
      pixels[idx + 2] = Math.round(b + dither255);
      pixels[idx + 3] = 255;
      idx += 4;
    }
  }
}

export interface GradientFrameInput {
  colors: ThemeColors;
  isDark: boolean;
  mode: GradientMode;
  colorMode: GradientColor;
  flat: boolean;
  seedKey: string;
}

export function planGradientFrame(input: GradientFrameInput): {
  bg: RGB;
  blobs: Blob[];
} {
  const bg = parseThemeColor(input.colors.background) ?? FALLBACK_BACKGROUND;
  if (input.flat) return { bg, blobs: [] };
  const palette = buildGradientPalette(
    input.colors,
    input.isDark,
    input.colorMode,
  );
  return { bg, blobs: generateBlobs(palette, input.mode, input.seedKey) };
}
