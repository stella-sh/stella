import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, openAsBlob, promises as fs, watch, type FSWatcher } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { BackendClient, BackendRequestError } from "@stella/contracts/backend/client";
import type { DriveFile } from "@stella/contracts/backend/drive";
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

type RemoteEntry = { updatedAt: number; size: number };
type LocalEntry = { size: number; mtimeMs: number; ino: string };
type BaseEntry = { remoteUpdatedAt: number; size: number; sha256: string; localMtimeMs: number; localIno: string };

const LIST_PAGE = 1_000;
const TRANSFERS = 4;
const SETTLE_MS = 2_000;
const LOCAL_DEBOUNCE_MS = 600;
const REMOTE_DEBOUNCE_MS = 400;
const LOCAL_POLL_MS = 60_000;
const REMOTE_POLL_MS = 5 * 60_000;
const OWNER_SETTLE_MS = 5_000;
const LOCK_RETRY_MS = 30_000;
const DISK_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 30 * 60_000;
const FOLDER_TRASH_LIMIT = 50;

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

const relSegmentsUsable = (rel: string): boolean => {
  if (!safeDriveRelativePath(rel) || rel.length > 1_024) return false;
  return rel.split("/").every((segment) => {
    if (segment.length > 255 || /[\u0000-\u001f\u007f]/.test(segment)) return false;
    if (process.platform === "win32" && WINDOWS_INVALID.test(segment)) return false;
    return !JUNK_NAME.test(segment);
  });
};

const syncable = (rel: string): boolean => isSyncedDrivePath(rel) && relSegmentsUsable(rel);

const foldCase = process.platform === "darwin" || process.platform === "win32";
const caseKey = (rel: string): string => (foldCase ? rel.normalize("NFC").toLowerCase() : rel);

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isVersionMismatch = (error: unknown): boolean =>
  error instanceof BackendRequestError && error.code === "CONFLICT" && error.reason === "drive_version_mismatch";

const oldServerRefused = (error: unknown, key: string): boolean =>
  error instanceof BackendRequestError && error.code === "BAD_REQUEST" && error.message.includes(key);

const conflictCopyName = (rel: string, deviceName: string, now: number, attempt: number): string => {
  const slash = rel.lastIndexOf("/");
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
  const name = rel.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const device = deviceName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").slice(0, 40) || "this computer";
  const date = new Date(now).toISOString().slice(0, 10);
  const counter = attempt > 1 ? ` ${attempt}` : "";
  return `${dir}${stem} (conflicted copy from ${device} ${date}${counter})${extension}`;
};

