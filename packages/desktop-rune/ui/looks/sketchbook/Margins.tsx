import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HostElement } from "../../../host/reconciler";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { wakeScene } from "../seams";
import { pickDoodle, type Mark } from "./doodles";
import { addBoiler, scene } from "./ink";
import { BIND_W, hasMargin, HEAD_H, MEASURE, roomyMargin } from "./measures";
import type { Page } from "./page";
import { draw, nib, rng, trace, type Pt, type Stroke } from "./rough";

const PAD = 10;
/** Points a second the pen covers while a doodle draws itself. */
const PEN_SPEED = 430;
const PEN_LIFT_MS = 70;
const FRAMES = 4;
const MOST = 14;
/** A tapped doodle pales like pencil after this long, and is gone after the second. */
const PALES_AFTER_MS = 70_000;
const GONE_AFTER_MS = 260_000;
const ERASE_MS = 320;

type Item = {
  id: number;
  left: number;
  top: number;
  w: number;
  h: number;
  /** Marks in the item's own points. */
  marks: Mark[];
  seed: number;
  crayon: string;
  born: number;
  /** Lives in the margin or the gutter rather than at a spot: where across it and how far down the page, both 0 to 1. */
  pinned?: readonly [keyof Zones, number, number];
  /** Drawn by the user's own hand: already there, nothing to reveal. */
  own?: boolean;
  wait?: number;
  erased?: boolean;
};

let nextId = 1;

function place(seed: number, x: number, y: number, crayons: readonly string[], size?: number): Item {
  const rand = rng(seed);
  const s = size ?? 72 + rand() * 40;
  const turn = (rand() - 0.5) * 0.36;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  const marks = pickDoodle(seed)(seed).map((mark) => ({
    ...mark,
    p: mark.p.map(([px, py]): Pt => {
      const dx = ((px - 50) * s) / 100;
      const dy = ((py - 50) * s) / 100;
      return [PAD + s / 2 + dx * cos - dy * sin, PAD + s / 2 + dx * sin + dy * cos];
    }),
  }));
  return { id: nextId++, left: x - s / 2 - PAD, top: y - s / 2 - PAD, w: s + 2 * PAD, h: s + 2 * PAD, marks, seed, crayon: crayons[Math.floor(rand() * crayons.length)]!, born: Date.now() };
}

/** A small drawing that draws itself where it stands: `d` in a 100 x 100 box, shown `size` points across. */
export function Sketch({ d, size, page, seed = 3, wait = 0, ink = page.ink, weight }: { d: string; size: number; page: Page; seed?: number; wait?: number; ink?: string; weight?: number }) {
  const item = useMemo<Item>(
    () => ({ id: nextId++, left: -PAD, top: -PAD, w: size + 2 * PAD, h: size + 2 * PAD, marks: trace(d).map((p) => ({ p: p.map(([x, y]): Pt => [PAD + (x * size) / 100, PAD + (y * size) / 100]), c: 1 as const, w: weight })), seed, crayon: ink, born: 0, wait }),
    [d, size, seed, wait, ink, weight],
  );
  return (
    <box w={size} h={size} inert noLook>
      <Drawn item={item} page={page} faded={false} />
    </box>
  );
}

