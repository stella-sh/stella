#!/usr/bin/env bun
/**
 * Proves this tree's runtime starts before a version is trusted with it: the worker's precompiled build compiles,
 * the runtime host brings its worker up, every extension loads, and a chat's agent harness opens with all of them
 * installed. A source build that only bundles accepts things the runtime refuses at start (a prompt section
 * registered twice) and the precompiler can refuse code the bundler accepts, so the
 * check runs the real thing in a throwaway data folder, with no account and no network.
 *
 * An update merged onto a person's own changes also has its interface loaded and drawn
 * (packages/desktop-rune/host/services/interface-check.ts); only an interface those two break together fails it.
 *
 * The update check runs it on a scratch copy of a version before applying it (update-gate.ts), and the app runs it on
 * its own checkout after a move nothing checked. The last stdout line is the verdict:
 *   {"kind":"start-check","ok":true,"ms":…,"aot":"ok"|"<why it was skipped>","interface":"drawn"|"<why it was let through>"}
 *   {"kind":"start-check","ok":false,"step":"aot"|"worker"|"extensions"|"harness"|"interface"|"timeout","detail":"…"}
 * Exit code 0 when it started, 1 when it didn't, 2 when the check itself couldn't run.
 *
 * A finished release's slot (scripts/build-app-bundle.mjs) has no node_modules for these sources: there this file hands
 * the check to its bundled copy in the worker build's chunks (packages/runtime/scripts/build-worker-bytecode.mjs), which
 * runs the slot's own worker build instead of the sources, the way the slot runs.
 *
 * Usage: bun packages/runtime/headless/start-check.ts [--work <dir>] [--timeout <seconds>] [--no-aot] [--interface-only]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPrebuiltReleaseDir, PREBUILT_RELEASE_ENV } from "../../node-shared/shared/prebuilt-release.ts";
import { RUNTIME_BYTECODE_DIR_PARTS } from "../kernel/shared/runtime-bytecode.ts";

const appDir = path.resolve(import.meta.dirname, "..", "..", "..");
/** This file runs as the bundled copy (the worker build's banner sets the chunk lookup up). */
const bundled = typeof (globalThis as { __stellaRuntimeChunk?: unknown }).__stellaRuntimeChunk === "function";
const prebuilt = isPrebuiltReleaseDir(appDir);
/** What runs this check again in its inner process: this file, or the bundle it is. */
const self = process.argv[1] ?? import.meta.filename;
const STORAGE_FAILURE = /[bun-sqlite] .*failed to open.*/;
const INNER = "--inner";
const EXTENSION_FAILURE = /\[stella:extensions\] Failed to load\b.*/;
const CONVERSATION = "local_runtime-start-check";
const OUTPUT_LIMIT = 3_000;

type Verdict =
  | { kind: "start-check"; ok: true; ms: number; aot: string; interface?: string }
  | { kind: "start-check"; ok: false; step: string; detail: string; ms: number };

const argValue = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Where the precompiler lives (the launcher's runtimes) is all the check keeps of the app's own settings: the rest
 * (its sockets, lent AI, data folder, bridge descriptors) belong to the running Stella, not to the version checked. */
const KEPT_ENV = new Set(["STELLA_LAUNCHER_ROOT", "STELLA_RUNTIME_AOT_BUN", "STELLA_BUN_PATH", PREBUILT_RELEASE_ENV]);
/** Where the checkout an update is merged in is, and the git to read it with: for the interface's check only. */
const appEnv = Object.fromEntries(
  ["STELLA_APP_DIR", "STELLA_LAUNCHER_DATA_DIR", "STELLA_LAUNCHER_ROOT", "STELLA_GIT_BIN"].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
);
// A jailed desktop cannot use the system /tmp. Give the check a private socket namespace
// inside the allowed directory, never the running app's own sockets (even for the same tree).
const ipcRoot = process.env.STELLA_RUNTIME_IPC_DIR?.trim();
const cleanEnv = (): void => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("STELLA_") && !KEPT_ENV.has(name)) delete process.env[name];
  }
};

