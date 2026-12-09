#!/usr/bin/env bun
// Builds the app bundle a first install opens Stella from before anything else is installed
// (the launcher's first stage; see packages/node-shared/integrations/app-hydration.ts): the
// published tree's files plus what Stella's first start would otherwise build or install first.
// That is the Rune host and UI boot bundles (packages/desktop-rune/.cache, HOST.md "Boot
// bundles"), the runtime worker's bytecode build (where the tree's own runtime-bytecode.ts puts
// it) and the few packages the host loads before its bundle (React). It has no .git and no other
// node_modules: the launcher checks the same commit out in place and installs the packages behind
// the open window.
//
//   bun scripts/build-app-bundle.mjs --tree <app-source tree> --out <dir> --backend <url>
//       [--commit <sha>] [--engine-tree <git tree>] [--base-url <url>] [--unpinned]
//
// The builder may come from another checkout than the tree (publish-app-bundles.yml runs the
// dispatch ref's scripts for either upstream branch), so everything that differs between source
// lines is read from the tree itself: its install set (packages/desktop/scripts/lib/install-set.mjs)
// and its runtime bytecode folder (packages/runtime/kernel/shared/runtime-bytecode.ts).
//
// The bundle names the stella-engine build launchers fetch with it, which must be the one built
// from this tree's engine source, packages/desktop-rune/engine and ../p2p (its engine key,
// scripts/lib/release-approval.mjs): --engine-tree passes that key when the tree has no .git
// (publish-app-bundle.mjs does).
//
// Writes <out>/<commit>/app-<platform>.tar.gz and <out>/<commit>/app-bundle.json:
//
//   { format, commit, platforms: { <platform>: { file, url?, sha256, bytes, files, backend,
//     engine: { version, url, sha256, member? } } } }
//
// Every boot bundle is keyed to the platform, the exact Bun build and the backend the UI talks
// to, so build each platform's bundle on that platform, with the Bun the launcher installs
// (packages/desktop/launcher.json), for the backend its launchers use.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { preHydrateImportProblems } from "./lib/pre-hydrate-imports.mjs";
import { ENGINE_SOURCE_DIRS, engineKeyOf, enginePinProblems } from "./lib/release-approval.mjs";

const args = process.argv.slice(2);
const option = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const log = (message) => console.log(`[app-bundle] ${message}`);
const fail = (message) => {
  console.error(`[app-bundle] ${message}`);
  process.exit(1);
};
const abort = (message) => {
  throw new Error(message);
};

const tree = path.resolve(option("tree") || fail("Pass --tree <app-source tree>."));
const outRoot = path.resolve(option("out") || fail("Pass --out <dir>."));
const backend = option("backend").replace(/\/+$/, "") || fail("Pass --backend <url> (the backend its launchers use).");
const baseUrl = option("base-url").replace(/\/+$/, "");
const platform = `${{ darwin: "darwin", linux: "linux", win32: "win" }[process.platform]}-${process.arch}`;

const sha256File = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const toPosix = (value) => value.replace(/\\/g, "/");
const seconds = (since) => ((performance.now() - since) / 1000).toFixed(1);

