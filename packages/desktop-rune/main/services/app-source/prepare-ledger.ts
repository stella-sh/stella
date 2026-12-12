/**
 * What background update preparation has cost from the running version, kept on disk so a restart can't wipe it
 * (TLA/guard 3: installs sat in `waiting:preparing` for days because the in-memory 3-strike counter reset on every
 * restart and no run had a wall-clock cap).
 *
 * File `<userData>/update-merge-prepared-ledger.json`, `{v: 2, lanes: {"<head>|<lane>": LaneEntry}}`. The head is the
 * version this install runs (HEAD), the lane the line of updates being prepared from it ("version" for Stella's
 * releases, `draft:<name>` or "fork" for the others). Moving HEAD (taking any version) starts fresh entries.
 *
 * Backoff and give-up belong to the lane's current target (`target`, the tip being prepared), not to the lane, so a
 * newer release arriving while an older one is given up is tried at once with a fresh, bounded budget (a hotfix for a
 * release that can't be prepared must not wait out the broken release's day). Per target:
 * - a failure waits `retryMinMs·2^(n-1)` (capped at `retryMaxMs`) before the next run, persisted as `nextAt`;
 * - after `giveUpFailures` failures or `targetMs` of failed runs the target is exhausted: one more run a day
 *   (`dailyMs`), each still under the run budget, so a fixed condition can still heal without anything running
 *   unbounded. Every failed run is charged its wall time, also a run its process never finished (a crash or kill shows
 *   as a `running` marker from a dead process at the next load; one that ran a minute or more counts as a failure,
 *   `interrupted`).
 * Across targets, the failed-run time from one head (all its lanes) is capped per day (`dayCapMs` within a `dailyMs`
 * window), so releases arriving quickly can't add up to hours of failing work: past it, nothing from that head runs
 * until the window ends, and its updates are offered without a prepared record (Update builds them itself).
 * A successful run clears the lane: its target, the day's failed time and (for a local run) its local failures.
 * Runs stopped for reasons not their own (paused for an apply, a newer tip, Stella quitting) are never charged.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  UPDATE_PREPARE_MAX_FAILURES,
  type UpdatePrepareError,
  type UpdatePrepareFailure,
  type UpdatePrepareStep,
} from "@stella/contracts/telemetry/anonymous-counts";

export type PrepareHow = "local" | "bundle";
export type { UpdatePrepareError as PrepareErrorClass, UpdatePrepareStep as PrepareStep };

export type PreparePolicy = {
  /** Wall-clock cap on one run, by how it prepares. */
  runMs: Record<PrepareHow, number>;
  /** Failed-run time on one target before it is exhausted. */
  targetMs: number;
  /** Failed-run time from one head, across lanes and targets, per `dailyMs` window. */
  dayCapMs: number;
  giveUpFailures: number;
  /** Failures after which the update is offered without a prepared record (Update then builds it itself). */
  showAfterFailures: number;
  retryMinMs: number;
  retryMaxMs: number;
  /** How often an exhausted target may run once more; also the day cap's window. */
  dailyMs: number;
  /** A run whose process ended without finishing counts as a failure once it had run this long. */
  interruptedAfterMs: number;
};

export const DEFAULT_PREPARE_POLICY: PreparePolicy = {
  runMs: { local: 20 * 60_000, bundle: 15 * 60_000 },
  targetMs: 60 * 60_000,
  dayCapMs: 120 * 60_000,
  giveUpFailures: 6,
  showAfterFailures: 3,
  retryMinMs: 30_000,
  retryMaxMs: 30 * 60_000,
  dailyMs: 24 * 60 * 60_000,
  interruptedAfterMs: 60_000,
};

