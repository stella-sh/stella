#!/usr/bin/env node
// Publishes the app bundles a first install opens Stella from (scripts/build-app-bundle.mjs; the
// launchers' two-stage install). A bundle is the published app-source commit plus its prebuilt
// boot bundles, so each one is built from that exact commit, on its own platform, with the exact
// Bun the launcher installs there (the runtime bytecode is only taken by that Bun binary).
//
//   node scripts/publish-app-bundle.mjs build --namespace <ns> [--commit <sha> | --staged] [--out <dir>] [--upload] [--force]
//   node scripts/publish-app-bundle.mjs upload --namespace <ns> --dir <dir>
//   node scripts/publish-app-bundle.mjs assemble --namespace <ns> [--commit <sha>] [--promote] [--out <dir>] [--force] [--force-history] [--withdraw <platform,…>]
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
// In production, assemble moves the manifest only to a commit whose source is approved for release
// on that branch (its Stella-Source trailer; scripts/approve-release.mjs) and whose bundles carry the
// approved stella-engine build.
//
// R2 keys: app-bundles/<ns>/<commit>/… (archives and app-bundle-<sha256>.json immutable; entries,
// history.json and app-bundle.json revalidated) and app-bundles/<ns>/app-bundle.json (moves).
// Uploads use `aws s3` when R2_ENDPOINT and R2_BUCKET are set (CI), else `wrangler r2`.
// --base-url overrides where the archives are served from (a local test server; with --out,
// assemble then reads the entries from <out> rather than the public URL); --source reads a git
// remote instead of the namespace's upstream.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELECTRON_ENTRY, PRODUCTION_NAMESPACES, engineKeyOf, requireApproval } from "./lib/release-approval.mjs";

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

if (!["build", "upload", "assemble"].includes(mode)) {
  fail("usage: publish-app-bundle.mjs build|upload|assemble --namespace <ns> [options] (see the top of the file)");
}
const namespace = option("namespace") || fail("Pass --namespace (stella-app-dev or stella-app-prod).");
const backend = (option("backend") || NAMESPACE_BACKENDS[namespace] || fail(`No backend known for ${namespace}; pass --backend.`)).replace(/\/+$/, "");
const prefix = `app-bundles/${namespace}`;
// Production: a write to the namespace's R2 manifests (with --out everything stays local).
const production = PRODUCTION_NAMESPACES.has(namespace) && !has("out");
// Production names its branch wherever the branch decides something: build (which tip it builds)
// and assemble (which manifest moves; defaulting to main once moved main's manifest, which every
// launcher from before the channel split reads, to a rune-only rollback). upload only copies a
// build's immutable, per-commit files and reads no branch.
if (production && mode !== "upload" && !option("branch")) fail(`Pass --branch rune|main for ${namespace} ${mode}.`);
const branch = option("branch", "main");
if (!/^[a-z][a-z0-9-]*$/.test(branch)) fail(`Bad --branch ${branch}.`);
const MANIFEST = branch === "main" ? "app-bundle.json" : `app-bundle-${branch}.json`;
const baseUrl = (option("base-url") || `${RELEASES}/${prefix}`).replace(/\/+$/, "");
const platform = `${{ darwin: "darwin", linux: "linux", win32: "win" }[process.platform]}-${process.arch}`;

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

/**
 * A published JSON file as one of three answers: { state: "present", value }, { state: "absent" }
 * (the store says there is no such file: 404), or { state: "unknown", reason } (a timeout, a 5xx,
 * a body that isn't JSON) after a few tries. Only "absent" may be read as "not published": an
 * unknown read never drops a platform from a manifest or moves one.
 */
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

/** readJsonState for a file that decides what gets published: present → the value, absent → null, unknown → stop. */
const getJson = async (url) => {
  const read = await readJsonState(url);
  if (read.state === "unknown") {
    fail(`Could not read ${url} (${read.reason}); nothing was published. Run it again.`);
  }
  return read.state === "present" ? read.value : null;
};

/** HEAD with the same retries; null when it never answered. */
const head = async (url) => {
  for (let attempt = 1; attempt <= READ_TRIES; attempt++) {
    if (attempt > 1) await sleep(1000 * 2 ** (attempt - 2));
    const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (response && (response.ok || response.status === 404)) return response;
  }
  return null;
};

