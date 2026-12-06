#!/usr/bin/env bun
// Every arm's parity walk at the same time (the walk is functional, not timing). Walks on one checkout would see each
// other's source edits (hot_swap, ui_throw), so each arm walks in its own worktree of its checkout's HEAD, with the
// engine copied inside it (a copy's jail shows it only its own checkout).
//   bun parity-all.ts --arms '[<Arm>, …]' --out <dir> [--max k] [--only a,b]
// Writes <out>/<label>/parity-<label>.json (+ shots, logs) per arm; each worktree (<out>/wt/<label>) is removed when its walk ends.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Arm } from "./lib";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const arms: Arm[] = JSON.parse(flag("--arms")!);
const OUT = path.resolve(flag("--out")!);
const MAX = Number(flag("--max", String(arms.length)));
const ONLY = flag("--only");
const git = (cwd: string, ...a: string[]) => { const r = spawnSync("git", a, { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
const log = (...a: unknown[]) => console.error(`[parity-all ${new Date().toISOString().slice(11, 19)}]`, ...a);

const setUp = (arm: Arm): Arm => {
  const wt = path.join(OUT, "wt", arm.label);
  const head = git(arm.checkout, "rev-parse", "HEAD");
  if (!existsSync(wt)) git(arm.checkout, "worktree", "add", "--detach", wt, head);
  for (const f of git(arm.checkout, "ls-files", "--others", "--ignored", "--exclude-standard", "--", ".env*", "packages/desktop-rune/.env*", "workers/cloud-builder/.dev.vars").split("\n").filter(Boolean)) {
    mkdirSync(path.dirname(path.join(wt, f)), { recursive: true });
    copyFileSync(path.join(arm.checkout, f), path.join(wt, f));
  }
  if (spawnSync("bun", ["run", "deps", "desktop"], { cwd: wt, stdio: "ignore", timeout: 1_200_000 }).status !== 0) throw new Error(`deps failed in ${wt}`);
  let engine = arm.engine;
  if (engine !== "pinned") {
    engine = path.join(wt, "packages/desktop-rune/engine/target/release", path.basename(arm.engine));
    mkdirSync(path.dirname(engine), { recursive: true });
    const cow = process.platform === "darwin" ? ["-c"] : ["--reflink=auto"];
    if (!existsSync(engine) && (process.platform === "win32" || spawnSync("cp", [...cow, arm.engine, engine]).status !== 0)) copyFileSync(arm.engine, engine);
  }
  const walk: Arm = { ...arm, checkout: wt, engine };
  spawnSync("bun", [path.join(import.meta.dir, "prepare.ts"), wt], { stdio: "inherit", env: { ...process.env, ...arm.env } });
  log(`${arm.label}: worktree ${wt} at ${head.slice(0, 10)}`);
  return walk;
};

mkdirSync(OUT, { recursive: true });
const heads: Record<string, string> = {};
// Each worktree lives only while its walk runs (disks on the laptops are tight).
const tearDown = (a: Arm) => { const r = spawnSync("git", ["worktree", "remove", "--force", path.join(OUT, "wt", a.label)], { cwd: a.checkout, encoding: "utf8" }); if (r.status !== 0) log(`${a.label}: worktree left at ${path.join(OUT, "wt", a.label)}: ${r.stderr.trim()}`); };
for (const a of arms) heads[a.label] = git(a.checkout, "rev-parse", "HEAD");
writeFileSync(path.join(OUT, "heads.json"), JSON.stringify(heads, null, 1));
const running = new Set<Promise<unknown>>();
for (const a of arms) {
  while (running.size >= MAX) await Promise.race(running);
  let w: Arm;
  try { w = setUp(a); } catch (e) { log(`${a.label}: set-up failed: ${e}`); tearDown(a); continue; }
  log(`${w.label}: walk starts`);
  const p: Promise<unknown> = Bun.spawn(["bun", path.join(import.meta.dir, "parity.ts"), "--arm", JSON.stringify(w), "--out", path.join(OUT, w.label), ...(ONLY ? ["--only", ONLY] : [])], { stdio: ["inherit", "inherit", "inherit"], env: process.env })
    .exited.then((code) => log(`${w.label}: walk exit ${code}`)).finally(() => { tearDown(a); running.delete(p); });
  running.add(p);
  await Bun.sleep(15_000);
}
await Promise.all(running);
log("all walks done");