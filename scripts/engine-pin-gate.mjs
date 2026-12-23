#!/usr/bin/env node
// The engine pin gate: a commit that changes the engine (packages/desktop-rune/engine + ../p2p, the engine key of
// scripts/engine-version.mjs) or the phone app (packages/mobile-rune) lands only when GitHub's "Build Rune Engine" has
// built that exact tree green on every shipped target. The answer comes from runs GitHub already has (push runs of
// rune/** branches, dispatch runs titled "Build Rune Engine for <sha>"); the gate never waits on them. An engine built on
// our own machines and recorded in the commit's engine-builds.json (scripts/build-engine-local.mjs) counts as built.
//   node scripts/engine-pin-gate.mjs [--ref <branch|sha>] [--base <ref>] [--dispatch] [--land] [--json]
// --ref       the pin commit (default HEAD); a branch not here is fetched from origin
// --base      what it lands on (default origin/master, or origin/rune/mobile-p2p for a phone tree while master has no
//             phone app). Desktop ships only from master, so the six desktop engines and the htmlpage check are
//             required only when it lands on master; on a phone branch the phone builds are what ship.
// --line      concurrency group for --dispatch when --ref is an immutable SHA instead of a branch
// --dispatch  when a required job has no run yet, start one: master's workflow on --ref's commit
//             (gh workflow run build-rune-engine.yml --ref master -f tree=<sha> -f targets=… -f line=<branch>), building
//             only what is missing: desktop (six engines, htmlpage check, launches) and/or phone (iOS simulator and
//             Android builds with their links). A newer dispatch for the same branch cancels the older one. Hosted macOS
//             runners are scarce (5 at a time), so it waits (PENDING) while a publish runs or another branch's gate run
//             still holds macOS runners: the gate keeps to 2 macOS jobs at a time and releases never queue behind it.
// --land      when green, push the commit with swarm-push (the commit must be HEAD here, and the base's engine and
//             phone trees must not have moved since it branched, or the rebased commit is a tree CI never built)
// Exit: 0 green (or nothing to gate), 1 red (a required job failed on this tree), 2 pending (a job hasn't run or
// is still running: run the gate again later), 3 usage or setup problem.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pushGatedPin } from "./lib/land-engine-pin.mjs";
import { engineKeyOf, ENGINE_PLATFORMS, treeAt } from "./lib/release-approval.mjs";
import { BUILDS_FILE, recordedBuild } from "./local-engine-builds.mjs";

const root = path.resolve(import.meta.dirname, "..");
const REPO = process.env.STELLA_GATE_REPO || "stella-sh/stella";
const WORKFLOW = "build-rune-engine.yml";
const MOBILE_DIR = "packages/mobile-rune";
const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const json = args.includes("--json");
const say = (line) => {
  if (!json) console.log(line);
};
const run = (command, argv, options = {}) => {
  const result = spawnSync(command, argv, { cwd: root, encoding: "utf8", maxBuffer: 1 << 27, ...options });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim(), status: result.status };
};
const git = (...argv) => run("git", argv);
const finish = (code, verdict, extra = {}) => {
  if (json) console.log(JSON.stringify({ verdict, ...extra }, null, 1));
  process.exit(code);
};
const fail = (message) => {
  if (json) finish(3, "error", { error: message });
  console.error(`engine-pin-gate: ${message}`);
  process.exit(3);
};
const gh = (endpoint) => {
  const result = run("gh", ["api", "-H", "Accept: application/vnd.github+json", endpoint]);
  if (!result.ok) fail(`gh api ${endpoint}: ${result.err.slice(-400)}`);
  return JSON.parse(result.out);
};

const resolve = (ref) => {
  const local = git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  if (local.ok) return local.out;
  const fetched = git("fetch", "--quiet", "origin", ref);
  if (!fetched.ok) return null;
  const head = git("rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}");
  return head.ok ? head.out : null;
};
const ensureCommit = (sha) => git("cat-file", "-e", `${sha}^{commit}`).ok || git("fetch", "--quiet", "origin", sha).ok;

