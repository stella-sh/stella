// The dictation microphone. main/services/microphone-capture.ts streams the mic
// through the macOS-only `mic_capture` helper; on Linux and Windows the engine captures the
// default input (engine/src/mic.rs) in the same format, so a dictation opens no WebView. macOS
// keeps that helper. Besides the audio, the engine reports `signal` once the device delivered
// sound, which tells a working microphone from one the system mutes (zeros) sooner than the
// 16-bit audio can: a Windows laptop array's effects chain hands over sound below one 16-bit step
// for its first ~0.6 s.

import { MacHelperMicrophoneCapture, type CaptureEvent, type CaptureSink } from "../../main/services/microphone-capture";
import { engine, onEngine } from "../platform/engine";
import { testMicrophone, type MicEvent, type MicSource } from "./test-microphone";

const MAX_HELD_BYTES = 60 * 32_000;

/** Whether the running engine opens the input ahead of a start (`mic.prepare`); older engines don't know it. */
const enginePreparesMic = () => (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("mic-prepare");

/** What a capture reports before its end: they replay to a window that claims it late. */
const progress = (event: CaptureEvent) => event.event === "live" || event.event === "signal";

type Capture = {
  id: string;
  generation: number;
  sink: CaptureSink | null;
  held: ArrayBuffer[];
  heldBytes: number;
  heldEvents: CaptureEvent[];
  closing: boolean;
  unclaimedTimer: ReturnType<typeof setTimeout> | null;
};

/**
 * Generations are numbered across every capture in this process, and one capture holds the engine's microphone at a
 * time: dictation and a view's recording each have a MicrophoneCapture, and the engine's `mic.start` ends whatever
 * else it captured, so the one that held it hears that it lost it.
 */
let lastGeneration = 0;
let holder: MicrophoneCapture | null = null;

export class MicrophoneCapture {
  private current: Capture | null = null;
  private listening = false;
  /** A test copy's stand-in microphone (test-microphone.ts); it replaces the device on every platform. */
  private readonly test: MicSource | null = testMicrophone();

  constructor(private readonly isAllowed: () => boolean) {
    // A stand-in is always allowed, so dictation never falls back to a page that opens a real device.
    if (this.test) {
      this.isAllowed = () => true;
      return;
    }
    if (process.platform === "darwin") return new MacHelperMicrophoneCapture(isAllowed) as unknown as MicrophoneCapture;
  }

  prepare(): boolean {
    return this.isAllowed() && this.mic() !== null;
  }

  /** A dictation is likely soon (the pointer is on the microphone button): the engine opens the
   * input now, unstarted, so the press doesn't wait for the device (~0.8 s for a Windows laptop's
   * array after it sat idle). */
  warm(): void {
    if (this.test || this.current || !this.isAllowed() || !enginePreparesMic()) return;
    engine()?.mic.prepare();
  }

  open(id: string, unclaimedMs: number): boolean {
    if (this.current?.id === id) return true;
    const mic = this.mic();
    if (!mic || !this.isAllowed()) return false;
    this.listen();
    this.abandonCurrent("Another dictation started.");
    if (holder && holder !== this) holder.abandonCurrent("Something else in Stella started using the microphone.");
    holder = this;
    const capture: Capture = {
      id,
      generation: (lastGeneration += 1),
      sink: null,
      held: [],
      heldBytes: 0,
      heldEvents: [],
      closing: false,
      unclaimedTimer: setTimeout(() => this.discard(id), unclaimedMs),
    };
    this.current = capture;
    mic.start(capture.generation);
    return true;
  }

  claim(id: string, sink: CaptureSink): boolean {
    const capture = this.current;
    if (!capture || capture.id !== id || capture.sink) return false;
    if (capture.unclaimedTimer) clearTimeout(capture.unclaimedTimer);
    capture.unclaimedTimer = null;
    capture.sink = sink;
    const events = capture.heldEvents.splice(0);
    if (events.some((event) => event.event === "live")) sink.event({ event: "live" });
    for (const pcm of capture.held.splice(0)) sink.audio(pcm);
    capture.heldBytes = 0;
    if (events.some((event) => event.event === "signal")) sink.event({ event: "signal" });
    for (const event of events) if (!progress(event)) this.deliver(capture, event);
    return true;
  }

  close(id: string): void {
    const capture = this.current;
    if (!capture || capture.id !== id || capture.closing) return;
    capture.closing = true;
    this.mic()?.stop(capture.generation);
  }

  discard(id: string): void {
    const capture = this.current;
    if (!capture || capture.id !== id) return;
    capture.sink = null;
    this.forget(capture);
    this.mic()?.stop(capture.generation);
  }

  dispose(): void {
    const capture = this.current;
    if (!capture) return;
    this.forget(capture);
    this.mic()?.stop(capture.generation);
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    if (this.test) this.test.listen((event) => this.onEvent(event));
    else onEngine("mic", (event) => this.onEvent(event));
  }

  private mic(): Pick<MicSource, "start" | "stop"> | null {
    return this.test ?? engine()?.mic ?? null;
  }

  private forget(capture: Capture): void {
    if (capture.unclaimedTimer) clearTimeout(capture.unclaimedTimer);
    capture.unclaimedTimer = null;
    capture.held = [];
    if (this.current === capture) this.current = null;
  }

  private abandonCurrent(message: string): void {
    const capture = this.current;
    if (!capture) return;
    this.forget(capture);
    this.mic()?.stop(capture.generation);
    capture.sink?.event({ event: "failed", message });
  }

  private deliver(capture: Capture, event: CaptureEvent): void {
    if (!capture.sink) {
      capture.heldEvents.push(event);
      return;
    }
    if (!progress(event)) this.forget(capture);
    capture.sink.event(event);
  }

  private onEvent(event: MicEvent): void {
    const capture = this.current;
    if (!capture || capture.generation !== event.gen) return;
    if (event.kind === "audio" && event.pcm) this.onAudio(capture, Buffer.from(event.pcm, "base64"));
    else if (event.kind === "live" || event.kind === "signal" || event.kind === "ended") this.deliver(capture, { event: event.kind });
    else if (event.kind === "failed") this.deliver(capture, { event: "failed", message: event.message ?? "The microphone could not be opened." });
  }

  private onAudio(capture: Capture, payload: Buffer): void {
    const pcm =
      payload.byteOffset === 0 && payload.byteLength === payload.buffer.byteLength
        ? (payload.buffer as ArrayBuffer)
        : (payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer);
    if (capture.sink) {
      capture.sink.audio(pcm);
      return;
    }
    if (capture.heldBytes + pcm.byteLength > MAX_HELD_BYTES) return;
    capture.held.push(pcm);
    capture.heldBytes += pcm.byteLength;
  }
}
