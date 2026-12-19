import { BUILTIN_MERGE_CONFIG, git, gitRaw } from "@stella/node-shared/app-source/git.js";

const MAX_FILES = 200;
const MAX_VERSIONS = 400;
const AT_ONCE = 4;
/** Versions already compared with a draft, so a new version costs only its own comparison. */
const ruledOut = new Map<string, Set<string>>();

const bringsNothing = async (cwd: string, version: string, tree: string, tip: string) => {
  const merge = await gitRaw(cwd, [...BUILTIN_MERGE_CONFIG, "merge-tree", "--write-tree", version, tip]);
  if (merge.code !== 0 && merge.code !== 1) throw new Error(merge.stderr.trim() || "Could not work out the merge.");
  return { clean: merge.code === 0, nothing: merge.code === 0 && merge.stdout.split("\n")[0]!.trim() === tree };
};

/**
 * The version `head` is built on (or `head` itself) that already held everything the draft at `tip` changes, or null.
 *
 * Merging the draft into that version changes not one line: the whole change was in. Later versions may have developed
 * it further, which is why git reports a conflict with today's, but there is nothing left to carry over. Never a guess:
 * a change that is only partly in, that still merges into `head` with something to bring, or that came out again by a
 * revert is null.
 */
export const alreadyInVersion = async (cwd: string, head: string, tip: string): Promise<string | null> => {
  const headTree = await git(cwd, ["rev-parse", `${head}^{tree}`]);
  const now = await bringsNothing(cwd, head, headTree, tip);
  if (now.nothing) return head;
  if (now.clean) return null;
  const bases = (await git(cwd, ["merge-base", "--all", head, tip])).split("\n").filter(Boolean);
  const [base] = bases;
  if (!base || bases.length > 1) return null;
  const files = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", base, tip])).split("\0").filter(Boolean);
  if (files.length === 0 || files.length > MAX_FILES) return null;
  const paths = files.map((file) => `:(literal)${file}`);
  const versions = (
    await git(cwd, ["log", "--reverse", "--full-history", "--ancestry-path", "--format=%H %T", `${base}..${head}`, "--", ...paths])
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ") as [string, string]);
  if (versions.length > MAX_VERSIONS) return null;
  const compared = ruledOut.get(tip) ?? new Set<string>();
  if (ruledOut.size >= 64) ruledOut.clear();
  ruledOut.set(tip, compared);
  const left = versions.filter(([sha]) => !compared.has(sha));
  for (let at = 0; at < left.length; at += AT_ONCE) {
    const chunk = left.slice(at, at + AT_ONCE);
    const results = await Promise.all(chunk.map(([sha, tree]) => bringsNothing(cwd, sha, tree, tip)));
    const found = chunk[results.findIndex((result) => result.nothing)]?.[0];
    if (found) {
      const reverted = await git(cwd, ["log", "-1", "--format=%H", "--grep=^This reverts commit", `${found}..${head}`, "--", ...paths]);
      return reverted ? null : found;
    }
    for (const [sha] of chunk) compared.add(sha);
  }
  return null;
};
