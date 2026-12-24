#!/usr/bin/env bun
// Builds a finished app: the published tree's files plus everything Stella would otherwise build,
// install or fetch on the user's machine, so it runs every desktop feature straight from where it
// is unpacked (a release slot, <install root>/releases/<commit>) with no bun install, no bundling
// and no hydrate. That is the Rune host and UI boot bundles (packages/desktop-rune/.cache, HOST.md
// "Boot bundles"), the runtime worker's bytecode build with its lazy chunks (where the tree's own
// runtime-bytecode.ts puts it), the packages its built files load by name (PACKAGE_HOMES), the
// workspace links between its packages, the platform's helper programs (native helpers,
// stella-browser, office previews) and a release marker (.stella-prebuilt-release.json, read by
// packages/node-shared/shared/prebuilt-release.ts). It has no .git: drafts and modify-stella work in
// a separate source checkout. A gate proves it before it is published: everything its built files
// load resolves inside the unpacked archive, and its runtime starts from it.
//
// The manifest stays format 1 (with complete: true), so launchers that only know the first-stage
// bundle still take it: they check the same commit out in place and install behind the open window.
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
//   { format: 1, complete: true, commit, platforms: { <platform>: { file, url?, complete: true, sha256, bytes,
//     files, backend, engine: { version, url, sha256, member? } } } }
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
import { completeAppBundleProblems, preHydrateImportProblems } from "./lib/pre-hydrate-imports.mjs";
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

