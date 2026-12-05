#!/usr/bin/env bun
// Paired ABBA proof runs: arm A and arm B alternate A B | B A | A B … for N pairs, one test copy at a time, one JSON
// per run under <out>/<suite>/run-<k>-p<pair>-<A|B>.json (an existing file is kept, so a cut-short series resumes).
//   bun abba.ts --a '<Arm JSON>' --b '<Arm JSON>' [--n 5] --suites memory|timing --out <dir> [--hidden-long 330] [--no-prepare]
// Arm: { label, checkout, engine: "pinned" | <stella-engine path>, env?: { mode switches }, prepare?: false }.
// timing runs hold swarm-bench (the machine-wide 1-slot timing lock) for their whole run; memory runs don't.
// Before every run the arm's checkout gets the boot bundles and the shared AOT executable users would have
// (prepare.ts), so neither arm pays for a stale build.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Arm } from "./lib";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const A: Arm = { ...JSON.parse(flag("--a")!), label: JSON.parse(flag("--a")!).label ?? "A" };
const B: Arm = { ...JSON.parse(flag("--b")!), label: JSON.parse(flag("--b")!).label ?? "B" };
const N = Number(flag("--n", "5"));
const suite = flag("--suites", "memory")!;
const OUT = path.resolve(flag("--out")!);
const hiddenLong = flag("--hidden-long", "330")!;
const H = import.meta.dir;
const lock = process.platform !== "win32" && spawnSync("sh", ["-c", "command -v swarm-bench"]).status === 0;
mkdirSync(path.join(OUT, suite), { recursive: true });
let k = 0;
for (let p = 1; p <= N; p++) {
  for (const side of p % 2 ? ["A", "B"] : ["B", "A"]) {
    k++;
    const arm = side === "A" ? A : B;
    const file = path.join(OUT, suite, `run-${String(k).padStart(2, "0")}-p${p}-${side}.json`);
    if (existsSync(file)) { console.error(`keep ${path.basename(file)}`); continue; }
    if (arm.prepare !== false && !args.includes("--no-prepare")) {
      const prep = spawnSync("bun", [path.join(H, "prepare.ts"), arm.checkout], { stdio: "inherit", env: { ...process.env, ...arm.env } });
      if (prep.status !== 0) console.error(`prepare ${arm.label} exit ${prep.status}`);
    }
    const run = ["bun", path.join(H, "run.ts"), "--arm", JSON.stringify(arm), "--suites", suite, "--out", file, "--name", `p${side.toLowerCase()}${k}`, "--hidden-long", hiddenLong];
    const cmd = suite.includes("timing") && lock ? ["swarm-bench", "--", ...run] : run;
    console.error(`run ${k} pair ${p} ${side} (${arm.label}) ${new Date().toISOString()}${cmd[0] === "swarm-bench" ? " [swarm-bench]" : ""}`);
    const r = spawnSync(cmd[0]!, cmd.slice(1), { stdio: "inherit", env: process.env, timeout: 3_600_000 });
    if (r.status !== 0) console.error(`run ${k} exit ${r.status}`);
  }
}
console.error("ABBA done");