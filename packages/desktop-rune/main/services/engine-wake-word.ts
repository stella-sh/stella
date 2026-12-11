// "Hey Stella" in the engine (engine/src/wake.rs, feature `wake-word`): the engine listens on the
// default microphone and runs the wake word there, so audio never crosses to this process; it
// reports only `listening`, `wake` and `failed`. Same controls as the older `wakeword_listener`
// helper (wakeword-service.ts), which engines without the feature still use on macOS and Windows.

import { getFileLogger } from "@stella/node-shared/observability/file-logger";
import { engine, onEngine } from "../../host/platform/engine.ts";
import { discardWakeModels, ensureWakeModels } from "./wake-word-model.js";

export const engineHasWakeWord = (): boolean =>
  (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("wake-word");

type Options = {
  onWake: (event: { score: number }) => void;
};

/** Listener generations are numbered across every host generation in this process. */
const generations = ((globalThis as Record<symbol, unknown>)[Symbol.for("stella.wakeWord.generation")] ??= { last: 0 }) as { last: number };

export class EngineWakeWord {
  private enabled = false;
  private paused = false;
  private disposed = false;
  private generation: number | null = null;
  private models: Promise<{ stage1: string; stage2: string }> | null = null;
  /** The models' download for this time the wake word is on: turning it off or disposing aborts it (a pause doesn't). */
  private downloads: AbortController | null = null;
  /** Damaged-model downloads again in a row; a model that keeps failing to load stops the retries. */
  private reloads = 0;
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: Options) {
    this.unsubscribe = onEngine("wake", (event) => this.onEvent(event));
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) this.abortDownloads();
    this.sync();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.sync();
  }

  /** After a sleep: the microphone may be another one now. */
  restart(): void {
    this.stop();
    this.sync();
  }

  dispose(): void {
    this.disposed = true;
    this.abortDownloads();
    this.stop();
    this.unsubscribe();
  }

  private abortDownloads(): void {
    this.downloads?.abort();
    this.downloads = null;
    this.models = null;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
  }

  private get wanted(): boolean {
    return this.enabled && !this.paused && !this.disposed;
  }

  private sync(): void {
    if (!this.wanted) {
      this.stop();
      return;
    }
    if (this.generation !== null) return;
    const generation = (generations.last += 1);
    this.generation = generation;
    if (!this.models) {
      this.downloads = new AbortController();
      this.models = ensureWakeModels(this.downloads.signal);
    }
    const models = this.models;
    void models.then(
      (models) => {
        // Paused, turned off or restarted while the models came.
        if (this.generation !== generation || !this.wanted) return;
        // A test copy hears its stand-in microphone, never a device (host/services/test-microphone.ts).
        const test = process.env.RUNE_TEST_MIC?.trim();
        engine()?.wake.start({ gen: generation, ...models, ...(test && test !== "real" ? { testMic: test } : {}) });
      },
      (error) => {
        if (this.models === models) this.models = null;
        if (this.generation === generation) this.generation = null;
        if (this.disposed || !this.enabled) return;
        getFileLogger()?.warn("wake-word.unavailable", { error: error instanceof Error ? error.message : String(error) });
      },
    );
  }

  private stop(): void {
    const generation = this.generation;
    if (generation === null) return;
    this.generation = null;
    engine()?.wake.stop(generation);
  }

  private onEvent(event: { gen: number; kind: string; score?: number; device?: string; isa?: string; message?: string }): void {
    if (event.gen !== this.generation) return;
    if (event.kind === "wake") {
      getFileLogger()?.process("wake-word.heard", { score: event.score });
      console.log(`[wake-word] heard "Hey Stella" (score=${(event.score ?? 0).toFixed(3)})`);
      try {
        this.options.onWake({ score: event.score ?? 0 });
      } catch (error) {
        console.warn("[wake-word] onWake threw:", error);
      }
    } else if (event.kind === "listening") {
      this.reloads = 0;
      getFileLogger()?.process("wake-word.listening", { device: event.device, isa: event.isa });
    } else if (event.kind === "failed") {
      getFileLogger()?.warn("wake-word.failed", { message: event.message });
      console.warn(`[wake-word] ${event.message}`);
      // The listener ended without a model (a microphone failure keeps it running and retrying):
      // fetch the models again and start over, a few times at most.
      if (event.message?.startsWith("The wake word model") && this.reloads < 3) {
        this.reloads += 1;
        this.generation = null;
        this.models = null;
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null;
          void discardWakeModels().catch(() => undefined).then(() => this.sync());
        }, 5_000);
      }
    }
  }
}