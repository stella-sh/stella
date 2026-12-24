/** How long a runtime update waits for the tool calls running to end, holding new ones. One still running is never cut. */
export const UPDATE_STEP_GRACE_MS = 8_000;
/**
 * With many helpers some call is always running, so the 8 s never suffice. After this many refusals in a row for running
 * calls, the next check holds new ones until the running ones end: a command goes to the background after 2 min, a code
 * cell after 2.5. One that doesn't end by then lets everyone go on, and the next long wait comes much later.
 */
const REFUSALS_BEFORE_LONG_WAIT = 3;
export const UPDATE_LONG_WAIT_MS = 160_000;
const LONG_WAIT_AGAIN_MS = 15 * 60_000;
/** A long wait in which no call ends for this long is over: what still runs may never end. */
const LONG_WAIT_IDLE_MS = 60_000;
/** How long a check waits out calls, syncs and offers in flight, which end within moments. */
export const UPDATE_SETTLE_MS = 4_000;
const PROTECTED = new Set(["sign-in-callback", "lent-ai"]);

export type UpdateStep = "check" | "retire";

/**
 * Whether the worker may be replaced now (Rahul, #156262: runtime updates go in right away, also while tasks run; their
 * runs carry on from the journal on the next worker). What holds it: a reply being written (never cut mid-text); a
 * sign-in callback or lent AI; and on "retire", a tool call that doesn't end within 8 s of holding new ones
 * (update-drain.ts): a call is never cut (a payment or a send can't be safely redone), so the update tries again later,
 * and after a few such refusals waits longer once.
 * Model calls between tool calls are not waited for: they run again. The new worker reattaches the task's managed
 * shells; work bound to this worker (e.g. a live JS evaluation) gets a restart notice.
 */
export const createUpdateBoundary = (options: {
  activity: () => Promise<"ready" | "working" | "answering">;
  holds: () => string[];
  drain: (ms: number, mayWait?: () => Promise<boolean>) => Promise<boolean>;
  /** Something of the person's waits on this worker (a message just sent): a long wait gives way to it. */
  wanted: () => boolean;
  reopen: () => void;
  running: () => number;
  /** Whether a call that was already running at that moment (performance.now) still is. */
  runsSince: (at: number) => boolean;
  log: (event: string, data: Record<string, unknown>) => void;
}) => {
  let refusals = 0;
  let longWaitFrom = 0;
  let gaveUpAt = 0;
  const waitLong = async (): Promise<string[]> => {
    const startedAt = performance.now();
    const running = options.running();
    let fewest = running;
    let endedAt = startedAt;
    const drained = await options.drain(UPDATE_LONG_WAIT_MS, async () => {
      const now = performance.now();
      if (options.running() < fewest) {
        fewest = options.running();
        endedAt = now;
      }
      return now - endedAt < LONG_WAIT_IDLE_MS && !options.wanted() && (await options.activity()) !== "answering";
    });
    options.log("worker.update-long-wait", { running, left: options.running(), drained, ms: Math.round(performance.now() - startedAt) });
    // The gate stays shut for the "retire" that follows; should none come, it opens by itself.
    if (drained) return [];
    gaveUpAt = startedAt;
    longWaitFrom = performance.now() + LONG_WAIT_AGAIN_MS;
    return ["tool-calls"];
  };
  const judge = async (step: UpdateStep): Promise<string[]> => {
    if ((await options.activity()) === "answering") return ["answering"];
    const holds = options.holds();
    const protectedWork = holds.filter((hold) => PROTECTED.has(hold));
    if (protectedWork.length > 0) return protectedWork;
    if (step === "check") {
      // The call a long wait gave up on still runs: a try would only make everyone stand still for nothing.
      if (gaveUpAt > 0 && performance.now() < longWaitFrom && options.runsSince(gaveUpAt)) return ["tool-calls"];
      const long = refusals >= REFUSALS_BEFORE_LONG_WAIT && options.running() > 0 && performance.now() >= longWaitFrom;
      return long ? await waitLong() : [];
    }
    const startedAt = performance.now();
    const running = options.running();
    if (!(await options.drain(UPDATE_STEP_GRACE_MS))) {
      refusals += 1;
      options.log("worker.update-calls-running", { running: options.running(), ms: UPDATE_STEP_GRACE_MS });
      return ["tool-calls"];
    }
    // A reply that began while the calls ended is let finish too.
    if ((await options.activity()) === "answering") {
      options.reopen();
      return ["answering"];
    }
    if (running > 0) options.log("worker.update-calls-ended", { running, ms: Math.round(performance.now() - startedAt) });
    return [];
  };
  return async (step: UpdateStep = "check"): Promise<string[]> => {
    const blockers = await judge(step).catch((error: unknown) => {
      if (step === "retire") options.reopen();
      throw error;
    });
    // An earlier "retire" may have closed the gate: a retire refused now lets the held calls go.
    if (step === "retire" && blockers.length > 0) options.reopen();
    return blockers;
  };
};

