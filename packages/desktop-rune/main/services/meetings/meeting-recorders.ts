// Where a meeting's sound comes from, on each system. Both streams are recorded on this computer,
// with no bot joining the call: the microphone (what the person says) and what the computer plays
// (everyone else on the call). Either can be missing (no permission, no device); the recording goes on
// with what there is.
//
// - Linux: PipeWire's `pw-record` (or PulseAudio's `parec`) for the default input, and the default
//   output's monitor for what plays.
// - macOS and Windows: the `meeting_capture` helper (ScreenCaptureKit / WASAPI loopback plus the
//   microphone), which writes short WAV segments into the meeting's folder; they are read as they
//   close and removed.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { testMicrophone, type MicEvent } from "../../../host/services/test-microphone.ts";
import { MeetingCaptureController } from "../meeting-capture-controller.js";
import { decodeWav, RATE, toMono16k } from "./meeting-audio.js";
import type { StreamName } from "./meeting-chunker.js";

export type RecorderSink = {
  audio(stream: StreamName, pcm: Int16Array, atMs: number): void;
  /** A stream stopped by itself mid-meeting (its device went away). */
  lost(stream: StreamName, message: string): void;
};

export type RecorderStart = { mic: boolean; system: boolean; reason?: string };

export interface MeetingRecorder {
  start(sessionId: string, sessionDir: string): Promise<RecorderStart>;
  setPaused(paused: boolean): Promise<void>;
  /** Resolves once every sample recorded before the stop has been handed to the sink. */
  stop(): Promise<void>;
}

/** How long a stream may take to deliver its first sound before it counts as unavailable. */
const FIRST_AUDIO_MS = 3_000;

const which = (command: string): boolean => {
  if (process.platform === "win32") return false;
  const result = spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
  return result.status === 0;
};

/** Turns a byte stream of s16le into timed 16 kHz samples. */
class PcmClock {
  private carry: Buffer | null = null;
  private baseMs = 0;
  private samples = 0;

  reset(): void {
    this.carry = null;
    this.baseMs = Date.now();
    this.samples = 0;
  }

  take(chunk: Buffer): { pcm: Int16Array; atMs: number } | null {
    let bytes = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
    const usable = bytes.length - (bytes.length % 2);
    this.carry = usable < bytes.length ? Buffer.from(bytes.subarray(usable)) : null;
    if (usable === 0) return null;
    bytes = bytes.subarray(0, usable);
    const pcm = new Int16Array(usable / 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 2);
    if (this.samples === 0 && this.baseMs === 0) this.baseMs = Date.now() - (pcm.length / RATE) * 1000;
    const atMs = this.baseMs + (this.samples / RATE) * 1000;
    this.samples += pcm.length;
    return { pcm, atMs };
  }
}

type LinuxStream = {
  name: StreamName;
  child: ChildProcess | null;
  clock: PcmClock;
  live: boolean;
  stopping: boolean;
  exited: Promise<void>;
};

export class LinuxMeetingRecorder implements MeetingRecorder {
  private streams: LinuxStream[] = [];
  private paused = false;
  private testMic: ReturnType<typeof testMicrophone> = null;
  private testGen = 0;

  constructor(private readonly sink: RecorderSink) {}

  private command(stream: StreamName): { file: string; args: string[] } | null {
    const target = process.env[stream === "mic" ? "STELLA_MEETING_MIC_TARGET" : "STELLA_MEETING_SYSTEM_TARGET"]?.trim();
    const description = stream === "mic" ? "Stella meeting notes (microphone)" : "Stella meeting notes (computer sound)";
    if (which("pw-record")) {
      const props = [`node.description = "${description}"`, "node.dont-reconnect = true"];
      // What plays comes from the default output's monitor; a named target (a proof's source) is read as it is.
      if (stream === "system" && !target) props.push("stream.capture.sink = true");
      // Computer sound or a named source that isn't there must fail, never fall back to the microphone.
      if (stream === "system" || target) props.push("node.dont-fallback = true");
      const args = ["--raw", "--rate", String(RATE), "--channels", "1", "--format", "s16", "--media-category", "Capture", "-P", `{ ${props.join(", ")} }`];
      if (target) args.push("--target", target);
      args.push("-");
      return { file: "pw-record", args };
    }
    if (which("parec")) {
      const device = target || (stream === "mic" ? "@DEFAULT_SOURCE@" : "@DEFAULT_MONITOR@");
      return { file: "parec", args: ["--raw", "--format=s16le", `--rate=${RATE}`, "--channels=1", "--latency-msec=100", `--client-name=${description}`, "-d", device] };
    }
    return null;
  }

