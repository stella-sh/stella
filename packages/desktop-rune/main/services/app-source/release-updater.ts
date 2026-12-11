import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { appSourceNamespaceOf, type AppReleasePublicKey } from "@stella/contracts/app-release";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { isPrebuiltReleaseDir, PREBUILT_RELEASE_MARKER, readPrebuiltRelease } from "@stella/node-shared/shared/prebuilt-release";
import { readerOfDir } from "@stella/node-shared/storage-formats/probation";
import { applyStepBack, describeStepBack, planStepBack } from "@stella/node-shared/storage-formats/step-back";
import type { RendererApplyOutcome } from "../../source/renderer-protocol.js";
import { classifyInstallCustomization, recordCustomizationApplied, recordCustomizationCleared } from "./customization-classifier.js";
import {
  discoverPrebuiltRelease,
  fetchAndStagePrebuiltRelease,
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
import { readRefFromFiles } from "./source-hygiene.js";
import { syncLocalSourceToRelease, type SourceSyncResult } from "./source-syncer.js";
import { classifyChangeSet, LOCALE_CATALOG_PREFIX, type ChangeSetClassification } from "./update-plan.js";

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

export type PlainApplyResult = { mode: "ui-swap" | "restart"; to: string; from: string | null; files: number; reason?: string };

type RelaunchHoldLike = { commit(): Promise<unknown>; release(): Promise<unknown> } | null;

export type ReleaseUpdaterOptions = {
  layout: InstallLayout;
  /** The upstream branch this install follows. */
  branch: () => string;
  keys: () => readonly AppReleasePublicKey[];
  baseUrl: string;
  /** A local test harness's bundle server (test overrides only). */
  allowLocal: boolean;
  log: (event: string, data: Record<string, unknown>) => void;
  stellaDataDir?: string;
  /** Swaps the open window to a release slot's interface (renderer-source.ts applyRelease). */
  applyRelease: (slotDir: string) => Promise<RendererApplyOutcome> | undefined;
  /** Swaps changed interface files of the running checkout (the bridge for launchers from before #105). */
  applyRendererChanges: (paths: string[]) => Promise<RendererApplyOutcome> | undefined;
  reloadCatalogs: (fromAppDir?: string) => void;
  beforeRelaunch?: () => Promise<RelaunchHoldLike>;
  relaunch: () => void;
  holdStateForRelaunch: () => void;
  onChange: () => void;
  /** After the checkout was brought to a release (the launcher signs its HEAD, so actions on it pass assertHeadSigned). */
  afterSourceSync?: (sourceAppDir: string) => Promise<void> | void;
};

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
  private preparing: Promise<StagedPrebuiltRelease | null> | null = null;
  private lastError: string | null = null;
  private current: string | null;
  private currentDir: string;
  private syncing: Promise<SourceSyncResult | null> = Promise.resolve(null);
  private namespaceFound: string | null | undefined;
  private readonly life = new AbortController();

  constructor(private readonly options: ReleaseUpdaterOptions) {
    this.current = options.layout.runningCommit;
    this.currentDir = options.layout.runningAppDir;
  }

  get installRoot() {
    return this.options.layout.installRoot;
  }

  /** Runs from a release slot: the checkout is not what runs, and anything that moves it restarts into it. */
  get runsFromSlot() {
    return this.options.layout.slot;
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
  }

  /** Whether the install has none of its own changes: only then do its updates take this path. */
  async plain(): Promise<boolean> {
    const root = this.installRoot;
    if (!root) return false;
    const found = await classifyInstallCustomization({ installRoot: root, sourceAppDir: this.options.layout.sourceAppDir, upstreamBranch: this.options.branch() });
    return !found.customized;
  }

  /** What the UI shows: the release on offer, or null. */
  offered(): PlainOffer | null {
    const offer = this.offer;
    if (!offer) return null;
    return { commit: offer.commit, generation: offer.generation, staged: this.staged?.commit === offer.commit, preparing: this.preparing !== null, error: this.lastError };
  }

  private async namespace(): Promise<string | null> {
    if (this.namespaceFound !== undefined) return this.namespaceFound;
    const configured = process.env.STELLA_APP_RELEASE_NAMESPACE?.trim();
    if (configured) return (this.namespaceFound = configured);
    // Read from the checkout's config file without taking any git lock (a broken repository still has its config).
    const config = path.join(this.options.layout.sourceAppDir, ".git", "config");
    const url = (await gitRaw(this.installRoot ?? this.options.layout.sourceAppDir, ["config", "--file", config, "--get", "remote.stella-upstream.url"], { timeoutMs: 5_000 }).catch(() => null))?.stdout.trim();
    const found = url ? appSourceNamespaceOf(url) : null;
    this.namespaceFound = found;
    return found;
  }

  private stateFile() {
    return releaseStateFile(path.join(this.options.layout.sourceAppDir, ".git"));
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
    void this.prune();
  }

  /**
   * A switch to a release is two steps (apply: slots.json names it, then the install's ratchet is raised to its
   * generation). When Stella stopped between them, or the ratchet's lock stayed busy, the release now starting from
   * slots.json never raised it: its start does, so this install never goes back below a release it runs. Only the
   * release slots.json names and this Stella runs, re-verified against its signed statement; never throws.
   */
  private async settleFloor(commit: string) {
    const root = this.installRoot;
    if (!root) return;
    try {
      const slots = await readReleaseSlots(root);
      if (slots.kind !== "ok" || slots.state.active !== commit || slots.state.activePath !== releaseSlotPath(commit)) return;
      const mark = await readSlotMark(this.options.layout.runningAppDir);
      if (!mark || mark.commit !== commit) return;
      const options = await this.fetchOptions(commit);
      if (!options) return;
      const state = await readReleaseState(options.releaseStateFile);
      const floor = state.kind === "ok" ? Math.max(0, ...state.lines.filter((line) => line.namespace === options.namespace && line.branch === options.branch).map((line) => line.floor)) : 0;
      if (state.kind === "broken" || floor >= mark.generation) return;
      const staged = await fetchAndStagePrebuiltRelease({ ...options, stageEngine: false, expectedGeneration: mark.generation });
      if (staged.commit !== commit || !staged.reused) return;
      const { engagedNow } = await staged.raiseFloor();
      this.options.log("app-source.floor-settled", { commit: commit.slice(0, 12), generation: staged.signed.generation, from: floor, engagedNow });
    } catch (error) {
      this.options.log("app-source.floor-settle-failed", { commit: commit.slice(0, 12), why: error instanceof PrebuiltReleaseError ? error.why : "unexpected", message: errorText(error) });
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
        // The release's history pack, so a checkout without the commit gets it from the CDN, not a git fetch.
        const options = await this.fetchOptions(commit);
        const staged = options ? await fetchAndStagePrebuiltRelease({ ...options, stageEngine: false }).catch(() => null) : null;
        historyJsonUrl = staged?.historyJsonUrl ?? null;
        historySha256 = staged?.historySha256 ?? null;
      }
      const result = await syncLocalSourceToRelease({
        installRoot: root,
        sourceAppDir: this.options.layout.sourceAppDir,
        targetCommit: commit,
        releaseSlotDir: slotDir,
        historyJsonUrl,
        historySha256,
        upstreamBranch: this.options.branch(),
        installDepsInBackground: true,
        allowLocalBaseUrl: this.options.allowLocal,
        signal: this.life.signal,
        log: (event, data) => this.options.log(event, data ?? {}),
      });
      this.options.log("app-source.source-sync", { to: commit.slice(0, 12), status: result.status, reason: result.reason ?? null, deps: result.deps });
      if (result.status === "synced" || result.status === "already") {
        await Promise.resolve(this.options.afterSourceSync?.(this.options.layout.sourceAppDir)).catch((error: unknown) =>
          this.options.log("app-source.source-sync-sign-failed", { message: errorText(error) }),
        );
      }
      return result;
    });
  }

  /** Waits for the background sync (a draft about to be applied needs the checkout on the running release). */
  async syncedSource(): Promise<SourceSyncResult | null> {
    return this.syncing.catch(() => null);
  }

  async prune() {
    const root = this.installRoot;
    if (!root) return;
    const result = await pruneUnusedReleaseSlots({ installRoot: root, runningAppDir: this.options.layout.runningAppDir, keep: this.current ? [this.current] : [] }).catch(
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

  /** Downloads, verifies and unpacks the offered release into its slot (once; reused when already there). */
  prepare(): Promise<StagedPrebuiltRelease | null> {
    const offer = this.offer;
    if (!offer) return Promise.resolve(null);
    if (this.staged?.commit === offer.commit) return Promise.resolve(this.staged);
    if (this.preparing) return this.preparing;
    const startedAt = Date.now();
    const run = (async () => {
      const options = await this.fetchOptions(offer.commit);
      if (!options) return null;
      try {
        const staged = await fetchAndStagePrebuiltRelease({ ...options, expectedGeneration: offer.generation });
        this.staged = staged;
        this.lastError = null;
        this.options.log("app-source.plain-prepared", { commit: staged.commit.slice(0, 12), reused: staged.reused, ms: Date.now() - startedAt, how: "bundle" });
        return staged;
      } catch (error) {
        this.lastError = errorText(error);
        this.options.log("app-source.plain-prepare-failed", { commit: offer.commit.slice(0, 12), why: error instanceof PrebuiltReleaseError ? error.why : "unexpected", message: this.lastError });
        return null;
      }
    })().finally(() => {
      this.preparing = null;
      this.options.onChange();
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

  /** A move to a version that reads older storage formats steps the data back first, or is refused (G1). */
  private async stepDataBackTo(slotDir: string, to: string) {
    const dataDir = this.options.stellaDataDir;
    if (!dataDir) return;
    const { reader, source } = await readerOfDir(slotDir);
    const plan = await planStepBack(dataDir, reader);
    if (plan.refused.length > 0) {
      this.options.log("app-source.data-step-back-refused", { to: to.slice(0, 12), source, unreadable: plan.refused.slice(0, 8) });
      throw new PlainUpdateRefused("data-newer", "Your chats are stored in a newer format than that version of Stella reads, so it wasn't applied.");
    }
    if (plan.stores.length === 0 && plan.memory === "none") return;
    const done = await applyStepBack(dataDir, plan);
    this.options.log("app-source.data-stepped-back", { to: to.slice(0, 12), source, steps: describeStepBack(plan), ...done });
  }

  /**
   * Whether the staged release would restart Stella (true) or swap into the open window (false); null with nothing
   * staged. What an automatic update waits for depends on it: a restart waits for a moment that may move the window.
   */
  async restartsFor(): Promise<boolean | null> {
    const staged = this.staged;
    if (!staged || staged.commit !== this.offer?.commit) return null;
    const from = await this.runningCommit();
    const { paths } = await this.changedPaths(from, staged.commit, this.currentDir, staged.slotDir);
    const cls = await classifyChangeSet(this.options.layout.sourceAppDir, from ?? staged.commit, staged.commit, paths, undefined, {
      canonical: Boolean(from),
      trees: { from: this.currentDir, to: staged.slotDir },
    });
    return cls.mode !== "ui-swap";
  }

  /**
   * Puts the staged release in: an interface-only change swaps into the open window (the supervisor starts the new
   * slot next time), anything else restarts once into it (exit 75). `auto` never takes a version the supervisor fled.
   */
  async apply(options: { auto: boolean; classify?: (cls: ChangeSetClassification, paths: string[]) => void }): Promise<PlainApplyResult> {
    const root = this.installRoot;
    if (!root) throw new PlainUpdateRefused("nothing", "No update is available.");
    if (!(await this.plain())) throw new PlainUpdateRefused("customized", "This install carries its own changes.");
    const staged = (await this.prepare()) ?? null;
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
    const slotsMode = supervisorStartsSlots() && (this.runsFromSlot || (await this.slotsMode()) === "slot");
    const fromDir = this.currentDir;
    const { paths, via } = await this.changedPaths(from, to, fromDir, staged.slotDir);
    const cls = await classifyChangeSet(this.options.layout.sourceAppDir, from ?? to, to, paths, undefined, {
      canonical: Boolean(from),
      trees: { from: fromDir, to: staged.slotDir },
    });
    options.classify?.(cls, paths);
    const swap = cls.mode === "ui-swap" && (this.runsFromSlot || !slotsMode);
    this.options.log("app-source.plain-apply", { from: from?.slice(0, 12) ?? null, to: to.slice(0, 12), files: paths.length, via, mode: cls.mode, reason: cls.mode === "restart" ? cls.reason : null, slots: slotsMode });
    if (!swap) await this.stepDataBackTo(staged.slotDir, to);

    if (slotsMode) {
      await activateReleaseSlot({ installRoot: root, commit: to });
      // slots.json names the release now, so a busy or unwritable ratchet doesn't undo the switch: the release's
      // start raises it (settleFloor). One already past this release (taken elsewhere meanwhile) still refuses.
      await staged.raiseFloor().catch((error: unknown) => {
        if (error instanceof ReleaseFloorError) throw error;
        this.options.log("app-source.floor-raise-deferred", { to: to.slice(0, 12), message: errorText(error) });
      });
      if (swap) {
        const outcome = (await this.options.applyRelease(staged.slotDir)) ?? { mode: "reload" as const, reason: "The interface host is not running." };
        if (outcome.mode === "failed") {
          // The window took its interface back; the release is still whole, only this window couldn't take it in
          // place. It starts on the next launch (a release that can't start goes back on its own: probation).
          this.options.log("app-source.plain-swap-refused", { to: to.slice(0, 12), error: outcome.error });
          await this.stepDataBackTo(staged.slotDir, to);
          await this.restartInto(to, paths.length, startedAt);
          return { mode: "restart", to, from, files: paths.length, reason: "the window couldn't take this release in place" };
        }
        if (outcome.mode !== "reload") {
          this.swappedTo(staged, paths);
          this.options.log("app-source.applied", { files: paths.length, mode: "ui-swap", renderer: outcome.mode, how: "slot", ms: Date.now() - startedAt });
          return { mode: "ui-swap", to, from, files: paths.length };
        }
        this.options.log("app-source.plain-swap-reload", { to: to.slice(0, 12), reason: outcome.reason ?? null });
      }
      await this.restartInto(to, paths.length, startedAt);
      return { mode: "restart", to, from, files: paths.length, ...(swap ? { reason: "the window can't take this release in place" } : {}) };
    }

    // A launcher from before #105 starts <installRoot>/app: the release's files go there (no install, no build).
    const mirrored = await mirrorPrebuiltSlotToAppCheckout({
      installRoot: root,
      slotDir: staged.slotDir,
      sourceAppDir: this.options.layout.sourceAppDir,
      commit: to,
      upstreamBranch: this.options.branch(),
      historyJsonUrl: staged.historyJsonUrl,
      historySha256: staged.historySha256,
      allowLocalBaseUrl: this.options.allowLocal,
      signal: this.life.signal,
      log: (event, data) => this.options.log(event, data ?? {}),
    });
    if (mirrored.status !== "mirrored") throw new PlainUpdateRefused("mirror", mirrored.reason ?? "The release couldn't be put in place.");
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

  private async restartInto(to: string, files: number, startedAt: number) {
    const holding = (await this.options.beforeRelaunch?.().catch(() => null)) ?? null;
    await holding?.commit().catch((error: unknown) => this.options.log("app-source.hold-commit-failed", { message: errorText(error) }));
    this.options.log("app-source.applied", { files, mode: "restart", how: "slot", to: to.slice(0, 12), ms: Date.now() - startedAt });
    this.options.holdStateForRelaunch();
    // Comes back as the window is now (ipc.js relaunchKeepingWindow): an automatic restart never takes the focus.
    this.options.relaunch();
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
  async noteCheckoutMoved(to: string, how: "draft" | "fork" | "undo" | "update"): Promise<{ restart: boolean; mode: "slot" | "custom" | null }> {
    const root = this.installRoot;
    if (!root) return { restart: false, mode: null };
    const source = this.options.layout.sourceAppDir;
    const read = await readReleaseSlots(root);
    const slots = read.kind === "ok" ? read.state : null;
    const customization = await classifyInstallCustomization({ installRoot: root, sourceAppDir: source, upstreamBranch: this.options.branch() });
    if (customization.customized) {
      const base = slots?.mode === "custom" ? slots.baseRelease : (slots?.active ?? customization.baseRelease);
      await recordCustomizationApplied({ installRoot: root, customHead: to, baseRelease: base, reason: how === "fork" ? "fork" : "draft" });
      const state = await enterCustomMode({ installRoot: root, customHead: to, baseRelease: base });
      this.options.log("app-source.slots-custom", { head: to.slice(0, 12), base: base?.slice(0, 12) ?? null, basePath: state.baseReleasePath });
      return { restart: this.runsFromSlot, mode: "custom" };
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
      await exitCustomModeToSlot({ installRoot: root, commit: base });
      this.options.log("app-source.slots-plain", { release: base.slice(0, 12), how: "slot" });
      return { restart: true, mode: "slot" };
    }
    await updateReleaseSlots(root, (current) =>
      current ? { ...current, mode: "slot", active: to, activePath: APP_CHECKOUT_PATH, baseRelease: null, baseReleasePath: null, customFallbackFrom: null } : current,
    );
    this.options.log("app-source.slots-plain", { release: to.slice(0, 12), how: "app" });
    return { restart: false, mode: "slot" };
  }
}