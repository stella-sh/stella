import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import picomatch from "picomatch";
import { resolveRipgrepPath } from "./ripgrep.js";
import type { ToolContext } from "./types.js";
import { MAX_OUTPUT, MAX_OUTPUT_LINES } from "./utils.js";

const MAX_INDEXED_SCOPES = 6;
const MAX_FILES_PER_SCOPE = 50_000;
const MAX_WATCHED_DIRS_PER_SCOPE = 16_384;
const MAX_INMEM_CONTENT_BYTES_PER_SCOPE = 96 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CANDIDATES = 512;
const MAX_DIRTY_FILES = 64;
const MAX_RESULT_BYTES = MAX_OUTPUT + 4096;
const MAX_RESULT_LINES = MAX_OUTPUT_LINES + 1;
const BINARY_SNIFF_THRESHOLD = 64 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const QUAD_BLOOM_THRESHOLD = 256 * 1024;
const QUAD_BLOOM_BITS = 1 << 21;
const QUAD_BLOOM_MASK = QUAD_BLOOM_BITS - 1;
const QUAD_BLOOM_BYTES = QUAD_BLOOM_BITS >>> 3;
const TRIGRAM_SPACE = 1 << 21;
const LINUX_EAGAIN = 11;

// Binary .tri1 persistent mmap trigram sidecar constants.
const TRI_MAGIC = 0x49525453; // "STRI" (LE)
const TRI_VERSION = 3;
const TRI_HEADER_BYTES = 64;
const TRI_FILE_RECORD_BYTES = 24;
const TRI_FLAG_BINARY = 1;
const TRI_NO_BLOOM = 0xffffffff;
const TRI_BACKGROUND_REFRESH_AGE_MS = 5 * 60_000;
// A directory whose mtime is this close to (or after) the listing that built a .tri1 may hold entries the index lacks
// (coarse filesystem timestamps, or a change racing the listing).
const TRI_DIR_MTIME_SLACK_MS = 2_000;

// Linux inotify constants (x86_64 / arm64).
const IN_NONBLOCK = 0o4000;
const IN_CLOEXEC = 0o2000000;
const IN_MODIFY = 0x00000002;
const IN_ATTRIB = 0x00000004;
const IN_CLOSE_WRITE = 0x00000008;
const IN_MOVED_FROM = 0x00000040;
const IN_MOVED_TO = 0x00000080;
const IN_CREATE = 0x00000100;
const IN_DELETE = 0x00000200;
const IN_DELETE_SELF = 0x00000400;
const IN_MOVE_SELF = 0x00000800;
const IN_Q_OVERFLOW = 0x00004000;
const IN_IGNORED = 0x00008000;
const IN_ISDIR = 0x40000000;

const WATCH_MASK =
  IN_CREATE |
  IN_DELETE |
  IN_MODIFY |
  IN_CLOSE_WRITE |
  IN_MOVED_FROM |
  IN_MOVED_TO |
  IN_ATTRIB |
  IN_DELETE_SELF |
  IN_MOVE_SELF;

const IGNORE_FILENAMES = new Set([".gitignore", ".ignore", ".rgignore", "exclude"]);
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/;
const UNSUPPORTED_REGEX_RE = /\\[wWdDsSpP]|\(\?|\[:/;

const LOWER_ASCII = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) {
  LOWER_ASCII[i] = i >= 65 && i <= 90 ? i + 32 : i;
}

const align8 = (n: number): number => (n + 7) & ~7;

type InotifyLib = {
  init: () => number;
  addWatch: (fd: number, dirPath: string, mask: number) => number;
  readDrain: (fd: number) => number;
  close: (fd: number) => number;
};

let inotifyLibPromise: Promise<InotifyLib | null> | null = null;
let inotifyLibResolved: InotifyLib | null = null;
const drainBuf = Buffer.allocUnsafe(32 * 1024);
const sniffBuf = Buffer.allocUnsafe(BINARY_SNIFF_BYTES);

const loadInotifyLib = (): Promise<InotifyLib | null> => {
  if (inotifyLibPromise) return inotifyLibPromise;
  inotifyLibPromise = (async () => {
    if (process.platform !== "linux") return null;
    if (typeof (globalThis as { Bun?: unknown }).Bun === "undefined") return null;
    try {
      const ffi = await import("bun:ffi");
      const lib = ffi.dlopen("libc.so.6", {
        inotify_init1: { args: [ffi.FFIType.i32], returns: ffi.FFIType.i32 },
        inotify_add_watch: {
          args: [ffi.FFIType.i32, ffi.FFIType.ptr, ffi.FFIType.u32],
          returns: ffi.FFIType.i32,
        },
        read: {
          args: [ffi.FFIType.i32, ffi.FFIType.ptr, ffi.FFIType.u64],
          returns: ffi.FFIType.i64,
        },
        __errno_location: {
          args: [],
          returns: ffi.FFIType.ptr,
        },
        close: { args: [ffi.FFIType.i32], returns: ffi.FFIType.i32 },
      });
      const drainBufPtr = ffi.ptr(drainBuf);
      const resolved: InotifyLib = {
        init: () => lib.symbols.inotify_init1(IN_NONBLOCK | IN_CLOEXEC),
        addWatch: (fd, dirPath, mask) => {
          const cstr = Buffer.from(`${dirPath}\0`, "utf8");
          return lib.symbols.inotify_add_watch(fd, ffi.ptr(cstr), mask);
        },
        readDrain: (fd) => {
          const n = Number(lib.symbols.read(fd, drainBufPtr, drainBuf.length));
          if (n >= 0) return n;
          const errnoPtr = lib.symbols.__errno_location();
          const err = errnoPtr ? ffi.read.i32(errnoPtr, 0) : 0;
          return err === LINUX_EAGAIN ? 0 : -1;
        },
        close: (fd) => lib.symbols.close(fd),
      };
      inotifyLibResolved = resolved;
      return resolved;
    } catch {
      return null;
    }
  })();
  return inotifyLibPromise;
};

type FileEntry = {
  absPath: string;
  relPath: string;
  baseName: string;
  mtimeMs: number;
  size: number;
  content: Buffer | null;
  text: string | null;
  textLower: string | null;
  isBinary: boolean;
  quadBloom: Uint8Array | null;
};

type MmapBacking = {
  raw: Uint8Array;
  fileTableView: DataView;
  pathArena: Uint8Array;
  pathArenaBuf: Buffer;
  bloomArena: Uint8Array;
};

type ScopeIndex = {
  basePath: string;
  realBasePath: string;
  triPath: string;
  ignoreSigLo: number;
  ignoreSigHi: number;
  builtAtMs: number;
  // When the file listing behind a persisted .tri1 started; 0 for scopes built in this process.
  listedAtMs: number;
  // Linux inotify state
  fd: number;
  wdToDir: Map<number, string>;
  ancestorWds: Set<number>;
  // macOS / Windows recursive FSEvents watcher
  fsWatcher: fs.FSWatcher | null;
  watcherPending: boolean;
  closed: boolean;
  dirty: boolean;
  fileCount: number;
  files: Array<FileEntry | undefined>;
  allFilesMaterialized: boolean;
  pathToFileId: Map<string, number> | null;
  starts: Uint32Array;
  postings: Uint32Array;
  mmap: MmapBacking | null;
  dirtyFileIds: Set<number>;
  dirtyRelPaths: Set<string>;
  needsDirtyRefresh: boolean;
  lastUsedAt: number;
};

const scopeCache = new Map<string, ScopeIndex>();
const buildingScopes = new Map<string, Promise<boolean>>();
const ineligibleScopes = new Map<string, number>();
const INELIGIBLE_TTL_MS = 30_000;

const realpathSafe = (dir: string): string => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
};

const resolveGrepCacheDir = (context?: ToolContext): string => {
  const base =
    context?.stellaDataDir?.trim() ||
    process.env.STELLA_DATA_DIR?.trim() ||
    path.join(os.homedir(), ".stella");
  return path.join(base, "cache", "grep-index");
};

const triFilePathFor = (realBasePath: string, context?: ToolContext): string => {
  const hash = crypto.createHash("sha256").update(realBasePath).digest("hex").slice(0, 32);
  return path.join(resolveGrepCacheDir(context), `${hash}.tri1`);
};

