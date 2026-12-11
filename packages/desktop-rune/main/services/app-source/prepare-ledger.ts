/**
 * What background update preparation has cost from the running version, kept on disk so neither a restart nor a newer
 * release arriving can wipe it (TLA/guard 3: installs sat in `waiting:preparing` for days because the in-memory
 * 3-strike counter reset on every restart and every new tip, and no run had a wall-clock cap).
 *
 * One entry per lane from a head: the head is the version this install runs (HEAD), the lane the line of updates being
 * prepared from it ("version" for Stella's releases, `draft:<name>` or "fork" for the others). A newer release is a new
 * tip on the same lane, so it inherits the lane's failures, backoff and spent time; only moving HEAD (taking any
 * version) starts a fresh entry. Per entry:
 * - every run is charged its wall time (`spentMs`), also a run its process never finished (a crash or kill shows as a
 *   `running` marker from a dead process at the next load; one that ran a minute or more counts as a failure,
 *   `interrupted`);
 * - a failure waits `retryMinMs·2^(n-1)` (capped at `retryMaxMs`) before the next run, persisted as `nextAt`;
 * - after `giveUpFailures` failures or `laneMs` of runs the lane is exhausted: one more run a day (`dailyMs`), each
 *   still under the run budget, so a fixed condition can still heal without anything ever running unbounded.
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
  /** Total run time from one head on one lane before the lane is exhausted. */
  laneMs: number;
  giveUpFailures: number;
  /** Failures after which the update is offered without a prepared record (Update then builds it itself). */
  showAfterFailures: number;
  retryMinMs: number;
  retryMaxMs: number;
  /** How often an exhausted lane may run once more. */
  dailyMs: number;
  /** A run whose process ended without finishing counts as a failure once it had run this long. */
  interruptedAfterMs: number;
};

