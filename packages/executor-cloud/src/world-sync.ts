import * as Effect from "effect/Effect";
import { createHash, randomUUID } from "node:crypto";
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
  paxFileHash,
  paxRecords,
  isSyncedPath,
  validateRelativePath,
  WORLD_ENTRY_LIMIT,
  WORLD_FILE_LIMIT_BYTES,
  type WorldApplyResult,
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
  view?: string;
  unavailable?: readonly string[];
}>;

export const worldPullNotice = (marker: WorldMarker): string | undefined => {
  const paths = marker.unavailable;
  if (!paths?.length) return undefined;
  const names = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
  return `Couldn't verify the saved copy of ${names}. The rest of the workspace synced. Any earlier local copy was kept; restore the affected file from a trusted copy.`;
};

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
  pendingPush: path.join(path.dirname(root), ".stella-world-pending-push.json"),
  deferredIndex: path.join(path.dirname(root), ".stella-world-deferred-index.json"),
  lock: path.join(path.dirname(root), ".world-materialize.lock"),
  saveLock: path.join(path.dirname(root), ".world-save.lock"),
});

const isErrno = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

const WORLD_TREE_SCRIPT = fileURLToPath(
  new URL("./world-tree-cli.ts", import.meta.url),
);

/** The longest a pull waits for the server's answer, or for the next piece of a download, before it asks again. */
const WORLD_DOWNLOAD_STALL_MS = 60_000;
/** The longest one step of the tree helper may take: it may be listing and hashing a whole workspace. */
const WORLD_TREE_STALL_MS = 10 * 60_000;
const WORLD_TREE_STOP_MS = 10_000;
const WORLD_PULL_ATTEMPTS = 3;
/** How long a pull whose downloads are cut short keeps starting over. A release can restart the store twice in it. */
const WORLD_CUT_RETRY_MS = 8 * 60_000;

/** Something that neither fails nor moves on. Without a limit it held a new run until the watchdog, 35 minutes. */
class WorldStalledError extends Error {
  constructor(
    readonly where: "Download" | "Files",
    message: string,
  ) {
    super(message);
  }
}

/**
 * A download that ended before all of it arrived. When the store restarts in the middle, its answer can end as if it
 * were whole, so each reader checks the end itself.
 */
class WorldCutError extends Error {}

/** Runs `work`, or gives up on it after `ms`: its signal is aborted, and nothing waits for it to notice. */
const orStalled = async <T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  stalled: () => WorldStalledError,
): Promise<T> =>
  await Effect.runPromise(
    Effect.tryPromise({ try: work, catch: asError }).pipe(
      Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.fail(stalled()) }),
    ),
  );

const treeStalled = (): WorldStalledError =>
  new WorldStalledError("Files", "The world tree helper stopped answering.");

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
    // Its tar ends with it. Waited for, so that nothing of a pull that failed is still written while the next one starts.
    if (!finished) await orStalled(() => helper.exited, WORLD_TREE_STOP_MS, treeStalled).catch(() => undefined);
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
    await orStalled(() => Promise.race([
      new Promise<void>((resolve) => helper.child.stdin.once("drain", resolve)),
      helper.exited.then(() => {
        throw new Error(`The world tree helper stopped reading. ${helper.stderr.trim()}`);
      }),
    ]), WORLD_TREE_STALL_MS, treeStalled);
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
    const frame = await orStalled(() => helper.frames.next(), WORLD_TREE_STALL_MS, treeStalled);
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
    ...(Array.isArray(row.unavailable) ? { unavailable: row.unavailable.map(validateRelativePath) } : {}),
    ...(typeof row.view === "string" ? { view: row.view } : {}),
  };
};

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

/**
 * Held while the files, the index or the marker of a workspace change, and never while a save sends files: a tool call
 * and a new turn both wait for it.
 */
export const withWorldSyncLock = async <T>(root: string, operation: () => Promise<T>): Promise<T> =>
  await withFileLock(statePaths(root).lock, operation);

const withFileLock = async <T>(lockPath: string, operation: () => Promise<T>): Promise<T> => {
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

class WorldHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * All of an owner's sandboxes share one WorldStore, so each sandbox paces its own requests to it: at most
 * WORLD_REQUEST_CONCURRENCY in flight, halved each time the store answers busy (503/429) and grown back one success
 * at a time, and nothing sent until a busy answer's Retry-After has passed. Many sandboxes turned away together
 * then come back spread out instead of in step.
 */
export const WORLD_REQUEST_CONCURRENCY = 8;
const WORLD_RETRY_BASE_MS = 500;
const WORLD_RETRY_CAP_MS = 30_000;
const WORLD_RETRY_ATTEMPTS = 9;
const WORLD_BUSY_DEFAULT_WAIT_MS = 2_000;

type WorldPace = {
  limit: number;
  active: number;
  waiting: (() => void)[];
  resumeAt: number;
};

const worldPaces = new Map<string, WorldPace>();

const worldPace = (access: WorldSyncAccess, uploads: boolean): WorldPace => {
  const key = `${access.origin}\n${access.name}${uploads ? "\nuploads" : ""}`;
  let pace = worldPaces.get(key);
  if (!pace) {
    pace = { limit: WORLD_REQUEST_CONCURRENCY, active: 0, waiting: [], resumeAt: 0 };
    worldPaces.set(key, pace);
  }
  return pace;
};

const retryAfterMs = (response: Response): number => {
  const header = response.headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/u.test(header)) return Math.min(Number(header) * 1_000, WORLD_RETRY_CAP_MS);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), WORLD_RETRY_CAP_MS);
  return WORLD_BUSY_DEFAULT_WAIT_MS;
};

/** "Equal jitter": half the exponential step fixed, half random, so retries spread without collapsing to zero. */
export const worldRetryDelayMs = (attempt: number, random = Math.random): number => {
  const step = Math.min(WORLD_RETRY_CAP_MS, WORLD_RETRY_BASE_MS * 2 ** attempt);
  return Math.round(step / 2 + random() * (step / 2));
};

const acquireWorldSlot = async (pace: WorldPace): Promise<void> => {
  for (;;) {
    const wait = pace.resumeAt - Date.now();
    if (wait > 0) {
      await delay(wait);
      continue;
    }
    if (pace.active < Math.floor(pace.limit)) {
      pace.active += 1;
      return;
    }
    await new Promise<void>((resolve) => pace.waiting.push(resolve));
  }
};

