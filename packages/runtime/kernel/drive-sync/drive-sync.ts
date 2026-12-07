import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream, openAsBlob, promises as fs, watch, type FSWatcher } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { BackendClient, BackendRequestError } from "@stella/contracts/backend/client";
import {
  DRIVE_DIRECT_PUT_MAX_BYTES,
  DRIVE_DIRECT_PUT_PATH,
  DRIVE_FOLDER_TRASH_MAX_BYTES,
  DRIVE_FOLDER_TRASH_MAX_FILES,
  type DriveFile,
  type DriveFinalizeResult,
} from "@stella/contracts/backend/drive";
import { safeDriveRelativePath } from "@stella/contracts/cloud-world-paths";
import { DRIVE_TRANSFERS_ROOT, isSyncedDrivePath } from "@stella/contracts/drive-hidden-paths";
import { fetchWithInactivity, putSignedUpload, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { SqliteConnection, type SqliteDriverDatabase } from "@stella/node-shared/storage/shared.js";
import { contentTypeFor } from "../device-files/linked-file-publisher.js";
import { forkDelayedCall } from "../runner/cloud-effect-runtime.js";

export const STELLA_DRIVE_ENV = "STELLA_DRIVE";

export const driveFolderPath = (stellaDataDir: string): string => path.join(stellaDataDir, "drive");

export type DriveSyncAuth = { baseUrl: string; authToken: string; owner: string };

export type DriveSync = {
  folder: string;
  nudge: () => void;
  idle: () => Promise<void>;
  stop: () => Promise<void>;
};

type RemoteEntry = { updatedAt: number; size: number; downloadUrl?: string };
type LocalEntry = { size: number; mtimeMs: number; ino: string };
type BaseEntry = { remoteUpdatedAt: number; size: number; sha256: string; localMtimeMs: number; localIno: string };

const LIST_PAGE = 1_000;
const TRANSFERS = 8;
const SETTLE_MS = 180;
const TRANSFERS_SETTLE_MS = 0;
const LOCAL_DEBOUNCE_MS = 120;
const REMOTE_DEBOUNCE_MS = 60;
const LOCAL_POLL_MS = 60_000;
const REMOTE_POLL_MS = 5 * 60_000;
const OWNER_SETTLE_MS = 5_000;
const LOCK_RETRY_MS = 30_000;
const DISK_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 30 * 60_000;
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

const localOf = (stat: { size: number; mtimeMs: number; ino: number | bigint; dev: number | bigint }): LocalEntry => ({
  size: stat.size,
  mtimeMs: stat.mtimeMs,
  ino: `${stat.dev}:${stat.ino}`,
});

export const startDriveSync = (deps: {
  stellaDataDir: string;
  deviceName: string;
  getAuth: () => DriveSyncAuth | null;
  onLog?: (event: string, fields: Record<string, unknown>) => void;
}): DriveSync => {
  const folder = driveFolderPath(deps.stellaDataDir);
  const stateDir = path.join(deps.stellaDataDir, "state", "drive-sync");
  const tmpDir = path.join(stateDir, "tmp");
  const parkedDir = path.join(stateDir, "parked");
  const log = (event: string, fields: Record<string, unknown> = {}) => deps.onLog?.(event, fields);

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
  let watcher: FSWatcher | null = null;
  const timers = new Set<() => void>();
  const retryAt = new Map<string, { at: number; failures: number }>();
  let localTimer: (() => void) | null = null;
  let counts = { downloaded: 0, uploaded: 0, removed: 0, trashed: 0 };
  let remoteTimer: (() => void) | null = null;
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

  const remoteChanged = () => {
    remoteDirty = true;
    remoteTimer?.();
    remoteTimer = later(REMOTE_DEBOUNCE_MS, () => {
      remoteTimer = null;
      schedule();
    });
  };

  const meta = (key: string): string | null =>
    (db!.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  const setMeta = (key: string, value: string) =>
    db!.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);

  const baseOf = (owner: string, rel: string): BaseEntry | null => {
    const row = db!
      .prepare("SELECT remote_updated_at, size, sha256, local_mtime_ms, local_ino FROM base WHERE owner = ? AND path = ?")
      .get(owner, rel) as
      | { remote_updated_at: number; size: number; sha256: string; local_mtime_ms: number; local_ino: string }
      | undefined;
    return row
      ? { remoteUpdatedAt: Number(row.remote_updated_at), size: Number(row.size), sha256: row.sha256, localMtimeMs: Number(row.local_mtime_ms), localIno: row.local_ino }
      : null;
  };
  const allBases = (owner: string): Map<string, BaseEntry> => {
    const rows = db!
      .prepare("SELECT path, remote_updated_at, size, sha256, local_mtime_ms, local_ino FROM base WHERE owner = ?")
      .all(owner) as Array<{ path: string; remote_updated_at: number; size: number; sha256: string; local_mtime_ms: number; local_ino: string }>;
    return new Map(
      rows.map((row) => [
        row.path,
        { remoteUpdatedAt: Number(row.remote_updated_at), size: Number(row.size), sha256: row.sha256, localMtimeMs: Number(row.local_mtime_ms), localIno: row.local_ino },
      ]),
    );
  };
  const putBase = (owner: string, rel: string, entry: BaseEntry) =>
    db!
      .prepare(
        `INSERT INTO base (owner, path, remote_updated_at, size, sha256, local_mtime_ms, local_ino) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, path) DO UPDATE SET remote_updated_at = excluded.remote_updated_at, size = excluded.size,
           sha256 = excluded.sha256, local_mtime_ms = excluded.local_mtime_ms, local_ino = excluded.local_ino`,
      )
      .run(owner, rel, entry.remoteUpdatedAt, entry.size, entry.sha256, entry.localMtimeMs, entry.localIno);
  const dropBase = (owner: string, rel: string) => db!.prepare("DELETE FROM base WHERE owner = ? AND path = ?").run(owner, rel);
  const clearBases = (owner: string): number => {
    const { count } = db!.prepare("SELECT COUNT(*) AS count FROM base WHERE owner = ?").get(owner) as { count: number };
    db!.prepare("DELETE FROM base WHERE owner = ?").run(owner);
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
      connection.exec(`CREATE TABLE IF NOT EXISTS placing (
        id TEXT PRIMARY KEY,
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
      if (name.endsWith(".part") || name.endsWith(".stage")) await fs.rm(path.join(tmpDir, name), { force: true }).catch(() => undefined);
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
    rootId = null;
    const current = meta("folder_owner");
    const idKey = `folder_id:${key}`;
    if (current !== key) {
      closeWatcher();
      await fs.mkdir(parkedDir, { recursive: true });
      if (current && (await fs.lstat(folder).then(() => true, (error: unknown) => {
        if (errorCode(error) === "ENOENT") return false;
        throw error;
      }))) {
        await moveAside(folder, path.join(parkedDir, current));
        log("folder-parked", { owner: current });
      }
      setMeta("folder_owner", key);
      retryAt.clear();
    }
    const root = await probeDir(folder);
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
      return adoptOwner(key);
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
  const ensureSession = async (): Promise<{ key: string; client: BackendClient } | null> => {
    const auth = deps.getAuth();
    if (!auth) return null;
    const key = ownerKeyOf(auth.owner);
    if (session?.key === key && session.baseUrl === auth.baseUrl) {
      await adoptOwner(key);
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
      client.watch("drive.files", { prefix: `${DRIVE_TRANSFERS_ROOT}/`, limit: 1 }, remoteChanged, () => undefined),
      client.watch("drive.trash", { limit: 1 }, remoteChanged, () => undefined),
    ];
    session = { key, baseUrl, client, unwatch };
    return session;
  };

  // The server's clock just before a full listing: every write the listing might miss is stamped after it.
  const serverCursor = async (client: BackendClient): Promise<number | null> => {
    if (!changesSupported) return null;
    try {
      return (await client.call("drive.changes", { sinceUpdatedAt: 0, limit: 1 })).cursor;
    } catch (error) {
      if (error instanceof BackendRequestError && (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST")) {
        changesSupported = false;
      }
      return null;
    }
  };

  const listRemote = async (client: BackendClient): Promise<Map<string, RemoteEntry>> => {
    const files = new Map<string, RemoteEntry>();
    const startCursor = await serverCursor(client);
    const listPrefix = async (prefix: string): Promise<void> => {
      let after: string | undefined;
      for (;;) {
        const page: { files: DriveFile[]; more?: boolean } = await client.call("drive.list", {
          ...(prefix ? { prefix } : {}),
          order: "path",
          limit: LIST_PAGE,
          ...(after !== undefined ? { after } : {}),
        });
        for (const file of page.files) {
          if (syncable(file.path)) files.set(file.path, { updatedAt: file.updatedAt, size: file.sizeBytes });
        }
        const last = page.files.at(-1);
        if (!page.more || !last) break;
        after = last.path;
      }
    };
    await Promise.all([listPrefix(""), listPrefix(`${DRIVE_TRANSFERS_ROOT}/`)]);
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
            });
          }
        }
        // The server's cursor, even when lower: it holds back past stamps written ahead of its clock.
        cursor = delta.cursor;
        if (!delta.hasMore) break;
      }
      remoteCursor = cursor;
      return remote;
    } catch (error) {
      if (error instanceof BackendRequestError && (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST")) {
        changesSupported = false;
      }
      return await listRemote(client);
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
          const transfers = rel === "" && entry.name === DRIVE_TRANSFERS_ROOT;
          // A folder is walked only if paths inside it can be synced (the "/-" stands for anything under it).
          if (!transfers && (entry.name.startsWith(".") || !segmentUsable(entry.name) || !canonicalDrivePath(`${childRel}/-`))) continue;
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
    db!.prepare("INSERT INTO claims (id, owner, path, discard, created_at) VALUES (?, ?, ?, 0, ?)").run(id, owner, rel, Date.now());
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

  const dropClaim = (id: string) => db!.prepare("DELETE FROM claims WHERE id = ?").run(id);
  const markDiscard = (id: string) => db!.prepare("UPDATE claims SET discard = 1 WHERE id = ?").run(id);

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
    db!.prepare("INSERT INTO placing (id, owner, path, size, sha256, ino) VALUES (?, ?, ?, ?, ?, NULL)").run(id, owner, rel, source.size, sourceSha);
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(target, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
    } catch (error) {
      db!.prepare("DELETE FROM placing WHERE id = ?").run(id);
      if (errorCode(error) === "EEXIST") return null;
      throw error;
    }
    try {
      db!.prepare("UPDATE placing SET ino = ? WHERE id = ?").run(localOf(await handle.stat()).ino, id);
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
      db!.prepare("DELETE FROM placing WHERE id = ?").run(id);
      return sameEntry(filled, settled) && filled.size === source.size && readBack.digest("hex") === sourceSha ? settled : "unverified";
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  /** A fill a crash interrupted: an incomplete file there is kept as a conflicted copy, never deleted. */
  const recoverPlacing = async (owner: string): Promise<void> => {
    const rows = db!.prepare("SELECT id, path, size, sha256, ino FROM placing WHERE owner = ?").all(owner) as Array<{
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
        db!.prepare("DELETE FROM placing WHERE id = ?").run(row.id);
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
    const rows = db!.prepare("SELECT id, path, discard FROM claims WHERE owner = ? ORDER BY created_at").all(owner) as Array<{
      id: string;
      path: string;
      discard: number;
    }>;
    for (const row of rows) {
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

  const download = async (
    client: BackendClient,
    owner: string,
    rel: string,
    entry: RemoteEntry,
    expectedLocal: LocalEntry | null,
  ): Promise<void> => {
    const free = await fs.statfs(folder).then((stat) => Number(stat.bavail) * Number(stat.bsize)).catch(() => Infinity);
    if (free - entry.size < DISK_RESERVE_BYTES) throw new Error(`not enough free disk for ${entry.size} bytes`);
    let fileUrl = entry.downloadUrl;
    let expectedSize = entry.size;
    let fileUpdatedAt: number | undefined = entry.downloadUrl ? entry.updatedAt : undefined;
    let response: Response | null = null;
    if (fileUrl) {
      response = await fetchWithInactivity(fetch, fileUrl, {}, { label: `Downloading ${rel}`, idleMs: REQUEST_BUDGET_MS.transferIdle }).catch(() => null);
      if (response && !response.ok) response = null;
    }
    if (!response) {
      const file = await client.call("drive.fileUrl", { path: rel });
      fileUrl = file.url;
      expectedSize = file.sizeBytes;
      fileUpdatedAt = file.updatedAt;
      response = await fetchWithInactivity(fetch, fileUrl, {}, { label: `Downloading ${rel}`, idleMs: REQUEST_BUDGET_MS.transferIdle });
    }
    if (!response.ok || !response.body) throw new Error(`download failed (${response.status})`);
    const temporary = path.join(tmpDir, `${randomUUID()}.part`);
    const hash = createHash("sha256");
    let size = 0;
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
        const page = await client.call("drive.list", { prefix: rel, order: "path", limit: 1 });
        const current = page.files[0];
        if (current?.path !== rel || current.updatedAt !== entry.updatedAt || current.sizeBytes !== size) {
          remoteDirty = true;
          again = true;
          return;
        }
        stamp = entry.updatedAt;
      }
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
      remote?.set(rel, { updatedAt: stamp, size });
      putBase(owner, rel, { remoteUpdatedAt: stamp, size, sha256, localMtimeMs: placed.mtimeMs, localIno: placed.ino });
      counts.downloaded += 1;
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  };

  const upload = async (
    client: BackendClient,
    owner: string,
    rel: string,
    local: LocalEntry,
    base: BaseEntry | null,
    replace: boolean,
  ): Promise<"done" | "unsettled" | "conflict"> => {
    const source = localPath(rel);
    const staging = path.join(tmpDir, `${randomUUID()}.stage`);
    try {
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
        putBase(owner, rel, { ...base, localMtimeMs: after.mtimeMs, localIno: after.ino });
        return "done";
      }
      if (replace && Date.now() < replaceUnguardedUntil) throw new UploadHeld();
      const contentType = contentTypeFor(rel);
      let record: DriveFinalizeResult | null = null;
      const auth = deps.getAuth();
      if (directPutSupported && auth && size <= DRIVE_DIRECT_PUT_MAX_BYTES) {
        const directBody = size === 0 ? new Uint8Array(0) : await openAsBlob(staging, { type: contentType });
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
        const prepared = await client.call("drive.prepareUpload", {
          path: rel,
          sizeBytes: size,
          contentType,
          ...(replace ? {} : { ifAbsent: true }),
        });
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
      putBase(owner, rel, { remoteUpdatedAt: record.updatedAt, size, sha256, localMtimeMs: after.mtimeMs, localIno: after.ino });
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

  const trashRemote = async (client: BackendClient, owner: string, rel: string, base: BaseEntry): Promise<"done" | "conflict"> => {
    try {
      await client.call("drive.moveToTrash", { paths: [rel], exact: true, expectedUpdatedAt: base.remoteUpdatedAt });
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
        await client.call("drive.moveToTrash", { paths: [`${dir}/`], expectedFiles });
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
      for (let depth = 1; depth < segments.length && segments[0] !== DRIVE_TRANSFERS_ROOT; depth += 1) {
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
    const failures = Math.max(...group.map((rel) => retryAt.get(rel)?.failures ?? 0)) + 1;
    const retryAfter = error instanceof BackendRequestError && error.retryAfterMs ? error.retryAfterMs : 0;
    const wait = Math.max(retryAfter, Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1)));
    for (const rel of group) retryAt.set(rel, { at: Date.now() + wait, failures });
    later(wait, schedule);
    log("path-failed", { path: group[0], ...(group.length > 1 ? { files: group.length } : {}), error: describe(error), retryInMs: wait });
  };

  const runAll = async (jobs: Array<() => Promise<void>>) => {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(TRANSFERS, jobs.length) }, async () => {
        while (next < jobs.length && !stopped) await jobs[next++]!();
      }),
    );
  };

  const pass = async (): Promise<void> => {
    if (!db && !(await openState())) {
      later(LOCK_RETRY_MS, schedule);
      return;
    }
    const active = await ensureSession();
    if (!active) return;
    const { client, key: owner } = active;
    await recoverClaims(owner);
    if (!watcher) startWatcher();
    if (remoteDirty || !remote) {
      remoteDirty = false;
      try {
        remote = await refreshRemote(client);
      } catch (error) {
        remoteDirty = true;
        log("list-failed", { error: describe(error) });
        later(RETRY_BASE_MS, schedule);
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
    const localByCase = new Map([...local.keys()].map((rel) => [caseKey(rel), rel]));
    const bases = allBases(owner);
    const paths = new Set<string>([...snapshot.keys(), ...local.keys(), ...bases.keys()]);
    const spelling = foldCase ? caseSpellings(owner, paths, snapshot, local, localByCase, bases) : null;
    const distinct = spelling?.distinct;
    const seenCase = new Map<string, string>();
    const downloads: Array<{ rel: string; entry: RemoteEntry; expected: LocalEntry | null }> = [];
    const uploads: Array<{ rel: string; local: LocalEntry; base: BaseEntry | null; replace: boolean }> = [];
    const localRemovals: Array<{ rel: string; base: BaseEntry }> = [];
    const remoteDeletions: string[] = [];
    // Gone from the Drive and not seen here: the base is the only record that this file was ever synced, so it
    // goes only once the file is genuinely missing. Kept while the scan merely couldn't see it, the next scan
    // that does finds it unchanged and removes it, instead of uploading it again as new.
    const forgotten: string[] = [];
    let unsettled = false;
    let minSettleRemainingMs = SETTLE_MS;
    const now = Date.now();

    for (const rel of [...paths].sort()) {
      if (!syncable(rel)) {
        dropBase(owner, rel);
        continue;
      }
      const folded = caseKey(rel);
      const separate = distinct?.has(folded) ?? false;
      const chosen = spelling?.chosen.get(folded);
      if (chosen !== undefined && chosen !== rel) continue;
      const holder = seenCase.get(folded);
      if (!separate && holder !== undefined && holder !== rel) continue;
      seenCase.set(folded, rel);
      if (!due(rel)) continue;
      const r = snapshot.get(rel) ?? null;
      const l = local.get(rel) ?? (separate ? undefined : local.get(localByCase.get(folded) ?? "")) ?? null;
      const b = bases.get(rel) ?? null;
      const remoteMoved = r ? !b || r.updatedAt !== b.remoteUpdatedAt : Boolean(b);
      const localMoved = l ? !b || !sameLocal(l, b) : Boolean(b);
      const settleWindow = rel.startsWith(`${DRIVE_TRANSFERS_ROOT}/`) ? TRANSFERS_SETTLE_MS : SETTLE_MS;
      if (l && localMoved && now - l.mtimeMs < settleWindow) {
        unsettled = true;
        minSettleRemainingMs = Math.min(minSettleRemainingMs, Math.max(25, settleWindow - (now - l.mtimeMs)));
        continue;
      }
      if (!remoteMoved && !localMoved) {
        if (b && !r && !l) forgotten.push(rel);
        continue;
      }
      if (remoteMoved && !localMoved) {
        if (r) downloads.push({ rel, entry: r, expected: l });
        else if (b) localRemovals.push({ rel, base: b });
        continue;
      }
      if (!remoteMoved && localMoved) {
        if (l) uploads.push({ rel, local: l, base: b, replace: Boolean(b && r) });
        else if (b && r) remoteDeletions.push(rel);
        else if (b) forgotten.push(rel);
        continue;
      }
      if (r) downloads.push({ rel, entry: r, expected: null });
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

    downloads.sort((a, b) => a.entry.size - b.entry.size);
    const jobs: Array<() => Promise<void>> = [];
    for (const { rel, base } of localRemovals) {
      jobs.push(async () => {
        try {
          await removeLocal(owner, rel, base);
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
            if (!(await localGap(rel))) continue;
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
          if (!(await localGap(rel))) return;
          if ((await trashRemote(client, owner, rel, bases.get(rel)!)) === "conflict") remoteDirty = true;
        } catch (error) {
          failed(rel, error);
        }
      });
    }
    for (const { rel, local: l, base, replace } of uploads) {
      jobs.push(async () => {
        try {
          const outcome = await upload(client, owner, rel, l, base, replace);
          if (outcome === "unsettled") unsettled = true;
          if (outcome === "conflict") {
            remoteDirty = true;
            again = true;
          }
        } catch (error) {
          failed(rel, error);
        }
      });
    }
    for (const { rel, entry, expected } of downloads) {
      jobs.push(async () => {
        try {
          await download(client, owner, rel, entry, expected);
        } catch (error) {
          if (errorCode(error) === "NOT_FOUND" || (error instanceof BackendRequestError && error.code === "NOT_FOUND")) remoteDirty = true;
          else failed(rel, error);
        }
      });
    }
    await runAll(jobs);
    if (Object.values(counts).some((count) => count > 0)) {
      log("synced", { ...counts });
      counts = { downloaded: 0, uploaded: 0, removed: 0, trashed: 0 };
    }
    for (const rel of [...retryAt.keys()]) if (!paths.has(rel)) retryAt.delete(rel);
    if (unsettled) later(Math.max(25, minSettleRemainingMs), schedule);
    if (remoteDirty && jobs.length > 0) again = true;
  };

  const startWatcher = () => {
    try {
      watcher = watch(folder, { recursive: true }, (_event, name) => {
        if (typeof name === "string" && name.split(/[\\/]/).some((segment, index) => segment.startsWith(".") && !(index === 0 && segment === DRIVE_TRANSFERS_ROOT))) return;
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

  poll(LOCAL_POLL_MS, schedule);
  poll(REMOTE_POLL_MS, remoteChanged);
  schedule();

  return {
    folder,
    nudge: schedule,
    idle: async () => {
      while (running) await running;
    },
    stop: async () => {
      stopped = true;
      for (const cancel of timers) cancel();
      timers.clear();
      watcher?.close();
      watcher = null;
      await running?.catch(() => undefined);
      unwatchRemote();
      db?.close();
      db = null;
    },
  };
};