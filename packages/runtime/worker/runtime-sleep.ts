import type { RuntimeSleepTicket } from "@stella/contracts/protocol/runtime-client";
import { forkDelayed, type WorkerTimerHandle } from "./effect-runtime.js";

export const RUNTIME_SLEEP_ENV = "STELLA_RUNTIME_SLEEP";
export const RUNTIME_SLEEP_AFTER_ENV = "STELLA_RUNTIME_SLEEP_AFTER_MS";
const DEFAULT_SLEEP_AFTER_MS = 30_000;
const BLOCKED_RECHECK_MS = 15_000;

export const runtimeSleepEnabled = (env: NodeJS.ProcessEnv): boolean =>
  env[RUNTIME_SLEEP_ENV]?.trim() === "1";

export const runtimeSleepAfterMs = (env: NodeJS.ProcessEnv): number => {
  const parsed = Number.parseInt(env[RUNTIME_SLEEP_AFTER_ENV]?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_SLEEP_AFTER_MS;
};

export type RuntimeSleepControllerOptions = {
  sleepAfterMs: number;
  blockers: () => string[];
  ticket: () => RuntimeSleepTicket;
  propose: (ticket: RuntimeSleepTicket) => Promise<boolean>;
  cancel: () => void;
  commit: (ticket: RuntimeSleepTicket) => void;
  log: (event: string, data: Record<string, unknown>) => void;
};

export type RuntimeSleepController = {
  noteActivity: () => void;
  stop: () => void;
  readonly committed: boolean;
};

export const createRuntimeSleepController = (
  options: RuntimeSleepControllerOptions,
): RuntimeSleepController => {
  let epoch = 0;
  let timer: WorkerTimerHandle | null = null;
  let proposing = false;
  let committed = false;
  let stopped = false;
  let lastBlockers = "";

  const arm = (delayMs = options.sleepAfterMs): void => {
    if (committed || stopped) return;
    timer?.cancel();
    timer = forkDelayed(delayMs, () => {
      timer = null;
      void evaluate();
    });
  };

  const evaluate = async (): Promise<void> => {
    if (committed || stopped || proposing) return;
    const blockers = options.blockers();
    if (blockers.length > 0) {
      const key = blockers.join(",");
      if (key !== lastBlockers) {
        lastBlockers = key;
        options.log("worker.sleep-blocked", { blockers: key });
      }
      arm(Math.min(options.sleepAfterMs, BLOCKED_RECHECK_MS));
      return;
    }
    lastBlockers = "";
    const proposedAt = epoch;
    const ticket = options.ticket();
    proposing = true;
    let accepted = false;
    try {
      accepted = await options.propose(ticket);
    } catch {
      accepted = false;
    } finally {
      proposing = false;
    }
    if (stopped) return;
    if (!accepted) {
      arm();
      return;
    }
    const late = epoch !== proposedAt ? ["activity"] : options.blockers();
    if (late.length > 0) {
      options.log("worker.sleep-cancelled", { blockers: late.join(",") });
      options.cancel();
      arm();
      return;
    }
    committed = true;
    timer?.cancel();
    timer = null;
    options.commit(ticket);
  };

  return {
    noteActivity: () => {
      epoch += 1;
      if (!proposing) arm();
    },
    stop: () => {
      stopped = true;
      timer?.cancel();
      timer = null;
    },
    get committed() {
      return committed;
    },
  };
};