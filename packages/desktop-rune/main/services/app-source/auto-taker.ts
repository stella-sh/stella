import { steadyNow } from "@stella/contracts/server-clock";

/** One automatic try that may be due: `key` names it for backoff and the done-ledger (`draft:<sha>`, `version:<sha>`…). */
export type AutoCandidate = { key: string; run: (signal: AbortSignal) => Promise<void> };

const KEPT_KEYS = 64;

/**
 * Every automatic try app-source-service makes by itself (interface drafts, versions, the account's Stella, saved
 * requests) goes through one of these: one timer, one claim, one keyed backoff, one done-ledger, and a lifetime that
 * ends with the host generation.
 *
 * - `consider()` asks for the candidates in order and starts the first one that is due, claiming it before anything
 *   is awaited, so a state publication landing while a try is judged never starts a second one beside it (#74). One
 *   try runs at a time; when it ends the candidates are considered again.
 * - A try says how it ended: `retry` (a temporary failure, backed off), `wait` (not the moment, looked at again in
 *   `ms`, nothing counted), `finish` (went in or refused for good: never tried again this session), `forget` (its
 *   backoff goes). A try that ends saying neither `retry`, `wait` nor `finish` (nothing to do yet, or it went
 *   in and the state will say so) is parked: never picked again until the next `wake()` (a state or preparation
 *   notification), so a try that makes no progress can't be picked again at once and starve the others.
 * - The owner's `signal` (aborted at dispose, and at handOver to the next host generation): nothing more starts, a try
 *   in flight sees it aborted, and `stop()` drops the timer. A swapped-out generation never acts on what it remembers.
 */
export class AutoTaker {
  private readonly backoff = new Map<string, { failures: number; at: number }>();
  private readonly done = new Set<string>();
  private readonly parked = new Set<string>();
  /** The running try said how it ended (`retry`, `wait` or `finish`). */
  private settled = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private taking: string | null = null;

  constructor(
    /** The owner's lifetime: once aborted nothing starts again. */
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

  /** A temporary failure: the next try waits longer each time. */
  retry(key: string) {
    this.settles(key);
    const failures = this.failures(key) + 1;
    const inMs = this.retryInMs(failures);
    if (this.backoff.size > KEPT_KEYS) this.backoff.clear();
    this.backoff.set(key, { failures, at: steadyNow() + inMs });
    return { failures, inMs };
  }

  /** Not the moment: looked at again in `ms`, failures as they were. */
  wait(key: string, ms: number) {
    this.settles(key);
    this.backoff.set(key, { failures: this.failures(key), at: steadyNow() + ms });
  }

  forget(key: string) {
    this.backoff.delete(key);
  }

  /** Went in, or refused for good: not tried again by itself this session. */
  finish(key: string) {
    this.settles(key);
    this.backoff.delete(key);
    if (this.done.size > KEPT_KEYS) this.done.clear();
    this.done.add(key);
  }

  /** Something changed (state published, a preparation ended): parked tries may be due again. */
  wake() {
    this.parked.clear();
    this.consider();
  }

  consider() {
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

  /** With the owner's lifetime ended: the timer goes. */
  stop() {
    this.schedule(null);
  }

  private schedule(ms: number | null) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (ms === null || this.signal.aborted) return;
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
    // Claimed with nothing awaited yet.
    this.taking = candidate.key;
    this.settled = false;
    this.schedule(null);
    void candidate
      .run(this.signal)
      .catch(() => {
        // A try that throws is a temporary failure like any other: backed off, never left blocking.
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