import { useSyncExternalStore } from "react";

/** The rail's width as drawn this frame, between the widths it glides from and to. */
let shown: number | null = null;
let frame = 0;
const listeners = new Set<() => void>();

const publish = (next: number) => {
  if (next === shown) return;
  shown = next;
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const STIFFNESS = 26;
const SETTLE_S = 0.36;

/** Moves the drawn width to `target`: at once, or along a critically damped ease (no overshoot) with everything beside the rail laid out on every frame of it. */
export function glideRail(target: number, animate: boolean) {
  cancelAnimationFrame(frame);
  const from = shown;
  if (!animate || from === null || Math.abs(from - target) < 1) {
    publish(target);
    return;
  }
  const start = performance.now();
  const step = () => {
    const s = (performance.now() - start) / 1000;
    if (s >= SETTLE_S) {
      publish(target);
      return;
    }
    const left = (1 + STIFFNESS * s) * Math.exp(-STIFFNESS * s);
    publish(Math.round((target + (from - target) * left) * 2) / 2);
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
}

/** The rail's drawn width; `resting` until it has glided anywhere. */
export function useGlidingWidth(resting: number): number {
  return useSyncExternalStore(subscribe, () => shown) ?? resting;
}