/**
 * 64-bit FNV-1a signature over ignore-defining files + `.git/HEAD` up the ancestor chain.
 * Runs in ~0.05-0.15 ms (a handful of statSync calls) and catches ignore-rule edits and git branch switches.
 */
const computeIgnoreSignature = (realBasePath: string): { lo: number; hi: number } => {
  let lo = 0x811c9dc5;
  let hi = 0x9e3779b9;
  const mixInt = (v: number) => {
    lo = Math.imul(lo ^ (v & 0xffff), 0x01000193) >>> 0;
    hi = Math.imul(hi ^ ((v >>> 16) & 0xffff), 0x01000193) >>> 0;
  };
  const mixStr = (s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      lo = Math.imul(lo ^ c, 0x01000193) >>> 0;
      hi = Math.imul(hi ^ (c + i), 0x85ebca6b) >>> 0;
    }
  };
  const mixStat = (filePath: string) => {
    try {
      const st = fs.lstatSync(filePath);
      mixStr(filePath);
      mixInt(st.size >>> 0);
      const mt = Math.floor(st.mtimeMs);
      mixInt(mt >>> 0);
      mixInt(Math.floor(mt / 0x100000000) >>> 0);
    } catch {
      mixInt(0xdead);
    }
  };

  let current = realBasePath;
  for (let depth = 0; depth < 16; depth += 1) {
    mixStat(path.join(current, ".gitignore"));
    mixStat(path.join(current, ".ignore"));
    mixStat(path.join(current, ".rgignore"));
    const gitDir = path.join(current, ".git");
    try {
      const st = fs.lstatSync(gitDir);
      if (st.isDirectory()) {
        mixStat(path.join(gitDir, "info", "exclude"));
        mixStat(path.join(gitDir, "HEAD"));
        break;
      }
      if (st.isFile()) {
        mixStat(gitDir);
        break;
      }
    } catch {}
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return { lo, hi };
};

const closeScope = (scope: ScopeIndex): void => {
  if (scope.closed) return;
  scope.closed = true;
  if (scope.fd >= 0) {
    try {
      inotifyLibResolved?.close(scope.fd);
    } catch {}
    scope.fd = -1;
  }
  if (scope.fsWatcher) {
    try {
      scope.fsWatcher.close();
    } catch {}
    scope.fsWatcher = null;
  }
};

const evictIfNeeded = (keepPath?: string): void => {
  while (scopeCache.size >= MAX_INDEXED_SCOPES) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [key, scope] of scopeCache) {
      if (key === keepPath) continue;
      if (scope.lastUsedAt < oldestTime) {
        oldestTime = scope.lastUsedAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    const evicted = scopeCache.get(oldestKey);
    scopeCache.delete(oldestKey);
    if (evicted) closeScope(evicted);
  }
};

const materializeFileEntry = (scope: ScopeIndex, fileId: number): FileEntry | undefined => {
  const existing = scope.files[fileId];
  if (existing) return existing;
  const mmap = scope.mmap;
  if (!mmap || fileId < 0 || fileId >= scope.fileCount) return undefined;
  const recOff = fileId * TRI_FILE_RECORD_BYTES;
  const pathOffset = mmap.fileTableView.getUint32(recOff, true);
  const pathLen = mmap.fileTableView.getUint16(recOff + 4, true);
  const flags = mmap.fileTableView.getUint16(recOff + 6, true);
  const mtimeMs = mmap.fileTableView.getFloat64(recOff + 8, true);
  const size = mmap.fileTableView.getUint32(recOff + 16, true);
  const bloomIdx = mmap.fileTableView.getUint32(recOff + 20, true);
  const relPath = mmap.pathArenaBuf.toString("utf8", pathOffset, pathOffset + pathLen);
  const absPath = path.join(scope.basePath, relPath);
  const slashIdx = relPath.lastIndexOf("/");
  const baseName = slashIdx === -1 ? relPath : relPath.slice(slashIdx + 1);
  const quadBloom =
    bloomIdx !== TRI_NO_BLOOM && (bloomIdx + 1) * QUAD_BLOOM_BYTES <= mmap.bloomArena.byteLength
      ? mmap.bloomArena.subarray(bloomIdx * QUAD_BLOOM_BYTES, (bloomIdx + 1) * QUAD_BLOOM_BYTES)
      : null;
  const entry: FileEntry = {
    absPath,
    relPath,
    baseName,
    mtimeMs,
    size,
    content: null,
    text: null,
    textLower: null,
    isBinary: (flags & TRI_FLAG_BINARY) !== 0,
    quadBloom,
  };
  scope.files[fileId] = entry;
  return entry;
};

const ensureAllFileEntries = (scope: ScopeIndex): void => {
  if (scope.allFilesMaterialized) return;
  for (let i = 0; i < scope.fileCount; i += 1) {
    if (!scope.files[i]) materializeFileEntry(scope, i);
  }
  scope.allFilesMaterialized = true;
};

const ensurePathToFileId = (scope: ScopeIndex): Map<string, number> => {
  if (scope.pathToFileId) return scope.pathToFileId;
  ensureAllFileEntries(scope);
  const map = new Map<string, number>();
  for (let i = 0; i < scope.fileCount; i += 1) {
    const entry = scope.files[i];
    if (entry) map.set(entry.absPath, i);
  }
  scope.pathToFileId = map;
  return map;
};

const handleFsWatchEvent = (
  scope: ScopeIndex,
  eventType: string,
  rawFilename: string | Buffer | null,
): void => {
  if (scope.closed || scope.dirty) return;
  if (!rawFilename) {
    scope.dirty = true;
    return;
  }
  const rel = (typeof rawFilename === "string" ? rawFilename : Buffer.isBuffer(rawFilename) ? rawFilename.toString("utf8") : String(rawFilename)).replace(/\\/g, "/");
  if (!rel) return;

  // Ignore internal git churn except ignore/HEAD files; ignore node_modules.
  if (rel === ".git" || rel.startsWith(".git/")) {
    if (rel === ".git/HEAD" || rel === ".git/info/exclude") {
      scope.dirty = true;
    }
    return;
  }
  if (rel === "node_modules" || rel.startsWith("node_modules/") || rel.includes("/node_modules/")) {
    return;
  }

  const baseName = path.posix.basename(rel);
  if (IGNORE_FILENAMES.has(baseName)) {
    scope.dirty = true;
    return;
  }
  if (baseName.startsWith(".")) {
    return;
  }

  const absPath = path.join(scope.basePath, rel);
  if (scope.pathToFileId) {
    const fileId = scope.pathToFileId.get(absPath);
    if (fileId !== undefined) {
      if (eventType === "rename") {
        // Rename/delete/recreate: check if still a normal file.
        try {
          const st = fs.lstatSync(absPath);
          if (!st.isFile() || st.isSymbolicLink()) {
            scope.dirty = true;
            return;
          }
        } catch {
          scope.dirty = true;
          return;
        }
      }
      scope.dirtyFileIds.add(fileId);
      scope.needsDirtyRefresh = true;
      if (scope.dirtyFileIds.size > MAX_DIRTY_FILES) {
        scope.dirty = true;
      }
      return;
    }
    // Untracked path changed: if a new regular file appeared, invalidate so we re-index.
    if (eventType === "rename") {
      try {
        const st = fs.lstatSync(absPath);
        if (st.isFile() && !st.isSymbolicLink()) {
          scope.dirty = true;
        }
      } catch {}
    }
    return;
  }

  // Lazy mmap scope hasn't built pathToFileId yet: buffer relPath for resolution on next query.
  scope.dirtyRelPaths.add(rel);
  scope.needsDirtyRefresh = true;
  if (scope.dirtyRelPaths.size > MAX_DIRTY_FILES) {
    scope.dirty = true;
  }
};

const attachRecursiveFsWatcher = (scope: ScopeIndex): boolean => {
  if (scope.closed || scope.fsWatcher) return Boolean(scope.fsWatcher);
  if (process.platform !== "darwin" && process.platform !== "win32") return false;
  try {
    const watcher = fs.watch(
      scope.realBasePath,
      { recursive: true, persistent: false },
      (eventType, filename) => {
        handleFsWatchEvent(scope, eventType, filename);
      },
    );
    watcher.on("error", () => {
      scope.dirty = true;
    });
    scope.fsWatcher = watcher;
    scope.watcherPending = false;
    return true;
  } catch {
    scope.watcherPending = false;
    return false;
  }
};

type DrainStatus = "clean" | "modified" | "invalidated";