/** The namespace's upstream as the launchers reach it (or --source, a git remote for local checks); the token stays in git's environment. */
const upstreamAccess = async () => {
  if (option("source")) return { remote: option("source"), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
  const response = await fetch(`${backend}/api/app-source/bootstrap`, { method: "POST", signal: AbortSignal.timeout(30_000) });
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

/** Where `ref` points in the upstream, or null when it doesn't exist. */
const upstreamRef = async (ref) => {
  const { remote, env } = await upstreamAccess();
  const line = run("git", ["ls-remote", remote, ref], { env }).split("\n").find((row) => row.endsWith(`\t${ref}`)) ?? "";
  const sha = line.split(/\s+/)[0];
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
};

/**
 * Write access to the upstream (wrangler's account; --source is used as it is), for promoting a
 * staged commit. The token stays in git's environment.
 */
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

/**
 * Fast-forwards the upstream branch from `from` (null: it doesn't exist yet) to the staged `commit`
 * and drops the staged ref. The push is never forced and carries a lease on `from`: a branch that
 * moved meanwhile refuses it, and nothing else changed.
 */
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

/** Tells the backend's desktops about the branch's new tip (publish-app-source.mjs's release notice). */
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

/**
 * `commit`'s whole history as one pack, deltas computed afresh (Artifacts' own pack barely has
 * any), in <outDir>/<commit>/: history-<sha256>.pack and history.json, the manifest's entry.
 */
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
    // The pack must give a repository holding the commit and everything it reaches.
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

/** The published files of `commit` (the tip when null) in `dir`, without .git. */
const checkoutUpstream = async (commit, dir) => {
  const { remote, env } = await upstreamAccess();
  const gitDir = path.join(dir, ".git");
  const git = (gitArgs) => run("git", ["--git-dir", gitDir, "--work-tree", dir, ...gitArgs], { env });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q"]);
  git(["fetch", "-q", "--depth", "1", "--no-tags", remote, commit ?? `refs/heads/${branch}`]);
  const fetched = git(["rev-parse", "FETCH_HEAD^{commit}"]);
  if (commit && fetched !== commit) fail(`Fetched ${fetched} for ${commit}.`);
  // The engine key (engine + p2p source), which the pinned stella-engine build must be made from.
  const engineTree = engineKeyOf(dir, fetched, ["--git-dir", gitDir]) ?? "";
  git(["-c", "core.autocrlf=false", "checkout", "-q", "--force", fetched]);
  // Its index, beside the tree: Windows bundles carry it (build-app-bundle.mjs --git-index).
  fs.copyFileSync(path.join(gitDir, "index"), `${dir}.git-index`);
  fs.rmSync(gitDir, { recursive: true, force: true });
  return { commit: fetched, engineTree };
};

/**
 * What assemble needs to know of an upstream `commit` against the branch `tip`: whether it is in
 * the branch's history, whether its tree has the Electron app, and the source it was published
 * from (its Stella-Source trailer). Only trees and commits are fetched where the upstream allows.
 */
const inspectUpstream = async (commit, tip, stagedTip) => {
  const { remote, env } = await upstreamAccess();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-inspect-"));
  try {
    const gitDir = path.join(work, "repo.git");
    const git = (gitArgs) => spawnSync("git", ["--git-dir", gitDir, ...gitArgs], { encoding: "utf8", env, maxBuffer: 1 << 26 });
    run("git", ["init", "-q", "--bare", gitDir]);
    const branchRef = `+refs/heads/${branch}:refs/heads/${branch}`;
    const fetchedTip = () => git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).stdout.trim();
    // The tip itself needs only its last commit; anything else the branch's whole history
    // (blobless where the upstream allows it), to place the commit in it.
    const tipOnly = tip !== null && commit === tip && git(["fetch", "-q", "--no-tags", "--depth", "1", remote, branchRef]).status === 0 && fetchedTip() === commit;
    // A staged commit (publish-app-source.mjs --stage): the staged ref's tip, or one before it, with
    // the branch's tip (when there is a branch) in its history, so promoting it is a fast-forward.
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
        return { inBranch, staged: !inBranch && onTip, behind: !inBranch && !onTip, electron, source };
      }
    }
    if (!tipOnly) {
      if (tip === null) return { inBranch: false };
      // After a depth-1 look at a tip that moved meanwhile, the history behind it is fetched too.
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
    return { inBranch: true, electron, source };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};

/** The Bun the launcher installs on this platform (launcher.json), checked against its sha256. */
const launcherBun = (tree, work) => {
  const asset = readJson(path.join(tree, "packages", "desktop", "launcher.json")).bun?.assets?.[platform];
  if (!asset?.url || !asset.sha256 || !asset.member) fail(`launcher.json names no Bun for ${platform}.`);
  const zip = path.join(work, "bun.zip");
  const sources = asset.url.startsWith("https://github.com/") ? [BUN_MIRROR + asset.url.slice("https://github.com/".length), asset.url] : [asset.url];
  for (const url of sources) {
    const got = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", zip, url], { stdio: "inherit" });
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
  if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
  return bin;
};

/** This shell's environment without what would steer the build: an agent's or a dev checkout's Stella, Bun and git settings. */
const buildEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(STELLA_|BUN_|VITE_|GIT_|CLAUDE|NODE_OPTIONS$)/.test(key)));

