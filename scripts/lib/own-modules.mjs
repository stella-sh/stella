import { lstatSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";

/**
 * A draft worktree links its node_modules to the app checkout's (draft-deps.ts). bun installs through that link, so an
 * install there rewrites the app checkout's workspace links to point into the draft, and deleting the draft breaks
 * them. Call this before installing: it drops the links, never what they point at, so the install builds its own.
 */
export const detachSharedModules = (root) => {
  const modules = path.join(root, "node_modules");
  if (!lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  unlinkSync(modules);
  for (const group of ["packages", "workers"]) {
    for (const entry of readdirSync(path.join(root, group), { withFileTypes: true })) {
      if (entry.isDirectory()) rmSync(path.join(root, group, entry.name, "node_modules"), { recursive: true, force: true });
    }
  }
  return true;
};