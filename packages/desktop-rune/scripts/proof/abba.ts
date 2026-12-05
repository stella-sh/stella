#!/usr/bin/env bun
// Paired proof runs of 2+ arms, one test copy at a time, one JSON per run under
// <out>/<suite>/run-<k>-p<block>-<letter>.json (an existing file is kept, so a cut-short series resumes).
// Two arms alternate A B | B A | A B …; more arms rotate through a balanced Latin square (Williams design: every
// arm runs in every position and follows every other arm equally often), one row per block.
//   bun abba.ts --arms '[<Arm>, <Arm>, …]' [--n 5] --suites memory|timing --out <dir> [--hidden-long 330] [--no-prepare]
//   bun abba.ts --a '<Arm>' --b '<Arm>' …            (the two-arm form)
// Arm: { label, checkout, engine: "pinned" | <stella-engine path>, env?: { mode switches }, prepare?: false }.
// The first arm is the reference the summary compares the others with.
// timing runs hold swarm-bench (the machine-wide 1-slot timing lock) for their whole run; memory runs don't.
// Before every run the arm's checkout gets the boot bundles and shared AOT executable users would have (prepare.ts).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Arm } from "./lib";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const arms: Arm[] = flag("--arms") ? JSON.parse(flag("--arms")!) : [JSON.parse(flag("--a")!), JSON.parse(flag("--b")!)];
arms.forEach((a, i) => { a.label ??= String.fromCharCode(65 + i); });
if (new Set(arms.map((a) => a.label)).size !== arms.length) throw new Error("arm labels must differ");
const N = Number(flag("--n", "5"));
const suite = flag("--suites", "memory")!;
const OUT = path.resolve(flag("--out")!);
const hiddenLong = flag("--hidden-long", "330")!;
const H = import.meta.dir;
const lock = process.platform !== "win32" && spawnSync("sh", ["-c", "command -v swarm-bench"]).status === 0;

const k = arms.length;
const first = Array.from({ length: k }, (_, j) => (j % 2 ? (j + 1) >> 1 : (k - (j >> 1)) % k));
const square = Array.from({ length: k }, (_, i) => first.map((x) => (x + i) % k));
const rows = k % 2 ? [...square, ...square.map((r) => [...r].reverse())] : square;
const order = (block: number) => (k === 2 ? (block % 2 ? [0, 1] : [1, 0]) : rows[(block - 1) % rows.length]!);

mkdirSync(path.join(OUT, suite), { recursive: true });
let n = 0;
for (let p = 1; p <= N; p++) {
  for (const idx of order(p)) {
    n++;
    const arm = arms[idx]!;
    const letter = String.fromCharCode(65 + idx);
    const file = path.join(OUT, suite, `run-${String(n).padStart(2, "0")}-p${p}-${letter}.json`);
    if (existsSync(file)) { console.error(`keep ${path.basename(file)}`); continue; }
    if (arm.prepare !== false && !args.includes("--no-prepare")) {
      const prep = spawnSync("bun", [path.join(H, "prepare.ts"), arm.checkout], { stdio: "inherit", env: { ...process.env, ...arm.env } });
      if (prep.status !== 0) console.error(`prepare ${arm.label} exit ${prep.status}`);
    }
    const run = ["bun", path.join(H, "run.ts"), "--arm", JSON.stringify(arm), "--suites", suite, "--out", file, "--name", `p${letter.toLowerCase()}${n}`, "--hidden-long", hiddenLong];
    const cmd = suite.includes("timing") && lock ? ["swarm-bench", "--", ...run] : run;
    console.error(`run ${n} block ${p} ${letter} (${arm.label}) ${new Date().toISOString()}${cmd[0] === "swarm-bench" ? " [swarm-bench]" : ""}`);
    const r = spawnSync(cmd[0]!, cmd.slice(1), { stdio: "inherit", env: process.env, timeout: 3_600_000 });
    if (r.status !== 0) console.error(`run ${n} exit ${r.status}`);
  }
}
console.error("series done");