import { promises as fs } from "node:fs";
import path from "node:path";
import { RUNE_UPSTREAM_BRANCH, upstreamBranchFromEnv } from "@stella/contracts/app-source-channel";
import { nonInteractiveGitEnv, run } from "@stella/node-shared/app-source/git.js";
import { durableWrite } from "./release-signature.js";
import { gitDirsOf } from "./source-hygiene.js";

/**
 * "Has this person changed Stella?" decides how an install updates: a plain install takes the signed
 * prebuilt release (release-slots.ts), a customized one keeps running its own checkout. The answer is
 * forgiving on purpose: only commits someone made on top of Stella's release count. Stray or dirty files,
 * leftover .git/*.lock files, drafts that were never applied, missing node_modules, a git that times out or
 * a broken .git are never changes, so they never keep an install off the prebuilt path.
 *
 * The decision is kept outside git, in <installRoot>/customization-state.json, so a later broken or locked
 * .git doesn't flip a customized install back to "plain" (and overwrite its changes with a release):
 *   { format: 1, customized, baseRelease, customHead, reason, updatedAt }
 * Written durably (exclusive temp file, fsync, rename, directory fsync).
 */

export const CUSTOMIZATION_STATE_FILE = "customization-state.json";

export type CustomizationReason = "none" | "draft" | "fork" | "migrated-commits";

export type CustomizationState = {
  format: 1;
  customized: boolean;
  baseRelease: string | null;
  customHead: string | null;
  reason: CustomizationReason;
  updatedAt: number;
};

export type InstallCustomization = {
  customized: boolean;
  /**
   * Nothing recorded and nothing proves the install plain (git timed out or couldn't be read with a .git there), or
   * git couldn't answer over signs of the person's own commits. Every path that switches off or overwrites the checkout
   * treats this as "not plain" and tries again later; it is never a customization either.
   */
  unknown: boolean;
  /**
   * Plain by proof, not by default: there is no checkout, its HEAD is a release (read from the files), or a healthy git
   * finds nothing of the person's own on it. Only then may a branch in the checkout be moved to a release.
   */
  provablyPlain: boolean;
  /** Signs of the person's own commits readable without git: .git/stella-commits entries or stella-change tags. */
  evidence: boolean;
  /**
   * Why: "none" (nothing of the person's own), a recorded reason ("draft", "fork", "migrated-commits"),
   * "undone" (the record said customized, git shows it's back on the release, the record was cleared),
   * "net-empty" (own commits whose changes were all taken back), "launcher-only" (only the launcher's own
   * returns to a working version), "no-checkout" / "empty-checkout" (no checkout, or one with no commit and no ref yet),
   * or why git couldn't say ("git-unreadable", "no-upstream", "timeout").
   */
  reason: string;
  customCommits: string[];
  baseRelease: string | null;
  gitHealthy: boolean;
};

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REASONS = new Set<CustomizationReason>(["none", "draft", "fork", "migrated-commits"]);
const UPSTREAM_REF_PREFIX = "refs/remotes/stella-upstream/";
const CHANGE_TAG_PREFIX = "refs/tags/stella-change/";
const COMMIT_AGENTS_DIR = "stella-commits";
/** The launchers' return to the last working version, and its undo (launcher/common/source_keeper.c). */
const LAUNCHER_SUBJECTS = new Set([
  "Return to the last working version",
  "Bring back the version the return to the last working version took out",
]);
const LAUNCHER_EMAILS = new Set(["launcher@stella.local"]);
const UPSTREAM_MERGE_SUBJECT = "Merge the published Stella update";
const MAX_AHEAD = 2_000;
const MIN_STEP_MS = 250;

export const customizationStateFile = (installRoot: string) => path.join(installRoot, CUSTOMIZATION_STATE_FILE);

const isCommit = (value: unknown): value is string => typeof value === "string" && COMMIT.test(value);

/** The recorded decision, or null when there is none or it is unreadable (both read as "not recorded"). */
export const readCustomizationState = async (installRoot: string): Promise<CustomizationState | null> => {
  try {
    const value = JSON.parse(await fs.readFile(customizationStateFile(installRoot), "utf8")) as Partial<CustomizationState> | null;
    if (!value || value.format !== 1 || typeof value.customized !== "boolean" || !REASONS.has(value.reason as CustomizationReason)) return null;
    return {
      format: 1,
      customized: value.customized,
      baseRelease: isCommit(value.baseRelease) ? value.baseRelease : null,
      customHead: isCommit(value.customHead) ? value.customHead : null,
      reason: value.reason as CustomizationReason,
      updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    };
  } catch {
    return null;
  }
};

