import { createWriteStream, promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { isIP } from "node:net";
import { pipeline } from "node:stream/promises";

/** Songs the Music app keeps on this computer, newest first; older ones are deleted past this. */
const KEEP_SONGS = 40;
const MAX_SONG_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 3 * 60_000;

const inflight = new Map<string, Promise<CachedSong>>();

export type CachedSong = { ok: true; path: string } | { ok: false; error: string };

const songKey = (key: unknown): string | null =>
  typeof key === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(key) ? key : null;

/** A song's link must be public https storage, never this computer or its network. */
const publicHttps = (url: URL): boolean => {
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) !== 0) return false;
  return host.includes(".") && !/(^|\.)(localhost|local|internal|lan|home|localdomain)$/.test(host);
};

const prune = async (dir: string, keep: string): Promise<void> => {
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".mp3"));
  if (names.length <= KEEP_SONGS) return;
  const dated = await Promise.all(
    names.map(async (name) => ({ name, at: (await fs.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0 })),
  );
  dated.sort((a, b) => b.at - a.at);
  for (const { name } of dated.slice(KEEP_SONGS)) {
    if (path.join(dir, name) !== keep) await fs.unlink(path.join(dir, name)).catch(() => undefined);
  }
};

const download = async (dir: string, url: URL, key: string): Promise<CachedSong> => {
  const target = path.join(dir, `${key}.mp3`);
  const existing = await fs.stat(target).catch(() => null);
  if (existing?.isFile() && existing.size > 0) {
    // Played again: it moves to the front of what's kept.
    const now = new Date();
    await fs.utimes(target, now, now).catch(() => undefined);
    return { ok: true, path: target };
  }
  await fs.mkdir(dir, { recursive: true });
  const partial = `${target}.${randomUUID().slice(0, 8)}.part`;
  try {
    // Songs come from a signed storage link: no redirects, so the link can't lead somewhere else.
    const response = await fetch(url.href, { redirect: "error", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: `Couldn't download the song (${response.status}).` };
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_SONG_BYTES) {
      await response.body.cancel().catch(() => undefined);
      return { ok: false, error: "The song is too large." };
    }
    // The header can be missing or wrong: count what actually arrives.
    let received = 0;
    const capped = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        done(received > MAX_SONG_BYTES ? new Error("The song is too large.") : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>), capped, createWriteStream(partial));
    await fs.rename(partial, target);
    void prune(dir, target);
    return { ok: true, path: target };
  } catch (error) {
    await fs.unlink(partial).catch(() => undefined);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * The Music app's songs on this computer: `cache(url, key)` downloads a finished song once (by its
 * media job id) into `<data>/state/music`, so it plays from disk, can be analysed for the visuals
 * and plays again without the network. Kept to the newest few dozen.
 */
export const createMusicApi = (options: { getStellaDataDir: () => string | null }) => ({
  music: {
    cache: async (urlArg: string, keyArg: string): Promise<CachedSong> => {
      const key = songKey(keyArg);
      if (!key) return { ok: false, error: "Invalid song id." };
      let url: URL;
      try {
        url = new URL(typeof urlArg === "string" ? urlArg : "");
      } catch {
        return { ok: false, error: "Missing song link." };
      }
      if (!publicHttps(url)) return { ok: false, error: "Only public https links can be cached." };
      const dataDir = options.getStellaDataDir();
      if (!dataDir) return { ok: false, error: "Stella's data folder isn't ready." };
      const dir = path.join(dataDir, "state", "music");
      const running = inflight.get(key);
      if (running) return await running;
      const task = download(dir, url, key).finally(() => inflight.delete(key));
      inflight.set(key, task);
      return await task;
    },
  },
});