const drainScopeEvents = (scope: ScopeIndex): DrainStatus => {
  if (scope.closed || scope.dirty) return "invalidated";

  // Linux inotify path
  if (process.platform === "linux" && scope.fd >= 0) {
    let sawModify = false;
    const lib = inotifyLibResolved;
    if (!lib) {
      scope.dirty = true;
      return "invalidated";
    }
    while (true) {
      const bytesRead = lib.readDrain(scope.fd);
      if (bytesRead < 0) {
        scope.dirty = true;
        return "invalidated";
      }
      if (bytesRead === 0) return sawModify ? "modified" : "clean";

      let offset = 0;
      while (offset + 16 <= bytesRead) {
        const wd = drainBuf.readInt32LE(offset);
        const mask = drainBuf.readUInt32LE(offset + 4);
        const len = drainBuf.readUInt32LE(offset + 12);
        const nameEnd = offset + 16 + len;
        if (nameEnd > bytesRead) {
          scope.dirty = true;
          return "invalidated";
        }
        let name = "";
        if (len > 0) {
          const nulIdx = drainBuf.indexOf(0, offset + 16);
          const end = nulIdx !== -1 && nulIdx < nameEnd ? nulIdx : nameEnd;
          name = drainBuf.toString("utf8", offset + 16, end);
        }
        offset = nameEnd;

        if ((mask & (IN_Q_OVERFLOW | IN_IGNORED | IN_DELETE_SELF | IN_MOVE_SELF)) !== 0) {
          scope.dirty = true;
          return "invalidated";
        }
        if (IGNORE_FILENAMES.has(name)) {
          scope.dirty = true;
          return "invalidated";
        }
        if (scope.ancestorWds.has(wd)) continue;
        if ((mask & IN_ISDIR) !== 0) {
          scope.dirty = true;
          return "invalidated";
        }
        if ((mask & (IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO)) !== 0) {
          scope.dirty = true;
          return "invalidated";
        }
        if ((mask & (IN_MODIFY | IN_CLOSE_WRITE | IN_ATTRIB)) !== 0) {
          const dir = scope.wdToDir.get(wd);
          if (!dir || !name) {
            scope.dirty = true;
            return "invalidated";
          }
          const fullPath = path.join(dir, name);
          const map = ensurePathToFileId(scope);
          const fileId = map.get(fullPath);
          if (fileId === undefined) continue;
          scope.dirtyFileIds.add(fileId);
          scope.needsDirtyRefresh = true;
          sawModify = true;
          if (scope.dirtyFileIds.size > MAX_DIRTY_FILES) {
            scope.dirty = true;
            return "invalidated";
          }
        }
      }
    }
  }

  // Resolve any buffered FSEvents relPaths
  if (scope.dirtyRelPaths.size > 0) {
    const map = ensurePathToFileId(scope);
    for (const rel of scope.dirtyRelPaths) {
      const absPath = path.join(scope.basePath, rel);
      const fileId = map.get(absPath);
      if (fileId !== undefined) {
        scope.dirtyFileIds.add(fileId);
      } else {
        try {
          const st = fs.lstatSync(absPath);
          if (st.isFile() && !st.isSymbolicLink()) {
            scope.dirty = true;
            return "invalidated";
          }
        } catch {}
      }
    }
    scope.dirtyRelPaths.clear();
    if (scope.dirtyFileIds.size > MAX_DIRTY_FILES) {
      scope.dirty = true;
      return "invalidated";
    }
  }

  return scope.needsDirtyRefresh ? "modified" : "clean";
};

const hashQuad = (c0: number, c1: number, c2: number, c3: number): number => {
  let h = ((c0 << 24) | (c1 << 16) | (c2 << 8) | c3) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) & QUAD_BLOOM_MASK;
};

const buildQuadBloom = (buf: Buffer): Uint8Array => {
  const bloom = new Uint8Array(QUAD_BLOOM_BYTES);
  const len = buf.length;
  if (len < 4) return bloom;
  let b0 = buf[0]!;
  let b1 = buf[1]!;
  let b2 = buf[2]!;
  for (let i = 3; i < len; i += 1) {
    const b3 = buf[i]!;
    if ((b0 | b1 | b2 | b3) < 128) {
      const bit = hashQuad(
        LOWER_ASCII[b0]!,
        LOWER_ASCII[b1]!,
        LOWER_ASCII[b2]!,
        LOWER_ASCII[b3]!,
      );
      bloom[bit >>> 3]! |= 1 << (bit & 7);
    }
    b0 = b1;
    b1 = b2;
    b2 = b3;
  }
  return bloom;
};

const sniffIsBinary = (absPath: string): boolean | null => {
  let fd = -1;
  try {
    fd = fs.openSync(absPath, "r");
    const n = fs.readSync(fd, sniffBuf, 0, BINARY_SNIFF_BYTES, 0);
    return sniffBuf.subarray(0, n).indexOf(0) !== -1;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
};

const loadLiveEntryContent = (entry: FileEntry): boolean => {
  try {
    const stat = fs.lstatSync(entry.absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (stat.size > BINARY_SNIFF_THRESHOLD) {
      const binary = sniffIsBinary(entry.absPath);
      if (binary === null) return false;
      if (binary) {
        entry.content = null;
        entry.text = null;
        entry.textLower = null;
        entry.isBinary = true;
        entry.quadBloom = null;
        entry.mtimeMs = stat.mtimeMs;
        entry.size = stat.size;
        return true;
      }
    }
    if (stat.size > MAX_SINGLE_FILE_BYTES) return false;
    const buf = fs.readFileSync(entry.absPath);
    const isBinary = buf.indexOf(0) !== -1;
    entry.content = isBinary ? null : buf;
    entry.text = null;
    entry.textLower = null;
    entry.isBinary = isBinary;
    entry.mtimeMs = stat.mtimeMs;
    entry.size = stat.size;
    entry.quadBloom = null;
    return true;
  } catch {
    return false;
  }
};

const refreshDirtyFiles = (scope: ScopeIndex): boolean => {
  for (const fileId of scope.dirtyFileIds) {
    const entry = materializeFileEntry(scope, fileId);
    if (!entry) return false;
    if (!loadLiveEntryContent(entry)) {
      scope.dirty = true;
      return false;
    }
  }
  scope.needsDirtyRefresh = false;
  return true;
};

const listRipgrepFiles = (ripgrepPath: string, basePath: string): Promise<string[] | null> =>
  new Promise((resolve) => {
    execFile(
      ripgrepPath,
      ["--files", "--color=never", "-0", "--", basePath],
      {
        cwd: basePath,
        encoding: "buffer",
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          const exitCode: unknown = (error as { code?: unknown }).code;
          if (exitCode === 1 && stdout.length === 0) {
            resolve([]);
            return;
          }
          resolve(null);
          return;
        }
        const files: string[] = [];
        let start = 0;
        while (start < stdout.length) {
          const end = stdout.indexOf(0, start);
          if (end === -1) {
            if (start < stdout.length) {
              files.push(stdout.toString("utf8", start));
            }
            break;
          }
          if (end > start) {
            files.push(stdout.toString("utf8", start, end));
          }
          start = end + 1;
        }
        resolve(files);
      },
    );
  });

const walkAndWatchDirs = (
  lib: InotifyLib,
  fd: number,
  basePath: string,
  wdToDir: Map<number, string>,
  watchedDirs: Set<string>,
): boolean => {
  const stack: string[] = [basePath];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (watchedDirs.size >= MAX_WATCHED_DIRS_PER_SCOPE) return false;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      return false;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const wd = lib.addWatch(fd, dir, WATCH_MASK);
    if (wd < 0) return false;
    wdToDir.set(wd, dir);
    watchedDirs.add(dir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        if (IGNORE_FILENAMES.has(entry.name)) return false;
        continue;
      }
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (entry.isDirectory()) {
        stack.push(path.join(dir, entry.name));
      }
    }
  }
  return true;
};

