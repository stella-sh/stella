import type { UpdatePatience } from "@stella/contracts/protocol/runtime-client";
import { admitSteps, holdNewSteps, stepsInProgress } from "../kernel/shared/step-gate.js";
import { sleepMs } from "./effect-runtime.js";

export const UPDATE_STEP_GRACE_MS = 8_000;
/** How long a check waits out calls, syncs and offers in flight, which end within moments. */
export const UPDATE_SETTLE_MS = 4_000;
/** How long one automatic try holds new steps back while those in progress finish. */
export const UPDATE_GAP_WAIT_MS = 15_000;
/** Steps stay held this long after a gap was found: the update takes the worker over within it. */
const UPDATE_GAP_HOLD_MS = 15_000;
/** After this long without a gap the update goes in as a clicked one does: tasks are stopped, resumed and told. */
const UPDATE_GAP_OVERDUE_MS = 30 * 60_000;
const UPDATE_WAIT_FORGOTTEN_MS = 6 * 60 * 60_000;
const UPDATE_CHECK_INTERVAL_MS = 200;
const BACKGROUND_STEPS = new Set(["shells", "code-running"]);

/**
 * What keeps an update from replacing this worker now. Running tasks never do for good: their journals pick them up in
 * the next worker. What a replacement does cost is the step it cuts short (a build, a script), so an automatic update
 * (`patient`) first looks for a gap with no step in progress, making one by holding new steps for a few seconds. With no
 * gap in 30 minutes it goes in like one the user clicked: after a short grace, and each task is told which of its
 * commands did not finish. An answer being written, a sign-in and lent AI always finish first; they end by themselves.
 */
export const createUpdateBoundary = (options: {
  activity: () => Promise<"ready" | "working" | "answering">;
  holds: () => string[];
  log: (event: string, data: Record<string, unknown>) => void;
}) => {
  let deadline = 0;
  let lastProbe = 0;
  let noted = false;
  let gapSince = 0;
  let gapAsked = 0;
  let gapHeldUntil = 0;

  const gap = async (patience: UpdatePatience): Promise<string[]> => {
    const until = performance.now() + UPDATE_GAP_WAIT_MS;
    for (;;) {
      const background = options.holds().filter((hold) => BACKGROUND_STEPS.has(hold));
      const steps = stepsInProgress();
      if (steps === 0 && background.length === 0) {
        holdNewSteps(UPDATE_GAP_HOLD_MS, "all");
        // Held before the last look: a step admitted meanwhile would show here.
        const activity = await options.activity();
        if (activity === "answering") {
          admitSteps();
          return ["answering"];
        }
        if (stepsInProgress() === 0) {
          if (patience === "look") admitSteps();
          else gapHeldUntil = performance.now() + UPDATE_GAP_HOLD_MS;
          options.log("worker.update-gap", { activity, patience, waitedMs: Math.round(performance.now() - gapSince) });
          return [];
        }
      }
      // Work left running in the background can take any time: holding other tasks for it would only idle them.
      if ((steps === 0 && background.length > 0) || performance.now() >= until) {
        admitSteps();
        return [...(steps > 0 ? ["step"] : []), ...background];
      }
      holdNewSteps(until - performance.now() + UPDATE_CHECK_INTERVAL_MS, "tasks");
      await sleepMs(UPDATE_CHECK_INTERVAL_MS);
    }
  };

  return async (patient?: UpdatePatience): Promise<string[]> => {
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
        gapSince = 0;
        return [];
      }
      // The gap an earlier check of this same update found, still held.
      if (lastProbe < gapHeldUntil && stepsInProgress() === 0 && !holds.some((hold) => BACKGROUND_STEPS.has(hold))) {
        holdNewSteps(UPDATE_GAP_HOLD_MS, "all");
        gapHeldUntil = performance.now() + UPDATE_GAP_HOLD_MS;
        return [];
      }
      if (patient) {
        if (!gapSince || lastProbe - gapAsked > UPDATE_WAIT_FORGOTTEN_MS) gapSince = lastProbe;
        gapAsked = lastProbe;
        if (lastProbe - gapSince < UPDATE_GAP_OVERDUE_MS) return await gap(patient);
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