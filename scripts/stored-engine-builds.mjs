#!/usr/bin/env node
// Finds the stella-engine builds GitHub Actions already made for an engine version, so a run reuses them
// instead of compiling the same tree again. "Build Rune Engine" (every push) and "Publish Rune Engine" (when it
// compiles) keep each build as the artifact stella-engine-<platform>-<profile>-<features>-<version>: the binary
// stella-engine-<platform>[.exe] with its .sha256 and .json. Build Rune Engine also keeps master's darwin builds
// signed and packaged as <that name>-app (stella-engine-<platform>.zip, scripts/ci/mac-engine-app.sh). The version
// is the engine key (scripts/engine-version.mjs: one git tree of the engine and the in-repo crates it links), so a
// build stored under it is the build of exactly that source; profile and features are the rest of the recipe.
//   node scripts/stored-engine-builds.mjs --version <12 hex> --profile dist --features hermes [--suffix -app]
//     [--local <engine-builds.json>] [--wait-minutes <n>] <platform>...
// Prints {"<platform>": "<run id>", ...} for each platform with an unexpired artifact from this repository's own
// runs (newest first), or "local" for one built on our own machines and recorded in the commit's engine-builds.json
// (--local, scripts/local-engine-builds.mjs), {} when none or when the lookup fails. With --wait-minutes, a platform that a Build Rune
// Engine run still in progress is building for this engine key is waited for (up to n minutes) instead of being
// reported missing. Needs GITHUB_REPOSITORY and GH_TOKEN (actions: read, contents: read).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { recordedBuild } from "./local-engine-builds.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  if (at < 0 || !args[at + 1]) {
    if (fallback !== undefined) return fallback;
    throw new Error(`--${name} is required`);
  }
  return args.splice(at, 2)[1];
};
const version = option("version");
const profile = option("profile");
const features = option("features");
const suffix = option("suffix", "");
const waitMinutes = Number(option("wait-minutes", "0"));
const localFile = option("local", "");
const platforms = args;
if (!/^[0-9a-f]{12}$/.test(version)) throw new Error(`bad engine version '${version}'`);

const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GH_TOKEN are required");

const get = async (path) => {
  const response = await fetch(`${api}/repos/${repo}/${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return response.json();
};

const storedName = (platform) => `stella-engine-${platform}-${profile}-${features.replaceAll(",", "+")}-${version}${suffix}`;

const lookup = async (platform, { quiet = false } = {}) => {
  const name = storedName(platform);
  try {
    const { artifacts = [] } = await get(`actions/artifacts?per_page=30&name=${encodeURIComponent(name)}`);
    const usable = artifacts
      .filter((artifact) => artifact.name === name && !artifact.expired && artifact.workflow_run?.id)
      .filter((artifact) => artifact.workflow_run.repository_id === artifact.workflow_run.head_repository_id)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (!usable.length) {
      if (!quiet) console.error(`${name}: not stored`);
      return null;
    }
    const run = usable[0].workflow_run;
    console.error(`${name}: stored by run ${run.id} (${run.head_branch} ${run.head_sha?.slice(0, 10)}, ${usable[0].created_at})`);
    return String(run.id);
  } catch (error) {
    console.error(`${name}: lookup failed (${error.message})`);
    return null;
  }
};

// The engine key of a commit from the API, the way scripts/lib/release-approval.mjs engineKeyOf makes it: the engine
// tree alone, or `git mktree` of it with the p2p tree it links.
const keyOfCommit = async (sha) => {
  const entries = await get(`contents/packages/desktop-rune?ref=${sha}`);
  const tree = (name) => entries.find((entry) => entry.name === name && entry.type === "dir")?.sha;
  const engine = tree("engine");
  if (!engine) return null;
  const deps = [["p2p", tree("p2p")]].filter(([, dep]) => dep);
  if (!deps.length) return engine;
  const sorted = [["engine", engine], ...deps].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const body = Buffer.concat(sorted.map(([name, dep]) => Buffer.concat([Buffer.from(`40000 ${name}\0`), Buffer.from(dep, "hex")])));
  return createHash("sha1").update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body])).digest("hex");
};

// Build Rune Engine runs that haven't finished and build this engine key: a push builds its head commit, a dispatch
// with `tree` the commit in its title ("Build Rune Engine for <sha>").
const keys = new Map();
const buildingRuns = async () => {
  const runs = [];
  for (const status of ["in_progress", "queued", "waiting", "pending", "requested"]) {
    const { workflow_runs = [] } = await get(`actions/workflows/build-rune-engine.yml/runs?per_page=30&status=${status}`);
    runs.push(...workflow_runs);
  }
  const matching = [];
  for (const run of runs) {
    if (run.repository?.id !== run.head_repository?.id) continue;
    const commit = run.display_title?.match(/^Build Rune Engine for ([0-9a-f]{7,40})$/)?.[1] ?? run.head_sha;
    if (!keys.has(commit)) keys.set(commit, await keyOfCommit(commit).catch(() => null));
    if (keys.get(commit)?.slice(0, 12) === version) matching.push(run);
  }
  return matching;
};

const local = localFile && existsSync(localFile) ? JSON.parse(readFileSync(localFile, "utf8")) : null;
const stored = {};
for (const platform of platforms) {
  const run = await lookup(platform);
  if (run) stored[platform] = run;
  else {
    const build = recordedBuild(local, { version, profile, features }, platform);
    if (suffix === "-app" ? build?.app : build && !suffix) {
      stored[platform] = "local";
      console.error(`${storedName(platform)}: built on ${build.machine ?? "our machine"} (${build.sha256.slice(0, 12)})`);
    }
  }
}

const deadline = Date.now() + waitMinutes * 60_000;
let missing = platforms.filter((platform) => !stored[platform]);
let announced = false;
while (missing.length && Date.now() < deadline) {
  let runs;
  try {
    runs = await buildingRuns();
  } catch (error) {
    console.error(`could not list Build Rune Engine runs (${error.message}); not waiting`);
    break;
  }
  const waiting = [];
  for (const platform of missing) {
    for (const run of runs) {
      const { jobs = [] } = await get(`actions/runs/${run.id}/jobs?per_page=100`).catch(() => ({}));
      const job = jobs.find((candidate) => candidate.name === `engine (${platform})`);
      // A run whose plan hasn't made its engine jobs yet may still build this platform.
      if ((job && job.status !== "completed") || (!job && !jobs.some((candidate) => candidate.name.startsWith("engine (")))) {
        waiting.push(`${platform} (run ${run.id}${job ? `, ${job.status}` : ""})`);
        break;
      }
    }
  }
  // A job that just completed has uploaded its build: look again before deciding.
  for (const platform of missing) {
    const run = await lookup(platform, { quiet: true });
    if (run) stored[platform] = run;
  }
  missing = missing.filter((platform) => !stored[platform]);
  const still = waiting.filter((entry) => missing.includes(entry.split(" ")[0]));
  if (!still.length) break;
  if (!announced) console.error(`waiting up to ${waitMinutes} min for Build Rune Engine to store this engine: ${still.join(", ")}`);
  announced = true;
  await new Promise((resolve) => setTimeout(resolve, 30_000));
}
for (const platform of missing) console.error(`${storedName(platform)}: not stored, compile it`);
console.log(JSON.stringify(stored));