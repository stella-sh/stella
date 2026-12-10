#!/usr/bin/env node
// Finds the stella-engine builds GitHub Actions already made for an engine version, so a run reuses them
// instead of compiling the same tree again. "Build Rune Engine" (every push) and "Publish Rune Engine" (when it
// compiles) keep each build as the artifact stella-engine-<platform>-<profile>-<features>-<version>: the binary
// stella-engine-<platform>[.exe] with its .sha256 and .json. The version is the engine key
// (scripts/engine-version.mjs: one git tree of the engine and the in-repo crates it links), so a build stored under
// it is the build of exactly that source; profile and features are the rest of the recipe.
//   node scripts/stored-engine-builds.mjs --version <12 hex> --profile dist --features hermes <platform>...
// Prints {"<platform>": "<run id>", ...} for each platform with an unexpired artifact from this repository's own
// runs (newest first), {} when none or when the lookup fails. Needs GITHUB_REPOSITORY and GH_TOKEN (actions: read).

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(`--${name}`);
  if (at < 0 || !args[at + 1]) throw new Error(`--${name} is required`);
  return args.splice(at, 2)[1];
};
const version = option("version");
const profile = option("profile");
const features = option("features");
const platforms = args;
if (!/^[0-9a-f]{12}$/.test(version)) throw new Error(`bad engine version '${version}'`);

const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GH_TOKEN are required");

const storedEngineName = (platform) => `stella-engine-${platform}-${profile}-${features.replaceAll(",", "+")}-${version}`;

const stored = {};
for (const platform of platforms) {
  const name = storedEngineName(platform);
  try {
    const response = await fetch(`${api}/repos/${repo}/actions/artifacts?per_page=30&name=${encodeURIComponent(name)}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const { artifacts = [] } = await response.json();
    const usable = artifacts
      .filter((artifact) => artifact.name === name && !artifact.expired && artifact.workflow_run?.id)
      .filter((artifact) => artifact.workflow_run.repository_id === artifact.workflow_run.head_repository_id)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (usable.length) {
      stored[platform] = String(usable[0].workflow_run.id);
      console.error(`${name}: stored by run ${usable[0].workflow_run.id} (${usable[0].workflow_run.head_branch} ${usable[0].workflow_run.head_sha?.slice(0, 10)}, ${usable[0].created_at})`);
    } else {
      console.error(`${name}: not stored, compile it`);
    }
  } catch (error) {
    console.error(`${name}: lookup failed, compile it (${error.message})`);
  }
}
console.log(JSON.stringify(stored));