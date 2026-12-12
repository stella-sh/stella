import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { constants, setPriority } from "node:os";
import { waitForAppHydration } from "../integrations/app-hydration.js";
import { cancellable, nullAfter } from "../shared/effect-timers.js";
import { bundledGitRuntimeEnv, nonInteractiveGitEnv } from "./git-env.js";
import { noteChild } from "./child-scope.js";

export { nonInteractiveGitEnv };

export type GitResult = { code: number; stdout: string; stderr: string };

const gitBinary = () => process.env.STELLA_GIT_BIN?.trim() || "git";

export type RunOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  background?: boolean;
  signal?: AbortSignal;
  input?: string;
};

const IONICE = "/usr/bin/ionice";
const TASKPOLICY = "/usr/sbin/taskpolicy";

const backgroundCommand = (file: string, args: string[]): [string, string[]] => {
  if (process.platform === "linux" && existsSync(IONICE)) {
    return [IONICE, ["-c", "3", file, ...args]];
  }
  if (process.platform === "darwin" && existsSync(TASKPOLICY)) {
    return [TASKPOLICY, ["-b", file, ...args]];
  }
  return [file, args];
};

export const run = (
  file: string,
  args: string[],
  options: RunOptions,
): Promise<GitResult> =>
  new Promise((resolve, reject) => {
    const [command, commandArgs] = options.background
      ? backgroundCommand(file, args)
      : [file, args];
    // A bundled git runtime's own helper directories (git-env.ts), even when nothing set them on this process.
    const env = { ...process.env, ...bundledGitRuntimeEnv(file), ...options.env };
    // App-source commands (including their git hooks) run for Stella, never
    // for the agent that may have launched it. Strip after caller overrides.
    delete env.STELLA_AGENT_ID;
    delete env.STELLA_DRAFTS_DIR;
    if (file === gitBinary()) delete env.STELLA_APP_DIR;
    const child = execFile(
      command,
      commandArgs,
      {
        cwd: options.cwd,
        env,
        maxBuffer: 16 * 1024 * 1024,
        timeout: options.timeoutMs ?? 60_000,
        windowsHide: true,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        const code =
          error == null
            ? 0
            : typeof error.code === "number"
              ? error.code
              : null;
        if (code === null) {
          reject(error);
          return;
        }
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    noteChild(child.pid, child);
    if (options.input !== undefined) {
      // git can exit before it reads all of its input (a failure, the
      // timeout, the abort signal). Writing to it then fails with EPIPE, and
      // an "error" with no listener is an uncaught exception in Electron's
      // main process. git's exit status already reports what went wrong.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
    if (options.background && child.pid) {
      try {
        setPriority(child.pid, constants.priority.PRIORITY_LOW);
      } catch {}
    }
  });

/**
 * Config for every git command that merges Stella's own source (merge-tree, a merge in a scratch worktree).
 * It leaves out the user's global gitattributes, where a merge driver they set up for their own repositories
 * lives (a `merge=` attribute such as mergiraf's), and their `merge.default`, which would pick a driver for every
 * file with no `merge` attribute (`union`, say, silently keeps both sides of a conflict). git runs such a driver as a separate program on copies of the
 * three sides it writes as `.merge_file_*` into the checkout, so one in Stella's background merges slows them down,
 * gives different results on different computers than the launcher and other installs reckon with, and leaves
 * those copies in the checkout when Stella quits mid-merge, where they read as files changed outside Stella.
 * Stella's own `.gitattributes` still applies. `/dev/null` works on Windows too: Git for Windows maps it to NUL.
 */
export const BUILTIN_MERGE_CONFIG: readonly string[] = [
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "merge.default=text",
];

/** git's names for those copies at the checkout's root: `.merge_file_` and six random characters. */
export const MERGE_TEMP_EXCLUDE = "/.merge_file_??????";

export const excludeMergeTemps = async (cwd: string) => {
  const path = resolve(cwd, await git(cwd, ["rev-parse", "--git-path", "info/exclude"]));
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text.split(/\r?\n/).some((line) => line.trim() === MERGE_TEMP_EXCLUDE)) return;
  await mkdir(dirname(path), { recursive: true });
  const scratch = `${path}.stella-${process.pid}`;
  await writeFile(scratch, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${MERGE_TEMP_EXCLUDE}\n`);
  await rename(scratch, path);
};

/**
 * Git commands that write the repository's state (refs, packed-refs, HEAD, the index, config) take a
 * `<file>.lock` next to what they change and rename it into place when done. A git killed in between with a
 * signal it can't catch (Stella's process tree ending when it quits, a Windows job object) leaves that lock
 * behind, and every later git that wants the same ref fails ("cannot lock ref … File exists"). On a quit for an
 * update restart, that left `refs/stella/incoming.lock` and `packed-refs.lock` in installs' `.git/`, so every
 * update check failed and the install stayed on its old version.
 *
 * So every write Stella's git helpers start is counted here, quitting first fences new ones off
 * (`fenceGitWrites`) and waits for those in flight (`settleGitWrites`), ending stragglers with SIGTERM, which git
 * catches to remove its own lock files. The state lives on `globalThis` so every host generation's copy of this
 * module (a host swap evaluates a fresh one) shares it.
 */
type GitWrite = { startedAt: number; stop: () => void; done: Promise<unknown> };
type GitWriteState = { fenced: boolean; inFlight: Set<GitWrite> };

const GIT_WRITES = Symbol.for("stella.git.writes");

const gitWriteState = (): GitWriteState => {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[GIT_WRITES] as GitWriteState | undefined;
  if (existing) return existing;
  const created: GitWriteState = { fenced: false, inFlight: new Set() };
  g[GIT_WRITES] = created;
  return created;
};

/** Subcommands that only read (or only add objects, which git writes through temp files and a rename, with no lock). */
const READ_ONLY_SUBCOMMANDS = new Set([
  "archive",
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-ref-format",
  "cherry",
  "commit-tree",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "format-patch",
  "grep",
  "hash-object",
  "help",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "merge-tree",
  "mktag",
  "mktree",
  "name-rev",
  "range-diff",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-ref",
  "var",
  "verify-commit",
  "verify-tag",
  "version",
]);

/** git's own options before the subcommand that take the next argument as their value. */
const GLOBAL_OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);

const operands = (args: string[]) => args.filter((arg) => !arg.startsWith("-"));

/** Whether a git command line (arguments after `git`) can take a lock file in the repository. Unknown commands count as writes. */
export const writesGitState = (args: readonly string[]): boolean => {
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) {
    at += GLOBAL_OPTIONS_WITH_VALUE.has(args[at]!) ? 2 : 1;
  }
  const name = args[at];
  if (!name) return false;
  if (READ_ONLY_SUBCOMMANDS.has(name)) return false;
  const rest = args.slice(at + 1);
  const has = (...flags: string[]) => rest.some((arg) => flags.includes(arg) || flags.some((flag) => arg.startsWith(`${flag}=`)));
  switch (name) {
    case "config":
      if (has("--unset", "--unset-all", "--add", "--replace-all", "--remove-section", "--rename-section", "--edit", "-e")) return true;
      return !(
        has("--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l") ||
        rest[0] === "get" ||
        rest[0] === "list" ||
        operands(rest).length === 1
      );
    case "worktree":
      return rest[0] !== "list";
    case "notes": {
      const words = rest.filter((arg, index) => !arg.startsWith("-") && rest[index - 1] !== "--ref");
      return !(words.length === 0 || words[0] === "list" || words[0] === "show");
    }
    case "symbolic-ref":
      return has("-d", "--delete") || operands(rest).length > 1;
    case "stash":
      return !(rest[0] === "list" || rest[0] === "show");
    case "branch":
      return !(rest.length === 0 || has("--list", "-l", "--show-current", "--contains", "--merged", "--no-merged", "--points-at"));
    case "tag":
      return !(rest.length === 0 || has("--list", "-l", "--contains", "--points-at"));
    case "remote":
      return !(rest.length === 0 || rest[0] === "-v" || rest[0] === "get-url" || rest[0] === "show");
    case "reflog":
      return rest.includes("expire") || rest.includes("delete");
    default:
      return true;
  }
};

/** Stop starting git writes: from now on a write Stella's helpers would start fails at once (exit 128) instead. */
export const fenceGitWrites = () => {
  gitWriteState().fenced = true;
};

/** Undo `fenceGitWrites`, when the quit that fenced them didn't happen after all. */
export const liftGitWriteFence = () => {
  gitWriteState().fenced = false;
};

export const gitWritesFenced = () => gitWriteState().fenced;

export const gitWritesInFlight = () => gitWriteState().inFlight.size;

/** When the oldest git write still running started (epoch ms), or null when none is. */
export const oldestGitWriteStartedAt = (): number | null => {
  let oldest: number | null = null;
  for (const write of gitWriteState().inFlight) {
    if (oldest === null || write.startedAt < oldest) oldest = write.startedAt;
  }
  return oldest;
};

const settledWithin = async (writes: GitWrite[], ms: number) => {
  if (writes.length === 0) return;
  await nullAfter(Promise.allSettled(writes.map((write) => write.done)), ms);
};

/**
 * Waits up to `graceMs` for the git writes in flight to finish, then ends the rest with SIGTERM (git removes its
 * lock files when it gets one) and waits up to `stopMs` for them to exit. Says how many there were, how many it
 * had to stop and how many were still running at the end.
 */
export const settleGitWrites = async (graceMs: number, stopMs = 1_000) => {
  const state = gitWriteState();
  const waited = state.inFlight.size;
  await settledWithin([...state.inFlight], graceMs);
  const stragglers = [...state.inFlight];
  for (const write of stragglers) write.stop();
  await settledWithin(stragglers, stopMs);
  return { waited, stopped: stragglers.length, left: state.inFlight.size };
};

const runGitWrite = (start: (signal: AbortSignal) => Promise<GitResult>, signal: AbortSignal | undefined) => {
  const state = gitWriteState();
  const run = cancellable((own) => start(signal ? AbortSignal.any([signal, own]) : own));
  const write: GitWrite = { startedAt: Date.now(), stop: run.cancel, done: Promise.resolve() };
  const done = run.done.finally(() => state.inFlight.delete(write));
  write.done = done;
  state.inFlight.add(write);
  return done;
};
type GitOptions = {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  background?: boolean;
  signal?: AbortSignal;
  input?: string;
};

export const gitRaw = async (cwd: string, args: string[], options: GitOptions = {}) => {
  await waitForAppHydration({ signal: options.signal });
  const start = (signal: AbortSignal | undefined) =>
    run(gitBinary(), args, {
      cwd,
      env: { ...options.env, ...nonInteractiveGitEnv({ ...process.env, ...options.env }) },
      timeoutMs: options.timeoutMs,
      background: options.background,
      signal,
      input: options.input,
    });
  if (!writesGitState(args)) return start(options.signal);
  if (gitWritesFenced()) {
    return { code: 128, stdout: "", stderr: `Stella is quitting, so it didn't start git ${args.join(" ")}` } satisfies GitResult;
  }
  return runGitWrite(start, options.signal);
};
export const git = async (cwd: string, args: string[], options: GitOptions = {}) => {
  const result = await gitRaw(cwd, args, options);
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`,
    );
  }
  return result.stdout.trim();
};

export const isAncestor = async (
  cwd: string,
  ancestor: string,
  descendant: string,
) =>
  (await gitRaw(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]))
    .code === 0;

export const isAncestorStrict = async (
  cwd: string,
  ancestor: string,
  descendant: string,
) => {
  const result = await gitRaw(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(
    result.stderr.trim() || `git merge-base --is-ancestor failed (exit ${result.code})`,
  );
};

export type Worktree = { path: string; head: string; branch: string | null };

/** Worktrees whose folder still exists; git keeps listing a deleted one (`prunable`) until `git worktree prune`. */
export const listWorktrees = async (cwd: string): Promise<Worktree[]> => {
  const output = await git(cwd, ["worktree", "list", "--porcelain"]);
  return output
    .split(/\n\n+/)
    .map((block) => {
      const fields = new Map<string, string>();
      for (const line of block.split("\n")) {
        const space = line.indexOf(" ");
        fields.set(
          space < 0 ? line : line.slice(0, space),
          space < 0 ? "" : line.slice(space + 1),
        );
      }
      return {
        path: fields.has("prunable") ? "" : (fields.get("worktree") ?? ""),
        head: fields.get("HEAD") ?? "",
        branch: fields.get("branch") ?? null,
      };
    })
    .filter((worktree) => worktree.path);
};

export const DRAFT_REF_PREFIX = "refs/heads/draft/";

export const isDraftName = (name: string) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith(".lock");
