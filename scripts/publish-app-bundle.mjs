#!/usr/bin/env node
// Publishes the app bundles a first install opens Stella from (scripts/build-app-bundle.mjs; the
// launchers' two-stage install). A bundle is the published app-source commit plus its prebuilt
// boot bundles, so each one is built from that exact commit, on its own platform, with the exact
// Bun the launcher installs there (the runtime bytecode is only taken by that Bun binary).
//
//   node scripts/publish-app-bundle.mjs build --namespace <ns> [--commit <sha> | --staged] [--out <dir>] [--upload] [--force] [--intel] [--unpinned (with --out only)]
//   node scripts/publish-app-bundle.mjs upload --namespace <ns> --dir <dir>
//   node scripts/publish-app-bundle.mjs history --namespace <ns> --branch rune --commit <staged sha> [--out <dir>]
//   node scripts/publish-app-bundle.mjs assemble --namespace <ns> [--commit <sha>] [--promote --proof-dir <folder>] [--out <dir>] [--force] [--force-history] [--withdraw <platform,…>] [--release-key <file>]
//
// --branch names the upstream branch (packages/contracts/app-source-channel.ts; default main, but
// production must name it). A branch other than main has its own moving manifest,
// app-bundle-<branch>.json, which the backend's APP_BUNDLE_MANIFEST_URL_<BRANCH> names; main's
// app-bundle.json is what older launchers read, so it only ever takes a commit of main's history
// whose tree has the Electron app.
//
// build: fetches the namespace's upstream (the backend's bootstrap, as a launcher does) at its
// tip or --commit and builds this platform's bundle into <out>/<commit>/: the archive, named by
// its sha256, and app-<platform>.json, the platform's manifest entry. --upload puts both in R2.
// upload: puts a build's <dir> in R2, archives before entries (a CI publish job).
// assemble: gathers the published entries of <commit> (default: the upstream tip; --force takes an
// older commit of the branch's history, a rollback, but never one outside it) into
// <commit>/app-bundle-<sha256>.json (immutable, named by its content), <commit>/app-bundle.json (the
// commit's current catalog, revalidated) and the namespace's app-bundle.json, the manifest the
// backend's APP_BUNDLE_MANIFEST_URL names. A platform without an entry keeps the clone install. A
// read that fails (timeout, 5xx) stops assemble with nothing moved; only a 404 means "not
// published", and a platform this commit already offers leaves only through --withdraw. The
// namespace's manifest moves to <commit> only once it has every platform the live manifest offers
// (else the catalog is published and the manifest stays on the last complete commit). It also
// publishes <commit>'s whole history as one git pack (history-<sha256>.pack, the manifest's
// `history`), which hydration indexes instead of fetching it from the upstream: Artifacts serves
// a fresh fetch at ~1.5 MB/s with barely any deltas (96 MB, ~50 s), the repacked history is
// ~37 MB from the CDN. Built once per commit (<commit>/history.json), reused after that.
//
// Staged releases (publish-app-source.mjs --stage) go live in one step, so a first install never
// opens the previous version (or clones) while bundles build: the commit waits at
// refs/stella/staged/<branch>, on top of the branch's tip, where no desktop or backend looks.
// `build --staged` builds its tip; `assemble` of the staged commit publishes its catalog only; and
// `assemble --promote` (the staged tip by default) checks it has every platform the live manifest
// offers, then fast-forwards the branch to it, moves the manifest and tells the backend's desktops
// (the release notice publish-app-source.mjs sends), within seconds of each other. The moving
// manifest is served `no-cache`, so no edge copy of the previous one outlives the move.
//
// In production, assemble moves the manifest only to a commit whose app-source release note
// (publish-app-source.mjs signs it) names a source approved for release on that branch
// (scripts/approve-release.mjs) and whose bundles carry the approved stella-engine build.
//
// Signing (packages/contracts/app-release.ts; key STELLA_APP_RELEASE_SIGNING_KEY or --release-key
// <file>): every entry gets a receipt (stella-app-bundle-receipt: its commit, tree, platform, archive
// sha256, size and engine) when its bytes are uploaded, signed over the archive as hashed there; build
// signs it too when it has a key. With a key, assemble accepts only entries whose receipt verifies,
// downloads every archive and the reused history pack and checks their bytes, takes the commit's
// source release note as the release's identity, and signs the manifest as "release" (the commit,
// tree, the note's issuedAt, each archive's sha256 and engine, the history's sha256). Production
// refuses to upload or assemble without the key; other namespaces work unsigned with a notice, and
// may sign a missing source note themselves. --out writes locally and never moves anything: with
// --promote it needs --source (a test remote) and a namespace other than production.
//
// R2 keys: app-bundles/<ns>/<commit>/… (archives and app-bundle-<sha256>.json immutable; entries,
// history.json and app-bundle.json revalidated) and app-bundles/<ns>/app-bundle.json (moves).
// Uploads use `aws s3` when R2_ENDPOINT and R2_BUCKET are set (CI), else `wrangler r2`.
// --base-url overrides where the archives are served from (a local test server; with --out,
// assemble then reads the entries from <out> rather than the public URL); --source reads a git
// remote instead of the namespace's upstream.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELECTRON_ENTRY, PRODUCTION_NAMESPACES, engineKeyOf, requireApproval } from "./lib/release-approval.mjs";
import { checkProof, checkLine } from "./lib/desktop-release.mjs";
import { ensureReleaseNote, releaseSigner, verifiedReleaseNote } from "./lib/app-release.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [mode, ...args] = process.argv.slice(2);
const option = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);
const log = (message) => console.log(`[publish-app-bundle] ${message}`);
const fail = (message) => {
  console.error(`[publish-app-bundle] ${message}`);
  process.exit(1);
};

const NAMESPACE_BACKENDS = {
  "stella-app-dev": "https://stella-v2-cloud-builder-dev.fromyou.workers.dev",
  "stella-app-prod": "https://stella-v2-cloud-builder-prod.fromyou.workers.dev",
};
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-arm64", "win-x64"];
const BUCKET = process.env.R2_BUCKET || "stella-files";
const RELEASES = (process.env.STELLA_RELEASES_URL || "https://dl.stella.sh").replace(/\/+$/, "");
const BUN_MIRROR = `${RELEASES}/runtimes/github/`;
const IMMUTABLE = "public, max-age=31536000, immutable";

