#!/usr/bin/env bun
// Proves the #105 plain update path end to end on real files, real git and a real (test) PQ release key:
//
//   1. the forgiving customization classifier (customization-classifier.ts): stray, dirty and locked checkouts,
//      a broken HEAD, unapplied drafts and the launcher's own returns are never customizations; a recorded commit
//      is, and Undo back to the release clears it;
//   2. the signed prebuilt path (release-bundle-fetcher.ts + release-slots.ts): manifest signature, sha256, resume
//      after a cut-off download, tamper/unsigned/foreign-key/rollback refusals, the engine it pins, and slots.json
//      rotating app -> releases/<v1> -> releases/<v2> with <v0> pruned;
//   3. the background source syncer (source-syncer.ts) healing a locked, dirty, HEAD-corrupted checkout and a
//      checkout whose .git can't be read, keeping drafts and setting the person's files aside;
//   4. the pre-#105 bridge (mirrorPrebuiltSlotToAppCheckout) laying a verified slot into <installRoot>/app with its
//      prebuilt caches, with no bun install and no build;
//   6. a fresh install a launcher unpacked into releases/<commit> (no slot mark, no checkout, no namespace in the
//      environment): ReleaseUpdater finds its channel from app-release-state (or the upstream), makes <root>/app from
//      the history pack without downloading the archive again, and a failed or half-made first checkout heals; with
//      no state, remote or upstream (offline), the only pinned key's namespace names the channel and the floor settles
//      once it answers, while two pinned key namespaces wait for the upstream; an empty .git the git watch holds open
//      is let go (beforeRebuildGit) and rebuilt, one that can never be renamed (Windows) is evacuated in place;
//   7. Stella's git runtime (<root>/bin/git built without RUNTIME_PREFIX, as on macOS) getting its own
//      LOCAL_GIT_DIRECTORY, GIT_EXEC_PATH and GIT_TEMPLATE_DIR from git-env.ts, through gitRaw, with system gits untouched.
//
//   bun scripts/verify-release-slots.mjs [--keep]
//
// Everything lives in one temp folder (VERIFY_TMP, else the OS temp dir) and one local HTTP server, both removed at
// the end (--keep leaves the folder). Not a unit test: it drives the real modules against real installs.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");
const root = fs.mkdtempSync(path.join(process.env.VERIFY_TMP || os.tmpdir(), "verify-release-slots-"));
const NS = "stella-app-verify";
const BRANCH = "rune";
const PLATFORM = `${{ darwin: "darwin", linux: "linux", win32: "win" }[process.platform]}-${process.arch}`;

// Git that reads none of this computer's config (merge drivers, hooks, signing), with a fixed identity.
const gitConfig = path.join(root, "gitconfig");
fs.writeFileSync(gitConfig, "[init]\n\tdefaultBranch = rune\n[advice]\n\tdetachedHead = false\n");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Verify",
  GIT_AUTHOR_EMAIL: "verify@example.invalid",
  GIT_COMMITTER_NAME: "Verify",
  GIT_COMMITTER_EMAIL: "verify@example.invalid",
});
delete process.env.STELLA_APP_HYDRATION;
delete process.env.STELLA_SUPERVISOR_SLOTS;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const expectRefusal = async (name, why, work) => {
  try {
    await work();
    check(name, false, "was taken");
  } catch (error) {
    check(name, error?.why === why, `${error?.why ?? "error"}: ${String(error?.message ?? error).slice(0, 120)}`);
  }
};

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitTry = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const exists = (file) => fs.existsSync(file);
const ago = (file, days) => {
  const at = new Date(Date.now() - days * 86_400_000);
  fs.utimesSync(file, at, at);
};

