import { performance } from "node:perf_hooks";
import { forkEvery } from "@stella/node-shared/shared/effect-timers.js";

const TICK_MS = 250;
/** A tick this much later than due counts as the event loop (or the whole process) stalling. */
const STALL_SLACK_MS = 40;

/**
 * Like a wall-clock timeout, but time this process spent unable to run (a blocked event loop, a computer
 * so loaded the process isn't scheduled) doesn't count toward it: a probe that waited 34 s for Stella
 * itself to get back to it didn't take 34 s to answer. `maxWallMs` still ends it after that long in any
 * case. Returns a function that cancels it.
 */
export const lagAwareTimeout = (
  ms: number,
  onTimeout: () => void,
  options: { maxWallMs?: number } = {},
): (() => void) => {
  const start = performance.now();
  const maxWallMs = options.maxWallMs ?? ms * 6;
  let last = start;
  let stalled = 0;
  let done = false;
  const stopTicks = forkEvery(TICK_MS, () => {
    const now = performance.now();
    const late = now - last - TICK_MS;
    if (late > STALL_SLACK_MS) stalled += late;
    last = now;
    const wall = now - start;
    if (wall - stalled >= ms || wall >= maxWallMs) {
      cancel();
      onTimeout();
    }
  });
  const cancel = () => {
    if (done) return;
    done = true;
    stopTicks();
  };
  return cancel;
};

