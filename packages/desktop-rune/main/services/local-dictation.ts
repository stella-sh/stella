// Dictation on this computer for Linux and Windows: Stella's own Phonon-2.5 model, run by the Rune
// engine (engine/src/dictation.rs, feature `local-dictation`). It stands where macOS has Apple's
// speech (on-device-dictation.ts), with the same calls, so the UI's `on-device` route drives both.
//
// The model (~173 MB v2 streaming-layer, local-dictation-model.ts) downloads in the background
// after launch. A dictation started before it's here records as usual; its audio waits here and is
// transcribed once the model has arrived. Existing v1 installs keep dictating on v1 while v2
// downloads in the background, then swap to v2 and delete v1 once idle. The v2 model stays under
// 80 MB RAM while active, loads in ~50 ms on mic hover or press, and unloads IDLE_UNLOAD_MS after
// the last dictation, so an idle Stella holds none of it.
//
// The engine runs one session at a time, so sessions take turns (`turn`): a dictation sent while the
// model was still downloading keeps its place and is transcribed before the next one, which holds its
// audio until then.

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

const IDLE_UNLOAD_MS = 3 * 60_000;
const FINISH_TIMEOUT_MS = 120_000;
/** How long a dictation's transcript may wait for the model to download. */
const SETUP_WAIT_MS = 15 * 60_000;
/** Audio held while the model is on its way: 15 minutes of 16 kHz s16le. */
const MAX_HELD_BYTES = 15 * 60 * 32_000;

/** Phonon-2.5 (Parakeet-TDT 0.6B v3) speaks these 25 European languages. */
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
  /** Audio not yet handed to the engine (base64), in order. */
  held: string[];
  /** What the session was given, for the log line at its end (no words are logged). */
  audio: { samples: number; peak: number; sumSquares: number };
  /** STELLA_DICTATION_DEBUG_WAV only: every chunk the session was given, kept to write out at its end. */
  debugPcm: Buffer[] | null;
  heldBytes: number;
  /** `dictation.start` is on its way to the engine: a cancel from now on must reach the engine too. */
  startIssued: boolean;
  /** The engine has the session and everything held: new audio goes straight there. */
  live: boolean;
  /** The person stopped talking (finish called): a newer dictation no longer replaces it. */
  closed: boolean;
  failure: Error | null;
  /** When start() was called, and when the engine had the session with its held audio (0 until then). */
  startedAt: number;
  readyAt: number;
  opened: Promise<void>;
  /** Lets the next session take the engine. */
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

/** How long and how loud the audio was, and how many characters came back: tells "the model heard
 * nothing" from "the microphone delivered nothing" (a muted or echo-cancelled input) without the words. */
