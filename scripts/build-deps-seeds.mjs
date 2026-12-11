#!/usr/bin/env bun
// Builds the dependency seeds an installed Stella's first `bun install` starts
// from (packages/desktop/scripts/install-deps.mjs).
//
//   bun scripts/build-deps-seeds.mjs --tree <app-source tree> --out <dir>
//       [--base-url <url>] [--platforms linux-x64,win-x64,...] [--shards 4]
//       [--write-manifest] [--upload]
//
// For each platform it installs the tree's lockfile with `--os/--cpu` (and
// `--libc glibc` for Linux) and `--ignore-scripts` into an empty bun cache,
// then packs that cache's package folders into a few zstd tar shards (fetched
// in parallel at install): `shards` hold the Rune install set (every
// workspace but the root package, packages/desktop/scripts/lib/install-set.mjs)
// and `electronShards` what installing the root package for Electron adds. It
// writes <out>/<lock>/<platform>-<n>.tar.zst and <out>/<lock>/deps-seed.json;
// --write-manifest also puts deps-seed.json in the tree, and --upload puts
// the shards and manifest in R2 (bucket stella-files, deps-seed/<lock>/),
// skipping a lock whose manifest is already there.
//
// The seed must be built by the bun version the launcher installs with
// (packages/desktop/launcher.json); install-deps ignores any other.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { RUNE_INSTALL_FILTER } from "../packages/desktop/scripts/lib/install-set.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const BUCKET = "stella-files";
const RELEASES_URL =
  process.env.STELLA_RELEASES_URL ||
  "https://dl.stella.sh";
export const ALL_PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "win-x64",
  "win-arm64",
];

// 2: `shards` are the Rune set and `electronShards` the Electron extras.
const SEED_VERSION = 2;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const log = (message) => console.log(`[deps-seed] ${message}`);

const bunTarget = (key) => {
  const [system, cpu] = key.split("-");
  return {
    os: { darwin: "darwin", linux: "linux", win: "win32" }[system],
    cpu,
    // Linux installs are for glibc; a musl machine fetches its own builds.
    libc: system === "linux" ? "glibc" : null,
  };
};

// The tree minus anything bun install would not read: manifests, the lock,
// patches and the local packages the root manifest points at (`file:`).
const copyManifests = (tree, dest) => {
  const copy = (relative) => {
    const from = path.join(tree, relative);
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(path.dirname(path.join(dest, relative)), { recursive: true });
    fs.cpSync(from, path.join(dest, relative), { recursive: true });
  };
  for (const name of ["package.json", "bun.lock", "bunfig.toml", "patches"])
    copy(name);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(tree, "package.json"), "utf8"),
  );
  for (const spec of Object.values(manifest.overrides ?? {})) {
    if (typeof spec === "string" && spec.startsWith("file:"))
      copy(spec.slice("file:".length));
  }
  for (const pattern of manifest.workspaces ?? []) {
    const dirs = pattern.endsWith("/*")
      ? fs
          .readdirSync(path.join(tree, pattern.slice(0, -2)), {
            withFileTypes: true,
          })
          .filter((entry) => entry.isDirectory())
          .map((entry) => `${pattern.slice(0, -2)}/${entry.name}`)
      : [pattern];
    for (const dir of dirs) copy(`${dir}/package.json`);
  }
};

const INCOMPRESSIBLE_EXT =
  /\.(?:wasm|node|so|dylib|dll|exe|png|jpe?g|webp|gif|woff2|gz|zst|zip|br|xz)$/i;

// Estimates compressed contribution so parallel shards land at balanced wire
// sizes (e.g. an 11 MB native binary weighs far more on the wire than 54 MB of
// repetitive JS/TS/sourcemap text).
const folderWeight = (dir) => {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += folderWeight(full);
    else if (entry.isFile()) {
      const size = fs.statSync(full).size;
      const dense =
        INCOMPRESSIBLE_EXT.test(entry.name) ||
        (!path.extname(entry.name) && size > 65_536);
      total += size * (dense ? 0.55 : 0.12);
    }
  }
  return total;
};

