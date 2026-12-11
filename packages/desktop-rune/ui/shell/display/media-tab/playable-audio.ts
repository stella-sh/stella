// What the desktop's `<audio>` players open on Linux. Rune's GStreamer player reads a clip's length once, as it opens,
// and takes a clip whose length isn't known yet for 0 s long: it shows 0:00 / -0:00 and play ends the moment it starts.
// GStreamer knows the length at that point only when the file says it: an MP3 needs a Xing/Info frame, which most
// MP3s that weren't made by LAME (and many streamed ones) lack; and a streamed clip is read in push mode, where many
// formats can't look ahead for it. So a remote clip plays from a local copy (opened in pull mode), and an MP3 with no
// length frame, remote or local, from a copy that has one (mp3-length.ts). macOS (AVPlayer) and Windows (Media
// Foundation) find these lengths themselves, so they open the source as it is.
// `promises` from node:fs, not node:fs/promises: the web build's fs stand-in has no rename or utimes to import by name.
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { useEffect, useState } from "react";
import { platformCapabilities } from "@/platform/capabilities";
import { looksLikeMp3, withMp3Length } from "./mp3-length";

/** A clip larger than this streams from its URL rather than filling the disk. */
const FILE_MAX_BYTES = 256 * 1024 * 1024;
const CACHE_MAX_BYTES = 1024 * 1024 * 1024;
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const remote = (src: string) => /^https?:\/\//i.test(src);
const localPath = (src: string) => (src.startsWith("file://") ? decodeURIComponent(new URL(src).pathname) : src);

/** Whether this desktop opens a copy of `src` rather than `src` itself (when it needs one). */
export const needsPlayableCopy = (src: string): boolean =>
  platformCapabilities.localFiles && process.platform === "linux" && (remote(src) || /\.mp3$/i.test(src));

