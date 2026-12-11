import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { constants, setPriority } from "node:os";
import { waitForAppHydration } from "../integrations/app-hydration.js";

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
    const child = execFile(
      command,
      commandArgs,
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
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

/**
 * Puts MERGE_TEMP_EXCLUDE in the checkout's own `.git/info/exclude` (what is there stays), so copies a merge left
 * behind never read as changes made outside Stella, whatever version is checked out and whichever launcher checks.
 */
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

type GitOptions = {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  background?: boolean;
  signal?: AbortSignal;
  input?: string;
};

// A first install opens before the launcher has set up git and the app's
// checkout (app-hydration.ts): git waits for that instead of failing.
export const gitRaw = async (cwd: string, args: string[], options: GitOptions = {}) => {
  await waitForAppHydration({ signal: options.signal });
  return run(gitBinary(), args, {
    cwd,
    env: { GIT_TERMINAL_PROMPT: "0", ...options.env },
    timeoutMs: options.timeoutMs,
    background: options.background,
    signal: options.signal,
    input: options.input,
  });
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

/**
 * `isAncestor` for answers that must not be guessed: true or false only when git says so (exit 0 or 1). Any other
 * exit (a missing commit, an unreadable repository) throws, so the caller can try again instead of taking "no".
 */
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
        path: fields.get("worktree") ?? "",
        head: fields.get("HEAD") ?? "",
        branch: fields.get("branch") ?? null,
      };
    })
    .filter((worktree) => worktree.path);
};

export const DRAFT_REF_PREFIX = "refs/heads/draft/";

export const isDraftName = (name: string) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith(".lock");