const fetched = git("fetch", "--quiet", "origin");
if (!fetched.ok) fail(`could not refresh origin: ${fetched.err.slice(-400)}`);
const refName = option("--ref") ?? "HEAD";
const sha = resolve(refName);
if (!sha) fail(`can't find ${refName} here or on origin`);
const hasPhone = (commit) => Boolean(treeAt(root, commit, `${MOBILE_DIR}/engine`));
const phone = hasPhone(sha);
const masterHasPhone = hasPhone(resolve("origin/master") ?? "origin/master");
const baseName = option("--base") ?? (phone && !masterHasPhone ? "origin/rune/mobile-p2p" : "origin/master");
const base = resolve(baseName);
if (!base) fail(`can't find the base ${baseName}`);

const keysOf = (commit) => {
  const engine = engineKeyOf(root, commit);
  const mobile = treeAt(root, commit, MOBILE_DIR);
  return { engine, phone: engine && mobile ? `${engine}+${mobile}` : null };
};
const keys = keysOf(sha);
if (!keys.engine) fail(`${sha.slice(0, 10)} has no packages/desktop-rune/engine`);
const baseKeys = keysOf(base);
const engineChanged = keys.engine !== baseKeys.engine;
const phoneChanged = phone && keys.phone !== baseKeys.phone;
say(`engine-pin-gate: ${refName} = ${sha.slice(0, 10)}, engine ${keys.engine.slice(0, 12)}${phone ? `, phone app ${keys.phone.slice(-12)}` : ""} (base ${baseName}: ${engineChanged || phoneChanged ? "changed" : "same"})`);
if (!engineChanged && !phoneChanged && !args.includes("--force")) {
  say("engine-pin-gate: nothing to gate, the engine and phone app are the base's");
  finish(0, "unchanged", { sha, engineKey: keys.engine });
}

