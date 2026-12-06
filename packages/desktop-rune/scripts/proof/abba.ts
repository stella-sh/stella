#!/usr/bin/env bun
// Paired proof runs of 2+ arms, one test copy at a time, one JSON per run under
// <out>/<suite>/run-<k>-p<block>-<letter>.json (an existing file is kept, so a cut-short series resumes).
// Two arms alternate A B | B A | A B …; more arms rotate through a balanced Latin square (Williams design: every
// arm runs in every position and follows every other arm equally often), one row per block.
//   bun abba.ts --arms '[<Arm>, <Arm>, …]' [--n 5] --suites memory|timing --out <dir> [--hidden-long 330] [--no-prepare]
//   bun abba.ts --a '<Arm>' --b '<Arm>' …            (the two-arm form)
// Arm: { label, checkout, engine: "pinned" | <stella-engine path>, env?: { mode switches }, prepare?: false }.
// The first arm is the reference the summary compares the others with.
// timing runs take swarm-bench (the machine-wide 1-slot timing lock) around each measured window only (run.ts); memory runs don't.
// Before every run the arm's checkout gets the boot bundles and shared AOT executable users would have (prepare.ts).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

// Copy names are global on the machine (session.ts run folders), and other series may run at the same time.
const SERIES = (Bun.hash(OUT) % 46656n).toString(36).padStart(3, "0");
const k = arms.length;
const first = Array.from({ length: k }, (_, j) => (j % 2 ? (j + 1) >> 1 : (k - (j >> 1)) % k));
const square = Array.from({ length: k }, (_, i) => first.map((x) => (x + i) % k));
const rows = k % 2 ? [...square, ...square.map((r) => [...r].reverse())] : square;
const order = (block: number) => (k === 2 ? (block % 2 ? [0, 1] : [1, 0]) : rows[(block - 1) % rows.length]!);

mkdirSync(path.join(OUT, suite), { recursive: true });
// Machines without swarm-bench (Windows) shared by several agents: PROOF_LOCK_DIR names a lock folder (mkdir = take,
// rmdir = give back) held for each run only, so other agents' test copies fit between runs; and without swarm-bench a
// run first waits until no compiler is running (another agent's cargo/rustc/clang/link/MSBuild), since a build beside
// a run bends its timing and, on Windows, trims the copy's private working set.
const LOCK = process.env.PROOF_LOCK_DIR?.trim();
const BUILD_RE = /^(cargo|rustc|clang|clang-cl|lld-link|link|cl|msbuild|cc1plus|cc1|ld|mold|swift-frontend|xcodebuild)(\.exe)?$/i;
const compilers = () => {
  const r = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Get-Process | ForEach-Object { $_.ProcessName }"], { encoding: "utf8" })
    : spawnSync("ps", ["-axo", "comm="], { encoding: "utf8" });
  return [...new Set((r.stdout ?? "").split(/\r?\n/).map((s) => path.basename(s.trim())).filter((s) => BUILD_RE.test(s)))];
};
const sleepS = (s: number) => Bun.sleepSync(s * 1000);
const takeLock = () => {
  if (!LOCK) return;
  for (let waited = 0; ; waited += 15) {
    try { mkdirSync(LOCK); writeFileSync(path.join(LOCK, "owner"), `abba ${process.pid} ${new Date().toISOString()}\n`); return; } catch {}
    if (waited % 300 === 0) console.error(`waiting for ${LOCK}`);
    sleepS(15);
  }
};
const giveLock = () => { if (LOCK) rmSync(LOCK, { recursive: true, force: true }); };
const waitQuiet = () => {
  if (lock || process.env.PROOF_NO_QUIET_GATE) return;
  for (let waited = 0; ; waited += 30) {
    const busy = compilers();
    if (!busy.length) return;
    if (waited % 600 === 0) console.error(`waiting for other builds to end: ${busy.join(", ")}`);
    sleepS(30);
  }
};
const retried = new Set<string>();
let retake = true;
for (let pass = 0; retake && pass < 6; pass++) {
retake = false;
let n = 0;
for (let p = 1; p <= N; p++) {
  const queue = [...order(p)];
  while (queue.length) {
    const idx = queue.shift()!;
    n++;
    const arm = arms[idx]!;
    const letter = String.fromCharCode(65 + idx);
    const file = path.join(OUT, suite, `run-${String(n).padStart(2, "0")}-p${p}-${letter}.json`);
    if (existsSync(file)) { console.error(`keep ${path.basename(file)}`); continue; }
    waitQuiet();
    if (arm.prepare !== false && !args.includes("--no-prepare")) {
      const prep = spawnSync("bun", [path.join(H, "prepare.ts"), arm.checkout], { stdio: "inherit", env: { ...process.env, ...arm.env } });
      if (prep.status !== 0) console.error(`prepare ${arm.label} exit ${prep.status}`);
    }
    const run = ["bun", path.join(H, "run.ts"), "--arm", JSON.stringify(arm), "--suites", suite, "--out", file, "--name", `p${SERIES}${letter.toLowerCase()}${n}`, "--hidden-long", hiddenLong];
    const cmd = run;
    console.error(`run ${n} block ${p} ${letter} (${arm.label}) ${new Date().toISOString()}`);
    // Quiet and holding the lock at the same moment: a build can start while the lock is awaited.
    const gated = !lock && !process.env.PROOF_NO_QUIET_GATE;
    for (;;) { waitQuiet(); takeLock(); if (!gated || !compilers().length) break; giveLock(); }
    // Watch for another agent's build during the run; a run that overlapped one is moved aside (busy-*.json) and taken
    // again by the next pass of this series (an existing run file is kept, a missing one is run).
    const busy = new Set<string>();
    let status: number | null = null;
    try {
      const child = Bun.spawn(cmd, { stdio: ["inherit", "inherit", "inherit"], env: process.env });
      const killer = setTimeout(() => child.kill(), 3_600_000);
      const watch = gated ? setInterval(() => { for (const b of compilers()) busy.add(b); }, 20_000) : undefined;
      status = await child.exited;
      clearTimeout(killer); if (watch) clearInterval(watch);
    } finally { giveLock(); }
    if (status !== 0) console.error(`run ${n} exit ${status}`);
    const incomplete = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).memory?.incomplete as string[] | undefined) : undefined;
    if (incomplete?.length && !retried.has(file)) {
      retried.add(file);
      renameSync(file, file.replace(/\.json$/, `.incomplete-${Date.now()}.json`));
      console.error(`run ${n}: workload incomplete (${incomplete.join(", ")}), set aside and retaken`);
      n--; queue.unshift(idx);
      continue;
    }
    if (gated) for (const b of compilers()) busy.add(b);
    if (busy.size && existsSync(file)) {
      const aside = path.join(path.dirname(file), `busy-${Date.now()}-${path.basename(file)}`);
      renameSync(file, aside);
      console.error(`run ${n}: another build (${[...busy].join(", ")}) ran during it; moved to ${path.basename(aside)}, to be taken again`);
      retake = true;
    }
  }
}
}
console.error("series done");