/** Runs in its own process: the runtime host, its worker and one chat, the way the app starts them. */
const inner = async (dataDir: string) => {
  if (ipcRoot) process.env.STELLA_RUNTIME_IPC_DIR = ipcRoot;
  process.env.STELLA_APP_DIR = appDir;
  process.env.STELLA_DATA_DIR = dataDir;
  // The checked source itself, never a precompiled build left beside it from another version; a release slot has
  // only its own worker build, which it carries for exactly this source.
  if (!prebuilt) process.env.STELLA_RUNTIME_FROM_SOURCE = "1";
  const { resolveHeadlessHostPaths, createHeadlessHostHandlers } = await import("./host.js");
  const { StellaRuntimeHost } = await import("../host/index.js");
  const paths = resolveHeadlessHostPaths({ stellaAppDir: appDir, stellaDataDirPath: dataDir });
  const host = new StellaRuntimeHost({
    initializeParams: {
      clientName: "stella-start-check",
      clientVersion: "check",
      isDev: false,
      platform: process.platform,
      stellaAppDir: paths.stellaAppDir,
      stellaDataDirPath: paths.stellaDataDirPath,
      stellaWorkspacePath: paths.stellaWorkspacePath,
    },
    hostHandlers: createHeadlessHostHandlers(paths, { authToken: null }),
    workerMode: "child",
    disableLocalScheduler: true,
    ...(prebuilt ? {} : { workerEntryPath: path.join(appDir, "packages", "runtime", "worker", "entry.ts") }),
  });
  let step = "worker";
  try {
    await host.configure({ backendUrl: "http://127.0.0.1:9", authToken: null, hasConnectedAccount: false, cloudSyncEnabled: false });
    await host.start();
    await host.ensureWorkerStarted();
    await host.health();
    step = "harness";
    await host.piChat({ op: "follow", conversationId: CONVERSATION });
    process.stdout.write(`${JSON.stringify({ inner: "ok" })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ inner: "failed", step, detail: message(error) })}\n`);
    process.exitCode = 1;
  } finally {
    await host.stop({ killWorker: true }).catch(() => undefined);
  }
  process.exit(process.exitCode ?? 0);
};

const runInner = async (dataDir: string, timeoutMs: number, ipc?: string) => {
  const { forkDelayed } = await import("@stella/node-shared/shared/effect-timers.js");
  return await new Promise<{ ok: boolean; step: string; detail: string }>((resolve) => {
    const child = spawn(process.execPath, [self, INNER, dataDir], {
      cwd: appDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...(ipc ? { STELLA_RUNTIME_IPC_DIR: ipc } : {}), BUN_BE_BUN: "1", NO_COLOR: "1" },
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    const extensionFailures: string[] = [];
    const storageFailures: string[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-64_000);
      for (const line of text.split("\n")) {
        const failure = EXTENSION_FAILURE.exec(line);
        if (failure) extensionFailures.push(failure[0]);
        const storage = STORAGE_FAILURE.exec(line);
        if (storage) storageFailures.push(storage[0]);
      }
    });
    const stop = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };
    let timedOut = false;
    const stopTimer = forkDelayed(timeoutMs, () => {
      timedOut = true;
      stop();
    });
    child.once("exit", (code) => {
      stopTimer();
      const said = stdout
        .split("\n")
        .reverse()
        .map((line) => {
          try {
            return JSON.parse(line) as { inner?: string; step?: string; detail?: string };
          } catch {
            return null;
          }
        })
        .find((line) => line?.inner);
      const tail = stderr.trim().slice(-OUTPUT_LIMIT);
      if (timedOut) resolve({ ok: false, step: "timeout", detail: `The runtime didn't come up within ${timeoutMs / 1000} s.\n${tail}` });
      else if (said?.inner === "failed") resolve({ ok: false, step: said.step ?? "worker", detail: `${said.detail ?? ""}\n${tail}`.trim() });
      else if (extensionFailures.length > 0) resolve({ ok: false, step: "extensions", detail: extensionFailures.join("\n").slice(0, OUTPUT_LIMIT) });
      else if (storageFailures.length > 0) resolve({ ok: false, step: "storage", detail: storageFailures.join("\n").slice(0, OUTPUT_LIMIT) });
      else if (said?.inner !== "ok" || code !== 0) resolve({ ok: false, step: "worker", detail: `The check's runtime exited ${code} before it started.\n${tail}` });
      else resolve({ ok: true, step: "", detail: "" });
    });
  });
};

const checkAot = async (work: string): Promise<{ ok: true; note: string } | { ok: false; detail: string }> => {
  const { verifyRuntimeWorkerAot } = (await import("../scripts/build-worker-aot.mjs")) as {
    verifyRuntimeWorkerAot: (options: { checkDir: string }) => Promise<{ ok: boolean; skipped?: string; output?: string }>;
  };
  const result = await verifyRuntimeWorkerAot({ checkDir: path.join(work, "aot") });
  if (!result.ok) return { ok: false, detail: (result.output ?? "The precompiled build failed.").slice(-OUTPUT_LIMIT) };
  return { ok: true, note: result.skipped ?? "ok" };
};

const INTERFACE_CHECK = path.join(appDir, "packages", "desktop-rune", "host", "services", "interface-check.ts");
/** The update check stops this script after five minutes and refuses the version then: the interface's part ends before. */
const INTERFACE_UNTIL_MS = 4 * 60_000;
const STOP_AFTER_MS = 10_000;

