import { touchesRuntimeSource } from "@stella/node-shared/shared/runtime-source-stamp.js";
import type { ChangeProof } from "./change-proof.js";
import { randomBytes } from "node:crypto";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import { removeScratchDir, removeTree } from "@stella/node-shared/app-source/dir-links.js";
import { git, gitRaw } from "@stella/node-shared/app-source/git.js";
import {
  buildOnScratch,
  writeTree,
  checkMergedUpdate,
  warmDependencies,
  type GateResult,
  engineRunsNextBoot,
  type KeepBootBundles,
  type WarmUnits,
} from "./update-gate.js";
import { classifyChangeSet, classifyUpdate, installs, LAUNCHER_MANIFEST, type UpdatePlan } from "./update-plan.js";
import { mergeInBackground, type ModelResolve } from "./update-merge.js";
import { preparingProgress, type AppSourcePreparing } from "@stella/contracts/desktop/app-source";
import { launchEnv } from "../../../host/services/ui-env.ts";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";
import { engineNative, hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import { endChildScope, newChildScope, noteChild, runInChildScope, unscoped, type ChildScope } from "@stella/node-shared/app-source/child-scope.js";
import type { AppReleasePublicKey } from "@stella/contracts/app-release";
import {
  classifyPrepareError,
  DEFAULT_PREPARE_POLICY,
  PrepareLedger,
  PrepareStepError,
  type PrepareHow,
  type PreparePolicy,
  type PrepareStep,
} from "./prepare-ledger.js";
import { DEFAULT_APP_BUNDLES_URL, prepareFromBundle, type VerifiedRelease } from "./prepare-bundle.js";
import { deriveReleaseTree, privateTreeSource, type VerifiedMerge } from "./fork-release.js";
import { releaseFetch } from "./release-fetch.js";

export type ResolveLevel = "none" | "rerere" | "model";

const LEVELS: ResolveLevel[] = ["none", "rerere", "model"];
const rank = (level: ResolveLevel | undefined) => LEVELS.indexOf(level ?? "none");

/** Versions from Stella's own release line. Account results use the separate proof gate below. */
const UPSTREAM_REF_PREFIX = "refs/remotes/stella-upstream/";

export type PrepareJob = {
  head: string;
  tip: string;
  ref: string;
  subject: string;
  trustIdenticalTree: boolean;
  verifyChange?: (tree: string, signal: AbortSignal) => Promise<ChangeProof | null>;
  verifyParents?: () => Promise<VerifiedMerge | null>;
  stageEngine?: (launcher: string, signal: AbortSignal) => Promise<void>;
  identityEnv: () => Promise<NodeJS.ProcessEnv | undefined>;
  resolve?: ResolveLevel;
  /**
   * The line of updates this job prepares from `head` ("version", `draft:<name>`, "fork"). Backoff and give-up are kept
   * per head, lane and tip (a newer tip on the lane starts fresh), failed time also per head per day (prepare-ledger.ts).
   */
  lane: string;
  /**
   * Set only for a clean install moving to its upstream's signed tip: HEAD is published upstream history (no personal
   * commits), the move is a fast-forward to exactly the tip the release gate verified, and this is that verdict. Such a
   * job may be prepared from the release's signed app bundle instead of locally (prepare-bundle.ts).
   */
  clean?: VerifiedRelease;
};

export type PreparedUpdate = {
  head: string;
  tip: string;
  plan: Exclude<UpdatePlan, { kind: "none" }>;
  to: string | null;
  gate: GateResult | null;
  bundles: boolean;
  /** The check started this version's runtime (checkRuntimeStarts) and it came up. */
  runtimeChecked?: boolean;
  bootBundles?: string;
  verifiedChange?: ChangeProof;
  verifiedMerge?: VerifiedMerge;
  stagedTree?: { skipped: number };
  dir: string;
  job: string;
  tree: string | null;
  at: number;
  ms: number;
  resolve?: ResolveLevel;
  resolvedBy?: "rerere" | "model";
  unresolved?: string[];
  /** How it was prepared: local git/bun/build work, or from the release's signed app bundle. */
  how?: PrepareHow;
};

type Log = (event: string, data: Record<string, unknown>) => void;

const RECORD = "record.json";
/** After a run is cut short (budget), how long its work may take to notice before the preparer moves on without it. */
const CUT_GRACE_MS = 10_000;
const HEARTBEAT_MS = 30_000;


const warmedEngineVersions = new Set<string>();
const RELEASE_VERSION_RE = /^[0-9a-f]{12,64}$/i;
const TRUSTED_RELEASE_ORIGINS = new Set(["https://dl.stella.sh", "https://releases.stella.sh"]);

function isTrustedReleaseUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && TRUSTED_RELEASE_ORIGINS.has(u.origin);
  } catch {
    return false;
  }
}

async function runBoundedChild(
  cmd: string[],
  signal: AbortSignal,
  lowPriority = false,
): Promise<number> {
  if (signal.aborted) return -1;
  const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", windowsHide: true });
  noteChild(proc.pid, proc.exited);
  if (lowPriority) {
    try {
      const osMod = await import("node:os");
      osMod.setPriority(proc.pid, 10);
    } catch {}
  }
  const stop = () => { try { proc.kill(); } catch {} };
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await proc.exited;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function enginePrewarmTarget(): {
  key: string;
  member: string;
  supports: (engineMain: string) => boolean;
  binarySupports: (bin: string) => Promise<boolean>;
  warms: () => boolean;
} | null {
  if (process.platform === "win32") {
    return {
      key: process.arch === "arm64" ? "win-arm64" : "win-x64",
      member: "stella-engine.exe",
      supports: (engineMain) => engineMain.includes("--warm-gpu-cache"),
      binarySupports: async () => true,
      warms: () => true,
    };
  }
  if (process.platform === "linux") {
    return {
      key: process.arch === "arm64" ? "linux-arm64" : "linux-x64",
      member: "stella-engine",
      // The feature list is a plain literal or `concat!("…", hermes_features!())` (since 74513ac41).
      supports: (engineMain) => /const ENGINE_FEATURES: &str = (?:concat!\(\s*)?"[^"]*\bwarm-gpu-cache\b/.test(engineMain),
      binarySupports: (bin) => fileContains(bin, Buffer.from("--warm-gpu-cache")),
      // NVIDIA's shader cache is per executable; Mesa's is not, so there the warm run gains nothing.
      warms: () => existsSync("/proc/driver/nvidia/version"),
    };
  }
  return null;
}

async function fileContains(file: string, needle: Buffer): Promise<boolean> {
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) return false;
  try {
    const chunk = Buffer.alloc(4 << 20);
    let carry = Buffer.alloc(0);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) return false;
      const seen = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      if (seen.includes(needle)) return true;
      carry = seen.subarray(Math.max(0, seen.length - needle.length + 1));
    }
  } finally {
    await handle.close();
  }
}

