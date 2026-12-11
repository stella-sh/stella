import type { HostElement } from "../../../../host/reconciler";
import type { Frame, Loop } from "../../../rune";

export type Ref = { current: HostElement | null };

/** The island's spring: soft, with a real bounce. */
export const BOUNCY = { dur: 0.55, bounce: 0.62 };
export const SNAPPY = { dur: 0.32, bounce: 0.45 };

/** Pushes an element to a pose and lets its spring bring it back: a squash, a wobble, a hop. */
export function poke(ref: Ref, pose: { scale?: number; rotate?: number; y?: number }, backAfter = 110) {
  ref.current?.set(pose);
  setTimeout(() => ref.current?.set({ scale: pose.scale === undefined ? undefined : 1, rotate: pose.rotate === undefined ? undefined : 0, y: pose.y === undefined ? undefined : 0 }), backAfter);
}

/** A shake that swings both ways before it settles. */
export function shake(ref: Ref, by: number) {
  ref.current?.set({ rotate: by });
  setTimeout(() => ref.current?.set({ rotate: -by * 0.7 }), 90);
  setTimeout(() => ref.current?.set({ rotate: by * 0.35 }), 180);
  setTimeout(() => ref.current?.set({ rotate: 0 }), 270);
}

/** Something dropped from `0` to `dist` below, landing with two small bounces, played once. */
export function dropLoop(dist: number, seconds = 0.95, spin = 0): Loop {
  const frames: Frame[] = [];
  const first = Math.min(24, dist * 0.2);
  const second = first * 0.34;
  for (let i = 0; i <= 20; i++) {
    const at = i / 20;
    let y: number;
    if (at <= 0.5) y = dist * (at / 0.5) ** 2;
    else if (at <= 0.8) {
      const u = (at - 0.5) / 0.3;
      y = dist - first * 4 * u * (1 - u);
    } else if (at <= 0.95) {
      const u = (at - 0.8) / 0.15;
      y = dist - second * 4 * u * (1 - u);
    } else y = dist;
    frames.push({ at, y, rotate: spin * Math.min(1, at / 0.5) });
  }
  return { kind: "sequence", period: seconds, times: 1, ease: "linear", frames };
}

/** A sparkle flying out along (`dx`, `dy`) and winking out, played once. */
export function flingLoop(dx: number, dy: number, seconds: number): Loop {
  return {
    kind: "sequence",
    period: seconds,
    times: 1,
    ease: "easeOut",
    frames: [
      { at: 0, x: 0, y: 0, scale: 0.2, opacity: 1, rotate: 0 },
      { at: 0.4, x: dx * 0.82, y: dy * 0.82, scale: 1, opacity: 1, rotate: 0.6 },
      { at: 1, x: dx, y: dy + 7, scale: 0.1, opacity: 0, rotate: 1.2 },
    ],
  };
}

/** A ring that spreads and fades, played once. */
export const spreadLoop = (seconds: number, from = 0.15): Loop => ({
  kind: "sequence",
  period: seconds,
  times: 1,
  ease: "easeOut",
  frames: [
    { at: 0, scale: from, opacity: 0.95 },
    { at: 0.6, scale: 0.85, opacity: 0.7 },
    { at: 1, scale: 1.1, opacity: 0 },
  ],
});

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const between = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
export const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