function Drawn({ item, page, faded }: { item: Item; page: Page; faded: boolean }) {
  const vector = useRef<HostElement | null>(null);
  const live = useRef({ frame: 0, drawn: item.own || !scene.live, frames: [] as (VectorPath[] | undefined)[] });
  const colour = (mark: Mark) => (mark.c === 1 ? item.crayon : mark.c === 2 ? page.stain : page.ink);
  const strokes = (frame: number): Stroke[] => item.marks.map((mark, i) => draw(mark.p, { seed: item.seed + i * 13, frame, weight: mark.w ?? 1.5, wander: item.own ? 0.25 : 0.7, boil: 0.9 }));
  const inked = (frame: number, upto?: number[]): VectorPath[] => {
    if (!upto && live.current.frames[frame]) return live.current.frames[frame]!;
    const out: VectorPath[] = [];
    strokes(frame).forEach((stroke, i) => {
      const part = upto ? upto[i]! : 1;
      if (part <= 0) return;
      const mark = item.marks[i]!;
      for (const run of nib(stroke, colour(mark), part)) out.push(mark.o === undefined ? run : { ...run, opacity: mark.o });
    });
    if (!upto) live.current.frames[frame] = out;
    return out;
  };

  const latest = useRef(inked);
  latest.current = inked;

  useLayoutEffect(() => {
    live.current.frames = [];
    if (live.current.drawn) vector.current?.set({ paths: inked(live.current.frame) });
  }, [page, item.crayon]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    if (!live.current.drawn) {
      const spans: [number, number][] = [];
      let at = item.wait ?? 0;
      for (const mark of item.marks) {
        let length = 0;
        for (let i = 1; i < mark.p.length; i++) length += Math.hypot(mark.p[i]![0] - mark.p[i - 1]![0], mark.p[i]![1] - mark.p[i - 1]![1]);
        at += mark.wait ?? 0;
        const takes = Math.max(40, (length / PEN_SPEED) * 1000);
        spans.push([at, takes]);
        at += takes + PEN_LIFT_MS;
      }
      const began = performance.now();
      timer = setInterval(() => {
        const t = performance.now() - began;
        vector.current?.set({ paths: latest.current(0, spans.map(([from, takes]) => Math.min(1, Math.max(0, (t - from) / takes)))) });
        if (t >= at) {
          clearInterval(timer);
          live.current.drawn = true;
          vector.current?.set({ paths: latest.current(0) });
        }
      }, 22);
    }
    const phase = item.id & 1;
    const stop = addBoiler((beat) => {
      if (!live.current.drawn || ((beat + phase) & 1) !== 0) return;
      live.current.frame = (live.current.frame + 1) % FRAMES;
      vector.current?.set({ paths: latest.current(live.current.frame) });
    });
    return () => {
      clearInterval(timer);
      stop();
    };
  }, []);

  return (
    <vector
      ref={vector}
      absolute={{ left: item.left, top: item.top }}
      w={item.w}
      h={item.h}
      viewBox={[item.w, item.h]}
      paths={live.current.drawn ? inked(live.current.frame) : []}
      opacity={item.erased ? 0 : faded ? 0.5 : 1}
      scale={item.erased ? 0.86 : 1}
      motion={{ dur: item.erased ? ERASE_MS / 1000 : 2.4, bounce: 0 }}
      inert
      noLook
      enter="none"
      exit="none"
    />
  );
}

/** The paper beside the writing, as spans of x: the ruled margin and the gutter past the writing's end. */
type Zones = { margin: readonly [number, number] | null; gutter: readonly [number, number] | null };

const SMALLEST = 44;

function zonesOf(w: number, margin: number): Zones {
  const edge = (hasMargin(margin) ? margin : BIND_W) + MEASURE;
  return {
    margin: hasMargin(margin) ? [BIND_W + 6, margin - 6] : null,
    gutter: w - 14 - edge >= SMALLEST + 2 * PAD ? [edge, w - 14] : null,
  };
}

const within = (item: Item, x: number, y: number) => x >= item.left + PAD / 2 && x <= item.left + item.w - PAD / 2 && y >= item.top + PAD / 2 && y <= item.top + item.h - PAD / 2;

/**
 * What lives on the page: a few doodles in the margins from the start, one more wherever empty
 * paper is tapped (tap a doodle to rub it out), and whatever the user draws by dragging.
 */