if (!["build", "upload", "history", "assemble"].includes(mode)) {
  fail("usage: publish-app-bundle.mjs build|upload|history|assemble --namespace <ns> [options] (see the top of the file)");
}
const namespace = option("namespace") || fail("Pass --namespace (stella-app-dev or stella-app-prod).");
const backend = (option("backend") || NAMESPACE_BACKENDS[namespace] || fail(`No backend known for ${namespace}; pass --backend.`)).replace(/\/+$/, "");
const prefix = `app-bundles/${namespace}`;
const production = PRODUCTION_NAMESPACES.has(namespace) && (!has("out") || has("upload") || mode === "upload");
if (production && mode !== "upload" && !option("branch")) fail(`Pass --branch rune|main for ${namespace} ${mode}.`);
if (production && has("source")) fail("Production uses its real upstream, never --source.");
const branch = option("branch", "main");
if (!/^[a-z][a-z0-9-]*$/.test(branch)) fail(`Bad --branch ${branch}.`);
const MANIFEST = branch === "main" ? "app-bundle.json" : `app-bundle-${branch}.json`;
const baseUrl = (option("base-url") || `${RELEASES}/${prefix}`).replace(/\/+$/, "");
// A native Node coordinator can supervise Rosetta. Only the launcher-pinned
// Intel Bun executes the builder; the build manifest must say darwin-x64 too.
if (has("fallback-line") && !/^[a-f0-9]{40}$/.test(option("commit"))) fail("A fallback requires the exact staged commit.");
if (has("intel") && (mode !== "build" || process.platform !== "darwin")) fail("--intel is a Mac build option only.");
const platform = has("intel") ? "darwin-x64" : `${{ darwin: "darwin", linux: "linux", win32: "win" }[process.platform]}-${process.arch}`;

