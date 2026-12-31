import type { HostHandoff } from "./host-handoff.js";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { appSourceNamespaceOf, type AppReleasePublicKey } from "@stella/contracts/app-release";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { isPrebuiltReleaseDir, PREBUILT_RELEASE_MARKER, readPrebuiltRelease } from "@stella/node-shared/shared/prebuilt-release";
import { readerOfDir } from "@stella/node-shared/storage-formats/probation";
import { applyStepBack, describeStepBack, needsStepBack, prepareStepBack } from "@stella/node-shared/storage-formats/step-back";
import type { RendererApplyOutcome } from "../../source/renderer-protocol.js";
import {
  classifyInstallCustomization,
  readCustomizationState,
  writeCustomizationState,
  recordCustomizationApplied,
  recordCustomizationCleared,
  releaseFromFiles,
  settleCustomizationRecord,
} from "./customization-classifier.js";
import { classifyPrepareError, DEFAULT_PREPARE_POLICY, PrepareLedger, type PreparePolicy, type PrepareStep } from "./prepare-ledger.js";
import {
  discoverPrebuiltRelease,
  fetchAndStagePrebuiltRelease,
  inspectPrebuiltRelease,
  stageMatchingReleaseEngine,
  mirrorPrebuiltSlotToAppCheckout,
  PrebuiltReleaseError,
  readSlotMark,
  SLOT_MARK,
  slotProblem,
  supervisorStartsSlots,
  type DiscoveredRelease,
  type StagedPrebuiltRelease,
} from "./release-bundle-fetcher.js";
import { readReleaseState, ReleaseFloorError, releaseStateFile } from "./release-signature.js";
import {
  activateReleaseSlot,
  APP_CHECKOUT_PATH,
  enterCustomMode,
  exitCustomModeToSlot,
  initializeSlotsFromExistingInstall,
  isReleaseCommit,
  pruneUnusedReleaseSlots,
  readReleaseSlots,
  releaseSlotDir,
  releaseSlotPath,
  updateReleaseSlots,
} from "./release-slots.js";
import { pruneUnusedRuntimes } from "./runtime-pruner.js";
import { readRefFromFiles } from "./source-hygiene.js";
import { syncLocalSourceToRelease, type SourceSyncResult } from "./source-syncer.js";
import { activateLive, requireIdleRuntime, type LiveActivation } from "./live-activation.js";
import { classifyChangeSet, disturbs, LAUNCHER_MANIFEST, LOCALE_CATALOG_PREFIX, sameWorkerLauncher, type ChangeSetClassification, type Disturbs } from "./update-plan.js";

/**
 * Where this Stella runs from and where its editable source is (#105):
 *  - runningAppDir: the folder this process was started from: an immutable release slot
 *    (<installRoot>/releases/<commit>, `slot`) or a checkout (<installRoot>/app in custom mode, under a launcher from
 *    before #105, or a developer's checkout);
 *  - sourceAppDir: the editable git checkout drafts and modify-stella work in (<installRoot>/app);
 *  - installRoot: the install's root (slots.json, releases/, runtimes/), or null for a developer checkout;
 *  - runningCommit: a slot's own commit (its release marker), never the checkout's HEAD, which can lag behind
 *    the release (the source syncer brings it along in the background) or be unreadable.
 */
export type InstallLayout = {
  installRoot: string | null;
  runningAppDir: string;
  sourceAppDir: string;
  slot: boolean;
  runningCommit: string | null;
};

const RECOVERY_FILE = "supervisor-recovery.json";

export const resolveInstallLayout = (runningAppDir: string, sourceAppDir: string, env: NodeJS.ProcessEnv = process.env): InstallLayout => {
  const running = path.resolve(runningAppDir);
  const source = path.resolve(sourceAppDir);
  const slot = running !== source && isPrebuiltReleaseDir(running);
  const inReleases = path.basename(path.dirname(running)) === "releases";
  const sourceIsApp = path.basename(source) === "app";
  const fromEnv = env.STELLA_APP_ROOT?.trim() ? path.resolve(env.STELLA_APP_ROOT.trim()) : null;
  let installRoot: string | null = null;
  // STELLA_APP_ROOT counts only for the layout it names: <root>/app as the source, or a slot under <root>/releases.
  if (fromEnv && (source === path.join(fromEnv, APP_CHECKOUT_PATH) || (inReleases && path.dirname(path.dirname(running)) === fromEnv))) {
    installRoot = fromEnv;
  } else if (slot && inReleases) {
    installRoot = path.dirname(path.dirname(running));
  } else if (sourceIsApp && ["runtimes", "slots.json"].some((name) => existsSync(path.join(path.dirname(source), name)))) {
    installRoot = path.dirname(source);
  }
  return { installRoot, runningAppDir: running, sourceAppDir: source, slot, runningCommit: slot ? (readPrebuiltRelease(running)?.commit ?? null) : null };
};

export type PlainOffer = { commit: string; generation: number; staged: boolean; preparing: boolean; error: string | null };

export type PlainApplyResult = { mode: "ui-swap" | "runtime" | "retained-host" | "restart"; to: string; from: string | null; files: number; reason?: string };

type RelaunchHoldLike = { commit(): Promise<unknown>; release(): Promise<unknown> } | null;

export type ReleaseUpdaterOptions = {
  layout: InstallLayout;
  live?: LiveActivation;
  checkRuntimeQuiet: () => Promise<void>;
  reportLive?: (commit: string) => Promise<void>;
  handoff?: HostHandoff;
  checkHandoff?: (automatic: Disturbs | null) => Promise<void>;
  /** The upstream branch this install follows. */
  branch: () => string;
  keys: () => readonly AppReleasePublicKey[];
  baseUrl: string;
  /** A local test harness's bundle server (test overrides only). */
  allowLocal: boolean;
  log: (event: string, data: Record<string, unknown>) => void;
  stellaDataDir?: string;
  /** Where web pages keep their data (runtime-pruner.ts). */
  webviewDataDir?: string;
  /** Swaps the open window to a release slot's interface (renderer-source.ts applyRelease). */
  applyRelease: (slotDir: string) => Promise<RendererApplyOutcome> | undefined;
  /** Swaps changed interface files of the running checkout (the bridge for launchers from before #105). */
  applyRendererChanges: (paths: string[], sourceDir?: string) => Promise<RendererApplyOutcome> | undefined;
  reloadCatalogs: (fromAppDir?: string) => void;
  beforeRelaunch?: () => Promise<RelaunchHoldLike>;
  relaunch: (options?: { retained?: boolean; keepRuntime?: boolean }) => void;
  holdStateForRelaunch: () => void;
  onChange: () => void;
  /** After the checkout was brought to a release (the launcher signs its HEAD, so actions on it pass assertHeadSigned). */
  afterSourceSync?: (sourceAppDir: string) => Promise<void> | void;
  /** Before the source syncer sets an unreadable checkout .git aside to build a new one: whatever holds it open lets go. */
  beforeRebuildGit?: () => Promise<void> | void;
  /** Before the checkout moves to a commit: the launcher signs it (launcher IPC sign-commit; nothing without one). */
  signCommit?: (sourceAppDir: string, commit: string) => Promise<void> | void;
  /** After the checkout moved: the launcher signs its HEAD (launcher IPC sign; nothing without one). */
  signHead?: (sourceAppDir: string) => Promise<void> | void;
  /**
   * Stella's upstream repository and git token header, for incremental fetches and initial remote setup.
   * Its namespace also names the release channel.
   */
  resolveUpstream?: () => Promise<{ remote: string; gitEnv?: NodeJS.ProcessEnv } | null>;
  /** Where the finished-release downloads' failures are kept across restarts (prepare-ledger.ts), and their policy. */
  ledgerFile?: string;
  policy?: PreparePolicy;
};

