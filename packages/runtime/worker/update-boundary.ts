import { sleepMs } from "./effect-runtime.js";

export const UPDATE_STEP_GRACE_MS = 8_000;
/** How long a check waits out calls, syncs and offers in flight, which end within moments. */
export const UPDATE_SETTLE_MS = 4_000;
const UPDATE_CHECK_INTERVAL_MS = 200;

export const createUpdateBoundary = (options: {
  activity: () => Promise<"ready" | "working" | "answering">;
  holds: () => string[];
  log: (event: string, data: Record<string, unknown>) => void;
}) => {
  let deadline = 0;
  let lastProbe = 0;
  let noted = false;
  return async (): Promise<string[]> => {
    const start = performance.now();
    if (start - lastProbe > 60_000) deadline = 0;
    for (;;) {
      const activity = await options.activity();
      lastProbe = performance.now();
      if (activity === "answering") return ["answering"];
      const holds = options.holds().filter((hold) => hold !== "code-recent");
      const protectedWork = holds.filter((hold) => hold === "sign-in-callback" || hold === "lent-ai");
      if (protectedWork.length > 0) return protectedWork;
      // A started shell, code helper or upkeep job isn't evidence of a live
      // turn. Use the run registry, never the worker's process tree, for that.
      if (activity === "ready") {
        deadline = 0;
        return [];
      }
      if (!deadline) {
        deadline = lastProbe + UPDATE_STEP_GRACE_MS;
        noted = false;
        options.log("worker.update-grace", { activity, holds, ms: UPDATE_STEP_GRACE_MS });
      }
      const remaining = deadline - lastProbe;
      if (remaining <= 0) {
        if (!noted) options.log("worker.update-resuming", { activity, holds });
        noted = true;
        return [];
      }
      await sleepMs(Math.min(remaining, UPDATE_CHECK_INTERVAL_MS));
    }
  };
};