export const writeCustomizationState = async (installRoot: string, state: Omit<CustomizationState, "format" | "updatedAt">) => {
  const full: CustomizationState = {
    format: 1,
    customized: state.customized,
    baseRelease: state.baseRelease,
    customHead: state.customHead,
    reason: state.customized ? state.reason : "none",
    updatedAt: Date.now(),
  };
  await fs.mkdir(installRoot, { recursive: true });
  await durableWrite(customizationStateFile(installRoot), `${JSON.stringify(full, null, 2)}\n`);
  return full;
};

/** The install now carries the person's own changes (a draft went in, a fork was taken, commits were found). */
export const recordCustomizationApplied = (options: {
  installRoot: string;
  customHead: string;
  baseRelease: string | null;
  reason: Exclude<CustomizationReason, "none">;
}) =>
  writeCustomizationState(options.installRoot, {
    customized: true,
    customHead: options.customHead,
    baseRelease: options.baseRelease,
    reason: options.reason,
  });

/** Undo (or a reset) brought the install back to 0 own commits on top of the release baseRelease. */
export const recordCustomizationCleared = (options: { installRoot: string; baseRelease: string | null }) =>
  writeCustomizationState(options.installRoot, { customized: false, customHead: null, baseRelease: options.baseRelease, reason: "none" });

type Probe =
  | {
      healthy: true;
      head: string;
      upstream: string;
      /** Commits only the person made (not the launcher's, not upstream merges). */
      own: string[];
      ahead: number;
      /** HEAD's tree is its newest release's: whatever was made on top was all taken back. */
      netEmpty: boolean;
    }
  | { healthy: false; why: "git-unreadable" | "no-upstream" | "timeout" };

class ProbeTimeout extends Error {}

const gitBinary = () => process.env.STELLA_GIT_BIN?.trim() || "git";

/**
 * Looks at sourceAppDir's history without taking any lock (--no-optional-locks: no index refresh) and within
 * one deadline. Never throws: anything git can't answer is an unhealthy probe.
 */
