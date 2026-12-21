import { readFileSync } from "node:fs";

export type MicEvent = { gen: number; kind: "live" | "signal" | "audio" | "ended" | "failed"; pcm?: string; message?: string };

export type MicSource = {
  start(gen: number): void;
  stop(gen: number): void;
  listen(listener: (event: MicEvent) => void): void;
};

const BYTES_PER_SECOND = 16_000 * 2;
const CHUNK_MS = 100;
const CHUNK_BYTES = (BYTES_PER_SECOND * CHUNK_MS) / 1000;

function wavSamples(file: string): Buffer {
  const wav = readFileSync(file);
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error(`${file} is not a WAV file.`);
  let offset = 12;
  let format: { channels: number; rate: number; bits: number } | null = null;
  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") format = { channels: wav.readUInt16LE(body + 2), rate: wav.readUInt32LE(body + 4), bits: wav.readUInt16LE(body + 14) };
    if (id === "data") {
      if (!format || format.channels !== 1 || format.rate !== 16_000 || format.bits !== 16) {
        throw new Error(`${file} must be 16 kHz mono 16-bit PCM (session.ts --mic converts it).`);
      }
      return wav.subarray(body, Math.min(wav.length, body + size));
    }
    offset = body + size + (size % 2);
  }
  throw new Error(`${file} has no audio data.`);
}

export function testMicrophone(setting = process.env.RUNE_TEST_MIC?.trim()): MicSource | null {
  if (!setting || setting === "real") return null;
  const read = () => (setting === "silence" ? Buffer.alloc(0) : wavSamples(setting));
  read();
  const silence = Buffer.alloc(CHUNK_BYTES);
  const listeners = new Set<(event: MicEvent) => void>();
  const emit = (event: MicEvent) => { for (const listener of listeners) listener(event); };
  // RUNE_TEST_MIC_TAPE=1: the file is a room that goes on whether or not anyone records. It runs once, from the first
  // time the microphone opens, and each opening hears it from where it is by then (an always-on microphone's turns).
  const tape = process.env.RUNE_TEST_MIC_TAPE === "1";
  let tapeStart = 0;
  let playing: { gen: number; timer: ReturnType<typeof setInterval> } | null = null;

  const halt = () => {
    if (!playing) return null;
    clearInterval(playing.timer);
    const { gen } = playing;
    playing = null;
    return gen;
  };

  return {
    start(gen) {
      const previous = halt();
      if (previous !== null) emit({ gen: previous, kind: "ended" });
      if (tape) tapeStart ||= Date.now();
      let offset = tape ? Math.floor((Date.now() - tapeStart) / CHUNK_MS) * CHUNK_BYTES : 0;
      const samples = read();
      const timer = setInterval(() => {
        const chunk = offset < samples.length ? samples.subarray(offset, offset + CHUNK_BYTES) : silence;
        offset += CHUNK_BYTES;
        emit({ gen, kind: "audio", pcm: chunk.toString("base64") });
      }, CHUNK_MS);
      playing = { gen, timer };
      // "signal" too: a stand-in whose first seconds are silent is still a working microphone, never a reason to try another.
      queueMicrotask(() => { emit({ gen, kind: "live" }); emit({ gen, kind: "signal" }); });
    },
    stop(gen) {
      if (playing?.gen !== gen) return;
      halt();
      queueMicrotask(() => emit({ gen, kind: "ended" }));
    },
    listen(listener) {
      listeners.add(listener);
    },
  };
}