const ENV_POLICY: Record<string, (policy: PreparePolicy, ms: number) => void> = {
  STELLA_UPDATE_PREPARE_RUN_MS: (p, ms) => {
    p.runMs = { local: ms, bundle: ms };
  },
  STELLA_UPDATE_PREPARE_TARGET_MS: (p, ms) => {
    p.targetMs = ms;
  },
  STELLA_UPDATE_PREPARE_DAY_CAP_MS: (p, ms) => {
    p.dayCapMs = ms;
  },
  STELLA_UPDATE_PREPARE_RETRY_MS: (p, ms) => {
    p.retryMinMs = ms;
    p.retryMaxMs = Math.max(ms, Math.min(p.retryMaxMs, ms * 8));
  },
  STELLA_UPDATE_PREPARE_DAILY_MS: (p, ms) => {
    p.dailyMs = ms;
  },
};

/** The policy, with test copies' overrides (never an installed product's: `overridable` is false there). */
export const preparePolicy = (overridable: boolean, env: NodeJS.ProcessEnv = process.env): PreparePolicy => {
  const policy: PreparePolicy = { ...DEFAULT_PREPARE_POLICY, runMs: { ...DEFAULT_PREPARE_POLICY.runMs } };
  if (!overridable) return policy;
  for (const [name, apply] of Object.entries(ENV_POLICY)) {
    const ms = Number(env[name]?.trim());
    if (Number.isSafeInteger(ms) && ms >= 1_000) apply(policy, ms);
  }
  return policy;
};

export type LaneFailure = {
  tip: string;
  how: PrepareHow;
  step: UpdatePrepareStep;
  error: UpdatePrepareError;
  /** Local only (log text, never sent). */
  message: string;
  at: number;
  ms: number;
};

type Running = { tip: string; how: PrepareHow; step: UpdatePrepareStep; startedAt: number; at: number; pid: number; tag: string };

/** The tip a lane is preparing, with what it has cost: a newer tip replaces it with a fresh one. */
export type PrepareTarget = {
  tip: string;
  since: number;
  failures: number;
  timeouts: number;
  /** Wall time of this target's failed runs. */
  failMs: number;
  nextAt: number;
  exhaustedAt?: number;
};

export type LaneEntry = {
  head: string;
  lane: string;
  since: number;
  /** Wall time of every run from this head on this lane (information only; caps use failed time). */
  spentMs: number;
  runs: number;
  /** Failures of local (git/bun/build) runs from this head: a clean install takes the signed bundle after one. */
  localFailures: number;
  target?: PrepareTarget;
  /** Failed-run time in the current day window (counted with the head's other lanes against `dayCapMs`). */
  day?: { from: number; failMs: number };
  last?: LaneFailure;
  /** A tip whose signed bundle isn't there (or was refused): it prepares locally. */
  bundleNo?: { tip: string; why: "absent" | "refused" };
  running?: Running;
};

type LedgerFile = { v: 2; lanes: Record<string, LaneEntry> };

const KEEP_MS = 14 * 24 * 60 * 60_000;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const laneKey = (head: string, lane: string) => `${head}|${lane}`;
const num = (value: unknown) => Math.max(0, Number(value) || 0);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

type Log = (event: string, data: Record<string, unknown>) => void;

export type Due = { ok: true } | { ok: false; at: number; why: "backoff" | "exhausted" | "day-cap" };

export class PrepareLedger {
  private lanes: Record<string, LaneEntry> = {};
  private closed = false;
  private lastHeartbeatSave = 0;

  constructor(
    private readonly file: string,
    readonly policy: PreparePolicy,
    private readonly log: Log,
  ) {
    this.read();
  }

