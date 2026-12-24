import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants as fsConstants, createReadStream, existsSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  lutimes,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  isWorldUnsyncedPath,
  WORLD_UNSYNCED_PATHS,
} from "@stella/contracts/cloud-tool-home";

export type WorldListingEntry = {
  path: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  mtime: number;
  size: number;
  sha256?: string;
  target?: string;
};

export type WorldLocalIdentity = { ino?: number; ctimeMs?: number };

export type WorldIndexEntry = Omit<WorldListingEntry, "path"> & WorldLocalIdentity;

export type WorldIndex = Record<string, WorldIndexEntry>;

export type WorldExpectation = WorldIndexEntry | null;

export type WorldTreeOperation =
  | { op: "delete"; path: string; expect: WorldExpectation }
  | { op: "dir"; path: string; mode: number; expect: WorldExpectation }
  | {
      op: "file";
      path: string;
      mode: number;
      mtime: number;
      size: number;
      sha256: string;
      expect: WorldExpectation;
    }
  | { op: "symlink"; path: string; target: string; mtime: number; expect: WorldExpectation }
  | { op: "times"; path: string; mtime: number };

export type WorldApplyResult = {
  applied: number;
  unavailable: string[];
  kept: string[];
  identities: Record<string, { ino: number; ctimeMs: number }>;
};
export const WORLD_PATH_LIMIT_BYTES = 1_024;
export const WORLD_FILE_LIMIT_BYTES = 20 * 1024 * 1024 * 1024;
export const WORLD_ENTRY_LIMIT = 200_000;
const STAGING = ".stella/sync-staging";

const isErrno = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

