import { formatStorageSize, nextPlanUp, PLAN_CATALOG, planLabel, type BillingPlan } from "@stella/contracts/billing-plans";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  DRIVE_TRASH_MAX_ITEMS,
  DRIVE_TRASH_RETENTION_DAYS,
  DRIVE_VERSIONS_MAX_PATHS,
  isReceiptBatchKey,
  type DriveRestoreResult,
  type DriveTrashEntry,
  type DriveTrashListing,
  type DeviceFileLocation,
  type DriveFile,
  type DriveFileRecord,
  type DriveFileUrl,
  type DriveFinalizeResult,
  type DriveFileVersions,
  type DrivePagePreview,
} from "@stella/contracts/backend/drive";
import {
  isHtmlPagePath,
  PAGE_PREVIEW_SHAPES,
  PAGE_PREVIEW_SOURCE_MAX_BYTES,
  type PagePreviewShape,
} from "@stella/contracts/page-preview";
import { renderDrivePagePreview } from "../../drive-page-preview.js";
import {
  DEVICE_FILE_COPY_LIMITS,
  DEVICE_FILES_DRIVE_FOLDER,
  deviceFileCopyDigestFolder,
  deviceFileCopyDigestInput,
  isPersonFacingFile,
} from "@stella/contracts/device-files";
import { driveListRange, driveListRangeSql } from "@stella/contracts/drive-list-range";
import {
  chatAttachmentDisplayName,
  isUnsavedAttachmentPath,
  UNSAVED_ATTACHMENT_ROOT,
  unsavedAttachmentPath,
} from "@stella/contracts/chat-attachments";
import {
  EVIDENCE_THUMBNAIL_DRIVE_ROOT,
  evidenceThumbnailDrivePath,
  isEvidenceThumbnailDrivePath,
} from "@stella/contracts/chat-evidence-thumbnails";
import {
  DRIVE_TRANSFER_RETENTION_MS,
  DRIVE_TRANSFERS_ROOT,
  isDriveTransferPath,
  isHiddenDrivePath,
  listingHidesInternalFiles,
  NOT_HIDDEN_DRIVE_PATH_SQL,
} from "@stella/contracts/drive-hidden-paths";
import { copyR2Object, presignR2Url, R2CopyPreconditionError, r2Signer, type R2Signer } from "../../r2-presign.js";
import { R2_PROXY_MAX_PUT_BYTES } from "../../r2-proxy.js";
import { sha256BytesHex, sha256Hex } from "../../hash.js";
import { prepareAttachmentImage } from "../../attachment-images.js";
import { ownerConversationImagesPrefix } from "../../conversation-images.js";
import { array, boolean, literal, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { billingPlan } from "./billing.js";
import { endDriveFileShares, removeEndedShareCopies } from "./shares.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;
const TB = 1024 * GB;

/**
 * Plans limit Drive by size only. This ceiling is not a plan limit: every
 * file is a row in the owner's object, which holds at most 10 GB of SQLite
 * shared with everything else the account stores, so millions of empty
 * files could fill it. A million rows is well under 1 GB, and real use
 * sits around 10,000 files.
 */
export const DRIVE_MAX_FILES = 1_000_000;

type DriveQuota = { totalBytes: number; maxFileBytes: number };

const planQuota = (plan: BillingPlan): DriveQuota => {
  const { driveBytes, driveFileBytes } = PLAN_CATALOG[plan].limits;
  return { totalBytes: driveBytes, maxFileBytes: driveFileBytes };
};
const UNLIMITED_QUOTA: DriveQuota = {
  totalBytes: 10 * TB,
  maxFileBytes: 2_048 * MB,
};

/**
 * A full Drive must not stop someone asking about a photo. A chat image the
 * Drive can't take goes to the model without being saved: it never enters
 * drive_files (not in Files, not in the quota), it is prepared for the model
 * at once, and its upload row deletes the object after UNSAVED_TTL_MS, by
 * when the turn has copied the image into the conversation. Only images
 * qualify: the model takes images and text, and every other file is read
 * from the Drive. The live count is an abuse bound, not a quota.
 */
const UNSAVED_TTL_MS = 7 * 24 * 60 * 60_000;
const UNSAVED_MAX_LIVE = 200;

export const DRIVE_INLINE_FILE_LIMIT_BYTES = 8 * MB;
const DRIVE_INLINE_REQUEST_LIMIT_BYTES = 32 * MB;
const DRIVE_MAX_FILES_PER_REPORT = 50;

const MAX_PATH_LENGTH = 400;
const MAX_SEGMENT_LENGTH = 255;
const MAX_CONTENT_TYPE_LENGTH = 200;
const MAX_LIST_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 100;
const DEFAULT_CONTENT_TYPE = "application/octet-stream";

const DOWNLOAD_URL_EXPIRES_SECONDS = 900;
/** Quantize download/preview URL timestamps so repeated calls for an unchanged version share one cacheable URL (10–15 min remaining validity, never exceeding DOWNLOAD_URL_EXPIRES_SECONDS). */
const URL_SIGN_WINDOW_MS = 5 * 60_000;
const UPLOAD_URL_EXPIRES_SECONDS = 60 * 60;
const PENDING_UPLOAD_TTL_MS = 6 * 60 * 60_000;
const CLEANUP_LEASE_MS = 5 * 60_000;
/** R2 deletes at most 1,000 keys per call. */
const CLEANUP_BATCH = 1_000;
const R2_DELETE_MAX_KEYS = 1_000;
const CLEANUP_MAX_BATCHES_PER_RUN = 20;
const CLEANUP_CONTINUE_MS = 60_000;
const REPLACEMENT_GRACE_MS = DOWNLOAD_URL_EXPIRES_SECONDS * 1_000;
const WRITE_DEBT_GRACE_MS = 15 * 60_000;

const SYNC_MAX_FILES = 100;
const SYNC_MAX_BYTES = 128 * MB;
const SYNC_URL_EXPIRES_SECONDS = 1_800;
const SYNC_MAX_INCLUDE = 25;
const SYNC_MAX_DELETIONS = 100;
const SYNC_MAX_PRESENCE = 500;
const STAGE_MAX_FILES = 25;
const STAGE_URL_EXPIRES_SECONDS = 30 * 60;
const STAGE_TTL_MS = 2 * 60 * 60_000;
const DELETE_MAX_FILES = 100;
const READ_MAX_BYTES = 8 * MB;
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60_000;
const TOMBSTONE_PRUNE_EVERY_MS = 24 * 60 * 60_000;
/** Outlives any agent turn, so every retry of one of its batches finds its receipt. */
const WRITE_RECEIPT_TTL_MS = 7 * 24 * 60 * 60_000;

const ATTACHMENT_MAX_COUNT = 4;
/** The Images binding's input bound, so also the largest image sent without saving. */
const ATTACHMENT_MAX_BYTES = 20 * MB;
const ATTACHMENT_URL_EXPIRES_SECONDS = 120;
const REFERENCE_MAX_COUNT = 4;
const REFERENCE_URL_EXPIRES_SECONDS = 2 * 60 * 60;

export const DRIVE_CLEANUP_JOB = "drive.cleanup";
export const DRIVE_PRUNE_JOB = "drive.pruneTombstones";
const CHAT_UPLOAD_SOURCES = new Set(["web-chat", "mobile-chat"]);

export const DRIVE_MIGRATION = {
  id: "drive.1-init",
  statements: [
    `CREATE TABLE drive_files (
       path TEXT PRIMARY KEY,
       r2_key TEXT NOT NULL,
       name TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       source TEXT NOT NULL,
       origin TEXT NOT NULL,
       write_key TEXT,
       upload_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX drive_files_updated_at ON drive_files (updated_at)`,
    `CREATE INDEX drive_files_r2_key ON drive_files (r2_key)`,
    `CREATE TABLE drive_uploads (
       upload_id TEXT PRIMARY KEY,
       path TEXT NOT NULL,
       r2_key TEXT NOT NULL,
       status TEXT NOT NULL,
       claimed_bytes INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       lease_id TEXT,
       lease_expires_at INTEGER
     )`,
    `CREATE INDEX drive_uploads_expires_at ON drive_uploads (expires_at)`,
    `CREATE TABLE drive_deletions (
       path TEXT PRIMARY KEY,
       deleted_at INTEGER NOT NULL
     )`,
    `CREATE INDEX drive_deletions_deleted_at ON drive_deletions (deleted_at)`,
  ],
};

export const DRIVE_DEVICE_FILES_MIGRATION = {
  id: "drive.2-device-files",
  statements: [
    `CREATE TABLE drive_device_files (
       device_id TEXT NOT NULL,
       source_path TEXT NOT NULL,
       device_name TEXT NOT NULL,
       drive_path TEXT,
       name TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (device_id, source_path)
     )`,
    `CREATE INDEX drive_device_files_source ON drive_device_files (source_path, updated_at)`,
  ],
};

export const DRIVE_SPACES_MIGRATION = {
  id: "drive.3-spaces",
  statements: [
    `CREATE TABLE drive_files_spaced (
       space TEXT NOT NULL DEFAULT '',
       path TEXT NOT NULL,
       r2_key TEXT NOT NULL,
       name TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       source TEXT NOT NULL,
       origin TEXT NOT NULL,
       write_key TEXT,
       upload_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (space, path)
     )`,
    `INSERT INTO drive_files_spaced (space, path, r2_key, name, size_bytes, content_type, source, origin,
       write_key, upload_id, created_at, updated_at)
     SELECT '', path, r2_key, name, size_bytes, content_type, source, origin,
       write_key, upload_id, created_at, updated_at FROM drive_files`,
    `DROP TABLE drive_files`,
    `ALTER TABLE drive_files_spaced RENAME TO drive_files`,
    `CREATE INDEX drive_files_updated_at ON drive_files (space, updated_at)`,
    `CREATE INDEX drive_files_r2_key ON drive_files (r2_key)`,
    `CREATE TABLE drive_deletions_spaced (
       space TEXT NOT NULL DEFAULT '',
       path TEXT NOT NULL,
       deleted_at INTEGER NOT NULL,
       PRIMARY KEY (space, path)
     )`,
    `INSERT INTO drive_deletions_spaced (space, path, deleted_at)
     SELECT '', path, deleted_at FROM drive_deletions`,
    `DROP TABLE drive_deletions`,
    `ALTER TABLE drive_deletions_spaced RENAME TO drive_deletions`,
    `CREATE INDEX drive_deletions_deleted_at ON drive_deletions (deleted_at)`,
    `ALTER TABLE drive_uploads ADD COLUMN space TEXT NOT NULL DEFAULT ''`,
    `CREATE TABLE drive_space_adoptions (
       space TEXT NOT NULL,
       home TEXT NOT NULL,
       moved INTEGER NOT NULL,
       adopted_at INTEGER NOT NULL,
       PRIMARY KEY (space, home)
     )`,
  ],
};

/**
 * Running totals per space, so quota checks read a few rows instead of
 * summing every file on each write. Triggers keep them exact on every path
 * that writes drive_files, including Workers that predate this migration.
 */
export const DRIVE_USAGE_MIGRATION = {
  id: "drive.4-usage",
  statements: [
    `CREATE TABLE drive_usage (
       space TEXT PRIMARY KEY,
       files INTEGER NOT NULL,
       bytes INTEGER NOT NULL
     )`,
    `INSERT INTO drive_usage (space, files, bytes)
     SELECT space, COUNT(*), COALESCE(SUM(size_bytes), 0) FROM drive_files GROUP BY space`,
    `CREATE TRIGGER drive_usage_insert AFTER INSERT ON drive_files
     BEGIN
       INSERT INTO drive_usage (space, files, bytes) VALUES (NEW.space, 1, NEW.size_bytes)
       ON CONFLICT (space) DO UPDATE SET files = files + 1, bytes = bytes + excluded.bytes;
     END`,
    `CREATE TRIGGER drive_usage_delete AFTER DELETE ON drive_files
     BEGIN
       UPDATE drive_usage SET files = files - 1, bytes = bytes - OLD.size_bytes WHERE space = OLD.space;
     END`,
    `CREATE TRIGGER drive_usage_update AFTER UPDATE OF space, size_bytes ON drive_files
     BEGIN
       UPDATE drive_usage SET files = files - 1, bytes = bytes - OLD.size_bytes WHERE space = OLD.space;
       INSERT INTO drive_usage (space, files, bytes) VALUES (NEW.space, 1, NEW.size_bytes)
       ON CONFLICT (space) DO UPDATE SET files = files + 1, bytes = bytes + excluded.bytes;
     END`,
  ],
};

/** Superseded by drive.6: sorted chat attachments out of the Drive quota.
 * Kept verbatim because new owners still run every migration in order.
 * Cloudflare's SQLite refuses long GLOB patterns, so the phone's
 * uploads/<yyyy-mm-dd>/<8 hex>-<name> shape is checked piece by piece. */
const ATTACHMENT_PATH_SQL = `(path GLOB 'Chat Attachments/*'
  OR path GLOB 'execution-attachments/*'
  OR (path GLOB 'uploads/????-??-??/*'
      AND substr(path, 9, 4) GLOB '[0-9][0-9][0-9][0-9]'
      AND substr(path, 20, 8) NOT GLOB '*[^0-9a-f]*'
      AND substr(path, 28, 1) = '-'
      AND instr(substr(path, 20), '/') = 0))`;

const usageUpsert = (table: string, row: "NEW", kind: "drive" | "attachment") =>
  `INSERT INTO ${table} (space, files, bytes) SELECT ${row}.space, 1, ${row}.size_bytes WHERE ${row}.kind = '${kind}'
       ON CONFLICT (space) DO UPDATE SET files = files + 1, bytes = bytes + excluded.bytes;`;
const usageRemove = (table: string, kind: "drive" | "attachment") =>
  `UPDATE ${table} SET files = files - 1, bytes = bytes - OLD.size_bytes WHERE space = OLD.space AND OLD.kind = '${kind}';`;

/** Superseded by drive.6 (see above). */
export const DRIVE_ATTACHMENTS_MIGRATION = {
  id: "drive.5-attachment-kind",
  statements: [
    `ALTER TABLE drive_files ADD COLUMN kind TEXT NOT NULL DEFAULT 'drive'`,
    `UPDATE drive_files SET kind = 'attachment' WHERE ${ATTACHMENT_PATH_SQL}`,
    `CREATE TABLE drive_attachment_usage (
       space TEXT PRIMARY KEY,
       files INTEGER NOT NULL,
       bytes INTEGER NOT NULL
     )`,
    `DROP TRIGGER drive_usage_insert`,
    `DROP TRIGGER drive_usage_delete`,
    `DROP TRIGGER drive_usage_update`,
    `DELETE FROM drive_usage`,
    `INSERT INTO drive_usage (space, files, bytes)
     SELECT space, COUNT(*), COALESCE(SUM(size_bytes), 0) FROM drive_files WHERE kind = 'drive' GROUP BY space`,
    `INSERT INTO drive_attachment_usage (space, files, bytes)
     SELECT space, COUNT(*), COALESCE(SUM(size_bytes), 0) FROM drive_files WHERE kind = 'attachment' GROUP BY space`,
    `CREATE TRIGGER drive_usage_insert AFTER INSERT ON drive_files
     BEGIN
       ${usageUpsert("drive_usage", "NEW", "drive")}
       ${usageUpsert("drive_attachment_usage", "NEW", "attachment")}
     END`,
    `CREATE TRIGGER drive_usage_delete AFTER DELETE ON drive_files
     BEGIN
       ${usageRemove("drive_usage", "drive")}
       ${usageRemove("drive_attachment_usage", "attachment")}
     END`,
    `CREATE TRIGGER drive_usage_update AFTER UPDATE OF space, size_bytes, kind ON drive_files
     BEGIN
       ${usageRemove("drive_usage", "drive")}
       ${usageRemove("drive_attachment_usage", "attachment")}
       ${usageUpsert("drive_usage", "NEW", "drive")}
       ${usageUpsert("drive_attachment_usage", "NEW", "attachment")}
     END`,
  ],
};

/**
 * One Drive again: chat attachments are ordinary Drive files that count
 * against the plan and show in Files. Folds drive.5's attachment totals back
 * into drive_usage and drops its kind column and table, restoring drive.4's
 * triggers.
 */
export const DRIVE_SINGLE_POOL_MIGRATION = {
  id: "drive.6-single-pool",
  statements: [
    `DROP TRIGGER drive_usage_insert`,
    `DROP TRIGGER drive_usage_delete`,
    `DROP TRIGGER drive_usage_update`,
    `DROP TABLE drive_attachment_usage`,
    `ALTER TABLE drive_files DROP COLUMN kind`,
    `DELETE FROM drive_usage`,
    DRIVE_USAGE_MIGRATION.statements[1]!,
    DRIVE_USAGE_MIGRATION.statements[2]!,
    DRIVE_USAGE_MIGRATION.statements[3]!,
    DRIVE_USAGE_MIGRATION.statements[4]!,
  ],
};

/**
 * What one produced-files batch committed for each path it reported, kept
 * apart from drive_files so a retried batch replays its result instead of
 * writing again over a file that was deleted, replaced or moved since.
 */
export const DRIVE_WRITE_RECEIPTS_MIGRATION = {
  id: "drive.7-write-receipts",
  statements: [
    `CREATE TABLE drive_write_receipts (
       space TEXT NOT NULL,
       write_key TEXT NOT NULL,
       reported_path TEXT NOT NULL,
       payload TEXT NOT NULL,
       path TEXT NOT NULL,
       name TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (space, write_key, reported_path)
     )`,
    `CREATE INDEX drive_write_receipts_created_at ON drive_write_receipts (created_at)`,
  ],
};

const nowMsSql = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
const versionFloorOf = (row: "NEW" | "OLD") =>
  `(SELECT stamp FROM drive_version_floor WHERE space = ${row}.space AND path = ${row}.path)`;
const raiseVersionFloor = (row: "NEW" | "OLD") =>
  `INSERT INTO drive_version_floor (space, path, stamp) VALUES (${row}.space, ${row}.path, ${row}.updated_at)
       ON CONFLICT (space, path) DO UPDATE SET stamp = MAX(stamp, excluded.stamp);`;

/**
 * Every version stamp (`updated_at`) a path ever showed, kept past the file's deletion and its move
 * into a Crew space: `drive_version_floor` holds the highest per (space, path), and a new version of
 * that path must stamp above it. A turn's `knownUpdatedAt` therefore names one content revision
 * forever; a same-millisecond delete and recreate, or the clock going back, can't make another row
 * look like the one it read. Triggers keep the floor and refuse a reused stamp, so the rule holds
 * for every writer, including code that predates it.
 *
 * Uploads record whether they create (`create_only`): one prepared while its path was empty, or
 * asked to (`ifAbsent` at prepare), never replaces a file that appeared there since, whatever the
 * finalize says, so a signing-in import (of any client version) keeps the account's file.
 *
 * The write keys old workers committed with (stamped on their rows, with no receipt) are kept as of
 * this cutover (`drive_legacy_write_keys`), so a retry of a batch an old worker committed is told
 * apart from a new batch even after its file was since deleted or replaced.
 */
export const DRIVE_REVISION_FLOOR_MIGRATION = {
  id: "drive.8-revision-floor",
  writerFloor: 1,
  statements: [
    `CREATE TABLE drive_version_floor (
       space TEXT NOT NULL,
       path TEXT NOT NULL,
       stamp INTEGER NOT NULL,
       PRIMARY KEY (space, path)
     )`,
    `INSERT INTO drive_version_floor (space, path, stamp)
     SELECT space, path, MAX(stamp) FROM (
       SELECT space, path, updated_at AS stamp FROM drive_files
       UNION ALL SELECT space, path, deleted_at AS stamp FROM drive_deletions
     ) GROUP BY space, path`,
    `CREATE TRIGGER drive_version_reuse_insert BEFORE INSERT ON drive_files
     WHEN NEW.updated_at <= COALESCE(${versionFloorOf("NEW")}, NEW.updated_at - 1)
     BEGIN
       SELECT RAISE(ABORT, 'drive version stamp reused');
     END`,
    `CREATE TRIGGER drive_version_reuse_update BEFORE UPDATE OF space, path, r2_key, updated_at ON drive_files
     WHEN (NEW.space IS NOT OLD.space OR NEW.path IS NOT OLD.path OR NEW.r2_key IS NOT OLD.r2_key
           OR NEW.updated_at IS NOT OLD.updated_at)
       AND NEW.updated_at <= COALESCE(${versionFloorOf("NEW")}, NEW.updated_at - 1)
     BEGIN
       SELECT RAISE(ABORT, 'drive version stamp reused');
     END`,
    `CREATE TRIGGER drive_version_floor_insert AFTER INSERT ON drive_files
     BEGIN
       ${raiseVersionFloor("NEW")}
     END`,
    `CREATE TRIGGER drive_version_floor_update AFTER UPDATE OF space, path, updated_at ON drive_files
     BEGIN
       ${raiseVersionFloor("OLD")}
       ${raiseVersionFloor("NEW")}
     END`,
    `CREATE TRIGGER drive_version_floor_delete AFTER DELETE ON drive_files
     BEGIN
       ${raiseVersionFloor("OLD")}
     END`,
    `ALTER TABLE drive_uploads ADD COLUMN create_only INTEGER NOT NULL DEFAULT 0`,
    `UPDATE drive_uploads SET create_only = 1
     WHERE status = 'pending' AND NOT EXISTS (
       SELECT 1 FROM drive_files f WHERE f.space = drive_uploads.space AND f.path = drive_uploads.path
     )`,
    `CREATE TABLE drive_legacy_write_keys (
       space TEXT NOT NULL,
       write_key TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (space, write_key)
     )`,
    `INSERT OR IGNORE INTO drive_legacy_write_keys (space, write_key, created_at)
     SELECT DISTINCT f.space, f.write_key, ${nowMsSql} FROM drive_files f
      WHERE f.write_key IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM drive_write_receipts r WHERE r.space = f.space AND r.write_key = f.write_key
      )`,
    `CREATE INDEX drive_legacy_write_keys_created_at ON drive_legacy_write_keys (created_at)`,
  ],
};

/** A staged upload's report finds the file it installed by upload id, or learns at once that none did. */
export const DRIVE_UPLOAD_ID_MIGRATION = {
  id: "drive.9-upload-id",
  statements: [
    "CREATE INDEX IF NOT EXISTS drive_files_upload ON drive_files (space, upload_id) WHERE upload_id IS NOT NULL",
  ],
};

export const PERSONAL_DRIVE_SPACE = "";

const spaceOf = (ctx: Pick<OwnerContext, "crew">): string => ctx.crew?.space ?? PERSONAL_DRIVE_SPACE;

const MAX_DEVICE_FILE_SOURCE_CHARS = 4_000;
const MAX_DEVICE_FILES_PER_RECORD = 50;
const MAX_DEVICE_FILE_ROWS = 20_000;
const MAX_DEVICES_PER_SOURCE_PATH = 8;

type DeviceFileRow = {
  device_id: string;
  source_path: string;
  device_name: string;
  drive_path: string | null;
  name: string;
  size_bytes: number;
  content_type: string;
  updated_at: number;
};

type FileRow = {
  path: string;
  r2_key: string;
  name: string;
  size_bytes: number;
  content_type: string;
  source: string;
  origin: string;
  write_key: string | null;
  upload_id: string | null;
  created_at: number;
  updated_at: number;
};

type UploadRow = {
  upload_id: string;
  space: string;
  path: string;
  r2_key: string;
  /** "unsaved": an image sent to the model without saving (UNSAVED_TTL_MS). */
  status: "pending" | "cleanup" | "unsaved";
  claimed_bytes: number;
  created_at: number;
  expires_at: number;
  lease_id: string | null;
  lease_expires_at: number | null;
  /** 1: finalize keeps a file that appeared at the path after prepare (see drive.8). */
  create_only: number;
};

const invalid = (message: string) => new RpcError("BAD_REQUEST", message);

export const normalizeDrivePath = (raw: string): string => {
  const value = (raw ?? "").trim().replaceAll("\\", "/");
  if (!value) throw invalid("A drive path is required.");
  if (value.length > MAX_PATH_LENGTH) {
    throw invalid(`Drive paths must be ${MAX_PATH_LENGTH} characters or fewer.`);
  }
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) {
    throw invalid("Drive paths must be relative to the drive root.");
  }
  const segments = value.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) throw invalid("A drive path is required.");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw invalid("Drive paths may not contain '.' or '..' segments.");
    }
    if (segment.length > MAX_SEGMENT_LENGTH) {
      throw invalid(
        `Each drive path segment must be ${MAX_SEGMENT_LENGTH} characters or fewer.`,
      );
    }
    if (/[\u0000-\u001f\u007f]/.test(segment)) {
      throw invalid("Drive paths may not contain control characters.");
    }
  }
  return segments.join("/");
};

