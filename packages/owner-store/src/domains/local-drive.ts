import type {
  DriveExpectedFile,
  DriveFile,
  DriveFileRecord,
  DriveFileUrl,
  DriveFileVersions,
  DriveFinalizeResult,
  DriveMoveFailure,
  DriveMoveRequest,
  DrivePagePreview,
  DriveRestoreResult,
  DriveTrashEntry,
  DriveTrashListing,
} from "@stella/contracts/backend/drive";
import {
  DRIVE_FOLDER_TRASH_MAX_FILES,
  DRIVE_MOVE_MAX_FILES,
  DRIVE_TRASH_MAX_ITEMS,
  DRIVE_TRASH_RETENTION_DAYS,
  DRIVE_VERSIONS_MAX_PATHS,
} from "@stella/contracts/backend/drive";
import {
  isHtmlPagePath,
  PAGE_PREVIEW_CONTENT_TYPE,
  PAGE_PREVIEW_SHAPES,
  PAGE_PREVIEW_SOURCE_MAX_BYTES,
  type PagePreviewShape,
} from "@stella/contracts/page-preview";
import {
  DRIVE_TRANSFER_RETENTION_MS,
  DRIVE_TRANSFERS_ROOT,
  isDriveTransferPath,
  isHiddenDrivePath,
  listingHidesInternalFiles,
  NOT_HIDDEN_DRIVE_PATH_SQL,
} from "@stella/contracts/drive-hidden-paths";
import { driveListRange, driveListRangeSql } from "@stella/contracts/drive-list-range";
import { array, boolean, literal, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { CoreDomain, OwnerCoreContext, OwnerDbReader } from "../core.js";

export type LocalDriveBlobs = {
  uploadUrl(uploadId: string, expiresAt: number): string;
  staged(uploadId: string): number | null;
  name(): string;
  commit(uploadId: string, blob: string): void;
  discard(uploadId: string): void;
  remove(blob: string): void;
  readUrl(blob: string, file: { name: string; contentType: string }, expiresAt: number): string;
  pagePreview?(blob: string, page: { path: string }, shape: PagePreviewShape): Promise<string | null>;
};

const MAX_PATH_LENGTH = 1_024;
const MAX_SEGMENT_LENGTH = 255;
const MAX_CONTENT_TYPE_LENGTH = 255;
const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const DEFAULT_LIST_LIMIT = 1_000;
const MAX_LIST_LIMIT = 100_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024 * 1024;
const UPLOAD_TTL_MS = 60 * 60_000;
const READ_URL_TTL_MS = 60 * 60_000;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const LOCAL_DRIVE_MIGRATION = {
  id: "localDrive.1-init",
  statements: [
    `CREATE TABLE local_drive_files (
       path TEXT PRIMARY KEY,
       blob TEXT NOT NULL,
       name TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       source TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX local_drive_files_updated_at ON local_drive_files (updated_at)`,
    `CREATE TABLE local_drive_uploads (
       upload_id TEXT PRIMARY KEY,
       path TEXT NOT NULL,
       content_type TEXT NOT NULL,
       claimed_bytes INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
  ],
};

export const LOCAL_DRIVE_FILE_IDENTITY_MIGRATION = {
  id: "localDrive.2-file-identity",
  statements: [
    "ALTER TABLE local_drive_files ADD COLUMN file_id TEXT",
    "UPDATE local_drive_files SET file_id = lower(hex(randomblob(16))) WHERE file_id IS NULL",
    "CREATE UNIQUE INDEX local_drive_files_file_id ON local_drive_files (file_id)",
    `INSERT OR IGNORE INTO local_owner_imports (item, subject, mark, updated_at)
       SELECT 'file:' || f.file_id, c.subject,
              CASE WHEN c.mark = CAST(f.updated_at AS TEXT) THEN f.blob ELSE c.mark END,
              c.updated_at
         FROM local_owner_imports c JOIN local_drive_files f ON c.item = 'drive:' || f.path
        WHERE f.created_at <= c.updated_at`,
    "DELETE FROM local_owner_imports WHERE substr(item, 1, 6) = 'drive:'",
    `CREATE TRIGGER local_drive_files_deleted AFTER DELETE ON local_drive_files
     BEGIN
       DELETE FROM local_owner_imports WHERE item = 'file:' || OLD.file_id;
     END`,
  ],
};

export const LOCAL_DRIVE_UPLOAD_RECEIPT_MIGRATION = {
  id: "localDrive.3-upload-receipt",
  statements: ["ALTER TABLE local_drive_files ADD COLUMN upload_id TEXT"],
};

export const LOCAL_DRIVE_RECEIPT_BLOB_MIGRATION = {
  id: "localDrive.4-receipt-blob",
  statements: [
    "ALTER TABLE local_drive_files ADD COLUMN upload_blob TEXT",
    "ALTER TABLE local_drive_uploads ADD COLUMN create_only INTEGER NOT NULL DEFAULT 0",
    "UPDATE local_drive_files SET upload_id = NULL WHERE upload_id IS NOT NULL",
    `CREATE TRIGGER local_drive_files_receipt_insert AFTER INSERT ON local_drive_files
     WHEN NEW.upload_id IS NOT NULL AND NEW.upload_blob IS NOT NEW.blob
     BEGIN
       UPDATE local_drive_files SET upload_id = NULL, upload_blob = NULL WHERE path = NEW.path;
     END`,
    `CREATE TRIGGER local_drive_files_receipt_update AFTER UPDATE OF blob, upload_id, upload_blob ON local_drive_files
     WHEN NEW.upload_id IS NOT NULL AND NEW.upload_blob IS NOT NEW.blob
     BEGIN
       UPDATE local_drive_files SET upload_id = NULL, upload_blob = NULL WHERE path = NEW.path;
     END`,
  ],
};

export const LOCAL_DRIVE_BLOB_INDEX_MIGRATION = {
  id: "localDrive.5-blob-index",
  statements: ["CREATE INDEX IF NOT EXISTS local_drive_files_blob ON local_drive_files (blob)"],
};

export const LOCAL_DRIVE_TRASH_MIGRATION = {
  id: "localDrive.6-trash",
  statements: [
    `CREATE TABLE local_drive_trash_entries (
       id TEXT PRIMARY KEY,
       path TEXT NOT NULL,
       name TEXT NOT NULL,
       kind TEXT NOT NULL,
       files INTEGER NOT NULL,
       bytes INTEGER NOT NULL,
       content_type TEXT,
       deleted_at INTEGER NOT NULL,
       purge_at INTEGER NOT NULL
     )`,
    "CREATE INDEX local_drive_trash_entries_deleted ON local_drive_trash_entries (deleted_at)",
    "CREATE INDEX local_drive_trash_entries_purge ON local_drive_trash_entries (purge_at)",
    `CREATE TABLE local_drive_trash (
       entry TEXT NOT NULL,
       path TEXT NOT NULL,
       file_id TEXT,
       blob TEXT NOT NULL,
       name TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       source TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (entry, path)
     )`,
    "CREATE INDEX local_drive_trash_blob ON local_drive_trash (blob)",
    `CREATE TABLE local_drive_trash_claims (
       item TEXT PRIMARY KEY,
       subject TEXT NOT NULL,
       mark TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

export const LOCAL_DRIVE_VERSION_FLOOR_MIGRATION = {
  id: "localDrive.7-version-floor",
  statements: [
    `CREATE TABLE local_drive_version_floor (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       stamp INTEGER NOT NULL
     )`,
    `INSERT INTO local_drive_version_floor (id, stamp)
       SELECT 1, COALESCE(MAX(stamp), 0) FROM (
         SELECT MAX(updated_at) AS stamp FROM local_drive_files
         UNION ALL SELECT MAX(updated_at) FROM local_drive_trash
       )`,
  ],
};

const nextVersionStamp = (ctx: OwnerCoreContext): number => {
  const floor = ctx.db.one<{ stamp: number }>("SELECT stamp FROM local_drive_version_floor WHERE id = 1")?.stamp ?? 0;
  const stamp = Math.max(Date.now(), ctx.now, floor + 1);
  ctx.db.run(
    "INSERT INTO local_drive_version_floor (id, stamp) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET stamp = excluded.stamp",
    stamp,
  );
  return stamp;
};

const TRASH_RETENTION_MS = DRIVE_TRASH_RETENTION_DAYS * 24 * 60 * 60_000;
const TRASH_LIST_DEFAULT = 100;
const TRASH_LIST_MAX = 500;
const TRASH_RENAME_TRIES = 1_000;
const TRASH_COLUMNS = "path, file_id, blob, name, size_bytes, content_type, source, created_at, updated_at";

type TrashEntryRow = {
  id: string;
  path: string;
  name: string;
  kind: "file" | "folder";
  files: number;
  bytes: number;
  content_type: string | null;
  deleted_at: number;
  purge_at: number;
};

type TrashFileRow = {
  entry: string;
  path: string;
  file_id: string | null;
  blob: string;
  name: string;
  size_bytes: number;
  content_type: string;
  source: string;
  created_at: number;
  updated_at: number;
};

const trashEntryOf = (row: TrashEntryRow): DriveTrashEntry => ({
  id: row.id,
  path: row.path,
  name: row.name,
  kind: row.kind,
  files: row.files,
  sizeBytes: row.bytes,
  contentType: row.content_type,
  deletedAt: row.deleted_at,
  purgeAt: row.purge_at,
});

type FileRow = {
  path: string;
  blob: string;
  upload_id: string | null;
  upload_blob: string | null;
  name: string;
  size_bytes: number;
  content_type: string;
  source: string;
  created_at: number;
  updated_at: number;
};

type UploadRow = {
  upload_id: string;
  path: string;
  content_type: string;
  claimed_bytes: number;
  expires_at: number;
  create_only: number;
};

const invalid = (message: string) => new RpcError("BAD_REQUEST", message);

export const normalizeLocalDrivePath = (raw: string): string => {
  const value = (raw ?? "").trim().split("\\").join("/");
  if (!value) throw invalid("A drive path is required.");
  if (value.length > MAX_PATH_LENGTH) throw invalid(`Drive paths must be ${MAX_PATH_LENGTH} characters or fewer.`);
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) throw invalid("Drive paths must be relative to the drive root.");
  const segments = value.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) throw invalid("A drive path is required.");
  for (const segment of segments) {
    if (segment === "." || segment === "..") throw invalid("Drive paths may not contain '.' or '..' segments.");
    if (segment.length > MAX_SEGMENT_LENGTH) throw invalid(`Each drive path segment must be ${MAX_SEGMENT_LENGTH} characters or fewer.`);
    if (CONTROL.test(segment)) throw invalid("Drive paths may not contain control characters.");
  }
  return segments.join("/");
};

const normalizePrefix = (raw: string | undefined): string => {
  const value = (raw ?? "").trim().split("\\").join("/");
  if (!value || value === "/") return "";
  const normalized = normalizeLocalDrivePath(value);
  return value.endsWith("/") ? `${normalized}/` : normalized;
};

const normalizeContentType = (raw: string | undefined): string => {
  const value = (raw ?? "").trim();
  return !value || value.length > MAX_CONTENT_TYPE_LENGTH || CONTROL.test(value) ? DEFAULT_CONTENT_TYPE : value;
};

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const fileOf = (row: FileRow): DriveFile => ({
  path: row.path,
  name: row.name,
  sizeBytes: row.size_bytes,
  contentType: row.content_type,
  source: row.source,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  version: row.blob,
});

const recordOf = (row: FileRow): DriveFileRecord => ({
  path: row.path,
  name: row.name,
  sizeBytes: row.size_bytes,
  contentType: row.content_type,
  updatedAt: row.updated_at,
});

// The live view is always newest first, under a prefix too (as in the cloud store): a watch on a prefix with a limit
// of 1 then sees every file that arrives or changes there.
const listFiles = (db: OwnerDbReader, args: { prefix?: string; limit?: number }, now: number): DriveFile[] =>
  listPage(db, { ...args, order: "newest" }, 0, now).files;

const TRANSFERS_RANGE = driveListRangeSql(driveListRange(`${DRIVE_TRANSFERS_ROOT}/`));
// Every row isDriveTransferPath() counts as a transfer, the bare ".transfers" path included.
const TRANSFER_ROWS = { sql: `(path = ? OR (${TRANSFERS_RANGE.sql}))`, values: [DRIVE_TRANSFERS_ROOT, ...TRANSFERS_RANGE.values] };

// This store has no timer to expire transfers on the dot (the sweep runs on writes), so a listing leaves out
// transfers past their 14 days itself: a synced folder then removes its copy on the next pass.
const listPage = (
  db: OwnerDbReader,
  args: { prefix?: string; limit?: number; after?: string; order?: "path" | "newest" },
  extra: 0 | 1,
  now: number,
): { files: DriveFile[]; more: boolean } => {
  const prefix = normalizePrefix(args.prefix);
  const ranged = Boolean(prefix) || args.after !== undefined || args.order === "path";
  const order = args.order === "newest" ? "updated_at DESC, path" : "path";
  const pageLimit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(args.limit ?? DEFAULT_LIST_LIMIT)));
  const limit = pageLimit + extra;
  const range = driveListRangeSql(driveListRange(prefix, args.after));
  const hideInternal = listingHidesInternalFiles(prefix);
  const hidden = hideInternal ? ` AND ${NOT_HIDDEN_DRIVE_PATH_SQL}` : "";
  const live = `NOT (${TRANSFER_ROWS.sql} AND updated_at <= ?)`;
  const cutoff = now - DRIVE_TRANSFER_RETENTION_MS;
  const rows = ranged
    ? db.all<FileRow>(
        `SELECT * FROM local_drive_files WHERE ${range.sql}${hidden} AND ${live} ORDER BY ${order} LIMIT ?`,
        ...range.values,
        ...TRANSFER_ROWS.values,
        cutoff,
        limit,
      )
    : db.all<FileRow>(
        `SELECT * FROM local_drive_files WHERE ${live}${hidden} ORDER BY updated_at DESC, path LIMIT ?`,
        ...TRANSFER_ROWS.values,
        cutoff,
        limit,
      );
  return { files: rows.slice(0, pageLimit).map(fileOf), more: rows.length > pageLimit };
};