// Maps `project/node_modules/.bun` entries to the `<pkg>@<version>` prefix of
// bun's cache folders, so platforms can share one npm download cache without
// ever packing another platform's native packages.
const installedPackageKeys = (project) => {
  const keys = new Set();
  const bunStore = path.join(project, "node_modules", ".bun");
  if (!fs.existsSync(bunStore)) return keys;
  for (const entry of fs.readdirSync(bunStore, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith("."))
      continue;
    const at = entry.name.indexOf("@", entry.name.startsWith("@") ? 1 : 0);
    if (at <= 0) continue;
    const rawName = entry.name.slice(0, at);
    const pkgName = rawName.startsWith("@") ? rawName.replace("+", "/") : rawName;
    const ver = entry.name.slice(at + 1).replace(/\+[0-9a-f]{16}$/, "");
    keys.add(`${pkgName}@${ver}`);
  }
  return keys;
};

// bun's cache keeps each package version as <name>@<version>@@@1[...] (under
// @scope/ for scoped names); the other entries are links bun recreates.
const cachedPackages = (cacheDir, allowedKeys = null, weightCache = null) => {
  const found = [];
  for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.includes("@@@")) found.push(entry.name);
    else if (entry.name.startsWith("@")) {
      for (const inner of fs.readdirSync(path.join(cacheDir, entry.name), {
        withFileTypes: true,
      })) {
        if (inner.isDirectory() && inner.name.includes("@@@"))
          found.push(`${entry.name}/${inner.name}`);
      }
    }
  }
  const filtered = allowedKeys
    ? found.filter((name) => allowedKeys.has(name.split("@@@")[0]))
    : found;
  return filtered.map((name) => {
    let bytes = weightCache?.get(name);
    if (bytes === undefined) {
      bytes = folderWeight(path.join(cacheDir, name));
      weightCache?.set(name, bytes);
    }
    return { name, bytes };
  });
};

const splitShards = (packages, count) => {
  const shards = Array.from({ length: count }, () => ({ names: [], bytes: 0 }));
  for (const pkg of [...packages].sort((a, b) => b.bytes - a.bytes)) {
    const smallest = shards.reduce((best, shard) =>
      shard.bytes < best.bytes ? shard : best,
    );
    smallest.names.push(pkg.name);
    smallest.bytes += pkg.bytes;
  }
  return shards.filter((shard) => shard.names.length > 0);
};

const hasZstd =
  spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0;
let tmpSeq = 0;

