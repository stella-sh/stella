import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  appReleaseKeysFor,
  openAppRelease,
  type AppBundleReleaseStatement,
  type AppReleasePublicKey,
  type ReleaseDelta,
} from "@stella/contracts/app-release";
import { noteChild } from "@stella/node-shared/app-source/child-scope.js";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { PREBUILT_RELEASE_MARKER, readPrebuiltRelease } from "@stella/node-shared/shared/prebuilt-release";
import { tryDeltas, type DeltaStep, type DeltaPlan } from "./release-delta.js";
import { classifyInstallCustomization } from "./customization-classifier.js";
import { raiseReleaseFloor, readReleaseState, type ReleaseState } from "./release-signature.js";
import { isReleaseCommit, releasesDirOf, releaseSlotDir, releaseSlotPath, type ReleaseSlotPath } from "./release-slots.js";
import { ensureCommitPresent, upstreamRefsFor } from "./source-syncer.js";
import {
  DownloadError,
  downloadVerified,
  isTrustedReleaseUrl,
  setAsideRoot,
  setFilesAside,
  setUntrackedAside,
  sha256OfFile,
  sweepDeadGitLocks,
  type SyncLog,
} from "./source-hygiene.js";
import { releaseFetch } from "./release-fetch.js";

/**
 * The plain update path: an install with no changes of its own takes Stella's finished, PQ-signed build
 * (scripts/publish-app-bundle.mjs) instead of merging and building source. Nothing here reads the install's git:
 * a dirty, locked or broken checkout never stops it.
 *
 *   1. the bundle manifest (app-bundles/<ns>/<commit>/app-bundle.json, or the channel's moving
 *      app-bundles/<ns>/app-bundle[-<branch>].json) from Stella's release origins;
 *   2. its "release" envelope (stella-app-bundle, packages/contracts/app-release.ts; always required, as in
 *      prepare-bundle.ts) opened with the pinned keys, its namespace, branch and commit (tree, generation) checked, and its generation (source.issuedAt) against the install's
 *      ratchet floor (app-release-state / app-release-floors), the way the launchers check it;
 *   3. reconstruct this platform's signed tar from signed deltas where possible; otherwise download the
 *      full archive (resumed across tries). Check size and signed sha256 before anything unpacks it;
 *   4. unpacked with the system tar into releases/.staging-<commit>-<pid>, checked to hold the host and the boot
 *      bundles, and renamed to releases/<commit> in one step;
 *   5. the stella-engine build it pins staged where the launchers keep engines (runtimes/stella-engine-<version>,
 *      with their .sha256 record) when it isn't there yet.
 * The floor is raised only when the caller activates the slot (StagedPrebuiltRelease.raiseFloor).
 */

export const BUNDLE_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win-x64", "win-arm64"] as const;
export type BundlePlatform = (typeof BUNDLE_PLATFORMS)[number];
export const DEFAULT_BUNDLE_BASE_URL = "https://dl.stella.sh/app-bundles";
/** Written inside each slot: what it was verified to be. */
export const SLOT_MARK = ".stella-release.json";
// prepare-bundle.ts's caps: the catalog is at most 1 MiB, an archive at most 1 GiB.
const MANIFEST_MAX_BYTES = 1 << 20;
export const MAX_ARCHIVE_BYTES = 1 << 30;

/** The archive key of this computer, as prepare-bundle.ts bundlePlatform names it: linux|darwin|win-<x64|arm64>. */
export const currentBundlePlatform = (): BundlePlatform | null => {
  const os = ({ darwin: "darwin", linux: "linux", win32: "win" } as Record<string, string>)[process.platform];
  return os && (process.arch === "x64" || process.arch === "arm64") ? (`${os}-${process.arch}` as BundlePlatform) : null;
};

export const bundleManifestUrl = (options: { baseUrl?: string; namespace: string; branch: string; commit?: string | null }): string => {
  const base = (options.baseUrl ?? DEFAULT_BUNDLE_BASE_URL).replace(/\/+$/, "");
  if (options.commit) return `${base}/${options.namespace}/${options.commit}/app-bundle.json`;
  return `${base}/${options.namespace}/${options.branch === "main" ? "app-bundle.json" : `app-bundle-${options.branch}.json`}`;
};

export type PrebuiltRefusal =
  | "untrusted-url"
  | "manifest"
  | "unsigned"
  | "no-key"
  | "invalid"
  | "mismatch"
  | "rollback"
  | "unreadable"
  | "no-platform"
  | "download"
  | "disk"
  | "digest"
  | "unpack"
  | "incomplete"
  | "engine";

export class PrebuiltReleaseError extends Error {
  constructor(
    readonly why: PrebuiltRefusal,
    message: string,
  ) {
    super(message);
  }
}

type ManifestEngine = { version?: string; url?: string; sha256?: string; member?: string | null; app?: string | null };
type ManifestEntry = { file?: string; url?: string; sha256?: string; bytes?: number; engine?: ManifestEngine; tree?: string };
type BundleManifest = {
  format?: number;
  commit?: string;
  history?: { file?: string; url?: string; sha256?: string; bytes?: number } | null;
  platforms?: Record<string, ManifestEntry>;
  release?: unknown;
};

export type ReleaseFloorToken = { file: string; namespace: string; branch: string; keyId: string; issuedAt: number };

export type StagedEngine = { version: string; bin: string; staged: boolean };

export type StagedPrebuiltRelease = {
  commit: string;
  tree: string;
  platform: BundlePlatform;
  slotDir: string;
  slotPath: ReleaseSlotPath;
  sha256: string;
  bytes: number;
  /** The slot was already unpacked and verified; nothing was downloaded. */
  reused: boolean;
  resumed: boolean;
  signed: { keyId: string; generation: number; namespace: string; branch: string };
  /** What raiseFloor writes. */
  floor: ReleaseFloorToken;
  /** Commits the ratchet to this release: call it when the slot is activated, never before. */
  raiseFloor: () => Promise<{ engagedNow: boolean }>;
  engine: StagedEngine | null;
  /** The release's history.json, for the source syncer (source-syncer.ts). */
  historyJsonUrl: string | null;
  historySha256: string | null;
};

export type FetchPrebuiltOptions = {
  installRoot: string;
  namespace: string;
  branch: string;
  /** The commit to take; without it the channel's current release. */
  commit?: string | null;
  /** Running finished slot, if any. A hint only: all reused bytes are verified. */
  baseCommit?: string | null;
  baseUrl?: string;
  /** Lets baseUrl and the manifest's URLs be on this computer (a local verification harness). */
  allowLocalBaseUrl?: boolean;
  /** The pinned keys (release-signature.ts pinnedReleaseKeys). */
  keys: readonly AppReleasePublicKey[];
  /** The install's app-release-state (release-signature.ts releaseStateFile). */
  releaseStateFile: string;
  /** When given, the signed statement must name this tree (the commit's git tree, as the release gate read it). */
  expectedTree?: string | null;
  /** When given, the signed statement's generation (source.issuedAt) must be this one (the source note's issuedAt). */
  expectedGeneration?: number | null;
  platform?: BundlePlatform;
  stageEngine?: boolean;
  /** Where the launchers keep runtimes (default <installRoot>/runtimes). */
  runtimesDir?: string;
  signal?: AbortSignal;
  log?: SyncLog;
};