const sha256File = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const run = (command, commandArgs, options = {}) => {
  const result = spawnSync(command, commandArgs, { encoding: "utf8", maxBuffer: 1 << 28, ...options });
  if (result.status !== 0) {
    fail(`${path.basename(command)} ${commandArgs[0] ?? ""} exited ${result.status ?? result.error?.message}: ${(result.stderr || "").slice(-600)}`);
  }
  return (result.stdout ?? "").trim();
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const READ_TRIES = 4;

const readJsonState = async (url) => {
  let reason = "";
  for (let attempt = 1; attempt <= READ_TRIES; attempt++) {
    if (attempt > 1) await sleep(1000 * 2 ** (attempt - 2));
    const response = await fetch(`${url}?at=${Date.now()}`, { signal: AbortSignal.timeout(30_000) }).catch((error) => error);
    if (!(response instanceof Response)) {
      reason = response instanceof Error ? response.message : String(response);
      continue;
    }
    if (response.status === 404) return { state: "absent" };
    if (!response.ok) {
      reason = `HTTP ${response.status}`;
      continue;
    }
    try {
      return { state: "present", value: await response.json() };
    } catch (error) {
      reason = `not JSON (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  return { state: "unknown", reason };
};

const getJson = async (url) => {
  const read = await readJsonState(url);
  if (read.state === "unknown") {
    fail(`Could not read ${url} (${read.reason}); nothing was published. Run it again.`);
  }
  return read.state === "present" ? read.value : null;
};

const head = async (url) => {
  for (let attempt = 1; attempt <= READ_TRIES; attempt++) {
    if (attempt > 1) await sleep(1000 * 2 ** (attempt - 2));
    const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (response && (response.ok || response.status === 404)) return response;
  }
  return null;
};

const upstreamAccess = async () => {
  if (option("source")) return { remote: option("source"), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
  const response = await fetch(`${backend}/api/app-source/bootstrap?staged=1`, { method: "POST", signal: AbortSignal.timeout(30_000) });
  const body = response.ok ? await response.json() : null;
  if (!body?.upstream?.remote || !body.upstream.token) fail(`${backend} gave no upstream access (HTTP ${response.status}).`);
  return {
    remote: body.upstream.remote,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${body.upstream.token}`,
    },
  };
};

const STAGED_REF = `refs/stella/staged/${branch}`;

const upstreamRef = async (ref) => {
  const { remote, env } = await upstreamAccess();
  const line = run("git", ["ls-remote", remote, ref], { env }).split("\n").find((row) => row.endsWith(`\t${ref}`)) ?? "";
  const sha = line.split(/\s+/)[0];
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
};

const upstreamWriteAccess = () => {
  if (option("source")) return { remote: option("source"), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
  const wrangler = (commandArgs) =>
    JSON.parse(run("bunx", ["wrangler", "artifacts", ...commandArgs, "--json"], { cwd: path.join(repoRoot, "workers/cloud-builder") }));
  const repo = wrangler(["repos", "get", "upstream", "--namespace", namespace]);
  const issued = wrangler(["repos", "issue-token", "upstream", "--namespace", namespace, "--scope", "write", "--ttl", "900"]);
  const token = issued.plaintext ?? issued.token;
  if (!repo?.remote || !token) fail(`wrangler gave no write access to ${namespace}/upstream.`);
  return {
    remote: repo.remote,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
    },
  };
};

const promoteBranch = (commit, from) => {
  const { remote, env } = upstreamWriteAccess();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-promote-"));
  try {
    const gitDir = path.join(work, "repo.git");
    const git = (gitArgs) => spawnSync("git", ["--git-dir", gitDir, ...gitArgs], { encoding: "utf8", env, maxBuffer: 1 << 26 });
    run("git", ["init", "-q", "--bare", gitDir]);
    if (git(["fetch", "-q", "--no-tags", "--filter=blob:none", remote, commit]).status !== 0) {
      run("git", ["--git-dir", gitDir, "fetch", "-q", "--no-tags", remote, commit], { env });
    }
    const pushed = git(["push", "--porcelain", `--force-with-lease=refs/heads/${branch}:${from ?? ""}`, remote, `${commit}:refs/heads/${branch}`]);
    if (pushed.status !== 0) {
      fail(`Could not move the upstream ${branch} to ${commit.slice(0, 12)} (it may have moved from ${from?.slice(0, 12) ?? "nothing"}); nothing went live. ${(pushed.stdout + pushed.stderr).slice(-400)}`);
    }
    log(`upstream ${branch}: ${from?.slice(0, 12) ?? "(new)"} → ${commit.slice(0, 12)}`);
    const dropped = git(["push", "-q", `--force-with-lease=${STAGED_REF}:${commit}`, remote, `:${STAGED_REF}`]);
    if (dropped.status !== 0) log(`WARNING: ${STAGED_REF} stays (${dropped.stderr.trim().slice(-200)}); the next --stage replaces it.`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};

const withUpstreamRepo = (access, commit, use) => {
  const { remote, env } = access;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-note-"));
  try {
    const gitDir = path.join(work, "repo.git");
    const noteEnv = { ...env, GIT_COMMITTER_NAME: "Stella", GIT_COMMITTER_EMAIL: "release@stella.sh", GIT_AUTHOR_NAME: "Stella", GIT_AUTHOR_EMAIL: "release@stella.sh" };
    const git = (gitArgs, input) => {
      const result = spawnSync("git", ["--git-dir", gitDir, ...gitArgs], { encoding: "utf8", env: noteEnv, input, maxBuffer: 1 << 26 });
      return { status: result.status, stdout: result.stdout ?? "", stderr: `${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}` };
    };
    run("git", ["init", "-q", "--bare", gitDir]);
    if (git(["fetch", "-q", "--no-tags", "--filter=blob:none", remote, commit]).status !== 0) {
      run("git", ["--git-dir", gitDir, "fetch", "-q", "--no-tags", remote, commit], { env });
    }
    return use(git, remote);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};

const sourceRelease = async (commit, signer) => {
  let problem = null;
  const found = withUpstreamRepo(await upstreamAccess(), commit, (git, remote) => {
    try {
      return verifiedReleaseNote({ git, remote, commit, branch, namespace, signer });
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      return null;
    }
  });
  if (found) {
    log(`${commit.slice(0, 12)}'s source release note verifies (${found.keyId}).`);
    return found.statement;
  }
  if (production) {
    fail(problem ?? `${commit.slice(0, 12)} has no app-source release note for ${branch}; publish-app-source.mjs signs it when it publishes or stages.`);
  }
  return withUpstreamRepo(upstreamWriteAccess(), commit, (git, remote) =>
    ensureReleaseNote({ git, remote, commit, branch, namespace, signer, log }));
};

const historyHolds = (pack, commit, tree) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-history-check-"));
  try {
    const gitDir = path.join(work, "check.git");
    const git = (gitArgs, options = {}) => spawnSync("git", ["--git-dir", gitDir, ...gitArgs], { encoding: "utf8", maxBuffer: 1 << 26, ...options });
    run("git", ["init", "-q", "--bare", gitDir]);
    if (git(["index-pack", "--stdin"], { input: fs.readFileSync(pack), stdio: ["pipe", "ignore", "pipe"] }).status !== 0) return false;
    if (git(["rev-parse", "--verify", "--quiet", `${commit}^{tree}`]).stdout.trim() !== tree) return false;
    if (git(["update-ref", "refs/heads/main", commit]).status !== 0) return false;
    return git(["fsck", "--connectivity-only", "--no-dangling", "--no-progress"]).status === 0;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};
const announce = async (expected) => {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(`${backend}/api/app-source/releases`, { method: "POST", signal: AbortSignal.timeout(30_000) });
      if (response.ok) {
        const body = await response.json();
        const version = branch === "main" ? body.version : body.versions?.[branch];
        if (version === expected) {
          log(`told ${backend}'s desktops about ${expected.slice(0, 12)}`);
          return;
        }
        log(`WARNING: ${backend} still reports ${String(version).slice(0, 12)}, not ${expected.slice(0, 12)}`);
      } else {
        log(`WARNING: release notice to ${backend} failed (${response.status})`);
      }
    } catch (error) {
      log(`WARNING: release notice to ${backend} failed: ${error instanceof Error ? error.message : error}`);
    }
    await sleep(attempt * 2_000);
  }
  log("WARNING: desktops see this version when they next connect (or run assemble --promote again to re-send).");
};

const buildHistory = async (commit, outDir) => {
  const { remote, env } = await upstreamAccess();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-history-"));
  try {
    const gitDir = path.join(work, "repo.git");
    const git = (gitArgs, options = {}) => run("git", ["--git-dir", gitDir, ...gitArgs], { env, ...options });
    git(["init", "-q", "--bare"]);
    const started = Date.now();
    git(["-c", "protocol.version=2", "fetch", "-q", "--no-tags", remote, commit]);
    if (git(["rev-parse", "FETCH_HEAD^{commit}"]) !== commit) fail(`Fetched something other than ${commit}.`);
    const staged = path.join(work, "history.pack");
    const fd = fs.openSync(staged, "w");
    try {
      const packed = spawnSync(
        "git",
        ["--git-dir", gitDir, "pack-objects", "--revs", "--stdout", "--no-reuse-delta", "--window=250", "--depth=50", "-q"],
        { env, input: `${commit}\n`, stdio: ["pipe", fd, "pipe"], maxBuffer: 1 << 26 },
      );
      if (packed.status !== 0) fail(`git pack-objects exited ${packed.status}: ${String(packed.stderr ?? "").slice(-600)}`);
    } finally {
      fs.closeSync(fd);
    }
    const check = path.join(work, "check.git");
    run("git", ["init", "-q", "--bare", check]);
    run("git", ["--git-dir", check, "index-pack", "--stdin"], { input: fs.readFileSync(staged), stdio: ["pipe", "ignore", "pipe"] });
    run("git", ["--git-dir", check, "update-ref", "refs/heads/main", commit]);
    run("git", ["--git-dir", check, "fsck", "--connectivity-only", "--no-dangling", "--no-progress"]);
    const sha256 = sha256File(staged);
    const bytes = fs.statSync(staged).size;
    const file = `history-${sha256.slice(0, 16)}.pack`;
    fs.mkdirSync(path.join(outDir, commit), { recursive: true });
    fs.copyFileSync(staged, path.join(outDir, commit, file));
    const entry = { file, url: `${baseUrl}/${commit}/${file}`, sha256, bytes };
    fs.writeFileSync(path.join(outDir, commit, "history.json"), `${JSON.stringify(entry, null, 2)}\n`);
    log(`history of ${commit.slice(0, 12)}: ${(bytes / 1e6).toFixed(1)} MB pack in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return entry;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};

const checkoutUpstream = async (commit, dir) => {
  const { remote, env } = await upstreamAccess();
  const gitDir = path.join(dir, ".git");
  const git = (gitArgs) => run("git", ["--git-dir", gitDir, "--work-tree", dir, ...gitArgs], { env });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q"]);
  git(["fetch", "-q", "--depth", "1", "--no-tags", remote, commit ?? `refs/heads/${branch}`]);
  const fetched = git(["rev-parse", "FETCH_HEAD^{commit}"]);
  if (commit && fetched !== commit) fail(`Fetched ${fetched} for ${commit}.`);
  const engineTree = engineKeyOf(dir, fetched, ["--git-dir", gitDir]) ?? "";
  const tree = git(["rev-parse", `${fetched}^{tree}`]);
  git(["-c", "core.autocrlf=false", "checkout", "-q", "--force", fetched]);
  fs.copyFileSync(path.join(gitDir, "index"), `${dir}.git-index`);
  fs.rmSync(gitDir, { recursive: true, force: true });
  return { commit: fetched, tree, engineTree };
};

const inspectUpstream = async (commit, tip, stagedTip) => {
  const { remote, env } = await upstreamAccess();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-inspect-"));
  try {
    const gitDir = path.join(work, "repo.git");
    const git = (gitArgs) => spawnSync("git", ["--git-dir", gitDir, ...gitArgs], { encoding: "utf8", env, maxBuffer: 1 << 26 });
    run("git", ["init", "-q", "--bare", gitDir]);
    const branchRef = `+refs/heads/${branch}:refs/heads/${branch}`;
    const fetchedTip = () => git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).stdout.trim();
    const tipOnly = tip !== null && commit === tip && git(["fetch", "-q", "--no-tags", "--depth", "1", remote, branchRef]).status === 0 && fetchedTip() === commit;
    if (!tipOnly && stagedTip && commit === stagedTip) {
      const stagedRefspec = `+${STAGED_REF}:${STAGED_REF}`;
      const fetchRefs = (extra) => git(["fetch", "-q", "--no-tags", ...extra, remote, stagedRefspec, ...(tip ? [branchRef] : [])]).status === 0;
      if (!fetchRefs(["--filter=blob:none"]) && !fetchRefs([])) fail(`Could not fetch the upstream ${STAGED_REF}.`);
      const stagedNow = git(["rev-parse", "--verify", "--quiet", STAGED_REF]).stdout.trim();
      const branchNow = tip ? fetchedTip() : "";
      if (stagedNow === commit) {
        const onTip = !branchNow || git(["merge-base", "--is-ancestor", branchNow, commit]).status === 0;
        const inBranch = !!branchNow && git(["merge-base", "--is-ancestor", commit, branchNow]).status === 0;
        const electron = git(["ls-tree", "--name-only", commit, "--", ELECTRON_ENTRY]).stdout.trim() === ELECTRON_ENTRY;
        const source = git(["log", "-1", "--format=%B", commit]).stdout.match(/^Stella-Source: ([0-9a-f]{40})$/m)?.[1] ?? null;
        const tree = git(["rev-parse", `${commit}^{tree}`]).stdout.trim();
        const previous = branchNow ? git(["log", "-1", "--format=%B", branchNow]).stdout.match(/^Stella-Source: ([0-9a-f]{40})$/m)?.[1] : null;
        return { previous, inBranch, staged: !inBranch && onTip, behind: !inBranch && !onTip, electron, source, tree };
      }
    }
    if (!tipOnly) {
      if (tip === null) return { inBranch: false };
      const deepen = fs.existsSync(path.join(gitDir, "shallow")) ? ["--unshallow"] : [];
      if (git(["fetch", "-q", "--no-tags", ...deepen, "--filter=blob:none", remote, branchRef]).status !== 0 &&
          git(["fetch", "-q", "--no-tags", ...deepen, remote, branchRef]).status !== 0) {
        fail(`Could not fetch the upstream ${branch} branch.`);
      }
      if (git(["cat-file", "-e", `${commit}^{commit}`]).status !== 0 || git(["merge-base", "--is-ancestor", commit, fetchedTip()]).status !== 0) {
        return { inBranch: false };
      }
    }
    const electron = git(["ls-tree", "--name-only", commit, "--", ELECTRON_ENTRY]).stdout.trim() === ELECTRON_ENTRY;
    const message = git(["log", "-1", "--format=%B", commit]).stdout;
    const source = message.match(/^Stella-Source: ([0-9a-f]{40})$/m)?.[1] ?? null;
    const tree = git(["rev-parse", `${commit}^{tree}`]).stdout.trim();
    return { inBranch: true, electron, source, tree };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};

const launcherBun = (tree, work) => {
  const asset = readJson(path.join(tree, "packages", "desktop", "launcher.json")).bun?.assets?.[platform];
  if (!asset?.url || !asset.sha256 || !asset.member) fail(`launcher.json names no Bun for ${platform}.`);
  const zip = path.join(work, "bun.zip");
  const sources = asset.url.startsWith("https://github.com/") ? [BUN_MIRROR + asset.url.slice("https://github.com/".length), asset.url] : [asset.url];
  for (const url of sources) {
    const got = spawnSync("curl", ["-fsSL", "--connect-timeout", "8", "--max-time", "45", "--retry", "1", "-o", zip, url], { stdio: "inherit" });
    if (got.status === 0 && sha256File(zip) === asset.sha256) break;
    fs.rmSync(zip, { force: true });
  }
  if (!fs.existsSync(zip)) fail(`Could not download the launcher's Bun (${asset.url}) with sha256 ${asset.sha256}.`);
  const into = path.join(work, "bun");
  fs.mkdirSync(into);
  // bsdtar unpacks zips (System32's on Windows; GNU tar on Linux does not).
  if (process.platform === "win32") run(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", into]);
  else run("unzip", ["-q", zip, "-d", into]);
  const bin = path.join(into, ...asset.member.split("/"));
  if (asset.memberSha256 && sha256File(bin) !== asset.memberSha256.toLowerCase()) {
    fail(`The launcher's Bun ${asset.url} holds a ${asset.member} with sha256 ${sha256File(bin)}, not the pinned ${asset.memberSha256}.`);
  }
  if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
  return bin;
};

const buildEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(STELLA_|BUN_|VITE_|GIT_|CLAUDE|NODE_OPTIONS$|NODE_ENV$|NODE_COMPILE_CACHE$|CLOUDFLARE_|AWS_|R2_)/.test(key)));

// Independent immutable archives can upload together. Publish no entry until all
// archives are present; keep catalog and live-manifest writes strictly ordered.
const r2Put = async (key, file, contentType, cacheControl) => {
  const send = (cmd, argv) => new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd: repoRoot, stdio: ["ignore", "ignore", "inherit"], timeout: 180_000 });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`${cmd} failed on ${key} (${code})`)));
  });
  if (process.env.R2_ENDPOINT && process.env.R2_BUCKET) {
    await send("aws", ["s3", "cp", file, `s3://${BUCKET}/${key}`, "--endpoint-url", process.env.R2_ENDPOINT, "--content-type", contentType, "--cache-control", cacheControl, "--only-show-errors"]);
  } else {
    await send("bunx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote", "--content-type", contentType, "--cache-control", cacheControl]);
  }
  log(`uploaded ${key}`);
};

