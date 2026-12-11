// A computer's own Drive, for when no one is signed in: the same calls and views as the account's
// Drive (`@stella/contracts/backend/drive`), with each file's bytes in a folder on this computer
// instead of the cloud's storage. The host that runs the store keeps the bytes (`LocalDriveBlobs`):
// an upload lands at the URL `drive.prepareUpload` hands out, `drive.finalizeUpload` makes it the
// file's content, and `drive.fileUrl` signs a short-lived URL to read it. Paired devices reach the
// same rows and bytes over the device link.
import type {
  DriveFile,
  DriveFileRecord,
  DriveFileUrl,
  DriveFileVersions,
  DriveFinalizeResult,
  DrivePagePreview,
  DriveRestoreResult,
  DriveTrashEntry,
  DriveTrashListing,
} from "@stella/contracts/backend/drive";
import { DRIVE_TRASH_MAX_ITEMS, DRIVE_TRASH_RETENTION_DAYS, DRIVE_VERSIONS_MAX_PATHS } from "@stella/contracts/backend/drive";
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

/** Where a local Drive's bytes live: the host's folder and the URLs it serves them at. */
export type LocalDriveBlobs = {
  /** Where an upload's bytes are sent (one HTTP PUT), until `expiresAt`. */
  uploadUrl(uploadId: string, expiresAt: number): string;
  /** How many bytes an upload received, or null when none arrived. */
  staged(uploadId: string): number | null;
  /** A new name for a version of a file's content. */
  name(): string;
  /** Makes an upload's bytes the content named `blob` (a `name()`); throws when it can't. */
  commit(uploadId: string, blob: string): void;
  /** Forgets an upload that won't be finalized. */
  discard(uploadId: string): void;
  /** Removes content no file names any more. */
  remove(blob: string): void;
  /** A URL that reads one file's content until `expiresAt`. */
  readUrl(blob: string, file: { name: string; contentType: string }, expiresAt: number): string;
  /**
   * A picture of a web page's first screen in `shape`, drawn once per version of its content and
   * kept with it: the name `readUrl` reads it by, or null when this computer can't draw it now.
   */
  pagePreview?(blob: string, page: { path: string }, shape: PagePreviewShape): Promise<string | null>;
};

const MAX_PATH_LENGTH = 1_024;
const MAX_SEGMENT_LENGTH = 255;
const MAX_CONTENT_TYPE_LENGTH = 255;
const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const DEFAULT_LIST_LIMIT = 1_000;
const MAX_LIST_LIMIT = 100_000;
/** No plan limits on a computer's own disk; one file still has to fit a transfer. */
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

/**
 * Each file's creation (`file_id`): kept through new versions of its content, new when a path is used
 * again after its file was deleted. Which account took a file (`local_owner_imports`, the localImports
 * domain, which every store with this Drive runs first) follows it and goes when it is deleted.
 * Claims earlier versions made by path move to the file at that path, unless that file was made after
 * the claim, when it is another file.
 */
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

/** Which upload installed each file's current content, so a late finalize can tell its own from another's. */
export const LOCAL_DRIVE_UPLOAD_RECEIPT_MIGRATION = {
  id: "localDrive.3-upload-receipt",
  statements: ["ALTER TABLE local_drive_files ADD COLUMN upload_id TEXT"],
};

/**
 * A receipt names the content its upload installed (`upload_blob`, a blob name never used for any
 * other content), not just the upload: it holds only while the file's content is still that blob.
 * Any write that changes the content or the upload without naming the same blob as the receipt's
 * (an older version of this app writing after a downgrade, which knows nothing of receipts or
 * keeps the column as it was) drops the receipt, by trigger, so no later finalize can take bytes
 * it didn't install as its own. Receipts written before this one can't be told apart from such
 * stale ones and go too: a late retry of one of those uploads is asked to upload again.
 *
 * Uploads also record whether they create (`create_only`), as the account's Drive does: one asked
 * to at prepare, or prepared while its path was empty, keeps a file that appeared there since.
 */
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

/** Whether any file still names a blob is one lookup, not a pass over every file. */
export const LOCAL_DRIVE_BLOB_INDEX_MIGRATION = {
  id: "localDrive.5-blob-index",
  statements: ["CREATE INDEX IF NOT EXISTS local_drive_files_blob ON local_drive_files (blob)"],
};

