#!/usr/bin/env bun
/**
 * Build the runtime worker as one in-place AOT executable (see
 * packages/runtime/kernel/shared/runtime-aot.ts for the design).
 *
 *   bun packages/runtime/scripts/build-worker-aot.mjs [--force] [--check]
 *
 * Run by build-worker-bytecode.mjs, which builds the bytecode bundle instead
 * when this cannot build (no AOT compiler for this computer, or it failed).
 * Never touches the executable a running worker was started from: a new
 * build is published by moving `current.json`.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { computeRuntimeSourceStamp } from "../kernel/shared/runtime-bytecode.ts";
import {
  bunSupportsInPlaceAot,
  checkRuntimeAot,
  launcherPlatformKey,
  markRuntimeAotFailed,
  pinnedAotCompilerPath,
  readRuntimeAotBuild,
  readRuntimeAotPin,
  RUNTIME_AOT_FORMAT,
  runtimeAotDir,
  runtimeAotDisabled,
  runtimeAotExeName,
  runtimeAotFailedMarkerPath,
} from "../kernel/shared/runtime-aot.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const outDir = runtimeAotDir(repoRoot);
const lockPath = path.join(outDir, ".build.lock");
const LOCK_STALE_MS = 15 * 60_000;
const COMPILE_TIMEOUT_MS = 12 * 60_000;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;

// Native addons, runtime-resolved modules, and cold view-compilation/schema
// tools stay outside the AOT executable so every user's build doesn't compile
// TypeScript (~9.1 MB), Lucide icons, Sucrase, or Ajv into machine code.
// With `--compile-in-place --aot-allow-code-from-disk`, they load on demand
// from disk when a view is saved or a schema is validated.
const EXTERNALS = [
  "electron",
  "undici",
  "esbuild",
  "@silvia-odwyer/photon-node",
  "mac-screen-capture-permissions",
  "uiohook-napi",
  "typescript",
  "@stella/views/typecheck",
  "@stella/views/icons",
  "@stella/views/compile",
  "sucrase",
  "ajv",
];

const writeAtomic = (file, contents) => {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, contents);
  renameSync(temp, file);
};

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

const takeLock = () => {
  mkdirSync(outDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let holder = null;
      try {
        holder = JSON.parse(readFileSync(lockPath, "utf8"));
      } catch {
        // Half-written or unreadable: judge it by age.
      }
      const age = Date.now() - (holder?.at ?? statSync(lockPath).mtimeMs);
      if (holder?.pid && pidAlive(holder.pid) && age < LOCK_STALE_MS) return false;
      rmSync(lockPath, { force: true });
    }
  }
  return false;
};

const releaseLock = () => {
  try {
    const holder = JSON.parse(readFileSync(lockPath, "utf8"));
    if (holder?.pid === process.pid) unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
};

// --- The compiler ------------------------------------------------------------

/** The one member of a zip archive (Bun's release zips: stored or deflated, no zip64), or null. */
const zipMember = (zip, wanted) => {
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end === -1) return null;
  const count = zip.readUInt16LE(end + 10);
  let entry = zip.readUInt32LE(end + 16);
  for (let index = 0; index < count && zip.readUInt32LE(entry) === 0x02014b50; index++) {
    const method = zip.readUInt16LE(entry + 10);
    const compressed = zip.readUInt32LE(entry + 20);
    const nameLength = zip.readUInt16LE(entry + 28);
    const next = entry + 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32);
    if (zip.toString("utf8", entry + 46, entry + 46 + nameLength) === wanted) {
      const local = zip.readUInt32LE(entry + 42);
      if (zip.readUInt32LE(local) !== 0x04034b50) return null;
      const body = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(body, body + compressed);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      return null;
    }
    entry = next;
  }
  return null;
};