const fileVersions = (db: OwnerDbReader, paths: string[]): DriveFileVersions => {
  const versions: DriveFileVersions = {};
  for (const requested of paths) {
    let path: string;
    try {
      path = normalizeLocalDrivePath(requested);
    } catch {
      versions[requested] = null;
      continue;
    }
    versions[requested] = db.one<{ blob: string }>("SELECT blob FROM local_drive_files WHERE path = ?", path)?.blob ?? null;
  }
  return versions;
};

const sweepUploads = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs): void => {
  for (const row of ctx.db.all<UploadRow>("SELECT * FROM local_drive_uploads WHERE expires_at < ?", ctx.now)) {
    ctx.db.run("DELETE FROM local_drive_uploads WHERE upload_id = ?", row.upload_id);
    blobs.discard(row.upload_id);
  }
};

const releaseBlob = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs, blob: string): void => {
  const release = () => {
    if (ctx.db.one("SELECT 1 AS found FROM local_drive_files WHERE blob = ?", blob)) return;
    if (ctx.db.one("SELECT 1 AS found FROM local_drive_trash WHERE blob = ?", blob)) return;
    blobs.remove(blob);
  };
  if (ctx.db.transaction) ctx.db.transaction(release);
  else release();
};

const inTransaction = <T>(ctx: OwnerCoreContext, fn: () => T): T => (ctx.db.transaction ? ctx.db.transaction(fn) : fn());

