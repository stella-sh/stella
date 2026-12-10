#!/usr/bin/env bun
/**
 * Proves this tree's runtime starts before a version is trusted with it: the worker's precompiled build compiles,
 * the runtime host brings its worker up, every extension loads, and a chat's agent harness opens with all of them
 * installed. A source build that only bundles accepts things the runtime refuses at start (a prompt section
 * registered twice) and the precompiled build refuses things the bundler accepts (an import declared twice), so the
 * check runs the real thing in a throwaway data folder, with no account and no network.
 *
 * The update check runs it on a scratch copy of a version before applying it (update-gate.ts), and the app runs it on
 * its own checkout after a move nothing checked. The last stdout line is the verdict:
 *   {"kind":"start-check","ok":true,"ms":…,"aot":"ok"|"<why it was skipped>"}
 *   {"kind":"start-check","ok":false,"step":"aot"|"worker"|"extensions"|"harness"|"timeout","detail":"…"}
 * Exit code 0 when it started, 1 when it didn't, 2 when the check itself couldn't run.
 *
 * Usage: bun packages/runtime/headless/start-check.ts [--work <dir>] [--timeout <seconds>] [--no-aot]
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";

const appDir = path.resolve(import.meta.dirname, "..", "..", "..");
const INNER = "--inner";
const EXTENSION_FAILURE = /\[stella:extensions\] Failed to load\b.*/;
const CONVERSATION = "local_runtime-start-check";
const OUTPUT_LIMIT = 3_000;

type Verdict =
  | { kind: "start-check"; ok: true; ms: number; aot: string }
  | { kind: "start-check"; ok: false; step: string; detail: string; ms: number };

const argValue = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Where the precompiler lives (the launcher's runtimes) is all the check keeps of the app's own settings: the rest
 * (its sockets, lent AI, data folder, bridge descriptors) belong to the running Stella, not to the version checked. */
const KEPT_ENV = new Set(["STELLA_LAUNCHER_ROOT", "STELLA_RUNTIME_AOT_BUN", "STELLA_BUN_PATH"]);
const cleanEnv = (): void => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("STELLA_") && !KEPT_ENV.has(name)) delete process.env[name];
  }
};

/** Runs in its own process: the runtime host, its worker and one chat, the way the app starts them. */
const inner = async (dataDir: string) => {
  process.env.STELLA_APP_DIR = appDir;
  process.env.STELLA_DATA_DIR = dataDir;
  // The checked source itself, never a precompiled build left beside it from another version.
  process.env.STELLA_RUNTIME_FROM_SOURCE = "1";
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
    workerEntryPath: path.join(appDir, "packages", "runtime", "worker", "entry.ts"),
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

const runInner = (dataDir: string, timeoutMs: number) =>
  new Promise<{ ok: boolean; step: string; detail: string }>((resolve) => {
    const child = spawn(process.execPath, [import.meta.filename, INNER, dataDir], {
      cwd: appDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, BUN_BE_BUN: "1", NO_COLOR: "1" },
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    const extensionFailures: string[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-64_000);
      for (const line of text.split("\n")) {
        const failure = EXTENSION_FAILURE.exec(line);
        if (failure) extensionFailures.push(failure[0]);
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
      else if (said?.inner !== "ok" || code !== 0) resolve({ ok: false, step: "worker", detail: `The check's runtime exited ${code} before it started.\n${tail}` });
      else resolve({ ok: true, step: "", detail: "" });
    });
  });

const checkAot = async (work: string): Promise<{ ok: true; note: string } | { ok: false; detail: string }> => {
  const { verifyRuntimeWorkerAot } = (await import("../scripts/build-worker-aot.mjs")) as {
    verifyRuntimeWorkerAot: (options: { checkDir: string }) => Promise<{ ok: boolean; skipped?: string; output?: string }>;
  };
  const result = await verifyRuntimeWorkerAot({ checkDir: path.join(work, "aot") });
  if (!result.ok) return { ok: false, detail: (result.output ?? "The precompiled build failed.").slice(-OUTPUT_LIMIT) };
  return { ok: true, note: result.skipped ?? "ok" };
};

const outer = async () => {
  const startedAt = Date.now();
  const given = argValue("--work");
  const work = given ? path.resolve(given) : mkdtempSync(path.join(os.tmpdir(), "stella-start-check-"));
  const timeoutMs = Math.max(10, Number(argValue("--timeout") ?? 180)) * 1000;
  const emit = (verdict: Verdict) => process.stdout.write(`${JSON.stringify(verdict)}\n`);
  try {
    mkdirSync(work, { recursive: true });
    let aot = "not checked";
    if (!process.argv.includes("--no-aot")) {
      const compiled = await checkAot(work);
      if (!compiled.ok) {
        emit({ kind: "start-check", ok: false, step: "aot", detail: compiled.detail, ms: Date.now() - startedAt });
        return 1;
      }
      aot = compiled.note;
    }
    const dataDir = path.join(work, "data");
    mkdirSync(dataDir, { recursive: true });
    const started = await runInner(dataDir, timeoutMs);
    if (!started.ok) {
      emit({ kind: "start-check", ok: false, step: started.step, detail: started.detail, ms: Date.now() - startedAt });
      return 1;
    }
    emit({ kind: "start-check", ok: true, ms: Date.now() - startedAt, aot });
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
};

cleanEnv();
if (process.argv[2] === INNER) {
  await inner(process.argv[3]!);
} else {
  try {
    process.exit(await outer());
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ kind: "start-check", ok: false, step: "check", detail: message(error), ms: 0 })}\n`);
    process.exit(2);
  }
}