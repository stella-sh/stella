import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

type CachedAssetEntry = {
  path: string;
  size: number;
};

const assetCache = new Map<string, CachedAssetEntry>();
const MAX_ASSET_CACHE_ENTRIES = 8;

const currentUid = (): number | null =>
  process.platform !== "win32" && typeof process.getuid === "function"
    ? process.getuid()
    : null;

const defaultWorkerAssetDir = (): string => {
  const uid = currentUid();
  return path.join(os.tmpdir(), `stella-repl-worker-${uid ?? "u"}`);
};

const ensurePrivateDir = (dir: string): boolean => {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const uid = currentUid();
    if (uid !== null) {
      if (stat.uid !== uid) return false;
      if ((stat.mode & 0o777) !== 0o700) {
        chmodSync(dir, 0o700);
        stat = lstatSync(dir);
        if (stat.uid !== uid || (stat.mode & 0o777) !== 0o700) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
};

const verifyAssetFile = (filePath: string, expectedBytes: number): boolean => {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (stat.size !== expectedBytes) return false;
    const uid = currentUid();
    if (uid !== null && stat.uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
};

export const resolveNodeReplWorkerAssetPath = (
  source: string,
  cacheDir?: string,
): string | null => {
  const dir = cacheDir ?? defaultWorkerAssetDir();
  const cacheKey = `${dir}\0${source}`;
  const cached = assetCache.get(cacheKey);
  if (cached && verifyAssetFile(cached.path, cached.size)) {
    return cached.path;
  }

  if (!ensurePrivateDir(dir)) return null;

  const bytes = Buffer.from(source, "utf8");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const assetPath = path.join(dir, `worker-${digest}.mjs`);

  if (!verifyAssetFile(assetPath, bytes.length)) {
    const tmpPath = path.join(
      dir,
      `.tmp-${process.pid}-${randomBytes(6).toString("hex")}.mjs`,
    );
    try {
      writeFileSync(tmpPath, bytes, { mode: 0o600 });
      renameSync(tmpPath, assetPath);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {}
      return null;
    }
    if (!verifyAssetFile(assetPath, bytes.length)) return null;
  }

  if (assetCache.size >= MAX_ASSET_CACHE_ENTRIES) {
    const oldest = assetCache.keys().next().value;
    if (oldest !== undefined) assetCache.delete(oldest);
  }
  assetCache.set(cacheKey, { path: assetPath, size: bytes.length });
  return assetPath;
};
