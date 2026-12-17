#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ensurePatchedDeps } from "./check-patched-deps.mjs";
import { detachSharedModules } from "./lib/own-modules.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

const desktop = ["./", "@stella/desktop", "@stella/desktop-rune", "@stella/owner-store"];
// Every kind installs peers: bun names a package's store copy by how its peers
// resolve, so mixing `--omit peer` installs with peer installs in one checkout
// links two copies of a package (two pi-durable copies in one bundle fail every
// cloud chat turn with "Not a Harness"). With peers, each kind links the same
// copies a full install does.
const KINDS = {
  runtime: { filters: ["@stella/runtime", "@stella/agent"] },
  backend: { filters: ["./workers/*", "@stella/executor-cloud", "@stella/model-catalog", "@stella/owner-store"] },
  desktop: { filters: desktop },
  website: { filters: [...desktop, "stella-website"] },
  full: { filters: null },
};

const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const kinds = dash === -1 ? argv : argv.slice(0, dash);
const extra = dash === -1 ? [] : argv.slice(dash + 1);

const unknown = kinds.filter((kind) => !KINDS[kind]);
if (kinds.length === 0 || unknown.length > 0) {
  if (unknown.length) console.error(`Unknown kind: ${unknown.join(", ")}`);
  console.error(`Usage: bun run deps <${Object.keys(KINDS).join("|")}>... [-- <bun install args>]`);
  process.exit(2);
}

const chosen = kinds.map((kind) => KINDS[kind]);
const full = chosen.some((kind) => kind.filters === null);
const args = ["install", "--frozen-lockfile"];
if (!full) {
  for (const filter of new Set(chosen.flatMap((kind) => kind.filters))) {
    args.push("--filter", filter);
  }
}
args.push(...extra);

const env = { ...process.env };

if (detachSharedModules(repoRoot)) console.log("[deps] This checkout shared another one's node_modules; installing its own.");

console.log(`[deps] bun ${args.join(" ")}`);
const result = spawnSync("bun", args, { cwd: repoRoot, env, stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) {
  console.error(
    "[deps] Install failed. If your branch changed a package.json, refresh the lock first: `bun install --lockfile-only`, then rerun.",
  );
  process.exit(result.status ?? 1);
}

const problems = ensurePatchedDeps({ fix: true });
if (problems.length > 0) {
  for (const problem of problems) console.error(`[deps] ${problem}`);
  process.exit(1);
}