// The jobs that must be green, by name, and which key their result belongs to.
// Only what the pin changes: the desktop engines when the engine key moved on master, the phone builds when the phone
// app's key (engine + packages/mobile-rune) moved.
const desktop = baseName.replace(/^origin\//, "") === "master" && (engineChanged || args.includes("--force"));
const phoneNeeded = phone && (phoneChanged || args.includes("--force"));
const required = [
  ...(desktop ? ENGINE_PLATFORMS.map((platform) => ({ name: `engine (${platform})`, key: "engine" })) : []),
  ...(desktop && git("cat-file", "-e", `${sha}:packages/desktop-rune/scripts/ci/htmlpage-check/Cargo.toml`).ok
    ? [{ name: "htmlpage (wheel scroll + sticky)", key: "engine" }]
    : []),
  ...(phoneNeeded
    ? [
        { name: "phone (ios-sim build + link)", key: "phone" },
        { name: "phone (android build + link)", key: "phone" },
      ]
    : []),
];

// Every run of the workflow whose tree has these keys, newest first.
const runs = [];
for (let page = 1; page <= 3; page += 1) {
  const batch = gh(`repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=100&page=${page}`).workflow_runs ?? [];
  runs.push(...batch);
  if (batch.length < 100) break;
}
// Only runs of this gate's workflow count: an older build-rune-engine.yml (a branch cut from a line that predates it)
// has no phone or htmlpage jobs and may fail in setup for reasons that say nothing about the tree.
const gateWorkflow = new Map();
const runsGateWorkflow = (commit) => {
  if (!gateWorkflow.has(commit)) {
    const file = ensureCommit(commit) ? git("show", `${commit}:.github/workflows/${WORKFLOW}`) : { ok: false, out: "" };
    gateWorkflow.set(commit, file.ok && file.out.includes("engine-pin-gate.mjs"));
  }
  return gateWorkflow.get(commit);
};
const keyCache = new Map();
const matching = [];
for (const workflowRun of runs) {
  if (!runsGateWorkflow(workflowRun.head_sha)) continue;
  const titled = /^Build Rune Engine for ([0-9a-f]{7,40})\b/.exec(workflowRun.display_title ?? "");
  const commit = workflowRun.event === "workflow_dispatch" && titled ? titled[1] : workflowRun.head_sha;
  if (!keyCache.has(commit)) keyCache.set(commit, ensureCommit(commit) ? keysOf(commit) : null);
  const runKeys = keyCache.get(commit);
  if (!runKeys) continue;
  const engineMatch = runKeys.engine === keys.engine;
  const phoneMatch = keys.phone !== null && runKeys.phone === keys.phone;
  if (engineMatch || phoneMatch) matching.push({ run: workflowRun, commit, engineMatch, phoneMatch });
}

const jobsOf = new Map();
const jobs = (runId) => {
  if (!jobsOf.has(runId)) jobsOf.set(runId, gh(`repos/${REPO}/actions/runs/${runId}/jobs?per_page=100`).jobs ?? []);
  return jobsOf.get(runId);
};

// The branch a dispatch is for (its concurrency group): --ref when it names a branch, else the commit.
const lineOf = (ref, commit) => {
  const name = ref.replace(/^(refs\/heads\/|origin\/)/, "");
  return /^[0-9a-f]{7,40}$/.test(name) || name === "HEAD" ? commit.slice(0, 12) : name;
};
// Why a gate dispatch should wait, or null. A publish (engine or app bundles) in flight goes first; another branch's gate
// run holding or waiting for macOS runners counts as the gate's share (a desktop run takes 2 macOS jobs, a phone run 1).
const PUBLISH_COOLDOWN_MS = 30 * 60 * 1000;
const PUBLISH_WORKFLOWS = [".github/workflows/publish-rune-engine.yml", ".github/workflows/publish-app-bundles.yml"];
const macRunnersBusy = (line) => {
  const inFlight = ["requested", "queued", "waiting", "pending", "in_progress"].flatMap(
    (status) => gh(`repos/${REPO}/actions/runs?status=${status}&per_page=100`).workflow_runs ?? [],
  );
  const publish = inFlight.find((candidate) => PUBLISH_WORKFLOWS.includes(candidate.path));
  if (publish) return `${publish.name} is ${publish.status} (${publish.html_url}) and goes first on the macOS runners`;
  const releaseLine = inFlight.find((candidate) => candidate.path === `.github/workflows/${WORKFLOW}` && /^release[^/]*\//.test(candidate.head_branch ?? ""));
  if (releaseLine) return `release line ${releaseLine.head_branch}'s Build Rune Engine run is ${releaseLine.status} (${releaseLine.html_url})`;
  // A publish that just failed or was cancelled is usually re-run within minutes (#103's was re-run 25 s after this
  // gate dispatched in front of it): hold off for a while after one too.
  for (const file of PUBLISH_WORKFLOWS) {
    const last = gh(`repos/${REPO}/actions/workflows/${path.basename(file)}/runs?per_page=1`).workflow_runs?.[0];
    if (last && last.status === "completed" && last.conclusion !== "success" && Date.now() - Date.parse(last.updated_at) < PUBLISH_COOLDOWN_MS) {
      return `${last.name} ended ${last.conclusion} ${Math.round((Date.now() - Date.parse(last.updated_at)) / 60000)} min ago (${last.html_url}) and is likely to be re-run`;
    }
  }
  for (const candidate of inFlight) {
    if (candidate.path !== `.github/workflows/${WORKFLOW}`) continue;
    const titled = /^Build Rune Engine for [0-9a-f]{7,40} \(([^,]+), /.exec(candidate.display_title ?? "");
    if (!titled || titled[1] === line) continue; // not a gate run, or this branch's own (the new dispatch cancels it)
    const its = jobs(candidate.id);
    const planned = its.some((job) => job.name === "plan" && job.status === "completed");
    const macBusy = its.some((job) => job.status !== "completed" && (job.labels ?? []).some((label) => label.startsWith("macos")));
    if (!planned || macBusy) return `the gate run for ${titled[1]} still holds macOS runners (${candidate.html_url})`;
  }
  return null;
};
const recorded = git("show", `${sha}:${BUILDS_FILE}`);
const local = recorded.ok ? JSON.parse(recorded.out) : null;
const results = required.map((want) => {
  const platform = /^engine \((.+)\)$/.exec(want.name)?.[1];
  const build = platform && recordedBuild(local, { version: keys.engine.slice(0, 12), profile: "dist", features: "hermes" }, platform);
  if (build) return { ...want, state: "green", url: `built on ${build.machine ?? "our machine"}, ${build.sha256.slice(0, 12)}`, run: null };
  let pending = null;
  for (const { run: workflowRun, engineMatch, phoneMatch } of matching) {
    if (want.key === "engine" ? !engineMatch : !phoneMatch) continue;
    const job = jobs(workflowRun.id).find((candidate) => candidate.name === want.name);
    if (!job) continue;
    if (job.status !== "completed") {
      pending ??= { ...want, state: "running", url: job.html_url, run: workflowRun.id };
      continue;
    }
    if (job.conclusion === "success") return { ...want, state: "green", url: job.html_url, run: workflowRun.id };
    if (job.conclusion === "failure" || job.conclusion === "timed_out") {
      // The newest finished result decides; a later green run of the same tree overrides it (it's earlier in the list).
      return { ...want, state: "red", url: job.html_url, run: workflowRun.id };
    }
    // skipped, cancelled: no answer from this run.
  }
  return pending ?? { ...want, state: "missing" };
});

for (const result of results) say(`  ${{ green: "✓", red: "✗", running: "…", missing: "?" }[result.state]} ${result.name}${result.url ? `  ${result.url}` : ""}`);
const red = results.filter((result) => result.state === "red");
const open = results.filter((result) => result.state === "running" || result.state === "missing");
const summary = { sha, engineKey: keys.engine, phoneKey: keys.phone, base: baseName, jobs: results };

if (red.length) {
  say(`engine-pin-gate: RED. ${red.map((result) => result.name).join(", ")} failed on this engine tree: fix it before it lands.`);
  finish(1, "red", summary);
}
if (open.length) {
  let dispatched = null;
  const missing = open.filter((result) => result.state === "missing");
  if (missing.length && args.includes("--dispatch")) {
    const queued = matching.some(({ run: workflowRun, commit }) => workflowRun.event === "workflow_dispatch" && workflowRun.status !== "completed" && commit === sha);
    const wantsDesktop = missing.some((result) => result.key === "engine");
    const wantsPhone = missing.some((result) => result.key === "phone");
    const targets = wantsDesktop && wantsPhone ? "all" : wantsPhone ? "phone" : "desktop";
    const line = option("--line") ?? lineOf(refName, sha);
    const busy = queued ? null : macRunnersBusy(line);
    if (queued) say("engine-pin-gate: a dispatch run for this commit is already queued or running");
    else if (busy) say(`engine-pin-gate: not dispatching yet: ${busy}. Run the gate again when it has finished.`);
    else {
      if (!gh(`repos/${REPO}/commits/${sha}`).sha) fail(`${sha} isn't on origin: push its branch (rune/<name>) first`);
      const started = run("gh", ["workflow", "run", WORKFLOW, "-R", REPO, "--ref", "master", "-f", `tree=${sha}`, "-f", `targets=${targets}`, "-f", `line=${line}`]);
      if (!started.ok) fail(`couldn't dispatch ${WORKFLOW}: ${started.err.slice(-400)}`);
      dispatched = sha;
      say(`engine-pin-gate: dispatched "Build Rune Engine for ${sha} (${line}, ${targets})": run the gate again when it has finished`);
    }
  }
  say(`engine-pin-gate: PENDING. ${open.map((result) => `${result.name} (${result.state})`).join(", ")}${missing.length && !args.includes("--dispatch") ? ". --dispatch starts a run for them" : ""}.`);
  finish(2, "pending", { ...summary, dispatched });
}

say("engine-pin-gate: GREEN on every required target");
if (args.includes("--land")) {
  const head = git("rev-parse", "HEAD").out;
  if (head !== sha) fail(`--land pushes HEAD, but HEAD is ${head.slice(0, 10)}, not ${sha.slice(0, 10)}: check out the pin commit`);
  const branch = baseName.replace(/^origin\//, "");
  try {
    pushGatedPin({ cwd: root, branch, base, sha });
  } catch (error) {
    fail(error.message);
  }
  say(`engine-pin-gate: landed on ${branch}`);
}
finish(0, "green", summary);