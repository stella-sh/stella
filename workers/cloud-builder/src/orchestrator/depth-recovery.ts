import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import { errorMessage, log } from "./support.js";

// The generic Workers RPC error and the version returned by R2. Don't confuse the
// platform's hop limit with an agent's own nesting limit or an upstream 429.
const depthExceeded = (error: unknown) =>
  /subrequest depth limit exceeded|exceeded the maximum Workers subrequest depth/iu.test(errorMessage(error));
const MAX_RESUMES = 3;
const MAX_WAITING = 512;
const ALARM_BATCH = 32;
const MAX_WAIT_MS = 30_000;
const START_DELAY_MS = 2_000;
type PendingStart = { at: number; run: () => void };

/**
 * A DO can inherit the chain of a new incoming RPC while it awaits an unrelated read.
 * Reissuing in the same turn just hits the same limit. Resume the individual read (or
 * idempotent reservation) in an alarm. Never rerun a generation, tool, send or charge.
 * The task already has a durable checkpoint; an isolate restart recovers from there,
 * so a second durable queue here would run the operation twice.
 */
export class DepthRecovery {
  readonly #waiting = new Set<() => void>();
  readonly #starts = new Set<PendingStart>();
  #deadline?: () => void;
  #arming?: Promise<void>;
  readonly #arm: () => Promise<void>;

  constructor(arm: () => Promise<void>) {
    this.#arm = arm;
  }

  // Prefer initiating the operation in an alarm. Do not keep an alarm open for
  // the reply: it may itself need a new alarm (a simultaneous report, tool
  // call, or the next helper). This queue is not a second persistent source
  // of work. On isolate death Pi's task checkpoint, or the caller of the RPC,
  // owns recovery. There is no retry here, not even for a depth error.
  start<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const remove = () => {
        if (!this.#starts.delete(entry)) return false;
        signal?.removeEventListener("abort", abort);
        if (!this.#starts.size) {
          this.#deadline?.();
          this.#deadline = undefined;
        }
        return true;
      };
      const abort = () => {
        if (remove()) reject(signal?.reason);
      };
      const entry: PendingStart = {
        at: Date.now(),
        run: () => {
          // Only the first of abort, alarm or timer can claim this operation.
          if (!remove()) return;
          try {
            signal?.throwIfAborted();
            resolve(operation());
          } catch (error) {
            reject(error);
          }
        },
      };
      this.#starts.add(entry);
      signal?.addEventListener("abort", abort, { once: true });
      this.#watchDeadline();
      // A failed arm must not fail any generation either: the timer still owns it.
      this.#arming ??= this.#arm().catch(() => undefined).finally(() => { this.#arming = undefined; });
    });
  }

  // Alarms cannot overlap. A slow alarm may be awaiting the very operation
  // that needs to start next. Prefer a fresh chain, but never require one.
  #watchDeadline(): void {
    if (this.#deadline !== undefined) return;
    const first = this.#starts.values().next().value;
    if (!first) return;
    const deadline = forkDelayed(Math.max(0, first.at + START_DELAY_MS - Date.now()), () => {
      // Interrupting is asynchronous: only the current deadline may run.
      if (this.#deadline !== deadline) return;
      this.#deadline = undefined;
      const now = Date.now();
      let count = 0;
      let waitMs = 0;
      for (const entry of this.#starts) {
        if (now - entry.at < START_DELAY_MS) break;
        waitMs = Math.max(waitMs, now - entry.at);
        entry.run();
        count++;
      }
      if (count) log("info", "pi_start_late", { count, waitMs });
      this.#watchDeadline();
    });
    this.#deadline = deadline;
  }

  async run<T>(step: string, operation: () => Promise<T>): Promise<T> {
    const attempt = async (resumes: number): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        if (!depthExceeded(error) || resumes >= MAX_RESUMES || this.#waiting.size >= MAX_WAITING) throw error;
        return await new Promise<T>((resolve, reject) => {
          const resume = () => {
            if (!this.#waiting.delete(resume)) return;
            stopTimer();
            log("info", "pi_depth_resume", { step, attempt: resumes + 1 });
            resolve(attempt(resumes + 1));
          };
          const cancel = () => {
            if (!this.#waiting.delete(resume)) return;
            stopTimer();
            reject(error);
          };
          const stopTimer = forkDelayed(MAX_WAIT_MS, cancel);
          this.#waiting.add(resume);
          void this.#arm().catch(cancel);
        });
      }
    };
    return await attempt(0);
  }

  // Start the operation here, not in a caller awakened after this alarm has returned.
  // Never await a nested retry from the alarm that must finish before it can fire again.
  resume(): void {
    // Snapshot: work queued by a start must itself get a fresh event.
    for (const entry of Array.from(this.#starts).slice(0, ALARM_BATCH)) entry.run();
    let left = ALARM_BATCH;
    for (const start of this.#waiting) {
      start();
      if (--left === 0) break;
    }
  }

  get waiting(): boolean {
    return this.#waiting.size !== 0 || this.#starts.size !== 0;
  }

  async rearm(): Promise<void> {
    if (this.waiting) await this.#arm();
  }
}