// --long=25 uses a 32 MiB match window (well within libzstd's default 128 MiB
// decoder limit ZSTD_WINDOWLOG_LIMIT_DEFAULT=27, so Bun.zstdDecompress and
// Windows/macOS/Linux tar decode it with zero extra flags) to capture cross-
// file repetition across large packages (effect, pdfjs-dist, zod).
const packShard = async (cacheDir, names, outDir, shardPrefix, work, threads, signal) => {
  if (signal?.aborted) throw new Error(`packing ${shardPrefix} aborted`);
  const seq = ++tmpSeq;
  const list = path.join(work, `${shardPrefix}.${process.pid}.${seq}.list`);
  const tmpFile = path.join(outDir, `.${shardPrefix}.${process.pid}.${seq}.tar.zst.tmp`);
  fs.writeFileSync(list, `${names.join("\n")}\n`);
  const tarArgs = ["-cf", "-", "-C", cacheDir, "-T", list];
  if (process.platform === "darwin") tarArgs.unshift("--no-mac-metadata");
  const env = { ...process.env, COPYFILE_DISABLE: "1" };
  let committed = false;
  try {
    if (hasZstd) {
      const tar = spawn("tar", tarArgs, {
        env,
        stdio: ["ignore", "pipe", "inherit"],
        cwd: work,
      });
      const zstd = spawn(
        "zstd",
        ["-q", "-f", "-19", "--long=25", `-T${threads}`, "-o", tmpFile],
        {
          env,
          stdio: ["pipe", "ignore", "inherit"],
          cwd: work,
        },
      );
      const killBoth = () => {
        try {
          tar.kill();
        } catch {}
        try {
          zstd.kill();
        } catch {}
      };
      const waitChild = (child, onFail) =>
        new Promise((resolve) => {
          let settled = false;
          const finish = (outcome) => {
            if (settled) return;
            settled = true;
            if (outcome.error || outcome.code !== 0) onFail(outcome);
            resolve(outcome);
          };
          child.once("error", (error) => finish({ code: null, signal: null, error }));
          child.once("close", (code, sig) => finish({ code, signal: sig, error: null }));
        });
      const onAbort = () => {
        killBoth();
        tar.stdout?.destroy(new Error(`packing ${shardPrefix} aborted`));
        zstd.stdin?.destroy();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const tarDone = waitChild(tar, () => {
        try {
          zstd.kill();
        } catch {}
        zstd.stdin?.destroy();
      });
      const zstdDone = waitChild(zstd, () => {
        try {
          tar.kill();
        } catch {}
        tar.stdout?.destroy();
      });
      try {
        const pipeErr = await pipeline(tar.stdout, zstd.stdin).then(
          () => null,
          (error) => {
            killBoth();
            return error;
          },
        );
        const [tarExit, zstdExit] = await Promise.all([tarDone, zstdDone]);
        if (signal?.aborted) throw new Error(`packing ${shardPrefix} aborted`);
        if (tarExit.error) throw new Error(`tar for ${shardPrefix} failed: ${tarExit.error.message}`);
        if (zstdExit.error) throw new Error(`zstd for ${shardPrefix} failed: ${zstdExit.error.message}`);
        if (tarExit.code !== 0 || zstdExit.code !== 0 || !fs.existsSync(tmpFile)) {
          throw new Error(
            `packing ${shardPrefix} failed (tar=${tarExit.code ?? tarExit.signal}, zstd=${zstdExit.code ?? zstdExit.signal})`,
          );
        }
        if (pipeErr) {
          throw new Error(
            `packing ${shardPrefix} pipe failed: ${pipeErr instanceof Error ? pipeErr.message : String(pipeErr)}`,
          );
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    } else {
      const tar = spawnSync("tar", tarArgs, { env, maxBuffer: 4 << 30 });
      if (tar.status !== 0)
        throw new Error(`tar for ${shardPrefix} failed: ${tar.stderr}`);
      fs.writeFileSync(tmpFile, await Bun.zstdCompress(tar.stdout, { level: 15 }));
    }
    const bytes = fs.readFileSync(tmpFile);
    const hash = sha256(bytes);
    // Content-hashed immutable filename: rebuilding with a different platform
    // set or Bun pin never overwrites blobs referenced by earlier manifests.
    const url = `${shardPrefix}-${hash.slice(0, 16)}.tar.zst`;
    fs.renameSync(tmpFile, path.join(outDir, url));
    committed = true;
    return { url, sha256: hash, bytes: bytes.length };
  } finally {
    fs.rmSync(list, { force: true });
    if (!committed) fs.rmSync(tmpFile, { force: true });
  }
};

const hasRootInstallDeps = (tree) => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(tree, "package.json"), "utf8"),
  );
  return (
    Object.keys(manifest.dependencies ?? {}).length > 0 ||
    Object.keys(manifest.optionalDependencies ?? {}).length > 0
  );
};

const resolvePlatform = ({
  tree,
  key,
  work,
  cacheDir,
  weightCache,
  checkElectron,
}) => {
  const project = path.join(work, `project-${key}`);
  fs.rmSync(project, { recursive: true, force: true });
  copyManifests(tree, project);
  const target = bunTarget(key);
  const install = (filter) => {
    const result = spawnSync(
      process.execPath,
      [
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--os",
        target.os,
        "--cpu",
        target.cpu,
        ...(target.libc ? ["--libc", target.libc] : []),
        ...filter,
      ],
      {
        cwd: project,
        env: {
          ...process.env,
          BUN_INSTALL_CACHE_DIR: cacheDir,
          STELLA_SKIP_DESKTOP_POSTINSTALL: "1",
        },
        encoding: "utf8",
      },
    );
    if (result.status !== 0)
      throw new Error(
        `bun install for ${key} failed:\n${result.stderr || result.stdout}`,
      );
  };
  // The Rune set first; only run the full root install when the root manifest
  // still carries extra (Electron) dependencies.
  install(RUNE_INSTALL_FILTER);
  const runeKeys = installedPackageKeys(project);
  const runePackages = cachedPackages(cacheDir, runeKeys, weightCache);
  let electronPackages = [];
  if (checkElectron) {
    install([]);
    const allKeys = installedPackageKeys(project);
    const runeNames = new Set(runePackages.map((pkg) => pkg.name));
    electronPackages = cachedPackages(cacheDir, allKeys, weightCache).filter(
      (pkg) => !runeNames.has(pkg.name),
    );
  }
  fs.rmSync(project, { recursive: true, force: true });
  return { runePackages, electronPackages };
};

