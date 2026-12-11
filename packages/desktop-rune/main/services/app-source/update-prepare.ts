import { promises as fs } from "node:fs";
import path from "node:path";
import { removeScratchDir } from "@stella/node-shared/app-source/dir-links.js";
import { git, gitRaw } from "@stella/node-shared/app-source/git.js";
import {
  buildOnScratch,
  checkMergedUpdate,
  stageAndClassifyDependencies,
  warmDependencies,
  type GateResult,
} from "./update-gate.js";
import { classifyChangeSet, classifyUpdate, installs, type UpdatePlan } from "./update-plan.js";
import { mergeInBackground, type ModelResolve } from "./update-merge.js";
import { preparingProgress, type AppSourcePreparing } from "@stella/contracts/desktop/app-source";
import { launchEnv } from "../../../host/services/ui-env.ts";

export type ResolveLevel = "none" | "rerere" | "model";

const LEVELS: ResolveLevel[] = ["none", "rerere", "model"];
const rank = (level: ResolveLevel | undefined) => LEVELS.indexOf(level ?? "none");

export type PrepareJob = {
  head: string;
  tip: string;
  ref: string;
  subject: string;
  trustIdenticalTree: boolean;
  identityEnv: () => Promise<NodeJS.ProcessEnv | undefined>;
  resolve?: ResolveLevel;
};

export type PreparedUpdate = {
  head: string;
  tip: string;
  plan: Exclude<UpdatePlan, { kind: "none" }>;
  to: string | null;
  gate: GateResult | null;
  bundles: boolean;
  /** The version's boot bundles, built by its check for the checkout to take over (update-gate.ts `adoptBootBundles`). */
  bootBundles?: string;
  depsPureJs?: boolean;
  depsReason?: string;
  dir: string;
  ms: number;
  resolve?: ResolveLevel;
  resolvedBy?: "rerere" | "model";
  unresolved?: string[];
};

type Log = (event: string, data: Record<string, unknown>) => void;

const RECORD = "record.json";
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
/** Failures in a row after which a version is shown anyway (Update classifies it afresh); nothing takes it by itself. */
const SHOW_AFTER_FAILURES = 3;

export const prepareKey = (head: string, tip: string) => `${head}:${tip}`;

const dirName = (head: string, tip: string) => `${head.slice(0, 20)}-${tip.slice(0, 20)}`;

type Step = "merge" | "check" | "download";

/** Each step's share of the bar and its usual length on an ordinary computer. */
const STEPS: Record<Step, { weight: number; expectMs: number; shows: AppSourcePreparing["step"] }> = {
  merge: { weight: 3, expectMs: 90_000, shows: "prepare" },
  check: { weight: 2, expectMs: 45_000, shows: "prepare" },
  download: { weight: 3, expectMs: 90_000, shows: "download" },
};

/**
 * The steps one preparation will take, as the bar shows them. A step that turns out to be needed
 * after all joins the plan; the bar never moves back.
 */
class StepPlan {
  private steps: Step[] = [];
  private shown: AppSourcePreparing | null = null;

  constructor(
    private readonly started: number,
    private readonly show: (preparing: AppSourcePreparing) => void,
  ) {}

  expect(steps: Step[]) {
    for (const step of steps) if (!this.steps.includes(step)) this.steps.push(step);
  }

  enter(step: Step) {
    this.expect([step]);
    const total = this.steps.reduce((sum, each) => sum + STEPS[each].weight, 0);
    const before = this.steps
      .slice(0, this.steps.indexOf(step))
      .reduce((sum, each) => sum + STEPS[each].weight, 0);
    const now = Date.now();
    const reached = this.shown ? preparingProgress(this.shown, now) : 0;
    const from = Math.max(reached, before / total);
    const to = Math.max(from, (before + STEPS[step].weight) / total);
    this.shown = {
      step: STEPS[step].shows,
      from,
      to,
      since: now,
      started: this.started,
      expectMs: STEPS[step].expectMs,
      ...(this.steps.includes("merge") ? { merge: true as const } : {}),
    };
    this.show(this.shown);
  }
}

