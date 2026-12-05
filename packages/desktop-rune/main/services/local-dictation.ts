import type {
  OnDeviceDictationStatus,
  OnDeviceTranscript,
} from "@stella/contracts/desktop/desktop-types";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";
import { engine } from "../../host/platform/engine.ts";
import { PhononModel, type ModelState } from "./local-dictation-model.js";
import { isMeteredConnection } from "./model-download.js";

const IDLE_UNLOAD_MS = 3 * 60_000;
const FINISH_TIMEOUT_MS = 120_000;
const PEEK_TIMEOUT_MS = 5_000;
const SETUP_WAIT_MS = 15 * 60_000;
const MAX_HELD_BYTES = 15 * 60 * 32_000;

const LANGUAGES = new Set([
  "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt",
  "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
]);

const languageOf = (tag: string): string => tag.split(/[-_]/)[0]?.toLowerCase() ?? "";

export const engineHasLocalDictation = (): boolean =>
  process.platform !== "darwin" &&
  (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("local-dictation");

class LocalDictationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

type Session = {
  id: string;
  owner: number;
  gen: number;
  held: string[];
  audio: { samples: number; peak: number; sumSquares: number };
  debugPcm: Buffer[] | null;
  heldBytes: number;
  startIssued: boolean;
  live: boolean;
  closed: boolean;
  failure: Error | null;
  startedAt: number;
  readyAt: number;
  opened: Promise<void>;
  release: () => void;
};

const toBase64 = (pcm: ArrayBuffer | Uint8Array): string => {
  const bytes = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
};

const words = (list: Array<{ word: string; startS: number; endS: number }> | undefined) =>
  (list ?? []).map((word) => ({ w: word.word, s: word.startS, e: word.endS }));

const withTimeout = <T>(work: Promise<T>, ms: number, message: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LocalDictationError(message, "timeout")), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
};

const measure = (audio: Session["audio"], pcm: ArrayBuffer | Uint8Array): void => {
  const bytes = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 1 < bytes.byteLength; i += 2) {
    const sample = view.getInt16(i, true);
    const magnitude = Math.abs(sample);
    if (magnitude > audio.peak) audio.peak = magnitude;
    audio.sumSquares += sample * sample;
  }
  audio.samples += bytes.byteLength >> 1;
};

const dbfs = (value: number): number => (value > 0 ? Math.round(20 * Math.log10(value / 32768) * 10) / 10 : -120);

const logResult = (
  audio: Session["audio"],
  chars: number,
  finishMs: number,
  timing: { waitMs: number; readyMs: number },
): void => {
  const fields = {
    ...timing,
    audioS: Math.round((audio.samples / 16_000) * 100) / 100,
    peakDbfs: dbfs(audio.peak),
    rmsDbfs: dbfs(audio.samples > 0 ? Math.sqrt(audio.sumSquares / audio.samples) : 0),
    chars,
    finishMs,
  };
  getFileLogger()?.process("local-dictation.transcribed", fields);
  console.error("[local-dictation] transcribed", JSON.stringify(fields));
};

const writeDebugWav = async (chunks: Buffer[], gen: number): Promise<void> => {
  const dir = process.env.STELLA_DICTATION_DEBUG_WAV?.trim();
  if (!dir) return;
  const data = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  await fs.mkdir(dir, { recursive: true }).catch(() => undefined);
  await fs.writeFile(path.join(dir, `${gen}.wav`), Buffer.concat([header, data])).catch(() => undefined);
};

const notRunning = () => new LocalDictationError("Stella's engine isn't running.", "engine");