  private startTestMic(): Promise<boolean> {
    const mic = this.testMic;
    if (!mic) return Promise.resolve(false);
    const clock = new PcmClock();
    clock.reset();
    this.testGen += 1;
    const gen = this.testGen;
    mic.listen((event: MicEvent) => {
      if (event.gen !== gen || event.kind !== "audio" || !event.pcm || this.paused) return;
      const taken = clock.take(Buffer.from(event.pcm, "base64"));
      if (taken) this.sink.audio("mic", taken.pcm, taken.atMs);
    });
    mic.start(gen);
    return Promise.resolve(true);
  }

  private startStream(name: StreamName): Promise<boolean> {
    const command = this.command(name);
    if (!command) return Promise.resolve(false);
    // PIPEWIRE_NODE (a test copy's own sink) would override the stream's target: the microphone and a
    // named target ignore it; computer sound without a target keeps it, so a test copy hears its own sink.
    const env = { ...process.env };
    const named = process.env[name === "mic" ? "STELLA_MEETING_MIC_TARGET" : "STELLA_MEETING_SYSTEM_TARGET"]?.trim();
    if (name === "mic" || named) delete env.PIPEWIRE_NODE;
    const child = spawn(command.file, command.args, { stdio: ["ignore", "pipe", "ignore"], env });
    const clock = new PcmClock();
    let resolveExit!: () => void;
    const stream: LinuxStream = { name, child, clock, live: false, stopping: false, exited: new Promise((resolve) => (resolveExit = resolve)) };
    this.streams.push(stream);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (stream.live) return;
        child.kill("SIGTERM");
        resolve(false);
      }, FIRST_AUDIO_MS);
      child.stdout!.on("data", (chunk: Buffer) => {
        if (!stream.live) {
          stream.live = true;
          clock.reset();
          clearTimeout(timer);
          resolve(true);
        }
        if (this.paused) return;
        const taken = clock.take(chunk);
        if (taken) this.sink.audio(name, taken.pcm, taken.atMs);
      });
      const done = (message: string) => {
        clearTimeout(timer);
        stream.child = null;
        resolveExit();
        if (!stream.live) resolve(false);
        else if (!stream.stopping) this.sink.lost(name, message);
      };
      child.on("error", (error) => done(error.message));
      child.on("exit", (code, signal) => done(`${command.file} ended (${signal ?? code})`));
    });
  }

  async start(): Promise<RecorderStart> {
    this.paused = false;
    this.testMic = testMicrophone();
    const [mic, system] = await Promise.all([this.testMic ? this.startTestMic() : this.startStream("mic"), this.startStream("system")]);
    this.streams = this.streams.filter((stream) => stream.live);
    if (!mic && !system) {
      return { mic, system, reason: this.command("mic") ? "no-audio" : "no-recorder" };
    }
    return { mic, system };
  }

  async setPaused(paused: boolean): Promise<void> {
    this.paused = paused;
    if (!paused) for (const stream of this.streams) stream.clock.reset();
  }

  async stop(): Promise<void> {
    if (this.testMic) this.testMic.stop(this.testGen);
    this.testMic = null;
    const streams = this.streams;
    this.streams = [];
    for (const stream of streams) {
      stream.stopping = true;
      stream.child?.kill("SIGINT");
    }
    // pw-record flushes and exits on SIGINT; one that doesn't is ended.
    await Promise.all(
      streams.map((stream) =>
        Promise.race([stream.exited, new Promise<void>((resolve) => setTimeout(resolve, 1_500))]).then(() => {
          stream.child?.kill("SIGKILL");
        }),
      ),
    );
  }
}

type SegmentEntry = { stream?: string; file?: string; startedAtMs?: number; endedAtMs?: number };