const engineOfEntry = (entry) =>
  entry.engine ? { version: entry.engine.version, sha256: entry.engine.sha256, member: entry.engine.member ?? null } : null;

let signerMemo;
const signerFor = (required) => {
  if (signerMemo === undefined) {
    try {
      signerMemo = releaseSigner({ keyFile: option("release-key"), required, namespace, log });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  if (required && !signerMemo) fail(`${namespace} needs a signed release: set STELLA_APP_RELEASE_SIGNING_KEY or pass --release-key <file>.`);
  return signerMemo;
};

const signReceipt = (signer, key, commit, entry) =>
  signer.sign("stella-app-bundle-receipt", {
    branch,
    commit,
    tree: entry.tree,
    platform: key,
    sha256: entry.sha256,
    bytes: entry.bytes,
    engine: engineOfEntry(entry),
    ...(entry.deltas ? { deltas: entry.deltas } : {}),
  });

const receiptProblem = (signer, key, commit, tree, entry) => {
  if (!entry.receipt) return "has no receipt";
  const opened = signer.verify("stella-app-bundle-receipt", entry.receipt);
  if (!opened.ok) return `has a receipt that doesn't verify (${opened.reason})`;
  const statement = opened.statement;
  const expected = { namespace, branch, commit, tree, platform: key, sha256: entry.sha256, bytes: entry.bytes };
  const wrong = Object.keys(expected).filter((field) => statement[field] !== expected[field]);
  if (JSON.stringify(statement.engine) !== JSON.stringify(engineOfEntry(entry))) wrong.push("engine");
  if (JSON.stringify(statement.deltas) !== JSON.stringify(entry.deltas)) wrong.push("deltas");
  return wrong.length ? `has a receipt for another ${wrong.join(", ")}` : null;
};

const servedDigest = async (url) => {
  for (let attempt = 1; attempt <= READ_TRIES; attempt++) {
    if (attempt > 1) await sleep(1000 * 2 ** (attempt - 2));
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
      if (response.status === 404) return null;
      if (!response.ok || !response.body) continue;
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of response.body) {
        hash.update(chunk);
        bytes += chunk.length;
      }
      return { sha256: hash.digest("hex"), bytes };
    } catch {}
  }
  fail(`Could not download ${url} to check its bytes; nothing was published. Run it again.`);
};

