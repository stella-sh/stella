import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HostElement } from "../../../host/reconciler";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { area, draw, hatch, line, loop, nib, ring, scribble, swipe, thread, type Pt, type Stroke } from "./rough";

/**
 * The boil: every outline is drawn again a few times a second, a little differently each time, as
 * hand-drawn animation shot on twos. One clock steps them all (`BoilClock` in the page), half on
 * each beat so the page shimmers rather than pulses, and each step is one frame for the engine.
 */
type Boiler = (beat: number) => void;
const boilers = new Set<Boiler>();
let beat = 0;

export const scene = { live: true };

export function boilBeat() {
  beat++;
  for (const boiler of boilers) boiler(beat);
}

/** Joins the boil; the returned function leaves it. */
export function addBoiler(boiler: Boiler): () => void {
  boilers.add(boiler);
  return () => {
    boilers.delete(boiler);
  };
}

export type Size = { w: number; h: number };

/** A surface's measured size, changing only when the measure does. */
export function useSize(initial: Size | null = null): [Size | null, (next: Size) => void] {
  const [size, setSize] = useState<Size | null>(initial);
  const onSize = useCallback((next: Size) => setSize((was) => (was && was.w === next.w && was.h === next.h ? was : { w: next.w, h: next.h })), []);
  return [size, onSize];
}

/** Variants a line cycles through. */
const FRAMES = 4;
/** Room around a surface for lines that overshoot its corners. */
export const BLEED = 8;

let nextSeed = 1;
export const newSeed = () => (nextSeed = (Math.imul(nextSeed, 48271) + 12345) | 0) & 0xffff;

export type InkSpec = {
  /** `pill`: one stroke round a rounded box. `box`: four ruled sides that cross at the corners. `round`: a circle. `under`: only a line beneath. */
  shape: "pill" | "box" | "round" | "under";
  r?: number;
  ink: string;
  weight?: number;
  /** How far inside the surface the line runs. */
  inset?: number;
  /** A flat fill inside the line, laid a little off register. */
  wash?: string;
  washOpacity?: number;
  /** A second, shaded layer over the wash, as a watercolour pools. */
  shade?: string;
  /** A pencil scribble shading the inside, scribbled again with every frame. */
  scribble?: string;
  /** Pencil hatching below and to the right, in place of a drop shadow. */
  hatch?: string;
  depth?: number;
  /** How much one frame differs from the next. */
  boil?: number;
  wander?: number;
  /** Draws itself in when it appears. */
  sketchIn?: boolean;
  /** Holds still (a surface that is only read). */
  still?: boolean;
};

function outline(spec: InkSpec, w: number, h: number, seed: number, frame: number): Stroke[] {
  const o = BLEED + (spec.inset ?? 1);
  const iw = w - 2 * (spec.inset ?? 1);
  const ih = h - 2 * (spec.inset ?? 1);
  const hand = { seed, frame, weight: spec.weight ?? 1.5, wander: spec.wander ?? 1, boil: spec.boil ?? 1 };
  if (spec.shape === "round") {
    const r = Math.min(iw, ih) / 2;
    return [draw(ring(o + iw / 2, o + ih / 2, iw / 2, ih / 2, 1.08, -2.3 + (seed % 7) * 0.3, 0.07), { ...hand, wander: Math.min(hand.wander, r * 0.07) })];
  }
  if (spec.shape === "under") return [draw(line([o, o + ih], [o + iw, o + ih], 2, 3), hand)];
  if (spec.shape === "pill") {
    const lap = Math.min(16, iw * 0.12);
    return [draw(loop(o, o, iw, ih, spec.r ?? ih / 2, 0.18 + (seed % 5) * 0.11, lap), hand)];
  }
  const q = (i: number) => 2 + ((seed >> (i * 2)) & 3) * 1.3;
  const sides: [Pt, Pt][] = [
    [[o, o], [o + iw, o]],
    [[o + iw, o], [o + iw, o + ih]],
    [[o + iw, o + ih], [o, o + ih]],
    [[o, o + ih], [o, o]],
  ];
  return sides.map(([a, b], i) => draw(line(a, b, q(i), q(i + 2)), { ...hand, seed: seed + i * 37 }));
}

function ground(spec: InkSpec, w: number, h: number, seed: number): VectorPath[] {
  const paths: VectorPath[] = [];
  const o = BLEED + (spec.inset ?? 1);
  const iw = w - 2 * (spec.inset ?? 1);
  const ih = h - 2 * (spec.inset ?? 1);
  const r = spec.shape === "round" ? Math.min(iw, ih) / 2 : spec.shape === "pill" ? (spec.r ?? ih / 2) : 0;
  if (spec.hatch && spec.shape !== "under") {
    const depth = spec.depth ?? 5;
    const k = spec.shape === "box" ? 0 : Math.min(r, ih / 2) * 0.55;
    paths.push({ d: hatch(seed + 1, o + depth + k * 0.4, o + ih + 1.5, iw - k * 1.2 - depth * 0.4, "x", depth, depth) + hatch(seed + 2, o + iw + 1.5, o + depth + k * 0.4, ih - k * 1.2 - depth * 0.4, "y", depth, depth), stroke: spec.hatch, strokeWidth: 0.9, opacity: 0.55 });
  }
  if (spec.wash) {
    const shape = spec.shape === "round" ? ring(o + iw / 2, o + ih / 2, iw / 2, ih / 2, 1, 0, 0) : loop(o, o, iw, ih, r);
    paths.push({ d: area(shape), fill: spec.wash, opacity: spec.washOpacity ?? 1 });
    if (spec.shade) {
      const dx = 1.5 + (seed % 3) * 0.6;
      const pool = spec.shape === "round" ? ring(o + iw / 2 + dx * 0.6, o + ih / 2 + dx, iw / 2 - 1, ih / 2 - 1.5, 1, 0, 0) : loop(o + dx, o + dx * 1.2, iw - dx * 0.4, ih - dx * 0.5, r);
      paths.push({ d: area(pool), fill: spec.shade, opacity: 0.2 });
    }
  }
  return paths;
}

