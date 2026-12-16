import { forkTimeoutFiber } from "../connectors/timers.js";

/**
 * Where tasks may be held for a moment between steps, so a finished update can take over the worker without cutting a
 * step short. A step is one tool call an agent made. Only a new step waits: one in progress, and the calls it makes
 * itself, always run on. A hold ends by itself, so nothing here can stop a task for good.
 */
const inProgress = new Map<string, number>();
const waiting = new Set<() => void>();
let closed: "tasks" | "all" | null = null;
let cancelRelease: (() => void) | null = null;

export const stepsInProgress = (): number => inProgress.size;

export const admitSteps = (): void => {
  cancelRelease?.();
  cancelRelease = null;
  closed = null;
  for (const go of [...waiting]) go();
};

/** `tasks` leaves Stella's own replies to the user running; `all` is for the moment the worker is being replaced. */
export const holdNewSteps = (ms: number, who: "tasks" | "all"): void => {
  cancelRelease?.();
  closed = who;
  cancelRelease = forkTimeoutFiber(ms, admitSteps);
};

const admitted = (signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const go = () => {
      waiting.delete(go);
      signal?.removeEventListener("abort", go);
      resolve();
    };
    waiting.add(go);
    signal?.addEventListener("abort", go, { once: true });
  });

export const runStep = async <T>(
  { owner, task }: { owner: string; task: boolean },
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> => {
  while ((closed === "all" || (closed === "tasks" && task)) && !inProgress.has(owner) && !signal?.aborted) await admitted(signal);
  inProgress.set(owner, (inProgress.get(owner) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const left = (inProgress.get(owner) ?? 1) - 1;
    if (left > 0) inProgress.set(owner, left);
    else inProgress.delete(owner);
  }
};