export class UpdatePreparer {
  private readonly cwd: string;
  private readonly root: string;
  private readonly scratch: string;
  private readonly log: Log;
  private readonly onPrepared: () => void;
  private readonly onProgress: () => void;
  private progress: { key: string; preparing: AppSourcePreparing } | null = null;
  private readonly model: () => ModelResolve | null;
  private records = new Map<string, PreparedUpdate>();
  private loading: Promise<void> | null = null;
  private wanted: PrepareJob[] = [];
  private running: { key: string; abort: AbortController; level: ResolveLevel } | null = null;
  private paused = 0;
  /** Preparations that failed for a reason other than being stopped: tried again with backoff, never cached as done. */
  private failed = new Map<string, { failures: number; at: number }>();
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(options: {
    cwd: string;
    root: string;
    scratch: string;
    log: Log;
    onPrepared: () => void;
    onProgress?: () => void;
    model?: () => ModelResolve | null;
  }) {
    this.cwd = options.cwd;
    this.root = options.root;
    this.scratch = options.scratch;
    this.log = options.log;
    this.onPrepared = options.onPrepared;
    this.onProgress = options.onProgress ?? (() => undefined);
    this.model = options.model ?? (() => null);
  }

  private settles(job: Pick<PrepareJob, "resolve">, record: PreparedUpdate | undefined) {
    if (!record?.plan) return false;
    if (record.plan.kind !== "conflict" || record.to) return true;
    return rank(record.resolve) >= rank(job.resolve);
  }

  private load() {
    this.loading ??= (async () => {
      await Promise.all(
        [this.scratch, `${this.scratch}.index`, `${this.scratch}-deps`].map((leftover) =>
          removeScratchDir(leftover).catch(() => undefined),
        ),
      );
      const names = await fs.readdir(this.root).catch(() => [] as string[]);
      await Promise.all(
        names.map(async (name) => {
          const dir = path.join(this.root, name);
          try {
            const record = JSON.parse(
              await fs.readFile(path.join(dir, RECORD), "utf8"),
            ) as PreparedUpdate;
            if (record.dir !== dir) throw new Error("moved");
            if (!record.plan) throw new Error("never prepared");
            this.records.set(prepareKey(record.head, record.tip), record);
          } catch {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
          }
        }),
      );
    })();
    return this.loading;
  }

  async isReady(head: string, tip: string, resolve?: ResolveLevel) {
    await this.load();
    const key = prepareKey(head, tip);
    return (
      this.settles({ resolve }, this.records.get(key)) ||
      (this.failed.get(key)?.failures ?? 0) >= SHOW_AFTER_FAILURES
    );
  }

  async peek(head: string, tip: string): Promise<PreparedUpdate | null> {
    await this.load();
    return this.records.get(prepareKey(head, tip)) ?? null;
  }

  async want(jobs: PrepareJob[]) {
    await this.load();
    const keys = new Set(jobs.map((job) => prepareKey(job.head, job.tip)));
    this.wanted = jobs;
    for (const key of this.failed.keys()) if (!keys.has(key)) this.failed.delete(key);
    const removals: Promise<void>[] = [];
    for (const [key, record] of this.records) {
      if (keys.has(key)) continue;
      this.records.delete(key);
      removals.push(
        fs.rm(record.dir, { recursive: true, force: true }).catch(() => undefined).then(() => {
          this.log("app-source.prepare-dropped", { tip: record.tip.slice(0, 12) });
        }),
      );
    }
    if (removals.length > 0) await Promise.all(removals);
    if (this.running && !keys.has(this.running.key)) this.running.abort.abort();
    this.next();
  }

  pause() {
    this.paused += 1;
    if (this.running?.level !== "model") this.running?.abort.abort();
  }

  resume() {
    this.paused = Math.max(0, this.paused - 1);
    this.next();
  }

  /** How far getting `tip` ready on `head` is, while it runs. */
  progressFor(head: string, tip: string): AppSourcePreparing | null {
    const key = prepareKey(head, tip);
    return this.running?.key === key && this.progress?.key === key ? this.progress.preparing : null;
  }

  async recordFor(head: string, tip: string): Promise<PreparedUpdate | null> {
    await this.load();
    const record = this.records.get(prepareKey(head, tip));
    if (!record?.to) return null;
    const exists = await gitRaw(this.cwd, ["cat-file", "-e", `${record.to}^{commit}`]);
    if (exists.code !== 0) return null;
    return record;
  }

