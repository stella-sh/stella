/**
 * The safe boundary a runtime update waits for (Rahul, #156262: runtime updates go in right away, even while tasks
 * run, and never cut a step that can't be safely redone). Every tool call a model makes is counted while it runs; an
 * update closes the gate so no new one starts, waits a few seconds for the ones running to end, and only then replaces
 * the worker. Calls held at the gate resume when the update gives up, or come back "not run" when the worker goes, so
 * the task runs them again on the new worker. A call still running when the wait ends is never cut: the update gives
 * up and tries again later.
 */

import { forkCancelableTimeout } from "../integrations/effect-runtime.js";

type Gate = { opened: Promise<void>; open: () => void; retired: boolean; held: number; cancelFailsafe?: () => void };

/** How long a result written just after its call ends gets to land before the worker is replaced. */
const RESULT_SETTLE_MS = 1_000;

/** How often a wait for running calls asks whether it may go on. */
const WAIT_STEP_MS = 500;

/** A gate nobody retires or reopens (an update that lost its way) opens by itself after this long. */
const GATE_FAILSAFE_MS = 60_000;

/**
 * How long a call made from inside a code cell counts. A cell that gives up on one doesn't end it, and one that never
 * settles would hold every update from then on. By now nobody has waited for its answer for a long time (a request to
 * the runtime gives up after the same 30 min).
 */
const NESTED_CALL_COUNTS_MS = 30 * 60_000;

let running = 0;
/** When each running call started. */
const startTimes = new Set<{ at: number }>();
let gate: Gate | null = null;
const settled = new Set<() => void>();

export const TOOL_CALL_NOT_RUN =
  "Not run: Stella replaced its runtime for an update just as this call came in, so nothing of it happened. Run it again.";

const ended = () => {
  running -= 1;
  if (running === 0) for (const wake of [...settled]) wake();
};

const count = (): (() => void) => {
  running += 1;
  const started = { at: performance.now() };
  startTimes.add(started);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    startTimes.delete(started);
    ended();
  };
};

/** Counts a call while it runs, without the gate: a tool called from inside another (a code cell's `tools.x`). */
export const countNestedToolCall = (): (() => void) => {
  const leave = count();
  const cancel = forkCancelableTimeout(NESTED_CALL_COUNTS_MS, leave);
  return () => {
    cancel();
    leave();
  };
};

/**
 * A model's tool call, about to start: waits while an update holds the gate. Returns the call's end, or null when the
 * worker is being replaced and the call must not start.
 */
export const enterToolCall = async (): Promise<(() => void) | null> => {
  // After the worker is told to go, a new call never starts and isn't answered: it ends with the worker, and its task
  // runs it again on the next one.
  if (gate?.retired) await new Promise<never>(() => {});
  while (gate) {
    const held = gate;
    held.held += 1;
    await held.opened;
    held.held -= 1;
    if (held.retired) return null;
  }
  return count();
};

export const toolCallsRunning = (): number => running;

/** Whether a call that was already running at `at` still is. */
export const toolCallRunsSince = (at: number): boolean => {
  for (const started of startTimes) if (started.at <= at) return true;
  return false;
};

/**
 * Closes the gate and waits up to `ms` for every running call to end. True: none runs and the gate stays closed until
 * `retireToolCalls` or `reopenToolCalls`. False: the gate is open again and the calls go on. `mayWait` turning false
 * ends the wait early.
 */
export const drainToolCalls = async (ms: number, mayWait?: () => Promise<boolean>): Promise<boolean> => {
  if (!gate) {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    gate = { opened, open, retired: false, held: 0 };
  }
  const hadCalls = running > 0;
  const until = performance.now() + ms;
  while (running > 0) {
    const left = until - performance.now();
    if (left <= 0 || (mayWait && !(await mayWait()))) break;
    let wake!: () => void;
    const quiet = new Promise<void>((resolve) => {
      wake = resolve;
    });
    settled.add(wake);
    const cancel = forkCancelableTimeout(mayWait ? Math.min(left, WAIT_STEP_MS) : left, wake);
    try {
      await quiet;
    } finally {
      cancel();
      settled.delete(wake);
    }
  }
  // A call that has just ended still has its result to record (the run writes it after the call returns): the gate
  // stays shut a moment longer so that lands before the worker goes, else the call reads as interrupted.
  if (running === 0) {
    if (hadCalls) await new Promise<void>((resolve) => forkCancelableTimeout(RESULT_SETTLE_MS, resolve));
    if (running > 0) {
      reopenToolCalls();
      return false;
    }
    const closed = gate;
    if (closed && !closed.cancelFailsafe) {
      closed.cancelFailsafe = forkCancelableTimeout(GATE_FAILSAFE_MS, () => {
        if (gate === closed) reopenToolCalls();
      });
    }
    return true;
  }
  reopenToolCalls();
  return false;
};

/** The update gave up: held calls start now. */
export const reopenToolCalls = (): void => {
  const closed = gate;
  if (!closed || closed.retired) return;
  gate = null;
  closed.cancelFailsafe?.();
  closed.open();
};

/** The worker is being replaced: held calls return "not run" (the gate stays shut for anything after). How many were held. */
export const retireToolCalls = (): number => {
  if (!gate) return 0;
  gate.cancelFailsafe?.();
  gate.retired = true;
  gate.open();
  return gate.held;
};

export const toolCallsHeld = (): boolean => gate !== null && !gate.retired;