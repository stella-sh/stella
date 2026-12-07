import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { resolveRipgrepPath } from "./ripgrep.js";
import type { ToolContext } from "./types.js";
import { MAX_OUTPUT, MAX_OUTPUT_LINES } from "./utils.js";

const MAX_INDEXED_SCOPES = 6;
const MAX_FILES_PER_SCOPE = 20_000;
const MAX_WATCHED_DIRS_PER_SCOPE = 16_384;
const MAX_CONTENT_BYTES_PER_SCOPE = 128 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CANDIDATES = 512;
const MAX_DIRTY_FILES = 16;
const MAX_RESULT_BYTES = MAX_OUTPUT + 4096;
const MAX_RESULT_LINES = MAX_OUTPUT_LINES + 1;
const BINARY_SNIFF_THRESHOLD = 64 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const QUAD_BLOOM_THRESHOLD = 256 * 1024;
const QUAD_BLOOM_BITS = 1 << 21;
const QUAD_BLOOM_MASK = QUAD_BLOOM_BITS - 1;
const QUAD_BLOOM_BYTES = QUAD_BLOOM_BITS >>> 3;
const POSTING_LEN_MASK = 0xffff;
const POSTING_LEN_SHIFT = 65_536;
const LINUX_EAGAIN = 11;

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
  content: Buffer | null;
  text: string | null;
  textLower: string | null;
  isBinary: boolean;
  quadBloom: Uint8Array | null;
};

type ScopeIndex = {
  basePath: string;
  fd: number;
  closed: boolean;
  dirty: boolean;
  wdToDir: Map<number, string>;
  ancestorWds: Set<number>;
  files: FileEntry[];
  pathToFileId: Map<string, number>;
  postingIds: Uint32Array;
  postingRanges: Map<number, number>;
  dirtyFileIds: Set<number>;
  needsDirtyRefresh: boolean;
  lastUsedAt: number;
};

const scopeCache = new Map<string, ScopeIndex>();
const buildingScopes = new Map<string, Promise<boolean>>();
const ineligibleScopes = new Map<string, number>();
const INELIGIBLE_TTL_MS = 30_000;

