// The microphone and speech to text for Stella Views on the desktop: `stella.record()` captures through the same
// native microphone as dictation (engine/src/mic.rs on Linux and Windows, the mic_capture helper on macOS, a test
// copy's stand-in microphone) into a WAV file of its own, and `stella.transcribe()` turns a recording or an audio
// file into text through the chat UI's dictation routes (STELLA_VIEW_TRANSCRIBE_EVENT).
import { spawn, spawnSync } from "node:child_process";
import { closeSync, createReadStream, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { RECORDING, createViewRecorders, wavHeader, type RecordingMic, type RecordingSink } from "@stella/views/recording";
import { TRANSCRIBE_DOWNLOAD_BYTES, VIEW_FILE_LIMITS, audioSourceOf, base64Size, fileContentOf, type ViewDriveClient } from "@stella/views/picked-files";
import { publicFetchBytes } from "./public-fetch";
import { uiState } from "../../ui/platform/ui-state";
import type { ViewCapabilities } from "@stella/views/session";
import { MicrophoneCapture } from "../services/microphone-capture";
import { decodeWav, toMono16k } from "../../main/services/meetings/meeting-audio.js";
import { STELLA_VIEW_TRANSCRIBE_EVENT, type StellaViewTranscribeDetail, type StellaViewTranscript } from "../../ui/shared/lib/stella-view-transcribe";
import type { ViewFileStore } from "./view-files";

/** How long a microphone may take to deliver its first sound. */
const LIVE_MS = 6_000;
/** How long a stop may take to hand over the end of the audio. */
const DRAIN_MS = 3_000;
/** Recordings left from earlier runs go after this. */
const KEEP_OLD_MS = 24 * 60 * 60 * 1000;
const TRANSCRIBE_PER_MINUTE = 20;
/** Stella's own "microphone on" setting (Settings, Audio). */
const MIC_ENABLED_KEY = "stella-mic-enabled";

/** The names Stella gives the files it writes in a views scratch folder: only these are ever swept. */
export const SCRATCH_NAME = /^[0-9a-z]{6,12}-[0-9a-z]{6,12}\.[0-9a-z]{1,8}$/u;
export const scratchName = (extension: string) => `${Date.now().toString(36)}-${randomBytes(6).toString("hex").slice(0, 10)}.${extension}`;

/**
 * A private folder for files views hold (recordings, snapshots of folder files) inside Stella's own data: made
 * owner-only, and refused when it is a link or not a folder. Files Stella named there that are older than a day
 * (left from earlier runs) go when it is first used.
 */
export function viewScratchDir(dataDir: () => string, name: string): () => string {
  let swept = false;
  return () => {
    const dir = join(dataDir(), "views", name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("Stella's folder for view files isn't usable");
    if (!swept) {
      swept = true;
      const before = Date.now() - KEEP_OLD_MS;
      for (const file of readdirSync(dir)) {
        if (!SCRATCH_NAME.test(file)) continue;
        try {
          const at = lstatSync(join(dir, file));
          if (at.isFile() && at.mtimeMs < before) rmSync(join(dir, file), { force: true });
        } catch {}
      }
    }
    return dir;
  };
}

/** One recording's microphone, through a MicrophoneCapture. */
function captureMic(capture: MicrophoneCapture): RecordingMic {
  const id = `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let ended: (() => void) | null = null;
  return {
    start: ({ audio, failed }) =>
      new Promise<void>((resolve, reject) => {
        let live = false;
        const timer = setTimeout(() => {
          if (live) return;
          capture.discard(id);
          reject(new Error("The microphone didn't start: check that one is connected and Stella may use it"));
        }, LIVE_MS);
        if (!capture.open(id, LIVE_MS)) {
          clearTimeout(timer);
          return reject(new Error("The microphone isn't available: it's off in Stella's settings, or Stella isn't allowed to use it"));
        }
        capture.claim(id, {
          audio: (pcm) => {
            if (!live) {
              live = true;
              clearTimeout(timer);
              resolve();
            }
            audio(new Uint8Array(pcm));
          },
          event: (event) => {
            if (event.event === "live" && !live) {
              live = true;
              clearTimeout(timer);
              resolve();
            } else if (event.event === "failed") {
              clearTimeout(timer);
              if (!live) reject(new Error(event.message || "The microphone couldn't be opened"));
              else failed(event.message || "The microphone stopped");
              ended?.();
            } else if (event.event === "ended") {
              ended?.();
            }
          },
        });
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          capture.discard(id);
          resolve();
        }, DRAIN_MS);
        ended = () => {
          clearTimeout(timer);
          ended = null;
          resolve();
        };
        capture.close(id);
      }),
  };
}

/** A recording written straight to a WAV file, the header filled in at the end. */
function fileSink(store: ViewFileStore, viewId: string, dir: string): RecordingSink {
  const path = join(dir, scratchName("wav"));
  const fd = openSync(path, "wx", 0o600);
  writeSync(fd, wavHeader(0));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    closeSync(fd);
  };
  return {
    write(chunk) {
      if (!closed) writeSync(fd, chunk);
    },
    async finish({ bytes, seconds, name }) {
      writeSync(fd, wavHeader(bytes), 0, 44, 0);
      close();
      const size = bytes + 44;
      const id = store.held.hold(viewId, { path, name, type: "audio/wav", size });
      return { id, name, type: "audio/wav", size, duration: seconds, src: pathToFileURL(path).href };
    },
    discard() {
      close();
      rmSync(path, { force: true });
    },
  };
}

let ffmpeg: boolean | null = null;
const hasFfmpeg = () => (ffmpeg ??= spawnSync(process.platform === "win32" ? "where" : "sh", process.platform === "win32" ? ["ffmpeg"] : ["-c", "command -v ffmpeg"], { stdio: "ignore" }).status === 0);

/** The most PCM a transcription takes: the longest recording. */
const MAX_PCM_BYTES = RECORDING.maxSeconds * RECORDING.rate * 2;
/** How long one conversion may run. */
const CONVERT_MS = 10 * 60 * 1000;
/** One conversion at a time: each is a whole ffmpeg. */
let converting: Promise<unknown> = Promise.resolve();

/**
 * Any audio file as 16 kHz mono PCM through ffmpeg, when the computer has it. The file reaches ffmpeg only on its
 * standard input, and ffmpeg may open nothing else (no files, no network: a playlist can't point it anywhere);
 * its output, time and count are bounded.
 */
function convertWithFfmpeg(input: { path?: string; bytes?: Uint8Array }): Promise<Int16Array> {
  const run = () =>
    new Promise<Int16Array>((resolve, reject) => {
      const child = spawn(
        "ffmpeg",
        ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0", "-vn", "-sn", "-dn", "-t", String(RECORDING.maxSeconds), "-ac", "1", "-ar", String(RECORDING.rate), "-f", "s16le", "pipe:1"],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      const out: Buffer[] = [];
      let size = 0;
      let err = "";
      let failure: Error | null = null;
      const stop = (why: Error) => {
        failure ??= why;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => stop(new Error("That audio took too long to read")), CONVERT_MS);
      child.stdout.on("data", (b: Buffer) => {
        size += b.byteLength;
        if (size > MAX_PCM_BYTES) return stop(new Error("That audio is too long to transcribe"));
        out.push(b);
      });
      child.stderr.on("data", (b: Buffer) => (err += b.toString()).length > 4000 && (err = err.slice(-4000)));
      child.stdin.on("error", () => undefined);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (failure) return reject(failure);
        if (code !== 0) return reject(new Error(`That audio couldn't be read${err ? `: ${err.trim().split("\n").pop()}` : ""}`));
        const all = Buffer.concat(out);
        resolve(new Int16Array(all.buffer, all.byteOffset, Math.floor(all.byteLength / 2)).slice());
      });
      if (input.bytes) child.stdin.end(Buffer.from(input.bytes));
      else if (input.path) createReadStream(input.path).on("error", (e) => stop(e)).pipe(child.stdin);
      else child.stdin.end();
    });
  const next = converting.then(run, run);
  converting = next.catch(() => undefined);
  return next;
}

