import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isUpdateStart,
  UPDATE_OUTCOME_MAX_MINUTES,
  type UpdateFailureCause,
  type UpdateStart,
  type UpdateOutcomeEvent,
  type UpdatePrepareFailure,
  type UpdateWaitCause,
} from "@stella/contracts/telemetry/anonymous-counts";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { appHydrationInProgress } from "@stella/node-shared/integrations/app-hydration.js";

const UPSTREAM_REF = "refs/remotes/stella-upstream/main";
const RETURNED_FROM_REF = "refs/stella/returned-from";
const RETURNED_FROM_FILE = "stella-returned-from.json";
const STATE_FILE = "update-outcomes.json";
const WAITING_AFTER_MS = 24 * 60 * 60_000;
const CHECK_EVERY_MS = 30 * 60_000;
const START_DELAY_MS = 20_000;
const OBSERVE_DEBOUNCE_MS = 2_000;
const MAX_VERSIONS = 30;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

type SeenVersion = { sha: string; seenAt: number; waiting?: true; failed?: true };

type TrackerState = {
  running: string | null;
  behindSince: number | null;
  versions: SeenVersion[];
  quietReturnedFrom?: string;
};

export type UpdateWait = { version: string; cause: UpdateWaitCause; prepare?: UpdatePrepareFailure } | null;

type UpdateOutcomesOptions = {
  stellaDataDirPath: string;
  stellaAppDir: string;
  updateWait: () => UpdateWait;
  settled: () => boolean;
  /** The release slot Stella runs from, null when it runs the checkout. */
  runningRelease?: () => string | null;
  allowed: () => boolean;
  record: (event: UpdateOutcomeEvent) => Promise<void>;
  log?: (event: string, data: Record<string, unknown>) => void;
};

const short = (sha: string) => sha.slice(0, 12);

const minutesSince = (at: number | null, now: number) =>
  at === null ? 0 : Math.min(UPDATE_OUTCOME_MAX_MINUTES, Math.max(0, Math.floor((now - at) / 60_000)));

const parseState = (value: unknown): TrackerState => {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<TrackerState>;
  const versions = Array.isArray(raw.versions)
    ? raw.versions
        .filter(
          (entry): entry is SeenVersion =>
            Boolean(entry && typeof entry === "object") &&
            typeof entry.sha === "string" &&
            SHA.test(entry.sha) &&
            Number.isSafeInteger(entry.seenAt),
        )
        .map((entry) => ({
          sha: entry.sha,
          seenAt: entry.seenAt,
          ...(entry.waiting === true ? { waiting: true as const } : {}),
          ...(entry.failed === true ? { failed: true as const } : {}),
        }))
        .slice(-MAX_VERSIONS)
    : [];
  return {
    running: typeof raw.running === "string" && SHA.test(raw.running) ? raw.running : null,
    behindSince: Number.isSafeInteger(raw.behindSince) ? (raw.behindSince as number) : null,
    versions,
    ...(typeof raw.quietReturnedFrom === "string" && SHA.test(raw.quietReturnedFrom)
      ? { quietReturnedFrom: raw.quietReturnedFrom }
      : {}),
  };
};

