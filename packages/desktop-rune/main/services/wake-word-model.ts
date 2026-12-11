// The "Hey Stella" wake word's two models (engine/wake, every platform): stage 1, a 1.7 MB
// streaming Conformer that hears every 80 ms, and stage 2, a 20.6 MB verifier it asks when it
// thinks it heard it. Immutable files named by their SHA-256 on dl.stella.sh
// (scripts/publish-wake-word-model.mjs puts them there). They download only once someone turns
// the wake word on, are checked against size and SHA-256, and become a model only by a rename.

import { createHash, randomUUID } from "node:crypto";
import { promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";

export type WakeModelFile = { readonly name: string; readonly bytes: number; readonly sha256: string };

export const WAKE_STAGE1: WakeModelFile = {
  name: "stella-pro-v3.1",
  bytes: 1_749_872,
  sha256: "eb2d6edd2d00f95f614a8a38d1d7867ba7afaac8a062155ac540b10403f9ccce",
};

export const WAKE_STAGE2: WakeModelFile = {
  name: "stella-verify-v2-base",
  bytes: 20_648_644,
  sha256: "59318803178e037f95fe00f115be22b390c3a01f089f13bbbd9a99ffad503ce3",
};

/** Where a published file lives: `<releases>/models/wake/<name>/<sha256>/<name>.stwk`. */
export const wakeModelUrl = (file: WakeModelFile): string => {
  const base = (process.env.STELLA_WAKE_MODEL_BASE_URL?.trim() || `${(process.env.STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh").replace(/\/+$/, "")}/models/wake`).replace(/\/+$/, "");
  return `${base}/${file.name}/${file.sha256}/${file.name}.stwk`;
};

/** The launchers' install root (as local-dictation-model.ts reads it): local, never roaming. */
const installRoot = (): string => {
  const launcher = process.env.STELLA_LAUNCHER_DATA_DIR?.trim() || process.env.STELLA_LAUNCHER_ROOT?.trim();
  if (launcher) return path.resolve(launcher.replace(/^~(?=$|[\\/])/, os.homedir()));
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Stella");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Stella");
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return path.join(xdg || path.join(os.homedir(), ".local", "share"), "stella");
};

export const wakeModelPath = (file: WakeModelFile): string =>
  path.join(installRoot(), "models", "wake", `${file.name}-${file.sha256.slice(0, 12)}.stwk`);

const sizeMatches = (file: WakeModelFile): boolean => {
  try {
    return statSync(wakeModelPath(file)).size === file.bytes;
  } catch {
    return false;
  }
};

/** Files whose content was checked in this process (a check reads 22 MB once). */
const verified = new Set<string>();

/** The installed file is whole and right; a wrong one is removed so it downloads again. */
const installed = async (file: WakeModelFile): Promise<boolean> => {
  const target = wakeModelPath(file);
  if (verified.has(target)) return sizeMatches(file);
  if (!sizeMatches(file)) return false;
  const hash = createHash("sha256");
  hash.update(await fs.readFile(target));
  if (hash.digest("hex") === file.sha256) {
    verified.add(target);
    return true;
  }
  getFileLogger()?.warn("wake-word.model-damaged", { name: file.name });
  await fs.rm(target, { force: true });
  return false;
};

/** Forgets the installed models (the engine said one is damaged), so the next start fetches them again. */
export async function discardWakeModels(): Promise<void> {
  for (const file of [WAKE_STAGE1, WAKE_STAGE2]) {
    verified.delete(wakeModelPath(file));
    await fs.rm(wakeModelPath(file), { force: true });
  }
}

/** Windows: an antivirus scanning the file it just saw written holds it for a moment. */
const renameWithRetry = async (from: string, to: string): Promise<void> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= 5 || process.platform !== "win32") throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
};

/** Nothing arrived for this long: the connection is dead even if the socket isn't. */
const STALL_MS = 30_000;

const download = async (file: WakeModelFile, signal: AbortSignal): Promise<void> => {
  const target = wakeModelPath(file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  signal.throwIfAborted();
  // A name of its own: two Stellas on this computer can fetch at once, and the first rename wins.
  const partial = `${target}.${process.pid}-${randomUUID().slice(0, 8)}.partial`;
  const stall = new AbortController();
  let stallTimer = setTimeout(() => stall.abort(), STALL_MS);
  const abort = () => stall.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch(wakeModelUrl(file), { signal: stall.signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const hash = createHash("sha256");
    const handle = await fs.open(partial, "w");
    let received = 0;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => stall.abort(), STALL_MS);
        received += chunk.byteLength;
        if (received > file.bytes) throw new Error(`more than ${file.bytes} bytes`);
        hash.update(chunk);
        for (let at = 0; at < chunk.byteLength; ) {
          const { bytesWritten } = await handle.write(chunk, at, chunk.byteLength - at);
          at += bytesWritten;
        }
      }
    } finally {
      await handle.close();
    }
    const sha = hash.digest("hex");
    if (received !== file.bytes || sha !== file.sha256) throw new Error(`got ${received} bytes with SHA-256 ${sha}`);
    if (!(await installed(file))) await renameWithRetry(partial, target);
    verified.add(target);
  } finally {
    clearTimeout(stallTimer);
    signal.removeEventListener("abort", abort);
    await fs.rm(partial, { force: true }).catch(() => undefined);
  }
};

const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;

/**
 * The model files' paths once both are on disk, downloading what is missing; tries again with a
 * growing wait until it has them or `signal` aborts (then it rejects).
 */
export async function ensureWakeModels(signal: AbortSignal): Promise<{ stage1: string; stage2: string }> {
  let wait = RETRY_MIN_MS;
  for (;;) {
    signal.throwIfAborted();
    try {
      for (const file of [WAKE_STAGE1, WAKE_STAGE2]) {
        signal.throwIfAborted();
        if (await installed(file)) continue;
        const started = performance.now();
        await download(file, signal);
        getFileLogger()?.process("wake-word.model-downloaded", { name: file.name, bytes: file.bytes, ms: Math.round(performance.now() - started) });
      }
      return { stage1: wakeModelPath(WAKE_STAGE1), stage2: wakeModelPath(WAKE_STAGE2) };
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      const message = error instanceof Error ? error.message : String(error);
      getFileLogger()?.warn("wake-word.model-download-failed", { error: message, retryInMs: wait });
      console.warn(`[wake-word] model download failed (${message}); trying again in ${Math.round(wait / 1000)} s`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", stop);
          resolve();
        }, wait);
        const stop = () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        };
        signal.addEventListener("abort", stop, { once: true });
      });
      wait = Math.min(RETRY_MAX_MS, wait * 2);
    }
  }
}