/**
 * The helper keeps each stream wall-clock aligned by writing silence for time that brought no audio,
 * measured from the stream's start. Time from before a segment opened (computer sound that went quiet
 * across a segment's end, or a pause) lands at the start of the next segment, around its first sound,
 * so that segment holds more audio than it spans and everything in it would be heard late. That
 * borrowed silence is dropped, so the segment's audio starts when the segment did.
 */
const withoutBorrowedSilence = (pcm: Int16Array, startedAtMs: number, endedAtMs: number | undefined): Int16Array => {
  if (typeof endedAtMs !== "number" || endedAtMs <= startedAtMs) return pcm;
  let excess = pcm.length - Math.ceil(((endedAtMs - startedAtMs) * RATE) / 1000);
  // Packets arrive a little early or late; only a real surplus is silence from before.
  if (excess < RATE / 4) return pcm;
  const out = new Int16Array(pcm.length);
  let kept = 0;
  for (const sample of pcm) {
    if (sample === 0 && excess > 0) {
      excess--;
      continue;
    }
    out[kept++] = sample;
  }
  return out.subarray(0, kept);
};

/** macOS and Windows: the native helper records; its closed segments are read and removed. */
export class HelperMeetingRecorder implements MeetingRecorder {
  private controller: MeetingCaptureController;
  private dir: string | null = null;
  private readLines = 0;
  private poll: ReturnType<typeof setInterval> | null = null;
  private reading: Promise<void> = Promise.resolve();

  constructor(
    stellaDataDir: string,
    private readonly sink: RecorderSink,
    existing: MeetingCaptureController | null,
  ) {
    this.controller = existing ?? new MeetingCaptureController(stellaDataDir);
  }

  get captureController(): MeetingCaptureController {
    return this.controller;
  }

  async start(sessionId: string, sessionDir: string): Promise<RecorderStart> {
    this.dir = sessionDir;
    this.readLines = 0;
    const started = await this.controller.start({ sessionId, segmentSeconds: 4 });
    if (!started.ok) return { mic: false, system: false, reason: started.reason ?? "start-failed" };
    if (started.dir) this.dir = started.dir;
    this.poll = setInterval(() => this.drain(), 1_000);
    return { mic: started.mic === true, system: started.system === true };
  }

  async setPaused(paused: boolean): Promise<void> {
    const ok = paused ? await this.controller.pause() : await this.controller.resume();
    this.drain();
    if (!ok) throw new Error(paused ? "The recording couldn't pause." : "The recording couldn't resume.");
  }

  async stop(): Promise<void> {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    await this.controller.stop().catch(() => null);
    // The helper runs only while recording: once it has stopped (or didn't confirm the stop, so it
    // can't go on recording) it quits, and the next recording starts it again.
    await this.controller.shutdown().catch(() => undefined);
    this.drain();
    await this.reading;
  }

  private drain(): void {
    this.reading = this.reading.then(() => this.readSegments()).catch((error) => {
      console.warn("[meetings] reading the recording failed:", (error as Error).message);
    });
  }

  private async readSegments(): Promise<void> {
    const dir = this.dir;
    if (!dir) return;
    const log = path.join(dir, "segments.jsonl");
    if (!existsSync(log)) return;
    const lines = (await fs.readFile(log, "utf8")).split("\n").filter((line) => line.trim());
    for (; this.readLines < lines.length; this.readLines++) {
      let entry: SegmentEntry;
      try {
        entry = JSON.parse(lines[this.readLines]!) as SegmentEntry;
      } catch {
        continue;
      }
      const stream = entry.stream === "system" ? "system" : entry.stream === "mic" ? "mic" : null;
      if (!stream || !entry.file || typeof entry.startedAtMs !== "number") continue;
      const file = path.join(dir, stream, path.basename(entry.file));
      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes) continue;
      const wav = decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      if (wav && wav.samples.length > 0) this.sink.audio(stream, withoutBorrowedSilence(toMono16k(wav), entry.startedAtMs, entry.endedAtMs), entry.startedAtMs);
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
  }
}

export const meetingRecorderAvailable = (): boolean => {
  if (process.platform === "linux") return Boolean(process.env.RUNE_TEST_MIC && process.env.RUNE_TEST_MIC !== "real") || which("pw-record") || which("parec");
  return process.platform === "darwin" || process.platform === "win32";
};
