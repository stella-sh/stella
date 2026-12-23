import { spawn } from "node:child_process";
import { createReadStream, promises as fs } from "node:fs";
import { constants, setPriority } from "node:os";
import path from "node:path";
import { noteChild } from "@stella/node-shared/app-source/child-scope.js";
import { gitRaw, isDraftName } from "@stella/node-shared/app-source/git.js";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";
import { installSetArgs } from "../../../../desktop/scripts/lib/install-set.mjs";
import { classifyInstallCustomization, type InstallCustomization } from "./customization-classifier.js";
import { readReleaseSlots, APP_CHECKOUT_PATH } from "./release-slots.js";
import { durableWrite } from "./release-signature.js";
import {
  downloadVerified,
  gitDirsOf,
  isTrustedReleaseUrl,
  setAsideRoot,
  setFilesAside,
  setUntrackedAside,
  sweepDeadGitLocks,
  type SyncLog,
} from "./source-hygiene.js";
import { releaseFetch } from "./release-fetch.js";

/**
 * Keeps <installRoot>/app, the checkout every install keeps, at the release the install runs (release-slots.ts),
 * in the background, so changing Stella (modify-stella) starts from exactly the running code at once. The person's
 * things are never lost on the way: drafts (refs/heads/draft/*), change tags, fork refs and Stella's own refs stay
 * as they are, edited and stray files are set aside under .git/stella-set-aside/<time>/, and a .git
 * that can't be read is set aside whole before a clean one is built from the release's history pack. An install
 * that carries its own changes is never synced (customization-classifier.ts).
 */

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const UPSTREAM_REF_PREFIX = "refs/remotes/stella-upstream/";
/** Where a checkout keeps the release it follows: stella-upstream/main (every launcher and the app read it), and
 * stella-upstream/<branch> too when the branch has another name. */
export const upstreamRefsFor = (upstreamBranch: string): string[] =>
  upstreamBranch === "main" ? [`${UPSTREAM_REF_PREFIX}main`] : [`${UPSTREAM_REF_PREFIX}main`, `${UPSTREAM_REF_PREFIX}${upstreamBranch}`];
/** Refs a sync never moves; it checks they are all still where they were afterwards. */
export const PRESERVED_REF_PREFIXES = ["refs/heads/draft/", "refs/tags/stella-change/", "refs/remotes/stella-fork/", "refs/stella/"] as const;
const SYNC_RECORD = "stella-source-sync.json";
const STELLA_GIT_RECORDS = /^(?:stella-|app-release-)/;
const GIT_STEP_MS = 120_000;
const DEPS_INSTALL_MS = 20 * 60_000;

export type SourceSyncResult = {
  status: "synced" | "already" | "skipped" | "failed";
  reason?: string;
  head: string | null;
  locksCleared: string[];
  setAside: { dir: string; files: string[] } | null;
  repairedHead: boolean;
  rebuiltGit: boolean;
  fetched: "present" | "history" | "upstream" | null;
  preservedRefs: number;
  refsChanged: string[];
  deps: "unchanged" | "warmed" | "failed" | "skipped";
  /** Whether running it again later can help: once the release is known-good, or after a while. */
  retry?: "known-good" | "later";
};

export type SourceSyncOptions = {
  installRoot: string;
  sourceAppDir: string;
  targetCommit: string;
  /** The slot the install runs targetCommit from (checked to hold it; the sync itself reads git). */
  releaseSlotDir?: string | null;
  /** The release's history.json (app-bundles/<ns>/<commit>/history.json): its pack holds targetCommit's history. */
  historyJsonUrl?: string | null;
  /** The pack's sha256 from the signed bundle statement; when given the pack must match it. */
  historySha256?: string | null;
  /** Resolve credentials only when a checkout with a configured remote needs a new commit. */
  resolveUpstream?: () => Promise<{ remote: string; gitEnv?: NodeJS.ProcessEnv } | null>;
  upstreamUrl?: string | null;
  upstreamBranch: string;
  /** Environment for git talking to upstreamUrl (its token header). */
  gitEnv?: NodeJS.ProcessEnv;
  installDepsInBackground?: boolean;
  /** The Bun that installs node_modules (default: the one Stella's tools use). */
  bunPath?: string;
  allowLocalBaseUrl?: boolean;
  /** Called before an unreadable .git is set aside to be rebuilt: whatever holds it open (a git watch) lets go of it. */
  beforeRebuildGit?: () => Promise<void> | void;
  signal?: AbortSignal;
  log?: SyncLog;
};