/** The prepare ledger's lane for finished releases (prepare-ledger.ts: "<running>|plain", per target commit). */
const PLAIN_LANE = "plain";
/** A full disk holds downloads until this much more is free than when it filled (or a day passed). */
const DISK_FREE_MARGIN = 512 * 1024 * 1024;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
const KNOWN_GOOD_POLL_MS = 10_000;
/** Engines nothing needs go once the start is over (the launcher calls a version known-good after a minute). */
const PRUNE_RUNTIMES_AFTER_MS = 2 * 60_000;

const freeBytes = async (dir: string): Promise<number | null> => {
  try {
    const stat = await fs.statfs(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
};

const prepareStepOf = (why: string): PrepareStep =>
  why === "unpack" || why === "incomplete"
    ? "bundle_unpack"
    : ["unsigned", "no-key", "invalid", "mismatch", "rollback", "digest", "unreadable"].includes(why)
      ? "bundle_verify"
      : "bundle_fetch";

export class PlainUpdateRefused extends Error {
  constructor(
    readonly why: "customized" | "fled" | "nothing" | "data-newer" | "renderer" | "mirror",
    message: string,
  ) {
    super(message);
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Built output and records a release slot carries beside its source; compared trees leave them out. */
const SKIP_DIRS = new Set(["node_modules", ".cache", ".git"]);
const SKIP_PREFIXES = ["packages/desktop/dist/", "packages/native/out/"];
const SKIP_FILES = new Set([SLOT_MARK, PREBUILT_RELEASE_MARKER]);

const walk = async (root: string, relative = "", out = new Map<string, number>()): Promise<Map<string, number>> => {
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_PREFIXES.some((prefix) => `${name}/`.startsWith(prefix))) continue;
      await walk(root, name, out);
    } else if ((entry.isFile() || entry.isSymbolicLink()) && !SKIP_FILES.has(name)) {
      const stat = await fs.lstat(path.join(root, name)).catch(() => null);
      if (stat) out.set(name, stat.size);
    }
  }
  return out;
};

/** The files that differ between two unpacked trees (no git: a release slot has none). */
export const changedBetweenTrees = async (fromDir: string, toDir: string): Promise<string[]> => {
  const [before, after] = await Promise.all([walk(fromDir), walk(toDir)]);
  const changed: string[] = [];
  for (const [file, size] of after) {
    const had = before.get(file);
    if (had === undefined || had !== size) {
      changed.push(file);
      continue;
    }
    const [a, b] = await Promise.all([fs.readFile(path.join(fromDir, file)).catch(() => null), fs.readFile(path.join(toDir, file)).catch(() => null)]);
    if (!a || !b || !a.equals(b)) changed.push(file);
  }
  for (const file of before.keys()) if (!after.has(file)) changed.push(file);
  return changed.sort();
};

/**
 * The plain update path of an install with no changes of its own (#105): its updates are Stella's finished, signed
 * builds, unpacked into release slots and switched to through slots.json, with no git, no package install and no build
 * on this computer. It also keeps slots.json in step when app-source moves the checkout (drafts, Undo).
 */
export class ReleaseUpdater {
  private offer: DiscoveredRelease | null = null;
  private staged: StagedPrebuiltRelease | null = null;
  private slotPlan?: {
    from: string | null; fromDir: string; staged: StagedPrebuiltRelease; paths: string[];
    via: "git" | "trees"; cls: ChangeSetClassification; keepRuntime: boolean;
  };
  private preparing: Promise<StagedPrebuiltRelease | null> | null = null;
  private lastError: string | null = null;
  private current: string | null;
  private currentDir: string;
  private uiSlot: string | null;
  private syncing: Promise<SourceSyncResult | null> = Promise.resolve(null);
  private namespaceFound: string | null = null;
  /** The running release's floor is settled (raised, or found already there); until then a sync or check that reaches the channel tries again. */
  private floorSettled = false;
  private floorSettling: Promise<void> | null = null;
  private readonly life = new AbortController();
  private readonly ledger: PrepareLedger | null;
  private diskHold: { at: number; free: number } | null = null;
  private heldLogged: string | null = null;
  private runtimesPrune: ReturnType<typeof setTimeout> | null = null;
  private syncRetry: { timer: ReturnType<typeof setTimeout> | null; attempts: number } = { timer: null, attempts: 0 };

  constructor(private readonly options: ReleaseUpdaterOptions) {
    this.current = options.layout.runningCommit;
    this.currentDir = options.layout.runningAppDir;
    this.uiSlot = options.layout.slot ? this.currentDir : null;
    this.ledger = options.ledgerFile ? new PrepareLedger(options.ledgerFile, options.policy ?? DEFAULT_PREPARE_POLICY, options.log) : null;
  }

  private later(ms: number, run: () => void) {
    if (this.life.signal.aborted) return null;
    const timer = setTimeout(() => {
      if (!this.life.signal.aborted) run();
    }, ms);
    timer.unref?.();
    return timer;
  }

  get installRoot() {
    return this.options.layout.installRoot;
  }

  /** A target selected during a fenced activation is provisional until all owners accept it. */
  async checkpoint(to: string) {
    const root = this.installRoot;
    if (!root) return async () => null;
    const prior = await readReleaseSlots(root);
    if (prior.kind !== "ok") throw new Error("The current release cannot be confirmed.");
    const previous = prior.state;
    const custom = await readCustomizationState(root);
    const { current, currentDir, uiSlot } = this;
    return async () => {
      const reverted = await updateReleaseSlots(root, (now) => {
        if (!now || (now.pendingHost && now.pendingHost.active !== to) || (now.active !== to && now.active !== previous.active)) throw new Error("The active release changed again.");
        // Never resurrect a superseded proof generation. The restored owner receives a new proof below.
        const restored = { ...previous };
        delete restored.live;
        return restored;
      });
      if (custom) await writeCustomizationState(root, custom);
      else if (previous.mode === "slot") await recordCustomizationCleared({ installRoot: root, baseRelease: previous.active });
      this.current = current;
      this.currentDir = currentDir;
      this.uiSlot = uiSlot;
      return reverted?.active ?? null;
    };
  }

  get activeUiSlot() {
    return this.uiSlot;
  }

  async undoSlot(to: string): Promise<string | null> {
    const root = this.installRoot;
    if (!root || !supervisorStartsSlots()) return null;
    const slots = await readReleaseSlots(root);
    const base = slots.kind === "ok" && slots.state.mode === "custom" ? slots.state.baseRelease : null;
    if (!base) return null;
    const source = this.options.layout.sourceAppDir;
    const trees = await gitRaw(source, ["rev-parse", `${to}^{tree}`, `${base}^{tree}`], { timeoutMs: 5000 });
    const [a, b] = trees.stdout.trim().split("\n");
    if (trees.code !== 0 || !a || a !== b || await slotProblem(releaseSlotDir(root, base))) return null;
    return releaseSlotDir(root, base);
  }

  async followLiveCheckout(to: string, how: "draft" | "fork" | "undo" | "update", uiChanged: boolean, undoSlot: string | null, stageHost = false) {
    const root = this.installRoot;
    if (!root) return to;
    const base = undoSlot ? path.basename(undoSlot) : null;
    if (base) {
      await recordCustomizationCleared({ installRoot: root, baseRelease: base });
      await exitCustomModeToSlot({ installRoot: root, commit: base, stageHost });
    } else {
      await this.noteCheckoutMoved(to, how, stageHost);
    }
    const read = await readReleaseSlots(root);
    const state = read.kind === "ok" ? (stageHost ? read.state.pendingHost : read.state) : null;
    if (!state) throw new Error("Couldn't read the selected version.");
    if (state.active !== (base ?? to) || (base === null) !== (state.activePath === APP_CHECKOUT_PATH)) {
      throw new Error("The selected source changed during activation.");
    }
    this.current = state.activePath === APP_CHECKOUT_PATH ? null : state.active;
    this.currentDir = this.current ? releaseSlotDir(root, this.current) : this.options.layout.sourceAppDir;
    if (uiChanged) this.uiSlot = undoSlot;
    if (this.syncRetry.timer) clearTimeout(this.syncRetry.timer);
    this.syncRetry = { timer: null, attempts: 0 };
    return state.active;
  }

  get runningAppDir() {
    return this.currentDir;
  }

  /** The release slot that runs, null from the checkout. */
  get runningRelease() {
    return this.runsFromSlot ? this.current : null;
  }

  get runsFromSlot() {
    return this.currentDir !== this.options.layout.sourceAppDir;
  }

  /** The commit running now: the slot's (after an in-place swap, the slot swapped to), else slots.json's, else HEAD's. */
  async runningCommit(): Promise<string | null> {
    if (this.current) return this.current;
    const root = this.installRoot;
    if (root) {
      const slots = await readReleaseSlots(root);
      if (slots.kind === "ok" && slots.state.activePath === APP_CHECKOUT_PATH) return slots.state.active;
    }
    const head = (await gitRaw(this.options.layout.sourceAppDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: 5_000 }).catch(() => null))?.stdout.trim();
    return head && isReleaseCommit(head) ? head : null;
  }

  dispose() {
    this.life.abort();
    if (this.syncRetry.timer) clearTimeout(this.syncRetry.timer);
    this.ledger?.close();
  }

  /**
   * Whether the install has none of its own changes: only then do its updates take this path. One that can't be told
   * yet (no record, git slow or unreadable) isn't switched off the checkout it runs, nor written over: it waits until
   * it can be told (the record settles in the background, settleRecord). From a release slot it goes on taking releases:
   * that moves nothing of the checkout's.
   */
  async plain(): Promise<boolean> {
    const root = this.installRoot;
    if (!root) return false;
    const found = await classifyInstallCustomization({ installRoot: root, sourceAppDir: this.options.layout.sourceAppDir, upstreamBranch: this.options.branch() });
    if (found.customized) return false;
    if (found.unknown && !this.runsFromSlot) {
      this.options.log("app-source.plain-undecided", { reason: found.reason, evidence: found.evidence });
      return false;
    }
    return true;
  }

  /**
   * An install with no customization record yet gets one as soon as git can say (with a longer look than an update
   * check's), so a later slow or broken git never leaves it undecided. Tries again with a backoff until it is written.
   */
  private async settleRecord(attempt = 0): Promise<void> {
    const root = this.installRoot;
    if (!root || this.life.signal.aborted) return;
    const { settled, found } = await settleCustomizationRecord({
      installRoot: root,
      sourceAppDir: this.options.layout.sourceAppDir,
      upstreamBranch: this.options.branch(),
      timeoutMs: 30_000,
    }).catch(() => ({ settled: false, found: null }));
    if (found) this.options.log(settled ? "app-source.customization-recorded" : "app-source.customization-undecided", { customized: found.customized, reason: found.reason, attempt });
    if (settled) {
      if (found) this.options.onChange();
      return;
    }
    this.later(Math.min(RETRY_MIN_MS * 2 ** attempt, RETRY_MAX_MS), () => void this.settleRecord(attempt + 1));
  }

  /** What the UI shows: the release on offer, or null. */
  offered(): PlainOffer | null {
    const offer = this.offer;
    if (!offer) return null;
    return { commit: offer.commit, generation: offer.generation, staged: this.staged?.commit === offer.commit, preparing: this.preparing !== null, error: this.lastError };
  }

  /** The checkout's stella-upstream remote, read from its config file without any git lock (a broken repository still has its config). */
  private async upstreamUrlInConfig(): Promise<string | null> {
    const config = path.join(this.options.layout.sourceAppDir, ".git", "config");
    if (!existsSync(config)) return null;
    const url = (await gitRaw(this.installRoot ?? this.options.layout.sourceAppDir, ["config", "--file", config, "--get", "remote.stella-upstream.url"], { timeoutMs: 5_000 }).catch(() => null))?.stdout.trim();
    return url || null;
  }

  /**
   * The release channel's namespace, in the supervisor's order (launcher/supervisor/src/supervise.rs): the launcher's
   * environment, else the install's app-release-state (the launcher writes it before Stella's first start, so a fresh
   * install that has no checkout yet knows it), else the checkout's stella-upstream remote, else the upstream Stella's
   * account service names, else the namespace of the only pinned key. Only a namespace found is kept: one not
   * found yet is looked for again next time (the checkout or the sign-in may be there by then).
   */
  private async namespace(): Promise<string | null> {
    if (this.namespaceFound) return this.namespaceFound;
    let found = process.env.STELLA_APP_RELEASE_NAMESPACE?.trim() || process.env.STELLA_LAUNCHER_APP_NAMESPACE?.trim() || null;
    if (!found) {
      const state = await readReleaseState(this.stateFile()).catch(() => null);
      if (state?.kind === "ok") {
        const named = [...new Set(state.lines.map((line) => line.namespace))];
        found = state.lines.find((line) => line.branch === this.options.branch())?.namespace ?? (named.length === 1 ? named[0]! : null);
      }
    }
    if (!found) {
      const url = await this.upstreamUrlInConfig();
      found = url ? appSourceNamespaceOf(url) : null;
    }
    if (!found) {
      const upstream = await this.options.resolveUpstream?.().catch(() => null);
      found = upstream?.remote ? appSourceNamespaceOf(upstream.remote) : null;
    }
    if (!found) {
      // Offline with nothing on disk naming it: the namespace of the only key this Stella trusts (a published install
      // pins one). Two or more (a test install's rehearsal key besides) wait for the backend instead of guessing.
      const named = [...new Set(this.options.keys().map((key) => key.namespace).filter((namespace): namespace is string => Boolean(namespace)))];
      found = named.length === 1 ? named[0]! : null;
    }
    if (found) this.namespaceFound = found;
    return found;
  }

  private stateFile() {
    return releaseStateFile(this.installRoot ?? path.join(this.options.layout.sourceAppDir, ".git"));
  }

  async stageMatchingEngine(launcher: string, signal: AbortSignal) {
    const options = await this.fetchOptions(null);
    if (!options) return;
    const engine = await stageMatchingReleaseEngine({ ...options, signal: AbortSignal.any([signal, options.signal, AbortSignal.timeout(120_000)]) }, launcher);
    this.options.log("app-source.engine-match", { version: engine?.version ?? null, staged: engine?.staged ?? false });
  }

  private async fetchOptions(commit: string | null) {
    const namespace = await this.namespace();
    if (!namespace || !this.installRoot) return null;
    return {
      installRoot: this.installRoot,
      namespace,
      branch: this.options.branch(),
      commit,
      baseUrl: this.options.baseUrl,
      allowLocalBaseUrl: this.options.allowLocal,
      keys: this.options.keys(),
      releaseStateFile: this.stateFile(),
      signal: this.life.signal,
      log: (event: string, data?: Record<string, unknown>) => this.options.log(event, data ?? {}),
    };
  }

  /**
   * At start: slots.json exists, the checkout follows the running release in the background, and slots nothing can
   * start any more are removed. Never throws and never waits on git.
   */
  async start(): Promise<void> {
    const root = this.installRoot;
    if (!root) return;
    const { layout } = this.options;
    try {
      const read = await readReleaseSlots(root);
      if (read.kind === "absent") {
        const head = await this.runningCommit();
        if (head && layout.slot) {
          await updateReleaseSlots(root, (current) =>
            current ?? {
              format: 1,
              mode: "slot",
              active: head,
              activePath: releaseSlotPath(head),
              knownGood: head,
              knownGoodPath: releaseSlotPath(head),
              baseRelease: null,
              baseReleasePath: null,
              customFallbackFrom: null,
              updatedAt: Date.now(),
            },
          );
        } else if (head) {
          const customization = await classifyInstallCustomization({ installRoot: root, sourceAppDir: layout.sourceAppDir, upstreamBranch: this.options.branch() });
          // Under a launcher from before #105 this is often the first start of an update the app just moved the
          // checkout to: it isn't known-good until it has run, and the version that last was is the checkout's
          // refs/stella/known-good (what the supervisor takes when it makes slots.json).
          const knownGood = await readRefFromFiles(layout.sourceAppDir, "refs/stella/known-good");
          await initializeSlotsFromExistingInstall(root, head, customization.customized, { baseRelease: customization.baseRelease, knownGood });
        }
        this.options.log("app-source.slots-initialized", { head: head?.slice(0, 12) ?? null, slot: layout.slot });
      }
    } catch (error) {
      this.options.log("app-source.slots-init-failed", { message: errorText(error) });
    }
    if (layout.slot && this.current) this.syncSource(this.current, layout.runningAppDir);
    if (layout.slot && this.current) void this.settleFloor(this.current);
    void this.settleBase().then(() => this.prune());
    void this.settleRecord();
  }

  /**
   * A switch to a release is two steps (apply: slots.json names it, then the install's ratchet is raised to its
   * generation). When Stella stopped between them, or the ratchet's lock stayed busy, the release now starting from
   * slots.json never raised it: its start does, so this install never goes back below a release it runs. Only the
   * release slots.json names and this Stella runs, re-verified against its signed statement; never throws.
   */
  private settleFloor(commit: string): Promise<void> {
    if (this.floorSettling) return this.floorSettling;
    this.floorSettling = this.settleFloorOnce(commit)
      .then((settled) => {
        if (settled && this.current === commit) this.floorSettled = true;
      })
      .finally(() => {
        this.floorSettling = null;
      });
    return this.floorSettling;
  }

  /**
   * A start's settleFloor that couldn't reach a verdict (no namespace or backend yet, offline at start) runs again once
   * the channel answers: a sync or check that got through.
   */
  private settleFloorAgain() {
    if (!this.floorSettled && !this.floorSettling && this.runsFromSlot && this.current) void this.settleFloor(this.current);
  }

  /** True once there is nothing left to settle for this release; false when it couldn't tell yet (to try again). */
  private async settleFloorOnce(commit: string): Promise<boolean> {
    const root = this.installRoot;
    if (!root) return true;
    try {
      const slots = await readReleaseSlots(root);
      if (slots.kind !== "ok" || slots.state.active !== commit || slots.state.activePath !== releaseSlotPath(commit)) return true;
      const mark = await readSlotMark(this.currentDir);
      if (mark && mark.commit !== commit) return true;
      const options = await this.fetchOptions(commit);
      if (!options) return false;
      const state = await readReleaseState(options.releaseStateFile);
      const floor = state.kind === "ok" ? Math.max(0, ...state.lines.filter((line) => line.namespace === options.namespace && line.branch === options.branch).map((line) => line.floor)) : 0;
      if (state.kind === "broken" || (mark && floor >= mark.generation)) return true;
      // Only the signed manifest is read: the running slot is checked to be this release (a slot the launcher unpacked
      // gets its mark here), never downloaded again or replaced.
      const found = await inspectPrebuiltRelease({ ...options, stageEngine: false, adoptSlotDir: this.currentDir, ...(mark ? { expectedGeneration: mark.generation } : {}) });
      if (found.commit !== commit || !found.adopted || floor >= found.generation) return true;
      const { engagedNow } = await found.raiseFloor();
      this.options.log("app-source.floor-settled", { commit: commit.slice(0, 12), generation: found.generation, from: floor, engagedNow });
      return true;
    } catch (error) {
      this.options.log("app-source.floor-settle-failed", { commit: commit.slice(0, 12), why: error instanceof PrebuiltReleaseError ? error.why : "unexpected", message: errorText(error) });
      return false;
    }
  }

  /** Brings the checkout to `commit` in the background (one at a time; never throws). */
  syncSource(commit: string, slotDir: string | null, history?: { url: string | null; sha256: string | null }) {
    const root = this.installRoot;
    if (!root) return;
    const previous = this.syncing;
    this.syncing = previous.then(async () => {
      let historyJsonUrl = history?.url ?? null;
      let historySha256 = history?.sha256 ?? null;
      if (!history) {
        // The signed manifest names the history pack for first installs and recovery. The slot is already unpacked:
        // one the launcher unpacked gets its mark here.
        const options = await this.fetchOptions(commit);
        const found = options
          ? await inspectPrebuiltRelease({ ...options, stageEngine: false, adoptSlotDir: slotDir }).catch((error: unknown) => {
              this.options.log("app-source.source-sync-manifest-failed", { to: commit.slice(0, 12), why: error instanceof PrebuiltReleaseError ? error.why : "unexpected", message: errorText(error) });
              return null;
            })
          : null;
        historyJsonUrl = found?.historyJsonUrl ?? null;
        historySha256 = found?.historySha256 ?? null;
      }
      // A fresh checkout needs its remote set up. Otherwise ask for credentials only if the commit is missing;
      // always take the URL and its credentials together from the backend, never send a token to a local config URL.
      const configured = await this.upstreamUrlInConfig();
      const upstream = configured ? null : await this.options.resolveUpstream?.().catch(() => null);
      const result = await syncLocalSourceToRelease({
        installRoot: root,
        sourceAppDir: this.options.layout.sourceAppDir,
        targetCommit: commit,
        releaseSlotDir: slotDir,
        historyJsonUrl,
        historySha256,
        resolveUpstream: configured ? this.options.resolveUpstream : undefined,
        upstreamUrl: upstream?.remote ?? null,
        ...(upstream?.gitEnv ? { gitEnv: upstream.gitEnv } : {}),
        upstreamBranch: this.options.branch(),
        installDepsInBackground: true,
        allowLocalBaseUrl: this.options.allowLocal,
        ...(this.options.beforeRebuildGit ? { beforeRebuildGit: this.options.beforeRebuildGit } : {}),
        signal: this.life.signal,
        log: (event, data) => this.options.log(event, data ?? {}),
      });
      this.options.log("app-source.source-sync", { to: commit.slice(0, 12), status: result.status, reason: result.reason ?? null, fetched: result.fetched, deps: result.deps });
      if (result.status === "synced" || result.status === "already") {
        await Promise.resolve(this.options.afterSourceSync?.(this.options.layout.sourceAppDir)).catch((error: unknown) =>
          this.options.log("app-source.source-sync-sign-failed", { message: errorText(error) }),
        );
        this.syncRetry.attempts = 0;
        if (commit === this.current) this.settleFloorAgain();
        // A change held until the checkout caught up (sourceAtRunning) can go now.
        this.options.onChange();
      } else {
        this.retrySync(commit, slotDir, result);
      }
      return result;
    });
  }

  /**
   * A sync that couldn't run yet runs again: once the release is known-good (the supervisor promotes it after it has
   * run a while, and until then the checkout is what a failed start goes back to), or after a backoff when it failed or
   * couldn't tell whether the checkout is the person's. Only for the release this Stella runs.
   */
  private retrySync(commit: string, slotDir: string | null, result: SourceSyncResult) {
    if (!result.retry || !this.runsFromSlot || this.current !== commit || this.syncRetry.timer) return;
    const again = () => {
      this.syncRetry.timer = null;
      if (this.current === commit) this.syncSource(commit, slotDir);
    };
    if (result.retry === "known-good") {
      const root = this.installRoot;
      const watch = () => {
        this.syncRetry.timer = this.later(KNOWN_GOOD_POLL_MS, () => {
          void (async () => {
            const read = root ? await readReleaseSlots(root) : null;
            if (read?.kind === "ok" && read.state.knownGoodPath === APP_CHECKOUT_PATH && read.state.knownGood !== commit) watch();
            else again();
          })();
        });
      };
      watch();
      return;
    }
    const wait = Math.min(RETRY_MIN_MS * 2 ** this.syncRetry.attempts, RETRY_MAX_MS);
    this.syncRetry.attempts += 1;
    this.options.log("app-source.source-sync-retry", { to: commit.slice(0, 12), inMs: wait, why: result.reason ?? null });
    this.syncRetry.timer = this.later(wait, again);
  }

  /**
   * From a release slot, a change of the person's goes onto the checkout only when that checkout is the release running
   * (or builds on it): one the syncer hasn't brought along yet would put an older Stella under the change. Brings it
   * along first; says why not when it still can't be.
   */
  async sourceAtRunning(): Promise<{ ok: true } | { ok: false; why: string }> {
    const running = this.current;
    if (!this.runsFromSlot || !running) return { ok: true };
    const source = this.options.layout.sourceAppDir;
    const onIt = async () => {
      const head = (await gitRaw(source, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: 10_000 }).catch(() => null))?.stdout.trim();
      return Boolean(head) && (head === running || (await this.isAncestor(running, head!)));
    };
    await this.syncedSource();
    if (await onIt()) return { ok: true };
    this.syncSource(running, this.currentDir);
    const result = await this.syncedSource();
    if (await onIt()) return { ok: true };
    const why = result?.reason ?? "the checkout isn't at the running version yet";
    this.options.log("app-source.source-behind-running", { running: running.slice(0, 12), why });
    return { ok: false, why };
  }

  /** Waits for the background sync (a draft about to be applied needs the checkout on the running release). */
  async syncedSource(): Promise<SourceSyncResult | null> {
    return this.syncing.catch(() => null);
  }

  /** Runs `work` with no source sync going on (its bun install in the checkout included): after the one in flight,
   *  and before any started meanwhile. */
  async withSourceIdle<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.syncing;
    const run = previous.catch(() => null).then(() => work());
    this.syncing = run.then(() => previous, () => previous);
    return run;
  }

  async prune() {
    const root = this.installRoot;
    if (!root) return;
    this.runtimesPrune ??= this.later(PRUNE_RUNTIMES_AFTER_MS, () => {
      this.runtimesPrune = null;
      void this.pruneRuntimes(root);
    });
    const keep = new Set(this.current ? [this.current] : []);
    for (const dir of [this.uiSlot, this.options.live?.activeRuntimeDir()]) {
      if (dir && isReleaseCommit(path.basename(dir))) keep.add(path.basename(dir));
    }
    const result = await pruneUnusedReleaseSlots({ installRoot: root, runningAppDir: this.options.layout.runningAppDir, keep: [...keep] }).catch(
      (error: unknown) => ({ removed: [] as string[], kept: [] as string[], failed: [] as Array<{ name: string; error: string }>, skipped: errorText(error) }),
    );
    if (result.removed.length || result.failed.length || result.skipped) {
      this.options.log("app-source.slots-pruned", {
        removed: result.removed.length,
        failed: result.failed.length,
        ...(result.failed.length ? { notRemoved: result.failed.slice(0, 3).map((entry) => `${entry.name.slice(0, 24)}: ${entry.error}`).join(", ") } : {}),
        skipped: result.skipped ?? null,
      });
    }
  }

  /** Removes the engines and Buns in <installRoot>/runtimes no version needs any more (runtime-pruner.ts). */
  private async pruneRuntimes(root: string) {
    const { sourceAppDir, runningAppDir } = this.options.layout;
    const { webviewDataDir } = this.options;
    const result = await pruneUnusedRuntimes({ installRoot: root, sourceAppDir, runningAppDir, ...(webviewDataDir ? { webviewDataDir } : {}) }).catch(
      (error: unknown) => ({ removed: [] as string[], kept: [] as string[], failed: [] as Array<{ name: string; error: string }>, skipped: errorText(error) }),
    );
    if (result.removed.length || result.failed.length || result.skipped) {
      this.options.log("app-source.runtimes-pruned", {
        removed: result.removed.length,
        kept: result.kept.join(", "),
        failed: result.failed.length,
        ...(result.failed.length ? { notRemoved: result.failed.slice(0, 3).map((entry) => `${entry.name}: ${entry.error}`).join(", ") } : {}),
        skipped: result.skipped ?? null,
      });
    }
  }

  /**
   * Asks the channel for its current release (signed tip manifest; no git) and starts staging it when it is newer than
   * what runs. Returns the offer.
   */
  async check(): Promise<PlainOffer | null> {
    if (!this.installRoot || this.life.signal.aborted) return null;
    const options = await this.fetchOptions(null);
    if (!options) return this.offered();
    try {
      const found = await discoverPrebuiltRelease(options);
      this.settleFloorAgain();
      const running = await this.runningCommit();
      const runningGeneration = this.currentDir ? ((await readSlotMark(this.currentDir))?.generation ?? 0) : 0;
      // A checkout (no slot mark, generation 0) can be ahead of the channel: it took a release by git under a launcher
      // from before #105, or the channel was moved back to pull a release. The channel's release is newer only if it
      // isn't already in the running commit's history.
      const behind = runningGeneration === 0 && running !== null && found.commit !== running && (await this.isAncestor(found.commit, running));
      const newer = found.commit !== running && found.generation > runningGeneration && !behind;
      if (behind && this.offer?.commit !== found.commit) {
        this.options.log("app-source.plain-behind", { commit: found.commit.slice(0, 12), running: running.slice(0, 12) });
      }
      const changed = (this.offer?.commit ?? null) !== (newer ? found.commit : null);
      this.offer = newer ? found : null;
      if (changed) {
        this.lastError = null;
        this.options.log("app-source.plain-offer", { commit: found.commit.slice(0, 12), generation: found.generation, running: running?.slice(0, 12) ?? null, newer });
        this.options.onChange();
      }
      // A customized install takes releases through the custom path (merged onto its own changes), never a finished
      // bundle, so the bundle isn't downloaded and unpacked only for the next prune to delete it.
      if (newer) {
        if (await this.plain()) void this.prepare();
        else if (changed) this.options.log("app-source.plain-prepare-skipped", { commit: found.commit.slice(0, 12), why: "customized" });
      }
    } catch (error) {
      const why = error instanceof PrebuiltReleaseError ? error.why : "unexpected";
      this.options.log("app-source.plain-check-failed", { why, message: errorText(error) });
    }
    return this.offered();
  }

  /** Whether `older` is in `commit`'s history in the checkout (false when it can't tell: no checkout, unknown commit). */
  private async isAncestor(older: string, commit: string): Promise<boolean> {
    const result = await gitRaw(this.options.layout.sourceAppDir, ["merge-base", "--is-ancestor", older, commit], { timeoutMs: 5_000 }).catch(() => null);
    return result?.code === 0;
  }

  /**
   * Whether a download of `commit` may start now: not while the ledger holds it (backoff after a failure, given up for a
   * day, the day's cap) unless the person asked, nor while the disk that filled up hasn't got room again.
   */
  private async prepareHeld(head: string, commit: string, asked: boolean): Promise<string | null> {
    if (this.diskHold) {
      const root = this.installRoot;
      const free = root ? await freeBytes(path.join(root, "releases")).catch(() => null) ?? (await freeBytes(root)) : null;
      const roomAgain = free !== null && free >= this.diskHold.free + DISK_FREE_MARGIN;
      if (roomAgain || Date.now() - this.diskHold.at > 24 * 60 * 60_000) this.diskHold = null;
      else return "disk";
    }
    if (asked || !this.ledger) return null;
    const due = this.ledger.due(head, PLAIN_LANE, commit);
    return due.ok ? null : due.why;
  }

  /**
   * Downloads, verifies and unpacks the offered release into its slot (once; reused when already there). Failures are
   * kept in the prepare ledger across restarts (backoff, a day's give-up, the day cap; a newer release starts fresh), a
   * full disk waits for room, and a cut-off download is resumed by the next try. `asked`: the person pressed Update.
   */
  prepare(options: { asked?: boolean } = {}): Promise<StagedPrebuiltRelease | null> {
    const offer = this.offer;
    if (!offer) return Promise.resolve(null);
    if (this.staged?.commit === offer.commit) return Promise.resolve(this.staged);
    if (this.preparing) return this.preparing;
    const startedAt = Date.now();
    const run = (async () => {
      const options_ = await this.fetchOptions(offer.commit);
      if (!options_) return null;
      const head = (await this.runningCommit()) ?? offer.commit;
      const held = await this.prepareHeld(head, offer.commit, options.asked === true);
      if (held) {
        if (this.heldLogged !== `${offer.commit}:${held}`) {
          this.heldLogged = `${offer.commit}:${held}`;
          this.options.log("app-source.plain-prepare-held", { commit: offer.commit.slice(0, 12), why: held });
        }
        return null;
      }
      this.ledger?.begin(head, PLAIN_LANE, offer.commit, "bundle", `plain-${process.pid}`);
      try {
        const staged = await fetchAndStagePrebuiltRelease({ ...options_, baseCommit: this.current, expectedGeneration: offer.generation });
        if (this.runsFromSlot) await this.activationPlan(this.current, staged);
        this.staged = staged;
        this.lastError = null;
        this.ledger?.succeeded(head, PLAIN_LANE, offer.commit, "bundle", Date.now() - startedAt);
        this.options.log("app-source.plain-prepared", { commit: staged.commit.slice(0, 12), reused: staged.reused, resumed: staged.resumed, ms: Date.now() - startedAt, how: "bundle" });
        return staged;
      } catch (error) {
        this.lastError = errorText(error);
        const why = error instanceof PrebuiltReleaseError ? error.why : "unexpected";
        if (this.life.signal.aborted) {
          this.ledger?.stopped(head, PLAIN_LANE, Date.now() - startedAt);
          return null;
        }
        if (why === "disk") {
          const root = this.installRoot!;
          this.diskHold = { at: Date.now(), free: (await freeBytes(path.join(root, "releases"))) ?? (await freeBytes(root)) ?? 0 };
        }
        const step = prepareStepOf(why);
        const failed = this.ledger?.failed(head, PLAIN_LANE, {
          tip: offer.commit,
          how: "bundle",
          step,
          error: why === "disk" ? "disk_full" : step === "bundle_verify" ? "signature" : classifyPrepareError(this.lastError, step),
          message: this.lastError,
          at: Date.now(),
          ms: Date.now() - startedAt,
        });
        this.options.log("app-source.plain-prepare-failed", {
          commit: offer.commit.slice(0, 12),
          why,
          message: this.lastError,
          ...(failed ? { failures: failed.target.failures, nextInMs: Math.max(0, failed.target.nextAt - Date.now()), givenUp: Boolean(failed.target.exhaustedAt) } : {}),
        });
        return null;
      }
    })().finally(() => {
      this.preparing = null;
      this.options.onChange();
      if (!this.life.signal.aborted && this.offer && this.offer.commit !== offer.commit) void this.prepare();
    });
    this.preparing = run;
    this.options.onChange();
    return run;
  }

  /** Commits the supervisor went back from (TLA+ M7): never taken again by an automatic update. */
  async fled(): Promise<Set<string>> {
    const root = this.installRoot;
    if (!root) return new Set();
    try {
      const value = JSON.parse(await fs.readFile(path.join(root, RECOVERY_FILE), "utf8")) as { fled?: unknown };
      return new Set(Array.isArray(value.fled) ? value.fled.filter((entry): entry is string => typeof entry === "string") : []);
    } catch {
      return new Set();
    }
  }

  /** What changed between the running tree and `slotDir`: git when the checkout has both commits, else the trees. */
  private async changedPaths(from: string | null, to: string, fromDir: string, slotDir: string): Promise<{ paths: string[]; via: "git" | "trees" }> {
    const source = this.options.layout.sourceAppDir;
    if (from) {
      const both = await Promise.all([from, to].map((commit) => gitRaw(source, ["cat-file", "-e", `${commit}^{commit}`], { timeoutMs: 5_000 }).then((result) => result.code === 0, () => false)));
      if (both.every(Boolean)) {
        const diff = await gitRaw(source, ["--no-optional-locks", "diff", "--name-only", "-z", "--no-renames", from, to], { timeoutMs: 30_000 }).catch(() => null);
        if (diff?.code === 0) return { paths: diff.stdout.split("\0").filter(Boolean), via: "git" };
      }
    }
    return { paths: await changedBetweenTrees(fromDir, slotDir), via: "trees" };
  }

  /** Only immutable slots are reusable: a checkout can change under us. The slot diff may otherwise
   * walk and read thousands of files when the editable Git mirror hasn't caught up yet. */
  private async activationPlan(from: string | null, staged: StagedPrebuiltRelease) {
    const fromDir = this.currentDir;
    const cached = this.slotPlan;
    if (cached && cached.from === from && cached.fromDir === fromDir && cached.staged === staged) return cached;
    const { paths, via } = await this.changedPaths(from, staged.commit, fromDir, staged.slotDir);
    const cls = await classifyChangeSet(this.options.layout.sourceAppDir, from ?? staged.commit, staged.commit, paths, undefined, {
      canonical: Boolean(from),
      trees: { from: fromDir, to: staged.slotDir },
    });
    // Slot workers share the source checkout's control key. The new host checks the attached
    // worker's build stamp and replaces it if necessary, just as on a checkout relaunch.
    const keepRuntime = this.runsFromSlot && cls.mode === "restart" && await Promise.all([
      fs.readFile(path.join(fromDir, LAUNCHER_MANIFEST), "utf8"),
      fs.readFile(path.join(staged.slotDir, LAUNCHER_MANIFEST), "utf8"),
    ]).then(([before, after]) => sameWorkerLauncher(before, after)).catch(() => false);
    const plan = { from, fromDir, staged, paths, via, cls, keepRuntime };
    if (this.runsFromSlot && from && !(cls.mode === "restart" && cls.transient)) this.slotPlan = plan;
    return plan;
  }
  /** A move to a version that reads older storage formats steps the data back first, or is refused (G1). */
  private async stepDataBackTo(slotDir: string, to: string) {
    const dataDir = this.options.stellaDataDir;
    if (!dataDir) return;
    const { reader, source } = await readerOfDir(slotDir);
    return prepareStepBack(dataDir, reader, async (plan) => {
      if (plan.refused.length > 0) {
        this.options.log("app-source.data-step-back-refused", { to: to.slice(0, 12), source, unreadable: plan.refused.slice(0, 8) });
        throw new PlainUpdateRefused("data-newer", "Your chats are stored in a newer format than that version of Stella reads, so it wasn't applied.");
      }
      if (!needsStepBack(plan)) return;
      const done = await applyStepBack(dataDir, plan);
      this.options.log("app-source.data-stepped-back", { to: to.slice(0, 12), source, steps: describeStepBack(plan), ...done });
    });
  }

  /**
   * What taking the staged release would disturb; null with nothing staged. What an automatic update waits for depends on
   * it: a restart waits for a moment that may move the window.
   */
  async disturbs(): Promise<Disturbs | null> {
    const staged = this.staged;
    if (!staged || staged.commit !== this.offer?.commit) return null;
    const from = await this.runningCommit();
    const { cls } = await this.activationPlan(from, staged);
    // A release slot is never written in place: an extensions-only release replaces the worker like any runtime change.
    const swapped = (what: Disturbs): Disturbs => (cls.mode === "runtime" ? "runtime" : what);
    if (this.options.handoff?.allows(staged.commit, cls) && this.runsFromSlot) return swapped(disturbs(cls, true));
    return !this.runsFromSlot && (cls.mode === "runtime" || supervisorStartsSlots()) ? "restart" : swapped(disturbs(cls, false));
  }

  /**
   * Uses the lightest verified path to the staged release: interface, worker, retained host or a cold start.
   * `auto` never takes a version the supervisor fled.
   */
  async apply(options: { auto: boolean; preparedCommit?: string; classify?: (cls: ChangeSetClassification, paths: string[]) => void }): Promise<PlainApplyResult> {
    const root = this.installRoot;
    if (!root) throw new PlainUpdateRefused("nothing", "No update is available.");
    if (!(await this.plain())) throw new PlainUpdateRefused("customized", "This install carries its own changes.");
    // A button belongs to a particular finished version. A newer offer while the action queued
    // mustn't turn it into a foreground download (or take a different release on the old click).
    const staged = options.preparedCommit
      ? this.offer?.commit === options.preparedCommit && this.staged?.commit === options.preparedCommit ? this.staged : null
      : await this.prepare({ asked: !options.auto });
    if (!staged) throw new PlainUpdateRefused("nothing", this.lastError ?? "No update is available.");
    const to = staged.commit;
    if (options.auto && (await this.fled()).has(to)) {
      this.options.log("app-source.plain-fled", { to: to.slice(0, 12) });
      throw new PlainUpdateRefused("fled", "Stella went back from this version after it didn't start; it goes in only when you choose it.");
    }
    const from = await this.runningCommit();
    const startedAt = Date.now();
    // Under the #105 supervisor a plain install still starting its checkout (one a launcher from before #105 made, which
    // the supervisor took into slots.json at activePath "app") moves onto the release's slot as well, so it stops
    // mirroring releases into the checkout it runs from. It restarts into the slot: its main process runs from app.
    const slotsMode = await this.usesReleaseSlots();
    const { paths, via, cls, keepRuntime } = await this.activationPlan(from, staged);
    options.classify?.(cls, paths);
    const live = slotsMode && this.runsFromSlot ? this.options.live : undefined;
    const swap = cls.mode === "ui-swap" && !slotsMode;
    this.options.log("app-source.plain-apply", { from: from?.slice(0, 12) ?? null, to: to.slice(0, 12), files: paths.length, via, mode: cls.mode, reason: cls.mode === "restart" ? cls.reason : null, slots: slotsMode });
    if (slotsMode) {
      const select = async (stageHost = false) => {
        await activateReleaseSlot({ installRoot: root, commit: to, stageHost, ...(from ? { expected: from } : {}) });
        await staged.raiseFloor().catch((error: unknown) => {
          if (error instanceof ReleaseFloorError) throw error;
          this.options.log("app-source.floor-raise-deferred", { to: to.slice(0, 12), message: errorText(error) });
        });
      };
      if (live && cls.mode !== "restart" && from) {
        if (cls.hasRuntime) await requireIdleRuntime(live);
        const oldUi = this.uiSlot;
        const prior = await readReleaseSlots(root);
        if (prior.kind !== "ok" || prior.state.active !== from) throw new PlainUpdateRefused("nothing", "The active release changed.");
        const outcome = await activateLive({
          live,
          sourceDir: this.options.layout.sourceAppDir,
          ...(cls.hasRuntime ? { runtimeDir: staged.slotDir } : {}),
          ...(options.auto ? { checkRuntimeQuiet: this.options.checkRuntimeQuiet } : {}),
          ...(cls.hasUi ? { render: () => this.options.applyRelease(staged.slotDir) } : {}),
          commit: async () => {
            await select();
            await this.options.reportLive?.(to);
          },
          rollback: async (rendered) => {
            const restored = await updateReleaseSlots(root, (now) => {
              if (now?.active !== to || now.mode !== "slot") return now;
              const previous = { ...prior.state };
              delete previous.live;
              return previous;
            });
            if (rendered) {
              const previous = await (oldUi ? this.options.applyRelease(oldUi) : this.options.applyRendererChanges(paths, this.options.layout.sourceAppDir));
              if (!previous || previous.mode === "failed" || previous.mode === "reload" || previous.mode === "none") {
                throw new PlainUpdateRefused("renderer", "The previous interface could not be restored.");
              }
            }
            if (restored?.active === from && restored.live === undefined) await this.options.reportLive?.(from);
          },
        });
        if (cls.hasUi) this.uiSlot = staged.slotDir;
        this.swappedTo(staged, paths);
        this.options.log("app-source.applied", { files: paths.length, mode: cls.mode, ...outcome, how: "slot", ms: Date.now() - startedAt });
        return { mode: cls.mode, to, from, files: paths.length };
      }
      if (this.options.handoff?.allows(to, cls) && this.options.checkHandoff && this.runsFromSlot) {
        await this.options.handoff.preflight();
        const restore = await this.checkpoint(to);
        await this.options.handoff.replace({
          to,
          target: staged.slotDir,
          select: async (stageHost) => { await select(stageHost); return to; },
          restore,
          check: () => this.options.checkHandoff!(options.auto ? disturbs(cls, true) : null),
          log: this.options.log,
        });
        this.options.holdStateForRelaunch();
        this.options.log("app-source.handoff", { files: paths.length, mode: "retained-host", how: "slot", to: to.slice(0, 12), ms: Date.now() - startedAt });
        this.options.relaunch({ retained: true, keepRuntime: true });
        return { mode: "retained-host", to, from, files: paths.length };
      }
      using _packing = await this.stepDataBackTo(staged.slotDir, to);
      await select();
      await this.restartInto(to, paths.length, startedAt, keepRuntime);
      return { mode: "restart", to, from, files: paths.length };
    }
    using _packing = swap ? undefined : await this.stepDataBackTo(staged.slotDir, to);

    // A launcher from before #105 starts <installRoot>/app: the release's files go there (no install, no build). That
    // launcher refuses to start a checkout it didn't sign ("changed outside Stella"), so it signs the release before the
    // files move and the HEAD after; when it can't, the checkout goes back to the signed version it had and nothing
    // restarts.
    const source = this.options.layout.sourceAppDir;
    const mirrored = await mirrorPrebuiltSlotToAppCheckout({
      installRoot: root,
      slotDir: staged.slotDir,
      sourceAppDir: source,
      commit: to,
      upstreamBranch: this.options.branch(),
      historyJsonUrl: staged.historyJsonUrl,
      historySha256: staged.historySha256,
      allowLocalBaseUrl: this.options.allowLocal,
      beforeWrite: async () => {
        try {
          await this.options.signCommit?.(source, to);
        } catch (error) {
          throw new Error(`The launcher didn't sign this release: ${errorText(error)}`);
        }
      },
      signal: this.life.signal,
      log: (event, data) => this.options.log(event, data ?? {}),
    });
    if (mirrored.status !== "mirrored") throw new PlainUpdateRefused("mirror", mirrored.reason ?? "The release couldn't be put in place.");
    try {
      if (!mirrored.gitAligned) throw new Error("the checkout couldn't be brought to the release with nothing uncommitted");
      const signHead = this.options.signHead ?? this.options.afterSourceSync;
      await signHead?.(source);
    } catch (error) {
      const whole = (await mirrored.restore?.().catch(() => false)) ?? false;
      this.options.log("app-source.mirror-refused", { to: to.slice(0, 12), back: mirrored.from?.slice(0, 12) ?? null, whole, message: errorText(error) });
      throw new PlainUpdateRefused("mirror", `This version couldn't be signed for the launcher, so it wasn't put in: ${errorText(error)}`);
    }
    await mirrored.finish?.();
    await staged.raiseFloor();
    await updateReleaseSlots(root, (current) => (current && current.mode === "slot" && current.activePath === APP_CHECKOUT_PATH ? { ...current, active: to } : current)).catch(() => undefined);
    if (swap && paths.length > 0) {
      const outcome = (await this.options.applyRendererChanges(paths)) ?? { mode: "reload" as const };
      if (outcome.mode !== "failed" && outcome.mode !== "reload") {
        this.current = null;
        if (paths.some((file) => file.startsWith(LOCALE_CATALOG_PREFIX))) this.options.reloadCatalogs();
        this.offer = null;
        this.options.log("app-source.applied", { files: paths.length, mode: "ui-swap", renderer: outcome.mode, how: "mirror", ms: Date.now() - startedAt });
        return { mode: "ui-swap", to, from, files: paths.length };
      }
    }
    await this.restartInto(to, paths.length, startedAt);
    return { mode: "restart", to, from, files: paths.length };
  }

  private swappedTo(staged: StagedPrebuiltRelease, paths: string[]) {
    this.current = staged.commit;
    this.currentDir = staged.slotDir;
    this.offer = null;
    if (paths.some((file) => file.startsWith(LOCALE_CATALOG_PREFIX))) this.options.reloadCatalogs(staged.slotDir);
    this.syncSource(staged.commit, staged.slotDir, { url: staged.historyJsonUrl, sha256: staged.historySha256 });
    void this.prune();
  }

  private async restartInto(to: string, files: number, startedAt: number, keepRuntime = false) {
    const holding = (await this.options.beforeRelaunch?.().catch(() => null)) ?? null;
    await holding?.commit().catch((error: unknown) => this.options.log("app-source.hold-commit-failed", { message: errorText(error) }));
    this.options.log("app-source.applied", { files, mode: "restart", how: "slot", keepRuntime, to: to.slice(0, 12), ms: Date.now() - startedAt });
    this.options.holdStateForRelaunch();
    // Comes back as the window is now (ipc.js relaunchKeepingWindow): an automatic restart never takes the focus.
    this.options.relaunch({ keepRuntime });
  }

  /** The newest release `commit` holds: its closest merge base with the releases the checkout follows. Null when git can't tell. */
  async releaseUnder(commit: string): Promise<string | null> {
    const source = this.options.layout.sourceAppDir;
    const git = (args: string[]) => gitRaw(source, args, { timeoutMs: 5_000 }).then((result) => (result.code === 0 ? result.stdout.trim() : null), () => null);
    const tips = [...new Set((await git(["for-each-ref", "--format=%(objectname)", "refs/remotes/stella-upstream/"]))?.split("\n").filter(isReleaseCommit) ?? [])];
    let best: string | null = null;
    for (const tip of tips) {
      const base = await git(["merge-base", commit, tip]);
      if (!base || !isReleaseCommit(base) || base === best) continue;
      if (!best || (await git(["merge-base", "--is-ancestor", best, base])) !== null) best = base;
    }
    return best;
  }

  /** An install whose own version took updates before slots.json followed them still names its first release: put right at a start. */
  private async settleBase() {
    const root = this.installRoot;
    if (!root) return;
    try {
      const read = await readReleaseSlots(root);
      if (read.kind !== "ok" || read.state.mode !== "custom" || read.state.pendingHost) return;
      const { active, baseRelease } = read.state;
      const under = await this.releaseUnder(active);
      if (!under || under === baseRelease) return;
      const unpacked = !(await slotProblem(releaseSlotDir(root, under)));
      await updateReleaseSlots(root, (current) =>
        current && current.mode === "custom" && current.active === active && !current.pendingHost
          ? { ...current, baseRelease: under, baseReleasePath: unpacked ? releaseSlotPath(under) : null }
          : current,
      );
      this.options.log("app-source.slots-base-moved", { head: active.slice(0, 12), from: baseRelease?.slice(0, 12) ?? null, to: under.slice(0, 12) });
    } catch (error) {
      this.options.log("app-source.slots-base-failed", { message: errorText(error) });
    }
  }

  /** The person's own version this install left because it didn't start, while it runs a clean release instead. */
  async leftOwnVersion(): Promise<{ running: string; left: string } | null> {
    const root = this.installRoot;
    if (!root || !this.runsFromSlot || !this.current) return null;
    const read = await readReleaseSlots(root);
    if (read.kind !== "ok" || read.state.mode !== "slot") return null;
    if (read.state.customFallbackFrom) return { running: this.current, left: read.state.customFallbackFrom };
    // Launchers up to 352 start the published release without naming what it replaces: the checkout still holds it,
    // and their record of what didn't start does too.
    const fled = await this.fled();
    if (fled.size === 0) return null;
    const source = this.options.layout.sourceAppDir;
    const head = (await gitRaw(source, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: 5_000 }).catch(() => null))?.stdout.trim();
    if (!head || head === this.current || !fled.has(head)) return null;
    const { customized } = await classifyInstallCustomization({ installRoot: root, sourceAppDir: source, upstreamBranch: this.options.branch() });
    return customized ? { running: this.current, left: head } : null;
  }

  /** Only a supervisor that starts the slot can activate it without the checkout's history. */
  async usesReleaseSlots(): Promise<boolean> {
    return supervisorStartsSlots() && (this.runsFromSlot || (await this.slotsMode()) === "slot");
  }

  /** slots.json's mode now, or null without one. */
  async slotsMode(): Promise<"slot" | "custom" | null> {
    const root = this.installRoot;
    if (!root) return null;
    const read = await readReleaseSlots(root);
    return read.kind === "ok" ? read.state.mode : null;
  }

  /**
   * After app-source moved the checkout to `to` (a draft or a fork went in, an Undo): slots.json follows. With changes of
   * its own the install runs the checkout (custom mode, on the release it ran as its base); back to none, it runs the
   * release slot again when that release is unpacked. Says whether Stella has to start again from another folder.
   */
  async noteCheckoutMoved(to: string, how: "draft" | "fork" | "undo" | "update", stageHost = false): Promise<{ restart: boolean; mode: "slot" | "custom" | null }> {
    const root = this.installRoot;
    if (!root) return { restart: false, mode: null };
    const source = this.options.layout.sourceAppDir;
    const read = await readReleaseSlots(root);
    const slots = read.kind === "ok" ? read.state : null;
    const custom = async (ran: string | null, record: "draft" | "fork" | null) => {
      // Every update the person's version takes in moves the release it sits on. Kept at the first one, a version that
      // doesn't start would send the install back however many releases ago that was.
      const base = (await this.releaseUnder(to)) ?? ran;
      if (record) await recordCustomizationApplied({ installRoot: root, customHead: to, baseRelease: base, reason: record });
      const state = await enterCustomMode({ installRoot: root, customHead: to, baseRelease: base, stageHost });
      this.options.log("app-source.slots-custom", { head: to.slice(0, 12), base: base?.slice(0, 12) ?? null, basePath: state.baseReleasePath, how });
      return { restart: this.runsFromSlot, mode: "custom" as const };
    };
    // A draft or another computer's change that went in is the person's own change: no git has to say so (a slow one
    // would otherwise start the release again without it).
    if (how === "draft" || how === "fork") {
      const base = slots?.mode === "custom" ? slots.baseRelease : (slots?.active ?? (await releaseFromFiles(source)));
      return custom(base, how);
    }
    const customization = await classifyInstallCustomization({ installRoot: root, sourceAppDir: source, upstreamBranch: this.options.branch() });
    if (customization.unknown && !customization.customized && !this.runsFromSlot && slots && slots.mode !== "custom" && slots.activePath === APP_CHECKOUT_PATH) {
      // Can't be told yet while the checkout is what runs: it keeps running, at its new HEAD.
      await updateReleaseSlots(root, (current) => (current ? { ...current, active: to } : current), stageHost);
      this.options.log("app-source.slots-undecided", { head: to.slice(0, 12), how, reason: customization.reason });
      return { restart: false, mode: "slot" };
    }
    if (customization.customized || customization.unknown) {
      // Can't be told yet from a release slot: the checkout runs, as it is now (never a release slot without what it holds).
      const base = slots?.mode === "custom" ? slots.baseRelease : (slots?.active ?? customization.baseRelease);
      return custom(base, customization.customized ? "draft" : null);
    }
    const base = customization.baseRelease;
    await recordCustomizationCleared({ installRoot: root, baseRelease: base });
    if (slots?.mode !== "custom") return { restart: false, mode: slots ? "slot" : null };
    const sameTree = async () => {
      if (!base) return false;
      const [a, b] = await Promise.all([to, base].map((commit) => gitRaw(source, ["rev-parse", `${commit}^{tree}`], { timeoutMs: 5_000 }).then((result) => result.stdout.trim(), () => "")));
      return Boolean(a) && a === b;
    };
    if (base && (await sameTree()) && !(await slotProblem(releaseSlotDir(root, base)))) {
      await exitCustomModeToSlot({ installRoot: root, commit: base, stageHost });
      this.options.log("app-source.slots-plain", { release: base.slice(0, 12), how: "slot" });
      return { restart: true, mode: "slot" };
    }
    await updateReleaseSlots(root, (current) =>
      current ? { ...current, mode: "slot", active: to, activePath: APP_CHECKOUT_PATH, baseRelease: null, baseReleasePath: null, customFallbackFrom: null } : current,
      stageHost,
    );
    this.options.log("app-source.slots-plain", { release: to.slice(0, 12), how: "app" });
    return { restart: false, mode: "slot" };
  }
}