  private read() {
    let parsed: { v?: unknown; lanes?: unknown } | null = null;
    try {
      if (existsSync(this.file)) parsed = JSON.parse(readFileSync(this.file, "utf8")) as { v?: unknown; lanes?: unknown };
    } catch (error) {
      this.log("app-source.prepare-ledger-unreadable", { message: error instanceof Error ? error.message : String(error) });
    }
    const now = Date.now();
    // v1 (never released) kept counters per lane; its entries come back without them.
    let changed = parsed?.v === 1;
    const lanes = (parsed?.v === 1 || parsed?.v === 2) && parsed.lanes && typeof parsed.lanes === "object" ? (parsed.lanes as Record<string, LaneEntry>) : {};
    for (const [key, entry] of Object.entries(lanes)) {
      if (!entry || typeof entry !== "object" || !SHA.test(entry.head ?? "") || typeof entry.lane !== "string") continue;
      if (key !== laneKey(entry.head, entry.lane)) continue;
      const target = entry.target && typeof entry.target === "object" && SHA.test(entry.target.tip ?? "") ? entry.target : null;
      const clean: LaneEntry = {
        head: entry.head,
        lane: entry.lane,
        since: Number(entry.since) || now,
        spentMs: num(entry.spentMs),
        runs: num(entry.runs),
        localFailures: num(entry.localFailures),
        ...(target
          ? {
              target: {
                tip: target.tip,
                since: Number(target.since) || now,
                failures: num(target.failures),
                timeouts: num(target.timeouts),
                failMs: num(target.failMs),
                nextAt: Number(target.nextAt) || 0,
                ...(Number(target.exhaustedAt) ? { exhaustedAt: Number(target.exhaustedAt) } : {}),
              },
            }
          : {}),
        ...(entry.day && typeof entry.day === "object" ? { day: { from: Number(entry.day.from) || now, failMs: num(entry.day.failMs) } } : {}),
        ...(entry.last && typeof entry.last === "object" ? { last: entry.last } : {}),
        ...(entry.bundleNo && typeof entry.bundleNo === "object" ? { bundleNo: entry.bundleNo } : {}),
        ...(entry.running && typeof entry.running === "object" ? { running: entry.running } : {}),
      };
      // A run whose process is gone never reported: charge it, and count it once it had run long enough to matter
      // (a prepare that takes Stella down with it would otherwise restart from zero at every launch).
      const running = clean.running;
      if (running && !(running.pid === process.pid)) {
        const ms = Math.max(0, (Number(running.at) || now) - (Number(running.startedAt) || now));
        delete clean.running;
        changed = true;
        clean.spentMs += ms;
        if (!alive(running.pid) && ms >= this.policy.interruptedAfterMs && SHA.test(running.tip ?? "")) {
          const charged = this.charge(clean, { tip: running.tip, how: running.how, step: running.step, error: "interrupted", message: "Stella ended during this run.", at: now, ms }, false);
          this.log("app-source.prepare-interrupted", { tip: String(running.tip).slice(0, 12), lane: clean.lane, step: running.step, ms, failures: charged.failures });
        }
      } else if (running) {
        // Left by an earlier host generation of this same process: it was stopped, not failed.
        delete clean.running;
        changed = true;
      }
      if (now - Math.max(clean.since, clean.last?.at ?? 0, clean.target?.nextAt ?? 0) > KEEP_MS) {
        changed = true;
        continue;
      }
      this.lanes[key] = clean;
    }
    if (changed) this.save();
  }