const watchAncestorIgnoreDirs = (
  lib: InotifyLib,
  fd: number,
  basePath: string,
  wdToDir: Map<number, string>,
  ancestorWds: Set<number>,
): boolean => {
  let current = path.dirname(basePath);
  for (let depth = 0; depth < 32; depth += 1) {
    if (!current || current === path.dirname(current)) break;
    const wd = lib.addWatch(fd, current, WATCH_MASK);
    if (wd < 0) return false;
    wdToDir.set(wd, current);
    ancestorWds.add(wd);
    const gitDir = path.join(current, ".git");
    if (fs.existsSync(gitDir)) {
      const infoDir = path.join(gitDir, "info");
      if (fs.existsSync(infoDir)) {
        const infoWd = lib.addWatch(fd, infoDir, WATCH_MASK);
        if (infoWd >= 0) {
          wdToDir.set(infoWd, infoDir);
          ancestorWds.add(infoWd);
        }
      }
      break;
    }
    current = path.dirname(current);
  }
  return true;
};

const indexFileTrigrams = (
  buf: Buffer,
  fileId: number,
  postingsBuilder: Map<number, number[]>,
  lastSeenFileId: Int32Array,
): void => {
  const len = buf.length;
  if (len < 3) return;
  let b0 = buf[0]!;
  let b1 = buf[1]!;
  for (let i = 2; i < len; i += 1) {
    const b2 = buf[i]!;
    if ((b0 | b1 | b2) < 128) {
      const key = (LOWER_ASCII[b0]! << 14) | (LOWER_ASCII[b1]! << 7) | LOWER_ASCII[b2]!;
      if (lastSeenFileId[key] !== fileId) {
        lastSeenFileId[key] = fileId;
        const list = postingsBuilder.get(key);
        if (!list) {
          postingsBuilder.set(key, [fileId]);
        } else {
          list.push(fileId);
        }
      }
    }
    b0 = b1;
    b1 = b2;
  }
};