const r2Put = (key, file, contentType, cacheControl) => {
  if (process.env.R2_ENDPOINT && process.env.R2_BUCKET) {
    run("aws", ["s3", "cp", file, `s3://${BUCKET}/${key}`, "--endpoint-url", process.env.R2_ENDPOINT, "--content-type", contentType, "--cache-control", cacheControl, "--only-show-errors"]);
  } else {
    run("bunx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote", "--content-type", contentType, "--cache-control", cacheControl], { cwd: repoRoot });
  }
  log(`uploaded ${key}`);
};

/** Puts a build folder (<dir>/<commit>/…) in R2: archives first, so no entry names a missing one. */
const uploadDir = (dir) => {
  const files = fs.readdirSync(dir, { recursive: true }).map((name) => String(name).replace(/\\/g, "/")).filter((name) => fs.statSync(path.join(dir, name)).isFile());
  const archives = files.filter((name) => /^[0-9a-f]{40}\/app-[\w-]+\.tar\.gz$/.test(name));
  const entries = files.filter((name) => /^[0-9a-f]{40}\/app-[\w-]+\.json$/.test(name));
  if (!entries.length) fail(`${dir} holds no built bundle (<commit>/app-<platform>.json).`);
  for (const name of entries) {
    const entry = readJson(path.join(dir, name));
    if (!archives.includes(`${name.split("/")[0]}/${entry.file}`)) fail(`${name} names ${entry.file}, which isn't in ${dir}.`);
  }
  for (const name of archives) r2Put(`${prefix}/${name}`, path.join(dir, name), "application/gzip", IMMUTABLE);
  for (const name of entries) r2Put(`${prefix}/${name}`, path.join(dir, name), "application/json", "no-cache");
};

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
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-publish-"));
  try {
    const tree = path.join(work, "tree");
    const { commit, engineTree } = await checkoutUpstream(requested, tree);
    log(`${namespace} ${commit.slice(0, 12)} for ${platform}, backend ${backend}`);
    const bun = launcherBun(tree, work);
    const staged = path.join(work, "out");
    const built = spawnSync(
      bun,
      [
        path.join(repoRoot, "scripts", "build-app-bundle.mjs"),
        ...["--tree", tree, "--commit", commit, "--out", staged, "--backend", backend, "--git-index", `${tree}.git-index`],
        ...(engineTree ? ["--engine-tree", engineTree] : []),
      ],
      { stdio: "inherit", env: buildEnv() },
    );
    if (built.status !== 0) fail(`build-app-bundle.mjs exited ${built.status}`);
    const manifest = readJson(path.join(staged, commit, "app-bundle.json"));
    const entry = manifest.platforms?.[platform];
    if (!entry?.sha256) fail(`build-app-bundle.mjs wrote no ${platform} entry.`);
    // Named by content: a rebuild never meets an edge-cached copy of an earlier archive.
    const file = `app-${platform}-${entry.sha256.slice(0, 16)}.tar.gz`;
    const outDir = path.resolve(option("out") || path.join(work, "publish"));
    fs.mkdirSync(path.join(outDir, commit), { recursive: true });
    fs.copyFileSync(path.join(staged, commit, entry.file), path.join(outDir, commit, file));
    const published = { ...entry, file, url: `${baseUrl}/${commit}/${file}` };
    fs.writeFileSync(path.join(outDir, commit, `app-${platform}.json`), `${JSON.stringify(published, null, 2)}\n`);
    log(`built ${commit.slice(0, 12)}/${file} (${(entry.bytes / 1e6).toFixed(1)} MB) in ${outDir}`);
    if (has("upload")) uploadDir(outDir);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (mode === "upload") {
  uploadDir(path.resolve(option("dir") || fail("Pass --dir <build folder>.")));
}

if (mode === "assemble") {
  const promote = has("promote");
  const [tip, stagedTip] = [await upstreamRef(`refs/heads/${branch}`), await upstreamRef(STAGED_REF)];
  const commit = option("commit") || (promote ? stagedTip : tip);
  if (!commit) fail(promote ? `${namespace} has nothing staged for ${branch} (${STAGED_REF}).` : `The upstream of ${namespace} has no ${branch} branch.`);
  if (!/^[0-9a-f]{40}$/.test(commit)) fail("--commit takes a full commit sha.");
  if (promote && has("force")) fail("--promote puts the newest version live; --force (a rollback) never goes with it.");
  if (commit !== tip && commit !== stagedTip && !has("force")) {
    fail(`${commit.slice(0, 12)} is neither the upstream tip (${tip?.slice(0, 12) ?? "none"}) nor staged: first installs would open an older Stella and update at once. --force assembles it anyway.`);
  }
  // --force waives freshness only: the commit must still be one of this branch's (or the staged one
  // on its tip), and main's manifest (every launcher from before the channel split reads it) only
  // takes a tree with Electron.
  const upstream = await inspectUpstream(commit, tip, stagedTip);
  if (upstream.behind) fail(`The staged ${commit.slice(0, 12)} isn't on the upstream ${branch}'s tip ${tip?.slice(0, 12)} any more (${branch} moved since it was staged); stage it again.`);
  if (!upstream.inBranch && !upstream.staged) fail(`${commit.slice(0, 12)} is not in the upstream ${branch} branch's history; its bundles can't go in ${MANIFEST}.`);
  if (promote && upstream.inBranch && commit !== tip) fail(`${commit.slice(0, 12)} is already behind the upstream ${branch} tip ${tip?.slice(0, 12)}; nothing to promote.`);
  if (branch === "main" && !upstream.electron) {
    fail(`${commit.slice(0, 12)} has no Electron app (${ELECTRON_ENTRY}): main's manifest is read by launchers that can't run it.`);
  }
  let approval = null;
  if (production) {
    if (!upstream.source) fail(`${commit.slice(0, 12)} names no Stella-Source, so no release approval can cover it.`);
    try {
      approval = requireApproval({ cwd: repoRoot, source: upstream.source, branch, label: option("approval") || undefined });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    log(`${commit.slice(0, 12)} is ${upstream.source.slice(0, 12)}, approved by ${approval.name}.`);
  }
  const local = option("out") ? path.resolve(option("out")) : null;
  const withdrawn = new Set(option("withdraw").split(",").map((key) => key.trim()).filter(Boolean));
  for (const key of withdrawn) if (!PLATFORMS.includes(key)) fail(`--withdraw names an unknown platform ${key}.`);
  // What this commit already offers: its current catalog and, when it points here, the branch's
  // moving manifest. A platform either lists may only leave through --withdraw.
  const readLocal = (file) => (fs.existsSync(file) ? readJson(file) : null);
  const [catalogNow, live] = local
    ? [readLocal(path.join(local, commit, "app-bundle.json")), readLocal(path.join(local, MANIFEST))]
    : [await getJson(`${baseUrl}/${commit}/app-bundle.json`), await getJson(`${baseUrl}/${MANIFEST}`)];
  const offered = new Set();
  for (const previous of [catalogNow, live]) {
    if (previous?.commit === commit) for (const key of Object.keys(previous.platforms ?? {})) offered.add(key);
  }
  const platforms = {};
  for (const key of PLATFORMS) {
    const entry = local
      ? fs.existsSync(path.join(local, commit, `app-${key}.json`)) ? readJson(path.join(local, commit, `app-${key}.json`)) : null
      : await getJson(`${baseUrl}/${commit}/app-${key}.json`);
    if (withdrawn.has(key)) {
      log(`${key} withdrawn from ${commit.slice(0, 12)} (--withdraw)`);
      continue;
    }
    if (!entry) {
      if (offered.has(key)) {
        fail(`${key} was offered for ${commit.slice(0, 12)} and its entry is gone; --withdraw ${key} drops it on purpose.`);
      }
      continue;
    }
    if (!local) {
      const served = await head(entry.url);
      const bytes = Number(served?.headers.get("content-length"));
      if (!served?.ok || (bytes && bytes !== entry.bytes)) fail(`${entry.url} isn't served as published (HTTP ${served?.status ?? "none"}, ${bytes} bytes).`);
    }
    if (entry.backend.replace(/\/+$/, "") !== backend) fail(`The ${key} bundle is built for ${entry.backend}, not ${backend}.`);
    if (approval && (entry.engine?.version ?? null) !== approval.engine) {
      fail(`The ${key} bundle carries stella-engine ${entry.engine?.version ?? "none"}; ${approval.name} approved ${approval.engine ?? "none"}.`);
    }
    platforms[key] = entry;
  }
  const found = Object.keys(platforms);
  if (!found.length) fail(`No platform is published for ${commit.slice(0, 12)}.`);
  const missing = PLATFORMS.filter((key) => !platforms[key]);
  const target = local ?? fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-manifest-"));
  fs.mkdirSync(path.join(target, commit), { recursive: true });
  // Launchers that predate `history` ignore it and fetch the history from the upstream.
  let history = has("force-history")
    ? null
    : local
      ? fs.existsSync(path.join(local, commit, "history.json")) ? readJson(path.join(local, commit, "history.json")) : null
      : await getJson(`${baseUrl}/${commit}/history.json`);
  if (history && !local) {
    const served = await head(history.url);
    if (!served) fail(`Could not reach ${history.url}; nothing was published. Run it again.`);
    if (!served.ok || Number(served.headers.get("content-length")) !== history.bytes) history = null;
  }
  if (!history) {
    history = await buildHistory(commit, target);
    if (!local) {
      r2Put(`${prefix}/${commit}/${history.file}`, path.join(target, commit, history.file), "application/x-git-packed-objects", IMMUTABLE);
      r2Put(`${prefix}/${commit}/history.json`, path.join(target, commit, "history.json"), "application/json", "no-cache");
    }
  }
  // The moving manifest only moves once this commit covers every platform it offers now: a
  // platform's live bundle is replaced by a finished, verified one, never by the clone path while
  // its build is still running (#67's win-x64 sent first Windows installs down the clone for ~8
  // minutes). Until then the commit's catalog is published and the manifest stays on the last
  // complete commit, whose installs update to this one. --withdraw lets a platform leave on purpose.
  const waitingOn = live && live.commit !== commit
    ? Object.keys(live.platforms ?? {}).filter((key) => !platforms[key] && !withdrawn.has(key))
    : [];
  // A staged commit goes live only through --promote, and only whole: the branch, the manifest and
  // the release notice move together, so nothing moves while a platform is missing.
  if (promote && waitingOn.length) {
    fail(`${commit.slice(0, 12)} has ${found.join(", ")} but not yet ${waitingOn.join(", ")}, which the live manifest offers; nothing went live. Promote again once they're uploaded (or --withdraw them on purpose).`);
  }
  const holds = waitingOn.length > 0 || (upstream.staged && !promote);
  const manifest = { format: 1, commit, history, platforms };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  // The immutable catalog is named by its own content: assembling the same commit again with
  // another platform set makes a new file and never changes one a cache may keep for a year.
  // <commit>/app-bundle.json is the commit's current catalog, revalidated on every read.
  const catalog = `app-bundle-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`;
  fs.writeFileSync(path.join(target, commit, catalog), text);
  fs.writeFileSync(path.join(target, commit, "app-bundle.json"), text);
  if (!local) {
    r2Put(`${prefix}/${commit}/${catalog}`, path.join(target, commit, catalog), "application/json", IMMUTABLE);
    r2Put(`${prefix}/${commit}/app-bundle.json`, path.join(target, commit, "app-bundle.json"), "application/json", "no-cache");
  }
  // Promoting: the branch first, then at once the manifest. In between (seconds) a first install
  // opens the previous version and is offered this one; the other order would give a first install
  // a version the branch doesn't have yet.
  if (promote && upstream.staged) promoteBranch(commit, tip);
  if (!holds) {
    fs.writeFileSync(path.join(target, MANIFEST), text);
    // no-cache: the edge revalidates every read, so first installs see the move at once.
    if (!local) r2Put(`${prefix}/${MANIFEST}`, path.join(target, MANIFEST), "application/json", "no-cache");
  }
  if (!local) fs.rmSync(target, { recursive: true, force: true });
  if (promote) await announce(commit);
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
