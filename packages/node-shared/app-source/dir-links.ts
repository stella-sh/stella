import fs, { promises as fsp } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { git, gitRaw } from "./git.js";

/**
 * Directory links from a scratch copy into the app checkout (its
 * `node_modules`), made and removed the same way on every platform.
 *
 * Windows: a plain directory symlink needs administrator rights or Developer
 * Mode, so an ordinary user gets EPERM. A junction needs neither, takes an
 * absolute local target (any local drive), and is what bun itself uses there.
 * Node reports a junction as a symbolic link (`lstat().isSymbolicLink()`) and
 * `unlink` removes just the junction.
 *
 * Removing: never let anything walk into a link. On Windows `git worktree
 * remove` and Git Bash's `rm -rf` follow a junction and delete the files it
 * points at, which here would be the running app's packages. So every link a
 * scratch copy holds is unlinked with `removeModuleLinks` before anything
 * removes the folder.
 */

export const directoryLinkType = (platform: NodeJS.Platform = process.platform) =>
  platform === "win32" ? ("junction" as const) : ("dir" as const);

export class DirectoryLinkError extends Error {
  readonly code: string | undefined;
  constructor(link: string, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    super(
      `Couldn't link ${link} to the app's packages${code ? ` (${code})` : ""}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "DirectoryLinkError";
    this.code = code;
  }
}

export const linkDirectory = async (target: string, link: string) => {
  try {
    await fsp.symlink(path.resolve(target), link, directoryLinkType());
  } catch (error) {
    throw new DirectoryLinkError(link, error);
  }
};

export const linkDirectorySync = (target: string, link: string) => {
  try {
    fs.symlinkSync(path.resolve(target), link, directoryLinkType());
  } catch (error) {
    throw new DirectoryLinkError(link, error);
  }
};

export const isDirectoryLink = (file: string): boolean =>
  fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true;

export const removeDirectoryLink = async (file: string): Promise<boolean> => {
  const stat = await fsp.lstat(file).catch(() => null);
  if (!stat?.isSymbolicLink()) return false;
  try {
    await fsp.unlink(file);
  } catch (error) {
    // A directory link some Windows builds won't unlink: rmdir drops the
    // reparse point itself, never the target's contents.
    if (process.platform !== "win32") throw error;
    await fsp.rmdir(file);
  }
  return true;
};

export const removeDirectoryLinkSync = (file: string): boolean => {
  if (!isDirectoryLink(file)) return false;
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (process.platform !== "win32") throw error;
    fs.rmdirSync(file);
  }
  return true;
};

export const removeModuleLinks = async (dir: string) => {
  await removeDirectoryLink(path.join(dir, "node_modules"));
  const packages = await fsp
    .readdir(path.join(dir, "packages"), { withFileTypes: true })
    .catch(() => []);
  for (const entry of packages) {
    if (entry.isDirectory()) {
      await removeDirectoryLink(path.join(dir, "packages", entry.name, "node_modules"));
    }
  }
};

const removeFile = async (file: string) => {
  try {
    await fsp.unlink(file);
  } catch (error) {
    // A read-only file (git and bun write some) needs its attribute cleared on Windows.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    await fsp.chmod(file, 0o666);
    await fsp.unlink(file);
  }
};

/** Windows: a folder or file something has open for a moment (an indexer, antivirus, a watcher reading a draft just
 *  made) refuses removal with EBUSY/EPERM/ENOTEMPTY; tried again for a few seconds, as fs.rm's maxRetries does. */
const retryLocked = async (work: () => Promise<void>) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(code ?? "")) throw error;
      await sleep(100 * (attempt + 1));
    }
  }
};

const removeWalk = async (entry: string): Promise<void> => {
  const stat = await fsp.lstat(entry).catch(() => null);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    await removeDirectoryLink(entry).catch(() => removeFile(entry));
    return;
  }
  if (!stat.isDirectory()) {
    await retryLocked(() => removeFile(entry));
    return;
  }
  for (const name of await fsp.readdir(entry)) await removeWalk(path.join(entry, name));
  await retryLocked(() => fsp.rmdir(entry));
};

/**
 * Removes a folder and everything in it, never following a link out of it.
 * On Windows it walks the tree itself: `git worktree remove` follows
 * junctions (and gives up on a draft's own bun install, ~2,500 of them),
 * and Electron's fs treats a `.asar` file (Electron's default_app.asar in a
 * draft's packages) as a folder and fails on it unless asar is off.
 */
export const removeTree = async (dir: string) => {
  if (process.platform !== "win32") {
    await fsp.rm(dir, { recursive: true, force: true });
    return;
  }
  const electron = process as { noAsar?: boolean };
  const noAsar = electron.noAsar;
  electron.noAsar = true;
  try {
    await removeWalk(dir);
  } finally {
    electron.noAsar = noAsar;
  }
};

export const removeScratchDir = async (dir: string) => {
  await removeModuleLinks(dir);
  await removeTree(dir);
};

const realPath = (dir: string) => {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return null;
  }
};

const samePath = (a: string, b: string) =>
  process.platform === "win32" || process.platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;

type RegisteredWorktree = { path: string; branch: string | null; prunable: boolean };

const registeredWorktrees = async (cwd: string): Promise<RegisteredWorktree[]> =>
  (await git(cwd, ["worktree", "list", "--porcelain"]))
    .split(/\n\n+/)
    .map((block) => {
      const fields = new Map<string, string>();
      for (const line of block.split("\n")) {
        const space = line.indexOf(" ");
        fields.set(space < 0 ? line : line.slice(0, space), space < 0 ? "" : line.slice(space + 1));
      }
      return { path: fields.get("worktree") ?? "", branch: fields.get("branch") ?? null, prunable: fields.has("prunable") };
    })
    .filter((tree) => tree.path);

export class NotAWorktreeError extends Error {
  constructor(dir: string, why: string) {
    super(`${dir} ${why}, so nothing was removed.`);
    this.name = "NotAWorktreeError";
  }
}

/**
 * The linked worktree of `cwd`'s repository that `dir` names, by canonical path.
 * Never the primary checkout, never a folder git doesn't list as a worktree of this repository.
 */
export const linkedWorktree = async (
  cwd: string,
  dir: string,
  options: { branchPrefix?: string } = {},
): Promise<RegisteredWorktree> => {
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new NotAWorktreeError(dir, "is a link");
  const wanted = realPath(dir) ?? path.resolve(dir);
  const trees = await registeredWorktrees(cwd);
  const index = trees.findIndex((tree) => samePath(realPath(tree.path) ?? path.resolve(tree.path), wanted));
  if (index < 0) throw new NotAWorktreeError(dir, "isn't a worktree of the app's repository");
  if (index === 0) throw new NotAWorktreeError(dir, "is the app's own checkout");
  const tree = trees[index]!;
  if (options.branchPrefix && !tree.branch?.startsWith(options.branchPrefix)) {
    throw new NotAWorktreeError(dir, `isn't on a ${options.branchPrefix.replace(/^refs\/heads\//, "")}* branch`);
  }
  return { ...tree, path: realPath(tree.path) ?? tree.path };
};

const uncommitted = async (dir: string) =>
  // A linked node_modules shows as untracked (a link isn't the ignored folder).
  (await git(dir, ["status", "--porcelain"]))
    .split("\n")
    .filter((line) => line.trim() && !/^\?\? (.*\/)?node_modules\/?$/.test(line));

const refuseChanges = async (dir: string) => {
  const changes = await uncommitted(dir);
  if (changes.length > 0) {
    throw new Error(`${dir} has changes that aren't committed:\n${changes.slice(0, 20).join("\n")}`);
  }
};

/**
 * Removes a linked worktree of `cwd`'s repository. `keepChanges` leaves it in
 * place when it has uncommitted or untracked files, and lets git make the final
 * call on Unix (a refusal is final: nothing is deleted after it).
 */
export const removeWorktree = async (
  cwd: string,
  dir: string,
  options: { keepChanges?: boolean; branchPrefix?: string } = {},
) => {
  const tree = await linkedWorktree(cwd, dir, options.branchPrefix ? { branchPrefix: options.branchPrefix } : {});
  if (tree.prunable || !fs.existsSync(tree.path)) {
    await gitRaw(cwd, ["worktree", "prune"]);
    return;
  }
  if (options.keepChanges) await refuseChanges(tree.path);
  await removeModuleLinks(tree.path);
  if (process.platform === "win32") {
    if (options.keepChanges) await refuseChanges(tree.path);
    await removeTree(tree.path);
    await gitRaw(cwd, ["worktree", "prune"]);
    return;
  }
  const removed = await gitRaw(cwd, ["worktree", "remove", ...(options.keepChanges ? [] : ["--force"]), tree.path]);
  if (removed.code !== 0) {
    throw new Error(
      `git didn't remove ${tree.path}: ${removed.stderr.trim() || removed.stdout.trim() || `exit ${removed.code}`}` +
        " Its package links were taken out; bun packages/desktop/scripts/draft-deps.ts puts them back.",
    );
  }
};