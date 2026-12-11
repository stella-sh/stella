import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ShowStellaRecorderResult,
  ShowStellaRecorderStart,
} from "@stella/contracts/desktop/show-stella";
import { PcmRecording } from "@/features/dictation/services/pcm-recording";
import type { engine as BridgeEngine } from "../../../host/bridge";

const SAMPLE_RATE = 16_000;
const JPEG_QUALITY = 0.8;
const MAX_FRAME_RATE = 30;
const VIDEO_CHUNK_BYTES = 1 << 20;
const MAX_IN_FLIGHT_FRAMES = 4;

type CaptureFrame = { id: string; kind: "frame"; at: number; path: string };
type Host = {
  engine: typeof BridgeEngine;
  on: (t: "capture", fn: (event: CaptureFrame) => void) => () => void;
};

type ShowStellaApi = NonNullable<NonNullable<typeof window.desktop>["showStella"]>;

const host = () => (globalThis as { stella?: Host }).stella;

const toArrayBuffer = (data: Buffer): ArrayBuffer =>
  data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
    ? (data.buffer as ArrayBuffer)
    : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);

const readAndRemove = async (file: string): Promise<Buffer | null> => {
  try {
    return await fsp.readFile(file);
  } catch {
    return null;
  } finally {
    await fsp.unlink(file).catch(() => undefined);
  }
};

/** Show Stella's recorder on the engine: ScreenCaptureKit records the display (and, from macOS 15,
 *  the microphone) and hands over the MP4, periodic JPEG frames and 16 kHz PCM. */
export class ShowStellaRecorder {
  private readonly dir: string;
  private started = false;
  private stopping = false;
  private discarded = false;
  private off: (() => void) | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<ShowStellaRecorderResult> | null = null;
  private readonly frameQueue: CaptureFrame[] = [];
  private activeFrameReads = 0;
  private frameDrainWaiters: Array<() => void> = [];

  /** `api` is the overlay window's own `showStella` API: the main process takes recorder calls only from the overlay. */
  constructor(
    private readonly start: ShowStellaRecorderStart,
    private readonly api: ShowStellaApi | undefined = window.desktop?.showStella,
  ) {
    this.dir = path.join(tmpdir(), "stella-rune-capture", start.captureId);
  }

  async begin(): Promise<void> {
    if (this.stopping || this.discarded) return;
    if (this.startPromise) return this.startPromise;
    const promise = this.beginInternal().finally(() => {
      if (this.startPromise === promise) this.startPromise = null;
    });
    this.startPromise = promise;
    return promise;
  }