/** Whether the interface starts. Everything but an interface the update and the person's changes break together passes. */
const checkInterface = async (work: string, startedAt: number): Promise<{ ok: true; note: string } | { ok: false; detail: string }> => {
  if (prebuilt || bundled || !existsSync(INTERFACE_CHECK)) return { ok: true, note: "not checked: a finished release" };
  const { forkDelayed } = await import("@stella/node-shared/shared/effect-timers.js");
  const until = startedAt + INTERFACE_UNTIL_MS;
  const { out, ended } = await new Promise<{ out: string; ended: string }>((resolve) => {
    let out = "";
    // Its stdin stays open while this script lives: the check stops what it started when that closes.
    const child = spawn(process.execPath, [INTERFACE_CHECK, "--work", path.join(work, "interface"), "--until", String(until)], {
      cwd: appDir,
      env: { ...process.env, ...appEnv, BUN_BE_BUN: "1", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const stopTimer = forkDelayed(Math.max(1_000, until + STOP_AFTER_MS - Date.now()), () => child.kill("SIGKILL"));
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      out = (out + chunk.toString()).slice(-64_000);
    });
    child.once("error", (error) => {
      stopTimer();
      resolve({ out, ended: error.message });
    });
    child.once("close", (code, signal) => {
      stopTimer();
      resolve({ out, ended: `ended with ${signal ?? code}` });
    });
  });
  for (const line of out.split("\n").reverse()) {
    try {
      const said = JSON.parse(line) as { kind?: string; ok?: boolean; note?: string; detail?: string };
      if (said?.kind !== "interface-check") continue;
      return said.ok === false ? { ok: false, detail: said.detail ?? said.note ?? "" } : { ok: true, note: said.note ?? "drawn" };
    } catch {
      // Not the verdict.
    }
  }
  return { ok: true, note: `not checked: ${ended}` };
};

const outer = async () => {
  const startedAt = Date.now();
  const given = argValue("--work");
  const work = given ? path.resolve(given) : mkdtempSync(path.join(os.tmpdir(), "stella-start-check-"));
  const timeoutMs = Math.max(10, Number(argValue("--timeout") ?? 180)) * 1000;
  const emit = (verdict: Verdict) => process.stdout.write(`${JSON.stringify(verdict)}\n`);
  try {
    mkdirSync(work, { recursive: true });
    const interfaceOnly = process.argv.includes("--interface-only");
    let aot = "not checked";
    if (!interfaceOnly && !process.argv.includes("--no-aot")) {
      const compiled = await checkAot(work);
      if (!compiled.ok) {
        emit({ kind: "start-check", ok: false, step: "aot", detail: compiled.detail, ms: Date.now() - startedAt });
        return 1;
      }
      aot = compiled.note;
    }
    if (!interfaceOnly) {
      const dataDir = path.join(work, "data");
      mkdirSync(dataDir, { recursive: true });
      const ipc = ipcRoot ? mkdtempSync(path.join(ipcRoot, "check-")) : undefined;
      const started = await runInner(dataDir, timeoutMs, ipc).finally(() => {
        if (ipc) rmSync(ipc, { recursive: true, force: true, maxRetries: 3 });
      });
      if (!started.ok) {
        emit({ kind: "start-check", ok: false, step: started.step, detail: started.detail, ms: Date.now() - startedAt });
        return 1;
      }
    }
    const drawn = await checkInterface(work, startedAt);
    if (!drawn.ok) {
      emit({ kind: "start-check", ok: false, step: "interface", detail: drawn.detail, ms: Date.now() - startedAt });
      return 1;
    }
    emit({ kind: "start-check", ok: true, ms: Date.now() - startedAt, aot, interface: drawn.note });
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
};

/** In a release slot the sources can't run (no node_modules): the bundled copy beside the slot's worker build does. */
const handOffToBundle = (): number | null => {
  if (bundled || !prebuilt) return null;
  const bytecodeDir = path.join(appDir, ...RUNTIME_BYTECODE_DIR_PARTS);
  let chunksDir = "";
  try {
    chunksDir = String((JSON.parse(readFileSync(path.join(bytecodeDir, "current.json"), "utf8")) as { chunksDir?: unknown }).chunksDir ?? "");
  } catch {}
  const bundle = path.join(bytecodeDir, chunksDir, "start-check.js");
  if (!chunksDir || !existsSync(bundle)) {
    process.stdout.write(`${JSON.stringify({ kind: "start-check", ok: false, step: "check", detail: `This release has no bundled start check (${bundle}).`, ms: 0 })}\n`);
    return 2;
  }
  return spawnSync(process.execPath, [bundle, ...process.argv.slice(2)], { stdio: "inherit", env: process.env }).status ?? 2;
};

const handedOff = handOffToBundle();
if (handedOff !== null) process.exit(handedOff);
cleanEnv();
// No top-level await: the bundled copy is CommonJS.
const main = async () => {
  if (process.argv[2] === INNER) {
    await inner(process.argv[3]!);
    return;
  }
  try {
    process.exit(await outer());
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ kind: "start-check", ok: false, step: "check", detail: message(error), ms: 0 })}\n`);
    process.exit(2);
  }
};
void main();