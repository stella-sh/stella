import { promises as fs } from "node:fs";
import path from "node:path";
import { git } from "@stella/node-shared/app-source/git.js";

/** Never take Git configuration, hooks, attributes or a checkout from an account change.
 * Only objects are shared. A merge is made here from the running HEAD and a signed release,
 * with Git's automatic text merge and no user drivers, filters, rerere or conflict resolution. */
export const privateTreeSource = async (cwd: string, dir: string, signal: AbortSignal) => {
  if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_INDEX_FILE", "GIT_ALTERNATE_OBJECT_DIRECTORIES"].some((key) => process.env[key])) {
    throw new Error("Not a standalone checkout");
  }
  const env = {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "empty"), GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: "", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
  };
  const options = { signal, background: true, env };
  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], options);
  const objects = path.join(common, "objects").replaceAll(path.sep, "/");
  if (/[\r\n]/.test(objects)) throw new Error("Invalid object path");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(env.GIT_CONFIG_GLOBAL, "");
  await git(dir, ["init", "-q", "--template=", "."], options);
  const info = path.join(dir, ".git", "info");
  await fs.mkdir(info, { recursive: true });
  await fs.mkdir(path.join(dir, ".git", "objects", "info"), { recursive: true });
  await fs.writeFile(path.join(dir, ".git", "objects", "info", "alternates"), `${objects}\n`);
  await fs.writeFile(path.join(info, "attributes"), "* !merge !filter !text !eol !ident !working-tree-encoding\n");
  return { dir, env };
};

export type VerifiedMerge = { release: string; upstream: string };

/** The requested commit supplies no input to the merge. Compare tree IDs, not a diff of paths or bytes. */
export const deriveReleaseTree = async (
  source: Awaited<ReturnType<typeof privateTreeSource>>, head: string, release: string, target: string, signal: AbortSignal,
) => {
  const options = { env: source.env, signal, background: true };
  const derived = await git(source.dir, ["merge-tree", "--write-tree", head, release], options);
  if (!/^[0-9a-f]{40}$/.test(derived)) return null;
  return derived === await git(source.dir, ["rev-parse", `${target}^{tree}`], options) ? derived : null;
};
