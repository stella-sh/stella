import { backoff } from "@stella/contracts/backoff";
import { savedWaitMs, steadyNow } from "@stella/contracts/server-clock";
import { forkDelayedCall } from "./cloud-effect-runtime.js";

/**
 * The drain loop the desktop-to-cloud queues share (agent records, Claude session sync, the transcript and journal
 * outboxes). A queue keeps its own stored rows and decides what each answer means (`deliveryVerdict`, `backoff`); this
 * runs its passes: one at a time, the next at the soonest time anyone asked for, none while there is no account to
 * send as (it looks again after `signedOutWaitMs` while anything is queued), and none after `stop`. A pass that throws
 * (storage busy, a bug) is logged through `onError`, tried again after a bounded backoff, and rejects the `drain` call
 * that asked for it.
 */
const FAILED_PASS_RETRY_MS = 1_000;
const FAILED_PASS_RETRY_MAX_MS = 60_000;

export type OutboxDrain = {
  /** A pass now, or right after the one running, so what was saved before the call is part of it; rejects if it threw. */
  drain: () => Promise<void>;
  /** A pass in `delayMs`, unless one is already due sooner. */
  schedule: (delayMs: number) => void;
  resume: () => void;
  stop: () => void;
  readonly stopped: boolean;
};

export const createOutboxDrain = <Account>(options: {
  /** Who rows go out as now, or null while signed out: the pass doesn't run and is looked at again later. */
  account: () => Account | null | Promise<Account | null>;
  signedOutWaitMs: number;
  /** Whether anything is queued at all, so a signed-out queue only keeps looking while it is. */
  pending: () => boolean;
  /** Sends what is due; resolves to the ms until the next pass is needed, or null when nothing is left to send. */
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
      // Nobody waits on a timer's pass: a failure is already logged and retried.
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
    // Its own pass, whether the one it waited behind failed or not.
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

/**
 * The first row whose saved next-attempt time has come (one further off than `maxWaitMs` was written by a wrong clock
 * and is due now), else the ms until the soonest one's has; null when there are no rows.
 */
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