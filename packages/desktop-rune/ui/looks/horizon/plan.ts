import { useSyncExternalStore } from "react";

/**
 * Where everything stands in a window of a given width. The conversation keeps to the start side
 * and the sky has the rest; everything the user operates is one line on the ground at the foot.
 * A window too narrow for both gives the conversation its whole width and the line a second row.
 */
export type Plan = {
  /** The conversation stands beside an open sky, and the strip is one row. */
  wide: boolean;
  /** How far the conversation and the strip stand in from the window's edges. */
  edge: number;
  /** The conversation's measure: its messages and its composer row share both edges. */
  column: number;
  /** Where the open sky begins across the window (0: the conversation spans it). */
  field: number;
  /** How much the readouts say: 3 the hour, the sun's times and the moon by name; 2 the moon as its mark alone; 1 the hour; 0 nothing. */
  readouts: 0 | 1 | 2 | 3;
};

/** The composer's centre line above the window's foot, and the row's height. */
export const ROW = { centre: 37, h: 46 };
/** The second row a narrow window's strip takes, under the composer. */
export const FOOT = 46;
/** What the app's chat region keeps clear on each side of its composer row. */
export const COMPOSER_INSET = 48;

/** The conversation's measures, widest first: a window takes the first it has room for. The app's composer keeps its full form from 600 across, which is the least a measure may leave it. */
const MEASURES: [from: number, column: number][] = [
  [1640, 660],
  [1480, 600],
  [1360, 560],
  [1240, 520],
  [1140, 504],
];

/** The places' row beside the composer, and what the strip's far end keeps from the window's edge. */
export const PLACES = { gap: 14, w: 150 };
export const STRIP_END = 28;
/** The room each level of readouts needs between the places and the window's far edge. */
const READOUT_ROOM: [room: number, readouts: Plan["readouts"]][] = [
  [712, 3],
  [577, 2],
  [392, 1],
];

export function planOf(w: number): Plan {
  const fit = MEASURES.find(([from]) => w >= from);
  if (!fit) return { wide: false, edge: w < 600 ? 8 : 16, column: 800, field: 0, readouts: w >= 840 ? 2 : w >= 540 ? 1 : 0 };
  const column = fit[1];
  const room = w - STRIP_END - (COMPOSER_INSET + column + PLACES.gap + PLACES.w);
  const readouts = READOUT_ROOM.find(([needs]) => room >= needs)?.[1] ?? 0;
  return { wide: true, edge: COMPOSER_INSET, column, field: COMPOSER_INSET + column + COMPOSER_INSET, readouts };
}

const keyOf = (p: Plan) => `${p.wide}${p.column}${p.edge}${p.readouts}`;

let current = planOf(typeof window === "undefined" ? 1400 : window.innerWidth);
const listeners = new Set<() => void>();

export const plan = () => current;

/** The window is `w` wide now: the plan changes only when it crosses into another measure. */
export function fitPlan(w: number) {
  const next = planOf(w);
  if (keyOf(next) === keyOf(current)) return;
  current = next;
  for (const listener of listeners) listener();
}

export function onPlan(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const usePlan = () => useSyncExternalStore(onPlan, plan, plan);
