import { createContext, useContext, useEffect, useRef } from "react";
import type { Scene, Season } from "../palette";
import { GROUND_H, lawnTop, shoreTop } from "./art";

export type Ticker = (now: number, dt: number, resting: boolean) => void;

/** What every piece of the scene knows: its colours, the window, and how to reach the others. */
export type Island = {
  s: Scene;
  season: Season;
  w: number;
  h: number;
  /** Where the ground strip begins. */
  top: number;
  /** A burst of sparkles at a point. */
  sparkle: (x: number, y: number, count?: number, color?: string) => void;
  /** Leaves (or petals, or snow) let go at a point. */
  shed: (x: number, y: number, count?: number) => void;
  /** Joins the scene's one clock; returns how to leave it. */
  onTick: (tick: Ticker) => () => void;
};

export const IslandContext = createContext<Island | null>(null);

export function useIsland(): Island {
  const island = useContext(IslandContext);
  if (!island) throw new Error("The island's pieces are drawn inside its scene.");
  return island;
}

/** Runs `tick` on the scene's clock for as long as the component is mounted. */
export function useIslandTick(tick: Ticker) {
  const { onTick } = useIsland();
  const latest = useRef(tick);
  latest.current = tick;
  useEffect(() => onTick((now, dt, resting) => latest.current(now, dt, resting)), [onTick]);
}

/** Timers that end with the component. */
export function useLater() {
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const timer of all) clearTimeout(timer);
      all.clear();
    };
  }, []);
  return useRef((run: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      run();
    }, ms);
    timers.current.add(timer);
  }).current;
}

export type Spot = { x: number; y: number; scale: number };

/** A point standing on the lawn: `depth` 0 is the crest at the back, 1 the edge of the sand. */
export function standing(w: number, h: number, x: number, depth: number): { x: number; y: number } {
  const crest = lawnTop(x, w);
  return { x, y: h - GROUND_H + crest + 14 + depth * (shoreTop(x) - crest - 28) };
}

/** Where everything stands for a window of this size: fewer things as it narrows, so nothing crowds. */
export function plan(w: number, h: number) {
  const wide = w >= 980;
  const mid = w >= 660;
  const at = (x: number, depth: number, scale: number): Spot => ({ ...standing(w, h, x, depth), scale });
  const k = wide ? 1 : mid ? 0.88 : 0.76;
  const treeL = at(wide ? 158 : mid ? 112 : 70, 0.44, k);
  const treeR = at(w - (wide ? 176 : mid ? 118 : 74), 0.52, 1.06 * k);
  const mailbox = at(wide ? 84 : mid ? 60 : 40, 0.92, wide ? 1 : 0.86);
  const sign = wide ? at(w - 318, 0.74, 0.96) : null;
  const lantern = mid ? at(wide ? 292 : 214, 0.66, wide ? 1 : 0.9) : null;
  const pines: Spot[] = mid ? [at(44, 0.06, 0.7), at(w - 58, 0.1, 0.88), ...(wide ? [at(w - 300, 0.02, 0.6)] : [])] : [at(w - 30, 0.06, 0.66)];
  const flowers: (Spot & { color: number; kind: number })[] = [
    { ...at(mailbox.x + (mid ? 46 : 40), 0.97, mid ? 0.95 : 0.84), color: 0, kind: 0 },
    ...(mid ? [{ ...at(mailbox.x + 74, 0.86, 0.8), color: 1, kind: 1 }] : []),
    { ...at(treeL.x + 84 * k, 0.62, 0.85), color: 2, kind: 0 },
    { ...at(w - (wide ? 92 : 48), 0.94, 1), color: 3, kind: 1 },
    { ...at(w - (wide ? 124 : 76), 1, 0.82), color: 1, kind: 0 },
    ...(mid ? [{ ...at(w - (wide ? 60 : 30), 0.82, 0.78), color: 4, kind: 0 }] : []),
    ...(sign ? [{ ...at(sign.x - 44, 0.84, 0.86), color: 0, kind: 1 }, { ...at(sign.x + 50, 0.9, 0.74), color: 2, kind: 0 }] : []),
    ...(lantern && wide ? [{ ...at(lantern.x + 40, 0.78, 0.78), color: 3, kind: 0 }] : []),
  ];
  return { wide, mid, treeL, treeR, mailbox, sign, lantern, pines, flowers };
}

export type Plan = ReturnType<typeof plan>;
