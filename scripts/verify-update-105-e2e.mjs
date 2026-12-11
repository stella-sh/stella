#!/usr/bin/env bun
// End-to-end proof of the #105 plain update path on a real Rune desktop (omarchy, headless sway):
// three finished releases (v1, v2a = v1 + an interface-only text change, v2b = v2a + a main and runtime change)
// built with build-app-bundle.mjs, signed with a test release key, served locally, and an install root whose
// slots.json starts releases/<v1> with a dirty, locked <root>/app checkout beside it. The bundles are built
// --unpinned (no stella-engine in the signed statement): the session runs its pinned engine, the same for all three.
//
//   bun scripts/verify-update-105-e2e.mjs build      # trees + bundles + signed manifests (slow: three real builds)
//   bun scripts/verify-update-105-e2e.mjs serve      # local bundle server (Range), prints its URL; keeps running
//   bun scripts/verify-update-105-e2e.mjs publish <v1|v2a|v2b>   # moves the channel tip
//   bun scripts/verify-update-105-e2e.mjs install    # <root>: releases/<v1>, dirty app/, slots.json
//   bun scripts/verify-update-105-e2e.mjs env        # the environment the app runs with (for the supervisor)
//
// Everything lives under /var/tmp/stella-f-e2e (work) and /var/tmp/stella-f-proof (the install root).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dir, "..");
const WORK = process.env.F_WORK ?? "/var/tmp/stella-f-e2e";
const ROOT = process.env.F_ROOT ?? "/var/tmp/stella-f-proof";
const NS = "stella-f";
const BRANCH = "rune";
const PLATFORM = `${{ darwin: "darwin", linux: "linux", win32: "win" }[process.platform]}-${process.arch}`;
const PORT = Number(process.env.F_PORT ?? 18_105);
const BASE = `http://127.0.0.1:${PORT}/app-bundles`;
// The interface boot file is keyed to its VITE_ settings and a release slot can't build it again, so the bundles are
// built for what a test session runs with: the dev backend and the rest from packages/desktop-rune/.env.
const BACKEND = process.env.STELLA_BACKEND_URL?.trim() || "https://stella-v2-cloud-builder-dev.fromyou.workers.dev";
const BUILD_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITE_")));
const GENERATION = { v1: 1_900_000_000_000, v2a: 1_900_000_100_000, v2b: 1_900_000_200_000 };
const src = path.join(WORK, "src");
const serveRoot = path.join(WORK, "serve");
const nsDir = path.join(serveRoot, "app-bundles", NS);
const state = path.join(WORK, "versions.json");
const keyFile = path.join(WORK, "release.key");

const sh = (cmd, args, opts = {}) => String(execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts }) ?? "").trim();
const git = (cwd, ...args) => sh("git", ["-C", cwd, "-c", "user.name=Stella", "-c", "user.email=stella@localhost", ...args]);
const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const versions = () => readJson(state);
const log = (message) => console.log(`[e2e-105] ${message}`);

const edit = (file, from, to) => {
  const full = path.join(src, file);
  const text = fs.readFileSync(full, "utf8");
  if (!text.includes(from)) throw new Error(`${file} has no ${from}`);
  fs.writeFileSync(full, text.replace(from, to));
};