/** Downloads the pinned AOT compiler for this computer into the launcher's runtimes. */
const installPinnedCompiler = async (pin, bunBinaryPath, log) => {
  const asset = pin.assets[launcherPlatformKey()];
  if (!asset) return null;
  const target = pinnedAotCompilerPath(pin.version, bunBinaryPath);
  const okMarker = path.join(path.dirname(target), ".ok");
  if (existsSync(target) && existsSync(okMarker)) return target;
  log(`downloading the AOT compiler ${pin.version} for ${launcherPlatformKey()}`);
  const response = await fetch(asset.url);
  if (!response.ok) throw new Error(`AOT compiler download failed: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (typeof asset.sha256 !== "string" || !asset.sha256) throw new Error("AOT compiler pin has no sha256");
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== asset.sha256) throw new Error("AOT compiler download does not match its pinned sha256");
  const binary = zipMember(archive, asset.member);
  if (!binary) throw new Error(`AOT compiler archive has no ${asset.member}`);
  mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, binary);
  chmodSync(temp, 0o755);
  rmSync(target, { force: true });
  renameSync(temp, target);
  writeFileSync(okMarker, `${pin.version}\n`);
  return target;
};

/**
 * The Bun to compile with: STELLA_RUNTIME_AOT_BUN, else the runtime's own Bun
 * when it has the in-place AOT flags, else the pinned compiler (downloaded the
 * first time). Null when none can build here.
 */
export const resolveAotCompiler = async ({ bunBinaryPath, log = () => {} } = {}) => {
  const explicit = process.env.STELLA_RUNTIME_AOT_BUN?.trim();
  if (explicit) return bunSupportsInPlaceAot(explicit) ? explicit : null;
  const runtimeBun = bunBinaryPath?.trim() || process.env.STELLA_BUN_PATH?.trim() || process.execPath;
  if (bunSupportsInPlaceAot(runtimeBun)) return runtimeBun;
  const pin = readRuntimeAotPin(repoRoot);
  if (!pin) return null;
  const installed = await installPinnedCompiler(pin, runtimeBun, log);
  return installed && bunSupportsInPlaceAot(installed) ? installed : null;
};

// --- The build ---------------------------------------------------------------

/**
 * Every source module of the worker, as absolute paths with the entry first:
 * each becomes an entry point, so each keeps its own path in the executable
 * and code loaded from disk links to it instead of loading a second copy.
 */
const listWorkerModules = async () => {
  const entry = path.join(repoRoot, "packages", "runtime", "worker", "entry.ts");
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    metafile: true,
    external: EXTERNALS,
    throw: false,
  });
  if (!result.success || !result.metafile) {
    throw new Error(
      `listing the worker's modules failed:\n${result.logs.map((entryLog) => entryLog.message ?? String(entryLog)).join("\n")}`,
    );
  }
  const modules = new Set([entry]);
  for (const input of Object.keys(result.metafile.inputs)) {
    if (!SOURCE_FILE.test(input) || input.includes("\0")) continue;
    for (const candidate of [path.resolve(input), path.resolve(repoRoot, input)]) {
      if (existsSync(candidate)) {
        modules.add(candidate);
        break;
      }
    }
  }
  return [...modules];
};

const compile = (compiler, modules, outfile, log) =>
  new Promise((resolve, reject) => {
    // The modules go in through a bunfig.toml in a folder of its own: as
    // arguments they overflow Windows' command line, and `--config` drops them.
    const configDir = mkdtempSync(path.join(os.tmpdir(), "stella-aot-"));
    const toml = `[bundle]\nentryPoints = [\n${modules.map((file) => `  ${JSON.stringify(file)},`).join("\n")}\n]\n`;
    writeFileSync(path.join(configDir, "bunfig.toml"), toml);
    const args = [
      "build",
      "--compile",
      "--aot",
      "--compile-in-place",
      "--aot-allow-code-from-disk",
      ...EXTERNALS.flatMap((name) => ["--external", name]),
      "--outfile",
      outfile,
    ];
    const child = spawn(compiler, args, {
      cwd: configDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, BUN_BE_BUN: "1", NO_COLOR: "1" },
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill(), COMPILE_TIMEOUT_MS);
    const done = (error, value) => {
      clearTimeout(timer);
      rmSync(configDir, { recursive: true, force: true });
      if (error) reject(error);
      else resolve(value);
    };
    child.once("error", (error) => done(error));
    child.once("exit", (code, signal) => {
      const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
      if (code !== 0) {
        done(new Error(`AOT compile exited ${code ?? signal}:\n${plain.slice(-4000)}`));
        return;
      }
      const bundled = Number.parseInt(/bundle\s+([\d,]+)\s+modules?/.exec(plain)?.[1]?.replace(/,/g, "") ?? "0", 10);
      // A compiler that took none of the entry points builds an empty
      // executable that exits at once: refuse it here, not at spawn.
      if (!(bundled >= modules.length)) {
        done(new Error(`AOT compile bundled ${bundled} modules of ${modules.length} listed:\n${plain.slice(-2000)}`));
        return;
      }
      log(
        plain
          .split("\n")
          .filter((line) => /^\s*\[[\d.]+m?s\]\s+(?:bundle|check|compile)\b/.test(line))
          .map((line) => line.trim().replace(/\s+/g, " "))
          .join(" | "),
      );
      done(null, { bundled });
    });
  });

/** Remove executables other than the current one (Windows keeps running ones open). */
const prune = (currentFile) => {
  let names = [];
  try {
    names = readdirSync(outDir);
  } catch {
    return;
  }
  for (const name of names) {
    const old =
      (/^worker-[0-9a-f]{16}(?:\.exe)?$/.test(name) && name !== currentFile) ||
      (name.startsWith(".build-") && !name.endsWith(`-${process.pid}`)) ||
      (name.startsWith("failed-") && !currentFile.includes(name.slice("failed-".length)));
    if (!old) continue;
    try {
      rmSync(path.join(outDir, name), { recursive: true, force: true });
    } catch {
      // In use: the next build tries again.
    }
  }
};

