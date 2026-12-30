import { promises as fs } from "node:fs";
import path from "node:path";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";
import {
  ModelDownloadError,
  type ModelFileSpec,
  downloadVerifiedFile,
  installRoot,
  installedWithSize,
  pathIdentity,
  stampPath,
  verifyInstalledFile,
  withDownloadLock,
} from "./model-download.js";
import { t } from "./i18n-service.js";

import { TINYASR_REVISION } from "./tinyasr-packs.js";

export { ModelDownloadError };

export const COHERE_MODEL: ModelFileSpec = {
  name: "cohere-transcribe-2.0-nano",
  bytes: 315_182_048,
  sha256: "29a2bc58b31b9a6401bed011e0dbf144f61c3835bae996e1f77b065af0f62f39",
} as const;

// Retained for hosts running on the previously released engine. New engines
// never fetch, remove or overwrite that engine's offline model.
const legacyModelUrl = (): string => {
  const explicit = process.env.STELLA_DICTATION_MODEL_URL?.trim();
  if (explicit) return explicit;
  const base = (process.env.STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh").replace(/\/+$/, "");
  return `${base}/models/dictation/${COHERE_MODEL.name}/${COHERE_MODEL.sha256}/${COHERE_MODEL.name}.gguf`;
};

const tinyModelUrl = (spec: ModelFileSpec): string =>
  `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_REVISION}/models/${spec.name}`;

export const modelDir = (): string => path.join(installRoot(), "models", "dictation");
export const modelPath = (spec: ModelFileSpec): string => path.join(modelDir(), spec === COHERE_MODEL ? `${spec.name}-${spec.sha256.slice(0, 12)}.gguf` : `${spec.sha256.slice(0, 12)}-${spec.name}`);

const STALL_MS = 60_000;

const note = (event: string, data?: Record<string, unknown>, warn = false): void => {
  const logger = getFileLogger();
  if (warn) logger?.warn(`local-dictation.${event}`, data);
  else logger?.process(`local-dictation.${event}`, data);
};

const installedSpec = (spec: ModelFileSpec): string | null => {
  const file = modelPath(spec);
  return installedWithSize(file, spec.bytes) ? file : null;
};

export type ModelState =
  | { phase: "missing" }
  | { phase: "downloading"; receivedBytes: number; totalBytes: number }
  | { phase: "ready"; path: string };

export class DictationModel {
  constructor(readonly target: ModelFileSpec) {}
  private state: ModelState = { phase: "missing" };
  private verifiedIdentity: string | null = null;
  private checkedIdentity: string | null = null;
  private verifying: Promise<{ ok: boolean; identity: string | null; hashed: boolean; ms: number }> | null = null;
  private running: Promise<string> | null = null;
  private abort: AbortController | null = null;
  private disposed = false;

  current(): ModelState {
    const file = installedSpec(this.target);
    if (file) return { phase: "ready", path: file };
    return this.state;
  }

  installed(): string {
    const file = installedSpec(this.target);
    if (!file) throw new ModelDownloadError(t("desktop.dictation.onDeviceMissing"));
    return file;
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
    this.state = { phase: "missing" };
  }

  // Only the explicit download action may enter this path. Status, hover,
  // recording, meeting transcription and cloud fallbacks never fetch weights.
  install(): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("Stella is closing."));
    if (this.running) return this.running;
    this.state = { phase: "downloading", receivedBytes: 0, totalBytes: this.target.bytes };
    this.running = this.download().finally(() => {
      this.running = null;
      this.state = { phase: "missing" };
    });
    return this.running;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.abort?.abort(new ModelDownloadError("Stella is closing."));
    await this.running?.catch(() => undefined);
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
          await downloadVerifiedFile({
            url: this.target === COHERE_MODEL
              ? legacyModelUrl()
              : tinyModelUrl(this.target),
            target,
            spec: this.target,
            signal: abort.signal,
            stallMs: STALL_MS,
            label: "dictation model",
            onProgress: (received) => {
              this.state = { phase: "downloading", receivedBytes: received, totalBytes: this.target.bytes };
            },
            onNote: (_ev, data) => note("model-download", data),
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