const releaseWorldSlot = (pace: WorldPace): void => {
  pace.active -= 1;
  pace.waiting.shift()?.();
};

/**
 * One request to the world, paced per world. Busy answers slow the whole sandbox down, not just this caller. Files going
 * up are paced apart from everything else, so a tool call's pull never queues behind a save.
 */
const worldFetch = async (
  access: WorldSyncAccess,
  url: string,
  init: RequestInit = {},
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response> => {
  const pace = worldPace(access, init.body !== undefined && init.body !== null && typeof init.body !== "string");
  await acquireWorldSlot(pace);
  try {
    const response = await send(url, init);
    if (response.status === 503 || response.status === 429) {
      pace.limit = Math.max(1, pace.limit / 2);
      const wait = retryAfterMs(response);
      pace.resumeAt = Math.max(pace.resumeAt, Date.now() + wait + Math.round(Math.random() * wait));
    } else if (response.ok) {
      pace.limit = Math.min(WORLD_REQUEST_CONCURRENCY, pace.limit + 1 / Math.max(1, Math.floor(pace.limit)));
    }
    return response;
  } finally {
    releaseWorldSlot(pace);
  }
};

const withWorldRetry = async <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  let stalls = 0;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof WorldStalledError && (stalls += 1) >= WORLD_PULL_ATTEMPTS) throw error;
      const status = error instanceof WorldHttpError ? error.status : 0;
      const final = error instanceof WorldFileChangedError || (status >= 400 && status < 500 && ![408, 429].includes(status));
      if (final || signal?.aborted || attempt + 1 >= WORLD_RETRY_ATTEMPTS) throw error;
      await delay(worldRetryDelayMs(attempt), undefined, { signal });
    }
  }
};

/** A fetch that gives up when no answer starts. Its time in the queue doesn't count. */
const answeredFetch = (what: string) => async (url: string, init: RequestInit): Promise<Response> =>
  await orStalled(
    (signal) => fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal }),
    WORLD_DOWNLOAD_STALL_MS,
    () => new WorldStalledError("Download", `${what} got no answer.`),
  );

const requestWorldDownload = async (
  access: WorldSyncAccess,
  route: string,
  what: string,
  signal?: AbortSignal,
  range?: string,
): Promise<Response> => {
  const requestHeaders = headers(access);
  if (range) requestHeaders.set("range", range);
  const response = await worldFetch(access, routeUrl(access, route), { headers: requestHeaders, signal }, answeredFetch(what));
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new WorldHttpError(response.status, `${what} failed with HTTP ${response.status}.`);
  }
  return response;
};

/** A download's bytes. The time its reader takes between pieces doesn't count. */
async function* downloadedBytes(response: Response, what: string): AsyncGenerator<Uint8Array> {
  const reader = response.body!.getReader();
  let ended = false;
  try {
    for (;;) {
      const next = await orStalled(
        () => reader.read().catch((error: unknown) => {
          throw new WorldCutError(`${what} was cut off: ${asError(error).message}`);
        }),
        WORLD_DOWNLOAD_STALL_MS,
        () => new WorldStalledError("Download", `${what} stopped partway.`),
      );
      if (next.done) {
        ended = true;
        return;
      }
      yield next.value;
    }
  } finally {
    // Not waited for: a stalled connection may not answer this either.
    if (!ended) void reader.cancel().catch(() => undefined);
  }
}

/** Opens a world download, retrying until the server answers with a body; the caller then streams it once. */
const openWorldDownload = async (
  access: WorldSyncAccess,
  route: string,
  what: string,
  range?: string,
): Promise<Response> => await withWorldRetry(() => requestWorldDownload(access, route, what, undefined, range));

/**
 * Decides, for the downloads of one pull, whether one that failed is asked for again: returns after a pause if so, and
 * throws the error if not. A cut one is, until its time is up; one that stopped moving, a few times; nothing else.
 */
const cutRetry = (onStall?: (where: WorldStalledError["where"]) => void) => {
  const deadline = performance.now() + WORLD_CUT_RETRY_MS;
  let stalls = 0;
  let cuts = 0;
  return async (error: unknown): Promise<void> => {
    if (error instanceof WorldStalledError) {
      onStall?.(error.where);
      if ((stalls += 1) >= WORLD_PULL_ATTEMPTS) throw error;
      return;
    }
    if (!(error instanceof WorldCutError) || performance.now() >= deadline) throw error;
    console.error(JSON.stringify({ event: "world_download_cut", try: (cuts += 1), message: error.message }));
    await delay(worldRetryDelayMs(cuts));
  };
};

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
  const value = await withWorldRetry(async () => {
    const response = await requestWorldDownload(access, `changes?since=${since}`, "World pull");
    const chunks: Uint8Array[] = [];
    for await (const chunk of downloadedBytes(response, "World pull")) chunks.push(chunk);
    let body: unknown = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // Answered below, like any other answer that isn't a list of changes.
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new WorldHttpError(response.status, `World pull failed with HTTP ${response.status}.`);
    }
    return body;
  });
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

type WorldFileOperation = Extract<WorldTreeOperation, { op: "file" }>;

/**
 * A file too large to hold goes straight into the tree, among operations already done, so a download cut short is
 * continued from the byte it reached instead of starting the pull over.
 */
const fetchBlobInto = async (
  tree: WorldTreeHelper,
  access: WorldSyncAccess,
  entry: WorldFileOperation,
): Promise<void> => {
  let size = 0;
  const retry = cutRetry();
  while (size < entry.size) {
    const from = size;
    const response = await openWorldDownload(
      access,
      `blob/${entry.sha256}`,
      "World blob fetch",
      from > 0 ? `bytes=${from}-` : undefined,
    );
    // A server that ignores the range sends the file from its start.
    let skip = response.status === 206 ? 0 : from;
    try {
      for await (const received of downloadedBytes(response, "World blob fetch")) {
        const chunk = received.subarray(Math.min(skip, received.byteLength));
        skip -= received.byteLength - chunk.byteLength;
        if (size + chunk.byteLength > entry.size) throw new Error(`World blob size mismatch for ${entry.path}.`);
        await sendDataToWorldTree(tree, chunk);
        size += chunk.byteLength;
      }
      if (size < entry.size) throw new WorldCutError(`World blob fetch ended early for ${entry.path}.`);
    } catch (error) {
      await retry(error);
    }
  }
};

