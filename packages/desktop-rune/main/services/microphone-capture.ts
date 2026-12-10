import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { resolveNativeHelperPath } from "../native-helper-path.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";
import { t } from "./i18n-service.js";

const HELPER = "mic_capture";
const FRAME_HEADER_BYTES = 9;
const FRAME_AUDIO = 1;
const FRAME_EVENT = 2;
const RESPAWN_BACKOFF_MS = 5_000;
// The helper is a live child process, which keeps an idle host from hibernating; with no capture for this long it
// exits, and the next prepare (window focus) or capture starts it again.
const IDLE_EXIT_MS = 60_000;
const MAX_HELD_BYTES = 60 * 32_000;

export type CaptureEvent =
  | { event: "live" }
  | { event: "signal" }
  | { event: "ended" }
  | { event: "failed"; message: string };

export type CaptureSink = {
  audio: (pcm: ArrayBuffer) => void;
  event: (event: CaptureEvent) => void;
};

type HelperChild = ChildProcessByStdio<Writable, Readable, null>;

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

type HelperEvent = { event?: unknown; ms?: unknown; message?: unknown };

export class MacHelperMicrophoneCapture {
  private child: HelperChild | null = null;
  private buffered: Buffer = Buffer.alloc(0);
  private generation = 0;
  private current: Capture | null = null;
  private retryAt = 0;
  private disposed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly isAllowed: () => boolean) {}

  get capturing(): boolean {
    return this.current !== null;
  }

  prepare(): boolean {
    return this.isAllowed() && this.ensureChild() !== null;
  }

  warm(): void {}

  open(id: string, unclaimedMs: number): boolean {
    if (this.current?.id === id) return true;
    if (!this.isAllowed()) return false;
    const child = this.ensureChild();
    if (!child) return false;
    this.abandonCurrent(t("desktop.microphone.anotherDictation"));
    this.cancelIdleExit();
    const capture: Capture = {
      id,
      generation: (this.generation += 1),
      sink: null,
      held: [],
      heldBytes: 0,
      heldEvents: [],
      closing: false,
      unclaimedTimer: setTimeout(() => this.discard(id), unclaimedMs),
    };
    this.current = capture;
    child.stdin.write(`start ${capture.generation}\n`);
    return true;
  }

  claim(id: string, sink: CaptureSink): boolean {
    const capture = this.current;
    if (!capture || capture.id !== id || capture.sink) return false;
    if (capture.unclaimedTimer) clearTimeout(capture.unclaimedTimer);
    capture.unclaimedTimer = null;
    capture.sink = sink;
    const events = capture.heldEvents.splice(0);
    const ended = events.filter((event) => event.event !== "live");
    if (events.length > ended.length) sink.event({ event: "live" });
    for (const pcm of capture.held.splice(0)) sink.audio(pcm);
    capture.heldBytes = 0;
    for (const event of ended) this.deliver(capture, event);
    return true;
  }

  close(id: string): void {
    const capture = this.current;
    if (!capture || capture.id !== id || capture.closing) return;
    capture.closing = true;
    this.child?.stdin.write(`stop ${capture.generation}\n`);
  }

  discard(id: string): void {
    const capture = this.current;
    if (!capture || capture.id !== id) return;
    capture.sink = null;
    this.forget(capture);
    this.child?.stdin.write(`stop ${capture.generation}\n`);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelIdleExit();
    const child = this.child;
    this.child = null;
    child?.stdin.end();
    child?.kill();
  }

  private forget(capture: Capture): void {
    if (capture.unclaimedTimer) clearTimeout(capture.unclaimedTimer);
    capture.unclaimedTimer = null;
    capture.held = [];
    if (this.current === capture) this.current = null;
    if (!this.current) this.scheduleIdleExit();
  }

  private cancelIdleExit(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleExit(): void {
    this.cancelIdleExit();
    if (!this.child || this.current) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const child = this.child;
      if (!child || this.current) return;
      this.child = null;
      child.stdin.end();
      child.kill();
    }, IDLE_EXIT_MS);
  }

  private abandonCurrent(message: string): void {
    const capture = this.current;
    if (!capture) return;
    this.forget(capture);
    capture.sink?.event({ event: "failed", message });
  }

  private deliver(capture: Capture, event: CaptureEvent): void {
    if (!capture.sink) {
      capture.heldEvents.push(event);
      return;
    }
    if (event.event !== "live") this.forget(capture);
    capture.sink.event(event);
  }

  private ensureChild(): HelperChild | null {
    if (this.child) return this.child;
    if (this.disposed || performance.now() < this.retryAt) return null;
    const helper = resolveNativeHelperPath(HELPER);
    if (!helper) return null;
    let child: HelperChild;
    try {
      child = spawn(helper, [], { stdio: ["pipe", "pipe", "ignore"] });
    } catch (error) {
      this.noteGone(null, (error as Error).message);
      return null;
    }
    this.child = child;
    this.buffered = Buffer.alloc(0);
    this.scheduleIdleExit();
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => this.onData(child, chunk));
    child.on("error", (error) => this.noteGone(child, error.message));
    child.on("exit", (code, signal) =>
      this.noteGone(child, `exited (${code ?? signal})`),
    );
    return child;
  }

  private noteGone(child: HelperChild | null, reason: string): void {
    if (child && this.child !== child) return;
    this.child = null;
    if (this.disposed) return;
    this.retryAt = performance.now() + RESPAWN_BACKOFF_MS;
    getFileLogger()?.process("native.mic-capture.gone", { reason });
    this.abandonCurrent(t("desktop.microphone.stopped"));
  }

  private onData(child: HelperChild, chunk: Buffer): void {
    if (this.child !== child) return;
    this.buffered =
      this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    for (;;) {
      if (this.buffered.length < FRAME_HEADER_BYTES) return;
      const end = FRAME_HEADER_BYTES + this.buffered.readUInt32LE(0);
      if (this.buffered.length < end) return;
      const type = this.buffered[4];
      const generation = this.buffered.readUInt32LE(5);
      const payload = this.buffered.subarray(FRAME_HEADER_BYTES, end);
      this.buffered = this.buffered.subarray(end);
      const capture = this.current;
      if (!capture || capture.generation !== generation) continue;
      if (type === FRAME_AUDIO) this.onAudio(capture, payload);
      else if (type === FRAME_EVENT) this.onEvent(capture, payload);
    }
  }

  private onAudio(capture: Capture, payload: Buffer): void {
    const pcm = new Uint8Array(payload).buffer;
    if (capture.sink) {
      capture.sink.audio(pcm);
      return;
    }
    if (capture.heldBytes + pcm.byteLength > MAX_HELD_BYTES) return;
    capture.held.push(pcm);
    capture.heldBytes += pcm.byteLength;
  }

  private onEvent(capture: Capture, payload: Buffer): void {
    let event: HelperEvent;
    try {
      event = JSON.parse(payload.toString("utf8")) as HelperEvent;
    } catch {
      return;
    }
    if (event.event === "live") {
      getFileLogger()?.process("native.mic-capture.live", { ms: event.ms });
      this.deliver(capture, { event: "live" });
    } else if (event.event === "ended") {
      this.deliver(capture, { event: "ended" });
    } else if (event.event === "failed") {
      const message =
        typeof event.message === "string" ? event.message : t("desktop.microphone.couldNotOpen");
      getFileLogger()?.process("native.mic-capture.failed", { message });
      this.deliver(capture, { event: "failed", message });
    }
  }
}
