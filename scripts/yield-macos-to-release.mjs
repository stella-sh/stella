#!/usr/bin/env node
// Releases go first on hosted macOS runners (5 at a time on this plan, shared by every run). Run by
// .github/workflows/release-macos-priority.yml when a Publish Rune Engine run (or a release line's Build Rune Engine
// run) is requested or starts, and again when it ends:
//   node scripts/yield-macos-to-release.mjs yield  --for <run id>   watch that run; while one of its jobs waits for a
//                                                                     macOS runner, cancel feature Build Rune Engine runs
//                                                                     that hold or wait for one, each with a note (a
//                                                                     neutral check run on its commit) naming the release
//   node scripts/yield-macos-to-release.mjs resume --for <run id>   once that release run succeeded: re-run what it made
//                                                                     yield, unless a newer run of the same branch exists;
//                                                                     when it failed: wait (45 min) for a re-run of it and
//                                                                     watch that like yield (a re-run sends no event)
// Never touched: master's push runs, release-line runs (release*/ branches) and dispatches on master or a release line
// that aren't engine-pin-gate runs ("Build Rune Engine for <sha> (<branch>, <targets>)"). --dry-run says what it would do.
// Needs GH_TOKEN (actions: write, checks: write) and GITHUB_REPOSITORY.

const args = process.argv.slice(2);
const mode = args[0];
const option = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const dryRun = args.includes("--dry-run");
const releaseRunId = option("--for");
const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
if (!["yield", "resume"].includes(mode) || !releaseRunId || !repo || !token) {
  console.error("usage: yield-macos-to-release.mjs yield|resume --for <run id> [--dry-run] (GH_TOKEN, GITHUB_REPOSITORY)");
  process.exit(2);
}