/**
 * A pull asks for small files together: `blob/<first>?batch=<the rest>` answers their bytes joined in the order asked,
 * marked `x-stella-world-batch: 1`. A server without that header answered with the first file only.
 */
export const WORLD_DOWNLOAD_BATCH_MAX_COUNT = 64;
export const WORLD_DOWNLOAD_BATCH_MAX_BYTES = 8 * 1024 * 1024;
/** Batches held at once, on their way or waiting to be written: the most memory a pull's downloads take. */
export const WORLD_DOWNLOAD_BATCH_CONCURRENCY = 4;

const fetchBlobBatch = async (
  access: WorldSyncAccess,
  files: readonly WorldFileOperation[],
  signal: AbortSignal,
): Promise<{ joined: boolean; blobs: Map<string, Uint8Array | null> }> => {
  const [first, ...rest] = files.map((file) => file.sha256);
  const route = `blob/${first}${rest.length > 0 ? `?batch=${rest.join(",")}` : ""}`;
  // The body is read inside the retry: nothing has been written yet, so one cut short is simply asked for again.
  const { joined, answered, bytes, long } = await withWorldRetry(async () => {
    const response = await requestWorldDownload(access, route, "World blob fetch", signal);
    const joined = response.headers.get("x-stella-world-batch") === "1";
    const answered = joined ? files : files.slice(0, 1);
    const bytes = new Uint8Array(answered.reduce((sum, file) => sum + file.size, 0));
    let size = 0;
    for await (const chunk of downloadedBytes(response, "World blob fetch")) {
      if (size + chunk.byteLength <= bytes.byteLength) bytes.set(chunk, size);
      size += chunk.byteLength;
      if (size > bytes.byteLength) break;
    }
    if (size < bytes.byteLength) throw new Error("World blob fetch ended early.");
    return { joined, answered, bytes, long: size > bytes.byteLength };
  }, signal);
  if (long) throw new Error(`World blob size mismatch among ${answered.length} files from ${files[0]!.path}.`);
  const blobs = new Map<string, Uint8Array | null>();
  let at = 0;
  for (const file of answered) {
    const blob = bytes.subarray(at, at + file.size);
    at += file.size;
    // Only a completed frame whose hash is wrong is isolated. Undefined
    // still means an older server sent just the first file of the batch.
    blobs.set(file.sha256, createHash("sha256").update(blob).digest("hex") === file.sha256 ? blob : null);
  }
  return { joined, blobs };
};

/** Fetches a pull's small files in batches, a few ahead of the one being written. */
class BlobDownloads {
  private readonly batches: WorldFileOperation[][] = [];
  private readonly batchOf = new Map<WorldFileOperation, number>();
  private readonly fetched = new Map<number, Promise<Map<string, Uint8Array | null>>>();
  private current = 0;
  /** One until a server shows that it joins files, then several; none once it shows that it does not. */
  private ahead = 1;

  constructor(
    private readonly access: WorldSyncAccess,
    operations: readonly WorldTreeOperation[],
    private readonly signal: AbortSignal,
  ) {
    let batch: WorldFileOperation[] = [];
    let sizes = new Map<string, number>();
    let bytes = 0;
    for (const file of operations) {
      if (file.op !== "file" || file.size === 0 || file.size > WORLD_DOWNLOAD_BATCH_MAX_BYTES) continue;
      const known = sizes.get(file.sha256);
      if (known !== undefined && known !== file.size) throw new Error(`World blob size mismatch for ${file.path}.`);
      if (known === undefined) {
        if (
          batch.length === 0 ||
          batch.length >= WORLD_DOWNLOAD_BATCH_MAX_COUNT ||
          bytes + file.size > WORLD_DOWNLOAD_BATCH_MAX_BYTES
        ) {
          batch = [];
          sizes = new Map();
          bytes = 0;
          this.batches.push(batch);
        }
        batch.push(file);
        sizes.set(file.sha256, file.size);
        bytes += file.size;
      }
      this.batchOf.set(file, this.batches.length - 1);
    }
  }

  /** The file's checked contents, or undefined when it has to be fetched on its own. Ask in the operations' order. */
  async take(file: WorldFileOperation): Promise<Uint8Array | null | undefined> {
    const at = this.batchOf.get(file);
    if (at === undefined) return undefined;
    for (; this.current < at; this.current += 1) this.fetched.delete(this.current);
    this.fill();
    return (await this.fetched.get(at))?.get(file.sha256);
  }

  private fill(): void {
    const end = Math.min(this.batches.length, this.current + this.ahead);
    for (let at = this.current; at < end; at += 1) {
      if (this.fetched.has(at)) continue;
      const fetching = this.fetch(this.batches[at]!);
      fetching.catch(() => undefined);
      this.fetched.set(at, fetching);
    }
  }

  private async fetch(files: readonly WorldFileOperation[]): Promise<Map<string, Uint8Array | null>> {
    const { joined, blobs } = await fetchBlobBatch(this.access, files, this.signal);
    if (files.length > 1) {
      this.ahead = joined ? WORLD_DOWNLOAD_BATCH_CONCURRENCY : 0;
      this.fill();
    }
    return blobs;
  }
}

const keptEntry = (entry: WorldIndexEntry): WorldIndexEntry =>
  entry.kind === "file" ? { ...entry, ino: -1, ctimeMs: -1 } : entry;

const parseApplyResult = (value: unknown): WorldApplyResult => {
  const row = value as { applied?: unknown; kept?: unknown; identities?: unknown; unavailable?: unknown } | null;
  if (!row || !Array.isArray(row.kept) || !row.identities || typeof row.identities !== "object") {
    throw new Error("World apply result is invalid.");
  }
  const identities: WorldApplyResult["identities"] = {};
  for (const [entryPath, raw] of Object.entries(row.identities as Record<string, unknown>)) {
    const identity = localIdentity((raw ?? {}) as Record<string, unknown>);
    if (identity.ino !== undefined && identity.ctimeMs !== undefined) {
      identities[validateRelativePath(entryPath)] = { ino: identity.ino, ctimeMs: identity.ctimeMs };
    }
  }
  return {
    applied: Number(row.applied) || 0,
    unavailable: Array.isArray(row.unavailable) ? row.unavailable.map(validateRelativePath) : [],
    kept: row.kept.filter((entry): entry is string => typeof entry === "string").map(validateRelativePath),
    identities,
  };
};

