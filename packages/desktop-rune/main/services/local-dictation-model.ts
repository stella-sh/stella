import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";
import {
  DownloadLockedError,
  ModelDownloadError,
  type ModelFileSpec,
  downloadVerifiedFile,
  installRoot,
  installedWithSize,
  isLockHeld,
  isMeteredConnection,
  pathIdentity,
  stampPath,
  verifyInstalledFile,
  withDownloadLock,
} from "./model-download.js";
import { t } from "./i18n-service.js";

export type PhononModelSpec = ModelFileSpec;
export { ModelDownloadError };

export const PHONON_MODEL: PhononModelSpec = {
  name: "phonon-2.5",
  bytes: 173_342_720,
  sha256: "07f59019121857fee19e07398356e6c9ce4051f6b6b00bf69b64e13469ca7955",
} as const;

export const PHONON_MODEL_V1: PhononModelSpec = {
  name: "phonon-2.5",
  bytes: 155_821_949,
  sha256: "c7d89b708051ca9a6cf0c82b4d7a96843570b32871b0e7f8e1952660fb275c3c",
} as const;

const engineSupportsV2 = (): boolean =>
  (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("local-dictation-v2");

const activeTargetSpec = (): PhononModelSpec => (engineSupportsV2() ? PHONON_MODEL : PHONON_MODEL_V1);

const fileNameOf = (spec: PhononModelSpec): string => `${spec.name}-${spec.sha256.slice(0, 12)}.sphn`;

export const phononModelUrl = (spec: PhononModelSpec = activeTargetSpec()): string => {
  const explicit = process.env.STELLA_DICTATION_MODEL_URL?.trim();
  if (explicit) return explicit;
  const base = (process.env.STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh").replace(/\/+$/, "");
  return `${base}/models/dictation/${spec.name}/${spec.sha256}/${spec.name}.sphn`;
};

export const modelDir = (): string => path.join(installRoot(), "models", "dictation");
export const modelPath = (spec: PhononModelSpec = activeTargetSpec()): string => path.join(modelDir(), fileNameOf(spec));

const BACKGROUND_DELAY_MS = 10_000;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
const STALL_MS = 60_000;
const LOCK_RETRY_MS = 15_000;
const WAITED_RETRY_MS = 5_000;
const WAITER_FAILURES = 3;

const note = (event: string, data?: Record<string, unknown>, warn = false): void => {
  const logger = getFileLogger();
  if (warn) logger?.warn(`local-dictation.${event}`, data);
  else logger?.process(`local-dictation.${event}`, data);
};

const installedSpec = (spec: PhononModelSpec): string | null => {
  const file = modelPath(spec);
  return installedWithSize(file, spec.bytes) ? file : null;
};

export type ModelState =
  | { phase: "missing" }
  | { phase: "downloading"; receivedBytes: number; totalBytes: number }
  | { phase: "ready"; path: string }
  | { phase: "failed"; receivedBytes: number; totalBytes: number; error: string };

export class PhononModel {
  private readonly target: PhononModelSpec;
  private readonly superseded: readonly PhononModelSpec[];
  private readonly fallback: PhononModelSpec | null;
  private state: ModelState;
  private verifiedIdentity: string | null = null;
  private checkedIdentity: string | null = null;
  private verifying: Promise<{ ok: boolean; identity: string | null; hashed: boolean; ms: number }> | null = null;
  private lastReceivedBytes = 0;
  private running: Promise<string> | null = null;
  private waiters: Array<{ resolve: (file: string) => void; reject: (error: Error) => void; failures: number }> = [];
  private abort: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private disposed = false;
  private readonly listeners = new Set<(state: ModelState) => void>();

  constructor() {
    this.target = activeTargetSpec();
    const isV2 = this.target.sha256 !== PHONON_MODEL_V1.sha256;
    this.superseded = isV2 ? [PHONON_MODEL_V1] : [];
    this.fallback = isV2 ? PHONON_MODEL_V1 : null;
    const ready = this.installedBest();
    this.state = ready ? { phase: "ready", path: ready } : { phase: "missing" };
  }

  targetBytes(): number {
    return this.target.bytes;
  }

  targetPath(): string {
    return modelPath(this.target);
  }

  hasTarget(): boolean {
    return installedSpec(this.target) !== null;
  }

  isTargetPath(file: string | null | undefined): boolean {
    return file === modelPath(this.target);
  }

  hasSuperseded(): boolean {
    return this.superseded.some((spec) => existsSync(modelPath(spec)));
  }

  async verifyTargetOnDisk(): Promise<boolean> {
    const file = modelPath(this.target);
    const now = await pathIdentity(file);
    if (now !== null && now === this.verifiedIdentity) {
      this.checkedIdentity = now;
      return true;
    }
    const verifying = (this.verifying ??= verifyInstalledFile(file, this.target).finally(() => {
      if (this.verifying === verifying) this.verifying = null;
    }));
    const check = await verifying;
    this.checkedIdentity = check.identity;
    if (check.ok) this.verifiedIdentity = check.identity;
    else if (check.identity === this.verifiedIdentity) this.verifiedIdentity = null;
    return check.ok;
  }

  async invalidateTarget(reason: string): Promise<void> {
    const target = modelPath(this.target);
    const judged = this.checkedIdentity;
    this.verifiedIdentity = null;
    this.checkedIdentity = null;
    const replaced = judged !== null && (await pathIdentity(target)) !== judged;
    note("model-target-invalidated", { path: target, reason, replaced }, true);
    if (!replaced) {
      await fs.rm(target, { force: true }).catch(() => undefined);
      await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
    }
    const fallbackPath = this.installedFallback();
    if (fallbackPath) {
      this.set({ phase: "ready", path: fallbackPath });
      this.scheduleBackground();
    } else {
      this.set({ phase: "missing" });
    }
  }

  private installedFallback(): string | null {
    return this.fallback ? installedSpec(this.fallback) : null;
  }

  private installedBest(): string | null {
    return installedSpec(this.target) ?? this.installedFallback();
  }

  current(): ModelState {
    if (this.state.phase === "ready") {
      if (!existsSync(this.state.path)) {
        this.verifiedIdentity = null;
        const best = this.installedBest();
        if (best) {
          this.state = { phase: "ready", path: best };
        } else if (this.running) {
          this.state = { phase: "downloading", receivedBytes: this.lastReceivedBytes, totalBytes: this.target.bytes };
        } else {
          this.state = { phase: "missing" };
        }
      }
      return this.state;
    }
    const best = this.installedBest();
    if (best) {
      this.state = { phase: "ready", path: best };
    }
    return this.state;
  }

  onChange(listener: (state: ModelState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  prefetchNow(): void {
    if (this.hasTarget() || this.running || this.disposed) return;
    if (this.backgroundTimer) {
      clearTimeout(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    if (this.retryTimer) return;
    this.run();
  }

  scheduleBackground(): void {
    if (this.hasTarget() || this.running || this.backgroundTimer || this.retryTimer || this.disposed) return;
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = null;
      if (this.hasTarget() || this.running || this.disposed) return;
      void isMeteredConnection().then((metered) => {
        if (metered) {
          note("model-prefetch-deferred-metered");
          return;
        }
        if (!this.hasTarget() && !this.running && !this.disposed) this.run();
      });
    }, BACKGROUND_DELAY_MS);
    this.backgroundTimer.unref?.();
  }

  triggerBackgroundUpgrade(): void {
    if (this.hasTarget() || this.running || this.disposed) return;
    if (this.backgroundTimer) {
      clearTimeout(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.run();
  }

  ensure(): Promise<string> {
    const state = this.current();
    if (state.phase === "ready") {
      if (!this.isTargetPath(state.path)) this.triggerBackgroundUpgrade();
      return Promise.resolve(state.path);
    }
    if (this.disposed) return Promise.reject(new Error("Stella is closing."));
    if (this.backgroundTimer) {
      clearTimeout(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const waiting = new Promise<string>((resolve, reject) => this.waiters.push({ resolve, reject, failures: 0 }));
    if (!this.running) this.run();
    return waiting;
  }

  async removeSuperseded(): Promise<void> {
    if (this.superseded.length === 0) return;
    if (!(await this.verifyTargetOnDisk())) return;
    let removed = 0;
    for (const oldSpec of this.superseded) {
      const oldFile = modelPath(oldSpec);
      const oldLock = `${oldFile}.lock`;
      if (await isLockHeld(oldLock)) continue;
      if (existsSync(oldFile)) {
        await fs.rm(oldFile, { force: true }).catch(() => undefined);
        if (!existsSync(oldFile)) removed += 1;
      }
      if (!existsSync(oldFile)) await fs.rm(stampPath(oldFile), { force: true }).catch(() => undefined);
      await fs.rm(`${oldFile}.partial`, { force: true }).catch(() => undefined);
      await fs.rm(`${oldFile}.partial.ranges.json`, { force: true }).catch(() => undefined);
    }
    if (removed > 0) note("model-superseded-removed", { removed, kept: fileNameOf(this.target) });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.backgroundTimer = null;
    this.retryTimer = null;
    this.abort?.abort(new ModelDownloadError("Stella is closing."));
    this.settleWaiters(new Error("Stella is closing."));
    await this.running?.catch(() => undefined);
  }

  private set(state: ModelState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  private setDownloadProgress(receivedBytes: number): void {
    this.lastReceivedBytes = receivedBytes;
    const fallbackPath = this.installedFallback();
    if (fallbackPath) {
      if (this.state.phase !== "ready" || this.state.path !== fallbackPath) {
        this.set({ phase: "ready", path: fallbackPath });
      }
      return;
    }
    this.set({ phase: "downloading", receivedBytes, totalBytes: this.target.bytes });
  }

  private settleWaiters(result: string | Error): void {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      if (typeof result === "string") waiter.resolve(result);
      else waiter.reject(result);
    }
  }

  private adoptInstalledTarget(): string | null {
    const target = installedSpec(this.target);
    if (!target) return null;
    this.failures = 0;
    this.set({ phase: "ready", path: target });
    this.settleWaiters(target);
    return target;
  }

  private run(): void {
    const started = Date.now();
    const isUpgrade = this.installedFallback() !== null;
    this.running = this.download()
      .then((file) => {
        this.failures = 0;
        note(isUpgrade ? "model-upgrade-ready" : "model-ready", { path: file, ms: Date.now() - started });
        this.set({ phase: "ready", path: file });
        this.settleWaiters(file);
        return file;
      })
      .catch((error: Error) => {
        if (this.disposed) {
          this.settleWaiters(error);
          throw error;
        }
        const locked = error instanceof DownloadLockedError;
        if (!locked) this.failures += 1;
        const fallbackPath = this.installedFallback();
        note(
          fallbackPath ? "model-upgrade-failed" : "model-download-failed",
          { error: error.message, failures: this.failures },
          true,
        );
        if (fallbackPath) {
          if (this.state.phase !== "ready" || this.state.path !== fallbackPath) {
            this.set({ phase: "ready", path: fallbackPath });
          }
          this.settleWaiters(fallbackPath);
        } else {
          const received =
            this.state.phase === "downloading" || this.state.phase === "failed"
              ? this.state.receivedBytes
              : this.lastReceivedBytes;
          this.set({ phase: "failed", receivedBytes: received, totalBytes: this.target.bytes, error: error.message });
          if (!locked) {
            for (const waiter of this.waiters) waiter.failures += 1;
            const failed = this.waiters.filter((waiter) => waiter.failures >= WAITER_FAILURES);
            this.waiters = this.waiters.filter((waiter) => waiter.failures < WAITER_FAILURES);
            for (const waiter of failed) waiter.reject(error);
          }
        }
        const delay = locked
          ? LOCK_RETRY_MS
          : this.waiters.length > 0
            ? WAITED_RETRY_MS
            : Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, this.failures - 1));
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.disposed || this.running) return;
          if (this.adoptInstalledTarget()) return;
          if (this.waiters.length > 0) {
            this.run();
            return;
          }
          void isMeteredConnection().then((metered) => {
            if (metered) {
              note("model-prefetch-deferred-metered");
              return;
            }
            if (this.disposed || this.running || this.adoptInstalledTarget()) return;
            this.run();
          });
        }, delay);
        this.retryTimer.unref?.();
        throw error;
      })
      .finally(() => {
        this.running = null;
      });
    void this.running.catch(() => undefined);
  }

  private async download(): Promise<string> {
    const abort = new AbortController();
    this.abort = abort;
    if (this.disposed) abort.abort(new ModelDownloadError("Stella is closing."));
    try {
      const dir = modelDir();
      const target = modelPath(this.target);
      await fs.mkdir(dir, { recursive: true });
      abort.signal.throwIfAborted();
      return await withDownloadLock(
        `${target}.lock`,
        async () => {
          abort.signal.throwIfAborted();
          if (installedSpec(this.target)) {
            if ((await verifyInstalledFile(target, this.target, abort.signal)).ok) return target;
            await fs.rm(target, { force: true }).catch(() => undefined);
            await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
          } else {
            await fs.rm(target, { force: true }).catch(() => undefined);
          }
          const isUpgrade = this.installedFallback() !== null;
          await downloadVerifiedFile({
            url: phononModelUrl(this.target),
            target,
            spec: this.target,
            signal: abort.signal,
            stallMs: STALL_MS,
            label: "dictation model",
            onProgress: (received) => this.setDownloadProgress(received),
            onNote: (_ev, data) => note(isUpgrade ? "model-upgrade-download" : "model-download", data),
          });
          return target;
        },
        t("desktop.modelDownload.lockedDictation"),
      );
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
}