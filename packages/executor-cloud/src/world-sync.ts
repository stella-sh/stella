import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  CLOUD_TOOL_HOME,
  worldSyncMarkerPath,
} from "@stella/contracts/cloud-tool-home";
import { isolateToolProcessLaunch } from "@stella/runtime/kernel/tools/process-isolation.js";
import type { WorldSyncTiming } from "./attached-tool-protocol.js";
import { CLOUD_TOOL_PROCESS_IDENTITY } from "./cloud-process-isolation.js";
import {
  encodeWorldTreeFrame,
  isSyncedPath,
  validateRelativePath,
  WORLD_ENTRY_LIMIT,
  WORLD_FILE_LIMIT_BYTES,
  type WorldIndex,
  type WorldIndexEntry,
  type WorldLocalIdentity,
  type WorldListingEntry,
  type WorldTreeFrameType,
  WorldTreeFrames,
  type WorldTreeOperation,
  type WorldTreeRequest,
  WORLD_TREE_DATA_FRAME_BYTES,
} from "./world-tree.js";

export type {
  WorldIndex,
  WorldIndexEntry,
  WorldListingEntry,
} from "./world-tree.js";

export type WorldSyncAccess = Readonly<{
  origin: string;
  name: string;
  capability: string;
}>;

const WORLD_CAPABILITY_RENEW_MARGIN_MS = 10 * 60_000;

const worldCapabilityExpiresAt = (capability: string): number | null => {
  const payload = capability.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { e?: unknown };
    return Number.isSafeInteger(claims.e) ? Number(claims.e) : null;
  } catch {
    return null;
  }
};

/**
 * World access for a turn with no fixed length: its capability is short-lived,
 * so a sync that runs near or past its expiry first asks the turn broker for a
 * fresh one.
 */