const probeHistory = async (sourceAppDir: string, branch: string, timeoutMs: number): Promise<Probe> => {
  const deadline = performance.now() + timeoutMs;
  const git = async (args: string[]) => {
    const left = deadline - performance.now();
    if (left < MIN_STEP_MS / 2) throw new ProbeTimeout();
    try {
      return await run(gitBinary(), ["--no-optional-locks", ...args], {
        cwd: sourceAppDir,
        env: { GIT_OPTIONAL_LOCKS: "0", ...nonInteractiveGitEnv(process.env) },
        timeoutMs: Math.max(MIN_STEP_MS, Math.floor(left)),
      });
    } catch (error) {
      // run rejects only when git didn't exit by itself: killed at the timeout, or never started.
      if ((error as { killed?: boolean } | null)?.killed) throw new ProbeTimeout();
      throw error;
    }
  };
  try {
    if (!(await fs.stat(path.join(sourceAppDir, ".git")).then(() => true, () => false))) return { healthy: false, why: "git-unreadable" };
    const upstreamRef = `${UPSTREAM_REF_PREFIX}${branch}`;
    const resolved = await git(["rev-parse", "--git-common-dir", "HEAD^{commit}"]);
    if (resolved.code !== 0) return { healthy: false, why: "git-unreadable" };
    const [commonRaw = "", head = ""] = resolved.stdout.split("\n").map((line) => line.trim());
    if (!isCommit(head)) return { healthy: false, why: "git-unreadable" };
    // Launchers and the app keep the followed release in refs/remotes/stella-upstream/main whatever the branch is
    // called, and the syncer also writes stella-upstream/<branch>: either may lag behind the other. Every commit any
    // of them reaches is the release's, never the person's; the base is the one HEAD is closest to (main first).
    const refsRead = await git(["for-each-ref", "--format=%(refname) %(objectname)", UPSTREAM_REF_PREFIX]);
    if (refsRead.code !== 0) return { healthy: false, why: "git-unreadable" };
    const upstreams = refsRead.stdout
      .split("\n")
      .map((line) => line.trim().split(" "))
      .filter((parts): parts is [string, string] => parts.length === 2 && isCommit(parts[1]!))
      .map(([ref, sha]) => ({ ref, sha }))
      .sort((a, b) => Number(b.ref === `${UPSTREAM_REF_PREFIX}main`) - Number(a.ref === `${UPSTREAM_REF_PREFIX}main`) || Number(b.ref === upstreamRef) - Number(a.ref === upstreamRef));
    if (upstreams.length === 0) return { healthy: false, why: "no-upstream" };
    let upstream = upstreams[0]!.sha;
    if (upstreams.length > 1 && !upstreams.some((u) => u.sha === head)) {
      let closest = Number.POSITIVE_INFINITY;
      for (const u of upstreams) {
        const behind = await git(["rev-list", "--count", `${u.sha}..${head}`]);
        const count = behind.code === 0 ? Number(behind.stdout.trim()) : Number.NaN;
        if (Number.isFinite(count) && count < closest) {
          closest = count;
          upstream = u.sha;
        }
      }
    } else if (upstreams.some((u) => u.sha === head)) {
      upstream = head;
    }
    const commonDir = path.resolve(sourceAppDir, commonRaw);
    const listed = await git(["log", `--max-count=${MAX_AHEAD}`, "--format=%H%x00%P%x00%ae%x00%s", head, "--not", `--glob=${UPSTREAM_REF_PREFIX}*`]);
    if (listed.code !== 0) return { healthy: false, why: "git-unreadable" };
    const rows = listed.stdout.split("\n").filter(Boolean).map((line) => {
      const [sha = "", parents = "", email = "", subject = ""] = line.split("\0");
      return { sha, merge: parents.trim().split(" ").filter(Boolean).length > 1, email: email.trim().toLowerCase(), subject: subject.trim() };
    });
    if (rows.length === 0) return { healthy: true, head, upstream, own: [], ahead: 0, netEmpty: true };
    const tags = await git(["for-each-ref", "--format=%(objectname) %(*objectname)", CHANGE_TAG_PREFIX]);
    const tagged = new Set(tags.code === 0 ? tags.stdout.split(/\s+/).filter(isCommit) : []);
    const recorded = new Set(await fs.readdir(path.join(commonDir, COMMIT_AGENTS_DIR)).catch(() => [] as string[]));
    const own = rows
      .filter((row) => {
        if (recorded.has(row.sha) || tagged.has(row.sha)) return true;
        if (row.merge) return false;
        if (LAUNCHER_SUBJECTS.has(row.subject) || LAUNCHER_EMAILS.has(row.email)) return false;
        if (row.subject.startsWith(UPSTREAM_MERGE_SUBJECT)) return false;
        return true;
      })
      .map((row) => row.sha);
    let netEmpty = false;
    if (own.length > 0) {
      const base = await git(["merge-base", head, upstream]);
      const baseSha = base.stdout.trim();
      if (base.code === 0 && isCommit(baseSha)) {
        const trees = await git(["rev-parse", `${baseSha}^{tree}`, `${head}^{tree}`]);
        const [baseTree, headTree] = trees.stdout.split("\n").map((line) => line.trim());
        netEmpty = trees.code === 0 && Boolean(baseTree) && baseTree === headTree;
      }
    }
    return { healthy: true, head, upstream, own, ahead: rows.length, netEmpty };
  } catch (error) {
    return { healthy: false, why: error instanceof ProbeTimeout ? "timeout" : "git-unreadable" };
  }
};

type FileFacts =
  | { checkout: "none" }
  /** hasRefs: any ref at all (heads, drafts, tags, remotes, Stella's); true when the files can't be read. */
  | { checkout: "present"; head: string | null; upstreams: string[]; evidence: boolean; hasRefs: boolean };

const readText = (file: string) => fs.readFile(file, "utf8").catch(() => null);

/** A ref read from the files (loose, then packed-refs), without git. */
const refFromFiles = async (commonDir: string, packed: string, ref: string): Promise<string | null> => {
  const loose = (await readText(path.join(commonDir, ...ref.split("/"))))?.trim() ?? "";
  if (isCommit(loose)) return loose;
  for (const line of packed.split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (name === ref && isCommit(sha)) return sha;
  }
  return null;
};