class SyncStop extends Error {
  constructor(
    readonly status: "skipped" | "failed",
    readonly reason: string,
    readonly retry?: "known-good" | "later",
  ) {
    super(reason);
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const gitOk = async (cwd: string, args: string[], options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) => {
  const result = await gitRaw(cwd, args, { timeoutMs: options.timeoutMs ?? GIT_STEP_MS, signal: options.signal, env: options.env });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(-300)}`);
  return result.stdout;
};

const readable = async (sourceAppDir: string, signal?: AbortSignal) => {
  const head = await gitRaw(sourceAppDir, ["--no-optional-locks", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: 30_000, signal });
  const status = await gitRaw(sourceAppDir, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=no"], { timeoutMs: 60_000, signal });
  return head.code === 0 && COMMIT.test(head.stdout.trim()) && status.code === 0;
};

/** Every ref under the preserved prefixes and its value, read by git. */
const preservedRefs = async (sourceAppDir: string): Promise<Map<string, string>> => {
  const listed = await gitRaw(sourceAppDir, ["for-each-ref", "--format=%(refname) %(objectname)", ...PRESERVED_REF_PREFIXES], { timeoutMs: 30_000 });
  const refs = new Map<string, string>();
  if (listed.code !== 0) return refs;
  for (const line of listed.stdout.split("\n")) {
    const [name, sha] = line.trim().split(" ");
    if (name && sha) refs.set(name, sha);
  }
  return refs;
};

/** Refs readable straight from a broken repository's files (loose refs, then packed-refs). */
const readRefsFromFiles = async (commonDir: string): Promise<Map<string, string>> => {
  const refs = new Map<string, string>();
  const packed = await fs.readFile(path.join(commonDir, "packed-refs"), "utf8").catch(() => "");
  for (const line of packed.split("\n")) {
    const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (refs\/\S+)$/.exec(line.trim());
    if (match && PRESERVED_REF_PREFIXES.some((prefix) => match[2]!.startsWith(prefix))) refs.set(match[2]!, match[1]!);
  }
  const walk = async (relative: string) => {
    const entries = await fs.readdir(path.join(commonDir, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile() && !entry.name.endsWith(".lock")) {
        const sha = (await fs.readFile(path.join(commonDir, name), "utf8").catch(() => "")).trim();
        if (COMMIT.test(sha)) refs.set(name, sha);
      }
    }
  };
  for (const prefix of PRESERVED_REF_PREFIXES) await walk(prefix.replace(/\/$/, ""));
  return refs;
};

/** A HEAD file git can't read (empty, garbage) rewritten to point at a branch the repository has. */
const repairHeadFile = async (sourceAppDir: string, branch: string, log?: SyncLog): Promise<boolean> => {
  const dirs = await gitDirsOf(sourceAppDir);
  if (!dirs) return false;
  const file = path.join(dirs.gitDir, "HEAD");
  const text = await fs.readFile(file, "utf8").catch(() => null);
  if (text !== null && (/^ref: refs\/heads\/\S+\n?$/.test(text) || /^[0-9a-f]{40}(?:[0-9a-f]{24})?\n?$/.test(text))) return false;
  const has = async (name: string) =>
    (await fs.stat(path.join(dirs.commonDir, "refs", "heads", name)).then(() => true, () => false)) ||
    (await fs.readFile(path.join(dirs.commonDir, "packed-refs"), "utf8").catch(() => "")).includes(` refs/heads/${name}\n`);
  const named = (await has(branch)) ? branch : (await has("main")) ? "main" : branch;
  await durableWrite(file, `ref: refs/heads/${named}\n`);
  log?.("app-source.sync-head-repaired", { branch: named, was: (text ?? "").slice(0, 40) });
  return true;
};

type HistoryEntry = { url: string; sha256: string; bytes?: number };

const historyEntryOf = async (options: SourceSyncOptions): Promise<HistoryEntry | null> => {
  const url = options.historyJsonUrl;
  if (!url) return null;
  if (!isTrustedReleaseUrl(url, options.allowLocalBaseUrl)) throw new Error(`${url} is not on a Stella release origin`);
  const response = await releaseFetch(url, { signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const entry = (await response.json()) as Partial<HistoryEntry> & { file?: string };
  const sha256 = typeof entry.sha256 === "string" ? entry.sha256.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`${url} names no sha256`);
  if (options.historySha256 && options.historySha256.toLowerCase() !== sha256) throw new Error(`${url} isn't the history the release signs`);
  const packUrl = typeof entry.url === "string" ? entry.url : typeof entry.file === "string" ? new URL(entry.file, url).href : "";
  if (!packUrl) throw new Error(`${url} names no pack`);
  return { url: packUrl, sha256, bytes: typeof entry.bytes === "number" ? entry.bytes : undefined };
};

/** Indexes a verified history pack into sourceAppDir's repository, at low priority. */
const indexPack = async (sourceAppDir: string, pack: string, signal?: AbortSignal) => {
  const child = spawn(process.env.STELLA_GIT_BIN?.trim() || "git", ["index-pack", "--stdin"], {
    cwd: sourceAppDir,
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
    ...(signal ? { signal } : {}),
  });
  noteChild(child.pid, child);
  if (child.pid) {
    try {
      setPriority(child.pid, constants.priority.PRIORITY_LOW);
    } catch {}
  }
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.stdin?.on("error", () => undefined);
  createReadStream(pack).pipe(child.stdin!);
  const code = await new Promise<number>((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (exit) => resolve(exit ?? -1));
  });
  if (code !== 0) throw new Error(`git index-pack exited ${code}: ${stderr.trim().slice(-300)}`);
};

