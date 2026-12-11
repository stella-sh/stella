// Recording from the microphone (`stella.record()`), the same on every host: a recording is one `record` call that
// stays open while it runs, its progress carrying the live level (for a waveform) and its time, and that resolves
// with the finished audio, a 16 kHz mono WAV, which the view plays in <Audio>, keeps, saves, writes into a folder or
// transcribes. `record.control` pauses, resumes, stops or cancels it. A host brings its microphone (16 kHz mono
// signed 16-bit PCM, the format Stella's dictation already captures) and where the audio goes while it records.
import { dictationLevelFromRms } from "@stella/contracts/dictation-waveform";
import type { ViewCapabilities, ViewCallContext } from "./session";

export const RECORDING = {
  /** Samples a second: what every Stella microphone captures, and what transcription takes. */
  rate: 16_000,
  /** How often the view hears the level while it records. */
  levelMs: 50,
  /** Longest recording, unless the view asks for a shorter one. */
  maxSeconds: 4 * 60 * 60,
} as const;

const BYTES_PER_MS = (RECORDING.rate * 2) / 1000;

/** The 44-byte header of a WAV file holding `dataBytes` of 16-bit PCM. */
export function wavHeader(dataBytes: number, rate: number = RECORDING.rate, channels = 1): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) header[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  return header;
}

/** The microphone as a host gives it: 16 kHz mono s16le chunks. */
export type RecordingMic = {
  /** Opens it; resolves once audio flows, rejects with what the view should read when it can't. */
  start(handlers: { audio(chunk: Uint8Array): void; failed(message: string): void }): Promise<void>;
  /** Closes it; resolves once what it captured before the stop has reached `audio`. */
  stop(): Promise<void>;
};

/** Where one recording's audio goes while it records. */
export type RecordingSink = {
  write(chunk: Uint8Array): void;
  /** The audio is complete: resolves with the file as it crosses into the view (a picked file's reply plus `src` and `duration`). */
  finish(info: { bytes: number; seconds: number; name: string }): Promise<unknown>;
  discard(): void;
};

export type RecordingHost = {
  /** The microphone, or null with why not (`unavailable`). */
  mic(context: ViewCallContext): RecordingMic | null;
  unavailable?: string;
  sink(viewId: string): RecordingSink;
};

type Active = {
  id: string;
  viewId: string;
  mic: RecordingMic;
  sink: RecordingSink | null;
  pending: Uint8Array[];
  state: "starting" | "recording" | "paused" | "stopping" | "done";
  /** While a stop waits for the microphone: the audio it still hands over belongs to the recording. */
  draining: boolean;
  bytes: number;
  maxBytes: number;
  name: string;
  progress: (value: unknown) => void;
  window: { sum: number; samples: number };
  settle: (value: unknown) => void;
  fail: (error: Error) => void;
};

const two = (n: number) => String(n).padStart(2, "0");
const recordingName = (at: Date) => `Recording ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} at ${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}.wav`;

/**
 * `record` and `record.control` for a host, with one recording at a time (a computer has one microphone stream
 * here): `closeView` cancels the one a closing view left running.
 */
