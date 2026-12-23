#!/usr/bin/env node
// Release builds of the desktop engine on our own machines: run it once on the Linux machine (linux-x64, linux-arm64,
// win-x64, win-arm64) and once on the Mac (darwin-arm64, darwin-x64, signed), at the same time, on the same commit.
// GitHub (Build Rune Engine) is the fallback: it compiles whatever engine-builds.json doesn't record.
//   node scripts/build-engine-local.mjs [--commit <ref>] [--upload] [<platform>...]
// --upload puts the builds in R2 and prints the `record` command that makes them count (scripts/local-engine-builds.mjs):
// run that in the checkout with the engine change, commit packages/desktop-rune/engine-builds.json, then gate and land.
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const upload = args.includes("--upload");
const at = args.indexOf("--commit");
const commit = at < 0 ? "HEAD" : args[at + 1];
const platforms = args.filter((arg, index) => arg !== "--upload" && (at < 0 || (index !== at && index !== at + 1)));
const run = (command, argv, options = {}) => {
  const result = spawnSync(command, argv, { stdio: "inherit", cwd: root, ...options });
  if (result.status !== 0) process.exit(result.status ?? 1);
  return (result.stdout ?? "").toString().trim();
};
const quiet = { stdio: ["ignore", "pipe", "inherit"] };
const sha = run("git", ["rev-parse", "--verify", `${commit}^{commit}`], quiet);
const version = run("node", ["scripts/engine-version.mjs", sha], quiet);
const mac = process.platform === "darwin";
if (!mac && process.platform !== "linux") {
  console.error("build-engine-local: runs on the Mac or on a Linux machine");
  process.exit(1);
}
const cache = process.env.STELLA_LOCAL_ENGINE_CACHE ?? path.join(homedir(), ".cache/stella-local-engine");
const out = path.join(cache, "out", version);
rmSync(out, { recursive: true, force: true });
const script = `packages/desktop-rune/scripts/local-build/${mac ? "build-engines-mac.sh" : "build-engines.sh"}`;
run(path.join(root, script), ["--commit", sha, "--out", out, ...(mac ? ["--sign"] : []), ...platforms]);
// Only the newest engine is kept here.
for (const old of readdirSync(path.join(cache, "out"))) if (old !== version) rmSync(path.join(cache, "out", old), { recursive: true, force: true });
if (upload) run("node", ["scripts/local-engine-builds.mjs", "upload", "--dir", out]);
console.log(`engine ${version}: ${out}`);