const call = async (method, path, body) => {
  const response = await fetch(`${api}/repos/${repo}/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.status === 204 || response.status === 202 ? {} : response.json();
};
const get = (path) => call("GET", path);

const WORKFLOW = ".github/workflows/build-rune-engine.yml";
const NOTE = "Build Rune Engine: yielded to a release";
const GATE_TITLE = /^Build Rune Engine for ([0-9a-f]{7,40})(?: \(([^,]+), [^)]*\))?/;
const isReleaseLine = (branch) => /^release[^/]*\//.test(branch ?? "");
const release = await get(`actions/runs/${releaseRunId}`);
const summary = [];
const say = (line) => { console.log(line); summary.push(line); };

// Feature runs: what may be asked to yield.
const protectedRun = (run) => {
  if (String(run.id) === String(releaseRunId)) return true;
  if (isReleaseLine(run.head_branch)) return true;
  const gate = GATE_TITLE.exec(run.display_title ?? "");
  if (run.event === "push" && run.head_branch === "master") return true;
  if (run.event === "workflow_dispatch" && run.head_branch === "master" && !(gate && gate[2])) return true;
  return false;
};
const macosJobs = (jobs) => jobs.filter((job) => (job.labels ?? []).some((label) => label.startsWith("macos")));

const yieldFeatureRuns = async (yielded, forJobs) => {
  const inFlight = [];
  for (const status of ["requested", "queued", "waiting", "pending", "in_progress"]) {
    inFlight.push(...((await get(`actions/runs?status=${status}&per_page=100`)).workflow_runs ?? []));
  }
  for (const run of inFlight) {
    if (run.path !== WORKFLOW || protectedRun(run) || yielded.has(run.id)) continue;
    const jobs = (await get(`actions/runs/${run.id}/jobs?per_page=100`)).jobs ?? [];
    const planned = jobs.some((job) => job.name === "plan" && job.status === "completed");
    const holding = macosJobs(jobs).filter((job) => job.status !== "completed");
    // A push run off master never plans macOS jobs; any other run still planning may.
    if (!holding.length && (planned || run.event === "push")) continue;
    yielded.add(run.id);
    const what = holding.length ? holding.map((job) => `${job.name} (${job.status})`).join(", ") : "still planning";
    say(`- ${dryRun ? "would yield" : "yielded"} to ${forJobs}: [${run.display_title.split("\n")[0].slice(0, 90)}](${run.html_url}) on ${run.head_branch}: ${what}`);
    if (dryRun) continue;
    await call("POST", `actions/runs/${run.id}/cancel`);
    const gate = GATE_TITLE.exec(run.display_title ?? "");
    const sha = gate?.[1]?.length === 40 ? gate[1] : run.head_sha;
    await call("POST", "check-runs", {
      name: NOTE,
      head_sha: sha,
      external_id: String(run.id),
      status: "completed",
      conclusion: "neutral",
      output: {
        title: `Yielded its macOS runners to release run ${releaseRunId}`,
        summary: `[${run.display_title.split("\n")[0].slice(0, 120)}](${run.html_url}) was cancelled so [${release.name} ${releaseRunId}](${release.html_url}) on ${release.head_branch} could take the hosted macOS runners first. It is re-run when that release run succeeds (scripts/yield-macos-to-release.mjs resume); an engine-pin-gate run is also re-dispatched by the gate.`,
      },
    }).catch((error) => console.warn(`note on ${sha.slice(0, 10)} failed: ${error.message}`));
  }
};

// Watch the release run until its current attempt ends: whenever one of its jobs waits for a macOS runner, feature
// runs holding or waiting for one are cancelled. A release that needs no macOS (stored, signed builds) makes nothing yield.
const watchAttempt = async (minutes) => {
  const yielded = new Set();
  const deadline = Date.now() + minutes * 60000;
  let waited = false;
  while (Date.now() < deadline) {
    const now = await get(`actions/runs/${releaseRunId}`);
    if (now.status === "completed") break;
    const own = macosJobs((await get(`actions/runs/${releaseRunId}/attempts/${now.run_attempt}/jobs?per_page=100`)).jobs ?? []);
    const waiting = own.filter((job) => job.status !== "in_progress" && job.status !== "completed");
    if (waiting.length) {
      waited = true;
      await yieldFeatureRuns(yielded, waiting.map((job) => job.name).join(", "));
    }
    if (dryRun) break;
    await new Promise((resolve) => setTimeout(resolve, 20000));
  }
  if (!yielded.size) say(waited ? "Its macOS jobs waited, but no feature Build Rune Engine run held or waited for a macOS runner." : "It never waited for a macOS runner: nothing yielded.");
};

if (mode === "yield") {
  await watchAttempt(Number(option("--watch-minutes") ?? 90));
} else {
  // resume: re-run the runs this release made yield, once it has succeeded.
  if (release.conclusion !== "success") {
    // GitHub sends no "requested" event for a re-run (seen on #103's publish), so this job waits for one itself and
    // watches it as the yield job would. The re-run's own "completed" event then resumes or waits again.
    say(`${release.name} ${releaseRunId} attempt ${release.run_attempt} ended ${release.conclusion}: nothing re-run yet; waiting for a re-run of it to give the macOS runners to.`);
    const deadline = Date.now() + Number(option("--rerun-wait-minutes") ?? 45) * 60000;
    while (Date.now() < deadline && !dryRun) {
      const now = await get(`actions/runs/${releaseRunId}`);
      if (now.run_attempt > release.run_attempt && now.status !== "completed") {
        say(`Attempt ${now.run_attempt} started.`);
        await watchAttempt(Number(option("--watch-minutes") ?? 90));
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 30000));
    }
  } else {
    const since = release.run_started_at ?? release.created_at;
    const cancelled = ((await get(`actions/workflows/build-rune-engine.yml/runs?status=cancelled&per_page=100&created=>=${since.slice(0, 10)}`)).workflow_runs ?? [])
      .filter((run) => run.updated_at >= since);
    const newest = ((await get(`actions/workflows/build-rune-engine.yml/runs?per_page=100`)).workflow_runs ?? []);
    let resumed = 0;
    for (const run of cancelled) {
      const gate = GATE_TITLE.exec(run.display_title ?? "");
      const sha = gate?.[1]?.length === 40 ? gate[1] : run.head_sha;
      const notes = (await get(`commits/${sha}/check-runs?filter=all&per_page=100&check_name=${encodeURIComponent(NOTE)}`)).check_runs ?? [];
      if (!notes.some((note) => note.external_id === String(run.id) && note.output?.title?.endsWith(` ${releaseRunId}`))) continue;
      const line = gate?.[2] ?? run.head_branch;
      const newer = newest.find((other) => other.id !== run.id && Date.parse(other.created_at) > Date.parse(run.created_at) && (GATE_TITLE.exec(other.display_title ?? "")?.[2] ?? other.head_branch) === line);
      if (newer) {
        say(`- not re-run: ${run.html_url} (a newer run for ${line} exists: ${newer.html_url})`);
        continue;
      }
      say(`- ${dryRun ? "would re-run" : "re-run"}: [${run.display_title.split("\n")[0].slice(0, 90)}](${run.html_url}) on ${line}`);
      resumed += 1;
      if (!dryRun) await call("POST", `actions/runs/${run.id}/rerun`);
    }
    if (!resumed) say("Nothing to re-run.");
  }
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### macOS runners ${mode === "yield" ? "for" : "after"} [${release.name} ${releaseRunId}](${release.html_url}) (${release.head_branch})\n${summary.join("\n")}\n`);
}