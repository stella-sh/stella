import { errorMessage, log } from "./support.js";

// The generic Workers RPC error and the version returned by R2. Don't confuse the
// platform's hop limit with an agent's own nesting limit or an upstream 429.
const depthExceeded = (error: unknown) =>
  /subrequest depth limit exceeded|exceeded the maximum Workers subrequest depth/iu.test(errorMessage(error));
const MAX_RESUMES = 3;
const MAX_WAITING = 512;
const ALARM_BATCH = 32;
const MAX_WAIT_MS = 30_000;

/**
 * A DO can inherit the chain of a new incoming RPC while it awaits an unrelated read.
 * Reissuing in the same turn just hits the same limit. Resume the individual read (or
 * idempotent reservation) in an alarm. Never rerun a generation, tool, send or charge.
 * The task already has a durable checkpoint; an isolate restart recovers from there,
 * so a second durable queue here would run the operation twice.
 */
export class DepthRecovery {
  readonly #waiting = new Set<() => void>();
  readonly #arm: () => Promise<void>;

  constructor(arm: () => Promise<void>) {
    this.#arm = arm;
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
            clearTimeout(timer);
            log("info", "pi_depth_resume", { step, attempt: resumes + 1 });
            resolve(attempt(resumes + 1));
          };
          const cancel = () => {
            if (!this.#waiting.delete(resume)) return;
            clearTimeout(timer);
            reject(error);
          };
          const timer = setTimeout(cancel, MAX_WAIT_MS);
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
    let left = ALARM_BATCH;
    for (const start of this.#waiting) {
      start();
      if (--left === 0) break;
    }
  }

  get waiting(): boolean {
    return this.#waiting.size !== 0;
  }

  async rearm(): Promise<void> {
    if (this.#waiting.size) await this.#arm();
  }
}