const closeScope = (scope: ScopeIndex): void => {
  if (scope.closed) return;
  scope.closed = true;
  if (scope.fd >= 0) {
    try {
      inotifyLibResolved?.close(scope.fd);
    } catch {}
    scope.fd = -1;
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

type DrainStatus = "clean" | "modified" | "invalidated";

const drainScopeInotify = (scope: ScopeIndex): DrainStatus => {
  if (scope.closed || scope.dirty || scope.fd < 0) return "invalidated";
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

      if (
        (mask & (IN_Q_OVERFLOW | IN_IGNORED | IN_DELETE_SELF | IN_MOVE_SELF)) !== 0
      ) {
        scope.dirty = true;
        return "invalidated";
      }

      if (IGNORE_FILENAMES.has(name)) {
        scope.dirty = true;
        return "invalidated";
      }

      if (scope.ancestorWds.has(wd)) {
        continue;
      }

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
        const fileId = scope.pathToFileId.get(fullPath);
        if (fileId === undefined) {
          // A file not in our indexed set changed (e.g. previously ignored or hidden):
          // safe to ignore unless it was an ignore file (checked above).
          continue;
        }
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

const refreshDirtyFiles = (scope: ScopeIndex): boolean => {
  for (const fileId of scope.dirtyFileIds) {
    const entry = scope.files[fileId];
    if (!entry) return false;
    try {
      const stat = fs.lstatSync(entry.absPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        scope.dirty = true;
        return false;
      }
      if (stat.size > BINARY_SNIFF_THRESHOLD) {
        const binary = sniffIsBinary(entry.absPath);
        if (binary === null) {
          scope.dirty = true;
          return false;
        }
        if (binary) {
          entry.content = null;
          entry.text = null;
          entry.textLower = null;
          entry.isBinary = true;
          entry.quadBloom = null;
          continue;
        }
      }
      if (stat.size > MAX_SINGLE_FILE_BYTES) {
        scope.dirty = true;
        return false;
      }
      const buf = fs.readFileSync(entry.absPath);
      const isBinary = buf.indexOf(0) !== -1;
      entry.content = isBinary ? null : buf;
      entry.text = null;
      entry.textLower = null;
      entry.isBinary = isBinary;
      entry.quadBloom = !isBinary && buf.length >= QUAD_BLOOM_THRESHOLD ? buildQuadBloom(buf) : null;
    } catch {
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
          // rg exits 1 when 0 files are found; treat as empty list if stdout is empty and code === 1.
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
        // rg runs without --follow so symlinks are never traversed or searched;
        // only a symlinked ignore file could change visibility out-of-tree.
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
      const key =
        (LOWER_ASCII[b0]! << 14) | (LOWER_ASCII[b1]! << 7) | LOWER_ASCII[b2]!;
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

const buildScopeIndex = async (
  basePath: string,
  context?: ToolContext,
): Promise<boolean> => {
  const lib = await loadInotifyLib();
  if (!lib) return false;
  const ripgrepPath = await resolveRipgrepPath(context).catch(() => null);
  if (!ripgrepPath) return false;

  const fd = lib.init();
  if (fd < 0) return false;

  const wdToDir = new Map<number, string>();
  const ancestorWds = new Set<number>();
  const watchedDirs = new Set<string>();

  const fail = (markIneligible: boolean): false => {
    try {
      lib.close(fd);
    } catch {}
    if (markIneligible) {
      ineligibleScopes.set(basePath, performance.now() + INELIGIBLE_TTL_MS);
    }
    return false;
  };

  // Watch all directories BEFORE enumerating/reading files to guarantee VFS freshness.
  if (!walkAndWatchDirs(lib, fd, basePath, wdToDir, watchedDirs)) {
    return fail(true);
  }
  if (!watchAncestorIgnoreDirs(lib, fd, basePath, wdToDir, ancestorWds)) {
    return fail(false);
  }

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
  const lastSeenFileId = new Int32Array(1 << 21).fill(-1);
  let totalBytes = 0;

  for (let i = 0; i < fileList.length; i += 1) {
    const absPath = path.isAbsolute(fileList[i]!)
      ? fileList[i]!
      : path.resolve(basePath, fileList[i]!);
    const parentDir = path.dirname(absPath);
    if (!watchedDirs.has(parentDir)) {
      // File lives outside our watched directory set (e.g. inside an unignored hidden/node_modules dir).
      return fail(true);
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      return fail(false);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return fail(true);
    }
    if (stat.size > BINARY_SNIFF_THRESHOLD) {
      const binary = sniffIsBinary(absPath);
      if (binary === null) return fail(false);
      if (binary) {
        const fileId = files.length;
        files.push({
          absPath,
          relPath: path.relative(basePath, absPath),
          baseName: path.basename(absPath),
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
      return fail(true);
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      return fail(false);
    }
    const isBinary = buf.indexOf(0) !== -1;
    if (!isBinary) {
      totalBytes += buf.length;
      if (totalBytes > MAX_CONTENT_BYTES_PER_SCOPE) {
        return fail(true);
      }
    }
    const fileId = files.length;
    files.push({
      absPath,
      relPath: path.relative(basePath, absPath),
      baseName: path.basename(absPath),
      content: isBinary ? null : buf,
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

  let totalPostingEntries = 0;
  for (const list of postingsBuilder.values()) {
    totalPostingEntries += list.length;
  }
  const postingIds = new Uint32Array(totalPostingEntries);
  const postingRanges = new Map<number, number>();
  let cursor = 0;
  for (const [trigram, list] of postingsBuilder) {
    const len = list.length;
    postingRanges.set(trigram, cursor * POSTING_LEN_SHIFT + len);
    for (let j = 0; j < len; j += 1) {
      postingIds[cursor + j] = list[j]!;
    }
    cursor += len;
  }

  const scope: ScopeIndex = {
    basePath,
    fd,
    closed: false,
    dirty: false,
    wdToDir,
    ancestorWds,
    files,
    pathToFileId,
    postingIds,
    postingRanges,
    dirtyFileIds: new Set(),
    needsDirtyRefresh: false,
    lastUsedAt: performance.now(),
  };

  // Verify no structural mutations happened during the build itself.
  const postBuild = drainScopeInotify(scope);
  if (postBuild === "invalidated") {
    closeScope(scope);
    return false;
  }
  if (postBuild === "modified" && !refreshDirtyFiles(scope)) {
    closeScope(scope);
    return false;
  }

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
  if (process.platform !== "linux") return Promise.resolve(false);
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

    if (ch === "|") {
      return null;
    }
    if (ch === "^" || ch === "$") {
      flush();
      continue;
    }
    if (ch === ".") {
      flush();
      continue;
    }
    if (ch === "?" || ch === "*") {
      if (currentRun.length > 0) {
        currentRun = currentRun.slice(0, -1);
      }
      flush();
      continue;
    }
    if (ch === "+") {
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
  if (process.platform !== "linux") return null;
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
  const scope = scopeCache.get(resolvedBase);
  if (!scope) {
    triggerBackgroundBuild(resolvedBase, query.context);
    return null;
  }

  scope.lastUsedAt = performance.now();

  // Synchronous VFS freshness gate before postings lookup.
  const preStatus = drainScopeInotify(scope);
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

  // Intersect CSR posting lists rarest-first.
  const lists: Uint32Array[] = [];
  let zeroPosting = false;
  for (const trigram of trigrams) {
    const packed = scope.postingRanges.get(trigram);
    if (packed === undefined) {
      zeroPosting = true;
      break;
    }
    const len = packed & POSTING_LEN_MASK;
    if (len === 0) {
      zeroPosting = true;
      break;
    }
    const offset = Math.floor(packed / POSTING_LEN_SHIFT);
    lists.push(scope.postingIds.subarray(offset, offset + len));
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

  // Union any modified files so newly added matches in modified files are never missed.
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
    const entry = scope.files[fileId];
    if (!entry || entry.isBinary || !globMatcher(entry)) continue;

    if (entry.quadBloom && quads.length > 0) {
      let bloomHit = true;
      const bloom = entry.quadBloom;
      for (let q = 0; q < quads.length; q += 1) {
        const bit = quads[q]!;
        if ((bloom[bit >>> 3]! & (1 << (bit & 7))) === 0) {
          bloomHit = false;
          break;
        }
      }
      if (!bloomHit) continue;
    }

    if (needleBuf && entry.content && entry.content.indexOf(needleBuf) === -1) {
      continue;
    }

    const text = ensureEntryText(entry, !isRegex && query.caseInsensitive);
    if (text === null) continue;

    // Fast whole-file rejection before splitting lines.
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

  // Post-verification VFS freshness check: ensure nothing changed mid-query.
  const postStatus = drainScopeInotify(scope);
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

const findCoveringScope = (resolvedBase: string): ScopeIndex | null => {
  const exact = scopeCache.get(resolvedBase);
  if (exact) return exact;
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
  return best;
};

export const tryIndexedFiles = (query: IndexedFilesQuery): string[] | null => {
  if (process.platform !== "linux") return null;
  const globMatcher = buildGlobMatcher(query.glob);
  if (!globMatcher) return null;

  const resolvedBase = path.resolve(query.basePath);
  const scope = findCoveringScope(resolvedBase);
  if (!scope) {
    triggerBackgroundBuild(resolvedBase, query.context);
    return null;
  }

  scope.lastUsedAt = performance.now();

  const preStatus = drainScopeInotify(scope);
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
  for (let i = 0; i < scope.files.length; i += 1) {
    const entry = scope.files[i]!;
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

  const postStatus = drainScopeInotify(scope);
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