/**
 * Recently deleted, as the account's Drive keeps it: a delete moves a file's row, or every row
 * under a folder, into local_drive_trash under one entry and keeps its blob until the entry is
 * restored or due (DRIVE_TRASH_RETENTION_DAYS), when its blobs go once no file names them.
 */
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
    // A file's account import claim, held while it's in Recently deleted (the live row's delete
    // trigger drops it): put back on restore, so a restored file stays its account's.
    `CREATE TABLE local_drive_trash_claims (
       item TEXT PRIMARY KEY,
       subject TEXT NOT NULL,
       mark TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

/**
 * One stamp floor for the whole local Drive: every write's `updated_at` is above every stamp before
 * it (two uploads in one millisecond, a restore over a newer file, a path deleted and written
 * again), so a path never shows the same `updatedAt` for two versions. That is what makes
 * `drive.moveToTrash`'s `expectedUpdatedAt` a real version check.
 */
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

/** The next write stamp: now, or just above the last one. Call inside the write's transaction. */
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

/** The account's Drive rules for a path (workers/cloud-builder drive.ts `normalizeDrivePath`). */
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
});

const recordOf = (row: FileRow): DriveFileRecord => ({
  path: row.path,
  name: row.name,
  sizeBytes: row.size_bytes,
  contentType: row.content_type,
  updatedAt: row.updated_at,
});

/** A page of the Drive's files: under `prefix` in path order, past `after` when given (a path, or a folder ending in `/` to skip); the whole Drive newest first unless `order` asks for path order. */
const listFiles = (db: OwnerDbReader, args: { prefix?: string; limit?: number; after?: string }): DriveFile[] => listPage(db, args, 0).files;

const listPage = (db: OwnerDbReader, args: { prefix?: string; limit?: number; after?: string; order?: "path" }, extra: 0 | 1): { files: DriveFile[]; more: boolean } => {
  const prefix = normalizePrefix(args.prefix);
  const byPath = Boolean(prefix) || args.after !== undefined || args.order === "path";
  const pageLimit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(args.limit ?? DEFAULT_LIST_LIMIT)));
  const limit = pageLimit + extra;
  const range = driveListRangeSql(driveListRange(prefix, args.after));
  // Stella's own dot-folder files are left out before the limit unless the listing asks for them (drive-hidden-paths).
  const hideInternal = listingHidesInternalFiles(prefix);
  const hidden = hideInternal ? ` AND ${NOT_HIDDEN_DRIVE_PATH_SQL}` : "";
  const rows = byPath
    ? db.all<FileRow>(
        `SELECT * FROM local_drive_files WHERE ${range.sql}${hidden} ORDER BY path LIMIT ?`,
        ...range.values,
        limit,
      )
    : db.all<FileRow>(`SELECT * FROM local_drive_files${hideInternal ? ` WHERE ${NOT_HIDDEN_DRIVE_PATH_SQL}` : ""} ORDER BY updated_at DESC, path LIMIT ?`, limit);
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

/** Pending uploads past their time leave with their bytes. */
const sweepUploads = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs): void => {
  for (const row of ctx.db.all<UploadRow>("SELECT * FROM local_drive_uploads WHERE expires_at < ?", ctx.now)) {
    ctx.db.run("DELETE FROM local_drive_uploads WHERE upload_id = ?", row.upload_id);
    blobs.discard(row.upload_id);
  }
};

/** Removes content once no file (in the Drive or Recently deleted) names it; decided under the writer lock, so no other connection is mid-way to naming it. */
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

/**
 * Moves what `path` names (a file, else a folder: every file under `path/`) into a new Recently
 * deleted entry. Null when it names nothing.
 */
const trashPath = (
  ctx: OwnerCoreContext,
  path: string,
  now: number,
  kind: "file" | "folder" | "any",
  expectedUpdatedAt?: number,
): DriveTrashEntry | null =>
  inTransaction(ctx, () => {
    // A path can name a file and a folder at once (`a` and `a/b`): a delete that says which never takes the other.
    const file = kind === "folder" ? null : ctx.db.one<FileRow>("SELECT * FROM local_drive_files WHERE path = ?", path);
    if (kind === "file" && !file) return null;
    if (file && expectedUpdatedAt !== undefined && file.updated_at !== expectedUpdatedAt) {
      throw new RpcError("CONFLICT", "That file changed since it was shown, so it wasn't deleted. Look at it again first.", { reason: "drive_version_mismatch" });
    }
    const range = driveListRangeSql(driveListRange(`${path}/`));
    const rows = file ? { sql: "path = ?", values: [path] } : range;
    if (!file && !ctx.db.one(`SELECT 1 AS found FROM local_drive_files WHERE ${range.sql} LIMIT 1`, ...range.values)) return null;
    const id = `trash-${crypto.randomUUID()}`;
    ctx.db.run(
      `INSERT INTO local_drive_trash (entry, ${TRASH_COLUMNS}) SELECT ?, ${TRASH_COLUMNS} FROM local_drive_files WHERE ${rows.sql}`,
      id,
      ...rows.values,
    );
    ctx.db.run(
      `INSERT OR REPLACE INTO local_drive_trash_claims (item, subject, mark, updated_at)
       SELECT c.item, c.subject, c.mark, c.updated_at FROM local_owner_imports c
         JOIN local_drive_trash t ON c.item = 'file:' || t.file_id WHERE t.entry = ?`,
      id,
    );
    ctx.db.run(`DELETE FROM local_drive_files WHERE ${rows.sql}`, ...rows.values);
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

/** Transfers past their time (drive-hidden-paths.ts) go outright, never through Recently deleted. */
const sweepTransfers = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs): void => {
  const range = driveListRangeSql(driveListRange(`${DRIVE_TRANSFERS_ROOT}/`));
  const due = ctx.db.all<{ path: string; blob: string }>(
    `SELECT path, blob FROM local_drive_files WHERE ${range.sql} AND updated_at <= ? LIMIT 200`,
    ...range.values,
    ctx.now - DRIVE_TRANSFER_RETENTION_MS,
  );
  for (const row of due) {
    ctx.db.run("DELETE FROM local_drive_files WHERE path = ? AND blob = ?", row.path, row.blob);
    releaseBlob(ctx, blobs, row.blob);
  }
};

/** Entries past their time go for good, and so do expired transfers; run by every Drive write, since this store has no jobs. */
const sweepTrash = (ctx: OwnerCoreContext, blobs: LocalDriveBlobs): void => {
  sweepTransfers(ctx, blobs);
  for (const row of ctx.db.all<{ id: string }>("SELECT id FROM local_drive_trash_entries WHERE purge_at <= ? LIMIT 200", ctx.now)) {
    purgeTrashEntry(ctx, blobs, row.id);
  }
};

/** `exact`: as the account Drive's: a path is its file, or its folder when it ends in `/`; without it, a file else a folder. */
const moveToTrash = (
  ctx: OwnerCoreContext,
  blobs: LocalDriveBlobs,
  rawPaths: readonly string[],
  exact = false,
  expectedUpdatedAt?: number,
): { entries: DriveTrashEntry[]; missing: string[] } => {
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
    const entry = trashPath(ctx, path, now, kind, expectedUpdatedAt);
    if (entry) entries.push(entry);
    else missing.push(raw);
  }
  return { entries, missing };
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
      // The whole entry stays in Recently deleted: nothing of it is put back, nothing is lost.
      if (!(error instanceof RestoreBlocked)) throw error;
      result.failed.push({ id, reason: error.message });
      continue;
    }
    if (restored) result.restored.push(restored);
    else result.failed.push({ id, reason: "That is no longer in Recently deleted." });
  }
  return result;
};

/** Read without the clock, so the view doesn't refresh with it: an entry past its time shows until the next Drive write sweeps it. */
const listTrash = (db: OwnerDbReader, args: { limit?: number }): DriveTrashListing => {
  const limit = Math.min(TRASH_LIST_MAX, Math.max(1, Math.floor(args.limit ?? TRASH_LIST_DEFAULT)));
  const rows = db.all<TrashEntryRow>(
    "SELECT * FROM local_drive_trash_entries ORDER BY deleted_at DESC, id LIMIT ?",
    limit + 1,
  );
  const totals = db.one<{ files: number | null; bytes: number | null }>(
    "SELECT SUM(files) AS files, SUM(bytes) AS bytes FROM local_drive_trash_entries",
  );
  return { entries: rows.slice(0, limit).map(trashEntryOf), files: totals?.files ?? 0, sizeBytes: totals?.bytes ?? 0, more: rows.length > limit };
};

/** Whether a file's current content is what `uploadId` installed: its receipt, and the blob it names still the file's. */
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
      }),
      handler: (ctx, args): DriveFinalizeResult => {
        const path = normalizeLocalDrivePath(args.path);
        const uploadId = args.uploadId.trim();
        if (!ctx.db.transaction) throw new RpcError("UNAVAILABLE", "This store can't finalize uploads.");
        // Everything finalize decides on (the pending upload, the receipt, the file it replaces)
        // is read, and its answer returned, inside one write transaction, so another connection to
        // this file can't change the rows between the check and the answer. The bytes move last:
        // a failure before that leaves the upload pending; the commit failing after it removes
        // them, so no bytes are left that no file names. An upload refused for its size leaves
        // its pending row in the transaction and its bytes after it commits.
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
            const staged = blobs.staged(pending.upload_id);
            if (staged === null) throw new RpcError("NOT_FOUND", "That upload did not reach storage. Try uploading again.", { reason: "upload_not_found" });
            if (staged !== pending.claimed_bytes) {
              // Larger than it said, or cut short (a send that broke off): either way not the file it named.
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
          // A Drive nobody writes to never sweeps: an expired transfer goes when it is next read.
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
        // The user's files go to Recently deleted; Stella's own hidden state goes outright.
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
      }),
      handler: (ctx, args) => {
        // Compare-and-delete (see the account store): one file path, checked in the move's transaction.
        if (args.expectedUpdatedAt !== undefined && (args.paths.length !== 1 || /[\\/]\s*$/.test(args.paths[0]!))) {
          throw new RpcError("BAD_REQUEST", "expectedUpdatedAt needs exactly one file path.");
        }
        return moveToTrash(ctx, blobs, args.paths, args.exact === true || args.expectedUpdatedAt !== undefined, args.expectedUpdatedAt);
      },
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
      handler: (ctx, args) => listPage(ctx.db, args, 1),
    },
  },
  views: {
    "drive.files": {
      parse: object({ prefix: optional(string({ max: 4_000 })), limit: optional(number({ min: 1, max: MAX_LIST_LIMIT })) }),
      read: (ctx, args) => listFiles(ctx.db, args),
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