const logResult = (
  audio: Session["audio"],
  chars: number,
  finishMs: number,
  timing: { waitMs: number; readyMs: number },
): void => {
  const fields = {
    // waitMs: how long the key-up waited for the model and session to be ready (0 when it already was);
    // readyMs: from the press until the engine had the session and the audio held meanwhile.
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

/** A proof aid, never on by default: STELLA_DICTATION_DEBUG_WAV=<folder> keeps each local dictation's
 * audio as `<gen>.wav`, to replay what the microphone really delivered. */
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
  /** Resolves when the engine is free for the next session. */
  private turn: Promise<void> = Promise.resolve();
  /** The model path the engine holds, as far as this host knows. */
  private loaded: string | null = null;
  private loading: Promise<void> | null = null;
  private loadingPath: string | null = null;
  /** Startup engine-status probe succeeded (or an acknowledged load/unload established state). */
  private statusKnown = false;
  private reconciling = false;
  private unsubscribeModel: (() => void) | null = null;
  /** Transcriptions of whole recordings (`transcribeWav`) running now: they keep the model loaded too. */
  private busy = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (!engineHasLocalDictation()) return;
    this.unsubscribeModel = this.model.onChange((state) => {
      if (state.phase === "ready" && this.model.isTargetPath(state.path)) {
        this.reconcileUpgradedModel();
      }
    });
    this.model.scheduleBackground();
    // A host generation before this one may have left the model loaded (or a session open) in the
    // engine, which outlives it: adopt it, so it unloads on this one's idle timer.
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

  /** Someone is about to dictate (the pointer is on the microphone): load the model now, or fetch it first. */
  warm(): void {
    if (!engineHasLocalDictation() || !engine()) return;
    const state = this.model.current();
    if (state.phase !== "ready") {
      void this.model.ensure().catch(() => undefined);
      return;
    }
    if (!this.model.isTargetPath(state.path)) this.model.triggerBackgroundUpgrade();
    // Never call `dictation.load` while a live session or transcription owns the engine: replacing
    // a v1 model with v2 mid-recording would discard the active session in dictation.rs!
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
    // A dictation still recording is abandoned by a new one; one already stopped keeps its turn.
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
      // Whatever failed, the engine must not keep this session open in front of the next one.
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
    // The engine keeps the order it's sent things in: this cancel lands before any later session's start.
    if (session.startIssued) void engine()?.dictation.cancel(session.gen).catch(() => undefined);
    this.forget(session);
  }

  cancelOwnedBy(owner: number): void {
    for (const [id, session] of this.sessions) {
      if (session.owner === owner) this.cancel(id);
    }
  }

  async transcribeWav(wav: ArrayBuffer | Uint8Array, _locales: readonly string[]): Promise<OnDeviceTranscript> {
    if (!engineHasLocalDictation() || !engine()) {
      throw new LocalDictationError("Dictation on this computer needs a newer Stella engine.", "unsupported");
    }
    const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
    this.busy += 1;
    this.clearIdle();
    // Serialize with streaming sessions via `this.turn` so a model switch never drops an active session!
    let release: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.turn;
    this.turn = previous.then(() => done);
    // The engine reads the recording from a private file: a long one is more than its message queue takes.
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

  /** Cancels what's open and stops the download, waiting until it has let go of its files. */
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

  /** Runs when it's this session's turn: the model, the engine session, then the audio held so far. */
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
    // Cancelled while the start was on its way: its cancel went out before or after the start; send one
    // more after it, so the engine never keeps this session.
    if (!current()) {
      void api.dictation.cancel(session.gen).catch(() => undefined);
      return;
    }
    // Each held chunk is answered before the next goes, so a long backlog never overruns the engine's
    // queue; audio arriving meanwhile joins the end of it.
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

  /** Loads `file` into the engine. If `file` is the target v2 model and fails hash validation or
   * engine load while a v1 fallback is still present, invalidates the corrupt target and falls back
   * to v1 seamlessly so dictation stays working. */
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

  /** Once v2 is on disk alongside a superseded v1 file and nothing is actively dictating,
   * verify v2's SHA-256 and prove the engine loads v2 cleanly BEFORE deleting v1! */
  private reconcileUpgradedModel(): void {
    if (this.reconciling || !this.statusKnown || !this.model.hasTarget() || !this.model.hasSuperseded()) return;
    if (this.sessions.size > 0 || this.busy > 0 || this.loading) return;
    const api = engine();
    if (!api) return;
    const targetFile = this.model.targetPath();
    this.reconciling = true;
    void (async () => {
      try {
        // Re-check idle right before any engine swap
        if (this.sessions.size > 0 || this.busy > 0 || this.loading) return;
        const hashOk = await this.model.verifyTargetOnDisk();
        if (!hashOk) {
          await this.model.invalidateTarget("sha256 mismatch during upgrade reconcile");
          return;
        }
        if (this.sessions.size > 0 || this.busy > 0 || this.loading) return;
        // Prove the engine actually loads v2 cleanly (which also drops any resident v1 inside dictation.rs!)
        // BEFORE removing v1 from disk!
        if (this.loaded !== targetFile) {
          await this.load(targetFile);
          console.error("[local-dictation] switched engine from superseded v1 to verified v2");
          this.touch();
        }
        await this.model.removeSuperseded();
      } catch (error) {
        // If loading v2 failed, remove the bad v2 file and keep v1 intact so dictation never breaks!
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

  /** Unloads the model once nothing has used it for IDLE_UNLOAD_MS. */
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
