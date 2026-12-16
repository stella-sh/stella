import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Self-host builds its configs from the production ones, so a new binding, secret or key format there can break setup. */
export const check = (root) => {
  const home = mkdtempSync(path.join(tmpdir(), "stella-selfhost-check-"));
  try {
    const result = spawnSync(process.execPath, [path.join(root, "scripts", "selfhost.mjs"), "check"], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    return result.status === 0 ? [] : [`selfhost.mjs check failed: ${(result.stdout + result.stderr).trim().split("\n").slice(-3).join(" ")}`];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};