const SKETCH_MS = 380;

/**
 * A surface's hand-drawn frame, sized from the surface it sits in: its wash and pencil shadow
 * (still), and its ink outline (boiling). Goes in a surface's `under`.
 */
export function Ink(spec: InkSpec) {
  const [size, setSize] = useSize();
  const seed = useRef(0);
  if (seed.current === 0) seed.current = newSeed() + 1;
  const vector = useRef<HostElement | null>(null);
  const live = useRef({ spec, size, frames: [] as (VectorPath[] | undefined)[], frame: 0, drawn: !spec.sketchIn || !scene.live });
  if (live.current.spec !== spec || live.current.size !== size) {
    const same = live.current.size === size && sameSpec(live.current.spec, spec);
    live.current.spec = spec;
    live.current.size = size;
    if (!same) live.current.frames = [];
  }

  const paths = (frame: number, upto = 1): VectorPath[] => {
    const now = live.current;
    if (!now.size) return [];
    if (upto >= 1 && now.frames[frame]) return now.frames[frame]!;
    const strokes = outline(now.spec, now.size.w, now.size.h, seed.current, frame);
    const made: VectorPath[] = [];
    for (let i = 0; i < strokes.length; i++) {
      const part = upto * strokes.length - i;
      if (part <= 0) break;
      nib(strokes[i]!, now.spec.ink, Math.min(1, part), made);
    }
    if (now.spec.scribble && upto >= 1) {
      const inset = now.spec.inset ?? 1;
      const r = now.spec.shape === "round" ? Math.min(now.size.w, now.size.h) / 2 - inset : (now.spec.r ?? now.size.h / 2);
      const shading = draw(scribble(seed.current + 5, BLEED + inset + 1, BLEED + inset + 1, now.size.w - 2 * inset - 2, now.size.h - 2 * inset - 2, r), { seed: seed.current + 6, frame, wander: 0.5, boil: 0.9 });
      made.unshift({ d: thread(shading), stroke: now.spec.scribble, strokeWidth: 1.1, opacity: 0.5 });
    }
    if (upto >= 1) now.frames[frame] = made;
    return made;
  };

  useLayoutEffect(() => {
    if (size && live.current.drawn) vector.current?.set({ paths: paths(live.current.frame) });
  });

  const sized = size !== null;
  useEffect(() => {
    if (!sized) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (!live.current.drawn) {
      const began = performance.now();
      timer = setInterval(() => {
        const t = Math.min(1, (performance.now() - began) / SKETCH_MS);
        const eased = 1 - (1 - t) * (1 - t);
        vector.current?.set({ paths: paths(live.current.frame, eased) });
        if (t >= 1) {
          clearInterval(timer);
          live.current.drawn = true;
        }
      }, 16);
    }
    const phase = seed.current & 1;
    const boiler: Boiler = (at) => {
      const now = live.current;
      if (!now.drawn || now.spec.still || ((at + phase) & 1) !== 0) return;
      now.frame = (now.frame + 1) % FRAMES;
      vector.current?.set({ paths: paths(now.frame) });
    };
    const stop = addBoiler(boiler);
    return () => {
      clearInterval(timer);
      stop();
    };
  }, [sized]);

  const w = size ? size.w + 2 * BLEED : 0;
  const h = size ? size.h + 2 * BLEED : 0;
  const still = useMemo(
    () => (size ? ground(spec, size.w, size.h, seed.current) : []),
    [size, spec.shape, spec.r, spec.inset, spec.wash, spec.washOpacity, spec.shade, spec.hatch, spec.depth],
  );
  return (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert noLook onSize={setSize}>
      {size && still.length > 0 ? <vector absolute={{ left: -BLEED, top: -BLEED }} w={w} h={h} viewBox={[w, h]} paths={still} cache inert noLook enter={spec.sketchIn ? { opacity: 0, dur: 0.3 } : "none"} /> : null}
      {size ? <vector ref={vector} absolute={{ left: -BLEED, top: -BLEED }} w={w} h={h} viewBox={[w, h]} paths={live.current.drawn ? paths(live.current.frame) : []} inert noLook enter="none" /> : null}
    </box>
  );
}

const sameSpec = (a: InkSpec, b: InkSpec) => a.shape === b.shape && a.r === b.r && a.ink === b.ink && a.weight === b.weight && a.inset === b.inset && a.boil === b.boil && a.wander === b.wander && a.scribble === b.scribble;

/** A highlighter swipe that shows while the surface it is in is hovered (the surface is a `hoverGroup`). */
export function Marker({ color, opacity, inset = 4, always = false }: { color: string; opacity: number; inset?: number; always?: boolean }) {
  const [size, setSize] = useSize();
  const seed = useRef(0);
  if (seed.current === 0) seed.current = newSeed() + 1;
  const d = size ? swipe(seed.current, inset, inset + 1, size.w - inset * 2, size.h - inset * 2 - 2) : "";
  return (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert noLook onSize={setSize} hoverOpacity={always ? undefined : [0, 1]} motion={{ dur: 0.12, bounce: 0 }}>
      {size ? <vector absolute={{ left: 0, top: 0 }} w={size.w} h={size.h} viewBox={[size.w, size.h]} paths={[{ d, fill: color, opacity }]} cache inert noLook enter="none" /> : null}
    </box>
  );
}