async function build() {
  fs.mkdirSync(WORK, { recursive: true });
  if (!fs.existsSync(src)) sh("git", ["clone", "-q", "--no-local", repo, src]);
  git(src, "checkout", "-q", "-B", BRANCH, sh("git", ["-C", repo, "rev-parse", "HEAD"]));
  const v1 = git(src, "rev-parse", "HEAD");
  // v2a: interface only (the left bar's Errands label and its locale text).
  edit("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"default": "Do anything"`, `"default": "Do anything (v2a)"`);
  git(src, "commit", "-qam", "e2e v2a: interface-only text change");
  const v2a = git(src, "rev-parse", "HEAD");
  // v2b: main and runtime change (a log line in each; nothing the window shows).
  fs.appendFileSync(path.join(src, "packages/desktop-rune/main/app-paths.ts"), `\nexport const E2E_105_MAIN_MARK = "v2b";\n`);
  fs.appendFileSync(path.join(src, "packages/runtime/kernel/shared/runtime-bytecode.ts"), `\nexport const E2E_105_RUNTIME_MARK = "v2b";\n`);
  git(src, "commit", "-qam", "e2e v2b: main and runtime change");
  const v2b = git(src, "rev-parse", "HEAD");
  const all = { v1, v2a, v2b };
  fs.writeFileSync(state, JSON.stringify(all, null, 2));
  if (!fs.existsSync(keyFile)) sh("bun", [path.join(repo, "scripts", "app-release.ts"), "keygen", "--key-id", "e2e-105", "--out", keyFile]);
  const { releaseSigner } = await import("./lib/app-release.mjs");
  const signer = releaseSigner({ keyFile, required: true, namespace: NS, log: () => undefined });
  fs.writeFileSync(path.join(WORK, "release.pub"), signer.publicKey);
  for (const [name, commit] of Object.entries(all)) {
    const tree = path.join(WORK, `tree-${name}`);
    if (!fs.existsSync(tree)) {
      git(src, "worktree", "add", "-q", "--detach", tree, commit);
      sh("node", ["scripts/deps.mjs", "desktop"], { cwd: tree, stdio: ["ignore", "ignore", "inherit"] });
    }
    const out = path.join(WORK, "out");
    const startedAt = Date.now();
    if (!fs.existsSync(path.join(out, commit, "app-bundle.json"))) {
      const built = spawnSync("bun", [path.join(tree, "scripts", "build-app-bundle.mjs"), "--tree", tree, "--out", out, "--backend", BACKEND, "--commit", commit, "--unpinned"], { cwd: tree, stdio: "inherit", env: BUILD_ENV });
      if (built.status !== 0) throw new Error(`build of ${name} failed (${built.status})`);
    }
    const built = readJson(path.join(out, commit, "app-bundle.json"));
    const entry = built.platforms[PLATFORM];
    const dir = path.join(nsDir, commit);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(out, commit, entry.file), path.join(dir, entry.file));
    const pack = path.join(dir, "history.pack");
    fs.writeFileSync(pack, execFileSync("git", ["-C", src, "pack-objects", "--revs", "--stdout", "-q"], { input: `${commit}\n`, maxBuffer: 1 << 30 }));
    const history = { file: "history.pack", url: `${BASE}/${NS}/${commit}/history.pack`, sha256: sha256(pack), bytes: fs.statSync(pack).size };
    fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify(history));
    const archive = path.join(dir, entry.file);
    const platformEntry = { file: entry.file, url: `${BASE}/${NS}/${commit}/${entry.file}`, sha256: sha256(archive), bytes: fs.statSync(archive).size, complete: true };
    const release = signer.sign("stella-app-bundle", {
      branch: BRANCH,
      commit,
      tree: git(src, "rev-parse", `${commit}^{tree}`),
      source: { issuedAt: GENERATION[name] },
      platforms: { [PLATFORM]: { sha256: platformEntry.sha256 } },
      history: { sha256: history.sha256 },
    });
    fs.writeFileSync(path.join(dir, "app-bundle.json"), JSON.stringify({ format: 1, complete: true, commit, history, platforms: { [PLATFORM]: platformEntry }, release }, null, 2));
    log(`${name} ${commit.slice(0, 12)}: ${(platformEntry.bytes / 1e6).toFixed(1)} MB, ${built.platforms[PLATFORM].files ?? "?"} files${Date.now() - startedAt > 1000 ? `, built in ${((Date.now() - startedAt) / 1000).toFixed(0)} s` : ""}`);
  }
}

function publish(name) {
  const commit = versions()[name];
  fs.copyFileSync(path.join(nsDir, commit, "app-bundle.json"), path.join(nsDir, `app-bundle-${BRANCH}.json`));
  log(`channel tip is now ${name} (${commit.slice(0, 12)})`);
}