// The single UI boot bundle names app files as `__stellaAppPath(relative)`/`__stellaAppUrl(relative)` with the build
// folder only as their unset fallback (scripts/lib/module-paths.mjs, host/vite-compat.ts): every other mention of that
// folder in it, a sample of each, is a path that breaks once the bundle is unpacked anywhere else.
const STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const APP_ROOT_FALLBACKS = [
  new RegExp(String.raw`__stellaAppPath\s*\?\?\s*\(\s*\(?\s*relative\s*\)?\s*=>\s*${STRING}\s*\+\s*relative\s*\)`, "g"),
  new RegExp(String.raw`__stellaApp(?:Path|Url)\s*\?\s*globalThis\.__stellaApp(?:Path|Url)\(\s*${STRING}\s*\)\s*:\s*${STRING}`, "g"),
];
const bootFilePaths = (code, root) => {
  let rest = code.replace(/\n\/\/# sourceURL=[^\n]*\s*$/, "");
  for (const fallback of APP_ROOT_FALLBACKS) rest = rest.replace(fallback, "");
  const forms = [...new Set([root, JSON.stringify(root).slice(1, -1), toPosix(root), pathToFileURL(root).href])];
  const found = [];
  for (const form of forms) {
    for (let at = rest.indexOf(form); at >= 0 && found.length < 5; at = rest.indexOf(form, at + form.length)) {
      found.push(rest.slice(Math.max(0, at - 80), at + form.length + 60));
    }
  }
  return found;
};
const commit =
  option("commit") ||
  spawnSync("git", ["rev-parse", "HEAD"], { cwd: tree, encoding: "utf8" }).stdout?.trim() ||
  fail("Pass --commit <sha>: the tree has no git HEAD.");

const launcher = readJson(path.join(tree, "packages", "desktop", "launcher.json"));
if (launcher.bun.version !== Bun.version) {
  fail(`Run this with Bun ${launcher.bun.version} (the launcher's), not ${Bun.version}.`);
}
if (!fs.existsSync(path.join(tree, "packages", "desktop-rune", "host", "main.tsx"))) {
  fail("This tree has no Rune host (packages/desktop-rune/host/main.tsx).");
}
const engineAsset = launcher.stellaEngine?.assets?.[platform];
if (!(launcher.stellaEngine?.version && engineAsset?.url && engineAsset?.sha256) && !args.includes("--unpinned")) {
  fail(`launcher.json pins no stella-engine build for ${platform}, so this source can't run there.`);
}
if (!args.includes("--unpinned")) {
  const engineTree =
    option("engine-tree") ||
    (() => { try { return engineKeyOf(tree, commit); } catch { return null; } })() ||
    fail(`Pass --engine-tree <engine key of ${ENGINE_SOURCE_DIRS.join(" + ")}> (scripts/engine-version.mjs --full): the tree has no git objects for it.`);
  if (!/^[0-9a-f]{40}$/.test(engineTree)) fail(`--engine-tree takes a full git tree id, got ${engineTree}.`);
  const problems = enginePinProblems(launcher, engineTree, { platforms: [platform] });
  if (problems.length) fail(problems.join("\n"));
}

const treeModule = async (relative) => {
  const file = path.join(tree, relative);
  return fs.existsSync(file) ? import(pathToFileURL(file).href) : null;
};
const installSet = await treeModule("packages/desktop/scripts/lib/install-set.mjs");
const installFilter = installSet?.installSetArgs?.(tree) ?? installSet?.RUNE_INSTALL_FILTER;
if (!Array.isArray(installFilter)) fail("The tree's packages/desktop/scripts/lib/install-set.mjs names no install set.");
const bytecodeModule = await treeModule("packages/runtime/kernel/shared/runtime-bytecode.ts");
const BYTECODE_PARTS = bytecodeModule?.RUNTIME_BYTECODE_DIR_PARTS;
if (!Array.isArray(BYTECODE_PARTS) || BYTECODE_PARTS.length < 2) fail("The tree's runtime-bytecode.ts names no bytecode folder.");
const BYTECODE_REL = BYTECODE_PARTS.join("/");

const appEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITE_"))),
  STELLA_LAUNCHER: "1",
  STELLA_LAUNCHER_ENGINE: "rune",
  VITE_STELLA_BACKEND_URL: backend,
});
const run = (command, commandArgs, cwd, env = {}) => {
  const started = performance.now();
  const result = spawnSync(command, commandArgs, { cwd, stdio: "inherit", env: { ...appEnv(), ...env } });
  if (result.status !== 0) abort(`${path.basename(command)} ${commandArgs.join(" ")} exited ${result.status}`);
  return seconds(started);
};
const runParallel = async (tasks) => {
  const controller = new AbortController();
  const children = new Set();
  let firstError = null;
  const stopSiblings = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    for (const child of children) {
      try {
        child.kill();
      } catch {}
    }
  };
  const settled = await Promise.allSettled(
    tasks.map(
      ([command, commandArgs, cwd, env = {}]) =>
        new Promise((resolve, reject) => {
          const started = performance.now();
          const child = spawn(command, commandArgs, { cwd, stdio: "inherit", env: { ...appEnv(), ...env } });
          children.add(child);
          let done = false;
          const finish = (error) => {
            if (done) return;
            done = true;
            children.delete(child);
            if (error) {
              firstError ??= error;
              stopSiblings();
              reject(error);
            } else {
              resolve(seconds(started));
            }
          };
          if (controller.signal.aborted) {
            try {
              child.kill();
            } catch {}
          }
          child.once("error", (error) =>
            finish(new Error(`${path.basename(command)} ${commandArgs.join(" ")} failed: ${error.message}`)),
          );
          child.once("close", (status, signal) => {
            if (status !== 0) {
              finish(new Error(`${path.basename(command)} ${commandArgs.join(" ")} exited ${status ?? signal}`));
            } else {
              finish(null);
            }
          });
        }),
    ),
  );
  if (firstError) throw firstError;
  return settled.map((entry) => entry.value);
};