/** Runs an executable as plain Bun (`BUN_BE_BUN=1`) and reports whether it exited 0. */
const runOnce = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(file, args, { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: "ignore", windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, detail: error.message, ms: Date.now() - startedAt });
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, detail: signal ?? `exit ${code}`, ms: Date.now() - startedAt });
    });
  });

/**
 * Builds the AOT worker when it is stale. Returns `{ built }`, or
 * `{ built: false, reason }`; `reason: "unsupported"` means this computer has
 * no AOT compiler, and the caller builds the bytecode bundle instead.
 */
export const buildRuntimeWorkerAot = async ({ force = false, log = () => {}, bunBinaryPath } = {}) => {
  const startedAt = Date.now();
  if (runtimeAotDisabled()) return { built: false, reason: "disabled" };
  const stamp = computeRuntimeSourceStamp(repoRoot);
  const verdict = checkRuntimeAot(repoRoot, stamp);
  if (!force && verdict.usable) return { built: false, reason: "fresh" };
  if (!force && existsSync(runtimeAotFailedMarkerPath(repoRoot, stamp))) {
    return { built: false, reason: "failed" };
  }
  let compiler;
  try {
    compiler = await resolveAotCompiler({ bunBinaryPath, log });
  } catch (error) {
    log(`no AOT compiler: ${error instanceof Error ? error.message : String(error)}`);
    return { built: false, reason: "unsupported" };
  }
  if (!compiler) return { built: false, reason: "unsupported" };
  if (!takeLock()) return { built: false, reason: "busy" };
  const stagingDir = path.join(outDir, `.build-${process.pid}`);
  try {
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });
    const modules = await listWorkerModules();
    const file = runtimeAotExeName(stamp);
    const staged = path.join(stagingDir, file);
    let bundled;
    try {
      ({ bundled } = await compile(compiler, modules, staged, log));
    } catch (error) {
      markRuntimeAotFailed(repoRoot, stamp, "build failed");
      throw error;
    }
    // Sources that moved while building make this build a mix: drop it.
    if (computeRuntimeSourceStamp(repoRoot) !== stamp) {
      return { built: false, reason: "source-changed-during-build" };
    }
    const target = path.join(outDir, file);
    try {
      renameSync(staged, target);
    } catch (error) {
      // The same build already in place (and running, on Windows) stays.
      if (!existsSync(target)) throw error;
    }
    // Run the new executable once before publishing it. That proves it starts
    // here, and it pays the first-launch malware scan (about 1 s for a fresh
    // ad-hoc-signed file on macOS, also scanned by Defender on Windows) in
    // this background build instead of at the next worker start; the verdict
    // is cached for the file.
    const warmup = await runOnce(target, ["--version"], 120_000);
    if (!warmup.ok) {
      markRuntimeAotFailed(repoRoot, stamp, `executable did not start (${warmup.detail})`);
      return { built: false, reason: "failed" };
    }
    log(`first launch ${warmup.ms}ms`);
    const compilerVersion = await new Promise((resolve) => {
      const child = spawn(compiler, ["--revision"], { env: { ...process.env, BUN_BE_BUN: "1" }, windowsHide: true });
      let out = "";
      child.stdout?.on("data", (chunk) => (out += chunk));
      child.once("exit", () => resolve(out.trim() || "unknown"));
      child.once("error", () => resolve("unknown"));
    });
    writeAtomic(
      path.join(outDir, "current.json"),
      `${JSON.stringify(
        {
          format: RUNTIME_AOT_FORMAT,
          stamp,
          file,
          platform: process.platform,
          arch: process.arch,
          appRoot: realpathSync.native(repoRoot),
          compilerVersion,
          compilerPath: compiler,
          modules: bundled,
          builtAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
    prune(file);
    const ms = Date.now() - startedAt;
    log(`built ${file} (${(statSync(target).size / 1e6).toFixed(1)} MB, ${bundled} modules) in ${ms}ms`);
    return { built: true, file, ms };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
    releaseLock();
  }
};

if (import.meta.main) {
  if (process.argv.includes("--check")) {
    const verdict = checkRuntimeAot(repoRoot);
    console.log(
      verdict.usable
        ? `[runtime-aot] fresh (${readRuntimeAotBuild(repoRoot)?.file})`
        : `[runtime-aot] not usable: ${verdict.reason}`,
    );
    process.exit(verdict.usable ? 0 : 1);
  }
  try {
    const result = await buildRuntimeWorkerAot({
      force: process.argv.includes("--force"),
      log: (message) => console.log(`[runtime-aot] ${message}`),
    });
    if (!result.built) console.log(`[runtime-aot] not built: ${result.reason}`);
  } catch (error) {
    console.error("[runtime-aot] build failed:", error);
    process.exit(1);
  }
}