const applyChanges = async (
  root: string,
  access: WorldSyncAccess,
  received: WorldChanges,
  base: WorldIndex,
  unavailable: Set<string>,
): Promise<string[]> => {
  const operations: WorldTreeOperation[] = [];
  const next: WorldIndex = { ...base };
  for (const deleted of received.deleted
    .filter((entry) => isSyncedPath(entry))
    .sort((left, right) => right.length - left.length)) {
    const expect = base[deleted];
    if (!expect) continue;
    delete next[deleted];
    operations.push({ op: "delete", path: deleted, expect });
  }
  const entries = received.entries.filter(
    ({ path: entryPath, ...entry }) =>
      isSyncedPath(entryPath) && !sameContent(base[entryPath], entry),
  );
  const directories = entries
    .filter((entry) => entry.kind === "dir")
    .sort((left, right) => left.path.length - right.path.length);
  for (const entry of directories) {
    operations.push({ op: "dir", path: entry.path, mode: entry.mode & 0o7777, expect: base[entry.path] ?? null });
  }
  for (const entry of entries) {
    if (entry.kind === "dir") continue;
    const expect = base[entry.path] ?? null;
    if (entry.kind === "file" && entry.sha256) {
      operations.push({
        op: "file",
        path: entry.path,
        mode: entry.mode & 0o7777,
        mtime: entry.mtime,
        size: entry.size,
        sha256: entry.sha256,
        expect,
      });
    } else if (entry.kind === "symlink" && entry.target !== undefined) {
      operations.push({
        op: "symlink",
        path: entry.path,
        target: entry.target,
        mtime: entry.mtime,
        expect,
      });
    } else {
      throw new Error(`World change is incomplete: ${entry.path}`);
    }
  }
  for (const entry of [...directories].reverse()) {
    operations.push({ op: "times", path: entry.path, mtime: entry.mtime });
  }
  let result: WorldApplyResult = { applied: 0, kept: [], identities: {}, unavailable: [] };
  const failed = new Set<string>();
  if (operations.length > 0) {
    // Always close speculative downloads, including when a sibling stream fails.
    const run = async (signal: AbortSignal) => {
      const downloads = new BlobDownloads(access, operations, signal);
      return await withWorldTree(root, async (tree) => {
        await sendToWorldTree(tree, "Q", Buffer.from(JSON.stringify({ op: "apply" })));
        for (const operation of operations) {
          const blob = operation.op === "file" ? await downloads.take(operation) : undefined;
          if (blob === null) {
            failed.add(operation.path);
            continue;
          }
          await sendDataToWorldTree(tree, `${JSON.stringify(operation)}\n`);
          if (operation.op !== "file" || operation.size === 0) continue;
          if (blob) await sendDataToWorldTree(tree, blob);
          else await fetchBlobInto(tree, access, operation);
        }
        await sendToWorldTree(tree, "Z");
        return parseApplyResult(await worldTreeResult(tree));
      });
    };
    result = await Effect.runPromise(Effect.scoped(Effect.flatMap(Effect.abortSignal, (signal) =>
      Effect.tryPromise({ try: () => run(signal), catch: asError }),
    )));
  }
  for (const entryPath of result.unavailable) failed.add(entryPath);
  for (const deleted of received.deleted) unavailable.delete(deleted);
  for (const entry of received.entries) unavailable.delete(entry.path);
  for (const entryPath of failed) unavailable.add(entryPath);
  const kept = new Set(result.kept);
  for (const { path: entryPath, ...entry } of entries) {
    // Preserve the old baseline (or absence), never advertise bad bytes or
    // infer a deletion from a remote file that could not be restored.
    if (failed.has(entryPath)) continue;
    const identity = result.identities[entryPath];
    next[entryPath] = kept.has(entryPath) ? keptEntry(entry) : { ...entry, ...(identity ?? {}) };
  }
  for (const key of Object.keys(base)) delete base[key];
  Object.assign(base, next);
  return result.kept;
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

/** A header carries the sum of its bytes, counted with the sum's own field as spaces. */
const tarHeaderIntact = (header: Buffer): boolean => {
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index]!;
  return Number.parseInt(header.subarray(148, 156).toString("latin1").replace(/\0.*$/su, "").trim(), 8) === sum;
};

/**
 * Follows the archive's framing to see its end (a zero block where a header is due). tar accepts a stream cut off
 * between two files as whole, so the archive's own end is the proof that every file arrived.
 */
class TarEndWatch {
  private readonly header = Buffer.alloc(512);
  private headerBytes = 0;
  private skip = 0;
  private pax?: { bytes: Buffer; at: number };
  readonly hashes = new Map<string, string>();
  ended = false;

