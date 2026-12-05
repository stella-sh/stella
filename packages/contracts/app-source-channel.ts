export const UPSTREAM_BRANCH_ENV = "STELLA_LAUNCHER_UPSTREAM_BRANCH";
export const LEGACY_UPSTREAM_BRANCH = "main";
export const RUNE_UPSTREAM_BRANCH = "rune";
export type UpstreamBranch = typeof LEGACY_UPSTREAM_BRANCH | typeof RUNE_UPSTREAM_BRANCH;

export const isUpstreamBranch = (value: unknown): value is UpstreamBranch =>
  value === LEGACY_UPSTREAM_BRANCH || value === RUNE_UPSTREAM_BRANCH;

export const upstreamBranchFromEnv = (
  env: Record<string, string | undefined>,
  fallback: UpstreamBranch,
): UpstreamBranch => {
  const named = env[UPSTREAM_BRANCH_ENV]?.trim();
  return isUpstreamBranch(named) ? named : fallback;
};

export const isMissingRemoteBranch = (output: string) =>
  /couldn't find remote ref|Remote branch \S+ not found|no such ref was fetched/i.test(output);