/** 16 kHz mono PCM of a WAV Stella can read itself, when its format is sane and it fits a transcription. */
function pcmOfWav(bytes: Uint8Array): Int16Array | null {
  const decoded = decodeWav(bytes);
  if (!decoded) return null;
  // Its header decides how much the resampling makes: a WAV claiming 1 sample a second would make 16,000 for each.
  if (decoded.rate < 4_000 || decoded.rate > 384_000) throw new Error("That audio's sample rate isn't one Stella reads");
  if (decoded.channels > 16) throw new Error("That audio has more channels than Stella reads");
  if (decoded.samples.length / decoded.channels / decoded.rate > RECORDING.maxSeconds) throw new Error("That audio is too long to transcribe");
  return toMono16k(decoded);
}

/** The audio at a kept file's src (the user's Drive) or a public link, up to TRANSCRIBE_DOWNLOAD_BYTES. */
async function downloadAudio(source: NonNullable<ReturnType<typeof audioSourceOf>>, drive: ViewDriveClient | null): Promise<Uint8Array> {
  if (source.kind === "url") {
    const response = await publicFetchBytes(source.url, {}, { allowPrivate: process.env.STELLA_VIEWS_LOCAL_NETWORK === "1", timeoutMs: 120_000, maxBytes: TRANSCRIBE_DOWNLOAD_BYTES });
    if (response.status < 200 || response.status >= 300) throw new Error(`transcribe couldn't read the audio at ${source.url.host} (${response.status})`);
    return response.bytes;
  }
  if (!drive) throw new Error("transcribe reads kept files only while you're signed in to Stella");
  const { url } = await drive.call("drive.fileUrl", { path: source.path });
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`transcribe couldn't read ${source.path} from your Drive (${response.status})`);
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > TRANSCRIBE_DOWNLOAD_BYTES) throw new Error("That audio is too long to transcribe");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