async function extractZip(archive: string, dir: string, member: string, signal: AbortSignal): Promise<boolean> {
  // Windows' own tar.exe (bsdtar, which reads zips), as the launcher runs it: the first tar.exe on PATH
  // can be Git's GNU tar, which can't.
  if (process.platform === "win32") {
    const tar = path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "tar.exe");
    return (await runBoundedChild([tar, "-xf", archive, "-C", dir, member], signal)) === 0;
  }
  for (const cmd of [
    ["unzip", "-q", "-o", archive, member, "-d", dir],
    ["bsdtar", "-xf", archive, "-C", dir, member],
    ["python3", "-I", "-m", "zipfile", "-e", archive, dir],
  ]) {
    if (signal.aborted) return false;
    const code = await runBoundedChild(cmd, signal).catch(() => -1);
    if (code === 0) return true;
  }
  return false;
}

/** The launcher's record beside an installed engine (launchers' installEngineAsset). */
const ENGINE_MARK = ".sha256";

/** Download and unpack leftovers of a stage whose process ended mid-way (`.<name>-<version>.<pid>-<hex8>.download|partial`). */
async function sweepStagingLeftovers(runtimes: string): Promise<void> {
  const names = await fs.readdir(runtimes).catch(() => [] as string[]);
  for (const name of names) {
    const match = /^\.(?:stella-engine|bun)-.+\.(\d+)-[0-9a-f]{8}\.(?:download|partial)$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === "EPERM";
    }
    if (!alive) await fs.rm(path.join(runtimes, name), { recursive: true, force: true }).catch(() => {});
  }
}

/** Whether the engine at `bin` is the one `pinnedSha` pins, by the launcher's own test: its record names that archive and the binary's hash. */
async function engineRecorded(bin: string, mark: string, pinnedSha: string): Promise<boolean> {
  const [had, exists] = await Promise.all([
    fs.readFile(mark, "utf8").catch(() => null),
    fs.access(bin).then(() => true, () => false),
  ]);
  if (!exists || had === null) return false;
  const [archive = "", binary = ""] = had.split("\n").map((line) => line.trim().toLowerCase());
  return archive === pinnedSha.toLowerCase() && binary !== "" && (await fileSha256(bin).catch(() => "")) === binary;
}

async function prewarmStagedEngine(
  cwd: string,
  commit: string,
  ref: string,
  log: Log,
  parentSignal: AbortSignal,
): Promise<void> {
  const target = enginePrewarmTarget();
  if (!target || parentSignal.aborted) return;
  if (!ref.startsWith(UPSTREAM_REF_PREFIX)) return;
  const launcherRoot = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!launcherRoot) return;
  const started = Date.now();
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(45_000)]);
  try {
    const [manifestText, engineMain] = await Promise.all([
      git(cwd, ["show", `${commit}:packages/desktop/launcher.json`], { signal }),
      git(cwd, ["show", `${commit}:packages/desktop-rune/engine/src/main.rs`], { signal }).catch(() => ""),
    ]);
    if (!target.supports(engineMain)) return;
    const manifest = JSON.parse(manifestText) as {
      stellaEngine?: {
        version?: string;
        assets?: Record<string, { url?: string; sha256?: string; member?: string }>;
      };
    };
    const eng = manifest.stellaEngine;
    const version = eng?.version?.trim() ?? "";
    if (!RELEASE_VERSION_RE.test(version) || warmedEngineVersions.has(version)) return;
    const asset = eng?.assets?.[target.key];
    const member = asset?.member?.trim() || target.member;
    if (!asset?.url || !asset?.sha256 || !isTrustedReleaseUrl(asset.url) || member !== target.member) return;

    const runtimes = path.join(launcherRoot, "runtimes");
    await sweepStagingLeftovers(runtimes);
    const targetDir = path.join(runtimes, `stella-engine-${version}`);
    const targetBin = path.join(targetDir, target.member);
    const mark = path.join(targetDir, ENGINE_MARK);
    let downloaded = false;

    // Staged only counts with the launcher's record beside it: without one (staged by an older Stella) the launcher
    // throws the engine away and downloads it again at the restart, so it is staged again here, recorded.
    if (!(await engineRecorded(targetBin, mark, asset.sha256))) {
      await fs.mkdir(runtimes, { recursive: true });
      const unique = `${process.pid}-${randomBytes(4).toString("hex")}`;
      const dlFile = path.join(runtimes, `.stella-engine-${version}.${unique}.download`);
      const stageDir = path.join(runtimes, `.stella-engine-${version}.${unique}.partial`);
      try {
        const res = await releaseFetch(asset.url, { signal });
        if (!res.ok) return;
        const buf = Buffer.from(await res.arrayBuffer());
        const hash = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
        if (hash.toLowerCase() !== asset.sha256.toLowerCase()) {
          log("app-source.engine-prewarm-skip", { version, reason: "sha256-mismatch" });
          return;
        }
        await fs.writeFile(dlFile, buf);
        await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(stageDir, { recursive: true });
        if (!(await extractZip(dlFile, stageDir, member, signal)) || signal.aborted) return;
        const extracted = path.join(stageDir, member);
        const st = await fs.lstat(extracted).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) return;
        await fs.mkdir(targetDir, { recursive: true });
        if (process.platform !== "win32") await fs.chmod(extracted, 0o755);
        // The launcher's record of where the engine came from (`<pinned archive sha256>\n<binary sha256>\n`, as its
        // installEngineAsset writes it). Once the release ratchet is engaged it starts only a recorded engine.
        const record = `${mark}.${unique}.tmp`;
        await fs.writeFile(record, `${asset.sha256.toLowerCase()}\n${await fileSha256(extracted)}\n`);
        try {
          await fs.rename(extracted, targetBin);
          await fs.rename(record, mark);
          downloaded = true;
        } catch {
          // Do not execute an unverified pre-existing file if rename failed.
          await fs.rm(record, { force: true }).catch(() => {});
          return;
        }
      } finally {
        await fs.rm(dlFile, { force: true }).catch(() => {});
        await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (signal.aborted || !target.warms() || !(await target.binarySupports(targetBin))) {
      if (downloaded) log("app-source.engine-staged", { version, ms: Date.now() - started });
      return;
    }
    const exitCode = await runBoundedChild([targetBin, "--warm-gpu-cache"], signal, true);
    if (exitCode === 0) warmedEngineVersions.add(version);
    log("app-source.engine-prewarmed", {
      version,
      downloaded,
      warmed: exitCode === 0,
      ms: Date.now() - started,
    });
  } catch (error) {
    if (!signal.aborted) {
      log("app-source.engine-prewarm-failed", {
        error: error instanceof Error ? error.message : String(error),
        ms: Date.now() - started,
      });
    }
  }
}