  private next() {
    if (this.running || this.paused > 0) return;
    const now = Date.now();
    const unsettled = this.wanted.filter(
      (candidate) => !this.settles(candidate, this.records.get(prepareKey(candidate.head, candidate.tip))),
    );
    const job = unsettled.find((candidate) => (this.failed.get(prepareKey(candidate.head, candidate.tip))?.at ?? 0) <= now);
    if (!job) {
      const due = Math.min(...unsettled.map((candidate) => this.failed.get(prepareKey(candidate.head, candidate.tip))?.at ?? Infinity));
      if (Number.isFinite(due) && !this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.next();
        }, Math.max(0, due - now));
        this.retryTimer.unref?.();
      }
      return;
    }
    const key = prepareKey(job.head, job.tip);
    const abort = new AbortController();
    this.running = { key, abort, level: job.resolve ?? "none" };
    void this.prepare(job, abort.signal)
      .then(
        async (record) => {
          if (abort.signal.aborted || !this.wanted.some((w) => prepareKey(w.head, w.tip) === key)) {
            await fs.rm(record.dir, { recursive: true, force: true }).catch(() => undefined);
            return;
          }
          await fs
            .writeFile(path.join(record.dir, RECORD), JSON.stringify(record))
            .catch(() => undefined);
          this.records.set(key, record);
          this.failed.delete(key);
          this.onPrepared();
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          const failures = (this.failed.get(key)?.failures ?? 0) + 1;
          const inMs = Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS);
          this.failed.set(key, { failures, at: Date.now() + inMs });
          this.log("app-source.prepare-failed", {
            tip: job.tip.slice(0, 12),
            message: error instanceof Error ? error.message : String(error),
            failures,
            inMs,
          });
          if (failures === SHOW_AFTER_FAILURES) this.onPrepared();
        },
      )
      .finally(() => {
        if (this.running?.key === key) this.running = null;
        if (this.progress?.key === key) {
          this.progress = null;
          this.onProgress();
        }
        this.next();
      });
  }

  private async prepare(job: PrepareJob, signal: AbortSignal): Promise<PreparedUpdate> {
    const startedAt = Date.now();
    const cwd = this.cwd;
    const dir = path.join(this.root, dirName(job.head, job.tip));
    const options = { background: true, signal };
    const key = prepareKey(job.head, job.tip);
    const steps = new StepPlan(startedAt, (preparing) => {
      if (signal.aborted) return;
      this.progress = { key, preparing };
      this.onProgress();
    });
    const record = (fields: Partial<PreparedUpdate> & Pick<PreparedUpdate, "plan">): PreparedUpdate => ({
      head: job.head,
      tip: job.tip,
      to: null,
      gate: null,
      bundles: false,
      dir,
      ms: Date.now() - startedAt,
      ...fields,
    });
    try {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      const plan = await classifyUpdate(cwd, job.head, job.tip);
      if (plan.kind === "none" || plan.tip !== job.tip) {
        throw new Error("The version changed while it was being prepared.");
      }
      const level = job.resolve ?? "none";
      let to: string;
      let resolvedBy: "rerere" | "model" | undefined;
      if (plan.kind === "conflict") {
        if (level === "none") return record({ plan, resolve: level });
        // What the merge will bring is what the new version changed since the two met.
        const coming = (await git(cwd, ["diff", "--name-only", `${job.head}...${job.tip}`], options))
          .split("\n")
          .filter(Boolean);
        steps.expect(["merge", "check", ...(installs(coming) ? (["download"] as const) : [])]);
        steps.enter("merge");
        const merged = await mergeInBackground({
          cwd,
          head: job.head,
          tip: job.tip,
          subject: job.subject,
          dir: `${this.scratch}-merge`,
          identityEnv: await job.identityEnv(),
          model: level === "model" ? this.model() : null,
          log: this.log,
          signal,
        });
        if (!merged.ok) {
          return record({ plan, resolve: level, unresolved: merged.unresolved });
        }
        to = merged.to;
        resolvedBy = merged.how;
      } else {
        to =
          plan.kind === "fast-forward"
            ? plan.tip
            : await git(
                cwd,
                ["commit-tree", plan.tree, "-p", job.head, "-p", plan.tip, "-m", job.subject],
                { env: await job.identityEnv(), ...options },
              );
      }
      const paths = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", job.head, to], options))
        .split("\0")
        .filter(Boolean);
      const cls = await classifyChangeSet(cwd, job.head, to, paths, signal, { canonical: true });
      const install = cls.hasDeps;
      const needsHostBuild = cls.mode === "restart" || cls.mode === "host-swap";
      const checked =
        plan.kind === "conflict" || (plan.kind === "clean" && !(job.trustIdenticalTree && plan.identical));
      steps.expect([...(checked || needsHostBuild ? (["check"] as const) : []), ...(install ? (["download"] as const) : [])]);
      let gate: GateResult | null = null;
      let bundles = false;
      let bootBundles: string | undefined;
      let depsPureJs: boolean | undefined;
      let depsReason: string | undefined;

      if (install && cls.mode === "host-swap") {
        steps.enter("download");
        const staged = await stageAndClassifyDependencies({
          cwd,
          to,
          scratch: `${this.scratch}-deps`,
          targets: cls.depTargets,
          allowEmptyForRemovalOnly: cls.depRemovedCount > 0,
          log: this.log,
          background: true,
          signal,
        });
        if (!staged.ok) {
          gate = { ok: false, output: staged.output };
        } else if (!staged.pureJs) {
          depsPureJs = false;
          depsReason = staged.reason;
          if (checked) {
            steps.enter("check");
            gate = await checkMergedUpdate(cwd, to, this.scratch, this.log, options);
            bundles = gate.ok;
          }
        } else {
          depsPureJs = true;
          try {
            steps.enter("check");
            if (checked) {
              gate = await checkMergedUpdate(cwd, to, this.scratch, this.log, {
                ...options,
                nodeModulesSource: staged.stagedDir,
              });
              bundles = gate.ok;
            } else {
              const built = await buildOnScratch({
                cwd,
                commit: to,
                scratch: this.scratch,
                nodeModulesSource: staged.stagedDir,
                ...options,
              });
              bundles = built.ok;
              if (!built.ok) gate = { ok: false, output: built.output };
            }
          } finally {
            await staged.cleanup();
          }
        }
      } else {
        // A version that relaunches Stella without new packages: its check builds the boot bundles too.
        const keepBootBundles =
          cls.mode === "restart" && !install ? { into: path.join(dir, "boot-bundles"), env: launchEnv(), log: this.log } : undefined;
        if (checked) {
          steps.enter("check");
          gate = await checkMergedUpdate(cwd, to, this.scratch, this.log, { ...options, keepBootBundles });
          bundles = needsHostBuild && !install && gate.ok;
          if (gate.ok && gate.bootBundles) bootBundles = gate.bootBundles;
        } else if (needsHostBuild && !install) {
          steps.enter("check");
          const built = await buildOnScratch({ cwd, commit: to, scratch: this.scratch, ...options, keepBootBundles });
          bundles = built.ok;
          if (built.ok && built.bootBundles) bootBundles = built.bootBundles;
        }
        if (install && (gate?.ok ?? true)) {
          steps.enter("download");
          await warmDependencies({
            cwd,
            from: job.head,
            to,
            scratch: `${this.scratch}-deps`,
            log: this.log,
            signal,
          });
        }
      }
      if (signal.aborted) throw new Error("Stopped.");
      const done = record({
        plan,
        to,
        gate,
        bundles,
        ...(bootBundles ? { bootBundles } : {}),
        ...(depsPureJs !== undefined ? { depsPureJs } : {}),
        ...(depsReason ? { depsReason } : {}),
        ...(resolvedBy ? { resolve: level, resolvedBy } : {}),
      });
      this.log("app-source.prepared", {
        tip: job.tip.slice(0, 12),
        kind: plan.kind,
        files: paths.length,
        gate: gate ? gate.ok : null,
        bundles,
        bootBundles: Boolean(bootBundles),
        install,
        ms: done.ms,
      });
      return done;
    } catch (error) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
}