  feed(chunk: Uint8Array): void {
    let at = 0;
    while (at < chunk.byteLength && !this.ended) {
      if (this.skip > 0) {
        const skipped = Math.min(this.skip, chunk.byteLength - at);
        if (this.pax) {
          const { bytes, at: offset } = this.pax;
          const take = Math.min(skipped, bytes.length - offset);
          bytes.set(chunk.subarray(at, at + take), offset);
          this.pax.at += take;
          if (this.pax.at === bytes.length) {
            const records = paxRecords(bytes);
            const hash = paxFileHash(records);
            if (hash && records.path) this.hashes.set(validateRelativePath(records.path), hash);
            this.pax = undefined;
          }
        }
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
      // Damaged, not cut: asking again would bring the same.
      if (!tarHeaderIntact(this.header)) throw new Error("World export has an invalid tar header.");
      const size = tarEntrySize(this.header);
      this.skip = Math.ceil(size / 512) * 512;
      // A documented PAX comment needs at least 88 bytes. Only capture
      // bounded metadata, not file bodies or the usual tiny mtime records.
      if (this.header[156] === 120 && size >= 88 && size <= 8192) this.pax = { bytes: Buffer.alloc(size), at: 0 };
    }
  }
}

/** Sends an export into the tree and returns only once all of it arrived. */
const sendWorldExport = async (tree: WorldTreeHelper, response: Response): Promise<TarEndWatch> => {
  const end = new TarEndWatch();
  for await (const chunk of downloadedBytes(response, "World export")) {
    end.feed(chunk);
    await sendDataToWorldTree(tree, chunk);
  }
  if (!end.ended) throw new WorldCutError("The world export ended before the whole workspace arrived.");
  return end;
};

const restoreWorldExport = async (
  root: string,
  access: WorldSyncAccess,
): Promise<WorldMarker> => {
  const response = await openWorldDownload(access, "export", "World export");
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
  const end = await withWorldTree(root, async (tree) => {
    await sendToWorldTree(tree, "Q", Buffer.from(JSON.stringify({ op: "extract" })));
    const sent = await sendWorldExport(tree, response);
    await sendToWorldTree(tree, "Z");
    await worldTreeResult(tree);
    return sent;
  });
  const base = (await listWorldProjection(root, await restoredNodeModules(root))).index;
  const unavailable = [...end.hashes].filter(([key, hash]) => base[key] && base[key]?.sha256 !== hash).map(([key]) => key);
  if (unavailable.length) {
    // The native extractor is fast even for 130k entries. Before publishing
    // the base, remove only mismatches still matching what we just observed.
    await applyChanges(root, access, { entries: [], deleted: unavailable, revision, resync: false }, base, new Set());
  }
  const marker = { manifestId, revision, unavailable, ...(view !== undefined ? { view } : {}) };
  await writeIndex(root, base);
  await writeWorldMarker(root, marker);
  return marker;
};

const resyncWorldExport = async (
  root: string,
  access: WorldSyncAccess,
  base: WorldIndex,
): Promise<WorldMarker> => {
  const response = await openWorldDownload(access, "export", "World export");
  const manifestId = response.headers.get("x-stella-world-manifest") ?? "";
  const revision = parseRevision(
    Number(response.headers.get("x-stella-world-revision")),
  );
  if (!manifestId) throw new Error("World export manifest is invalid.");
  const view = worldCapabilityView(access.capability);
  const merged = (await withWorldTree(root, async (tree) => {
    await sendToWorldTree(tree, "Q", Buffer.from(JSON.stringify({ op: "merge", base })));
    // Nothing in the workspace changes before the whole export is in: a cut one leaves only staged copies.
    await sendWorldExport(tree, response);
    await sendToWorldTree(tree, "Z");
    return await worldTreeResult(tree);
  })) as { index?: unknown; kept?: unknown; unavailable?: unknown } | null;
  if (!merged || !Array.isArray(merged.kept)) throw new Error("World merge result is invalid.");
  const index = parseIndexEntries(merged.index);
  const kept = merged.kept.filter((entry): entry is string => typeof entry === "string");
  for (const entryPath of kept) {
    const entry = index[entryPath];
    if (entry) index[entryPath] = keptEntry(entry);
  }
  if (kept.length > 0) {
    console.error(JSON.stringify({ event: "world_resync_kept_local", count: kept.length, paths: kept.slice(0, 20) }));
  }
  const state = statePaths(root);
  await Promise.all([state.pendingPush, state.deferredIndex].map((file) => rm(file, { force: true })));
  await writeIndex(root, index);
  const unavailable = Array.isArray(merged.unavailable) ? merged.unavailable.map(validateRelativePath) : [];
  const marker = { manifestId, revision, unavailable, ...(view !== undefined ? { view } : {}) };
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

/**
 * Past this many files to fetch, a pull takes one streamed export of the world and merges it instead of one request
 * per file: another sandbox saving thousands of files would otherwise cost every sandbox thousands of requests to
 * the shared WorldStore.
 */
export const WORLD_PULL_EXPORT_THRESHOLD = 2_000;

const filesToFetch = (changes: WorldChanges, base: WorldIndex): number =>
  changes.entries.filter(
    ({ path: entryPath, ...entry }) =>
      entry.kind === "file" && isSyncedPath(entryPath) && !sameContent(base[entryPath], entry),
  ).length;

type WorldPullArgs = {
  root: string;
  access: WorldSyncAccess;
  /** Called each time a pull stopped moving and was started over. */
  onStall?: (where: WorldStalledError["where"]) => void;
};

/**
 * A pull that stops moving, or whose download is cut short, is started over: until its marker is written, a new one does
 * the same work again.
 */
export const pullWorldProjection = async (args: WorldPullArgs): Promise<WorldMarker> => {
  const retry = cutRetry(args.onStall);
  for (;;) {
    try {
      return await pullOnce(args);
    } catch (error) {
      await retry(error);
    }
  }
};

const pullOnce = async (args: WorldPullArgs): Promise<WorldMarker> =>
  await timed("pull", () => withWorldSyncLock(args.root, async () => {
    const held = await heldWorldMarker(args.root);
    const view = worldCapabilityView(args.access.capability);
    if (!held || (view !== undefined && held.view !== view)) {
      return await restoreWorldExport(args.root, args.access);
    }
    let marker = await resolvePendingPush(args.root, args.access, held);
    const base = await establishedBase(args.root);
    const unavailable = new Set(marker.unavailable);
    for (let superseded = 0; ; ) {
      const changes = await getChanges(args.access, marker.revision);
      if (changes.resync || filesToFetch(changes, base) > WORLD_PULL_EXPORT_THRESHOLD) {
        return await resyncWorldExport(args.root, args.access, base);
      }
      if (changes.revision <= marker.revision) return marker;
      let kept: string[];
      try {
        kept = await applyChanges(args.root, args.access, changes, base, unavailable);
      } catch (error) {
        // A listed file was saved again by another sandbox before its contents were fetched, and the old contents
        // are gone: nothing was applied, so ask again for the changes, which now name the newer version.
        if (!(error instanceof WorldHttpError && error.status === 404) || superseded >= 3) throw error;
        superseded += 1;
        continue;
      }
      if (kept.length > 0) {
        console.error(JSON.stringify({ event: "world_pull_kept_local", count: kept.length, paths: kept.slice(0, 20) }));
      }
      marker = { ...marker, revision: changes.revision, unavailable: [...unavailable] };
      await writeIndex(args.root, base);
      await writeWorldMarker(args.root, marker);
    }
  }));

const postChanges = async (
  access: WorldSyncAccess,
  changes: Readonly<{ entries: WorldListingEntry[]; deleted: string[]; pushId: string; backgroundBase?: WorldListingEntry[] }>,
): Promise<{
  missingBlobs: string[];
  revision: number;
  previousRevision: number;
  directUploads: boolean;
}> => {
  const requestHeaders = headers(access);
  requestHeaders.set("content-type", "application/json");
  const response = await worldFetch(access, routeUrl(access, "push"), {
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
  accepted = new Set<string>(),
): Promise<void> => {
  const value = (await response.json().catch(() => null)) as {
    outcomes?: unknown;
  } | null;
  const outcomes = value?.outcomes;
  if (!response.ok || !Array.isArray(outcomes)) {
    throw legacyUploadError(response.status);
  }
  for (const raw of outcomes) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("World blob upload returned malformed outcomes.");
    }
    const sha256 = "sha256" in raw ? raw.sha256 : undefined;
    const acceptedValue = "accepted" in raw ? raw.accepted : undefined;
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) {
      throw new Error("World blob upload returned malformed outcomes.");
    }
    if (acceptedValue === true) accepted.add(sha256);
  }
  if (expected.some((blob) => !accepted.has(blob.sha256))) {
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
    const response = await worldFetch(access, routeUrl(access, "push"), init);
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
  accepted: Set<string>,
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
  const response = await worldFetch(access, routeUrl(access, "push"), init);
  await parseBlobOutcomes(response, blobs, accepted);
};

/** An upload while the agent keeps working: `listed` is what each file was when the save listed it. */
type WorldUpload = WorldPushArgs & { renew: () => Promise<WorldSyncAccess>; listed: WorldIndex };

const uploadWithRetry = async (
  save: WorldUpload,
  batch: WorldBlobUploadBatch,
  changed: Set<string>,
): Promise<void> => {
  let blobs = batch.kind === "batch" ? batch.blobs : [batch.blob];
  for (let attempt = 0; ; ) {
    const accepted = new Set<string>();
    try {
      await uploadBlobBatch(
        save.root,
        await save.renew(),
        batch.kind === "batch"
          ? { kind: "batch", blobs, bytes: blobs.reduce((sum, blob) => sum + blob.size, 0) }
          : batch,
        accepted,
      );
      return;
    } catch (error) {
      blobs = blobs.filter((blob) => !accepted.has(blob.sha256));
      // Files that changed since they were listed can't be sent as listed. The others go on without them.
      const gone = await changedPaths(save.root, blobs.map((blob) => blob.path), save.listed);
      for (const blob of blobs) if (gone.has(blob.path)) changed.add(blob.sha256);
      blobs = blobs.filter((blob) => !gone.has(blob.path));
      if (blobs.length === 0) return;
      if (gone.size > 0) continue;
      const status = error instanceof WorldHttpError ? error.status : 0;
      if ((status >= 400 && status < 500 && ![408, 429].includes(status)) || attempt + 1 >= WORLD_RETRY_ATTEMPTS) throw error;
      await delay(worldRetryDelayMs(attempt));
      attempt += 1;
    }
  }
};

const uploadBatches = async (
  save: WorldUpload,
  batches: readonly WorldBlobUploadBatch[],
  changed: Set<string>,
): Promise<void> => {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const batch = batches[index];
      if (!batch) return;
      await uploadWithRetry(save, batch, changed);
      save.onProgress?.();
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(WORLD_BLOB_UPLOAD_CONCURRENCY, batches.length) },
      () => worker(),
    ),
  );
};

