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
// Node: the steps run the Node major CI installs (actions/setup-node in ci.yml, from .node-version), found on PATH, in
// mise or nvm, whichever `node` this shell has (often Stella's Bun shim, or a different system Node). Only an older Node
// is red, and so is a `node` in an ancestor directory's node_modules/.bin, which `bun run` puts ahead of PATH.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { detachSharedModules } from "./lib/own-modules.mjs";

const root = path.resolve(import.meta.dir, "..");
const workflowFile = path.join(root, ".github/workflows/ci.yml");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const values = (name) => args.flatMap((arg, at) => (arg === name && args[at + 1] ? [args[at + 1]] : []));
const onlyJobs = new Set(values("--job"));
const temp = path.join(os.tmpdir(), "stella-gate");
const jsonOut = values("--json")[0];
// Red before any step ran (this machine can't run them as CI does): say why, here and in --json.
const refuse = (why) => {
  console.error(`gate: ${why}`);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ ok: false, seconds: 0, failures: [{ job: "gate", step: why, command: "bun run gate" }] }));
  process.exit(1);
};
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
const ciNode = new Set();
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
      if (step.uses?.startsWith("actions/setup-node")) {
        const version = step.with?.["node-version"] ?? (step.with?.["node-version-file"] && readFileSync(path.join(root, step.with["node-version-file"]), "utf8"));
        if (version) ciNode.add(String(version).trim().replace(/^v/, ""));
      }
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

// The Node every step runs: the major CI pins, put first on the steps' PATH through a one-file directory.
const stepPath = (() => {
  if (!selected.length && !engineCheck) return process.env.PATH;
  const want = [...ciNode][0];
  if (!want) return process.env.PATH;
  const wantMajor = Number(/^\d+/.exec(want)?.[0]);
  const exe = process.platform === "win32" ? "node.exe" : "node";
  // bun run (and npm run) put node_modules/.bin of the step's directory and every directory above it first on PATH.
  for (let dir = root, up = path.dirname(dir); ; dir = up, up = path.dirname(dir)) {
    const shadow = path.join(dir, "node_modules", ".bin", exe);
    if (existsSync(shadow)) {
      refuse(`${shadow} shadows Node for every \`bun run\` step here (bun run puts each enclosing directory's node_modules/.bin ahead of PATH), so they can't run the Node ${want} CI runs. Remove the package that installs it (${path.join(dir, "package.json")}), or move this checkout out from under ${dir}.`);
    }
    if (up === dir) break;
  }
  const candidates = [];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
  const mise = spawnSync("mise", ["where", `node@${wantMajor}`], { encoding: "utf8" });
  if (mise.status === 0 && mise.stdout.trim()) candidates.push(path.join(mise.stdout.trim(), "bin", exe));
  const nvm = process.env.NVM_DIR ?? path.join(os.homedir(), ".nvm");
  for (const version of spawnSync("ls", [path.join(nvm, "versions", "node")], { encoding: "utf8" }).stdout?.split("\n").filter(Boolean) ?? []) candidates.push(path.join(nvm, "versions", "node", version, "bin", exe));
  candidates.push(`/opt/homebrew/opt/node@${wantMajor}/bin/node`, `/usr/local/opt/node@${wantMajor}/bin/node`);
  const found = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    // A real Node: not Bun or Electron answering as node (Stella's shell shim runs its Bun as `node`).
    const probe = spawnSync(candidate, ["-p", "[process.version, !!(process.versions.bun || process.versions.electron)].join(' ')"], {
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, NODE_OPTIONS: "", ELECTRON_RUN_AS_NODE: "" },
    });
    const [version, impostor] = probe.stdout?.trim().split(" ") ?? [];
    if (probe.status !== 0 || !version?.startsWith("v") || impostor === "true") continue;
    // Linked as found, not resolved: a version manager's shim (mise) picks its Node by the name it runs as.
    const key = `${realpathSync(candidate)} ${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ bin: candidate, version, major: Number(version.slice(1).split(".")[0]) });
  }
  const node = found.find((entry) => entry.major === wantMajor) ?? found.filter((entry) => entry.major > wantMajor).sort((a, b) => a.major - b.major)[0];
  if (!node) {
    refuse(`CI runs Node ${want} (.node-version), and this machine has ${found.length ? `only ${found.map((entry) => `${entry.version} (${entry.bin})`).join(", ")}` : "no Node"}. Install Node ${wantMajor}: mise use -g node@${wantMajor}, nvm install ${wantMajor}, or brew install node@${wantMajor}.`);
  }
  if (node.major !== wantMajor) console.warn(`gate: no Node ${wantMajor} here, running Node ${node.version}; CI runs Node ${want}`);
  if (process.platform === "win32") return [path.dirname(node.bin), process.env.PATH].join(path.delimiter);
  const dir = path.join(temp, "node", `${node.version}-${Bun.hash(node.bin).toString(36)}`);
  const link = path.join(dir, "node");
  mkdirSync(dir, { recursive: true });
  let current;
  try {
    current = readlinkSync(link);
  } catch {}
  if (current !== node.bin) {
    const staged = `${link}.${process.pid}`;
    symlinkSync(node.bin, staged);
    renameSync(staged, link);
  }
  return [dir, process.env.PATH].join(path.delimiter);
})();

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
const run = (label, command, env, cwd) =>
  new Promise((resolve) => {
    const log = path.join(temp, `${slug(label)}.log`);
    const started = performance.now();
    const child = spawn("bash", ["-eo", "pipefail", "-c", command], {
      cwd,
      env: { ...process.env, ...env, PATH: stepPath, CI: "true", RUNNER_TEMP: temp, FORCE_COLOR: "0" },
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
  if (detachSharedModules(root)) console.log("This checkout shared another one's node_modules; installing its own.");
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
  const pin = spawnSync("node", [path.join(root, "scripts/engine-pin-gate.mjs"), "--ref", "HEAD"], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: stepPath } });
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