/** Loose refs under prefix (a folder in the common git dir) and packed ones, read from the files. */
const refsUnder = async (commonDir: string, packed: string, prefix: string): Promise<Map<string, string>> => {
  const found = new Map<string, string>();
  for (const line of packed.split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (name?.startsWith(prefix) && isCommit(sha)) found.set(name, sha);
  }
  const walk = async (relative: string) => {
    const entries = await fs.readdir(path.join(commonDir, ...relative.split("/")), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile() && !entry.name.endsWith(".lock")) {
        const sha = (await readText(path.join(commonDir, ...name.split("/"))))?.trim() ?? "";
        if (isCommit(sha)) found.set(name, sha);
      }
    }
  };
  await walk(prefix.replace(/\/$/, ""));
  return found;
};

/**
 * What the checkout's files say without running git (a git that would time out, or a broken repository, still has
 * them): whether there is a checkout at all, HEAD, the release refs, and signs of the person's own commits.
 */
const readFileFacts = async (sourceAppDir: string): Promise<FileFacts> => {
  const dotGit = await fs.lstat(path.join(sourceAppDir, ".git")).catch(() => null);
  if (!dotGit) return { checkout: "none" };
  const dirs = await gitDirsOf(sourceAppDir).catch(() => null);
  if (!dirs) return { checkout: "present", head: null, upstreams: [], evidence: false, hasRefs: true };
  const packed = (await readText(path.join(dirs.commonDir, "packed-refs"))) ?? "";
  const headText = ((await readText(path.join(dirs.gitDir, "HEAD"))) ?? "").trim();
  const symbolic = /^ref: (refs\/\S+)$/.exec(headText)?.[1];
  const head = symbolic ? await refFromFiles(dirs.commonDir, packed, symbolic) : isCommit(headText) ? headText : null;
  const upstreams = [...(await refsUnder(dirs.commonDir, packed, UPSTREAM_REF_PREFIX)).values()];
  const recorded = await fs.readdir(path.join(dirs.commonDir, COMMIT_AGENTS_DIR)).catch(() => [] as string[]);
  const tags = await refsUnder(dirs.commonDir, packed, CHANGE_TAG_PREFIX);
  // Only asked of a repository with no HEAD commit and no release ref (whether it is empty); others count as having refs.
  const hasRefs = head || upstreams.length > 0 ? true : (await refsUnder(dirs.commonDir, packed, "refs/")).size > 0;
  return { checkout: "present", head, upstreams, evidence: recorded.some((name) => isCommit(name)) || tags.size > 0, hasRefs };
};

/** The release the checkout's files name (stella-upstream/main first), for a base when git isn't asked. */
export const releaseFromFiles = async (sourceAppDir: string): Promise<string | null> => {
  const dirs = await gitDirsOf(sourceAppDir).catch(() => null);
  if (!dirs) return null;
  const packed = (await readText(path.join(dirs.commonDir, "packed-refs"))) ?? "";
  return refFromFiles(dirs.commonDir, packed, `${UPSTREAM_REF_PREFIX}main`);
};

/** Whether updates may switch the install off its checkout or write over it: never while it carries or may carry changes. */
export const isPlain = (found: InstallCustomization) => !found.customized && !found.unknown;

/**
 * Whether installRoot carries the person's own changes. The recorded decision wins while git can't confirm it
 * (locked, broken, timing out); git clears it once HEAD is back on the release (Undo). With no record, or one
 * that says plain, only commits the person made on top of refs/remotes/stella-upstream/<branch> count. Never
 * throws.
 */