export const WORLD_DIRECT_UPLOAD_MIN_BYTES = 4 * 1024 * 1024;
export const WORLD_DIRECT_PART_BYTES = 16 * 1024 * 1024;
export const WORLD_DIRECT_PART_CONCURRENCY = 12;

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

const directUploadUnsupported = new Set<string>();

const uploadRouteUrl = (access: WorldSyncAccess, sha256: string, query: string): string =>
  routeUrl(access, `upload/${sha256}?${query}`);

const uploadBlobDirect = async (
  save: WorldUpload,
  blob: WorldBlobUpload,
  partSlot: ReturnType<typeof createLimiter>,
): Promise<"stored" | "unsupported"> => {
  const { root } = save;
  const unchanged = async (): Promise<void> => {
    if (await changedSinceListed(root, blob.path, save.listed[blob.path])) {
      throw new WorldFileChangedError(`${blob.path} changed while it was being saved; the next save sends it.`);
    }
  };
  const partCount = Math.ceil(blob.size / WORLD_DIRECT_PART_BYTES);
  for (let round = 0; ; round += 1) {
    try {
      const started = await withWorldRetry(async () => {
        const access = await save.renew();
        const response = await worldFetch(
          access,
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
              await unchanged();
              const access = await save.renew();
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
              const response = await worldFetch(access, uploadRouteUrl(access, blob.sha256, `step=part&n=${partNumber}`), init);
              await worldJson(response, `World blob part ${partNumber}`);
              save.onProgress?.();
            }),
          ),
        ),
      );
      await unchanged();
      await withWorldRetry(async () => {
        const access = await save.renew();
        const response = await worldFetch(access, uploadRouteUrl(access, blob.sha256, "step=complete"), {
          method: "POST",
          headers: headers(access),
        });
        await worldJson(response, "World blob completion");
      });
      return "stored";
    } catch (error) {
      if (!(error instanceof WorldHttpError && error.status === 409) || round >= 2) throw error;
    }
  }
};

/** Sends files, and answers those that changed first and so were not sent. */
const uploadMissingBlobs = async (
  save: WorldUpload,
  uploads: readonly WorldBlobUpload[],
  directUploads: boolean,
): Promise<ReadonlySet<string>> => {
  const { origin } = save.access;
  const direct =
    !directUploads || directUploadUnsupported.has(origin)
      ? []
      : uploads.filter((blob) => blob.size > WORLD_DIRECT_UPLOAD_MIN_BYTES);
  const batched = uploads.filter((blob) => !direct.includes(blob));
  const partSlot = createLimiter(WORLD_DIRECT_PART_CONCURRENCY);
  const blobSlot = createLimiter(WORLD_DIRECT_PART_CONCURRENCY);
  const fallback: WorldBlobUpload[] = [];
  const changed = new Set<string>();
  await Promise.all([
    Promise.all(
      direct.map((blob) =>
        blobSlot(async () => {
          if (directUploadUnsupported.has(origin)) {
            fallback.push(blob);
            return;
          }
          try {
            if ((await uploadBlobDirect(save, blob, partSlot)) === "unsupported") {
              directUploadUnsupported.add(origin);
              fallback.push(blob);
            }
          } catch (error) {
            if (!(error instanceof WorldFileChangedError)) throw error;
            changed.add(blob.sha256);
          }
        }),
      ),
    ),
    uploadBatches(save, batchWorldBlobUploads(batched), changed),
  ]);
  if (fallback.length > 0) await uploadBatches(save, batchWorldBlobUploads(fallback), changed);
  return changed;
};

type PendingPush = { pushId: string; view: string | null; createdAt: number; index: WorldIndex };

