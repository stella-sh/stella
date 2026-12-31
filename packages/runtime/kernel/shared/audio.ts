import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { isBlockedPath } from "../tools/command-safety.js";

export const audioFile = (file: string) => /\.(wav|mp3|m4a|ogg|flac)$/i.test(file);
export type AudioClip = { type: "audio"; path: string; startSec?: number; endSec?: number; mimeType?: string };

// A transcript (including one synced from another computer) must never authorize a file read.
// Only keep local handles, not megabytes of audio, in the journal. Re-Read after a restart.
const clips = new Map<string, AudioClip>();
export const audioPart = (clip: AudioClip) => {
  const id = randomUUID();
  if (clips.size >= 256) clips.delete(clips.keys().next().value!);
  clips.set(id, clip);
  return {
    type: "text" as const,
    text: `[Audio: ${JSON.stringify(clip.path)}. Only audible with an attached audio block. Without one, tell the user listening requires desktop ChatGPT Astra and the Codex CLI signed in to the same account.]`,
    stella: { hidden: true as const, audioRef: id },
  };
};

const run = promisify(execFile);
const RATE = 16_000;
export const renderClip = async (ref: string, remaining: number, signal: AbortSignal) => {
  const clip = clips.get(ref);
  if (!clip || !isAbsolute(clip.path) || !audioFile(clip.path)) throw new Error("Read a local WAV, MP3, M4A, OGG or FLAC again.");
  const file = await realpath(clip.path).catch(() => null);
  if (!file || isBlockedPath(file) || !(await stat(file).catch(() => null))?.isFile()) throw new Error("Not a readable audio file.");
  const start = clip.startSec ?? 0;
  const end = clip.endSec ?? start + remaining;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || remaining <= 0) {
    throw new Error("Use 0 ≤ startSec < endSec; request at most 180 seconds per turn.");
  }
  const duration = Math.min(end - start, remaining);
  // Restrict demuxers and protocols: no playlists, network inputs or external tracks.
  const { stdout } = await run("ffmpeg", [
    "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "wav,mp3,mov,ogg,flac",
    "-ss", String(start), "-i", file, "-map", "0:a:0", "-t", String(duration + 0.01),
    "-ac", "1", "-ar", String(RATE), "-f", "s16le", "pipe:1",
  ], { encoding: "buffer", timeout: 30_000, maxBuffer: 6_000_000, signal }).catch(() => {
    throw new Error("Could not decode audio. Check ffmpeg and the file format.");
  });
  const bytes = Math.min(stdout.length, Math.floor(duration * RATE) * 2);
  if (!bytes) throw new Error("No audio at that offset.");
  // ffmpeg's nonseekable WAV output has unknown lengths. Write a sized PCM header instead.
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF"); wav.writeUInt32LE(36 + bytes, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24); wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(bytes, 40); stdout.copy(wav, 44, 0, bytes);
  const seconds = bytes / (2 * RATE);
  const more = stdout.length > bytes && end - start >= remaining;
  return { seconds, note: `Audio from ${start}s to ${start + seconds}s.${more ? ` Read again with startSec=${start + seconds} for more.` : ""}`,
    block: { type: "input_audio", audio_url: `data:audio/wav;base64,${wav.toString("base64")}` } };
};