const packGroups = async (cacheDir, packages, count, prefix, outDir, work, startIndex = 1, parentSignal = null) => {
  const split = splitShards(packages, count);
  if (split.length === 0) return [];
  const threads = Math.max(
    1,
    Math.floor((os.availableParallelism?.() ?? os.cpus().length) / split.length),
  );
  const controller = new AbortController();
  let firstError = null;
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  if (parentSignal?.aborted) controller.abort();
  try {
    const settled = await Promise.allSettled(
      split.map((shard, index) =>
        packShard(
          cacheDir,
          shard.names,
          outDir,
          `${prefix}-${startIndex + index}`,
          work,
          threads,
          controller.signal,
        ).catch((error) => {
          firstError ??= error;
          controller.abort();
          throw error;
        }),
      ),
    );
    if (firstError) throw firstError;
    return split.map((shard, index) => ({
      ...settled[index].value,
      packages: shard.names.length,
    }));
  } finally {
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
};

const published = async (url) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
};

const r2Put = (key, file, contentType, cacheControl) => {
  const put = spawnSync(
    "bunx",
    [
      "wrangler",
      "r2",
      "object",
      "put",
      `${BUCKET}/${key}`,
      "--file",
      file,
      "--remote",
      "--content-type",
      contentType,
      "--cache-control",
      cacheControl,
    ],
    { cwd: repoRoot, stdio: ["ignore", "ignore", "inherit"] },
  );
  if (put.status !== 0)
    throw new Error(`wrangler r2 object put ${key} exited ${put.status}`);
};