const writeTriSidecar = (
  triPath: string,
  files: readonly FileEntry[],
  starts: Uint32Array,
  postings: Uint32Array,
  builtAtMs: number,
  listedAtMs: number,
  ignoreSig: { lo: number; hi: number },
): void => {
  try {
    const dir = path.dirname(triPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const fileCount = files.length;
    const relBufs = new Array<Buffer>(fileCount);
    let pathArenaBytes = 0;
    const bloomFiles: Uint8Array[] = [];
    const fileBloomIdx = new Uint32Array(fileCount);
    for (let i = 0; i < fileCount; i += 1) {
      const entry = files[i]!;
      const b = Buffer.from(entry.relPath, "utf8");
      relBufs[i] = b;
      pathArenaBytes += b.length;
      if (entry.quadBloom && entry.quadBloom.byteLength === QUAD_BLOOM_BYTES) {
        fileBloomIdx[i] = bloomFiles.length;
        bloomFiles.push(entry.quadBloom);
      } else {
        fileBloomIdx[i] = TRI_NO_BLOOM;
      }
    }

    const fileTableBytes = fileCount * TRI_FILE_RECORD_BYTES;
    const startsOffset = align8(TRI_HEADER_BYTES + fileTableBytes);
    const startsBytes = (TRIGRAM_SPACE + 1) * 4;
    const postingsOffset = align8(startsOffset + startsBytes);
    const postingsBytes = postings.length * 4;
    const pathArenaOffset = align8(postingsOffset + postingsBytes);
    const bloomArenaOffset = align8(pathArenaOffset + pathArenaBytes);
    const bloomArenaBytes = bloomFiles.length * QUAD_BLOOM_BYTES;
    const totalBytes = bloomArenaOffset + bloomArenaBytes;

    const out = Buffer.allocUnsafe(totalBytes);
    out.fill(0, 0, TRI_HEADER_BYTES);
    // Zero any alignment padding
    if (startsOffset > TRI_HEADER_BYTES + fileTableBytes) {
      out.fill(0, TRI_HEADER_BYTES + fileTableBytes, startsOffset);
    }
    if (postingsOffset > startsOffset + startsBytes) {
      out.fill(0, startsOffset + startsBytes, postingsOffset);
    }
    if (pathArenaOffset > postingsOffset + postingsBytes) {
      out.fill(0, postingsOffset + postingsBytes, pathArenaOffset);
    }
    if (bloomArenaOffset > pathArenaOffset + pathArenaBytes) {
      out.fill(0, pathArenaOffset + pathArenaBytes, bloomArenaOffset);
    }

    // 64-byte header
    out.writeUInt32LE(TRI_MAGIC, 0);
    out.writeUInt32LE(TRI_VERSION, 4);
    out.writeUInt32LE(fileCount, 8);
    out.writeUInt32LE(postings.length, 12);
    out.writeUInt32LE(pathArenaBytes, 16);
    out.writeUInt32LE(bloomFiles.length, 20);
    out.writeDoubleLE(builtAtMs, 24);
    out.writeUInt32LE(ignoreSig.lo >>> 0, 32);
    out.writeUInt32LE(ignoreSig.hi >>> 0, 36);
    out.writeDoubleLE(listedAtMs, 40);

    // File table + path arena
    let pathCursor = 0;
    for (let i = 0; i < fileCount; i += 1) {
      const entry = files[i]!;
      const relBuf = relBufs[i]!;
      const recOff = TRI_HEADER_BYTES + i * TRI_FILE_RECORD_BYTES;
      out.writeUInt32LE(pathCursor, recOff);
      out.writeUInt16LE(Math.min(0xffff, relBuf.length), recOff + 4);
      out.writeUInt16LE(entry.isBinary ? TRI_FLAG_BINARY : 0, recOff + 6);
      out.writeDoubleLE(entry.mtimeMs, recOff + 8);
      out.writeUInt32LE(entry.size >>> 0, recOff + 16);
      out.writeUInt32LE(fileBloomIdx[i]!, recOff + 20);
      relBuf.copy(out, pathArenaOffset + pathCursor);
      pathCursor += relBuf.length;
    }

    // CSR starts + postings
    Buffer.from(starts.buffer, starts.byteOffset, starts.byteLength).copy(out, startsOffset);
    Buffer.from(postings.buffer, postings.byteOffset, postings.byteLength).copy(out, postingsOffset);

    // Persisted quad blooms for large (>=256KB) files
    for (let b = 0; b < bloomFiles.length; b += 1) {
      const bloom = bloomFiles[b]!;
      Buffer.from(bloom.buffer, bloom.byteOffset, bloom.byteLength).copy(
        out,
        bloomArenaOffset + b * QUAD_BLOOM_BYTES,
      );
    }

    const tmpPath = `${triPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, out, { mode: 0o600 });
    fs.renameSync(tmpPath, triPath);
  } catch {
    // Non-fatal: in-memory scope remains valid even if disk cache write fails.
  }
};

const mmapFileReadonly = (filePath: string): Uint8Array | null => {
  try {
    const bunGlobal = (globalThis as { Bun?: { mmap?: (p: string, opts?: { shared?: boolean }) => Uint8Array } }).Bun;
    if (bunGlobal && typeof bunGlobal.mmap === "function") {
      return bunGlobal.mmap(filePath, { shared: true });
    }
    const buf = fs.readFileSync(filePath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    return null;
  }
};

/**
 * Whether a mmap-loaded scope still matches the tree: every indexed file has the size and mtime it was indexed with,
 * and no directory holding indexed files changed since the listing started (a file added, removed or renamed there).
 */
const mmapScopeFresh = (scope: ScopeIndex): boolean => {
  const mmap = scope.mmap;
  if (!mmap) return true;
  if (!(scope.listedAtMs > 0)) return false;
  const dirs = new Set<string>();
  for (let fileId = 0; fileId < scope.fileCount; fileId += 1) {
    const recOff = fileId * TRI_FILE_RECORD_BYTES;
    const pathOffset = mmap.fileTableView.getUint32(recOff, true);
    const pathLen = mmap.fileTableView.getUint16(recOff + 4, true);
    const relPath = mmap.pathArenaBuf.toString("utf8", pathOffset, pathOffset + pathLen);
    const st = fs.lstatSync(path.join(scope.basePath, relPath), { throwIfNoEntry: false });
    if (
      !st ||
      !st.isFile() ||
      st.mtimeMs !== mmap.fileTableView.getFloat64(recOff + 8, true) ||
      st.size >>> 0 !== mmap.fileTableView.getUint32(recOff + 16, true)
    ) {
      return false;
    }
    let slash = relPath.lastIndexOf("/");
    while (slash > 0) {
      const dir = relPath.slice(0, slash);
      if (dirs.has(dir)) break;
      dirs.add(dir);
      slash = relPath.lastIndexOf("/", slash - 1);
    }
  }
  const changedSince = scope.listedAtMs - TRI_DIR_MTIME_SLACK_MS;
  const base = fs.lstatSync(scope.basePath, { throwIfNoEntry: false });
  if (!base || !base.isDirectory() || base.mtimeMs >= changedSince) return false;
  for (const dir of dirs) {
    const st = fs.lstatSync(path.join(scope.basePath, dir), { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || st.mtimeMs >= changedSince) return false;
  }
  return true;
};

/** A cached scope to answer from, or `undefined` once a mmap scope no watcher covers yet turns out stale (dropped). */
const usableCachedScope = (scope: ScopeIndex, context?: ToolContext): ScopeIndex | undefined => {
  if (!scope.mmap || scope.fsWatcher || scope.fd >= 0 || mmapScopeFresh(scope)) return scope;
  if (scopeCache.get(scope.basePath) === scope) scopeCache.delete(scope.basePath);
  closeScope(scope);
  triggerBackgroundBuild(scope.basePath, context);
  return undefined;
};

const tryLoadMmapScope = (resolvedBase: string, context?: ToolContext): ScopeIndex | null => {
  const realBasePath = realpathSafe(resolvedBase);
  const triPath = triFilePathFor(realBasePath, context);
  const raw = mmapFileReadonly(triPath);
  if (!raw || raw.byteLength < TRI_HEADER_BYTES) return null;

  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = dv.getUint32(0, true);
  const version = dv.getUint32(4, true);
  if (magic !== TRI_MAGIC || version !== TRI_VERSION) return null;

  const fileCount = dv.getUint32(8, true);
  const postingsCount = dv.getUint32(12, true);
  const pathArenaBytes = dv.getUint32(16, true);
  const bloomCount = dv.getUint32(20, true);
  const builtAtMs = dv.getFloat64(24, true);
  const storedSigLo = dv.getUint32(32, true);
  const storedSigHi = dv.getUint32(36, true);
  const listedAtMs = dv.getFloat64(40, true);

  const fileTableBytes = fileCount * TRI_FILE_RECORD_BYTES;
  const startsOffset = align8(TRI_HEADER_BYTES + fileTableBytes);
  const startsBytes = (TRIGRAM_SPACE + 1) * 4;
  const postingsOffset = align8(startsOffset + startsBytes);
  const postingsBytes = postingsCount * 4;
  const pathArenaOffset = align8(postingsOffset + postingsBytes);
  const bloomArenaOffset = align8(pathArenaOffset + pathArenaBytes);
  const bloomArenaBytes = bloomCount * QUAD_BLOOM_BYTES;
  const expectedBytes = bloomArenaOffset + bloomArenaBytes;
  if (raw.byteLength !== expectedBytes || fileCount > MAX_FILES_PER_SCOPE) {
    return null;
  }

  const currentSig = computeIgnoreSignature(realBasePath);
  if (currentSig.lo !== storedSigLo || currentSig.hi !== storedSigHi) {
    return null;
  }

  const fileTableView = new DataView(raw.buffer, raw.byteOffset + TRI_HEADER_BYTES, fileTableBytes);
  const starts = new Uint32Array(raw.buffer, raw.byteOffset + startsOffset, TRIGRAM_SPACE + 1);
  const postings = new Uint32Array(raw.buffer, raw.byteOffset + postingsOffset, postingsCount);
  const pathArena = raw.subarray(pathArenaOffset, pathArenaOffset + pathArenaBytes);
  const pathArenaBuf = Buffer.from(raw.buffer, raw.byteOffset + pathArenaOffset, pathArenaBytes);
  const bloomArena = raw.subarray(bloomArenaOffset, bloomArenaOffset + bloomArenaBytes);

  const scope: ScopeIndex = {
    basePath: resolvedBase,
    realBasePath,
    triPath,
    ignoreSigLo: storedSigLo,
    ignoreSigHi: storedSigHi,
    builtAtMs,
    listedAtMs,
    fd: -1,
    wdToDir: new Map(),
    ancestorWds: new Set(),
    fsWatcher: null,
    watcherPending: process.platform === "darwin" || process.platform === "win32",
    closed: false,
    dirty: false,
    fileCount,
    files: new Array<FileEntry | undefined>(fileCount),
    allFilesMaterialized: false,
    pathToFileId: null,
    starts,
    postings,
    mmap: { raw, fileTableView, pathArena, pathArenaBuf, bloomArena },
    dirtyFileIds: new Set(),
    dirtyRelPaths: new Set(),
    needsDirtyRefresh: false,
    lastUsedAt: performance.now(),
  };

  // Nothing watched the tree since this .tri1 was written: an edit, a new file or a removal made meanwhile (by another
  // worker, an editor, git) is in no posting list, so answering from it would miss matches. Verify before trusting it.
  if (!mmapScopeFresh(scope)) {
    triggerBackgroundBuild(resolvedBase, context);
    return null;
  }

  evictIfNeeded(resolvedBase);
  scopeCache.set(resolvedBase, scope);

  // Attach recursive watcher off the cold-query critical path so single-shot cold queries stay <1.5 ms
  // while persistent workers immediately track live edits on the very next event-loop tick.
  if (scope.watcherPending) {
    setImmediate(() => {
      if (!scope.closed && !scope.fsWatcher) {
        attachRecursiveFsWatcher(scope);
      }
    });
  } else if (process.platform === "linux") {
    // On Linux nothing watches a mmap scope: upgrade in background to an inotify-backed scope, and until it lands
    // every query re-verifies the mmap scope (`usableCachedScope`).
    setImmediate(() => {
      if (!scope.closed) triggerBackgroundBuild(resolvedBase, context);
    });
  }

  if (Date.now() - builtAtMs > TRI_BACKGROUND_REFRESH_AGE_MS) {
    triggerBackgroundBuild(resolvedBase, context);
  }

  return scope;
};

const buildScopeIndex = async (
  basePath: string,
  context?: ToolContext,
): Promise<boolean> => {
  const realBasePath = realpathSafe(basePath);
  const ripgrepPath = await resolveRipgrepPath(context).catch(() => null);
  if (!ripgrepPath) return false;

  const isLinux = process.platform === "linux";
  const isFsWatchPlatform = process.platform === "darwin" || process.platform === "win32";
  let fd = -1;
  let lib: InotifyLib | null = null;
  const wdToDir = new Map<number, string>();
  const ancestorWds = new Set<number>();
  const watchedDirs = new Set<string>();
  let preBuildWatcher: fs.FSWatcher | null = null;
  let preBuildInvalidated = false;
  const preBuildChangedRels = new Set<string>();

  const fail = (markIneligible: boolean): false => {
    if (fd >= 0 && lib) {
      try {
        lib.close(fd);
      } catch {}
    }
    if (preBuildWatcher) {
      try {
        preBuildWatcher.close();
      } catch {}
    }
    if (markIneligible) {
      ineligibleScopes.set(basePath, performance.now() + INELIGIBLE_TTL_MS);
    }
    return false;
  };

  if (isLinux) {
    lib = await loadInotifyLib();
    if (!lib) return false;
    fd = lib.init();
    if (fd < 0) return false;
    if (!walkAndWatchDirs(lib, fd, basePath, wdToDir, watchedDirs)) {
      return fail(true);
    }
    if (!watchAncestorIgnoreDirs(lib, fd, basePath, wdToDir, ancestorWds)) {
      return fail(false);
    }
  } else if (isFsWatchPlatform) {
    try {
      preBuildWatcher = fs.watch(
        realBasePath,
        { recursive: true, persistent: false },
        (_eventType, filename) => {
          if (!filename) {
            preBuildInvalidated = true;
            return;
          }
          const rel = String(filename).replace(/\\/g, "/");
          if (!rel || rel === ".git" || rel.startsWith(".git/") || rel === "node_modules" || rel.startsWith("node_modules/")) {
            return;
          }
          if (IGNORE_FILENAMES.has(path.posix.basename(rel))) {
            preBuildInvalidated = true;
            return;
          }
          preBuildChangedRels.add(rel);
          if (preBuildChangedRels.size > MAX_DIRTY_FILES) {
            preBuildInvalidated = true;
          }
        },
      );
      preBuildWatcher.on("error", () => {
        preBuildInvalidated = true;
      });
    } catch {
      preBuildWatcher = null;
    }
  } else {
    return false;
  }

  const listedAtMs = Date.now();
  const ignoreSig = computeIgnoreSignature(realBasePath);
  const fileList = await listRipgrepFiles(ripgrepPath, basePath);
  if (!fileList || fileList.length > MAX_FILES_PER_SCOPE) {
    return fail(Boolean(fileList));
  }

  fileList.sort((a, b) => {
    const pa = a.split("/");
    const pb = b.split("/");
    const n = Math.min(pa.length, pb.length);
    for (let i = 0; i < n; i += 1) {
      if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
    }
    return pa.length - pb.length;
  });

  const files: FileEntry[] = [];
  const pathToFileId = new Map<string, number>();
  const postingsBuilder = new Map<number, number[]>();
  const lastSeenFileId = new Int32Array(TRIGRAM_SPACE).fill(-1);
  let inMemBytes = 0;

  for (let i = 0; i < fileList.length; i += 1) {
    const absPath = path.isAbsolute(fileList[i]!)
      ? fileList[i]!
      : path.resolve(basePath, fileList[i]!);
    if (isLinux) {
      const parentDir = path.dirname(absPath);
      if (!watchedDirs.has(parentDir)) {
        return fail(true);
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      continue;
    }
    const relPath = path.relative(basePath, absPath).replace(/\\/g, "/");
    const baseName = path.basename(absPath);

    if (stat.size > BINARY_SNIFF_THRESHOLD) {
      const binary = sniffIsBinary(absPath);
      if (binary === null) continue;
      if (binary) {
        const fileId = files.length;
        files.push({
          absPath,
          relPath,
          baseName,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          content: null,
          text: null,
          textLower: null,
          isBinary: true,
          quadBloom: null,
        });
        pathToFileId.set(absPath, fileId);
        continue;
      }
    }
    if (stat.size > MAX_SINGLE_FILE_BYTES) {
      const fileId = files.length;
      files.push({
        absPath,
        relPath,
        baseName,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        content: null,
        text: null,
        textLower: null,
        isBinary: true,
        quadBloom: null,
      });
      pathToFileId.set(absPath, fileId);
      continue;
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      continue;
    }
    const isBinary = buf.indexOf(0) !== -1;
    let keepInMem = false;
    if (!isBinary && inMemBytes + buf.length <= MAX_INMEM_CONTENT_BYTES_PER_SCOPE) {
      inMemBytes += buf.length;
      keepInMem = true;
    }
    const fileId = files.length;
    files.push({
      absPath,
      relPath,
      baseName,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      content: !isBinary && keepInMem ? buf : null,
      text: null,
      textLower: null,
      isBinary,
      quadBloom: !isBinary && buf.length >= QUAD_BLOOM_THRESHOLD ? buildQuadBloom(buf) : null,
    });
    pathToFileId.set(absPath, fileId);
    if (!isBinary) {
      indexFileTrigrams(buf, fileId, postingsBuilder, lastSeenFileId);
    }
  }

  // Build dense CSR starts[TRIGRAM_SPACE + 1] + postings[totalPostingEntries]
  const counts = new Uint32Array(TRIGRAM_SPACE);
  let totalPostingEntries = 0;
  for (const [trigram, list] of postingsBuilder) {
    counts[trigram] = list.length;
    totalPostingEntries += list.length;
  }
  const starts = new Uint32Array(TRIGRAM_SPACE + 1);
  let running = 0;
  for (let t = 0; t < TRIGRAM_SPACE; t += 1) {
    starts[t] = running;
    running += counts[t]!;
  }
  starts[TRIGRAM_SPACE] = running;

  const postings = new Uint32Array(totalPostingEntries);
  for (const [trigram, list] of postingsBuilder) {
    const offset = starts[trigram]!;
    for (let j = 0; j < list.length; j += 1) {
      postings[offset + j] = list[j]!;
    }
  }

  const builtAtMs = Date.now();
  const triPath = triFilePathFor(realBasePath, context);

  // Swap preBuildWatcher listener onto live scope
  if (preBuildWatcher) {
    try {
      preBuildWatcher.close();
    } catch {}
    preBuildWatcher = null;
  }

  const scope: ScopeIndex = {
    basePath,
    realBasePath,
    triPath,
    ignoreSigLo: ignoreSig.lo,
    ignoreSigHi: ignoreSig.hi,
    builtAtMs,
    listedAtMs: 0,
    fd,
    wdToDir,
    ancestorWds,
    fsWatcher: null,
    watcherPending: false,
    closed: false,
    dirty: preBuildInvalidated,
    fileCount: files.length,
    files,
    allFilesMaterialized: true,
    pathToFileId,
    starts,
    postings,
    mmap: null,
    dirtyFileIds: new Set(),
    dirtyRelPaths: preBuildChangedRels,
    needsDirtyRefresh: preBuildChangedRels.size > 0,
    lastUsedAt: performance.now(),
  };

  if (isFsWatchPlatform && !scope.dirty) {
    attachRecursiveFsWatcher(scope);
  }

  const postBuild = drainScopeEvents(scope);
  if (postBuild === "invalidated") {
    closeScope(scope);
    return false;
  }
  if (postBuild === "modified" && !refreshDirtyFiles(scope)) {
    closeScope(scope);
    return false;
  }

  // Persist .tri1 binary sidecar atomically for <1.5 ms cold-process queries.
  writeTriSidecar(triPath, files, starts, postings, builtAtMs, listedAtMs, ignoreSig);

  ineligibleScopes.delete(basePath);
  const previous = scopeCache.get(basePath);
  if (previous) closeScope(previous);
  evictIfNeeded(basePath);
  scopeCache.set(basePath, scope);
  return true;
};

export const warmGrepIndex = (
  basePath: string,
  context?: ToolContext,
): Promise<boolean> => {
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") {
    return Promise.resolve(false);
  }
  const resolved = path.resolve(basePath);
  const existing = buildingScopes.get(resolved);
  if (existing) return existing;
  const promise = buildScopeIndex(resolved, context).finally(() => {
    if (buildingScopes.get(resolved) === promise) {
      buildingScopes.delete(resolved);
    }
  });
  buildingScopes.set(resolved, promise);
  return promise;
};

const triggerBackgroundBuild = (basePath: string, context?: ToolContext): void => {
  const blockedUntil = ineligibleScopes.get(basePath);
  if (blockedUntil !== undefined && performance.now() < blockedUntil) return;
  if (buildingScopes.has(basePath)) return;
  void warmGrepIndex(basePath, context).catch(() => undefined);
};

const extractAsciiNgramsFromRun = (
  run: string,
  trigrams: Set<number>,
  quads: Set<number>,
): void => {
  if (run.length < 3) return;
  const buf = Buffer.from(run, "utf8");
  for (let i = 2; i < buf.length; i += 1) {
    const b0 = buf[i - 2]!;
    const b1 = buf[i - 1]!;
    const b2 = buf[i]!;
    if ((b0 | b1 | b2) < 128) {
      trigrams.add((LOWER_ASCII[b0]! << 14) | (LOWER_ASCII[b1]! << 7) | LOWER_ASCII[b2]!);
    }
    if (i >= 3) {
      const bm = buf[i - 3]!;
      if ((bm | b0 | b1 | b2) < 128) {
        quads.add(
          hashQuad(
            LOWER_ASCII[bm]!,
            LOWER_ASCII[b0]!,
            LOWER_ASCII[b1]!,
            LOWER_ASCII[b2]!,
          ),
        );
      }
    }
  }
};

const extractRequiredNgrams = (
  pattern: string,
): { trigrams: number[]; quads: number[] } | null => {
  if (pattern.length < 3) return null;
  const trigrams = new Set<number>();
  const quads = new Set<number>();
  if (!REGEX_META_RE.test(pattern)) {
    extractAsciiNgramsFromRun(pattern, trigrams, quads);
    return trigrams.size > 0 ? { trigrams: [...trigrams], quads: [...quads] } : null;
  }
  if (UNSUPPORTED_REGEX_RE.test(pattern)) return null;
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern.charCodeAt(i) >= 128) return null;
  }

  let parenDepth = 0;
  let inCharClass = false;
  let currentRun = "";
  const flush = () => {
    if (currentRun.length >= 3) extractAsciiNgramsFromRun(currentRun, trigrams, quads);
    currentRun = "";
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (inCharClass) {
      if (ch === "\\" && i + 1 < pattern.length) {
        i += 1;
        continue;
      }
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= pattern.length) return null;
      const next = pattern[i + 1]!;
      i += 1;
      if (parenDepth === 0) {
        if (/[.*+?^${}()|[\]\\/_:\-=]/.test(next)) {
          currentRun += next;
        } else {
          flush();
        }
      }
      continue;
    }
    if (ch === "[") {
      flush();
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      flush();
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      flush();
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth > 0) continue;

    if (ch === "|") return null;
    if (ch === "^" || ch === "$" || ch === "." || ch === "+") {
      flush();
      continue;
    }
    if (ch === "?" || ch === "*") {
      if (currentRun.length > 0) currentRun = currentRun.slice(0, -1);
      flush();
      continue;
    }
    if (ch === "{") {
      const closeIdx = pattern.indexOf("}", i + 1);
      if (closeIdx === -1) return null;
      const quant = pattern.slice(i + 1, closeIdx);
      const minMatch = quant.match(/^(\d+)/);
      if (!minMatch || Number(minMatch[1]) === 0) {
        if (currentRun.length > 0) currentRun = currentRun.slice(0, -1);
      }
      flush();
      i = closeIdx;
      continue;
    }
    currentRun += ch;
  }
  flush();
  return trigrams.size > 0 ? { trigrams: [...trigrams], quads: [...quads] } : null;
};

const intersectSorted = (a: Uint32Array, b: Uint32Array): Uint32Array => {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      out.push(va);
      i += 1;
      j += 1;
    } else if (va < vb) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return Uint32Array.from(out);
};

const buildGlobMatcher = (
  glob: string | undefined,
): ((entry: FileEntry) => boolean) | null => {
  if (!glob) return () => true;
  if (glob.startsWith("!") || glob.includes("{") || glob.includes("[")) {
    return null;
  }
  try {
    const hasSlash = glob.includes("/");
    const matcher = picomatch(glob, {
      dot: false,
      basename: !hasSlash,
    });
    return hasSlash
      ? (entry) => matcher(entry.relPath)
      : (entry) => matcher(entry.baseName);
  } catch {
    return null;
  }
};

export type IndexedGrepHit =
  | {
      status: "matched";
      output: string;
    }
  | {
      status: "no_match";
      skipCaseInsensitiveProbe: boolean;
      skipLiteralProbe: boolean;
    };

export type IndexedGrepQuery = {
  basePath: string;
  pattern: string;
  glob?: string;
  type?: string;
  outputMode: string;
  caseInsensitive: boolean;
  contextLines?: number;
  maxResults: number;
  context?: ToolContext;
};

const ensureEntryLoadedAndFresh = (
  scope: ScopeIndex,
  fileId: number,
  entry: FileEntry,
  context?: ToolContext,
): boolean => {
  if (entry.content !== null) {
    // If mmap-loaded without active watcher yet, verify live stat once.
    if (scope.mmap && !scope.fsWatcher && scope.fd < 0) {
      try {
        const st = fs.lstatSync(entry.absPath);
        if (!st.isFile() || st.isSymbolicLink()) return false;
        if (st.mtimeMs !== entry.mtimeMs || st.size !== entry.size) {
          scope.dirtyFileIds.add(fileId);
          triggerBackgroundBuild(scope.basePath, context);
          return loadLiveEntryContent(entry);
        }
      } catch {
        return false;
      }
    }
    return true;
  }
  if (entry.isBinary) return false;
  const prevMtime = entry.mtimeMs;
  const prevSize = entry.size;
  if (!loadLiveEntryContent(entry)) {
    return false;
  }
  if (entry.mtimeMs !== prevMtime || entry.size !== prevSize) {
    scope.dirtyFileIds.add(fileId);
    triggerBackgroundBuild(scope.basePath, context);
  }
  return !entry.isBinary && entry.content !== null;
};

const ensureEntryText = (entry: FileEntry, needLower: boolean): string | null => {
  if (entry.isBinary || !entry.content) return null;
  if (entry.text === null) {
    entry.text = entry.content.toString("utf8");
  }
  if (needLower && entry.textLower === null) {
    entry.textLower = entry.text.toLowerCase();
  }
  return entry.text;
};

export const tryIndexedGrep = (query: IndexedGrepQuery): IndexedGrepHit | null => {
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") {
    return null;
  }
  if (query.type) return null;
  if (
    query.outputMode !== "files_with_matches" &&
    query.outputMode !== "count" &&
    query.outputMode !== "content"
  ) {
    return null;
  }
  if (query.pattern.length < 3) return null;

  const globMatcher = buildGlobMatcher(query.glob);
  if (!globMatcher) return null;

  const ngrams = extractRequiredNgrams(query.pattern);
  if (!ngrams) return null;
  const { trigrams, quads } = ngrams;

  const isRegex = REGEX_META_RE.test(query.pattern);
  let regex: RegExp | null = null;
  if (isRegex) {
    try {
      regex = new RegExp(query.pattern, query.caseInsensitive ? "im" : "m");
    } catch {
      return null;
    }
  }

  const resolvedBase = path.resolve(query.basePath);
  const cached = scopeCache.get(resolvedBase);
  let scope = cached ? usableCachedScope(cached, query.context) : undefined;
  if (!cached) {
    scope = tryLoadMmapScope(resolvedBase, query.context) ?? undefined;
  }
  if (!scope) {
    triggerBackgroundBuild(resolvedBase, query.context);
    return null;
  }

  scope.lastUsedAt = performance.now();

  const preStatus = drainScopeEvents(scope);
  if (preStatus === "invalidated") {
    scopeCache.delete(resolvedBase);
    closeScope(scope);
    triggerBackgroundBuild(resolvedBase, query.context);
    return null;
  }
  if ((preStatus === "modified" || scope.needsDirtyRefresh) && !refreshDirtyFiles(scope)) {
    scopeCache.delete(resolvedBase);
    closeScope(scope);
    triggerBackgroundBuild(resolvedBase, query.context);
    return null;
  }

  // O(1) CSR postings lookup via direct starts[trigram]..starts[trigram + 1]
  const lists: Uint32Array[] = [];
  let zeroPosting = false;
  for (let t = 0; t < trigrams.length; t += 1) {
    const tri = trigrams[t]!;
    const start = scope.starts[tri]!;
    const end = scope.starts[tri + 1]!;
    if (end <= start) {
      zeroPosting = true;
      break;
    }
    lists.push(scope.postings.subarray(start, end));
  }

  let candidateIds: number[];
  if (zeroPosting) {
    candidateIds = [];
  } else {
    lists.sort((a, b) => a.length - b.length);
    if (lists.length === 1 && scope.dirtyFileIds.size === 0 && lists[0]!.length > MAX_CANDIDATES) {
      return null;
    }
    let current = lists[0]!;
    for (let i = 1; i < lists.length && current.length > 0; i += 1) {
      current = intersectSorted(current, lists[i]!);
    }
    candidateIds = Array.from(current);
  }

  if (scope.dirtyFileIds.size > 0) {
    const set = new Set<number>(candidateIds);
    for (const dirtyId of scope.dirtyFileIds) set.add(dirtyId);
    candidateIds = [...set].sort((a, b) => a - b);
  }

  if (candidateIds.length > MAX_CANDIDATES) {
    return null;
  }

  const needle = query.caseInsensitive ? query.pattern.toLowerCase() : query.pattern;
  const needleBuf = !isRegex && !query.caseInsensitive ? Buffer.from(query.pattern, "utf8") : null;
  const ctxLines =
    query.outputMode === "content" && query.contextLines && query.contextLines > 0
      ? Math.floor(query.contextLines)
      : 0;
  const maxCount = Math.max(1, Math.floor(query.maxResults));

  const outLines: string[] = [];
  let outBytes = 0;
  let capped = false;
  let hasPriorFileWithContext = false;

  const pushLine = (line: string): boolean => {
    outLines.push(line);
    outBytes += Buffer.byteLength(line, "utf8") + 1;
    if (outBytes >= MAX_RESULT_BYTES || outLines.length >= MAX_RESULT_LINES) {
      capped = true;
      return false;
    }
    return true;
  };

  for (const fileId of candidateIds) {
    if (capped) break;
    const entry = materializeFileEntry(scope, fileId);
    if (!entry || entry.isBinary || !globMatcher(entry)) continue;

    // Zero-disk-read rejection for large (>=256KB) files via persisted mmap quadBloom when stat matches.
    if (entry.quadBloom && quads.length > 0 && !scope.dirtyFileIds.has(fileId)) {
      let bloomHit = true;
      const bloom = entry.quadBloom;
      for (let q = 0; q < quads.length; q += 1) {
        const bit = quads[q]!;
        if ((bloom[bit >>> 3]! & (1 << (bit & 7))) === 0) {
          bloomHit = false;
          break;
        }
      }
      if (!bloomHit) {
        if (entry.content !== null) continue;
        // Verify file has not been modified on disk since .tri1 was built before trusting persisted bloom.
        try {
          const st = fs.lstatSync(entry.absPath);
          if (st.isFile() && !st.isSymbolicLink() && st.mtimeMs === entry.mtimeMs && st.size === entry.size) {
            continue;
          }
        } catch {
          continue;
        }
      }
    }

    if (!ensureEntryLoadedAndFresh(scope, fileId, entry, query.context)) continue;

    if (needleBuf && entry.content && entry.content.indexOf(needleBuf) === -1) {
      continue;
    }

    const text = ensureEntryText(entry, !isRegex && query.caseInsensitive);
    if (text === null) continue;

    if (!isRegex) {
      const haystack = query.caseInsensitive ? entry.textLower! : text;
      if (!haystack.includes(needle)) continue;
    } else if (!text.includes("\r") && !regex!.test(text)) {
      continue;
    }

    if (query.outputMode === "files_with_matches") {
      if (isRegex && text.includes("\r")) {
        const lines = text.split("\n");
        let found = false;
        for (let idx = 0; idx < lines.length; idx += 1) {
          const line = lines[idx]!.endsWith("\r") ? lines[idx]!.slice(0, -1) : lines[idx]!;
          if (regex!.test(line)) {
            found = true;
            break;
          }
        }
        if (!found) continue;
      }
      if (!pushLine(entry.absPath)) break;
      continue;
    }

    const rawLines = text.split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    if (query.outputMode === "count") {
      let count = 0;
      for (let idx = 0; idx < rawLines.length; idx += 1) {
        const line = rawLines[idx]!.endsWith("\r")
          ? rawLines[idx]!.slice(0, -1)
          : rawLines[idx]!;
        const matched = isRegex
          ? regex!.test(line)
          : query.caseInsensitive
            ? line.toLowerCase().includes(needle)
            : line.includes(needle);
        if (matched) {
          count += 1;
          if (count >= maxCount) break;
        }
      }
      if (count > 0) {
        if (!pushLine(`${entry.absPath}:${count}`)) break;
      }
      continue;
    }

    // outputMode === "content"
    const matchLineIndices: number[] = [];
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const line = rawLines[idx]!.endsWith("\r")
        ? rawLines[idx]!.slice(0, -1)
        : rawLines[idx]!;
      const matched = isRegex
        ? regex!.test(line)
        : query.caseInsensitive
          ? line.toLowerCase().includes(needle)
          : line.includes(needle);
      if (matched) {
        matchLineIndices.push(idx);
        if (matchLineIndices.length >= maxCount) break;
      }
    }
    if (matchLineIndices.length === 0) continue;

    if (ctxLines === 0) {
      for (const idx of matchLineIndices) {
        const line = rawLines[idx]!.endsWith("\r")
          ? rawLines[idx]!.slice(0, -1)
          : rawLines[idx]!;
        if (!pushLine(`${entry.absPath}:${idx + 1}:${line}`)) break;
      }
    } else {
      if (hasPriorFileWithContext) {
        if (!pushLine("--")) break;
      }
      hasPriorFileWithContext = true;
      const matchSet = new Set(matchLineIndices);
      let lastPrinted = -2;
      for (const matchIdx of matchLineIndices) {
        const start = Math.max(0, matchIdx - ctxLines);
        const end = Math.min(rawLines.length - 1, matchIdx + ctxLines);
        if (lastPrinted >= 0 && start > lastPrinted + 1) {
          if (!pushLine("--")) break;
        }
        const from = Math.max(start, lastPrinted + 1);
        for (let idx = from; idx <= end; idx += 1) {
          const line = rawLines[idx]!.endsWith("\r")
            ? rawLines[idx]!.slice(0, -1)
            : rawLines[idx]!;
          const isLineMatch =
            matchSet.has(idx) ||
            (idx > matchIdx &&
              (isRegex
                ? regex!.test(line)
                : query.caseInsensitive
                  ? line.toLowerCase().includes(needle)
                  : line.includes(needle)));
          const sep = isLineMatch ? ":" : "-";
          if (!pushLine(`${entry.absPath}${sep}${idx + 1}${sep}${line}`)) break;
          lastPrinted = idx;
        }
        if (capped) break;
      }
    }
  }

  const postStatus = drainScopeEvents(scope);
  if (postStatus !== "clean") {
    if (postStatus === "invalidated") {
      scopeCache.delete(resolvedBase);
      closeScope(scope);
      triggerBackgroundBuild(resolvedBase, query.context);
    }
    return null;
  }

  if (outLines.length === 0) {
    return {
      status: "no_match",
      skipCaseInsensitiveProbe: candidateIds.length === 0,
      skipLiteralProbe: !isRegex,
    };
  }

  return {
    status: "matched",
    output: `${outLines.join("\n")}\n`,
  };
};

export type IndexedFilesQuery = {
  basePath: string;
  glob?: string;
  maxResults?: number;
  context?: ToolContext;
};

const findCoveringScope = (resolvedBase: string, context?: ToolContext): ScopeIndex | null => {
  const exact = scopeCache.get(resolvedBase);
  if (exact) return usableCachedScope(exact, context) ?? null;
  let best: ScopeIndex | null = null;
  for (const scope of scopeCache.values()) {
    const prefix = scope.basePath.endsWith(path.sep)
      ? scope.basePath
      : `${scope.basePath}${path.sep}`;
    if (resolvedBase.startsWith(prefix)) {
      if (!best || scope.basePath.length > best.basePath.length) {
        best = scope;
      }
    }
  }
  if (best) return usableCachedScope(best, context) ?? null;
  return tryLoadMmapScope(resolvedBase, context);
};

export const tryIndexedFiles = (query: IndexedFilesQuery): string[] | null => {
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") {
    return null;
  }
  const globMatcher = buildGlobMatcher(query.glob);
  if (!globMatcher) return null;

  const resolvedBase = path.resolve(query.basePath);
  const scope = findCoveringScope(resolvedBase, query.context);
  if (!scope) {
    triggerBackgroundBuild(resolvedBase, query.context);
    return null;
  }

  scope.lastUsedAt = performance.now();

  const preStatus = drainScopeEvents(scope);
  if (preStatus === "invalidated") {
    scopeCache.delete(scope.basePath);
    closeScope(scope);
    triggerBackgroundBuild(scope.basePath, query.context);
    return null;
  }
  if ((preStatus === "modified" || scope.needsDirtyRefresh) && !refreshDirtyFiles(scope)) {
    scopeCache.delete(scope.basePath);
    closeScope(scope);
    triggerBackgroundBuild(scope.basePath, query.context);
    return null;
  }

  ensureAllFileEntries(scope);

  const isExactScope = scope.basePath === resolvedBase;
  const subPrefix = isExactScope
    ? ""
    : resolvedBase.endsWith(path.sep)
      ? resolvedBase
      : `${resolvedBase}${path.sep}`;
  const limit =
    query.maxResults !== undefined && query.maxResults > 0
      ? Math.floor(query.maxResults)
      : Number.POSITIVE_INFINITY;

  const matched: string[] = [];
  for (let i = 0; i < scope.fileCount; i += 1) {
    const entry = scope.files[i];
    if (!entry) continue;
    if (!isExactScope && !entry.absPath.startsWith(subPrefix)) continue;
    if (query.glob) {
      const targetEntry = isExactScope
        ? entry
        : {
            ...entry,
            relPath: entry.absPath.slice(subPrefix.length),
          };
      if (!globMatcher(targetEntry)) continue;
    }
    matched.push(entry.absPath);
    if (matched.length >= limit) break;
  }

  const postStatus = drainScopeEvents(scope);
  if (postStatus !== "clean") {
    if (postStatus === "invalidated") {
      scopeCache.delete(scope.basePath);
      closeScope(scope);
      triggerBackgroundBuild(scope.basePath, query.context);
    }
    return null;
  }

  return matched;
};