const SKIPPED = new Set([".git", "node_modules", ".cache"]);
const OUTPUT_DIRS = [BYTECODE_PARTS.slice(0, -1).join("/")];
const treeFiles = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const relative = toPosix(path.relative(tree, full));
    if (OUTPUT_DIRS.some((output) => relative === output || relative.startsWith(`${output}/`))) continue;
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() || entry.isSymbolicLink()) treeFiles.push(relative);
  }
};
walk(tree);
treeFiles.sort();

const EARLY_PACKAGES = ["react", "react-reconciler", "scheduler", "@silvia-odwyer/photon-node"];
// Bun 1.4.4 `bun install` keeps plain workspace directories instead of replacing them with .bun
// symlinks, so keep every runtime JS entrypoint/variant (including development builds) and skip
// only docs and type declarations.
const EARLY_SKIP = /(?:^|\/)README\.md$|\.d\.ts$/;

const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-app-bundle-"));
const app = path.join(work, "app");
let archiveTmp = "";
let failedMessage = "";
try {
  log(`commit ${commit.slice(0, 12)}, ${treeFiles.length} files, ${platform}, backend ${backend}`);
  for (const relative of treeFiles) {
    const to = path.join(app, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const from = path.join(tree, relative);
    // Windows' tar can't make symlinks (without Developer Mode the unpack fails and the launcher
    // clones instead), and a Windows git checkout (core.symlinks=false) has a plain file holding
    // the link's target there: the bundle carries that file, so the hydrated checkout is clean.
    if (platform.startsWith("win-") && fs.lstatSync(from).isSymbolicLink()) {
      fs.writeFileSync(to, toPosix(fs.readlinkSync(from)));
    } else {
      fs.cpSync(from, to, { verbatimSymlinks: true });
    }
  }
  const installArgs = ["install", "--frozen-lockfile", "--ignore-scripts", ...installFilter];
  log(`installed packages in ${run(process.execPath, installArgs, app, { STELLA_SKIP_DESKTOP_POSTINSTALL: "1" })}s`);
  for (const dir of ["host", "ui"]) fs.mkdirSync(path.join(app, "packages", "desktop-rune", ".cache", dir), { recursive: true });
  fs.mkdirSync(path.join(app, ...BYTECODE_PARTS), { recursive: true });

  const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000);
  for (const relative of treeFiles) {
    const file = path.join(app, relative);
    if (!fs.lstatSync(file).isSymbolicLink()) fs.utimesSync(file, mtime, mtime);
  }

  const [bytecodeSecs, bootSecs] = await runParallel([
    [process.execPath, ["packages/runtime/scripts/build-worker-bytecode.mjs", "--force", "--no-aot"], app, { STELLA_BUN_PATH: process.execPath }],
    [process.execPath, ["packages/desktop-rune/scripts/build-boot-bundles.ts"], app],
  ]);
  log(`built the runtime bytecode in ${bytecodeSecs}s and the Rune boot bundles in ${bootSecs}s`);

  const bytecodeDir = path.join(app, ...BYTECODE_PARTS);
  const currentFile = path.join(bytecodeDir, "current.json");
  const current = readJson(currentFile);
  const { computeRuntimeSourceStamp } = await import(
    path.join(app, "packages", "runtime", "kernel", "shared", "runtime-bytecode.ts")
  );
  if (current.stamp !== computeRuntimeSourceStamp(app)) abort("The runtime bytecode does not match the tree it was built from.");
  current.portable = { bunSha256: sha256File(process.execPath) };
  fs.writeFileSync(currentFile, `${JSON.stringify(current, null, 2)}\n`);

  // Windows bundles carry the commit's git index for these files (their mtimes, which tar
  // keeps): with it hydration's first reset reads no file. Without it git hashes every file,
  // and Defender scans each one as it is first read (~60 s over the bundle). From the tree's
  // checkout (--git-index, publish-app-bundle.mjs), refreshed here against the bundle's files.
  const gitIndex = option("git-index");
  if (platform.startsWith("win-") && gitIndex) {
    const indexFile = path.join(app, "packages", "desktop-rune", ".cache", "hydrate-git-index");
    fs.copyFileSync(gitIndex, indexFile);
    const scratch = path.join(work, "index-git");
    spawnSync("git", ["init", "-q", "--bare", scratch], { stdio: "inherit" });
    const refreshed = spawnSync(
      "git",
      [
        ...["-c", "core.autocrlf=false", "-c", "core.filemode=false", "-c", "core.symlinks=false", "-c", "core.trustctime=false"],
        ...["--git-dir", scratch, "--work-tree", app, "update-index", "--refresh"],
      ],
      { cwd: app, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: indexFile } },
    );
    if (refreshed.status !== 0) abort(`The git index does not match the bundle's files:\n${refreshed.stdout}${refreshed.stderr}`);
    log("refreshed the git index against the bundle's files");
  }

  const outputs = [];
  const collect = (relative) => {
    const full = path.join(app, relative);
    if (!fs.existsSync(full)) return;
    if (fs.statSync(full).isDirectory()) {
      for (const name of fs.readdirSync(full)) collect(`${relative}/${name}`);
    } else if (!path.basename(relative).startsWith(".held-") && !relative.endsWith(".map.offline")) {
      outputs.push(relative);
    }
  };
  collect("packages/desktop-rune/.cache");
  for (const name of fs.readdirSync(bytecodeDir)) {
    if (name === "entry.js" || name === "current.json" || name === current.file || name === `${current.file}.jsc`) {
      outputs.push(`${BYTECODE_REL}/${name}`);
    }
  }
  if (current.chunksDir !== undefined) {
    if (typeof current.chunksDir !== "string" || !/^chunks-[0-9a-f]+$/.test(current.chunksDir) || !fs.existsSync(path.join(bytecodeDir, current.chunksDir))) {
      abort(`The runtime bytecode names chunks ${JSON.stringify(current.chunksDir)} that it didn't build.`);
    }
    collect(`${BYTECODE_REL}/${current.chunksDir}`);
  }

  const staging = path.join(work, "early");
  const early = [];
  const runeHost = path.join(app, "packages", "desktop-rune", "host");
  const resolved = new Map();
  for (const name of EARLY_PACKAGES) {
    const from = [runeHost, ...resolved.values()].find((dir) => {
      try {
        return Bun.resolveSync(`${name}/package.json`, dir);
      } catch {
        return false;
      }
    });
    if (!from) abort(`${name} does not resolve from the Rune host.`);
    const real = path.dirname(fs.realpathSync(Bun.resolveSync(`${name}/package.json`, from)));
    resolved.set(name, real);
    const to = path.join(staging, "packages", "desktop-rune", "node_modules", name);
    fs.cpSync(real, to, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const rel = toPosix(path.relative(real, src));
        return !rel || !EARLY_SKIP.test(rel);
      },
    });
    for (const file of fs.readdirSync(to, { recursive: true })) {
      if (fs.statSync(path.join(to, file)).isFile()) early.push(toPosix(path.join("packages", "desktop-rune", "node_modules", name, file)));
    }
  }

  const runeModules = path.join(app, "packages", "desktop-rune", "node_modules");
  fs.rmSync(runeModules, { recursive: true, force: true });
  fs.renameSync(path.join(staging, "packages", "desktop-rune", "node_modules"), runeModules);

  const outDir = path.join(outRoot, commit);
  fs.mkdirSync(outDir, { recursive: true });
  const listFile = path.join(work, "files.txt");
  fs.writeFileSync(listFile, `${[...treeFiles, ...outputs.sort(), ...early.sort()].join("\n")}\n`);
  const file = `app-${platform}.tar.gz`;
  const archive = path.join(outDir, file);
  archiveTmp = path.join(outDir, `.${file}.${process.pid}.tmp`);
  const started = performance.now();
  // COPYFILE_DISABLE keeps macOS's tar from adding AppleDouble (._*) files.
  const tarEnv = { ...process.env, COPYFILE_DISABLE: "1" };
  // Windows packs with its own bsdtar: the GNU tar Git Bash puts first on PATH reads "C:\…" as a
  // remote host.
  const tarBin = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  const { pipeline } = await import("node:stream/promises");
  const zlib = await import("node:zlib");
  const tarProc = spawn(tarBin, ["-cf", "-", "-C", app, "-T", listFile], {
    stdio: ["ignore", "pipe", "inherit"],
    env: tarEnv,
  });
  const tarDone = new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    tarProc.once("error", (error) => {
      tarProc.stdout?.destroy(error);
      finish({ code: null, signal: null, error });
    });
    tarProc.once("close", (code, signal) => finish({ code, signal, error: null }));
  });
  const pipeErr = await pipeline(tarProc.stdout, zlib.createGzip({ level: 9 }), fs.createWriteStream(archiveTmp)).then(
    () => null,
    (error) => {
      try {
        tarProc.kill();
      } catch {}
      return error;
    },
  );
  const tarExit = await tarDone;
  if (tarExit.error) abort(`tar -cf failed: ${tarExit.error.message}`);
  if (tarExit.code !== 0) abort(`tar -cf exited ${tarExit.code ?? tarExit.signal}`);
  if (pipeErr) abort(`compressing ${file} failed: ${pipeErr instanceof Error ? pipeErr.message : String(pipeErr)}`);
  fs.renameSync(archiveTmp, archive);
  archiveTmp = "";

  // A first install runs this archive, unpacked wherever its launcher puts it, before hydrate installs any workspace
  // package: unpack it and check that it boots from what it carries.
  const fresh = path.join(work, "fresh");
  fs.mkdirSync(fresh);
  const unpacked = spawnSync(tarBin, ["-xzf", archive, "-C", fresh], { stdio: ["ignore", "ignore", "inherit"], env: tarEnv });
  if (unpacked.status !== 0) abort(`tar -xzf ${file} exited ${unpacked.status ?? unpacked.signal}`);
  const { files: hostFiles, unresolved } = preHydrateImportProblems(fresh);
  if (unresolved.length) {
    const listed = unresolved.map(({ from, specifier, chain }) => `  ${from} imports ${specifier} (${chain.join(" -> ")})`).join("\n");
    abort(`The host's first imports reach packages a fresh install only has after hydrate; reach them by relative path (or after hydrate):\n${listed}`);
  }
  const uiBoot = readJson(path.join(fresh, "packages", "desktop-rune", ".cache", "ui", "current.json"));
  const uiKey = JSON.parse(uiBoot.key);
  if ("root" in uiKey) abort(`The UI boot file is keyed to the folder it was built in (${uiKey.root}), so no install can take it.`);
  const builtAt = bootFilePaths(fs.readFileSync(path.join(fresh, "packages", "desktop-rune", ".cache", "ui", uiBoot.file), "utf8"), app);
  if (builtAt.length) abort(`The UI boot file names the folder it was built in outside __stellaAppPath/__stellaAppUrl, so it breaks in any other:\n${builtAt.map((at) => `  …${at}…`).join("\n")}`);
  log(`a fresh install boots from it: ${hostFiles} host files reach no package hydrate installs, the UI boot file holds in any folder`);  const bytes = fs.statSync(archive).size;
  const count = treeFiles.length + outputs.length + early.length;
  const manifestFile = path.join(outDir, "app-bundle.json");
  const manifest = fs.existsSync(manifestFile) ? readJson(manifestFile) : { format: 1, commit, platforms: {} };
  manifest.platforms[platform] = {
    file,
    ...(baseUrl ? { url: `${baseUrl}/${commit}/${file}` } : {}),
    sha256: sha256File(archive),
    bytes,
    files: count,
    backend,
    ...(engineAsset?.url ? { engine: { version: launcher.stellaEngine.version, ...engineAsset } } : {}),
  };
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  log(`${file}: ${(bytes / 1e6).toFixed(1)} MB, ${count} files, packed in ${seconds(started)}s`);
  log(`wrote ${manifestFile}`);
} catch (error) {
  failedMessage = error instanceof Error ? error.message : String(error);
} finally {
  if (archiveTmp) fs.rmSync(archiveTmp, { force: true });
  fs.rmSync(work, { recursive: true, force: true });
}
if (failedMessage) fail(failedMessage);
