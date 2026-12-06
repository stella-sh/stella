#!/usr/bin/env bun
// Paired proof runs of 2+ arms, one test copy at a time, one JSON per run under
// <out>/<suite>/run-<k>-p<block>-<letter>.json (an existing file is kept, so a cut-short series resumes).
// Two arms alternate A B | B A | A B …; more arms rotate through a balanced Latin square (Williams design: every
// arm runs in every position and follows every other arm equally often), one row per block.
//   bun abba.ts --arms '[<Arm>, <Arm>, …]' [--n 5] --suites memory|timing --out <dir> [--hidden-long 330] [--no-prepare]
//   bun abba.ts --a '<Arm>' --b '<Arm>' …            (the two-arm form)
//   bun abba.ts --arms '[…]' --n 1 --suites memory --parallel [--max k] --out <dir>   (copies idle side by side, at most k at once; Linux, Windows)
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
// --parallel (memory only): every arm × N copies idle side by side at once, so every arm sees the same machine;
// starts are staggered, a run that fails or comes back incomplete is retaken alone afterwards. Linux and Windows.
if (args.includes("--parallel")) {
  if (suite !== "memory") throw new Error("--parallel is for --suites memory");
  const availGB = () => {
    if (process.platform === "linux") { const m = /MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8")); return m ? Number(m[1]) / 1048576 : Infinity; }
    if (process.platform === "win32") { const r = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8" }); return Number(r.stdout.trim()) / 1048576 || Infinity; }
    return Infinity;
  };
  const jobs = Array.from({ length: N }, (_, b) => order(b + 1).map((idx) => ({ idx, p: b + 1 }))).flat();
  const MAX = Number(flag("--max", String(jobs.length)));
  const perCopy = Number(process.env.PROOF_GB_PER_COPY ?? (process.platform === "win32" ? 0.8 : 1.2));
  const needGB = Math.min(MAX, jobs.length) * perCopy + (process.platform === "win32" ? 1.5 : 6);
  const have = availGB();
  console.error(`parallel: ${jobs.length} copies (${arms.length} arms × ${N}), up to ${MAX} at once; about ${needGB.toFixed(0)} GB wanted, ${have.toFixed(1)} GB available`);
  if (have < needGB && !args.includes("--force")) throw new Error(`not enough free memory for ${jobs.length} copies side by side without swapping; lower --n or free memory (--force overrides)`);
  const prepared = new Set<string>();
  for (const a of arms) {
    const key = `${a.checkout}\n${JSON.stringify(a.env ?? {})}`;
    if (a.prepare === false || args.includes("--no-prepare") || prepared.has(key)) continue;
    prepared.add(key);
    const prep = spawnSync("bun", [path.join(H, "prepare.ts"), a.checkout], { stdio: "inherit", env: { ...process.env, ...a.env } });
    if (prep.status !== 0) console.error(`prepare ${a.label} exit ${prep.status}`);
  }
  const fileOf = (j: { idx: number; p: number }, n: number) => path.join(OUT, suite, `run-${String(n).padStart(2, "0")}-p${j.p}-${String.fromCharCode(65 + j.idx)}.json`);
  const start = (j: { idx: number; p: number }, n: number) => {
    const letter = String.fromCharCode(65 + j.idx);
    console.error(`run ${n} block ${j.p} ${letter} (${arms[j.idx]!.label}) ${new Date().toISOString()}`);
    return Bun.spawn(["bun", path.join(H, "run.ts"), "--arm", JSON.stringify(arms[j.idx]), "--suites", suite, "--out", fileOf(j, n), "--name", `p${SERIES}${letter.toLowerCase()}${n}`, "--hidden-long", hiddenLong], { stdio: ["inherit", "inherit", "inherit"], env: process.env }).exited;
  };
  const failed = (f: string) => !existsSync(f) || !!(JSON.parse(readFileSync(f, "utf8")).memory?.incomplete?.length);
  let minGB = have;
  const watch = setInterval(() => { minGB = Math.min(minGB, availGB()); }, 10_000);
  const running = new Set<Promise<unknown>>();
  for (const [i, j] of jobs.entries()) {
    if (existsSync(fileOf(j, i + 1)) && !failed(fileOf(j, i + 1))) { console.error(`keep ${path.basename(fileOf(j, i + 1))}`); continue; }
    while (running.size >= MAX) await Promise.race(running);
    const r: Promise<unknown> = start(j, i + 1).finally(() => running.delete(r));
    running.add(r);
    await Bun.sleep(Number(process.env.PROOF_STAGGER_S ?? 20) * 1000);
  }
  await Promise.all(running);
  clearInterval(watch);
  writeFileSync(path.join(OUT, suite, "parallel.json"), JSON.stringify({ copies: jobs.length, availGBAtStart: have, availGBMin: minGB, at: new Date().toISOString() }, null, 1));
  console.error(`parallel pass done; lowest free memory ${minGB.toFixed(1)} GB`);
  for (const [i, j] of jobs.entries()) {
    const f = fileOf(j, i + 1);
    if (!failed(f)) continue;
    if (existsSync(f)) renameSync(f, f.replace(/\.json$/, `.failed-${Date.now()}.json`));
    console.error(`retaking ${path.basename(f)} alone`);
    await start(j, i + 1);
  }
  console.error("series done");
  process.exit(0);
}const retried = new Set<string>();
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