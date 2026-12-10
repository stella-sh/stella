#!/usr/bin/env bun
// bun run gate: the checks master's CI runs (.github/workflows/ci.yml), run here, before a push. The step list is
// read from ci.yml itself (every job, every matrix entry, every `run:` step but the install), so the gate and CI can't
// drift apart: a check added to CI is a check the gate runs. Run it before `swarm-push`; red here is red on master.
//   bun run gate [--job <id>]... [--list] [--stop] [--no-install] [--no-engine] [--parallel N]
//   bun run gate --quick [--since <rev>]   (what swarm-push runs before a push to stella master)
//   bun run gate --step "<job name> › <step name>"... [--json <file>]
// --job runs only those jobs (ids from --list), --stop stops a job at its first failed step as CI does (by default the
// gate runs every step so one pass shows every red), --parallel caps how many jobs run at once (default 3, 1 while
// the machine's load is over 12). Logs: $TMPDIR/stella-gate/<step>.log; the last lines of each failed step print here.
// When HEAD changes the engine (packages/desktop-rune/engine, ../p2p) or the phone app, the gate also asks
// scripts/engine-pin-gate.mjs whether GitHub has built that exact tree green on every target; not yet is red too.
// --quick runs only what the commits since --since (default origin/master) can break: the static checks that keep
// breaking master (package boundaries, the Effect ratchet, generated files and prompt defaults) and the typecheck of
// every CI package that contains or depends on a changed file; the engine pin check when they touch the engine or the
// phone app; and the whole gate when they change ci.yml, the root package.json, bun.lock or a root tsconfig. A push that
// touches only the engine, docs or other workflows needs no install. --step runs only the named steps (swarm-push uses it
// to ask whether origin/master fails the same step); --json writes {ok, failures: [{job, step, command}]}.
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

let selected = onlyJobs.size ? jobs.filter((job) => onlyJobs.has(job.id) || onlyJobs.has(job.id.split(":")[0])) : jobs;
const ENGINE_DIRS = ["packages/desktop-rune/engine/", "packages/desktop-rune/p2p/", "packages/mobile-rune/"];
let engineCheck = !onlyJobs.size && !flag("--no-engine");
let needsInstall = !flag("--no-install");
const onlySteps = new Set(values("--step"));
if (onlySteps.size) {
  selected = jobs
    .map((job) => ({ ...job, steps: job.steps.filter((step) => onlySteps.has(`${job.name} › ${step.name}`)) }))
    .filter((job) => job.steps.length);
  engineCheck = false;
} else if (flag("--quick")) {
  const since = values("--since")[0] ?? "origin/master";
  const diff = spawnSync("git", ["diff", "--name-only", `${since}...HEAD`], { cwd: root, encoding: "utf8" });
  if (diff.status !== 0) {
    console.error(`gate: can't diff ${since}...HEAD: ${diff.stderr.trim()}`);
    process.exit(2);
  }
  const changed = diff.stdout.split("\n").filter(Boolean);
  const whole = changed.some((file) => file === ".github/workflows/ci.yml" || file === "package.json" || file === "bun.lock" || /^tsconfig[^/]*\.json$/.test(file));
  if (!whole) {
    const engine = changed.filter((file) => ENGINE_DIRS.some((dir) => file.startsWith(dir)));
    const code = changed.filter((file) => !engine.includes(file) && !/^[^/]+\.md$/.test(file) && !file.startsWith(".github/") && !file.startsWith("launcher/"));
    // Workspace packages and what they depend on (workspace: dependencies, transitively).
    const packages = new Map();
    for (const top of ["packages", "workers"]) {
      for (const entry of spawnSync("ls", [path.join(root, top)], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)) {
        try {
          const manifest = JSON.parse(readFileSync(path.join(root, top, entry, "package.json"), "utf8"));
          const deps = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies })
            .filter(([, version]) => String(version).startsWith("workspace:"))
            .map(([name]) => name);
          packages.set(`${top}/${entry}`, { name: manifest.name, deps });
        } catch {}
      }
    }
    const dirOf = new Map([...packages].map(([dir, info]) => [info.name, dir]));
    const reach = (dir, seen = new Set()) => {
      if (seen.has(dir)) return seen;
      seen.add(dir);
      for (const dep of packages.get(dir)?.deps ?? []) if (dirOf.has(dep)) reach(dirOf.get(dep), seen);
      return seen;
    };
    const rootScripts = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
    // The package a typecheck step checks: `bun run <script>` → the root script's `cd <dir>` / `--cwd <dir>`.
    const packageOfStep = (step) => {
      const script = /^bun run ([\w:-]+)\s*$/.exec(step.command.trim())?.[1];
      const dir = /(?:cd|--cwd)\s+([\w./-]+)/.exec(rootScripts[script] ?? "")?.[1];
      return dir?.replace(/\/$/, "");
    };
    const STATIC = /^bun run (check:boundary|check:ratchet|check:generated|prompts:check-defaults)\s*$/;
    selected = jobs
      .map((job) => ({
        ...job,
        steps: job.steps.filter((step) => {
          if (!code.length) return false;
          if (STATIC.test(step.command.trim())) return true;
          if (!/typecheck/.test(step.command)) return false;
          const dir = packageOfStep(step);
          if (!dir || !packages.has(dir)) return true;
          const covered = [...reach(dir)];
          return code.some((file) => covered.some((pkg) => file.startsWith(`${pkg}/`)));
        }),
      }))
      .filter((job) => job.steps.length);
    engineCheck = engine.length > 0 && !flag("--no-engine");
    if (!code.length) needsInstall = false;
    console.log(`gate --quick: ${changed.length} file(s) changed since ${since}; ${selected.reduce((sum, job) => sum + job.steps.length, 0)} step(s)${engineCheck ? " + the engine pin check" : ""}`);
  }
}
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
if (needsInstall && selected.length) {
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

if (engineCheck) {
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
const jsonOut = values("--json")[0];
if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({ ok: failures.length === 0, seconds: Number(total), failures: failures.map(({ job, step }) => ({ job: job.name, step: step.name, command: step.command.trim() })) }));
}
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