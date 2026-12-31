import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream, openAsBlob, promises as fs, watch, type FSWatcher, type Stats } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { BackendClient, BackendRequestError } from "@stella/contracts/backend/client";
import { PLAN_CATALOG } from "@stella/contracts/billing-plans";
import {
  DRIVE_DIRECT_PUT_MAX_BYTES,
  DRIVE_DIRECT_PUT_PATH,
  DRIVE_FOLDER_TRASH_MAX_BYTES,
  DRIVE_FOLDER_TRASH_MAX_FILES,
  DRIVE_MOVE_MAX_FILES,
  type DriveFile,
  type DriveFinalizeResult,
} from "@stella/contracts/backend/drive";
import { safeDriveRelativePath } from "@stella/contracts/cloud-world-paths";
import { DOCK_LINKS_ROOT, DRIVE_TRANSFERS_ROOT, isSyncedDrivePath } from "@stella/contracts/drive-hidden-paths";
import type { DriveKeepSnapshot, DriveKeepState, DriveNotices } from "@stella/contracts/drive-keep";
import { fetchWithInactivity, putSignedUpload, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { SqliteConnection, type SqliteDriverDatabase } from "@stella/node-shared/storage/shared.js";
import { forgetAccountChange, inPeriod, readAccountChange, readSignedOutPeriod } from "@stella/node-shared/storage/account-change.js";
import { contentTypeFor } from "../device-files/linked-file-publisher.js";
import { isDriveFileTooLargeError } from "@stella/contracts/drive-local-only";
import { createTooLarge } from "./drive-too-large.js";
import { forkDelayedCall } from "../runner/cloud-effect-runtime.js";
import { registerSleepHold, takeSleepCarry } from "../shared/sleep-holds.js";

export const STELLA_DRIVE_ENV = "STELLA_DRIVE";

export const driveFolderPath = (stellaDataDir: string): string => path.join(stellaDataDir, "drive");

export type DriveSyncAuth = { baseUrl: string; authToken: string; owner: string };

export type DriveSync = DriveOnDemand & {
  folder: string;
  nudge: () => void;
  /** False from the moment another account works here until its own folder stands in place. */
  isOpen: () => boolean;
  /** Another account's folder still stands in place and may not be touched (Windows doesn't move one in use). */
  isBlocked: () => boolean;
  /** What the person signed in should know about their Drive here. `close`: this one was read. */
  notices: (close?: number) => DriveNotices;
  /** Another account just signed in: the folder goes to its place now, and this sync ends. Resolves once it has. */
  leave: (busy: boolean) => Promise<boolean>;
  idle: () => Promise<void>;
  stop: () => Promise<void>;
};

/** version: names the stored bytes (a move in the Drive keeps it); absent from older servers' listings. */
type RemoteEntry = { updatedAt: number; size: number; downloadUrl?: string; version?: string };
/** placeholder: a file with no permissions at all, which is how a file kept only online stands in the folder. */
type LocalEntry = { size: number; mtimeMs: number; ino: string; atimeMs?: number; ctimeMs?: number; placeholder?: boolean };
type BaseEntry = { remoteUpdatedAt: number; size: number; sha256: string; localMtimeMs: number; localIno: string };
/**
 * What this computer keeps of a synced file. online: only a placeholder is here and the bytes stay in the Drive until
 * something needs them. usedAtMs: the last time it was needed here: opened by Stella or by any app (the file's access
 * time), downloaded on demand, written. origin: "here" when this computer wrote it, "there" when it came from the Drive,
 * "" when not known. pinned: kept here whatever its use. restore: given back to the cloud by an earlier version that
 * counted only Stella's own use (see openState); its bytes come down again while the disk has room.
 */
type BaseKeep = { online: boolean; usedAtMs: number; origin: "here" | "there" | ""; pinned: boolean; restore: boolean };
/**
 * The Drive's version of the synced revision, when a listing said it: only trusted while versionAt is that revision
 * (remoteUpdatedAt), since a base rewritten for a new revision (here, or by an older Stella) leaves it behind.
 */
type BaseVersion = { version: string | null; versionAt: number };
type BaseRow = BaseEntry & BaseKeep & BaseVersion;

export type { DriveKeepSnapshot, DriveKeepState };

/** The answer for one path asked for with ensureLocal. */
export type DriveLocalResult =
  | { path: string; state: "local" | "downloaded" | "not-in-drive" }
  | { path: string; state: "failed"; offline: boolean; error: string };

export type DriveOnDemand = {
  /** Downloads the given Drive paths that are kept online only, so they can be read here. Relative to the Drive. */
  ensureLocal: (paths: string[], options?: { signal?: AbortSignal }) => Promise<DriveLocalResult[]>;
  /** Whether a Drive path is a placeholder here (kept online only), from the sync's own records. */
  isOnlineOnly: (path: string) => boolean;
  /** Paths kept online only here, for matching what a command names. */
  onlineOnlyPaths: () => string[];
  /** Downloaded files here large enough to give their space back later, for recording when they are used. */
  keptPaths: () => string[];
  /** Records that these files were needed here now, so they stay on this computer. */
  markUsed: (paths: string[]) => void;
  /**
   * Keeps files or folders (a path ending in "/") on this computer, downloading them, or lets them go back to the cloud
   * when not needed: one not used here lately gives its space back now. A kept folder keeps the files in it now and any
   * added later. Downloads run in the sync's passes; this returns once the choice is recorded (and, letting go, once the
   * space is given back).
   */
  setPinned: (paths: string[], pinned: boolean) => Promise<void>;
  /** What this computer keeps of these Drive paths. onDemand false: every file stays here, so keeping changes nothing. */
  keepState: (paths: string[]) => DriveKeepSnapshot;
  /** Gives the space of these files back now, leaving placeholders (only files the Drive holds unchanged). */
  freeUp: (paths: string[]) => Promise<{ freed: number; bytes: number }>;
  /**
   * Drive files written since then that are over the plan's per-file limit: they never upload and stay on this computer
   * (other devices stream them from here while it is online).
   */
  tooLargeSince?: (sinceMs: number) => Promise<Array<{ path: string; sizeBytes: number; limitBytes: number | null }>>;
};

const LIST_PAGE = 1_000;
const TRANSFERS = 8;
const SETTLE_MS = 180;
const TRANSFERS_SETTLE_MS = 0;
const LOCAL_DEBOUNCE_MS = 120;
const REMOTE_DEBOUNCE_MS = 60;
const LOCAL_POLL_MS = 60_000;
const REMOTE_POLL_MS = 5 * 60_000;
const OWNER_SETTLE_MS = 5_000;
const FOUND = ".found";
/** In Stella's data folder: what appeared in the Drive's place while the account was changing and is nobody's. */
const SET_ASIDE = "drive-set-aside";
/** Without a folder: files that go back to the account they came from by themselves. */
type SetAside = { at: number; folder?: string; tell: string[] };
const asideName = (at: number): string => {
  const two = (value: number) => String(value).padStart(2, "0");
  const time = new Date(at);
  return `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())} ${two(time.getHours())}.${two(time.getMinutes())}.${two(time.getSeconds())}`;
};
const ROOM_RETRY_MS = 1_000;
const FOUND_RETRY_MS = 60_000;
const WAITING_TOLD_MS = 10_000;
/** A delete can be stamped slightly before the upload it follows; one that close proves neither order. */
const DELETE_STAMP_SLACK_MS = 60_000;
/** How far back the Drive is asked for deletes: it keeps them for 30 days. */
const DELETE_RECORDS_MS = 29 * 24 * 60 * 60_000;
const LOCK_RETRY_MS = 30_000;
const DISK_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;
// On-demand files. A file the Drive holds stays only online on this computer (a placeholder in the folder) unless
// it is small, pinned, made here, or needed here lately; its bytes come down when something needs them. Transfers
// follow the same rule: the computer they are for downloads them when its task names them.
const KEEP_SMALL_BYTES = 256 * 1024;
// From the smallest per-file limit of any plan up, the Drive is asked whether it takes a file before the file is read.
const ASK_FIRST_BYTES = Math.min(...Object.values(PLAN_CATALOG).map((plan) => plan.limits.driveFileBytes));
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_USED_MS = 14 * DAY_MS;
const KEEP_MADE_HERE_MS = 60 * DAY_MS;
// When the disk runs low, anything not needed in the last day goes back to the cloud, least recently used first.
const KEEP_UNDER_PRESSURE_MS = DAY_MS;
const LOW_SPACE_MIN_BYTES = 10 * 1024 * 1024 * 1024;
const LOW_SPACE_SHARE = 0.1;
const EVICT_EVERY_MS = 15 * 60_000;
// A placeholder that still takes more than this on disk sits on a filesystem without sparse files; it is cut to 0.
const PLACEHOLDER_MAX_ALLOCATED = 64 * 1024;
const WINDOWS = process.platform === "win32";
const ON_DEMAND = true;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 30 * 60_000;
const LIST_RETRY_MAX_MS = 5 * 60_000;
const AUTH_RETRY_BASE_MS = 15_000;
const AUTH_RETRY_MAX_MS = 5 * 60_000;
// A transfer that failed is retried on its backoff; while it has failed at most this many times in a row, a worker that
// goes to sleep is woken for the retry (later ones wait for the next wake).
const RETRY_WAKE_MAX_FAILURES = 5;
const RETRY_CARRY_MAX = 500;
const SLEEP_CARRY_KEY = "drive-sync";
// The folder's disk is asked again this often whether reading a file updates its access time.
const ATIME_PROBE_EVERY_MS = DAY_MS;
// A server without drive.move is asked again after this long (it may have been updated meanwhile).
const MOVE_RETRY_UNSUPPORTED_MS = 30 * 60_000;
const FOLDER_TRASH_LIMIT = 50;
const DRIVE_PATH_MAX = 400;
const NAME_MAX_BYTES = 255;
const EXTENSION_MAX_BYTES = 32;

const JUNK_NAME = /^(?:~\$.*|thumbs\.db|desktop\.ini|.*\.(?:crdownload|part|partial|download))$/i;
const WINDOWS_INVALID = /[<>:"|?*\\]|[. ]$/;

const requireRuntime = createRequire(import.meta.url);

const openDatabase = (file: string): SqliteConnection => {
  if (process.versions.bun) {
    const { Database } = requireRuntime("bun:sqlite") as { Database: new (file: string) => SqliteDriverDatabase };
    return new SqliteConnection(new Database(file));
  }
  const { DatabaseSync } = requireRuntime("node:sqlite") as { DatabaseSync: new (file: string) => SqliteDriverDatabase };
  return new SqliteConnection(new DatabaseSync(file));
};

const ownerKeyOf = (owner: string): string => createHash("sha256").update(owner).digest("hex").slice(0, 24);

const segmentUsable = (segment: string): boolean => {
  if (!segment || segment.length > 255 || /[\u0000-\u001f\u007f\\]/.test(segment)) return false;
  if (process.platform === "win32" && WINDOWS_INVALID.test(segment)) return false;
  return !JUNK_NAME.test(segment);
};

// The Drive stores a path the way it was sent after trimming it, turning "\" into "/", dropping empty
// segments and refusing a drive-letter start. A local name that would come back from the Drive under a
// different path (" a.txt", "a\b.txt", "C:") is an alias: syncing it would upload one path and then see
// another, so only paths the Drive keeps byte-for-byte are synced, on every system. The length limit is the
// cloud Drive's (the local one allows more), so a folder holds the same set of files whichever one it syncs to.
const canonicalDrivePath = (rel: string): boolean =>
  rel.length > 0 &&
  rel.length <= DRIVE_PATH_MAX &&
  safeDriveRelativePath(rel) === rel &&
  rel.trim() === rel &&
  !rel.includes("\\") &&
  !/^[a-zA-Z]:/.test(rel);

const relSegmentsUsable = (rel: string): boolean => canonicalDrivePath(rel) && rel.split("/").every(segmentUsable);

const syncable = (rel: string): boolean => isSyncedDrivePath(rel) && relSegmentsUsable(rel);

const foldCase = process.platform === "darwin" || process.platform === "win32";
const caseKey = (rel: string): string => (foldCase ? rel.normalize("NFC").toLowerCase() : rel);

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isVersionMismatch = (error: unknown): boolean =>
  error instanceof BackendRequestError && error.code === "CONFLICT" && error.reason === "drive_version_mismatch";

const oldServerRefused = (error: unknown, key: string): boolean =>
  error instanceof BackendRequestError && error.code === "BAD_REQUEST" && error.message.includes(key);

/**
 * A conflicted copy's path beside the file: "<stem> (conflicted copy from <device> <date>[ n])<ext>". The stem is
 * shortened so the name fits a filesystem name (255 UTF-8 bytes) and the path fits what every Drive accepts; when
 * even that can't fit under a long parent folder, the copy goes to the Drive's top level instead.
 */
const conflictCopyName = (rel: string, deviceName: string, now: number, attempt: number): string => {
  const slash = rel.lastIndexOf("/");
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
  const name = rel.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const keepExtension = dot > 0 && Buffer.byteLength(name.slice(dot)) <= EXTENSION_MAX_BYTES;
  const stem = keepExtension ? name.slice(0, dot) : name;
  const extension = keepExtension ? name.slice(dot) : "";
  const device = [...deviceName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")].slice(0, 40).join("") || "this computer";
  const date = new Date(now).toISOString().slice(0, 10);
  const counter = attempt > 1 ? ` ${attempt}` : "";
  const tail = ` (conflicted copy from ${device} ${date}${counter})${extension}`;
  const fits = (parent: string, candidate: string) =>
    Buffer.byteLength(candidate) <= NAME_MAX_BYTES && parent.length + candidate.length <= DRIVE_PATH_MAX;
  // A transfer's copy stays among transfers (expiring with them) rather than becoming a lasting file at the top.
  const top = rel.startsWith(`${DRIVE_TRANSFERS_ROOT}/`) ? `${DRIVE_TRANSFERS_ROOT}/` : "";
  for (const parent of dir && dir !== top ? [dir, top] : [top]) {
    const chars = [...stem];
    while (chars.length > 0 && !fits(parent, `${chars.join("")}${tail}`)) chars.pop();
    const candidate = `${chars.join("") || "file"}${tail}`;
    if (fits(parent, candidate)) return `${parent}${candidate}`;
  }
  return `file (conflicted copy ${date}${counter})`;
};

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "ENOSYS", "EACCES"]);

const sameLocal = (a: LocalEntry | null | undefined, b: { size: number; localMtimeMs: number; localIno: string } | null | undefined): boolean =>
  Boolean(a && b && a.size === b.size && a.mtimeMs === b.localMtimeMs && a.ino === b.localIno);

const sameEntry = (a: LocalEntry | null | undefined, b: LocalEntry | null | undefined): boolean =>
  Boolean(a && b && sameLocal(a, { size: b.size, localMtimeMs: b.mtimeMs, localIno: b.ino }));

class UploadHeld extends Error {
  constructor() {
    super("the Drive server can't replace a file only if it is unchanged yet, so this edit stays on this computer for now");
  }
}

class AccountChanged extends Error {
  constructor() {
    super("the account changed meanwhile, so this file waits until its own account is back");
  }
}

/**
 * Whether a file is one of Drive's placeholders. Elsewhere: no permissions at all (mode 000). On Windows, where a mode
 * can't refuse reads: a sparse file that takes no disk and whose data nobody may read (see windowsPlaceholder); it is
 * recognised by its size and allocation, since only files larger than KEEP_SMALL_BYTES ever become placeholders.
 */
const isPlaceholderStat = (stat: { size: number; mode?: number; blocks?: number | bigint }): boolean =>
  WINDOWS
    ? stat.size > KEEP_SMALL_BYTES && stat.blocks !== undefined && Number(stat.blocks) === 0
    : stat.mode !== undefined && (stat.mode & 0o777) === 0;

/** Whether a file has the number of an online-only file's placeholder (without the disk's, which can change across restarts). */
const sameNumber = (entry: LocalEntry, base: { localIno: string }): boolean => entry.ino.split(":")[1] === base.localIno.split(":")[1];
/**
 * Whether an online-only file's placeholder was opened up, or may have been written to: Windows can count no disk yet for a
 * file just written to, and elsewhere a program that had it open can still write once it is closed, which changes its time.
 */
const openedUp = (entry: LocalEntry, base: { size: number; localMtimeMs: number; localIno: string }): boolean =>
  !entry.placeholder || (WINDOWS ? entry.size !== base.size : entry.size > 0 && entry.mtimeMs !== base.localMtimeMs && sameNumber(entry, base));

/** What a file holds: only zeros, whole pages of zeros among its data (parts that were never here read as that), or neither. unread: a closed one that can't be opened. */
type Holds = "zeros" | "gaps" | "whole" | "unread";
const PAGE_BYTES = 4096;
/**
 * Reads a file; null when it changed meanwhile. A closed one is opened to its owner just until the handle is there. One of
 * only zeros is closed (again) when mayClose says so: this very file, whatever stands at its name by then. A disk that keeps
 * no rights leaves it as it is. With anyData, reading stops at the first data, and gaps are assumed.
 */
const holdsOf = async (file: string, entry: LocalEntry, mayClose: () => boolean, anyData: boolean): Promise<{ holds: Holds; ctimeMs: number | undefined } | null> => {
  const closed = !WINDOWS && entry.placeholder === true;
  if (!sameEntry(localOf(await fs.lstat(file)), entry)) return null;
  if (closed) await fs.chmod(file, 0o400).catch(() => undefined);
  const handle = await fs.open(file, "r");
  try {
    if (closed) await handle.chmod(localOf(await handle.stat()).ino === entry.ino ? 0o000 : 0o600).catch(() => undefined);
    const { ctimeMs } = await handle.stat();
    const zeros = Buffer.alloc(PAGE_BYTES);
    const buffer = Buffer.allocUnsafe(256 * PAGE_BYTES);
    let data = false;
    let gap = anyData;
    for (let at = 0, filled = buffer.length; filled === buffer.length && !(data && gap); at += filled) {
      filled = 0;
      for (let read = -1; read !== 0 && filled < buffer.length; filled += read) read = (await handle.read(buffer, filled, buffer.length - filled, at + filled)).bytesRead;
      for (let from = 0; from < filled; from += PAGE_BYTES) {
        const to = Math.min(filled, from + PAGE_BYTES);
        if (buffer.compare(zeros, 0, to - from, from, to) !== 0) data = true;
        else if (to - from === PAGE_BYTES) gap = true;
      }
    }
    const after = localOf(await handle.stat());
    if (!sameEntry(after, entry) || after.ctimeMs !== ctimeMs) return null;
    if (!data && !closed && mayClose()) await handle.chmod(0o000).catch(() => undefined);
    return { holds: data ? (gap ? "gaps" : "whole") : "zeros", ctimeMs: (await handle.stat()).ctimeMs };
  } finally {
    await handle.close().catch(() => undefined);
  }
};

const runQuiet = (file: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) =>
      error ? reject(new Error(`${path.basename(file)} failed: ${String(stderr || stdout || error.message).trim()}`)) : resolve(),
    );
  });
const SYSTEM32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");

/**
 * Windows: turns an empty file into a placeholder of `size` bytes. It is made sparse first (fsutil, no administrator
 * needed for one's own files), so its size costs no disk, then nobody may read its data (a deny "read data" entry for
 * Everyone, which leaves looking at it, renaming, linking and deleting it alone): a program that opens it is refused
 * ("Access is denied") instead of reading zeros. A downloaded file replaces it as a new file, with the folder's usual
 * permissions.
 */
const windowsPlaceholder = async (file: string, size: number, when: Date): Promise<void> => {
  await runQuiet(path.join(SYSTEM32, "fsutil.exe"), ["sparse", "setflag", file]);
  if (size > 0) await fs.truncate(file, size);
  await fs.utimes(file, when, when).catch(() => undefined);
  await runQuiet(path.join(SYSTEM32, "icacls.exe"), [file, "/deny", "*S-1-1-0:(RD)"]);
};

const localOf = (stat: { size: number; mtimeMs: number; atimeMs?: number; ctimeMs?: number; mode?: number; blocks?: number | bigint; ino: number | bigint; dev: number | bigint }): LocalEntry => ({
  size: stat.size,
  mtimeMs: stat.mtimeMs,
  ino: `${stat.dev}:${stat.ino}`,
  ...(stat.atimeMs !== undefined ? { atimeMs: stat.atimeMs } : {}),
  ...(stat.ctimeMs !== undefined ? { ctimeMs: stat.ctimeMs } : {}),
  ...(isPlaceholderStat(stat) ? { placeholder: true } : {}),
});

/** The free and total bytes of the disk holding a folder, or null when it can't be told. */
const diskSpace = async (dir: string): Promise<{ free: number; total: number } | null> =>
  fs.statfs(dir).then(
    (stat) => ({ free: Number(stat.bavail) * Number(stat.bsize), total: Number(stat.blocks) * Number(stat.bsize) }),
    () => null,
  );

