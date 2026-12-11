/**
 * The field a sent dictation's bubble shows while its transcript isn't in: a waveform drawn in
 * one-colour ordered dither (4×4 Bayer), blocks of `cell` points, dense along the middle and
 * thinning out toward its edges, drifting left as it breathes. It fills whatever size the bubble
 * was laid out at, from one line to the four-line cap, and leaves a quiet gap behind a label in
 * its middle.
 *
 * One compound SVG path per step: lit cells that touch along a row are one rectangle.
 */

const BAYER_4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** Steps per second: blocky motion reads as intended at this rate, and costs a third of every frame. */
export const VOICE_DITHER_FPS = 20;

export type DitherClear = { x: number; y: number; w: number; h: number };

const clamp01 = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);

const ramp = (edge0: number, edge1: number, value: number) => {
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

/** Half the field's height the waveform reaches at `x` points from the left, at `t` seconds (0.2–0.95). */
const amplitude = (x: number, t: number) => {
  const swell = Math.sin(x / 19 - t * 3.1);
  const ripple = Math.sin(x / 7.7 + t * 1.9 + 1.3);
  const breath = Math.sin(x / 43 - t * 1.2 + 0.4);
  return 0.2 + 0.75 * clamp01(0.46 + 0.28 * swell + 0.14 * ripple + 0.26 * breath);
};

/**
 * The path for one step of the field: `w`×`h` points, blocks of `cell` points, at `t` seconds.
 * `clear` is the label's box, which the field thins out behind.
 */
export function voiceDitherPath(w: number, h: number, t: number, cell: number, clear?: DitherClear | null): string {
  const cols = Math.floor(w / cell);
  const rows = Math.floor(h / cell);
  if (cols <= 0 || rows <= 0) return "";
  const ox = (w - cols * cell) / 2;
  const oy = (h - rows * cell) / 2;
  const mid = rows / 2;
  const taper = Math.min(14, w * 0.15);
  const reach: number[] = new Array(cols);
  for (let c = 0; c < cols; c += 1) {
    const x = ox + (c + 0.5) * cell;
    reach[c] = amplitude(x, t) * ramp(0, taper, x) * ramp(0, taper, w - x) * mid;
  }
  let d = "";
  for (let r = 0; r < rows; r += 1) {
    const y = oy + (r + 0.5) * cell;
    const away = Math.abs(r + 0.5 - mid);
    let run = -1;
    for (let c = 0; c <= cols; c += 1) {
      let lit = false;
      if (c < cols) {
        const a = reach[c]!;
        let level = a > 0 ? clamp01(1 - away / a) ** 0.85 * 0.94 : 0;
        if (clear && level > 0) {
          const x = ox + (c + 0.5) * cell;
          const dx = Math.max(clear.x - x, 0, x - (clear.x + clear.w));
          const dy = Math.max(clear.y - y, 0, y - (clear.y + clear.h));
          level *= ramp(2, 8, Math.hypot(dx, dy));
        }
        lit = level > (BAYER_4[(r & 3) * 4 + (c & 3)]! + 0.5) / 16;
      }
      if (lit && run < 0) run = c;
      else if (!lit && run >= 0) {
        d += `M${ox + run * cell} ${oy + r * cell}h${(c - run) * cell}v${cell}h${-(c - run) * cell}z`;
        run = -1;
      }
    }
  }
  return d;
}