function bunAssetKey(): string | null {
  const arch = process.arch;
  if (process.platform === "darwin") return arch === "arm64" ? "darwin-arm64" : arch === "x64" ? "darwin-x64" : null;
  if (process.platform !== "linux" && process.platform !== "win32") return null;
  const os = process.platform === "win32" ? "win" : "linux";
  if (arch === "arm64") return `${os}-arm64`;
  if (arch !== "x64") return null;
  // Bun's default x64 build needs AVX2; the launchers take the baseline build without it.
  const avx2 = cpuHasAvx2();
  return avx2 === null ? null : avx2 ? `${os}-x64` : `${os}-x64-baseline`;
}

function cpuHasAvx2(): boolean | null {
  try {
    if (process.platform === "linux") {
      const flags = /^flags\s*:(.*)$/m.exec(readFileSync("/proc/cpuinfo", "utf8"))?.[1];
      return flags === undefined ? null : flags.split(/\s+/).includes("avx2");
    }
    if (process.platform === "win32") {
      const platform = engineNative()?.platform;
      if (platform) return platform.isProcessorFeaturePresent(40 /* PF_AVX2_INSTRUCTIONS_AVAILABLE */);
      const kernel32 = dlopen("kernel32.dll", { IsProcessorFeaturePresent: { args: [FFIType.u32], returns: FFIType.i32 } });
      try {
        return kernel32.symbols.IsProcessorFeaturePresent(40 /* PF_AVX2_INSTRUCTIONS_AVAILABLE */) !== 0;
      } finally {
        kernel32.close();
      }
    }
  } catch {}
  return null;
}

const fileSha256 = async (file: string): Promise<string> => {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
};

const BUN_ORIGINS = ["https://dl.stella.sh/", "https://releases.stella.sh/", "https://github.com/oven-sh/bun/releases/download/"];

