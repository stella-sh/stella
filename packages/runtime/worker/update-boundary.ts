/** How long a runtime update waits for the tool calls running to end, holding new ones. One still running is never cut. */
export const UPDATE_STEP_GRACE_MS = 8_000;
/** How long a check waits out calls, syncs and offers in flight, which end within moments. */
export const UPDATE_SETTLE_MS = 4_000;
const PROTECTED = new Set(["sign-in-callback", "lent-ai"]);

export type UpdateStep = "check" | "retire";

/**
 * Whether the worker may be replaced now (Rahul, #156262: runtime updates go in right away, also while tasks run; their
 * runs carry on from the journal on the next worker). What holds it: a reply being written (never cut mid-text); a
 * sign-in callback or lent AI; and on "retire", a tool call that doesn't end within 8 s of holding new ones
 * (update-drain.ts): a call is never cut (a payment or a send can't be safely redone), so the update tries again later.
 * Model calls between tool calls are not waited for: they run again. The new worker reattaches the task's managed
 * shells; work bound to this worker (e.g. a live JS evaluation) gets a restart notice.
 */
export const createUpdateBoundary = (options: {
  activity: () => Promise<"ready" | "working" | "answering">;
  holds: () => string[];
  drain: (ms: number) => Promise<boolean>;
  reopen: () => void;
  running: () => number;
  log: (event: string, data: Record<string, unknown>) => void;
}) => {
  const judge = async (step: UpdateStep): Promise<string[]> => {
    if ((await options.activity()) === "answering") return ["answering"];
    const holds = options.holds();
    const protectedWork = holds.filter((hold) => PROTECTED.has(hold));
    if (protectedWork.length > 0) return protectedWork;
    if (step === "check") return [];
    const startedAt = performance.now();
    const running = options.running();
    if (!(await options.drain(UPDATE_STEP_GRACE_MS))) {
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