const normalizeDrivePrefix = (raw: string | undefined): string => {
  const value = (raw ?? "").trim().replaceAll("\\", "/");
  if (!value || value === "/") return "";
  const normalized = normalizeDrivePath(value);
  return value.endsWith("/") ? `${normalized}/` : normalized;
};

const normalizeContentType = (raw: string | undefined): string => {
  const value = (raw ?? "").trim();
  if (
    !value ||
    value.length > MAX_CONTENT_TYPE_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return DEFAULT_CONTENT_TYPE;
  }
  return value;
};

const normalizeSize = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid("sizeBytes must be a non-negative number.");
  }
  return Math.floor(value);
};

const fileNameFromPath = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const normalizeFileName = (raw: string | undefined, path: string): string => {
  const value = (raw ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .pop()!
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, MAX_SEGMENT_LENGTH);
  return value || fileNameFromPath(path);
};

export const driveRevisionPath = (path: string): string => {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const revised =
    dot > 0 ? `${name.slice(0, dot)} (agent copy)${name.slice(dot)}` : `${name} (agent copy)`;
  return `${path.slice(0, slash + 1)}${revised}`;
};

const formatMb = (bytes: number): string =>
  bytes < MB
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : bytes < GB
      ? `${Math.round((bytes / MB) * 10) / 10} MB`
      : `${Math.round((bytes / GB) * 10) / 10} GB`;

const unavailable = () =>
  new RpcError("UNAVAILABLE", "The drive is unavailable right now. Try again shortly.", {
    retryAfterMs: 5_000,
  });

const bucketOf = (ctx: Pick<OwnerContext, "env">): R2Bucket => {
  const bucket = ctx.env.DRIVE;
  if (!bucket) throw unavailable();
  return bucket;
};

const signerOf = (ctx: Pick<OwnerContext, "env">): R2Signer => {
  const signer = r2Signer(ctx.env, ctx.env.R2_DRIVE_BUCKET);
  if (!signer) throw unavailable();
  return signer;
};

const MAX_OWNER_PREFIX_CACHE = 256;
const driveOwnerPrefixCache = new Map<string, Promise<string>>();

export const driveOwnerPrefix = (ownerId: string): Promise<string> => {
  const hit = driveOwnerPrefixCache.get(ownerId);
  if (hit) return hit;
  const promise = sha256Hex(ownerId)
    .then((hash) => `drive/${hash}/`)
    .catch((error) => {
      driveOwnerPrefixCache.delete(ownerId);
      throw error;
    });
  if (driveOwnerPrefixCache.size >= MAX_OWNER_PREFIX_CACHE) {
    const oldest = driveOwnerPrefixCache.keys().next().value;
    if (oldest !== undefined) driveOwnerPrefixCache.delete(oldest);
  }
  driveOwnerPrefixCache.set(ownerId, promise);
  return promise;
};

const pagePreviewKeyFromPrefixAndHash = (
  ownerPrefix: string,
  r2KeyHash: string,
  shape: PagePreviewShape,
): string => `${ownerPrefix}.page-previews/${r2KeyHash}${shape === "card" ? "" : `-${shape}`}`;

const pagePreviewKey = async (
  ownerId: string,
  r2Key: string,
  shape: PagePreviewShape,
): Promise<string> => {
  const [ownerPrefix, keyHash] = await Promise.all([driveOwnerPrefix(ownerId), sha256Hex(r2Key)]);
  return pagePreviewKeyFromPrefixAndHash(ownerPrefix, keyHash, shape);
};

const MAX_KNOWN_PAGE_PREVIEWS = 2_048;
const knownPagePreviews = new Set<string>();
const rememberPagePreview = (key: string): void => {
  if (knownPagePreviews.size >= MAX_KNOWN_PAGE_PREVIEWS && !knownPagePreviews.has(key)) {
    const oldest = knownPagePreviews.values().next().value;
    if (oldest !== undefined) knownPagePreviews.delete(oldest);
  }
  knownPagePreviews.add(key);
};

const isSealedUnsavedKey = (r2Key: string): boolean => /\/unsaved\/[^/]+\/[^/]+$/.test(r2Key);

const MAX_UNSAVED_META_CACHE = 512;
const unsavedMetaCache = new Map<string, { sizeBytes: number; contentType: string }>();
const rememberUnsavedMeta = (r2Key: string, meta: { sizeBytes: number; contentType: string }): void => {
  if (!isSealedUnsavedKey(r2Key)) return;
  if (unsavedMetaCache.size >= MAX_UNSAVED_META_CACHE && !unsavedMetaCache.has(r2Key)) {
    const oldest = unsavedMetaCache.keys().next().value;
    if (oldest !== undefined) unsavedMetaCache.delete(oldest);
  }
  unsavedMetaCache.set(r2Key, meta);
};

const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
};

const existingDrivePaths = (
  db: OwnerDbReader,
  space: string,
  paths: readonly string[],
): Set<string> => {
  const present = new Set<string>();
  for (let index = 0; index < paths.length; index += DRIVE_VERSIONS_SQL_CHUNK) {
    const chunk = paths.slice(index, index + DRIVE_VERSIONS_SQL_CHUNK);
    // sql-binds: at most DRIVE_VERSIONS_SQL_CHUNK (90) paths per batch, plus 1
    const rows = db.all<{ path: string }>(
      `SELECT path FROM drive_files WHERE space = ? AND path IN (${chunk.map(() => "?").join(", ")})`,
      space,
      ...chunk,
    );
    for (const row of rows) present.add(row.path);
  }
  return present;
};

const attachmentDisposition = (name: string): string => {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_") || "download";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
};

const signGet = async (
  signer: R2Signer,
  key: string,
  expiresInSeconds: number,
  name: string,
  now?: number,
): Promise<string> =>
  await presignR2Url(signer, {
    method: "GET",
    key,
    expiresInSeconds,
    contentDisposition: attachmentDisposition(name),
    ...(now !== undefined ? { now } : {}),
  });

export const getFile = (db: OwnerDbReader, space: string, path: string): FileRow | null =>
  db.one<FileRow>("SELECT * FROM drive_files WHERE space = ? AND path = ?", space, path);

const NOT_THUMBNAIL = `path NOT LIKE '${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/%'`;

/** Kept by triggers on drive_files (DRIVE_USAGE_MIGRATION): one row per space. */
const usage = (db: OwnerDbReader): { fileCount: number; totalBytes: number } => {
  const row = db.one<{ files: number | null; bytes: number | null }>(
    "SELECT SUM(files) AS files, SUM(bytes) AS bytes FROM drive_usage",
  );
  return { fileCount: row?.files ?? 0, totalBytes: row?.bytes ?? 0 };
};

const fileRecord = (row: FileRow): DriveFileRecord => ({
  path: row.path,
  name: row.name,
  sizeBytes: row.size_bytes,
  contentType: row.content_type,
  updatedAt: row.updated_at,
});

const armJob = (ctx: OwnerContext, kind: string, at: number): void => {
  const pending = ctx.db.one<{ run_at: number }>(
    "SELECT run_at FROM owner_jobs WHERE id = ?",
    kind,
  );
  if (pending && pending.run_at <= at) return;
  ctx.jobs.schedule(kind, at, null, { id: kind });
};

const queueCleanup = (
  ctx: OwnerContext,
  entry: { path: string; r2Key: string; notBefore: number },
  space: string = spaceOf(ctx),
): string => {
  const id = `cleanup-${crypto.randomUUID()}`;
  ctx.db.run(
    `INSERT INTO drive_uploads (upload_id, space, path, r2_key, status, claimed_bytes, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'cleanup', 0, ?, ?)`,
    id,
    space,
    entry.path,
    entry.r2Key,
    ctx.now,
    entry.notBefore,
  );
  armJob(ctx, DRIVE_CLEANUP_JOB, entry.notBefore);
  return id;
};

/**
 * A copied object is ours to install only while its cleanup debt still exists
 * and no cleanup run has leased it: a missing row means cleanup already took
 * (and may be deleting) the object, so committing it would publish a file
 * whose bytes are gone.
 */
const ownsWriteDebt = (db: OwnerDbReader, debtId: string): boolean => {
  const debt = db.one<{ status: string; lease_id: string | null }>(
    "SELECT status, lease_id FROM drive_uploads WHERE upload_id = ?",
    debtId,
  );
  return debt !== null && debt.status === "cleanup" && debt.lease_id === null;
};

const retirePendingUpload = (ctx: OwnerContext, row: UploadRow, now: number): void => {
  // A presigned PUT cannot be revoked.
  const expiresAt = Math.max(row.expires_at, now);
  ctx.db.run(
    `UPDATE drive_uploads SET status = 'cleanup', expires_at = ?, lease_id = NULL, lease_expires_at = NULL
     WHERE upload_id = ?`,
    expiresAt,
    row.upload_id,
  );
  armJob(ctx, DRIVE_CLEANUP_JOB, expiresAt);
};

const recordTombstone = (ctx: OwnerContext, space: string, path: string, deletedAt: number): void => {
  ctx.db.run(
    `INSERT INTO drive_deletions (space, path, deleted_at) VALUES (?, ?, ?)
     ON CONFLICT (space, path) DO UPDATE SET deleted_at = excluded.deleted_at`,
    space,
    path,
    deletedAt,
  );
  armJob(ctx, DRIVE_PRUNE_JOB, deletedAt + TOMBSTONE_TTL_MS);
};

/**
 * The updated_at a write installs at path: later than every version the
 * path ever had (its floor, kept through deletion and adoption) and than its
 * last deletion, so a version a client read never compares equal to one it
 * didn't, even after a same-millisecond delete and recreate or a clock that
 * went back.
 */
const nextVersionStamp = (
  db: OwnerDbReader,
  space: string,
  path: string,
  now: number,
  knownCurrentUpdatedAt?: number | null,
): number => {
  const current =
    knownCurrentUpdatedAt !== undefined
      ? (knownCurrentUpdatedAt ?? undefined)
      : getFile(db, space, path)?.updated_at;
  const maxPrior = db.one<{ stamp: number | null }>(
    `SELECT MAX(v) AS stamp FROM (
       SELECT deleted_at AS v FROM drive_deletions WHERE space = ? AND path = ?
       UNION ALL
       SELECT stamp AS v FROM drive_version_floor WHERE space = ? AND path = ?
     )`,
    space,
    path,
    space,
    path,
  )?.stamp;
  return Math.max(
    now,
    current === undefined ? now : current + 1,
    typeof maxPrior === "number" ? maxPrior + 1 : now,
  );
};

/** Runs `fn` as one SQLite transaction: a failure part-way leaves none of its writes. */
const atomically = <T>(ctx: Pick<OwnerContext, "db">, fn: () => T): T => {
  if (!ctx.db.transaction) throw new RpcError("UNAVAILABLE", "Drive writes need a transactional store.", { retryAfterMs: 5_000 });
  return ctx.db.transaction(fn);
};

const deleteFileRow = (
  ctx: OwnerContext,
  path: string,
  now: number,
  expectedR2Key?: string,
): boolean => {
  const space = spaceOf(ctx);
  const row = getFile(ctx.db, space, path);
  if (!row) return false;
  if (expectedR2Key !== undefined && row.r2_key !== expectedR2Key) return false;
  ctx.db.run("DELETE FROM drive_files WHERE space = ? AND path = ?", space, path);
  recordTombstone(ctx, space, path, now);
  queueCleanup(ctx, { path, r2Key: row.r2_key, notBefore: now + REPLACEMENT_GRACE_MS });
  const thumbnail = evidenceThumbnailDrivePath(path);
  if (thumbnail) deleteFileRow(ctx, thumbnail, now);
  return true;
};

/**
 * Recently deleted. A delete moves a file's row, or every row under a folder, out of drive_files
 * into drive_trash under one entry, so it leaves Files and the storage count at once (the usage
 * triggers fire on the row's delete) while its bytes stay in R2 for DRIVE_TRASH_RETENTION_DAYS. A
 * restore puts the rows back (renamed beside any file that has since taken a path); a purge, by the
 * owner or when the entry is due, hands its keys to the cleanup queue, which deletes an object only
 * once neither drive_files nor drive_trash names it. Recently deleted holds at most the plan's
 * storage again: past that, the oldest entries go for good first.
 */
export const DRIVE_TRASH_MIGRATION = {
  id: "drive.10-trash",
  // An older Worker would hard-delete what this one keeps restorable and drop the purge job.
  writerFloor: 3,
  statements: [
    `CREATE TABLE drive_trash_entries (
       id TEXT PRIMARY KEY,
       space TEXT NOT NULL,
       path TEXT NOT NULL,
       name TEXT NOT NULL,
       kind TEXT NOT NULL,
       files INTEGER NOT NULL,
       bytes INTEGER NOT NULL,
       content_type TEXT,
       deleted_at INTEGER NOT NULL,
       purge_at INTEGER NOT NULL,
       held_files INTEGER NOT NULL,
       held_bytes INTEGER NOT NULL
     )`,
    `CREATE INDEX drive_trash_entries_space ON drive_trash_entries (space, deleted_at)`,
    `CREATE INDEX drive_trash_entries_deleted ON drive_trash_entries (deleted_at)`,
    `CREATE INDEX drive_trash_entries_purge ON drive_trash_entries (purge_at)`,
    `CREATE TABLE drive_trash (
       entry TEXT NOT NULL,
       space TEXT NOT NULL,
       path TEXT NOT NULL,
       r2_key TEXT NOT NULL,
       name TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       source TEXT NOT NULL,
       origin TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (entry, path)
     )`,
    `CREATE INDEX drive_trash_r2_key ON drive_trash (r2_key)`,
  ],
};

export const DRIVE_TRASH_JOB = "drive.purgeTrash";
const TRASH_RETENTION_MS = DRIVE_TRASH_RETENTION_DAYS * 24 * 60 * 60_000;
const TRASH_LIST_DEFAULT = 100;
const TRASH_LIST_MAX = 500;
const TRASH_PURGE_PER_RUN = 200;
const TRASH_RENAME_TRIES = 1_000;
const TRASH_COLUMNS = "space, path, r2_key, name, size_bytes, content_type, source, origin, created_at, updated_at";

type TrashEntryRow = {
  id: string;
  space: string;
  path: string;
  name: string;
  kind: "file" | "folder";
  files: number;
  bytes: number;
  content_type: string | null;
  deleted_at: number;
  purge_at: number;
  /** Everything the entry keeps, thumbnails included: what the trash cap counts. */
  held_files: number;
  held_bytes: number;
};

type TrashFileRow = Omit<FileRow, "write_key" | "upload_id"> & { entry: string; space: string };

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

/** The SQL condition for the rows one delete takes: the file and its evidence thumbnail, or everything under the folder and its thumbnails. */
const trashRowsSql = (path: string, folder: boolean): { sql: string; values: string[] } => {
  if (!folder) {
    const thumbnail = evidenceThumbnailDrivePath(path);
    return thumbnail ? { sql: "(path = ? OR path = ?)", values: [path, thumbnail] } : { sql: "path = ?", values: [path] };
  }
  const own = driveListRangeSql(driveListRange(`${path}/`));
  const thumbnails = driveListRangeSql(driveListRange(`${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/${path}/`));
  return { sql: `((${own.sql}) OR (${thumbnails.sql}))`, values: [...own.values, ...thumbnails.values] };
};

const isThumbnailRow = (path: string): boolean => path.startsWith(`${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/`);

/**
 * Moves what `path` names (a file, else a folder: every file under `path/`) into a new Recently
 * deleted entry, in one write. Null when it names nothing.
 */
