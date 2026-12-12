import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENGINE_SOURCE_DIRS } from "./release-approval.mjs";

export const pinPaths = [...ENGINE_SOURCE_DIRS, "packages/mobile-rune"];

// swarm-push rebases (and may rebase again after releasing its lock for the master gate).
// Check both sides of the actual ref update, not just origin/<branch> before giving it the
// commit. The remote's advertised old oid is also the oid git requires when updating the ref.
// Unrelated branch changes are fine. A changed engine/app on either side needs a fresh gate.
export function pushGatedPin({ cwd, branch, base, sha, dryRun = false }) {
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error || "failed"}`);
    return r.stdout.trim();
  };
  if (git("rev-parse", "HEAD") !== sha) throw new Error(`not on the gated commit ${sha}`);
  const fork = git("merge-base", sha, base);
  if (git("diff", "--name-only", fork, base, "--", ...pinPaths)) {
    throw new Error(`${branch}'s engine or phone app moved since ${fork.slice(0, 10)}: rebase and gate again`);
  }
  const hooks = mkdtempSync(join(tmpdir(), "engine-pin-hooks-"));
  try {
    // Only this invocation and its children see the additional check. Keep existing hooks.
    const original = resolve(cwd, git("rev-parse", "--git-path", "hooks"));
    for (const name of existsSync(original) ? readdirSync(original) : []) {
      if (name.endsWith(".sample")) continue;
      symlinkSync(join(original, name), join(hooks, name === "pre-push" ? "original-pre-push" : name));
    }
    writeFileSync(join(hooks, "pre-push"), `#!/bin/sh
set -eu
read -r local_ref new remote_ref old
if [ "$remote_ref" != "$PIN_REF" ] ||
   ! git diff --quiet "$PIN_BASE" "$old" -- ${pinPaths.join(" ")} ||
   ! git diff --quiet "$PIN_SHA" "$new" -- ${pinPaths.join(" ")}; then
  echo "engine-pin-gate: engine or phone app changed during push; rebase and gate again" >&2
  exit 1
fi
if [ -x "$PIN_HOOKS/original-pre-push" ]; then
  { echo "$local_ref $new $remote_ref $old"; cat; } | "$PIN_HOOKS/original-pre-push" "$@"
fi
`, { mode: 0o755 });
    const count = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    const env = {
      ...process.env, PIN_HOOKS: hooks, PIN_REF: `refs/heads/${branch}`, PIN_BASE: base, PIN_SHA: sha,
      GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${count}`]: hooks,
    };
    const args = ["--remote", "origin", "--branch", branch, "--repo", cwd, ...(dryRun ? ["--dry-run"] : [])];
    const result = spawnSync("swarm-push", args, { cwd, env, stdio: "inherit" });
    if (result.status !== 0) throw new Error(`swarm-push to ${branch} failed: ${result.error ?? result.status}`);
    if (dryRun) {
      // swarm-push --dry-run stops after the rebase. Exercise Git's actual pre-push
      // check as well, without sending any objects or changing any ref.
      const check = spawnSync("git", ["push", "--dry-run", "origin", `HEAD:refs/heads/${branch}`], { cwd, env, stdio: "inherit" });
      if (check.status !== 0) throw new Error(`dry-run push to ${branch} failed`);
    }
    if (git("diff", "--name-only", sha, "HEAD", "--", ...pinPaths)) throw new Error(`${branch}: HEAD does not match the gated tree`);
  } finally {
    rmSync(hooks, { recursive: true, force: true });
  }
}