const fetchHistoryPack = async (options: SourceSyncOptions, entry: HistoryEntry) => {
  const dirs = await gitDirsOf(options.sourceAppDir);
  if (!dirs) throw new Error("no .git to put the history in");
  const pack = path.join(dirs.commonDir, `stella-history-${process.pid}.pack`);
  try {
    await downloadVerified({
      url: entry.url,
      file: pack,
      sha256: entry.sha256,
      bytes: entry.bytes ?? null,
      allowLocal: options.allowLocalBaseUrl,
      signal: options.signal,
      log: options.log,
    });
    await indexPack(options.sourceAppDir, pack, options.signal);
  } finally {
    await fs.rm(pack, { force: true }).catch(() => undefined);
  }
};

const hasCommit = async (sourceAppDir: string, commit: string) =>
  (await gitRaw(sourceAppDir, ["cat-file", "-e", `${commit}^{commit}`], { timeoutMs: 30_000 })).code === 0;

// Git trusts the boundary advertised in negotiation. A damaged checkout can still have the commit but lack
// trees, blobs or ancestors. Check connectivity before relying on it, including on a retry after a failed fetch.
const hasReleaseHistory = async ({ sourceAppDir, targetCommit, signal }: SourceSyncOptions) => {
  const checked = await gitRaw(sourceAppDir, ["rev-list", "--quiet", "--objects", "--missing=error", `${targetCommit}^{commit}`], {
    timeoutMs: GIT_STEP_MS, signal, background: true,
  });
  return checked.code === 0;
};

/** Existing checkouts fetch only the difference. Empty and rebuilt ones start with the signed history pack. */
export const ensureCommitPresent = async (options: SourceSyncOptions): Promise<"present" | "history" | "upstream"> => {
  const { sourceAppDir, targetCommit, signal } = options;
  if (await hasReleaseHistory(options)) return "present";
  const problems: string[] = [];
  // Negotiate from the tracked releases alone: with every local ref, Artifacts can see only drafts and
  // unrelated notes in the first round and send all of history (see AppSourceService.fetchArtifacts).
  const listed = options.upstreamUrl || options.resolveUpstream
    ? await gitRaw(sourceAppDir, ["for-each-ref", "--format=%(objectname)", ...upstreamRefsFor(options.upstreamBranch)], { signal }).catch(() => null)
    : null;
  const tips = listed?.code === 0 ? [...new Set(listed.stdout.split("\n").filter((sha) => COMMIT.test(sha)))] : [];
  const tryUpstream = async () => {
    if (signal?.aborted) return false;
    try {
      const upstream = options.upstreamUrl
        ? { remote: options.upstreamUrl, gitEnv: options.gitEnv }
        : await options.resolveUpstream?.();
      if (!upstream) return false;
      // Only objects for the exact release, never a moving branch. No destination ref, tags or submodules.
      const fetched = await gitRaw(sourceAppDir, [
        "-c", "fetch.fsckObjects=true", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
        ...tips.map((tip) => `--negotiation-tip=${tip}`), "--", upstream.remote, targetCommit,
      ], { timeoutMs: tips.length ? GIT_STEP_MS : 10 * 60_000, signal, env: upstream.gitEnv, background: true });
      if (fetched.code !== 0) throw new Error(fetched.stderr.trim().slice(-200) || `git fetch exited ${fetched.code}`);
      if (await hasReleaseHistory(options)) return true;
      problems.push("the fetch didn't complete the release history");
    } catch (error) {
      problems.push(`fetch: ${errorMessage(error)}`);
    }
    return false;
  };
  if (tips.length && await tryUpstream()) return "upstream";
  if (signal?.aborted) throw new SyncStop("skipped", "aborted");
  try {
    const entry = await historyEntryOf(options);
    if (entry) {
      await fetchHistoryPack(options, entry);
      if (await hasReleaseHistory(options)) return "history";
      problems.push("the history pack doesn't hold it");
    }
  } catch (error) {
    problems.push(errorMessage(error));
  }
  if (!tips.length && await tryUpstream()) return "upstream";
  throw new SyncStop("failed", `${targetCommit.slice(0, 12)} isn't here and couldn't be fetched (${problems.join("; ") || "no history source"})`, "later");
};