export const classifyInstallCustomization = async (options: {
  installRoot: string;
  sourceAppDir: string;
  upstreamBranch?: string;
  timeoutMs?: number;
}): Promise<InstallCustomization> => {
  const { installRoot, sourceAppDir } = options;
  const branch = options.upstreamBranch ?? upstreamBranchFromEnv(process.env, RUNE_UPSTREAM_BRANCH);
  const timeoutMs = options.timeoutMs ?? 3000;
  const answer = (
    value: Partial<InstallCustomization> & Pick<InstallCustomization, "customized" | "reason" | "gitHealthy">,
  ): InstallCustomization => ({ unknown: false, provablyPlain: false, evidence: false, customCommits: [], baseRelease: null, ...value });
  try {
    const [state, facts] = await Promise.all([readCustomizationState(installRoot), readFileFacts(sourceAppDir)]);
    if (facts.checkout === "none") {
      // Nothing to carry changes (a fresh install starting from a release slot): plain, unless the record says otherwise.
      if (state?.customized) return answer({ customized: true, reason: state.reason, baseRelease: state.baseRelease, gitHealthy: false });
      return answer({ customized: false, provablyPlain: true, reason: "no-checkout", baseRelease: state?.baseRelease ?? null, gitHealthy: false });
    }
    const evidence = facts.evidence;
    if (!state?.customized && !evidence && !facts.head && facts.upstreams.length === 0 && !facts.hasRefs) {
      // A repository with no commit and no ref at all (one a fresh install's first sync began and never finished):
      // nothing of anyone's is in it, so it is rebuilt like a missing checkout.
      return answer({ customized: false, provablyPlain: true, reason: "empty-checkout", baseRelease: state?.baseRelease ?? null, gitHealthy: false });
    }
    if (facts.head && facts.upstreams.includes(facts.head)) {
      // HEAD is a release: nothing of the person's is on it, whatever git would take to say so.
      if (state?.customized) await recordCustomizationCleared({ installRoot, baseRelease: facts.head }).catch(() => undefined);
      return answer({ customized: false, provablyPlain: true, evidence, reason: state?.customized ? "undone" : "none", baseRelease: facts.head, gitHealthy: true });
    }
    const probe = await probeHistory(sourceAppDir, branch, timeoutMs);
    if (state?.customized) {
      if (!probe.healthy) {
        return answer({ customized: true, evidence, reason: state.reason, baseRelease: state.baseRelease, gitHealthy: false });
      }
      if (probe.own.length === 0 || probe.netEmpty) {
        await recordCustomizationCleared({ installRoot, baseRelease: probe.upstream }).catch(() => undefined);
        return answer({ customized: false, provablyPlain: true, evidence, reason: "undone", baseRelease: probe.upstream, gitHealthy: true });
      }
      return answer({ customized: true, evidence, reason: state.reason, customCommits: probe.own, baseRelease: state.baseRelease ?? probe.upstream, gitHealthy: true });
    }
    if (!probe.healthy) {
      // A record that says plain stands while git can't confirm it (a locked or broken .git never keeps an install off
      // the plain path), unless the files show commits of the person's own. With no record, nothing is known yet.
      const unknown = evidence || !state;
      return answer({ customized: false, unknown, evidence, reason: probe.why, baseRelease: state?.baseRelease ?? null, gitHealthy: false });
    }
    if (probe.own.length === 0) {
      return answer({ customized: false, provablyPlain: true, evidence, reason: probe.ahead > 0 ? "launcher-only" : "none", baseRelease: probe.upstream, gitHealthy: true });
    }
    if (probe.netEmpty) {
      return answer({ customized: false, provablyPlain: true, evidence, reason: "net-empty", customCommits: probe.own, baseRelease: probe.upstream, gitHealthy: true });
    }
    // Commits nobody recorded (an install from before the record, or someone's own git commit): from now on the
    // record keeps them, so a later broken .git can't make this install look plain.
    await recordCustomizationApplied({ installRoot, customHead: probe.head, baseRelease: probe.upstream, reason: "migrated-commits" }).catch(() => undefined);
    return answer({ customized: true, evidence, reason: "migrated-commits", customCommits: probe.own, baseRelease: probe.upstream, gitHealthy: true });
  } catch {
    return answer({ customized: false, unknown: true, reason: "git-unreadable", gitHealthy: false });
  }
};

/**
 * Writes the record on an install that has none yet, once git can say (a longer look than an update check's): from then
 * on a slow or broken git can't leave it undecided. Returns what was found; `settled` is false when git couldn't say.
 */
export const settleCustomizationRecord = async (options: {
  installRoot: string;
  sourceAppDir: string;
  upstreamBranch?: string;
  timeoutMs?: number;
}): Promise<{ settled: boolean; found: InstallCustomization | null }> => {
  if (await readCustomizationState(options.installRoot)) return { settled: true, found: null };
  const found = await classifyInstallCustomization({ ...options, timeoutMs: options.timeoutMs ?? 30_000 });
  if (found.customized) return { settled: true, found };
  if (!found.provablyPlain) return { settled: false, found };
  await recordCustomizationCleared({ installRoot: options.installRoot, baseRelease: found.baseRelease });
  return { settled: true, found };
};
