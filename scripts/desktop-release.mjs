#!/usr/bin/env node
// Desktop release coordinator. No command here deploys a worker or moves production.
// Run from a full checkout. See DEPLOY.md for the release-task invocation.
import { execFileSync, spawn } from "node:child_process";
import { parseArgs } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkHolds, checkProof, git, read, releasePlan, resolve, reviewFindings } from "./lib/desktop-release.mjs";
import { ENGINE_SOURCE_DIRS, engineKeyOf, publishedEngineProblems } from "./lib/release-approval.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { positionals, values: opt } = parseArgs({ allowPositionals: true, options: {
  base: { type: "string" }, ref: { type: "string", default: "HEAD" }, incoming: { type: "string" },
  dir: { type: "string" }, "engine-go": { type: "boolean" }, "from-line": { type: "boolean" },
  risk: { type: "string", multiple: true }, commit: { type: "string" }, tip: { type: "string" },
  mirror: { type: "string" }, release: { type: "string" },
} });
const [command] = positionals;
const need = (name) => { if (!opt[name]) throw new Error(`Pass --${name}`); return opt[name]; };
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:STELLA_|VITE_|GIT_|BUN_|NODE_ENV$|NODE_OPTIONS$|NODE_COMPILE_CACHE$|CLOUDFLARE_API_TOKEN$)/.test(key)));
const bun = process.env.STELLA_PUBLISH_BUN || "bun";
const write = (file, data) => fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
const elapsed = (t) => +((Date.now() - t) / 1000).toFixed(2);
const launch = (cmd, args, options = {}) => new Promise((ok, fail) => {
  const proc = spawn(cmd, args, { cwd: root, env, stdio: "inherit", ...options });
  proc.on("error", fail);
  proc.on("close", (code, signal) => code === 0 ? ok() : fail(new Error(`${cmd} ${args[0]} failed: ${signal || code}`)));
});

const HARNESS = "packages/desktop-rune/scripts/session.ts";
const PROMPT_DEFAULTS = "workers/cloud-builder/src/prompts/defaults.generated.ts";

// A new cut has no node_modules yet. The generator needs only @stella/contracts,
// so link that one package for the run.
function syncPromptDefaults(dir) {
  const modules = path.join(dir, "node_modules");
  fs.mkdirSync(path.join(modules, "@stella"), { recursive: true });
  try {
    fs.symlinkSync(path.join(dir, "packages/contracts"), path.join(modules, "@stella/contracts"), "junction");
    execFileSync(bun, ["workers/cloud-builder/scripts/sync-stella-prompt-defaults.ts"], { cwd: dir, env, stdio: ["ignore", "ignore", "inherit"] });
  } finally { fs.rmSync(modules, { recursive: true, force: true }); }
}

function cut(base, incoming, dir) {
  if (fs.existsSync(dir)) throw new Error("--dir must be new; a cut never edits a caller's checkout.");
  git("worktree", "add", "--detach", dir, incoming);
  const run = (args, opts = {}) => execFileSync("git", args, { cwd: dir, ...opts });
  if (!opt["from-line"]) {
    // Net subtractive patch only: the last clean holds from #107, before any
    // pin, notes or feature picks. Conflicts stop in this private worktree.
    const patch = execFileSync("git", ["diff", "--binary", "e704afbe5adbd704225135c0cce0e0bc72ba8ef9", "b2e69bbaa1026209a8f4d4488d1ce15d05f1d0a7"], { cwd: root, maxBuffer: 32 << 20 });
    // Two held files always conflict, so neither is patched. session.ts is the
    // test harness; its hold only dropped two Meetings test variables. The
    // prompt defaults are generated, so write them from the held prompts.
    run(["apply", "--3way", "--index", "--quiet", `--exclude=${HARNESS}`, `--exclude=${PROMPT_DEFAULTS}`], { input: patch });
    syncPromptDefaults(dir);
    run(["add", "--", PROMPT_DEFAULTS]);
  }
  if (!opt["engine-go"]) {
    run(["restore", "--source", base, "--staged", "--worktree", "--", ...ENGINE_SOURCE_DIRS]);
    const file = "packages/desktop/launcher.json";
    const pin = read(path.join(dir, file));
    pin.stellaEngine = JSON.parse(git("show", `${base}:${file}`)).stellaEngine;
    write(path.join(dir, file), pin);
    run(["add", "--", file]);
  }
  if (run(["diff", "--cached", "--name-only"]).length) run(["commit", "-m", `Release line: apply holds${opt["engine-go"] ? "" : `; retain shipped engine ${engineKeyOf(root, base).slice(0, 12)}`}`]);
  const source = run(["rev-parse", "HEAD"]).toString().trim();
  checkHolds(source);
  console.log(JSON.stringify({ dir, base, incoming, source }));
}