const localDigest = (file) => (fs.existsSync(file) ? { sha256: sha256File(file), bytes: fs.statSync(file).size } : null);
// Produce one edge per platform from the live signed bundle. Clients that
// skipped releases can replay several edges without extra release work.
// Never sign alternate bytes supplied in an upload's JSON. Derive both raw
// tar hashes ourselves from exactly the archives the receipt covers.
const makeReleaseDeltas = async (signer, key, commit, entry, folder, local = false) => {
  if (branch !== "rune" || !signer) return [];
  const live = local
    ? fs.existsSync(path.join(folder, MANIFEST)) ? readJson(path.join(folder, MANIFEST)) : null
    : await getJson(`${baseUrl}/${MANIFEST}`);
  if (!live?.release || live.commit === commit) return [];
  const opened = signer.verify("stella-app-bundle", live.release);
  if (!opened.ok || opened.statement.namespace !== namespace || opened.statement.branch !== branch || opened.statement.commit !== live.commit) {
    fail("Cannot derive release deltas from an unverified live manifest.");
  }
  const previous = opened.statement.platforms[key];
  if (!previous) return [];
  const file = live.platforms?.[key]?.file;
  if (!/^app-[\w-]+\.tar\.gz$/.test(file)) fail(`Missing prior archive for ${key}`);
  const files = [];
  const save = ({ patch, descriptor }, limit, kind) => {
    if (patch.length >= limit) {
      log(`${key} ${kind} full archive is smaller; omitting delta`);
      return null;
    }
    const name = `${commit}/delta-${descriptor.sha256}.zst`;
    fs.writeFileSync(path.join(folder, name), patch);
    files.push(name);
    log(`${key} ${kind} from ${live.commit.slice(0, 12)}: ${patch.length} bytes instead of ${limit}`);
    return descriptor;
  };
  const fetchBytes = async (url, want) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== want) throw new Error(`Wrong archive digest at ${url}`);
    return bytes;
  };
  const { makeDelta } = await import("./lib/release-delta.mjs");
  const { gunzipSync } = await import("node:zlib");
  const a = local ? fs.readFileSync(path.join(folder, live.commit, file)) : await fetchBytes(`${baseUrl}/${live.commit}/${file}`, previous.sha256);
  const b = fs.readFileSync(path.join(folder, commit, entry.file));
  if (createHash("sha256").update(a).digest("hex") !== previous.sha256 || createHash("sha256").update(b).digest("hex") !== entry.sha256) {
    fail("Cannot make a patch from archives that differ from the signed release or current build.");
  }
  const app = save(makeDelta(gunzipSync(a), gunzipSync(b)), b.length, "app");
  if (!app) return [];
  entry.deltas = { from: live.commit, app };
  if (previous.engine && entry.engine && previous.engine.sha256 !== entry.engine.sha256 && !local) {
    const { engineDeltaTar } = await import("./lib/engine-delta-tar.mjs");
    const zip = (engine) => {
      if (!/^[0-9a-f]{12}$/.test(engine.version)) throw new Error("Invalid engine version");
      return fetchBytes(`${RELEASES}/runtimes/stella-engine/${engine.version}/stella-engine-${key}.zip`, engine.sha256);
    };
    const [before, after] = await Promise.all([zip(previous.engine), zip(entry.engine)]);
    try {
      const engine = save(makeDelta(engineDeltaTar(before, key), engineDeltaTar(after, key)), after.length, "engine");
      if (engine) entry.deltas.engine = { ...engine, baseVersion: previous.engine.version, zipBytes: after.length };
    } catch (error) {
      if (!String(error).includes("Unsupported engine ZIP:")) throw error;
      log(`${key} engine delta omitted; retaining the full signed ZIP: ${error}`);
    }
  }
  return files;
};