export const DEFAULT_PREPARE_POLICY: PreparePolicy = {
  runMs: { local: 20 * 60_000, bundle: 15 * 60_000 },
  laneMs: 90 * 60_000,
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
  STELLA_UPDATE_PREPARE_LANE_MS: (p, ms) => {
    p.laneMs = ms;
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

export type LaneEntry = {
  head: string;
  lane: string;
  since: number;
  spentMs: number;
  runs: number;
  failures: number;
  timeouts: number;
  /** Failures of local (git/bun/build) runs from this head: a clean install takes the signed bundle after one. */
  localFailures: number;
  nextAt: number;
  exhaustedAt?: number;
  last?: LaneFailure;
  /** A tip whose signed bundle isn't there (or was refused): it prepares locally. */
  bundleNo?: { tip: string; why: "absent" | "refused" };
  running?: Running;
};

type LedgerFile = { v: 1; lanes: Record<string, LaneEntry> };

const KEEP_MS = 14 * 24 * 60 * 60_000;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const laneKey = (head: string, lane: string) => `${head}|${lane}`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

type Log = (event: string, data: Record<string, unknown>) => void;

export type Due = { ok: true } | { ok: false; at: number; why: "backoff" | "exhausted" };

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
    let parsed: LedgerFile | null = null;
    try {
      if (existsSync(this.file)) parsed = JSON.parse(readFileSync(this.file, "utf8")) as LedgerFile;
    } catch (error) {
      this.log("app-source.prepare-ledger-unreadable", { message: error instanceof Error ? error.message : String(error) });
    }
    const now = Date.now();
    let changed = false;
    for (const [key, entry] of Object.entries(parsed?.v === 1 && parsed.lanes && typeof parsed.lanes === "object" ? parsed.lanes : {})) {
      if (!entry || typeof entry !== "object" || !SHA.test(entry.head ?? "") || typeof entry.lane !== "string") continue;
      if (key !== laneKey(entry.head, entry.lane)) continue;
      const clean: LaneEntry = {
        head: entry.head,
        lane: entry.lane,
        since: Number(entry.since) || now,
        spentMs: Math.max(0, Number(entry.spentMs) || 0),
        runs: Math.max(0, Number(entry.runs) || 0),
        failures: Math.max(0, Number(entry.failures) || 0),
        timeouts: Math.max(0, Number(entry.timeouts) || 0),
        localFailures: Math.max(0, Number(entry.localFailures) || 0),
        nextAt: Number(entry.nextAt) || 0,
        ...(Number(entry.exhaustedAt) ? { exhaustedAt: Number(entry.exhaustedAt) } : {}),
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
        if (!alive(running.pid) && ms >= this.policy.interruptedAfterMs) {
          this.charge(clean, { tip: running.tip, how: running.how, step: running.step, error: "interrupted", message: "Stella ended during this run.", at: now, ms }, false);
          this.log("app-source.prepare-interrupted", { tip: String(running.tip).slice(0, 12), lane: clean.lane, step: running.step, ms, failures: clean.failures });
        }
      } else if (running) {
        // Left by an earlier host generation of this same process: it was stopped, not failed.
        delete clean.running;
        changed = true;
      }
      if (now - Math.max(clean.since, clean.last?.at ?? 0, clean.nextAt) > KEEP_MS) {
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
      writeFileSync(temporary, JSON.stringify({ v: 1, lanes: this.lanes } satisfies LedgerFile));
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
      entry = { head, lane, since: Date.now(), spentMs: 0, runs: 0, failures: 0, timeouts: 0, localFailures: 0, nextAt: 0 };
      this.lanes[key] = entry;
    }
    return entry;
  }

  peek(head: string, lane: string): LaneEntry | null {
    return this.lanes[laneKey(head, lane)] ?? null;
  }

  due(head: string, lane: string, now = Date.now()): Due {
    const entry = this.peek(head, lane);
    if (!entry || entry.nextAt <= now) return { ok: true };
    return { ok: false, at: entry.nextAt, why: entry.exhaustedAt ? "exhausted" : "backoff" };
  }

  /** Offered without a prepared record: failed often enough, or exhausted. */
  givenUp(head: string, lane: string): boolean {
    const entry = this.peek(head, lane);
    return Boolean(entry && (entry.failures >= this.policy.showAfterFailures || entry.exhaustedAt));
  }

  begin(head: string, lane: string, tip: string, how: PrepareHow, tag: string) {
    const entry = this.entry(head, lane);
    const now = Date.now();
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

  succeeded(head: string, lane: string, ms: number) {
    const entry = this.entry(head, lane);
    delete entry.running;
    entry.spentMs += ms;
    entry.failures = 0;
    entry.nextAt = 0;
    delete entry.exhaustedAt;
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
  failed(head: string, lane: string, failure: LaneFailure, retryNow = false): LaneEntry {
    const entry = this.entry(head, lane);
    delete entry.running;
    entry.spentMs += failure.ms;
    this.charge(entry, failure, retryNow);
    this.save();
    return entry;
  }

  private charge(entry: LaneEntry, failure: LaneFailure, retryNow: boolean) {
    const now = Date.now();
    entry.failures += 1;
    if (failure.error === "timeout") entry.timeouts += 1;
    if (failure.how === "local") entry.localFailures += 1;
    entry.last = { ...failure, message: failure.message.slice(0, 2_000) };
    if (entry.failures >= this.policy.giveUpFailures || entry.spentMs >= this.policy.laneMs) {
      entry.exhaustedAt ??= now;
      entry.nextAt = now + this.policy.dailyMs;
    } else {
      entry.nextAt = retryNow ? now : now + Math.min(this.policy.retryMinMs * 2 ** (entry.failures - 1), this.policy.retryMaxMs);
    }
  }

  bundleUnavailable(head: string, lane: string, tip: string, why: "absent" | "refused") {
    const entry = this.entry(head, lane);
    entry.bundleNo = { tip, why };
    this.save();
  }

  /** The last failure from `head` on `lane`, for telemetry: no text, paths or ids, only enums and a count. */
  telemetry(head: string, lane: string): UpdatePrepareFailure | undefined {
    const entry = this.peek(head, lane);
    const last = entry?.last;
    if (!entry || !last || entry.failures === 0) return undefined;
    return { how: last.how, step: last.step, error: last.error, failures: Math.min(entry.failures, UPDATE_PREPARE_MAX_FAILURES) };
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