/**
 * Which branch of the published source (the "upstream" Artifacts repo) a desktop follows.
 *
 * `main` carries the last releases with Electron in them and stops there: every launcher and every
 * version of Stella older than the channel split fetches it, and each of them can run what it gets.
 * Releases without Electron go to `rune` only. A launcher that can run them (it never picks Electron
 * for a source without it, and fetches `rune` itself) names the branch to Stella in
 * `STELLA_LAUNCHER_UPSTREAM_BRANCH`; a launcher that doesn't name one keeps Stella on `main` until a
 * newer launcher takes over. A namespace with no `rune` branch yet (before the split, dev and
 * preview namespaces) is followed on `main`.
 */
export const UPSTREAM_BRANCH_ENV = "STELLA_LAUNCHER_UPSTREAM_BRANCH";
export const LEGACY_UPSTREAM_BRANCH = "main";
export const RUNE_UPSTREAM_BRANCH = "rune";
export type UpstreamBranch = typeof LEGACY_UPSTREAM_BRANCH | typeof RUNE_UPSTREAM_BRANCH;

export const isUpstreamBranch = (value: unknown): value is UpstreamBranch =>
  value === LEGACY_UPSTREAM_BRANCH || value === RUNE_UPSTREAM_BRANCH;

/** The branch the launcher names, or `fallback` when it names none (or one this version doesn't know). */
export const upstreamBranchFromEnv = (
  env: Record<string, string | undefined>,
  fallback: UpstreamBranch,
): UpstreamBranch => {
  const named = env[UPSTREAM_BRANCH_ENV]?.trim();
  return isUpstreamBranch(named) ? named : fallback;
};

/** git's answer when a fetched branch doesn't exist on the remote. */
export const isMissingRemoteBranch = (output: string) =>
  /couldn't find remote ref|Remote branch \S+ not found|no such ref was fetched/i.test(output);