export class LocalDictation {
  private readonly model = new PhononModel();
  private readonly sessions = new Map<string, Session>();
  private nextGen = Math.floor(Date.now() / 1000) % 1_000_000;
  private turn: Promise<void> = Promise.resolve();
  private loaded: string | null = null;
  private loading: Promise<void> | null = null;
  private loadingPath: string | null = null;
  private statusKnown = false;
  private reconciling = false;
  private unsubscribeModel: (() => void) | null = null;
  private busy = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (!engineHasLocalDictation()) return;
    this.unsubscribeModel = this.model.onChange((state) => {
      if (state.phase === "ready" && this.model.isTargetPath(state.path)) {
        this.reconcileUpgradedModel();
      }
    });
    void engine()
      ?.dictation.status()
      .then((status) => {
        this.statusKnown = true;
        if (status.activeSession && typeof status.sessionGen === "number" && this.sessions.size === 0) {
          void engine()?.dictation.cancel(status.sessionGen).catch(() => undefined);
        }
        if (status.loaded && status.modelPath && !this.loaded && !this.loading) {
          this.loaded = status.modelPath;
          this.touch();
        }
        this.reconcileUpgradedModel();
      })
      .catch(() => undefined);
  }

  status(locales: readonly string[]): Promise<OnDeviceDictationStatus> {
    if (!engineHasLocalDictation() || !engine()) {
      return Promise.resolve({ available: false, reason: "platform", locales: [] });
    }
    const spoken = locales.length === 0 ? "en" : locales.find((tag) => LANGUAGES.has(languageOf(tag)));
    if (!spoken) return Promise.resolve({ available: false, reason: "unsupported", locales: [...LANGUAGES] });
    const state = this.model.current();
    if (!this.model.hasTarget()) this.model.scheduleBackground();
    return Promise.resolve({
      available: true,
      engine: "phonon",
      locale: spoken,
      locales: [...LANGUAGES],
      ...(state.phase === "ready" ? {} : { setup: setupOf(state, this.model.targetBytes()) }),
    });
  }

  invalidate(): void {}

  prefetchModel(): void {
    if (!engineHasLocalDictation()) return;
    this.model.prefetchNow();
  }

  warm(): void {
    if (!engineHasLocalDictation() || !engine()) return;
    const state = this.model.current();
    if (state.phase !== "ready") {
      void isMeteredConnection().then((metered) => {
        if (!metered) void this.model.ensure().catch(() => undefined);
      });
      return;
    }
    if (!this.model.isTargetPath(state.path)) {
      void isMeteredConnection().then((metered) => {
        if (!metered) this.model.triggerBackgroundUpgrade();
      });
    }
    if (this.sessions.size > 0 || this.busy > 0) return;
    void this.loadForUse(state.path)
      .then(() => this.touch())
      .catch(() => undefined);
  }

  start(owner: number, sessionId: string, _locales: readonly string[]): void {
    if (!engineHasLocalDictation() || !engine()) {
      throw new LocalDictationError("Dictation on this computer needs a newer Stella engine.", "unsupported");
    }
    this.cancel(sessionId);
    for (const [id, other] of this.sessions) if (!other.closed) this.cancel(id);
    this.clearIdle();
    let release: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session: Session = {
      id: sessionId,
      owner,
      gen: (this.nextGen += 1),
      held: [],
      heldBytes: 0,
      audio: { samples: 0, peak: 0, sumSquares: 0 },
      debugPcm: process.env.STELLA_DICTATION_DEBUG_WAV?.trim() ? [] : null,
      startIssued: false,
      live: false,
      closed: false,
      failure: null,
      startedAt: Date.now(),
      readyAt: 0,
      opened: Promise.resolve(),
      release,
    };
    const previous = this.turn;
    this.turn = previous.then(() => done);
    session.opened = previous
      .then(() => this.open(session))
      .catch((error: Error) => {
        session.failure = error;
      });
    this.sessions.set(sessionId, session);
  }

  push(owner: number, sessionId: string, pcm: ArrayBuffer | Uint8Array): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner || session.closed) return;
    if (pcm.byteLength === 0) return;
    measure(session.audio, pcm);
    session.debugPcm?.push(Buffer.from(pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm)));
    const chunk = toBase64(pcm);
    if (session.live) {
      engine()?.dictation.push(session.gen, chunk);
      return;
    }
    if (session.heldBytes + pcm.byteLength > MAX_HELD_BYTES) return;
    session.held.push(chunk);
    session.heldBytes += pcm.byteLength;
  }

  async finish(owner: number, sessionId: string): Promise<OnDeviceTranscript> {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner) {
      throw new LocalDictationError("Dictation ended before it was transcribed.", "missing-session");
    }
    session.closed = true;
    const keyUp = Date.now();
    try {
      await withTimeout(session.opened, SETUP_WAIT_MS, "Dictation on this computer took too long to get ready.");
      if (session.failure) throw session.failure;
      if (this.sessions.get(sessionId) !== session) throw new LocalDictationError("Dictation was cancelled.", "cancelled");
      const api = engine();
      if (!api) throw notRunning();
      const finishing = Date.now();
      const waitMs = finishing - keyUp;
      const result = await withTimeout(api.dictation.finish(session.gen), FINISH_TIMEOUT_MS, "Dictation on this computer took too long.");
      const text = (result.text ?? "").trim();
      logResult(session.audio, text.length, Date.now() - finishing, {
        waitMs,
        readyMs: session.readyAt > 0 ? session.readyAt - session.startedAt : -1,
      });
      if (session.debugPcm) void writeDebugWav(session.debugPcm, session.gen);
      return { text, words: words(result.words) };
    } catch (error) {
      if (session.startIssued) void engine()?.dictation.cancel(session.gen).catch(() => undefined);
      throw error;
    } finally {
      this.forget(session);
    }
  }

  cancel(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closed = true;
    session.held = [];
    session.heldBytes = 0;
    if (session.startIssued) void engine()?.dictation.cancel(session.gen).catch(() => undefined);
    this.forget(session);
  }

  cancelOwnedBy(owner: number): void {
    for (const [id, session] of this.sessions) {
      if (session.owner === owner) this.cancel(id);
    }
  }

  async peek(owner: number, sessionId: string, pcm: ArrayBuffer | Uint8Array): Promise<{ text: string } | null> {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner || !session.live || session.closed || pcm.byteLength === 0) return null;
    const api = engine();
    if (!api) return null;
    try {
      const result = await withTimeout(api.dictation.transcribePcm(toBase64(pcm)), PEEK_TIMEOUT_MS, "Dictation on this computer took too long.");
      return { text: (result.text ?? "").trim() };
    } catch {
      return null;
    }
  }

  async transcribeWav(wav: ArrayBuffer | Uint8Array, _locales: readonly string[]): Promise<OnDeviceTranscript> {
    if (!engineHasLocalDictation() || !engine()) {
      throw new LocalDictationError("Dictation on this computer needs a newer Stella engine.", "unsupported");
    }
    const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
    this.busy += 1;
    this.clearIdle();
    let release: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.turn;
    this.turn = previous.then(() => done);
    const file = path.join(os.tmpdir(), `stella-dictation-${randomUUID()}.wav`);
    try {
      await fs.writeFile(file, bytes, { mode: 0o600 });
      await previous;
      const model = await withTimeout(this.model.ensure(), SETUP_WAIT_MS, "Dictation on this computer took too long to get ready.");
      await this.loadForUse(model);
      const api = engine();
      if (!api) throw notRunning();
      const result = await withTimeout(api.dictation.transcribe(file), FINISH_TIMEOUT_MS * 4, "Dictation on this computer took too long.");
      return { text: (result.text ?? "").trim(), words: words(result.words) };
    } finally {
      release();
      await fs.rm(file, { force: true }).catch(() => undefined);
      this.busy -= 1;
      this.touch();
      this.reconcileUpgradedModel();
    }
  }

  async dispose(): Promise<void> {
    this.unsubscribeModel?.();
    this.unsubscribeModel = null;
    for (const id of [...this.sessions.keys()]) this.cancel(id);
    this.clearIdle();
    await this.model.dispose();
  }

  private forget(session: Session): void {
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    session.release();
    this.touch();
    this.reconcileUpgradedModel();
  }

  private async open(session: Session): Promise<void> {
    const current = () => this.sessions.get(session.id) === session;
    if (!current()) return;
    const file = await this.model.ensure();
    if (!current()) return;
    await this.loadForUse(file);
    if (!current()) return;
    const api = engine();
    if (!api) throw notRunning();
    session.startIssued = true;
    await api.dictation.start(session.gen);
    if (!current()) {
      void api.dictation.cancel(session.gen).catch(() => undefined);
      return;
    }
    while (current() && session.held.length > 0) {
      const chunk = session.held.shift()!;
      session.heldBytes = Math.max(0, session.heldBytes - Math.floor((chunk.length * 3) / 4));
      await api.dictation.pushAcked(session.gen, chunk);
    }
    if (current()) {
      session.live = true;
      session.readyAt = Date.now();
    }
  }

  private async loadForUse(file: string): Promise<void> {
    if (this.model.isTargetPath(file)) {
      const checking = Date.now();
      const hashOk = await this.model.verifyTargetOnDisk();
      const verifyMs = Date.now() - checking;
      if (verifyMs > 0) getFileLogger()?.process("local-dictation.model-verified", { verifyMs, ok: hashOk });
      if (!hashOk) {
        await this.model.invalidateTarget("sha256 mismatch before load");
        const fallback = await this.model.ensure();
        await this.load(fallback);
        return;
      }
      try {
        await this.load(file);
        if (this.model.hasSuperseded()) {
          void this.model.removeSuperseded().catch(() => undefined);
        }
        return;
      } catch (error) {
        await this.model.invalidateTarget((error as Error)?.message ?? String(error));
        const next = this.model.current();
        if (next.phase === "ready" && next.path !== file) {
          await this.load(next.path);
          return;
        }
        throw error;
      }
    }
    await this.load(file);
  }

  private async load(file: string): Promise<void> {
    while (this.loading) {
      if (this.loadingPath === file) return this.loading;
      await this.loading.catch(() => undefined);
    }
    if (this.loaded === file) return;
    const api = engine();
    if (!api) throw notRunning();
    const started = Date.now();
    const loading = api.dictation
      .load(file)
      .then((result) => {
        this.loaded = file;
        this.statusKnown = true;
        const loadMs = Date.now() - started;
        const storage = result.storageMode
          ? `, storage=${result.storageMode}${result.readMbps != null ? ` ${Math.round(result.readMbps)} MiB/s` : ""}${result.storageReason ? ` (${result.storageReason})` : ""}`
          : "";
        getFileLogger()?.process("local-dictation.model-loaded", {
          loadMs,
          tier: result.tier,
          threads: result.threads,
          storageMode: result.storageMode ?? null,
          readMbps: result.readMbps ?? null,
          rotational: result.rotational ?? null,
          storageReason: result.storageReason ?? null,
        });
        console.error(`[local-dictation] model loaded in ${loadMs} ms (${result.tier}, ${result.threads} threads${storage})`);
      })
      .finally(() => {
        if (this.loading === loading) {
          this.loading = null;
          this.loadingPath = null;
        }
      });
    this.loading = loading;
    this.loadingPath = file;
    return loading;
  }

  private reconcileUpgradedModel(): void {
    if (this.reconciling || !this.statusKnown || !this.model.hasTarget() || !this.model.hasSuperseded()) return;
    if (this.sessions.size > 0 || this.busy > 0 || this.loading) return;
    const api = engine();
    if (!api) return;
    const targetFile = this.model.targetPath();
    this.reconciling = true;
    void (async () => {
      try {
        if (this.sessions.size > 0 || this.busy > 0 || this.loading) return;
        const hashOk = await this.model.verifyTargetOnDisk();
        if (!hashOk) {
          await this.model.invalidateTarget("sha256 mismatch during upgrade reconcile");
          return;
        }
        if (this.sessions.size > 0 || this.busy > 0 || this.loading) return;
        if (this.loaded !== targetFile) {
          await this.load(targetFile);
          console.error("[local-dictation] switched engine from superseded v1 to verified v2");
          this.touch();
        }
        await this.model.removeSuperseded();
      } catch (error) {
        await this.model.invalidateTarget((error as Error)?.message ?? String(error));
      } finally {
        this.reconciling = false;
      }
    })();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private touch(): void {
    this.clearIdle();
    if (this.sessions.size > 0 || this.busy > 0) return;
    if (!this.loaded && !this.loading) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.sessions.size > 0 || this.busy > 0 || this.loading) {
        this.touch();
        return;
      }
      if (!this.loaded) return;
      const api = engine();
      if (!api) return;
      const unloading = api.dictation
        .unload()
        .then(() => {
          this.loaded = null;
          this.statusKnown = true;
          console.error("[local-dictation] model unloaded after idle");
        })
        .catch(() => {
          this.touch();
        })
        .finally(() => {
          if (this.loading === unloading) {
            this.loading = null;
            this.loadingPath = null;
          }
        });
      this.loading = unloading;
      this.loadingPath = null;
    }, IDLE_UNLOAD_MS);
    this.idleTimer.unref?.();
  }
}

const setupOf = (state: ModelState, targetBytes: number) => {
  switch (state.phase) {
    case "downloading":
      return { receivedBytes: state.receivedBytes, totalBytes: state.totalBytes };
    case "failed":
      return { receivedBytes: state.receivedBytes, totalBytes: state.totalBytes, error: state.error };
    default:
      return { receivedBytes: 0, totalBytes: targetBytes };
  }
};