const sameLocal = (a: LocalEntry | null | undefined, b: { size: number; localMtimeMs: number; localIno: string } | null | undefined): boolean =>
  Boolean(a && b && a.size === b.size && a.mtimeMs === b.localMtimeMs && a.ino === b.localIno);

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
  let session: { key: string; baseUrl: string; client: BackendClient; unwatch: Array<() => void> } | null = null;
  let pendingOwner: { key: string; since: number } | null = null;
  let watcher: FSWatcher | null = null;
  const timers = new Set<() => void>();
  const retryAt = new Map<string, { at: number; failures: number }>();
  let localTimer: (() => void) | null = null;
  let counts = { downloaded: 0, uploaded: 0, removed: 0, trashed: 0 };
  let remoteTimer: (() => void) | null = null;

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
      connection.exec("COMMIT");
    } catch (error) {
      connection.close();
      if (/SQLITE_BUSY|database is locked/i.test(String(errorCode(error)) + describe(error))) return false;
      throw error;
    }
    db = connection;
    return true;
  };

  const unwatchRemote = () => {
    for (const stop of session?.unwatch ?? []) stop();
    session?.client.dispose();
    session = null;
    remote = null;
    remoteDirty = true;
  };

  const moveAside = async (from: string, to: string) => {
    const taken = await fs.lstat(to).catch(() => null);
    await fs.rename(from, taken ? `${to}-${Date.now()}` : to);
  };

  const adoptOwner = async (key: string) => {
    const current = meta("folder_owner");
    const exists = async (target: string) => Boolean(await fs.lstat(target).catch(() => null));
    if (current !== key) {
      watcher?.close();
      watcher = null;
      await fs.mkdir(parkedDir, { recursive: true });
      if (current && (await exists(folder))) {
        await moveAside(folder, path.join(parkedDir, current));
        log("folder-parked", { owner: current });
      }
      setMeta("folder_owner", key);
      retryAt.clear();
    }
    if (await exists(folder)) return;
    watcher?.close();
    watcher = null;
    const parked = path.join(parkedDir, key);
    if (await exists(parked)) {
      await fs.rename(parked, folder);
      log("folder-restored", { owner: key });
      return;
    }
    await fs.mkdir(folder, { recursive: true });
    if (clearBases(key) > 0) log("folder-recreated", { owner: key });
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

  const listRemote = async (client: BackendClient): Promise<Map<string, RemoteEntry>> => {
    const files = new Map<string, RemoteEntry>();
    for (const prefix of ["", `${DRIVE_TRANSFERS_ROOT}/`]) {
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
    }
    return files;
  };

  const listLocal = async (): Promise<Map<string, LocalEntry>> => {
    const files = new Map<string, LocalEntry>();
    const walk = async (dir: string, rel: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
        if (rel && errorCode(error) === "ENOENT") return [];
        throw error;
      });
      for (const entry of entries) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".") && !(rel === "" && entry.name === DRIVE_TRANSFERS_ROOT)) continue;
          await walk(path.join(dir, entry.name), childRel);
        } else if (entry.isFile() && syncable(childRel)) {
          const stat = await fs.lstat(path.join(dir, entry.name)).catch((error: unknown) => {
            if (errorCode(error) === "ENOENT") return null;
            throw error;
          });
          if (stat?.isFile()) files.set(childRel, localOf(stat));
        }
      }
    };
    await walk(folder, "");
    return files;
  };

  const localPath = (rel: string) => path.join(folder, ...rel.split("/"));

  const realParent = async (rel: string, create: boolean): Promise<boolean> => {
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

  const statLocal = async (rel: string): Promise<LocalEntry | null> => {
    const stat = await fs.lstat(localPath(rel)).catch(() => null);
    return stat?.isFile() ? localOf(stat) : null;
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

  const download = async (
    client: BackendClient,
    owner: string,
    rel: string,
    entry: RemoteEntry,
    expectedLocal: LocalEntry | null,
  ): Promise<void> => {
    const free = await fs.statfs(folder).then((stat) => Number(stat.bavail) * Number(stat.bsize)).catch(() => Infinity);
    if (free - entry.size < DISK_RESERVE_BYTES) throw new Error(`not enough free disk for ${entry.size} bytes`);
    const file = await client.call("drive.fileUrl", { path: rel });
    const response = await fetchWithInactivity(fetch, file.url, {}, { label: `Downloading ${rel}`, idleMs: REQUEST_BUDGET_MS.transferIdle });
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
      if (size !== file.sizeBytes) throw new Error(`received ${size} bytes but the Drive records ${file.sizeBytes}`);
      const sha256 = hash.digest("hex");
      const target = localPath(rel);
      await realParent(rel, true);
      const now = await statLocal(rel);
      if (now && !(expectedLocal && sameLocal(now, { size: expectedLocal.size, localMtimeMs: expectedLocal.mtimeMs, localIno: expectedLocal.ino }))) {
        if ((await hashFile(target).catch(() => null)) === sha256) {
          const name = path.basename(target);
          const onDisk = foldCase ? (await fs.readdir(path.dirname(target))).find((entry) => entry !== name && caseKey(entry) === caseKey(name)) : undefined;
          if (onDisk) await fs.rename(path.join(path.dirname(target), onDisk), target);
          const same = await statLocal(rel);
          if (same) putBase(owner, rel, { remoteUpdatedAt: entry.updatedAt, size, sha256, localMtimeMs: same.mtimeMs, localIno: same.ino });
          return;
        }
        await keepConflictedCopy(rel);
      }
      await fs.chmod(temporary, 0o644).catch(() => undefined);
      const placed = localOf(await fs.lstat(temporary));
      await fs.rename(temporary, target);
      putBase(owner, rel, { remoteUpdatedAt: entry.updatedAt, size, sha256, localMtimeMs: placed.mtimeMs, localIno: placed.ino });
      counts.downloaded += 1;
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  };

  const keepConflictedCopy = async (rel: string): Promise<void> => {
    const source = localPath(rel);
    if (!(await fs.lstat(source).catch(() => null))) return;
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const copyRel = conflictCopyName(rel, deps.deviceName, Date.now(), attempt);
      const destination = localPath(copyRel);
      try {
        await fs.link(source, destination);
        await fs.unlink(source);
        log("conflicted-copy", { path: rel, copy: copyRel });
        return;
      } catch (error: unknown) {
        if (errorCode(error) === "EEXIST") continue;
        if (await fs.lstat(destination).catch(() => null)) continue;
        await fs.rename(source, destination);
        log("conflicted-copy", { path: rel, copy: copyRel });
        return;
      }
    }
    throw new Error(`no free name for a conflicted copy of ${rel}`);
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
      const contentType = contentTypeFor(rel);
      const prepared = await client.call("drive.prepareUpload", {
        path: rel,
        sizeBytes: size,
        contentType,
        ...(replace ? {} : { ifAbsent: true }),
      });
      const body = size === 0 ? new Uint8Array(0) : await openAsBlob(staging, { type: prepared.contentType });
      const response = await putSignedUpload({ url: prepared.uploadUrl, contentType: prepared.contentType, body, label: `Uploading ${rel}` });
      if (!response.ok) throw new Error(`upload failed (${response.status})`);
      const finalize = (guarded: boolean) =>
        client.call("drive.finalizeUpload", {
          path: prepared.path,
          uploadId: prepared.uploadId,
          contentType: prepared.contentType,
          source: "agent",
          ...(replace ? {} : { ifAbsent: true }),
          ...(replace && guarded && base ? { expectedUpdatedAt: base.remoteUpdatedAt } : {}),
        });
      let record;
      try {
        record = await finalize(true);
      } catch (error) {
        if (!(replace && base && oldServerRefused(error, "expectedUpdatedAt"))) throw error;
        const page = await client.call("drive.list", { prefix: rel, order: "path", limit: 1 });
        if (page.files[0]?.path !== rel || page.files[0].updatedAt !== base.remoteUpdatedAt) return "conflict";
        record = await finalize(false);
      }
      if (record.keptExisting) return "conflict";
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
    if (now) await fs.unlink(localPath(rel)).catch((error) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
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

  const folderUnchanged = async (client: BackendClient, dir: string, rels: string[], bases: Map<string, BaseEntry>): Promise<boolean> => {
    const seen = new Set<string>();
    let after: string | undefined;
    for (;;) {
      const page: { files: DriveFile[]; more?: boolean } = await client.call("drive.list", {
        prefix: `${dir}/`,
        order: "path",
        limit: LIST_PAGE,
        ...(after !== undefined ? { after } : {}),
      });
      for (const file of page.files) {
        if (!file.path.startsWith(`${dir}/`)) continue;
        if (bases.get(file.path)?.remoteUpdatedAt !== file.updatedAt) return false;
        seen.add(file.path);
      }
      const last = page.files.at(-1);
      if (!page.more || !last) break;
      after = last.path;
    }
    return seen.size === rels.length && rels.every((rel) => seen.has(rel));
  };

  const trashRemoteFolder = async (client: BackendClient, owner: string, dir: string, rels: string[], bases: Map<string, BaseEntry>): Promise<boolean> => {
    if (!(await folderUnchanged(client, dir, rels, bases))) return false;
    await client.call("drive.moveToTrash", { paths: [`${dir}/`] });
    for (const rel of rels) {
      remote?.delete(rel);
      dropBase(owner, rel);
    }
    counts.trashed += rels.length;
    return true;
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
      const found = Boolean(await fs.lstat(localPath(dir)).catch(() => null));
      exists.set(dir, found);
      return found;
    };
    const folders = new Map<string, string[]>();
    for (const rel of deletions) {
      const segments = rel.split("/");
      let top: string | null = null;
      for (let depth = 1; depth < segments.length; depth += 1) {
        const dir = segments.slice(0, depth).join("/");
        if (dir === DRIVE_TRANSFERS_ROOT) continue;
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

  const due = (rel: string): boolean => (retryAt.get(rel)?.at ?? 0) <= Date.now();
  const failed = (rel: string, error: unknown) => {
    const failures = (retryAt.get(rel)?.failures ?? 0) + 1;
    const retryAfter = error instanceof BackendRequestError && error.retryAfterMs ? error.retryAfterMs : 0;
    const wait = Math.max(retryAfter, Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1)));
    retryAt.set(rel, { at: Date.now() + wait, failures });
    later(wait, schedule);
    log("path-failed", { path: rel, error: describe(error), retryInMs: wait });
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
    if (!watcher) startWatcher();
    if (remoteDirty || !remote) {
      remoteDirty = false;
      try {
        remote = await listRemote(client);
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
    const seenCase = new Map<string, string>();
    const downloads: Array<{ rel: string; entry: RemoteEntry; expected: LocalEntry | null }> = [];
    const uploads: Array<{ rel: string; local: LocalEntry; base: BaseEntry | null; replace: boolean }> = [];
    const localRemovals: Array<{ rel: string; base: BaseEntry }> = [];
    const remoteDeletions: string[] = [];
    let unsettled = false;
    const now = Date.now();

    for (const rel of [...paths].sort()) {
      const folded = caseKey(rel);
      const holder = seenCase.get(folded);
      if (holder !== undefined && holder !== rel) continue;
      seenCase.set(folded, rel);
      if (!due(rel)) continue;
      const r = snapshot.get(rel) ?? null;
      const l = local.get(rel) ?? local.get(localByCase.get(folded) ?? "") ?? null;
      const b = bases.get(rel) ?? null;
      const remoteMoved = r ? !b || r.updatedAt !== b.remoteUpdatedAt : Boolean(b);
      const localMoved = l ? !b || !sameLocal(l, b) : Boolean(b);
      if (l && localMoved && now - l.mtimeMs < SETTLE_MS) {
        unsettled = true;
        continue;
      }
      if (!remoteMoved && !localMoved) {
        if (b && !r && !l) dropBase(owner, rel);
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
        else if (b) dropBase(owner, rel);
        continue;
      }
      if (r) downloads.push({ rel, entry: r, expected: null });
      else if (l) uploads.push({ rel, local: l, base: null, replace: false });
      else dropBase(owner, rel);
    }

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
        try {
          if (await trashRemoteFolder(client, owner, dir, rels, bases)) return;
          for (const rel of rels) {
            if ((await trashRemote(client, owner, rel, bases.get(rel)!)) === "conflict") remoteDirty = true;
          }
        } catch (error) {
          failed(dir, error);
          remoteDirty = true;
        }
      });
    }
    for (const rel of remoteDeletions) {
      if (inFolders.has(rel)) continue;
      jobs.push(async () => {
        try {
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
    if (unsettled) later(SETTLE_MS, schedule);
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