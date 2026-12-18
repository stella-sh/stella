// Ogg (Vorbis, Opus) and WebM/Matroska audio, which the players under Stella's sounds can't all read:
// AVPlayer (the engine's player on macOS) reads neither, and Symphonia (Windows, Linux) has no Opus or
// WebM. Such a clip plays from a 16-bit WAV copy the engine decodes with Rune's own decoders
// (`media.audio`, rune-audio), kept in the same audio cache as the UI's playable copies
// (ui/shell/display/media-tab/playable-audio.ts, which also sweeps it).
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { engine } from "./engine";

const FOREIGN_EXTENSIONS = new Set([".ogg", ".oga", ".opus", ".webm", ".weba", ".mka"]);
const NATIVE_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".mp4", ".wav", ".aif", ".aiff", ".flac", ".caf"]);
const EBML = [0x1a, 0x45, 0xdf, 0xa3];

function cacheDir(): string {
  const userData = process.env.STELLA_RUNE_USER_DATA_DIR?.trim();
  if (userData) return join(userData, "media-cache", "audio");
  const dataDir = process.env.STELLA_DATA_DIR?.trim();
  if (dataDir) return join(dataDir, "cache", "audio");
  return join(process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"), "stella-rune", "audio");
}

function hash(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i++) h = BigInt.asUintN(64, (h ^ BigInt(s.charCodeAt(i))) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0");
}

/** An Ogg or WebM/Matroska file, by its name or, for a name that says nothing, its first bytes. */
export async function isForeignAudio(file: string): Promise<boolean> {
  const ext = extname(file).toLowerCase();
  if (FOREIGN_EXTENSIONS.has(ext)) return true;
  if (NATIVE_EXTENSIONS.has(ext)) return false;
  const handle = await fsp.open(file, "r").catch(() => null);
  if (!handle) return false;
  try {
    const head = new Uint8Array(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    if (bytesRead < 4) return false;
    return String.fromCharCode(...head) === "OggS" || EBML.every((b, i) => head[i] === b);
  } finally {
    await handle.close().catch(() => {});
  }
}

const pending = new Map<string, Promise<string | null>>();

/** The WAV copy of `file` (made once per version of it), or null when the engine can't decode it. */
export function decodedAudioCopy(file: string): Promise<string | null> {
  let job = pending.get(file);
  if (!job) {
    job = (async () => {
      const api = engine();
      if (!api) return null;
      const st = await fsp.stat(file);
      const wav = join(cacheDir(), `${hash(`${file}\0${st.size}\0${st.mtimeMs}`)}.decoded.wav`);
      const kept = await fsp.stat(wav).catch(() => null);
      if (kept?.isFile() && kept.size > 44) {
        const now = new Date();
        await fsp.utimes(wav, now, now).catch(() => {});
        return wav;
      }
      await fsp.mkdir(cacheDir(), { recursive: true, mode: 0o700 });
      return (await api.media.audio(file, { wav })).wav ?? null;
    })()
      .catch((error: unknown) => {
        console.error(`[audio] ${file}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      })
      .finally(() => pending.delete(file));
    pending.set(file, job);
  }
  return job;
}
/**
 * What the engine's player opens for `file`: the file itself when its name says the player reads it, else
 * (after a look at its first bytes) the decoded copy, or null when that can't be made.
 */
export function playableAudioSource(file: string): { path: string } | Promise<{ path: string } | null> {
  if (NATIVE_EXTENSIONS.has(extname(file).toLowerCase())) return { path: file };
  return isForeignAudio(file).then(async (foreign) => {
    if (!foreign) return { path: file };
    const wav = await decodedAudioCopy(file);
    return wav ? { path: wav } : null;
  });
}