const SHA256 = /^[0-9a-f]{64}$/;

const readCapped = async (response: Response, cap: number, url: string): Promise<Buffer> => {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw new PrebuiltReleaseError("manifest", `${url} is over ${cap} bytes`);
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
};

const fetchManifest = async (url: string, allowLocal: boolean, signal?: AbortSignal): Promise<BundleManifest> => {
  if (!isTrustedReleaseUrl(url, allowLocal)) throw new PrebuiltReleaseError("untrusted-url", `${url} is not on a Stella release origin`);
  let response: Response;
  try {
    response = await releaseFetch(`${url}${url.includes("?") ? "&" : "?"}at=${Date.now()}`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      headers: { "cache-control": "no-cache" },
    });
  } catch (error) {
    throw new PrebuiltReleaseError("manifest", `${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new PrebuiltReleaseError("manifest", `${url}: HTTP ${response.status}`);
  const text = (await readCapped(response, MANIFEST_MAX_BYTES, url)).toString("utf8");
  try {
    const parsed = JSON.parse(text) as BundleManifest;
    if (!parsed || typeof parsed !== "object" || !isReleaseCommit(parsed.commit) || !parsed.platforms) throw new Error("shape");
    return parsed;
  } catch {
    throw new PrebuiltReleaseError("manifest", `${url} is not a bundle manifest`);
  }
};

const floorOf = (state: ReleaseState, namespace: string, branch: string) =>
  state.kind === "ok"
    ? Math.max(0, ...state.lines.filter((line) => line.namespace === namespace && line.branch === branch).map((line) => line.floor))
    : 0;

type Verified = { statement: AppBundleReleaseStatement; keyId: string };

/**
 * The manifest's signature and identity against the pinned keys and the install's ratchet. As in prepare-bundle.ts,
 * nothing unsigned (or signed for anything else) is ever taken, whatever the ratchet state: the plain path has no
 * git history to fall back on for trust.
 */
const verifyManifest = async (manifest: BundleManifest, options: FetchPrebuiltOptions, platform: BundlePlatform): Promise<Verified> => {
  const { namespace, branch, keys, releaseStateFile } = options;
  const state = await readReleaseState(releaseStateFile);
  if (keys.length === 0) throw new PrebuiltReleaseError("no-key", "no app release key is pinned");
  if (state.kind === "broken") throw new PrebuiltReleaseError("unreadable", state.detail);
  if (manifest.release === undefined || manifest.release === null) {
    throw new PrebuiltReleaseError("unsigned", `the bundle manifest of ${manifest.commit!.slice(0, 12)} carries no release signature`);
  }
  const opened = openAppRelease("stella-app-bundle", manifest.release, appReleaseKeysFor(keys, namespace));
  if (!opened.ok) throw new PrebuiltReleaseError("invalid", `the bundle signature doesn't verify (${opened.reason})`);
  const statement = opened.statement;
  const wrong = [
    statement.namespace !== namespace ? "namespace" : null,
    statement.branch !== branch ? "branch" : null,
    statement.commit !== manifest.commit ? "commit" : null,
    options.commit && statement.commit !== options.commit ? "requested commit" : null,
    options.expectedTree && statement.tree !== options.expectedTree ? "tree" : null,
    typeof options.expectedGeneration === "number" && statement.source.issuedAt !== options.expectedGeneration ? "release generation" : null,
    !statement.platforms[platform] ? "platform" : null,
    statement.platforms[platform] && statement.platforms[platform].sha256 !== manifest.platforms?.[platform]?.sha256 ? "archive sha256" : null,
  ].filter(Boolean);
  if (wrong.length > 0) throw new PrebuiltReleaseError("mismatch", `the signed statement's ${wrong.join(", ")} differs`);
  const floor = floorOf(state, namespace, branch);
  if (statement.source.issuedAt < floor) {
    throw new PrebuiltReleaseError("rollback", `generation ${statement.source.issuedAt} is older than ${floor}, which this install already took`);
  }
  return { statement, keyId: opened.keyId };
};

const tarBinary = () =>
  process.platform === "win32" ? path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "tar.exe") : "tar";

const runQuiet = (file: string, args: string[], cwd?: string, signal?: AbortSignal) =>
  new Promise<{ code: number; stderr: string }>((resolve) => {
    const child = spawn(file, args, { cwd, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: { ...process.env, COPYFILE_DISABLE: "1" }, ...(signal ? { signal } : {}) });
    // tar, ditto, unzip, bsdtar: ended with the prepare that started them when it runs out of time (child-scope.ts).
    noteChild(child.pid, child);
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-2000);
    });
    child.once("error", (error) => resolve({ code: -1, stderr: error.message }));
    child.once("close", (code) => resolve({ code: code ?? -1, stderr }));
  });

/**
 * A Windows build can't carry the workspace links between its packages (Windows' tar makes no symlinks without
 * Developer Mode), so build-app-bundle.mjs names them in the release marker's `links` ({ path, target }, both
 * relative and POSIX; target relative to the link's folder) and they are made here as directory junctions, which need
 * no privilege. Elsewhere the archive carries them as symlinks and this does nothing. A link that would leave the
 * release is refused.
 */
export const makeReleaseLinks = async (slotDir: string, into: string = slotDir, platform: string = process.platform): Promise<number> => {
  if (platform !== "win32") return 0;
  let links: unknown;
  try {
    links = (JSON.parse(await fs.readFile(path.join(slotDir, PREBUILT_RELEASE_MARKER), "utf8")) as { links?: unknown }).links;
  } catch {
    return 0;
  }
  if (!Array.isArray(links)) return 0;
  const root = path.resolve(into);
  const inside = (file: string) => file === root || file.startsWith(`${root}${path.sep}`);
  let made = 0;
  for (const entry of links as Array<{ path?: unknown; target?: unknown }>) {
    if (typeof entry?.path !== "string" || typeof entry.target !== "string") continue;
    const fullLink = path.resolve(root, ...entry.path.split("/"));
    const target = path.resolve(path.dirname(fullLink), ...entry.target.split("/"));
    if (!inside(fullLink) || !inside(target) || fullLink === root) throw new PrebuiltReleaseError("incomplete", `the link ${entry.path} leaves the release`);
    const there = await fs.lstat(fullLink).catch(() => null);
    if (there?.isSymbolicLink()) {
      // Already a junction to its target: left alone (this also runs on a slot that is reused).
      const now = await fs.readlink(fullLink).then((to) => path.resolve(to.replace(/^\\\\\?\\/, "")), () => null);
      if (now?.toLowerCase() === target.toLowerCase() && (await fs.stat(target).then((stat) => stat.isDirectory(), () => false))) continue;
      await fs.rm(fullLink, { force: true });
    } else if (there) continue;
    await fs.mkdir(path.dirname(fullLink), { recursive: true });
    await fs.symlink(target, fullLink, "junction");
    made += 1;
  }
  return made;
};