const uploadDir = async (dir) => {
  const files = fs.readdirSync(dir, { recursive: true }).map((name) => String(name).replace(/\\/g, "/")).filter((name) => fs.statSync(path.join(dir, name)).isFile());
  const archives = files.filter((name) => /^[0-9a-f]{40}\/app-[\w-]+\.tar\.gz$/.test(name));
  const entries = files.filter((name) => /^[0-9a-f]{40}\/app-[\w-]+\.json$/.test(name));
  if (!entries.length) fail(`${dir} holds no built bundle (<commit>/app-<platform>.json).`);
  const signer = signerFor(production);
  const patches = [];
  for (const name of entries) {
    const [commit, base] = name.split("/");
    const key = base.slice("app-".length, -".json".length);
    const entry = readJson(path.join(dir, name));
    if (!archives.includes(`${commit}/${entry.file}`)) fail(`${name} names ${entry.file}, which isn't in ${dir}.`);
    const archive = path.join(dir, commit, entry.file);
    if (sha256File(archive) !== entry.sha256 || fs.statSync(archive).size !== entry.bytes) fail(`${archive} isn't the archive ${name} names.`);
    if (!signer) continue;
    if (!/^[0-9a-f]{40}$/.test(entry.tree ?? "")) fail(`${name} names no tree; build it again with this script.`);
    delete entry.deltas;
    patches.push(...(await makeReleaseDeltas(signer, key, commit, entry, dir)));
    if (receiptProblem(signer, key, commit, entry.tree, entry)) {
      entry.receipt = signReceipt(signer, key, commit, entry);
      log(`receipt for ${commit.slice(0, 12)} ${key} (${entry.sha256.slice(0, 16)})`);
    }
    fs.writeFileSync(path.join(dir, name), `${JSON.stringify(entry, null, 2)}\n`);
  }
  for (const [names, type, cache] of [[archives, "application/gzip", IMMUTABLE], [patches, "application/octet-stream", IMMUTABLE], [entries, "application/json", "no-cache"]]) {
    for (let i = 0; i < names.length; i += 3) {
      await Promise.all(names.slice(i, i + 3).map((name) => r2Put(`${prefix}/${name}`, path.join(dir, name), type, cache)));
    }
  }
};
const unavailable = (reason) => {
  const line = option("fallback-line");
  if (production && has("intel") && has("staged") && has("upload") && /^release-only\/stella-[a-z0-9.-]+$/.test(line)) {
    log(`${reason}. Dispatching darwin-x64 only for ${option("commit")}.`);
    run("gh", ["workflow", "run", "publish-app-bundles.yml", "--ref", line, "-f", `commit=${option("commit")}`, "-f", "platforms=darwin-x64", "-f", "publish=true", "-f", "uploadOnly=true"], { stdio: "inherit", timeout: 30_000 });
    return new Error("Intel lane handed to CI. Wait for its signed entry, not another local copy.");
  }
  return new Error(`${platform}: ${reason}; use the missing-target lane, not another local copy.`);
};
// spawnSync's timeout still waits for a process in an uninterruptible kernel
// wait (Rosetta on #107). Never block the release task or retry that copy.
const boundedBuild = (bin, argv, ms) => new Promise((resolve, reject) => {
  // Even posix_spawn itself can wait in Rosetta, before JS gets a PID.
  // Start a native exec trampoline first so the timer owns the child's PID.
  const [exe, args] = has("intel") ? ["/usr/bin/env", [bin, ...argv]] : [bin, argv];
  const child = spawn(exe, args, { stdio: "inherit", env: buildEnv() });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL"); // only our exact child; it cannot upload or publish
    child.unref();
    reject(unavailable(`pinned Bun timed out after ${ms / 1000}s`));
  }, ms);
  child.on("error", (error) => { clearTimeout(timer); reject(error); });
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    if (timedOut) return; // the timer already handed this lane off
    if (code === 0) resolve();
    else if (has("intel") && argv[0] === "--revision") reject(unavailable(`Rosetta probe exited ${signal || code}`));
    else reject(new Error(`${platform}: pinned Bun exited ${signal || code}`));
  });
});

