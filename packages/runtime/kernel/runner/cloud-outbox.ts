import { backoff } from "@stella/contracts/backoff";
import { savedWaitMs, steadyNow } from "@stella/contracts/server-clock";
import { forkDelayedCall } from "./cloud-effect-runtime.js";

const FAILED_PASS_RETRY_MS = 1_000;
const FAILED_PASS_RETRY_MAX_MS = 60_000;

export type OutboxDrain = {
  drain: () => Promise<void>;
  schedule: (delayMs: number) => void;
  resume: () => void;
  stop: () => void;
  readonly stopped: boolean;
};

export const createOutboxDrain = <Account>(options: {
  account: () => Account | null | Promise<Account | null>;
  signedOutWaitMs: number;
  pending: () => boolean;
  pass: (account: Account) => Promise<number | null>;
  onError: (error: unknown) => void;
}): OutboxDrain => {
  let stopped = false;
  let running: Promise<void> | null = null;
  let again: Promise<void> | null = null;
  let cancelTimer: (() => void) | null = null;
  let timerAt = Number.POSITIVE_INFINITY;
  let timerWaitMs = 0;
  let failures = 0;

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    const wait = Math.max(0, delayMs);
    const at = steadyNow() + wait;
    // An immediate wake always replaces a delayed timer: after a suspend the steady clock says it is overdue while the
    // timer itself can still have most of its delay left.
    if (cancelTimer && timerAt <= at && !(wait === 0 && timerWaitMs > 0)) return;
    cancelTimer?.();
    timerAt = at;
    timerWaitMs = wait;
    cancelTimer = forkDelayedCall(wait, () => {
      cancelTimer = null;
      timerAt = Number.POSITIVE_INFINITY;
      drain().catch(() => undefined);
    });
  };

  const pass = async (): Promise<void> => {
    const account = await options.account();
    if (stopped) return;
    if (account === null) {
      if (options.pending()) schedule(options.signedOutWaitMs);
      return;
    }
    const nextMs = await options.pass(account);
    failures = 0;
    if (nextMs !== null) schedule(nextMs);
  };

  const run = (): Promise<void> => {
    const current: Promise<void> = pass()
      .catch((error: unknown) => {
        options.onError(error);
        failures += 1;
        schedule(backoff(failures, FAILED_PASS_RETRY_MS, FAILED_PASS_RETRY_MAX_MS));
        throw error;
      })
      .finally(() => {
        if (running === current) running = null;
      });
    running = current;
    return current;
  };

  const drain = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (!running) return run();
    const next = (): Promise<void> | undefined => {
      again = null;
      return stopped ? undefined : (running ?? run());
    };
    again ??= running.then(next, next);
    return again;
  };

  return {
    drain,
    schedule,
    resume: () => {
      stopped = false;
      schedule(0);
    },
    stop: () => {
      stopped = true;
      cancelTimer?.();
      cancelTimer = null;
      timerAt = Number.POSITIVE_INFINITY;
    },
    get stopped() {
      return stopped;
    },
  };
};

export const firstDue = <Row extends { nextAttemptAt: number }>(
  rows: readonly Row[],
  maxWaitMs: number,
): { row: Row } | { waitMs: number } | null => {
  if (rows.length === 0) return null;
  const now = Date.now();
  const waits = rows.map((row) => savedWaitMs(row.nextAttemptAt, maxWaitMs, now));
  const due = waits.indexOf(0);
  return due >= 0 ? { row: rows[due]! } : { waitMs: Math.min(...waits) };
};