  private save() {
    if (this.closed) return;
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(temporary, JSON.stringify({ v: 2, lanes: this.lanes } satisfies LedgerFile));
      renameSync(temporary, this.file);
    } catch (error) {
      rmSync(temporary, { force: true });
      this.log("app-source.prepare-ledger-unwritable", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** No more writes from this instance (a replaced host generation's preparer). */
  close() {
    this.closed = true;
  }

  entry(head: string, lane: string): LaneEntry {
    const key = laneKey(head, lane);
    let entry = this.lanes[key];
    if (!entry) {
      entry = { head, lane, since: Date.now(), spentMs: 0, runs: 0, localFailures: 0 };
      this.lanes[key] = entry;
    }
    return entry;
  }

  peek(head: string, lane: string): LaneEntry | null {
    return this.lanes[laneKey(head, lane)] ?? null;
  }

  /** The lane's record for `tip`, if `tip` is what it is preparing (any other tip starts fresh). */
  targetOf(head: string, lane: string, tip: string): PrepareTarget | null {
    const target = this.peek(head, lane)?.target;
    return target?.tip === tip ? target : null;
  }

  /** Makes `tip` the lane's target, replacing an older one with a fresh record. */
  private aim(entry: LaneEntry, tip: string): PrepareTarget {
    if (entry.target?.tip === tip) return entry.target;
    const replaced = entry.target;
    if (replaced && (replaced.failures > 0 || replaced.exhaustedAt)) {
      this.log("app-source.prepare-target-replaced", {
        lane: entry.lane,
        from: replaced.tip.slice(0, 12),
        to: tip.slice(0, 12),
        failures: replaced.failures,
        failMs: replaced.failMs,
        ...(replaced.exhaustedAt ? { exhausted: true } : {}),
      });
    }
    entry.target = { tip, since: Date.now(), failures: 0, timeouts: 0, failMs: 0, nextAt: 0 };
    return entry.target;
  }

  /** Failed-run time from `head` in its open day windows, and when the last of them closes. */
  private dayOf(head: string, now: number) {
    let failMs = 0;
    let until = 0;
    for (const entry of Object.values(this.lanes)) {
      if (entry.head !== head || !entry.day || now - entry.day.from >= this.policy.dailyMs) continue;
      failMs += entry.day.failMs;
      until = Math.max(until, entry.day.from + this.policy.dailyMs);
    }
    return { failMs, until, capped: failMs >= this.policy.dayCapMs };
  }

  due(head: string, lane: string, tip: string, now = Date.now()): Due {
    const target = this.targetOf(head, lane, tip);
    const day = this.dayOf(head, now);
    let verdict: Due = { ok: true };
    const hold = (at: number, why: "backoff" | "exhausted" | "day-cap") => {
      if (at > now && (verdict.ok || at > verdict.at)) verdict = { ok: false, at, why };
    };
    if (target) hold(target.nextAt, target.exhaustedAt ? "exhausted" : "backoff");
    if (day.capped) hold(day.until, "day-cap");
    return verdict;
  }

  /** Offered without a prepared record: this tip failed often enough or is exhausted, or the head is over its day cap. */
  givenUp(head: string, lane: string, tip: string, now = Date.now()): boolean {
    const target = this.targetOf(head, lane, tip);
    if (target && (target.failures >= this.policy.showAfterFailures || target.exhaustedAt)) return true;
    return this.dayOf(head, now).capped;
  }

  begin(head: string, lane: string, tip: string, how: PrepareHow, tag: string) {
    const entry = this.entry(head, lane);
    const now = Date.now();
    this.aim(entry, tip);
    entry.runs += 1;
    entry.running = { tip, how, step: "plan", startedAt: now, at: now, pid: process.pid, tag };
    this.save();
    this.lastHeartbeatSave = now;
  }

  step(head: string, lane: string, step: UpdatePrepareStep) {
    const running = this.peek(head, lane)?.running;
    if (!running || running.step === step) return;
    running.step = step;
    running.at = Date.now();
    this.save();
    this.lastHeartbeatSave = running.at;
  }

  /** Keeps the running marker's time current, so a run its process never finishes is charged what it ran. */
  heartbeat(head: string, lane: string) {
    const running = this.peek(head, lane)?.running;
    if (!running) return;
    running.at = Date.now();
    if (running.at - this.lastHeartbeatSave >= 25_000) {
      this.save();
      this.lastHeartbeatSave = running.at;
    }
  }

  /** A prepared update: the lane starts clean (its target, the day's failed time and, for a local run, local failures). */
  succeeded(head: string, lane: string, tip: string, how: PrepareHow, ms: number) {
    const entry = this.entry(head, lane);
    const had = entry.target?.tip === tip ? entry.target : undefined;
    delete entry.running;
    entry.spentMs += ms;
    if (had && (had.failures > 0 || entry.day)) {
      this.log("app-source.prepare-lane-reset", { lane, tip: tip.slice(0, 12), how, failures: had.failures, failMs: had.failMs, dayFailMs: entry.day?.failMs ?? 0 });
    }
    delete entry.target;
    delete entry.day;
    delete entry.last;
    if (how === "local") entry.localFailures = 0;
    this.save();
  }

  /** Stopped for a reason that isn't the run's (paused for an apply, not wanted any more, Stella quitting). */
  stopped(head: string, lane: string, ms: number) {
    const entry = this.peek(head, lane);
    if (!entry) return;
    delete entry.running;
    entry.spentMs += ms;
    this.save();
  }

  /** Records a failed run; `retryNow` lets the next run start at once (a clean install going on to its bundle). */
  failed(head: string, lane: string, failure: LaneFailure, retryNow = false): { entry: LaneEntry; target: PrepareTarget; dayFailMs: number } {
    const entry = this.entry(head, lane);
    delete entry.running;
    entry.spentMs += failure.ms;
    const target = this.charge(entry, failure, retryNow);
    this.save();
    return { entry, target, dayFailMs: this.dayOf(head, Date.now()).failMs };
  }

  private charge(entry: LaneEntry, failure: LaneFailure, retryNow: boolean): PrepareTarget {
    const now = Date.now();
    const target = this.aim(entry, failure.tip);
    target.failures += 1;
    target.failMs += failure.ms;
    if (failure.error === "timeout") target.timeouts += 1;
    if (failure.how === "local") entry.localFailures += 1;
    if (!entry.day || now - entry.day.from >= this.policy.dailyMs) entry.day = { from: now, failMs: 0 };
    entry.day.failMs += failure.ms;
    entry.last = { ...failure, message: failure.message.slice(0, 2_000) };
    if (target.failures >= this.policy.giveUpFailures || target.failMs >= this.policy.targetMs) {
      target.exhaustedAt ??= now;
      target.nextAt = now + this.policy.dailyMs;
    } else {
      target.nextAt = retryNow ? now : now + Math.min(this.policy.retryMinMs * 2 ** (target.failures - 1), this.policy.retryMaxMs);
    }
    return target;
  }

  bundleUnavailable(head: string, lane: string, tip: string, why: "absent" | "refused") {
    const entry = this.entry(head, lane);
    entry.bundleNo = { tip, why };
    this.save();
  }

  /** The current target's last failure from `head` on `lane`, for telemetry: no text, paths or ids, only enums and a count. */
  telemetry(head: string, lane: string): UpdatePrepareFailure | undefined {
    const entry = this.peek(head, lane);
    const last = entry?.last;
    const target = entry?.target;
    if (!last || !target || target.tip !== last.tip || target.failures === 0) return undefined;
    return { how: last.how, step: last.step, error: last.error, failures: Math.min(target.failures, UPDATE_PREPARE_MAX_FAILURES) };
  }
}

/** The error class of a failed step, from what it said (never sent; only the class is). */
export const classifyPrepareError = (message: string, step: UpdatePrepareStep): UpdatePrepareError => {
  const text = message.toLowerCase();
  if (/\.lock'?:? file exists|unable to create '[^']*\.lock'|cannot lock ref|index\.lock/.test(text)) return "git_lock";
  if (/enametoolong|filename too long|file name too long|path too long|max_path/.test(text)) return "path_too_long";
  if (/enospc|no space left|disk full|not enough space/.test(text)) return "disk_full";
  if (/eacces|eperm|access is denied|permission denied|operation not permitted/.test(text)) return "permission";
  if (/econnreset|econnrefused|etimedout|enotfound|eai_again|fetch failed|network|could not resolve host|unable to connect|socket hang up|tls|certificate|http 5\d\d|answered 5\d\d/.test(text)) {
    return "network";
  }
  switch (step) {
    case "merge":
      return "merge";
    case "check":
      return /start-check|runtime didn't start|would not start|start check/.test(text) ? "start_check" : "build";
    case "build":
    case "boot_bundles":
      return "build";
    case "install":
    case "stage_deps":
    case "bun":
      return "install";
    case "bundle_verify":
      return "signature";
    default:
      return "other";
  }
};

/** A failure that says which step it was and, when known, its class. */
export class PrepareStepError extends Error {
  constructor(
    readonly step: UpdatePrepareStep,
    message: string,
    readonly errorClass?: UpdatePrepareError,
  ) {
    super(message);
  }
}