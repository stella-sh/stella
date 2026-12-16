import { memo, useEffect, useRef, useState } from "react";
import type { HostElement } from "../../../host/reconciler";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { breathingAt, energyAt, type MusicEnergy, type MusicEnvelope } from "./envelope";

const LINES = 24;
const POINTS = 56;
const ROW_S = 0.1;
const MIN_DRAW_MS = 12;

export type MusicClock = { time: number; at: number; playing: boolean };

const hash = (n: number): number => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};
const noise = (u: number, row: number, bumps: number, salt: number): number => {
  const p = u * bumps;
  const i = Math.floor(p);
  const f = p - i;
  const s = f * f * (3 - 2 * f);
  const a = hash(i + row * 57.13 + salt);
  const b = hash(i + 1 + row * 57.13 + salt);
  return a + (b - a) * s;
};

const ridge = (row: number, energy: MusicEnergy, baseline: number, amp: number, still: boolean, ys: Float64Array): void => {
  const lift = still ? 0.7 : 0.12 + 0.88 * Math.sqrt(energy.low);
  const grit = still ? 0.45 : Math.sqrt(energy.high);
  const scale = still ? 1 : 0.25 + 0.75 * Math.sqrt(energy.level);
  for (let i = 0; i <= POINTS; i += 1) {
    const u = i / POINTS;
    const centre = Math.exp(-(((u - 0.5) / 0.2) ** 2));
    const shoulders = Math.exp(-(((u - 0.5) / 0.36) ** 2));
    const body = centre * lift * (0.45 + 0.55 * noise(u, row, 5, 0));
    const fine = shoulders * grit * 0.32 * (noise(u, row, 17, 9.1) - 0.35);
    ys[i] = baseline - Math.max(0, (body + fine) * scale) * amp;
  }
};

const f1 = (n: number): string => n.toFixed(1);

const PIECE = 4;
const SEAM = 0.5;
const MASK_PAD = 1.5;

const masks = (xs: Float64Array, ys: Float64Array, floor: number): [string, string] => {
  let even = "";
  let odd = "";
  for (let p = 0, from = 0; from < POINTS; p += 1, from += PIECE) {
    const to = Math.min(POINTS, from + PIECE);
    let rises = false;
    let bottom = floor;
    for (let i = from; i <= to; i += 1) {
      const y = ys[i]!;
      if (y < floor) rises = true;
      if (y > bottom) bottom = y;
    }
    if (!rises) continue;
    let d = "";
    if (p % 2 === 1) {
      for (let i = from; i <= to; i += 1) d += `${i === from ? "M" : "L"}${f1(xs[i]!)} ${f1(ys[i]!)}`;
      odd += `${d}V${f1(bottom)}H${f1(xs[from]!)}Z`;
      continue;
    }
    const before = from > 0;
    const after = to < POINTS;
    const xa = before ? xs[from]! - SEAM : xs[from]!;
    const a = before ? ys[from]! + ((ys[from - 1]! - ys[from]!) * SEAM) / (xs[from]! - xs[from - 1]!) : ys[from]!;
    const xb = after ? xs[to]! + SEAM : xs[to]!;
    const b = after ? ys[to]! + ((ys[to + 1]! - ys[to]!) * SEAM) / (xs[to + 1]! - xs[to]!) : ys[to]!;
    bottom = Math.max(bottom, a, b);
    d = `M${f1(xa)} ${f1(a)}`;
    for (let i = from; i <= to; i += 1) d += `L${f1(xs[i]!)} ${f1(ys[i]!)}`;
    even += `${d}L${f1(xb)} ${f1(b)}V${f1(bottom)}H${f1(xa)}Z`;
  }
  return [even, odd];
};

const line = (xs: Float64Array, ys: Float64Array): string => {
  let d = "";
  for (let i = 0; i <= POINTS; i += 1) d += `${i === 0 ? "M" : "L"}${f1(xs[i]!)} ${f1(ys[i]!)}`;
  return d;
};

export const MusicField = memo(function MusicField({
  envelope,
  clock,
  live,
  playing,
  color,
  ground,
  height,
}: {
  envelope: MusicEnvelope | null | undefined;
  clock: { current: MusicClock };
  live: boolean;
  playing: boolean;
  color: string;
  ground: string;
  height: number;
}) {
  const [width, setWidth] = useState(0);
  const vector = useRef<HostElement | null>(null);
  const envelopeRef = useRef(envelope);
  envelopeRef.current = envelope;

  useEffect(() => {
    if (width === 0) return;
    const spacing = (height * 0.6) / LINES;
    const amp = spacing * 9;
    const bottom = height - 6;
    let frame = 0;
    const looping = live && playing;
    const xs = new Float64Array(POINTS + 1);
    for (let i = 0; i <= POINTS; i += 1) xs[i] = (i / POINTS) * width;
    const ys = new Float64Array(POINTS + 1);
    const draw = () => {
      const c = clock.current;
      const t = looping && c.playing ? c.time + (performance.now() - c.at) / 1000 : c.time;
      const still = envelopeRef.current === undefined;
      const head = t / ROW_S;
      const newest = Math.floor(head);
      const frac = still ? 0 : head - newest;
      const paths: VectorPath[] = [];
      for (let k = LINES - 1; k >= 0; k -= 1) {
        const row = newest - k;
        const at = row * ROW_S;
        const energy = envelopeRef.current ? energyAt(envelopeRef.current, at) : breathingAt(at);
        const baseline = bottom - (k + frac) * spacing;
        const depth = 1 - k / LINES;
        let opacity = (still ? 0.82 : 1) * (0.1 + 0.9 * depth * depth);
        if (k === 0) opacity *= Math.min(1, frac * 2.5 + (still ? 1 : 0));
        if (k === LINES - 1) opacity *= 1 - frac;
        if (opacity <= 0.01) continue;
        ridge(row, energy, baseline, amp, still, ys);
        if (k < LINES - 1) {
          const [even, odd] = masks(xs, ys, baseline - spacing + MASK_PAD);
          if (even) paths.push({ d: even, fill: ground });
          if (odd) paths.push({ d: odd, fill: ground });
        }
        paths.push({ d: line(xs, ys), stroke: color, strokeWidth: k < 3 ? 1.4 : 1, opacity, cap: "round" });
      }
      vector.current?.set({ paths });
    };
    let drawn = performance.now();
    const tick = () => {
      const now = performance.now();
      if (now - drawn >= MIN_DRAW_MS) {
        drawn = now;
        draw();
      }
      frame = requestAnimationFrame(tick);
    };
    draw();
    if (looping) frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [clock, color, ground, height, live, playing, width, envelope]);

  return (
    <box w="full" h={height} clip={0} inert onSize={(r) => setWidth(Math.round(r.w))}>
      {/* Held still (nothing playing, paused, off screen), it's drawn once into a texture, so scrolling the page past it costs nothing. */}
      {width > 0 ? <vector a11yHidden ref={vector} w={width} h={height} viewBox={[width, height]} cache={!(live && playing)} /> : null}
    </box>
  );
});