async function prepare(plan, dir) {
  if (plan.source !== resolve("HEAD") || git("status", "--porcelain", "--untracked-files=no")) throw new Error("Prepare from a clean checkout of the exact cut.");
  const file = "packages/desktop/launcher.json";
  const pin = read(path.join(root, file));
  const problems = await publishedEngineProblems(pin);
  if (problems.length) throw new Error(problems.join("\n"));
  const version = Object.values(pin.bun.assets)[0].url.match(/\/runtimes\/bun\/([^/]+)\//)?.[1] || pin.bun.version;
  const revision = execFileSync(bun, ["--revision"], { encoding: "utf8" }).trim();
  if (revision.split("+")[0] !== version) throw new Error(`Use STELLA_PUBLISH_BUN for ${version}.`);
  fs.mkdirSync(dir, { recursive: true });
  write(path.join(dir, "review.json"), plan);
  reviewFindings(plan, dir);
  const web = fs.mkdtempSync(path.join(os.tmpdir(), "stella-web-check-"));
  const results = await Promise.allSettled([
    launch(bun, ["run", "gate", "--quick", "--no-engine", "--no-install", "--since", plan.incoming]),
    launch(bun, ["packages/desktop-rune/web/build.ts", "--out", web], { env: { HOME: os.homedir(), PATH: "/usr/bin:/bin" } }),
    ...(plan.risks.some((r) => ["updater", "launcher", "installer"].includes(r.kind)) ? [launch(bun, ["scripts/verify-release-slots.mjs"])] : []),
  ]);
  const count = fs.readdirSync(web).length;
  fs.rmSync(web, { force: true, recursive: true });
  for (const result of results) if (result.status === "rejected") throw result.reason;
  if (!count || resolve("HEAD") !== plan.source || git("status", "--porcelain", "--untracked-files=no")) throw new Error("Empty web build or line changed during checks.");
  write(path.join(dir, "prepared.json"), { source: plan.source, base: plan.base, incoming: plan.incoming, revision, webEntries: count, completed: new Date() });
  write(path.join(dir, "plan.json"), plan);
  console.log(`Prepared ${plan.source}; ${plan.gates.length ? `parallel rehearsals: ${plan.gates.map((g) => g.os).join(", ")}` : "no rehearsal"}.`);
}

// A real publish through a private file:// upstream. Local key, namespace and
// catalogs are fixed here, not flags forwarded from the caller. No R2 or notice.
async function dryRun(dir, base, source) {
  if (fs.existsSync(dir)) throw new Error("Use an empty new --dir for the dry run.");
  const start = Date.now();
  const times = {};
  const step = async (name, action) => {
    const t = Date.now();
    await action();
    times[name] = { start: +((t - start) / 1000).toFixed(2), seconds: elapsed(t) };
    console.log(`${name}: ${times[name].seconds}s`);
  };
  const plan = releasePlan(base, source, { incoming: need("incoming"), extra: opt.risk });
  if (plan.gates.length || plan.findings.length) throw new Error("dry-run measures the no-rehearsal path. Use a real in-app-only change.");
  const mirror = path.resolve(need("mirror")), tip = need("tip");
  if (!/^[0-9a-f]{40}$/.test(tip) || !git("--git-dir", mirror, "log", "-1", "--format=%B", tip).split("\n").includes(`Stella-Source: ${base}`)) throw new Error("Wrong rollback baseline.");
  fs.mkdirSync(dir, { recursive: true });
  const upstream = path.join(dir, "upstream.git"), url = pathToFileURL(upstream).href, out = path.join(dir, "store");
  const key = path.join(dir, "dry.key");
  const common = ["--namespace", "stella-app-rvtest", "--branch", "rune", "--release-key", key];
  const local = ["--source", url, "--out", out, "--backend", "http://127.0.0.1:1", "--base-url", pathToFileURL(out).href];
  const bundle = (mode, ...args) => launch(process.execPath, ["scripts/publish-app-bundle.mjs", mode, ...common, ...local, ...args]);
  try {
    await step("rollback", async () => {
      git("init", "-q", "--bare", upstream);
      git("--git-dir", upstream, "fetch", "-q", "--no-tags", pathToFileURL(mirror).href, `${tip}:refs/heads/rune`);
      await launch(bun, ["scripts/app-release.ts", "keygen", "--key-id", "dry-desktop", "--out", key], { stdio: "ignore" });
    });
    await step("stage", () => launch(process.execPath, ["scripts/publish-app-source.mjs", ...common, "--remote", url, "--ref", source, "--release", need("release"), "--stage"], { env: { ...env, STELLA_PUBLISH_BUN: bun } }));
    const rev = (ref) => git("--git-dir", upstream, "rev-parse", ref);
    const commit = rev("refs/stella/staged/rune");
    if (commit === tip || rev("refs/heads/rune") !== tip) throw new Error("Not a new isolated stage.");
    await Promise.all(["history", "build"].map((mode) => step(mode, () => bundle(mode, "--commit", commit))));
    await step("promote", () => bundle("assemble", "--commit", commit, "--promote"));
    const result = read(path.join(out, "app-bundle-rune.json"));
    if (!result.release || result.commit !== commit || rev("refs/heads/rune") !== commit) throw new Error("Dry promotion failed.");
    const proof = { base, source, tip, commit, platforms: Object.keys(result.platforms), engine: plan.engine, times, seconds: elapsed(start) };
    write(path.join(dir, "dry-run.json"), proof);
    console.log(JSON.stringify(proof));
  } finally { fs.rmSync(key, { force: true }); }
}

if (positionals.length !== 1) throw new Error("Use cut, plan, prepare, check or dry-run. See DEPLOY.md.");
const base = resolve(need("base")), source = resolve(opt.ref);
if (command === "cut") cut(base, source, path.resolve(need("dir")));
else if (command === "dry-run") await dryRun(path.resolve(need("dir")), base, source);
else if (command === "check") checkProof(path.resolve(need("dir")), { base, source, tip: need("tip"), commit: need("commit") });
else if (command === "plan" || command === "prepare") {
  const plan = releasePlan(base, source, { incoming: need("incoming"), engineGo: !!opt["engine-go"], extra: opt.risk });
  console.log(JSON.stringify(plan, null, 2));
  if (command === "prepare") await prepare(plan, path.resolve(need("dir")));
} else throw new Error(`Unknown command ${command}.`);