let server = null;
try {
  const { classifyInstallCustomization, readCustomizationState } = await import("../packages/desktop-rune/main/services/app-source/customization-classifier.ts");
  const slots = await import("../packages/desktop-rune/main/services/app-source/release-slots.ts");
  const fetcher = await import("../packages/desktop-rune/main/services/app-source/release-bundle-fetcher.ts");
  const { syncLocalSourceToRelease } = await import("../packages/desktop-rune/main/services/app-source/source-syncer.ts");
  const { pinnedReleaseKeys, releaseStateFile, readReleaseState } = await import("../packages/desktop-rune/main/services/app-source/release-signature.ts");
  const { releaseSigner } = await import("./lib/app-release.mjs");

  // ---- a test release key (never a pinned one), trusted through STELLA_APP_RELEASE_PUBLIC_KEY as a checkout allows
  const keyFile = path.join(root, "release.key");
  const otherKeyFile = path.join(root, "other.key");
  for (const [file, id] of [[keyFile, "verify-slots"], [otherKeyFile, "verify-other"]]) {
    execFileSync("bun", [path.join(repoRoot, "scripts", "app-release.ts"), "keygen", "--key-id", id, "--out", file], { stdio: "ignore" });
  }
  const quiet = () => undefined;
  const signer = releaseSigner({ keyFile, required: true, namespace: NS, log: quiet });
  const otherSigner = releaseSigner({ keyFile: otherKeyFile, required: true, namespace: NS, log: quiet });
  process.env.STELLA_APP_RELEASE_PUBLIC_KEY = signer.publicKey;
  const { keys, problem } = pinnedReleaseKeys(true);
  check("test release key is pinned through STELLA_APP_RELEASE_PUBLIC_KEY", !problem && keys.some((key) => key.keyId === "verify-slots"), problem ?? "");

  // ---- the publisher: v0, v1, v2 on rune
  const publisher = path.join(root, "publisher");
  fs.mkdirSync(publisher);
  git(publisher, "init", "-q", "-b", BRANCH);
  write(path.join(publisher, ".gitignore"), "/node_modules/\n/packages/*/node_modules/\n.cache/\n/packages/desktop/dist/\n");
  write(path.join(publisher, "README.md"), "Stella\n");
  write(path.join(publisher, "src", "old.txt"), "only before v2\n");
  const commits = [];
  for (const version of [0, 1, 2]) {
    write(path.join(publisher, "packages", "desktop-rune", "host", "main.tsx"), `export const version = ${version};\n`);
    write(path.join(publisher, "bun.lock"), version < 2 ? "lock-a\n" : "lock-b\n");
    if (version === 2) {
      fs.rmSync(path.join(publisher, "src", "old.txt"));
      write(path.join(publisher, "src", "new.txt"), "added in v2\n");
    }
    git(publisher, "add", "-A");
    git(publisher, "commit", "-q", "-m", `Stella v${version}`);
    commits.push(git(publisher, "rev-parse", "HEAD"));
  }
  const [v0, v1, v2] = commits;

  // ---- the published bundles: tree + boot bundles + runtime bytecode + early packages, a history pack, a signed manifest
  const serveRoot = path.join(root, "serve");
  const nsDir = path.join(serveRoot, "app-bundles", NS);
  const engineBin = path.join(root, "engine-v2.bin");
  fs.writeFileSync(engineBin, `#!/bin/sh\necho stella-engine verify-2\n${randomBytes(2048).toString("hex")}\n`);
  // The macOS engine as launcher.json publishes it: a zip of Stella.app, no member, "app": "Stella.app".
  const macEngineZip = path.join(root, "stella-engine-darwin.zip");
  const macBin = path.join(root, "mac-src", "Stella.app", "Contents", "MacOS", "stella-engine");
  write(macBin, `#!/bin/sh\necho stella-engine verify-mac ${randomBytes(512).toString("hex")}\n`);
  write(path.join(root, "mac-src", "Stella.app", "Contents", "Info.plist"), "<plist/>\n");
  execFileSync("python3", ["-I", "-m", "zipfile", "-c", macEngineZip, "Stella.app"], { cwd: path.join(root, "mac-src") });
  const generations = { [v0]: 1_800_000_000_000, [v1]: 1_800_000_100_000, [v2]: 1_800_000_200_000 };
  let port = 0;
  const base = () => `http://127.0.0.1:${port}/app-bundles`;
  const publish = (commit, { sign = signer, engine = false, file = "app-bundle.json" } = {}) => {
    const macApp = engine === "app";
    const dir = path.join(nsDir, commit);
    const stage = path.join(root, "stage", commit);
    fs.mkdirSync(stage, { recursive: true });
    execFileSync("sh", ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "sh", publisher, commit, stage]);
    write(path.join(stage, "packages/desktop-rune/.cache/ui/current.json"), JSON.stringify({ file: `ui-${commit.slice(0, 8)}/index.js`, key: "{}" }));
    write(path.join(stage, `packages/desktop-rune/.cache/ui/ui-${commit.slice(0, 8)}/index.js`), `// ui boot ${commit}\n`);
    write(path.join(stage, "packages/desktop-rune/.cache/host/current.json"), JSON.stringify({ file: `host-${commit.slice(0, 8)}/main.js` }));
    write(path.join(stage, `packages/desktop-rune/.cache/host/host-${commit.slice(0, 8)}/main.js`), `// host boot ${commit}\n`);
    write(path.join(stage, "packages/desktop/dist/runtime-bytecode/current.json"), JSON.stringify({ commit }));
    // The release marker every finished build carries (scripts/build-app-bundle.mjs).
    write(path.join(stage, ".stella-prebuilt-release.json"), JSON.stringify({ format: 1, complete: true, commit, platform: PLATFORM, backend: "", bunSha256: "" }));
    write(path.join(stage, "packages/desktop-rune/node_modules/react/package.json"), `{"name":"react","version":"19.0.0-${commit.slice(0, 6)}"}\n`);
    write(path.join(stage, "packages/desktop-rune/node_modules/react/index.js"), "module.exports = {};\n");
    write(path.join(stage, "packages/desktop-rune/node_modules/undici/package.json"), '{"name":"undici","version":"7.0.0"}\n');
    write(path.join(stage, "packages/desktop-rune/node_modules/undici/index.js"), "module.exports = 7;\n");
    write(path.join(stage, `packages/desktop-rune/.cache/ui/ui-${commit.slice(0, 8)}/chunk.js`), `// ${randomBytes(300_000).toString("base64")}\n`);
    fs.mkdirSync(dir, { recursive: true });
    const archive = path.join(dir, `app-${PLATFORM}.tar.gz`);
    execFileSync("tar", ["-czf", archive, "-C", stage, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const pack = path.join(dir, "history.pack");
    fs.writeFileSync(pack, execFileSync("git", ["-C", publisher, "pack-objects", "--revs", "--stdout", "-q"], { input: `${commit}\n` }));
    const history = { file: "history.pack", url: `${base()}/${NS}/${commit}/history.pack`, sha256: sha256(pack), bytes: fs.statSync(pack).size };
    fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify(history));
    const engineFile = macApp ? macEngineZip : engineBin;
    const engineVersion = macApp ? "verify-mac" : "verify-2";
    const engineEntry = engine ? { version: engineVersion, sha256: sha256(engineFile), member: null } : null;
    if (engine) fs.copyFileSync(engineFile, path.join(dir, `stella-engine-${engineVersion}`));
    const entry = {
      file: path.basename(archive),
      url: `${base()}/${NS}/${commit}/${path.basename(archive)}`,
      sha256: sha256(archive),
      bytes: fs.statSync(archive).size,
      ...(engine ? { engine: { ...engineEntry, url: `${base()}/${NS}/${commit}/stella-engine-${engineVersion}`, ...(macApp ? { app: "Stella.app" } : {}) } } : {}),
    };
    const tree = git(publisher, "rev-parse", `${commit}^{tree}`);
    const release = sign
      ? sign.sign("stella-app-bundle", {
          branch: BRANCH,
          commit,
          tree,
          source: { issuedAt: generations[commit] },
          platforms: { [PLATFORM]: engine ? { sha256: entry.sha256, engine: engineEntry } : { sha256: entry.sha256 } },
          history: { sha256: history.sha256 },
        })
      : null;
    const manifest = { format: 1, commit, history, platforms: { [PLATFORM]: entry }, ...(release ? { release } : {}) };
    fs.writeFileSync(path.join(dir, file), JSON.stringify(manifest, null, 2));
    return { manifest, archive, tree };
  };

  // ---- the local release server: Range requests, one cut-off download, tampered bytes on request
  const cutOnce = new Set();
  const tampered = new Set();
  const archiveRequests = [];
  let offline = false;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (offline) return new Response("offline", { status: 503 });
      const file = path.resolve(serveRoot, `.${decodeURIComponent(url.pathname)}`);
      if (url.pathname.endsWith(".tar.gz")) archiveRequests.push(url.pathname);
      if (!file.startsWith(`${serveRoot}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response("no", { status: 404 });
      let data = fs.readFileSync(file);
      if (tampered.has(url.pathname)) {
        data = Buffer.from(data);
        data[data.length >> 1] ^= 0xff;
      }
      const range = /^bytes=(\d+)-$/.exec(request.headers.get("range") ?? "");
      if (range) {
        const start = Number(range[1]);
        return new Response(data.subarray(start), { status: 206, headers: { "content-range": `bytes ${start}-${data.length - 1}/${data.length}` } });
      }
      if (cutOnce.has(url.pathname)) {
        cutOnce.delete(url.pathname);
        const half = data.subarray(0, data.length >> 1);
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(half);
            // The connection ends half way, as a dropped download does.
            setTimeout(() => controller.close(), 30);
          },
        }));
      }
      return new Response(data);
    },
  });
  port = server.port;
  const published = { [v0]: publish(v0), [v1]: publish(v1), [v2]: publish(v2, { engine: true }) };
  fs.copyFileSync(path.join(nsDir, v2, "app-bundle.json"), path.join(nsDir, `app-bundle-${BRANCH}.json`));

  // A pre-#105 install: <root>/app is a checkout of the upstream at `at`.
  const makeInstall = (name, at) => {
    const installRoot = path.join(root, "installs", name);
    const app = path.join(installRoot, "app");
    fs.mkdirSync(installRoot, { recursive: true });
    git(installRoot, "clone", "-q", "-o", "stella-upstream", "-b", BRANCH, publisher, "app");
    git(app, "update-ref", `refs/remotes/stella-upstream/${BRANCH}`, at);
    git(app, "reset", "-q", "--hard", at);
    // Only what `at` has: a later release arrives through its history pack, as on a real install.
    for (const later of commits.slice(commits.indexOf(at) + 1)) gitTry(app, "update-ref", "-d", `refs/heads/${later}`);
    git(app, "reflog", "expire", "--expire=now", "--all");
    git(app, "gc", "-q", "--prune=now");
    return { installRoot, app };
  };
  const draftOn = (app, name, text) => {
    git(app, "checkout", "-q", "-b", `draft/${name}`);
    write(path.join(app, "packages", "desktop-rune", "ui", `${name}.tsx`), text);
    git(app, "add", "-A");
    git(app, "commit", "-q", "-m", `Draft ${name}`);
    const sha = git(app, "rev-parse", "HEAD");
    git(app, "checkout", "-q", BRANCH);
    return sha;
  };
  const classify = (install, extra = {}) =>
    classifyInstallCustomization({ installRoot: install.installRoot, sourceAppDir: install.app, upstreamBranch: BRANCH, ...extra });

  // ==== 1. the forgiving classifier
  {
    const clean = makeInstall("c1-clean", v1);
    const got = await classify(clean);
    check("1.1 clean checkout -> not customized", !got.customized && got.gitHealthy, got.reason);
  }
  {
    const messy = makeInstall("c2-messy", v1);
    for (const lock of ["packed-refs.lock", "index.lock", "HEAD.lock", "incoming.lock"]) fs.writeFileSync(path.join(messy.app, ".git", lock), "");
    write(path.join(messy.app, "README.md"), "Stella, edited by hand\n");
    write(path.join(messy.app, "scratch", "task.py"), "print('stray')\n");
    write(path.join(messy.app, "packages", "desktop-rune", "host", "main.tsx"), "export const version = 'dirty';\n");
    const got = await classify(messy);
    check("1.2 0-byte locks + dirty tree + strays -> not customized", !got.customized, `${got.reason}, gitHealthy=${got.gitHealthy}`);
  }
  {
    const broken = makeInstall("c3-broken-head", v1);
    fs.writeFileSync(path.join(broken.app, ".git", "HEAD"), "\u0000garbage\n");
    const got = await classify(broken);
    check("1.3 corrupt .git/HEAD -> not customized, gitHealthy false, no throw", !got.customized && !got.gitHealthy, got.reason);
  }
  {
    const drafted = makeInstall("c4-draft", v1);
    draftOn(drafted.app, "my-ui", "export const MyUi = 1;\n");
    const got = await classify(drafted);
    check("1.4 unapplied refs/heads/draft/my-ui -> not customized", !got.customized && got.gitHealthy, got.reason);
  }
  {
    const returned = makeInstall("c5-launcher-return", v1);
    const tree = git(returned.app, "rev-parse", `${v0}^{tree}`);
    const env = { ...process.env, GIT_AUTHOR_NAME: "Stella", GIT_AUTHOR_EMAIL: "stella@localhost", GIT_COMMITTER_NAME: "Stella", GIT_COMMITTER_EMAIL: "stella@localhost" };
    const made = execFileSync("git", ["commit-tree", tree, "-p", v1, "-m", "Return to the last working version"], { cwd: returned.app, env, encoding: "utf8" }).trim();
    git(returned.app, "reset", "-q", "--hard", made);
    const legacyEnv = { ...env, GIT_AUTHOR_NAME: "Stella Launcher", GIT_AUTHOR_EMAIL: "launcher@stella.local" };
    const second = execFileSync("git", ["commit-tree", git(returned.app, "rev-parse", `${v1}^{tree}`), "-p", made, "-m", "Bring back the version the return to the last working version took out"], { cwd: returned.app, env: legacyEnv, encoding: "utf8" }).trim();
    git(returned.app, "reset", "-q", "--hard", second);
    const got = await classify(returned);
    check("1.5 launcher \"Return to the last working version\" commits -> not customized", !got.customized && got.gitHealthy, got.reason);
  }
  const custom = makeInstall("c6-custom", v1);
  {
    write(path.join(custom.app, "packages", "desktop-rune", "ui", "mine.tsx"), "export const Mine = 1;\n");
    git(custom.app, "add", "-A");
    git(custom.app, "commit", "-q", "-m", "Make the sidebar mine");
    const mine = git(custom.app, "rev-parse", "HEAD");
    write(path.join(custom.app, ".git", "stella-commits", mine), "agent-1\n");
    const got = await classify(custom);
    const state = await readCustomizationState(custom.installRoot);
    check("1.6 real user commit in .git/stella-commits -> customized (and recorded)", got.customized && got.customCommits.includes(mine) && state?.customized === true, `${got.reason}, state=${state?.reason}`);
    const head = fs.readFileSync(path.join(custom.app, ".git", "HEAD"), "utf8");
    fs.writeFileSync(path.join(custom.app, ".git", "HEAD"), "garbage\n");
    const whileBroken = await classify(custom);
    check("1.6b recorded customization holds while git is broken", whileBroken.customized && !whileBroken.gitHealthy, whileBroken.reason);
    fs.writeFileSync(path.join(custom.app, ".git", "HEAD"), head);
    const timedOut = await classify(custom, { timeoutMs: 1 });
    check("1.6c a git timeout never throws (recorded answer stands)", timedOut.customized, timedOut.reason);
    git(custom.app, "reset", "-q", "--hard", `stella-upstream/${BRANCH}`);
    const undone = await classify(custom);
    const after = await readCustomizationState(custom.installRoot);
    check("1.7 Undo back to upstream -> not customized, record cleared", !undone.customized && after?.customized === false, `${undone.reason}, state=${after?.reason}`);
  }

  {
    // Launchers and the app advance stella-upstream/main; a --source install's stella-upstream/<branch> stays at its
    // clone. Release commits either one reaches are never the person's.
    const split = makeInstall("c8-upstream-main-ahead", v2);
    for (const ref of git(split.app, "for-each-ref", "--format=%(refname)", "refs/remotes/stella-upstream/").split("\n").filter(Boolean)) git(split.app, "update-ref", "-d", ref);
    git(split.app, "update-ref", `refs/remotes/stella-upstream/${BRANCH}`, v1);
    git(split.app, "update-ref", "refs/remotes/stella-upstream/main", v2);
    const got = await classify(split);
    check("1.8 stella-upstream/rune at v1, stella-upstream/main + HEAD at v2 -> not customized, gitHealthy", !got.customized && got.gitHealthy, `${got.reason}, base=${got.baseRelease?.slice(0, 12)}`);
    git(split.app, "update-ref", "-d", `refs/remotes/stella-upstream/${BRANCH}`);
    const mainOnly = await classify(split);
    check("1.8b only stella-upstream/main (a bundle-hydrated install) -> not customized, gitHealthy", !mainOnly.customized && mainOnly.gitHealthy, mainOnly.reason);
  }

  // ==== 2. the signed prebuilt path and slots.json
  const plain = makeInstall("p-plain", v0);
  const stateFile = releaseStateFile(path.join(plain.app, ".git"), { STELLA_LAUNCHER_DATA_DIR: plain.installRoot });
  const fetchOpts = (extra = {}) => ({
    installRoot: plain.installRoot,
    namespace: NS,
    branch: BRANCH,
    baseUrl: base(),
    allowLocalBaseUrl: true,
    keys,
    releaseStateFile: stateFile,
    ...extra,
  });
  const initial = await slots.initializeSlotsFromExistingInstall(plain.installRoot, v0, false);
  check("2.1 first slots.json keeps starting app (pre-#105 migration, no copy)", initial.mode === "slot" && initial.activePath === "app" && initial.knownGoodPath === "app" && initial.active === v0);
  const s0 = await fetcher.fetchAndStagePrebuiltRelease(fetchOpts({ commit: v0 }));
  check("2.2 v0 slot staged (signed, sha256 checked, unpacked)", s0.slotPath === `releases/${v0}` && exists(path.join(s0.slotDir, "packages/desktop-rune/host/main.tsx")) && s0.signed.keyId === "verify-slots");
  const s1 = await fetcher.fetchAndStagePrebuiltRelease(fetchOpts({ commit: v1, expectedTree: published[v1].tree, expectedGeneration: generations[v1] }));
  await s1.raiseFloor();
  const a1 = await slots.activateReleaseSlot({ installRoot: plain.installRoot, commit: v1 });
  check("2.3 app -> releases/<v1>: active switches, known-good stays app until v1 starts", a1.activePath === `releases/${v1}` && a1.knownGoodPath === "app");
  const p1 = await slots.promoteKnownGoodSlot({ installRoot: plain.installRoot, commit: v1 });
  check("2.4 v1 started: it becomes known-good", p1.knownGood === v1 && p1.knownGoodPath === `releases/${v1}`);
  const floorAfterV1 = await readReleaseState(stateFile);
  check("2.5 the ratchet holds v1's generation", floorAfterV1.kind === "ok" && floorAfterV1.lines.some((line) => line.namespace === NS && line.floor === generations[v1]));

  cutOnce.add(new URL(published[v2].manifest.platforms[PLATFORM].url).pathname);
  const s2 = await fetcher.fetchAndStagePrebuiltRelease(fetchOpts({ commit: null }));
  check("2.6 channel tip v2 fetched; a cut-off download resumed with Range", s2.commit === v2 && s2.resumed, `resumed=${s2.resumed}`);
  const engineDir = path.join(plain.installRoot, "runtimes", "stella-engine-verify-2");
  const mark = exists(path.join(engineDir, ".sha256")) ? fs.readFileSync(path.join(engineDir, ".sha256"), "utf8").split("\n") : [];
  check("2.7 the engine v2 pins is staged where launchers look, with their record", s2.engine?.staged && mark[0] === sha256(engineBin) && mark[1] === sha256(path.join(engineDir, "stella-engine")));
  check("2.8 the slot carries prebuilt boot bundles, bytecode and early packages", ["packages/desktop-rune/.cache/ui/current.json", "packages/desktop/dist/runtime-bytecode/current.json", "packages/desktop-rune/node_modules/react/package.json"].every((file) => exists(path.join(s2.slotDir, file))));
  await s2.raiseFloor();
  const a2 = await slots.activateReleaseSlot({ installRoot: plain.installRoot, commit: v2 });
  check("2.9 releases/<v1> -> releases/<v2>", a2.activePath === `releases/${v2}` && a2.knownGoodPath === `releases/${v1}`);
  const pruned = await slots.pruneUnusedReleaseSlots({ installRoot: plain.installRoot, runningAppDir: s2.slotDir });
  check("2.10 pruning removes <v0>, keeps active v2, known-good v1 and app", pruned.removed.includes(v0) && !exists(s0.slotDir) && exists(s1.slotDir) && exists(s2.slotDir) && exists(plain.app), `removed=${pruned.removed.map((x) => x.slice(0, 8)).join(",")}`);
  const again = await fetcher.fetchAndStagePrebuiltRelease(fetchOpts({ commit: v2 }));
  check("2.11 an already verified slot is reused, not downloaded again", again.reused);
  const onDisk = JSON.parse(fs.readFileSync(path.join(plain.installRoot, "slots.json"), "utf8"));
  check("2.12 slots.json is the supervisor's exact schema", JSON.stringify(Object.keys(onDisk)) === JSON.stringify(["format", "mode", "active", "activePath", "knownGood", "knownGoodPath", "baseRelease", "baseReleasePath", "customFallbackFrom", "updatedAt"]));

  // Refusals, each on a fresh install root so nothing is reused.
  const fresh = (name) => {
    const installRoot = path.join(root, "installs", name);
    fs.mkdirSync(installRoot, { recursive: true });
    return { ...fetchOpts(), installRoot, releaseStateFile: path.join(installRoot, "app-release-state") };
  };
  tampered.add(new URL(published[v1].manifest.platforms[PLATFORM].url).pathname);
  const tamperRoot = fresh("r-tamper");
  await expectRefusal("2.13 tampered archive bytes are refused before unpacking", "digest", () => fetcher.fetchAndStagePrebuiltRelease({ ...tamperRoot, commit: v1 }));
  check("2.13b nothing of the tampered archive was unpacked", !exists(path.join(tamperRoot.installRoot, "releases", v1)) && fs.readdirSync(path.join(tamperRoot.installRoot, "releases")).length === 0);
  tampered.clear();
  publish(v1, { sign: null, file: "unsigned.json" });
  fs.renameSync(path.join(nsDir, v1, "app-bundle.json"), path.join(nsDir, v1, "signed.json"));
  fs.copyFileSync(path.join(nsDir, v1, "unsigned.json"), path.join(nsDir, v1, "app-bundle.json"));
  await expectRefusal("2.14 an unsigned manifest is refused", "unsigned", () => fetcher.fetchAndStagePrebuiltRelease({ ...fresh("r-unsigned"), commit: v1 }));
  publish(v1, { sign: otherSigner });
  await expectRefusal("2.15 a manifest signed by an unpinned key is refused", "invalid", () => fetcher.fetchAndStagePrebuiltRelease({ ...fresh("r-foreign"), commit: v1 }));
  fs.copyFileSync(path.join(nsDir, v1, "signed.json"), path.join(nsDir, v1, "app-bundle.json"));
  await expectRefusal("2.16 v1 after the install took v2 is a rollback, refused", "rollback", () => fetcher.fetchAndStagePrebuiltRelease(fetchOpts({ commit: v1 })));
  await expectRefusal("2.17 a manifest for another commit than asked is refused", "mismatch", () =>
    fetcher.fetchAndStagePrebuiltRelease({ ...fresh("r-mismatch"), commit: v1, expectedTree: published[v2].tree }));
  await expectRefusal("2.18 a non-release origin is refused", "untrusted-url", () =>
    fetcher.fetchAndStagePrebuiltRelease({ ...fresh("r-origin"), commit: v1, allowLocalBaseUrl: false }));
  // The plain path never looked at git: a checkout whose .git is gone takes a release all the same.
  const gitless = makeInstall("p-gitless", v0);
  fs.rmSync(path.join(gitless.app, ".git"), { recursive: true, force: true });
  const sg = await fetcher.fetchAndStagePrebuiltRelease({ ...fetchOpts(), installRoot: gitless.installRoot, releaseStateFile: path.join(gitless.installRoot, "app-release-state"), commit: v2 });
  check("2.19 the plain path takes a release with no usable .git at all", exists(path.join(sg.slotDir, "packages/desktop-rune/host/main.tsx")));

  // ==== 3. the background source syncer on plain's checkout (v0 -> v2), locked, dirty and with a broken HEAD
  {
    const app = plain.app;
    const draft = draftOn(app, "my-ui", "export const MyUi = 2;\n");
    for (const lock of ["index.lock", "packed-refs.lock"]) {
      fs.writeFileSync(path.join(app, ".git", lock), "");
      ago(path.join(app, ".git", lock), 30);
    }
    write(path.join(app, "README.md"), "my own README notes\n");
    write(path.join(app, "src", "new.txt"), "my own file where v2 puts one\n");
    write(path.join(app, "notes.txt"), "a stray nobody else touches\n");
    fs.writeFileSync(path.join(app, ".git", "HEAD"), "\u0000\u0001garbage");
    const fakeBun = path.join(root, "fake-bun.sh");
    const bunMarker = path.join(root, "bun-install-ran");
    fs.writeFileSync(fakeBun, `#!/bin/sh\necho "$@" > "${bunMarker}"\nmkdir -p node_modules\n`, { mode: 0o755 });
    const synced = await syncLocalSourceToRelease({
      installRoot: plain.installRoot,
      sourceAppDir: app,
      targetCommit: v2,
      releaseSlotDir: s2.slotDir,
      historyJsonUrl: s2.historyJsonUrl,
      historySha256: s2.historySha256,
      upstreamBranch: BRANCH,
      allowLocalBaseUrl: true,
      installDepsInBackground: true,
      bunPath: fakeBun,
      log: quiet,
    });
    check("3.1 locked + dirty + corrupt-HEAD checkout synced to v2", synced.status === "synced" && synced.head === v2 && git(app, "rev-parse", "HEAD") === v2, `${synced.status} ${synced.reason ?? ""}`);
    check("3.2 HEAD repaired in place, history came from the signed history pack", synced.repairedHead && !synced.rebuiltGit && synced.fetched === "history");
    check("3.3 dead 0-byte locks cleared", synced.locksCleared.includes("index.lock") && synced.locksCleared.includes("packed-refs.lock") && !exists(path.join(app, ".git", "index.lock")), synced.locksCleared.join(","));
    check("3.4 refs/heads/draft/my-ui kept exactly", git(app, "rev-parse", "refs/heads/draft/my-ui") === draft && synced.refsChanged.length === 0);
    const aside = synced.setAside?.dir ?? "";
    check("3.5 the person's edit and every stray are set aside", aside.includes(`${path.sep}stella-set-aside${path.sep}`) && fs.readFileSync(path.join(aside, "README.md"), "utf8") === "my own README notes\n" && fs.readFileSync(path.join(aside, "src", "new.txt"), "utf8").startsWith("my own file") && fs.readFileSync(path.join(aside, "notes.txt"), "utf8") === "a stray nobody else touches\n");
    check("3.6 the checkout is exactly v2 with nothing uncommitted (so the launcher signs it)", gitTry(app, "status", "--porcelain").stdout.trim() === "" && fs.readFileSync(path.join(app, "src", "new.txt"), "utf8") === "added in v2\n");
    check("3.7 stella-upstream/rune names the release", git(app, "rev-parse", `refs/remotes/stella-upstream/${BRANCH}`) === v2);
    check("3.8 node_modules warmed at low priority because bun.lock changed", synced.deps === "warmed" && exists(bunMarker) && fs.readFileSync(bunMarker, "utf8").startsWith("install --frozen-lockfile"));
    const second = await syncLocalSourceToRelease({ installRoot: plain.installRoot, sourceAppDir: app, targetCommit: v2, upstreamBranch: BRANCH, allowLocalBaseUrl: true, installDepsInBackground: true, bunPath: fakeBun, log: quiet });
    check("3.9 a second sync is a no-op", second.status === "already" && second.deps === "unchanged", `${second.status} ${second.deps}`);
    const customized = await syncLocalSourceToRelease({ installRoot: custom.installRoot, sourceAppDir: custom.app, targetCommit: v2, upstreamBranch: BRANCH, log: quiet });
    check("3.10 (control) a customized install is never synced", customized.status !== "synced");
  }
  {
    const wrecked = makeInstall("s-wrecked", v0);
    const draft = draftOn(wrecked.app, "my-ui", "export const Wrecked = 1;\n");
    write(path.join(wrecked.app, ".git", "stella-commits", "keep-me"), "record\n");
    fs.writeFileSync(path.join(wrecked.app, ".git", "index"), "this is not an index");
    const synced = await syncLocalSourceToRelease({
      installRoot: wrecked.installRoot,
      sourceAppDir: wrecked.app,
      targetCommit: v2,
      historyJsonUrl: `${base()}/${NS}/${v2}/history.json`,
      historySha256: published[v2].manifest.history.sha256,
      upstreamBranch: BRANCH,
      allowLocalBaseUrl: true,
      log: quiet,
    });
    const asideRoot = path.join(wrecked.app, ".git", "stella-set-aside");
    const aside = (exists(asideRoot) ? fs.readdirSync(asideRoot) : []).map((name) => path.join(wrecked.app, ".git", "stella-set-aside", name));
    check("3.11 an unreadable .git is rebuilt from the history pack and synced", synced.status === "synced" && synced.rebuiltGit && git(wrecked.app, "rev-parse", "HEAD") === v2, `${synced.status} ${synced.reason ?? ""}`);
    check("3.12 the draft survives the rebuild, Stella's records move over, the old .git is kept", git(wrecked.app, "rev-parse", "refs/heads/draft/my-ui") === draft && exists(path.join(wrecked.app, ".git", "stella-commits", "keep-me")) && aside.some((dir) => exists(path.join(dir, "broken-git"))));
    check("3.13 the rebuilt checkout is clean at v2, the old version's leftovers set aside", gitTry(wrecked.app, "status", "--porcelain").stdout.trim() === "" && (synced.setAside?.files ?? []).includes("src/old.txt"));
  }

  // ==== 4. the pre-#105 bridge: mirror a verified slot into app
  {
    check("4.0 no supervisor -> the bridge applies", !fetcher.supervisorStartsSlots());
    const bridge = makeInstall("b-bridge", v0);
    write(path.join(bridge.app, "packages", "desktop-rune", "host", "main.tsx"), "export const version = 'mine';\n");
    write(path.join(bridge.app, "packages", "desktop-rune", "node_modules", "react", "package.json"), `{"name":"react","version":"19.0.0-${v2.slice(0, 6)}"}\n`);
    write(path.join(bridge.app, "packages", "desktop-rune", "node_modules", "react", "installed-here.txt"), "kept\n");
    write(path.join(bridge.app, "packages", "desktop-rune", "node_modules", "undici", "package.json"), '{"name":"undici","version":"6.0.0"}\n');
    write(path.join(bridge.app, "packages", "desktop-rune", "node_modules", "undici", "old-only.js"), "module.exports = 6;\n");
    write(path.join(bridge.app, "notes.txt"), "stray\n");
    // Someone's own project inside the checkout, with history of its own: never moved.
    write(path.join(bridge.app, "my-project", "work.md"), "months of work\n");
    git(path.join(bridge.app, "my-project"), "init", "-q");
    git(path.join(bridge.app, "my-project"), "add", "-A");
    git(path.join(bridge.app, "my-project"), "-c", "user.name=x", "-c", "user.email=x@y", "commit", "-q", "-m", "work");
    fs.writeFileSync(path.join(bridge.app, ".git", "index.lock"), "");
    ago(path.join(bridge.app, ".git", "index.lock"), 30);
    const staged = await fetcher.fetchAndStagePrebuiltRelease({ ...fetchOpts(), installRoot: bridge.installRoot, releaseStateFile: path.join(bridge.installRoot, "app-release-state"), commit: v2, stageEngine: false });
    const bunBefore = exists(path.join(bridge.app, "node_modules"));
    const mirrored = await fetcher.mirrorPrebuiltSlotToAppCheckout({
      installRoot: bridge.installRoot,
      slotDir: staged.slotDir,
      sourceAppDir: bridge.app,
      commit: v2,
      upstreamBranch: BRANCH,
      historyJsonUrl: staged.historyJsonUrl,
      historySha256: staged.historySha256,
      allowLocalBaseUrl: true,
      log: quiet,
    });
    check("4.1 app mirrored to v2 and git aligned", mirrored.status === "mirrored" && mirrored.gitAligned && git(bridge.app, "rev-parse", "HEAD") === v2, `${mirrored.status} ${mirrored.reason ?? ""}`);
    check("4.2 prebuilt boot bundles + runtime bytecode are in app (no build)", JSON.parse(fs.readFileSync(path.join(bridge.app, "packages/desktop-rune/.cache/ui/current.json"), "utf8")).file.includes(v2.slice(0, 8)) && JSON.parse(fs.readFileSync(path.join(bridge.app, "packages/desktop/dist/runtime-bytecode/current.json"), "utf8")).commit === v2);
    const mods = path.join(bridge.app, "packages/desktop-rune/node_modules");
    check("4.3 a package installed at the release's version is kept as installed, no bun install", exists(path.join(mods, "react/installed-here.txt")) && exists(path.join(bridge.app, "node_modules")) === bunBefore && mirrored.keptPackages === 1);
    check("4.3b a package the release upgrades is replaced whole", JSON.parse(fs.readFileSync(path.join(mods, "undici/package.json"), "utf8")).version === "7.0.0" && !exists(path.join(mods, "undici/old-only.js")) && exists(path.join(mods, "undici/index.js")) && mirrored.replacedPackages === 1);
    const aside = mirrored.setAside?.dir ?? "";
    check("4.4 the dirty edit is set aside, the file is v2's", aside !== "" && fs.readFileSync(path.join(aside, "packages/desktop-rune/host/main.tsx"), "utf8").includes("mine") && fs.readFileSync(path.join(bridge.app, "packages/desktop-rune/host/main.tsx"), "utf8").includes("version = 2"));
    check("4.5 files v2 deleted are gone, the dead lock cleared, the checkout clean (the launcher can sign it)", !exists(path.join(bridge.app, "src/old.txt")) && mirrored.locksCleared.includes("index.lock") && gitTry(bridge.app, "status", "--porcelain", "--untracked-files=all").stdout.trim() === "");
    check("4.5b the stray is set aside; a repository of someone's own stays where it is", exists(path.join(aside, "notes.txt")) && exists(path.join(bridge.app, "my-project", ".git")) && fs.readFileSync(path.join(bridge.app, "my-project", "work.md"), "utf8") === "months of work\n");
    check("4.6 the slot's own mark isn't copied into app", !exists(path.join(bridge.app, fetcher.SLOT_MARK)));
    // The launcher wouldn't sign it: the checkout goes back to the signed version it had, as it was.
    const whole = await mirrored.restore();
    check(
      "4.7 restore: HEAD, the person's edit, the old package and the stray are back",
      whole && git(bridge.app, "rev-parse", "HEAD") === v0 && fs.readFileSync(path.join(bridge.app, "packages/desktop-rune/host/main.tsx"), "utf8").includes("mine") &&
        JSON.parse(fs.readFileSync(path.join(mods, "undici/package.json"), "utf8")).version === "6.0.0" && exists(path.join(mods, "undici/old-only.js")) &&
        fs.readFileSync(path.join(bridge.app, "notes.txt"), "utf8") === "stray\n" && exists(path.join(bridge.app, "my-project", ".git")) && exists(path.join(bridge.app, "src/old.txt")),
      gitTry(bridge.app, "status", "--porcelain").stdout.trim().slice(0, 200),
    );
  }

  // ==== 5. a macOS-style engine (a zip of Stella.app, launcher.json's "app") staged through the plain path
  {
    publish(v2, { engine: "app" });
    const macRoot = path.join(root, "installs", "m-mac-engine");
    fs.mkdirSync(macRoot, { recursive: true });
    const staged = await fetcher.fetchAndStagePrebuiltRelease({
      installRoot: macRoot, namespace: NS, branch: BRANCH, baseUrl: base(), allowLocalBaseUrl: true, keys,
      releaseStateFile: path.join(macRoot, "app-release-state"), commit: v2,
    });
    const dir = path.join(macRoot, "runtimes", "stella-engine-verify-mac");
    const bin = path.join(dir, "Stella.app", "Contents", "MacOS", "stella-engine");
    const mark = exists(path.join(dir, ".sha256")) ? fs.readFileSync(path.join(dir, ".sha256"), "utf8").split("\n") : [];
    check("5.1 the Stella.app engine is unpacked where Install.swift looks, not the zip renamed", staged.engine?.bin === bin && fs.readFileSync(bin, "utf8").startsWith("#!/bin/sh") && !exists(path.join(dir, "stella-engine")) && exists(path.join(dir, "Stella.app", "Contents", "Info.plist")));
    check("5.2 executable, with the launchers' record (<archive sha256>, <binary sha256>)", (fs.statSync(bin).mode & 0o111) !== 0 && mark[0] === sha256(macEngineZip) && mark[1] === sha256(bin));
    const again = await fetcher.stageReleaseEngine({ runtimesDir: path.join(macRoot, "runtimes"), version: "verify-mac", sha256: sha256(macEngineZip), member: null, app: "Stella.app", url: "https://dl.stella.sh/never-fetched" });
    check("5.3 a recorded app engine is reused", again.staged === false && again.bin === bin);
    await expectRefusal("5.4 an app name that isn't one plain .app is refused", "engine", () =>
      fetcher.stageReleaseEngine({ runtimesDir: path.join(macRoot, "runtimes"), version: "verify-x", sha256: sha256(macEngineZip), member: null, app: "../Evil.app", url: `${base()}/x`, allowLocal: true }));
  }

  // ==== 6. a fresh install started from a slot the launcher unpacked: no mark, no checkout, no namespace in the env
  {
    const { ReleaseUpdater, resolveInstallLayout } = await import("../packages/desktop-rune/main/services/app-source/release-updater.ts");
    const { resolveSourceAppDir, isPrebuiltReleaseDir } = await import("../packages/node-shared/shared/prebuilt-release.ts");
    for (const name of ["STELLA_APP_RELEASE_NAMESPACE", "STELLA_LAUNCHER_APP_NAMESPACE", "STELLA_LAUNCHER_DATA_DIR", "STELLA_SOURCE_DIR", "STELLA_APP_ROOT", "STELLA_PREBUILT_RELEASE"]) delete process.env[name];
    const generationsRaised = (installRoot) => readReleaseState(path.join(installRoot, "app-release-state"));
    // As launcher 315's install.rs stage_release leaves it: the verified archive unpacked, no .stella-release.json,
    // slots.json naming it, and app-release-state written (namespace, branch, key, floor) before Stella's first start.
    const freshInstall = async (name, { state = true } = {}) => {
      const installRoot = path.join(root, "installs", name);
      const slotDir = path.join(installRoot, "releases", v2);
      fs.mkdirSync(slotDir, { recursive: true });
      execFileSync("tar", ["-xzf", path.join(nsDir, v2, `app-${PLATFORM}.tar.gz`), "-C", slotDir]);
      await slots.updateReleaseSlots(installRoot, () => ({
        format: 1, mode: "slot", active: v2, activePath: `releases/${v2}`, knownGood: v2, knownGoodPath: `releases/${v2}`,
        baseRelease: null, baseReleasePath: null, customFallbackFrom: null, updatedAt: Date.now(),
      }));
      if (state) fs.writeFileSync(path.join(installRoot, "app-release-state"), `stella-app-release-state 1\n${NS} ${BRANCH} verify-slots ${generations[v0]}\n`);
      return { installRoot, slotDir, app: path.join(installRoot, "app") };
    };
    const runUpdater = async (install, resolveUpstream, useKeys = keys) => {
      const synced = [];
      const asked = [];
      const layout = resolveInstallLayout(install.slotDir, resolveSourceAppDir(install.slotDir));
      const updater = new ReleaseUpdater({
        layout,
        branch: () => BRANCH,
        keys: () => useKeys,
        baseUrl: base(),
        allowLocal: true,
        log: quiet,
        applyRelease: () => undefined,
        applyRendererChanges: () => undefined,
        reloadCatalogs: () => undefined,
        relaunch: () => undefined,
        holdStateForRelaunch: () => undefined,
        onChange: () => undefined,
        afterSourceSync: (dir) => void synced.push(dir),
        resolveUpstream: async () => {
          asked.push(Date.now());
          return resolveUpstream?.() ?? null;
        },
      });
      await updater.start();
      await updater.syncedSource();
      return { updater, layout, synced, asked };
    };

    const one = await freshInstall("f-fresh-slot");
    check("6.0 a launcher-unpacked slot is a release slot; its source is <root>/app before that exists", isPrebuiltReleaseDir(one.slotDir) && resolveSourceAppDir(one.slotDir) === one.app && !exists(one.app));
    const upstreamUrl = `https://git.example.invalid/${NS}/stella.git`;
    archiveRequests.length = 0;
    const first = await runUpdater(one, () => ({ remote: upstreamUrl }));
    check("6.1 layout: slot, installRoot and the slot's commit, from the marker alone", first.layout.slot && first.layout.installRoot === one.installRoot && first.layout.runningCommit === v2 && first.layout.sourceAppDir === one.app);
    check("6.2 <root>/app made at the running release from the history pack (namespace from app-release-state)", exists(path.join(one.app, ".git")) && git(one.app, "rev-parse", "HEAD") === v2 && gitTry(one.app, "status", "--porcelain").stdout.trim() === "", gitTry(one.app, "log", "--oneline", "-1").stdout.trim());
    check("6.3 the platform archive was never downloaded again", archiveRequests.length === 0, archiveRequests.join(","));
    const stamped = JSON.parse(fs.readFileSync(path.join(one.slotDir, fetcher.SLOT_MARK), "utf8"));
    check("6.4 the unpacked slot got its .stella-release.json in place", stamped.commit === v2 && stamped.generation === generations[v2] && stamped.platform === PLATFORM && exists(path.join(one.slotDir, "packages/desktop-rune/host/main.tsx")));
    check("6.5 the checkout's stella-upstream remote and its branch tracking are set", git(one.app, "config", "--get", "remote.stella-upstream.url") === upstreamUrl && git(one.app, "config", "--get", `branch.${BRANCH}.remote`) === "stella-upstream" && git(one.app, "config", "--get", `branch.${BRANCH}.merge`) === `refs/heads/${BRANCH}`);
    check("6.6 stella-upstream/main names the release; afterSourceSync ran on <root>/app", git(one.app, "rev-parse", "refs/remotes/stella-upstream/main") === v2 && first.synced.length === 1 && first.synced[0] === one.app);
    let floor = 0;
    for (let i = 0; i < 50 && floor !== generations[v2]; i++) {
      const state = await generationsRaised(one.installRoot);
      floor = state.kind === "ok" ? Math.max(0, ...state.lines.filter((line) => line.namespace === NS && line.branch === BRANCH).map((line) => line.floor)) : 0;
      if (floor !== generations[v2]) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    check("6.7 the running release's floor is settled from the manifest alone", floor === generations[v2] && archiveRequests.length === 0, `floor=${floor}`);
    first.updater.dispose();

    const two = await freshInstall("f-fresh-no-state", { state: false });
    archiveRequests.length = 0;
    const second = await runUpdater(two, () => ({ remote: upstreamUrl }));
    check("6.8 with no app-release-state the namespace comes from the upstream; the checkout is made", second.asked.length > 0 && exists(path.join(two.app, ".git")) && git(two.app, "rev-parse", "HEAD") === v2 && archiveRequests.length === 0, `asked=${second.asked.length}`);
    second.updater.dispose();

    // A fresh-315 f9818 install as launcher 316 finds it: slots.json, no app-release-state, no checkout, no namespace in
    // the env, and the upstream unknown (offline at start). One pinned key namespace names the channel; the floor
    // settles once the channel answers.
    const testKey = keys.find((key) => key.keyId === "verify-slots");
    const prodKey = keys.find((key) => key.namespace === "stella-app-prod");
    const floorOf = async (installRoot) => {
      const state = await generationsRaised(installRoot);
      return state.kind === "ok" ? Math.max(0, ...state.lines.filter((line) => line.namespace === NS && line.branch === BRANCH).map((line) => line.floor)) : 0;
    };
    const lone = await freshInstall("f-fresh-key-only", { state: false });
    offline = true;
    const keyOnly = await runUpdater(lone, () => null, [{ ...testKey, namespace: NS }]);
    const loneNamespace = await keyOnly.updater.namespace();
    const loneBefore = await generationsRaised(lone.installRoot);
    check("6.13 offline, no state, no remote, no upstream: the only pinned key's namespace is the channel's (asked the upstream first)", loneNamespace === NS && keyOnly.asked.length > 0 && loneBefore.kind === "absent", `namespace=${loneNamespace} state=${loneBefore.kind}`);
    offline = false;
    archiveRequests.length = 0;
    await keyOnly.updater.check();
    let loneFloor = 0;
    for (let i = 0; i < 50 && loneFloor !== generations[v2]; i++) {
      loneFloor = await floorOf(lone.installRoot);
      if (loneFloor !== generations[v2]) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    check("6.14 back online, the first check settles the floor start couldn't (app-release-state written)", loneFloor === generations[v2] && archiveRequests.length === 0, `floor=${loneFloor}`);
    keyOnly.updater.dispose();

    // Two pinned key namespaces (a test install's rehearsal key beside the published one): no guess, the upstream decides.
    let rehearsal = null;
    const pair = await freshInstall("f-fresh-two-keys", { state: false });
    const pairLayout = resolveInstallLayout(pair.slotDir, resolveSourceAppDir(pair.slotDir));
    const twoKeys = new ReleaseUpdater({
      layout: pairLayout, branch: () => BRANCH, keys: () => [prodKey, { ...testKey, namespace: "stella-app-rvtest" }], baseUrl: base(), allowLocal: true, log: quiet,
      applyRelease: () => undefined, applyRendererChanges: () => undefined, reloadCatalogs: () => undefined, relaunch: () => undefined,
      holdStateForRelaunch: () => undefined, onChange: () => undefined,
      resolveUpstream: async () => (rehearsal ? { remote: rehearsal } : null),
    });
    const unsure = await twoKeys.namespace();
    rehearsal = "https://git.example.invalid/stella-app-rvtest/upstream.git";
    const sure = await twoKeys.namespace();
    check("6.15 two pinned key namespaces (stella-app-prod + stella-app-rvtest): nothing guessed offline; the upstream names stella-app-rvtest", Boolean(prodKey) && unsure === null && sure === "stella-app-rvtest", `offline=${unsure} online=${sure}`);
    twoKeys.dispose();

    const three = await freshInstall("f-fresh-offline");
    const failed = await syncLocalSourceToRelease({ installRoot: three.installRoot, sourceAppDir: three.app, targetCommit: v2, releaseSlotDir: three.slotDir, historyJsonUrl: null, upstreamBranch: BRANCH, allowLocalBaseUrl: true, log: quiet });
    check("6.9 a first sync with no history source fails and leaves no empty .git (nor an empty app) behind", failed.status === "failed" && !exists(path.join(three.app, ".git")) && !exists(three.app), `${failed.status} ${failed.reason ?? ""}`);

    // What f9818 left on fresh launcher-315 installs: <root>/app with an empty repository (no commit, no ref).
    const four = await freshInstall("f-f9818-empty");
    fs.mkdirSync(four.app, { recursive: true });
    git(four.app, "init", "-q", `--initial-branch=${BRANCH}`);
    const empty = await classifyInstallCustomization({ installRoot: four.installRoot, sourceAppDir: four.app, upstreamBranch: BRANCH });
    check("6.10 an empty 0-commit .git classifies as plain by proof (empty-checkout)", !empty.customized && empty.provablyPlain && empty.reason === "empty-checkout", empty.reason);
    const healed = await syncLocalSourceToRelease({
      installRoot: four.installRoot, sourceAppDir: four.app, targetCommit: v2, releaseSlotDir: four.slotDir,
      historyJsonUrl: `${base()}/${NS}/${v2}/history.json`, historySha256: published[v2].manifest.history.sha256,
      upstreamUrl, upstreamBranch: BRANCH, allowLocalBaseUrl: true, log: quiet,
    });
    check("6.11 the empty checkout is rebuilt at the release, clean, with its upstream remote", healed.status === "synced" && healed.rebuiltGit && git(four.app, "rev-parse", "HEAD") === v2 && gitTry(four.app, "status", "--porcelain").stdout.trim() === "" && git(four.app, "config", "--get", "remote.stella-upstream.url") === upstreamUrl, `${healed.status} ${healed.reason ?? ""}`);
    const draftHead = draftOn(four.app, "fresh-ui", "export const Fresh = 1;\n");
    const layout = resolveInstallLayout(four.slotDir, resolveSourceAppDir(four.slotDir));
    const mover = new ReleaseUpdater({
      layout, branch: () => BRANCH, keys: () => keys, baseUrl: base(), allowLocal: true, log: quiet,
      applyRelease: () => undefined, applyRendererChanges: () => undefined, reloadCatalogs: () => undefined, relaunch: () => undefined,
      holdStateForRelaunch: () => undefined, onChange: () => undefined,
    });
    const moved = await mover.noteCheckoutMoved(draftHead, "draft");
    const after = await slots.readReleaseSlots(four.installRoot);
    check("6.12 a draft going in on the healed checkout moves slots.json to custom mode on app", moved.mode === "custom" && moved.restart && after.kind === "ok" && after.state.mode === "custom" && after.state.activePath === "app" && after.state.baseRelease === v2, JSON.stringify(after.kind === "ok" ? { mode: after.state.mode, activePath: after.state.activePath } : after));
    mover.dispose();

    // The f9818 empty checkout as Windows meets it: the app-source git watch already has folders inside <root>/app/.git
    // open (rev-parse passes on a 0-commit repository), and NTFS refuses to rename a folder with a directory handle open
    // inside it. fs.promises.rename here refuses the same way while a watch is open on, or a lock held in, that folder.
    const { watchGitState } = await import("../packages/desktop-rune/main/services/app-source/git-watch.ts");
    const realRename = fs.promises.rename;
    const lockedDirs = new Set();
    const renameTries = new Map();
    fs.promises.rename = async (from, to) => {
      const at = path.resolve(String(from));
      renameTries.set(at, (renameTries.get(at) ?? 0) + 1);
      if (lockedDirs.has(at)) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
      return realRename(from, to);
    };
    const waitFor = async (test, ms = 4000) => {
      for (const until = Date.now() + ms; Date.now() < until && !test(); ) await new Promise((resolve) => setTimeout(resolve, 50));
      return test();
    };
    try {
      const five = await freshInstall("f-f9818-watched");
      fs.mkdirSync(five.app, { recursive: true });
      git(five.app, "init", "-q", `--initial-branch=${BRANCH}`);
      const fiveGit = path.join(five.app, ".git");
      let oldEvents = 0;
      const stopOld = watchGitState(fiveGit, fiveGit, () => (oldEvents += 1), { settleMs: 50 });
      lockedDirs.add(fiveGit);
      const before = [];
      const fiveLog = [];
      const rebuilt = await syncLocalSourceToRelease({
        installRoot: five.installRoot, sourceAppDir: five.app, targetCommit: v2, releaseSlotDir: five.slotDir,
        historyJsonUrl: `${base()}/${NS}/${v2}/history.json`, historySha256: published[v2].manifest.history.sha256,
        upstreamUrl, upstreamBranch: BRANCH, allowLocalBaseUrl: true, log: (event) => fiveLog.push(event),
        beforeRebuildGit: () => {
          before.push(Date.now());
          stopOld();
          lockedDirs.delete(fiveGit);
        },
      });
      check(
        "6.16 an empty .git with the git watch open: beforeRebuildGit closes it, .git moves aside and is rebuilt at the release",
        before.length === 1 && rebuilt.status === "synced" && rebuilt.rebuiltGit && !fiveLog.includes("app-source.sync-git-evacuated-in-place") &&
          git(five.app, "rev-parse", "HEAD") === v2 && gitTry(five.app, "status", "--porcelain").stdout.trim() === "" &&
          !fs.readdirSync(five.app).some((name) => name.startsWith(".git-broken-")),
        `${rebuilt.status} ${rebuilt.reason ?? ""} hook=${before.length}`,
      );
      let newEvents = 0;
      const stopNew = watchGitState(fiveGit, fiveGit, () => (newEvents += 1), { settleMs: 50 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      oldEvents = 0;
      git(five.app, "update-ref", "refs/heads/draft/test", v2);
      const seen = await waitFor(() => newEvents > 0);
      stopNew();
      check("6.17 a git watch wired on the rebuilt .git sees refs/heads/draft/test being written (the closed one sees nothing)", seen && oldEvents === 0, `new=${newEvents} old=${oldEvents}`);

      // A .git something outside Stella holds (a shell's working directory, a scanner): no rename ever goes through, so
      // it is copied aside, emptied and initialized in place; Stella's records in it stay.
      const six = await freshInstall("f-f9818-held");
      fs.mkdirSync(six.app, { recursive: true });
      git(six.app, "init", "-q", `--initial-branch=${BRANCH}`);
      const sixGit = path.join(six.app, ".git");
      write(path.join(sixGit, "stella-verify-record"), "kept\n");
      lockedDirs.add(sixGit);
      const sixLog = [];
      const held = await syncLocalSourceToRelease({
        installRoot: six.installRoot, sourceAppDir: six.app, targetCommit: v2, releaseSlotDir: six.slotDir,
        historyJsonUrl: `${base()}/${NS}/${v2}/history.json`, historySha256: published[v2].manifest.history.sha256,
        upstreamUrl, upstreamBranch: BRANCH, allowLocalBaseUrl: true, log: (event) => sixLog.push(event),
      });
      const asideRoot = path.join(sixGit, "stella-set-aside");
      const keptBroken = exists(asideRoot) && fs.readdirSync(asideRoot).some((dir) => exists(path.join(asideRoot, dir, "broken-git", "HEAD")));
      check(
        "6.18 a .git that can never be renamed (5 tries) is evacuated in place and rebuilt at the release, the old one kept aside",
        held.status === "synced" && held.rebuiltGit && sixLog.includes("app-source.sync-git-evacuated-in-place") && renameTries.get(sixGit) === 5 &&
          git(six.app, "rev-parse", "HEAD") === v2 && gitTry(six.app, "status", "--porcelain").stdout.trim() === "" &&
          git(six.app, "config", "--get", "remote.stella-upstream.url") === upstreamUrl && keptBroken &&
          fs.readFileSync(path.join(sixGit, "stella-verify-record"), "utf8") === "kept\n" &&
          !fs.readdirSync(six.app).some((name) => name.startsWith(".git-broken-")),
        `${held.status} ${held.reason ?? ""} tries=${renameTries.get(sixGit)} aside=${keptBroken}`,
      );

      // The same held .git with no history source: the rebuild can't finish and the old folder's contents go back in place.
      const seven = await freshInstall("f-f9818-held-offline");
      fs.mkdirSync(seven.app, { recursive: true });
      git(seven.app, "init", "-q", `--initial-branch=${BRANCH}`);
      const sevenGit = path.join(seven.app, ".git");
      write(path.join(sevenGit, "stella-verify-record"), "kept\n");
      lockedDirs.add(sevenGit);
      const stuck = await syncLocalSourceToRelease({ installRoot: seven.installRoot, sourceAppDir: seven.app, targetCommit: v2, releaseSlotDir: seven.slotDir, historyJsonUrl: null, upstreamBranch: BRANCH, allowLocalBaseUrl: true, log: quiet });
      check(
        "6.19 a held .git whose rebuild can't finish gets its old contents back in place (records too), nothing left beside it",
        stuck.status === "failed" && exists(path.join(sevenGit, "HEAD")) && gitTry(seven.app, "rev-parse", "--git-dir").status === 0 &&
          fs.readFileSync(path.join(sevenGit, "stella-verify-record"), "utf8") === "kept\n" && !exists(path.join(sevenGit, "stella-set-aside")) &&
          !fs.readdirSync(seven.app).some((name) => name.startsWith(".git-broken-")),
        `${stuck.status} ${stuck.reason ?? ""}`,
      );
    } finally {
      fs.promises.rename = realRename;
    }
  }
  // 7. Stella's git runtime finds its own helpers (git-env.ts): a git at <root>/bin/git built without RUNTIME_PREFIX
  //    (the macOS runtime) runs git-remote-https from the CI runner's path unless GIT_EXEC_PATH names its own
  //    libexec/git-core. The stand-in runtime here wraps the computer's git, with its real git-core linked in.
  {
    const { bundledGitRuntimeEnv, applyBundledGitRuntimeEnv } = await import("../packages/node-shared/app-source/git-env.ts");
    const { gitRaw } = await import("../packages/node-shared/app-source/git.ts");
    const realExec = git(root, "--exec-path");
    // git itself, never a shell shim (an agent shell's git on PATH runs STELLA_GIT_BIN, which is set to the stand-in below).
    const realGit = [path.join(realExec, "git"), process.env.STELLA_REAL_GIT_BIN, "/usr/bin/git"].find((g) => g && exists(g) && !/shell-shims/.test(g)) ?? "git";
    const runtime = path.join(root, "runtimes", "git-test");
    const bin = path.join(runtime, "bin", "git");
    const execPath = path.join(runtime, "libexec", "git-core");
    const templates = path.join(runtime, "share", "git-core", "templates");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.mkdirSync(path.dirname(execPath), { recursive: true });
    fs.symlinkSync(realExec, execPath, "dir");
    write(path.join(templates, "info", "stella-runtime-template"), "from the runtime's templates\n");
    fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
    if (process.platform === "win32") {
      check("7.1 a POSIX git runtime exports its directories", true, "skipped on Windows");
    } else {
      const derived = bundledGitRuntimeEnv(bin);
      check("7.1 <root>/bin/git with libexec/git-core exports LOCAL_GIT_DIRECTORY, GIT_EXEC_PATH and GIT_TEMPLATE_DIR",
        derived.LOCAL_GIT_DIRECTORY === runtime && derived.GIT_EXEC_PATH === execPath && derived.GIT_TEMPLATE_DIR === templates && Object.keys(derived).length === 3, JSON.stringify(derived));
      check("7.2 system gits, relative names and Windows export nothing",
        ["/usr/bin/git", "/usr/local/bin/git", "/bin/git", "git", "", null].every((g) => Object.keys(bundledGitRuntimeEnv(g)).length === 0) &&
          Object.keys(bundledGitRuntimeEnv(bin, "win32")).length === 0 &&
          Object.keys(bundledGitRuntimeEnv("C:\\Stella\\runtimes\\git-2.53.0\\cmd\\git.exe", "win32")).length === 0);
      const noTemplates = path.join(root, "runtimes", "git-bare", "bin", "git");
      fs.mkdirSync(path.join(root, "runtimes", "git-bare", "libexec", "git-core"), { recursive: true });
      write(noTemplates, "");
      const bare = bundledGitRuntimeEnv(noTemplates);
      check("7.3 a runtime with no templates exports no GIT_TEMPLATE_DIR; one with no libexec/git-core nothing",
        bare.GIT_EXEC_PATH && !("GIT_TEMPLATE_DIR" in bare) && Object.keys(bundledGitRuntimeEnv(path.join(root, "nowhere", "bin", "git"))).length === 0, JSON.stringify(bare));
      const env = { STELLA_GIT_BIN: bin, GIT_EXEC_PATH: path.join(root, "gone") };
      applyBundledGitRuntimeEnv(env);
      const kept = { STELLA_GIT_BIN: bin, GIT_EXEC_PATH: realExec };
      applyBundledGitRuntimeEnv(kept);
      check("7.4 applyBundledGitRuntimeEnv replaces a stale GIT_EXEC_PATH and keeps one that exists",
        env.GIT_EXEC_PATH === execPath && env.LOCAL_GIT_DIRECTORY === runtime && kept.GIT_EXEC_PATH === realExec && kept.GIT_TEMPLATE_DIR === templates);
      const saved = Object.fromEntries(["STELLA_GIT_BIN", "LOCAL_GIT_DIRECTORY", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR"].map((k) => [k, process.env[k]]));
      try {
        for (const k of Object.keys(saved)) delete process.env[k];
        process.env.STELLA_GIT_BIN = bin;
        const shown = await gitRaw(root, ["--exec-path"]);
        check("7.5 gitRaw runs the runtime with GIT_EXEC_PATH at its own libexec/git-core", shown.code === 0 && shown.stdout.trim() === execPath, shown.stdout.trim() || shown.stderr.trim());
        const fresh = path.join(root, "template-check");
        const made = await gitRaw(root, ["init", "-q", fresh]);
        check("7.6 gitRaw's git init takes the runtime's templates (GIT_TEMPLATE_DIR)", made.code === 0 && exists(path.join(fresh, ".git", "info", "stella-runtime-template")), made.stderr.trim());
        const helper = await gitRaw(root, ["remote-https"]);
        check("7.7 the runtime finds git-remote-https (no \"is not a git command\")", !/is not a git command/.test(helper.stderr), helper.stderr.trim().split("\n")[0]);
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    }
  }} catch (error) {
  check("harness ran to the end", false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
} finally {
  server?.stop(true);
  if (!keep) fs.rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n[verify-release-slots] ${results.length - failed.length}/${results.length} passed${keep ? ` (kept ${root})` : ""}`);
process.exit(failed.length ? 1 : 0);