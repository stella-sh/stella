import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { planGradientFrame, renderGradientPixels, type GradientFrameInput } from "@stella/theme/gradient";

export type GradientRequest = { id: number; input: GradientFrameInput; width: number; height: number; scale: number };
export type GradientReply = { id: number; path: string; width: number; height: number; error?: string };

const CACHE_MAX = 32;
const DISK_MAX_BYTES = 16 * 1024 * 1024;
const DISK_MAX_FILES = 48;
const DISK_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const TMP_MAX_AGE_MS = 5 * 60 * 1000;
const EVICT_MIN_INTERVAL_MS = 30_000;
const EVICT_EVERY_WRITES = 8;

const pathCache = new Map<string, string>();
let fallbackPrivateDir: string | null = null;
let lastEvictAt = 0;
let writesSinceEvict = 0;

function preferredCacheDir(): string {
  const userData = process.env.STELLA_RUNE_USER_DATA_DIR?.trim();
  if (userData) return join(userData, "gradient-cache");
  const dataDir = process.env.STELLA_DATA_DIR?.trim();
  if (dataDir) return join(dataDir, "cache", "gradient");
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Caches", "stella-rune", "gradient");
  }
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA?.trim() || tmpdir(), "stella-rune", "gradient");
  }
  const xdg = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(xdg, "stella-rune", "gradient");
}

function isOwnedSafeDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (st.uid !== process.getuid()) return false;
      if ((st.mode & 0o077) !== 0) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          return false;
        }
        const tightened = lstatSync(dir);
        if (tightened.isSymbolicLink() || !tightened.isDirectory()) return false;
        if ((tightened.mode & 0o022) !== 0) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function ensureSafeCacheDir(): string {
  const preferred = preferredCacheDir();
  try {
    mkdirSync(preferred, { recursive: true, mode: 0o700 });
    if (isOwnedSafeDir(preferred)) return preferred;
  } catch {
    // Fall through to process-private directory.
  }
  if (fallbackPrivateDir && isOwnedSafeDir(fallbackPrivateDir)) {
    return fallbackPrivateDir;
  }
  const created = mkdtempSync(join(tmpdir(), "stella-grad-"));
  if (process.platform !== "win32") {
    try {
      chmodSync(created, 0o700);
    } catch {
      // mkdtempSync creates 0700 on POSIX already.
    }
  }
  if (!isOwnedSafeDir(created)) {
    throw new Error(`Unable to create safe private gradient cache directory: ${created}`);
  }
  fallbackPrivateDir = created;
  return created;
}

function activeCacheDirIfReady(): string | null {
  const preferred = preferredCacheDir();
  if (isOwnedSafeDir(preferred)) return preferred;
  if (fallbackPrivateDir && isOwnedSafeDir(fallbackPrivateDir)) return fallbackPrivateDir;
  return null;
}

function isSafeCacheFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (st.uid !== process.getuid()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function writeU32(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

/** Fast native-zlib PNG encoder for desktop-rune backdrop files (~3.6x smaller on disk than stored zlib). */
function encodeFastPng(pixels: Uint8ClampedArray, w: number, h: number): Uint8Array {
  const rowBytes = w * 3 + 1;
  const raw = new Uint8Array(rowBytes * h);
  let src = 0;
  let dst = 0;
  for (let y = 0; y < h; y++) {
    raw[dst++] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      raw[dst++] = pixels[src]!;
      raw[dst++] = pixels[src + 1]!;
      raw[dst++] = pixels[src + 2]!;
      src += 4;
    }
  }
  const idatData = deflateSync(raw, { level: 1 });
  const idatLen = idatData.byteLength;
  const png = new Uint8Array(8 + 25 + 12 + idatLen + 12);

  // PNG signature
  png[0] = 137; png[1] = 80; png[2] = 78; png[3] = 71;
  png[4] = 13; png[5] = 10; png[6] = 26; png[7] = 10;

  // IHDR
  writeU32(png, 8, 13);
  png[12] = 73; png[13] = 72; png[14] = 68; png[15] = 82;
  writeU32(png, 16, w);
  writeU32(png, 20, h);
  png[24] = 8; png[25] = 2; png[26] = 0; png[27] = 0; png[28] = 0;
  writeU32(png, 29, Bun.hash.crc32(png.subarray(12, 29)));

  // IDAT
  const idatStart = 33;
  writeU32(png, idatStart, idatLen);
  png[idatStart + 4] = 73; png[idatStart + 5] = 68; png[idatStart + 6] = 65; png[idatStart + 7] = 84;
  png.set(idatData, idatStart + 8);
  const crcEnd = idatStart + 8 + idatLen;
  writeU32(png, crcEnd, Bun.hash.crc32(png.subarray(idatStart + 4, crcEnd)));

  // IEND
  const iendStart = crcEnd + 4;
  writeU32(png, iendStart, 0);
  png[iendStart + 4] = 73; png[iendStart + 5] = 69; png[iendStart + 6] = 78; png[iendStart + 7] = 68;
  writeU32(png, iendStart + 8, 0xae426082);
  return png;
}

function gradientKey(input: GradientFrameInput, w: number, h: number): string {
  const c = input.colors;
  return `g2|${w}x${h}|${input.isDark ? 1 : 0}|${input.flat ? 1 : 0}|${input.mode}|${input.colorMode}|${input.seedKey}|${c.background}|${c.primary}|${c.success}|${c.warning}|${c.info}|${c.interactive}`;
}

function fileNameForKey(key: string): string {
  return `g2-${Bun.hash(key).toString(36)}.png`;
}

function rememberPath(key: string, filePath: string): void {
  if (pathCache.has(key)) pathCache.delete(key);
  else if (pathCache.size >= CACHE_MAX) {
    const oldest = pathCache.keys().next().value;
    if (oldest !== undefined) pathCache.delete(oldest);
  }
  pathCache.set(key, filePath);
}

/** Records a worker-rendered gradient path in the main thread's in-memory LRU cache. */
export function rememberGradientPath(
  input: GradientFrameInput,
  width: number,
  height: number,
  scale: number,
  filePath: string,
): void {
  if (!isSafeCacheFile(filePath)) return;
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  rememberPath(gradientKey(input, w, h), filePath);
}

/** Synchronous cache lookup (in-memory LRU, then validated private disk cache) — zero pixel rendering on hit. */
export function getCachedGradientPath(input: GradientFrameInput, width: number, height: number, scale: number): string | null {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const key = gradientKey(input, w, h);
  const hit = pathCache.get(key);
  if (hit) {
    if (isSafeCacheFile(hit)) {
      pathCache.delete(key);
      pathCache.set(key, hit);
      return hit;
    }
    pathCache.delete(key);
  }
  const dir = activeCacheDirIfReady();
  if (!dir) return null;
  const diskPath = join(dir, fileNameForKey(key));
  if (isSafeCacheFile(diskPath)) {
    try {
      const nowSec = Date.now() / 1000;
      utimesSync(diskPath, nowSec, nowSec);
    } catch {
      // Best-effort LRU mtime refresh.
    }
    rememberPath(key, diskPath);
    return diskPath;
  }
  return null;
}

function writeExclusiveAtomic(dir: string, fileName: string, png: Uint8Array): string {
  const writeOnce = (targetDir: string): string => {
    const targetPath = join(targetDir, fileName);
    const tmpPath = join(targetDir, `.tmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(8).toString("hex")}.png`);
    const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    let closed = false;
    try {
      writeFileSync(fd, png);
      closeSync(fd);
      closed = true;
      renameSync(tmpPath, targetPath);
      return targetPath;
    } catch (err) {
      if (!closed) {
        try { closeSync(fd); } catch {}
      }
      try { unlinkSync(tmpPath); } catch {}
      if (isSafeCacheFile(targetPath)) return targetPath;
      throw err;
    }
  };

  try {
    return writeOnce(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      // Directory was deleted externally; re-create/validate and retry once.
      const recreated = ensureSafeCacheDir();
      return writeOnce(recreated);
    }
    throw err;
  }
}

function maybeEvictDiskCache(dir: string, keepName: string): void {
  writesSinceEvict += 1;
  const now = Date.now();
  if (writesSinceEvict < EVICT_EVERY_WRITES && now - lastEvictAt < EVICT_MIN_INTERVAL_MS) return;
  writesSinceEvict = 0;
  lastEvictAt = now;

  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }

  const kept: Array<{ path: string; size: number; mtimeMs: number }> = [];
  let totalBytes = 0;
  for (const name of names) {
    const full = join(dir, name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const age = now - st.mtimeMs;
    if (name.startsWith(".tmp-")) {
      if (age > TMP_MAX_AGE_MS) {
        try { unlinkSync(full); } catch {}
      }
      continue;
    }
    if (!name.startsWith("g2-") || !name.endsWith(".png")) continue;
    if (name !== keepName && age > DISK_MAX_AGE_MS) {
      try { unlinkSync(full); } catch {}
      continue;
    }
    totalBytes += st.size;
    if (name !== keepName) {
      kept.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    }
  }

  let fileCount = kept.length + 1;
  if (totalBytes <= DISK_MAX_BYTES && fileCount <= DISK_MAX_FILES) return;
  kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of kept) {
    if (totalBytes <= DISK_MAX_BYTES && fileCount <= DISK_MAX_FILES) break;
    try {
      unlinkSync(entry.path);
      totalBytes -= entry.size;
      fileCount -= 1;
    } catch {
      // Ignore concurrent deletion.
    }
  }
}

export async function renderGradientFile({ id, input, width, height, scale }: GradientRequest): Promise<GradientReply> {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const key = gradientKey(input, w, h);
  const cached = pathCache.get(key);
  if (cached) {
    if (isSafeCacheFile(cached)) {
      pathCache.delete(key);
      pathCache.set(key, cached);
      return { id, path: cached, width: w, height: h };
    }
    pathCache.delete(key);
  }

  const dir = ensureSafeCacheDir();
  const fileName = fileNameForKey(key);
  let filePath = join(dir, fileName);

  if (!isSafeCacheFile(filePath)) {
    const pixels = new Uint8ClampedArray(w * h * 4);
    const { bg, blobs } = planGradientFrame(input);
    renderGradientPixels(pixels, w, h, bg, blobs);
    const png = encodeFastPng(pixels, w, h);
    filePath = writeExclusiveAtomic(dir, fileName, png);
    if (!isSafeCacheFile(filePath)) {
      throw new Error(`Failed to publish gradient file: ${filePath}`);
    }
    const publishedDir = filePath.slice(0, filePath.length - fileName.length - 1);
    maybeEvictDiskCache(publishedDir || dir, fileName);
  }

  rememberPath(key, filePath);
  return { id, path: filePath, width: w, height: h };
}