export const renewableWorldAccess = (
  initial: WorldSyncAccess,
  renew: () => Promise<string>,
): { fresh(): Promise<WorldSyncAccess> } => {
  let current = initial;
  return {
    async fresh() {
      const expiresAt = worldCapabilityExpiresAt(current.capability);
      if (
        expiresAt !== null &&
        expiresAt - Date.now() > WORLD_CAPABILITY_RENEW_MARGIN_MS
      ) {
        return current;
      }
      try {
        current = { ...current, capability: await renew() };
      } catch (error) {
        console.error(
          `world capability renewal failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return current;
    },
  };
};

export type WorldMarker = Readonly<{
  manifestId: string;
  revision: number;
  /** The task save the workspace holds beside the core; absent for the whole world (before saves). */
  view?: string;
}>;

/** The save a world capability opens beside the core, or undefined for the whole world. */
export const worldCapabilityView = (capability: string): string | undefined => {
  const payload = capability.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { k?: unknown };
    return typeof claims.k === "string" ? claims.k : undefined;
  } catch {
    return undefined;
  }
};

type StoredWorldIndex = { complete: boolean; entries: WorldIndex };

type WorldChanges = {
  revision: number;
  entries: WorldListingEntry[];
  deleted: string[];
  resync: boolean;
};

export const WORLD_BLOB_FRAME_HEADER_BYTES = 40;
export const WORLD_BLOB_BATCH_MAX_BYTES = 32 * 1024 * 1024;
export const WORLD_BLOB_BATCH_MAX_COUNT = 512;
export const WORLD_BLOB_UPLOAD_CONCURRENCY = 3;

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

const statePaths = (root: string) => ({
  marker: worldSyncMarkerPath(root),
  index: path.join(path.dirname(root), ".stella-world-index.json"),
  // A save sent but not confirmed: its id and the listing it carried (cloud-builder world-materialization removes it
  // with the index when the tree is replaced).
  pendingPush: path.join(path.dirname(root), ".stella-world-pending-push.json"),
  // The restore's entries for large files it is still fetching in the background (cloud-builder
  // `WORLD_DEFERRED_INDEX_NAME`): their sums, so the first scan never opens one, which would wait for it.
  deferredIndex: path.join(path.dirname(root), ".stella-world-deferred-index.json"),
  lock: path.join(path.dirname(root), ".world-materialize.lock"),
});

const isErrno = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

const WORLD_TREE_SCRIPT = fileURLToPath(
  new URL("./world-tree-cli.ts", import.meta.url),
);

type WorldTreeHelper = {
  readonly root: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly frames: WorldTreeFrames;
  readonly exited: Promise<void>;
  stderr: string;
  dead: boolean;
};

const idleHelpers = new Map<string, WorldTreeHelper[]>();

const startWorldTree = (root: string): WorldTreeHelper => {
  const launch = isolateToolProcessLaunch({
    command: process.execPath,
    commandArgs: [WORLD_TREE_SCRIPT, "serve", root],
    ...(typeof process.getuid === "function" && process.getuid() === 0
      ? { identity: { ...CLOUD_TOOL_PROCESS_IDENTITY, home: CLOUD_TOOL_HOME } }
      : {}),
  });
  const child = spawn(launch.command, launch.args, {
    cwd: "/",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: CLOUD_TOOL_HOME,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  syncTiming.helperStarts = (syncTiming.helperStarts ?? 0) + 1;
  child.stdin.on("error", () => undefined);
  const helper: WorldTreeHelper = {
    root,
    child,
    frames: new WorldTreeFrames(
      (child.stdout as AsyncIterable<Buffer>)[Symbol.asyncIterator](),
    ),
    exited: new Promise<void>((resolve) => {
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    }),
    stderr: "",
    dead: false,
  };
  child.stderr.on("data", (chunk: Buffer) => {
    helper.stderr = `${helper.stderr}${chunk.toString()}`.slice(-2_000);
  });
  void helper.exited.then(() => {
    helper.dead = true;
  });
  return helper;
};

type Referable = { ref?: () => unknown; unref?: () => unknown };

const holdProcessOpen = (helper: WorldTreeHelper, hold: boolean): void => {
  for (const handle of [
    helper.child,
    helper.child.stdin,
    helper.child.stdout,
    helper.child.stderr,
  ] as Referable[]) {
    if (hold) handle.ref?.();
    else handle.unref?.();
  }
};

const acquireWorldTree = (root: string): WorldTreeHelper => {
  const idle = idleHelpers.get(root) ?? [];
  let helper = idle.pop();
  while (helper?.dead) helper = idle.pop();
  helper ??= startWorldTree(root);
  holdProcessOpen(helper, true);
  return helper;
};

const releaseWorldTree = (helper: WorldTreeHelper, finished: boolean) => {
  if (finished && !helper.dead) {
    holdProcessOpen(helper, false);
    idleHelpers.set(helper.root, [...(idleHelpers.get(helper.root) ?? []), helper]);
  } else if (helper.child.exitCode === null) {
    helper.dead = true;
    helper.child.kill("SIGKILL");
  }
};

const withWorldTree = async <T>(
  root: string,
  run: (helper: WorldTreeHelper) => Promise<T>,
): Promise<T> => {
  const helper = acquireWorldTree(root);
  let finished = false;
  try {
    const value = await run(helper);
    finished = true;
    return value;
  } finally {
    releaseWorldTree(helper, finished);
  }
};

const sendToWorldTree = async (
  helper: WorldTreeHelper,
  type: WorldTreeFrameType,
  payload?: Uint8Array,
): Promise<void> => {
  for (const part of encodeWorldTreeFrame(type, payload)) {
    if (helper.dead) {
      throw new Error(`The world tree helper stopped. ${helper.stderr.trim()}`);
    }
    if (helper.child.stdin.write(part)) continue;
    await Promise.race([
      new Promise<void>((resolve) => helper.child.stdin.once("drain", resolve)),
      helper.exited.then(() => {
        throw new Error(`The world tree helper stopped reading. ${helper.stderr.trim()}`);
      }),
    ]);
  }
};

const sendDataToWorldTree = async (
  helper: WorldTreeHelper,
  data: string | Uint8Array,
): Promise<void> => {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  for (let at = 0; at < bytes.byteLength; at += WORLD_TREE_DATA_FRAME_BYTES) {
    await sendToWorldTree(
      helper,
      "D",
      bytes.subarray(at, at + WORLD_TREE_DATA_FRAME_BYTES),
    );
  }
};

async function* worldTreeReplies(
  helper: WorldTreeHelper,
): AsyncGenerator<Buffer, unknown> {
  for (;;) {
    const frame = await helper.frames.next();
    if (!frame) {
      await helper.exited;
      throw new Error(`The world tree helper stopped. ${helper.stderr.trim()}`);
    }
    if (frame.type === "D") {
      yield frame.payload;
    } else if (frame.type === "R") {
      return JSON.parse(frame.payload.toString("utf8")) as unknown;
    } else if (frame.type === "E") {
      throw new Error(frame.payload.toString("utf8"));
    } else {
      throw new Error("The world tree helper answered out of turn.");
    }
  }
}

const worldTreeResult = async (helper: WorldTreeHelper): Promise<unknown> => {
  const replies = worldTreeReplies(helper);
  for (;;) {
    const next = await replies.next();
    if (next.done) return next.value;
    throw new Error("The world tree helper sent data for a request without any.");
  }
};

const worldTreeJson = async (
  root: string,
  request: WorldTreeRequest,
): Promise<unknown> =>
  await withWorldTree(root, async (helper) => {
    await sendToWorldTree(helper, "Q", Buffer.from(JSON.stringify(request)));
    return await worldTreeResult(helper);
  });

/** The inode and change time a listed file was hashed at (world-tree.ts WorldLocalIdentity), when both are there. */
const localIdentity = (row: Record<string, unknown>): WorldLocalIdentity =>
  Number.isSafeInteger(row.ino) && typeof row.ctimeMs === "number" && Number.isFinite(row.ctimeMs)
    ? { ino: Number(row.ino), ctimeMs: row.ctimeMs }
    : {};

const parseIndexEntry = (raw: unknown): WorldIndexEntry => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("World index is invalid.");
  }
  const row = raw as Record<string, unknown>;
  if (
    (row.kind !== "file" && row.kind !== "dir" && row.kind !== "symlink") ||
    !Number.isSafeInteger(row.mode) ||
    Number(row.mode) < 0 ||
    !Number.isSafeInteger(row.size) ||
    Number(row.size) < 0 ||
    !Number.isSafeInteger(row.mtime) ||
    (row.sha256 !== undefined &&
      (typeof row.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(row.sha256))) ||
    (row.target !== undefined && typeof row.target !== "string")
  ) {
    throw new Error("World index is invalid.");
  }
  return {
    kind: row.kind,
    mode: Number(row.mode),
    size: Number(row.size),
    mtime: Number(row.mtime),
    ...(typeof row.sha256 === "string" ? { sha256: row.sha256 } : {}),
    ...(typeof row.target === "string" ? { target: row.target } : {}),
    ...localIdentity(row),
  };
};

const parseIndexEntries = (value: unknown): WorldIndex => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("World index is invalid.");
  }
  const entries: WorldIndex = {};
  for (const [entryPath, raw] of Object.entries(value)) {
    entries[validateRelativePath(entryPath)] = parseIndexEntry(raw);
  }
  return entries;
};

const readIndex = async (
  indexPath: string,
): Promise<StoredWorldIndex | null> => {
  let text: string;
  try {
    text = await readFile(indexPath, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw asError(error);
  }
  const value = JSON.parse(text) as unknown;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof (value as { complete?: unknown }).complete !== "boolean"
  ) {
    throw new Error("World index is invalid.");
  }
  const stored = value as { complete: boolean; entries?: unknown };
  return {
    complete: stored.complete,
    entries: parseIndexEntries(stored.entries),
  };
};

const writeJsonAtomic = async (
  filePath: string,
  value: unknown,
): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, filePath);
};

const writeIndex = async (root: string, entries: WorldIndex): Promise<void> =>
  await writeJsonAtomic(statePaths(root).index, {
    complete: true,
    entries,
  } satisfies StoredWorldIndex);

const sameContent = (
  base: WorldIndexEntry | undefined,
  entry: WorldIndexEntry,
): boolean =>
  base !== undefined &&
  base.kind === entry.kind &&
  base.mode === entry.mode &&
  // A file or link whose time alone changed (`touch -d`) is saved too; within 1 ms is float rounding on restore.
  (entry.kind === "dir" || Math.abs((base.mtime ?? entry.mtime) - entry.mtime) <= 1) &&
  (entry.kind === "dir" ||
    (entry.kind === "file" &&
      base.sha256 === entry.sha256 &&
      base.size === entry.size) ||
    (entry.kind === "symlink" && base.target === entry.target));

export const readWorldMarker = async (root: string): Promise<WorldMarker> => {
  const value = JSON.parse(
    await readFile(statePaths(root).marker, "utf8"),
  ) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("World marker is invalid.");
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.manifestId !== "string" ||
    !row.manifestId ||
    !Number.isSafeInteger(row.revision) ||
    Number(row.revision) < 0
  ) {
    throw new Error("World marker is invalid.");
  }
  return {
    manifestId: row.manifestId,
    revision: Number(row.revision),
    ...(typeof row.view === "string" ? { view: row.view } : {}),
  };
};

/** The marker, or null when there is none: the workspace's last restore never finished (see restoreWorldExport). */
const heldWorldMarker = async (root: string): Promise<WorldMarker | null> => {
  try {
    return await readWorldMarker(root);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw asError(error);
  }
};

const writeWorldMarker = async (
  root: string,
  marker: WorldMarker,
): Promise<void> => await writeJsonAtomic(statePaths(root).marker, marker);

export const withWorldSyncLock = async <T>(
  root: string,
  operation: () => Promise<T>,
): Promise<T> => {
  const lockPath = statePaths(root).lock;
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const lock = spawn(
    "/bin/bash",
    [
      "-c",
      '( set -eu; exec 9>"$1"; /usr/bin/flock --exclusive 9; printf R; cat >/dev/null )',
      "world-sync-lock",
      lockPath,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await new Promise<void>((resolve, reject) => {
    lock.once("error", (error) => reject(error));
    lock.once("exit", (code) => {
      if (code !== null)
        reject(new Error(`World lock exited with code ${code}.`));
    });
    lock.stdout.once("data", (chunk: Buffer) => {
      if (chunk.includes(0x52)) resolve();
      else reject(new Error("World lock did not report readiness."));
    });
  });
  try {
    return await operation();
  } finally {
    lock.stdin.end();
    if (lock.exitCode === null) {
      await new Promise<void>((resolve) => lock.once("exit", () => resolve()));
    }
  }
};

const routeUrl = (access: WorldSyncAccess, route: string): string => {
  const url = new URL(
    `${access.origin.replace(/\/+$/u, "")}/internal/worlds/${access.name}/${route}`,
  );
  return url.toString();
};

const headers = (access: WorldSyncAccess): Headers =>
  new Headers({ authorization: `Bearer ${access.capability}` });

const parseRevision = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error("World response revision is invalid.");
  }
  return Number(value);
};

const parseEntry = (value: unknown): WorldListingEntry => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("World change entry is invalid.");
  }
  const row = value as Record<string, unknown>;
  const entryPath =
    typeof row.path === "string" ? validateRelativePath(row.path) : "";
  if (
    !entryPath ||
    (row.kind !== "file" && row.kind !== "dir" && row.kind !== "symlink") ||
    !Number.isSafeInteger(row.mode) ||
    !Number.isSafeInteger(row.mtime) ||
    !Number.isSafeInteger(row.size) ||
    Number(row.size) < 0 ||
    Number(row.size) > WORLD_FILE_LIMIT_BYTES ||
    (row.kind === "file" &&
      (typeof row.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(row.sha256))) ||
    (row.kind === "symlink" && typeof row.target !== "string")
  ) {
    throw new Error("World change entry is invalid.");
  }
  return {
    path: entryPath,
    kind: row.kind,
    mode: Number(row.mode),
    mtime: Number(row.mtime),
    size: Number(row.size),
    ...(typeof row.sha256 === "string" ? { sha256: row.sha256 } : {}),
    ...(typeof row.target === "string" ? { target: row.target } : {}),
  };
};

const getChanges = async (
  access: WorldSyncAccess,
  since: number,
): Promise<WorldChanges> => {
  const response = await fetch(routeUrl(access, `changes?since=${since}`), {
    headers: headers(access),
  });
  const value = (await response.json().catch(() => null)) as unknown;
  if (
    !response.ok ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new Error(`World pull failed with HTTP ${response.status}.`);
  }
  const row = value as Record<string, unknown>;
  if (
    !Array.isArray(row.entries) ||
    !Array.isArray(row.deleted) ||
    typeof row.resync !== "boolean"
  ) {
    throw new Error("World changes response is invalid.");
  }
  const entries = row.entries.map(parseEntry);
  const deleted = row.deleted.map((entry) => {
    if (typeof entry !== "string")
      throw new Error("World deletion is invalid.");
    return validateRelativePath(entry);
  });
  return {
    revision: parseRevision(row.revision),
    entries,
    deleted,
    resync: row.resync,
  };
};

export const listWorldProjection = async (
  root: string,
  previous: WorldIndex = {},
): Promise<{ entries: WorldListingEntry[]; index: WorldIndex; oversized: string[] }> => {
  const value = await worldTreeJson(root, { op: "list", previous });
  const rows = (value as { entries?: unknown } | null)?.entries;
  const oversizedRows = (value as { oversized?: unknown } | null)?.oversized;
  const oversized = Array.isArray(oversizedRows)
    ? oversizedRows.filter((row): row is string => typeof row === "string").map(validateRelativePath)
    : [];
  if (!Array.isArray(rows) || rows.length > WORLD_ENTRY_LIMIT) {
    throw new Error("World listing is invalid.");
  }
  const entries: WorldListingEntry[] = [];
  const index: WorldIndex = {};
  for (const row of rows) {
    const entry = parseEntry(row);
    if (!isSyncedPath(entry.path) || index[entry.path]) {
      throw new Error("World listing is invalid.");
    }
    const { path: entryPath, ...indexed } = entry;
    entries.push(entry);
    index[entryPath] = { ...indexed, ...localIdentity(row as Record<string, unknown>) };
  }
  return { entries, index, oversized };
};

const fetchBlobInto = async (
  tree: WorldTreeHelper,
  access: WorldSyncAccess,
  entry: Extract<WorldTreeOperation, { op: "file" }>,
): Promise<void> => {
  const response = await fetch(routeUrl(access, `blob/${entry.sha256}`), {
    headers: headers(access),
  });
  if (!response.ok || !response.body) {
    throw new Error(`World blob fetch failed with HTTP ${response.status}.`);
  }
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > entry.size) {
      throw new Error(`World blob size mismatch for ${entry.path}.`);
    }
    await sendDataToWorldTree(tree, chunk);
  }
  if (size !== entry.size) {
    throw new Error(`World blob size mismatch for ${entry.path}.`);
  }
};

const applyChanges = async (
  root: string,
  access: WorldSyncAccess,
  received: WorldChanges,
  base: WorldIndex,
): Promise<void> => {
  const operations: WorldTreeOperation[] = [];
  const next: WorldIndex = { ...base };
  for (const deleted of received.deleted
    .filter((entry) => isSyncedPath(entry))
    .sort((left, right) => right.length - left.length)) {
    if (!next[deleted]) continue;
    delete next[deleted];
    operations.push({ op: "delete", path: deleted });
  }
  const entries = received.entries.filter(
    ({ path: entryPath, ...entry }) =>
      isSyncedPath(entryPath) && !sameContent(base[entryPath], entry),
  );
  const directories = entries
    .filter((entry) => entry.kind === "dir")
    .sort((left, right) => left.path.length - right.path.length);
  for (const entry of directories) {
    operations.push({ op: "dir", path: entry.path, mode: entry.mode & 0o7777 });
  }
  for (const entry of entries) {
    if (entry.kind === "dir") continue;
    if (entry.kind === "file" && entry.sha256) {
      operations.push({
        op: "file",
        path: entry.path,
        mode: entry.mode & 0o7777,
        mtime: entry.mtime,
        size: entry.size,
        sha256: entry.sha256,
      });
    } else if (entry.kind === "symlink" && entry.target !== undefined) {
      operations.push({
        op: "symlink",
        path: entry.path,
        target: entry.target,
        mtime: entry.mtime,
      });
    } else {
      throw new Error(`World change is incomplete: ${entry.path}`);
    }
  }
  for (const entry of [...directories].reverse()) {
    operations.push({ op: "times", path: entry.path, mtime: entry.mtime });
  }
  if (operations.length > 0) {
    await withWorldTree(root, async (tree) => {
      await sendToWorldTree(tree, "Q", Buffer.from(JSON.stringify({ op: "apply" })));
      for (const operation of operations) {
        await sendDataToWorldTree(tree, `${JSON.stringify(operation)}\n`);
        if (operation.op === "file") {
          await fetchBlobInto(tree, access, operation);
        }
      }
      await sendToWorldTree(tree, "Z");
      await worldTreeResult(tree);
    });
  }
  for (const { path: entryPath, ...entry } of entries) {
    next[entryPath] = entry;
    // A file this pull installed is the one its sum names: its identity now, so a rewrite before the next scan that
    // keeps its size and time is still seen (world-tree.ts WorldLocalIdentity).
    if (entry.kind !== "file") continue;
    const installed = await lstat(path.join(root, entryPath)).catch(() => null);
    if (installed?.isFile() && installed.size === entry.size && Math.trunc(installed.mtimeMs) === entry.mtime) {
      next[entryPath] = { ...entry, ino: installed.ino, ctimeMs: installed.ctimeMs };
    }
  }
  for (const key of Object.keys(base)) delete base[key];
  Object.assign(base, next);
};

/** A tar entry's size field: octal, or base-256 when its first byte has the high bit (the store's files past 8 GiB). */
const tarEntrySize = (header: Buffer): number => {
  if ((header[124]! & 0x80) !== 0) {
    let value = 0n;
    for (let index = 125; index < 136; index += 1) value = (value << 8n) | BigInt(header[index]!);
    return Number(value);
  }
  const text = header.subarray(124, 136).toString("latin1").replace(/[\0 ]+$/u, "").trim();
  const value = text ? Number.parseInt(text, 8) : 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("World export has an invalid tar header.");
  return value;
};

/**
 * Follows the archive's framing to see its end (a zero block where a header is due). tar accepts a stream cut off
 * between two files as whole, so the archive's own end is the proof that every file arrived.
 */
class TarEndWatch {
  private readonly header = Buffer.alloc(512);
  private headerBytes = 0;
  private skip = 0;
  ended = false;

  feed(chunk: Uint8Array): void {
    let at = 0;
    while (at < chunk.byteLength && !this.ended) {
      if (this.skip > 0) {
        const skipped = Math.min(this.skip, chunk.byteLength - at);
        this.skip -= skipped;
        at += skipped;
        continue;
      }
      const taken = Math.min(512 - this.headerBytes, chunk.byteLength - at);
      this.header.set(chunk.subarray(at, at + taken), this.headerBytes);
      this.headerBytes += taken;
      at += taken;
      if (this.headerBytes < 512) return;
      this.headerBytes = 0;
      if (this.header.every((byte) => byte === 0)) {
        this.ended = true;
        return;
      }
      this.skip = Math.ceil(tarEntrySize(this.header) / 512) * 512;
    }
  }
}

/**
 * Replaces the workspace with the whole save. The marker and the listing of the tree being replaced go before the tree
 * is touched: a restore cut off partway leaves neither, so no save, tool call or base takes the partial tree for the
 * old one (its next save would delete every file the restore had not reached yet), and the next pull restores again.
 */
const restoreWorldExport = async (
  root: string,
  access: WorldSyncAccess,
): Promise<WorldMarker> => {
  const response = await fetch(routeUrl(access, "export"), {
    headers: headers(access),
  });
  if (!response.ok || !response.body) {
    throw new Error(`World export failed with HTTP ${response.status}.`);
  }
  const manifestId = response.headers.get("x-stella-world-manifest") ?? "";
  const revision = parseRevision(
    Number(response.headers.get("x-stella-world-revision")),
  );
  if (!manifestId) throw new Error("World export manifest is invalid.");
  const view = worldCapabilityView(access.capability);
  const state = statePaths(root);
  await rm(state.marker, { force: true });
  await Promise.all(
    [state.index, state.pendingPush, state.deferredIndex].map((file) => rm(file, { force: true })),
  );
  await withWorldTree(root, async (tree) => {
    await sendToWorldTree(tree, "Q", Buffer.from(JSON.stringify({ op: "extract" })));
    const end = new TarEndWatch();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      end.feed(chunk);
      await sendDataToWorldTree(tree, chunk);
    }
    if (!end.ended) throw new Error("The world export ended before the whole workspace arrived.");
    await sendToWorldTree(tree, "Z");
    await worldTreeResult(tree);
  });
  const marker = { manifestId, revision, ...(view !== undefined ? { view } : {}) };
  await baseFromExport(root, await restoredNodeModules(root));
  await writeWorldMarker(root, marker);
  return marker;
};

const restoredNodeModules = async (root: string): Promise<WorldIndex> =>
  parseIndexEntries(await worldTreeJson(root, { op: "node-modules" }));

const baseFromExport = async (
  root: string,
  seed: WorldIndex,
): Promise<WorldIndex> => {
  const base = (await listWorldProjection(root, seed)).index;
  await writeIndex(root, base);
  return base;
};

const readDeferredIndex = async (root: string): Promise<WorldIndex> => {
  let text: string;
  try {
    text = await readFile(statePaths(root).deferredIndex, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return {};
    throw asError(error);
  }
  return parseIndexEntries(JSON.parse(text) as unknown);
};

const establishedBase = async (root: string): Promise<WorldIndex> => {
  const stored = await readIndex(statePaths(root).index);
  if (stored?.complete) return stored.entries;
  return await baseFromExport(root, {
    ...(stored?.entries ?? (await restoredNodeModules(root))),
    ...(await readDeferredIndex(root)),
  });
};

export type { WorldSyncTiming } from "./attached-tool-protocol.js";

const syncTiming: WorldSyncTiming = {
  pulls: 0,
  pullMs: 0,
  pullMaxMs: 0,
  pushes: 0,
  pushMs: 0,
  pushMaxMs: 0,
  helperStarts: 0,
};

export const takeWorldSyncTiming = (): WorldSyncTiming => {
  const taken = { ...syncTiming };
  for (const key of Object.keys(syncTiming) as (keyof WorldSyncTiming)[]) {
    syncTiming[key] = 0;
  }
  return taken;
};

const timed = async <T>(
  kind: "pull" | "push",
  run: () => Promise<T>,
): Promise<T> => {
  const started = performance.now();
  try {
    return await run();
  } finally {
    const ms = Math.round(performance.now() - started);
    if (kind === "pull") {
      syncTiming.pulls += 1;
      syncTiming.pullMs += ms;
      syncTiming.pullMaxMs = Math.max(syncTiming.pullMaxMs, ms);
    } else {
      syncTiming.pushes += 1;
      syncTiming.pushMs += ms;
      syncTiming.pushMaxMs = Math.max(syncTiming.pushMaxMs, ms);
    }
  }
};

export const worldBaseEstablished = async (root: string): Promise<boolean> =>
  (await readIndex(statePaths(root).index))?.complete === true;

/** Whether the workspace holds the save this capability opens (a spare's bare core or another task's save doesn't). */
export const worldHoldsView = async (root: string, capability: string): Promise<boolean> => {
  const view = worldCapabilityView(capability);
  if (view === undefined) return true;
  const marker = await readWorldMarker(root).catch(() => null);
  return marker?.view === view;
};

export const ensureWorldBaseIndex = async (root: string): Promise<void> => {
  await withWorldSyncLock(root, async () => {
    if (await heldWorldMarker(root)) await establishedBase(root);
  });
};

export const pullWorldProjection = async (args: {
  root: string;
  access: WorldSyncAccess;
}): Promise<WorldMarker> =>
  await timed("pull", () => withWorldSyncLock(args.root, async () => {
    const held = await heldWorldMarker(args.root);
    const view = worldCapabilityView(args.access.capability);
    // A workspace whose last restore never finished, or that holds another task's save (or a spare's bare core),
    // starts over from this task's own.
    if (!held || (view !== undefined && held.view !== view)) {
      return await restoreWorldExport(args.root, args.access);
    }
    let marker = held;
    const base = await establishedBase(args.root);
    for (;;) {
      const changes = await getChanges(args.access, marker.revision);
      if (changes.resync) return await restoreWorldExport(args.root, args.access);
      if (changes.revision <= marker.revision) return marker;
      await applyChanges(args.root, args.access, changes, base);
      marker = { ...marker, revision: changes.revision };
      await writeIndex(args.root, base);
      await writeWorldMarker(args.root, marker);
    }
  }));

const postChanges = async (
  access: WorldSyncAccess,
  changes: Readonly<{ entries: WorldListingEntry[]; deleted: string[]; pushId: string }>,
): Promise<{
  missingBlobs: string[];
  revision: number;
  previousRevision: number;
  directUploads: boolean;
}> => {
  const requestHeaders = headers(access);
  requestHeaders.set("content-type", "application/json");
  const response = await fetch(routeUrl(access, "push"), {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(changes),
  });
  const value = (await response.json().catch(() => null)) as {
    missingBlobs?: unknown;
    revision?: unknown;
    previousRevision?: unknown;
    directUploads?: unknown;
  } | null;
  if (
    !response.ok ||
    !value ||
    !Array.isArray(value.missingBlobs) ||
    value.missingBlobs.some(
      (sha) => typeof sha !== "string" || !/^[0-9a-f]{64}$/u.test(sha),
    )
  ) {
    throw new WorldHttpError(response.status, `World push failed with HTTP ${response.status}.`);
  }
  return {
    missingBlobs: value.missingBlobs,
    revision: parseRevision(value.revision),
    previousRevision: parseRevision(value.previousRevision),
    directUploads: value.directUploads === true,
  };
};

export type WorldBlobUpload = Readonly<{
  sha256: string;
  path: string;
  size: number;
}>;

export type WorldBlobUploadBatch =
  | Readonly<{
      kind: "batch";
      blobs: readonly WorldBlobUpload[];
      bytes: number;
    }>
  | Readonly<{ kind: "oversize"; blob: WorldBlobUpload }>;

export const batchWorldBlobUploads = (
  blobs: readonly WorldBlobUpload[],
): WorldBlobUploadBatch[] => {
  const batches: WorldBlobUploadBatch[] = [];
  let current: WorldBlobUpload[] = [];
  let currentBytes = 0;
  const flush = (): void => {
    if (current.length === 0) return;
    batches.push({ kind: "batch", blobs: current, bytes: currentBytes });
    current = [];
    currentBytes = 0;
  };
  for (const blob of blobs) {
    if (blob.size > WORLD_BLOB_BATCH_MAX_BYTES) {
      flush();
      batches.push({ kind: "oversize", blob });
      continue;
    }
    if (
      current.length >= WORLD_BLOB_BATCH_MAX_COUNT ||
      currentBytes + blob.size > WORLD_BLOB_BATCH_MAX_BYTES
    ) {
      flush();
    }
    current.push(blob);
    currentBytes += blob.size;
  }
  flush();
  return batches;
};

const hexBytes = (sha256: string): Uint8Array => {
  if (!/^[0-9a-f]{64}$/u.test(sha256)) {
    throw new Error("World blob sha256 is invalid.");
  }
  return Uint8Array.from({ length: 32 }, (_, index) =>
    Number.parseInt(sha256.slice(index * 2, index * 2 + 2), 16),
  );
};

const blobFrameHeader = (blob: WorldBlobUpload): Uint8Array => {
  const header = new Uint8Array(WORLD_BLOB_FRAME_HEADER_BYTES);
  header.set(hexBytes(blob.sha256));
  new DataView(header.buffer).setBigUint64(32, BigInt(blob.size), false);
  return header;
};

const parseBlobOutcomes = async (
  response: Response,
  expected: readonly WorldBlobUpload[],
): Promise<void> => {
  const value = (await response.json().catch(() => null)) as {
    outcomes?: unknown;
  } | null;
  const outcomes = value?.outcomes;
  if (!response.ok || !Array.isArray(outcomes)) {
    throw legacyUploadError(response.status);
  }
  const accepted = new Set<string>();
  for (const raw of outcomes) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("World blob upload returned malformed outcomes.");
    }
    const sha256 = "sha256" in raw ? raw.sha256 : undefined;
    const acceptedValue = "accepted" in raw ? raw.accepted : undefined;
    if (
      typeof sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(sha256) ||
      acceptedValue !== true
    ) {
      throw new Error("World blob upload rejected a blob.");
    }
    accepted.add(sha256);
  }
  if (
    accepted.size !== expected.length ||
    expected.some((blob) => !accepted.has(blob.sha256))
  ) {
    throw new Error("World blob upload did not accept every requested blob.");
  }
};

const blobBody = (
  root: string,
  blobs: readonly (WorldBlobUpload & { offset?: number })[],
  framed: boolean,
): Readable =>
  Readable.from(
    (async function* () {
      const tree = acquireWorldTree(root);
      let finished = false;
      try {
        await sendToWorldTree(
          tree,
          "Q",
          Buffer.from(
            JSON.stringify({
              op: "read",
              files: blobs.map(({ path: entryPath, size, offset }) => ({
                path: entryPath,
                size,
                ...(offset ? { offset } : {}),
              })),
            } satisfies WorldTreeRequest),
          ),
        );
        const replies = worldTreeReplies(tree);
        let pending: Buffer = Buffer.alloc(0);
        const take = async (bytes: number): Promise<Buffer> => {
          while (pending.byteLength < bytes) {
            const next = await replies.next();
            if (next.done) throw new Error("World file changed while it was sent.");
            pending = pending.byteLength ? Buffer.concat([pending, next.value]) : next.value;
          }
          const taken = pending.subarray(0, bytes);
          pending = pending.subarray(bytes);
          return taken;
        };
        for (const blob of blobs) {
          if (framed) yield blobFrameHeader(blob);
          let remaining = blob.size;
          while (remaining > 0) {
            const chunk = await take(Math.min(remaining, WORLD_TREE_DATA_FRAME_BYTES));
            remaining -= chunk.byteLength;
            yield chunk;
          }
        }
        if (pending.byteLength > 0 || !(await replies.next()).done) {
          throw new Error("The world tree helper sent more than was asked for.");
        }
        finished = true;
      } finally {
        releaseWorldTree(tree, finished);
      }
    })(),
  );

/**
 * The edge refuses request bodies over 100 MB, so a blob larger than one piece goes up in pieces that the world
 * reassembles. Pieces start on its 512 KiB chunk boundaries.
 */
export const WORLD_BLOB_PART_BYTES = 64 * 1024 * 1024;

const uploadBlobInParts = async (
  root: string,
  access: WorldSyncAccess,
  blob: WorldBlobUpload,
): Promise<void> => {
  for (let offset = 0; offset < blob.size; offset += WORLD_BLOB_PART_BYTES) {
    const length = Math.min(WORLD_BLOB_PART_BYTES, blob.size - offset);
    const requestHeaders = headers(access);
    requestHeaders.set("content-type", "application/octet-stream");
    requestHeaders.set("x-stella-world-blob-sha256", blob.sha256);
    requestHeaders.set("x-stella-world-blob-size", String(blob.size));
    requestHeaders.set("x-stella-world-blob-offset", String(offset));
    requestHeaders.set("content-length", String(length));
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: requestHeaders,
      body: blobBody(root, [{ ...blob, offset, size: length }], false) as never,
      duplex: "half",
    };
    const response = await fetch(routeUrl(access, "push"), init);
    if (offset + length < blob.size) {
      const value = (await response.json().catch(() => null)) as { received?: unknown } | null;
      if (!response.ok || value?.received !== true) {
        throw legacyUploadError(response.status);
      }
      continue;
    }
    await parseBlobOutcomes(response, [blob]);
  }
};

const uploadBlobBatch = async (
  root: string,
  access: WorldSyncAccess,
  batch: WorldBlobUploadBatch,
): Promise<void> => {
  if (batch.kind === "oversize" && batch.blob.size > WORLD_BLOB_PART_BYTES) {
    await uploadBlobInParts(root, access, batch.blob);
    return;
  }
  const requestHeaders = headers(access);
  const blobs = batch.kind === "batch" ? batch.blobs : [batch.blob];
  if (batch.kind === "batch") {
    requestHeaders.set("content-type", "application/vnd.stella.world-blobs");
    requestHeaders.set(
      "content-length",
      String(batch.bytes + batch.blobs.length * WORLD_BLOB_FRAME_HEADER_BYTES),
    );
  } else {
    requestHeaders.set("content-type", "application/octet-stream");
    requestHeaders.set("x-stella-world-blob-sha256", batch.blob.sha256);
    requestHeaders.set("content-length", String(batch.blob.size));
  }
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: requestHeaders,
    body: blobBody(root, blobs, batch.kind === "batch") as never,
    duplex: "half",
  };
  const response = await fetch(routeUrl(access, "push"), init);
  await parseBlobOutcomes(response, blobs);
};

const uploadWithRetry = async (
  root: string,
  access: WorldSyncAccess,
  batch: WorldBlobUploadBatch,
): Promise<void> => {
  await withWorldRetry(() => uploadBlobBatch(root, access, batch));
};

const uploadBatches = async (
  root: string,
  access: WorldSyncAccess,
  batches: readonly WorldBlobUploadBatch[],
): Promise<void> => {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const batch = batches[index];
      if (!batch) return;
      await uploadWithRetry(root, access, batch);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(WORLD_BLOB_UPLOAD_CONCURRENCY, batches.length) },
      () => worker(),
    ),
  );
};

/** Blobs at least this big go straight to R2 in parallel parts instead of through the world's Durable Object. */
export const WORLD_DIRECT_UPLOAD_MIN_BYTES = 4 * 1024 * 1024;
export const WORLD_DIRECT_PART_BYTES = 16 * 1024 * 1024;
/** Parts in flight at once across every blob of a push; enough to fill the sandbox's network. */
export const WORLD_DIRECT_PART_CONCURRENCY = 12;
/** Waits between attempts, about a minute in all, so a deploy or restart of the world mid-save is ridden out. */
const WORLD_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;

class WorldHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Retries what a world restart or a dropped connection interrupts; a refused request (4xx but 408/429) is final. */
const withWorldRetry = async <T>(run: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const status = error instanceof WorldHttpError ? error.status : 0;
      const final = status >= 400 && status < 500 && ![408, 429].includes(status);
      const wait = WORLD_RETRY_DELAYS_MS[attempt];
      if (final || wait === undefined) throw error;
      await delay(wait);
    }
  }
};

/** The world's older upload route answers 400 for a world mid-restart too, so only other refusals are final. */
const legacyUploadError = (status: number): Error =>
  status === 400 || status < 400
    ? new Error(`World blob upload failed with HTTP ${status}.`)
    : new WorldHttpError(status, `World blob upload failed with HTTP ${status}.`);

const worldJson = async (response: Response, what: string): Promise<Record<string, unknown>> => {
  const value = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !value || typeof value !== "object") {
    const detail = typeof value?.error === "string" ? `: ${value.error}` : "";
    throw new WorldHttpError(response.status, `${what} failed with HTTP ${response.status}${detail}.`);
  }
  return value;
};

const createLimiter = (limit: number) => {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await run();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
};

/** Worlds that answered they cannot take direct uploads (a backend from before them), keyed by origin. */
const directUploadUnsupported = new Set<string>();

const uploadRouteUrl = (access: WorldSyncAccess, sha256: string, query: string): string =>
  routeUrl(access, `upload/${sha256}?${query}`);

/**
 * Sends one blob straight to R2: asks which parts the world already holds (none for a new blob, all for one it has),
 * sends the rest in parallel, and has the world assemble and check it. A send cut off part-way resumes from the parts
 * that landed; one whose upload was abandoned meanwhile starts over.
 */
const uploadBlobDirect = async (
  root: string,
  access: WorldSyncAccess,
  blob: WorldBlobUpload,
  partSlot: ReturnType<typeof createLimiter>,
  listedAt: number,
): Promise<"stored" | "unsupported"> => {
  const partCount = Math.ceil(blob.size / WORLD_DIRECT_PART_BYTES);
  for (let round = 0; ; round += 1) {
    try {
      const started = await withWorldRetry(async () => {
        const response = await fetch(
          uploadRouteUrl(access, blob.sha256, `step=start&size=${blob.size}&partBytes=${WORLD_DIRECT_PART_BYTES}`),
          { method: "POST", headers: headers(access) },
        );
        if (response.status === 404 || response.status === 405) return "unsupported" as const;
        return await worldJson(response, "World blob upload");
      });
      if (started === "unsupported") return "unsupported";
      if (started.exists === true) return "stored";
      const held = new Set(Array.isArray(started.parts) ? started.parts.map(Number) : []);
      const parts = Array.from({ length: partCount }, (_, index) => index + 1).filter((n) => !held.has(n));
      await Promise.all(
        parts.map((partNumber) =>
          partSlot(() =>
            withWorldRetry(async () => {
              const offset = (partNumber - 1) * WORLD_DIRECT_PART_BYTES;
              const length = Math.min(WORLD_DIRECT_PART_BYTES, blob.size - offset);
              const requestHeaders = headers(access);
              requestHeaders.set("content-type", "application/octet-stream");
              requestHeaders.set("content-length", String(length));
              const init: RequestInit & { duplex: "half" } = {
                method: "PUT",
                headers: requestHeaders,
                body: blobBody(root, [{ ...blob, offset, size: length }], false) as never,
                duplex: "half",
              };
              const response = await fetch(uploadRouteUrl(access, blob.sha256, `step=part&n=${partNumber}`), init);
              await worldJson(response, `World blob part ${partNumber}`);
            }),
          ),
        ),
      );
      // The world takes the blob's hash on trust, as it takes the rest of this sandbox's push, so the bytes sent must be
      // the ones hashed: a file written to since it was listed is left for the next save, which lists it again.
      const settled = await stat(path.resolve(root, blob.path)).catch(() => null);
      if (!settled || settled.size !== blob.size || settled.ctimeMs >= listedAt) {
        throw new Error(`${blob.path} changed while it was being saved; the next save sends it.`);
      }
      await withWorldRetry(async () => {
        const response = await fetch(uploadRouteUrl(access, blob.sha256, "step=complete"), {
          method: "POST",
          headers: headers(access),
        });
        await worldJson(response, "World blob completion");
      });
      return "stored";
    } catch (error) {
      // 409: the world dropped this blob's upload (abandoned, or a part it no longer knows); start it again.
      if (!(error instanceof WorldHttpError && error.status === 409) || round >= 2) throw error;
    }
  }
};

/**
 * Sends the blobs a push is missing: large ones straight to R2 in parallel parts, small ones batched through the world.
 * Falls back to the world for every blob when the backend predates direct uploads.
 */
const uploadMissingBlobs = async (
  root: string,
  access: WorldSyncAccess,
  uploads: readonly WorldBlobUpload[],
  directUploads: boolean,
  listedAt: number,
): Promise<void> => {
  const direct =
    !directUploads || directUploadUnsupported.has(access.origin)
      ? []
      : uploads.filter((blob) => blob.size >= WORLD_DIRECT_UPLOAD_MIN_BYTES);
  const batched = uploads.filter((blob) => !direct.includes(blob));
  const partSlot = createLimiter(WORLD_DIRECT_PART_CONCURRENCY);
  const blobSlot = createLimiter(WORLD_DIRECT_PART_CONCURRENCY);
  const fallback: WorldBlobUpload[] = [];
  await Promise.all([
    Promise.all(
      direct.map((blob) =>
        blobSlot(async () => {
          if (directUploadUnsupported.has(access.origin)) {
            fallback.push(blob);
            return;
          }
          if ((await uploadBlobDirect(root, access, blob, partSlot, listedAt)) === "unsupported") {
            directUploadUnsupported.add(access.origin);
            fallback.push(blob);
          }
        }),
      ),
    ),
    uploadBatches(root, access, batchWorldBlobUploads(batched)),
  ]);
  if (fallback.length > 0) await uploadBatches(root, access, batchWorldBlobUploads(fallback));
};

type PendingPush = { pushId: string; view: string | null; createdAt: number; index: WorldIndex };

/** Receipts last a day on the world; past half that, an unconfirmed save is not asked about. */
const PENDING_PUSH_MAX_AGE_MS = 12 * 3_600_000;

/**
 * Settles a save whose every answer was lost (retries ran out, or the sandbox's executor restarted) before another is
 * worked out. Asking applies nothing: a save that landed makes its listing the new baseline, so its changes are not
 * sent again over what other tasks saved since; one that never landed is dropped, and the next save sends the files
 * as they are now.
 */
const resolvePendingPush = async (
  root: string,
  access: WorldSyncAccess,
  marker: WorldMarker,
): Promise<WorldMarker> => {
  const file = statePaths(root).pendingPush;
  const pending = await readFile(file, "utf8")
    .then((text) => JSON.parse(text) as PendingPush)
    .catch(() => null);
  if (!pending) return marker;
  let next = marker;
  if (
    typeof pending.pushId === "string" &&
    pending.view === (marker.view ?? null) &&
    Date.now() - pending.createdAt < PENDING_PUSH_MAX_AGE_MS
  ) {
    const answer = await withWorldRetry(async () => {
      const requestHeaders = headers(access);
      requestHeaders.set("content-type", "application/json");
      const response = await fetch(routeUrl(access, "push"), {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ entries: [], deleted: [], pushId: pending.pushId, lookup: true }),
      });
      return await worldJson(response, "World save lookup");
    });
    if (answer.known === true) {
      await writeIndex(root, pending.index);
      if (answer.previousRevision === marker.revision && Number.isSafeInteger(answer.revision)) {
        next = { ...marker, revision: Number(answer.revision) };
        await writeWorldMarker(root, next);
      }
    }
  }
  await rm(file, { force: true });
  return next;
};

export type WorldPushResult = WorldMarker & {
  /** Files left out of the save because they are over the per-file limit; everything else was saved. */
  notSaved?: readonly string[];
};

export const pushWorldProjection = async (args: {
  root: string;
  access: WorldSyncAccess;
}): Promise<WorldPushResult> =>
  await timed("push", () => withWorldSyncLock(args.root, async () => {
    const view = worldCapabilityView(args.access.capability);
    const current = await heldWorldMarker(args.root);
    if (!current) {
      throw new Error(
        "This workspace's last restore did not finish, so nothing was saved from it.",
      );
    }
    if (view !== undefined && current.view !== view) {
      throw new Error(
        "This workspace holds another task's files, so nothing was saved from it.",
      );
    }
    const marker = await resolvePendingPush(args.root, args.access, current);
    const stored = await readIndex(statePaths(args.root).index);
    if (!stored?.complete) {
      throw new Error(
        "This workspace has not synced with the world yet, so nothing was sent to it.",
      );
    }
    const base = stored.entries;
    const listedAt = Date.now();
    const projection = await listWorldProjection(args.root, base);
    const entries = projection.entries.filter(
      ({ path: entryPath, ...entry }) => !sameContent(base[entryPath], entry),
    );
    const deleted = Object.keys(base).filter(
      (entryPath) => !projection.index[entryPath] && isSyncedPath(entryPath),
    );
    const notSaved = projection.oversized.length > 0 ? { notSaved: projection.oversized } : {};
    if (entries.length === 0 && deleted.length === 0) {
      await writeIndex(args.root, projection.index);
      return { ...marker, ...notSaved };
    }
    const files = new Map(
      entries
        .filter(
          (
            entry,
          ): entry is WorldListingEntry & { kind: "file"; sha256: string } =>
            entry.kind === "file" && Boolean(entry.sha256),
        )
        .map((entry) => [
          entry.sha256,
          { sha256: entry.sha256, path: entry.path, size: entry.size },
        ]),
    );
    // One id for this save across every retry, so a retry of a save that landed is not applied twice.
    const pushId = randomUUID();
    // On disk before it is sent, so a save whose answers are all lost is settled before the next (see above).
    await writeJsonAtomic(statePaths(args.root).pendingPush, {
      pushId,
      view: marker.view ?? null,
      createdAt: Date.now(),
      index: projection.index,
    } satisfies PendingPush);
    let pushed = await withWorldRetry(() => postChanges(args.access, { entries, deleted, pushId }));
    while (pushed.missingBlobs.length > 0) {
      const uploads = pushed.missingBlobs.map((sha256) => {
        const upload = files.get(sha256);
        if (!upload)
          throw new Error(`World requested an unknown blob ${sha256}.`);
        return upload;
      });
      await uploadMissingBlobs(args.root, args.access, uploads, pushed.directUploads, listedAt);
      pushed = await withWorldRetry(() => postChanges(args.access, { entries, deleted, pushId }));
    }
    const nextMarker =
      pushed.previousRevision === marker.revision
        ? { ...marker, revision: pushed.revision }
        : marker;
    await writeIndex(args.root, projection.index);
    await writeWorldMarker(args.root, nextMarker);
    await rm(statePaths(args.root).pendingPush, { force: true });
    return { ...nextMarker, ...notSaved };
  }));

/** What a task is told about files left out of its save for being over the per-file limit. */
export const notSavedNotice = (paths: readonly string[]): string => {
  const named = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
  return `NOT SAVED: ${named} ${paths.length === 1 ? "is" : "are"} over the 20 GiB per-file limit, so ${paths.length === 1 ? "it exists" : "they exist"} only in this sandbox (everything else was saved). Split or compress ${paths.length === 1 ? "it" : "them"} to keep ${paths.length === 1 ? "it" : "them"}.`;
};