const PENDING_PUSH_MAX_AGE_MS = 12 * 3_600_000;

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
      const response = await worldFetch(access, routeUrl(access, "push"), {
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

/** A file that changed or went away after it was listed: the version listed can't be sent any more. */
class WorldFileChangedError extends Error {}

const keptChanging = (paths: readonly string[]): string =>
  `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""} kept changing while the workspace was being saved, so the latest version is not saved. Everything else is.`;

export type WorldPushResult = WorldMarker & {
  notSaved?: readonly string[];
  /** Files that changed while they were being saved. The world still has their version before; the next save sends them. */
  changing?: readonly string[];
};

export type WorldPushArgs = Readonly<{
  root: string;
  access: WorldSyncAccess;
  /** Keeps a long save's capability valid. */
  renew?: () => Promise<WorldSyncAccess>;
  backgroundSave?: boolean;
  /** Called whenever part of the save has reached the world. */
  onProgress?: () => void;
}>;

/** Paths committed at a time, so no commit keeps the agent's next tool call waiting for more than a moment. */
const WORLD_COMMIT_MAX_PATHS = 5_000;
const WORLD_COMPLETE_SAVE_ROUNDS = 3;

type WorldSave = {
  readonly base: WorldIndex;
  readonly listed: WorldIndex;
  readonly changed: ReadonlySet<string>;
  /** The index as this save last saw or wrote it, and which write that was. */
  current: WorldIndex;
  version: string;
};

/** Changes with every write of the index, which every pull that applied something and every commit does. */
const indexVersion = async (root: string): Promise<string> => {
  const found = await stat(statePaths(root).index).catch(() => null);
  return found ? `${found.ino}:${found.ctimeMs}:${found.size}` : "";
};

const completeIndex = async (root: string): Promise<WorldIndex> => {
  const stored = await readIndex(statePaths(root).index);
  if (!stored?.complete) {
    throw new Error(
      "This workspace has not synced with the world yet, so nothing was sent to it.",
    );
  }
  return stored.entries;
};

/** Call under the sync lock. */
const savableMarker = async (root: string, access: WorldSyncAccess): Promise<WorldMarker> => {
  const view = worldCapabilityView(access.capability);
  const held = await heldWorldMarker(root);
  if (!held) {
    throw new Error(
      "This workspace's last restore did not finish, so nothing was saved from it.",
    );
  }
  if (view !== undefined && held.view !== view) {
    throw new Error(
      "This workspace holds another task's files, so nothing was saved from it.",
    );
  }
  return await resolvePendingPush(root, access, held);
};

/** Whether what is on disk is no longer what was listed. */
const changedSinceListed = async (root: string, entryPath: string, listed: WorldIndexEntry | undefined): Promise<boolean> => {
  const found = await lstat(path.resolve(root, entryPath)).catch((error: unknown) => {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  });
  if (!found || !listed) return Boolean(found) !== Boolean(listed);
  if (listed.kind === "dir") return !found.isDirectory();
  if (listed.kind === "symlink" ? !found.isSymbolicLink() : !found.isFile()) return true;
  return listed.ino !== undefined
    ? found.ino !== listed.ino || found.ctimeMs !== listed.ctimeMs
    : found.size !== listed.size || Math.trunc(found.mtimeMs) !== listed.mtime;
};

const changedPaths = async (root: string, paths: readonly string[], listed: WorldIndex): Promise<Set<string>> => {
  const changed = new Set<string>();
  for (let at = 0; at < paths.length; at += 256) {
    await Promise.all(paths.slice(at, at + 256).map(async (entryPath) => {
      if (await changedSinceListed(root, entryPath, listed[entryPath])) changed.add(entryPath);
    }));
  }
  return changed;
};

type WorldCommitPart = { entries: WorldListingEntry[]; deleted: string[] };

/**
 * What to commit together. Parents come before their children, and a deletion only after everything saved, so a save
 * cut short never lost anything, except for what has to make way for a file of the same name.
 */
const commitParts = (entries: readonly WorldListingEntry[], deleted: readonly string[]): WorldCommitPart[] => {
  if (entries.length + deleted.length <= WORLD_COMMIT_MAX_PATHS) return [{ entries: [...entries], deleted: [...deleted] }];
  const replacing = new Set(entries.filter((entry) => entry.kind !== "dir").map((entry) => entry.path));
  const makesWay = (entryPath: string): string | undefined => {
    for (let at = entryPath.lastIndexOf("/"); at > 0; at = entryPath.lastIndexOf("/", at - 1)) {
      const parent = entryPath.slice(0, at);
      if (replacing.has(parent)) return parent;
    }
    return undefined;
  };
  const before = new Map<string, string[]>();
  const last: string[] = [];
  for (const entryPath of [...deleted].sort((left, right) => right.length - left.length)) {
    const replaced = makesWay(entryPath);
    if (replaced) before.set(replaced, [...(before.get(replaced) ?? []), entryPath]);
    else last.push(entryPath);
  }
  const parts: WorldCommitPart[] = [{ entries: [], deleted: [] }];
  const room = (paths: number): WorldCommitPart => {
    const part = parts.at(-1)!;
    const held = part.entries.length + part.deleted.length;
    if (held === 0 || held + paths <= WORLD_COMMIT_MAX_PATHS) return part;
    parts.push({ entries: [], deleted: [] });
    return parts.at(-1)!;
  };
  for (const entry of entries) {
    const makingWay = before.get(entry.path) ?? [];
    const part = room(1 + makingWay.length);
    part.entries.push(entry);
    part.deleted.push(...makingWay);
  }
  for (const entryPath of last) room(1).deleted.push(entryPath);
  return parts;
};

/**
 * Commits one part, or answers which files the world still needs for it. This is all a save does under the sync lock.
 * Paths a pull or another save changed since they were listed are left out and answered as overtaken.
 */
const commitPart = async (
  args: WorldPushArgs,
  access: WorldSyncAccess,
  save: WorldSave,
  part: WorldCommitPart,
): Promise<{ marker: WorldMarker; missing: string[]; directUploads: boolean; overtaken: ReadonlySet<string> }> =>
  await withWorldSyncLock(args.root, async () => {
    const marker = await savableMarker(args.root, access);
    let overtaken = new Set<string>();
    if ((await indexVersion(args.root)) !== save.version) {
      const current = await completeIndex(args.root);
      const paths = [...part.entries.map((entry) => entry.path), ...part.deleted];
      const same = (entryPath: string): boolean => {
        const now = current[entryPath];
        const then = save.base[entryPath];
        return now && then ? sameContent(then, now) : now === then;
      };
      // Listed while a pull was writing it, a file can also look changed or deleted when only the pull touched it.
      overtaken = await changedPaths(args.root, paths, save.listed);
      for (const entryPath of paths) if (!same(entryPath)) overtaken.add(entryPath);
      save.current = current;
    }
    const entries = part.entries.filter((entry) => !overtaken.has(entry.path));
    const deleted = part.deleted.filter((entryPath) => !overtaken.has(entryPath));
    const index: WorldIndex = { ...save.current };
    for (const [entryPath, listed] of Object.entries(save.listed)) {
      const now = index[entryPath];
      if (!save.changed.has(entryPath) && now && sameContent(now, listed)) index[entryPath] = listed;
    }
    for (const entry of entries) index[entry.path] = save.listed[entry.path]!;
    for (const entryPath of deleted) delete index[entryPath];
    const settle = async (next: WorldMarker) => {
      await writeIndex(args.root, index);
      save.current = index;
      save.version = await indexVersion(args.root);
      return { marker: next, missing: [], directUploads: false, overtaken };
    };
    if (entries.length === 0 && deleted.length === 0) return await settle(marker);
    const pushId = randomUUID();
    const pending = statePaths(args.root).pendingPush;
    await writeJsonAtomic(pending, {
      pushId,
      view: marker.view ?? null,
      createdAt: Date.now(),
      index,
    } satisfies PendingPush);
    // The world revision is shared by all tasks. Only compare paths this detached writer changed.
    const backgroundBase = args.backgroundSave
      ? [...entries.map((entry) => entry.path), ...deleted].flatMap((entryPath) => {
          const before = save.base[entryPath];
          if (!before) return [];
          const { ino: _ino, ctimeMs: _ctime, ...entry } = before;
          return [{ path: entryPath, ...entry }];
        })
      : undefined;
    const pushed = await withWorldRetry(() => postChanges(access, { entries, deleted, pushId, backgroundBase }));
    if (pushed.missingBlobs.length > 0) {
      await rm(pending, { force: true });
      return { marker, missing: pushed.missingBlobs, directUploads: pushed.directUploads, overtaken };
    }
    const touched = new Set([...entries.map((entry) => entry.path), ...deleted]);
    const next = {
      ...marker,
      revision: pushed.previousRevision === marker.revision ? pushed.revision : marker.revision,
      unavailable: marker.unavailable?.filter((file) => !touched.has(file)),
    };
    const settled = await settle(next);
    await writeWorldMarker(args.root, next);
    await rm(pending, { force: true });
    args.onProgress?.();
    return settled;
  });

const saveWorldOnce = async (args: WorldPushArgs): Promise<WorldPushResult> => {
  const renew = args.renew ?? (async () => args.access);
  const start = await withWorldSyncLock(args.root, async () => {
    const marker = await savableMarker(args.root, await renew());
    return { marker, base: await completeIndex(args.root), version: await indexVersion(args.root) };
  });
  const projection = await listWorldProjection(args.root, start.base);
  const entries = projection.entries.filter(
    ({ path: entryPath, ...entry }) => !sameContent(start.base[entryPath], entry),
  );
  const deleted = Object.keys(start.base).filter(
    (entryPath) => !projection.index[entryPath] && isSyncedPath(entryPath),
  );
  const save: WorldSave = {
    base: start.base,
    listed: projection.index,
    changed: new Set([...entries.map((entry) => entry.path), ...deleted]),
    current: start.base,
    version: start.version,
  };
  const changing = new Set<string>();
  let marker = start.marker;
  for (const part of commitParts(entries, deleted)) {
    const sent = new Set<string>();
    for (;;) {
      const committed = await commitPart(args, await renew(), save, part);
      marker = committed.marker;
      for (const entryPath of committed.overtaken) changing.add(entryPath);
      if (committed.missing.length === 0) break;
      if (committed.missing.every((sha256) => sent.has(sha256))) {
        throw new Error("The world keeps asking for files it was already sent.");
      }
      const bySha = new Map(part.entries.flatMap((entry) =>
        entry.kind === "file" && entry.sha256
          ? [[entry.sha256, { sha256: entry.sha256, path: entry.path, size: entry.size }] as const]
          : [],
      ));
      const uploads = committed.missing.map((sha256) => {
        const upload = bySha.get(sha256);
        if (!upload) throw new Error(`World requested an unknown blob ${sha256}.`);
        sent.add(sha256);
        return upload;
      });
      const changed = await uploadMissingBlobs({ ...args, renew, listed: projection.index }, uploads, committed.directUploads);
      if (changed.size === 0) continue;
      part.entries = part.entries.filter((entry) => {
        if (entry.kind !== "file" || !changed.has(entry.sha256!)) return true;
        changing.add(entry.path);
        return false;
      });
    }
  }
  return {
    ...marker,
    ...(projection.oversized.length > 0 ? { notSaved: projection.oversized } : {}),
    ...(changing.size > 0 ? { changing: [...changing] } : {}),
  };
};

/**
 * Saves the workspace while its agent, and any pull, goes on working in it: files are listed and sent without the
 * sync lock, which is only held to commit them. The save lock keeps two saves from sending the same files.
 */
export const pushWorldProjection = async (args: WorldPushArgs): Promise<WorldPushResult> =>
  await timed("push", () => withFileLock(statePaths(args.root).saveLock, () => saveWorldOnce(args)));

/** A save that has to hold everything, for when the agent is done: fails unless every file's latest version is saved. */
export const saveWholeWorldProjection = async (args: WorldPushArgs): Promise<WorldPushResult> => {
  for (let round = 1; ; round += 1) {
    const saved = await pushWorldProjection(args);
    if (!saved.changing?.length) return saved;
    if (round >= WORLD_COMPLETE_SAVE_ROUNDS) throw new Error(keptChanging(saved.changing));
  }
};
export const notSavedNotice = (paths: readonly string[]): string => {
  const named = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
  return `NOT SAVED: ${named} ${paths.length === 1 ? "is" : "are"} over the 20 GiB per-file limit, so ${paths.length === 1 ? "it exists" : "they exist"} only in this sandbox (everything else was saved). Split or compress ${paths.length === 1 ? "it" : "them"} to keep ${paths.length === 1 ? "it" : "them"}.`;
};