export const validateRelativePath = (value: string): string => {
  if (
    !value ||
    Buffer.byteLength(value, "utf8") > WORLD_PATH_LIMIT_BYTES ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Invalid world path: ${value}`);
  }
  return value;
};

const absoluteWorldPath = (root: string, relative: string): string => {
  const normalized = validateRelativePath(relative);
  const absolute = path.resolve(root, normalized);
  const boundary = `${path.resolve(root)}${path.sep}`;
  if (!absolute.startsWith(boundary)) {
    throw new Error(`World path escapes its root: ${relative}`);
  }
  return absolute;
};

const isNodeModulesDirectory = (relative: string): boolean =>
  relative === "node_modules" || relative.endsWith("/node_modules");

const isDriveCopy = (relative: string): boolean => relative === "drive";

const isSyncStaging = (relative: string): boolean =>
  relative === STAGING || relative.startsWith(`${STAGING}/`);

const LEGACY_MARKER = ".stella/world-manifest";

export const isSyncedPath = (relative: string): boolean =>
  relative !== LEGACY_MARKER &&
  !isSyncStaging(relative) &&
  !isWorldUnsyncedPath(relative) &&
  !isDriveCopy(relative) &&
  !relative.startsWith("drive/");

/**
 * Directories that only hold rebuildable tool output: Python virtualenvs (pyvenv.cfg) and conda environments
 * (conda-meta), anything tagged as a cache by the Cache Directory Tagging spec (CACHEDIR.TAG: Cargo's target/,
 * pytest and ruff caches, ...) and __pycache__. They stay in the sandbox and are never sent to the world: one venv
 * with CUDA wheels is gigabytes in thousands of files, and every other sandbox of the owner would download it.
 * Something already saved from such a directory before stays as it was (neither re-sent nor deleted).
 */
const ENVIRONMENT_MARKERS = ["pyvenv.cfg", "conda-meta", "CACHEDIR.TAG"] as const;

export const isEnvironmentDirectory = (absolute: string, name: string): boolean =>
  name === "__pycache__" || ENVIRONMENT_MARKERS.some((marker) => existsSync(path.join(absolute, marker)));

const indexedNodeModulesDirectories = (index: WorldIndex): Set<string> => {
  const directories = new Set<string>();
  for (const entryPath of Object.keys(index)) {
    const segments = entryPath.split("/");
    for (let at = 0; at < segments.length; at += 1) {
      if (segments[at] === "node_modules") {
        directories.add(segments.slice(0, at + 1).join("/"));
      }
    }
  }
  return directories;
};

class WorldFileShrankError extends Error {
  constructor(filePath: string) {
    super(`World file shrank while it was read: ${filePath}`);
    this.name = "WorldFileShrankError";
  }
}

const fileSha256 = async (filePath: string, size: number): Promise<string> => {
  const hash = createHash("sha256");
  let read = 0;
  if (size > 0) {
    for await (const chunk of createReadStream(filePath, {
      start: 0,
      end: size - 1,
    })) {
      hash.update(chunk as Buffer);
      read += (chunk as Buffer).byteLength;
    }
  }
  if (read !== size) throw new WorldFileShrankError(filePath);
  return hash.digest("hex");
};

export const listWorldTree = async (
  root: string,
  previous: WorldIndex,
): Promise<{ entries: WorldListingEntry[]; index: WorldIndex; oversized: string[] }> => {
  const entries: WorldListingEntry[] = [];
  const index: WorldIndex = {};
  const oversized: string[] = [];
  const durableNodeModules = indexedNodeModulesDirectories(previous);
  const restoring = existsSync(path.join(path.dirname(root), ".world-restore.pending"));
  let sortedPrevious: string[] | undefined;
  const priorPathsUnder = function* (directory: string): Generator<string> {
    sortedPrevious ??= Object.keys(previous).sort();
    const prefix = `${directory}/`;
    let low = 0;
    let high = sortedPrevious.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (sortedPrevious[middle]! < prefix) low = middle + 1;
      else high = middle;
    }
    for (let at = low; at < sortedPrevious.length && sortedPrevious[at]!.startsWith(prefix); at += 1) {
      yield sortedPrevious[at]!;
    }
  };
  const walk = async (
    relative: string,
    insideDurableNodeModules = false,
  ): Promise<void> => {
    const absolute = relative ? absoluteWorldPath(root, relative) : root;
    const names = (await readdir(absolute)).sort((left, right) =>
      left.localeCompare(right),
    );
    for (const name of names) {
      const child = relative ? `${relative}/${name}` : name;
      if (Buffer.byteLength(child, "utf8") > WORLD_PATH_LIMIT_BYTES) {
        throw new Error(`World path exceeds 1024 UTF-8 bytes: ${child}`);
      }
      if (!isSyncedPath(child)) continue;
      const childPath = absoluteWorldPath(root, child);
      let stat = await lstat(childPath).catch((error: unknown) => {
        // Something never saved that is gone again, such as a temporary file: the agent goes on working during a save.
        if (isErrno(error, "ENOENT") && (!previous[child] || skippedDeferred(root, child, previous[child]))) return null;
        throw error;
      });
      if (!stat) continue;
      const kind = stat.isSymbolicLink()
        ? "symlink"
        : stat.isDirectory()
          ? "dir"
          : stat.isFile()
            ? "file"
            : null;
      // A socket, pipe or device holds nothing to save: it lives only as long as the process or machine it belongs to.
      if (!kind) continue;
      const durableNodeModulesEntry =
        insideDurableNodeModules || durableNodeModules.has(child);
      if (
        kind === "dir" &&
        isNodeModulesDirectory(child) &&
        !durableNodeModulesEntry
      ) {
        continue;
      }
      let sha256: string | undefined;
      let trustedBlind = false;
      if (kind === "dir" && isEnvironmentDirectory(childPath, name)) {
        const prior = previous[child];
        if (prior) {
          entries.push({ path: child, ...prior });
          index[child] = prior;
          for (const kept of priorPathsUnder(child)) {
            const keptPrior = previous[kept]!;
            entries.push({ path: kept, ...keptPrior });
            index[kept] = keptPrior;
          }
        }
        continue;
      }
      if (kind === "file" && stat.size > WORLD_FILE_LIMIT_BYTES) {
        oversized.push(child);
        for (const [kept, prior] of Object.entries(previous)) {
          if (kept !== child && !kept.startsWith(`${child}/`)) continue;
          entries.push({ path: kept, ...prior });
          index[kept] = prior;
        }
        continue;
      }
      if (kind === "file") {
        const prior = previous[child];
        for (let attempt = 1; sha256 === undefined; attempt += 1) {
          if (stat.size > WORLD_FILE_LIMIT_BYTES) {
            throw new Error(`World file grew past the 20 GiB file limit while it was read: ${child}`);
          }
          if (
            prior?.kind === "file" &&
            prior.sha256 &&
            prior.size === stat.size &&
            prior.mtime === Math.trunc(stat.mtimeMs) &&
            (prior.ctimeMs === undefined || (prior.ctimeMs === stat.ctimeMs && prior.ino === stat.ino))
          ) {
            sha256 = prior.sha256;
            trustedBlind = prior.ctimeMs === undefined && restoring;
            break;
          }
          try {
            sha256 = await fileSha256(childPath, stat.size);
          } catch (error) {
            if (!(error instanceof WorldFileShrankError) || attempt >= 3) {
              throw error;
            }
            const again = await lstat(childPath);
            if (!again.isFile()) throw error;
            stat = again;
          }
        }
      }
      const common = {
        mode: stat.mode & 0o7777,
        mtime: Math.trunc(stat.mtimeMs),
        size: kind === "dir" ? 0 : stat.size,
      };
      if (kind === "symlink") {
        const target = await readlink(childPath);
        entries.push({ path: child, ...common, kind, target });
        index[child] = { ...common, kind, target };
      } else if (kind === "dir") {
        entries.push({ path: child, ...common, kind });
        index[child] = { ...common, kind };
        await walk(child, durableNodeModulesEntry);
      } else if (sha256 !== undefined) {
        const identity = trustedBlind ? {} : { ino: stat.ino, ctimeMs: stat.ctimeMs };
        const listed: WorldListingEntry = { path: child, ...common, kind, sha256 };
        entries.push(Object.assign(listed, identity));
        index[child] = { ...common, kind, sha256, ...identity };
      }
      if (entries.length > WORLD_ENTRY_LIMIT) {
        throw new Error("World projection exceeds 200000 entries.");
      }
    }
  };
  await walk("");
  // A save can beat the next pull. Don't publish an unlink performed by the
  // restorer itself as a local deletion of the new remote version.
  if (existsSync(path.join(path.dirname(root), ".world-restore.ready.skipped"))) {
    for (const [relative, prior] of Object.entries(previous)) {
      if (!index[relative] && skippedDeferred(root, relative, prior)) {
        entries.push({ path: relative, ...prior });
        index[relative] = prior;
      }
    }
  }
  return { entries, index, oversized };
};

export const indexWorldNodeModules = async (
  root: string,
): Promise<WorldIndex> => {
  const index: WorldIndex = {};
  let visited = 0;
  const walk = async (relative: string): Promise<void> => {
    const absolute = relative ? absoluteWorldPath(root, relative) : root;
    for (const name of await readdir(absolute)) {
      const child = relative ? `${relative}/${name}` : name;
      if (Buffer.byteLength(child, "utf8") > WORLD_PATH_LIMIT_BYTES) {
        throw new Error(`World path exceeds 1024 UTF-8 bytes: ${child}`);
      }
      if (!isSyncedPath(child)) continue;
      const stat = await lstat(absoluteWorldPath(root, child));
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      visited += 1;
      if (visited > WORLD_ENTRY_LIMIT) {
        throw new Error("World projection exceeds 200000 entries.");
      }
      if (isNodeModulesDirectory(child)) {
        index[child] = {
          kind: "dir",
          mode: stat.mode & 0o7777,
          size: 0,
          mtime: Math.trunc(stat.mtimeMs),
        };
        continue;
      }
      await walk(child);
    }
  };
  await walk("");
  return index;
};

const removeTree = async (target: string): Promise<void> => {
  try {
    await rm(target, { recursive: true, force: true });
  } catch (error) {
    if (!isErrno(error, "EACCES") && !isErrno(error, "EPERM")) throw error;
    const chmodded = spawn("/bin/chmod", ["-R", "u+rwX", "--", target], {
      stdio: "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      chmodded.once("error", reject);
      chmodded.once("close", () => resolve());
    });
    await rm(target, { recursive: true, force: true });
  }
};

const ensureDirectoryPath = async (
  root: string,
  relative: string,
): Promise<void> => {
  let current = root;
  for (const segment of validateRelativePath(relative).split("/")) {
    current = path.join(current, segment);
    try {
      const stat = await lstat(current);
      if (stat.isDirectory()) continue;
      await removeTree(current);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
    await mkdir(current, { mode: 0o755 });
  }
};

const clearSyncedEntries = async (
  root: string,
  relative = "",
): Promise<void> => {
  const absolute = relative ? absoluteWorldPath(root, relative) : root;
  for (const name of await readdir(absolute)) {
    const child = relative ? `${relative}/${name}` : name;
    if (isWorldUnsyncedPath(child) || isDriveCopy(child)) continue;
    const childPath = absoluteWorldPath(root, child);
    if (WORLD_UNSYNCED_PATHS.some((entry) => entry.startsWith(`${child}/`))) {
      const stat = await lstat(childPath);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        await clearSyncedEntries(root, child);
        continue;
      }
    }
    await removeTree(childPath);
  }
};

export class ExactReader {
  private buffered: Buffer[] = [];
  private bufferedBytes = 0;
  private done = false;
  constructor(private readonly source: AsyncIterator<Buffer>) {}

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.source.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    this.buffered.push(next.value);
    this.bufferedBytes += next.value.byteLength;
    return true;
  }

  private take(bytes: number): Buffer {
    const all = Buffer.concat(this.buffered);
    this.buffered = all.byteLength > bytes ? [all.subarray(bytes)] : [];
    this.bufferedBytes = all.byteLength - bytes;
    return all.subarray(0, bytes);
  }

  async line(limit: number): Promise<string | null> {
    for (;;) {
      const all = Buffer.concat(this.buffered);
      this.buffered = all.byteLength ? [all] : [];
      const end = all.indexOf(0x0a);
      if (end >= 0) return this.take(end + 1).subarray(0, end).toString("utf8");
      if (this.bufferedBytes > limit) throw new Error("World operation is too long.");
      if (!(await this.fill())) {
        if (this.bufferedBytes === 0) return null;
        throw new Error("World operation stream ended mid-line.");
      }
    }
  }

  async bytes(bytes: number): Promise<Buffer | null> {
    if (this.bufferedBytes === 0 && !(await this.fill())) return null;
    const parts: Buffer[] = [];
    for await (const part of this.exactly(bytes)) parts.push(part);
    return Buffer.concat(parts);
  }

  async *exactly(bytes: number): AsyncGenerator<Buffer> {
    let remaining = bytes;
    while (remaining > 0) {
      if (this.bufferedBytes === 0 && !(await this.fill())) {
        throw new Error("World operation stream ended mid-file.");
      }
      const chunk = this.take(Math.min(remaining, this.bufferedBytes));
      remaining -= chunk.byteLength;
      yield chunk;
    }
  }
}

export type WorldTreeFrameType = "Q" | "D" | "Z" | "R" | "E";

export type WorldTreeFrame = Readonly<{
  type: WorldTreeFrameType;
  payload: Buffer;
}>;

export type WorldTreeRequest =
  | Readonly<{ op: "list"; previous: WorldIndex }>
  | Readonly<{ op: "node-modules" }>
  | Readonly<{ op: "apply" }>
  | Readonly<{ op: "extract" }>
  | Readonly<{ op: "merge"; base: WorldIndex }>
  | Readonly<{ op: "read"; files: readonly { path: string; size: number; offset?: number }[] }>;

export const WORLD_TREE_DATA_FRAME_BYTES = 1024 * 1024;

const FRAME_LIMITS: Record<WorldTreeFrameType, number> = {
  Q: 512 * 1024 * 1024,
  D: WORLD_TREE_DATA_FRAME_BYTES,
  Z: 0,
  R: 512 * 1024 * 1024,
  E: 64 * 1024,
};

export const encodeWorldTreeFrame = (
  type: WorldTreeFrameType,
  payload: Uint8Array = new Uint8Array(0),
): Buffer[] => {
  if (payload.byteLength > FRAME_LIMITS[type]) {
    throw new Error(`World tree ${type} frame is too large.`);
  }
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeUInt32BE(payload.byteLength, 1);
  return payload.byteLength ? [header, Buffer.from(payload)] : [header];
};

export class WorldTreeFrames {
  private readonly reader: ExactReader;
  constructor(source: AsyncIterator<Buffer>) {
    this.reader = new ExactReader(source);
  }

  async next(): Promise<WorldTreeFrame | null> {
    const header = await this.reader.bytes(5);
    if (!header) return null;
    const type = header.toString("latin1", 0, 1) as WorldTreeFrameType;
    const length = header.readUInt32BE(1);
    if (!(type in FRAME_LIMITS) || length > FRAME_LIMITS[type]) {
      throw new Error("World tree frame is invalid.");
    }
    const payload =
      length === 0 ? Buffer.alloc(0) : await this.reader.bytes(length);
    if (!payload) throw new Error("World tree stream ended mid-frame.");
    return { type, payload };
  }
}

async function* dataUntilEnd(frames: WorldTreeFrames): AsyncGenerator<Buffer> {
  for (;;) {
    const frame = await frames.next();
    if (!frame) throw new Error("World tree stream ended mid-data.");
    if (frame.type === "Z") return;
    if (frame.type !== "D") throw new Error("World tree data frame expected.");
    yield frame.payload;
  }
}

class BlobIntegrityError extends Error {}

const writeStagedFile = async (
  staged: string,
  entry: Readonly<{ path: string; mode: number; mtime: number; size: number; sha256?: string }>,
  bytes: AsyncIterable<Buffer>,
): Promise<string> => {
  const handle = await open(
    staged,
    fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_WRONLY |
      fsConstants.O_NOFOLLOW,
    0o600,
  );
  const hasher = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of bytes) {
      size += chunk.byteLength;
      hasher.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const written = await handle.write(
          chunk,
          offset,
          chunk.byteLength - offset,
        );
        offset += written.bytesWritten;
      }
    }
    await handle.chmod(entry.mode & 0o7777);
    await handle.utimes(entry.mtime / 1_000, entry.mtime / 1_000);
  } finally {
    await handle.close();
  }
  const sha256 = hasher.digest("hex");
  if (size !== entry.size || (entry.sha256 !== undefined && sha256 !== entry.sha256)) {
    throw new BlobIntegrityError(`World blob integrity check failed for ${entry.path}.`);
  }
  return sha256;
};

const isExpectation = (value: unknown): boolean => {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    (row.kind === "file" || row.kind === "dir" || row.kind === "symlink") &&
    Number.isSafeInteger(row.size) &&
    Number.isSafeInteger(row.mtime) &&
    (row.sha256 === undefined || typeof row.sha256 === "string") &&
    (row.target === undefined || typeof row.target === "string") &&
    (row.ino === undefined || Number.isSafeInteger(row.ino)) &&
    (row.ctimeMs === undefined || typeof row.ctimeMs === "number")
  );
};

const parseOperation = (line: string): WorldTreeOperation => {
  const value = JSON.parse(line) as WorldTreeOperation;
  validateRelativePath(value.path);
  const integer = (input: unknown) => Number.isSafeInteger(input);
  const guarded = value.op === "times" || isExpectation(value.expect);
  if (
    guarded &&
    ((value.op === "dir" && integer(value.mode)) ||
      value.op === "delete" ||
      (value.op === "times" && integer(value.mtime)) ||
      (value.op === "symlink" &&
        typeof value.target === "string" &&
        integer(value.mtime)) ||
      (value.op === "file" &&
        integer(value.mode) &&
        integer(value.mtime) &&
        integer(value.size) &&
        value.size >= 0 &&
        value.size <= WORLD_FILE_LIMIT_BYTES &&
        /^[0-9a-f]{64}$/u.test(value.sha256)))
  ) {
    return value;
  }
  throw new Error("World operation is invalid.");
};

const lstatOrNull = async (target: string) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
};

/**
 * Files some process in the sandbox holds open for writing, as `dev:ino`, read from /proc (the tools run as this
 * helper's user, so their descriptors are visible). A file open for writing is in use: a write still to come would
 * land in a replaced file's old inode, which no save sees, so a pull leaves it as it is. Read again at most every
 * 50 ms.
 */
class OpenWriters {
  private seen = new Set<string>();
  private readAt = -Infinity;

  async holds(stat: Readonly<{ dev: number; ino: number }>): Promise<boolean> {
    if (performance.now() - this.readAt > 50) await this.read();
    return this.seen.has(`${stat.dev}:${stat.ino}`);
  }

  private async read(): Promise<void> {
    const seen = new Set<string>();
    for (const pid of await readdir("/proc").catch(() => [] as string[])) {
      if (!/^\d+$/u.test(pid)) continue;
      for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [] as string[])) {
        const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8").catch(() => "");
        const flags = /^flags:\s*([0-7]+)/mu.exec(info);
        // O_WRONLY or O_RDWR.
        if (!flags || (Number.parseInt(flags[1]!, 8) & 3) === 0) continue;
        const target = await stat(`/proc/${pid}/fd/${fd}`).catch(() => null);
        if (target?.isFile()) seen.add(`${target.dev}:${target.ino}`);
      }
    }
    this.seen = seen;
    this.readAt = performance.now();
  }
}

const ancestorsOf = async (root: string, relative: string): Promise<"held" | "missing" | "changed"> => {
  let current = root;
  for (const segment of relative.split("/").slice(0, -1)) {
    current = path.join(current, segment);
    const stat = await lstatOrNull(current);
    if (!stat) return "missing";
    if (!stat.isDirectory()) return "changed";
  }
  return "held";
};

// Only the background restorer can issue this receipt. A blind seed may
// have been indexed while the restore was still holding the placeholder.
// An ordinary local deletion (or an already observed inode) is not a skip.
const skippedDeferred = (root: string, relative: string, prior?: WorldExpectation): boolean => {
  if (!prior?.sha256 || prior.ino !== undefined || prior.ctimeMs !== undefined) return false;
  const key = createHash("sha256").update(prior.sha256 + relative).digest("hex");
  return existsSync(path.join(path.dirname(root), ".world-restore.ready.skipped", key));
};

const holdsExpected = async (
  root: string,
  relative: string,
  expected: WorldExpectation,
  writers: OpenWriters,
): Promise<boolean> => {
  const ancestors = await ancestorsOf(root, relative);
  if (ancestors === "changed") return false;
  if (ancestors === "missing") return expected === null;
  const destination = absoluteWorldPath(root, relative);
  const stat = await lstatOrNull(destination);
  if (expected === null) return stat === null;
  if (!stat) return false;
  if (expected.kind === "dir") return stat.isDirectory();
  if (expected.kind === "symlink") {
    return stat.isSymbolicLink() && (await readlink(destination)) === expected.target;
  }
  if (
    !stat.isFile() ||
    stat.size !== expected.size ||
    Math.abs(Math.trunc(stat.mtimeMs) - expected.mtime) > 1 ||
    (await writers.holds(stat))
  ) {
    return false;
  }
  if (expected.ino !== undefined && expected.ctimeMs !== undefined) {
    return stat.ino === expected.ino && stat.ctimeMs === expected.ctimeMs;
  }
  return (
    expected.sha256 !== undefined &&
    (await fileSha256(destination, stat.size).catch(() => null)) === expected.sha256
  );
};

type WantedEntry = Readonly<{
  kind: "file" | "symlink";
  mode: number;
  mtime: number;
  size: number;
  sha256?: string;
  target?: string;
}>;

type FileIdentity = { ino: number; ctimeMs: number };

const holdsWanted = async (
  root: string,
  relative: string,
  wanted: WantedEntry,
  writers: OpenWriters,
): Promise<FileIdentity | null> => {
  if ((await ancestorsOf(root, relative)) !== "held") return null;
  const destination = absoluteWorldPath(root, relative);
  const stat = await lstatOrNull(destination);
  if (!stat || Math.abs(Math.trunc(stat.mtimeMs) - wanted.mtime) > 1) return null;
  if (wanted.kind === "symlink") {
    return stat.isSymbolicLink() && (await readlink(destination)) === wanted.target
      ? { ino: stat.ino, ctimeMs: stat.ctimeMs }
      : null;
  }
  if (
    !stat.isFile() ||
    stat.size !== wanted.size ||
    (stat.mode & 0o7777) !== (wanted.mode & 0o7777) ||
    (await writers.holds(stat))
  ) {
    return null;
  }
  if ((await fileSha256(destination, stat.size).catch(() => null)) !== wanted.sha256) return null;
  const again = await lstatOrNull(destination);
  return again && again.ino === stat.ino && again.ctimeMs === stat.ctimeMs && again.size === stat.size
    ? { ino: stat.ino, ctimeMs: stat.ctimeMs }
    : null;
};

const guardedParents = async (root: string, relative: string): Promise<boolean> => {
  const parent = path.posix.dirname(relative);
  if (parent === ".") return true;
  let current = root;
  for (const segment of parent.split("/")) {
    current = path.join(current, segment);
    const stat = await lstatOrNull(current);
    if (stat?.isDirectory()) continue;
    if (stat) return false;
    await mkdir(current, { mode: 0o755 }).catch((error: unknown) => {
      if (!isErrno(error, "EEXIST")) throw error;
    });
    if (!(await lstat(current)).isDirectory()) return false;
  }
  return true;
};

const clearExpectedDirectory = async (destination: string): Promise<boolean> => {
  try {
    await rmdir(destination);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return true;
    if (isErrno(error, "ENOTEMPTY") || isErrno(error, "EEXIST")) return false;
    throw error;
  }
};

const installedIdentity = async (
  destination: string,
  ino: number,
  entry: Readonly<{ size: number; mtime: number }>,
): Promise<FileIdentity | undefined> => {
  const stat = await lstatOrNull(destination);
  return stat?.isFile() &&
    stat.ino === ino &&
    stat.size === entry.size &&
    Math.abs(Math.trunc(stat.mtimeMs) - entry.mtime) <= 1
    ? { ino: stat.ino, ctimeMs: stat.ctimeMs }
    : undefined;
};

const placeEntry = async (
  root: string,
  relative: string,
  wanted: WantedEntry,
  expected: WorldExpectation,
  staged: string | null,
  writers: OpenWriters,
): Promise<FileIdentity | "placed" | "kept"> => {
  const destination = absoluteWorldPath(root, relative);
  const already = async () => {
    const held = await holdsWanted(root, relative, wanted, writers);
    return held ? (wanted.kind === "file" ? held : "placed") : "kept";
  };
  if (!(await holdsExpected(root, relative, expected, writers))) {
    if (!skippedDeferred(root, relative, expected) || !(await holdsExpected(root, relative, null, writers))) return await already();
    expected = null;
  }
  if (wanted.kind === "file" && staged === null && wanted.sha256 !== expected?.sha256) return await already();
  if (expected === null && !(await guardedParents(root, relative))) return "kept";
  const replacedDirectory = expected?.kind === "dir";
  if (replacedDirectory && !(await clearExpectedDirectory(destination))) return "kept";
  const fresh = expected === null || replacedDirectory;
  try {
    if (wanted.kind === "symlink") {
      if (fresh) {
        try {
          await symlink(wanted.target ?? "", destination);
        } catch (error) {
          if (isErrno(error, "EEXIST")) return await already();
          throw error;
        }
      } else {
        await ensureDirectoryPath(root, STAGING);
        const aside = path.join(absoluteWorldPath(root, STAGING), randomUUID());
        await symlink(wanted.target ?? "", aside);
        await rename(aside, destination);
      }
      await lutimes(destination, wanted.mtime / 1_000, wanted.mtime / 1_000);
      return "placed";
    }
    if (staged === null) {
      const held = await lstat(destination);
      if ((held.mode & 0o7777) !== (wanted.mode & 0o7777)) await chmod(destination, wanted.mode & 0o7777);
      if (Math.abs(Math.trunc(held.mtimeMs) - wanted.mtime) > 1) {
        await utimes(destination, wanted.mtime / 1_000, wanted.mtime / 1_000);
      }
      return (await installedIdentity(destination, held.ino, wanted)) ?? "kept";
    }
    const { ino } = await lstat(staged);
    if (fresh) {
      // A tool that creates the same path at the same moment keeps its file: link never replaces one.
      try {
        await link(staged, destination);
      } catch (error) {
        if (isErrno(error, "EEXIST")) return await already();
        throw error;
      } finally {
        await rm(staged, { force: true });
      }
    } else {
      await rename(staged, destination);
    }
    return (await installedIdentity(destination, ino, wanted)) ?? "kept";
  } catch (error) {
    if (expected?.kind === "dir") await mkdir(destination, { mode: expected.mode & 0o7777 }).catch(() => undefined);
    throw error;
  }
};

const placeDirectory = async (
  root: string,
  relative: string,
  expected: WorldExpectation,
  mode: number,
  writers: OpenWriters,
): Promise<"created" | "held" | "kept"> => {
  if (skippedDeferred(root, relative, expected)) expected = null;
  const ancestors = await ancestorsOf(root, relative);
  if (ancestors === "changed" || (ancestors === "missing" && expected !== null)) return "kept";
  const destination = absoluteWorldPath(root, relative);
  const stat = ancestors === "held" ? await lstatOrNull(destination) : null;
  if (stat?.isDirectory()) {
    if (
      expected?.kind === "dir" &&
      (expected.mode & 0o7777) !== (mode & 0o7777) &&
      (stat.mode & 0o7777) === (expected.mode & 0o7777)
    ) {
      await chmod(destination, mode & 0o7777);
    }
    return "held";
  }
  if (stat) {
    if (!(await holdsExpected(root, relative, expected, writers))) return "kept";
    await rm(destination, { force: true });
  } else if (expected !== null) {
    return "kept";
  }
  if (!(await guardedParents(root, relative))) return "kept";
  await mkdir(destination, { mode: (mode & 0o7777) | 0o700 }).catch((error: unknown) => {
    if (!isErrno(error, "EEXIST")) throw error;
  });
  return (await lstat(destination)).isDirectory() ? "created" : "kept";
};

const removeExpected = async (
  root: string,
  relative: string,
  expected: WorldExpectation,
  writers: OpenWriters,
): Promise<boolean> => {
  if (!(await holdsExpected(root, relative, expected, writers))) {
    return (await ancestorsOf(root, relative)) === "missing" || !(await lstatOrNull(absoluteWorldPath(root, relative)));
  }
  const destination = absoluteWorldPath(root, relative);
  const stat = await lstatOrNull(destination);
  if (stat?.isDirectory()) return await clearExpectedDirectory(destination);
  if (stat) await rm(destination, { force: true });
  return true;
};

const freshStaging = async (root: string): Promise<string> => {
  const staging = absoluteWorldPath(root, STAGING);
  if (await lstatOrNull(staging)) await removeTree(staging);
  await ensureDirectoryPath(root, STAGING);
  return staging;
};

export const applyWorldOperations = async (
  root: string,
  input: AsyncIterable<Buffer>,
): Promise<WorldApplyResult> => {
  const reader = new ExactReader(input[Symbol.asyncIterator]());
  const staging = await freshStaging(root);
  const writers = new OpenWriters();
  const result: WorldApplyResult = { applied: 0, kept: [], identities: {}, unavailable: [] };
  for (;;) {
    const line = await reader.line(WORLD_PATH_LIMIT_BYTES * 8 + 4_096);
    if (line === null) return result;
    const operation = parseOperation(line);
    let outcome: "applied" | "kept" = "applied";
    if (operation.op === "delete") {
      if (!(await removeExpected(root, operation.path, operation.expect, writers))) outcome = "kept";
    } else if (operation.op === "dir") {
      if ((await placeDirectory(root, operation.path, operation.expect, operation.mode, writers)) === "kept") {
        outcome = "kept";
      }
    } else if (operation.op === "file") {
      await ensureDirectoryPath(root, STAGING);
      const staged = path.join(staging, randomUUID());
      try {
        await writeStagedFile(staged, operation, reader.exactly(operation.size));
        const placed = await placeEntry(
          root,
          operation.path,
          { ...operation, kind: "file" },
          operation.expect,
          staged,
          writers,
        );
        if (placed === "kept") outcome = "kept";
        else if (placed !== "placed") result.identities[operation.path] = placed;
      } catch (error) {
        // Only a complete, fully consumed frame can be skipped. A cut stream
        // or a local write failure is still fatal and must not advance sync.
        if (!(error instanceof BlobIntegrityError)) throw error;
        result.unavailable.push(operation.path);
        continue;
      } finally {
        await rm(staged, { force: true });
      }
    } else if (operation.op === "symlink") {
      const placed = await placeEntry(
        root,
        operation.path,
        { kind: "symlink", mode: 0o777, mtime: operation.mtime, size: 0, target: operation.target },
        operation.expect,
        null,
        writers,
      );
      if (placed === "kept") outcome = "kept";
    } else if ((await ancestorsOf(root, operation.path)) === "held") {
      const destination = absoluteWorldPath(root, operation.path);
      if ((await lstatOrNull(destination))?.isDirectory()) {
        await utimes(destination, operation.mtime / 1_000, operation.mtime / 1_000);
      }
    }
    if (outcome === "kept") result.kept.push(operation.path);
    else result.applied += 1;
  }
};
/** A tar entry's size field: octal, or base-256 when its first byte has the high bit (files past 8 GiB). */
const tarNumber = (field: Buffer): number => {
  if ((field[0]! & 0x80) !== 0) {
    let value = 0n;
    for (let index = 1; index < field.byteLength; index += 1) value = (value << 8n) | BigInt(field[index]!);
    return Number(value);
  }
  const text = field.toString("latin1").replace(/[\0 ]+$/u, "").trim();
  const value = text ? Number.parseInt(text, 8) : 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("World export has an invalid tar header.");
  return value;
};

const tarText = (field: Buffer): string => {
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.byteLength : end).toString("utf8");
};

export const paxRecords = (payload: Buffer): Record<string, string> => {
  const records: Record<string, string> = {};
  let at = 0;
  while (at < payload.byteLength) {
    const space = payload.indexOf(0x20, at);
    const length = space < 0 ? NaN : Number(payload.subarray(at, space).toString("latin1"));
    if (!Number.isSafeInteger(length) || length <= 0 || at + length > payload.byteLength) {
      throw new Error("World export has an invalid PAX record.");
    }
    const body = payload.subarray(space + 1, at + length - 1).toString("utf8");
    const equals = body.indexOf("=");
    if (equals > 0) records[body.slice(0, equals)] = body.slice(equals + 1);
    at += length;
  }
  return records;
};

const paxMtime = (value: string): number => {
  const match = /^(-?)(\d+)(?:\.(\d*))?$/u.exec(value);
  const whole = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(whole)) throw new Error("World export has an invalid PAX time.");
  const milliseconds = whole * 1_000 + Number((match[3] ?? "").padEnd(3, "0").slice(0, 3));
  return match[1] ? -milliseconds : milliseconds;
};

const stageArchivedFile = async (
  staged: string,
  entry: Readonly<{ path: string; mode: number; mtime: number; size: number }>,
  bytes: AsyncIterable<Buffer>,
  local: string | null,
): Promise<{ sha256: string; staged: boolean }> => {
  if (local === null) {
    return { sha256: await writeStagedFile(staged, entry, bytes), staged: true };
  }
  const source = await open(local, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  const hasher = createHash("sha256");
  let matched = 0;
  let size = 0;
  let out: Awaited<ReturnType<typeof open>> | null = null;
  const write = async (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.byteLength) {
      offset += (await out!.write(chunk, offset, chunk.byteLength - offset)).bytesWritten;
    }
  };
  try {
    for await (const chunk of bytes) {
      size += chunk.byteLength;
      if (out === null) {
        const held = Buffer.allocUnsafe(chunk.byteLength);
        const { bytesRead } = await source.read(held, 0, chunk.byteLength, matched);
        if (bytesRead === chunk.byteLength && held.equals(chunk)) {
          hasher.update(chunk);
          matched += chunk.byteLength;
          continue;
        }
        const arrived = hasher.copy().digest("hex");
        out = await open(
          staged,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
          0o600,
        );
        const copied = createHash("sha256");
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (let at = 0; at < matched; ) {
          const { bytesRead: got } = await source.read(buffer, 0, Math.min(buffer.byteLength, matched - at), at);
          if (got === 0) break;
          const part = buffer.subarray(0, got);
          copied.update(part);
          await write(part);
          at += got;
        }
        if (copied.digest("hex") !== arrived) {
          throw new Error(`${entry.path} changed while the save was compared with it; the next pull tries again.`);
        }
      }
      hasher.update(chunk);
      await write(chunk);
    }
    if (out !== null) {
      await out.chmod(entry.mode & 0o7777);
      await out.utimes(entry.mtime / 1_000, entry.mtime / 1_000);
    }
  } finally {
    await out?.close();
    await source.close();
  }
  if (size !== entry.size) throw new Error(`World export size mismatch for ${entry.path}.`);
  return { sha256: hasher.digest("hex"), staged: out !== null };
};

type ExportMember = WorldListingEntry & { staged?: string; unavailable?: true };

export const paxFileHash = (records: Record<string, string>): string | undefined =>
  /^stella-sha256:([a-f0-9]{64})$/u.exec(records.comment ?? "")?.[1];

const TAR_META_LIMIT_BYTES = 1024 * 1024;

const stageWorldExport = async (
  root: string,
  staging: string,
  base: WorldIndex,
  input: AsyncIterable<Buffer>,
): Promise<ExportMember[]> => {
  const reader = new ExactReader(input[Symbol.asyncIterator]());
  const members: ExportMember[] = [];
  const seen = new Set<string>();
  const skip = async (bytes: number) => {
    for await (const _ of reader.exactly(bytes)) void _;
  };
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  for (;;) {
    const header = await reader.bytes(512);
    if (!header || header.byteLength < 512) {
      throw new Error("The world export ended before the whole workspace arrived.");
    }
    if (header.every((byte) => byte === 0)) break;
    const type = String.fromCharCode(header[156]!);
    const size = tarNumber(header.subarray(124, 136));
    const padding = (512 - (size % 512)) % 512;
    if (type === "x" || type === "g" || type === "L" || type === "K") {
      if (size > TAR_META_LIMIT_BYTES) throw new Error("World export has an oversized tar header.");
      const payload = (await reader.bytes(size)) ?? Buffer.alloc(0);
      await skip(padding);
      if (type === "x") pax = { ...pax, ...paxRecords(payload) };
      else if (type === "L") longName = tarText(payload);
      else if (type === "K") longLink = tarText(payload);
      continue;
    }
    const prefix = tarText(header.subarray(345, 500));
    const name = tarText(header.subarray(0, 100));
    const archived = pax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    const target = pax.linkpath ?? longLink ?? tarText(header.subarray(157, 257));
    const mtime = pax.mtime !== undefined ? paxMtime(pax.mtime) : tarNumber(header.subarray(136, 148)) * 1_000;
    const expectedHash = paxFileHash(pax);
    pax = {};
    longName = undefined;
    longLink = undefined;
    const kind = type === "5" ? "dir" : type === "2" ? "symlink" : type === "0" || type === "\0" ? "file" : null;
    if (!kind) throw new Error(`World export has an unsupported entry type ${JSON.stringify(type)}.`);
    const relative = validateRelativePath(archived.replace(/^(\.\/)+/u, "").replace(/\/+$/u, ""));
    const mode = tarNumber(header.subarray(100, 108)) & 0o7777;
    if (!isSyncedPath(relative) || seen.has(relative)) {
      await skip(size + padding);
      continue;
    }
    seen.add(relative);
    if (kind !== "file") {
      await skip(size + padding);
      members.push({ path: relative, kind, mode, mtime, size: 0, ...(kind === "symlink" ? { target } : {}) });
      continue;
    }
    const prior = base[relative];
    let local: string | null = null;
    if (prior?.kind === "file" && prior.size === size && (await ancestorsOf(root, relative)) === "held") {
      const candidate = absoluteWorldPath(root, relative);
      const held = await lstatOrNull(candidate);
      if (held?.isFile() && held.size === size) local = candidate;
    }
    const staged = path.join(staging, String(members.length));
    const read = await stageArchivedFile(staged, { path: relative, mode, mtime, size }, reader.exactly(size), local);
    await skip(padding);
    if (expectedHash && read.sha256 !== expectedHash) {
      if (read.staged) await rm(staged, { force: true });
      members.push({ path: relative, kind, mode, mtime, size, unavailable: true });
      continue;
    }
    const unchanged = prior?.kind === "file" && prior.sha256 === read.sha256 && prior.size === size;
    if (read.staged && unchanged) await rm(staged, { force: true });
    members.push({
      path: relative,
      kind,
      mode,
      mtime,
      size,
      sha256: read.sha256,
      ...(read.staged && !unchanged ? { staged } : {}),
    });
  }
  while (await reader.bytes(512)) {
    /* drain */
  }
  return members;
};

const within = (relative: string, folders: ReadonlySet<string>): boolean => {
  for (let at = relative.lastIndexOf("/"); at > 0; at = relative.lastIndexOf("/", at - 1)) {
    if (folders.has(relative.slice(0, at))) return true;
  }
  return false;
};

export const mergeWorldExport = async (
  root: string,
  base: WorldIndex,
  input: AsyncIterable<Buffer>,
): Promise<{ index: WorldIndex; kept: string[]; unavailable: string[] }> => {
  const staging = path.join(await freshStaging(root), randomUUID());
  await mkdir(staging, { mode: 0o700 });
  const writers = new OpenWriters();
  try {
    const members = await stageWorldExport(root, staging, base, input);
    const exported = new Set(members.map((member) => member.path));
    const kept: string[] = [];
    const unavailable: string[] = [];
    const keptFolders = new Set<string>();
    const index: WorldIndex = {};
    const gone = Object.keys(base)
      .filter((entryPath) => !exported.has(entryPath) && isSyncedPath(entryPath))
      .sort((left, right) => right.length - left.length);
    for (const entryPath of gone) await removeExpected(root, entryPath, base[entryPath]!, writers);
    const createdDirectories: ExportMember[] = [];
    for (const member of members) {
      const { staged, unavailable: bad, path: entryPath, ...entry } = member;
      const expected = base[entryPath] ?? null;
      if (bad) {
        if (expected) index[entryPath] = expected;
        unavailable.push(entryPath);
        continue;
      }
      index[entryPath] = entry;
      if (within(entryPath, keptFolders)) {
        kept.push(entryPath);
        if (entry.kind === "dir") keptFolders.add(entryPath);
        continue;
      }
      if (entry.kind === "dir") {
        const placed = await placeDirectory(root, entryPath, expected, entry.mode, writers);
        if (placed === "created") createdDirectories.push(member);
        if (placed === "kept") {
          kept.push(entryPath);
          keptFolders.add(entryPath);
        }
        continue;
      }
      const placed = await placeEntry(root, entryPath, entry as WantedEntry, expected, staged ?? null, writers);
      if (placed === "kept") kept.push(entryPath);
      else if (typeof placed === "object") index[entryPath] = { ...entry, ...placed };
    }
    // Modes and times of the folders this made last, deepest first: writing inside a folder moves its time.
    for (const member of createdDirectories.reverse()) {
      const destination = absoluteWorldPath(root, member.path);
      if (!(await lstatOrNull(destination))?.isDirectory()) continue;
      await chmod(destination, member.mode & 0o7777);
      await utimes(destination, member.mtime / 1_000, member.mtime / 1_000);
    }
    return { index, kept, unavailable };
  } finally {
    await removeTree(staging);
  }
};
export const extractWorldTree = async (
  root: string,
  input: NodeJS.ReadableStream,
): Promise<void> => {
  await clearSyncedEntries(root);
  const tar = spawn("/usr/bin/tar", ["-x", "-f", "-", "-C", root, "--no-same-owner", "--preserve-permissions", "--delay-directory-restore"], {
    stdio: ["pipe", "ignore", "inherit"],
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    tar.once("error", reject);
    tar.once("exit", resolve);
  });
  tar.stdin.on("error", () => undefined);
  input.pipe(tar.stdin);
  const exitCode = await exited;
  if (exitCode !== 0) throw new Error(`World tar extraction exited ${exitCode}.`);
};

export const readWorldFiles = async (
  root: string,
  files: readonly { path: string; size: number; offset?: number }[],
  write: (chunk: Buffer) => Promise<void>,
): Promise<void> => {
  for (const file of files) {
    const handle = await open(
      absoluteWorldPath(root, file.path),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      let position = file.offset ?? 0;
      if (!stat.isFile() || stat.size < position + file.size) {
        throw new Error(`World file changed while it was sent: ${file.path}`);
      }
      let remaining = file.size;
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      while (remaining > 0) {
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.byteLength, remaining),
          position,
        );
        position += bytesRead;
        if (bytesRead === 0) {
          throw new Error(`World file changed while it was sent: ${file.path}`);
        }
        remaining -= bytesRead;
        await write(Buffer.from(buffer.subarray(0, bytesRead)));
      }
    } finally {
      await handle.close();
    }
  }
};

const send = async (type: WorldTreeFrameType, payload?: Uint8Array) => {
  for (const part of encodeWorldTreeFrame(type, payload)) {
    if (!process.stdout.write(part)) {
      await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
    }
  }
};

const serve = async (root: string): Promise<void> => {
  const frames = new WorldTreeFrames(
    (process.stdin as AsyncIterable<Buffer>)[Symbol.asyncIterator](),
  );
  for (;;) {
    const frame = await frames.next();
    if (!frame) return;
    if (frame.type !== "Q") throw new Error("World tree request expected.");
    const request = JSON.parse(frame.payload.toString("utf8")) as WorldTreeRequest;
    let result: unknown;
    if (request.op === "list") {
      result = await listWorldTree(root, request.previous);
    } else if (request.op === "node-modules") {
      result = await indexWorldNodeModules(root);
    } else if (request.op === "apply") {
      result = await applyWorldOperations(root, dataUntilEnd(frames));
    } else if (request.op === "extract") {
      await extractWorldTree(root, Readable.from(dataUntilEnd(frames)));
      result = { extracted: true };
    } else if (request.op === "merge") {
      result = await mergeWorldExport(root, request.base, dataUntilEnd(frames));
    } else if (request.op === "read") {
      await readWorldFiles(root, request.files, (chunk) => send("D", chunk));
      result = { read: request.files.length };
    } else {
      throw new Error("Unknown world tree operation.");
    }
    await send("R", Buffer.from(JSON.stringify(result)));
  }
};

export const runWorldTreeCli = async (
  argv: readonly string[] = process.argv,
): Promise<never> => {
  const [operation, root] = argv.slice(2);
  try {
    if (operation !== "serve" || !root || !path.isAbsolute(root)) {
      throw new Error("World tree usage: serve <absolute world root>");
    }
    await serve(root);
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await send("E", Buffer.from(message.slice(0, 16_000))).catch(() => undefined);
    process.exit(1);
  }
};

if (import.meta.main) {
  await runWorldTreeCli(process.argv);
}
