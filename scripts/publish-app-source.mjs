#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ENGINE_SOURCE_DIRS,
  engineKeyOf,
  enginePinProblems,
  hasElectronAt,
  PRODUCTION_NAMESPACES,
  publishedEngineProblems,
  requireApproval,
  treeAt,
} from "./lib/release-approval.mjs";
import { checkLine, checkPrepared } from "./lib/desktop-release.mjs";
import { ensureReleaseNote, releaseSigner } from "./lib/app-release.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPSTREAM_REPO = "upstream";

const EXCLUDED_PATHS = [
  ".agents",
  ".codex",
  ".github",
  "infra",
  "launcher",
  "workers",
  "packaging",
  "packages/desktop/resources/models",
  "packages/executor-cloud",
  "packages/mobile",
  "packages/mobile-screenshots",
  "packages/native/wakeword/vendor/livekit-wakeword/tests",
  "packages/website",
  "packages/stella-office/vendor/officecli/plugins",
  "packages/stella-office/vendor/officecli/schemas",
  "packages/stella-office/vendor/officecli/skills",
  "packages/stella-office/vendor/officecli/src",
  "AGENTS.md",
  "CLAUDE.md",
  "DEPLOY.md",
  "SELF_HOSTING.md",
  "TESTING.md",
  "eslint.workers.config.js",
];
const KEPT_ROOT_SCRIPTS = new Set(["lib/entry-point.mjs", "lib/module-paths.mjs"]);
const INSTALL_GUIDE = "scripts/app-source/install-guide.md";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const namespace = option("namespace", "");
if (!namespace) {
  console.error("usage: publish-app-source.mjs --namespace <stella-app-dev|stella-app-prod|...> [--ref <sha>] [--release <n>] [--stage] [--out <dir>] [--backend <url>] [--release-key <file>] [--remote <git url>]");
  process.exit(1);
}
const ref = option("ref", "HEAD");
const outDir = option("out", "");
const depsSeed = args.includes("--deps-seed");
let releaseNumber = option("release", "");
if (releaseNumber && !/^\d{1,6}$/.test(releaseNumber)) throw new Error(`--release must be a number, got ${releaseNumber}`);
const approvalLabel = option("approval", "");
const production = PRODUCTION_NAMESPACES.has(namespace) && !outDir;
const depsSeedBaseUrl = option("deps-seed-base-url", "");
// The install tree's bun.lock is re-saved below with `bun install --lockfile-only`, and Bun versions write it
// differently (1.4.0 drops the `hasInstallScript` flags 1.4.4+ keep). A release published with another Bun than the
// last one then moves bun.lock for nothing, and every install takes it as a dependency change (a restart that installs
// packages, no prepared boot bundles, the Update button on Windows). So the lock is always written by the Bun the
// installs run: packages/desktop/launcher.json at the published ref, from STELLA_PUBLISH_BUN or PATH.
const lockBun = (() => {
  const bun = process.env.STELLA_PUBLISH_BUN?.trim() || "bun";
  const pin = JSON.parse(execFileSync("git", ["show", `${ref}:packages/desktop/launcher.json`], { cwd: repoRoot, encoding: "utf8" })).bun;
  const label = Object.values(pin.assets ?? {}).map((asset) => asset.url?.match(/\/runtimes\/bun\/([^/]+)\//)?.[1]).find(Boolean) ?? pin.version;
  let revision = "";
  try {
    revision = execFileSync(bun, ["--revision"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {}
  if (revision !== label && !revision.startsWith(`${label}+`)) {
    const message = `bun.lock must be written by the Bun installs run (${label}, packages/desktop/launcher.json), but ${bun} is ${revision || "not runnable"}. Put that Bun first on PATH or set STELLA_PUBLISH_BUN to it (Stella keeps it in its runtimes folder as bun-${pin.version}).`;
    if (production) {
      console.error(message);
      process.exit(1);
    }
    console.warn(message);
  }
  return bun;
})();
let branch = option("branch", "");
const stage = args.includes("--stage");
let signer = null;
if (!outDir) {
  try {
    signer = releaseSigner({ keyFile: option("release-key", ""), required: production, namespace, log: (line) => console.log(line) });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const NAMESPACE_BACKENDS = {
  "stella-app-dev": "https://stella-v2-cloud-builder-dev.fromyou.workers.dev",
  "stella-app-prod": "https://stella-v2-cloud-builder-prod.fromyou.workers.dev",
  "stella-app-acceptance": "https://stella-v2-cloud-builder-basic-nightingale-118.fromyou.workers.dev",
};
const backend = option("backend", NAMESPACE_BACKENDS[namespace]);
const remoteOverride = production ? "" : option("remote", "");

const MIRROR_BASE = "https://dl.stella.sh/runtimes/github/";
const ensureBunMirrored = async (dir) => {
  const assets = Object.values(
    JSON.parse(readFileSync(path.join(dir, "packages/desktop/launcher.json"), "utf8")).bun?.assets ?? {},
  );
  const missing = [];
  for (const { url } of assets) {
    if (!url?.startsWith("https://github.com/")) continue;
    const mirror = MIRROR_BASE + url.slice("https://github.com/".length);
    const head = await fetch(mirror, { method: "HEAD", signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!head?.ok) missing.push(url);
  }
  if (!missing.length) {
    console.log(`Bun: all ${assets.length} launcher.json assets are on the R2 mirror.`);
    return;
  }
  console.log(`Bun: mirroring ${missing.length} launcher.json asset(s) to R2: ${missing.join(", ")}`);
  const mirrored = spawnSync("node", ["scripts/mirror-runtimes.mjs", "--launcher-only"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (mirrored.status !== 0) {
    console.warn("WARNING: mirroring Bun to R2 failed; launchers will download it from GitHub until it is mirrored " +
      "(node scripts/mirror-runtimes.mjs --launcher-only).");
  }
};

const announce = async (expected) => {
  if (!backend) {
    console.log(`No backend follows ${namespace}; pass --backend <url> to tell its desktops.`);
    return;
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(`${backend.replace(/\/+$/, "")}/api/app-source/releases`, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        const body = await response.json();
        const version = branch === "main" ? body.version : body.versions?.[branch];
        if (version === expected) {
          console.log(`Told ${backend}'s desktops about ${String(version).slice(0, 12)}.`);
          return;
        }
        console.warn(`${backend} still reports ${String(version).slice(0, 12)}, not ${expected.slice(0, 12)}.`);
      } else {
        console.warn(`Release notice to ${backend} failed (${response.status}).`);
      }
    } catch (error) {
      console.warn(`Release notice to ${backend} failed: ${error instanceof Error ? error.message : error}`);
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
  }
  console.warn("Desktops will see this version when they next connect.");
};

const run = (command, commandArgs, options = {}) =>
  execFileSync(command, commandArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options }).trim();

const wrangler = (commandArgs) => {
  const result = spawnSync("bunx", ["wrangler", "artifacts", ...commandArgs, "--json"], {
    cwd: path.join(repoRoot, "workers/cloud-builder"),
    encoding: "utf8",
  });
  if (result.status !== 0) return { ok: false, output: `${result.stdout}\n${result.stderr}` };
  return { ok: true, value: JSON.parse(result.stdout) };
};


const pruneRootScripts = (dir) => {
  const walk = (relative) => {
    const full = path.join(dir, "scripts", relative);
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(child);
        if (readdirSync(path.join(dir, "scripts", child)).length === 0) rmSync(path.join(dir, "scripts", child), { recursive: true });
      } else if (!KEPT_ROOT_SCRIPTS.has(child)) {
        rmSync(path.join(dir, "scripts", child));
      }
    }
  };
  walk("");
};

const lockedVersions = (dir) => {
  const locked = new Set();
  const text = readFileSync(path.join(dir, "bun.lock"), "utf8");
  for (const match of text.matchAll(/^ {4}"[^"]+": \["((?:@[^@"/]+\/)?[^@"]+)@([^"]+)"/gm)) {
    locked.add(`${match[1]}@${match[2]}`);
    locked.add(match[1]);
  }
  return locked;
};

const shapeInstallManifest = (dir) => {
  const file = path.join(dir, "package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.workspaces = manifest.workspaces.filter((pattern) =>
    existsSync(path.join(dir, pattern.endsWith("/*") ? pattern.slice(0, -2) : pattern)),
  );
  const scripts = manifest.scripts ?? {};
  const pathsIn = (command) => [...command.matchAll(/(?:^|[\s"'=(])((?:packages|workers|scripts|launcher|infra)\/[\w@.+\/-]+)/g)].map((m) => m[1]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, command] of Object.entries(scripts)) {
      const missingPath = pathsIn(command).some((ref) => !existsSync(path.join(dir, ref.replace(/[.,;:)]+$/, ""))));
      const missingScript =
        !/(^|&&|;)\s*cd\s/.test(command) &&
        [...command.matchAll(/bun run ([\w:.-]+)/g)].some((m) => !(m[1] in scripts));
      if (missingPath || missingScript) {
        delete scripts[name];
        changed = true;
      }
    }
  }
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  run(lockBun, ["install", "--lockfile-only"], { cwd: dir });

  const locked = lockedVersions(dir);
  for (const [spec, patch] of Object.entries(manifest.patchedDependencies ?? {})) {
    if (locked.has(spec)) continue;
    delete manifest.patchedDependencies[spec];
    rmSync(path.join(dir, patch), { force: true });
  }
  if (existsSync(path.join(dir, "patches")) && readdirSync(path.join(dir, "patches")).length === 0) {
    rmSync(path.join(dir, "patches"), { recursive: true });
  }
  manifest.trustedDependencies = (manifest.trustedDependencies ?? []).filter(
    (name) => name !== "electron" && locked.has(name),
  );
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(dir, "bunfig.toml"), "[install]\n# The self-modification tools come with a draft's package set.\ndev = false\n");
  run(lockBun, ["install", "--lockfile-only"], { cwd: dir });
};

const addDepsSeed = (dir) => {
  const seedOut = outDir ? `${path.resolve(outDir)}.deps-seed` : mkdtempSync(path.join(tmpdir(), "stella-deps-seed-"));
  try {
    const seedArgs = ["scripts/build-deps-seeds.mjs", "--tree", dir, "--out", seedOut, "--write-manifest"];
    if (!outDir) seedArgs.push("--upload");
    if (depsSeedBaseUrl) seedArgs.push("--base-url", depsSeedBaseUrl);
    const built = spawnSync("bun", seedArgs, { cwd: repoRoot, stdio: "inherit" });
    if (built.status !== 0) console.warn("Dependency seeds failed; this version installs without them.");
  } finally {
    if (!outDir) rmSync(seedOut, { recursive: true, force: true });
  }
};

const sourceSha = run("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: repoRoot });

{
  const launcher = JSON.parse(run("git", ["show", `${sourceSha}:packages/desktop/launcher.json`], { cwd: repoRoot }));
  const problems = enginePinProblems(launcher, engineKeyOf(repoRoot, sourceSha));
  if (!problems.length && production) problems.push(...(await publishedEngineProblems(launcher)));
  if (problems.length && production) throw new Error(`Refusing to publish ${sourceSha.slice(0, 12)} to ${namespace}:\n  ${problems.join("\n  ")}`);
  for (const problem of problems) console.warn(`WARNING: ${problem}`);
  if (production) {
    if (!stage) throw new Error("Production app-source is staged only. Use --stage, then the checked bundle promote.");
    if (!branch || branch === "rune") checkLine(sourceSha);
    const approval = requireApproval({
      cwd: repoRoot,
      label: approvalLabel || undefined,
      source: sourceSha,
      tree: run("git", ["rev-parse", `${sourceSha}^{tree}`], { cwd: repoRoot }),
      engine: launcher.stellaEngine?.version ?? null,
      branch: branch || (hasElectronAt(repoRoot, sourceSha) ? "main" : "rune"),
      release: releaseNumber || undefined,
    });
    releaseNumber ||= approval.release;
    console.log(`Approved by ${approval.name}: release ${approval.release}, upstream ${approval.branch}.`);
  }
}
const workDir = mkdtempSync(path.join(tmpdir(), "stella-app-source-"));
let publishedTip;

try {
  const archive = spawnSync("git", ["archive", sourceSha], { cwd: repoRoot, maxBuffer: 1 << 30 });
  if (archive.status !== 0) throw new Error("git archive failed");
  const untar = spawnSync("tar", ["-x", "-C", workDir], { input: archive.stdout });
  if (untar.status !== 0) throw new Error("tar failed");
  for (const excluded of EXCLUDED_PATHS) {
    rmSync(path.join(workDir, excluded), { recursive: true, force: true });
  }
  const installGuide = readFileSync(path.join(workDir, INSTALL_GUIDE), "utf8");
  pruneRootScripts(workDir);
  if (run("git", ["rev-parse", "--is-shallow-repository"], { cwd: repoRoot }) === "true") {
    throw new Error("Publishing needs the full history to list earlier skill versions: git fetch --unshallow");
  }
  const shippedSkills = spawnSync("bun", [
    "scripts/shipped-skill-hashes.ts",
    "--ref", sourceSha,
    "--out", path.join(workDir, "packages/home-seed/shipped-skill-hashes.json"),
  ], { cwd: repoRoot, stdio: "inherit" });
  if (shippedSkills.status !== 0) throw new Error("Listing earlier skill versions failed");
  shapeInstallManifest(workDir);
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    writeFileSync(path.join(workDir, name), installGuide);
  }
  if (depsSeed) addDepsSeed(workDir);
  if (outDir) {
    cpSync(workDir, path.resolve(outDir), { recursive: true, verbatimSymlinks: true });
    console.log(`Wrote the install tree for ${sourceSha.slice(0, 12)} to ${path.resolve(outDir)}.`);
    rmSync(workDir, { recursive: true, force: true });
    process.exit(0);
  }
  let remote = remoteOverride;
  let token = "";
  if (!remote) {
    await ensureBunMirrored(workDir);
    let upstream = wrangler(["repos", "get", UPSTREAM_REPO, "--namespace", namespace]);
    if (!upstream.ok) {
      upstream = wrangler(["repos", "create", UPSTREAM_REPO, "--namespace", namespace, "--default-branch", "main"]);
      if (!upstream.ok) throw new Error(`Could not create the upstream repo:\n${upstream.output}`);
    }
    remote = upstream.value.remote;
    const issued = wrangler(["repos", "issue-token", UPSTREAM_REPO, "--namespace", namespace, "--scope", "write", "--ttl", "900"]);
    if (!issued.ok) throw new Error(`Could not issue a token:\n${issued.output}`);
    token = issued.value.plaintext ?? issued.value.token;
  }
  const git = (gitArgs) =>
    run("git", ["-c", `http.extraHeader=Authorization: Bearer ${token}`, ...gitArgs], {
      cwd: workDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Stella",
        GIT_AUTHOR_EMAIL: "release@stella.sh",
        GIT_COMMITTER_NAME: "Stella",
        GIT_COMMITTER_EMAIL: "release@stella.sh",
      },
    });

  const gitTry = (gitArgs, input) => {
    const result = spawnSync("git", ["-c", `http.extraHeader=Authorization: Bearer ${token}`, ...gitArgs], {
      cwd: workDir,
      input,
      encoding: "utf8",
      maxBuffer: 1 << 26,
      env: {
        ...process.env,
        GIT_COMMITTER_NAME: "Stella",
        GIT_COMMITTER_EMAIL: "release@stella.sh",
        GIT_AUTHOR_NAME: "Stella",
        GIT_AUTHOR_EMAIL: "release@stella.sh",
      },
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: `${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}` };
  };
  const signTip = (commit) =>
    ensureReleaseNote({ git: gitTry, remote, commit, branch, namespace, signer, log: (line) => console.log(line) });

  const hasElectron = existsSync(path.join(workDir, "packages", "desktop", "electron", "start.mjs"));
  branch ||= hasElectron ? "main" : "rune";
  if (!/^[a-z][a-z0-9-]*$/.test(branch)) throw new Error(`Bad --branch ${branch}`);
  if (branch === "main" && !hasElectron) {
    throw new Error("This tree has no Electron app: it goes to the rune branch, never main (launchers before the channel split fetch main).");
  }
  const fetchBranch = (name) =>
    spawnSync(
      "git",
      ["-c", `http.extraHeader=Authorization: Bearer ${token}`, "fetch", "-q", remote, `refs/heads/${name}`],
      { cwd: workDir, encoding: "utf8" },
    ).status === 0;
  git(["init", "-q", "-b", "main"]);
  let fetched = fetchBranch(branch);
  const branchExists = fetched;
  if (!fetched && branch !== "main") {
    fetched = fetchBranch("main");
    if (fetched) console.log(`${namespace}/${UPSTREAM_REPO} has no ${branch} branch yet; it starts from main's tip.`);
  }
  if (production && branch === "rune") {
    if (!branchExists) throw new Error("Cannot read live rune for the rollback baseline.");
    const base = git(["log", "-1", "--format=%B", "FETCH_HEAD"]).match(/^Stella-Source: ([0-9a-f]{40})$/m)?.[1];
    if (!base) throw new Error("The live release has no source trailer.");
    checkPrepared(option("proof-dir", ""), { base, source: sourceSha });
  }
  if (fetched) git(["reset", "-q", "--soft", "FETCH_HEAD"]);
  git(["add", "-A"]);
  // Installs before #90.2 check an update that needs a restart by building it against the packages they
  // already have, so a version that adds an npm package fails there and they refuse every release that
  // carries it (#89 added one and stranded #86 to #87.1 until #90.2 vendored it). A new package going to
  // prod is a decision: vendor the code instead, or pass --new-packages knowing installs older than #90.2
  // that still update won't take this release.
  if (fetched && production) {
    const lockPackages = (text) => new Set([...text.matchAll(/^ {4}"((?:[^"\\]|\\.)+)": \[/gm)].map((match) => match[1]));
    const before = spawnSync("git", ["show", "FETCH_HEAD:bun.lock"], { cwd: workDir, encoding: "utf8", maxBuffer: 1 << 28 });
    const lockFile = path.join(workDir, "bun.lock");
    if (before.status === 0 && existsSync(lockFile)) {
      const had = lockPackages(before.stdout);
      const added = [...lockPackages(readFileSync(lockFile, "utf8"))].filter((name) => !had.has(name));
      if (added.length > 0 && !args.includes("--new-packages")) {
        throw new Error(
          `This release adds ${added.length} package(s) the live ${branch} doesn't have: ${added.slice(0, 10).join(", ")}${added.length > 10 ? ", …" : ""}.\n` +
            "Installs before #90.2 build an update against the packages they already have and refuse one that adds any. Vendor the code, or pass --new-packages to publish anyway.",
        );
      }
      if (added.length > 0) console.log(`New packages over the live ${branch} (--new-packages): ${added.join(", ")}`);
    }
  }
  git(["add", "-f", "AGENTS.md"]);
  const sourceTrees = ENGINE_SOURCE_DIRS.map((dir) => [dir, treeAt(repoRoot, sourceSha, dir)]).filter(([, tree]) => tree);
  if (sourceTrees.length) git(["add", "-f", "--", ...sourceTrees.map(([dir]) => dir)]);
  // Unpacked where files carry no executable bit (Windows: NTFS has none and git init sets core.filemode=false), every
  // file is staged 100644: the source's executable files keep their mode, so the published tree is the source's.
  {
    const modes = (text) => new Map(text.split("\0").filter(Boolean).map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.split(" ")[0]]));
    const source = modes(run("git", ["ls-tree", "-r", "-z", sourceSha], { cwd: repoRoot, maxBuffer: 1 << 28 }));
    const staged = modes(run("git", ["ls-files", "-s", "-z"], { cwd: workDir, maxBuffer: 1 << 28 }));
    const lost = [...source].filter(([file, mode]) => mode === "100755" && staged.get(file) === "100644").map(([file]) => file);
    for (let i = 0; i < lost.length; i += 200) git(["update-index", "--chmod=+x", "--", ...lost.slice(i, i + 200)]);
  }
  if (sourceTrees.length) {
    const staged = git(["write-tree"]);
    for (const [dir, tree] of sourceTrees) {
      const stagedTree = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${staged}:${dir}`], { cwd: workDir, encoding: "utf8" }).stdout.trim();
      if (stagedTree !== tree) {
        throw new Error(`The published ${dir} would be ${stagedTree.slice(0, 12) || "missing"}, not the source's ${tree.slice(0, 12)}.`);
      }
    }
    const published = engineKeyOf(workDir, staged);
    const source = engineKeyOf(repoRoot, sourceSha);
    if (published !== source) throw new Error(`The published engine key would be ${published?.slice(0, 12)}, not the source's ${source?.slice(0, 12)}.`);
  }
  const stagedRef = `refs/stella/staged/${branch}`;
  if (fetched && spawnSync("git", ["diff", "--cached", "--quiet", "FETCH_HEAD"], { cwd: workDir }).status === 0) {
    publishedTip = git(["rev-parse", "HEAD"]);
    signTip(publishedTip);
    if (stage) {
      git(["push", "-q", remote, `+HEAD:${stagedRef}`]);
      console.log(`${branch}${branchExists ? "" : " (main's tip)"} already matches ${sourceSha.slice(0, 12)}; staged ${publishedTip} as it is.`);
    } else if (branchExists) {
      console.log(`Upstream ${branch} already matches ${sourceSha.slice(0, 12)}; nothing to publish.`);
    } else {
      git(["push", "-q", remote, `HEAD:refs/heads/${branch}`]);
      console.log(`Started ${namespace}/${UPSTREAM_REPO} ${branch} at main's tip ${publishedTip}.`);
    }
  } else {
    git([
      "commit",
      "-q",
      "-m",
      `Stella ${sourceSha.slice(0, 12)}`,
      "-m",
      [`Stella-Source: ${sourceSha}`, ...(releaseNumber ? [`Stella-Release: ${releaseNumber}`] : [])].join("\n"),
    ]);
    publishedTip = git(["rev-parse", "HEAD"]);
    signTip(publishedTip);
    git(["push", "-q", remote, stage ? `+HEAD:${stagedRef}` : `HEAD:refs/heads/${branch}`]);
    console.log(stage
      ? `Staged ${sourceSha.slice(0, 12)} in ${namespace}/${UPSTREAM_REPO} as ${publishedTip} (${stagedRef}, on ${branch}'s tip); no desktop sees it yet.`
      : `Published ${sourceSha.slice(0, 12)} to ${namespace}/${UPSTREAM_REPO} ${branch} as ${publishedTip}.`);
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

if (stage) {
  console.log(`Next: build its bundles (publish-app-bundle.mjs build --namespace ${namespace} --branch ${branch} --commit ${publishedTip} --upload, ` +
    `or the workflow with commit=${publishedTip}), then publish-app-bundle.mjs assemble --namespace ${namespace} --branch ${branch} --commit ${publishedTip} --promote ${production ? "--proof-dir <release folder>" : ""} ` +
    `to put ${branch}, the bundle manifest and the release notice on it together.`);
} else {
  await announce(publishedTip);
}
