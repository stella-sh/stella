// Which of the tree's packages an installed Stella puts in node_modules.
//
// The root package.json is only the developer workspace's (its devDependencies are
// typecheckers, linters and type packages). Everything the UI host, its UI and the runtime load
// is declared by the workspace that imports it (scripts/invariants/deps-root-dev-only.mjs keeps it
// so), and an installed Stella leaves the root package out (`bun install --filter '!./'`).
//
// Runs before node_modules exists (install-deps.mjs, tidy-packages.mjs), so node: builtins only.

import fs from "node:fs";
import path from "node:path";

/** bun install's arguments for an installed Stella: every workspace except the root package. */
export const RUNE_INSTALL_FILTER = Object.freeze(["--filter", "!./"]);

/** The launcher's folder (the one with launcher.lock) above an installed app, or null. */
export const launcherRootOf = (appRoot) => {
  let dir = path.resolve(appRoot);
  for (let up = 0; up < 3; up += 1) {
    dir = path.dirname(dir);
    if (fs.existsSync(path.join(dir, "launcher.lock"))) return dir;
  }
  return null;
};

/** The `bun install` arguments after "install" for an installed Stella. */
export const installSetArgs = (_appRoot) => [...RUNE_INSTALL_FILTER];