export function Margins({ page, w, h, margin, blank }: { page: Page; w: number; h: number; margin: number; blank: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const pen = useRef<{ x: number; y: number; points: Pt[]; drawing: boolean } | null>(null);
  const trail = useRef<HostElement | null>(null);
  const seeded = useRef(false);

  const zones = useMemo(() => zonesOf(w, margin), [w, margin]);
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    const rand = rng((Date.now() / 60_000) | 0);
    const spots: (readonly [keyof Zones, number, number])[] = [
      ["gutter", 0.3 + rand() * 0.4, 0.2 + rand() * 0.08],
      ["gutter", 0.3 + rand() * 0.4, 0.56 + rand() * 0.1],
      ["margin", 0.5, 0.64 + rand() * 0.05],
      ["margin", 0.5, 0.84 + rand() * 0.04],
    ];
    const drawings: number[] = [];
    while (drawings.length < spots.length) {
      const seed = ((rand() * 0xffff) | 0) + 8;
      if (seed % 23 >= 3 && drawings.every((other) => pickDoodle(other) !== pickDoodle(seed))) drawings.push(seed);
    }
    setItems((was) => [...was, ...spots.map((pinned, i) => ({ ...place(drawings[i]!, 0, 0, page.crayons, pinned[0] === "margin" ? (roomyMargin(margin) ? 58 : 40) : 64 + rand() * 20), pinned, wait: 500 + i * 650 }))]);
  }, [page, margin]);

  useEffect(() => {
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      setItems((was) => {
        const kept = was.filter((item) => !item.erased && (item.pinned || at - item.born < GONE_AFTER_MS));
        return kept.length === was.length ? was : kept;
      });
    }, 10_000);
    return () => clearInterval(timer);
  }, []);

  const erase = (id: number) => {
    setItems((was) => was.map((item) => (item.id === id ? { ...item, erased: true } : item)));
    setTimeout(() => setItems((was) => was.filter((item) => item.id !== id)), ERASE_MS + 40);
  };

  const add = (item: Item) =>
    setItems((was) => {
      const loose = was.filter((other) => !other.pinned && !other.erased);
      const drop = loose.length >= MOST ? loose[0]!.id : -1;
      if (drop >= 0) setTimeout(() => erase(drop), 0);
      return [...was, item];
    });

  const shown = useMemo(() => {
    const out: Item[] = [];
    for (const item of items) {
      if (!item.pinned) {
        out.push(item);
        continue;
      }
      const span = zones[item.pinned[0]];
      if (!span || span[1] - span[0] < item.w) continue;
      out.push({ ...item, left: span[0] + (span[1] - span[0] - item.w) * item.pinned[1], top: item.pinned[2] * h - item.h / 2 });
    }
    return out;
  }, [items, zones, h]);

  /** The span of paper a doodle at `x`, `y` may take: the margin, the gutter, or anywhere on a page with nothing written on it. */
  const roomAt = (x: number, y: number): readonly [number, number] | null => {
    if (y < HEAD_H) return null;
    for (const span of [zones.margin, zones.gutter]) if (span && x >= span[0] && x <= span[1]) return span;
    return blank && x > BIND_W + 6 ? [BIND_W + 6, w - 14] : null;
  };

  const tap = (x: number, y: number) => {
    const hit = [...shown].reverse().find((item) => !item.erased && within(item, x, y));
    if (hit) return erase(hit.id);
    const room = roomAt(x, y);
    if (!room) return;
    const seed = ((Math.random() * 0xfffff) | 0) + 1;
    const fits = room[1] - room[0] - 2 * PAD;
    if (fits < SMALLEST) return;
    const size = Math.min(72 + rng(seed)() * 40, fits);
    const half = size / 2 + PAD;
    add(place(seed, Math.min(room[1] - half, Math.max(room[0] + half, x)), y, page.crayons, size));
  };

  const trailPaths = (points: Pt[]): VectorPath[] => (points.length < 2 ? [] : nib(draw(points, { seed: 5, weight: 1.6, wander: 0.2, boil: 0 }), page.ink));

  return (
    <box
      absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
      noLook
      onDrag={(d: { phase: string; x: number; y: number }) => {
        if (d.phase === "start") {
          const mine = roomAt(d.x, d.y) || shown.some((item) => !item.erased && within(item, d.x, d.y));
          pen.current = mine ? { x: d.x, y: d.y, points: [[d.x, d.y]], drawing: false } : null;
          if (mine) wakeScene();
          return;
        }
        const stroke = pen.current;
        if (!stroke) return;
        const last = stroke.points[stroke.points.length - 1]!;
        if (Math.hypot(d.x - last[0], d.y - last[1]) >= 3) stroke.points.push([d.x, d.y]);
        if (!stroke.drawing && Math.hypot(d.x - stroke.x, d.y - stroke.y) > 7) stroke.drawing = true;
        if (d.phase !== "end") {
          if (stroke.drawing) trail.current?.set({ paths: trailPaths(stroke.points) });
          return;
        }
        pen.current = null;
        trail.current?.set({ paths: [] });
        if (!stroke.drawing) return tap(stroke.x, stroke.y);
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const [px, py] of stroke.points) {
          x0 = Math.min(x0, px);
          y0 = Math.min(y0, py);
          x1 = Math.max(x1, px);
          y1 = Math.max(y1, py);
        }
        add({ id: nextId++, left: x0 - PAD, top: y0 - PAD, w: x1 - x0 + 2 * PAD, h: y1 - y0 + 2 * PAD, marks: [{ p: stroke.points.map(([px, py]): Pt => [px - x0 + PAD, py - y0 + PAD]), w: 1.6 }], seed: 5, crayon: page.ink, born: Date.now(), own: true });
      }}
    >
      {shown.map((item) => (
        <Drawn key={item.id} item={item} page={page} faded={!item.pinned && now - item.born > PALES_AFTER_MS} />
      ))}
      <vector ref={trail} absolute={{ left: 0, top: 0 }} w={w} h={h} viewBox={[w, h]} paths={[]} inert noLook enter="none" />
    </box>
  );
}