/** What Windows answers for a folder something still has open (a watch, Defender, a shell's working directory). */
const isLocked = (error: unknown) => ["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");
const RENAME_RETRY_MS = [50, 150, 300, 600];

/** fs.rename, tried again while Windows is still letting go of the folder (handles closing, a scan finishing). */
const renameRetrying = async (from: string, to: string) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const wait = RENAME_RETRY_MS[attempt];
      if (wait === undefined || !isLocked(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
};

/** Removes everything inside dir; a folder something still has open is emptied and stays (git init takes it as it is). */
const emptyFolder = async (dir: string): Promise<void> => {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    try {
      await fs.rm(at, { recursive: true, force: true });
    } catch (error) {
      if (!isLocked(error) || !entry.isDirectory()) throw error;
      await emptyFolder(at);
    }
  }
};

/** Puts the set-aside copy back into a .git folder that can't be moved: emptied, then filled from the copy. */
const restoreInPlace = async (dotGit: string, copy: string) => {
  await fs.mkdir(dotGit, { recursive: true });
  await emptyFolder(dotGit);
  for (const name of await fs.readdir(copy)) await fs.cp(path.join(copy, name), path.join(dotGit, name), { recursive: true });
  await fs.rm(copy, { recursive: true, force: true });
};

/**
 * Replaces a .git nothing can read with a clean one holding the release's history: Stella's records in it
 * (stella-*, app-release-*) and every readable draft, change tag, fork and Stella ref move over, and the old
 * folder is kept whole under the new .git/stella-set-aside/<time>/broken-git.
 */