// Returns the manifest to put in the tree as packages/desktop/deps-seed.json.
export const buildDepsSeeds = async ({
  tree,
  out,
  baseUrl,
  platforms = ALL_PLATFORMS,
  shardCount = 4,
  upload = false,
  writeManifest = false,
}) => {
  const lock = sha256(fs.readFileSync(path.join(tree, "bun.lock")));
  const wantedBun = JSON.parse(
    fs.readFileSync(path.join(tree, "packages/desktop/launcher.json"), "utf8"),
  ).bun?.version;
  if (wantedBun && wantedBun !== Bun.version) {
    throw new Error(
      `the launcher installs with bun ${wantedBun}; build the seed with that bun, not ${Bun.version}`,
    );
  }
  const base = (baseUrl || `${RELEASES_URL}/deps-seed/${lock}`).replace(
    /\/+$/,
    "",
  );

  const checkElectron = hasRootInstallDeps(tree);
  let manifest = upload ? await published(`${base}/deps-seed.json`) : null;
  const coversAllPlatforms =
    manifest?.version === SEED_VERSION &&
    manifest.lock === lock &&
    manifest.bun === Bun.version &&
    platforms.every((key) => {
      const entry = manifest.platforms?.[key];
      const hasRune = Array.isArray(entry?.shards) && entry.shards.length > 0;
      const hasElectron =
        !checkElectron ||
        (Array.isArray(entry?.electronShards) && entry.electronShards.length > 0);
      return hasRune && hasElectron;
    });
  if (coversAllPlatforms) {
    log(`seed for ${lock.slice(0, 12)} is already published`);
    // Shard urls are relative: the tree reads them from this publish's host,
    // not the one the stored manifest was first written for.
    manifest = { ...manifest, baseUrl: base };
  } else {
    const outDir = path.join(out, lock);
    fs.mkdirSync(outDir, { recursive: true });
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-deps-seed-"));
    try {
      manifest = {
        version: SEED_VERSION,
        lock,
        bun: Bun.version,
        baseUrl: base,
        platforms: {},
      };
      const startedAll = performance.now();
      const cacheDir = path.join(work, "shared-cache");
      fs.mkdirSync(cacheDir, { recursive: true });
      const weightCache = new Map();
      const resolved = new Map();
      for (const key of platforms) {
        resolved.set(
          key,
          resolvePlatform({
            tree,
            key,
            work,
            cacheDir,
            weightCache,
            checkElectron,
          }),
        );
      }

      // When building multiple platforms, pack packages shared by every
      // platform once into `common-<n>-<sha16>.tar.zst` instead of
      // recompressing and uploading identical JS packages 6 times (and every
      // platform hits the same CDN-cached common shards).
      let commonNames = new Set();
      let commonShards = [];
      if (platforms.length > 1 && shardCount >= 2) {
        const sets = platforms.map(
          (key) => new Set(resolved.get(key).runePackages.map((pkg) => pkg.name)),
        );
        commonNames = new Set(
          [...sets[0]].filter((name) => sets.every((set) => set.has(name))),
        );
        if (commonNames.size > 0) {
          const anySpecific = platforms.some((key) =>
            resolved.get(key).runePackages.some((pkg) => !commonNames.has(pkg.name)),
          );
          const commonCount = anySpecific ? Math.max(1, shardCount - 1) : shardCount;
          const commonPackages = resolved
            .get(platforms[0])
            .runePackages.filter((pkg) => commonNames.has(pkg.name));
          commonShards = await packGroups(
            cacheDir,
            commonPackages,
            commonCount,
            "common",
            outDir,
            work,
          );
          const commonMb = (
            commonShards.reduce((sum, shard) => sum + shard.bytes, 0) / 1e6
          ).toFixed(1);
          log(
            `common: ${commonPackages.length} shared packages in ${commonShards.length} shards, ${commonMb} MB`,
          );
        }
      }

      const mb = (list) =>
        (list.reduce((sum, shard) => sum + shard.bytes, 0) / 1e6).toFixed(1);
      const electronCount = Math.max(1, Math.ceil(shardCount / 2));
      const ownSlot = commonShards.length + 1;
      const ownCount = commonShards.length > 0 ? Math.max(1, shardCount - commonShards.length) : shardCount;
      const platformController = new AbortController();
      let firstPlatformError = null;
      const settledEntries = await Promise.allSettled(
        platforms.map(async (key) => {
          try {
            const { runePackages, electronPackages } = resolved.get(key);
            const ownPackages = commonShards.length > 0
              ? runePackages.filter((pkg) => !commonNames.has(pkg.name))
              : runePackages;
            const ownShards = await packGroups(
              cacheDir,
              ownPackages,
              ownCount,
              key,
              outDir,
              work,
              commonShards.length > 0 ? ownSlot : 1,
              platformController.signal,
            );
            const shards = [...commonShards, ...ownShards];
            const electronShards = await packGroups(
              cacheDir,
              electronPackages,
              electronCount,
              `${key}-electron`,
              outDir,
              work,
              1,
              platformController.signal,
            );
            log(
              `${key}: Rune ${runePackages.length} packages (${ownPackages.length} platform-specific) in ${shards.length} shards, ${mb(shards)} MB; Electron adds ${electronPackages.length} in ${electronShards.length}, ${mb(electronShards)} MB`,
            );
            return [key, { shards, electronShards }];
          } catch (error) {
            firstPlatformError ??= error;
            platformController.abort();
            throw error;
          }
        }),
      );
      if (firstPlatformError) throw firstPlatformError;
      for (const entry of settledEntries) {
        const [key, value] = entry.value;
        manifest.platforms[key] = value;
      }
      log(
        `built ${platforms.length} platform(s) in ${((performance.now() - startedAll) / 1000).toFixed(1)}s`,
      );
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    const manifestFile = path.join(outDir, "deps-seed.json");
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    if (upload) {
      const uploaded = new Set();
      for (const [key, platform] of Object.entries(manifest.platforms)) {
        for (const shard of [
          ...platform.shards,
          ...(platform.electronShards ?? []),
        ]) {
          if (uploaded.has(shard.url)) continue;
          uploaded.add(shard.url);
          r2Put(
            `deps-seed/${lock}/${shard.url}`,
            path.join(outDir, shard.url),
            "application/zstd",
            "public, max-age=31536000, immutable",
          );
        }
        log(`uploaded ${key}`);
      }
      // The manifest last: its presence means every shard is there.
      r2Put(
        `deps-seed/${lock}/deps-seed.json`,
        manifestFile,
        "application/json",
        "public, max-age=300",
      );
    }
  }
  if (writeManifest) {
    fs.writeFileSync(
      path.join(tree, "packages/desktop/deps-seed.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }
  return manifest;
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  const tree = option("tree", "");
  if (!tree) {
    console.error(
      "usage: bun scripts/build-deps-seeds.mjs --tree <app-source tree> --out <dir> [--base-url <url>] [--platforms a,b] [--shards n] [--write-manifest] [--upload]",
    );
    process.exit(2);
  }
  await buildDepsSeeds({
    tree: path.resolve(tree),
    out: path.resolve(
      option("out", path.join(os.tmpdir(), "stella-deps-seed")),
    ),
    baseUrl: option("base-url", ""),
    platforms: option("platforms", ALL_PLATFORMS.join(","))
      .split(",")
      .filter(Boolean),
    shardCount: Number(option("shards", "4")),
    upload: args.includes("--upload"),
    writeManifest: args.includes("--write-manifest"),
  });
}
