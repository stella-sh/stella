#!/usr/bin/env bun
// bun run gate: the checks master's CI runs (.github/workflows/ci.yml), run here, before a push. The step list is
// read from ci.yml itself (every job, every matrix entry, every `run:` step but the install), so the gate and CI can't
// drift apart: a check added to CI is a check the gate runs. Run it before `swarm-push`; red here is red on master.
//   bun run gate [--job <id>]... [--list] [--stop] [--no-install] [--no-engine] [--parallel N]
// --job runs only those jobs (ids from --list), --stop stops a job at its first failed step as CI does (by default the
// gate runs every step so one pass shows every red), --parallel caps how many jobs run at once (default 3, 1 while
// the machine's load is over 12). Logs: $TMPDIR/stella-gate/<step>.log; the last lines of each failed step print here.
// When HEAD changes the engine (packages/desktop-rune/engine, ../p2p) or the phone app, the gate also asks
// scripts/engine-pin-gate.mjs whether GitHub has built that exact tree green on every target; not yet is red too.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const workflowFile = path.join(root, ".github/workflows/ci.yml");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const values = (name) => args.flatMap((arg, at) => (arg === name && args[at + 1] ? [args[at + 1]] : []));
const onlyJobs = new Set(values("--job"));
const temp = path.join(os.tmpdir(), "stella-gate");
mkdirSync(temp, { recursive: true });

const workflow = Bun.YAML.parse(readFileSync(workflowFile, "utf8"));
const expand = (text, matrix) =>
  String(text)
    .replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (_, key) => String(matrix[key] ?? ""))
    .replace(/\$\{\{\s*runner\.temp\s*\}\}/g, temp)
    .replace(/\$\{\{\s*env\.([\w-]+)\s*\}\}/g, (_, key) => process.env[key] ?? "")
    .replace(/\$\{\{\s*runner\.os\s*\}\}/g, os.platform() === "darwin" ? "macOS" : os.platform() === "win32" ? "Windows" : "Linux");

const isInstall = (command) => /^bun install\b/.test(command.trim());
const ciBun = new Set();
const installs = new Map();
const jobs = [];
for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
  const matrices = job.strategy?.matrix?.include ?? [{}];
  for (const matrix of matrices) {
    const name = expand(job.name ?? id, matrix);
    const jobId = matrices.length > 1 ? `${id}:${Object.values(matrix).at(-1)}` : id;
    const steps = [];
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("oven-sh/setup-bun") && step.with?.["bun-version"]) ciBun.add(String(step.with["bun-version"]));
      if (!step.run) continue;
      if (step.if && !/^\s*(?:always\(\)|success\(\))\s*$/.test(String(step.if))) continue;
      const command = expand(step.run, matrix);
      const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, expand(value, matrix)]));
      if (isInstall(command)) {
        installs.set(command.trim(), env);
        continue;
      }
      steps.push({ name: expand(step.name ?? command, matrix), command, env, cwd: step["working-directory"] ? path.join(root, step["working-directory"]) : root });
    }
    jobs.push({ id: jobId, name, steps });
  }
}

if (flag("--list")) {
  for (const job of jobs) {
    console.log(`${job.id}  (${job.name})`);
    for (const step of job.steps) console.log(`    ${step.name}: ${step.command.trim().split("\n")[0]}`);
  }
  process.exit(0);
}

const selected = onlyJobs.size ? jobs.filter((job) => onlyJobs.has(job.id) || onlyJobs.has(job.id.split(":")[0])) : jobs;
if (onlyJobs.size && selected.length === 0) {
  console.error(`gate: no job ${[...onlyJobs].join(", ")}; --list shows them`);
  process.exit(2);
}
const localBun = Bun.version;
if (ciBun.size && !ciBun.has(localBun)) console.warn(`gate: this Bun is ${localBun}, CI runs ${[...ciBun].join(", ")}`);

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
const run = (label, command, env, cwd) =>
  new Promise((resolve) => {
    const log = path.join(temp, `${slug(label)}.log`);
    const started = performance.now();
    const child = spawn("bash", ["-eo", "pipefail", "-c", command], {
      cwd,
      env: { ...process.env, ...env, CI: "true", RUNNER_TEMP: temp, FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("close", (code) => {
      const output = Buffer.concat(chunks).toString("utf8");
      writeFileSync(log, output);
      resolve({ ok: code === 0, seconds: (performance.now() - started) / 1000, log, output });
    });
  });

const started = performance.now();
if (!flag("--no-install")) {
  for (const [command, env] of installs) {
    const result = await run("install", command, env, root);
    if (!result.ok) {
      console.error(`✗ ${command} (${result.seconds.toFixed(0)} s)\n${result.output.split("\n").slice(-40).join("\n")}`);
      process.exit(1);
    }
    console.log(`✓ ${command} (${result.seconds.toFixed(1)} s)`);
  }
}

const load = os.loadavg()[0];
const parallel = Number(values("--parallel")[0]) || (load > 12 ? 1 : 3);
const failures = [];
const queue = [...selected];
const worker = async () => {
  for (let job = queue.shift(); job; job = queue.shift()) {
    for (const step of job.steps) {
      const result = await run(`${job.id}-${step.name}`, step.command, step.env, step.cwd);
      console.log(`${result.ok ? "✓" : "✗"} ${job.name} › ${step.name} (${result.seconds.toFixed(1)} s)`);
      if (!result.ok) {
        failures.push({ job, step, result });
        if (flag("--stop")) break;
      }
    }
  }
};
await Promise.all(Array.from({ length: Math.min(parallel, selected.length) }, worker));

if (!onlyJobs.size && !flag("--no-engine")) {
  const pin = spawnSync("node", [path.join(root, "scripts/engine-pin-gate.mjs"), "--ref", "HEAD"], { cwd: root, encoding: "utf8" });
  const output = `${pin.stdout ?? ""}${pin.stderr ?? ""}`.trim();
  if (pin.status === 0) {
    if (!/nothing to gate/.test(output)) console.log(`✓ engine pin: green on every target`);
  } else {
    const why = pin.status === 2
      ? "not built on every target yet: push the branch as rune/<name>, run node scripts/engine-pin-gate.mjs --dispatch, and land when it's green"
      : "red on GitHub for this engine tree";
    console.log(`✗ engine pin: ${why}`);
    failures.push({ job: { name: "Engine pin" }, step: { name: "engine-pin-gate", command: "node scripts/engine-pin-gate.mjs --ref HEAD" }, result: { log: "(printed below)", output } });
  }
}

const total = ((performance.now() - started) / 1000).toFixed(0);
if (failures.length === 0) {
  console.log(`gate: green, ${selected.reduce((sum, job) => sum + job.steps.length, 0)} steps of ${selected.length} CI jobs in ${total} s`);
  process.exit(0);
}
for (const { job, step, result } of failures) {
  console.error(`\n✗ ${job.name} › ${step.name}\n  $ ${step.command.trim().split("\n").join("\n    ")}\n  log: ${result.log}`);
  console.error(result.output.trimEnd().split("\n").slice(-40).map((line) => `  | ${line}`).join("\n"));
}
console.error(`\ngate: RED, ${failures.length} failed step(s) in ${total} s. Master's CI fails the same way: fix before pushing.`);
process.exit(1);