import { steadyNow } from "@stella/contracts/server-clock";
import { registerHibernateHold } from "@stella/node-shared/shared/hibernate-holds";
import { outsideChildScope } from "@stella/node-shared/app-source/child-scope.js";

export type AutoCandidate = { key: string; run: (signal: AbortSignal) => Promise<void> };

const KEPT_KEYS = 64;
// A refusal isn't a broken build. After these delays it tries again when work ends, and every few minutes whatever
// happens: on a computer where work never quite ends, a finished update would otherwise wait for good.
// Routine state refreshes must not re-arm the timer.
const ADMISSION_DELAYS = [5_000, 10_000, 20_000, 40_000];
const ADMISSION_STEADY_MS = 5 * 60_000;
/** The refusal from which on it only tries at the steady pace. */
export const ADMISSION_TRIES = ADMISSION_DELAYS.length + 1;

export class AutoTaker {
  private readonly backoff = new Map<string, { failures: number; at: number; refusals?: number }>();
  private readonly done = new Set<string>();
  private readonly parked = new Set<string>();
  private settled = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private taking: string | null = null;
  private dueAt = 0;
  private dropHibernateHold: (() => void) | null = null;

  constructor(
    readonly signal: AbortSignal,
    private readonly candidates: () => AutoCandidate[],
    private readonly retryInMs: (failures: number) => number,
  ) {}

  failures(key: string) {
    return this.backoff.get(key)?.failures ?? 0;
  }

  isDone(key: string) {
    return this.done.has(key);
  }

  retry(key: string) {
    this.settles(key);
    const failures = this.failures(key) + 1;
    const inMs = this.retryInMs(failures);
    if (this.backoff.size > KEPT_KEYS) this.backoff.clear();
    this.backoff.set(key, { failures, at: steadyNow() + inMs });
    return { failures, inMs };
  }

  defer(key: string) {
    this.settles(key);
    const failures = this.failures(key);
    const refusals = (this.backoff.get(key)?.refusals ?? 0) + 1;
    const inMs = ADMISSION_DELAYS[refusals - 1] ?? ADMISSION_STEADY_MS;
    if (this.backoff.size > KEPT_KEYS) this.backoff.clear();
    this.backoff.set(key, { failures, refusals, at: steadyNow() + inMs });
    return { refusals, inMs };
  }

  workEnded() {
    let changed = false;
    for (const entry of this.backoff.values()) {
      if ((entry.refusals ?? 0) < ADMISSION_TRIES) continue;
      entry.at = 0;
      changed = true;
    }
    if (changed) this.consider();
  }

  wait(key: string, ms: number) {
    this.settles(key);
    const previous = this.backoff.get(key) ?? { failures: 0 };
    this.backoff.set(key, { ...previous, at: steadyNow() + ms });
  }

  forget(key: string) {
    this.backoff.delete(key);
  }

  finish(key: string) {
    this.settles(key);
    this.backoff.delete(key);
    if (this.done.size > KEPT_KEYS) this.done.clear();
    this.done.add(key);
  }

  wake() {
    this.parked.clear();
    this.consider();
  }

  /**
   * Starts the first due candidate, else re-arms the timer for the next one. Always outside any child scope: a wake can
   * come from inside an update prepare's (its progress refresh), and the apply started here, its timer and its retries
   * must not inherit it (the apply pauses that prepare, which ends its scope and every process started in it).
   */
  consider() {
    outsideChildScope(() => this.considerNow());
  }

  private considerNow() {
    if (this.signal.aborted || this.taking) return;
    const now = steadyNow();
    let next = Infinity;
    for (const candidate of this.candidates()) {
      if (this.done.has(candidate.key) || this.parked.has(candidate.key)) continue;
      const at = this.backoff.get(candidate.key)?.at ?? 0;
      if (at > now) {
        next = Math.min(next, at);
        continue;
      }
      this.start(candidate);
      return;
    }
    this.schedule(next === Infinity ? null : next - now);
  }

  stop() {
    this.schedule(null);
    this.dropHibernateHold?.();
    this.dropHibernateHold = null;
  }

  private holdHibernation() {
    this.dropHibernateHold ??= registerHibernateHold({
      key: "auto-apply",
      blocker: () => (this.taking ? "applying" : null),
      wakeAt: () => (this.timer && !this.signal.aborted ? this.dueAt : null),
    });
  }

  private schedule(ms: number | null) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (ms === null || this.signal.aborted) return;
    this.dueAt = Date.now() + ms;
    this.holdHibernation();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.consider();
    }, ms);
    this.timer.unref?.();
  }

  private settles(key: string) {
    if (key === this.taking) this.settled = true;
  }

  private start(candidate: AutoCandidate) {
    this.holdHibernation();
    this.taking = candidate.key;
    this.settled = false;
    this.schedule(null);
    void candidate
      .run(this.signal)
      .catch(() => {
        if (!this.signal.aborted) this.retry(candidate.key);
      })
      .finally(() => {
        if (!this.settled) {
          if (this.parked.size > KEPT_KEYS) this.parked.clear();
          this.parked.add(candidate.key);
        }
        this.taking = null;
        this.consider();
      });
  }
}