export function createViewRecorders(host: RecordingHost): { capabilities: ViewCapabilities; closeView(viewId: string): void; stopView(viewId: string): void } {
  let active: Active | null = null;
  const windowSamples = (RECORDING.rate * RECORDING.levelMs) / 1000;

  const take = (rec: Active, chunk: Uint8Array) => {
    // Audio from before the start resolved goes in (pending), and what a stop drains; a pause drops what it hears.
    if (!(rec.state === "recording" || rec.state === "starting" || (rec.state === "stopping" && rec.draining))) return;
    let usable = chunk.byteLength - (chunk.byteLength % 2);
    if (rec.bytes + usable > rec.maxBytes) usable = rec.maxBytes - rec.bytes;
    if (usable <= 0) return;
    const part = usable === chunk.byteLength ? chunk : chunk.subarray(0, usable);
    if (rec.sink) {
      try {
        rec.sink.write(part);
      } catch (error) {
        void end(rec, "stop", `The recording couldn't be written (${error instanceof Error ? error.message : String(error)}); what was recorded until then is here`);
        return;
      }
    } else rec.pending.push(part.slice());
    rec.bytes += usable;
    const view = new DataView(part.buffer, part.byteOffset, part.byteLength);
    for (let i = 0; i + 1 < usable; i += 2) {
      const v = view.getInt16(i, true) / 32768;
      rec.window.sum += v * v;
      if (++rec.window.samples >= windowSamples) {
        const level = dictationLevelFromRms(Math.sqrt(rec.window.sum / rec.window.samples));
        rec.window.sum = 0;
        rec.window.samples = 0;
        rec.progress({ level: Math.round(level * 1000) / 1000, ms: Math.round(rec.bytes / BYTES_PER_MS) });
      }
    }
    if (rec.bytes >= rec.maxBytes && rec.state === "recording") void end(rec, "stop");
  };

  /** Ends a recording whose start went wrong after the microphone opened: closes it and frees the slot. */
  const abandon = async (rec: Active) => {
    rec.state = "done";
    rec.pending.length = 0;
    await rec.mic.stop().catch(() => undefined);
    if (active === rec) active = null;
  };

  const end = async (rec: Active, how: "stop" | "cancel", interrupted?: string) => {
    if (rec.state === "stopping" || rec.state === "done") return;
    const was = rec.state;
    rec.state = "stopping";
    // A recording ended while its microphone still opens: the start closes it once it is open (record below).
    if (was === "starting") {
      rec.pending.length = 0;
      rec.state = "done";
      return rec.settle(null);
    }
    rec.draining = how === "stop" && was === "recording";
    try {
      await rec.mic.stop().catch(() => undefined);
    } finally {
      rec.draining = false;
      if (active === rec) active = null;
      rec.state = "done";
    }
    const sink = rec.sink;
    if (!sink) return rec.fail(new Error(interrupted ?? "Nothing was recorded"));
    if (how === "cancel" || rec.bytes === 0) {
      sink.discard();
      if (how === "cancel") return rec.settle(null);
      return rec.fail(new Error(interrupted ?? "Nothing was recorded"));
    }
    try {
      const reply = (await sink.finish({ bytes: rec.bytes, seconds: Math.round(rec.bytes / BYTES_PER_MS) / 1000, name: rec.name })) as Record<string, unknown>;
      rec.settle(interrupted ? { ...reply, interrupted } : reply);
    } catch (error) {
      rec.fail(error instanceof Error ? error : new Error(String(error)));
    }
  };

  return {
    capabilities: {
      record: async ([options], context) => {
        if (active && active.viewId !== context.viewId) throw new Error("Another view is recording: stop it first");
        // The same view again (its source changed, or it lost its recorder): the old recording stops first, and its
        // audio goes to whoever still waits for it.
        if (active) await end(active, "stop");
        if (active) throw new Error("This view is already recording");
        const mic = host.mic(context);
        if (!mic) throw new Error(host.unavailable ?? "There's no microphone here");
        const o = (options && typeof options === "object" ? options : {}) as { maxSeconds?: unknown };
        const maxSeconds = Number(o.maxSeconds);
        const seconds = Number.isFinite(maxSeconds) && maxSeconds > 0 ? Math.max(1, Math.min(RECORDING.maxSeconds, maxSeconds)) : RECORDING.maxSeconds;
        let settle!: (value: unknown) => void;
        let fail!: (error: Error) => void;
        const done = new Promise<unknown>((resolve, reject) => {
          settle = resolve;
          fail = reject;
        });
        const rec: Active = {
          id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
          viewId: context.viewId,
          mic,
          sink: null,
          pending: [],
          state: "starting",
          draining: false,
          bytes: 0,
          maxBytes: Math.floor(seconds * RECORDING.rate) * 2,
          name: recordingName(new Date()),
          progress: context.progress ?? (() => undefined),
          window: { sum: 0, samples: 0 },
          settle,
          fail,
        };
        active = rec;
        try {
          await mic.start({ audio: (chunk) => take(rec, chunk), failed: (message) => void end(rec, "stop", message) });
        } catch (error) {
          if (active === rec) active = null;
          rec.state = "done";
          throw error instanceof Error ? error : new Error(String(error));
        }
        // Cancelled (or the view closed) while the microphone opened: it is open now, so close it.
        if (rec.state !== "starting") {
          await abandon(rec);
          return await done;
        }
        try {
          rec.sink = host.sink(rec.viewId);
          for (const part of rec.pending.splice(0)) rec.sink.write(part);
        } catch (error) {
          rec.sink?.discard();
          await abandon(rec);
          throw error instanceof Error ? error : new Error(String(error));
        }
        rec.state = "recording";
        rec.progress({ started: true, id: rec.id, state: "recording", ms: Math.round(rec.bytes / BYTES_PER_MS) });
        return await done;
      },
      "record.control": async ([id, op], context) => {
        const rec = active;
        if (!rec || rec.id !== id || rec.viewId !== context.viewId) return false;
        if (op === "pause" && rec.state === "recording") {
          rec.state = "paused";
          rec.progress({ state: "paused", ms: Math.round(rec.bytes / BYTES_PER_MS) });
        } else if (op === "resume" && rec.state === "paused") {
          rec.state = "recording";
          rec.progress({ state: "recording", ms: Math.round(rec.bytes / BYTES_PER_MS) });
        } else if (op === "stop" || op === "cancel") {
          await end(rec, op);
        } else return false;
        return true;
      },
    },
    closeView(viewId) {
      if (active?.viewId === viewId) void end(active, "cancel");
    },
    /** Nothing shows the view anymore: its recording stops (the view, still running a while, gets the audio). */
    stopView(viewId) {
      if (active?.viewId === viewId) void end(active, "stop");
    },
  };
}
