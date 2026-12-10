import { promises as fs } from "node:fs";
import path from "node:path";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";
import {
  DownloadLockedError,
  downloadVerifiedFile,
  installRoot,
  installedWithSize,
  stampPath,
  verifyInstalledFile,
  withDownloadLock,
} from "./model-download.js";
import { t } from "./i18n-service.js";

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

const WAKE_MODELS: readonly WakeModelFile[] = [WAKE_STAGE1, WAKE_STAGE2];

export const wakeModelUrl = (file: WakeModelFile): string => {
  const base = (process.env.STELLA_WAKE_MODEL_BASE_URL?.trim() || `${(process.env.STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh").replace(/\/+$/, "")}/models/wake`).replace(/\/+$/, "");
  return `${base}/${file.name}/${file.sha256}/${file.name}.stwk`;
};

export const wakeModelPath = (file: WakeModelFile): string =>
  path.join(installRoot(), "models", "wake", `${file.name}-${file.sha256.slice(0, 12)}.stwk`);

const verifiedInProcess = new Set<string>();

const installed = async (file: WakeModelFile, signal?: AbortSignal): Promise<boolean> => {
  const target = wakeModelPath(file);
  if (verifiedInProcess.has(target)) return installedWithSize(target, file.bytes);
  if (!installedWithSize(target, file.bytes)) return false;
  const check = await verifyInstalledFile(target, file, signal);
  if (check.ok) {
    verifiedInProcess.add(target);
    return true;
  }
  getFileLogger()?.warn("wake-word.model-damaged", { name: file.name });
  await fs.rm(target, { force: true }).catch(() => undefined);
  await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
  return false;
};

export const hasWakeModelsOnDisk = (): boolean =>
  WAKE_MODELS.every((file) => installedWithSize(wakeModelPath(file), file.bytes));

export async function discardWakeModels(): Promise<void> {
  for (const file of WAKE_MODELS) {
    const target = wakeModelPath(file);
    verifiedInProcess.delete(target);
    await fs.rm(target, { force: true }).catch(() => undefined);
    await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
  }
}

const STALL_MS = 30_000;
const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;
const PREFETCH_MAX_ATTEMPTS = 3;

type SharedDownload = {
  promise: Promise<void>;
  controller: AbortController;
  waiters: Set<AbortSignal>;
};

const inflight = new Map<string, SharedDownload>();

const downloadFileShared = async (file: WakeModelFile, callerSignal: AbortSignal): Promise<void> => {
  callerSignal.throwIfAborted();
  if (await installed(file, callerSignal)) return;
  callerSignal.throwIfAborted();

  const key = wakeModelPath(file);
  let entry = inflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const waiters = new Set<AbortSignal>();
    const started = performance.now();
    const lockFile = `${key}.lock`;

    const promise = withDownloadLock(
      lockFile,
      async () => {
        if (await installed(file, controller.signal)) return;
        const result = await downloadVerifiedFile({
          url: wakeModelUrl(file),
          target: key,
          spec: file,
          signal: controller.signal,
          stallMs: STALL_MS,
          label: `wake word model (${file.name})`,
        });
        verifiedInProcess.add(key);
        getFileLogger()?.process("wake-word.model-downloaded", {
          name: file.name,
          bytes: file.bytes,
          streams: result.streams,
          resumedBytes: result.resumedBytes,
          ms: Math.round(performance.now() - started),
        });
      },
      t("desktop.modelDownload.lockedWakeWord"),
    ).finally(() => {
      if (inflight.get(key) === entry) inflight.delete(key);
    });

    void promise.catch(() => undefined);
    entry = { promise, controller, waiters };
    inflight.set(key, entry);
  }

  entry.waiters.add(callerSignal);
  let onAbort: (() => void) | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      if (callerSignal.aborted) {
        reject(callerSignal.reason ?? new Error("aborted"));
        return;
      }
      onAbort = () => {
        entry!.waiters.delete(callerSignal);
        if (entry!.waiters.size === 0) entry!.controller.abort(callerSignal.reason ?? new Error("aborted"));
        reject(callerSignal.reason ?? new Error("aborted"));
      };
      callerSignal.addEventListener("abort", onAbort, { once: true });
      entry!.promise.then(resolve, reject);
    });
  } finally {
    if (onAbort) callerSignal.removeEventListener("abort", onAbort);
    entry.waiters.delete(callerSignal);
  }
};

const sleepWithAbort = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", stop, { once: true });
  });

export async function ensureWakeModels(signal: AbortSignal): Promise<{ stage1: string; stage2: string }> {
  let wait = RETRY_MIN_MS;
  for (;;) {
    signal.throwIfAborted();
    try {
      await Promise.all(WAKE_MODELS.map((file) => downloadFileShared(file, signal)));
      return { stage1: wakeModelPath(WAKE_STAGE1), stage2: wakeModelPath(WAKE_STAGE2) };
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      const message = error instanceof Error ? error.message : String(error);
      const retryMs = error instanceof DownloadLockedError ? RETRY_MIN_MS : wait;
      getFileLogger()?.warn("wake-word.model-download-failed", { error: message, retryInMs: retryMs });
      console.warn(`[wake-word] model download failed (${message}); trying again in ${Math.round(retryMs / 1000)} s`);
      await sleepWithAbort(retryMs, signal);
      if (!(error instanceof DownloadLockedError)) {
        wait = Math.min(RETRY_MAX_MS, wait * 2);
      }
    }
  }
}

let prefetchController: AbortController | null = null;
let prefetchPromise: Promise<boolean> | null = null;

export function prefetchWakeModels(): Promise<boolean> {
  if (prefetchPromise) return prefetchPromise;
  const controller = new AbortController();
  prefetchController = controller;
  const run = (async () => {
    let wait = RETRY_MIN_MS;
    for (let attempt = 0; attempt < PREFETCH_MAX_ATTEMPTS; attempt += 1) {
      if (controller.signal.aborted) return false;
      try {
        const allReady = (await Promise.all(WAKE_MODELS.map((file) => installed(file, controller.signal)))).every(Boolean);
        if (allReady) return true;
        await Promise.all(WAKE_MODELS.map((file) => downloadFileShared(file, controller.signal)));
        return true;
      } catch (error) {
        if (controller.signal.aborted) return false;
        const message = error instanceof Error ? error.message : String(error);
        getFileLogger()?.warn("wake-word.model-prefetch-failed", { error: message, attempt: attempt + 1 });
        if (attempt + 1 >= PREFETCH_MAX_ATTEMPTS) return false;
        try {
          await sleepWithAbort(wait, controller.signal);
        } catch {
          return false;
        }
        wait = Math.min(RETRY_MAX_MS, wait * 2);
      }
    }
    return false;
  })().finally(() => {
    if (prefetchPromise === run) prefetchPromise = null;
    if (prefetchController === controller) prefetchController = null;
  });
  prefetchPromise = run;
  return run;
}

export async function disposeWakeModelPrefetch(): Promise<void> {
  const reason = new Error("Stella is closing.");
  prefetchController?.abort(reason);
  for (const entry of inflight.values()) {
    if (entry.waiters.size === 0) entry.controller.abort(reason);
  }
  await prefetchPromise?.catch(() => undefined);
  await Promise.allSettled([...inflight.values()].map((entry) => entry.promise));
}