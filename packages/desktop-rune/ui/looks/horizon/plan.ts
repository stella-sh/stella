import { useSyncExternalStore } from "react";

export type Plan = {
  wide: boolean;
  edge: number;
  column: number;
  field: number;
  readouts: 0 | 1 | 2 | 3;
};

export const ROW = { centre: 37, h: 46 };
export const FOOT = 46;
export const COMPOSER_INSET = 48;

const MEASURES: [from: number, column: number][] = [
  [1640, 660],
  [1480, 600],
  [1360, 560],
  [1240, 520],
  [1140, 504],
];

export const PLACES = { gap: 14, w: 150 };
export const STRIP_END = 28;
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