/** What a slot must hold to start: the Rune host and its prebuilt boot bundles. */
export const slotProblem = async (slotDir: string): Promise<string | null> => {
  const need = [
    ["packages", "desktop-rune", "host", "main.tsx"],
    ["packages", "desktop-rune", ".cache", "ui", "current.json"],
  ];
  for (const parts of need) {
    if (!(await fs.stat(path.join(slotDir, ...parts)).then((stat) => stat.isFile(), () => false))) return `${parts.join("/")} is missing`;
  }
  const host = await fs.readdir(path.join(slotDir, "packages", "desktop-rune", ".cache", "host")).catch(() => [] as string[]);
  if (host.length === 0) return "packages/desktop-rune/.cache/host is empty";
  return null;
};

type SlotMark = { commit: string; platform: string; sha256: string; bytes: number; tree: string; generation: number; at: number };

/** A symlink in an unpacked slot that points outside it (the archive's bytes are signed; this is defence in depth). */
const escapingLink = async (slotDir: string, relative = ""): Promise<string | null> => {
  const root = path.resolve(slotDir);
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const found = await escapingLink(slotDir, name);
      if (found) return found;
    } else if (entry.isSymbolicLink()) {
      const target = path.resolve(path.dirname(path.join(root, name)), await fs.readlink(path.join(root, name)));
      if (target !== root && !target.startsWith(`${root}${path.sep}`)) return `${name} links outside the release`;
    }
  }
  return null;
};

export const readSlotMark = (slotDir: string): Promise<SlotMark | null> => readMark(slotDir);

const readMark = async (slotDir: string): Promise<SlotMark | null> => {
  try {
    return JSON.parse(await fs.readFile(path.join(slotDir, SLOT_MARK), "utf8")) as SlotMark;
  } catch {
    return null;
  }
};

const markMatches = (mark: SlotMark | null, commit: string, platform: string, sha256: string) =>
  Boolean(mark && mark.commit === commit && mark.platform === platform && mark.sha256 === sha256);

/**
 * Whether slotDir already holds the release `mark` describes, so nothing is downloaded or replaced: it carries a
 * matching mark, or it was unpacked by a launcher (its install.rs stage_release verifies the archive and writes no
 * mark) and its own release marker names the commit, it holds what a slot needs and no link leaves it. Such a slot
 * gets its mark here, in place (the folder may be the one running now: it is never moved or deleted).
 */