if (mode === "build") {
  let requested = option("commit") || null;
  if (has("staged")) {
    const staged = await upstreamRef(STAGED_REF);
    if (!staged) fail(`${namespace} has nothing staged for ${branch} (${STAGED_REF}).`);
    if (requested && requested !== staged) fail(`--commit ${requested.slice(0, 12)} isn't the staged ${staged.slice(0, 12)}.`);
    requested = staged;
  }
  if (requested && !/^[0-9a-f]{40}$/.test(requested)) fail("--commit takes a full commit sha.");
  if (requested && !has("out") && !has("force") && (await getJson(`${baseUrl}/${requested}/app-${platform}.json`))) {
    log(`${platform} is already published for ${requested.slice(0, 12)} (--force builds it again).`);
    process.exit(0);
  }
  if (has("unpinned") && (has("upload") || !has("out"))) fail("--unpinned is for a local build (--out) only; a published bundle keeps the engine pin check.");
  const lock = requested && path.join(os.tmpdir(), `stella-app-build-${requested}-${platform}.lock`);
  if (lock) {
    try { fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 }); }
    catch { fail(`Already claimed: ${lock}. Use that result. Clear only after confirming the owner has ended.`); }
    process.on("exit", () => fs.rmSync(lock, { force: true }));
  }
  // SIGKILL can remain pending until a kernel wait ends. Don't launch a
  // second Intel translation while the last Bun is still stuck in the OS.
  if (has("intel") && /^U\S*\s+.*\/bun-darwin-x64\/bun$/m.test(run("/bin/ps", ["-ax", "-o", "stat=,comm="]))) {
    throw unavailable("An Intel Bun is already in a kernel wait");
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-publish-"));
  try {
    const tree = path.join(work, "tree");
    const { commit, tree: treeSha, engineTree } = await checkoutUpstream(requested, tree);
    log(`${namespace} ${commit.slice(0, 12)} for ${platform}, backend ${backend}`);
    const bun = launcherBun(tree, work);
    const staged = path.join(work, "out");
    if (has("intel")) await boundedBuild(bun, ["--revision"], 8_000);
    await boundedBuild(
      bun,
      [
        path.join(repoRoot, "scripts", "build-app-bundle.mjs"),
        ...["--tree", tree, "--commit", commit, "--out", staged, "--backend", backend, "--git-index", `${tree}.git-index`],
        ...(engineTree ? ["--engine-tree", engineTree] : []),
        // A local rehearsal build (--out, never uploaded) of a tree whose launcher.json engine pin isn't built for its
        // engine source yet; anything published keeps the strict pin check.
        ...(has("unpinned") ? ["--unpinned"] : []),
      ],
      process.platform === "win32" ? 300_000 : 180_000,
    );
    const manifest = readJson(path.join(staged, commit, "app-bundle.json"));
    const entry = manifest.platforms?.[platform];
    if (!entry?.sha256) fail(`build-app-bundle.mjs wrote no ${platform} entry.`);
    const file = `app-${platform}-${entry.sha256.slice(0, 16)}.tar.gz`;
    const outDir = path.resolve(option("out") || path.join(work, "publish"));
    fs.mkdirSync(path.join(outDir, commit), { recursive: true });
    fs.copyFileSync(path.join(staged, commit, entry.file), path.join(outDir, commit, file));
    const published = { ...entry, file, url: `${baseUrl}/${commit}/${file}`, tree: treeSha };
    const signer = has("upload") ? signerFor(production) : signerFor(false);
    if (signer && !has("upload")) await makeReleaseDeltas(signer, platform, commit, published, outDir, true);
    if (signer) published.receipt = signReceipt(signer, platform, commit, published);
    fs.writeFileSync(path.join(outDir, commit, `app-${platform}.json`), `${JSON.stringify(published, null, 2)}\n`);
    log(`built ${commit.slice(0, 12)}/${file} (${(entry.bytes / 1e6).toFixed(1)} MB) in ${outDir}`);
    if (has("upload")) await uploadDir(outDir);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (mode === "upload") {
  await uploadDir(path.resolve(option("dir") || fail("Pass --dir <build folder>.")));
}

// The slow full-history fetch and delta compression depend only on the staged
// commit, not on the last Windows archive. Start this beside all native builds.
if (mode === "history") {
  const commit = option("commit");
  if (!/^[0-9a-f]{40}$/.test(commit) || commit !== await upstreamRef(STAGED_REF)) fail("History needs the exact staged commit.");
  const local = option("out");
  const target = local || fs.mkdtempSync(path.join(os.tmpdir(), "stella-history-"));
  try {
    const history = await buildHistory(commit, target);
    if (!local) {
      await r2Put(`${prefix}/${commit}/${history.file}`, path.join(target, commit, history.file), "application/x-git-packed-objects", IMMUTABLE);
      await r2Put(`${prefix}/${commit}/history.json`, path.join(target, commit, "history.json"), "application/json", "no-cache");
    }
  } finally {
    if (!local) fs.rmSync(target, { recursive: true, force: true });
  }
}

if (mode === "assemble") {
  const promote = has("promote");
  if (promote && has("out") && (PRODUCTION_NAMESPACES.has(namespace) || !option("source"))) {
    fail("--out writes locally and moves nothing: --promote with it needs --source <test remote> and a namespace other than production.");
  }
  const signer = signerFor(production);
  const [tip, stagedTip] = await Promise.all([upstreamRef(`refs/heads/${branch}`), upstreamRef(STAGED_REF)]);
  const commit = option("commit") || (promote ? stagedTip : tip);
  if (!commit) fail(promote ? `${namespace} has nothing staged for ${branch} (${STAGED_REF}).` : `The upstream of ${namespace} has no ${branch} branch.`);
  if (!/^[0-9a-f]{40}$/.test(commit)) fail("--commit takes a full commit sha.");
  if (promote && has("force")) fail("--promote puts the newest version live; --force (a rollback) never goes with it.");
  if (commit !== tip && commit !== stagedTip && !has("force")) {
    fail(`${commit.slice(0, 12)} is neither the upstream tip (${tip?.slice(0, 12) ?? "none"}) nor staged: first installs would open an older Stella and update at once. --force assembles it anyway.`);
  }
  const upstream = await inspectUpstream(commit, tip, stagedTip);
  if (upstream.behind) fail(`The staged ${commit.slice(0, 12)} isn't on the upstream ${branch}'s tip ${tip?.slice(0, 12)} any more (${branch} moved since it was staged); stage it again.`);
  if (!upstream.inBranch && !upstream.staged) fail(`${commit.slice(0, 12)} is not in the upstream ${branch} branch's history; its bundles can't go in ${MANIFEST}.`);
  if (promote && upstream.inBranch && commit !== tip) fail(`${commit.slice(0, 12)} is already behind the upstream ${branch} tip ${tip?.slice(0, 12)}; nothing to promote.`);
  if (branch === "main" && !upstream.electron) {
    fail(`${commit.slice(0, 12)} has no Electron app (${ELECTRON_ENTRY}): main's manifest is read by launchers that can't run it.`);
  }
  if (!/^[0-9a-f]{40}$/.test(upstream.tree ?? "")) fail(`Could not read the tree of ${commit.slice(0, 12)}.`);
  const sourceStatement = signer ? await sourceRelease(commit, signer) : null;
  let approval = null;
  if (production) {
    const source = sourceStatement?.source;
    if (!source) fail(`${commit.slice(0, 12)}'s release note names no source, so no release approval can cover it.`);
    try {
      approval = requireApproval({ cwd: repoRoot, source, branch, label: option("approval") || undefined });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    if (promote && upstream.staged && branch === "rune") {
      if (!upstream.previous || !tip) fail("No previous release for risk comparison and rollback.");
      checkLine(source);
      const plan = checkProof(option("proof-dir"), { base: upstream.previous, source, commit, tip });
      log(`Release proof verified: ${plan.gates.map((g) => g.os).join(", ") || "no startup/update risk"}.`);
    }
    log(`${commit.slice(0, 12)} is ${source.slice(0, 12)} (its signed release note), approved by ${approval.name}.`);
  }
  const local = option("out") ? path.resolve(option("out")) : null;
  const withdrawn = new Set(option("withdraw").split(",").map((key) => key.trim()).filter(Boolean));
  for (const key of withdrawn) if (!PLATFORMS.includes(key)) fail(`--withdraw names an unknown platform ${key}.`);
  const readLocal = (file) => (fs.existsSync(file) ? readJson(file) : null);
  const [catalogNow, live] = local
    ? [readLocal(path.join(local, commit, "app-bundle.json")), readLocal(path.join(local, MANIFEST))]
    : await Promise.all([getJson(`${baseUrl}/${commit}/app-bundle.json`), getJson(`${baseUrl}/${MANIFEST}`)]);
  const offered = new Set();
  for (const previous of [catalogNow, live]) {
    if (previous?.commit === commit) for (const key of Object.keys(previous.platforms ?? {})) offered.add(key);
  }
  const checked = await Promise.all(PLATFORMS.map(async (key) => {
    const entry = local
      ? fs.existsSync(path.join(local, commit, `app-${key}.json`)) ? readJson(path.join(local, commit, `app-${key}.json`)) : null
      : await getJson(`${baseUrl}/${commit}/app-${key}.json`);
    if (withdrawn.has(key)) {
      log(`${key} withdrawn from ${commit.slice(0, 12)} (--withdraw)`);
      return null;
    }
    if (!entry) {
      if (offered.has(key)) {
        fail(`${key} was offered for ${commit.slice(0, 12)} and its entry is gone; --withdraw ${key} drops it on purpose.`);
      }
      return null;
    }
    if (signer) {
      const problem = receiptProblem(signer, key, commit, upstream.tree, entry);
      if (problem) fail(`The ${key} entry of ${commit.slice(0, 12)} ${problem}; nothing was published.`);
      const digest = local ? localDigest(path.join(local, commit, entry.file)) : await servedDigest(entry.url);
      if (digest?.sha256 !== entry.sha256 || digest.bytes !== entry.bytes) {
        fail(`${local ? path.join(local, commit, entry.file) : entry.url} isn't the archive its receipt signs (${digest ? `${digest.sha256.slice(0, 16)}, ${digest.bytes} bytes` : "missing"}); nothing was published.`);
      }
      for (const delta of [entry.deltas?.app, entry.deltas?.engine].filter(Boolean)) {
        const name = `${commit}/delta-${delta.sha256}.zst`;
        const served = local ? localDigest(path.join(local, name)) : await servedDigest(`${baseUrl}/${name}`);
        if (served?.sha256 !== delta.sha256 || served.bytes !== delta.bytes) fail(`${name} is not the patch its receipt signs.`);
      }
    } else if (!local) {
      const served = await head(entry.url);
      const bytes = Number(served?.headers.get("content-length"));
      if (!served?.ok || (bytes && bytes !== entry.bytes)) fail(`${entry.url} isn't served as published (HTTP ${served?.status ?? "none"}, ${bytes} bytes).`);
    }
    if (entry.backend.replace(/\/+$/, "") !== backend) fail(`The ${key} bundle is built for ${entry.backend}, not ${backend}.`);
    if (approval && (entry.engine?.version ?? null) !== approval.engine) {
      fail(`The ${key} bundle carries stella-engine ${entry.engine?.version ?? "none"}; ${approval.name} approved ${approval.engine ?? "none"}.`);
    }
    const { receipt: _receipt, deltas, ...shown } = entry;
    return [key, shown, deltas];
  }));
  const platforms = Object.fromEntries(checked.filter(Boolean));
  const deltas = Object.fromEntries(checked.filter(row => row?.[2]).map(([key, , delta]) => [key, delta]));
  const found = Object.keys(platforms);
  if (!found.length) fail(`No platform is published for ${commit.slice(0, 12)}.`);
  const missing = PLATFORMS.filter((key) => !platforms[key]);
  if (production && promote && branch === "rune" && missing.length) fail(`Missing signed platforms: ${missing.join(", ")}.`);
  if (production && promote && upstream.staged && branch === "rune") {
    const opened = live?.release && signer.verify("stella-app-bundle", live.release);
    if (!opened?.ok || opened.statement.commit !== tip || live.commit !== tip || opened.statement.namespace !== namespace || opened.statement.branch !== branch) {
      fail("Live rollback manifest does not verify against the current tip. Resolve the preceding publish first.");
    }
    fs.writeFileSync(path.join(option("proof-dir"), `rollback-${tip}.json`), JSON.stringify(live));
  }
  const target = local ?? fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-manifest-"));
  fs.mkdirSync(path.join(target, commit), { recursive: true });
  let history = has("force-history")
    ? null
    : local
      ? fs.existsSync(path.join(local, commit, "history.json")) ? readJson(path.join(local, commit, "history.json")) : null
      : await getJson(`${baseUrl}/${commit}/history.json`);
  if (history && signer) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-history-reuse-"));
    try {
      const pack = path.join(scratch, "history.pack");
      if (local) {
        if (fs.existsSync(path.join(local, commit, history.file))) fs.copyFileSync(path.join(local, commit, history.file), pack);
      } else {
        const got = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", pack, history.url], { stdio: "inherit" });
        if (got.status !== 0) fs.rmSync(pack, { force: true });
      }
      const digest = localDigest(pack);
      if (digest?.sha256 !== history.sha256 || digest.bytes !== history.bytes || !historyHolds(pack, commit, upstream.tree)) {
        log(`the published history of ${commit.slice(0, 12)} isn't the pack it names; building it again`);
        history = null;
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  } else if (history && !local) {
    const served = await head(history.url);
    if (!served) fail(`Could not reach ${history.url}; nothing was published. Run it again.`);
    if (!served.ok || Number(served.headers.get("content-length")) !== history.bytes) history = null;
  }
  if (!history) {
    history = await buildHistory(commit, target);
    if (!local) {
      await r2Put(`${prefix}/${commit}/${history.file}`, path.join(target, commit, history.file), "application/x-git-packed-objects", IMMUTABLE);
      await r2Put(`${prefix}/${commit}/history.json`, path.join(target, commit, "history.json"), "application/json", "no-cache");
    }
  }
  const waitingOn = live && live.commit !== commit
    ? Object.keys(live.platforms ?? {}).filter((key) => !platforms[key] && !withdrawn.has(key))
    : [];
  if (promote && waitingOn.length) {
    fail(`${commit.slice(0, 12)} has ${found.join(", ")} but not yet ${waitingOn.join(", ")}, which the live manifest offers; nothing went live. Promote again once they're uploaded (or --withdraw them on purpose).`);
  }
  const holds = waitingOn.length > 0 || (upstream.staged && !promote);
  const release = signer
    ? signer.sign("stella-app-bundle", {
        branch,
        commit,
        tree: upstream.tree,
        source: { issuedAt: sourceStatement.issuedAt },
        platforms: Object.fromEntries(
          Object.entries(platforms).map(([key, entry]) => [
            key,
            entry.engine ? { sha256: entry.sha256, engine: engineOfEntry(entry) } : { sha256: entry.sha256 },
          ]),
        ),
        ...(Object.keys(deltas).length ? { deltas } : {}),
        history: history ? { sha256: history.sha256 } : null,
      })
    : null;
  const manifest = { format: 1, commit, history, platforms, ...(release ? { release } : {}) };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const catalog = `app-bundle-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`;
  fs.writeFileSync(path.join(target, commit, catalog), text);
  fs.writeFileSync(path.join(target, commit, "app-bundle.json"), text);
  if (!local) {
    await r2Put(`${prefix}/${commit}/${catalog}`, path.join(target, commit, catalog), "application/json", IMMUTABLE);
    await r2Put(`${prefix}/${commit}/app-bundle.json`, path.join(target, commit, "app-bundle.json"), "application/json", "no-cache");
  }
  if (promote && upstream.staged) promoteBranch(commit, tip);
  if (!holds) {
    fs.writeFileSync(path.join(target, MANIFEST), text);
    if (!local) await r2Put(`${prefix}/${MANIFEST}`, path.join(target, MANIFEST), "application/json", "no-cache");
  }
  if (!local) fs.rmSync(target, { recursive: true, force: true });
  if (promote && !local) await announce(commit);
  if (upstream.staged && !promote) {
    log(`${commit.slice(0, 12)} is staged: its catalog has ${found.join(", ")}${waitingOn.length ? ` (the live manifest also offers ${waitingOn.join(", ")})` : ""}; ${MANIFEST} stays on ${live?.commit?.slice(0, 12) ?? "nothing"}. assemble --promote puts it live.`);
    process.exit(0);
  }
  if (waitingOn.length) {
    log(`${namespace} ${MANIFEST} stays on ${live.commit.slice(0, 12)}: ${commit.slice(0, 12)} has ${found.join(", ")} but not yet ${waitingOn.join(", ")}, which the live manifest offers. Assemble again once they're uploaded (or --withdraw them on purpose).`);
    process.exit(0);
  }
  log(`${namespace} ${MANIFEST} → ${commit.slice(0, 12)}: ${found.join(", ")}${missing.length ? `; still cloning on ${missing.join(", ")}` : ""}`);
  log(`APP_BUNDLE_MANIFEST_URL${branch === "main" ? "" : `_${branch.toUpperCase()}`} = ${local ? path.join(target, MANIFEST) : `${baseUrl}/${MANIFEST}`}`);
}