const rebuildGit = async (options: SourceSyncOptions) => {
  const { sourceAppDir, upstreamBranch, log } = options;
  const dirs = await gitDirsOf(sourceAppDir);
  const oldDotGit = path.join(sourceAppDir, ".git");
  const isFolder = await fs.stat(oldDotGit).then((stat) => stat.isDirectory(), () => false);
  if (dirs && dirs.gitDir !== oldDotGit) throw new SyncStop("skipped", "the checkout is a worktree of another repository");
  const saved = isFolder ? await readRefsFromFiles(oldDotGit) : new Map<string, string>();
  const broken = path.join(sourceAppDir, `.git-broken-${Date.now()}-${process.pid}`);
  // A .git that can't be moved (Windows: something outside Stella has a folder in it open) is copied aside instead,
  // then emptied and initialized where it is.
  let evacuatedInPlace = false;
  if (await fs.stat(oldDotGit).then(() => true, () => false)) {
    await Promise.resolve(options.beforeRebuildGit?.()).catch((error: unknown) =>
      log?.("app-source.sync-before-rebuild-failed", { message: errorMessage(error) }),
    );
    try {
      await renameRetrying(oldDotGit, broken);
    } catch (error) {
      if (!isFolder || !isLocked(error)) throw error;
      try {
        await fs.cp(oldDotGit, broken, { recursive: true });
      } catch (copyError) {
        await fs.rm(broken, { recursive: true, force: true }).catch(() => undefined);
        throw copyError;
      }
      evacuatedInPlace = true;
      log?.("app-source.sync-git-evacuated-in-place", { why: (error as NodeJS.ErrnoException).code ?? errorMessage(error) });
    }
  }
  try {
    if (evacuatedInPlace) await emptyFolder(oldDotGit);
    await gitOk(sourceAppDir, ["init", "-q", `--initial-branch=${upstreamBranch}`]);
    const records = isFolder ? await fs.readdir(broken).catch(() => [] as string[]) : [];
    for (const name of records) {
      // Copied, not moved: the old folder stays whole for going back to when the rebuild doesn't finish.
      if (STELLA_GIT_RECORDS.test(name)) await fs.cp(path.join(broken, name), path.join(oldDotGit, name), { recursive: true }).catch(() => undefined);
    }
    const oldConfig = path.join(broken, "config");
    const configReadable = isFolder && (await gitRaw(sourceAppDir, ["config", "-f", oldConfig, "--list"], { timeoutMs: 10_000 })).code === 0;
    const remote = configReadable ? (await gitRaw(sourceAppDir, ["config", "-f", oldConfig, "--get", "remote.stella-upstream.url"])).stdout.trim() : "";
    if (remote || options.upstreamUrl) await gitOk(sourceAppDir, ["remote", "add", "stella-upstream", remote || options.upstreamUrl!]);
    const fetched = await ensureCommitPresent(options);
    const missing: string[] = [];
    for (const [ref, sha] of saved) {
      if (!(await hasCommit(sourceAppDir, sha))) missing.push(ref);
    }
    if (missing.length > 0 && isFolder) {
      // Keep the release reachable in the new repository while repacking: HEAD is still unborn, and a draft
      // based on an older release won't retain the new commit. Otherwise repack drops the pack we just fetched.
      await gitOk(sourceAppDir, ["update-ref", upstreamRefsFor(upstreamBranch)[0]!, options.targetCommit]);
      // Commits only the old repository had (a draft's own work): borrowed through an alternate, then copied in.
      const alternates = path.join(oldDotGit, "objects", "info", "alternates");
      await fs.mkdir(path.dirname(alternates), { recursive: true });
      await fs.writeFile(alternates, `${path.join(broken, "objects")}\n`);
      try {
        for (const [ref, sha] of saved) {
          if ((await gitRaw(sourceAppDir, ["cat-file", "-e", `${sha}^{commit}`])).code === 0) {
            await gitRaw(sourceAppDir, ["update-ref", ref, sha]);
          }
        }
        const packed = await gitRaw(sourceAppDir, ["repack", "-a", "-d", "-q"], { timeoutMs: 10 * 60_000, background: true });
        if (packed.code !== 0) throw new Error(`git repack failed: ${packed.stderr.trim().slice(-300)}`);
      } finally {
        await fs.rm(alternates, { force: true }).catch(() => undefined);
      }
    }
    let restored = 0;
    for (const [ref, sha] of saved) {
      if (await hasCommit(sourceAppDir, sha)) {
        if ((await gitRaw(sourceAppDir, ["update-ref", ref, sha])).code === 0) restored += 1;
      }
    }
    const aside = await setAsideRoot(sourceAppDir);
    await fs.rename(broken, path.join(aside, "broken-git")).catch(async () => {
      await fs.cp(broken, path.join(aside, "broken-git"), { recursive: true }).catch(() => undefined);
      await fs.rm(broken, { recursive: true, force: true }).catch(() => undefined);
    });
    log?.("app-source.sync-git-rebuilt", { refs: saved.size, restored, keptAt: aside });
    return fetched;
  } catch (error) {
    // Nothing usable came of it: the old folder goes back as it was, and with none before, the new empty one goes (a
    // repository with no commits would otherwise stay behind as the checkout).
    if (await fs.stat(broken).then(() => true, () => false)) {
      let swappedBack = false;
      if (!evacuatedInPlace) {
        try {
          await fs.rm(oldDotGit, { recursive: true, force: true });
          await fs.rename(broken, oldDotGit);
          swappedBack = true;
        } catch (putBackError) {
          if (!isLocked(putBackError)) throw error;
        }
      }
      // The folder can't be swapped back (or never moved): the copy goes back into it.
      if (!swappedBack) await restoreInPlace(oldDotGit, broken).catch(() => undefined);
    } else if (!isFolder) {
      await fs.rm(oldDotGit, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
};

/**
 * The checkout's stella-upstream remote, when it has none yet (a fresh install's first checkout, or one rebuilt with no
 * remote to keep), and its release branch tracking it, so the app's fetches and the launchers find the upstream.
 */
const ensureUpstreamRemote = async (sourceAppDir: string, upstreamUrl: string, upstreamBranch: string, log?: SyncLog) => {
  const config = async (key: string) => (await gitRaw(sourceAppDir, ["config", "--get", key])).stdout.trim();
  if (!(await config("remote.stella-upstream.url"))) {
    if (await config("remote.stella-upstream.fetch")) await gitOk(sourceAppDir, ["config", "remote.stella-upstream.url", upstreamUrl]);
    else await gitOk(sourceAppDir, ["remote", "add", "stella-upstream", upstreamUrl]);
    log?.("app-source.sync-upstream-remote", { branch: upstreamBranch });
  }
  if (!(await config(`branch.${upstreamBranch}.remote`))) await gitOk(sourceAppDir, ["config", `branch.${upstreamBranch}.remote`, "stella-upstream"]);
  if (!(await config(`branch.${upstreamBranch}.merge`))) await gitOk(sourceAppDir, ["config", `branch.${upstreamBranch}.merge`, `refs/heads/${upstreamBranch}`]);
};

type StatusEntry = { code: string; file: string };

const statusEntries = async (sourceAppDir: string, signal?: AbortSignal): Promise<StatusEntry[]> => {
  const out = await gitOk(sourceAppDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], { signal });
  const tokens = out.split("\0").filter(Boolean);
  return tokens.map((token) => ({ code: token.slice(0, 2), file: token.slice(3) }));
};

/**
 * The person's edits to tracked files, and every untracked file (not ignored), kept under set-aside. Not only the
 * strays where targetCommit puts something: the launcher signs only a checkout with nothing uncommitted in it
 * (source_keeper.c sk_sign_head), and a checkout it hasn't signed takes no draft (launcher-client.ts
 * assertHeadSigned), so one stray file anywhere would keep every change of the person's out for good.
 */
const quarantine = async (options: SourceSyncOptions): Promise<{ dir: string; files: string[] } | null> => {
  const { sourceAppDir, signal } = options;
  const entries = await statusEntries(sourceAppDir, signal);
  if (entries.length === 0) return null;
  const edited = entries.filter((entry) => entry.code !== "??" && entry.code !== "!!" && !entry.code.includes("D")).map((entry) => entry.file);
  const strays = entries.filter((entry) => entry.code === "??").map((entry) => entry.file);
  if (edited.length === 0 && strays.length === 0) return null;
  let dir: string | null = null;
  const target = async () => (dir ??= await setAsideRoot(sourceAppDir));
  const files = edited.length > 0 ? await setFilesAside(sourceAppDir, await target(), edited, "copy") : [];
  // Strays move aside; a folder that is a repository of its own stays where it is (excluded instead).
  if (strays.length > 0) files.push(...((await setUntrackedAside(sourceAppDir, target, options.log))?.files ?? []));
  if (!dir) return null;
  options.log?.("app-source.sync-set-aside", { files: files.length, shown: files.slice(0, 5).join(", "), to: dir });
  return { dir, files };
};

const runBun = async (bun: string, args: string[], cwd: string, signal?: AbortSignal): Promise<number> => {
  const child = spawn(bun, args, { cwd, stdio: "ignore", windowsHide: true, ...(signal ? { signal } : {}) });
  noteChild(child.pid, child);
  if (child.pid) {
    try {
      setPriority(child.pid, constants.priority.PRIORITY_LOW);
    } catch {}
  }
  const timer = setTimeout(() => child.kill(), DEPS_INSTALL_MS);
  try {
    return await new Promise<number>((resolve) => {
      child.once("error", () => resolve(-1));
      child.once("close", (code) => resolve(code ?? -1));
    });
  } finally {
    clearTimeout(timer);
  }
};

type SyncRecord = { commit: string; bunLock: string | null; at: number };

const readRecord = async (commonDir: string): Promise<SyncRecord | null> => {
  try {
    const value = JSON.parse(await fs.readFile(path.join(commonDir, SYNC_RECORD), "utf8")) as SyncRecord;
    return typeof value?.commit === "string" ? value : null;
  } catch {
    return null;
  }
};

const syncing = new Map<string, Promise<SourceSyncResult>>();

/**
 * Brings sourceAppDir to targetCommit (see the top of the file). Runs one at a time per checkout and never
 * throws: what stopped it is the result's reason.
 */
export const syncLocalSourceToRelease = (options: SourceSyncOptions): Promise<SourceSyncResult> => {
  const key = path.resolve(options.sourceAppDir);
  const before = syncing.get(key) ?? Promise.resolve(null);
  const next = before.catch(() => null).then(() => syncOnce(options));
  syncing.set(key, next);
  void next.finally(() => {
    if (syncing.get(key) === next) syncing.delete(key);
  });
  return next;
};

const syncOnce = async (options: SourceSyncOptions): Promise<SourceSyncResult> => {
  const { installRoot, sourceAppDir, targetCommit, upstreamBranch, signal, log } = options;
  const result: SourceSyncResult = {
    status: "failed",
    head: null,
    locksCleared: [],
    setAside: null,
    repairedHead: false,
    rebuiltGit: false,
    fetched: null,
    preservedRefs: 0,
    refsChanged: [],
    deps: "skipped",
  };
  const started = Date.now();
  let madeCheckout = false;
  try {
    if (!COMMIT.test(targetCommit)) throw new SyncStop("failed", `${targetCommit} is not a commit sha`);
    if (!/^[a-z][a-z0-9-]*$/.test(upstreamBranch)) throw new SyncStop("failed", `bad upstream branch ${upstreamBranch}`);
    // A fresh install that starts from a release slot has no checkout yet: this makes it (from the release's history
    // pack, below), so changing Stella has the running code to start from. Anything else without one isn't synced.
    const hadCheckout = await fs.stat(sourceAppDir).then((stat) => stat.isDirectory(), () => false);
    if (!hadCheckout && !options.releaseSlotDir) throw new SyncStop("skipped", "no checkout");
    if (options.releaseSlotDir && !(await fs.stat(path.join(options.releaseSlotDir, "packages", "desktop-rune", "host", "main.tsx")).then(() => true, () => false))) {
      throw new SyncStop("skipped", "the release slot isn't unpacked");
    }
    const slots = await readReleaseSlots(installRoot);
    if (slots.kind === "ok") {
      const state = slots.state;
      if (state.mode === "custom" || state.activePath === APP_CHECKOUT_PATH) throw new SyncStop("skipped", "the install runs this checkout");
      if (state.knownGoodPath === APP_CHECKOUT_PATH && state.knownGood !== targetCommit) {
        throw new SyncStop("skipped", "this checkout is still the version a failed start goes back to", "known-good");
      }
    }
    // A branch is moved to the release only when the install is plain by proof (customization-classifier.ts). A .git
    // nothing can read is rebuilt only when that is what git said and the files show none of the person's commits.
    let provablyPlain = !hadCheckout;
    let rebuildAllowed = !hadCheckout;
    const judge = (customization: InstallCustomization) => {
      if (customization.customized) throw new SyncStop("skipped", `the install carries its own changes (${customization.reason})`);
      provablyPlain = customization.provablyPlain;
      rebuildAllowed = provablyPlain || (customization.reason === "git-unreadable" && !customization.evidence);
      if (!rebuildAllowed) throw new SyncStop("skipped", `whether the install carries its own changes can't be told yet (${customization.reason})`, "later");
    };
    if (hadCheckout) {
      judge(await classifyInstallCustomization({ installRoot, sourceAppDir, upstreamBranch }));
    } else {
      await fs.mkdir(sourceAppDir, { recursive: true });
      madeCheckout = true;
      log?.("app-source.sync-checkout-new", { to: targetCommit.slice(0, 12) });
    }
    if (signal?.aborted) throw new SyncStop("skipped", "aborted");

    // Without its own .git, git run in the checkout would find whatever repository is above it: nothing is read
    // there; a clean .git is built instead.
    const hasGit = await fs.stat(path.join(sourceAppDir, ".git")).then(() => true, () => false);
    if (hasGit) result.locksCleared = (await sweepDeadGitLocks(sourceAppDir, log)).removed;
    if (!hasGit || !(await readable(sourceAppDir, signal))) {
      if (hasGit) result.repairedHead = await repairHeadFile(sourceAppDir, upstreamBranch, log).catch(() => false);
      if (!(result.repairedHead && (await readable(sourceAppDir, signal)))) {
        if (!rebuildAllowed) throw new SyncStop("skipped", "the checkout's git can't be read and may hold the person's commits", "later");
        result.fetched = await rebuildGit(options);
        result.rebuiltGit = true;
      }
    }
    // Readable now (a repaired HEAD, or it always was while the history walk failed): git says what's on it first.
    if (!provablyPlain && !result.rebuiltGit) {
      judge(await classifyInstallCustomization({ installRoot, sourceAppDir, upstreamBranch }));
      if (!provablyPlain) throw new SyncStop("skipped", "whether the install carries its own changes can't be told yet", "later");
    }
    result.fetched ??= await ensureCommitPresent(options);
    if (options.upstreamUrl) {
      await ensureUpstreamRemote(sourceAppDir, options.upstreamUrl, upstreamBranch, log).catch((error: unknown) =>
        log?.("app-source.sync-upstream-remote-failed", { message: errorMessage(error) }),
      );
    }
    const refsBefore = await preservedRefs(sourceAppDir);
    const dirs = await gitDirsOf(sourceAppDir);
    if (!dirs) throw new SyncStop("failed", "the checkout has no .git");

    if (result.rebuiltGit) {
      // A new repository has no index: read targetCommit's tree into it, so what differs from it reads as edits.
      await gitOk(sourceAppDir, ["reset", "-q", "--mixed", targetCommit], { signal });
    }
    result.setAside = await quarantine(options);

    // The launchers, the app and modify-stella read the followed release from stella-upstream/main whatever the
    // branch is called; stella-upstream/<branch> is kept beside it.
    for (const upstreamRef of upstreamRefsFor(upstreamBranch)) {
      const upstreamNow = (await gitRaw(sourceAppDir, ["rev-parse", "--verify", "--quiet", `${upstreamRef}^{commit}`])).stdout.trim();
      const upstreamAhead = COMMIT.test(upstreamNow) && upstreamNow !== targetCommit &&
        (await gitRaw(sourceAppDir, ["merge-base", "--is-ancestor", targetCommit, upstreamNow])).code === 0;
      if (!upstreamAhead) await gitOk(sourceAppDir, ["update-ref", "-m", "stella: the release this install runs", upstreamRef, targetCommit]);
    }

    // The checkout's branch follows the release; a draft checked out here stays where it is and the release branch
    // is checked out instead.
    const current = (await gitRaw(sourceAppDir, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
    const onDraft = current.startsWith("refs/heads/draft/") && isDraftName(current.slice("refs/heads/draft/".length));
    if (!current || onDraft || !current.startsWith("refs/heads/")) {
      const branchRef = `refs/heads/${upstreamBranch}`;
      await gitOk(sourceAppDir, ["update-ref", "-m", "stella: the release this install runs", branchRef, targetCommit]);
      await gitOk(sourceAppDir, ["symbolic-ref", "HEAD", branchRef]);
    }
    const headBefore = (await gitRaw(sourceAppDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout.trim();
    await gitOk(sourceAppDir, ["reset", "-q", "--hard", targetCommit], { signal });
    const head = (await gitOk(sourceAppDir, ["rev-parse", "HEAD"])).trim();
    if (head !== targetCommit) throw new SyncStop("failed", `HEAD is ${head.slice(0, 12)} after the reset`);
    result.head = head;

    const refsAfter = await preservedRefs(sourceAppDir);
    result.preservedRefs = refsBefore.size;
    result.refsChanged = [...refsBefore].filter(([ref, sha]) => refsAfter.get(ref) !== sha).map(([ref]) => ref);
    if (result.refsChanged.length) log?.("app-source.sync-refs-changed", { refs: result.refsChanged.join(", ") });

    const record = await readRecord(dirs.commonDir);
    const lock = (await gitRaw(sourceAppDir, ["rev-parse", "--verify", "--quiet", `${targetCommit}:bun.lock`])).stdout.trim() || null;
    const modulesThere = await fs.stat(path.join(sourceAppDir, "node_modules")).then(() => true, () => false);
    const depsChanged = !modulesThere || !record || record.bunLock !== lock;
    if (!depsChanged) result.deps = "unchanged";
    else if (options.installDepsInBackground && lock) {
      const code = await runBun(options.bunPath ?? bunExecutable(), ["install", "--frozen-lockfile", ...installSetArgs(sourceAppDir)], sourceAppDir, signal).catch(() => -1);
      result.deps = code === 0 ? "warmed" : "failed";
      log?.("app-source.sync-deps", { code, ms: Date.now() - started });
    }
    const settledLock = result.deps === "failed" || result.deps === "skipped" ? (record?.bunLock ?? null) : lock;
    await durableWrite(path.join(dirs.commonDir, SYNC_RECORD), `${JSON.stringify({ commit: targetCommit, bunLock: settledLock, at: Date.now() } satisfies SyncRecord)}\n`);

    const moved = headBefore !== targetCommit || result.setAside !== null || result.rebuiltGit || result.repairedHead;
    result.status = moved ? "synced" : "already";
    log?.("app-source.source-synced", {
      status: result.status,
      to: targetCommit.slice(0, 12),
      from: headBefore.slice(0, 12),
      setAside: result.setAside?.files.length ?? 0,
      locks: result.locksCleared.length,
      rebuilt: result.rebuiltGit,
      ms: Date.now() - started,
    });
    return result;
  } catch (error) {
    result.status = error instanceof SyncStop ? error.status : "failed";
    result.reason = errorMessage(error);
    const retry = error instanceof SyncStop ? error.retry : "later";
    if (retry) result.retry = retry;
    // A checkout this sync began that never got a commit (offline, no history source) isn't left behind half-made:
    // an empty folder reads as no checkout, and the next try starts it again.
    if (madeCheckout && !result.head) {
      const head = await gitRaw(sourceAppDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: 10_000 }).catch(() => null);
      if (!head || head.code !== 0) {
        const dotGit = path.join(sourceAppDir, ".git");
        const facts = await gitDirsOf(sourceAppDir).catch(() => null);
        const refs = facts ? await readRefsFromFiles(facts.commonDir) : new Map<string, string>();
        if (refs.size === 0) await fs.rm(dotGit, { recursive: true, force: true }).catch(() => undefined);
      }
      await fs.rmdir(sourceAppDir).catch(() => undefined);
    }
    log?.("app-source.source-sync-stopped", { status: result.status, reason: result.reason, ms: Date.now() - started });
    return result;
  }
};