const adoptSlot = async (slotDir: string, mark: SlotMark, log?: SyncLog): Promise<boolean> => {
  const had = await readMark(slotDir);
  if (had) {
    if (!markMatches(had, mark.commit, mark.platform, mark.sha256) || (await slotProblem(slotDir))) return false;
    // A slot staged before the links were made in place holds junctions into a staging folder that is gone.
    await makeReleaseLinks(slotDir);
    return true;
  }
  if (readPrebuiltRelease(slotDir)?.commit !== mark.commit) return false;
  if ((await slotProblem(slotDir)) || (await escapingLink(slotDir))) return false;
  await makeReleaseLinks(slotDir);
  const temp = path.join(slotDir, `${SLOT_MARK}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.writeFile(temp, `${JSON.stringify(mark, null, 2)}\n`);
    await fs.rename(temp, path.join(slotDir, SLOT_MARK));
    log?.("app-source.prebuilt-slot-adopted", { commit: mark.commit.slice(0, 12), platform: mark.platform });
  } catch (error) {
    // Best effort: the slot is this release either way; the next look writes the mark again.
    await fs.rm(temp, { force: true }).catch(() => undefined);
    log?.("app-source.prebuilt-slot-mark-failed", { commit: mark.commit.slice(0, 12), message: error instanceof Error ? error.message : String(error) });
  }
  return true;
};

const engineBinName = () => (process.platform === "win32" ? "stella-engine.exe" : "stella-engine");

const engineRecorded = async (bin: string, mark: string, pinnedSha: string) => {
  const had = await fs.readFile(mark, "utf8").catch(() => null);
  if (had === null || !(await fs.stat(bin).then((stat) => stat.isFile(), () => false))) return false;
  const [archive = "", binary = ""] = had.split("\n").map((line) => line.trim().toLowerCase());
  return archive === pinnedSha.toLowerCase() && binary !== "" && (await sha256OfFile(bin).catch(() => "")) === binary;
};

const extractMember = async (archive: string, into: string, member: string, signal?: AbortSignal) => {
  if (process.platform === "win32") return (await runQuiet(tarBinary(), ["-xf", archive, "-C", into, member], undefined, signal)).code === 0;
  for (const [cmd, ...args] of [
    ["unzip", "-q", "-o", archive, member, "-d", into],
    ["bsdtar", "-xf", archive, "-C", into, member],
    ["python3", "-I", "-m", "zipfile", "-e", archive, into],
  ] as string[][]) {
    if ((await runQuiet(cmd!, args, undefined, signal)).code === 0) return true;
  }
  return false;
};

/** The whole zip unpacked into `into`: ditto on macOS (keeps the bundle's modes and signature), else the first tool there. */
const extractAll = async (archive: string, into: string, signal?: AbortSignal) => {
  const tools: string[][] = [
    ...(process.platform === "darwin" ? [["/usr/bin/ditto", "-x", "-k", archive, into]] : []),
    ...(process.platform === "win32" ? [[tarBinary(), "-xf", archive, "-C", into]] : []),
    ["unzip", "-q", "-o", archive, "-d", into],
    ["bsdtar", "-xf", archive, "-C", into],
    ["python3", "-I", "-m", "zipfile", "-e", archive, into],
  ];
  for (const [cmd, ...args] of tools) {
    if (signal?.aborted) return false;
    await fs.mkdir(into, { recursive: true });
    if ((await runQuiet(cmd!, args, undefined, signal)).code === 0) return true;
    await fs.rm(into, { recursive: true, force: true }).catch(() => undefined);
  }
  return false;
};

/** A macOS engine bundle name the launchers take (Install.swift): one plain "<name>.app" component. */
const ENGINE_APP = /^[A-Za-z0-9._+-]{1,64}\.app$/;

/** Where an engine's binary is: inside its app bundle on macOS ("<app>/Contents/MacOS/stella-engine"), else beside the record. */
export const engineBinIn = (dir: string, app: string | null) =>
  app ? path.join(dir, app, "Contents", "MacOS", "stella-engine") : path.join(dir, engineBinName());

/**
 * Puts the stella-engine build a release pins where the launchers look for it (runtimes/stella-engine-<version>/,
 * with their "<archive sha256>\n<binary sha256>\n" .sha256 record), unless it is already there and recorded. The
 * archive is the binary itself, a zip holding it at `member`, or (macOS) a zip of the app bundle `app`, whose
 * binary is <app>/Contents/MacOS/stella-engine (launcher/macos Install.swift installEngineAsset).
 */
export const stageReleaseEngine = async (options: {
  runtimesDir: string;
  plan?: DeltaPlan;
  version: string;
  sha256: string;
  member: string | null;
  app?: string | null;
  url: string;
  allowLocal?: boolean;
  signal?: AbortSignal;
  log?: SyncLog;
}): Promise<StagedEngine> => {
  const { runtimesDir, version, member, url, signal } = options;
  const app = options.app ?? null;
  if (!/^[A-Za-z0-9._+-]{1,64}$/.test(version) || version === "." || version === "..") throw new PrebuiltReleaseError("engine", `bad engine version ${version}`);
  if (app !== null && (!ENGINE_APP.test(app) || app.includes("..") || app.includes("/"))) throw new PrebuiltReleaseError("engine", `bad engine app name ${app}`);
  const dir = path.join(runtimesDir, `stella-engine-${version}`);
  const bin = engineBinIn(dir, app);
  const mark = path.join(dir, ".sha256");
  if (await engineRecorded(bin, mark, options.sha256)) return { version, bin, staged: false };
  await fs.mkdir(runtimesDir, { recursive: true });
  const unique = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const download = path.join(runtimesDir, `.stella-engine-${version}.${unique}.download`);
  const staging = path.join(runtimesDir, `.stella-engine-${version}.${unique}.partial`);
  try {
    const patched = await tryDeltas({ kind: "engine", plan: options.plan, work: `${download}.work`, staging, unpack: unpackDelta(signal), allowLocal: options.allowLocal, signal, log: options.log });
    if (!patched) await downloadVerified({ url, file: download, sha256: options.sha256, allowLocal: options.allowLocal, signal, log: options.log }).catch((error) => {
      throw new PrebuiltReleaseError("engine", `stella-engine ${version}: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (app) {
      if (!patched && !(await extractAll(download, staging, signal))) throw new PrebuiltReleaseError("engine", `stella-engine ${version}'s archive could not be unpacked`);
      const stagedBin = engineBinIn(staging, app);
      const stat = await fs.lstat(stagedBin).catch(() => null);
      if (!stat?.isFile()) throw new PrebuiltReleaseError("engine", `stella-engine ${version}'s archive has no ${app}/Contents/MacOS/stella-engine`);
      await fs.chmod(stagedBin, 0o755);
      await fs.mkdir(dir, { recursive: true });
      const target = path.join(dir, app);
      const old = `${target}.${unique}.old`;
      await fs.rename(target, old).catch(() => undefined);
      try {
        await fs.rename(path.join(staging, app), target);
      } catch (error) {
        await fs.rename(old, target).catch(() => undefined);
        throw new PrebuiltReleaseError("engine", `could not put stella-engine ${version} in place: ${error instanceof Error ? error.message : String(error)}`);
      }
      await fs.rm(old, { recursive: true, force: true }).catch(() => undefined);
      const record = `${mark}.${unique}.tmp`;
      await fs.writeFile(record, `${options.sha256.toLowerCase()}\n${await sha256OfFile(bin)}\n`);
      await fs.rename(record, mark).catch(async (error) => {
        await fs.rm(record, { force: true }).catch(() => undefined);
        throw new PrebuiltReleaseError("engine", `could not record stella-engine ${version}: ${error instanceof Error ? error.message : String(error)}`);
      });
      options.log?.("app-source.engine-staged", { version, app });
      return { version, bin, staged: true };
    }
    let built = download;
    if (member) {
      await fs.mkdir(staging, { recursive: true });
      if (!patched && !(await extractMember(download, staging, member, signal))) throw new PrebuiltReleaseError("engine", `stella-engine ${version}'s archive has no ${member}`);
      built = path.join(staging, ...member.split("/"));
      const stat = await fs.lstat(built).catch(() => null);
      if (!stat?.isFile()) throw new PrebuiltReleaseError("engine", `stella-engine ${version}'s ${member} is not a file`);
    }
    if (process.platform !== "win32") await fs.chmod(built, 0o755);
    await fs.mkdir(dir, { recursive: true });
    const record = `${mark}.${unique}.tmp`;
    await fs.writeFile(record, `${options.sha256.toLowerCase()}\n${await sha256OfFile(built)}\n`);
    try {
      await fs.rename(built, bin);
      await fs.rename(record, mark);
    } catch (error) {
      await fs.rm(record, { force: true }).catch(() => undefined);
      throw new PrebuiltReleaseError("engine", `could not put stella-engine ${version} in place: ${error instanceof Error ? error.message : String(error)}`);
    }
    options.log?.("app-source.engine-staged", { version });
    return { version, bin, staged: true };
  } finally {
    await fs.rm(download, { force: true }).catch(() => undefined);
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
};

const resolveUrl = (raw: string | undefined, file: string | undefined, manifestUrl: string) => {
  if (raw) return raw;
  if (!file) return null;
  return new URL(file, manifestUrl).href;
};

export type DiscoveredRelease = { commit: string; tree: string; generation: number; keyId: string; platform: BundlePlatform };

/**
 * The release a channel offers now (the moving tip manifest, or one commit's), signature and ratchet checked, without
 * downloading anything else: what an update check needs. Nothing here reads the install's git.
 */
export const discoverPrebuiltRelease = async (options: FetchPrebuiltOptions): Promise<DiscoveredRelease> => {
  const platform = options.platform ?? currentBundlePlatform();
  if (!platform) throw new PrebuiltReleaseError("no-platform", `no Stella build for ${process.platform}-${process.arch}`);
  const manifestUrl = bundleManifestUrl({ baseUrl: options.baseUrl, namespace: options.namespace, branch: options.branch, commit: options.commit });
  const manifest = await fetchManifest(manifestUrl, options.allowLocalBaseUrl === true, options.signal);
  if (!manifest.platforms?.[platform]) throw new PrebuiltReleaseError("no-platform", `${manifest.commit!.slice(0, 12)} has no ${platform} build`);
  const verified = await verifyManifest(manifest, options, platform);
  return { commit: manifest.commit!, tree: verified.statement.tree, generation: verified.statement.source.issuedAt, keyId: verified.keyId, platform };
};

export type InspectedRelease = DiscoveredRelease & {
  sha256: string;
  bytes: number;
  floor: ReleaseFloorToken;
  /** Commits the ratchet to this release: only for a release that runs (or is activated), never before. */
  raiseFloor: () => Promise<{ engagedNow: boolean }>;
  /** The release's history.json, for the source syncer (source-syncer.ts). */
  historyJsonUrl: string | null;
  historySha256: string | null;
  /** adoptSlotDir holds this release (marked now if it had no mark); null when none was given. */
  adopted: boolean | null;
};

/** One signed manifest read and checked, with the archive entry it names (nothing downloaded). */
const loadRelease = async (options: FetchPrebuiltOptions) => {
  const platform = options.platform ?? currentBundlePlatform();
  if (!platform) throw new PrebuiltReleaseError("no-platform", `no Stella build for ${process.platform}-${process.arch}`);
  if (options.commit && !isReleaseCommit(options.commit)) throw new PrebuiltReleaseError("mismatch", `${options.commit} is not a commit sha`);
  const { namespace, branch } = options;
  const manifestUrl = bundleManifestUrl({ baseUrl: options.baseUrl, namespace, branch, commit: options.commit });
  const manifest = await fetchManifest(manifestUrl, options.allowLocalBaseUrl === true, options.signal);
  const commit = manifest.commit!;
  if (options.commit && commit !== options.commit) {
    throw new PrebuiltReleaseError("mismatch", `the manifest is for ${commit.slice(0, 12)}, not ${options.commit.slice(0, 12)}`);
  }
  const entry = manifest.platforms?.[platform];
  if (!entry || typeof entry.sha256 !== "string" || !SHA256.test(entry.sha256)) throw new PrebuiltReleaseError("no-platform", `${commit.slice(0, 12)} has no ${platform} build`);
  if (typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) throw new PrebuiltReleaseError("manifest", `the ${platform} entry has no size`);
  if (entry.bytes > MAX_ARCHIVE_BYTES) throw new PrebuiltReleaseError("digest", `the ${platform} archive is over ${MAX_ARCHIVE_BYTES} bytes`);
  const verified = await verifyManifest(manifest, options, platform);
  const statement = verified.statement;
  const sha256 = statement.platforms[platform]!.sha256;
  const generation = statement.source.issuedAt;
  const floor: ReleaseFloorToken = { file: options.releaseStateFile, namespace: statement.namespace, branch: statement.branch, keyId: verified.keyId, issuedAt: generation };
  const historyJsonUrl = new URL(`${commit}/history.json`, bundleManifestUrl({ baseUrl: options.baseUrl, namespace, branch, commit: null }).replace(/[^/]+$/, "")).href;
  const bytes: number = entry.bytes;
  const mark: SlotMark = { commit, platform, sha256, bytes, tree: statement.tree, generation, at: Date.now() };
  return {
    platform,
    manifestUrl,
    commit,
    entry,
    bytes,
    verified,
    statement,
    sha256,
    generation,
    floor,
    mark,
    historyJsonUrl: manifest.history ? historyJsonUrl : null,
    historySha256: statement.history?.sha256 ?? null,
  };
};

/**
 * A release's signed manifest only (a few KB; the archive is never downloaded): what it is, its history pack and its
 * floor. With adoptSlotDir, says whether that folder holds it, and marks a slot a launcher unpacked without a mark, so
 * the running release is never downloaded again (or its folder replaced) only to learn what it is.
 */
export const inspectPrebuiltRelease = async (options: FetchPrebuiltOptions & { adoptSlotDir?: string | null }): Promise<InspectedRelease> => {
  const found = await loadRelease(options);
  const { floor } = found;
  const adopted = options.adoptSlotDir ? await adoptSlot(options.adoptSlotDir, found.mark, options.log) : null;
  return {
    commit: found.commit,
    tree: found.statement.tree,
    generation: found.generation,
    keyId: found.verified.keyId,
    platform: found.platform,
    sha256: found.sha256,
    bytes: found.bytes,
    floor,
    raiseFloor: () => raiseReleaseFloor(floor.file, floor.namespace, floor.branch, floor.keyId, floor.issuedAt),
    historyJsonUrl: found.historyJsonUrl,
    historySha256: found.historySha256,
    adopted,
  };
};

type LoadedRelease = Awaited<ReturnType<typeof loadRelease>>;
const stageLoadedEngine = async (options: FetchPrebuiltOptions, loaded: LoadedRelease, delta?: DeltaPlan) => {
  const { platform, statement, entry } = loaded;
  const { installRoot, signal, log } = options;
  const allowLocal = options.allowLocalBaseUrl === true;
  let engine: StagedEngine | null = null;
  const signedEngine = statement.platforms[platform]?.engine ?? null;
  const pinned = signedEngine ? { version: signedEngine.version, sha256: signedEngine.sha256, member: signedEngine.member ?? null } : null;
  if (pinned && options.stageEngine !== false) {
    const url = entry.engine?.url;
    if (!url) throw new PrebuiltReleaseError("engine", `the ${platform} entry pins stella-engine ${pinned.version} with nowhere to get it`);
    // The bundle names its macOS app outside the signed statement (only the archive's bytes are signed), so it is
    // taken only from the entry that names the signed version and archive.
    const sameEntry = entry.engine?.version === pinned.version && entry.engine?.sha256?.toLowerCase() === pinned.sha256.toLowerCase();
    const app = sameEntry && typeof entry.engine?.app === "string" ? entry.engine.app : null;
    const plan = app || pinned.member ? delta : undefined;
    engine = await stageReleaseEngine({ plan, runtimesDir: options.runtimesDir ?? path.join(installRoot, "runtimes"), ...pinned, app, url, allowLocal, signal, log });
  }
  return engine;
};

/** A synced change can carry a published engine even when its own scripts aren't trusted. Read only its
 * requested pin; the channel signature, ratchet, archive URL and extraction instructions come from the
 * release, never the fork. Don't activate the release, raise its floor or start the binary here. */
export const stageMatchingReleaseEngine = async (options: FetchPrebuiltOptions, launcher: string): Promise<StagedEngine | null> => {
  const requested = (JSON.parse(launcher) as { stellaEngine?: { version?: string; assets?: Record<string, ManifestEngine> } }).stellaEngine;
  if (!requested?.version) return null;
  const loaded = await loadRelease(options);
  const pin = loaded.statement.platforms[loaded.platform]?.engine;
  const asset = requested.assets?.[loaded.platform];
  if (!pin || pin.version !== requested.version || pin.sha256 !== asset?.sha256 || (pin.member ?? null) !== (asset.member ?? null)) return null;
  return stageLoadedEngine(options, loaded);
};
type DeltaPlans = { app?: DeltaPlan; engine?: DeltaPlan };
const MAX_DELTA_STEPS = 6;

// One immutable edge per published release. Walk backwards by signed commit,
// not by version arithmetic, and never execute or activate intermediate builds.
// A long gap, a first install or an incomplete chain takes the full archive.
const deltaPlans = async (options: FetchPrebuiltOptions, target: LoadedRelease): Promise<DeltaPlans> => {
  const { platform, statement, bytes } = target;
  const { baseCommit, installRoot } = options;
  if (!baseCommit || !isReleaseCommit(baseCommit) || baseCommit === target.commit) return {};
  const app: DeltaStep[] = [];
  const engine: DeltaStep[] = [];
  let version = statement.platforms[platform]?.engine?.version;
  let zipBytes = 0;
  let release = target;
  let total = 0;
  for (let i = 0; i < MAX_DELTA_STEPS; i++) {
    const delta = release.statement.deltas?.[platform];
    if (!delta || delta.app.tarBytes > MAX_ARCHIVE_BYTES) return {};
    total += delta.app.bytes;
    if (total >= bytes) return {};
    const catalog = bundleManifestUrl({ ...options, commit: release.commit });
    const step = (d: ReleaseDelta) => ({ url: new URL(`delta-${d.sha256}.zst`, catalog).href, delta: d });
    app.unshift(step(delta.app));
    const pin = release.statement.platforms[platform]?.engine;
    // Even a re-publish under the same version must end at this exact ZIP.
    const matches = pin && pin.version === version && (engine.length > 0 || pin.sha256 === statement.platforms[platform]?.engine?.sha256);
    if (delta.engine && matches && delta.engine.tarBytes <= MAX_ARCHIVE_BYTES) {
      if (!engine.length) zipBytes = delta.engine.zipBytes;
      engine.unshift(step(delta.engine));
      version = delta.engine.baseVersion;
    }
    if (delta.from === baseCommit) {
      const plans: { app: DeltaPlan; engine?: DeltaPlan } = { app: { base: releaseSlotDir(installRoot, baseCommit), steps: app } };
      if (version && engine.length && engine.reduce((n, s) => n + s.delta.bytes, 0) < zipBytes) {
        plans.engine = { base: path.join(options.runtimesDir ?? path.join(installRoot, "runtimes"), `stella-engine-${version}`), steps: engine };
      }
      return plans;
    }
    if (i + 1 === MAX_DELTA_STEPS) break;
    const prior = await loadRelease({ ...options, commit: delta.from, expectedGeneration: null, expectedTree: null });
    if (prior.generation >= release.generation) return {};
    release = prior;
  }
  return {};
};

const unpackDelta = (signal?: AbortSignal) => async (tar: string, into: string) => {
  const result = await runQuiet(tarBinary(), ["-xf", tar, "-C", into], undefined, signal);
  if (result.code !== 0) throw new Error(`delta tar exited ${result.code}: ${result.stderr.trim().slice(-300)}`);
};

/** Downloads, verifies and unpacks a signed prebuilt release into <installRoot>/releases/<commit> (see the top of the file). */
export const fetchAndStagePrebuiltRelease = async (options: FetchPrebuiltOptions): Promise<StagedPrebuiltRelease> => {
  const { installRoot, signal, log } = options;
  const allowLocal = options.allowLocalBaseUrl === true;
  const loaded = await loadRelease(options);
  const { platform, manifestUrl, commit, entry, bytes, verified, statement, sha256, generation, floor } = loaded;

  const releases = releasesDirOf(installRoot);
  await fs.mkdir(releases, { recursive: true });
  const slotDir = releaseSlotDir(installRoot, commit);
  const reusedSlot = await adoptSlot(slotDir, loaded.mark, log);
  const plans: DeltaPlans = reusedSlot ? {} : await deltaPlans(options, loaded).catch((error: unknown) => {
    signal?.throwIfAborted();
    log?.("app-source.delta-unavailable", { reason: error instanceof Error ? error.message : String(error) });
    return {};
  });
  let reused = reusedSlot;
  let resumed = false;
  // Already there (marked, or unpacked by a launcher and marked now): never downloaded again nor replaced.
  if (!reused) {
    const archiveUrl = resolveUrl(entry.url, entry.file, manifestUrl);
    if (!archiveUrl) throw new PrebuiltReleaseError("manifest", `the ${platform} entry names no archive`);
    // The sha256 is what is trusted; the origin rule only keeps the catalog from sending Stella elsewhere.
    if (new URL(archiveUrl).origin !== new URL(manifestUrl).origin) throw new PrebuiltReleaseError("untrusted-url", `the ${platform} archive is not served beside its catalog`);
    const archive = path.join(releases, `.download-${commit}-${platform}-${process.pid}.tar.gz`);
    const staging = path.join(releases, `.staging-${commit}-${process.pid}`);
    try {
      await fs.rm(staging, { recursive: true, force: true });
      try {
        const patched = await tryDeltas({ kind: "app", plan: plans.app, work: `${archive}.work`, staging, unpack: unpackDelta(signal), allowLocal, signal, log });
        if (!patched) {
          // Named by what it must hash to, so a later try (this run's or the next check's) resumes it with a Range request.
          const partialFile = path.join(releases, `.partial-${sha256}.tar.gz`);
          resumed = (await downloadVerified({ url: archiveUrl, file: archive, sha256, bytes, allowLocal, partialFile, signal, log })).resumed;
          await fs.mkdir(staging, { recursive: true });
          const unpacked = await runQuiet(tarBinary(), ["-xzf", archive, "-C", staging], undefined, signal);
          if (unpacked.code !== 0) throw new PrebuiltReleaseError("unpack", `tar exited ${unpacked.code}: ${unpacked.stderr.trim().slice(-300)}`);
        }
      } catch (error) {
        if (error instanceof DownloadError) {
          throw new PrebuiltReleaseError(error.why === "digest" || error.why === "size" ? "digest" : error.why === "untrusted-url" ? "untrusted-url" : error.why === "disk" ? "disk" : "download", error.message);
        }
        throw error;
      }
      const problem = (await slotProblem(staging)) ?? (await escapingLink(staging));
      if (problem) throw new PrebuiltReleaseError("incomplete", `the ${platform} build of ${commit.slice(0, 12)}: ${problem}`);
      const mark: SlotMark = { ...loaded.mark, at: Date.now() };
      await fs.writeFile(path.join(staging, SLOT_MARK), `${JSON.stringify(mark, null, 2)}\n`);
      try {
        await fs.rename(staging, slotDir);
      } catch {
        // Another stage put it there first, or a broken copy is in the way.
        if (markMatches(await readMark(slotDir), commit, platform, sha256) && !(await slotProblem(slotDir))) {
          reused = true;
        } else {
          const trash = path.join(releases, `.trash-${commit}-${process.pid}`);
          await fs.rename(slotDir, trash).catch(() => undefined);
          await fs.rm(trash, { recursive: true, force: true }).catch(() => undefined);
          await fs.rename(staging, slotDir);
        }
      }
      // Windows: the workspace links are junctions, which hold absolute targets, so they are made where the slot
      // stays; made in the staging folder they would point into the folder the rename just took away.
      const linked = await makeReleaseLinks(slotDir);
      if (linked > 0) log?.("app-source.prebuilt-links", { commit: commit.slice(0, 12), links: linked });
    } finally {
      await fs.rm(archive, { force: true }).catch(() => undefined);
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const engine = await stageLoadedEngine(options, loaded, plans.engine);

  log?.("app-source.prebuilt-staged", { commit: commit.slice(0, 12), platform, reused, resumed, keyId: verified.keyId, generation, engine: engine?.version ?? null });
  return {
    commit,
    tree: statement.tree,
    platform,
    slotDir,
    slotPath: releaseSlotPath(commit),
    sha256,
    bytes,
    reused,
    resumed,
    signed: { keyId: verified.keyId, generation, namespace: statement.namespace, branch: statement.branch },
    floor,
    raiseFloor: () => raiseReleaseFloor(floor.file, floor.namespace, floor.branch, floor.keyId, floor.issuedAt),
    engine,
    historyJsonUrl: loaded.historyJsonUrl,
    historySha256: loaded.historySha256,
  };
};

// ---------------------------------------------------------------------------------------------------------------
// The bridge for installs still started by a launcher from before #105 (STELLA_SUPERVISOR_SLOTS unset): those
// launchers always start <installRoot>/app, so the verified slot's files are mirrored into it instead of switching.

export const supervisorStartsSlots = (env: NodeJS.ProcessEnv = process.env) => env.STELLA_SUPERVISOR_SLOTS === "1";

export type MirrorResult = {
  status: "mirrored" | "skipped";
  reason?: string;
  written: number;
  unchanged: number;
  removed: number;
  /** node_modules packages the checkout already had, left as they are. */
  keptPackages: number;
  /** node_modules packages the release carries at another version (or the checkout lacked), replaced whole. */
  replacedPackages: number;
  setAside: { dir: string; files: string[] } | null;
  locksCleared: string[];
  /** HEAD, the index and the upstream ref now name commit, and nothing uncommitted is left (the launcher can sign it). */
  gitAligned: boolean;
  /** The commit HEAD named before (what restore() goes back to). */
  from: string | null;
  /** Puts the checkout back as it was before the mirror (HEAD, files, packages, the person's edits); true when whole. */
  restore?: () => Promise<boolean>;
  /** Drops what restore() would need (the replaced packages' old copies); call once the mirror is kept. */
  finish?: () => Promise<void>;
};

const walkFiles = async (root: string, relative = "", out: string[] = []): Promise<string[]> => {
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  for (const entry of entries) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walkFiles(root, name, out);
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(name);
  }
  return out;
};

const sameFile = async (a: string, b: string) => {
  const [sa, sb] = await Promise.all([fs.lstat(a).catch(() => null), fs.lstat(b).catch(() => null)]);
  if (!sa || !sb) return false;
  if (sa.isSymbolicLink() || sb.isSymbolicLink()) {
    return sa.isSymbolicLink() && sb.isSymbolicLink() && (await fs.readlink(a)) === (await fs.readlink(b));
  }
  if (sa.size !== sb.size || (sa.mode & 0o111) !== (sb.mode & 0o111)) return false;
  const [ba, bb] = await Promise.all([fs.readFile(a), fs.readFile(b)]);
  return ba.equals(bb);
};

/** "…/node_modules/<pkg>" or "…/node_modules/@scope/<pkg>" for a path inside one, else null. */
const packageRootOf = (file: string): string | null => {
  const parts = file.split("/");
  const at = parts.indexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length) return null;
  const length = parts[at + 1]!.startsWith("@") ? at + 3 : at + 2;
  return length <= parts.length - 1 ? parts.slice(0, length).join("/") : null;
};

/** "<name>@<version>" from a package folder's package.json, or null when it has no readable one. */
const packageIdOf = async (folder: string): Promise<string | null> => {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(folder, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return typeof parsed.name === "string" && typeof parsed.version === "string" ? `${parsed.name}@${parsed.version}` : null;
  } catch {
    return null;
  }
};

const gitLines = async (cwd: string, args: string[]) => {
  const result = await gitRaw(cwd, ["--no-optional-locks", ...args], { timeoutMs: 60_000 }).catch(() => null);
  return result && result.code === 0 ? result.stdout.split("\0").filter(Boolean) : null;
};

/**
 * Makes <installRoot>/app hold exactly the verified release in slotDir, with its prebuilt boot bundles, runtime
 * bytecode and early packages, without bun install or a build: .git stays, a node_modules package already installed at
 * the release's name and version stays (another version is replaced whole), the person's edits to files the release
 * changes are kept under .git/stella-set-aside/, as is every untracked file (a folder that is a repository of its own
 * stays where it is, excluded), dead lock files are cleared, and HEAD, the index and the upstream ref are moved to
 * commit, so the launcher that starts app can sign it. Only an install that is plain by proof is mirrored, and only
 * when its git works and commit's history is here (or comes from historyJsonUrl): nothing is written otherwise. The
 * result's restore() puts the checkout back as it was when the caller can't keep it (the launcher wouldn't sign it).
 */
export const mirrorPrebuiltSlotToAppCheckout = async (options: {
  installRoot: string;
  slotDir: string;
  sourceAppDir: string;
  commit: string;
  upstreamBranch: string;
  historyJsonUrl?: string | null;
  historySha256?: string | null;
  allowLocalBaseUrl?: boolean;
  /** Runs once commit's history is here and before anything is written (the launcher signs commit); throwing stops it. */
  beforeWrite?: () => Promise<void> | void;
  signal?: AbortSignal;
  log?: SyncLog;
}): Promise<MirrorResult> => {
  const { installRoot, slotDir, sourceAppDir, commit, upstreamBranch, log } = options;
  const result: MirrorResult = { status: "skipped", written: 0, unchanged: 0, removed: 0, keptPackages: 0, replacedPackages: 0, setAside: null, locksCleared: [], gitAligned: false, from: null };
  const mark = await readMark(slotDir);
  if (!mark || mark.commit !== commit || (await slotProblem(slotDir))) return { ...result, reason: "the slot isn't a verified release" };
  const customization = await classifyInstallCustomization({ installRoot, sourceAppDir, upstreamBranch });
  if (customization.customized) return { ...result, reason: `the install carries its own changes (${customization.reason})` };
  if (!customization.provablyPlain) return { ...result, reason: `whether the install carries its own changes can't be told yet (${customization.reason})` };
  const hasGit = await fs.stat(path.join(sourceAppDir, ".git")).then(() => true, () => false);
  if (!hasGit) return { ...result, reason: "the checkout has no .git" };
  result.locksCleared = (await sweepDeadGitLocks(sourceAppDir, log)).removed;

  // Everything git has to do afterwards must be possible before a file is written: a readable status and HEAD, and the
  // release's history here.
  const status = await gitLines(sourceAppDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const tracked = await gitLines(sourceAppDir, ["ls-files", "-z"]);
  const from = (await gitRaw(sourceAppDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: 30_000 }).catch(() => null))?.stdout.trim() ?? "";
  if (status === null || tracked === null || !isReleaseCommit(from)) return { ...result, reason: "the checkout's git can't be read" };
  result.from = from;
  try {
    await ensureCommitPresent({
      installRoot,
      sourceAppDir,
      targetCommit: commit,
      upstreamBranch,
      historyJsonUrl: options.historyJsonUrl,
      historySha256: options.historySha256,
      allowLocalBaseUrl: options.allowLocalBaseUrl,
      signal: options.signal,
      log,
    });
  } catch (error) {
    return { ...result, reason: `the release's history isn't here: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    await options.beforeWrite?.();
  } catch (error) {
    return { ...result, reason: error instanceof Error ? error.message : String(error) };
  }
  const upstreamRefs = upstreamRefsFor(upstreamBranch);
  const upstreamBefore = new Map<string, string>();
  for (const ref of upstreamRefs) {
    const sha = (await gitRaw(sourceAppDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { timeoutMs: 30_000 }).catch(() => null))?.stdout.trim() ?? "";
    if (isReleaseCommit(sha)) upstreamBefore.set(ref, sha);
  }
  const changed = new Set(status.map((token) => token.slice(3)));
  const trackedBefore = new Set(tracked);

  // The checkout is never a release slot: the slot's markers stay out of it (with the prebuilt marker there it would
  // read as an immutable slot and stop rebuilding its boot bundles after a draft), and an older mirror's is removed.
  await fs.rm(path.join(sourceAppDir, PREBUILT_RELEASE_MARKER), { force: true }).catch(() => undefined);
  const junctions = process.platform === "win32";
  const files: string[] = [];
  for (const file of await walkFiles(slotDir)) {
    if (file === SLOT_MARK || file === PREBUILT_RELEASE_MARKER) continue;
    // Windows: the slot's workspace links are junctions to its own folders; the checkout gets its own (below).
    if (junctions && (await fs.lstat(path.join(slotDir, file)).then((stat) => stat.isSymbolicLink(), () => false))) continue;
    files.push(file);
  }
  const inSlot = new Set(files);
  const keptPackages = new Set<string>();
  const toWrite: string[] = [];
  const toKeep: string[] = [];
  // A package the release carries (node_modules/<pkg>) stays as the checkout has it only when it is the same
  // package at the same version; otherwise (an upgrade, a broken or missing one) it is replaced whole.
  const replacedPackages = new Set<string>();
  for (const file of files) {
    const root = packageRootOf(file);
    if (root) {
      if (keptPackages.has(root) || replacedPackages.has(root)) continue;
      const [mine, theirs] = await Promise.all([packageIdOf(path.join(sourceAppDir, root)), packageIdOf(path.join(slotDir, root))]);
      if (mine && theirs && mine === theirs) keptPackages.add(root);
      else replacedPackages.add(root);
      continue;
    }
    const target = path.join(sourceAppDir, file);
    if (await sameFile(path.join(slotDir, file), target)) {
      result.unchanged += 1;
      continue;
    }
    if (await fs.lstat(target).then(() => true, () => false)) {
      if (changed.has(file)) toKeep.push(file);
    }
    toWrite.push(file);
  }
  const removed = tracked.filter((file) => !inSlot.has(file));
  const removedKept = removed.filter((file) => changed.has(file));
  let asideDir: string | null = null;
  const asideTarget = async () => (asideDir ??= await setAsideRoot(sourceAppDir));
  // What restore() needs: the person's edits (copied), folders moved out of a file's way, the replaced packages' old
  // copies, files the mirror made that the old version doesn't have, and strays moved aside.
  const editsKept: string[] = [];
  const movedFolders: string[] = [];
  const oldPackages: Array<{ target: string; old: string | null }> = [];
  const made: string[] = [];
  let straysMoved: string[] = [];
  if (toKeep.length + removedKept.length > 0) {
    const kept = await setFilesAside(sourceAppDir, await asideTarget(), [...toKeep, ...removedKept], "copy");
    editsKept.push(...kept);
    result.setAside = { dir: asideDir!, files: kept };
    log?.("app-source.mirror-set-aside", { files: kept.length, shown: kept.slice(0, 5).join(", "), to: asideDir });
  }
  const restore = async (): Promise<boolean> => {
    let whole = true;
    const step = async (what: () => Promise<unknown>) => {
      try {
        await what();
      } catch {
        whole = false;
      }
    };
    for (const { target, old } of oldPackages.reverse()) {
      await step(async () => {
        await fs.rm(target, { recursive: true, force: true });
        if (old) await fs.rename(old, target);
      });
    }
    const reset = await gitRaw(sourceAppDir, ["reset", "-q", "--hard", from], { timeoutMs: 120_000 }).catch(() => null);
    if (reset?.code !== 0) whole = false;
    for (const [ref, sha] of upstreamBefore) await step(() => gitRaw(sourceAppDir, ["update-ref", ref, sha], { timeoutMs: 30_000 }));
    for (const file of made) if (!trackedBefore.has(file)) await step(() => fs.rm(path.join(sourceAppDir, file), { force: true }));
    if (asideDir) {
      const dir = asideDir;
      for (const file of movedFolders) await step(() => fs.rename(path.join(dir, file), path.join(sourceAppDir, file)));
      for (const file of straysMoved) await step(async () => {
        await fs.mkdir(path.dirname(path.join(sourceAppDir, file)), { recursive: true });
        await fs.rename(path.join(dir, file), path.join(sourceAppDir, file));
      });
      for (const file of editsKept) await step(() => fs.copyFile(path.join(dir, file), path.join(sourceAppDir, file)));
    }
    if (junctions) await step(() => makeReleaseLinks(sourceAppDir, sourceAppDir));
    log?.("app-source.mirror-restored", { to: from.slice(0, 12), whole });
    return whole;
  };
  const finish = async () => {
    for (const { old } of oldPackages) if (old) await fs.rm(old, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    for (const root of replacedPackages) {
      const target = path.join(sourceAppDir, root);
      const temp = `${target}.stella-mirror-${process.pid}.tmp`;
      const old = `${target}.stella-mirror-${process.pid}.old`;
      await fs.rm(temp, { recursive: true, force: true });
      await fs.rm(old, { recursive: true, force: true });
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.cp(path.join(slotDir, root), temp, { recursive: true, verbatimSymlinks: true });
      const had = await fs.rename(target, old).then(() => true, () => false);
      try {
        await fs.rename(temp, target);
      } catch (error) {
        if (had) await fs.rename(old, target).catch(() => undefined);
        await fs.rm(temp, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      oldPackages.push({ target, old: had ? old : null });
    }
    result.replacedPackages = replacedPackages.size;
    for (const file of toWrite) {
      const from = path.join(slotDir, file);
      const target = path.join(sourceAppDir, file);
      const temp = `${target}.stella-mirror-${process.pid}.tmp`;
      await fs.mkdir(path.dirname(target), { recursive: true });
      const stat = await fs.lstat(from);
      if (stat.isSymbolicLink()) await fs.symlink(await fs.readlink(from), temp);
      else await fs.copyFile(from, temp);
      // A folder where the release has a file (or the other way round) goes aside whole first.
      const there = await fs.lstat(target).catch(() => null);
      if (there?.isDirectory()) {
        movedFolders.push(...(await setFilesAside(sourceAppDir, await asideTarget(), [file], "move")));
      }
      await fs.rename(temp, target);
      made.push(file);
      result.written += 1;
    }
    for (const file of removed) {
      if (await fs.rm(path.join(sourceAppDir, file), { force: true }).then(() => true, () => false)) result.removed += 1;
    }
    result.keptPackages = keptPackages.size;
    if (junctions) await makeReleaseLinks(slotDir, sourceAppDir);

    const steps: string[][] = [
      ...upstreamRefs.map((upstreamRef) => ["update-ref", "-m", "stella: the release this install runs", upstreamRef, commit]),
      ["reset", "-q", "--mixed", commit],
    ];
    let ok = true;
    for (const step of steps) ok = ok && (await gitRaw(sourceAppDir, step, { timeoutMs: 120_000 })).code === 0;
    if (ok) await gitRaw(sourceAppDir, ["update-index", "-q", "--refresh"], { timeoutMs: 120_000 });
    // The launcher signs only a checkout with nothing uncommitted (source_keeper.c sk_sign_head): strays go aside too,
    // a repository of someone's own stays (excluded).
    if (ok) {
      const strays = await setUntrackedAside(sourceAppDir, asideTarget, log);
      straysMoved = strays?.files ?? [];
      if (straysMoved.length > 0) log?.("app-source.mirror-strays-set-aside", { files: straysMoved.length, shown: straysMoved.slice(0, 5).join(", "), to: asideDir });
      const left = await gitLines(sourceAppDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      ok = strays !== null && left !== null && left.length === 0;
      if (!ok) log?.("app-source.mirror-not-clean", { left: (left ?? ["(git status failed)"]).slice(0, 5).join(", ") });
    }
    if (ok && asideDir && !result.setAside) result.setAside = { dir: asideDir, files: straysMoved };
    else if (ok && result.setAside) result.setAside.files.push(...straysMoved);
    result.gitAligned = ok;
    log?.("app-source.mirror-git", { aligned: ok });
  } catch (error) {
    log?.("app-source.mirror-failed", { message: error instanceof Error ? error.message : String(error) });
    await restore();
    return { ...result, status: "skipped", reason: `the release couldn't be put in place: ${error instanceof Error ? error.message : String(error)}` };
  }
  result.status = "mirrored";
  result.restore = restore;
  result.finish = finish;
  log?.("app-source.mirrored", { commit: commit.slice(0, 12), written: result.written, removed: result.removed, unchanged: result.unchanged });
  return result;
};