  private async beginInternal(): Promise<void> {
    const stella = host();
    if (!stella) throw new Error("This window can't record the screen.");
    const { captureId, display } = this.start;
    await fsp.rm(this.dir, { recursive: true, force: true });
    if (this.stopping || this.discarded) return;
    await fsp.mkdir(path.join(this.dir, "frames"), { recursive: true, mode: 0o700 });
    if (this.stopping || this.discarded) {
      await fsp.rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    this.off = stella.on("capture", (event) => {
      if (event.id === captureId && event.kind === "frame") this.forwardFrame(event);
    });
    const started = await stella.engine.capture.start({
      id: captureId,
      sourceId: this.start.sourceId,
      width: Math.round(display.width * display.scaleFactor),
      height: Math.round(display.height * display.scaleFactor),
      fps: MAX_FRAME_RATE,
      file: path.join(this.dir, "recording.mp4"),
      framesDir: path.join(this.dir, "frames"),
      frameIntervalMs: this.start.frameIntervalMs,
      frameEdge: this.start.frameEdge,
      jpegQuality: JPEG_QUALITY,
      microphone: this.start.microphone,
    }).catch(async (error: unknown) => {
      await this.cleanUp();
      throw error;
    });
    this.started = true;
    // If stop() was called while native capture.start was in flight, let stop() perform native
    // capture.stop() and cleanup after awaiting startPromise; do not fire recorderStarted.
    if (this.stopping || this.discarded) {
      if (!this.stopPromise) {
        await stella.engine.capture.stop(captureId).catch(() => undefined);
        this.started = false;
        await this.cleanUp();
      }
      return;
    }
    if (this.start.microphone && !started.microphone) {
      console.warn("[show-stella] no microphone: screen capture records it from macOS 15");
    }
    this.api?.recorderStarted({ captureId, atMs: Date.now() });
  }

  private forwardFrame(event: CaptureFrame): void {
    if (this.discarded) {
      void fsp.unlink(event.path).catch(() => undefined);
      return;
    }
    // Keep queued frame paths on disk and cap concurrent in-memory reads at MAX_IN_FLIGHT_FRAMES
    // so saturation bounds RAM without ever dropping an admitted frame on normal recording.
    this.frameQueue.push(event);
    this.pumpFrames();
  }

  private pumpFrames(): void {
    while (!this.discarded && this.activeFrameReads < MAX_IN_FLIGHT_FRAMES && this.frameQueue.length > 0) {
      const event = this.frameQueue.shift()!;
      this.activeFrameReads += 1;
      void readAndRemove(event.path)
        .then((data) => {
          if (!data || data.byteLength === 0 || this.discarded) return;
          const t = Math.max(0, Math.round(event.at - this.start.startedAtMs));
          this.api?.sendFrame({ captureId: this.start.captureId, t, jpeg: toArrayBuffer(data) });
        })
        .finally(() => {
          this.activeFrameReads -= 1;
          this.pumpFrames();
          this.resolveFrameDrainIfIdle();
        });
    }
    this.resolveFrameDrainIfIdle();
  }

  private resolveFrameDrainIfIdle(): void {
    if (this.activeFrameReads === 0 && (this.discarded || this.frameQueue.length === 0)) {
      const waiters = this.frameDrainWaiters;
      this.frameDrainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private drainFrames(): Promise<void> {
    if (this.activeFrameReads === 0 && (this.discarded || this.frameQueue.length === 0)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.frameDrainWaiters.push(resolve);
      this.pumpFrames();
    });
  }

  private async sendVideo(file: string, mimeType: string): Promise<{ ok: boolean; error?: string }> {
    let handle: fsp.FileHandle | null = null;
    try {
      handle = await fsp.open(file, "r");
      const { size: expectedBytes } = await handle.stat();
      if (expectedBytes <= 0) return { ok: false };
      let totalBytesRead = 0;
      for (;;) {
        if (this.discarded) return { ok: false, error: "discarded" };
        const buf = Buffer.allocUnsafe(VIDEO_CHUNK_BYTES);
        const { bytesRead } = await handle.read(buf, 0, VIDEO_CHUNK_BYTES, null);
        if (bytesRead <= 0) break;
        const chunk =
          bytesRead === buf.byteLength && buf.byteOffset === 0
            ? (buf.buffer as ArrayBuffer)
            : (buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) as ArrayBuffer);
        this.api?.sendVideoChunk({ captureId: this.start.captureId, chunk, mimeType });
        totalBytesRead += bytesRead;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (totalBytesRead !== expectedBytes) {
        return { ok: false, error: `video truncated (${totalBytesRead}/${expectedBytes} bytes)` };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error)?.message ?? "video read failed" };
    } finally {
      await handle?.close().catch(() => undefined);
      await fsp.unlink(file).catch(() => undefined);
    }
  }

  private async wavOf(file: string, startedAt: number | null): Promise<ArrayBuffer | null> {
    const data = await readAndRemove(file);
    if (!data || data.byteLength < 2) return null;
    const pcm = new PcmRecording();
    const lead = Math.max(0, Math.round((((startedAt ?? this.start.startedAtMs) - this.start.startedAtMs) * SAMPLE_RATE) / 1000));
    if (lead > 0) pcm.append(new Int16Array(lead));
    const samples =
      data.byteOffset % 2 === 0
        ? new Int16Array(data.buffer, data.byteOffset, data.byteLength >> 1)
        : new Int16Array(toArrayBuffer(data), 0, data.byteLength >> 1);
    pcm.append(samples);
    return pcm.sampleCount > 0 ? pcm.toWav() : null;
  }

  private async cleanUp(): Promise<void> {
    this.off?.();
    this.off = null;
    if (this.discarded) {
      this.frameQueue.length = 0;
    }
    await this.drainFrames();
    await fsp.rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  stop(options?: { discard?: boolean }): Promise<ShowStellaRecorderResult> {
    if (options?.discard) {
      this.discarded = true;
      this.frameQueue.length = 0;
      this.off?.();
      this.off = null;
      this.resolveFrameDrainIfIdle();
    }
    this.stopping = true;
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopInternal();
    return this.stopPromise;
  }

  private async stopInternal(): Promise<ShowStellaRecorderResult> {
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    let wav: ArrayBuffer | null = null;
    let videoMimeType: string | null = null;
    let stopError: string | undefined;
    const stella = host();
    if (stella && this.started) {
      try {
        const out = await stella.engine.capture.stop(this.start.captureId);
        this.started = false;
        // Unsubscribe only after native capture.stop finishes so final frames are still admitted.
        this.off?.();
        this.off = null;
        if (!this.discarded) {
          await this.drainFrames();
          const mimeType = out.mimeType ?? "video/mp4";
          if (out.file) {
            const videoResult = await this.sendVideo(out.file, mimeType);
            if (videoResult.ok) videoMimeType = mimeType;
            else if (videoResult.error) {
              console.warn("[show-stella] video transfer incomplete:", videoResult.error);
              stopError = videoResult.error;
            }
          }
          if (out.pcm) wav = await this.wavOf(out.pcm, out.pcmStartAt);
        }
      } catch (error) {
        this.started = false;
        stopError = (error as Error)?.message ?? "stop failed";
        console.warn("[show-stella] the recording didn't finish:", stopError);
      }
    }
    await this.cleanUp();
    return {
      captureId: this.start.captureId,
      wav,
      videoMimeType,
      ...(stopError ? { error: stopError } : {}),
    };
  }
}