function serve() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    fetch(request) {
      const url = new URL(request.url);
      const file = path.resolve(serveRoot, `.${decodeURIComponent(url.pathname)}`);
      if (!file.startsWith(`${serveRoot}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response("no", { status: 404 });
      const data = fs.readFileSync(file);
      const range = /^bytes=(\d+)-$/.exec(request.headers.get("range") ?? "");
      console.log(`${new Date().toISOString()} GET ${url.pathname}${range ? ` range ${range[1]}-` : ""}`);
      if (range) {
        const start = Number(range[1]);
        return new Response(data.subarray(start), { status: 206, headers: { "content-range": `bytes ${start}-${data.length - 1}/${data.length}` } });
      }
      return new Response(data);
    },
  });
  log(`serving ${serveRoot} at http://127.0.0.1:${server.port} (pid ${process.pid})`);
}

function install() {
  const { v1 } = versions();
  if (fs.existsSync(ROOT)) throw new Error(`${ROOT} exists; remove it first`);
  const slot = path.join(ROOT, "releases", v1);
  fs.mkdirSync(slot, { recursive: true });
  const manifest = readJson(path.join(nsDir, v1, "app-bundle.json"));
  const entry = manifest.platforms[PLATFORM];
  sh("tar", ["-xzf", path.join(nsDir, v1, entry.file), "-C", slot]);
  fs.writeFileSync(path.join(slot, ".stella-release.json"), JSON.stringify({ commit: v1, platform: PLATFORM, sha256: entry.sha256, bytes: entry.bytes, tree: git(src, "rev-parse", `${v1}^{tree}`), generation: GENERATION.v1, at: Date.now() }, null, 2));
  // <root>/app: the editable checkout at v1, with packages (drafts build there), then deliberately left messy.
  const app = path.join(ROOT, "app");
  sh("git", ["clone", "-q", "--no-local", "--branch", BRANCH, src, app]);
  git(app, "reset", "-q", "--hard", v1);
  git(app, "remote", "rename", "origin", "stella-upstream");
  git(app, "update-ref", `refs/remotes/stella-upstream/${BRANCH}`, v1);
  sh("node", ["scripts/deps.mjs", "desktop"], { cwd: app, stdio: ["ignore", "ignore", "inherit"] });
  fs.writeFileSync(path.join(app, ".git", "packed-refs.lock"), "");
  fs.writeFileSync(path.join(app, "stray-notes.txt"), "a stray file someone left here\n");
  fs.mkdirSync(path.join(app, "stray-dir"), { recursive: true });
  fs.writeFileSync(path.join(app, "stray-dir", "scratch.json"), "{}\n");
  fs.appendFileSync(path.join(app, "README.md"), "\nlocal edit nobody committed\n");
  fs.mkdirSync(path.join(ROOT, "runtimes"), { recursive: true });
  const slotPath = `releases/${v1}`;
  fs.writeFileSync(path.join(ROOT, "slots.json"), `${JSON.stringify({ format: 1, mode: "slot", active: v1, activePath: slotPath, knownGood: v1, knownGoodPath: slotPath, baseRelease: null, baseReleasePath: null, customFallbackFrom: null, updatedAt: Date.now() }, null, 2)}\n`);
  log(`installed ${ROOT}: releases/${v1.slice(0, 12)}, dirty app/ (0-byte .git/packed-refs.lock, strays, an edit)`);
}

function env() {
  const vars = {
    STELLA_SUPERVISOR_SLOTS: "1",
    STELLA_APP_ROOT: ROOT,
    STELLA_SOURCE_DIR: path.join(ROOT, "app"),
    STELLA_APP_BUNDLES_URL: BASE,
    STELLA_APP_RELEASE_PUBLIC_KEY: fs.readFileSync(path.join(WORK, "release.pub"), "utf8").trim(),
    STELLA_APP_RELEASE_NAMESPACE: NS,
    STELLA_APP_SOURCE_INSTALLED: "1",
    STELLA_LAUNCHER_PUBLISHED: "0",
  };
  console.log(JSON.stringify(vars));
}

const [command, arg] = process.argv.slice(2);
const commands = { build, serve, install, env, publish: () => publish(arg) };
if (!commands[command]) {
  console.error("usage: verify-update-105-e2e.mjs build|serve|publish <v>|install|env");
  process.exit(2);
}
await commands[command]();