const trashPath = (
  ctx: OwnerCoreContext,
  path: string,
  now: number,
  kind: "file" | "folder" | "any",
  expectedUpdatedAt?: number,
  members?: readonly DriveExpectedFile[],
): DriveTrashEntry | { dropped: string[] } | null =>
  inTransaction(ctx, () => {
    const file = kind === "folder" ? null : ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
    if (kind === "file" && !file) return null;
    if (file && expectedUpdatedAt !== undefined && file.updated_at !== expectedUpdatedAt) {
      throw versionMismatch();
    }
    const range = driveListRangeSql(driveListRange(`${path}/`));
    const selections = members
      ? members.map((member) => ({ sql: "path = ?", values: [member.path] }))
      : [file ? { sql: "path = ?", values: [path] } : range];
    if (members) {
      for (const member of members) {
        const row = ctx.db.one<{ updated_at: number }>("SELECT updated_at FROM local_drive_files WHERE path = ?", member.path);
        if (row?.updated_at !== member.updatedAt) throw versionMismatch();
      }
    } else if (!file && !ctx.db.one(`SELECT 1 AS found FROM local_drive_files WHERE ${range.sql} LIMIT 1`, ...range.values)) return null;
    if (isDriveTransferPath(path)) {
      // Transfers never show in Recently deleted: once the checks above pass, they are simply gone. Only one
      // named file at a time, never a whole folder: that could take a transfer written after the caller looked.
      if (!file) return null;
      const own = { sql: "path = ?", values: [path] };
      const dropped = ctx.db.all<{ blob: string }>(`SELECT blob FROM local_drive_files WHERE ${own.sql}`, ...own.values).map((row) => row.blob);
      ctx.db.run(`DELETE FROM local_drive_files WHERE ${own.sql}`, ...own.values);
      return { dropped };
    }
    const id = `trash-${crypto.randomUUID()}`;
    for (const rows of selections) {
      ctx.db.run(
        `INSERT INTO local_drive_trash (entry, ${TRASH_COLUMNS}) SELECT ?, ${TRASH_COLUMNS} FROM local_drive_files WHERE ${rows.sql}`,
        id,
        ...rows.values,
      );
    }
    ctx.db.run(
      `INSERT OR REPLACE INTO local_drive_trash_claims (item, subject, mark, updated_at)
       SELECT c.item, c.subject, c.mark, c.updated_at FROM local_owner_imports c
         JOIN local_drive_trash t ON c.item = 'file:' || t.file_id WHERE t.entry = ?`,
      id,
    );
    for (const rows of selections) ctx.db.run(`DELETE FROM local_drive_files WHERE ${rows.sql}`, ...rows.values);
    const totals = ctx.db.one<{ files: number; bytes: number | null }>(
      "SELECT COUNT(*) AS files, SUM(size_bytes) AS bytes FROM local_drive_trash WHERE entry = ?",
      id,
    );
    const entry: TrashEntryRow = {
      id,
      path,
      name: file?.name ?? nameOf(path),
      kind: file ? "file" : "folder",
      files: totals?.files ?? 0,
      bytes: totals?.bytes ?? 0,
      content_type: file?.content_type ?? null,
      deleted_at: now,
      purge_at: now + TRASH_RETENTION_MS,
    };
    ctx.db.run(
      `INSERT INTO local_drive_trash_entries (id, path, name, kind, files, bytes, content_type, deleted_at, purge_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.id,
      entry.path,
      entry.name,
      entry.kind,
      entry.files,
      entry.bytes,
      entry.content_type,
      entry.deleted_at,
      entry.purge_at,
    );
    return trashEntryOf(entry);
  });

const purgeTrashEntry = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs, id: string): boolean => {
  const gone = inTransaction(ctx, () => {
    if (!ctx.db.one("SELECT 1 AS found FROM local_drive_trash_entries WHERE id = ?", id)) return null;
    const names = ctx.db.all<{ blob: string }>("SELECT DISTINCT blob FROM local_drive_trash WHERE entry = ?", id).map((row) => row.blob);
    ctx.db.run(
      "DELETE FROM local_drive_trash_claims WHERE item IN (SELECT 'file:' || file_id FROM local_drive_trash WHERE entry = ? AND file_id IS NOT NULL)",
      id,
    );
    ctx.db.run("DELETE FROM local_drive_trash WHERE entry = ?", id);
    ctx.db.run("DELETE FROM local_drive_trash_entries WHERE id = ?", id);
    return names;
  });
  if (!gone) return false;
  for (const blob of gone) releaseBlob(ctx, blobs, blob);
  return true;
};

const sweepTransfers = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs): void => {
  const due = ctx.db.all<{ path: string; blob: string }>(
    `SELECT path, blob FROM local_drive_files WHERE ${TRANSFER_ROWS.sql} AND updated_at <= ? LIMIT 200`,
    ...TRANSFER_ROWS.values,
    ctx.now - DRIVE_TRANSFER_RETENTION_MS,
  );
  for (const row of due) {
    ctx.db.run("DELETE FROM local_drive_files WHERE path = ? AND blob = ?", row.path, row.blob);
    releaseBlob(ctx, blobs, row.blob);
  }
};

const sweepTrash = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs): void => {
  sweepTransfers(ctx, blobs);
  // Transfers deleted before they stopped going to Recently deleted are hidden there and go with the next sweep.
  for (const row of ctx.db.all<{ id: string }>(
    `SELECT id FROM local_drive_trash_entries WHERE purge_at <= ? OR ${TRANSFER_ROWS.sql} LIMIT 200`,
    ctx.now,
    ...TRANSFER_ROWS.values,
  )) {
    purgeTrashEntry(ctx, blobs, row.id);
  }
};

const moveToTrash = (
  ctx: OwnerCoreContext,
  blobs: LocalDriveBlobs,
  rawPaths: readonly string[],
  exact = false,
  expectedUpdatedAt?: number,
  expectedFiles?: readonly DriveExpectedFile[],
): { entries: DriveTrashEntry[]; missing: string[] } => {
  const members = expectedFiles ? folderMembers(rawPaths, expectedFiles, expectedUpdatedAt) : undefined;
  sweepTrash(ctx, blobs);
  const now = Math.max(Date.now(), ctx.now);
  const entries: DriveTrashEntry[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPaths) {
    let path: string;
    try {
      path = normalizeLocalDrivePath(raw);
    } catch {
      missing.push(raw);
      continue;
    }
    const kind = /[\\/]\s*$/.test(raw) ? "folder" : exact ? "file" : "any";
    if (seen.has(`${kind}:${path}`)) continue;
    seen.add(`${kind}:${path}`);
    const entry = trashPath(ctx, path, now, kind, expectedUpdatedAt, members);
    if (entry && "dropped" in entry) for (const blob of entry.dropped) releaseBlob(ctx, blobs, blob);
    else if (entry) entries.push(entry);
    else missing.push(raw);
  }
  return { entries, missing };
};

/**
 * Moves files in place: the row keeps its blob and identity (so its import claim follows it) under the new path at a
 * new revision, and nothing goes to Recently deleted. Paths the Drive keeps for itself aren't moved.
 */
const moveFiles = (
  ctx: OwnerCoreContext,
  moves: readonly DriveMoveRequest[],
): { moved: Array<DriveFileRecord & { from: string; version: string }>; failed: DriveMoveFailure[] } =>
  inTransaction(ctx, () => {
    const moved: Array<DriveFileRecord & { from: string; version: string }> = [];
    const failed: DriveMoveFailure[] = [];
    const fileAt = (path: string) => ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
    for (const move of moves) {
      let from: string;
      let to: string;
      try {
        from = normalizeLocalDrivePath(move.from);
        to = normalizeLocalDrivePath(move.to);
      } catch {
        failed.push({ from: move.from, to: move.to, reason: "not_movable" });
        continue;
      }
      if (from === to || isHiddenDrivePath(from) || isHiddenDrivePath(to)) {
        failed.push({ from: move.from, to: move.to, reason: "not_movable" });
        continue;
      }
      const row = fileAt(from);
      if (!row) {
        failed.push({ from: move.from, to: move.to, reason: "missing" });
        continue;
      }
      if (move.expectedUpdatedAt !== undefined && row.updated_at !== move.expectedUpdatedAt) {
        failed.push({ from: move.from, to: move.to, reason: "changed" });
        continue;
      }
      const range = driveListRangeSql(driveListRange(`${to}/`));
      const segments = to.split("/");
      const taken =
        fileAt(to) !== null ||
        ctx.db.one<{ found: number }>(`SELECT 1 AS found FROM local_drive_files WHERE ${range.sql} LIMIT 1`, ...range.values) !== null ||
        segments.slice(0, -1).some((_, index) => fileAt(segments.slice(0, index + 1).join("/")) !== null);
      if (taken) {
        failed.push({ from: move.from, to: move.to, reason: "taken" });
        continue;
      }
      const updatedAt = nextVersionStamp(ctx);
      ctx.db.run("UPDATE local_drive_files SET path = ?, name = ?, updated_at = ? WHERE path = ?", to, nameOf(to), updatedAt, from);
      moved.push({ from, path: to, name: nameOf(to), sizeBytes: row.size_bytes, contentType: row.content_type, updatedAt, version: row.blob });
    }
    return { moved, failed };
  });
const versionMismatch = (): RpcError =>
  new RpcError("CONFLICT", "That file changed since it was shown, so it wasn't deleted. Look at it again first.", { reason: "drive_version_mismatch" });

const folderMembers = (
  paths: readonly string[],
  expected: readonly DriveExpectedFile[],
  expectedUpdatedAt: number | undefined,
): DriveExpectedFile[] => {
  if (expectedUpdatedAt !== undefined || paths.length !== 1 || !/[\\/]\s*$/.test(paths[0]!)) {
    throw new RpcError("BAD_REQUEST", "expectedFiles needs exactly one folder path.");
  }
  if (expected.length === 0) throw new RpcError("BAD_REQUEST", "expectedFiles needs at least one file.");
  const folder = normalizeLocalDrivePath(paths[0]!);
  // Transfers are deleted outright, not kept in Recently deleted, so they're only ever removed one checked file at a time.
  if (isDriveTransferPath(folder)) throw new RpcError("BAD_REQUEST", "expectedFiles can't name a transfers folder.");
  const seen = new Set<string>();
  return expected.map((file) => {
    const path = normalizeLocalDrivePath(file.path);
    if (!path.startsWith(`${folder}/`) || seen.has(path)) {
      throw new RpcError("BAD_REQUEST", "expectedFiles must name distinct files inside that folder.");
    }
    seen.add(path);
    return { path, updatedAt: file.updatedAt };
  });
};

class RestoreBlocked extends Error {}

const freeSiblingPath = (db: OwnerDbReader, path: string): string | null => {
  const slash = path.lastIndexOf("/");
  const folder = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; n <= TRASH_RENAME_TRIES; n += 1) {
    const candidate = `${folder}${stem} (${n})${extension}`;
    if (candidate.length > MAX_PATH_LENGTH || `${stem} (${n})${extension}`.length > MAX_SEGMENT_LENGTH) return null;
    if (!db.one("SELECT 1 AS found FROM local_drive_files WHERE path = ?", candidate)) return candidate;
  }
  return null;
};

const restoreEntries = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs, ids: readonly string[]): DriveRestoreResult => {
  sweepTrash(ctx, blobs);
  const result: DriveRestoreResult = { restored: [], failed: [] };
  for (const id of new Set(ids)) {
    let restored: DriveRestoreResult["restored"][number] | null;
    try {
      restored = inTransaction(ctx, () => {
      const entry = ctx.db.one<TrashEntryRow>("SELECT * FROM local_drive_trash_entries WHERE id = ?", id);
      if (!entry) return null;
      const taken = (path: string) => ctx.db.one("SELECT 1 AS found FROM local_drive_files WHERE path = ?", path) !== null;
      const root = entry.kind === "folder" && taken(entry.path) ? (freeSiblingPath(ctx.db, entry.path) ?? entry.path) : entry.path;
      let renamed = 0;
      for (const row of ctx.db.all<TrashFileRow>("SELECT * FROM local_drive_trash WHERE entry = ? ORDER BY path", id)) {
        let path = root === entry.path || !row.path.startsWith(`${entry.path}/`) ? row.path : `${root}${row.path.slice(entry.path.length)}`;
        let name = row.name;
        if (taken(path)) {
          const sibling = freeSiblingPath(ctx.db, path);
          if (!sibling) throw new RestoreBlocked(`${entry.name} couldn't be restored: ${row.name} has no free name beside the file now at ${path}.`);
          path = sibling;
          name = nameOf(sibling);
          renamed += 1;
        }
        ctx.db.run(
          `INSERT INTO local_drive_files (path, file_id, blob, upload_id, upload_blob, name, size_bytes, content_type, source, created_at, updated_at)
           VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
          path,
          row.file_id ?? crypto.randomUUID(),
          row.blob,
          name,
          row.size_bytes,
          row.content_type,
          row.source,
          row.created_at,
          nextVersionStamp(ctx),
        );
      }
      ctx.db.run(
        `INSERT OR IGNORE INTO local_owner_imports (item, subject, mark, updated_at)
         SELECT c.item, c.subject, c.mark, c.updated_at FROM local_drive_trash_claims c
           JOIN local_drive_trash t ON c.item = 'file:' || t.file_id WHERE t.entry = ?`,
        id,
      );
      ctx.db.run(
        "DELETE FROM local_drive_trash_claims WHERE item IN (SELECT 'file:' || file_id FROM local_drive_trash WHERE entry = ? AND file_id IS NOT NULL)",
        id,
      );
      ctx.db.run("DELETE FROM local_drive_trash WHERE entry = ?", id);
      ctx.db.run("DELETE FROM local_drive_trash_entries WHERE id = ?", id);
      return { id, path: root, files: entry.files, renamed };
      });
    } catch (error) {
      if (!(error instanceof RestoreBlocked)) throw error;
      result.failed.push({ id, reason: error.message });
      continue;
    }
    if (restored) result.restored.push(restored);
    else result.failed.push({ id, reason: "That is no longer in Recently deleted." });
  }
  return result;
};

const listTrash = (db: OwnerDbReader, args: { limit?: number }): DriveTrashListing => {
  const limit = Math.min(TRASH_LIST_MAX, Math.max(1, Math.floor(args.limit ?? TRASH_LIST_DEFAULT)));
  const rows = db.all<TrashEntryRow>(
    `SELECT * FROM local_drive_trash_entries WHERE NOT ${TRANSFER_ROWS.sql} ORDER BY deleted_at DESC, id LIMIT ?`,
    ...TRANSFER_ROWS.values,
    limit + 1,
  );
  const totals = db.one<{ files: number | null; bytes: number | null }>(
    `SELECT SUM(files) AS files, SUM(bytes) AS bytes FROM local_drive_trash_entries WHERE NOT ${TRANSFER_ROWS.sql}`,
    ...TRANSFER_ROWS.values,
  );
  return { entries: rows.slice(0, limit).map(trashEntryOf), files: totals?.files ?? 0, sizeBytes: totals?.bytes ?? 0, more: rows.length > limit };
};

const hasReceipt = (row: FileRow, uploadId: string): boolean =>
  row.upload_id === uploadId && row.upload_blob !== null && row.upload_blob === row.blob;

type FinalizeOutcome =
  | { kind: "done"; record: DriveFinalizeResult; replaced: string | null }
  | { kind: "kept"; record: DriveFinalizeResult; uploadId: string }
  | { kind: "refused"; uploadId: string; error: RpcError };

const pathArg = string({ min: 1, max: MAX_PATH_LENGTH * 4 });

export const createLocalDrive = (blobs: LocalDriveBlobs): CoreDomain => ({
  name: "localDrive",
  migrations: [
    LOCAL_DRIVE_MIGRATION,
    LOCAL_DRIVE_FILE_IDENTITY_MIGRATION,
    LOCAL_DRIVE_UPLOAD_RECEIPT_MIGRATION,
    LOCAL_DRIVE_RECEIPT_BLOB_MIGRATION,
    LOCAL_DRIVE_BLOB_INDEX_MIGRATION,
    LOCAL_DRIVE_TRASH_MIGRATION,
    LOCAL_DRIVE_VERSION_FLOOR_MIGRATION,
  ],
  calls: {
    "drive.prepareUpload": {
      scope: "owner",
      parse: object({
        path: pathArg,
        sizeBytes: number({ min: 0 }),
        contentType: optional(string({ max: 1_000 })),
        sendWithoutSavingIfFull: optional(boolean()),
        ifAbsent: optional(boolean()),
      }),
      handler: (ctx, args) => {
        enforceOwnerRateLimit(ctx.db, ctx.now, "drive.upload", { count: 120, windowMs: 60_000 }, "Too many drive uploads. Wait a moment and try again.");
        sweepUploads(ctx, blobs);
        sweepTransfers(ctx, blobs);
        const path = normalizeLocalDrivePath(args.path);
        const sizeBytes = Math.floor(args.sizeBytes);
        if (sizeBytes > MAX_FILE_BYTES) throw invalid("That file is too large for one drive upload.");
        const contentType = normalizeContentType(args.contentType);
        const uploadId = crypto.randomUUID();
        const expiresAt = ctx.now + UPLOAD_TTL_MS;
        const createOnly = args.ifAbsent === true || !ctx.db.one("SELECT 1 AS found FROM local_drive_files WHERE path = ?", path);
        ctx.db.run(
          "INSERT INTO local_drive_uploads (upload_id, path, content_type, claimed_bytes, expires_at, create_only) VALUES (?, ?, ?, ?, ?, ?)",
          uploadId,
          path,
          contentType,
          sizeBytes,
          expiresAt,
          createOnly ? 1 : 0,
        );
        return { path, uploadId, uploadUrl: blobs.uploadUrl(uploadId, expiresAt), contentType };
      },
    },
    "drive.finalizeUpload": {
      scope: "owner",
      parse: object({
        path: pathArg,
        uploadId: string({ min: 1, max: 200 }),
        contentType: optional(string({ max: 1_000 })),
        source: optional(string({ max: 200 })),
        ifAbsent: optional(boolean()),
        expectedUpdatedAt: optional(number()),
      }),
      handler: (ctx, args): DriveFinalizeResult => {
        const path = normalizeLocalDrivePath(args.path);
        const uploadId = args.uploadId.trim();
        if (!ctx.db.transaction) throw new RpcError("UNAVAILABLE", "This store can't finalize uploads.");
        let moved: string | null = null;
        let outcome: FinalizeOutcome;
        try {
          outcome = ctx.db.transaction((): FinalizeOutcome => {
            moved = null;
            const installed = ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
            const pending = ctx.db.one<UploadRow>("SELECT * FROM local_drive_uploads WHERE upload_id = ?", uploadId);
            if (!pending) {
              if (installed && hasReceipt(installed, uploadId)) return { kind: "done", record: recordOf(installed), replaced: null };
              if (args.ifAbsent && installed) return { kind: "done", record: { ...recordOf(installed), keptExisting: true }, replaced: null };
              throw new RpcError("NOT_FOUND", "That upload is no longer pending. Start the upload again.", { reason: "upload_not_found" });
            }
            if (pending.path !== path) throw invalid("Upload id does not belong to that drive path.");
            if ((args.ifAbsent || pending.create_only === 1) && installed) {
              ctx.db.run("DELETE FROM local_drive_uploads WHERE upload_id = ?", pending.upload_id);
              return { kind: "kept", record: { ...recordOf(installed), keptExisting: true }, uploadId: pending.upload_id };
            }
            if (args.expectedUpdatedAt !== undefined && (installed?.updated_at ?? null) !== args.expectedUpdatedAt) {
              ctx.db.run("DELETE FROM local_drive_uploads WHERE upload_id = ?", pending.upload_id);
              return {
                kind: "refused",
                uploadId: pending.upload_id,
                error: new RpcError("CONFLICT", "That file changed since this copy of it was read, so it wasn't replaced. Read it again first.", { reason: "drive_version_mismatch" }),
              };
            }
            const staged = blobs.staged(pending.upload_id);
            if (staged === null) throw new RpcError("NOT_FOUND", "That upload did not reach storage. Try uploading again.", { reason: "upload_not_found" });
            if (staged !== pending.claimed_bytes) {
              ctx.db.run("DELETE FROM local_drive_uploads WHERE upload_id = ?", pending.upload_id);
              return {
                kind: "refused",
                uploadId: pending.upload_id,
                error: invalid(
                  staged > pending.claimed_bytes
                    ? "The upload is larger than it said it would be."
                    : "The upload didn't arrive whole. Start the upload again.",
                ),
              };
            }
            const contentType = args.contentType ? normalizeContentType(args.contentType) : pending.content_type;
            const blob = blobs.name();
            const now = nextVersionStamp(ctx);
            ctx.db.run("DELETE FROM local_drive_uploads WHERE upload_id = ?", pending.upload_id);
            ctx.db.run(
              `INSERT INTO local_drive_files (path, file_id, blob, upload_id, upload_blob, name, size_bytes, content_type, source, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(path) DO UPDATE SET blob = excluded.blob, upload_id = excluded.upload_id, upload_blob = excluded.upload_blob,
                 name = excluded.name, size_bytes = excluded.size_bytes, content_type = excluded.content_type,
                 source = excluded.source, updated_at = excluded.updated_at`,
              path,
              crypto.randomUUID(),
              blob,
              pending.upload_id,
              blob,
              nameOf(path),
              staged,
              contentType,
              args.source?.trim() || "upload",
              installed?.created_at ?? now,
              now,
            );
            const written = ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
            if (!written || written.blob !== blob || !hasReceipt(written, pending.upload_id)) {
              throw new RpcError("INTERNAL", "The upload couldn't be recorded as this file's content.");
            }
            blobs.commit(pending.upload_id, blob);
            moved = blob;
            return { kind: "done", record: recordOf(written), replaced: installed && installed.blob !== blob ? installed.blob : null };
          });
        } catch (error) {
          if (moved) blobs.remove(moved);
          throw error;
        }
        if (outcome.kind === "refused") {
          blobs.discard(outcome.uploadId);
          throw outcome.error;
        }
        if (outcome.kind === "kept") {
          blobs.discard(outcome.uploadId);
          return outcome.record;
        }
        if (outcome.replaced) releaseBlob(ctx, blobs, outcome.replaced);
        return outcome.record;
      },
    },
    "drive.fileUrl": {
      scope: "owner",
      parse: object({ path: pathArg }),
      handler: (ctx, args): DriveFileUrl => {
        const path = normalizeLocalDrivePath(args.path);
        const row = ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
        if (!row) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
        if (isDriveTransferPath(path) && row.updated_at + DRIVE_TRANSFER_RETENTION_MS <= ctx.now) {
          sweepTransfers(ctx, blobs);
          throw new RpcError("NOT_FOUND", "That transfer expired and was deleted.");
        }
        const expiresAt = ctx.now + READ_URL_TTL_MS;
        return {
          path,
          name: row.name,
          sizeBytes: row.size_bytes,
          contentType: row.content_type,
          url: blobs.readUrl(row.blob, { name: row.name, contentType: row.content_type }, expiresAt),
          expiresAt,
          version: row.blob,
          updatedAt: row.updated_at,
        };
      },
    },
    "drive.pagePreview": {
      scope: "owner",
      parse: object({ path: pathArg, shape: optional(literal(...PAGE_PREVIEW_SHAPES)) }),
      handler: async (ctx, args): Promise<DrivePagePreview> => {
        const path = normalizeLocalDrivePath(args.path);
        if (!isHtmlPagePath(path)) throw invalid("Only web pages have a page preview.");
        const row = ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
        if (!row) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
        if (row.size_bytes > PAGE_PREVIEW_SOURCE_MAX_BYTES) throw invalid("This page is too large to preview.");
        enforceOwnerRateLimit(ctx.db, ctx.now, "drive.pagePreview", { count: 120, windowMs: 60_000 }, "Too many page previews at once. Wait a moment and try again.");
        const preview = await blobs.pagePreview?.(row.blob, { path }, args.shape ?? "card");
        if (!preview) throw new RpcError("UNAVAILABLE", "Page previews are unavailable right now.", { retryAfterMs: 60_000 });
        const expiresAt = Date.now() + READ_URL_TTL_MS;
        return {
          path,
          version: row.blob,
          url: blobs.readUrl(preview, { name: `${row.name}.jpg`, contentType: PAGE_PREVIEW_CONTENT_TYPE }, expiresAt),
          expiresAt,
        };
      },
    },
    "drive.delete": {
      scope: "owner",
      parse: object({ path: pathArg }),
      handler: (ctx, args) => {
        const path = normalizeLocalDrivePath(args.path);
        const row = ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
        if (!row) return { deleted: false };
        if (!isHiddenDrivePath(path)) return { deleted: moveToTrash(ctx, blobs, [path], true).entries.length > 0 };
        ctx.db.run("DELETE FROM local_drive_files WHERE path = ?", path);
        releaseBlob(ctx, blobs, row.blob);
        return { deleted: true };
      },
    },
    "drive.moveToTrash": {
      scope: "owner",
      parse: object({
        paths: array(pathArg, { max: DRIVE_TRASH_MAX_ITEMS }),
        exact: optional(boolean()),
        expectedUpdatedAt: optional(number()),
        expectedFiles: optional(array(object({ path: pathArg, updatedAt: number() }), { max: DRIVE_FOLDER_TRASH_MAX_FILES })),
      }),
      handler: (ctx, args) => {
        if (args.expectedUpdatedAt !== undefined && (args.paths.length !== 1 || /[\\/]\s*$/.test(args.paths[0]!))) {
          throw new RpcError("BAD_REQUEST", "expectedUpdatedAt needs exactly one file path.");
        }
        return moveToTrash(
          ctx,
          blobs,
          args.paths,
          args.exact === true || args.expectedUpdatedAt !== undefined,
          args.expectedUpdatedAt,
          args.expectedFiles,
        );
      },
    },
    "drive.move": {
      scope: "owner",
      parse: object({
        moves: array(object({ from: pathArg, to: pathArg, expectedUpdatedAt: optional(number()) }), { max: DRIVE_MOVE_MAX_FILES }),
      }),
      handler: (ctx, args) => moveFiles(ctx, args.moves),
    },
    "drive.restore": {
      scope: "owner",
      parse: object({ ids: array(string({ min: 1, max: 200 }), { max: DRIVE_TRASH_MAX_ITEMS }) }),
      handler: (ctx, args) => restoreEntries(ctx, blobs, args.ids),
    },
    "drive.deleteForever": {
      scope: "owner",
      parse: object({ ids: optional(array(string({ min: 1, max: 200 }), { max: DRIVE_TRASH_MAX_ITEMS })), all: optional(boolean()) }),
      handler: (ctx, args) => {
        sweepTrash(ctx, blobs);
        const ids = args.all
          ? ctx.db.all<{ id: string }>("SELECT id FROM local_drive_trash_entries").map((row) => row.id)
          : [...new Set(args.ids ?? [])];
        let deleted = 0;
        for (const id of ids) if (purgeTrashEntry(ctx, blobs, id)) deleted += 1;
        return { deleted };
      },
    },
    "drive.list": {
      scope: "owner",
      parse: object({ prefix: optional(string({ max: 4_000 })), limit: optional(number({ min: 1, max: MAX_LIST_LIMIT })), after: optional(string({ max: 4_000 })), order: optional(literal("path")) }),
      handler: (ctx, args) => {
        // The synced folders list every few minutes; that is this store's clock for retiring expired transfers
        // and Recently deleted (both bounded per call), as it has no job runner of its own.
        sweepTrash(ctx, blobs);
        return listPage(ctx.db, args, 1, ctx.now);
      },
    },
  },
  views: {
    "drive.files": {
      parse: object({ prefix: optional(string({ max: 4_000 })), limit: optional(number({ min: 1, max: MAX_LIST_LIMIT })) }),
      read: (ctx, args) => listFiles(ctx.db, args, ctx.now),
    },
    "drive.versions": {
      parse: object({ paths: array(string({ min: 1, max: 4_000 }), { max: DRIVE_VERSIONS_MAX_PATHS }) }),
      read: (ctx, args) => fileVersions(ctx.db, args.paths),
    },
    "drive.trash": {
      parse: object({ limit: optional(number({ min: 1, max: TRASH_LIST_MAX })) }),
      read: (ctx, args) => listTrash(ctx.db, args),
    },
  },
});