export class UpdateOutcomes {
  private readonly statePath: string;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  private observeTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly options: UpdateOutcomesOptions) {
    this.statePath = path.join(options.stellaDataDirPath, "telemetry", STATE_FILE);
  }

  start(): void {
    if (this.stopped || this.timer) return;
    this.startTimer = setTimeout(() => this.check(), START_DELAY_MS);
    this.startTimer.unref?.();
    this.timer = setInterval(() => this.check(), CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of [this.startTimer, this.observeTimer]) if (timer) clearTimeout(timer);
    if (this.timer) clearInterval(this.timer);
    this.timer = this.startTimer = this.observeTimer = null;
  }

  observe(): void {
    if (this.stopped || this.observeTimer) return;
    this.observeTimer = setTimeout(() => {
      this.observeTimer = null;
      this.check();
    }, OBSERVE_DEBOUNCE_MS);
    this.observeTimer.unref?.();
  }

  failed(version: string, cause: UpdateFailureCause): void {
    if (this.stopped || !SHA.test(version)) return;
    this.run(async (state, published, upstream, now) => {
      if (await this.contains(published, version)) return false;
      if (!(await this.contains(upstream, version))) return false;
      const entry = this.track(state, version, now);
      if (entry.failed) return false;
      await this.send(state, {
        type: "update_outcome",
        from: short(published),
        to: short(version),
        outcome: "failed",
        cause,
        minutes: minutesSince(state.behindSince, now),
      });
      entry.failed = true;
      return true;
    });
  }

  private check(): void {
    if (this.stopped) return;
    this.run(async (state, published, upstream, now) => {
      let changed = false;
      const wait = this.options.updateWait();
      if (
        wait &&
        SHA.test(wait.version) &&
        !(await this.contains(published, wait.version)) &&
        (await this.contains(upstream, wait.version))
      ) {
        const before = state.versions.length;
        const entry = this.track(state, wait.version, now);
        changed ||= state.versions.length !== before;
        if (
          !entry.waiting &&
          !entry.failed &&
          state.behindSince !== null &&
          now - state.behindSince >= WAITING_AFTER_MS
        ) {
          await this.send(state, {
            type: "update_outcome",
            from: short(published),
            to: short(wait.version),
            outcome: "waiting",
            cause: wait.cause,
            minutes: minutesSince(state.behindSince, now),
            ...(wait.prepare ? { prepare: wait.prepare } : {}),
          });
          entry.waiting = true;
          changed = true;
        }
      }
      return (await this.launcherReturned(state, published, upstream, now)) || changed;
    });
  }

  private async launcherReturned(state: TrackerState, published: string, upstream: string, now: number): Promise<boolean> {
    const left = await this.git(["rev-parse", "--verify", "--quiet", `${RETURNED_FROM_REF}^{commit}`]);
    if (!left || !SHA.test(left) || left === state.quietReturnedFrom || (await this.contains(published, left))) return false;
    const version = await this.git(["merge-base", left, upstream]);
    if (!version || !SHA.test(version) || (await this.contains(published, version))) return false;
    const entry = this.track(state, version, now);
    if (entry.failed) return false;
    const start = await this.howStartEnded(left);
    await this.send(state, {
      type: "update_outcome",
      from: short(published),
      to: short(version),
      outcome: "failed",
      cause: "would_not_start",
      minutes: minutesSince(state.behindSince, now),
      ...(start ? { start } : {}),
    });
    for (const seen of state.versions) {
      if (seen === entry || (await this.contains(version, seen.sha))) seen.failed = true;
    }
    return true;
  }

  private async howStartEnded(left: string): Promise<UpdateStart | null> {
    const gitDir = await this.git(["rev-parse", "--absolute-git-dir"]);
    if (!gitDir) return null;
    try {
      const note = JSON.parse(await readFile(path.join(gitDir, RETURNED_FROM_FILE), "utf8")) as Record<string, unknown>;
      if (note?.commit !== left) return null;
      const start = { termination: note.exact ?? note.termination, phase: note.phase, engine: note.engine };
      return isUpdateStart(start) ? start : null;
    } catch {
      return null;
    }
  }

  private track(state: TrackerState, version: string, now: number): SeenVersion {
    let entry = state.versions.find((seen) => seen.sha === version);
    if (!entry) {
      entry = { sha: version, seenAt: now };
      state.versions = [...state.versions, entry].slice(-MAX_VERSIONS);
      state.behindSince ??= now;
    }
    return entry;
  }

  private async send(state: TrackerState, event: UpdateOutcomeEvent) {
    if (event.from === event.to) return;
    await this.options.record(event);
    this.options.log?.("update-outcomes.sent", {
      outcome: event.outcome,
      ...("cause" in event ? { cause: event.cause } : {}),
      ...("start" in event && event.start ? { start: `${event.start.termination}/${event.start.phase}/${event.start.engine}` } : {}),
      ...("prepare" in event && event.prepare
        ? { prepare: `${event.prepare.how}/${event.prepare.step}/${event.prepare.error}/${event.prepare.failures}` }
        : {}),
      from: event.from,
      to: event.to,
      minutes: event.minutes,
      behind: state.behindSince !== null,
    });
  }

  private run(
    work: (state: TrackerState, published: string, upstream: string, now: number) => Promise<boolean>,
  ): void {
    const step = async () => {
      if (this.stopped || appHydrationInProgress()) return;
      const [checkout, upstream] = await Promise.all([
        this.git(["merge-base", "HEAD", UPSTREAM_REF]),
        this.git(["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`]),
      ]);
      if (!checkout || !SHA.test(checkout) || !upstream || !SHA.test(upstream)) return;
      // A checkout ahead of the slot that runs (the person's own version didn't start): the update isn't applied.
      const slot = this.options.runningRelease?.() ?? null;
      const head = slot && slot !== checkout && (await this.contains(checkout, slot)) ? slot : checkout;
      const state = await this.load();
      if (!state) return;
      const now = Date.now();
      let changed = false;
      const settled = this.options.settled();
      if (!settled && !state.running) return;
      const published = settled ? head : state.running!;
      if (!this.options.allowed()) {
        const left = await this.git(["rev-parse", "--verify", "--quiet", `${RETURNED_FROM_REF}^{commit}`]);
        const quiet = left && SHA.test(left) ? left : state.quietReturnedFrom;
        const baseline: TrackerState = {
          running: published,
          behindSince: null,
          versions: [],
          ...(quiet ? { quietReturnedFrom: quiet } : {}),
        };
        if (JSON.stringify(baseline) !== JSON.stringify(state)) await this.save(baseline);
        return;
      }
      if (state.running !== published) {
        changed = true;
        const forward = state.running !== null && (await this.contains(published, state.running));
        if (forward && state.running) {
          await this.send(state, {
            type: "update_outcome",
            from: short(state.running),
            to: short(published),
            outcome: "applied",
            minutes: minutesSince(state.behindSince, now),
          });
        }
        state.running = published;
        const left: SeenVersion[] = [];
        for (const entry of state.versions) {
          if (!(await this.contains(published, entry.sha))) left.push(entry);
        }
        state.versions = left;
        state.behindSince = left.length > 0 ? Math.min(...left.map((entry) => entry.seenAt)) : null;
      }
      if ((await work(state, published, upstream, now)) || changed) await this.save(state);
    };
    const next = this.chain.then(step, step).catch((error: unknown) =>
      this.options.log?.("update-outcomes.failed", { message: error instanceof Error ? error.message : String(error) }),
    );
    this.chain = next;
  }

  private async contains(commit: string, ancestor: string): Promise<boolean> {
    if (commit === ancestor) return true;
    const result = await gitRaw(this.options.stellaAppDir, ["merge-base", "--is-ancestor", ancestor, commit], {
      background: true,
      timeoutMs: 10_000,
    }).catch(() => null);
    return result?.code === 0;
  }

  private async git(args: string[]): Promise<string | null> {
    const result = await gitRaw(this.options.stellaAppDir, args, { background: true, timeoutMs: 10_000 }).catch(
      () => null,
    );
    return result?.code === 0 ? result.stdout.trim() : null;
  }

  private async load(): Promise<TrackerState | null> {
    let text: string;
    try {
      text = await readFile(this.statePath, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? parseState(null) : null;
    }
    try {
      return parseState(JSON.parse(text));
    } catch {
      return parseState(null);
    }
  }

  private async save(state: TrackerState): Promise<void> {
    const temporary = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      await rename(temporary, this.statePath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