function cacheDir(): string {
  const userData = process.env.STELLA_RUNE_USER_DATA_DIR?.trim();
  if (userData) return join(userData, "media-cache", "audio");
  const dataDir = process.env.STELLA_DATA_DIR?.trim();
  if (dataDir) return join(dataDir, "cache", "audio");
  return join(process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"), "stella-rune", "audio");
}

/** A file name for a key: 64-bit FNV-1a twice over, seeded apart (no node:crypto in the web build). */
function hash(s: string): string {
  const fnv = (seed: bigint) => {
    let h = seed;
    for (let i = 0; i < s.length; i++) h = BigInt.asUintN(64, (h ^ BigInt(s.charCodeAt(i))) * 0x100000001b3n);
    return h.toString(16).padStart(16, "0");
  };
  return fnv(0xcbf29ce484222325n) + fnv(0x84222325cbf29ce4n);
}

/** A presigned URL (Drive's, S3's, R2's) names the same bytes under a new signature each time it is made, so it is kept by its path. */
function remoteKey(src: string): string {
  try {
    const url = new URL(src);
    const signed = [...url.searchParams.keys()].some((k) => /^(x-amz-signature|x-goog-signature|signature)$/i.test(k));
    return hash(signed ? `${url.origin}${url.pathname}` : url.href);
  } catch {
    return hash(src);
  }
}

function extensionOf(src: string): string {
  try {
    const ext = extname(remote(src) ? decodeURIComponent(new URL(src).pathname) : src).toLowerCase();
    return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : "";
  } catch {
    return "";
  }
}

const pending = new Map<string, Promise<string>>();
/** Remote sources copied this session, so a player mounted again opens at once. */
const resolved = new Map<string, string>();

/** The file to open for `src`: its local copy, the source itself when it needs none, or the URL when a copy can't be made. */
export function playableAudio(src: string): Promise<string> {
  const known = resolved.get(src);
  if (known) return Promise.resolve(known);
  let job = pending.get(src);
  if (!job) {
    job = (remote(src) ? remoteCopy(src) : localCopy(localPath(src)))
      .then((file) => {
        // A failed download is tried again next time; a local file is checked again, as it may have changed.
        if (remote(src) && file !== src) resolved.set(src, file);
        return file;
      })
      .catch(() => src)
      .finally(() => pending.delete(src));
    pending.set(src, job);
  }
  return job;
}

async function kept(path: string): Promise<boolean> {
  const st = await fsp.stat(path).catch(() => null);
  if (!st?.isFile() || st.size === 0) return false;
  const now = new Date();
  await fsp.utimes(path, now, now).catch(() => {});
  return true;
}

/** An MP3 on disk with no length frame plays from a copy that has one; anything else as it is. */
async function localCopy(path: string): Promise<string> {
  const st = await fsp.stat(path);
  if (!st.isFile() || st.size > FILE_MAX_BYTES) return path;
  const copy = join(cacheDir(), `${hash(`${path}\0${st.size}\0${st.mtimeMs}`)}.mp3`);
  if (await kept(copy)) return copy;
  const fixed = withMp3Length(new Uint8Array(await fsp.readFile(path)));
  if (!fixed) return path;
  await keep(copy, fixed);
  return copy;
}

async function keep(path: string, bytes: Uint8Array): Promise<void> {
  const dir = cacheDir();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const part = `${path}.${process.pid}.${Date.now()}.part`;
  try {
    await fsp.writeFile(part, bytes, { mode: 0o600 });
    await fsp.rename(part, path);
  } finally {
    await fsp.rm(part, { force: true }).catch(() => {});
  }
  void evict(dir, path);
}

async function remoteCopy(src: string): Promise<string> {
  const path = join(cacheDir(), remoteKey(src) + extensionOf(src));
  if (await kept(path)) return path;
  const dir = cacheDir();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const part = `${path}.${process.pid}.${Date.now()}.part`;
  try {
    const response = await fetch(src, { redirect: "follow" });
    if (!response.ok || !response.body) return src;
    if (Number(response.headers.get("content-length") ?? NaN) > FILE_MAX_BYTES) {
      await response.body.cancel().catch(() => {});
      return src;
    }
    const file = await fsp.open(part, "w", 0o600);
    let total = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > FILE_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return src;
        }
        await file.write(value);
      }
    } finally {
      await file.close();
    }
    if (total === 0) return src;
    const bytes = new Uint8Array(await fsp.readFile(part));
    const fixed = looksLikeMp3(bytes) || /\.mp3$/i.test(path) ? withMp3Length(bytes) : null;
    if (fixed) await fsp.writeFile(part, fixed);
    await fsp.rename(part, path);
    void evict(dir, path);
    return path;
  } catch {
    return src;
  } finally {
    await fsp.rm(part, { force: true }).catch(() => {});
  }
}

/** Keeps the folder under its size and age: the copies played longest ago go first. */
async function evict(dir: string, keepPath: string): Promise<void> {
  try {
    const files = await Promise.all(
      (await fsp.readdir(dir)).map(async (name) => {
        const path = join(dir, name);
        const st = await fsp.stat(path).catch(() => null);
        return st?.isFile() ? { path, size: st.size, at: st.mtimeMs, part: name.endsWith(".part") } : null;
      }),
    );
    const now = Date.now();
    let total = 0;
    for (const f of files.filter((f) => f !== null).sort((a, b) => b.at - a.at)) {
      total += f.size;
      const stale = now - f.at > (f.part ? 60 * 60 * 1000 : CACHE_MAX_AGE_MS);
      if (f.path !== keepPath && (stale || total > CACHE_MAX_BYTES)) {
        await fsp.rm(f.path, { force: true }).catch(() => {});
        for (const [src, path] of resolved) if (path === f.path) resolved.delete(src);
      }
    }
  } catch {}
}

/** What an `<audio>` opens for `src` on this desktop; null while its copy is being made. */
export function usePlayableAudio(src: string): string | null {
  const copies = needsPlayableCopy(src);
  const [state, setState] = useState<{ src: string; file: string } | null>(() => {
    const file = copies ? resolved.get(src) : undefined;
    return file ? { src, file } : null;
  });
  useEffect(() => {
    if (!copies) return;
    let live = true;
    void playableAudio(src).then((file) => {
      if (live) setState({ src, file });
    });
    return () => {
      live = false;
    };
  }, [copies, src]);
  if (!copies) return src;
  return state?.src === src ? state.file : null;
}