const lowSpaceLine = (total: number): number => Math.max(LOW_SPACE_MIN_BYTES, total * LOW_SPACE_SHARE);

/** An error that means the Drive couldn't be reached at all (no network, DNS, refused), as opposed to a refusal. */
const looksOffline = (error: unknown): boolean => {
  const text = `${errorCode(error) ?? ""} ${describe(error)} ${describe((error as { cause?: unknown } | undefined)?.cause)}`;
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|UND_ERR_CONNECT|fetch failed|Unable to connect|network|offline|timed out/i.test(text);
};

export const startDriveSync = (deps: {
  stellaDataDir: string;
  deviceName: string;
  getAuth: () => DriveSyncAuth | null;
  /** This computer's device id and how a sign-in names its owner: files too large for the plan stream from here. */
  deviceId?: string;
  ownerScopeOf?: (token: string) => string | null;
  /** The account a sign-in is for, as chats are noted under it. */
  accountOf?: (token: string) => string | null;
  /** The account this process works for, null for nobody, undefined while that isn't known. */
  account?: () => string | null | undefined;
  /** Whether this account's Drive may not open yet, because something of the one before may still run. */
  held?: () => boolean;
  /** Whether something of the account before still ran when this one's work began here. */
  othersRan?: () => boolean;
  /** False keeps every Drive file downloaded on this computer (the behaviour before on-demand files). */
  onDemand?: boolean;
  onLog?: (event: string, fields: Record<string, unknown>) => void;
}): DriveSync => {
  const folder = driveFolderPath(deps.stellaDataDir);
  const stateDir = path.join(deps.stellaDataDir, "state", "drive-sync");
  const tmpDir = path.join(stateDir, "tmp");
  const parkedDir = path.join(stateDir, "parked");
  const log = (event: string, fields: Record<string, unknown> = {}) => deps.onLog?.(event, fields);
  const tooLarge = createTooLarge({
    db: () => db,
    folder,
    stellaDataDir: deps.stellaDataDir,
    deviceName: deps.deviceName,
    ...(deps.deviceId ? { deviceId: deps.deviceId } : {}),
    ...(deps.ownerScopeOf ? { ownerScopeOf: deps.ownerScopeOf } : {}),
    log,
  });

  let db: SqliteConnection | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;
  let remoteDirty = true;
  let remote: Map<string, RemoteEntry> | null = null;
  let remoteCursor: number | null = null;
  let changesSupported = true;
  let directPutSupported = true;
  let session: { key: string; baseUrl: string; client: BackendClient; unwatch: Array<() => void> } | null = null;
  let pendingOwner: { key: string; since: number } | null = null;
  /** Files kept here because the Drive couldn't say whether they were deleted there; asked again after a restart. */
  const keptOnDoubt = new Set<string>();
  /** Work putting a file into the folder right now (a download, giving space back); the folder isn't handed to another account meanwhile. */
  const placements = new Set<Promise<void>>();
  let handingOver = false;
  /** The folder is just being put in place for another owner. */
  let changing = false;
  /** The records could not be opened (another process holds them, or they are damaged). */
  let unreadable = false;
  let foundLeft = false;
  const startedAt = performance.now();
  let leaving = false;
  let noteRead = false;
  /** The folder is being put in place, or files are brought into it. */
  let adopting: Promise<void> | null = null;
  let watcher: FSWatcher | null = null;
  const timers = new Set<() => void>();
  const retryAt = new Map<string, { at: number; failures: number }>();
  let listFailures = 0;
  let listRetryAt = 0;
  let listRetryTimer: (() => void) | null = null;
  let lastAuthKey: string | null = null;
  let authFailures = 0;
  let authRetryAt = 0;
  let authRetryTimer: (() => void) | null = null;
  let localTimer: (() => void) | null = null;

  const isAuthError = (error: unknown): boolean =>
    error instanceof BackendRequestError && error.code === "UNAUTHENTICATED";

  const authKeyOf = (auth: DriveSyncAuth): string =>
    createHash("sha256").update(`${auth.baseUrl}\0${auth.owner}\0${auth.authToken}`).digest("hex");

  const clearListRetry = () => {
    listFailures = 0;
    listRetryAt = 0;
    listRetryTimer?.();
    listRetryTimer = null;
  };

  const clearAuthRetry = () => {
    authFailures = 0;
    authRetryAt = 0;
    authRetryTimer?.();
    authRetryTimer = null;
  };

  const noteAuthFailure = (key: string, event: string, fields: Record<string, unknown>) => {
    const now = Date.now();
    if (lastAuthKey === key && authRetryAt > now) return;
    lastAuthKey = key;
    authFailures += 1;
    const wait = Math.min(AUTH_RETRY_MAX_MS, AUTH_RETRY_BASE_MS * 2 ** (authFailures - 1));
    authRetryAt = now + wait;
    clearListRetry();
    authRetryTimer?.();
    authRetryTimer = later(wait, () => {
      authRetryTimer = null;
      remoteDirty = true;
      schedule();
    });
    log(event, { ...fields, retryInMs: wait, failures: authFailures });
  };
  let counts = { downloaded: 0, uploaded: 0, removed: 0, trashed: 0, moved: 0, placeholders: 0, freed: 0 };
  // Paths a download on demand, a placeholder or giving space back is working on outside a pass's own jobs. A pass
  // neither plans for nor deletes them meanwhile: such a file is briefly not at its name while it is swapped.
  const inFlight = new Map<string, Promise<unknown>>();
  let lastEvictionAt = 0;
  // A moved placeholder's old name (key) waits to be deleted from the Drive until its new name (value) is sent up.
  const heldMoves = new Map<string, string>();
  // A held move whose new name is now in the Drive (old name -> new name): the old name's delete is the second half of
  // a move, so it doesn't stay in Recently deleted (only for servers without drive.move, which moves in place).
  const movedTo = new Map<string, string>();
  // Servers from before drive.move answer "Unknown function"; asked again after a while (the server may be updated).
  let moveUnsupportedUntil = 0;
  let evicting: Promise<void> | null = null;
  // Windows: placeholders work only where this folder's disk takes sparse files and per-file permissions (NTFS); found
  // out once per folder by making one, so anything else keeps every file. The answer is kept in state.sqlite under the
  // folder's identity, so a runtime that starts or wakes knows it before its first pass has proven the folder again.
  let windowsPlaceholdersFor: string | null = null;
  let windowsPlaceholdersOk = false;
  let windowsProbe: Promise<void> | null = null;
  const placeholdersKey = (id: string) => `windows_placeholders:${id}`;
  const onDemandOn = () =>
    ON_DEMAND && (!WINDOWS || (windowsPlaceholdersOk && windowsPlaceholdersFor === rootId)) && deps.onDemand !== false && deps.getAuth()?.owner !== "local";
  // Whether files here are kept in the cloud until needed, or null while that isn't known yet: the state isn't open,
  // or (Windows) this folder's disk hasn't been tried since the folder was last proven and nothing was recorded for it.
  const onDemandKnown = (owner: string | null): boolean | null => {
    if (!ON_DEMAND || deps.onDemand === false || deps.getAuth()?.owner === "local") return false;
    if (!db) return null;
    if (!WINDOWS) return true;
    if (rootId !== null && windowsPlaceholdersFor === rootId && !windowsProbe) return windowsPlaceholdersOk;
    const id = rootId ?? (owner ? meta(`folder_id:${owner}`) : null);
    const recorded = id ? meta(placeholdersKey(id)) : null;
    return recorded === null ? null : recorded === "1";
  };
  const probeWindowsPlaceholders = async (): Promise<void> => {
    if (!WINDOWS || rootId === null) return;
    if (windowsProbe) return await windowsProbe;
    if (windowsPlaceholdersFor === rootId) return;
    const id = rootId;
    const recorded = meta(placeholdersKey(id));
    if (recorded !== null) {
      windowsPlaceholdersOk = recorded === "1";
      windowsPlaceholdersFor = id;
      return;
    }
    windowsProbe = (async () => {
      let ok = false;
      const probe = path.join(folder, `.stella-placeholder-probe-${randomUUID()}`);
      try {
        await fs.writeFile(probe, "", { flag: "wx" });
        await windowsPlaceholder(probe, 4 * KEEP_SMALL_BYTES, new Date());
        const refused = await fs.readFile(probe).then(
          () => false,
          (error: unknown) => ["EPERM", "EACCES"].includes(errorCode(error) ?? ""),
        );
        ok = refused && isPlaceholderStat(await fs.lstat(probe));
        if (!ok) log("placeholders-unsupported", { reason: refused ? "the disk doesn't take sparse files" : "the file could still be read" });
      } catch (error) {
        ok = false;
        log("placeholders-unsupported", { error: describe(error) });
      } finally {
        await fs.rm(probe, { force: true }).catch(() => undefined);
      }
      windowsPlaceholdersOk = ok;
      windowsPlaceholdersFor = id;
      if (db) setMeta(placeholdersKey(id), ok ? "1" : "0");
    })();
    try {
      await windowsProbe;
    } finally {
      windowsProbe = null;
    }
  };
  let remoteTimer: (() => void) | null = null;
  let settleTimer: (() => void) | null = null;
  let relistTimer: (() => void) | null = null;
  let heldDeletions = 0;
  let replaceUnguardedUntil = 0;
  const collisionsLogged = new Set<string>();

  const later = (ms: number, fn: () => void): (() => void) => {
  const cancel = forkDelayedCall(ms, () => {
    timers.delete(cancel);
    fn();
  });
  timers.add(cancel);
  return () => {
    timers.delete(cancel);
    cancel();
  };
};

  const schedule = () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = pass()
      .catch((error) => log("pass-failed", { error: describe(error) }))
      .finally(() => {
        running = null;
        if (again && !stopped) {
          again = false;
          schedule();
        }
      });
  };

  const localChanged = () => {
    localTimer?.();
    localTimer = later(LOCAL_DEBOUNCE_MS, () => {
      localTimer = null;
      schedule();
    });
  };

  // The incremental Drive feed omits hidden paths other than transfers. Refresh this
  // small prefix separately on its watch signal and on the fallback remote poll.
  let dockDirty = true;
  const dockChanged = () => {
    dockDirty = true;
    remoteChanged();
  };
  const remoteChanged = () => {
    remoteDirty = true;
    remoteTimer?.();
    remoteTimer = later(REMOTE_DEBOUNCE_MS, () => {
      remoteTimer = null;
      schedule();
    });
  };

  const meta = (key: string): string | null =>
    (db!.statements.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  const setMeta = (key: string, value: string) =>
    db!.statements.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);

  type BaseSqlRow = {
    path: string;
    remote_updated_at: number;
    size: number;
    sha256: string;
    local_mtime_ms: number;
    local_ino: string;
    online: number;
    used_at: number;
    origin: string;
    pinned: number;
    restore: number;
    version: string | null;
    version_at: number;
  };
  const BASE_COLUMNS = "path, remote_updated_at, size, sha256, local_mtime_ms, local_ino, online, used_at, origin, pinned, restore, version, version_at";
  const rowOf = (row: BaseSqlRow): BaseRow => ({
    remoteUpdatedAt: Number(row.remote_updated_at),
    size: Number(row.size),
    sha256: row.sha256,
    localMtimeMs: Number(row.local_mtime_ms),
    localIno: row.local_ino,
    online: Number(row.online) === 1,
    usedAtMs: Number(row.used_at),
    origin: row.origin === "here" || row.origin === "there" ? row.origin : "",
    pinned: Number(row.pinned) === 1,
    restore: Number(row.restore) === 1,
    version: row.version ?? null,
    versionAt: Number(row.version_at ?? 0),
  });
  const baseOf = (owner: string, rel: string): BaseRow | null => {
    const row = db!.statements.prepare(`SELECT ${BASE_COLUMNS} FROM base WHERE owner = ? AND path = ?`).get(owner, rel) as BaseSqlRow | undefined;
    return row ? rowOf(row) : null;
  };
  const lists = new Map<string, { from: SqliteConnection; at: string; paths: string[] }>();
  /** Every command and tool call asks for these lists, and a Drive can hold tens of thousands of files: read again only once the records changed. */
  const listed = (owner: string, which: "online" | "kept", read: () => string[]): string[] => {
    const from = db!;
    const { mine } = from.statements.prepare("SELECT total_changes() AS mine").get() as { mine: number };
    const { data_version: others } = from.statements.prepare("PRAGMA data_version").get() as { data_version: number };
    const at = `${mine}:${others}`;
    const key = `${which}:${owner}`;
    const known = lists.get(key);
    if (known?.from === from && known.at === at) return known.paths;
    const paths = read();
    lists.set(key, { from, at, paths });
    return paths;
  };
  const allBases = (owner: string): Map<string, BaseRow> => {
    const rows = db!.statements.prepare(`SELECT ${BASE_COLUMNS} FROM base WHERE owner = ?`).all(owner) as BaseSqlRow[];
    return new Map(rows.map((row) => [row.path, rowOf(row)]));
  };
  /** Records a synced version. What this computer keeps of the file carries over from the row already there unless given. */
  const putBase = (owner: string, rel: string, entry: BaseEntry, keep: Partial<BaseKeep> = {}) => {
    const before = baseOf(owner, rel);
    const online = keep.online ?? false;
    const usedAtMs = keep.usedAtMs ?? before?.usedAtMs ?? 0;
    const origin = keep.origin ?? before?.origin ?? "";
    const pinned = keep.pinned ?? before?.pinned ?? false;
    // Owed only while the file is still online-only here: once its bytes are here (or given back again), it is settled.
    const restore = online && (keep.restore ?? before?.restore ?? false);
    db!.statements
      .prepare(
        `INSERT INTO base (owner, path, remote_updated_at, size, sha256, local_mtime_ms, local_ino, online, used_at, origin, pinned, restore)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, path) DO UPDATE SET remote_updated_at = excluded.remote_updated_at, size = excluded.size,
           sha256 = excluded.sha256, local_mtime_ms = excluded.local_mtime_ms, local_ino = excluded.local_ino,
           online = excluded.online, used_at = excluded.used_at, origin = excluded.origin, pinned = excluded.pinned,
           restore = excluded.restore`,
      )
      .run(owner, rel, entry.remoteUpdatedAt, entry.size, entry.sha256, entry.localMtimeMs, entry.localIno, online ? 1 : 0, usedAtMs, origin, pinned ? 1 : 0, restore ? 1 : 0);
  };
  const setVersion = (owner: string, rel: string, version: string, at: number) =>
    db!.statements.prepare("UPDATE base SET version = ?, version_at = ? WHERE owner = ? AND path = ?").run(version, at, owner, rel);
  /** The Drive version this computer last synced of a file, when known for exactly that revision. */
  const versionOf = (base: BaseRow): string | null => (base.version && base.versionAt === base.remoteUpdatedAt ? base.version : null);
  const setUsed = (owner: string, rel: string, at: number) =>
    db!.statements.prepare("UPDATE base SET used_at = MAX(used_at, ?) WHERE owner = ? AND path = ?").run(at, owner, rel);
  const clearRestore = (owner: string, rel: string) =>
    db!.statements.prepare("UPDATE base SET restore = 0 WHERE owner = ? AND path = ?").run(owner, rel);
  const setPinnedRow = (owner: string, rel: string, pinned: boolean) =>
    db!.statements.prepare("UPDATE base SET pinned = ? WHERE owner = ? AND path = ?").run(pinned ? 1 : 0, owner, rel);
  // Kept folders, read once per owner: the keep rules ask for every path in a pass.
  const keptFolderCache = new Map<string, Set<string>>();
  const keptFolders = (owner: string): Set<string> => {
    let found = keptFolderCache.get(owner);
    if (!found) {
      const rows = db!.statements.prepare("SELECT path FROM kept_folders WHERE owner = ?").all(owner) as Array<{ path: string }>;
      found = new Set(rows.map((row) => row.path));
      keptFolderCache.set(owner, found);
    }
    return found;
  };
  /** The kept folder rel is in (itself included when it is one), or null. */
  const keptFolderOf = (owner: string, rel: string): string | null => {
    const folders = keptFolders(owner);
    if (folders.size === 0) return null;
    for (let end = rel.length; end > 0; end = rel.lastIndexOf("/", end - 1)) {
      const candidate = rel.slice(0, end);
      if (folders.has(candidate)) return candidate;
    }
    return null;
  };
  const keepFolder = (owner: string, dir: string) => {
    db!.statements.prepare("INSERT OR IGNORE INTO kept_folders (owner, path) VALUES (?, ?)").run(owner, dir);
    keptFolders(owner).add(dir);
  };
  /** Stops keeping dir and every folder inside it. */
  const releaseFolder = (owner: string, dir: string) => {
    for (const kept of [...keptFolders(owner)]) {
      if (kept !== dir && !kept.startsWith(`${dir}/`)) continue;
      db!.statements.prepare("DELETE FROM kept_folders WHERE owner = ? AND path = ?").run(owner, kept);
      keptFolders(owner).delete(kept);
    }
  };
  /** The synced paths inside a folder. */
  const basesUnder = (owner: string, dir: string): Array<[string, BaseRow]> =>
    (db!.statements.prepare(`SELECT ${BASE_COLUMNS} FROM base WHERE owner = ? AND path > ? AND path < ?`).all(owner, `${dir}/`, `${dir}0`) as BaseSqlRow[]).map(
      (row) => [row.path, rowOf(row)],
    );
  const dropBase = (owner: string, rel: string) => db!.statements.prepare("DELETE FROM base WHERE owner = ? AND path = ?").run(owner, rel);
  const clearBases = (owner: string): number => {
    const { count } = db!.statements.prepare("SELECT COUNT(*) AS count FROM base WHERE owner = ?").get(owner) as { count: number };
    db!.statements.prepare("DELETE FROM base WHERE owner = ?").run(owner);
    return count;
  };

  const openState = async (): Promise<boolean> => {
    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    const connection = openDatabase(path.join(stateDir, "state.sqlite"));
    try {
      connection.exec("PRAGMA busy_timeout = 0");
      connection.exec("PRAGMA locking_mode = EXCLUSIVE");
      connection.exec("BEGIN EXCLUSIVE");
      connection.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      connection.exec(`CREATE TABLE IF NOT EXISTS base (
        owner TEXT NOT NULL,
        path TEXT NOT NULL,
        remote_updated_at INTEGER NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        local_mtime_ms REAL NOT NULL,
        local_ino TEXT NOT NULL,
        PRIMARY KEY (owner, path)
      )`);
      // On-demand files (added later): older rows read as fully downloaded, origin unknown, not pinned.
      const baseColumns = new Set(
        (connection.statements.prepare("PRAGMA table_info(base)").all() as Array<{ name: string }>).map((column) => column.name),
      );
      for (const [name, sql] of [
        ["online", "online INTEGER NOT NULL DEFAULT 0"],
        ["used_at", "used_at REAL NOT NULL DEFAULT 0"],
        ["origin", "origin TEXT NOT NULL DEFAULT ''"],
        ["pinned", "pinned INTEGER NOT NULL DEFAULT 0"],
        ["version", "version TEXT"],
        ["version_at", "version_at INTEGER NOT NULL DEFAULT 0"],
        ["restore", "restore INTEGER NOT NULL DEFAULT 0"],
      ] as const) {
        if (!baseColumns.has(name)) connection.exec(`ALTER TABLE base ADD COLUMN ${sql}`);
      }
      // Use counted from any app (once): the first on-demand version counted only Stella's own use, so every synced file
      // read as never used (used_at 0). Files still here start their window now (their access time takes over from the
      // next pass), and a file that version gave back to the cloud after it was here, never used through Stella and not
      // given back by the person since, comes down again while the disk has room.
      if (!(connection.statements.prepare("SELECT 1 FROM meta WHERE key = 'use_counts_any_app'").get())) {
        const now = Date.now();
        connection.statements.prepare("UPDATE base SET used_at = ? WHERE online = 0 AND used_at = 0").run(now);
        connection.exec("UPDATE base SET restore = 1 WHERE online = 1 AND used_at = 0 AND pinned = 0 AND sha256 != ''");
        connection.statements.prepare("INSERT INTO meta (key, value) VALUES ('use_counts_any_app', ?)").run(String(now));
      }
      // Folders kept on this computer (no trailing "/"): every file in one stays downloaded, including ones added later.
      connection.exec(`CREATE TABLE IF NOT EXISTS kept_folders (owner TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (owner, path))`);
      connection.exec(`CREATE TABLE IF NOT EXISTS placing (        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        ino TEXT
      )`);
      connection.exec(`CREATE TABLE IF NOT EXISTS claims (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        path TEXT NOT NULL,
        discard INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`);
      // Files the Drive refused as over the plan's per-file limit (see drive-too-large.ts).
      tooLarge.ensureTable(connection);
      connection.exec("COMMIT");
    } catch (error) {
      connection.close();
      if (/SQLITE_BUSY|database is locked/i.test(String(errorCode(error)) + describe(error))) return false;
      throw error;
    }
    db = connection;
    for (const name of await fs.readdir(tmpDir).catch(() => [] as string[])) {
      // Half-written downloads and upload copies a crash left behind; nothing else can be using them now that
      // the state database is held exclusively.
      if (name.endsWith(".part") || name.endsWith(".stage") || name.endsWith(".placeholder")) await fs.rm(path.join(tmpDir, name), { force: true }).catch(() => undefined);
    }
    return true;
  };

  const unwatchRemote = () => {
    for (const stop of session?.unwatch ?? []) stop();
    session?.client.dispose();
    session = null;
    remote = null;
    remoteDirty = true;
    replaceUnguardedUntil = 0;
  };

  // Only ENOENT is absence; anything that is there but not a plain directory (a link, a junction, a file)
  // or that can't be looked at stops the pass, so a transient error can't pass for "no folder here".
  const probeDir = async (target: string): Promise<{ ino: string } | "absent" | "other"> => {
    const stat = await fs.lstat(target).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!stat) return "absent";
    // Not the device number: it can change across reboots (btrfs subvolumes, LVM).
    return stat.isDirectory() ? { ino: String(stat.ino) } : "other";
  };
  const notRealFolder = (target: string) => new Error(`${target} is not a real folder, so Drive sync waits until it is one`);

  // A folder is the one the bases describe only if both its inode and the generation written into it match
  // what was recorded: a new folder can reuse a freed inode (ext4), and a copy of the folder carries the marker
  // but not the inode. The marker is hidden, so it is never synced.
  const markerPath = path.join(folder, ".stella-folder-id");
  const readMarker = async (): Promise<string | null> => {
    const stat = await fs.lstat(markerPath).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!stat) return null;
    if (!stat.isFile() || stat.size > 200) throw new Error(`${markerPath} is not Stella's folder marker, so Drive sync waits until it is removed`);
    return (await fs.readFile(markerPath, "utf8")).trim() || null;
  };
  const writeMarker = async (): Promise<string> => {
    const generation = randomUUID();
    await fs.writeFile(markerPath, `${generation}\n`, { flag: "wx", mode: 0o644 });
    return generation;
  };
  const identityOf = (ino: string, generation: string) => `${ino}/${generation}`;

  // The folder adoptOwner vouched for this pass. Everything that reads the folder against the bases checks it is
  // still that one, so a folder swapped in mid-pass is left for the next pass's adoptOwner to notice.
  let rootId: string | null = null;
  const sameRoot = async (): Promise<boolean> => {
    try {
      const now = await probeDir(folder);
      if (typeof now !== "object" || rootId === null) return false;
      const generation = await readMarker();
      return generation !== null && identityOf(now.ino, generation) === rootId;
    } catch {
      return false;
    }
  };
  const rootChanged = () => new Error(`${folder} changed during this pass, so it is looked at again first`);

  // The newest folder always takes the plain slot, which is the one restoring reads; an older one already there
  // moves to a dated name beside it.
  const moveAside = async (from: string, to: string) => {
    const taken = await fs.lstat(to).then(
      () => true,
      (error: unknown) => {
        if (errorCode(error) === "ENOENT") return false;
        throw error;
      },
    );
    if (taken) await fs.rename(to, `${to}-${Date.now()}`);
    await fs.rename(from, to);
  };

  const closeWatcher = () => {
    watcher?.close();
    watcher = null;
  };

  // Whether a folder with no proven identity is still the one the bases describe: some file it holds is the very
  // file a base recorded (same inode, size and time). Without that, its missing files prove nothing.
  const continuous = async (key: string): Promise<boolean> => {
    for (const [rel, base] of allBases(key)) {
      const stat = await fs.lstat(localPath(rel)).catch(() => null);
      if (stat?.isFile() && sameLocal(localOf(stat), base)) return true;
    }
    return false;
  };

  // The bases describe what the folder held at the last pass. A folder that is new (made here, or put back
  // by someone as a different directory) holds none of it, and keeping the bases would read every missing
  // file as deleted by the user and trash it from the Drive. So the bases go first, durably, and only then
  // does an empty folder appear; a crash in between leaves no folder, never an empty one with old bases.
  const adoptOwner = async (key: string) => {
    if (leaving) throw new AccountChanged();
    changing = meta("folder_owner") !== key;
    adopting = adoptFolder(key);
    try {
      await adopting;
    } catch (error) {
      if (changing) later(ROOM_RETRY_MS, schedule);
      throw error;
    } finally {
      changing = false;
      adopting = null;
    }
  };
  /** Whether a folder is the one noted as this owner's. */
  const isOwn = async (at: string, owner: string): Promise<boolean> => {
    const root = await probeDir(at);
    if (typeof root !== "object") return false;
    const mark = await fs.readFile(path.join(at, ".stella-folder-id"), "utf8").catch(() => "");
    return mark.trim() !== "" && meta(`folder_id:${owner}`) === identityOf(root.ino, mark.trim());
  };
  /** A path in `to` nobody has yet: a name that is taken gets a number. */
  const freeName = async (to: string, name: string): Promise<string> => {
    const { name: stem, ext } = path.parse(name);
    let target = path.join(to, name);
    for (let n = 2; (await probeDir(target)) !== "absent"; n += 1) target = path.join(to, `${stem} (${n})${ext}`);
    return target;
  };
  const staysForNow = (error: unknown) => {
    foundLeft = true;
    log("found-stays-for-now", { error: describe(error) });
  };
  /** Moves all of a folder into another one. What is in use (Windows) stays for the next pass. */
  const mergeInto = async (from: string, to: string): Promise<number> => {
    await fs.mkdir(to, { recursive: true });
    let files = 0;
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      if (entry.name === ".stella-folder-id") {
        await fs.rm(source, { force: true });
        continue;
      }
      const there = await probeDir(path.join(to, entry.name));
      if (entry.isDirectory() && typeof there === "object") {
        files += await mergeInto(source, path.join(to, entry.name));
        continue;
      }
      await fs.rename(source, await freeName(to, entry.name)).then(() => (files += 1), staysForNow);
    }
    await fs.rmdir(from).catch(staysForNow);
    return files;
  };
  /**
   * What appeared after the change of account belongs to the one coming in, as long as nothing of the one before still
   * ran. If something did, nobody can tell: it goes to neither, into a folder of its own that Stella never deletes. After
   * a time signed out there is only one it can belong to. Every step can be done again if Stella ends in between.
   */
  const sortOut = async (key: string): Promise<void> => {
    const by = meta("folder_left_by");
    if (!by) return;
    const local = by === ownerKeyOf("local");
    const at = Number(meta("folder_left_at"));
    // Signed out before: whatever is there is this account's, but for what can still be an earlier account's.
    const clear = local ? deps.othersRan?.() !== true : (meta("folder_left_busy") === "0" && deps.othersRan?.() !== true && meta("folder_left_to") === deps.account?.());
    if (!clear) setMeta("folder_left_busy", "1");
    const to = clear ? path.join(parkedDir, `${key}${FOUND}`) : path.join(deps.stellaDataDir, SET_ASIDE, asideName(at));
    let files = 0;
    foundLeft = false;
    if ((await probeDir(folder)) === "other") {
      await fs.mkdir(to, { recursive: true });
      await fs.rename(folder, await freeName(to, path.basename(folder)));
      files += 1;
    } else if ((await probeDir(folder)) !== "absent") {
      // Out of the way as a whole first, so nothing is written into it while it is gone through.
      const taken = path.join(parkedDir, `since-${randomUUID()}`);
      await fs.rename(folder, taken);
    }
    for (const name of await fs.readdir(parkedDir)) if (name.startsWith("since-")) files += await mergeInto(path.join(parkedDir, name), to);
    if (local) {
      const kept = path.join(parkedDir, by);
      const period = readSignedOutPeriod(deps.stellaDataDir);
      if (period && period.by !== deps.account?.()) {
        const theirs = (db!.statements.prepare("SELECT key FROM meta WHERE key LIKE 'account:%' AND value = ?").all(period.by) as Array<{ key: string }>)[0]?.key.slice("account:".length);
        const during = (stat: Stats) => inPeriod(period, stat.ctimeMs);
        // Those on record are in the store, which keeps them for that account (see holdDrive in local-imports.ts).
        const held = await countIn(kept, during);
        if (theirs) await takeUnknown(by, kept, "", during, path.join(parkedDir, `${theirs}${FOUND}`));
        if (held > 0 && deps.account?.()) keepNotice({ at: period.from, tell: [deps.account()!] });
      }
      await takeUnknown(by, kept, "", (stat) => !(period && period.by !== deps.account?.() && inPeriod(period, stat.ctimeMs)), path.join(parkedDir, `${key}${FOUND}`));
    } else files += await takeUnknown(by, path.join(parkedDir, by), "", (stat) => stat.ctimeMs >= at, to);
    // In use (Windows): none of it may end up with someone else, so the folder isn't given out before it is through.
    if (foundLeft) throw new Error("some files that appeared while the account was changing are still in use");
    if (!clear && files > 0) {
      keepNotice({ at, folder: to, tell: [meta(`account:${by}`), meta("folder_left_to")].filter((one): one is string => Boolean(one)) });
      log("folder-set-aside", { files });
    }
    setMeta("folder_left_by", "");
    forgetAccountChange(deps.stellaDataDir);
  };
  const keepNotice = (notice: SetAside): void => {
    const list = JSON.parse(meta("set_aside") ?? "[]") as SetAside[];
    if (!list.some((one) => one.at === notice.at)) setMeta("set_aside", JSON.stringify([...list, notice]));
  };
  const countIn = async (from: string, counts: (stat: Stats) => boolean): Promise<number> => {
    let files = 0;
    for (const entry of await fs.readdir(from, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) files += await countIn(path.join(from, entry.name), counts);
      else if (!entry.name.startsWith(".") && !JUNK_NAME.test(entry.name)) {
        const stat = await fs.lstat(path.join(from, entry.name)).catch(() => null);
        if (stat && counts(stat)) files += 1;
      }
    }
    return files;
  };
  /** A command begun signed out goes on in the folder it stands in. What it writes there is still for this account. */
  const sweepSignedOut = async (key: string): Promise<number> => {
    const local = ownerKeyOf("local");
    if (key === local) return 0;
    const period = readSignedOutPeriod(deps.stellaDataDir);
    const theirs = period && period.by !== deps.account?.() ? period : null;
    return await takeUnknown(local, path.join(parkedDir, local), "", (stat) => !(theirs && inPeriod(theirs, stat.ctimeMs)), path.join(parkedDir, `${key}${FOUND}`));
  };
  /** The files in an owner's folder that its records don't know, and that `since` takes. Signed out, a changed one too. */
  const takeUnknown = async (owner: string, from: string, rel: string, since: (stat: Stats) => boolean, to: string): Promise<number> => {
    let files = 0;
    const placing = new Set((db!.statements.prepare("SELECT path FROM placing WHERE owner = ?").all(owner) as Array<{ path: string }>).map((row) => row.path));
    const signedOut = owner === ownerKeyOf("local");
    for (const entry of await fs.readdir(path.join(from, ...rel.split("/").filter(Boolean)), { withFileTypes: true }).catch(() => [])) {
      const at = rel ? `${rel}/${entry.name}` : entry.name;
      const source = path.join(from, ...at.split("/"));
      if (entry.isDirectory()) {
        files += await takeUnknown(owner, from, at, since, to);
        continue;
      }
      if (at === ".stella-folder-id" || entry.name === ".DS_Store" || JUNK_NAME.test(entry.name) || placing.has(at)) continue;
      const stat = await fs.lstat(source).catch(() => null);
      const base = baseOf(owner, at);
      if (!stat || !since(stat) || isPlaceholderStat(stat) || (base && !(signedOut && !sameLocal(localOf(stat), base)))) continue;
      const parent = path.join(to, ...at.split("/").slice(0, -1));
      await fs.mkdir(parent, { recursive: true });
      // Not on record there any more, or the next time signed out would take it for deleted.
      if (base) dropBase(owner, at);
      await fs.rename(source, await freeName(parent, entry.name)).then(() => (files += 1), staysForNow);
    }
    return files;
  };
  /**
   * The folder that stands there goes to its owner's place. When theirs is already there (Stella ended before that was
   * noted, and something made the folder again), this one only holds what came after: see bringFound.
   */
  const putAside = async (owner: string): Promise<void> => {
    if ((await probeDir(folder)) === "absent") return;
    const place = path.join(parkedDir, owner);
    const madeSince = (await probeDir(place)) !== "absent" && !(await isOwn(folder, owner));
    await moveAside(folder, madeSince ? `${place}${FOUND}` : place);
    log("folder-parked", { owner, madeSince });
  };
  const adoptFolder = async (key: string): Promise<void> => {
    if (meta("folder_owner") === "") await sortOut(key);
    const current = meta("folder_owner");
    if (current === key && rootId !== null) {
      // Still the folder this owner's bases describe: nothing changes, so work outside the pass (a download on demand,
      // giving space back) carries on meanwhile instead of finding the folder unproven for a moment.
      const root = await probeDir(folder).catch(() => "other" as const);
      const generation = typeof root === "object" ? await readMarker().catch(() => null) : null;
      if (typeof root === "object" && generation !== null && identityOf(root.ino, generation) === rootId && meta(`folder_id:${key}`) === rootId) return;
    }
    if (current !== key) {
      // Those already putting a file away finish while the folder still counts as theirs; no new one starts.
      handingOver = true;
      await Promise.all(placements);
      handingOver = false;
    }
    rootId = null;
    const idKey = `folder_id:${key}`;
    if (current !== key) {
      closeWatcher();
      await fs.mkdir(parkedDir, { recursive: true });
      if (current) await putAside(current);
      setMeta("folder_owner", key);
      retryAt.clear();
    }
    let root = await probeDir(folder);
    if (root !== "absent" && !(await isOwn(folder, key)) && (await isOwn(path.join(parkedDir, key), key))) {
      // Stella ended before this owner's folder was back in place, and something made one there since.
      await moveAside(folder, path.join(parkedDir, `${key}${FOUND}`));
      root = "absent";
    }
    if (root === "other") throw notRealFolder(folder);
    if (root !== "absent") {
      const generation = await readMarker();
      const known = meta(idKey);
      if (generation !== null && known === identityOf(root.ino, generation)) {
        rootId = known;
        return;
      }
      // Unproven: first sight of this folder (or after an update), a new folder, a copy, or a lost marker.
      if (!(await continuous(key))) {
        closeWatcher();
        retryAt.clear();
        if (clearBases(key) > 0) log(known === null ? "folder-unproven" : "folder-replaced", { owner: key });
      }
      const mark = generation ?? (await writeMarker());
      setMeta(idKey, identityOf(root.ino, mark));
      rootId = identityOf(root.ino, mark);
      return;
    }
    closeWatcher();
    const parked = path.join(parkedDir, key);
    const parkedRoot = await probeDir(parked);
    if (parkedRoot === "other") {
      await fs.rename(parked, `${parked}-${Date.now()}`);
      log("parked-not-a-folder", { owner: key });
    } else if (parkedRoot !== "absent") {
      await fs.rename(parked, folder);
      log("folder-restored", { owner: key });
      return adoptFolder(key);
    }
    if (clearBases(key) > 0) log("folder-recreated", { owner: key });
    retryAt.clear();
    await fs.mkdir(folder).catch((error: unknown) => {
      if (errorCode(error) !== "EEXIST") throw error;
    });
    const made = await probeDir(folder);
    if (made === "absent" || made === "other") throw notRealFolder(folder);
    const mark = (await readMarker()) ?? (await writeMarker());
    setMeta(idKey, identityOf(made.ino, mark));
    rootId = identityOf(made.ino, mark);
  };
  /**
   * The folder goes to its owner's place as soon as another account works here, also while that one's Drive may not
   * open yet. Until then no folder stands there, so neither reads or writes what is the other's.
   */
  const freeFolder = async (left?: { busy: boolean }): Promise<void> => {
    const current = meta("folder_owner");
    if (!current || (!left && whose(current) !== "others")) return;
    handingOver = true;
    try {
      await Promise.all(placements);
      unwatchRemote();
      rootId = null;
      closeWatcher();
      await fs.mkdir(parkedDir, { recursive: true });
      const change = readAccountChange(deps.stellaDataDir);
      const here = deps.account?.() ?? "";
      const known = change && (left || change.to === here) ? change : { at: Date.now(), to: here };
      setMeta("folder_left_by", current);
      setMeta("folder_left_at", String(known.at));
      setMeta("folder_left_to", known.to);
      // Only the one before can tell that nothing of it ran.
      setMeta("folder_left_busy", left?.busy === false ? "0" : "1");
      await putAside(current);
      setMeta("folder_owner", "");
    } finally {
      handingOver = false;
    }
  };
  /** Stella ended right after another account signed in, and it wasn't that one that came next. */
  const readLeftNote = async (): Promise<void> => {
    const here = deps.account?.();
    if (typeof here !== "string") return;
    noteRead = true;
    const change = readAccountChange(deps.stellaDataDir);
    const owner = meta("folder_owner");
    if (!change || !owner || whose(owner) !== "own") return;
    if (change.to !== here) await freeFolder({ busy: true });
    else forgetAccountChange(deps.stellaDataDir);
  };
  /** Whose the folder in place is, for the account here. "unknown": from before that was noted, with no sign-in to go by. */
  const whose = (owner: string): "own" | "others" | "unknown" => {
    const here = deps.account?.();
    if (typeof here !== "string") return "own";
    const noted = meta(`account:${owner}`);
    if (noted !== null) return noted === here ? "own" : "others";
    if (owner === ownerKeyOf("local")) return "others";
    const auth = deps.getAuth();
    if (!auth || deps.accountOf?.(auth.authToken) !== here) return "unknown";
    return ownerKeyOf(auth.owner) === owner ? "own" : "others";
  };
  const isOpen = (): boolean => {
    if (typeof deps.account?.() !== "string") return true;
    const held = deps.held?.() === true;
    // Only a change of account closes the Drive. Without the records there is no telling, and nobody loses it over that.
    if (!db) return unreadable && !held;
    const owner = meta("folder_owner");
    if (owner === null) return !held;
    if (owner === "" || changing) return false;
    const is = whose(owner);
    return is === "own" || (is === "unknown" && !held);
  };
  const isBlocked = (): boolean => !isOpen() && !(db !== null && meta("folder_owner") === "");
  /** Without a connection too, somebody who has been here before gets their folder. */
  const adoptKnown = async (): Promise<void> => {
    const here = deps.account?.();
    if (typeof here !== "string" || deps.held?.() || meta("folder_owner") !== "") return;
    const known = db!.statements.prepare("SELECT key FROM meta WHERE key LIKE 'account:%' AND value = ?").all(here) as Array<{ key: string }>;
    if (known.length !== 1) return;
    const key = known[0]!.key.slice("account:".length);
    await adoptOwner(key);
    await bringFound(key);
  };

  /** What was left for this owner while the folder was someone else's. A name that is taken gets a number. */
  const bringFound = async (key: string): Promise<void> => {
    if (leaving) return;
    adopting = bringIn(key);
    await adopting.finally(() => (adopting = null));
  };
  const bringIn = async (key: string): Promise<void> => {
    const names = await fs.readdir(parkedDir).catch(() => [] as string[]);
    let files = 0;
    foundLeft = false;
    for (const name of names) {
      if (!name.startsWith(`${key}${FOUND}`)) continue;
      const from = path.join(parkedDir, name);
      try {
        // Something that isn't a folder stood in the Drive's place.
        if ((await probeDir(from)) === "other") await fs.rename(from, await freeName(folder, "found"));
        else files += await mergeInto(from, folder);
      } catch (error) {
        staysForNow(error);
      }
    }
    if (foundLeft) later(FOUND_RETRY_MS, schedule);
    if (files > 0) log("found-brought-back", { owner: key, files });
  };

  const ensureSession = async (): Promise<{ key: string; client: BackendClient } | null> => {
    const auth = deps.getAuth();
    if (!auth) return null;
    const key = ownerKeyOf(auth.owner);
    if (session?.key === key && session.baseUrl === auth.baseUrl) {
      await adoptOwner(key);
      if ((await sweepSignedOut(key)) > 0 || foundLeft) await bringFound(key);
      return session;
    }
    const current = meta("folder_owner");
    if (current && current !== key) {
      const now = Date.now();
      if (pendingOwner?.key !== key) pendingOwner = { key, since: now };
      if (now - pendingOwner.since < OWNER_SETTLE_MS) {
        later(OWNER_SETTLE_MS, schedule);
        return null;
      }
    }
    pendingOwner = null;
    unwatchRemote();
    await adoptOwner(key);
    await bringFound(key);
    // Read where chats are removed (isInDriveOf in agent/src/storage/attached-copies.ts): `key` alone doesn't say whose files these are.
    const account = deps.accountOf?.(auth.authToken);
    if (account && meta(`account:${key}`) !== account) setMeta(`account:${key}`, account);
    const baseUrl = auth.baseUrl;
    const client = new BackendClient({
      baseUrl,
      getToken: async () => {
        const fresh = deps.getAuth();
        return fresh && ownerKeyOf(fresh.owner) === key && fresh.baseUrl === baseUrl ? fresh.authToken : null;
      },
    });
    const unwatch = [
      client.watch("drive.files", { limit: 1 }, remoteChanged, () => undefined),
      client.watch("drive.files", { prefix: `${DOCK_LINKS_ROOT}/`, limit: 256 }, dockChanged, () => undefined),
      client.watch("drive.files", { prefix: `${DRIVE_TRANSFERS_ROOT}/`, limit: 1 }, remoteChanged, () => undefined),
      client.watch("drive.trash", { limit: 1 }, remoteChanged, () => undefined),
    ];
    session = { key, baseUrl, client, unwatch };
    return session;
  };

  /** Whether the account and server signed in now are still the ones the folder and the pass belong to. */
  const sessionCurrent = (): boolean => {
    const auth = deps.getAuth();
    return Boolean(auth && session && ownerKeyOf(auth.owner) === session.key && auth.baseUrl === session.baseUrl);
  };

  // The server's clock just before a full listing: every write the listing might miss is stamped after it.
  const serverCursor = async (client: BackendClient): Promise<number | null> => {
    if (!changesSupported) return null;
    try {
      return (await client.call("drive.changes", { sinceUpdatedAt: 0, limit: 1 })).cursor;
    } catch (error) {
      if (isAuthError(error)) throw error;
      if (error instanceof BackendRequestError && (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST")) {
        changesSupported = false;
      }
      return null;
    }
  };

  const listPrefix = async (client: BackendClient, files: Map<string, RemoteEntry>, prefix: string): Promise<void> => {
    let after: string | undefined;
    for (;;) {
      const page: { files: DriveFile[]; more?: boolean } = await client.call("drive.list", {
        ...(prefix ? { prefix } : {}),
        order: "path",
        limit: LIST_PAGE,
        ...(after !== undefined ? { after } : {}),
      });
      for (const file of page.files) {
        if (syncable(file.path)) files.set(file.path, { updatedAt: file.updatedAt, size: file.sizeBytes, ...(file.version ? { version: file.version } : {}) });
      }
      const last = page.files.at(-1);
      if (!page.more || !last) break;
      after = last.path;
    }
  };

  const listRemote = async (client: BackendClient): Promise<Map<string, RemoteEntry>> => {
    const files = new Map<string, RemoteEntry>();
    const startCursor = await serverCursor(client);
    dockDirty = false;
    await Promise.all(["", `${DOCK_LINKS_ROOT}/`, `${DRIVE_TRANSFERS_ROOT}/`].map((prefix) => listPrefix(client, files, prefix)));
    remoteCursor = startCursor;
    return files;
  };

  const refreshRemote = async (client: BackendClient): Promise<Map<string, RemoteEntry>> => {
    if (!remote || remoteCursor === null || !changesSupported) {
      return await listRemote(client);
    }
    try {
      let cursor = remoteCursor;
      for (;;) {
        const delta = await client.call("drive.changes", {
          sinceUpdatedAt: cursor,
          limit: 500,
          includeDownloadUrls: true,
        });
        if (delta.resetRequired) {
          return await listRemote(client);
        }
        for (const del of delta.deletions) {
          remote.delete(del.path);
        }
        for (const up of delta.upserts) {
          if (syncable(up.path)) {
            remote.set(up.path, {
              updatedAt: up.updatedAt,
              size: up.sizeBytes,
              ...(up.downloadUrl ? { downloadUrl: up.downloadUrl } : {}),
              ...(up.version ? { version: up.version } : {}),
            });
          }
        }
        // The server's cursor, even when lower: it holds back past stamps written ahead of its clock.
        cursor = delta.cursor;
        if (!delta.hasMore) break;
      }
      if (dockDirty) {
        dockDirty = false;
        const prefix = `${DOCK_LINKS_ROOT}/`;
        const links = new Map<string, RemoteEntry>();
        await listPrefix(client, links, prefix);
        for (const key of remote.keys()) if (key.startsWith(prefix)) remote.delete(key);
        for (const [key, entry] of links) remote.set(key, entry);
      }
      remoteCursor = cursor;
      return remote;
    } catch (error) {
      if (isAuthError(error)) throw error;
      if (error instanceof BackendRequestError && (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST")) {
        changesSupported = false;
      }
      return await listRemote(client);
    }
  };

  /** Every path deleted from the Drive since then (with when), or null when the server can't say for that long back. */
  const deletedSince = async (client: BackendClient, since: number): Promise<Map<string, number> | null> => {
    if (!changesSupported) return null;
    const deleted = new Map<string, number>();
    for (let cursor = since; ; ) {
      const page = await client.call("drive.changes", { sinceUpdatedAt: cursor, limit: 500 });
      if (page.resetRequired) return null;
      for (const del of page.deletions) deleted.set(del.path, Math.max(del.deletedAt, deleted.get(del.path) ?? 0));
      if (!page.hasMore) return deleted;
      cursor = page.cursor;
    }
  };

  // A scan only reports what it saw. Where it couldn't look (an unreadable folder) or wouldn't (hidden,
  // junk or unsyncable names, links) it reports nothing, and nothing is concluded from that: a path is only
  // ever taken as deleted after localGap() finds it genuinely missing.
  const listLocal = async (): Promise<Map<string, LocalEntry>> => {
    const files = new Map<string, LocalEntry>();
    const skipped = (rel: string, error: unknown) => log("scan-skipped", { path: rel, error: describe(error) });
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (!rel) throw error;
        if (errorCode(error) !== "ENOENT") skipped(rel, error);
        return;
      }
      for (const entry of entries) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          const internal = rel === "" && (entry.name === DRIVE_TRANSFERS_ROOT || entry.name === DOCK_LINKS_ROOT);
          // A folder is walked only if paths inside it can be synced (the "/-" stands for anything under it).
          if (!internal && (entry.name.startsWith(".") || !segmentUsable(entry.name) || !canonicalDrivePath(`${childRel}/-`))) continue;
          await walk(path.join(dir, entry.name), childRel);
        } else if (entry.isFile() && syncable(childRel)) {
          const stat = await fs.lstat(path.join(dir, entry.name)).catch((error: unknown) => {
            if (errorCode(error) !== "ENOENT") skipped(childRel, error);
            return null;
          });
          if (stat?.isFile()) files.set(childRel, localOf(stat));
        }
      }
    };
    if (!(await sameRoot())) throw rootChanged();
    await walk(folder, "");
    return files;
  };

  const localPath = (rel: string) => path.join(folder, ...rel.split("/"));

  const realParent = async (rel: string, create: boolean): Promise<boolean> => {
    if (!(await sameRoot())) throw rootChanged();
    let dir = folder;
    for (const segment of rel.split("/").slice(0, -1)) {
      dir = path.join(dir, segment);
      const stat = await fs.lstat(dir).catch((error: unknown) => {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      });
      if (stat?.isDirectory()) continue;
      if (stat) throw new Error(`${path.relative(folder, dir)} in the Drive folder is not a real folder`);
      if (!create) return false;
      await fs.mkdir(dir).catch((error: unknown) => {
        if (errorCode(error) !== "EEXIST") throw error;
      });
      if (!(await fs.lstat(dir)).isDirectory()) throw new Error(`${path.relative(folder, dir)} in the Drive folder is not a real folder`);
    }
    return true;
  };

  // A regular file, or null only when nothing at all is at the path. Anything else there (a folder, a link,
  // a device) or an error looking throws, so no caller writes over it or takes it for an empty spot.
  const statLocal = async (rel: string): Promise<LocalEntry | null> => {
    const stat = await fs.lstat(localPath(rel)).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!stat) return null;
    if (!stat.isFile()) throw new Error(`${rel} in the Drive folder is not a regular file, so it was left alone`);
    return localOf(stat);
  };

  // Whether rel is genuinely gone from the folder: every ancestor that is there is a real folder and the
  // first missing piece is missing for certain (ENOENT). Returns that shallowest missing prefix, or null when
  // anything is in the way (a link or file where a folder was, an unreadable folder, an error, or something
  // at rel itself), since none of those mean the user deleted the file.
  const localGap = async (rel: string): Promise<{ top: string } | null> => {
    if (!(await sameRoot())) return null;
    const segments = rel.split("/");
    let dir = folder;
    for (let depth = 1; depth <= segments.length; depth += 1) {
      dir = path.join(dir, segments[depth - 1]!);
      const stat = await fs.lstat(dir).then(
        (found) => found,
        (error: unknown) => (errorCode(error) === "ENOENT" ? null : undefined),
      );
      if (stat === undefined) return null;
      if (stat === null) return { top: segments.slice(0, depth).join("/") };
      if (depth === segments.length || !stat.isDirectory()) return null;
    }
    return null;
  };
  const hashFile = async (file: string): Promise<string> => {
    const hash = createHash("sha256");
    await pipeline(createReadStream(file, { highWaterMark: 256 * 1024 }), hash);
    return hash.digest("hex");
  };

  const removeEmptyParents = async (rel: string) => {
    let dir = path.dirname(localPath(rel));
    while (dir.startsWith(folder + path.sep)) {
      try {
        await fs.rmdir(dir);
      } catch {
        return;
      }
      dir = path.dirname(dir);
    }
  };

  /**
   * Taking a file out of the Drive folder before replacing or removing it. The file is renamed into the sync's own
   * temp folder (one atomic step, so an edit saved by path lands either before it, in what was taken, or after it,
   * at an empty name that is then never overwritten), and a journal row says where it came from, so a crash before
   * it is settled puts it back on the next start. A program that keeps the file open and writes to it in place
   * after the rename still writes to the taken file; that isn't observable by path and stays a limitation.
   */
  type Claim = { id: string; file: string; rel: string; stat: LocalEntry };

  const claimAside = async (owner: string, rel: string): Promise<Claim | null> => {
    const id = randomUUID();
    const file = path.join(tmpDir, `${id}.claim`);
    db!.statements.prepare("INSERT INTO claims (id, owner, path, discard, created_at) VALUES (?, ?, ?, 0, ?)").run(id, owner, rel, Date.now());
    try {
      const before = await fs.lstat(localPath(rel));
      if (!before.isFile()) throw new Error(`${rel} in the Drive folder is not a regular file`);
      await fs.rename(localPath(rel), file);
    } catch (error) {
      dropClaim(id);
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    const stat = await fs.lstat(file);
    if (!stat.isFile()) {
      // Replaced by a folder or link between the check and the rename: give it back untouched.
      if (!(await lstatOrAbsent(localPath(rel)))) await fs.rename(file, localPath(rel));
      dropClaim(id);
      throw new Error(`${rel} in the Drive folder is not a regular file`);
    }
    return { id, file, rel, stat: localOf(stat) };
  };

  /** Only "no such file" counts as absent; any other failure to look is an error, never a free name. */
  const lstatOrAbsent = (file: string) =>
    fs.lstat(file).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });

  const dropClaim = (id: string) => db!.statements.prepare("DELETE FROM claims WHERE id = ?").run(id);
  const markDiscard = (id: string) => db!.statements.prepare("UPDATE claims SET discard = 1 WHERE id = ?").run(id);

  const discardClaim = async (claim: { id: string; file: string }) => {
    markDiscard(claim.id);
    await fs.unlink(claim.file).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
    dropClaim(claim.id);
  };

  /**
   * Puts `from` (a private file in the temp folder) at `rel` unless something is already there, returning what was
   * placed. A hard link publishes it whole in one step. Where the disk has no hard links, the file is created
   * exclusively and filled through its own handle, which is also what is measured (never a later look by name,
   * which an editor's save could have replaced); a journal row covers the fill, so after a crash part way the next
   * pass moves an incomplete file aside as a conflicted copy (its bytes are never thrown away: someone may have
   * saved into it since) and the name is downloaded again.
   */
  const placeNoClobber = async (owner: string, from: string, rel: string): Promise<LocalEntry | "unverified" | null> => {
    const target = localPath(rel);
    // Measured while the file is still private: once linked, a save at the new name changes this inode too.
    const ready = localOf(await fs.lstat(from));
    try {
      await fs.link(from, target);
      return ready;
    } catch (error) {
      if (errorCode(error) === "EEXIST") return null;
      if (!LINK_UNSUPPORTED.has(errorCode(error) ?? "")) throw error;
    }
    const source = await fs.lstat(from);
    const sourceSha = await hashFile(from);
    const id = randomUUID();
    db!.statements.prepare("INSERT INTO placing (id, owner, path, size, sha256, ino) VALUES (?, ?, ?, ?, ?, NULL)").run(id, owner, rel, source.size, sourceSha);
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(target, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
    } catch (error) {
      db!.statements.prepare("DELETE FROM placing WHERE id = ?").run(id);
      if (errorCode(error) === "EEXIST") return null;
      throw error;
    }
    try {
      db!.statements.prepare("UPDATE placing SET ino = ? WHERE id = ?").run(localOf(await handle.stat()).ino, id);
      const buffer = Buffer.allocUnsafe(256 * 1024);
      const input = await fs.open(from, "r");
      try {
        for (let at = 0; ; ) {
          const { bytesRead } = await input.read(buffer, 0, buffer.length, at);
          if (bytesRead === 0) break;
          for (let done = 0; done < bytesRead; ) done += (await handle.write(buffer, done, bytesRead - done, at + done)).bytesWritten;
          at += bytesRead;
        }
      } finally {
        await input.close().catch(() => undefined);
      }
      // The new file is visible by name while it fills, so it only counts as these bytes if reading it back through
      // the same handle gives them and nothing changed it meanwhile; otherwise the caller records nothing for it.
      const filled = localOf(await handle.stat());
      const readBack = createHash("sha256");
      for (let at = 0; ; ) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, at);
        if (bytesRead === 0) break;
        readBack.update(buffer.subarray(0, bytesRead));
        at += bytesRead;
      }
      const settled = localOf(await handle.stat());
      db!.statements.prepare("DELETE FROM placing WHERE id = ?").run(id);
      return sameEntry(filled, settled) && filled.size === source.size && readBack.digest("hex") === sourceSha ? settled : "unverified";
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  /** A fill a crash interrupted: an incomplete file there is kept as a conflicted copy, never deleted. */
  const recoverPlacing = async (owner: string): Promise<void> => {
    const rows = db!.statements.prepare("SELECT id, path, size, sha256, ino FROM placing WHERE owner = ?").all(owner) as Array<{
      id: string;
      path: string;
      size: number;
      sha256: string;
      ino: string | null;
    }>;
    for (const row of rows) {
      try {
        const now = row.ino ? await lstatOrAbsent(localPath(row.path)) : null;
        if (now?.isFile() && localOf(now).ino === row.ino) {
          const claim = await claimAside(owner, row.path);
          if (claim && claim.stat.ino === row.ino && (claim.stat.size !== Number(row.size) || (await hashFile(claim.file)) !== row.sha256)) {
            await keepAsConflictedCopy(owner, claim.file, row.path);
            dropClaim(claim.id);
            log("partial-kept", { path: row.path });
          } else if (claim) await putBack(owner, claim);
        }
        db!.statements.prepare("DELETE FROM placing WHERE id = ?").run(row.id);
      } catch (error) {
        log("placing-recover-failed", { path: row.path, error: describe(error) });
      }
    }
  };

  /** Keeps `from` as a conflicted copy beside `rel`, never replacing anything already at the copy's name. */
  const keepAsConflictedCopy = async (owner: string, from: string, rel: string): Promise<void> => {
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const copyRel = conflictCopyName(rel, deps.deviceName, Date.now(), attempt);
      if (!syncable(copyRel)) continue;
      await realParent(copyRel, true);
      const placed = await placeNoClobber(owner, from, copyRel);
      if (!placed) continue;
      // A copy that changed while it filled can't stand in for `from`, which may be the only whole copy of an
      // edit: it stays where it is (and its claim journaled) for the next pass.
      if (placed === "unverified") throw new Error(`the conflicted copy of ${rel} changed while it was being written; the original stays set aside`);
      await fs.unlink(from).catch(() => undefined);
      log("conflicted-copy", { path: rel, copy: copyRel });
      return;
    }
    throw new Error(`no free name for a conflicted copy of ${rel}`);
  };

  /** Returns a taken file to its name, or beside it as a conflicted copy when its name is taken again. */
  const putBack = async (owner: string, claim: { id: string; file: string; rel: string }): Promise<void> => {
    await realParent(claim.rel, true);
    const placed = await placeNoClobber(owner, claim.file, claim.rel);
    // Unverified: the taken file stays aside with its claim journaled, and the next pass tries again.
    if (placed === "unverified") throw new Error(`${claim.rel} changed while it was being put back; the original stays set aside`);
    if (placed) await fs.unlink(claim.file).catch(() => undefined);
    else await keepAsConflictedCopy(owner, claim.file, claim.rel);
    dropClaim(claim.id);
  };

  /**
   * Files taken aside and never settled (a crash, or a put-back that failed) go back into this owner's folder once
   * it is adopted, before the pass scans it, or are dropped when they had already been judged the synced version.
   * Another account's stay journaled until that account's folder is back.
   */
  const recoverClaims = async (owner: string): Promise<void> => {
    await recoverPlacing(owner);
    const rows = db!.statements.prepare("SELECT id, path, discard FROM claims WHERE owner = ? ORDER BY created_at").all(owner) as Array<{
      id: string;
      path: string;
      discard: number;
    }>;
    for (const row of rows) {
      // Taken aside a moment ago by work still running beside the pass (giving space back, a download on demand): that
      // work settles it. Only a claim nothing is working on (a crash's, or one left after a failure) is recovered.
      if (inFlight.has(row.path)) continue;
      const claim = { id: row.id, file: path.join(tmpDir, `${row.id}.claim`), rel: row.path };
      try {
        if (!(await lstatOrAbsent(claim.file))) dropClaim(claim.id);
        else if (Number(row.discard) === 1) await discardClaim(claim);
        else {
          await putBack(owner, claim);
          log("claim-recovered", { path: claim.rel });
        }
      } catch (error) {
        log("claim-recover-failed", { path: claim.rel, error: describe(error) });
      }
    }
  };

  /**
   * Downloads a Drive file to rel. sourceRel downloads another Drive path's bytes there (a placeholder moved here);
   * record false leaves rel unrecorded, so the next pass sends it up as a new file. makeRoom first gives back the space
   * of files not needed lately when the disk is too full for this one.
   */
  const download = async (
    client: BackendClient,
    owner: string,
    rel: string,
    entry: RemoteEntry,
    expectedLocal: LocalEntry | null,
    options: { sourceRel?: string; record?: boolean; usedAtMs?: number; makeRoom?: boolean } = {},
  ): Promise<void> => {
    const from = options.sourceRel ?? rel;
    let free = (await diskSpace(folder))?.free ?? Infinity;
    if (free - entry.size < DISK_RESERVE_BYTES && options.makeRoom) {
      await makeRoom(owner, entry.size + DISK_RESERVE_BYTES - free, new Set([rel, from]));
      free = (await diskSpace(folder))?.free ?? Infinity;
    }
    if (free - entry.size < DISK_RESERVE_BYTES) throw new Error(`not enough free disk for ${entry.size} bytes`);
    let fileUrl = entry.downloadUrl;
    let expectedSize = entry.size;
    let fileUpdatedAt: number | undefined = entry.downloadUrl ? entry.updatedAt : undefined;
    let fileVersion: string | undefined = entry.downloadUrl ? entry.version : undefined;
    let response: Response | null = null;
    if (fileUrl) {
      response = await fetchWithInactivity(fetch, fileUrl, {}, { label: `Downloading ${rel}`, idleMs: REQUEST_BUDGET_MS.transferIdle }).catch(() => null);
      if (response && !response.ok) response = null;
    }
    if (!response) {
      const file = await client.call("drive.fileUrl", { path: from });
      fileUrl = file.url;
      expectedSize = file.sizeBytes;
      fileUpdatedAt = file.updatedAt;
      fileVersion = file.updatedAt !== undefined ? file.version : undefined;
      response = await fetchWithInactivity(fetch, fileUrl, {}, { label: `Downloading ${rel}`, idleMs: REQUEST_BUDGET_MS.transferIdle });
    }
    if (!response.ok || !response.body) throw new Error(`download failed (${response.status})`);
    const temporary = path.join(tmpDir, `${randomUUID()}.part`);
    const hash = createHash("sha256");
    let size = 0;
    let endPlacement = () => {};
    const placement = new Promise<void>((resolve) => (endPlacement = resolve));
    try {
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.byteLength;
            hash.update(chunk);
            callback(null, chunk);
          },
        }),
        createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      );
      if (size !== expectedSize) throw new Error(`received ${size} bytes but the Drive records ${expectedSize}`);
      const sha256 = hash.digest("hex");
      // The bytes are the revision the url was signed for. A server that names it says so; with one that doesn't, they
      // are the listed revision only if the path still holds it now (revision stamps never repeat).
      let stamp = fileUpdatedAt;
      if (stamp === undefined) {
        const page = await client.call("drive.list", { prefix: from, order: "path", limit: 1 });
        const current = page.files[0];
        if (current?.path !== from || current.updatedAt !== entry.updatedAt || current.sizeBytes !== size) {
          remoteDirty = true;
          again = true;
          return;
        }
        stamp = entry.updatedAt;
        fileVersion = entry.version;
      }
      placements.add(placement);
      // One opened on demand can finish after the folder was handed to another account: it isn't put into that one.
      if (handingOver || !(await sameRoot()) || meta("folder_owner") !== owner) throw new AccountChanged();
      await realParent(rel, true);
      await fs.chmod(temporary, 0o644).catch(() => undefined);
      // What is at the name now is judged only after it is taken aside, so an edit saved meanwhile is never
      // mistaken for the synced version: the version this computer last synced, or bytes equal to the download,
      // are dropped; anything else is kept as a conflicted copy.
      const claim = await claimAside(owner, rel);
      let superseded: Claim | null = null;
      let placed: LocalEntry | "unverified" | null;
      try {
        if (claim) {
          const known = expectedLocal !== null && sameEntry(claim.stat, expectedLocal);
          if (!known) await releaseWritten(owner, claim);
          if (known || (claim.stat.size === size && (await hashFile(claim.file)) === sha256)) {
            markDiscard(claim.id);
            superseded = claim;
          } else {
            await keepAsConflictedCopy(owner, claim.file, rel);
            dropClaim(claim.id);
          }
        }
        placed = await placeNoClobber(owner, temporary, rel);
      } catch (error) {
        if (claim) await putBack(owner, claim).catch(() => undefined);
        throw error;
      }
      if (superseded) await discardClaim(superseded);
      if (!placed || placed === "unverified") {
        log("download-deferred", { path: rel, reason: placed ? "the file changed while it was being written" : "a new file was saved at this name meanwhile" });
        again = true;
        return;
      }
      counts.downloaded += 1;
      if (options.record === false) return;
      remote?.set(rel, { updatedAt: stamp, size, ...(fileVersion ? { version: fileVersion } : {}) });
      const before = baseOf(owner, rel);
      putBase(
        owner,
        rel,
        { remoteUpdatedAt: stamp, size, sha256, localMtimeMs: placed.mtimeMs, localIno: placed.ino },
        { online: false, origin: before?.origin || "there", ...(options.usedAtMs !== undefined ? { usedAtMs: options.usedAtMs } : {}) },
      );
    } finally {
      placements.delete(placement);
      endPlacement();
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  };

  /** Until the Drive's version has its name again, a missing online-only file is still to come, not deleted here. */
  const forgetRevision = (owner: string, rel: string) =>
    db!.statements.prepare("UPDATE base SET remote_updated_at = 0 WHERE owner = ? AND path = ? AND online = 1").run(owner, rel);
  /** Before what stood at an online-only file's name is kept as a copy: the name waits for the original, and the copy can be read. */
  const releaseWritten = async (owner: string, claim: Claim): Promise<void> => {
    if (!baseOf(owner, claim.rel)?.online) return;
    forgetRevision(owner, claim.rel);
    if (WINDOWS) await runQuiet(path.join(SYSTEM32, "icacls.exe"), [claim.file, "/remove:d", "*S-1-1-0"]).catch(() => undefined);
    else if (claim.stat.placeholder) await fs.chmod(claim.file, 0o644);
  };

  // What files standing at online-only names were found to hold (null while one is read), one read at a time beside the
  // passes and only again once the file or its rights change (ctimeMs).
  const standingHolds = new Map<string, { holds: Holds; ctimeMs: number | undefined } | null>();
  const holdsKey = (rel: string, entry: LocalEntry) => `${rel}\0${entry.ino}:${entry.size}:${entry.mtimeMs}`;
  let reading: Promise<void> = Promise.resolve();
  const knownHolds = (rel: string, entry: LocalEntry): Holds | null => {
    const known = standingHolds.get(holdsKey(rel, entry));
    return known && known.ctimeMs === entry.ctimeMs ? known.holds : null;
  };
  const holdsAt = (owner: string, rel: string, entry: LocalEntry, base: BaseRow): Holds | null => {
    const key = holdsKey(rel, entry);
    if (standingHolds.get(key) !== null && !knownHolds(rel, entry)) {
      standingHolds.set(key, null);
      reading = reading.then(async () => {
        if (stopped) return;
        const mayClose = () => !WINDOWS && !stopped && sameNumber(entry, base) && entry.size === base.size && (entry.placeholder || remote?.has(rel) === true) && baseOf(owner, rel)?.localIno === base.localIno;
        try {
          const found = await holdsOf(localPath(rel), entry, mayClose, !sameNumber(entry, base) && entry.size < base.size).catch(async (error: unknown) => {
            // The placeholder, added to behind its block.
            const holds: Holds = !WINDOWS && entry.placeholder ? "unread" : "gaps";
            if (sameNumber(entry, base) && ["EPERM", "EACCES"].includes(errorCode(error) ?? "")) return { holds, ctimeMs: (await statLocal(rel))?.ctimeMs };
            throw error;
          });
          if (found) standingHolds.set(key, found);
          else standingHolds.delete(key);
          if (found?.holds === "zeros") log("online-only-zeros", mayClose() ? {} : { kept: "it is empty or holds only zeros, so it stays here and isn't sent up" });
          // Closed again, with the time from before that: a write still to come through an open handle shows by a later one.
          const now = found?.holds === "zeros" && mayClose() ? baseOf(owner, rel) : null;
          if (now?.online) putBase(owner, rel, { ...now, localMtimeMs: entry.mtimeMs, localIno: entry.ino }, { online: true });
          schedule();
        } catch (error) {
          standingHolds.delete(key);
          if (!stopped) failed(rel, error);
        }
      });
    }
    return knownHolds(rel, entry);
  };
  /**
   * Whether a file at an online-only name may replace the original in the Drive: never the placeholder itself, and another
   * file only once it was read and holds something; one of at least its size only without gaps (an app can save the
   * placeholder's zeros as a new file).
   */
  const mayReplace = (rel: string, entry: LocalEntry, base: BaseRow): boolean => {
    const holds = sameNumber(entry, base) ? null : knownHolds(rel, entry);
    return holds === "whole" || (holds === "gaps" && entry.size < base.size);
  };

  /** Runs fn for one path once nothing else outside a pass's jobs is working on it. */
  const withPath = async <T>(rel: string, fn: () => Promise<T>): Promise<T> => {
    for (let held = inFlight.get(rel); held; held = inFlight.get(rel)) await held.catch(() => undefined);
    const work = fn();
    const marker = work.finally(() => {
      if (inFlight.get(rel) === marker) inFlight.delete(rel);
    });
    // The caller gets work's failure; the marker only tells others when the path is free.
    marker.catch(() => undefined);
    inFlight.set(rel, marker);
    return await work;
  };

  /**
   * Whether this folder's disk records when a file is read (its access time), so use by any app counts, or null until
   * found out. Mounted noatime, or Windows with last-access updates off, it doesn't: then nothing here can tell that an
   * app opened a file, so files stay here by use and age and give their space back only when the disk runs low.
   */
  let atimeTracked: boolean | null = null;
  let atimeProbedAt = 0;
  const probeAtime = async (): Promise<void> => {
    if (Date.now() - atimeProbedAt < ATIME_PROBE_EVERY_MS) return;
    atimeProbedAt = Date.now();
    const probe = path.join(folder, `.stella-atime-probe-${randomUUID()}`);
    try {
      await fs.writeFile(probe, "atime", { flag: "wx" });
      // Read and written three days ago: a disk that keeps access times (relatime included) moves it to now on a read.
      const past = new Date(Date.now() - 3 * DAY_MS);
      await fs.utimes(probe, past, past);
      await fs.readFile(probe);
      const seen = (await fs.stat(probe)).atimeMs;
      const tracked = seen > Date.now() - DAY_MS;
      if (tracked !== atimeTracked) log("access-times", { tracked });
      atimeTracked = tracked;
    } catch (error) {
      log("access-times", { error: describe(error) });
      // Unknown counts as not seen (nothing is given back by age meanwhile); the next pass asks again.
      atimeTracked ??= false;
      atimeProbedAt = 0;
    } finally {
      await fs.rm(probe, { force: true }).catch(() => undefined);
    }
  };
  // Keep only the latest scan's eviction ordering hints, not a second copy of the listing.
  let scannedOwner = "";
  const scannedAccess = new Map<string, number>();
  // Other apps' reads are already recorded by the filesystem. Use the asynchronously scanned
  // timestamps directly, never a SQLite commit per path. In particular, clamping a future atime
  // to Date.now() and persisting it would make every scan look like thousands of new reads.
  // Only Stella's explicit uses need separate storage. Re-stat before eviction below.
  const lastUsed = (base: BaseRow, entry?: LocalEntry): number => Math.max(
    base.usedAtMs,
    base.origin === "here" ? base.localMtimeMs : 0,
    atimeTracked && !entry?.placeholder ? entry?.atimeMs ?? 0 : 0,
  );
  const keepWindow = (base: BaseRow): number => (base.origin === "here" ? KEEP_MADE_HERE_MS : KEEP_USED_MS);

  /** Whether a Drive file's bytes should be on this computer rather than only online. */
  const wantLocal = (owner: string, rel: string, size: number, base: BaseRow | null, now: number, local?: LocalEntry | null): boolean => {
    if (!onDemandOn() || size <= KEEP_SMALL_BYTES) return true;
    if (base?.pinned || keptFolderOf(owner, rel) !== null) return true;
    if (!base) return false;
    if (base.online) return base.restore;
    // Use by other apps can't be seen on this disk: a file that is here stays (and takes new versions) as before.
    if (atimeTracked === false) return true;
    return now - lastUsed(base, local ?? undefined) < keepWindow(base);
  };

  /**
   * A placeholder for a file of `size` bytes: a file with no permissions at all, so nothing reads it by mistake (a
   * read fails instead of giving wrong bytes) while it still shows in the folder at its full size. It is sparse, so it
   * takes no space; on a disk without sparse files it is empty instead.
   */
  const placePlaceholder = async (rel: string, size: number, mtimeMs: number): Promise<LocalEntry | null> => {
    const target = localPath(rel);
    const when = new Date(mtimeMs > 0 && mtimeMs < Date.now() + DAY_MS ? mtimeMs : Date.now());
    const fill = async (handle: Awaited<ReturnType<typeof fs.open>>) => {
      if (size > 0) await handle.truncate(size);
      if (Number((await handle.stat()).blocks) * 512 > PLACEHOLDER_MAX_ALLOCATED) await handle.truncate(0);
    };
    const made = path.join(tmpDir, `${randomUUID()}.placeholder`);
    const handle = await fs.open(made, "wx", 0o600);
    try {
      if (!WINDOWS) await fill(handle);
    } finally {
      await handle.close().catch(() => undefined);
    }
    try {
      if (WINDOWS) await windowsPlaceholder(made, size, when);
      else {
        await fs.utimes(made, when, when).catch(() => undefined);
        await fs.chmod(made, 0o000);
      }
      const ready = localOf(await fs.lstat(made));
      try {
        await fs.link(made, target);
        return ready;
      } catch (error) {
        if (errorCode(error) === "EEXIST") return null;
        if (!LINK_UNSUPPORTED.has(errorCode(error) ?? "")) throw error;
      }
      // No hard links on this disk: made in place, exclusively, so nothing already at the name is touched.
      let direct: Awaited<ReturnType<typeof fs.open>>;
      try {
        direct = await fs.open(target, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
      } catch (error) {
        if (errorCode(error) === "EEXIST") return null;
        throw error;
      }
      if (WINDOWS) {
        await direct.close().catch(() => undefined);
        try {
          await windowsPlaceholder(target, size, when);
        } catch (error) {
          // Never leave a readable file of zeros at the name: an unfinished placeholder goes.
          await fs.rm(target, { force: true }).catch(() => undefined);
          throw error;
        }
        return localOf(await fs.lstat(target));
      }
      try {
        await fill(direct);
        await direct.chmod(0o000);
        await direct.utimes(when, when).catch(() => undefined);
        return localOf(await direct.stat());
      } finally {
        await direct.close().catch(() => undefined);
      }
    } finally {
      await fs.rm(made, { force: true }).catch(() => undefined);
    }
  };

  /**
   * Leaves a placeholder for the Drive's version of rel instead of its bytes. What is at the name is judged once taken
   * aside, as for a download: the version this computer synced is dropped (the Drive holds it), anything else is kept
   * as a conflicted copy.
   */
  const installPlaceholder = async (owner: string, rel: string, entry: RemoteEntry, expectedLocal: LocalEntry | null): Promise<void> => {
    await realParent(rel, true);
    const claim = await claimAside(owner, rel);
    let superseded: Claim | null = null;
    let placed: LocalEntry | null;
    try {
      if (claim) {
        if (expectedLocal !== null && sameEntry(claim.stat, expectedLocal)) {
          markDiscard(claim.id);
          superseded = claim;
        } else {
          await releaseWritten(owner, claim);
          await keepAsConflictedCopy(owner, claim.file, rel);
          dropClaim(claim.id);
        }
      }
      placed = await placePlaceholder(rel, entry.size, entry.updatedAt);
    } catch (error) {
      if (claim) await putBack(owner, claim).catch(() => undefined);
      throw error;
    }
    if (superseded) await discardClaim(superseded);
    if (!placed) {
      log("placeholder-deferred", { path: rel, reason: "a new file was saved at this name meanwhile" });
      again = true;
      return;
    }
    remote?.set(rel, { updatedAt: entry.updatedAt, size: entry.size, ...(entry.version ? { version: entry.version } : {}) });
    const before = baseOf(owner, rel);
    putBase(
      owner,
      rel,
      { remoteUpdatedAt: entry.updatedAt, size: entry.size, sha256: "", localMtimeMs: placed.mtimeMs, localIno: placed.ino },
      { online: true, origin: before?.origin || "there" },
    );
    counts.placeholders += 1;
  };

  /**
   * Gives a synced file's space back, leaving a placeholder. Only a file whose bytes are proven to be the version the
   * Drive holds now (same revision, unchanged here, same hash as when it synced) goes; anything else stays. Returns the
   * bytes freed.
   */
  const evictOne = async (owner: string, rel: string, idleMs?: number): Promise<number> => {
    const base = baseOf(owner, rel);
    const listed = remote?.get(rel);
    if (!base || base.online || !base.sha256) return 0;
    if (!listed || listed.updatedAt !== base.remoteUpdatedAt || listed.size !== base.size) return 0;
    if (!(await realParent(rel, false))) return 0;
    const now = await statLocal(rel).catch(() => null);
    if (!now || now.placeholder || !sameLocal(now, base) || now.size !== base.size) return 0;
    // Opened by some app since the last pass counted it: it is needed, not idle (an explicit give-back has no idleMs).
    if (idleMs !== undefined && Date.now() - lastUsed(base, now) < idleMs) return 0;
    // Hashed in place, so the file stays readable while it is checked; it is only taken aside once proven.
    if ((await hashFile(localPath(rel))) !== base.sha256) {
      log("evict-skipped", { path: rel, reason: "its bytes differ from the synced version" });
      return 0;
    }
    // From here to the end like a download putting its file away: not while, or after, the folder goes to another account.
    let endPlacement = () => {};
    const placement = new Promise<void>((resolve) => (endPlacement = resolve));
    placements.add(placement);
    try {
      if (handingOver || !(await sameRoot()) || meta("folder_owner") !== owner) return 0;
      const claim = await claimAside(owner, rel);
      if (!claim) return 0;
      let placed: LocalEntry | null;
      try {
        if (!sameLocal(claim.stat, base)) {
          await putBack(owner, claim);
          return 0;
        }
        placed = await placePlaceholder(rel, base.size, base.remoteUpdatedAt);
      } catch (error) {
        await putBack(owner, claim).catch(() => undefined);
        throw error;
      }
      // The taken bytes are the Drive's current version, proven above, so they can go whether or not the placeholder
      // got the name (a file saved there meanwhile is a new local version, which the next pass sends up).
      await discardClaim(claim);
      if (placed) putBase(owner, rel, { ...base, localMtimeMs: placed.mtimeMs, localIno: placed.ino }, { online: true });
      counts.freed += 1;
      return base.size;
    } finally {
      placements.delete(placement);
      endPlacement();
    }
  };

  /**
   * The synced files that could give their space back now, least recently needed first. keepMs is how recently a file
   * must have been needed to stay; null uses each file's own window (made here or not).
   */
  const evictionCandidates = (owner: string, now: number, keepMs: number | null, exclude?: Set<string>): Array<{ rel: string; size: number; idle: number }> => {
    const found: Array<{ rel: string; size: number; used: number; idle: number }> = [];
    // By each file's own window only where use by any app can be seen; when the disk is low (keepMs), also elsewhere.
    if (keepMs === null && atimeTracked !== true) return [];
    for (const [rel, base] of allBases(owner)) {
      if (base.online || base.pinned || !base.sha256 || base.size <= KEEP_SMALL_BYTES || inFlight.has(rel) || exclude?.has(rel)) continue;
      if (keptFolderOf(owner, rel) !== null) continue;
      const listed = remote?.get(rel);
      if (!listed || listed.updatedAt !== base.remoteUpdatedAt) continue;
      if (base.origin === "") {
        // Synced before this computer kept track: a file sent up from here was written before the Drive stamped it,
        // one downloaded here was written after.
        const origin = base.localMtimeMs < base.remoteUpdatedAt ? "here" : "there";
        db!.statements.prepare("UPDATE base SET origin = ? WHERE owner = ? AND path = ?").run(origin, owner, rel);
        base.origin = origin;
      }
      const used = Math.max(lastUsed(base), scannedOwner === owner && atimeTracked ? scannedAccess.get(rel) ?? 0 : 0);
      const idle = keepMs ?? keepWindow(base);
      if (now - used >= idle) found.push({ rel, size: base.size, used, idle });
    }
    return found.sort((a, b) => a.used - b.used).map(({ rel, size, idle }) => ({ rel, size, idle }));
  };

  /** Gives back the space of files not needed lately (or, when the disk is low, not needed today). */
  const runEviction = async (owner: string): Promise<void> => {
    const now = Date.now();
    const space = await diskSpace(folder);
    const low = space !== null && space.free < lowSpaceLine(space.total);
    if (!low && now - lastEvictionAt < EVICT_EVERY_MS) return;
    lastEvictionAt = now;
    let freedBytes = 0;
    let files = 0;
    const regular = evictionCandidates(owner, now, null);
    const pressured = low ? evictionCandidates(owner, now, KEEP_UNDER_PRESSURE_MS, new Set(regular.map((c) => c.rel))) : [];
    const need = low && space ? lowSpaceLine(space.total) - space.free : 0;
    for (const [index, candidate] of [...regular, ...pressured].entries()) {
      if (stopped || session?.key !== owner) break;
      if (index >= regular.length && freedBytes >= need) break;
      try {
        const freed = await withPath(candidate.rel, () => evictOne(owner, candidate.rel, candidate.idle));
        if (freed > 0) {
          freedBytes += freed;
          files += 1;
        }
      } catch (error) {
        log("evict-failed", { path: candidate.rel, error: describe(error) });
      }
    }
    if (files > 0) log("space-freed", { files, bytes: freedBytes, lowSpace: low });
  };

  /** Frees at least `bytes` (when it can) from files not needed today, for a download that doesn't fit. */
  const makeRoom = async (owner: string, bytes: number, exclude: Set<string>): Promise<void> => {
    let freedBytes = 0;
    for (const candidate of evictionCandidates(owner, Date.now(), KEEP_UNDER_PRESSURE_MS, exclude)) {
      if (freedBytes >= bytes) break;
      freedBytes += await withPath(candidate.rel, () => evictOne(owner, candidate.rel, candidate.idle)).catch(() => 0);
    }
    if (freedBytes > 0) log("space-freed", { bytes: freedBytes, forDownload: true });
  };

  const kickEviction = (owner: string) => {
    if (evicting || !onDemandOn()) return;
    evicting = runEviction(owner)
      .catch((error) => log("evict-failed", { error: describe(error) }))
      .finally(() => {
        evicting = null;
      });
  };

  const relOf = (given: string): string | null => {
    const absolute = path.isAbsolute(given) ? path.resolve(given) : path.resolve(folder, given);
    if (!absolute.startsWith(folder + path.sep)) return null;
    const rel = absolute.slice(folder.length + 1).split(path.sep).join("/");
    return syncable(rel) ? rel : null;
  };
  const currentOwner = (): string | null => session?.key ?? (db ? meta("folder_owner") : null);

  const ensureOne = async (rel: string): Promise<DriveLocalResult> => {
    const owner = currentOwner();
    const active = session;
    if (!db || !owner) return { path: rel, state: "failed", offline: false, error: "Stella Drive isn't syncing on this computer yet" };
    return await withPath(rel, async () => {
      const base = baseOf(owner, rel);
      const here = await statLocal(rel).catch(() => null);
      if (!base?.online) {
        if (base) setUsed(owner, rel, Date.now());
        return { path: rel, state: here || base ? "local" : "not-in-drive" };
      }
      // Deleted here meanwhile: the next pass sends that delete to the Drive, so it isn't brought back.
      if (!here) return { path: rel, state: "not-in-drive" };
      if (openedUp(here, base) && !sameLocal(here, base)) return { path: rel, state: "local" };
      if (!active || active.key !== owner) {
        return { path: rel, state: "failed", offline: true, error: "this computer isn't connected to Stella Drive right now" };
      }
      try {
        await download(active.client, owner, rel, { updatedAt: base.remoteUpdatedAt, size: base.size }, here, { usedAtMs: Date.now(), makeRoom: true });
      } catch (error) {
        const offline = looksOffline(error);
        log("on-demand-failed", { path: rel, offline, error: describe(error) });
        return { path: rel, state: "failed", offline, error: offline ? "this computer can't reach Stella Drive right now" : describe(error) };
      }
      const after = baseOf(owner, rel);
      if (after && !after.online) {
        log("on-demand", { path: rel, bytes: after.size });
        return { path: rel, state: "downloaded" };
      }
      return { path: rel, state: "failed", offline: false, error: "the file changed while it was downloading; try again" };
    });
  };

  const onDemandApi: DriveOnDemand = {
    ensureLocal: async (paths, options) => {
      const rels = [...new Set(paths.map((given) => relOf(given) ?? given))];
      const results: DriveLocalResult[] = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, rels.length) }, async () => {
          while (next < rels.length && !options?.signal?.aborted) {
            const given = rels[next++]!;
            results.push(syncable(given) ? await ensureOne(given) : { path: given, state: "not-in-drive" });
          }
        }),
      );
      if (results.some((result) => result.state === "downloaded")) schedule();
      return results;
    },
    isOnlineOnly: (given) => {
      const owner = currentOwner();
      const rel = relOf(given);
      return Boolean(owner && rel && baseOf(owner, rel)?.online);
    },
    onlineOnlyPaths: () => {
      const owner = currentOwner();
      if (!db || !owner) return [];
      return listed(owner, "online", () =>
        (db!.statements.prepare("SELECT path FROM base WHERE owner = ? AND online = 1").all(owner) as Array<{ path: string }>).map((row) => row.path));
    },
    keptPaths: () => {
      const owner = currentOwner();
      if (!db || !owner) return [];
      return listed(owner, "kept", () =>
        (db!.statements.prepare("SELECT path FROM base WHERE owner = ? AND online = 0 AND size > ?").all(owner, KEEP_SMALL_BYTES) as Array<{ path: string }>).map((row) => row.path));
    },
    markUsed: (paths) => {
      const owner = currentOwner();
      if (!db || !owner) return;
      const now = Date.now();
      const rels = paths.map(relOf).filter((rel): rel is string => rel !== null);
      if (rels.length === 1) setUsed(owner, rels[0]!, now);
      else if (rels.length > 1) {
        db.statements.prepare("UPDATE base SET used_at = MAX(used_at, ?) WHERE owner = ? AND path IN (SELECT value FROM json_each(?))")
          .run(now, owner, JSON.stringify(rels));
      }
    },
    setPinned: async (paths, pinned) => {
      const owner = currentOwner();
      if (!db || !owner) return;
      const files: string[] = [];
      const folders: string[] = [];
      for (const given of paths) {
        const folderish = given.endsWith("/");
        const rel = relOf(folderish ? given.replace(/\/+$/, "") : given);
        if (rel) (folderish ? folders : files).push(rel);
      }
      if (pinned) {
        for (const rel of files) setPinnedRow(owner, rel, true);
        for (const dir of folders) keepFolder(owner, dir);
        // The next pass downloads what is kept and only online here (and keeps trying while it can't).
        schedule();
        return;
      }
      const released = new Set(files);
      for (const rel of files) setPinnedRow(owner, rel, false);
      for (const dir of folders) {
        releaseFolder(owner, dir);
        for (const [rel, base] of basesUnder(owner, dir)) {
          if (base.pinned) setPinnedRow(owner, rel, false);
          released.add(rel);
        }
      }
      if (!onDemandOn() || released.size === 0) return;
      // Let go: what isn't needed here by the usual rules (used lately, made here lately) goes back to the cloud now.
      for (const candidate of evictionCandidates(owner, Date.now(), null)) {
        if (stopped || !released.has(candidate.rel)) continue;
        await withPath(candidate.rel, () => evictOne(owner, candidate.rel, candidate.idle)).catch((error: unknown) => {
          log("evict-failed", { path: candidate.rel, error: describe(error) });
          return 0;
        });
      }
    },
    keepState: (paths) => {
      const owner = currentOwner();
      const onDemand = onDemandKnown(owner);
      // Not known yet (the runtime has just started or woken): the first pass finds out, and the caller asks again.
      if (onDemand === null) {
        schedule();
        return { onDemand: false, states: [], pending: true };
      }
      const states: DriveKeepState[] = [];
      for (const given of paths) {
        const folderish = given.endsWith("/");
        const rel = relOf(folderish ? given.replace(/\/+$/, "") : given);
        if (!db || !owner || !rel) {
          states.push({ path: given, kept: false, keptBy: null, local: null });
          continue;
        }
        const own = folderish ? keptFolders(owner).has(rel) : Boolean(baseOf(owner, rel)?.pinned);
        const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
        const by = own || !parent ? null : keptFolderOf(owner, parent);
        let local: boolean | null;
        if (folderish) {
          const inside = basesUnder(owner, rel);
          local = inside.length === 0 ? null : inside.every(([, base]) => !base.online);
        } else {
          const base = baseOf(owner, rel);
          local = base ? !base.online : null;
        }
        states.push({ path: given, kept: own || by !== null, keptBy: by === null ? null : `${by}/`, local });
      }
      return { onDemand, states };
    },
    freeUp: async (paths) => {
      const owner = currentOwner();
      if (!db || !owner || !onDemandOn()) return { freed: 0, bytes: 0 };
      let freed = 0;
      let bytes = 0;
      for (const rel of paths.map(relOf).filter((rel): rel is string => rel !== null)) {
        // A file in a kept folder stays: the folder brings it straight back.
        if (keptFolderOf(owner, rel) !== null) continue;
        setPinnedRow(owner, rel, false);
        const gone = await withPath(rel, () => evictOne(owner, rel)).catch((error: unknown) => {
          log("evict-failed", { path: rel, error: describe(error) });
          return 0;
        });
        if (gone > 0) {
          freed += 1;
          bytes += gone;
        }
      }
      return { freed, bytes };
    },
  };
  const upload = async (
    client: BackendClient,
    owner: string,
    rel: string,
    local: LocalEntry,
    base: BaseRow | null,
    replace: boolean,
  ): Promise<"done" | "unsettled" | "conflict"> => {
    // Whatever planned it: an online-only original is replaced only by a file known to be whole.
    const kept = replace ? baseOf(owner, rel) : null;
    if (kept?.online && !mayReplace(rel, local, kept)) return "unsettled";
    const source = localPath(rel);
    const staging = path.join(tmpDir, `${randomUUID()}.stage`);
    const prepare = (sizeBytes: number) =>
      client.call("drive.prepareUpload", { path: rel, sizeBytes, contentType: contentTypeFor(rel), ...(replace ? {} : { ifAbsent: true }) });
    try {
      // The Drive is asked before a large file is read and copied: one it won't take (over the plan's limit, a full
      // Drive) costs a small request each time it is tried, not a copy of the whole file.
      const early = local.size >= ASK_FIRST_BYTES && !(replace && base && base.size === local.size) ? await prepare(local.size) : null;
      const hash = createHash("sha256");
      let size = 0;
      await pipeline(
        createReadStream(source, { highWaterMark: 256 * 1024 }),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.byteLength;
            hash.update(chunk);
            callback(null, chunk);
          },
        }),
        createWriteStream(staging, { flags: "wx", mode: 0o600 }),
      );
      const after = await statLocal(rel);
      if (!after || after.size !== size || after.mtimeMs !== local.mtimeMs || after.ino !== local.ino) return "unsettled";
      const sha256 = hash.digest("hex");
      if (replace && base && base.sha256 === sha256 && base.size === size) {
        putBase(owner, rel, { ...base, localMtimeMs: after.mtimeMs, localIno: after.ino }, { online: false });
        return "done";
      }
      if (replace && Date.now() < replaceUnguardedUntil) throw new UploadHeld();
      const contentType = contentTypeFor(rel);
      let record: DriveFinalizeResult | null = null;
      if (!early && directPutSupported && size <= DRIVE_DIRECT_PUT_MAX_BYTES) {
        const directBody = size === 0 ? new Uint8Array(0) : await openAsBlob(staging, { type: contentType });
        // Read right before sending, with nothing awaited in between: a file only ever goes out with its own account's
        // sign-in, to its own server.
        const auth = deps.getAuth();
        if (!auth || ownerKeyOf(auth.owner) !== owner || auth.baseUrl !== session?.baseUrl) throw new AccountChanged();
        const meta = {
          path: rel,
          sizeBytes: size,
          contentType,
          source: "agent",
          ...(replace ? {} : { ifAbsent: true }),
          ...(replace && base ? { expectedUpdatedAt: base.remoteUpdatedAt } : {}),
        };
        const directResp = await fetchWithInactivity(
          fetch,
          `${auth.baseUrl.replace(/\/+$/u, "")}${DRIVE_DIRECT_PUT_PATH}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${auth.authToken}`,
              "content-type": contentType,
              "x-stella-drive-meta": JSON.stringify(meta),
            },
            body: directBody,
          },
          { label: `Uploading ${rel}`, idleMs: REQUEST_BUDGET_MS.transferIdle },
        ).catch(() => null);
        if (directResp) {
          if (directResp.status === 404 || directResp.status === 405) {
            directPutSupported = false;
          } else {
            const payload = (await directResp.json().catch(() => null)) as
              | { ok: true; value: DriveFinalizeResult }
              | { ok: false; error: { code?: string; message?: string; reason?: string } }
              | null;
            if (payload && payload.ok) {
              record = payload.value;
            } else if (payload && !payload.ok) {
              if (payload.error?.reason === "drive_version_mismatch") return "conflict";
              throw new BackendRequestError({
                code: (payload.error?.code as BackendRequestError["code"]) ?? "INTERNAL",
                message: payload.error?.message ?? `upload failed (${directResp.status})`,
                retryable: directResp.status >= 500,
                ...(payload.error?.reason ? { reason: payload.error.reason } : {}),
              });
            }
          }
        }
      }
      if (!record) {
        const prepared = early ?? (await prepare(size));
        const body = size === 0 ? new Uint8Array(0) : await openAsBlob(staging, { type: prepared.contentType });
        const response = await putSignedUpload({ url: prepared.uploadUrl, contentType: prepared.contentType, body, label: `Uploading ${rel}` });
        if (!response.ok) throw new Error(`upload failed (${response.status})`);
        try {
          record = await client.call("drive.finalizeUpload", {
            path: prepared.path,
            uploadId: prepared.uploadId,
            contentType: prepared.contentType,
            source: "agent",
            ...(replace ? {} : { ifAbsent: true }),
            ...(replace && base ? { expectedUpdatedAt: base.remoteUpdatedAt } : {}),
          });
        } catch (error) {
          // A server without compare-and-replace can't tell whether the file changed after it was listed, and no
          // check made from here before an unguarded replace closes that gap. Hold the edit on this computer
          // (backing off) until the server takes the guard; nothing in the Drive is replaced meanwhile.
          if (!(replace && base && oldServerRefused(error, "expectedUpdatedAt"))) throw error;
          replaceUnguardedUntil = Date.now() + RETRY_MAX_MS;
          throw new UploadHeld();
        }
      }
      if (record.keptExisting) return "conflict";
      // The cursor stays: another device's write committed before this one may not have been fetched yet.
      remote?.set(rel, { updatedAt: record.updatedAt, size: record.sizeBytes });
      putBase(
        owner,
        rel,
        { remoteUpdatedAt: record.updatedAt, size, sha256, localMtimeMs: after.mtimeMs, localIno: after.ino },
        { online: false, origin: "here", usedAtMs: Math.max(base?.usedAtMs ?? 0, after.mtimeMs) },
      );
      counts.uploaded += 1;
      return "done";
    } catch (error) {
      if (isVersionMismatch(error)) return "conflict";
      throw error;
    } finally {
      await fs.rm(staging, { force: true }).catch(() => undefined);
    }
  };

  const removeLocal = async (owner: string, rel: string, base: BaseEntry): Promise<void> => {
    const now = (await realParent(rel, false)) ? await statLocal(rel) : null;
    if (now && !sameLocal(now, base)) return;
    if (now) {
      // Judge the file only once it is taken aside: an edit saved after the check above is put back, not removed.
      const claim = await claimAside(owner, rel);
      if (claim && !sameLocal(claim.stat, base)) {
        await putBack(owner, claim);
        again = true;
        return;
      }
      if (claim) await discardClaim(claim);
    }
    dropBase(owner, rel);
    await removeEmptyParents(rel);
    counts.removed += 1;
  };

  /**
   * The delete of a moved file's old name (servers without drive.move) isn't a delete the person made: once its new name
   * is in the Drive, its Recently deleted entry goes too. What the old name held at that revision is what the move took
   * along (changed since only as a file edited in place would be), so nothing is lost.
   */
  const forgetMovedEntries = async (client: BackendClient, owner: string, rels: string[], entries: Array<{ id: string }>) => {
    if (entries.length === 0 || !rels.every((rel) => movedTo.has(rel) && baseOf(owner, movedTo.get(rel)!) !== null)) return;
    try {
      await client.call("drive.deleteForever", { ids: entries.map((entry) => entry.id) });
      for (const rel of rels) log("move-finished", { path: movedTo.get(rel), from: rel });
    } catch (error) {
      log("move-trash-kept", { paths: rels.slice(0, 5), error: describe(error) });
    }
    for (const rel of rels) movedTo.delete(rel);
  };

  const trashRemote = async (client: BackendClient, owner: string, rel: string, base: BaseEntry): Promise<"done" | "conflict"> => {
    try {
      const { entries } = await client.call("drive.moveToTrash", { paths: [rel], exact: true, expectedUpdatedAt: base.remoteUpdatedAt });
      if (movedTo.has(rel)) await forgetMovedEntries(client, owner, [rel], entries);
    } catch (error) {
      if (isVersionMismatch(error)) return "conflict";
      throw error;
    }
    remote?.delete(rel);
    dropBase(owner, rel);
    counts.trashed += 1;
    return "done";
  };

  /**
   * A folder deleted here goes to Recently deleted as one folder entry, holding exactly the files this computer
   * synced, and only while every one of them is still at the revision it synced: the server checks and moves them
   * in one commit (expectedFiles), and leaves anything else saved in that folder meanwhile where it is. A folder
   * with more files than one call may name (by count or by request size) becomes one entry per batch.
   * "unsupported" is a server without the check.
   */
  const trashRemoteFolder = async (
    client: BackendClient,
    owner: string,
    dir: string,
    rels: string[],
    bases: Map<string, BaseEntry>,
  ): Promise<"done" | "conflict" | "unsupported"> => {
    const batches: Array<Array<{ path: string; updatedAt: number }>> = [];
    let bytes = 0;
    for (const rel of [...rels].sort()) {
      const file = { path: rel, updatedAt: bases.get(rel)!.remoteUpdatedAt };
      const size = Buffer.byteLength(JSON.stringify(file)) + 1;
      const last = batches.at(-1);
      if (!last || last.length >= DRIVE_FOLDER_TRASH_MAX_FILES || bytes + size > DRIVE_FOLDER_TRASH_MAX_BYTES) {
        batches.push([file]);
        bytes = size;
      } else {
        last.push(file);
        bytes += size;
      }
    }
    for (const [index, expectedFiles] of batches.entries()) {
      const batch = expectedFiles.map((file) => file.path);
      try {
        const { entries } = await client.call("drive.moveToTrash", { paths: [`${dir}/`], expectedFiles });
        if (batch.some((rel) => movedTo.has(rel))) await forgetMovedEntries(client, owner, batch, entries);
      } catch (error) {
        if (isVersionMismatch(error)) return "conflict";
        if (index === 0 && oldServerRefused(error, "expectedFiles")) return "unsupported";
        throw error;
      }
      for (const rel of batch) {
        remote?.delete(rel);
        dropBase(owner, rel);
      }
      counts.trashed += batch.length;
    }
    return "done";
  };

  const deletedFolders = async (
    deletions: string[],
    snapshot: Map<string, RemoteEntry>,
    bases: Map<string, BaseEntry>,
  ): Promise<Map<string, string[]>> => {
    const exists = new Map<string, boolean>();
    const dirExists = async (dir: string) => {
      const known = exists.get(dir);
      if (known !== undefined) return known;
      const found = Boolean(await lstatOrAbsent(localPath(dir)));
      exists.set(dir, found);
      return found;
    };
    const folders = new Map<string, string[]>();
    for (const rel of deletions) {
      const segments = rel.split("/");
      let top: string | null = null;
      // Transfers go one checked file at a time: a folder delete there would be final for files never looked at.
      for (let depth = 1; depth < segments.length && segments[0] !== DRIVE_TRANSFERS_ROOT && segments[0] !== DOCK_LINKS_ROOT; depth += 1) {
        const dir = segments.slice(0, depth).join("/");
        if (!(await dirExists(dir))) {
          top = dir;
          break;
        }
      }
      if (top) folders.set(top, [...(folders.get(top) ?? []), rel]);
    }
    for (const [dir, rels] of folders) {
      const under = [...snapshot.keys()].filter((rel) => rel.startsWith(`${dir}/`));
      const whole =
        rels.length >= 2 &&
        under.length === rels.length &&
        under.every((rel) => bases.get(rel)?.remoteUpdatedAt === snapshot.get(rel)?.updatedAt && rels.includes(rel));
      if (!whole) folders.delete(dir);
    }
    return folders;
  };

  /**
   * On a disk that ignores case, the spellings of one name (in the Drive, on disk, in what was synced) are one file
   * here, and this picks which spelling it syncs as. The Drive's own spelling wins when it has exactly one, so a
   * case-only rename made here is not sent up as a second file beside the original (the Drive keeps its spelling,
   * and the next download writes it back). When the Drive already holds several spellings, the one this computer
   * synced with the file now on disk wins (else the one on disk, else one synced before), and the others are left
   * alone in the Drive: not downloaded over it, and never taken for deleted. Synced records for a spelling the Drive
   * no longer has are dropped, since the file on disk belongs to the chosen one. When the folder itself holds two
   * spellings as separate files (a case-sensitive volume on a Mac), that name isn't folded at all: each file syncs
   * as itself.
   */
  const caseSpellings = (
    owner: string,
    paths: Set<string>,
    snapshot: Map<string, RemoteEntry>,
    local: Map<string, LocalEntry>,
    localByCase: Map<string, string>,
    bases: Map<string, BaseEntry>,
  ): { chosen: Map<string, string>; distinct: Set<string> } => {
    const groups = new Map<string, string[]>();
    for (const rel of paths) {
      const folded = caseKey(rel);
      groups.set(folded, [...(groups.get(folded) ?? []), rel]);
    }
    const chosen = new Map<string, string>();
    const distinct = new Set<string>();
    for (const [folded, spellings] of groups) {
      if (spellings.length < 2) continue;
      if (spellings.filter((rel) => local.has(rel)).length > 1) {
        distinct.add(folded);
        continue;
      }
      spellings.sort();
      const onDisk = localByCase.get(folded);
      const file = onDisk !== undefined ? (local.get(onDisk) ?? null) : null;
      const remotes = spellings.filter((rel) => snapshot.has(rel));
      const synced = spellings.filter((rel) => bases.has(rel));
      const pick =
        remotes.length === 1
          ? remotes[0]!
          : remotes.length > 1
            ? (remotes.find((rel) => sameLocal(file, bases.get(rel))) ??
              remotes.find((rel) => rel === onDisk) ??
              remotes.find((rel) => bases.has(rel)) ??
              remotes[0]!)
            : (synced.find((rel) => rel === onDisk) ?? synced[0] ?? onDisk ?? spellings[0]!);
      chosen.set(folded, pick);
      if (remotes.length > 1 && !collisionsLogged.has(folded)) {
        collisionsLogged.add(folded);
        log("case-collision", { path: pick, spellings: remotes.length });
      }
      for (const rel of spellings) {
        if (rel !== pick && !snapshot.has(rel) && bases.has(rel)) {
          dropBase(owner, rel);
          bases.delete(rel);
        }
      }
    }
    return { chosen, distinct };
  };

  const due = (rel: string): boolean => (retryAt.get(rel)?.at ?? 0) <= Date.now();
  const failed = (rels: string | string[], error: unknown) => {
    const group = typeof rels === "string" ? [rels] : rels;
    if (group.length === 0) return;
    // Stopped by a change of account, not by the file: it is planned again, without a wait, once its account is back.
    if (session && !sessionCurrent()) {
      remoteDirty = true;
      schedule();
      return;
    }
    const authErr = isAuthError(error);
    if (authErr) {
      const currentAuth = deps.getAuth();
      if (currentAuth) {
        const key = authKeyOf(currentAuth);
        if (lastAuthKey !== null && key !== lastAuthKey) {
          remoteDirty = true;
          schedule();
          return;
        }
        noteAuthFailure(key, "sync-auth-backoff", { path: group[0], error: describe(error) });
      }
    }
    const failures = Math.max(...group.map((rel) => retryAt.get(rel)?.failures ?? 0)) + 1;
    const retryAfter = error instanceof BackendRequestError && error.retryAfterMs ? error.retryAfterMs : 0;
    const wait = Math.max(retryAfter, Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1)));
    for (const rel of group) retryAt.set(rel, { at: Date.now() + wait, failures });
    later(wait, schedule);
    if (!authErr) {
      log("path-failed", { path: group[0], ...(group.length > 1 ? { files: group.length } : {}), error: describe(error), retryInMs: wait });
    }
  };

  /** Runs a pass's jobs for as long as the account they were planned for is the one signed in. */
  const runAll = async (jobs: Array<() => Promise<void>>) => {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(TRANSFERS, jobs.length) }, async () => {
        while (next < jobs.length && !stopped && sessionCurrent()) await jobs[next++]!();
      }),
    );
  };

  /**
   * Versions of what was synced, from the listing, so another computer's move of a file is recognised here later.
   * Run before a pass plans and again after it (for what it just brought down or placed).
   */
  const recordVersions = (owner: string, snapshot: Map<string, RemoteEntry>, bases: Map<string, BaseRow>) => {
    const versioned: Array<[string, string, number]> = [];
    for (const [rel, base] of bases) {
      const listed = snapshot.get(rel);
      if (listed?.version && listed.updatedAt === base.remoteUpdatedAt && versionOf(base) !== listed.version) {
        versioned.push([rel, listed.version, listed.updatedAt]);
        bases.set(rel, { ...base, version: listed.version, versionAt: listed.updatedAt });
      }
    }
    if (versioned.length === 0) return;
    db!.exec("BEGIN");
    try {
      for (const [rel, version, at] of versioned) setVersion(owner, rel, version, at);
      db!.exec("COMMIT");
    } catch (error) {
      db!.exec("ROLLBACK");
      throw error;
    }
  };

  /**
   * Moves, before a pass plans anything else. Here: a synced file showing up at a new name with the same identity (a
   * rename keeps the inode; size and time unchanged, or still the same placeholder) while its old name is gone and
   * unchanged in the Drive is moved in the Drive in place (drive.move): no upload, no download for a placeholder, and
   * nothing in Recently deleted. Elsewhere: a file gone from the Drive whose very version (same stored bytes) now
   * shows at a new name is renamed here to match, keeping what this computer keeps of it. A move the server refuses
   * (changed meanwhile, the name taken) or can't make (an older server) is left to the usual plan: the new name goes up
   * and the old name's delete waits until it is in (heldMoves), and then doesn't stay in Recently deleted.
   */
  const applyMoves = async (
    client: BackendClient,
    owner: string,
    snapshot: Map<string, RemoteEntry>,
    local: Map<string, LocalEntry>,
    bases: Map<string, BaseRow>,
    skip: Set<string>,
  ): Promise<void> => {
    const usable = (rel: string) => syncable(rel) && !rel.startsWith(`${DRIVE_TRANSFERS_ROOT}/`) && due(rel) && !inFlight.has(rel);
    const localHas = (rel: string) => local.has(rel) || (foldCase && [...local.keys()].some((other) => caseKey(other) === caseKey(rel)));
    const adopt = (rel: string, from: string, base: BaseRow, entry: LocalEntry, remoteEntry: RemoteEntry) => {
      putBase(
        owner,
        rel,
        { remoteUpdatedAt: remoteEntry.updatedAt, size: base.size, sha256: base.sha256, localMtimeMs: entry.mtimeMs, localIno: entry.ino },
        { online: base.online, usedAtMs: base.usedAtMs, origin: base.origin, pinned: base.pinned, restore: base.restore },
      );
      if (remoteEntry.version) setVersion(owner, rel, remoteEntry.version, remoteEntry.updatedAt);
      dropBase(owner, from);
      bases.delete(from);
      bases.set(rel, baseOf(owner, rel)!);
      counts.moved += 1;
    };

    // Moved here. An identity several missing files or several new names have in common (Windows file numbers are noted
    // rounded) names none of them for certain, whether or not each could be moved right now: those are left to the pass.
    const goneHere = new Map<string, string>();
    const sharedIno = new Set<string>();
    const goneIno = new Set<string>();
    for (const [rel, base] of bases) {
      if (local.has(rel)) continue;
      if (goneIno.has(base.localIno)) sharedIno.add(base.localIno);
      goneIno.add(base.localIno);
      if (usable(rel) && snapshot.get(rel)?.updatedAt === base.remoteUpdatedAt) goneHere.set(base.localIno, rel);
    }
    const newIno = new Set<string>();
    for (const [rel, entry] of goneHere.size > 0 ? local : []) {
      if (bases.has(rel) || !goneHere.has(entry.ino)) continue;
      if (newIno.has(entry.ino)) sharedIno.add(entry.ino);
      newIno.add(entry.ino);
    }
    const outgoing: Array<{ from: string; to: string; base: BaseRow; entry: LocalEntry }> = [];
    if (goneHere.size > 0) {
      for (const [rel, entry] of local) {
        if (bases.has(rel) || snapshot.has(rel) || !usable(rel) || sharedIno.has(entry.ino)) continue;
        const from = goneHere.get(entry.ino);
        const base = from === undefined ? undefined : bases.get(from);
        if (!from || !base || caseKey(from) === caseKey(rel) || entry.size !== base.size) continue;
        const same = base.online ? entry.placeholder === true : !entry.placeholder && entry.mtimeMs === base.localMtimeMs;
        if (!same || !(await localGap(from))) continue;
        outgoing.push({ from, to: rel, base, entry });
      }
    }
    if (outgoing.length > 0 && Date.now() >= moveUnsupportedUntil) {
      for (let start = 0; start < outgoing.length; start += DRIVE_MOVE_MAX_FILES) {
        const batch = outgoing.slice(start, start + DRIVE_MOVE_MAX_FILES);
        let answer: { moved: Array<{ from: string; path: string; updatedAt: number; sizeBytes: number; version: string }>; failed: Array<{ from: string; reason: string }> };
        try {
          answer = await client.call("drive.move", {
            moves: batch.map((move) => ({ from: move.from, to: move.to, expectedUpdatedAt: move.base.remoteUpdatedAt })),
          });
        } catch (error) {
          if (error instanceof BackendRequestError && error.code === "NOT_FOUND" && /drive\.move/.test(error.message)) {
            moveUnsupportedUntil = Date.now() + MOVE_RETRY_UNSUPPORTED_MS;
            log("move-unsupported", {});
            break;
          }
          // Not known whether it happened: neither name is planned until the next listing says.
          remoteDirty = true;
          for (const move of batch) {
            skip.add(move.from);
            skip.add(move.to);
          }
          failed(batch.flatMap((move) => [move.from, move.to]), error);
          continue;
        }
        const byFrom = new Map(batch.map((move) => [move.from, move]));
        for (const done of answer.moved) {
          const move = byFrom.get(done.from);
          if (!move || done.path !== move.to) continue;
          const entry = { updatedAt: done.updatedAt, size: done.sizeBytes, version: done.version };
          snapshot.delete(move.from);
          snapshot.set(move.to, entry);
          adopt(move.to, move.from, move.base, move.entry, entry);
          log("moved", { path: move.to, from: move.from });
        }
        if (answer.failed.length > 0) {
          // Changed or taken meanwhile: the usual plan handles both names once the listing is fresh.
          remoteDirty = true;
          log("move-refused", { files: answer.failed.length, sample: answer.failed.slice(0, 3) });
        }
      }
    }
    // Without drive.move, a file renamed here goes up under its new name first; its old name waits for that.
    if (Date.now() < moveUnsupportedUntil) {
      for (const move of outgoing) if (!move.base.online && !bases.has(move.to)) heldMoves.set(move.from, move.to);
    }

    // Moved elsewhere.
    const goneThere = new Map<string, string>();
    for (const [rel, base] of bases) {
      const version = versionOf(base);
      const entry = local.get(rel);
      if (!version || snapshot.has(rel) || !entry || !usable(rel)) continue;
      const unchanged = base.online ? entry.placeholder === true && entry.ino === base.localIno : sameLocal(entry, base);
      if (unchanged) goneThere.set(version, rel);
    }
    if (goneThere.size === 0 || !(await sameRoot())) return;
    for (const [rel, remoteEntry] of snapshot) {
      const from = remoteEntry.version ? goneThere.get(remoteEntry.version) : undefined;
      if (!from || bases.has(rel) || localHas(rel) || !usable(rel)) continue;
      const base = bases.get(from);
      if (!base || base.size !== remoteEntry.size) continue;
      goneThere.delete(remoteEntry.version!);
      try {
        await withPath(from, () =>
          withPath(rel, async () => {
            const target = localPath(rel);
            await fs.mkdir(path.dirname(target), { recursive: true });
            // Never over something that turned up there meanwhile.
            if (await lstatOrAbsent(target)) throw new Error("something is already at the new name");
            const before = await fs.lstat(localPath(from));
            if (!sameEntry(localOf(before), local.get(from))) throw new Error("the file changed here meanwhile");
            await fs.rename(localPath(from), target);
            const entry = localOf(await fs.lstat(target));
            local.delete(from);
            local.set(rel, entry);
            adopt(rel, from, base, entry, remoteEntry);
            await removeEmptyParents(from);
            log("moved-here", { path: rel, from });
          }),
        );
      } catch (error) {
        log("move-here-skipped", { path: rel, from, error: describe(error) });
      }
    }
  };
  const pass = async (): Promise<void> => {
    if (leaving) return;
    if (!db) {
      const opened = await openState().catch((error: unknown) => {
        unreadable = true;
        throw error;
      });
      unreadable = !opened;
      if (!opened) {
        later(LOCK_RETRY_MS, schedule);
        return;
      }
    }
    try {
      await freeFolder();
      if (!noteRead) await readLeftNote();
    } catch (error) {
      // Windows doesn't move a folder a program still stands in.
      log("folder-not-free", { error: describe(error) });
      later(ROOM_RETRY_MS, schedule);
      return;
    }
    const auth = deps.getAuth();
    if (!auth) {
      await adoptKnown();
      lastAuthKey = null;
      clearAuthRetry();
      clearListRetry();
      return;
    }
    const currentAuthKey = authKeyOf(auth);
    if (lastAuthKey === null) {
      lastAuthKey = currentAuthKey;
    } else if (currentAuthKey !== lastAuthKey) {
      if (authFailures > 0) remoteDirty = true;
      lastAuthKey = currentAuthKey;
      clearAuthRetry();
      clearListRetry();
    }
    if (authRetryAt > Date.now()) return;
    const active = await ensureSession();
    if (!active) return;
    const { client, key: owner } = active;
    await probeWindowsPlaceholders();
    await probeAtime();
    await recoverClaims(owner);
    if (!watcher) startWatcher();
    if (remoteDirty || !remote) {
      if (listRetryAt > Date.now()) return;
      remoteDirty = false;
      try {
        remote = await refreshRemote(client);
        clearListRetry();
        clearAuthRetry();
      } catch (error) {
        dockDirty = true;
        remoteDirty = true;
        if (isAuthError(error)) {
          const latestAuth = deps.getAuth();
          if (latestAuth && authKeyOf(latestAuth) === currentAuthKey) {
            noteAuthFailure(currentAuthKey, "list-auth-backoff", { error: describe(error) });
          } else {
            again = true;
          }
          return;
        }
        listFailures += 1;
        const retryAfter = error instanceof BackendRequestError && error.retryAfterMs ? error.retryAfterMs : 0;
        const wait = Math.max(retryAfter, Math.min(LIST_RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (listFailures - 1)));
        listRetryAt = Date.now() + wait;
        listRetryTimer?.();
        listRetryTimer = later(wait, () => {
          listRetryTimer = null;
          schedule();
        });
        log("list-failed", { error: describe(error), retryInMs: wait, failures: listFailures });
        return;
      }
    }
    const snapshot = remote!;
    let local: Map<string, LocalEntry>;
    try {
      local = await listLocal();
    } catch (error) {
      log("scan-failed", { error: describe(error) });
      later(RETRY_BASE_MS, schedule);
      return;
    }
    const bases = allBases(owner);
    recordVersions(owner, snapshot, bases);
    // Names of a move whose outcome isn't known (the request failed): left alone until the next listing.
    const moving = new Set<string>();
    await applyMoves(client, owner, snapshot, local, bases, moving);
    scannedOwner = owner;
    scannedAccess.clear();
    if (atimeTracked) {
      for (const [rel, entry] of local) {
        if (entry.size > KEEP_SMALL_BYTES && !entry.placeholder && entry.atimeMs !== undefined) scannedAccess.set(rel, entry.atimeMs);
      }
    }
    const localByCase = new Map([...local.keys()].map((rel) => [caseKey(rel), rel]));
    const paths = new Set<string>([...snapshot.keys(), ...local.keys(), ...bases.keys()]);
    // A kept folder that no longer holds anything (deleted, or moved away) stops being kept.
    for (const dir of keptFolders(owner)) {
      if (![...paths].some((rel) => rel.startsWith(`${dir}/`))) releaseFolder(owner, dir);
    }
    const spelling = foldCase ? caseSpellings(owner, paths, snapshot, local, localByCase, bases) : null;
    const distinct = spelling?.distinct;
    const seenCase = new Map<string, string>();
    const onDemand = onDemandOn();
    const downloads: Array<{ rel: string; entry: RemoteEntry; expected: LocalEntry | null; base: BaseRow | null; restore?: true }> = [];
    // Files an earlier version gave back by mistake come down only into room the disk can spare: past the low-space
    // line they stay online-only for good (no retries), and nothing else is given back to make room for them.
    let restoreRoom = 0;
    if (onDemand && [...bases.values()].some((base) => base.online && base.restore)) {
      const space = await diskSpace(folder);
      restoreRoom = space ? space.free - lowSpaceLine(space.total) : 0;
    }
    let restoreSkipped = 0;
    const restoring = (rel: string, b: BaseRow | null): boolean =>
      Boolean(b?.online && b.restore && !b.pinned && keptFolderOf(owner, rel) === null);
    /** Whether a file wanted here may come down now: always, unless it is a restore the disk has no room for. */
    const roomFor = (rel: string, size: number, b: BaseRow | null): boolean => {
      if (!restoring(rel, b)) return true;
      if (size <= restoreRoom) {
        restoreRoom -= size;
        return true;
      }
      clearRestore(owner, rel);
      restoreSkipped += 1;
      return false;
    };
    const placeholders: Array<{ rel: string; entry: RemoteEntry; expected: LocalEntry | null; base: BaseRow | null }> = [];
    const uploads: Array<{ rel: string; local: LocalEntry; base: BaseRow | null; replace: boolean }> = [];
    // A placeholder this computer made, showing up at another name, was moved or renamed here: its bytes come down
    // from where it was into its new name, which then goes up as a new file, and only after that does the old name's
    // delete go to the Drive. A placeholder nothing here made (copied in some other way) is never sent up.
    // Several can have one identity in common (Windows file numbers are noted rounded): then size and time, which a
    // move keeps, and last the file's name tell which was moved where, and one that still can't be told stays as it is.
    const onlineByIno = new Map<string, string[]>();
    for (const [rel, base] of bases) if (base.online) onlineByIno.set(base.localIno, [...(onlineByIno.get(base.localIno) ?? []), rel]);
    const movedPlaceholders: Array<{ rel: string; src: string; entry: RemoteEntry; local: LocalEntry }> = [];
    const movedFrom = new Set<string>();
    for (const [src, dst] of heldMoves) {
      if (bases.has(dst) || !local.has(dst)) {
        heldMoves.delete(src);
        if (bases.has(dst)) movedTo.set(src, dst);
      } else movedFrom.add(src);
    }
    for (const [src] of movedTo) if (!bases.has(src)) movedTo.delete(src);
    // The scan uses the disk's spelling, but the synced row uses the Drive's. A placeholder
    // under Media/ for a row under media/ is still at home, not a rename to hydrate and
    // upload. Use the same spelling decision as the planner, including distinct local files.
    const onlineAt = (rel: string) => bases.get(spelling?.chosen.get(caseKey(rel)) ?? rel)?.online;
    const arrivedByIno = new Map<string, string[]>();
    for (const [rel, entry] of local) {
      if (!entry.placeholder || onlineAt(rel) || !onlineByIno.has(entry.ino)) continue;
      arrivedByIno.set(entry.ino, [...(arrivedByIno.get(entry.ino) ?? []), rel]);
    }
    const sourceOf = new Map<string, string>();
    for (const [ino, arrived] of arrivedByIno) {
      const sources = onlineByIno.get(ino)!;
      if (sources.length === 1 && arrived.length === 1) {
        sourceOf.set(arrived[0]!, sources[0]!);
        continue;
      }
      // One whose move is already under way isn't in question any more.
      const gone = sources.filter((src) => !local.has(src) && !heldMoves.has(src) && !movedTo.has(src));
      const picked = new Map<string, string>();
      for (const rel of arrived) {
        const entry = local.get(rel)!;
        const alike = gone.filter((src) => {
          const base = bases.get(src)!;
          return base.localMtimeMs === entry.mtimeMs && (base.size === entry.size || (!WINDOWS && entry.size === 0));
        });
        const named = alike.length > 1 ? alike.filter((src) => path.posix.basename(src) === path.posix.basename(rel)) : alike;
        if (named.length === 1) picked.set(rel, named[0]!);
      }
      const taken = [...picked.values()];
      for (const [rel, src] of picked) if (taken.filter((other) => other === src).length === 1) sourceOf.set(rel, src);
      if (gone.length === 0 || arrived.every((rel) => sourceOf.has(rel))) continue;
      for (const src of gone) movedFrom.add(src);
      if (!collisionsLogged.has(`identity:${ino}`)) {
        collisionsLogged.add(`identity:${ino}`);
        log("moved-placeholders-unclear", { paths: arrived.filter((rel) => !sourceOf.has(rel)).slice(0, 5), from: gone.slice(0, 5) });
      }
    }
    for (const [rel, entry] of local) {
      if (!entry.placeholder || onlineAt(rel) || inFlight.has(rel)) continue;
      const src = sourceOf.get(rel);
      const listed = src !== undefined ? snapshot.get(src) : undefined;
      if (src !== undefined && caseKey(src) !== caseKey(rel) && listed && !local.has(src) && (await localGap(src))) {
        movedPlaceholders.push({ rel, src, entry: listed, local: entry });
        movedFrom.add(src);
      } else if (!collisionsLogged.has(`placeholder:${rel}`)) {
        collisionsLogged.add(`placeholder:${rel}`);
        log("placeholder-unknown", { path: rel });
      }
    }
    let localRemovals: Array<{ rel: string; base: BaseRow }> = [];
    const remoteDeletions: string[] = [];
    // Gone from the Drive and not seen here: the base is the only record that this file was ever synced, so it
    // goes only once the file is genuinely missing. Kept while the scan merely couldn't see it, the next scan
    // that does finds it unchanged and removes it, instead of uploading it again as new.
    const forgotten: string[] = [];
    /** The Drive's version of an online-only file takes its name again; what stands there is kept as a conflicted copy. */
    const bringBack = (rel: string, entry: RemoteEntry, base: BaseRow, expected: LocalEntry | null = null) =>
      (onDemand && !wantLocal(owner, rel, entry.size, base, Date.now(), expected) ? placeholders : downloads).push({ rel, entry, expected, base });
    let unsettled = false;
    let minSettleRemainingMs = SETTLE_MS;
    const now = Date.now();

    for (const rel of [...paths].sort()) {
      if (!syncable(rel)) {
        dropBase(owner, rel);
        continue;
      }
      if (moving.has(rel)) continue;
      const folded = caseKey(rel);
      const separate = distinct?.has(folded) ?? false;
      const chosen = spelling?.chosen.get(folded);
      if (chosen !== undefined && chosen !== rel) continue;
      const holder = seenCase.get(folded);
      if (!separate && holder !== undefined && holder !== rel) continue;
      seenCase.set(folded, rel);
      if (!due(rel) || inFlight.has(rel)) continue;
      const r = snapshot.get(rel) ?? null;
      const l = local.get(rel) ?? (separate ? undefined : local.get(localByCase.get(folded) ?? "")) ?? null;
      let b = bases.get(rel) ?? null;
      if (l?.placeholder && !b?.online) continue;
      if (b?.online && l?.placeholder && !openedUp(l, b) && !sameLocal(l, b)) {
        // Still the placeholder, only touched (its time or name's inode changed): nothing to send up.
        b = { ...b, localMtimeMs: l.mtimeMs, localIno: l.ino };
        putBase(owner, rel, b, { online: true });
        bases.set(rel, b);
      }
      const remoteMoved = r ? !b || r.updatedAt !== b.remoteUpdatedAt : Boolean(b);
      const localMoved = l ? !b || !sameLocal(l, b) : Boolean(b);
      const settleWindow = rel.startsWith(`${DRIVE_TRANSFERS_ROOT}/`) ? TRANSFERS_SETTLE_MS : SETTLE_MS;
      if (l && localMoved && now - l.mtimeMs < settleWindow) {
        unsettled = true;
        minSettleRemainingMs = Math.min(minSettleRemainingMs, Math.max(25, settleWindow - (now - l.mtimeMs)));
        continue;
      }
      if (b?.online && l && (localMoved ? r || sameNumber(l, b) : r && !WINDOWS) && openedUp(l, b) && !mayReplace(rel, l, b)) {
        // The placeholder opened up, or a new file made from one: only zeros stay, the placeholder closed again (holdsAt; on
        // Windows, where written zeros keep taking disk, a new one takes its place); anything else is kept beside the
        // original, unless it turns out to be a whole file of its own.
        const holds = holdsAt(owner, rel, l, b);
        if (WINDOWS && holds === "zeros" && r && sameNumber(l, b) && l.size === b.size) bringBack(rel, r, b, l);
        if (holds === null || holds === "unread" || (holds === "zeros" && localMoved)) continue;
        // Only zeros with the noted time, on a disk that keeps no rights: planned below like any untouched one.
        if (holds !== "zeros") {
          // A previous worker may already have hydrated a case alias without recording it.
          // Compare against the actual Drive bytes (download with no trusted local version)
          // before making another copy. A genuinely different edit is still kept beside it.
          if (r && chosen && !local.has(rel) && !l.placeholder && l.size === r.size) downloads.push({ rel, entry: r, expected: null, base: b });
          else if (r) bringBack(rel, r, b);
          else uploads.push({ rel, local: l, base: null, replace: false });
          continue;
        }
      }
      if (!remoteMoved && !localMoved) {
        if (b && !r && !l) forgotten.push(rel);
        // A placeholder for a file kept here (by itself or its folder) comes down.
        else if (r && b?.online && l?.placeholder && onDemand && wantLocal(owner, rel, r.size, b, now, l) && roomFor(rel, r.size, b)) {
          downloads.push({ rel, entry: r, expected: l, base: b, ...(restoring(rel, b) ? { restore: true as const } : {}) });
        }
        continue;
      }
      if (remoteMoved && !localMoved) {
        if (r && onDemand && !(wantLocal(owner, rel, r.size, b, now, l) && roomFor(rel, r.size, b))) placeholders.push({ rel, entry: r, expected: l, base: b });
        else if (r) downloads.push({ rel, entry: r, expected: l, base: b, ...(restoring(rel, b) ? { restore: true as const } : {}) });
        else if (b) localRemovals.push({ rel, base: b });
        continue;
      }
      if (!remoteMoved && localMoved) {
        if (l) uploads.push({ rel, local: l, base: b, replace: Boolean(b && r) });
        else if (b && r && !movedFrom.has(rel)) remoteDeletions.push(rel);
        else if (b && !r) forgotten.push(rel);
        continue;
      }
      if (r && b?.online && !l) bringBack(rel, r, b);
      else if (r) downloads.push({ rel, entry: r, expected: null, base: b });
      else if (l) uploads.push({ rel, local: l, base: null, replace: false });
      else forgotten.push(rel);
    }

    const forgottenGaps = await Promise.all(forgotten.map((rel) => localGap(rel)));
    forgotten.forEach((rel, index) => {
      if (forgottenGaps[index]) dropBase(owner, rel);
    });
    const gaps = await Promise.all(remoteDeletions.map((rel) => localGap(rel)));
    const held = remoteDeletions.filter((_, index) => gaps[index] === null);
    remoteDeletions.splice(0, remoteDeletions.length, ...remoteDeletions.filter((_, index) => gaps[index] !== null));
    if (held.length !== heldDeletions) log("deletions-held", { count: held.length, sample: held.slice(0, 5) });
    heldDeletions = held.length;

    // Noted as sent from here, yet no listing ever showed it: it may never have reached this Drive (it could go to
    // another account's when the account changed during an upload). The Drive keeps a record of each delete for a while:
    // with one, the file goes here too; without one, it is sent again; when that can't be told, it stays here. Erasing
    // the whole Drive leaves no such record, so sending again also takes a file in the Drive older than this one.
    const neverListed = localRemovals.filter(({ rel, base }) => base.origin === "here" && !versionOf(base) && !keptOnDoubt.has(`${owner}\0${rel}\0${base.remoteUpdatedAt}`));
    localRemovals = localRemovals.filter(({ base }) => base.origin !== "here" || versionOf(base) !== null);
    if (neverListed.length > 0) {
      const rels = neverListed.map(({ rel }) => rel);
      // One sent longer ago than that can't be told, and doesn't keep the others from being asked for.
      const askable = (base: BaseRow) => base.remoteUpdatedAt - DELETE_STAMP_SLACK_MS > now - DELETE_RECORDS_MS;
      const since = neverListed.reduce((min, { base }) => (askable(base) ? Math.min(min, base.remoteUpdatedAt) : min), Infinity) - DELETE_STAMP_SLACK_MS;
      try {
        const deleted = Number.isFinite(since) ? await deletedSince(client, since) : null;
        // Listed anew, after the deletes were asked for; the pass keeps its own listing and cursor.
        const cursor = remoteCursor;
        const listed = deleted ? await listRemote(client).finally(() => (remoteCursor = cursor)) : null;
        let oldest = Infinity;
        for (const entry of listed?.values() ?? []) oldest = Math.min(oldest, entry.updatedAt);
        const kept: string[] = [];
        for (const { rel, base } of neverListed) {
          const known = deleted !== null && askable(base);
          const at = deleted?.get(rel) ?? -Infinity;
          const entry = local.get(rel);
          if (known && at >= base.remoteUpdatedAt) localRemovals.push({ rel, base });
          else if (known && at < base.remoteUpdatedAt - DELETE_STAMP_SLACK_MS && entry && oldest < base.remoteUpdatedAt) uploads.push({ rel, local: entry, base: null, replace: false });
          else {
            keptOnDoubt.add(`${owner}\0${rel}\0${base.remoteUpdatedAt}`);
            kept.push(rel);
          }
        }
        log("never-listed", { files: rels.length, kept: kept.length, sample: rels.slice(0, 5) });
      } catch (error) {
        failed(rels, error);
      }
    }

    downloads.sort((a, b) => a.entry.size - b.entry.size);
    const jobs: Array<() => Promise<void>> = [];
    for (const { rel, base } of localRemovals) {
      jobs.push(async () => {
        try {
          await withPath(rel, () => removeLocal(owner, rel, base));
        } catch (error) {
          failed(rel, error);
        }
      });
    }
    const folders = await deletedFolders(remoteDeletions, snapshot, bases);
    const inFolders = new Set([...folders.values()].flat());
    for (const [dir, rels] of [...folders].slice(0, FOLDER_TRASH_LIMIT)) {
      jobs.push(async () => {
        let outcome: Awaited<ReturnType<typeof trashRemoteFolder>>;
        try {
          // Re-proven just before the request: the folder (and the Drive folder itself) is still genuinely gone here.
          if (rels.some((rel) => inFlight.has(rel))) return;
          if ((await Promise.all(rels.map((rel) => localGap(rel)))).some((gap) => gap === null)) return;
          outcome = await trashRemoteFolder(client, owner, dir, rels, bases);
        } catch (error) {
          // Back off the folder's own files, which are what the next pass plans from, before anything re-lists.
          failed(rels, error);
          return;
        }
        if (outcome === "conflict") {
          // Something in the folder changed elsewhere: re-list and plan again (a changed file comes back here).
          remoteDirty = true;
          return;
        }
        if (outcome === "done") return;
        // A server without the folder check: each file still goes only if it is at the synced revision.
        for (const rel of rels) {
          try {
            if (inFlight.has(rel) || !(await localGap(rel))) continue;
            if ((await trashRemote(client, owner, rel, bases.get(rel)!)) === "conflict") remoteDirty = true;
          } catch (error) {
            failed(rel, error);
          }
        }
      });
    }
    if (folders.size > FOLDER_TRASH_LIMIT) again = true;
    for (const rel of remoteDeletions) {
      if (inFolders.has(rel)) continue;
      jobs.push(async () => {
        try {
          if (inFlight.has(rel) || !(await localGap(rel))) return;
          if ((await trashRemote(client, owner, rel, bases.get(rel)!)) === "conflict") remoteDirty = true;
        } catch (error) {
          failed(rel, error);
        }
      });
    }
    for (const { rel, local: l, base, replace } of uploads) {
      // Over the plan's per-file limit as it is now: it stays here (not retried) until it or the plan changes.
      if (tooLarge.held(owner, rel, l)) continue;
      jobs.push(async () => {
        try {
          const outcome = await withPath(rel, () => upload(client, owner, rel, l, base, replace));
          if (outcome === "unsettled") unsettled = true;
          if (outcome === "conflict") {
            remoteDirty = true;
            again = true;
          }
        } catch (error) {
          if (isDriveFileTooLargeError(error)) await tooLarge.mark(owner, rel, l, client);
          else failed(rel, error);
        }
      });
    }
    // Planned from records read before any job ran: one that a download on demand or giving space back changed since
    // is left for the next pass to plan again.
    const unchangedSince = (rel: string, planned: BaseRow | null): boolean => {
      const now = baseOf(owner, rel);
      if (!now || !planned) return now === planned;
      return now.remoteUpdatedAt === planned.remoteUpdatedAt && now.localIno === planned.localIno && now.localMtimeMs === planned.localMtimeMs && now.online === planned.online;
    };
    const remoteMissing = (error: unknown) =>
      errorCode(error) === "NOT_FOUND" || (error instanceof BackendRequestError && error.code === "NOT_FOUND");
    if (restoreSkipped > 0) log("restore-skipped", { files: restoreSkipped, reason: "not enough free disk" });
    for (const { rel, entry, expected, base, restore } of downloads) {
      jobs.push(async () => {
        try {
          await withPath(rel, async () => {
            if (!unchangedSince(rel, base)) {
              again = true;
              return;
            }
            // Coming down because it is kept here: room is made for it from files not needed today. A restore makes
            // no room and starts its window now.
            await download(client, owner, rel, entry, expected, restore ? { usedAtMs: Date.now() } : base?.online ? { makeRoom: true } : {});
          });
        } catch (error) {
          if (remoteMissing(error)) remoteDirty = true;
          else failed(rel, error);
        }
      });
    }
    for (const { rel, entry, expected, base } of placeholders) {
      jobs.push(async () => {
        try {
          await withPath(rel, async () => {
            if (!unchangedSince(rel, base)) {
              again = true;
              return;
            }
            await installPlaceholder(owner, rel, entry, expected);
          });
        } catch (error) {
          failed(rel, error);
        }
      });
    }
    for (const move of movedPlaceholders) {
      jobs.push(async () => {
        try {
          await withPath(move.rel, () =>
            download(client, owner, move.rel, move.entry, move.local, { sourceRel: move.src, record: false, makeRoom: true }),
          );
          heldMoves.set(move.src, move.rel);
          log("placeholder-moved", { path: move.rel, from: move.src });
          again = true;
        } catch (error) {
          if (remoteMissing(error)) remoteDirty = true;
          else failed(move.rel, error);
        }
      });
    }
    await runAll(jobs);
    if (!stopped && !sessionCurrent()) {
      remoteDirty = true;
      again = true;
      return;
    }
    if (db && !stopped) recordVersions(owner, snapshot, allBases(owner));
    if (db && !stopped && auth.owner !== "local") {
      const due = await tooLarge.reconcile(client, auth, owner, local, (rel, l) => snapshot.has(rel) && sameLocal(l, baseOf(owner, rel))).catch((error: unknown) => {
        log("too-large-failed", { error: describe(error) });
        return { retry: false, againInMs: undefined };
      });
      if (due.retry) again = true;
      if (due.againInMs !== undefined && !relistTimer) {
        relistTimer = later(due.againInMs, () => {
          relistTimer = null;
          schedule();
        });
      }
    }
    if (onDemand) kickEviction(owner);
    if (Object.values(counts).some((count) => count > 0)) {
      log("synced", { ...counts });
      counts = { downloaded: 0, uploaded: 0, removed: 0, trashed: 0, moved: 0, placeholders: 0, freed: 0 };
    }
    for (const rel of [...retryAt.keys()]) if (!paths.has(rel)) retryAt.delete(rel);
    if (unsettled && !settleTimer) {
      settleTimer = later(Math.max(25, minSettleRemainingMs), () => {
        settleTimer = null;
        schedule();
      });
    }
    if (remoteDirty && jobs.length > 0) again = true;
  };

  const startWatcher = () => {
    try {
      watcher = watch(folder, { recursive: true }, (_event, name) => {
        if (typeof name === "string" && name.split(/[\\/]/).some((segment, index) => segment.startsWith(".") && !(index === 0 && (segment === DRIVE_TRANSFERS_ROOT || segment === DOCK_LINKS_ROOT)))) return;
        if (typeof name === "string") tooLarge.touched(name.split(path.sep).join("/"));
        localChanged();
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = null;
        later(LOCAL_POLL_MS, schedule);
      });
    } catch (error) {
      log("watch-failed", { error: describe(error) });
      watcher = null;
    }
  };

  const poll = (ms: number, fn: () => void) => {
    const tick = () => {
      if (stopped) return;
      fn();
      later(ms, tick);
    };
    later(ms, tick);
  };

  // Retries a sleep interrupted: their backoff goes on where it was, so a file or auth/list retry that keeps failing
  // isn't tried afresh or stranded across sleep.
  const carried = takeSleepCarry(SLEEP_CARRY_KEY) as {
    retry?: unknown;
    auth?: unknown;
    list?: unknown;
  } | undefined;
  if (Array.isArray(carried?.retry)) {
    for (const item of carried.retry) {
      if (!Array.isArray(item) || typeof item[0] !== "string" || !Number.isFinite(item[1]) || !Number.isInteger(item[2])) continue;
      retryAt.set(item[0], { at: Number(item[1]), failures: Number(item[2]) });
    }
    const first = Math.min(...[...retryAt.values()].map((entry) => entry.at));
    if (Number.isFinite(first)) later(Math.max(0, first - Date.now()), schedule);
  }
  if (carried?.auth && typeof carried.auth === "object" && !Array.isArray(carried.auth)) {
    const a = carried.auth as { at?: unknown; failures?: unknown; key?: unknown };
    if (
      typeof a.at === "number" && Number.isFinite(a.at) &&
      typeof a.failures === "number" && Number.isInteger(a.failures) && a.failures > 0 &&
      typeof a.key === "string" && a.key.length > 0
    ) {
      lastAuthKey = a.key;
      authFailures = a.failures;
      authRetryAt = a.at;
      const delay = authRetryAt - Date.now();
      if (delay > 0) {
        authRetryTimer = later(delay, () => {
          authRetryTimer = null;
          remoteDirty = true;
          schedule();
        });
      }
    }
  }
  if (carried?.list && typeof carried.list === "object" && !Array.isArray(carried.list)) {
    const l = carried.list as { at?: unknown; failures?: unknown; key?: unknown };
    if (
      typeof l.at === "number" && Number.isFinite(l.at) &&
      typeof l.failures === "number" && Number.isInteger(l.failures) && l.failures > 0
    ) {
      if (lastAuthKey === null && typeof l.key === "string" && l.key.length > 0) {
        lastAuthKey = l.key;
      }
      listFailures = l.failures;
      listRetryAt = l.at;
      const delay = listRetryAt - Date.now();
      if (delay > 0) {
        listRetryTimer = later(delay, () => {
          listRetryTimer = null;
          schedule();
        });
      }
    }
  }
  /**
   * The runtime worker sleeps when idle; Drive work it is doing holds that off until it is done: a pass (uploads and
   * downloads included, each bounded by its transfer inactivity deadline), giving space back, a download on demand, and
   * a pass a change or a file still being written has just asked for. A transfer, auth or list failure waiting on its
   * backoff doesn't hold it: the worker sleeps and is woken for the retry (for its first few failures), with the backoff
   * carried.
   */
  const releaseSleepHold = registerSleepHold({
    key: SLEEP_CARRY_KEY,
    blocker: () =>
      !stopped && (running || evicting || inFlight.size > 0 || localTimer || remoteTimer || settleTimer || relistTimer) ? "drive" : null,
    wakeAt: () => {
      if (stopped) return null;
      let first: number | null = null;
      const consider = (at: number) => {
        if (first === null || at < first) first = at;
      };
      const authGate = authRetryAt > Date.now() ? authRetryAt : 0;
      for (const { at, failures } of retryAt.values()) {
        if (failures <= RETRY_WAKE_MAX_FAILURES) consider(Math.max(at, authGate));
      }
      if (authRetryAt > 0 && authFailures > 0 && authFailures <= RETRY_WAKE_MAX_FAILURES) {
        consider(authRetryAt);
      }
      if (listRetryAt > 0 && listFailures > 0 && listFailures <= RETRY_WAKE_MAX_FAILURES) {
        consider(Math.max(listRetryAt, authGate));
      }
      return first;
    },
    carry: () => {
      const out: Record<string, unknown> = {};
      if (retryAt.size > 0) {
        out.retry = [...retryAt.entries()]
          .sort((a, b) => a[1].at - b[1].at)
          .slice(0, RETRY_CARRY_MAX)
          .map(([rel, { at, failures }]) => [rel, at, failures]);
      }
      if (authFailures > 0 && authRetryAt > 0 && lastAuthKey) {
        out.auth = { at: authRetryAt, failures: authFailures, key: lastAuthKey };
      }
      if (listFailures > 0 && listRetryAt > 0) {
        out.list = { at: listRetryAt, failures: listFailures, ...(lastAuthKey ? { key: lastAuthKey } : {}) };
      }
      return Object.keys(out).length > 0 ? out : undefined;
    },
  });

  poll(LOCAL_POLL_MS, schedule);
  poll(REMOTE_POLL_MS, dockChanged);
  schedule();

  return {
    ...onDemandApi,
    tooLargeSince: (sinceMs: number) => tooLarge.writtenSince(session?.key ?? null, sinceMs, session?.client ?? null),
    folder,
    nudge: schedule,
    isOpen,
    isBlocked,
    notices: (close) => {
      const here = deps.account?.();
      const waiting = !isOpen() && (deps.held?.() === true || isBlocked()) && performance.now() - startedAt > WAITING_TOLD_MS;
      if (!db || typeof here !== "string") return { waiting, setAside: [] };
      let list = JSON.parse(meta("set_aside") ?? "[]") as SetAside[];
      if (close !== undefined) {
        list = list.map((one) => (one.at === close ? { ...one, tell: one.tell.filter((account) => account !== here) } : one)).filter((one) => one.tell.length > 0);
        setMeta("set_aside", JSON.stringify(list));
      }
      return { waiting, setAside: list.filter((one) => one.tell.includes(here)).map(({ at, folder: kept }) => ({ at, ...(kept !== undefined && { folder: kept }) })) };
    },
    leave: async (busy) => {
      leaving = true;
      if (!db) return false;
      await adopting?.catch(() => undefined);
      await freeFolder({ busy });
      return true;
    },
    idle: async () => {
      while (running || evicting) await (running ?? evicting);
    },
    stop: async () => {
      stopped = true;
      releaseSleepHold();
      for (const cancel of timers) cancel();
      timers.clear();
      watcher?.close();
      watcher = null;
      await running?.catch(() => undefined);
      await evicting?.catch(() => undefined);
      await Promise.allSettled([...inFlight.values()]);
      unwatchRemote();
      db?.close();
      db = null;
    },
  };
};