const trashPath = (
  ctx: OwnerContext,
  space: string,
  path: string,
  now: number,
  kind: "file" | "folder" | "any",
  expectedUpdatedAt?: number,
): DriveTrashEntry | null => {
  // A path can name a file and a folder at once (`a` and `a/b`): a delete that says which never takes the other.
  const file = kind === "folder" ? null : getFile(ctx.db, space, path);
  if (kind === "file" && !file) return null;
  if (file && expectedUpdatedAt !== undefined && file.updated_at !== expectedUpdatedAt) {
    throw driveVersionMismatch();
  }
  const folder = !file;
  if (folder && isThumbnailRow(path)) return null;
  const rows = trashRowsSql(path, folder);
  if (folder) {
    const any = ctx.db.one<{ found: number }>(
      `SELECT 1 AS found FROM drive_files WHERE space = ? AND ${driveListRangeSql(driveListRange(`${path}/`)).sql} LIMIT 1`,
      space,
      ...driveListRangeSql(driveListRange(`${path}/`)).values,
    );
    if (!any) return null;
  }
  const id = `trash-${crypto.randomUUID()}`;
  return atomically(ctx, () => {
    ctx.db.run(
      `INSERT INTO drive_trash (entry, ${TRASH_COLUMNS})
       SELECT ?, ${TRASH_COLUMNS} FROM drive_files WHERE space = ? AND ${rows.sql}`,
      id,
      space,
      ...rows.values,
    );
    // One stamp per path (now, now + 1, …): the sync manifest pages deletions by stamp, so a folder's
    // many tombstones must not share one.
    ctx.db.run(
      `INSERT INTO drive_deletions (space, path, deleted_at)
       SELECT space, path, ? + ROW_NUMBER() OVER (ORDER BY path) - 1 FROM drive_trash WHERE entry = ? AND true
       ON CONFLICT (space, path) DO UPDATE SET deleted_at = excluded.deleted_at`,
      now,
      id,
    );
    ctx.db.run(`DELETE FROM drive_files WHERE space = ? AND ${rows.sql}`, space, ...rows.values);
    const totals = ctx.db.one<{ files: number | null; bytes: number | null; held_files: number; held_bytes: number | null }>(
      `SELECT SUM(path NOT LIKE '${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/%') AS files,
              SUM(CASE WHEN path NOT LIKE '${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/%' THEN size_bytes ELSE 0 END) AS bytes,
              COUNT(*) AS held_files, SUM(size_bytes) AS held_bytes
       FROM drive_trash WHERE entry = ?`,
      id,
    );
    const entry: TrashEntryRow = {
      id,
      space,
      path,
      name: file?.name ?? fileNameFromPath(path),
      kind: folder ? "folder" : "file",
      files: totals?.files ?? 0,
      bytes: totals?.bytes ?? 0,
      content_type: file?.content_type ?? null,
      deleted_at: now,
      purge_at: now + TRASH_RETENTION_MS,
      held_files: totals?.held_files ?? 0,
      held_bytes: totals?.held_bytes ?? 0,
    };
    ctx.db.run(
      `INSERT INTO drive_trash_entries (id, space, path, name, kind, files, bytes, content_type, deleted_at, purge_at, held_files, held_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.id,
      entry.space,
      entry.path,
      entry.name,
      entry.kind,
      entry.files,
      entry.bytes,
      entry.content_type,
      entry.deleted_at,
      entry.purge_at,
      entry.held_files,
      entry.held_bytes,
    );
    return trashEntryOf(entry);
  });
};

/** An entry's files go for good: their keys join the cleanup queue, which keeps any key a file still names. */
const purgeTrashEntry = (ctx: OwnerContext, id: string, now: number): boolean =>
  atomically(ctx, () => {
    if (!ctx.db.one<{ found: number }>("SELECT 1 AS found FROM drive_trash_entries WHERE id = ?", id)) return false;
    ctx.db.run(
      `INSERT INTO drive_uploads (upload_id, space, path, r2_key, status, claimed_bytes, created_at, expires_at)
       SELECT 'cleanup-' || lower(hex(randomblob(16))), space, path, r2_key, 'cleanup', 0, ?, ?
       FROM drive_trash WHERE entry = ?`,
      now,
      now,
      id,
    );
    ctx.db.run("DELETE FROM drive_trash WHERE entry = ?", id);
    ctx.db.run("DELETE FROM drive_trash_entries WHERE id = ?", id);
    armJob(ctx, DRIVE_CLEANUP_JOB, now);
    return true;
  });

/**
 * Schedules the purge for the next entry due. From inside the purge job itself the job's own row
 * still exists (and is removed when it returns), so `armJob` would skip; `replace` schedules anew.
 */
const armTrashPurge = (ctx: OwnerContext, replace = false): void => {
  const next = ctx.db.one<{ at: number | null }>("SELECT MIN(purge_at) AS at FROM drive_trash_entries")?.at;
  if (typeof next !== "number") return;
  if (replace) ctx.jobs.schedule(DRIVE_TRASH_JOB, Math.max(next, ctx.now + 1_000), null, { id: DRIVE_TRASH_JOB });
  else armJob(ctx, DRIVE_TRASH_JOB, next);
};

/**
 * Recently deleted holds up to the plan's storage again, across the whole account (every Crew space
 * too, as the plan's storage is the account's), thumbnails included; past it, the oldest entries go
 * for good, never the newest.
 */
const capTrash = (ctx: OwnerContext, now: number): void => {
  const { plan, unlimited } = billingPlan(ctx);
  const quota = unlimited ? UNLIMITED_QUOTA : planQuota(plan);
  for (;;) {
    const held = ctx.db.one<{ entries: number; files: number | null; bytes: number | null }>(
      "SELECT COUNT(*) AS entries, SUM(held_files) AS files, SUM(held_bytes) AS bytes FROM drive_trash_entries",
    );
    if (!held || held.entries <= 1) return;
    if ((held.bytes ?? 0) <= quota.totalBytes && (held.files ?? 0) <= DRIVE_MAX_FILES) return;
    const oldest = ctx.db.one<{ id: string }>("SELECT id FROM drive_trash_entries ORDER BY deleted_at, id LIMIT 1");
    if (!oldest) return;
    purgeTrashEntry(ctx, oldest.id, now);
  }
};

const runTrashPurge = (ctx: OwnerContext): void => {
  const now = ctx.now;
  const due = ctx.db.all<{ id: string }>(
    "SELECT id FROM drive_trash_entries WHERE purge_at <= ? ORDER BY purge_at LIMIT ?",
    now,
    TRASH_PURGE_PER_RUN,
  );
  for (const row of due) purgeTrashEntry(ctx, row.id, now);
  if (due.length === TRASH_PURGE_PER_RUN) {
    ctx.jobs.schedule(DRIVE_TRASH_JOB, now + CLEANUP_CONTINUE_MS, null, { id: DRIVE_TRASH_JOB });
  } else {
    armTrashPurge(ctx, true);
  }
};

/**
 * Transfers (`.transfers/…`, contracts drive-hidden-paths.ts) go for good DRIVE_TRANSFER_RETENTION_DAYS
 * after their last write, in every space, without passing through Recently deleted (they were never
 * the user's files). Each write of one arms this job for when it falls due; a run deletes what is
 * due and arms it again for the next one.
 */
export const DRIVE_TRANSFERS_JOB = "drive.expireTransfers";
const TRANSFER_EXPIRE_PER_RUN = 200;
const TRANSFERS_RANGE = driveListRangeSql(driveListRange(`${DRIVE_TRANSFERS_ROOT}/`));

const armTransferExpiry = (ctx: OwnerContext, writtenAt: number): void =>
  armJob(ctx, DRIVE_TRANSFERS_JOB, writtenAt + DRIVE_TRANSFER_RETENTION_MS);

/** Every space that has ever held a file (drive_usage keeps one row per space). */
const driveSpaces = (db: OwnerDbReader): string[] =>
  db.all<{ space: string }>("SELECT space FROM drive_usage").map((row) => row.space);

/**
 * Removes one row of Stella's own (never Recently deleted): a tombstone for sync, its bytes to the
 * cleanup queue, its evidence thumbnail too. Each tombstone takes its own stamp (`stamp`, then one
 * more per row; the next free one comes back), since the sync manifest pages deletions by stamp.
 */
const dropHiddenRow = (ctx: OwnerContext, space: string, path: string, r2Key: string, now: number, stamp: number): number => {
  ctx.db.run("DELETE FROM drive_files WHERE space = ? AND path = ?", space, path);
  recordTombstone(ctx, space, path, stamp);
  queueCleanup(ctx, { path, r2Key, notBefore: now + REPLACEMENT_GRACE_MS }, space);
  const thumbnail = evidenceThumbnailDrivePath(path);
  const thumbnailRow = thumbnail ? getFile(ctx.db, space, thumbnail) : null;
  return thumbnail && thumbnailRow ? dropHiddenRow(ctx, space, thumbnail, thumbnailRow.r2_key, now, stamp + 1) : stamp + 1;
};

/** True for a transfer past its time, which reads refuse even before the expiry job has run. */
const isExpiredTransfer = (row: Pick<FileRow, "path" | "updated_at">, now: number): boolean =>
  isDriveTransferPath(row.path) && row.updated_at + DRIVE_TRANSFER_RETENTION_MS <= now;

const runTransferExpiry = (ctx: OwnerContext): void => {
  const now = ctx.now;
  const cutoff = now - DRIVE_TRANSFER_RETENTION_MS;
  let expired = 0;
  let next: number | null = null;
  let stamp = now;
  for (const space of driveSpaces(ctx.db)) {
    if (expired < TRANSFER_EXPIRE_PER_RUN) {
      const due = ctx.db.all<{ path: string; r2_key: string }>(
        `SELECT path, r2_key FROM drive_files WHERE space = ? AND ${TRANSFERS_RANGE.sql} AND updated_at <= ? ORDER BY updated_at LIMIT ?`,
        space,
        ...TRANSFERS_RANGE.values,
        cutoff,
        TRANSFER_EXPIRE_PER_RUN - expired,
      );
      if (due.length > 0) {
        atomically(ctx, () => {
          for (const row of due) stamp = dropHiddenRow(ctx, space, row.path, row.r2_key, now, stamp);
        });
        expired += due.length;
      }
    }
    const oldest = ctx.db.one<{ at: number | null }>(
      `SELECT MIN(updated_at) AS at FROM drive_files WHERE space = ? AND ${TRANSFERS_RANGE.sql}`,
      space,
      ...TRANSFERS_RANGE.values,
    )?.at;
    if (typeof oldest === "number") next = Math.min(next ?? Infinity, oldest + DRIVE_TRANSFER_RETENTION_MS);
  }
  // From inside its own run the job's row still exists, so armJob would skip: schedule anew.
  if (next !== null) {
    ctx.jobs.schedule(DRIVE_TRANSFERS_JOB, Math.max(next, now + CLEANUP_CONTINUE_MS), null, { id: DRIVE_TRANSFERS_JOB });
  }
};

/**
 * Copies of reply-linked files a person wouldn't open (logs, code, data, archives, folder
 * manifests) that a computer saved under `Devices/…` (before such copies went to the hidden
 * `.devices/…`, or since, on an older version) keep their path, so the phone's lookup, links and
 * share links to them keep working; they are only left out of listings, through drive_unlisted.
 * A path goes there only when a device-file record proves it is that computer's copy (its digest
 * folder is the one the publisher derives from the record's device and source path), never by
 * path shape alone, so a file the user keeps under a `Devices` folder of their own stays listed.
 * A row leaves drive_unlisted with its file. The migration queues one pass over existing records.
 */
export const DRIVE_MARK_DEVICE_COPIES_JOB = "drive.markDeviceCopies";
const MARK_DEVICE_COPIES_PER_RUN = 500;

export const DRIVE_UNLISTED_COPIES_MIGRATION = {
  id: "drive.11-unlisted-copies",
  // An older Worker lists these copies again and drops this job and the transfers' expiry job as unknown kinds.
  writerFloor: 4,
  statements: [
    `CREATE TABLE drive_unlisted (
       space TEXT NOT NULL,
       path TEXT NOT NULL,
       PRIMARY KEY (space, path)
     )`,
    `CREATE TRIGGER drive_unlisted_gone AFTER DELETE ON drive_files
     BEGIN
       DELETE FROM drive_unlisted WHERE space = OLD.space AND path = OLD.path;
     END`,
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts)
     VALUES ('${DRIVE_MARK_DEVICE_COPIES_JOB}', '${DRIVE_MARK_DEVICE_COPIES_JOB}', 0, '{}', 0)
     ON CONFLICT (id) DO NOTHING`,
  ],
};

/** SQL for "this row is not an unlisted device copy", over drive_files. */
const NOT_UNLISTED_SQL =
  "NOT EXISTS (SELECT 1 FROM drive_unlisted u WHERE u.space = drive_files.space AND u.path = drive_files.path)";

/** True when \`drivePath\` is the \`Devices/<computer>/<digest>/<name>\` copy the publisher makes for this device's file. */
const isDeviceCopyOf = (drivePath: string, deviceId: string, sourcePath: string): boolean => {
  const segments = drivePath.split("/");
  if (segments.length !== 4 || segments[0] !== DEVICE_FILES_DRIVE_FOLDER) return false;
  const digest = createHash("sha256").update(deviceFileCopyDigestInput(deviceId, sourcePath)).digest("hex");
  return segments[2] === deviceFileCopyDigestFolder(digest);
};

/** Leaves a proven device copy of a file a person wouldn't open out of listings. */
const unlistDeviceCopy = (ctx: Pick<OwnerContext, "db">, drivePath: string | null, deviceId: string, sourcePath: string): void => {
  if (!drivePath || !isDeviceCopyOf(drivePath, deviceId, sourcePath)) return;
  const row = getFile(ctx.db, PERSONAL_DRIVE_SPACE, drivePath);
  if (!row || isPersonFacingFile(row.name, row.content_type)) return;
  ctx.db.run("INSERT OR IGNORE INTO drive_unlisted (space, path) VALUES (?, ?)", PERSONAL_DRIVE_SPACE, drivePath);
};

const runMarkDeviceCopies = (ctx: OwnerContext, payload: unknown): void => {
  const after = finiteNumber(record(payload).after) ?? 0;
  const rows = ctx.db.all<{ rowid: number; device_id: string; source_path: string; drive_path: string }>(
    `SELECT rowid, device_id, source_path, drive_path FROM drive_device_files
     WHERE rowid > ? AND drive_path IS NOT NULL ORDER BY rowid LIMIT ?`,
    after,
    MARK_DEVICE_COPIES_PER_RUN,
  );
  atomically(ctx, () => {
    for (const row of rows) unlistDeviceCopy(ctx, row.drive_path, row.device_id, row.source_path);
  });
  if (rows.length === MARK_DEVICE_COPIES_PER_RUN) {
    ctx.jobs.schedule(DRIVE_MARK_DEVICE_COPIES_JOB, ctx.now + 1_000, { after: rows[rows.length - 1]!.rowid }, {
      id: DRIVE_MARK_DEVICE_COPIES_JOB,
    });
  }
};/**
 * Deletes each path into Recently deleted, then ends the share links of what went (personal Drive
 * only: Crew spaces have no links). Returns the entries made and the paths that held nothing.
 */
/**
 * `exact`: each path is a file, or a folder when it ends in `/` (what Files sends, so a row never
 * deletes the other of a file and folder that share a name). Without it, a path ending in `/` is
 * still a folder, and any other is its file, else its folder.
 */
const moveToTrash = async (
  ctx: OwnerContext,
  rawPaths: readonly string[],
  exact = false,
  expectedUpdatedAt?: number,
): Promise<{ entries: DriveTrashEntry[]; missing: string[] }> => {
  if (expectedUpdatedAt !== undefined) checkCompareAndDelete(rawPaths);
  const space = spaceOf(ctx);
  const now = Math.max(Date.now(), ctx.now);
  const entries: DriveTrashEntry[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPaths) {
    let path: string;
    try {
      path = normalizeDrivePath(raw);
    } catch {
      missing.push(raw);
      continue;
    }
    const kind = /[\\/]\s*$/.test(raw) ? "folder" : exact ? "file" : "any";
    if (seen.has(`${kind}:${path}`)) continue;
    seen.add(`${kind}:${path}`);
    const entry = trashPath(ctx, space, path, now, kind, expectedUpdatedAt);
    if (entry) entries.push(entry);
    else missing.push(raw);
  }
  if (entries.length === 0) return { entries, missing };
  armJob(ctx, DRIVE_PRUNE_JOB, now + TOMBSTONE_TTL_MS);
  armTrashPurge(ctx);
  capTrash(ctx, now);
  if (space === PERSONAL_DRIVE_SPACE) {
    const ended = endDriveFileShares(
      ctx,
      entries.map((entry) => ({ path: entry.path, folder: entry.kind === "folder" })),
    );
    await removeEndedShareCopies(ctx, ended);
  }
  return { entries, missing };
};

/**
 * `expectedUpdatedAt` (with one file path): compare-and-delete. The file goes only while it is still
 * the version the caller saw (its `updatedAt`, stamped anew by every write to the path); otherwise
 * CONFLICT and nothing moves. Checked in the same write as the move.
 */
const checkCompareAndDelete = (paths: readonly string[]): void => {
  if (paths.length !== 1 || /[\\/]\s*$/.test(paths[0]!)) {
    throw new RpcError("BAD_REQUEST", "expectedUpdatedAt needs exactly one file path.");
  }
};

const driveVersionMismatch = (): RpcError =>
  new RpcError("CONFLICT", "That file changed since it was shown, so it wasn't deleted. Look at it again first.", { reason: "drive_version_mismatch" });

class RestoreBlocked extends Error {}

/** A free path beside `path` for a restored file whose place was taken: `name (1).ext`, `name (2).ext`, … */
const freeSiblingPath = (db: OwnerDbReader, space: string, path: string): string | null => {
  const slash = path.lastIndexOf("/");
  const folder = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; n <= TRASH_RENAME_TRIES; n += 1) {
    const candidate = `${folder}${stem} (${n})${extension}`;
    if (candidate.length > MAX_PATH_LENGTH || `${stem} (${n})${extension}`.length > MAX_SEGMENT_LENGTH) return null;
    if (!getFile(db, space, candidate)) return candidate;
  }
  return null;
};

/** A restored folder whose place now holds a file can't come back as that folder: it comes back as `name (n)`. */
const restoreRoot = (db: OwnerDbReader, space: string, entry: TrashEntryRow): string => {
  if (entry.kind === "file" || !getFile(db, space, entry.path)) return entry.path;
  return freeSiblingPath(db, space, entry.path) ?? entry.path;
};

const restoreEntries = (ctx: OwnerContext, ids: readonly string[]): DriveRestoreResult => {
  const space = spaceOf(ctx);
  const result: DriveRestoreResult = { restored: [], failed: [] };
  const { plan, unlimited } = billingPlan(ctx);
  const quota = unlimited ? UNLIMITED_QUOTA : planQuota(plan);
  for (const id of new Set(ids)) {
    const entry = ctx.db.one<TrashEntryRow>("SELECT * FROM drive_trash_entries WHERE id = ? AND space = ?", id, space);
    if (!entry) {
      result.failed.push({ id, reason: "That is no longer in Recently deleted." });
      continue;
    }
    const held = ctx.db.one<{ files: number; bytes: number | null }>(
      "SELECT COUNT(*) AS files, SUM(size_bytes) AS bytes FROM drive_trash WHERE entry = ?",
      id,
    );
    const { fileCount, totalBytes } = usage(ctx.db);
    if (totalBytes + (held?.bytes ?? 0) > quota.totalBytes || fileCount + (held?.files ?? 0) > DRIVE_MAX_FILES) {
      result.failed.push({
        id,
        reason: `Your Drive doesn't have room to restore ${entry.name} (${formatStorageSize(entry.bytes)}). Delete files${
          !unlimited && nextPlanUp(plan) ? " or upgrade" : ""
        } to make room.`,
      });
      continue;
    }
    const now = Math.max(Date.now(), ctx.now);
    let restored: DriveRestoreResult["restored"][number];
    try {
      restored = atomically(ctx, () => {
      const root = restoreRoot(ctx.db, space, entry);
      const moved = (path: string): string => {
        if (root === entry.path) return path;
        if (path === entry.path) return root;
        if (path.startsWith(`${entry.path}/`)) return `${root}${path.slice(entry.path.length)}`;
        const thumbRoot = `${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/${entry.path}/`;
        return path.startsWith(thumbRoot) ? `${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/${root}/${path.slice(thumbRoot.length)}` : path;
      };
      let renamed = 0;
      const leftover: TrashFileRow[] = [];
      for (const row of ctx.db.all<TrashFileRow>("SELECT * FROM drive_trash WHERE entry = ? ORDER BY path", id)) {
        let path = moved(row.path);
        let name = row.name;
        if (getFile(ctx.db, space, path)) {
          // A thumbnail whose place is taken is another file's: this one goes.
          if (isThumbnailRow(path)) {
            leftover.push(row);
            continue;
          }
          const sibling = freeSiblingPath(ctx.db, space, path);
          if (!sibling) throw new RestoreBlocked(`${fileNameFromPath(path)} has no free name beside the file now at ${path}.`);
          path = sibling;
          name = fileNameFromPath(sibling);
          renamed += 1;
        }
        ctx.db.run(
          `INSERT INTO drive_files (space, path, r2_key, name, size_bytes, content_type, source, origin,
             write_key, upload_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
          space,
          path,
          row.r2_key,
          name,
          row.size_bytes,
          row.content_type,
          row.source,
          row.origin,
          row.created_at,
          nextVersionStamp(ctx.db, space, path, now, null),
        );
      }
      ctx.db.run("DELETE FROM drive_trash WHERE entry = ?", id);
      ctx.db.run("DELETE FROM drive_trash_entries WHERE id = ?", id);
      for (const row of leftover) queueCleanup(ctx, { path: row.path, r2Key: row.r2_key, notBefore: now });
      return { id, path: root, files: entry.files, renamed };
      });
    } catch (error) {
      // The whole entry stays in Recently deleted: nothing of it is put back, nothing is lost.
      if (!(error instanceof RestoreBlocked)) throw error;
      result.failed.push({ id, reason: `${entry.name} couldn't be restored: ${error.message}` });
      continue;
    }
    result.restored.push(restored);
  }
  armTrashPurge(ctx);
  return result;
};

const deleteForever = (ctx: OwnerContext, args: { ids?: string[]; all?: boolean }): { deleted: number } => {
  const space = spaceOf(ctx);
  const now = Math.max(Date.now(), ctx.now);
  const ids = args.all
    ? ctx.db.all<{ id: string }>("SELECT id FROM drive_trash_entries WHERE space = ?", space).map((row) => row.id)
    : [...new Set(args.ids ?? [])].filter(
        (id) => ctx.db.one<{ found: number }>("SELECT 1 AS found FROM drive_trash_entries WHERE id = ? AND space = ?", id, space) !== null,
      );
  let deleted = 0;
  for (const id of ids) if (purgeTrashEntry(ctx, id, now)) deleted += 1;
  armTrashPurge(ctx);
  return { deleted };
};

/** Read without the clock, so the view doesn't refresh with it: the purge job removes entries when due. */
const listTrash = (db: OwnerDbReader, space: string, args: { limit?: number }): DriveTrashListing => {
  const limit = Math.min(TRASH_LIST_MAX, Math.max(1, Math.floor(args.limit ?? TRASH_LIST_DEFAULT)));
  const rows = db.all<TrashEntryRow>(
    "SELECT * FROM drive_trash_entries WHERE space = ? ORDER BY deleted_at DESC, id LIMIT ?",
    space,
    limit + 1,
  );
  const totals = db.one<{ files: number | null; bytes: number | null }>(
    "SELECT SUM(files) AS files, SUM(bytes) AS bytes FROM drive_trash_entries WHERE space = ?",
    space,
  );
  return {
    entries: rows.slice(0, limit).map(trashEntryOf),
    files: totals?.files ?? 0,
    sizeBytes: totals?.bytes ?? 0,
    more: rows.length > limit,
  };
};

/** A path a user would call theirs goes to Recently deleted; Stella's own hidden state is deleted outright. */
const deleteOrTrash = async (ctx: OwnerContext, path: string, now: number, expectedR2Key?: string): Promise<boolean> => {
  if (isHiddenDrivePath(path)) return deleteFileRow(ctx, path, now, expectedR2Key);
  const row = getFile(ctx.db, spaceOf(ctx), path);
  if (!row || (expectedR2Key !== undefined && row.r2_key !== expectedR2Key)) return false;
  return (await moveToTrash(ctx, [path], true)).entries.length > 0;
};

type WriteCandidate = { path: string; sizeBytes: number };

type WriteVerdict = {
  accepted: WriteCandidate[];
  /** full: refused only because the Drive has no room left for it. */
  skipped: Array<{ path: string; reason: string; full?: true }>;
};

const cachedGetFile = (
  db: OwnerDbReader,
  space: string,
  path: string,
  cache?: Map<string, FileRow | null>,
): FileRow | null => {
  if (!cache) return getFile(db, space, path);
  if (cache.has(path)) return cache.get(path) ?? null;
  const row = getFile(db, space, path);
  cache.set(path, row);
  return row;
};

const partitionWrite = (
  ctx: Pick<OwnerContext, "db" | "env" | "now" | "crew">,
  files: WriteCandidate[],
  fileCache?: Map<string, FileRow | null>,
): WriteVerdict => {
  const { plan, unlimited } = billingPlan(ctx);
  const quota = unlimited ? UNLIMITED_QUOTA : planQuota(plan);
  const proxied = !ctx.env.R2_ACCESS_KEY_ID?.trim() || !ctx.env.R2_SECRET_ACCESS_KEY?.trim();
  const label = planLabel(plan);
  let { fileCount, totalBytes } = usage(ctx.db);
  const occurrences = new Map<string, number>();
  for (const file of files) occurrences.set(file.path, (occurrences.get(file.path) ?? 0) + 1);
  const accepted: WriteCandidate[] = [];
  const skipped: WriteVerdict["skipped"] = [];
  const space = spaceOf(ctx);
  for (const file of files) {
    if (isUnsavedAttachmentPath(file.path)) {
      skipped.push({
        path: file.path,
        reason: `${UNSAVED_ATTACHMENT_ROOT} is reserved for images sent without saving. Choose another folder.`,
      });
      continue;
    }
    if ((occurrences.get(file.path) ?? 0) > 1) {
      skipped.push({
        path: file.path,
        reason: `${file.path} appears more than once in the same write. Send one version per path.`,
      });
      continue;
    }
    if (file.sizeBytes > quota.maxFileBytes) {
      skipped.push({
        path: file.path,
        reason: `${file.path} is larger than the ${formatMb(quota.maxFileBytes)} per-file limit on your plan.`,
      });
      continue;
    }
    if (proxied && file.sizeBytes > R2_PROXY_MAX_PUT_BYTES) {
      skipped.push({
        path: file.path,
        reason: `${file.path} is larger than ${formatMb(R2_PROXY_MAX_PUT_BYTES)}, the largest file this server takes without an R2 API token.`,
      });
      continue;
    }
    const prior = cachedGetFile(ctx.db, space, file.path, fileCache)?.size_bytes ?? null;
    const nextFileCount = prior === null ? fileCount + 1 : fileCount;
    const nextTotalBytes = totalBytes - (prior ?? 0) + file.sizeBytes;
    if (nextTotalBytes > quota.totalBytes) {
      skipped.push({
        path: file.path,
        full: true,
        reason: unlimited
          ? `Your Drive is full at ${formatStorageSize(quota.totalBytes)}. Delete files to add more.`
          : `Your Drive is full: the ${label} plan includes ${formatStorageSize(quota.totalBytes)}. ${
              nextPlanUp(plan) ? "Delete files or upgrade to add more." : "Delete files to add more."
            }`,
      });
      continue;
    }
    if (nextFileCount > DRIVE_MAX_FILES) {
      skipped.push({
        path: file.path,
        full: true,
        reason: `Your Drive holds ${DRIVE_MAX_FILES.toLocaleString("en-US")} files, the most one account can keep. Delete files to add more.`,
      });
      continue;
    }
    fileCount = nextFileCount;
    totalBytes = nextTotalBytes;
    accepted.push(file);
  }
  return { accepted, skipped };
};

const quotaExceeded = (message: string) =>
  new RpcError("FORBIDDEN", message, { reason: "quota_exceeded" });

/** Images the model can take straight from a chat message when the Drive can't keep them. */
const sendableWithoutSaving = (contentType: string, sizeBytes: number): boolean =>
  contentType.toLowerCase().startsWith("image/") && sizeBytes <= ATTACHMENT_MAX_BYTES;

const prepareUpload = async (
  ctx: OwnerContext,
  args: { path: string; sizeBytes: number; contentType?: string; sendWithoutSavingIfFull?: boolean; ifAbsent?: boolean },
) => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "drive.upload",
    { count: 120, windowMs: 60_000 },
    "Too many drive uploads. Wait a moment and try again.",
  );
  const path = normalizeDrivePath(args.path);
  const sizeBytes = normalizeSize(args.sizeBytes);
  const contentType = normalizeContentType(args.contentType);
  const verdict = partitionWrite(ctx, [{ path, sizeBytes }]);
  const refused = verdict.skipped[0];
  if (refused) {
    if (refused.full && args.sendWithoutSavingIfFull && sendableWithoutSaving(contentType, sizeBytes)) {
      return await prepareUnsavedUpload(ctx, { name: chatAttachmentDisplayName(path), sizeBytes, contentType });
    }
    throw quotaExceeded(refused.reason);
  }
  const signer = signerOf(ctx);
  const uploadId = crypto.randomUUID();
  const r2Key = `${await driveOwnerPrefix(ctx.ownerId)}uploads/${uploadId}/${path}`;
  const uploadUrl = await presignR2Url(signer, {
    method: "PUT",
    key: r2Key,
    expiresInSeconds: UPLOAD_URL_EXPIRES_SECONDS,
  });
  const now = Date.now();
  // An upload creates when asked to, or when its path is empty as it's prepared: either way the
  // finalize keeps a file that appeared there meanwhile, whatever that finalize asks. A signing-in
  // import only uploads to paths the account lacks, so even an import from a version that never
  // says `ifAbsent` can't replace a file another device saved there mid-import.
  // Read path existence synchronously after async signing (no intervening await) so a concurrent
  // delete cannot leave a reservation on an empty path marked overwrite-capable.
  const createOnly = args.ifAbsent === true || getFile(ctx.db, spaceOf(ctx), path) === null;
  ctx.db.run(
    `INSERT INTO drive_uploads (upload_id, space, path, r2_key, status, claimed_bytes, created_at, expires_at, create_only)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    uploadId,
    spaceOf(ctx),
    path,
    r2Key,
    sizeBytes,
    now,
    now + PENDING_UPLOAD_TTL_MS,
    createOnly ? 1 : 0,
  );
  armJob(ctx, DRIVE_CLEANUP_JOB, now + PENDING_UPLOAD_TTL_MS);
  return { path, uploadId, uploadUrl, contentType };
};

/**
 * Stages an image that goes to the model without entering the Drive. Its
 * path names the upload, so fileUrl and turnAttachments find it by path
 * like a Drive file; cleanup deletes it with its row.
 */
const prepareUnsavedUpload = async (
  ctx: OwnerContext,
  input: { name: string; sizeBytes: number; contentType: string },
) => {
  const live = ctx.db.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM drive_uploads WHERE status = 'unsaved'",
  )?.n ?? 0;
  if (live >= UNSAVED_MAX_LIVE) {
    throw quotaExceeded("Your Drive is full, and too many images were sent without saving this week. Delete files to send more.");
  }
  const uploadId = crypto.randomUUID();
  const path = normalizeDrivePath(unsavedAttachmentPath(uploadId, input.name));
  const r2Key = `${await driveOwnerPrefix(ctx.ownerId)}unsaved/${uploadId}`;
  const uploadUrl = await presignR2Url(signerOf(ctx), {
    method: "PUT",
    key: r2Key,
    expiresInSeconds: UPLOAD_URL_EXPIRES_SECONDS,
  });
  const now = Date.now();
  ctx.db.run(
    `INSERT INTO drive_uploads (upload_id, space, path, r2_key, status, claimed_bytes, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    uploadId,
    spaceOf(ctx),
    path,
    r2Key,
    input.sizeBytes,
    now,
    now + PENDING_UPLOAD_TTL_MS,
  );
  armJob(ctx, DRIVE_CLEANUP_JOB, now + PENDING_UPLOAD_TTL_MS);
  return { path, uploadId, uploadUrl, contentType: input.contentType, savedToDrive: false as const };
};

const unsavedRecord = (row: UploadRow, contentType: string): DriveFileRecord => ({
  path: row.path,
  name: fileNameFromPath(row.path),
  sizeBytes: row.claimed_bytes,
  contentType,
  updatedAt: row.created_at,
});

const finalizeUnsavedUpload = async (
  ctx: OwnerContext,
  args: { path: string; uploadId: string; contentType?: string },
): Promise<DriveFileRecord> => {
  const space = spaceOf(ctx);
  const currentRow = (): UploadRow | null =>
    ctx.db.one<UploadRow>("SELECT * FROM drive_uploads WHERE upload_id = ?", args.uploadId);
  const row = currentRow();
  if (!row || row.path !== args.path || row.space !== space || (row.status !== "pending" && row.status !== "unsaved")) {
    throw new RpcError("NOT_FOUND", "That upload is no longer pending. Start the upload again.", {
      reason: "upload_not_found",
    });
  }
  const bucket = bucketOf(ctx);
  if (row.status === "unsaved") {
    const cached = isSealedUnsavedKey(row.r2_key) ? unsavedMetaCache.get(row.r2_key) : undefined;
    if (cached) return unsavedRecord({ ...row, claimed_bytes: cached.sizeBytes }, cached.contentType);
    const existing = await bucket.head(row.r2_key);
    const contentType = normalizeContentType(existing?.httpMetadata?.contentType ?? args.contentType);
    if (existing && isSealedUnsavedKey(row.r2_key)) {
      rememberUnsavedMeta(row.r2_key, { sizeBytes: existing.size, contentType });
    }
    return unsavedRecord({ ...row, claimed_bytes: existing?.size ?? row.claimed_bytes }, contentType);
  }
  const staged = await bucket.head(row.r2_key);
  const contentType = normalizeContentType(args.contentType ?? staged?.httpMetadata?.contentType);
  if (!staged) {
    throw new RpcError("NOT_FOUND", "That upload did not reach storage. Try uploading again.", {
      reason: "upload_not_found",
    });
  }
  const refuse = (error: RpcError): never => {
    const latest = currentRow();
    if (latest?.status === "pending") retirePendingUpload(ctx, latest, Date.now());
    throw error;
  };
  if (staged.size > row.claimed_bytes || !sendableWithoutSaving(contentType, staged.size)) {
    refuse(new RpcError("CONFLICT", "That upload changed after it was prepared. Start the upload again.", {
      reason: "upload_size_mismatch",
    }));
  }
  // Seal validated bytes under a server-only unique key (never handed out as a presigned PUT URL)
  // with canonical R2 content-type metadata, pinned to the staged ETag so a racing PUT cannot swap bytes.
  const sealedKey = `${await driveOwnerPrefix(ctx.ownerId)}unsaved/${row.upload_id}/${crypto.randomUUID()}`;
  const debtId = queueCleanup(ctx, { path: row.path, r2Key: sealedKey, notBefore: ctx.now + WRITE_DEBT_GRACE_MS });
  const releaseSealed = (at: number) => {
    ctx.db.run("UPDATE drive_uploads SET expires_at = ? WHERE upload_id = ?", at, debtId);
    armJob(ctx, DRIVE_CLEANUP_JOB, at);
  };
  const sourceEtag = staged.httpEtag;
  try {
    await copyR2Object(signerOf(ctx), {
      from: row.r2_key,
      to: sealedKey,
      contentType,
      ...(sourceEtag ? { ifSourceEtagMatches: sourceEtag } : {}),
    });
  } catch (error) {
    releaseSealed(Date.now());
    if (error instanceof R2CopyPreconditionError) {
      throw new RpcError("UNAVAILABLE", "Storage changed while the upload was being finalized. Retry it.");
    }
    throw unavailable();
  }
  if (!sourceEtag) {
    const copied = await bucket.head(sealedKey);
    if (!copied || copied.size !== staged.size) {
      releaseSealed(Date.now());
      throw new RpcError("UNAVAILABLE", "Storage changed while the upload was being finalized. Retry it.");
    }
  }
  const prepared = await prepareAttachmentImage(ctx.env, {
    ownerId: ctx.ownerId,
    driveKey: sealedKey,
    contentType,
    sizeBytes: staged.size,
    assumeMissing: true,
  }).catch(() => null);
  if (!prepared) {
    releaseSealed(Date.now());
    refuse(quotaExceeded(
      "Your Drive is full, and this image couldn't be sent without saving it. Delete files or upgrade to send it.",
    ));
  }
  const outcome = atomically(
    ctx,
    (): { kind: "sealed"; record: DriveFileRecord } | { kind: "replay"; row: UploadRow } | { kind: "refused"; error: RpcError } => {
      const finishedAt = Date.now();
      const latest = currentRow();
      if (!latest || latest.path !== args.path || latest.space !== space) {
        releaseSealed(finishedAt);
        return {
          kind: "refused",
          error: new RpcError("NOT_FOUND", "That upload is no longer pending. Start the upload again.", {
            reason: "upload_not_found",
          }),
        };
      }
      if (latest.status === "unsaved") {
        releaseSealed(finishedAt);
        return { kind: "replay", row: latest };
      }
      if (latest.status !== "pending") {
        releaseSealed(finishedAt);
        return {
          kind: "refused",
          error: new RpcError("NOT_FOUND", "That upload is no longer pending. Start the upload again.", {
            reason: "upload_not_found",
          }),
        };
      }
      if (!ownsWriteDebt(ctx.db, debtId)) {
        return {
          kind: "refused",
          error: new RpcError("UNAVAILABLE", "Storage changed while the upload was being finalized. Retry it."),
        };
      }
      ctx.db.run(
        `UPDATE drive_uploads SET r2_key = ?, status = 'unsaved', claimed_bytes = ?, expires_at = ?, lease_id = NULL, lease_expires_at = NULL
         WHERE upload_id = ? AND status = 'pending'`,
        sealedKey,
        staged.size,
        finishedAt + UNSAVED_TTL_MS,
        latest.upload_id,
      );
      ctx.db.run("DELETE FROM drive_uploads WHERE upload_id = ?", debtId);
      // Retire the mutable staging key after its presigned PUT expires so cleanup removes it.
      queueCleanup(ctx, { path: latest.path, r2Key: latest.r2_key, notBefore: Math.max(latest.expires_at, finishedAt) });
      armJob(ctx, DRIVE_CLEANUP_JOB, finishedAt + UNSAVED_TTL_MS);
      return {
        kind: "sealed",
        record: unsavedRecord({ ...latest, r2_key: sealedKey, claimed_bytes: staged.size }, contentType),
      };
    },
  );
  if (outcome.kind === "refused") throw outcome.error;
  if (outcome.kind === "replay") {
    const replayRow = outcome.row;
    const cached = isSealedUnsavedKey(replayRow.r2_key) ? unsavedMetaCache.get(replayRow.r2_key) : undefined;
    if (cached) return unsavedRecord({ ...replayRow, claimed_bytes: cached.sizeBytes }, cached.contentType);
    const existing = await bucket.head(replayRow.r2_key);
    const existingType = normalizeContentType(existing?.httpMetadata?.contentType ?? contentType);
    if (existing && isSealedUnsavedKey(replayRow.r2_key)) {
      rememberUnsavedMeta(replayRow.r2_key, { sizeBytes: existing.size, contentType: existingType });
    }
    return unsavedRecord({ ...replayRow, claimed_bytes: existing?.size ?? replayRow.claimed_bytes }, existingType);
  }
  rememberUnsavedMeta(sealedKey, { sizeBytes: staged.size, contentType });
  return outcome.record;
};

const unsavedUploadIdFromPath = (path: string): string | null => {
  const prefix = `${UNSAVED_ATTACHMENT_ROOT}/`;
  if (!path.startsWith(prefix)) return null;
  const slash = path.indexOf("/", prefix.length);
  return slash > prefix.length ? path.slice(prefix.length, slash) : null;
};

/** An image sent without saving, found by its path while its row lives (O(1) PK seek on upload_id). */
const getUnsaved = (ctx: OwnerContext, path: string): UploadRow | null => {
  const uploadId = unsavedUploadIdFromPath(path);
  if (!uploadId) return null;
  return ctx.db.one<UploadRow>(
    "SELECT * FROM drive_uploads WHERE upload_id = ? AND space = ? AND path = ? AND status = 'unsaved'",
    uploadId,
    spaceOf(ctx),
    path,
  );
};

/** A Drive file, or an image sent without saving, resolved for reading. */
const readableFile = async (
  ctx: OwnerContext,
  path: string,
): Promise<{ name: string; sizeBytes: number; contentType: string; r2Key: string } | null> => {
  if (!isUnsavedAttachmentPath(path)) {
    const row = getFile(ctx.db, spaceOf(ctx), path);
    return row ? { name: row.name, sizeBytes: row.size_bytes, contentType: row.content_type, r2Key: row.r2_key } : null;
  }
  const row = getUnsaved(ctx, path);
  if (!row) return null;
  const sealed = isSealedUnsavedKey(row.r2_key);
  const cached = sealed ? unsavedMetaCache.get(row.r2_key) : undefined;
  if (cached) {
    return {
      name: fileNameFromPath(path),
      sizeBytes: cached.sizeBytes,
      contentType: cached.contentType,
      r2Key: row.r2_key,
    };
  }
  const head = await bucketOf(ctx).head(row.r2_key);
  if (!head) return null;
  const meta = {
    sizeBytes: head.size,
    contentType: normalizeContentType(head.httpMetadata?.contentType),
  };
  if (sealed) rememberUnsavedMeta(row.r2_key, meta);
  return {
    name: fileNameFromPath(path),
    sizeBytes: meta.sizeBytes,
    contentType: meta.contentType,
    r2Key: row.r2_key,
  };
};

const finalizeUpload = async (
  ctx: OwnerContext,
  args: { path: string; uploadId: string; contentType?: string; source?: string; ifAbsent?: boolean },
): Promise<DriveFinalizeResult> => {
  const path = normalizeDrivePath(args.path);
  const uploadId = args.uploadId.trim();
  if (!uploadId) throw invalid("An upload id is required.");
  if (isUnsavedAttachmentPath(path)) return await finalizeUnsavedUpload(ctx, { path, uploadId, contentType: args.contentType });
  const pendingRow = (): UploadRow | null =>
    ctx.db.one<UploadRow>("SELECT * FROM drive_uploads WHERE upload_id = ?", uploadId);
  const space = spaceOf(ctx);
  /** Create-only by the finalize's word or by what prepare recorded (drive.8). */
  const createOnly = (row: UploadRow | null): boolean => args.ifAbsent === true || row?.create_only === 1;
  const replayOrMissing = (): DriveFinalizeResult => {
    const installed = getFile(ctx.db, space, path);
    if (installed?.upload_id === uploadId) return fileRecord(installed);
    const row = pendingRow();
    if (installed && createOnly(row?.path === path && row.space === space ? row : null)) {
      return { ...fileRecord(installed), keptExisting: true };
    }
    throw new RpcError("NOT_FOUND", "That upload is no longer pending. Start the upload again.", {
      reason: "upload_not_found",
    });
  };
  /** A create-only finalize whose path is taken keeps that file and lets this upload go. */
  const keepExisting = (current: UploadRow, now: number): DriveFinalizeResult | null => {
    if (!createOnly(current)) return null;
    const existing = getFile(ctx.db, space, path);
    if (!existing || existing.upload_id === uploadId) return null;
    retirePendingUpload(ctx, current, now);
    return { ...fileRecord(existing), keptExisting: true };
  };
  const pending = pendingRow();
  if (!pending || pending.status !== "pending") return replayOrMissing();
  if (pending.path !== path || pending.space !== space) {
    throw invalid("Upload id does not belong to that drive path.");
  }
  const keptBeforeCopy = keepExisting(pending, Date.now());
  if (keptBeforeCopy) return keptBeforeCopy;

  const bucket = bucketOf(ctx);
  const signer = signerOf(ctx);
  const staged = await bucket.head(pending.r2_key);
  if (!staged) {
    throw new RpcError("NOT_FOUND", "That upload did not reach storage. Try uploading again.", {
      reason: "upload_not_found",
    });
  }
  const stagedBytes = staged.size;
  const refuse = (error: RpcError): never => {
    const current = pendingRow();
    if (current?.status === "pending") retirePendingUpload(ctx, current, Date.now());
    throw error;
  };
  if (stagedBytes > pending.claimed_bytes) {
    refuse(
      new RpcError(
        "CONFLICT",
        `That upload is ${formatMb(stagedBytes)}, larger than the ${formatMb(pending.claimed_bytes)} it was prepared for. Start the upload again.`,
        { reason: "upload_size_mismatch" },
      ),
    );
  }
  const preflight = partitionWrite(ctx, [{ path, sizeBytes: stagedBytes }]);
  if (preflight.accepted.length === 0) {
    refuse(quotaExceeded(preflight.skipped[0]?.reason ?? "Drive quota exceeded."));
  }

  const finalKey = `${await driveOwnerPrefix(ctx.ownerId)}files/${uploadId}/${crypto.randomUUID()}/${path}`;
  const debtId = queueCleanup(ctx, { path, r2Key: finalKey, notBefore: ctx.now + WRITE_DEBT_GRACE_MS });
  const sourceEtag = staged.httpEtag;
  try {
    await copyR2Object(signer, {
      from: pending.r2_key,
      to: finalKey,
      ...(sourceEtag ? { ifSourceEtagMatches: sourceEtag } : {}),
    });
  } catch (error) {
    if (error instanceof R2CopyPreconditionError) {
      throw new RpcError("UNAVAILABLE", "Storage changed while the upload was being finalized. Retry it.");
    }
    throw unavailable();
  }
  let copiedContentType = staged.httpMetadata?.contentType;
  if (!sourceEtag) {
    const copied = await bucket.head(finalKey);
    if (!copied || copied.size !== stagedBytes) {
      throw new RpcError("UNAVAILABLE", "Storage changed while the upload was being finalized. Retry it.");
    }
    copiedContentType = copied.httpMetadata?.contentType;
  }

  // From here to the answer no await: the decision (pending, create-only, quota) and every write
  // (the file, the copy's cleanup debt, the upload's retirement) commit together or not at all.
  const contentType = normalizeContentType(args.contentType ?? copiedContentType);
  const source = args.source === "agent" ? "agent" : "upload";
  const name = fileNameFromPath(path);
  const outcome = atomically(ctx, (): { result: DriveFinalizeResult; installed: boolean } | { refused: RpcError } => {
    const finishedAt = Date.now();
    const releaseCopy = () => {
      ctx.db.run("UPDATE drive_uploads SET expires_at = ? WHERE upload_id = ?", finishedAt, debtId);
      armJob(ctx, DRIVE_CLEANUP_JOB, finishedAt);
    };
    const current = pendingRow();
    if (!current || current.status !== "pending") {
      releaseCopy();
      return { result: replayOrMissing(), installed: false };
    }
    if (!ownsWriteDebt(ctx.db, debtId)) {
      // Cleanup outran the copy; the caller retries with a fresh copy.
      return { refused: new RpcError("UNAVAILABLE", "Storage changed while the upload was being finalized. Retry it.") };
    }
    const existing = getFile(ctx.db, space, path);
    if (createOnly(current) && existing && existing.upload_id !== uploadId) {
      retirePendingUpload(ctx, current, finishedAt);
      releaseCopy();
      return { result: { ...fileRecord(existing), keptExisting: true }, installed: false };
    }
    const now = nextVersionStamp(ctx.db, space, path, finishedAt, existing?.updated_at ?? null);
    const fileCache = new Map<string, FileRow | null>([[path, existing]]);
    const verdict = partitionWrite({ db: ctx.db, env: ctx.env, now, crew: ctx.crew }, [{ path, sizeBytes: stagedBytes }], fileCache);
    if (verdict.accepted.length === 0) {
      releaseCopy();
      retirePendingUpload(ctx, current, finishedAt);
      return { refused: quotaExceeded(verdict.skipped[0]?.reason ?? "Drive quota exceeded.") };
    }
    if (existing) {
      ctx.db.run(
        `UPDATE drive_files SET r2_key = ?, name = ?, size_bytes = ?, content_type = ?, source = ?,
           origin = ?, upload_id = ?, write_key = NULL, updated_at = ?
         WHERE space = ? AND path = ?`,
        finalKey,
        name,
        stagedBytes,
        contentType,
        source,
        source === "upload" ? "upload" : existing.origin,
        uploadId,
        now,
        space,
        path,
      );
      if (existing.r2_key !== finalKey) {
        queueCleanup(ctx, { path, r2Key: existing.r2_key, notBefore: now + REPLACEMENT_GRACE_MS });
      }
    } else {
      ctx.db.run(
        `INSERT INTO drive_files (space, path, r2_key, name, size_bytes, content_type, source, origin,
           write_key, upload_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        space,
        path,
        finalKey,
        name,
        stagedBytes,
        contentType,
        source,
        source,
        uploadId,
        now,
        now,
      );
    }
    ctx.db.run("DELETE FROM drive_uploads WHERE upload_id = ?", debtId);
    retirePendingUpload(ctx, current, now);
    if (isDriveTransferPath(path)) armTransferExpiry(ctx, now);
    return { result: { path, name, sizeBytes: stagedBytes, contentType, updatedAt: now }, installed: true };
  });
  if ("refused" in outcome) throw outcome.refused;
  if (outcome.installed && contentType.toLowerCase().startsWith("image/") && CHAT_UPLOAD_SOURCES.has(args.source ?? "")) {
    void prepareChatImage(ctx, { r2Key: finalKey, contentType, sizeBytes: stagedBytes, assumeMissing: true });
  }
  return outcome.result;
};

const fileVersion = (r2Key: string): string =>
  createHash("sha256").update(r2Key).digest("base64url").slice(0, 22);

// Durable Object SQLite caps bound parameters at 100 (`space` + 90 paths = 91).
const DRIVE_VERSIONS_SQL_CHUNK = 90;

const fileVersions = (
  db: OwnerDbReader,
  space: string,
  paths: string[],
): DriveFileVersions => {
  const versions: DriveFileVersions = {};
  const lookup = new Map<string, string>();
  for (const requested of paths) {
    versions[requested] = null;
    try {
      lookup.set(requested, normalizeDrivePath(requested));
    } catch {
      continue;
    }
  }
  const normalized = [...new Set(lookup.values())];
  if (normalized.length === 0) return versions;
  const byPath = new Map<string, string>();
  for (let index = 0; index < normalized.length; index += DRIVE_VERSIONS_SQL_CHUNK) {
    const chunk = normalized.slice(index, index + DRIVE_VERSIONS_SQL_CHUNK);
    // sql-binds: at most DRIVE_VERSIONS_SQL_CHUNK (90) paths per batch, plus 1
    const rows = db.all<{ path: string; r2_key: string }>(
      `SELECT path, r2_key FROM drive_files WHERE space = ? AND path IN (${chunk.map(() => "?").join(", ")})`,
      space,
      ...chunk,
    );
    for (const row of rows) byPath.set(row.path, fileVersion(row.r2_key));
  }
  for (const [requested, path] of lookup) versions[requested] = byPath.get(path) ?? null;
  return versions;
};

const fileUrl = async (ctx: OwnerContext, args: { path: string }): Promise<DriveFileUrl> => {
  const path = normalizeDrivePath(args.path);
  if (isDriveTransferPath(path)) {
    const row = getFile(ctx.db, spaceOf(ctx), path);
    if (row && isExpiredTransfer(row, Date.now())) throw new RpcError("NOT_FOUND", "That transfer expired and was deleted.");
  }
  const file = await readableFile(ctx, path);
  if (!file) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
  const signedAt = Math.floor(Date.now() / URL_SIGN_WINDOW_MS) * URL_SIGN_WINDOW_MS;
  return {
    path,
    name: file.name,
    sizeBytes: file.sizeBytes,
    contentType: file.contentType,
    url: await signGet(signerOf(ctx), file.r2Key, DOWNLOAD_URL_EXPIRES_SECONDS, file.name, signedAt),
    expiresAt: signedAt + DOWNLOAD_URL_EXPIRES_SECONDS * 1_000,
    version: fileVersion(file.r2Key),
  };
};

const pagePreviewsRendering = new Map<string, Promise<void>>();

const renderPagePreviewOnce = (
  ctx: OwnerContext,
  row: FileRow,
  key: string,
  shape: PagePreviewShape,
): Promise<void> => {
  const pending = pagePreviewsRendering.get(key);
  if (pending) return pending;
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "drive.pagePreview",
    { count: 60, windowMs: 10 * 60_000 },
    "Too many page previews at once. Try again in a few minutes.",
  );
  const work = (async () => {
    const rendered = await renderDrivePagePreview(ctx.env, ctx.ownerId, row.r2_key, shape);
    if (!rendered.ok) {
      throw rendered.reason === "budget"
        ? new RpcError("FORBIDDEN", rendered.message, { reason: "budget" })
        : new RpcError("UNAVAILABLE", rendered.message, { retryAfterMs: 60_000 });
    }
    await bucketOf(ctx).put(key, rendered.bytes, {
      httpMetadata: { contentType: rendered.contentType, cacheControl: "private, max-age=31536000, immutable" },
    });
    rememberPagePreview(key);
  })().finally(() => pagePreviewsRendering.delete(key));
  pagePreviewsRendering.set(key, work);
  return work;
};

const pagePreview = async (
  ctx: OwnerContext,
  args: { path: string; shape?: PagePreviewShape },
): Promise<DrivePagePreview> => {
  const shape = args.shape ?? "card";
  const path = normalizeDrivePath(args.path);
  if (!isHtmlPagePath(path)) throw invalid("Only web pages have a page preview.");
  const row = getFile(ctx.db, spaceOf(ctx), path);
  if (!row) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
  if (row.size_bytes > PAGE_PREVIEW_SOURCE_MAX_BYTES) {
    throw invalid("This page is too large to preview.");
  }
  const key = await pagePreviewKey(ctx.ownerId, row.r2_key, shape);
  if (!knownPagePreviews.has(key)) {
    if (await bucketOf(ctx).head(key)) {
      rememberPagePreview(key);
    } else {
      await renderPagePreviewOnce(ctx, row, key, shape);
    }
  }
  const signedAt = Math.floor(Date.now() / URL_SIGN_WINDOW_MS) * URL_SIGN_WINDOW_MS;
  return {
    path,
    version: fileVersion(row.r2_key),
    url: await signGet(signerOf(ctx), key, DOWNLOAD_URL_EXPIRES_SECONDS, `${row.name}.jpg`, signedAt),
    expiresAt: signedAt + DOWNLOAD_URL_EXPIRES_SECONDS * 1_000,
  };
};

/**
 * A page of the Drive's files: under `prefix` in path order, past `after` when given (the last path
 * of the page before, or a folder path ending in `/` to skip what is under it); without a prefix, the
 * newest first.
 */
const listFiles = (
  db: OwnerDbReader,
  space: string,
  args: { prefix?: string; limit?: number; after?: string },
): DriveFile[] => listPage(db, space, args, 0).files;

const listPage = (
  db: OwnerDbReader,
  space: string,
  args: { prefix?: string; limit?: number; after?: string; order?: "path" },
  extra: 0 | 1,
): { files: DriveFile[]; more: boolean } => {
  const prefix = normalizeDrivePrefix(args.prefix);
  // A folder, a page past an earlier one, or the whole drive asked for in path order reads a path
  // range, so it pages; the whole drive otherwise lists newest first.
  const byPath = Boolean(prefix) || args.after !== undefined || args.order === "path";
  const pageLimit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(args.limit ?? DEFAULT_LIST_LIMIT)));
  const limit = pageLimit + extra;
  const range = driveListRangeSql(driveListRange(prefix, args.after?.slice(0, MAX_PATH_LENGTH * 4)));
  // Stella's own files (dot folders: shared-login sync, evidence thumbnails) are filtered here,
  // before the limit, so they never show as the user's files nor push the user's out of the page.
  const hidden = listingHidesInternalFiles(prefix) ? ` AND ${NOT_HIDDEN_DRIVE_PATH_SQL} AND ${NOT_UNLISTED_SQL}` : "";
  const rows = byPath
    ? db.all<Pick<FileRow, "path" | "name" | "size_bytes" | "content_type" | "source" | "created_at" | "updated_at">>(
        `SELECT path, name, size_bytes, content_type, source, created_at, updated_at FROM drive_files WHERE space = ? AND ${range.sql}${hidden} ORDER BY path LIMIT ?`,
        space,
        ...range.values,
        limit,
      )
    : db.all<Pick<FileRow, "path" | "name" | "size_bytes" | "content_type" | "source" | "created_at" | "updated_at">>(
        `SELECT path, name, size_bytes, content_type, source, created_at, updated_at FROM drive_files WHERE space = ?${hidden} ORDER BY updated_at DESC, path LIMIT ?`,
        space,
        limit,
      );
  return {
    files: rows.slice(0, pageLimit).map((row) => ({
      path: row.path,
      name: row.name,
      sizeBytes: row.size_bytes,
      contentType: row.content_type,
      source: row.source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    more: rows.length > pageLimit,
  };
};

const sourcePathOf = (raw: string): string => {
  const value = raw.trim();
  if (
    !value ||
    value.length > MAX_DEVICE_FILE_SOURCE_CHARS ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    !(value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value))
  ) {
    throw invalid("A device file needs the absolute path it has on that computer.");
  }
  return value;
};

const recordDeviceFiles = (
  ctx: OwnerContext,
  args: {
    deviceId: string;
    deviceName?: string;
    files: Array<{ sourcePath: string; drivePath?: string; sizeBytes: number; contentType?: string }>;
  },
): { recorded: number } => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "drive.recordDeviceFiles",
    { count: 120, windowMs: 60_000 },
    "Too many device file records. Wait a moment and try again.",
  );
  const deviceId = args.deviceId.trim();
  if (!deviceId) throw invalid("A device id is required.");
  const deviceName =
    args.deviceName?.trim().slice(0, 200) ||
    ctx.db.one<{ name: string | null }>("SELECT name FROM devices WHERE device_id = ?", deviceId)?.name ||
    "";
  let recorded = 0;
  for (const file of args.files) {
    const sourcePath = sourcePathOf(file.sourcePath);
    const drivePath = file.drivePath ? normalizeDrivePath(file.drivePath) : null;
    if (drivePath && !getFile(ctx.db, PERSONAL_DRIVE_SPACE, drivePath)) {
      throw invalid("A device file's drive copy must already be in the drive.");
    }
    const name = sourcePath.slice(Math.max(sourcePath.lastIndexOf("/"), sourcePath.lastIndexOf("\\")) + 1);
    // A copy an older computer saved under Devices/ (or the one this record replaces) leaves listings when it isn't for a person.
    const previous = ctx.db.one<{ drive_path: string | null }>(
      "SELECT drive_path FROM drive_device_files WHERE device_id = ? AND source_path = ?",
      deviceId,
      sourcePath,
    )?.drive_path ?? null;
    unlistDeviceCopy(ctx, previous, deviceId, sourcePath);
    unlistDeviceCopy(ctx, drivePath, deviceId, sourcePath);
    ctx.db.run(
      `INSERT INTO drive_device_files
         (device_id, source_path, device_name, drive_path, name, size_bytes, content_type, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id, source_path) DO UPDATE SET
         device_name = excluded.device_name,
         drive_path = excluded.drive_path,
         name = excluded.name,
         size_bytes = excluded.size_bytes,
         content_type = excluded.content_type,
         updated_at = excluded.updated_at`,
      deviceId,
      sourcePath,
      deviceName,
      drivePath,
      name || sourcePath,
      normalizeSize(file.sizeBytes),
      normalizeContentType(file.contentType),
      ctx.now,
    );
    recorded += 1;
  }
  const totalRows = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM drive_device_files")?.n ?? 0;
  if (totalRows > MAX_DEVICE_FILE_ROWS) {
    ctx.db.run(
      `DELETE FROM drive_device_files WHERE rowid IN (
         SELECT rowid FROM drive_device_files ORDER BY updated_at DESC LIMIT -1 OFFSET ?
       )`,
      MAX_DEVICE_FILE_ROWS,
    );
  }
  return { recorded };
};

const locateDeviceFiles = (
  db: OwnerDbReader,
  args: { paths: string[] },
): { files: DeviceFileLocation[] } => {
  const files: DeviceFileLocation[] = [];
  const seen = new Set<string>();
  for (const raw of args.paths) {
    const sourcePath = raw.trim();
    if (!sourcePath || seen.has(sourcePath)) continue;
    seen.add(sourcePath);
    const rows = db.all<
      DeviceFileRow & {
        current_name: string | null;
        df_path: string | null;
        df_size_bytes: number | null;
        df_content_type: string | null;
      }
    >(
      `SELECT f.*, d.name AS current_name, df.path AS df_path, df.size_bytes AS df_size_bytes, df.content_type AS df_content_type
         FROM drive_device_files f
         LEFT JOIN devices d ON d.device_id = f.device_id
         LEFT JOIN drive_files df ON df.space = ? AND df.path = f.drive_path
        WHERE f.source_path = ?
        ORDER BY f.updated_at DESC LIMIT ?`,
      PERSONAL_DRIVE_SPACE,
      sourcePath,
      MAX_DEVICES_PER_SOURCE_PATH,
    );
    for (const row of rows) {
      const hasCopy = row.df_path !== null;
      files.push({
        sourcePath: row.source_path,
        deviceId: row.device_id,
        deviceName: row.current_name?.trim() || row.device_name || "another computer",
        drivePath: hasCopy ? row.df_path : null,
        name: row.name,
        sizeBytes: hasCopy && row.df_size_bytes !== null ? row.df_size_bytes : row.size_bytes,
        contentType: hasCopy && row.df_content_type !== null ? row.df_content_type : row.content_type,
        updatedAt: row.updated_at,
      });
    }
  }
  return { files };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw invalid("Expected an object.");
  return value;
};

const stringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

const optionalString = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length <= max ? value : undefined;

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

type NormalizedReport = {
  /** Where the turn asked to save it; a write may land at its agent-copy path instead. */
  reportedPath: string;
  path: string;
  reportedName: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  bytes: Uint8Array | null;
  uploadId: string | null;
  knownUpdatedAt: number | null;
  /**
   * The bytes' identity: their digest inline; staged, the digest the writer
   * declared (so a retry that re-stages the same bytes replays its receipt),
   * else the upload id.
   */
  payload: string;
};

type DriveSkip = { path: string; reason: string };
type DriveRename = { from: string; to: string; reason: string };

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const decodeBase64 = (value: string): Uint8Array => {
  const cleaned = /[\t\n\f\r ]/.test(value) ? value.replace(/[\t\n\f\r ]+/g, "") : value;
  if (cleaned.length % 4 === 1 || !BASE64_PATTERN.test(cleaned)) {
    throw new Error("Invalid base64");
  }
  const padMod = cleaned.length % 4;
  if (padMod !== 0 && cleaned.includes("=")) {
    throw new Error("Invalid base64 padding");
  }
  const buf = Buffer.from(cleaned, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
};

const normalizeReport = async (files: unknown): Promise<NormalizedReport[]> => {
  if (!Array.isArray(files) || files.length === 0) throw invalid("files must be a non-empty array.");
  if (files.length > DRIVE_MAX_FILES_PER_REPORT) {
    throw invalid(`A produced-files report may carry at most ${DRIVE_MAX_FILES_PER_REPORT} files.`);
  }
  let inlineTotal = 0;
  const seen = new Set<string>();
  const normalized = files.map((entry) => {
    const file = record(entry);
    if (typeof file.path !== "string") throw invalid("Every reported file needs a path.");
    const path = normalizeDrivePath(file.path);
    if (seen.has(path)) {
      throw invalid(`${path} appears more than once in the same write. Send one version per path.`);
    }
    seen.add(path);
    const uploadId = optionalString(file.uploadId, 200)?.trim() || null;
    let bytes: Uint8Array | null = null;
    if (typeof file.contentBase64 === "string") {
      if (uploadId) throw invalid(`${path} carried both inline bytes and a staged upload.`);
      try {
        bytes = decodeBase64(file.contentBase64);
      } catch {
        throw invalid(`${path} carried malformed base64 content.`);
      }
      if (bytes.byteLength > DRIVE_INLINE_FILE_LIMIT_BYTES) {
        throw invalid(
          `${path} exceeds the ${formatMb(DRIVE_INLINE_FILE_LIMIT_BYTES)} inline limit. Stage it with drive.turnStage instead.`,
        );
      }
      inlineTotal += bytes.byteLength;
      if (inlineTotal > DRIVE_INLINE_REQUEST_LIMIT_BYTES) {
        throw invalid(
          `A produced-files report may carry at most ${formatMb(DRIVE_INLINE_REQUEST_LIMIT_BYTES)} of inline content.`,
        );
      }
    } else if (!uploadId) {
      throw invalid(`${path} carried neither its bytes nor a staged upload.`);
    }
    const name = normalizeFileName(optionalString(file.name, 10_000), path);
    const declaredSha256 = typeof file.sha256 === "string" ? file.sha256.trim().toLowerCase() : "";
    if (declaredSha256 && !/^[0-9a-f]{64}$/.test(declaredSha256)) {
      throw invalid(`${path} carried a malformed sha256.`);
    }
    const sizeBytes = bytes ? bytes.byteLength : normalizeSize(file.sizeBytes ?? 0);
    return {
      reportedPath: path,
      path,
      reportedName: name,
      name,
      contentType: normalizeContentType(optionalString(file.contentType, 10_000)),
      sizeBytes,
      bytes,
      uploadId,
      knownUpdatedAt: finiteNumber(file.knownUpdatedAt) ?? null,
      // A wrong declared digest only hurts its own writer (its retries).
      payload: uploadId ? (declaredSha256 ? `sha256:${declaredSha256}:${sizeBytes}` : `upload:${uploadId}`) : "",
    };
  });
  await Promise.all(
    normalized.map(async (file) => {
      if (file.bytes) file.payload = `sha256:${await sha256BytesHex(file.bytes)}:${file.sizeBytes}`;
    }),
  );
  return normalized;
};

const driveWriteKey = (turnId: string, batchKey: unknown): string | undefined => {
  const value = typeof batchKey === "string" ? batchKey.trim() : "";
  return value ? `${turnId}:${value.slice(0, 64)}` : undefined;
};

const renamedReason = (from: string, to: string): string =>
  `${from} is a file you uploaded that this turn did not read, so this version was saved as ${to}.`;

type WriteDestination =
  | { path: string; renamed?: DriveRename }
  | { skipped: DriveSkip };

/**
 * Where a turn's file may be saved given the Drive as it stands now: its own
 * path, unless that holds an upload the turn didn't read, then its agent-copy
 * path, unless that is an unread upload too or another file of this write.
 */
const writeDestination = (
  db: OwnerDbReader,
  space: string,
  file: Pick<NormalizedReport, "reportedPath" | "knownUpdatedAt">,
  writeKey: string | undefined,
  claimed: ReadonlySet<string>,
): WriteDestination => {
  const protectedByUpload = (path: string, knownUpdatedAt: number | null) => {
    const row = getFile(db, space, path);
    return (
      row !== null &&
      row.origin === "upload" &&
      row.updated_at !== knownUpdatedAt &&
      !(writeKey !== undefined && row.write_key === writeKey)
    );
  };
  const from = file.reportedPath;
  if (!protectedByUpload(from, file.knownUpdatedAt)) return { path: from };
  const to = driveRevisionPath(from);
  if (protectedByUpload(to, null)) {
    return {
      skipped: {
        path: from,
        reason: `${from} and ${to} are both files you uploaded that this turn did not read, so it was not saved over either.`,
      },
    };
  }
  if (claimed.has(to)) {
    return {
      skipped: {
        path: from,
        reason: `${from} is a file you uploaded that this turn did not read, and ${to} is another file this turn saved, so it was not saved over either.`,
      },
    };
  }
  return { path: to, renamed: { from, to, reason: renamedReason(from, to) } };
};

const atDestination = (file: NormalizedReport, path: string): NormalizedReport =>
  path === file.reportedPath
    ? { ...file, path, name: file.reportedName }
    : { ...file, path, name: fileNameFromPath(path) };

type WriteReceipt = {
  payload: string;
  path: string;
  name: string;
  size_bytes: number;
  content_type: string;
  updated_at: number;
};

type ReceiptVerdict =
  | { kind: "none" }
  | { kind: "replay"; file: DriveFileRecord & { stored: boolean }; renamed?: DriveRename }
  | { kind: "conflict"; skipped: DriveSkip };

/**
 * A batch with no receipt that an old worker (before receipts) committed: its rows carry its write
 * key, and the keys old workers left were kept at cutover (drive.8). The file still holding the key
 * at the reported path or its agent-copy path is that commit, replayed as it stands. A key from
 * before cutover with no such row is a batch whose file was deleted or replaced since: writing it
 * again would bring back or clobber what came after, so it isn't saved. A key whose file was deleted
 * before cutover left nothing to keep, so a batch keyed outside the receipt namespace
 * (`driveBatchKey`) that neither set knows is refused too: only writers from before receipts send
 * one. Every receipt-namespace key with no receipt is a new batch.
 */
const legacyVerdict = (
  db: OwnerDbReader,
  space: string,
  writeKey: string,
  file: Pick<NormalizedReport, "reportedPath">,
): ReceiptVerdict => {
  const legacy = db.one<{ found: number }>(
    "SELECT 1 AS found FROM drive_legacy_write_keys WHERE space = ? AND write_key = ?",
    space,
    writeKey,
  );
  if (!legacy) return { kind: "none" };
  for (const path of [file.reportedPath, driveRevisionPath(file.reportedPath)]) {
    const row = getFile(db, space, path);
    if (row?.write_key !== writeKey) continue;
    return {
      kind: "replay",
      file: { ...fileRecord(row), stored: true },
      ...(path !== file.reportedPath
        ? { renamed: { from: file.reportedPath, to: path, reason: renamedReason(file.reportedPath, path) } }
        : {}),
    };
  }
  return {
    kind: "conflict",
    skipped: {
      path: file.reportedPath,
      reason: `${file.reportedPath} was saved by this same write before an update and has changed or been deleted since, so it was not saved again.`,
    },
  };
};

/** What an earlier delivery of this same batch already committed for the file, if anything. */
const receiptVerdict = (
  db: OwnerDbReader,
  space: string,
  writeKey: string | undefined,
  file: Pick<NormalizedReport, "reportedPath" | "payload">,
): ReceiptVerdict => {
  if (writeKey === undefined) return { kind: "none" };
  const receipt = db.one<WriteReceipt>(
    `SELECT payload, path, name, size_bytes, content_type, updated_at FROM drive_write_receipts
     WHERE space = ? AND write_key = ? AND reported_path = ?`,
    space,
    writeKey,
    file.reportedPath,
  );
  if (!receipt) return legacyVerdict(db, space, writeKey, file);
  if (receipt.payload !== file.payload) {
    return {
      kind: "conflict",
      skipped: {
        path: file.reportedPath,
        reason: `${file.reportedPath} was already saved with different contents by this same write, so this version was not saved.`,
      },
    };
  }
  return {
    kind: "replay",
    file: {
      path: receipt.path,
      name: receipt.name,
      sizeBytes: receipt.size_bytes,
      contentType: receipt.content_type,
      updatedAt: receipt.updated_at,
      stored: true,
    },
    ...(receipt.path !== file.reportedPath
      ? { renamed: { from: file.reportedPath, to: receipt.path, reason: renamedReason(file.reportedPath, receipt.path) } }
      : {}),
  };
};

export type DriveTurnFilesResult = {
  inlineLimitBytes: number;
  files: Array<DriveFileRecord & { stored: boolean }>;
  skipped: DriveSkip[];
  renamed: DriveRename[];
  replaced: DriveSkip[];
};

const TURN_R2_CONCURRENCY = 6;

const resolveStagedWrites = async (
  ctx: OwnerContext,
  files: NormalizedReport[],
  writeKey: string | undefined,
): Promise<{
  files: NormalizedReport[];
  staged: Map<string, { row: UploadRow; httpEtag: string | undefined }>;
  replayed: Array<DriveFileRecord & { stored: boolean }>;
  renamed: DriveRename[];
  skipped: DriveSkip[];
}> => {
  const staged = new Map<string, { row: UploadRow; httpEtag: string | undefined }>();
  const replayed: Array<DriveFileRecord & { stored: boolean }> = [];
  const renamed: DriveRename[] = [];
  const skipped: DriveSkip[] = [];
  const resolved: NormalizedReport[] = [];
  const space = spaceOf(ctx);
  const toHead: Array<{ file: NormalizedReport; pending: UploadRow }> = [];
  for (const file of files) {
    if (!file.uploadId) {
      resolved.push(file);
      continue;
    }
    const installed = ctx.db.one<FileRow>(
      "SELECT * FROM drive_files WHERE space = ? AND upload_id = ? LIMIT 1",
      space,
      file.uploadId,
    );
    if (installed && writeKey !== undefined && installed.write_key === writeKey) {
      replayed.push({ ...fileRecord(installed), stored: true });
      if (installed.path !== file.path) {
        renamed.push({ from: file.path, to: installed.path, reason: renamedReason(file.path, installed.path) });
      }
      continue;
    }
    const pending = ctx.db.one<UploadRow>("SELECT * FROM drive_uploads WHERE upload_id = ?", file.uploadId);
    if (
      !pending ||
      pending.status !== "pending" ||
      pending.space !== space ||
      pending.path !== file.path ||
      file.sizeBytes > pending.claimed_bytes
    ) {
      skipped.push({
        path: file.path,
        reason: `${file.path} could not be saved to your drive because its upload was no longer waiting to be saved.`,
      });
      continue;
    }
    toHead.push({ file, pending });
  }
  if (toHead.length > 0) {
    const bucket = bucketOf(ctx);
    const heads = await mapWithConcurrency(toHead, TURN_R2_CONCURRENCY, async ({ pending }) =>
      await bucket.head(pending.r2_key),
    );
    for (let index = 0; index < toHead.length; index += 1) {
      const { file, pending } = toHead[index]!;
      const head = heads[index];
      if (!head || head.size !== file.sizeBytes) {
        retirePendingUpload(ctx, pending, Date.now());
        skipped.push({
          path: file.path,
          reason: `${file.path} did not reach your drive in full, so it was not saved.`,
        });
        continue;
      }
      staged.set(file.uploadId!, { row: pending, httpEtag: head.httpEtag });
      resolved.push(file);
    }
  }
  return { files: resolved, staged, replayed, renamed, skipped };
};

type StoredEntry = NormalizedReport & { r2Key: string; debtId: string };

/**
 * The commit of a turn's stored bytes, as one SQLite transaction with no await
 * in it: from the rows as they are after the last storage write, it settles
 * replays from this batch's receipts, decides each file's destination again,
 * checks the quota for those destinations, then publishes them with their
 * receipts and settles the copies' cleanup debt. A failure part-way (a SQL
 * error the caller catches) leaves none of it, so no file is ever published
 * without its receipt or with its bytes still queued for deletion.
 *
 * Receipts outlive every retry of a batch: a batch is sent while its turn runs
 * (TURN_TIMEOUT_MS, with one immediate resend), far inside WRITE_RECEIPT_TTL_MS.
 */
const commitTurnWrites = (
  ctx: OwnerContext,
  entries: StoredEntry[],
  options: { writeKey: string | undefined; source: string; hydratesDrive: boolean; batchPaths: ReadonlySet<string> },
): ReturnType<typeof commitTurnWritesIn> => atomically(ctx, () => commitTurnWritesIn(ctx, entries, options));

const commitTurnWritesIn = (
  ctx: OwnerContext,
  entries: StoredEntry[],
  options: { writeKey: string | undefined; source: string; hydratesDrive: boolean; batchPaths: ReadonlySet<string> },
): {
  written: Array<DriveFileRecord & { stored: boolean }>;
  replayed: Array<DriveFileRecord & { stored: boolean }>;
  renamed: DriveRename[];
  skipped: DriveSkip[];
  replaced: DriveSkip[];
  linked: Set<string>;
} => {
  const space = spaceOf(ctx);
  const { writeKey, source } = options;
  // Every copy must still own its cleanup debt; otherwise cleanup may be
  // deleting its bytes. Refuse the whole batch so the caller copies afresh.
  if (entries.some((entry) => !ownsWriteDebt(ctx.db, entry.debtId))) throw unavailable();
  const finishedAt = Date.now();
  const replayed: Array<DriveFileRecord & { stored: boolean }> = [];
  const renamed: DriveRename[] = [];
  const skipped: DriveSkip[] = [];
  const claimed = new Set(options.batchPaths);
  const placed: Array<{ entry: StoredEntry; renamed?: DriveRename }> = [];
  for (const entry of entries) {
    const receipt = receiptVerdict(ctx.db, space, writeKey, entry);
    if (receipt.kind === "replay") {
      replayed.push(receipt.file);
      if (receipt.renamed) renamed.push(receipt.renamed);
      continue;
    }
    if (receipt.kind === "conflict") {
      skipped.push(receipt.skipped);
      continue;
    }
    const destination = writeDestination(ctx.db, space, entry, writeKey, claimed);
    if ("skipped" in destination) {
      skipped.push(destination.skipped);
      continue;
    }
    claimed.add(destination.path);
    placed.push({
      entry: { ...atDestination(entry, destination.path), r2Key: entry.r2Key, debtId: entry.debtId },
      ...(destination.renamed ? { renamed: destination.renamed } : {}),
    });
  }

  const fileCache = new Map<string, FileRow | null>();
  const verdict = partitionWrite(
    { db: ctx.db, env: ctx.env, now: finishedAt, crew: ctx.crew },
    placed.map(({ entry }) => ({ path: entry.path, sizeBytes: entry.sizeBytes })),
    fileCache,
  );
  skipped.push(...verdict.skipped);
  const fits = new Map(verdict.accepted.map((file) => [file.path, file.sizeBytes]));
  const written: Array<DriveFileRecord & { stored: boolean }> = [];
  const replaced: DriveSkip[] = [];
  const linked = new Set<string>();
  for (const { entry, renamed: rename } of placed) {
    if (fits.get(entry.path) !== entry.sizeBytes) continue;
    const existing = cachedGetFile(ctx.db, space, entry.path, fileCache);
    const knownUpdatedAt = entry.path === entry.reportedPath ? entry.knownUpdatedAt : null;
    if (
      options.hydratesDrive &&
      existing &&
      existing.origin !== "upload" &&
      existing.updated_at !== knownUpdatedAt &&
      !(writeKey !== undefined && existing.write_key === writeKey)
    ) {
      replaced.push({
        path: entry.path,
        reason: `${entry.path} was already in your drive from an earlier turn, and this turn saved over it without opening it first.`,
      });
    }
    const updatedAt = nextVersionStamp(ctx.db, space, entry.path, finishedAt, existing?.updated_at ?? null);
    if (existing) {
      ctx.db.run(
        `UPDATE drive_files SET r2_key = ?, name = ?, size_bytes = ?, content_type = ?, source = ?,
           origin = ?, write_key = ?, upload_id = ?, updated_at = ?
         WHERE space = ? AND path = ?`,
        entry.r2Key,
        entry.name,
        entry.sizeBytes,
        entry.contentType,
        source,
        existing.origin,
        writeKey ?? null,
        entry.uploadId,
        updatedAt,
        space,
        entry.path,
      );
      if (existing.r2_key !== entry.r2Key) {
        queueCleanup(ctx, { path: entry.path, r2Key: existing.r2_key, notBefore: finishedAt + REPLACEMENT_GRACE_MS });
      }
    } else {
      ctx.db.run(
        `INSERT INTO drive_files (space, path, r2_key, name, size_bytes, content_type, source, origin,
           write_key, upload_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        space,
        entry.path,
        entry.r2Key,
        entry.name,
        entry.sizeBytes,
        entry.contentType,
        source,
        source,
        writeKey ?? null,
        entry.uploadId,
        updatedAt,
        updatedAt,
      );
    }
    if (writeKey !== undefined) {
      ctx.db.run(
        `INSERT INTO drive_write_receipts (space, write_key, reported_path, payload, path, name, size_bytes,
           content_type, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        space,
        writeKey,
        entry.reportedPath,
        entry.payload,
        entry.path,
        entry.name,
        entry.sizeBytes,
        entry.contentType,
        updatedAt,
        finishedAt,
      );
      armJob(ctx, DRIVE_PRUNE_JOB, finishedAt + WRITE_RECEIPT_TTL_MS);
    }
    if (isDriveTransferPath(entry.path)) armTransferExpiry(ctx, updatedAt);
    if (rename) renamed.push(rename);
    linked.add(entry.r2Key);
    written.push({
      path: entry.path,
      name: entry.name,
      sizeBytes: entry.sizeBytes,
      contentType: entry.contentType,
      updatedAt,
      stored: true,
    });
  }
  for (const entry of entries) {
    if (linked.has(entry.r2Key)) {
      ctx.db.run("DELETE FROM drive_uploads WHERE upload_id = ?", entry.debtId);
    } else {
      ctx.db.run("UPDATE drive_uploads SET expires_at = ? WHERE upload_id = ?", finishedAt, entry.debtId);
      armJob(ctx, DRIVE_CLEANUP_JOB, finishedAt);
    }
  }
  return { written, replayed, renamed, skipped, replaced, linked };
};

const turnFiles = async (ctx: OwnerContext, raw: unknown): Promise<DriveTurnFilesResult> => {
  const input = record(raw);
  const turnId = optionalString(input.turnId, 512)?.trim();
  if (!turnId) throw invalid("turnId is required.");
  const hydratesDrive = input.hydratesDrive === true;
  const writeKey = driveWriteKey(turnId, input.batchKey);
  const preReceiptKey = writeKey !== undefined && !isReceiptBatchKey(String(input.batchKey).trim());
  const reported = optionalString(input.source, 200)?.trim().slice(0, 40) || "agent";
  const source = reported === "upload" ? "agent" : reported;
  const space = spaceOf(ctx);
  const report = await normalizeReport(input.files);
  const batchPaths = new Set(report.map((file) => file.reportedPath));

  const receiptReplays: Array<DriveFileRecord & { stored: boolean }> = [];
  const receiptRenames: DriveRename[] = [];
  const skipped: DriveSkip[] = [];
  const fresh: NormalizedReport[] = [];
  const unusedUploads: string[] = [];
  for (const file of report) {
    const receipt = receiptVerdict(ctx.db, space, writeKey, file);
    if (receipt.kind === "replay") {
      receiptReplays.push(receipt.file);
      if (receipt.renamed) receiptRenames.push(receipt.renamed);
      if (file.uploadId) unusedUploads.push(file.uploadId);
    } else if (receipt.kind === "conflict") {
      skipped.push(receipt.skipped);
    } else if (preReceiptKey) {
      skipped.push({
        path: file.reportedPath,
        reason: `${file.reportedPath} came from a write that started before an update, so it was not saved: it may be a repeat of a write whose file has since been deleted or replaced.`,
      });
      if (file.uploadId) unusedUploads.push(file.uploadId);
    } else {
      fresh.push(file);
    }
  }

  const stagedWrites = await resolveStagedWrites(ctx, fresh, writeKey);
  skipped.push(...stagedWrites.skipped);
  const { staged } = stagedWrites;
  const planned: NormalizedReport[] = [];
  const claimed = new Set(batchPaths);
  for (const file of stagedWrites.files) {
    const destination = writeDestination(ctx.db, space, file, writeKey, claimed);
    if ("skipped" in destination) {
      skipped.push(destination.skipped);
      continue;
    }
    claimed.add(destination.path);
    planned.push(atDestination(file, destination.path));
  }
  const preflight = partitionWrite(ctx, planned.map(({ path, sizeBytes }) => ({ path, sizeBytes })));
  skipped.push(...preflight.skipped);
  const acceptedSize = new Map(preflight.accepted.map((file) => [file.path, file.sizeBytes]));
  const files = planned.filter((file) => acceptedSize.get(file.path) === file.sizeBytes);

  const prefix = await driveOwnerPrefix(ctx.ownerId);
  const entries: StoredEntry[] = [];
  for (const file of files) {
    const r2Key = `${prefix}writes/${createHash("sha256").update(crypto.randomUUID()).digest("hex")}/${file.reportedPath}`;
    entries.push({
      ...file,
      r2Key,
      debtId: queueCleanup(ctx, { path: file.path, r2Key, notBefore: ctx.now + WRITE_DEBT_GRACE_MS }),
    });
  }
  if (entries.length > 0) {
    const bucket = bucketOf(ctx);
    const hasStaged = entries.some((entry) => !entry.bytes);
    const signer = hasStaged ? signerOf(ctx) : null;
    try {
      await mapWithConcurrency(entries, TURN_R2_CONCURRENCY, async (entry) => {
        if (entry.bytes) {
          await bucket.put(entry.r2Key, entry.bytes, {
            httpMetadata: { contentType: entry.contentType },
          });
          return;
        }
        const stagedEntry = staged.get(entry.uploadId!)!;
        await copyR2Object(signer!, {
          from: stagedEntry.row.r2_key,
          to: entry.r2Key,
          ...(stagedEntry.httpEtag ? { ifSourceEtagMatches: stagedEntry.httpEtag } : {}),
        });
        if (!stagedEntry.httpEtag) {
          const copied = await bucket.head(entry.r2Key);
          if (!copied || copied.size !== entry.sizeBytes) throw unavailable();
        }
      });
    } catch {
      throw unavailable();
    }
  }

  const commit = commitTurnWrites(ctx, entries, { writeKey, source, hydratesDrive, batchPaths });
  skipped.push(...commit.skipped);
  const retiredAt = Date.now();
  // A retry whose receipt replayed staged its bytes again for nothing: retire
  // that upload now rather than at its TTL.
  for (const uploadId of [...staged.keys(), ...unusedUploads]) {
    const current = ctx.db.one<UploadRow>("SELECT * FROM drive_uploads WHERE upload_id = ?", uploadId);
    if (current?.status === "pending" && current.space === space) retirePendingUpload(ctx, current, retiredAt);
  }
  return {
    inlineLimitBytes: DRIVE_INLINE_FILE_LIMIT_BYTES,
    files: [...receiptReplays, ...stagedWrites.replayed, ...commit.replayed, ...commit.written],
    skipped,
    renamed: [...receiptRenames, ...stagedWrites.renamed, ...commit.renamed],
    replaced: commit.replaced,
  };
};

const turnStage = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<{
  uploads: Array<{ path: string; uploadId: string; url: string; expiresAt: number }>;
  skipped: DriveSkip[];
}> => {
  const input = record(raw);
  if (!optionalString(input.turnId, 512)?.trim()) throw invalid("turnId is required.");
  const files = Array.isArray(input.files) ? input.files : [];
  if (files.length === 0 || files.length > STAGE_MAX_FILES) {
    throw invalid(`A staging request carries 1 to ${STAGE_MAX_FILES} files.`);
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "drive.turnStage",
    { count: 120, windowMs: 60_000 },
    "Too many drive uploads. Wait a moment and try again.",
  );
  const claims = files.map((entry) => {
    const file = record(entry);
    if (typeof file.path !== "string") throw invalid("Every staged file needs a path.");
    return { path: normalizeDrivePath(file.path), sizeBytes: normalizeSize(file.sizeBytes) };
  });
  const verdict = partitionWrite(ctx, claims);
  const signer = verdict.accepted.length > 0 ? signerOf(ctx) : null;
  const prefix = await driveOwnerPrefix(ctx.ownerId);
  const now = Date.now();
  const prepared = await Promise.all(
    verdict.accepted.map(async (claim) => {
      const uploadId = crypto.randomUUID();
      const r2Key = `${prefix}uploads/${uploadId}/${claim.path}`;
      const url = await presignR2Url(signer!, {
        method: "PUT",
        key: r2Key,
        expiresInSeconds: STAGE_URL_EXPIRES_SECONDS,
        now,
      });
      return { claim, uploadId, r2Key, url };
    }),
  );
  const space = spaceOf(ctx);
  const uploads: Array<{ path: string; uploadId: string; url: string; expiresAt: number }> = [];
  for (const { claim, uploadId, r2Key, url } of prepared) {
    ctx.db.run(
      `INSERT INTO drive_uploads (upload_id, space, path, r2_key, status, claimed_bytes, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      uploadId,
      space,
      claim.path,
      r2Key,
      claim.sizeBytes,
      now,
      now + STAGE_TTL_MS,
    );
    uploads.push({
      path: claim.path,
      uploadId,
      url,
      expiresAt: now + STAGE_URL_EXPIRES_SECONDS * 1_000,
    });
  }
  if (uploads.length > 0) armJob(ctx, DRIVE_CLEANUP_JOB, now + STAGE_TTL_MS);
  return { uploads, skipped: verdict.skipped };
};

/** A turn's deletes: the user's files go to Recently deleted, Stella's own hidden state outright. */
const turnDelete = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<{ deleted: string[]; kept: DriveSkip[] }> => {
  const input = record(raw);
  if (!optionalString(input.turnId, 512)?.trim()) throw invalid("turnId is required.");
  const files = Array.isArray(input.files) ? input.files : [];
  if (files.length === 0 || files.length > DELETE_MAX_FILES) {
    throw invalid(`A delete request carries 1 to ${DELETE_MAX_FILES} files.`);
  }
  const now = Date.now();
  const deleted: string[] = [];
  const kept: DriveSkip[] = [];
  const toTrash: string[] = [];
  for (const entry of files) {
    const file = record(entry);
    if (typeof file.path !== "string") throw invalid("Every deleted file needs a path.");
    const path = normalizeDrivePath(file.path);
    const knownUpdatedAt = finiteNumber(file.knownUpdatedAt);
    const row = getFile(ctx.db, spaceOf(ctx), path);
    if (!row) {
      deleted.push(path);
      continue;
    }
    if (knownUpdatedAt === undefined || row.updated_at !== knownUpdatedAt) {
      kept.push({
        path,
        reason: `${path} changed in your drive after this turn read it, so it was not deleted.`,
      });
      continue;
    }
    if (isHiddenDrivePath(path)) deleteFileRow(ctx, path, now, row.r2_key);
    else toTrash.push(path);
    deleted.push(path);
  }
  // Checked and moved with no await between, so no other write lands in between.
  if (toTrash.length > 0) await moveToTrash(ctx, toTrash, true);
  return { deleted, kept };
};

export type DriveTurnEntry = {
  path: string;
  sizeBytes: number;
  contentType: string;
  origin: string;
  updatedAt: number;
};

const turnEntry = (
  row: Pick<FileRow, "path" | "size_bytes" | "content_type" | "origin" | "updated_at">,
): DriveTurnEntry => ({
  path: row.path,
  sizeBytes: row.size_bytes,
  contentType: row.content_type,
  origin: row.origin,
  updatedAt: row.updated_at,
});

const turnStat = (
  db: OwnerDbReader,
  space: string,
  raw: unknown,
): { file: DriveTurnEntry | null; directory: boolean } => {
  const input = record(raw);
  if (typeof input.path !== "string") throw invalid("A drive path is required.");
  const path = normalizeDrivePath(input.path);
  const row = getFile(db, space, path);
  if (row) return { file: turnEntry(row), directory: false };
  const child = db.one<{ present: number }>(
    "SELECT 1 AS present FROM drive_files WHERE space = ? AND path > ? AND path < ? LIMIT 1",
    space,
    `${path}/`,
    `${path}/￿`,
  );
  return { file: null, directory: child !== null };
};

const turnList = (
  db: OwnerDbReader,
  space: string,
  raw: unknown,
): { files: DriveTurnEntry[]; more: boolean } => {
  const input = record(raw);
  const prefix =
    typeof input.prefix === "string" && input.prefix ? `${normalizeDrivePath(input.prefix)}/` : "";
  const after = typeof input.after === "string" ? input.after.slice(0, MAX_PATH_LENGTH + 1) : "";
  const limit = Math.min(
    MAX_LIST_LIMIT,
    Math.max(1, Math.floor(finiteNumber(input.limit) ?? DEFAULT_LIST_LIMIT)),
  );
  const filter = listingHidesInternalFiles(prefix) ? NOT_HIDDEN_DRIVE_PATH_SQL : NOT_THUMBNAIL;
  const rows = prefix
    ? db.all<Pick<FileRow, "path" | "size_bytes" | "content_type" | "origin" | "updated_at">>(
        `SELECT path, size_bytes, content_type, origin, updated_at FROM drive_files WHERE space = ? AND path > ? AND path >= ? AND path < ? AND ${filter} ORDER BY path LIMIT ?`,
        space,
        after,
        prefix,
        `${prefix}￿`,
        limit + 1,
      )
    : db.all<Pick<FileRow, "path" | "size_bytes" | "content_type" | "origin" | "updated_at">>(
        `SELECT path, size_bytes, content_type, origin, updated_at FROM drive_files WHERE space = ? AND path > ? AND ${filter} ORDER BY path LIMIT ?`,
        space,
        after,
        limit + 1,
      );
  return { files: rows.slice(0, limit).map(turnEntry), more: rows.length > limit };
};

const turnRead = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<DriveTurnEntry & { bytes: Uint8Array }> => {
  const input = record(raw);
  if (typeof input.path !== "string") throw invalid("A drive path is required.");
  const path = normalizeDrivePath(input.path);
  const row = getFile(ctx.db, spaceOf(ctx), path);
  if (!row) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
  const offset = Math.max(0, Math.floor(finiteNumber(input.offset) ?? 0));
  const available = Math.max(0, row.size_bytes - offset);
  const requested = finiteNumber(input.length);
  if (requested !== undefined && requested > READ_MAX_BYTES) {
    throw invalid(`A drive read returns at most ${formatMb(READ_MAX_BYTES)}.`);
  }
  const length = Math.min(
    available,
    Math.max(0, Math.floor(requested ?? READ_MAX_BYTES)),
  );
  if (length === 0) return { ...turnEntry(row), bytes: new Uint8Array() };
  const object = await bucketOf(ctx).get(row.r2_key, { range: { offset, length } });
  if (!object) throw new RpcError("NOT_FOUND", "The drive's copy of that file is missing.");
  return { ...turnEntry(row), bytes: new Uint8Array(await object.arrayBuffer()) };
};

/** One entry of a folder in a task's Drive view: a file, or a folder that holds at least one file. */
export type DriveTreeEntry = {
  name: string;
  kind: "file" | "dir";
  sizeBytes?: number;
  updatedAt?: number;
  /** Left out of a folder listing (dot names, unlisted device copies) yet still there when named. */
  hidden?: true;
};

const TREE_PAGE_ROWS = 128;
const TREE_MAX_ENTRIES = 1_000;
const TREE_MAX_QUERIES = 64;

/**
 * The folder `path` of a task's Drive view, one level deep, in path order: its files and the folders under it (a
 * folder is a path prefix, so each one is one entry however many files it holds; the next read starts past it). Pages
 * by `after`, the `next` an earlier page returned.
 */
const turnTree = (
  db: OwnerDbReader,
  space: string,
  raw: unknown,
): { entries: DriveTreeEntry[]; next?: string } => {
  const input = record(raw);
  const folder = typeof input.path === "string" && input.path.trim() ? normalizeDrivePath(input.path) : "";
  const base = folder ? `${folder}/` : "";
  const limit = Math.min(
    TREE_MAX_ENTRIES,
    Math.max(1, Math.floor(finiteNumber(input.limit) ?? TREE_MAX_ENTRIES)),
  );
  let after =
    typeof input.after === "string" && input.after.startsWith(base) && input.after.length > base.length
      ? input.after.slice(0, MAX_PATH_LENGTH * 4)
      : undefined;
  const insideHidden = folder !== "" && isHiddenDrivePath(folder);
  const now = Date.now();
  const entries: DriveTreeEntry[] = [];
  for (let query = 0; query < TREE_MAX_QUERIES; query += 1) {
    const range = driveListRangeSql(driveListRange(base, after));
    const rows = db.all<{ path: string; size_bytes: number; updated_at: number; unlisted: number }>(
      `SELECT path, size_bytes, updated_at, EXISTS (SELECT 1 FROM drive_unlisted u WHERE u.space = drive_files.space AND u.path = drive_files.path) AS unlisted
         FROM drive_files WHERE space = ? AND ${range.sql} ORDER BY path LIMIT ?`,
      space,
      ...range.values,
      TREE_PAGE_ROWS,
    );
    let jumped = false;
    for (const row of rows) {
      const rest = row.path.slice(base.length);
      const slash = rest.indexOf("/");
      if (slash < 0) {
        after = row.path;
        if (isEvidenceThumbnailDrivePath(row.path) || isExpiredTransfer(row, now)) continue;
        entries.push({
          name: rest,
          kind: "file",
          sizeBytes: row.size_bytes,
          updatedAt: row.updated_at,
          ...((!insideHidden && rest.startsWith(".")) || row.unlisted ? { hidden: true as const } : {}),
        });
      } else {
        const name = rest.slice(0, slash);
        after = `${base}${name}/`;
        jumped = true;
        if (!(base === "" && name === EVIDENCE_THUMBNAIL_DRIVE_ROOT)) {
          entries.push({ name, kind: "dir", ...(!insideHidden && name.startsWith(".") ? { hidden: true as const } : {}) });
        }
      }
      if (entries.length >= limit) return { entries, next: after };
      if (jumped) break;
    }
    if (!jumped && rows.length < TREE_PAGE_ROWS) return { entries };
  }
  return after ? { entries, next: after } : { entries };
};

const LOCATE_MAX_PATHS = 200;

const SUBTREE_PAGE_ROWS = 500;
const SUBTREE_MAX_FILES = 2_500;

/**
 * Every file under the folder `path` of a task's Drive view, flat and in path order (paths relative to the folder), so
 * the view can fill many folders from one read. Leaves out the root's `.stella` and evidence thumbnails, as the view
 * does. Pages by `after`, the `next` an earlier page returned.
 */
const turnSubtree = (
  db: OwnerDbReader,
  space: string,
  input: Record<string, unknown>,
): { files: Array<{ path: string; sizeBytes: number; updatedAt: number; unlisted?: true }>; next?: string } => {
  const folder = typeof input.path === "string" && input.path.trim() ? normalizeDrivePath(input.path) : "";
  const base = folder ? `${folder}/` : "";
  let after =
    typeof input.after === "string" && input.after.startsWith(base) && input.after.length > base.length
      ? input.after.slice(0, MAX_PATH_LENGTH * 4)
      : undefined;
  const now = Date.now();
  const files: Array<{ path: string; sizeBytes: number; updatedAt: number; unlisted?: true }> = [];
  for (let query = 0; query < TREE_MAX_QUERIES; query += 1) {
    const range = driveListRangeSql(driveListRange(base, after));
    const rows = db.all<{ path: string; size_bytes: number; updated_at: number; unlisted: number }>(
      `SELECT path, size_bytes, updated_at, EXISTS (SELECT 1 FROM drive_unlisted u WHERE u.space = drive_files.space AND u.path = drive_files.path) AS unlisted
         FROM drive_files WHERE space = ? AND ${range.sql} ORDER BY path LIMIT ?`,
      space,
      ...range.values,
      SUBTREE_PAGE_ROWS,
    );
    let jumped = false;
    for (const row of rows) {
      const rest = row.path.slice(base.length);
      const slash = rest.indexOf("/");
      const top = slash < 0 ? "" : rest.slice(0, slash);
      if (base === "" && (top === EVIDENCE_THUMBNAIL_DRIVE_ROOT || top === ".stella")) {
        after = `${top}/`;
        jumped = true;
        break;
      }
      after = row.path;
      if (isEvidenceThumbnailDrivePath(row.path) || isExpiredTransfer(row, now)) continue;
      files.push({
        path: rest,
        sizeBytes: row.size_bytes,
        updatedAt: row.updated_at,
        ...(row.unlisted ? { unlisted: true as const } : {}),
      });
      if (files.length >= SUBTREE_MAX_FILES) return { files, next: after };
    }
    if (!jumped && rows.length < SUBTREE_PAGE_ROWS) return { files };
  }
  return after ? { files, next: after } : { files };
};
/** Signed links (good for SYNC_URL_EXPIRES_SECONDS) to read these Drive files, for a task's Drive view. */
const turnLocate = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<{ files: Array<{ path: string; sizeBytes: number; updatedAt: number; url: string }>; expiresAt: number }> => {
  const input = record(raw);
  const wanted = new Set<string>();
  for (const candidate of stringList(input.paths).slice(0, LOCATE_MAX_PATHS)) {
    try {
      wanted.add(normalizeDrivePath(candidate));
    } catch {
    }
  }
  const now = Date.now();
  const paths = [...wanted];
  const rows: Array<Pick<FileRow, "path" | "r2_key" | "name" | "size_bytes" | "updated_at">> = [];
  for (let index = 0; index < paths.length; index += DRIVE_VERSIONS_SQL_CHUNK) {
    const chunk = paths.slice(index, index + DRIVE_VERSIONS_SQL_CHUNK);
    // sql-binds: at most DRIVE_VERSIONS_SQL_CHUNK (90) paths per batch, plus 1
    rows.push(
      ...ctx.db.all<Pick<FileRow, "path" | "r2_key" | "name" | "size_bytes" | "updated_at">>(
        `SELECT path, r2_key, name, size_bytes, updated_at FROM drive_files WHERE space = ? AND path IN (${chunk.map(() => "?").join(", ")})`,
        spaceOf(ctx),
        ...chunk,
      ),
    );
  }
  const live = rows.filter((row) => !isExpiredTransfer(row, now));
  const signer = live.length > 0 ? signerOf(ctx) : null;
  const files = await Promise.all(
    live.map(async (row) => ({
      path: row.path,
      sizeBytes: row.size_bytes,
      updatedAt: row.updated_at,
      url: await signGet(signer!, row.r2_key, SYNC_URL_EXPIRES_SECONDS, row.name, now),
    })),
  );
  return { files, expiresAt: now + SYNC_URL_EXPIRES_SECONDS * 1_000 };
};
export type DriveSyncManifest = {
  prefix: string;
  files: Array<{
    path: string;
    relativePath: string;
    sizeBytes: number;
    contentType: string;
    source: string;
    origin: string;
    updatedAt: number;
    url: string;
  }>;
  skipped: Array<{ path: string; sizeBytes: number; reason: string; updatedAt: number; origin: string }>;
  deleted: Array<{ path: string; relativePath: string; deletedAt: number }>;
  absent: string[];
  syncedAt: number;
  deletedComplete: boolean;
};

const syncRank = (row: { path: string; origin: string }, wanted: Set<string>): number =>
  wanted.has(row.path) ? 0 : row.origin === "upload" ? 1 : 2;

const deletionsWindow = (
  db: OwnerDbReader,
  space: string,
  since: number,
  newestFirst: boolean,
): { deleted: Array<{ path: string; deletedAt: number }>; cursor: number | null } => {
  const rows = db.all<{ path: string; deleted_at: number }>(
    `SELECT path, deleted_at FROM drive_deletions WHERE space = ? AND deleted_at >= ?
     ORDER BY deleted_at ${newestFirst ? "DESC" : "ASC"} LIMIT ?`,
    space,
    Math.max(0, since),
    SYNC_MAX_DELETIONS + (newestFirst ? 0 : 1),
  );
  const window = rows.slice(0, SYNC_MAX_DELETIONS);
  const live =
    window.length > 0
      ? existingDrivePaths(
          db,
          space,
          [...new Set(window.map((row) => row.path))],
        )
      : new Set<string>();
  const deleted = window
    .filter((row) => !live.has(row.path))
    .map((row) => ({ path: row.path, deletedAt: row.deleted_at }));
  if (newestFirst || rows.length <= SYNC_MAX_DELETIONS) return { deleted, cursor: null };
  const last = window[window.length - 1]!.deleted_at;
  return { deleted, cursor: last > since ? last : last + 1 };
};

type SyncFileRow = Pick<
  FileRow,
  "path" | "r2_key" | "name" | "size_bytes" | "content_type" | "source" | "origin" | "updated_at"
>;

/**
 * The most recent files for a turn to download, for executors from before the whole-Drive view was required (their
 * drive-sync.ts), which a container booted before that release still runs. Delete it with `/api/cloud/drive/sync`
 * (turn-credential-broker.ts, turn-broker.ts) once no such container can run: MAX_IDLE_TIMEOUT_MS (6 h) after that
 * release deploys, so with the release after it.
 */
const turnSync = async (ctx: OwnerContext, raw: unknown): Promise<DriveSyncManifest> => {
  const input = record(raw);
  const space = spaceOf(ctx);
  const prefix = "";
  const now = Date.now();
  const wanted = new Set<string>();
  for (const candidate of stringList(input.include).slice(0, SYNC_MAX_INCLUDE)) {
    try {
      wanted.add(normalizeDrivePath(candidate));
    } catch {
    }
  }
  const byPath = new Map<string, SyncFileRow>();
  for (const row of ctx.db.all<SyncFileRow>(
    `SELECT path, r2_key, name, size_bytes, content_type, source, origin, updated_at FROM drive_files WHERE space = ? AND ${NOT_HIDDEN_DRIVE_PATH_SQL} ORDER BY updated_at DESC LIMIT ?`,
    space,
    MAX_LIST_LIMIT,
  )) {
    byPath.set(row.path, row);
  }
  const missingWanted = [...wanted].filter((path) => !byPath.has(path));
  if (missingWanted.length > 0) {
    // sql-binds: at most SYNC_MAX_INCLUDE (25) paths, plus 1
    const extraRows = ctx.db.all<SyncFileRow>(
      `SELECT path, r2_key, name, size_bytes, content_type, source, origin, updated_at FROM drive_files WHERE space = ? AND path IN (${missingWanted.map(() => "?").join(", ")})`,
      space,
      ...missingWanted,
    );
    for (const row of extraRows) byPath.set(row.path, row);
  }
  const rows = [...byPath.values()].filter(
    (row) => row.path.startsWith(prefix) && !isEvidenceThumbnailDrivePath(row.path),
  );
  const skipped: DriveSyncManifest["skipped"] = [];
  const ordered = rows.sort(
    (a, b) => syncRank(a, wanted) - syncRank(b, wanted) || b.updated_at - a.updated_at,
  );
  const signer = ordered.length > 0 ? signerOf(ctx) : null;
  const acceptedRows: SyncFileRow[] = [];
  let usedBytes = 0;
  for (const row of ordered) {
    if (acceptedRows.length >= SYNC_MAX_FILES) {
      skipped.push({
        path: row.path,
        sizeBytes: row.size_bytes,
        reason: `only the ${SYNC_MAX_FILES} most relevant drive files are loaded into a turn`,
        updatedAt: row.updated_at,
        origin: row.origin,
      });
      continue;
    }
    if (usedBytes + row.size_bytes > SYNC_MAX_BYTES) {
      skipped.push({
        path: row.path,
        sizeBytes: row.size_bytes,
        reason: `it does not fit the ${formatMb(SYNC_MAX_BYTES)} a turn loads`,
        updatedAt: row.updated_at,
        origin: row.origin,
      });
      continue;
    }
    usedBytes += row.size_bytes;
    acceptedRows.push(row);
  }
  const files: DriveSyncManifest["files"] = await Promise.all(
    acceptedRows.map(async (row) => ({
      path: row.path,
      relativePath: row.path.slice(prefix.length),
      sizeBytes: row.size_bytes,
      contentType: row.content_type,
      source: row.source,
      origin: row.origin,
      updatedAt: row.updated_at,
      url: await signGet(signer!, row.r2_key, SYNC_URL_EXPIRES_SECONDS, row.name, now),
    })),
  );

  const listed = new Set([...files, ...skipped].map((entry) => entry.path));
  const asked = new Set<string>();
  for (const candidate of stringList(input.have).slice(0, SYNC_MAX_PRESENCE)) {
    let path: string;
    try {
      path = normalizeDrivePath(candidate);
    } catch {
      continue;
    }
    if (path.startsWith(prefix) && !listed.has(path)) asked.add(path);
  }
  const askedList = [...asked];
  const presentAsked = askedList.length > 0 ? existingDrivePaths(ctx.db, space, askedList) : new Set<string>();
  const absent = askedList.filter((path) => !presentAsked.has(path));

  const horizon = now - TOMBSTONE_TTL_MS;
  const since = finiteNumber(input.since);
  const cursor = since !== undefined && since > 0 ? Math.min(Math.floor(since), now) : 0;
  const effectiveSince = Math.max(cursor, horizon);
  const ascending = deletionsWindow(ctx.db, space, effectiveSince, false);
  const recent =
    ascending.cursor === null && effectiveSince === horizon
      ? { deleted: [] as Array<{ path: string; deletedAt: number }>, cursor: null }
      : deletionsWindow(ctx.db, space, horizon, true);
  const seen = new Set<string>();
  const deleted: DriveSyncManifest["deleted"] = [];
  for (const entry of [...ascending.deleted, ...recent.deleted]) {
    if (!entry.path.startsWith(prefix) || seen.has(entry.path)) continue;
    seen.add(entry.path);
    deleted.push({
      path: entry.path,
      relativePath: entry.path.slice(prefix.length),
      deletedAt: entry.deletedAt,
    });
  }
  return {
    prefix,
    files,
    skipped,
    deleted,
    absent,
    syncedAt: ascending.cursor ?? now,
    deletedComplete: ascending.cursor === null && cursor >= horizon,
  };
};

export const adoptCrewSpace = (
  ctx: OwnerContext,
  crew: { space: string; home: string },
): { moved: number; adopted: boolean } => {
  if (!crew.space.startsWith("crew:")) throw invalid("Only a Crew space can adopt a folder.");
  const home = normalizeDrivePath(crew.home);
  const done = ctx.db.one<{ moved: number }>(
    "SELECT moved FROM drive_space_adoptions WHERE space = ? AND home = ?",
    crew.space,
    home,
  );
  if (done) return { moved: 0, adopted: false };
  return atomically(ctx, () => adoptRows(ctx, crew.space, home));
};

/**
 * Moves the personal files under `home` into the Crew space. A moved file keeps its version stamp
 * unless that stamp isn't above every version the Crew path already had, when it takes a new one,
 * so a turn in the Crew space that read an earlier file at that path never mistakes it for this.
 */
const adoptRows = (ctx: OwnerContext, space: string, home: string): { moved: number; adopted: boolean } => {
  const crew = { space };
  const now = Date.now();
  const rows = ctx.db.all<FileRow>(
    "SELECT * FROM drive_files WHERE space = ? AND path >= ? AND path < ?",
    PERSONAL_DRIVE_SPACE,
    `${home}/`,
    `${home}/￿`,
  );
  let moved = 0;
  for (const row of rows) {
    if (getFile(ctx.db, crew.space, row.path)) {
      ctx.db.run("DELETE FROM drive_files WHERE space = ? AND path = ?", PERSONAL_DRIVE_SPACE, row.path);
      queueCleanup(ctx, { path: row.path, r2Key: row.r2_key, notBefore: now + REPLACEMENT_GRACE_MS });
    } else {
      const floor = ctx.db.one<{ stamp: number }>(
        "SELECT stamp FROM drive_version_floor WHERE space = ? AND path = ?",
        crew.space,
        row.path,
      )?.stamp;
      const stamp = floor === undefined || row.updated_at > floor ? row.updated_at : nextVersionStamp(ctx.db, crew.space, row.path, now);
      ctx.db.run(
        "UPDATE drive_files SET space = ?, updated_at = ? WHERE space = ? AND path = ?",
        crew.space,
        stamp,
        PERSONAL_DRIVE_SPACE,
        row.path,
      );
      moved += 1;
    }
    recordTombstone(ctx, PERSONAL_DRIVE_SPACE, row.path, now);
  }
  ctx.db.run(
    "INSERT INTO drive_space_adoptions (space, home, moved, adopted_at) VALUES (?, ?, ?, ?)",
    crew.space,
    home,
    moved,
    now,
  );
  return { moved, adopted: true };
};

const turnAttachments = async (ctx: OwnerContext, raw: unknown) => {
  const paths = stringList(record(raw).paths).slice(0, ATTACHMENT_MAX_COUNT);
  const attachments: Array<{ path: string; contentType: string; sizeBytes: number; key: string; url: string }> = [];
  const skipped: DriveSkip[] = [];
  const now = Date.now();
  const rows = await Promise.all(paths.map((path) => readableFile(ctx, path)));
  const signer = rows.some((row) => row && row.contentType.toLowerCase().startsWith("image/") && row.sizeBytes <= ATTACHMENT_MAX_BYTES)
    ? signerOf(ctx)
    : null;
  const signed = await Promise.all(
    paths.map(async (path, index) => {
      const row = rows[index];
      if (!row) return { skipped: { path, reason: "not in the drive" } };
      if (!row.contentType.toLowerCase().startsWith("image/")) {
        return { skipped: { path, reason: "not an image" } };
      }
      if (row.sizeBytes > ATTACHMENT_MAX_BYTES) {
        return { skipped: { path, reason: "too large to inline" } };
      }
      return {
        attachment: {
          path,
          contentType: row.contentType,
          sizeBytes: row.sizeBytes,
          key: row.r2Key,
          url: await signGet(signer!, row.r2Key, ATTACHMENT_URL_EXPIRES_SECONDS, row.name, now),
        },
      };
    }),
  );
  for (const item of signed) {
    if ("attachment" in item && item.attachment) attachments.push(item.attachment);
    else if ("skipped" in item && item.skipped) skipped.push(item.skipped);
  }
  return { attachments, skipped };
};

const signImages = async (ctx: OwnerContext, raw: unknown): Promise<{ urls: string[] }> => {
  const input = record(raw);
  const paths = stringList(input.paths)
    .map((path) => path.trim())
    .filter((path) => path.length > 0);
  if (paths.length > REFERENCE_MAX_COUNT) {
    throw invalid(`referenceDrivePaths accepts at most ${REFERENCE_MAX_COUNT} paths.`);
  }
  const now = Date.now();
  const requested = finiteNumber(input.signedAt);
  const signedAt =
    requested !== undefined && requested <= now && now - requested < REFERENCE_URL_EXPIRES_SECONDS * 500
      ? Math.floor(requested)
      : now;
  const rows = await Promise.all(paths.map((path) => readableFile(ctx, path)));
  const validated = paths.map((path, index) => {
    const row = rows[index];
    if (!row) throw invalid(`${path} is not in the user's drive.`);
    if (!row.contentType.toLowerCase().startsWith("image/")) {
      throw invalid(`${path} is not an image (${row.contentType}).`);
    }
    return row;
  });
  const signer = validated.length > 0 ? signerOf(ctx) : null;
  const urls = await Promise.all(
    validated.map((row) => signGet(signer!, row.r2Key, REFERENCE_URL_EXPIRES_SECONDS, row.name, signedAt)),
  );
  return { urls };
};

const prepareChatImage = async (
  ctx: Pick<OwnerContext, "env" | "ownerId">,
  input: { r2Key: string; contentType: string; sizeBytes: number; assumeMissing?: boolean },
): Promise<void> => {
  const started = Date.now();
  try {
    const prepared = await prepareAttachmentImage(ctx.env, {
      ownerId: ctx.ownerId,
      driveKey: input.r2Key,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      ...(input.assumeMissing ? { assumeMissing: true } : {}),
    });
    console.info(
      JSON.stringify({
        event: "drive_chat_image_prepared",
        via: prepared?.via ?? "unusable",
        sizeBytes: input.sizeBytes,
        ms: Date.now() - started,
      }),
    );
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "drive_chat_image_prepare_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
};

const runCleanup = async (ctx: OwnerContext): Promise<void> => {
  const now = ctx.now;
  for (let batch = 0; batch < CLEANUP_MAX_BATCHES_PER_RUN; batch += 1) {
    const due = ctx.db.all<UploadRow>(
      `SELECT * FROM drive_uploads
       WHERE expires_at <= ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
       ORDER BY expires_at LIMIT ?`,
      now,
      now,
      CLEANUP_BATCH,
    );
    if (due.length === 0) break;
    const leaseId = crypto.randomUUID();
    const dueIds = due.map((row) => row.upload_id);
    for (let index = 0; index < dueIds.length; index += DRIVE_VERSIONS_SQL_CHUNK) {
      const chunk = dueIds.slice(index, index + DRIVE_VERSIONS_SQL_CHUNK);
      // sql-binds: at most DRIVE_VERSIONS_SQL_CHUNK (90) ids per batch, plus 2
      ctx.db.run(
        `UPDATE drive_uploads SET lease_id = ?, lease_expires_at = ? WHERE upload_id IN (${chunk.map(() => "?").join(", ")})`,
        leaseId,
        now + CLEANUP_LEASE_MS,
        ...chunk,
      );
    }
    const uniqueKeys = [...new Set(due.map((row) => row.r2_key))];
    const referenced = new Set<string>();
    for (let index = 0; index < uniqueKeys.length; index += DRIVE_VERSIONS_SQL_CHUNK) {
      const chunk = uniqueKeys.slice(index, index + DRIVE_VERSIONS_SQL_CHUNK);
      // sql-binds: at most DRIVE_VERSIONS_SQL_CHUNK (90) keys per batch
      const marks = chunk.map(() => "?").join(", ");
      // Recently deleted still holds its files' bytes: a key either table names stays. One query per
      // table, so each binds the chunk once (a Durable Object statement takes at most 100 values).
      for (const table of ["drive_files", "drive_trash"]) {
        for (const row of ctx.db.all<{ r2_key: string }>(`SELECT DISTINCT r2_key FROM ${table} WHERE r2_key IN (${marks})`, ...chunk)) {
          referenced.add(row.r2_key);
        }
      }
    }
    const keys = uniqueKeys.filter((key) => !referenced.has(key));
    if (keys.length > 0) {
      const [ownerDrivePrefix, ownerConvPrefix, keyHashes] = await Promise.all([
        driveOwnerPrefix(ctx.ownerId),
        ownerConversationImagesPrefix(ctx.ownerId),
        Promise.all(keys.map((key) => sha256Hex(key))),
      ]);
      const prepared: string[] = [];
      for (let i = 0; i < keyHashes.length; i += 1) {
        const keyHash = keyHashes[i]!;
        prepared.push(`${ownerConvPrefix}attachments/${keyHash}`);
        for (const shape of PAGE_PREVIEW_SHAPES) {
          const previewKey = pagePreviewKeyFromPrefixAndHash(ownerDrivePrefix, keyHash, shape);
          prepared.push(previewKey);
          knownPagePreviews.delete(previewKey);
        }
      }
      for (const key of keys) unsavedMetaCache.delete(key);
      const doomedKeys = [...keys, ...prepared];
      try {
        for (let start = 0; start < doomedKeys.length; start += R2_DELETE_MAX_KEYS) {
          await bucketOf(ctx).delete(doomedKeys.slice(start, start + R2_DELETE_MAX_KEYS));
        }
      } catch {
        break;
      }
    }
    for (let index = 0; index < dueIds.length; index += DRIVE_VERSIONS_SQL_CHUNK) {
      const chunk = dueIds.slice(index, index + DRIVE_VERSIONS_SQL_CHUNK);
      // sql-binds: at most DRIVE_VERSIONS_SQL_CHUNK (90) ids per batch, plus 1
      ctx.db.run(
        `DELETE FROM drive_uploads WHERE lease_id = ? AND upload_id IN (${chunk.map(() => "?").join(", ")})`,
        leaseId,
        ...chunk,
      );
    }
    if (due.length < CLEANUP_BATCH) break;
  }
  const next = ctx.db.one<{ at: number | null }>(
    `SELECT MIN(MAX(expires_at, COALESCE(lease_expires_at, 0))) AS at FROM drive_uploads`,
  )?.at;
  if (typeof next === "number") {
    ctx.jobs.schedule(DRIVE_CLEANUP_JOB, Math.max(next, now + CLEANUP_CONTINUE_MS), null, {
      id: DRIVE_CLEANUP_JOB,
    });
  }
};

const pruneTombstones = (ctx: OwnerContext): void => {
  const now = ctx.now;
  ctx.db.run("DELETE FROM drive_deletions WHERE deleted_at < ?", now - TOMBSTONE_TTL_MS);
  ctx.db.run("DELETE FROM drive_write_receipts WHERE created_at < ?", now - WRITE_RECEIPT_TTL_MS);
  ctx.db.run("DELETE FROM drive_legacy_write_keys WHERE created_at < ?", now - WRITE_RECEIPT_TTL_MS);
  // A path's floor goes once nothing holds it and it is older than any version a turn could still
  // hold: a later file there stamps from the clock, far above it.
  ctx.db.run(
    `DELETE FROM drive_version_floor WHERE stamp < ? AND NOT EXISTS (
       SELECT 1 FROM drive_files f WHERE f.space = drive_version_floor.space AND f.path = drive_version_floor.path
     ) AND NOT EXISTS (
       SELECT 1 FROM drive_deletions d WHERE d.space = drive_version_floor.space AND d.path = drive_version_floor.path
     )`,
    now - TOMBSTONE_TTL_MS,
  );
  const oldestTombstone = ctx.db.one<{ at: number | null }>("SELECT MIN(deleted_at) AS at FROM drive_deletions")?.at;
  const oldestReceipt = ctx.db.one<{ at: number | null }>("SELECT MIN(created_at) AS at FROM drive_write_receipts")?.at;
  const due = [
    typeof oldestTombstone === "number" ? oldestTombstone + TOMBSTONE_TTL_MS : null,
    typeof oldestReceipt === "number" ? oldestReceipt + WRITE_RECEIPT_TTL_MS : null,
  ].filter((at): at is number => at !== null);
  if (due.length > 0) {
    ctx.jobs.schedule(
      DRIVE_PRUNE_JOB,
      Math.max(Math.min(...due), now + TOMBSTONE_PRUNE_EVERY_MS),
      null,
      { id: DRIVE_PRUNE_JOB },
    );
  }
};

const purgeDrive = async (ctx: OwnerContext): Promise<{ pending: boolean }> => {
  ctx.db.run("DELETE FROM drive_files");
  ctx.db.run("DELETE FROM drive_uploads");
  ctx.db.run("DELETE FROM drive_deletions");
  ctx.db.run("DELETE FROM drive_write_receipts");
  ctx.db.run("DELETE FROM drive_legacy_write_keys");
  ctx.db.run("DELETE FROM drive_version_floor");
  ctx.db.run("DELETE FROM drive_device_files");
  ctx.db.run("DELETE FROM drive_trash");
  ctx.db.run("DELETE FROM drive_trash_entries");
  ctx.db.run("DELETE FROM drive_unlisted");
  ctx.jobs.cancel(DRIVE_CLEANUP_JOB);
  ctx.jobs.cancel(DRIVE_PRUNE_JOB);
  ctx.jobs.cancel(DRIVE_TRASH_JOB);
  ctx.jobs.cancel(DRIVE_TRANSFERS_JOB);
  ctx.jobs.cancel(DRIVE_MARK_DEVICE_COPIES_JOB);
  const ownerPrefix = await driveOwnerPrefix(ctx.ownerId);
  for (const key of knownPagePreviews) {
    if (key.startsWith(ownerPrefix)) knownPagePreviews.delete(key);
  }
  for (const key of unsavedMetaCache.keys()) {
    if (key.startsWith(ownerPrefix)) unsavedMetaCache.delete(key);
  }
  const bucket = bucketOf(ctx);
  const listed = await bucket.list({ prefix: ownerPrefix, limit: 1_000 });
  if (listed.objects.length > 0) {
    await bucket.delete(listed.objects.map((object) => object.key));
  }
  return { pending: listed.truncated };
};

const pathArg = string({ min: 1, max: 4_000 });

export const driveDomain = {
  name: "drive",
  migrations: [
    DRIVE_MIGRATION,
    DRIVE_DEVICE_FILES_MIGRATION,
    DRIVE_SPACES_MIGRATION,
    DRIVE_USAGE_MIGRATION,
    DRIVE_ATTACHMENTS_MIGRATION,
    DRIVE_SINGLE_POOL_MIGRATION,
    DRIVE_WRITE_RECEIPTS_MIGRATION,
    DRIVE_REVISION_FLOOR_MIGRATION,
    DRIVE_UPLOAD_ID_MIGRATION,
    DRIVE_TRASH_MIGRATION,
    DRIVE_UNLISTED_COPIES_MIGRATION,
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
      handler: prepareUpload,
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
      handler: finalizeUpload,
    },
    "drive.fileUrl": {
      scope: "owner",
      parse: object({ path: pathArg }),
      handler: fileUrl,
    },
    // One file the owner deletes (a view's `stella.removeFile`), into Recently deleted; false when it wasn't there.
    "drive.delete": {
      scope: "owner",
      parse: object({ path: pathArg }),
      handler: async (ctx: OwnerContext, args: { path: string }) => ({
        deleted: await deleteOrTrash(ctx, normalizeDrivePath(args.path), Date.now()),
      }),
    },
    "drive.moveToTrash": {
      scope: "owner",
      parse: object({
        paths: array(pathArg, { max: DRIVE_TRASH_MAX_ITEMS }),
        exact: optional(boolean()),
        expectedUpdatedAt: optional(number()),
      }),
      handler: (ctx: OwnerContext, args: { paths: string[]; exact?: boolean; expectedUpdatedAt?: number }) => {
        enforceOwnerRateLimit(ctx.db, ctx.now, "drive.trash", { count: 120, windowMs: 60_000 }, "Too many deletes at once. Wait a moment and try again.");
        return moveToTrash(ctx, args.paths, args.exact === true || args.expectedUpdatedAt !== undefined, args.expectedUpdatedAt);
      },
    },
    "drive.restore": {
      scope: "owner",
      parse: object({ ids: array(string({ min: 1, max: 200 }), { max: DRIVE_TRASH_MAX_ITEMS }) }),
      handler: (ctx: OwnerContext, args: { ids: string[] }) => restoreEntries(ctx, args.ids),
    },
    "drive.deleteForever": {
      scope: "owner",
      parse: object({
        ids: optional(array(string({ min: 1, max: 200 }), { max: DRIVE_TRASH_MAX_ITEMS })),
        all: optional(boolean()),
      }),
      handler: (ctx: OwnerContext, args: { ids?: string[]; all?: boolean }) => deleteForever(ctx, args),
    },
    "drive.pagePreview": {
      scope: "owner",
      parse: object({ path: pathArg, shape: optional(literal(...PAGE_PREVIEW_SHAPES)) }),
      handler: pagePreview,
    },
    "drive.list": {
      scope: "owner",
      parse: object({
        prefix: optional(string({ max: 4_000 })),
        limit: optional(number({ min: 1, max: 100_000 })),
        after: optional(string({ max: 4_000 })),
        order: optional(literal("path")),
      }),
      handler: (
        ctx: OwnerContext,
        args: { prefix?: string; limit?: number; after?: string; order?: "path" },
      ) => listPage(ctx.db, PERSONAL_DRIVE_SPACE, args, 1),
    },
    "drive.recordDeviceFiles": {
      scope: "owner",
      parse: object({
        deviceId: string({ min: 1, max: 256 }),
        deviceName: optional(string({ max: 1_000 })),
        files: array(
          object({
            sourcePath: string({ min: 1, max: MAX_DEVICE_FILE_SOURCE_CHARS }),
            drivePath: optional(pathArg),
            sizeBytes: number({ min: 0 }),
            contentType: optional(string({ max: 1_000 })),
          }),
          { max: MAX_DEVICE_FILES_PER_RECORD },
        ),
      }),
      handler: recordDeviceFiles,
    },
    "drive.locateDeviceFiles": {
      scope: "owner",
      parse: object({
        paths: array(string({ min: 1, max: MAX_DEVICE_FILE_SOURCE_CHARS }), {
          max: DEVICE_FILE_COPY_LIMITS.maxLocatePaths,
        }),
      }),
      handler: (ctx: OwnerContext, args: { paths: string[] }) => locateDeviceFiles(ctx.db, args),
    },
  },
  views: {
    "drive.files": {
      parse: object({
        prefix: optional(string({ max: 4_000 })),
        limit: optional(number({ min: 1, max: 100_000 })),
      }),
      read: (ctx, args) => listFiles(ctx.db, PERSONAL_DRIVE_SPACE, args),
    },
    "drive.versions": {
      parse: object({
        paths: array(string({ min: 1, max: 4_000 }), { max: DRIVE_VERSIONS_MAX_PATHS }),
      }),
      read: (ctx, args) => fileVersions(ctx.db, PERSONAL_DRIVE_SPACE, args.paths),
    },
    "drive.trash": {
      parse: object({ limit: optional(number({ min: 1, max: TRASH_LIST_MAX })) }),
      read: (ctx, args) => listTrash(ctx.db, PERSONAL_DRIVE_SPACE, args),
    },
  },
  internal: {
    "drive.usage": (ctx: OwnerContext) => {
      const { plan, unlimited } = billingPlan(ctx);
      return { ...usage(ctx.db), plan, unlimited, quota: unlimited ? UNLIMITED_QUOTA : planQuota(plan) };
    },
    "drive.list": (ctx: OwnerContext, raw: unknown) => {
      const input = record(raw);
      const limit = finiteNumber(input.limit);
      return listPage(
        ctx.db,
        spaceOf(ctx),
        {
          ...(typeof input.prefix === "string" ? { prefix: input.prefix.slice(0, 4_000) } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(typeof input.after === "string" ? { after: input.after.slice(0, 4_000) } : {}),
          ...(input.order === "path" ? { order: "path" as const } : {}),
        },
        1,
      );
    },
    "drive.fileUrl": (ctx: OwnerContext, raw: unknown) => {
      const input = record(raw);
      if (typeof input.path !== "string") throw invalid("A drive path is required.");
      return fileUrl(ctx, { path: input.path });
    },
    // The cloud drive tool's delete, deleted and restore (cloud-drive-tool.ts).
    "drive.moveToTrash": async (ctx: OwnerContext, raw: unknown) => {
      const input = record(raw);
      const paths = stringList(input.paths).slice(0, DRIVE_TRASH_MAX_ITEMS);
      if (paths.length === 0) throw invalid("A delete names at least one drive path.");
      // The same compare-and-delete as the public call, so a guarded delete is never run unguarded.
      if (input.expectedUpdatedAt !== undefined) {
        const expected = finiteNumber(input.expectedUpdatedAt);
        if (expected === undefined) throw invalid("expectedUpdatedAt must be a number.");
        return moveToTrash(ctx, paths, true, expected);
      }
      return moveToTrash(ctx, paths);
    },
    "drive.trash": (ctx: OwnerContext, raw: unknown) => {
      const limit = finiteNumber(record(raw).limit);
      return listTrash(ctx.db, spaceOf(ctx), limit !== undefined ? { limit } : {});
    },
    "drive.restore": (ctx: OwnerContext, raw: unknown) => {
      const ids = stringList(record(raw).ids).slice(0, DRIVE_TRASH_MAX_ITEMS);
      if (ids.length === 0) throw invalid("A restore names at least one Recently deleted entry.");
      return restoreEntries(ctx, ids);
    },
    "drive.turnFiles": turnFiles,
    "drive.turnStage": turnStage,
    "drive.turnDelete": turnDelete,
    "drive.turnStat": (ctx: OwnerContext, raw: unknown) => turnStat(ctx.db, spaceOf(ctx), raw),
    "drive.turnList": (ctx: OwnerContext, raw: unknown) => turnList(ctx.db, spaceOf(ctx), raw),
    "drive.turnRead": turnRead,
    "drive.turnTree": (ctx: OwnerContext, raw: unknown) =>
      record(raw).flat === true ? turnSubtree(ctx.db, spaceOf(ctx), record(raw)) : turnTree(ctx.db, spaceOf(ctx), raw),
    "drive.turnLocate": turnLocate,
    "drive.turnSync": turnSync,
    "drive.turnAttachments": turnAttachments,
    "drive.signImages": signImages,
    "drive.adoptCrewSpace": (ctx: OwnerContext) => {
      if (!ctx.crew) throw invalid("drive.adoptCrewSpace runs for a Crew workspace.");
      return adoptCrewSpace(ctx, ctx.crew);
    },
  },
  jobs: {
    [DRIVE_CLEANUP_JOB]: { run: (ctx: OwnerContext) => runCleanup(ctx) },
    [DRIVE_PRUNE_JOB]: { run: (ctx: OwnerContext) => pruneTombstones(ctx) },
    [DRIVE_TRASH_JOB]: { run: (ctx: OwnerContext) => runTrashPurge(ctx) },
    [DRIVE_TRANSFERS_JOB]: { run: (ctx: OwnerContext) => runTransferExpiry(ctx) },
    [DRIVE_MARK_DEVICE_COPIES_JOB]: { run: (ctx: OwnerContext, payload: unknown) => runMarkDeviceCopies(ctx, payload) },
  },
  purge: (ctx: OwnerContext) => purgeDrive(ctx),
} satisfies OwnerDomain;