const isWavHead = (head: Buffer) => head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WAVE";
const NO_FFMPEG = "transcribe reads WAV audio and recordings here; this computer can't convert other kinds (installing ffmpeg would let it)";

/** 16 kHz mono 16-bit WAV bytes of what a view handed `transcribe`. */
async function wavFor(raw: unknown, store: ViewFileStore, viewId: string, drive: ViewDriveClient | null): Promise<ArrayBuffer> {
  const source = audioSourceOf(raw);
  let bytes: Uint8Array;
  if (source) bytes = await downloadAudio(source, drive);
  else {
    const content = fileContentOf(raw, "audio");
    if (content.kind === "held") {
      const path = store.held.get(viewId, content.id).path;
      if (statSync(path).size > TRANSCRIBE_DOWNLOAD_BYTES) throw new Error("That audio is too long to transcribe");
      const head = Buffer.alloc(12);
      const fd = openSync(path, "r");
      try {
        readSync(fd, head, 0, 12, 0);
      } finally {
        closeSync(fd);
      }
      if (!isWavHead(head)) {
        if (!hasFfmpeg()) throw new Error(NO_FFMPEG);
        return wavOf(await convertWithFfmpeg({ path }));
      }
      bytes = readFileSync(path);
    } else if (content.kind === "bytes") {
      if (base64Size(content.base64) > VIEW_FILE_LIMITS.readBytes) throw new Error(`Bytes from a view can be up to ${VIEW_FILE_LIMITS.readBytes / 1024 / 1024} MB: pass a recording or a picked file instead`);
      bytes = Buffer.from(content.base64, "base64");
    } else throw new Error("transcribe takes a recording, a picked file, audio bytes, a kept file's src or an https link");
  }
  const pcm = pcmOfWav(bytes);
  if (pcm) return wavOf(pcm);
  if (!hasFfmpeg()) throw new Error(NO_FFMPEG);
  return wavOf(await convertWithFfmpeg({ bytes }));
}
const wavOf = (pcm: Int16Array): ArrayBuffer => {
  const out = new Uint8Array(44 + pcm.byteLength);
  out.set(wavHeader(pcm.byteLength), 0);
  out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44);
  return out.buffer;
};

/** Hands the WAV to the chat UI's dictation (ViewsAccountBridge), the same routes the composer uses. */
function transcribeInUi(wav: ArrayBuffer): Promise<StellaViewTranscript> {
  const target = (globalThis as { window?: EventTarget }).window;
  if (!target) return Promise.reject(new Error("transcribe needs Stella's window, which isn't running here"));
  return new Promise((resolve, reject) => {
    let answered = false;
    const detail: StellaViewTranscribeDetail = {
      wav,
      resolve: (t) => {
        answered = true;
        resolve(t);
      },
      reject: (e) => {
        answered = true;
        reject(e);
      },
    };
    target.dispatchEvent(new CustomEvent(STELLA_VIEW_TRANSCRIBE_EVENT, { detail }));
    // Nobody listening answers at once: the bridge takes it synchronously.
    queueMicrotask(() => {
      if (!answered && !detail.taken) reject(new Error("Stella's dictation isn't ready yet: try again in a moment"));
    });
  });
}

export function viewMediaCapabilities(store: ViewFileStore, options: { dataDir: () => string; drive: () => ViewDriveClient | null }): { capabilities: ViewCapabilities; closeView(viewId: string): void; stopView(viewId: string): void } {
  const recordingsDir = viewScratchDir(options.dataDir, "recordings");
  // Its own capture: it shares the device with dictation (one capture at a time on the engine's microphone; a
  // new one ends the other with a message). Turning the microphone off in Stella's settings turns it off here too.
  const capture = new MicrophoneCapture(() => uiState.getItem(MIC_ENABLED_KEY) !== "false");
  const recorders = createViewRecorders({
    mic: () => captureMic(capture),
    sink: (viewId) => fileSink(store, viewId, recordingsDir()),
  });
  const transcribed = new Map<string, number[]>();
  return {
    capabilities: {
      ...recorders.capabilities,
      transcribe: async ([audio], context) => {
        const at = performance.now();
        const recent = (transcribed.get(context.viewId) ?? []).filter((t) => at - t < 60_000);
        if (recent.length >= TRANSCRIBE_PER_MINUTE) throw new Error(`transcribe is limited to ${TRANSCRIBE_PER_MINUTE} calls a minute per view`);
        transcribed.set(context.viewId, [...recent, at]);
        return await transcribeInUi(await wavFor(audio, store, context.viewId, options.drive()));
      },
    },
    closeView: recorders.closeView,
    stopView: recorders.stopView,
  };
}