// The packages the finished app loads by name at run time (everything else is bundled), by the workspace folder whose
// node_modules its loaders resolve them from, with each one's own dependencies. The Rune host and UI boot bundles keep
// React, zod's CommonJS locales and native addons outside (host/services/host-bundle-build.ts, host-modules.ts); the
// runtime worker's build keeps its EXTERNALS outside (packages/runtime/scripts/build-worker-bytecode.mjs), and of
// those Bun answers `undici` and `ws` itself, `esbuild` is only the non-Bun fallback, and `electron`, `uiohook-napi`
// are the legacy Electron shell's. The self-containment gate below fails the build on anything this misses.
const PACKAGE_HOMES = [
  {
    home: "packages/desktop-rune",
    names: ["react", "react-dom", "react-reconciler", "scheduler", "@silvia-odwyer/photon-node", "zod"],
    optional: process.platform === "darwin" ? ["mac-screen-capture-permissions"] : [],
    // Only files the app reads from a package: pdf.js's page, worker and scan image decoders, served to the PDF viewer (ui/shell/display/pdf-page.ts).
    files: { "pdfjs-dist": [
      "legacy/build/pdf.min.mjs", "legacy/build/pdf.worker.min.mjs", "LICENSE",
      "wasm/jbig2.wasm", "wasm/LICENSE_JBIG2", "wasm/LICENSE_PDFJS_JBIG2",
      "wasm/openjpeg.wasm", "wasm/LICENSE_OPENJPEG", "wasm/LICENSE_PDFJS_OPENJPEG",
    ] },
  },
  { home: "packages/desktop", from: "packages/runtime", names: ["@silvia-odwyer/photon-node"], optional: [] },
];
// Bun 1.4.4 `bun install` keeps plain workspace directories instead of replacing them with .bun
// symlinks, so keep every runtime JS entrypoint/variant (including development builds) and skip
// only docs, type declarations and source maps.
const PACKAGE_SKIP = /(?:^|\/)README[^/]*\.md$|\.d\.[cm]?ts$|\.map$/;
// Helpers the app runs as programs, fetched for this platform (packages/desktop/scripts/prepare-install.mjs).
const BROWSER_PLATFORMS = ["darwin-arm64", "darwin-x64", "win-x64", "linux-x64"];
const PREPARE_STEPS = [
  ["native helpers", "packages/desktop/scripts/download-native-helpers.mjs"],
  ["command-line programs", "packages/desktop/scripts/download-cli-tools.mjs"],
  // stella-browser is published only for the platforms build-stella-browser.yml builds; elsewhere (the arm64 pair) an
  // install has never had it, so the bundle goes without it, as those installs do.
  ["stella-browser", "packages/desktop/scripts/ensure-stella-browser.mjs", ...(BROWSER_PLATFORMS.includes(platform) ? [] : ["--best-effort"])],
  ["office previews", "packages/stella-office/scripts/ensure-native.js", "--best-effort"],
];
const PREPARED_DIRS = ["packages/native/out", "packages/stella-browser/out", "packages/stella-office/bin"];
const PREBUILT_MARKER = ".stella-prebuilt-release.json";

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

  // The helpers the app runs as programs, for this platform, as a first start would fetch them.
  const prepareEnv = { ...appEnv() };
  delete prepareEnv.STELLA_SKIP_BROWSER_HYDRATE;
  delete prepareEnv.STELLA_SKIP_OFFICE_HYDRATE;
  for (const [name, script, ...scriptArgs] of PREPARE_STEPS) {
    if (!fs.existsSync(path.join(app, script))) continue;
    const started = performance.now();
    const result = spawnSync(process.execPath, [script, ...scriptArgs], { cwd: app, stdio: "inherit", env: prepareEnv });
    if (result.status !== 0) abort(`${name} (${script}) exited ${result.status ?? result.signal}`);
    log(`${name} ready in ${seconds(started)}s`);
  }
  const tracked = new Set(treeFiles);
  const prepared = [];
  for (const dir of PREPARED_DIRS) {
    const full = path.join(app, dir);
    if (!fs.existsSync(full)) continue;
    for (const file of fs.readdirSync(full, { recursive: true })) {
      const relative = toPosix(path.join(dir, file));
      if (!tracked.has(relative) && fs.lstatSync(path.join(app, relative)).isFile() && !/\.(?:tmp|partial|download)$/.test(relative)) prepared.push(relative);
    }
  }
  const browserBinary = `packages/stella-browser/out/${platform}/stella-browser${platform.startsWith("win-") ? ".exe" : ""}`;
  if (BROWSER_PLATFORMS.includes(platform) && !prepared.includes(browserBinary) && !tracked.has(browserBinary)) abort(`stella-browser was not fetched (${browserBinary}).`);
  const searchBinary = `packages/native/out/bin/rg${platform.startsWith("win-") ? ".exe" : ""}`;
  if (!prepared.includes(searchBinary) && !tracked.has(searchBinary)) abort(`ripgrep was not fetched (${searchBinary}): without it every search on this app falls back to a slow one.`);

  // The packages it loads by name, each into its home's node_modules with the packages it depends on.
  const staging = path.join(work, "packages");
  const packaged = [];
  const placed = new Map();
  const stagePackage = (home, name, fromDir, into, optional, nestUnder) => {
    let manifest;
    try {
      manifest = fs.realpathSync(Bun.resolveSync(`${name}/package.json`, fromDir));
    } catch {
      if (optional) return;
      abort(`${name} does not resolve from ${toPosix(path.relative(app, fromDir))}.`);
    }
    const real = path.dirname(manifest);
    const key = `${into}\0${name}`;
    if (placed.has(key)) {
      if (placed.get(key) === real || !nestUnder) return;
      // Another version already sits there: this one nests under the package that wants it.
      stagePackage(home, name, fromDir, toPosix(path.join(nestUnder, "node_modules")), optional, null);
      return;
    }
    placed.set(key, real);
    const to = path.join(staging, into, name);
    fs.cpSync(real, to, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const rel = toPosix(path.relative(real, src));
        return !rel || (!PACKAGE_SKIP.test(rel) && !rel.split("/").includes("node_modules"));
      },
    });
    for (const file of fs.readdirSync(to, { recursive: true })) {
      if (fs.statSync(path.join(to, file)).isFile()) packaged.push(toPosix(path.join(into, name, file)));
    }
    const pkg = readJson(manifest);
    const wanted = [
      ...Object.keys(pkg.dependencies ?? {}).map((dep) => [dep, false]),
      ...Object.keys(pkg.optionalDependencies ?? {}).map((dep) => [dep, true]),
    ];
    for (const [dep, depOptional] of wanted) stagePackage(home, dep, real, into, optional || depOptional, path.join(into, name));
  };
  const stageFiles = (name, wanted, fromDir, into) => {
    const real = path.dirname(fs.realpathSync(Bun.resolveSync(`${name}/package.json`, fromDir)));
    for (const file of ["package.json", ...wanted]) {
      const to = path.join(staging, into, name, file);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(real, file), to);
      packaged.push(toPosix(path.join(into, name, file)));
    }
  };
  for (const { home, from, names, optional, files = {} } of PACKAGE_HOMES) {
    const fromDir = path.join(app, from ?? home);
    const into = toPosix(path.join(home, "node_modules"));
    for (const name of names) stagePackage(home, name, fromDir, into, false, null);
    for (const name of optional) stagePackage(home, name, fromDir, into, true, null);
    for (const [name, wanted] of Object.entries(files)) stageFiles(name, wanted, fromDir, into);
  }

  // Workspace packages link each other through node_modules (`@stella/views` from the UI's icon catalog, the
  // runtime's helpers run from the tree): the same links bun install makes, kept as symlinks. Windows' tar can't
  // make them, so a Windows bundle names them for its launcher (links in the release marker) instead.
  const links = [];
  for (const workspaceDir of ["packages", "workers"]) {
    const parent = path.join(app, workspaceDir);
    if (!fs.existsSync(parent)) continue;
    for (const workspace of fs.readdirSync(parent)) {
      const scope = path.join(parent, workspace, "node_modules", "@stella");
      if (!fs.existsSync(scope)) continue;
      for (const name of fs.readdirSync(scope)) {
        const link = path.join(scope, name);
        if (!fs.lstatSync(link).isSymbolicLink()) continue;
        const target = path.resolve(scope, fs.readlinkSync(link));
        if (!target.startsWith(app + path.sep) || !fs.existsSync(target)) continue;
        links.push({ path: toPosix(path.relative(app, link)), target: toPosix(path.relative(path.dirname(link), target)) });
      }
    }
  }

  // The app keeps no other node_modules: the staged packages and the links replace them.
  for (const workspaceDir of ["", "packages", "workers"]) {
    const parent = path.join(app, workspaceDir);
    if (!fs.existsSync(parent)) continue;
    const dirs = workspaceDir ? fs.readdirSync(parent).map((name) => path.join(parent, name)) : [parent];
    for (const dir of dirs) fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  }
  for (const { home } of PACKAGE_HOMES) {
    const stagedModules = path.join(staging, home, "node_modules");
    if (fs.existsSync(stagedModules)) fs.renameSync(stagedModules, path.join(app, home, "node_modules"));
  }
  const linked = [];
  if (!platform.startsWith("win-")) {
    for (const { path: link, target } of links) {
      fs.mkdirSync(path.dirname(path.join(app, link)), { recursive: true });
      fs.symlinkSync(target, path.join(app, link));
      linked.push(link);
    }
  }

  const marker = {
    format: 1,
    complete: true,
    commit,
    platform,
    backend,
    bunSha256: current.portable.bunSha256,
    ...(platform.startsWith("win-") ? { links } : {}),
  };
  fs.writeFileSync(path.join(app, PREBUILT_MARKER), `${JSON.stringify(marker, null, 2)}\n`);

  const outDir = path.join(outRoot, commit);
  fs.mkdirSync(outDir, { recursive: true });
  const listFile = path.join(work, "files.txt");
  fs.writeFileSync(
    listFile,
    `${[...treeFiles, ...outputs.sort(), ...prepared.sort(), ...packaged.sort(), ...linked.sort(), PREBUILT_MARKER].join("\n")}\n`,
  );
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
  // A Windows archive carries its workspace links only in the release marker; every launcher makes them as junctions
  // where it unpacks it (make_links, makeReleaseLinks), so the check does too before it looks.
  if (platform.startsWith("win-")) {
    for (const { path: link, target } of readJson(path.join(fresh, PREBUILT_MARKER)).links ?? []) {
      const full = path.join(fresh, ...link.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.symlinkSync(path.resolve(path.dirname(full), ...target.split("/")), full, "junction");
    }
  }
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
  log(`a fresh install boots from it: ${hostFiles} host files reach no package hydrate installs, the UI boot file holds in any folder`);

  // The finished app runs with no install, hydrate or build: everything its built files load is in it, and its
  // runtime starts from what it carries (the bundled start check runs the slot's own worker build, off-thread SQLite
  // included), in a throwaway data folder with no account and no network.
  const complete = completeAppBundleProblems(fresh, { bytecodeDir: BYTECODE_REL });
  if (complete.problems.length) {
    const listed = complete.problems
      .map(({ from, specifier, chain }) => `  ${from} loads ${specifier}${chain?.length ? ` (${chain.join(" -> ")})` : ""}`)
      .join("\n");
    abort(`The finished app loads what it doesn't carry:\n${listed}`);
  }
  const checkStarted = performance.now();
  const checkEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("STELLA_") && !key.startsWith("VITE_")));
  // The runtime spawns its worker with `bun` from PATH, as an installed Stella does with the launcher's Bun on PATH:
  // put this Bun (the pinned one running the build) first, since a CI runner has none on PATH.
  const pathKey = Object.keys(checkEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  checkEnv[pathKey] = [path.dirname(process.execPath), checkEnv[pathKey]].filter(Boolean).join(path.delimiter);
  const checked = spawnSync(process.execPath, [path.join(fresh, "packages", "runtime", "headless", "start-check.ts"), "--no-aot", "--timeout", "180"], {
    cwd: fresh,
    encoding: "utf8",
    env: { ...checkEnv, STELLA_PREBUILT_RELEASE: "1", TMPDIR: work },
    maxBuffer: 64 * 1024 * 1024,
  });
  const verdict = (() => {
    try {
      return JSON.parse(checked.stdout.trim().split("\n").at(-1) ?? "");
    } catch {
      return null;
    }
  })();
  if (checked.status !== 0 || verdict?.ok !== true) {
    abort(`The finished app's runtime did not start (${verdict?.step ?? `exit ${checked.status ?? checked.signal}`}):\n${verdict?.detail ?? `${checked.stdout}\n${checked.stderr}`.slice(-4000)}`);
  }
  log(`the finished app is self-contained: ${complete.files} built and loaded files resolve inside it, its runtime started in ${seconds(checkStarted)}s`);

  const bytes = fs.statSync(archive).size;
  const count = treeFiles.length + outputs.length + prepared.length + packaged.length + linked.length + 1;
  const manifestFile = path.join(outDir, "app-bundle.json");
  const manifest = fs.existsSync(manifestFile) ? readJson(manifestFile) : { format: 1, commit, platforms: {} };
  // format 1 keeps every launcher that knows app bundles taking it; complete says it needs no hydrate.
  manifest.complete = true;
  manifest.platforms[platform] = {
    file,
    complete: true,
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
