import { existsSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Git config every git Stella runs for itself carries, so it can never stop to ask someone for credentials.
 * `GIT_TERMINAL_PROMPT=0` only stops git reading from a terminal. Windows' PortableGit names a credential helper
 * in its own system config (`credential.helper=helper-selector`), and the selector opens a
 * "CredentialHelperSelector" window for every lookup. Git Credential Manager signs in through a window, and
 * `GIT_ASKPASS`/`SSH_ASKPASS` (Git Bash exports `git-askpass.exe`) open a password dialog. Any of them pops up
 * over the person's screen whenever a remote answers 401, and the fetch waits on it.
 * So Stella's git uses no credential helper at all (an empty `credential.helper` resets the list the system and
 * global config built), runs no askpass program (`core.askPass` empty, so git doesn't fall back to
 * `SSH_ASKPASS` either), and tells GCM never to be interactive in case one is still reached. Stella's remotes
 * authenticate with a token in `http.extraHeader`, so a 401 now fails at once with git's own error.
 * The old `'key=value'` quoting works on every git version.
 */
const NON_INTERACTIVE_GIT_CONFIG = [
  "credential.helper=",
  "credential.interactive=never",
  "core.askPass=",
] as const;

const quoteGitConfigParameter = (entry: string) => `'${entry.replace(/'/g, `'\\''`)}'`;

/**
 * Environment overrides for a git Stella runs for itself, given the environment it would otherwise get
 * (`base`, `process.env` and the caller's own variables). Any `GIT_CONFIG_PARAMETERS` already there is kept,
 * with these entries after it so they win; config through `GIT_CONFIG_COUNT` (Stella's token headers) is
 * unaffected, git reads both.
 */
export const nonInteractiveGitEnv = (base: NodeJS.ProcessEnv = process.env): Record<string, string> => {
  const inherited = base.GIT_CONFIG_PARAMETERS?.trim();
  const ours = NON_INTERACTIVE_GIT_CONFIG.map(quoteGitConfigParameter).join(" ");
  return {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_PARAMETERS: inherited ? `${inherited} ${ours}` : ours,
  };
};

/**
 * A git built without `RUNTIME_PREFIX` finds its helper programs (`git-remote-https` for every https remote,
 * `git-merge-*`, …) at the absolute `libexec/git-core` it was compiled for. Stella's macOS git runtime
 * (`<root>/runtimes/git-<version>`, unpacked by the launcher) is such a build: its compiled-in path is the CI
 * runner's, so without help every `git fetch https://…` fails with "'remote-https' is not a git command".
 * The Swift launcher exported the runtime's own directories with STELLA_GIT_BIN; these are the same variables,
 * worked out from the git binary itself so every git Stella starts gets them whichever launcher started Stella.
 *
 * Only a git at `<root>/bin/git` whose `<root>/libexec/git-core` is a directory counts, never one in `/`, `/usr`
 * or `/usr/local` (the system's own git knows where its helpers are). Windows' PortableGit is relocatable and
 * keeps its helpers under `mingw64/libexec/git-core`, so nothing is set there. Results are kept per binary path,
 * so repeated git commands stat nothing.
 */
const SYSTEM_GIT_ROOTS = new Set(["", "/", "/usr", "/usr/local"]);
const BUNDLED_GIT_ENV_CACHE_MAX = 32;
const bundledGitEnvCache = new Map<string, Readonly<Record<string, string>>>();

const isDirectory = (candidate: string) => {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
};

export const bundledGitRuntimeEnv = (
  gitBin: string | null | undefined = process.env.STELLA_GIT_BIN,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> => {
  if (platform === "win32") return {};
  const raw = gitBin?.trim();
  if (!raw || !path.posix.isAbsolute(raw)) return {};
  const bin = path.posix.normalize(raw);
  const cached = bundledGitEnvCache.get(bin);
  if (cached) return { ...cached };
  const binDir = path.posix.dirname(bin);
  const root = path.posix.dirname(binDir);
  let env: Record<string, string> = {};
  if (
    path.posix.basename(bin) === "git" &&
    path.posix.basename(binDir) === "bin" &&
    !SYSTEM_GIT_ROOTS.has(root.replace(/\/+$/, ""))
  ) {
    const execPath = path.posix.join(root, "libexec", "git-core");
    if (isDirectory(execPath)) {
      env = { LOCAL_GIT_DIRECTORY: root, GIT_EXEC_PATH: execPath };
      const templates = path.posix.join(root, "share", "git-core", "templates");
      if (isDirectory(templates)) env.GIT_TEMPLATE_DIR = templates;
    }
  }
  if (bundledGitEnvCache.size >= BUNDLED_GIT_ENV_CACHE_MAX) bundledGitEnvCache.clear();
  bundledGitEnvCache.set(bin, Object.freeze({ ...env }));
  return env;
};

/**
 * Puts the bundled git runtime's directories (`bundledGitRuntimeEnv`) into `env` (by default this process's own,
 * so everything it starts inherits them). A value already there is kept while it names a path that exists, so a
 * deliberate override wins; an empty or stale one is replaced. Returns what it set.
 */
export const applyBundledGitRuntimeEnv = (
  env: NodeJS.ProcessEnv = process.env,
  gitBin: string | null | undefined = env.STELLA_GIT_BIN,
): Record<string, string> => {
  const applied: Record<string, string> = {};
  for (const [key, value] of Object.entries(bundledGitRuntimeEnv(gitBin))) {
    const current = env[key]?.trim();
    if (current && current !== value && existsSync(current)) continue;
    env[key] = value;
    applied[key] = value;
  }
  return applied;
};