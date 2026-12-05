import fs from "node:fs";
import path from "node:path";

export const RUNE_INSTALL_FILTER = Object.freeze(["--filter", "!./"]);

export const launcherRootOf = (appRoot) => {
  let dir = path.resolve(appRoot);
  for (let up = 0; up < 3; up += 1) {
    dir = path.dirname(dir);
    if (fs.existsSync(path.join(dir, "launcher.lock"))) return dir;
  }
  return null;
};

export const installSetArgs = (_appRoot) => [...RUNE_INSTALL_FILTER];
