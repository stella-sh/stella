/**
 * Git config every agent shell gets, through git's `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`
 * environment (it wins over the user's config files; an explicit `git -c` still wins over it).
 *
 * A merge driver the person set up in their global gitattributes (mergiraf, say, through `core.attributesFile`)
 * and `rerere.autoupdate` resolve conflicts on their own: in an agent's merge or rebase that silently duplicates
 * or drops lines the agent never sees as a conflict, and a recorded resolution gets staged without being read.
 * Agents merge with git's own line merge instead, as Stella's own source merges do (BUILTIN_MERGE_CONFIG in
 * node-shared/app-source/git.ts); a repository's own `.gitattributes` still applies, and rerere still replays
 * resolutions into the files for the agent to check and `git add`. `/dev/null` works on Windows too: Git for
 * Windows maps it to NUL.
 */
export const AGENT_GIT_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [
  ["core.attributesFile", "/dev/null"],
  ["merge.default", "text"],
  ["rerere.autoupdate", "false"],
];

/**
 * The `GIT_CONFIG_*` entries to set over `env` so its git commands use AGENT_GIT_CONFIG: appended after entries
 * already there (Stella's or the person's own), and none for a key already set that way, so applying it twice
 * changes nothing.
 */
export const agentGitConfigEnvironment = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  const count = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  const present = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`]?.trim().toLowerCase();
    if (key) present.add(key);
  }
  const out: Record<string, string> = {};
  let next = count;
  for (const [key, value] of AGENT_GIT_CONFIG) {
    if (present.has(key.toLowerCase())) continue;
    out[`GIT_CONFIG_KEY_${next}`] = key;
    out[`GIT_CONFIG_VALUE_${next}`] = value;
    next += 1;
  }
  if (next !== count) out.GIT_CONFIG_COUNT = String(next);
  return out;
};