export async function nextVersionBun(
  cwd: string,
  commit: string,
  ref: string | null,
  log: Log,
  parentSignal?: AbortSignal,
): Promise<string | null> {
  const started = Date.now();
  const skip = (reason: string, version?: string) => {
    log("app-source.bun-stage-skip", { ...(version ? { version } : {}), reason });
    return null;
  };
  let pin: { version?: string; assets?: Record<string, { url?: string; sha256?: string; member?: string; memberSha256?: string }> } | undefined;
  try {
    pin = (JSON.parse(await git(cwd, ["show", `${commit}:packages/desktop/launcher.json`], { signal: parentSignal })) as { bun?: typeof pin }).bun;
  } catch {
    return skip("no launcher.json pin");
  }
  const version = pin?.version?.trim() ?? "";
  if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) return skip("no bun version pinned");
  if (!hostRunsInEngine() && version === Bun.version) return process.execPath;
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!root) return skip("not under a launcher", version);
  const exe = process.platform === "win32" ? "bun.exe" : "bun";
  const dir = path.join(root, "runtimes", `bun-${version}`);
  const bin = path.join(dir, exe);
  const key = bunAssetKey();
  const asset = key ? pin?.assets?.[key] : undefined;
  const memberSha256 = /^[0-9a-f]{64}$/i.test(asset?.memberSha256 ?? "") ? asset!.memberSha256!.toLowerCase() : null;
  if (existsSync(bin)) {
    return memberSha256 && (await fileSha256(bin)) === memberSha256 ? bin : skip("the cached bun isn't the pinned build", version);
  }
  if (!ref?.startsWith(UPSTREAM_REF_PREFIX)) return skip(ref ? "not an upstream version" : "not fetched while applying", version);
  if (!asset?.url || !/^[0-9a-f]{64}$/i.test(asset.sha256 ?? "") || !BUN_ORIGINS.some((origin) => asset.url!.startsWith(origin))) {
    return skip(`no trusted bun archive for ${key ?? "this computer"}`, version);
  }
  const member = asset.member?.trim() || exe;
  const timeout = AbortSignal.timeout(5 * 60_000);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
  const runtimes = path.dirname(dir);
  const unique = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const download = path.join(runtimes, `.bun-${version}.${unique}.download`);
  const staging = path.join(runtimes, `.bun-${version}.${unique}.partial`);
  try {
    await fs.mkdir(runtimes, { recursive: true });
    const res = await releaseFetch(asset.url, { signal });
    if (!res.ok) return skip(`download answered ${res.status}`, version);
    const buf = Buffer.from(await res.arrayBuffer());
    if (new Bun.CryptoHasher("sha256").update(buf).digest("hex") !== asset.sha256!.toLowerCase()) return skip("sha256 mismatch", version);
    await fs.writeFile(download, buf);
    await fs.rm(staging, { recursive: true, force: true });
    await fs.mkdir(staging, { recursive: true });
    if (!(await extractZip(download, staging, member, signal)) || signal.aborted) return skip("could not unpack the archive", version);
    const extracted = path.join(staging, member);
    const st = await fs.lstat(extracted).catch(() => null);
    if (!st?.isFile() || st.isSymbolicLink()) return skip(`the archive has no ${member}`, version);
    if (memberSha256 && (await fileSha256(extracted)) !== memberSha256) return skip(`the archive's ${member} isn't the pinned build`, version);
    if (process.platform !== "win32") await fs.chmod(extracted, 0o755);
    const probe = Bun.spawn([extracted, "--version"], { stdout: "pipe", stderr: "ignore", windowsHide: true });
    noteChild(probe.pid, probe.exited);
    const said = (await new Response(probe.stdout).text()).trim();
    if ((await probe.exited) !== 0 || said !== version) return skip(`the archive's bun says ${said || "nothing"}`, version);
    await fs.mkdir(dir, { recursive: true });
    if (existsSync(bin)) {
      return memberSha256 && (await fileSha256(bin)) === memberSha256 ? bin : skip("the cached bun isn't the pinned build", version);
    }
    await fs.rename(extracted, bin);
    log("app-source.bun-staged", { version, key, ms: Date.now() - started });
    return bin;
  } catch (error) {
    return parentSignal?.aborted ? null : skip(error instanceof Error ? error.message : String(error), version);
  } finally {
    await fs.rm(download, { force: true }).catch(() => {});
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
export const prepareKey = (head: string, tip: string) => `${head}:${tip}`;

const dirName = (head: string, tip: string) => `${head.slice(0, 20)}-${tip.slice(0, 20)}`;

type Step = "merge" | "check" | "download";

const STEPS: Record<Step, { weight: number; expectMs: number; shows: AppSourcePreparing["step"] }> = {
  merge: { weight: 3, expectMs: 90_000, shows: "prepare" },
  check: { weight: 2, expectMs: 45_000, shows: "prepare" },
  download: { weight: 3, expectMs: 90_000, shows: "download" },
};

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

const PROCESS_TAG = `${process.pid.toString(36)}-${Math.round(performance.timeOrigin).toString(36)}`;
const JOB_TAG = /^([0-9a-z]+)-([0-9a-z]+)-[0-9a-f]{8}$/;

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const abandonedTag = (tag: string) => {
  const owner = JOB_TAG.exec(tag);
  if (!owner) return false;
  const pid = Number.parseInt(owner[1]!, 36);
  if (pid === process.pid) return `${owner[1]}-${owner[2]}` !== PROCESS_TAG;
  return !processAlive(pid);
};

const tagOf = (name: string) => name.split("-").slice(-3).join("-");

const readRecord = async (dir: string): Promise<PreparedUpdate | null> => {
  try {
    const record = JSON.parse(await fs.readFile(path.join(dir, RECORD), "utf8")) as Partial<PreparedUpdate>;
    if (record.dir !== dir || !record.plan || typeof record.job !== "string" || record.tree === undefined) return null;
    if (typeof record.at !== "number" || path.basename(dir) !== `${dirName(record.head ?? "", record.tip ?? "")}-${record.job}`) {
      return null;
    }
    return record as PreparedUpdate;
  } catch {
    return null;
  }
};

export class UpdatePreparer {
  private readonly cwd: string;
  private readonly root: string;
  private readonly work: string;
  private readonly legacyScratch: string | null;
  private readonly log: Log;
  private readonly onPrepared: () => void;
  private readonly onProgress: () => void;
  private progress: { key: string; preparing: AppSourcePreparing } | null = null;
  private readonly model: () => ModelResolve | null;
  private records = new Map<string, PreparedUpdate>();
  private loading: Promise<void> | null = null;
  private wanted: PrepareJob[] = [];
  private running: {
    key: string;
    abort: AbortController;
    level: ResolveLevel;
    head: string;
    lane: string;
    startedAt: number;
    scope: ChildScope;
    /** Set when the run is being stopped for a reason that isn't its own (not wanted, paused, disposed). */
    stopping: boolean;
  } | null = null;
  private paused = 0;
  private disposed = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryAt = 0;
  private readonly ledger: PrepareLedger;
  private readonly releaseKeys: () => readonly AppReleasePublicKey[];
  private readonly bundleBase: string;
  private readonly heldLogged = new Map<string, string>();

  constructor(options: {
    cwd: string;
    root: string;
    work: string;
    legacyScratch?: string;
    log: Log;
    onPrepared: () => void;
    onProgress?: () => void;
    model?: () => ModelResolve | null;
    /** The persisted prepare ledger (default: beside `root`). */
    ledger?: string;
    policy?: PreparePolicy;
    releaseKeys?: () => readonly AppReleasePublicKey[];
    /** Where signed app bundles are served from (`<base>/<namespace>/<commit>/app-bundle.json`). */
    bundleBase?: string;
  }) {
    this.cwd = options.cwd;
    this.root = options.root;
    this.work = options.work;
    this.legacyScratch = options.legacyScratch ?? null;
    this.log = options.log;
    // Both call back into app-source (a refresh, which can wake the auto-taker and start an apply) from inside a job's
    // child scope: they run outside it, so nothing they set going belongs to the job or ends with it.
    this.onPrepared = unscoped(options.onPrepared);
    this.onProgress = unscoped(options.onProgress ?? (() => undefined));
    this.model = options.model ?? (() => null);
    this.ledger = new PrepareLedger(options.ledger ?? `${options.root}-ledger.json`, options.policy ?? DEFAULT_PREPARE_POLICY, options.log);
    this.releaseKeys = options.releaseKeys ?? (() => []);
    this.bundleBase = options.bundleBase ?? DEFAULT_APP_BUNDLES_URL;
  }

  /** Where this install's preparation from `head` last failed, for update telemetry (enums only). */
  lastFailure(head: string, lane = "version") {
    return this.ledger.telemetry(head, lane);
  }

  private settles(job: Pick<PrepareJob, "resolve">, record: PreparedUpdate | undefined) {
    if (!record?.plan) return false;
    if (record.plan.kind !== "conflict" || record.to) return true;
    return rank(record.resolve) >= rank(job.resolve);
  }

  private load() {
    this.loading ??= (async () => {
      const legacy = this.legacyScratch;
      if (legacy) {
        await Promise.all(
          [legacy, `${legacy}.index`, `${legacy}-deps`, `${legacy}-merge`].map((leftover) =>
            removeScratchDir(leftover).catch(() => undefined),
          ),
        );
      }
      const tags = await fs.readdir(this.work).catch(() => [] as string[]);
      const abandoned = tags.filter(abandonedTag);
      await Promise.all(abandoned.map((tag) => removeTree(path.join(this.work, tag)).catch(() => undefined)));
      if (legacy || abandoned.length > 0) await gitRaw(this.cwd, ["worktree", "prune"]).catch(() => undefined);
      const names = await fs.readdir(this.root).catch(() => [] as string[]);
      await Promise.all(
        names.map(async (name) => {
          const dir = path.join(this.root, name);
          const record = await readRecord(dir);
          if (!record) {
            const tag = tagOf(name);
            if (abandonedTag(tag) || (legacy && !JOB_TAG.test(tag))) {
              await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
            }
            return;
          }
          const key = prepareKey(record.head, record.tip);
          const known = this.records.get(key);
          if (known && known.at >= record.at) {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
            return;
          }
          this.records.set(key, record);
          if (known) await fs.rm(known.dir, { recursive: true, force: true }).catch(() => undefined);
        }),
      );
    })();
    return this.loading;
  }

  async isReady(head: string, tip: string, resolve: ResolveLevel | undefined, lane: string) {
    await this.load();
    return this.settles({ resolve }, this.records.get(prepareKey(head, tip))) || this.ledger.givenUp(head, lane, tip);
  }

  async peek(head: string, tip: string): Promise<PreparedUpdate | null> {
    await this.load();
    return this.records.get(prepareKey(head, tip)) ?? null;
  }

  async want(jobs: PrepareJob[]) {
    await this.load();
    if (this.disposed) return;
    const keys = new Set(jobs.map((job) => prepareKey(job.head, job.tip)));
    this.wanted = jobs;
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
    if (this.running && !keys.has(this.running.key)) this.stopRunning("update prepare no longer wanted");
    this.next();
  }

  /**
   * Stops the running job for a reason that isn't its own: every process it started is ended with its whole tree
   * before the signal reaches the rest (an abort alone ends only direct children, and a hung build's own children
   * would live on), and the run is recorded as stopped, not failed.
   */
  private stopRunning(why: string) {
    const running = this.running;
    if (!running || running.stopping) return;
    running.stopping = true;
    void endChildScope(running.scope, why).finally(() => running.abort.abort());
  }

  pause() {
    this.paused += 1;
    if (this.running?.level !== "model") this.stopRunning("update prepare paused for an apply");
  }

  resume() {
    this.paused = Math.max(0, this.paused - 1);
    this.next();
  }

  dispose() {
    this.disposed = true;
    this.wanted = [];
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const running = this.running;
    // Stopped, not failed: written now, before this generation's ledger stops writing for good.
    if (running) this.ledger.stopped(running.head, running.lane, Date.now() - running.startedAt);
    this.ledger.close();
    this.stopRunning("update preparer replaced");
  }

  progressFor(head: string, tip: string): AppSourcePreparing | null {
    const key = prepareKey(head, tip);
    return this.running?.key === key && this.progress?.key === key ? this.progress.preparing : null;
  }

  async recordFor(head: string, tip: string): Promise<PreparedUpdate | null> {
    await this.load();
    const record = this.records.get(prepareKey(head, tip));
    if (!record?.to) return null;
    const [tree, published] = await Promise.all([
      gitRaw(this.cwd, ["rev-parse", "--verify", "--quiet", `${record.to}^{tree}`]),
      readRecord(record.dir),
    ]);
    const why =
      record.head !== head || record.tip !== tip
        ? "key"
        : tree.code !== 0
          ? "missing"
          : tree.stdout.trim() !== record.tree
            ? "tree"
            : !published || published.job !== record.job || published.to !== record.to || published.tree !== record.tree
              ? "unpublished"
              : null;
    if (!why) return record;
    this.log("app-source.prepare-record-refused", { tip: tip.slice(0, 12), job: record.job, why });
    return null;
  }

  /** How a job runs: a clean install takes its release's signed bundle once a local run from this head has failed. */
  private howFor(job: PrepareJob): PrepareHow {
    if (!job.clean) return "local";
    const entry = this.ledger.peek(job.head, job.lane);
    if (!entry || entry.localFailures === 0) return "local";
    return entry.bundleNo?.tip === job.tip ? "local" : "bundle";
  }

  private noteHeld(job: PrepareJob, why: string, at: number) {
    const key = `${prepareKey(job.head, job.tip)}:${job.lane}`;
    const said = `${why}:${Math.round(at / 60_000)}`;
    if (this.heldLogged.get(key) === said) return;
    if (this.heldLogged.size >= 64) this.heldLogged.clear();
    this.heldLogged.set(key, said);
    const target = this.ledger.targetOf(job.head, job.lane, job.tip);
    this.log("app-source.prepare-held", {
      tip: job.tip.slice(0, 12),
      lane: job.lane,
      why,
      inMs: Math.max(0, at - Date.now()),
      failures: target?.failures ?? 0,
      failMs: target?.failMs ?? 0,
    });
  }

  private next() {
    if (this.disposed || this.running || this.paused > 0) return;
    const now = Date.now();
    const unsettled = this.wanted.filter(
      (candidate) => !this.settles(candidate, this.records.get(prepareKey(candidate.head, candidate.tip))),
    );
    let job: PrepareJob | undefined;
    let due = Infinity;
    for (const candidate of unsettled) {
      const verdict = this.ledger.due(candidate.head, candidate.lane, candidate.tip, now);
      if (verdict.ok) {
        job = candidate;
        break;
      }
      due = Math.min(due, verdict.at);
      this.noteHeld(candidate, verdict.why, verdict.at);
    }
    if (!job) {
      // One timer, at the earliest time anything held is due: a long hold (an exhausted target's day) must not delay a
      // shorter one set later (a newer tip's backoff).
      if (Number.isFinite(due) && (!this.retryTimer || due < this.retryAt)) {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryAt = due;
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.next();
        }, Math.min(Math.max(0, due - now), 2 ** 31 - 1));
        this.retryTimer.unref?.();
      }
      return;
    }
    const key = prepareKey(job.head, job.tip);
    const abort = new AbortController();
    const tag = `${PROCESS_TAG}-${randomBytes(4).toString("hex")}`;
    const workRoot = path.join(this.work, tag);
    const dir = path.join(this.root, `${dirName(job.head, job.tip)}-${tag}`);
    const how = this.howFor(job);
    const budgetMs = this.ledger.policy.runMs[how];
    const startedAt = Date.now();
    const scope = newChildScope();
    const running = { key, abort, level: job.resolve ?? "none", head: job.head, lane: job.lane, startedAt, scope, stopping: false };
    this.running = running;
    const fenced = () =>
      this.disposed || abort.signal.aborted || running.stopping || !this.wanted.some((w) => prepareKey(w.head, w.tip) === key);
    let step: PrepareStep = "plan";
    const track = (next: PrepareStep) => {
      step = next;
      if (!this.disposed) this.ledger.step(job.head, job.lane, next);
    };
    this.ledger.begin(job.head, job.lane, job.tip, how, tag);
    this.log("app-source.prepare-started", { tip: job.tip.slice(0, 12), lane: job.lane, how, budgetMs, job: tag });
    const heartbeat = setInterval(() => {
      if (!this.disposed) this.ledger.heartbeat(job.head, job.lane);
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    // The run's own work, in a child scope so a budget cut can end every process it started with its whole tree.
    const work = runInChildScope(scope, () =>
      how === "bundle"
        ? this.prepareBundle(job, abort.signal, workRoot, dir, tag, track)
        : this.prepare(job, abort.signal, workRoot, dir, tag, track),
    );
    let timedOut = false;
    let cut: () => void = () => {};
    const cutShort = new Promise<"cut">((resolve) => {
      cut = () => resolve("cut");
    });
    const deadline = setTimeout(() => {
      if (running.stopping) return;
      timedOut = true;
      void (async () => {
        // Trees first (once a root is reaped its children can't be found by parent), then the signal for the rest.
        const ended = await endChildScope(scope, `update prepare over its ${Math.round(budgetMs / 1000)} s budget`);
        this.log("app-source.prepare-timeout", {
          tip: job.tip.slice(0, 12),
          lane: job.lane,
          how,
          step,
          budgetMs,
          processTrees: ended,
          job: tag,
        });
        abort.abort();
        let grace: NodeJS.Timeout | undefined;
        await Promise.race([
          work.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => {
            grace = setTimeout(resolve, CUT_GRACE_MS);
          }),
        ]);
        clearTimeout(grace);
        cut();
      })();
    }, budgetMs);
    deadline.unref?.();
    void (async () => {
      let kept = false;
      try {
        const outcome = await Promise.race([
          work.then(
            (record) => ({ record }),
            (error: unknown) => ({ error }),
          ),
          cutShort,
        ]);
        if (timedOut || outcome === "cut") {
          await cutShort;
          if (this.disposed) return;
          this.fail(job, how, step, "timeout", `Preparing ran past its ${Math.round(budgetMs / 1000)} s budget (at ${step}).`, startedAt);
          // A step that ignored the abort may still finish later: its folder goes then.
          void work.finally(() => removeTree(workRoot).catch(() => undefined)).catch(() => undefined);
          return;
        }
        if ("error" in outcome) throw outcome.error;
        const record = outcome.record;
        if (fenced()) return;
        const pending = path.join(dir, `${RECORD}.pending`);
        await fs.writeFile(pending, JSON.stringify(record));
        if (fenced()) return;
        await fs.rename(pending, path.join(dir, RECORD));
        if (fenced()) return;
        kept = true;
        const replaced = this.records.get(key);
        this.records.set(key, record);
        if (replaced && replaced.dir !== dir) await fs.rm(replaced.dir, { recursive: true, force: true }).catch(() => undefined);
        this.ledger.succeeded(job.head, job.lane, job.tip, how, Date.now() - startedAt);
        this.onPrepared();
      } catch (error) {
        if (this.disposed) return;
        if ((abort.signal.aborted || running.stopping) && !timedOut) {
          this.ledger.stopped(job.head, job.lane, Date.now() - startedAt);
          this.log("app-source.prepare-stopped", { tip: job.tip.slice(0, 12), lane: job.lane, how, step, ms: Date.now() - startedAt });
          return;
        }
        const failedStep = error instanceof PrepareStepError ? error.step : step;
        const message = error instanceof Error ? error.message : String(error);
        const errorClass =
          error instanceof PrepareStepError && error.errorClass ? error.errorClass : classifyPrepareError(message, failedStep);
        if (how === "bundle" && (errorClass === "absent" || errorClass === "signature")) {
          // Not there, or not what the release signed: this tip prepares locally from now on (and it says so loudly).
          this.ledger.bundleUnavailable(job.head, job.lane, job.tip, errorClass === "absent" ? "absent" : "refused");
          this.log(errorClass === "absent" ? "app-source.prepare-bundle-absent" : "app-source.prepare-bundle-refused", {
            tip: job.tip.slice(0, 12),
            message: message.slice(0, 500),
          });
        }
        this.fail(job, how, failedStep, errorClass, message, startedAt);
      } finally {
        clearTimeout(deadline);
        clearInterval(heartbeat);
        await Promise.all([
          removeTree(workRoot).catch(() => undefined),
          kept ? undefined : fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
        ]);
        if (this.running === running) this.running = null;
        if (this.progress?.key === key) {
          this.progress = null;
          this.onProgress();
        }
        this.next();
      }
    })();
  }

  private fail(job: PrepareJob, how: PrepareHow, step: PrepareStep, error: ReturnType<typeof classifyPrepareError>, message: string, startedAt: number) {
    const before = this.ledger.givenUp(job.head, job.lane, job.tip);
    // A clean install whose local run failed goes on to its signed bundle at once (unless that tip has none).
    const retryNow = how === "local" && Boolean(job.clean) && this.ledger.peek(job.head, job.lane)?.bundleNo?.tip !== job.tip;
    const { target, dayFailMs } = this.ledger.failed(
      job.head,
      job.lane,
      { tip: job.tip, how, step, error, message, at: Date.now(), ms: Date.now() - startedAt },
      retryNow,
    );
    this.log("app-source.prepare-failed", {
      tip: job.tip.slice(0, 12),
      lane: job.lane,
      how,
      step,
      error,
      message: message.slice(0, 2_000),
      failures: target.failures,
      failMs: target.failMs,
      dayFailMs,
      inMs: Math.max(0, target.nextAt - Date.now()),
      ...(target.exhaustedAt ? { exhausted: true } : {}),
    });
    if (!before && this.ledger.givenUp(job.head, job.lane, job.tip)) this.onPrepared();
  }
  /** Finish staging before publishing readiness, not in the relaunch handler. Only the release
   * lane may run the engine's optional warm-up; a fork can request signed bytes, never execution. */
  private async prepareEngine(job: PrepareJob, to: string, signal: AbortSignal) {
    if (job.stageEngine) {
      try {
        const launcher = await git(this.cwd, ["show", `${to}:${LAUNCHER_MANIFEST}`], { background: true, signal });
        await job.stageEngine(launcher, signal);
      } catch (error) {
        // Offline or private engines retain the launcher's verified fallback after approval.
        this.log("app-source.engine-match-failed", { message: String(error).slice(0, 300) });
      }
    }
    if (job.ref.startsWith(UPSTREAM_REF_PREFIX)) await prewarmStagedEngine(this.cwd, to, job.ref, this.log, signal);
  }

  private async prepare(
    job: PrepareJob,
    signal: AbortSignal,
    workRoot: string,
    dir: string,
    tag: string,
    track: (step: PrepareStep) => void,
  ): Promise<PreparedUpdate> {
    const startedAt = Date.now();
    const cwd = this.cwd;
    const scratch = path.join(workRoot, "g");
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
      tree: null,
      gate: null,
      bundles: false,
      dir,
      job: tag,
      at: Date.now(),
      ms: Date.now() - startedAt,
      ...fields,
    });
    await Promise.all([fs.mkdir(workRoot, { recursive: true }), fs.mkdir(dir, { recursive: true })]);
    track("plan");
    const plan = await classifyUpdate(cwd, job.head, job.tip);
    if (plan.kind === "none" || plan.tip !== job.tip) {
      throw new Error("The version changed while it was being prepared.");
    }
    // A shared AI result also arrives in the version lane. It is account code, not a release.
    const runsCandidateBuild = job.lane === "version" && job.ref === `${UPSTREAM_REF_PREFIX}main`;
    const account = job.lane === "fork" || (job.lane === "version" && !runsCandidateBuild);
    const level = account ? "none" : job.resolve ?? "none";
    let to: string;
    let resolvedBy: "rerere" | "model" | undefined;
    if (plan.kind === "conflict") {
      if (level === "none") return record({ plan, resolve: level });
      const coming = (await git(cwd, ["diff", "--name-only", `${job.head}...${job.tip}`], options))
        .split("\n")
        .filter(Boolean);
      steps.expect(["merge", "check", ...(installs(coming) ? (["download"] as const) : [])]);
      steps.enter("merge");
      track("merge");
      const merged = await mergeInBackground({
        cwd,
        head: job.head,
        tip: job.tip,
        subject: job.subject,
        dir: path.join(workRoot, "m"),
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
    track("classify");
    const [tree, paths] = await Promise.all([
      git(cwd, ["rev-parse", `${to}^{tree}`], options),
      git(cwd, ["diff", "--name-only", "-z", "--no-renames", job.head, to], options).then((out) =>
        out.split("\0").filter(Boolean),
      ),
    ]);
    const cls = await classifyChangeSet(cwd, job.head, to, paths, signal, { canonical: true });
    const install = cls.hasDeps;
    // A version that restarts Stella is built ahead with its own packages, and the boot bundles of that build are kept,
    // so the restart boots from them (scratch build → adoptBootBundles) instead of building on first start.
    const needsHostBuild = runsCandidateBuild && cls.mode === "restart";
    const checked =
      runsCandidateBuild &&
      (plan.kind === "conflict" || (plan.kind === "clean" && !(job.trustIdenticalTree && plan.identical)));
    const warmsPackages = !account && install && !checked && !needsHostBuild;
    steps.expect([...(checked || needsHostBuild ? (["check"] as const) : []), ...(warmsPackages ? (["download"] as const) : [])]);
    let gate: GateResult | null = null;
    let bundles = false;
    let bootBundles: string | undefined;

    if (needsHostBuild) track("bun");
    const nextBun = needsHostBuild && !hostRunsInEngine() ? await nextVersionBun(cwd, to, job.ref, this.log, signal) : null;
    const keepBootBundles: KeepBootBundles | undefined = nextBun
      ? { into: path.join(dir, "boot-bundles"), env: launchEnv(), log: this.log, ...(nextBun === bunExecutable() ? {} : { bun: nextBun }) }
      : undefined;
    const warmUnits: WarmUnits | undefined = engineRunsNextBoot(cls.mode, paths, install) ? { engine: process.execPath, log: this.log } : undefined;
    if (checked) {
      steps.enter("check");
      track("check");
      gate = await checkMergedUpdate(cwd, to, scratch, this.log, { ...options, files: paths, keepBootBundles, warmUnits, release: true });
      bundles = needsHostBuild && gate.ok;
      if (gate.ok && gate.bootBundles) bootBundles = gate.bootBundles;
    } else if (needsHostBuild) {
      steps.enter("check");
      track(install ? "install" : "build");
      const built = await buildOnScratch({ cwd, commit: to, scratch, ...options, installPackages: install, keepBootBundles, warmUnits });
      bundles = built.ok;
      if (built.ok && built.bootBundles) bootBundles = built.bootBundles;
      if (!built.ok) {
        this.log("app-source.prepare-build-failed", { tip: job.tip.slice(0, 12), output: built.output.slice(-2_000) });
        // A clean install doesn't keep a version its own build refused (the S1 class: building the next version
        // against this install's packages): the run fails here and the next one takes the release's signed bundle.
        if (job.clean && !signal.aborted) throw new PrepareStepError(install ? "install" : "build", built.output.slice(-2_000));
      }
    } else if (warmsPackages) {
      steps.enter("download");
      track("install");
      await warmDependencies({ cwd, from: job.head, to, scratch: `${scratch}-deps`, log: this.log, signal });
    }
    // A synced update is often just the published release applied to this computer's own HEAD.
    // Prefer independent reconstruction; otherwise only a paired signature can authorize the exact target.
    let verifiedChange: ChangeProof | undefined;
    let verifiedMerge: VerifiedMerge | undefined;
    let stagedTree: { skipped: number } | undefined;
    if (account) {
      const prepareFork = async () => {
        const restart = cls.mode === "restart";
        const source = await privateTreeSource(cwd, path.join(workRoot, "source"), signal);
        if (plan.kind === "fast-forward") {
          const parents = restart && !install && job.verifyParents ? await job.verifyParents().catch(() => null) : null;
          const derived = parents && await deriveReleaseTree(source, job.head, parents.release, to, signal).catch(() => null);
          const independent = parents && derived === tree ? parents : null;
          const signed = !independent && job.verifyChange ? await job.verifyChange(tree, signal).catch(() => null) : null;
          if ((independent || signed) && !signal.aborted) {
            if (!restart && !touchesRuntimeSource(paths)) {
              verifiedChange = signed ?? undefined;
              return;
            }
            const bun = restart && !hostRunsInEngine() ? await nextVersionBun(source.dir, tree, null, this.log, signal) : null;
            const keep = bun ? { into: path.join(dir, "boot-bundles"), env: launchEnv(), log: this.log, bun } : undefined;
            const built = await checkMergedUpdate(source.dir, tree, scratch, this.log, {
              ...options, gitEnv: source.env, ...(!install ? { nodeModulesSource: cwd } : {}), files: paths, keepBootBundles: keep, release: true,
            });
            if (built.ok && (!keep || built.bootBundles)) {
              if (independent) verifiedMerge = { release: independent.release, upstream: independent.upstream };
              verifiedChange = signed ?? undefined;
              gate = built;
              bundles = true;
              bootBundles = built.bootBundles;
              return;
            }
          }
        }
        if (!restart) return;
        // Private edit, conflict, missing proof or failed preflight: stage files only. No scripts,
        // dependency links or environment files before the existing approval point.
        stagedTree = await writeTree(source.dir, to, path.join(dir, "g"), { ...options, stage: true, gitEnv: source.env });
      };
      await Promise.all([
        prepareFork().catch((error: unknown) => this.log("app-source.prepare-tree-failed", { message: String(error).slice(0, 300) })),
        paths.includes(LAUNCHER_MANIFEST) ? this.prepareEngine(job, to, signal) : undefined,
      ]);
    } else if ((gate?.ok ?? true) && job.lane === "version" && paths.includes(LAUNCHER_MANIFEST)) {
      await this.prepareEngine(job, to, signal);
    }
    if (signal.aborted) throw new Error("Stopped.");
    track("record");
    const done = record({
      plan,
      ...(stagedTree ? { stagedTree } : {}),
      ...(verifiedChange ? { verifiedChange } : {}),
      ...(verifiedMerge ? { verifiedMerge } : {}),
      to,
      tree,
      gate,
      bundles,
      how: "local",
      ...(gate?.ok && gate.runtimeChecked ? { runtimeChecked: true } : {}),
      ...(bootBundles ? { bootBundles } : {}),
      ...(resolvedBy ? { resolve: level, resolvedBy } : {}),
    });
    this.log("app-source.prepared", {
      tip: job.tip.slice(0, 12),
      job: tag,
      kind: plan.kind,
      files: paths.length,
      gate: gate ? gate.ok : null,
      bundles,
      stagedTree: Boolean(stagedTree),
      verifiedChange: Boolean(verifiedChange),
      verifiedMerge: Boolean(verifiedMerge),
      runtimeChecked: Boolean(gate?.ok && gate.runtimeChecked),
      bootBundles: Boolean(bootBundles),
      install,
      ms: done.ms,
    });
    return done;
  }
  /**
   * A clean install's update from its release's signed app bundle (prepare-bundle.ts): no scratch tree, no package
   * install, no build. The record is the same as a local prepare's for the same fast-forward, with the host check
   * vouched for by the release's signature (`bundles`) and the bundle's own boot bundles to adopt after the move.
   */
  private async prepareBundle(
    job: PrepareJob,
    signal: AbortSignal,
    workRoot: string,
    dir: string,
    tag: string,
    track: (step: PrepareStep) => void,
  ): Promise<PreparedUpdate> {
    const startedAt = Date.now();
    const cwd = this.cwd;
    const release = job.clean;
    if (!release) throw new PrepareStepError("plan", "Only a clean install prepares from the signed bundle.");
    const options = { background: true, signal };
    await Promise.all([fs.mkdir(workRoot, { recursive: true }), fs.mkdir(dir, { recursive: true })]);
    track("plan");
    const plan = await classifyUpdate(cwd, job.head, job.tip);
    if (plan.kind !== "fast-forward" || plan.tip !== job.tip) {
      throw new PrepareStepError("plan", "The version changed while it was being prepared.");
    }
    track("classify");
    const to = job.tip;
    const [tree, paths] = await Promise.all([
      git(cwd, ["rev-parse", `${to}^{tree}`], options),
      git(cwd, ["diff", "--name-only", "-z", "--no-renames", job.head, to], options).then((out) => out.split("\0").filter(Boolean)),
    ]);
    const cls = await classifyChangeSet(cwd, job.head, to, paths, signal, { canonical: true });
    const restart = cls.mode === "restart";
    const fetched = await prepareFromBundle({
      cwd,
      commit: to,
      tree,
      release,
      keys: this.releaseKeys(),
      base: this.bundleBase,
      work: path.join(workRoot, "bundle"),
      // Boot bundles only where a local prepare keeps them: a Bun-hosted restart.
      bootInto: restart && !hostRunsInEngine() ? path.join(dir, "boot-bundles") : null,
      signal,
      track,
      log: this.log,
    });
    if (restart) {
      // The next version's Bun, staged the way a local prepare stages it (best effort; the launcher fetches it otherwise).
      track("bun");
      await nextVersionBun(cwd, to, job.ref, this.log, signal);
      if (paths.includes(LAUNCHER_MANIFEST)) await this.prepareEngine(job, to, signal);
    }
    if (signal.aborted) throw new Error("Stopped.");
    track("record");
    const done: PreparedUpdate = {
      head: job.head,
      tip: job.tip,
      plan,
      to,
      tree,
      gate: null,
      // The release built and boot-checked this exact tree (build-app-bundle.mjs) and signed the result.
      bundles: true,
      ...(fetched.bootBundles ? { bootBundles: fetched.bootBundles } : {}),
      dir,
      job: tag,
      at: Date.now(),
      ms: Date.now() - startedAt,
      how: "bundle",
    };
    this.log("app-source.prepared", {
      tip: job.tip.slice(0, 12),
      job: tag,
      kind: plan.kind,
      how: "bundle",
      files: paths.length,
      gate: null,
      bundles: true,
      bootBundles: Boolean(fetched.bootBundles),
      install: cls.hasDeps,
      archiveBytes: fetched.archiveBytes,
      ms: done.ms,
    });
    return done;
  }
}