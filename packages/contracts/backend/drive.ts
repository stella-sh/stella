import type { PagePreviewShape } from "../page-preview.js";

export type DriveFile = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  source: string;
  createdAt: number;
  updatedAt: number;
  /** Names exactly these bytes in storage: a move keeps it, a new upload changes it (absent from older servers). */
  version?: string;
};

export type DriveFileRecord = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  updatedAt: number;
};

export type DriveFinalizeResult = DriveFileRecord & { keptExisting?: true };

export type DriveFileUrl = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  url: string;
  expiresAt: number;
  version: string;
  /** The revision stamp of exactly the bytes the url serves (absent from servers before it was added). */
  updatedAt?: number;
};

export type DrivePagePreview = {
  path: string;
  version: string;
  url: string;
  expiresAt: number;
};

export type DriveFileVersions = Record<string, string | null>;

export const DRIVE_VERSIONS_MAX_PATHS = 200;

export const driveBatchKey = (key: string): string => `r:${key}`;

export const isReceiptBatchKey = (key: string): boolean => key.startsWith("r:");

export const DRIVE_TRASH_RETENTION_DAYS = 30;
/** Most files one drive.move call may move. */
export const DRIVE_MOVE_MAX_FILES = 100;

/** One file to move to a new path, only if it is still at the revision the caller saw (expectedUpdatedAt). */
export type DriveMoveRequest = { from: string; to: string; expectedUpdatedAt?: number };

/**
 * Why a move didn't happen: missing (nothing at from), changed (from isn't at expectedUpdatedAt), taken (a file or
 * folder is already at to), not_movable (a path the Drive keeps for itself, such as transfers, can't be moved).
 */
export type DriveMoveFailure = { from: string; to: string; reason: "missing" | "changed" | "taken" | "not_movable" };
export const DRIVE_TRASH_MAX_ITEMS = 50;
export const DRIVE_MAX_FILES_PER_REPORT = 50;
/** Most files one folder compare-and-trash (drive.moveToTrash expectedFiles) may name. */
export const DRIVE_FOLDER_TRASH_MAX_FILES = 1_000;
/** Most JSON bytes of expectedFiles a caller puts in one call, under the smallest store's request cap (256 KiB local). */
export const DRIVE_FOLDER_TRASH_MAX_BYTES = 192 * 1024;

/** One file a folder compare-and-trash expects, at the revision the caller last saw. */
export type DriveExpectedFile = { path: string; updatedAt: number };

export type DriveTrashEntry = {
  id: string;
  path: string;
  name: string;
  kind: "file" | "folder";
  files: number;
  sizeBytes: number;
  contentType: string | null;
  deletedAt: number;
  purgeAt: number;
};

export type DriveTrashListing = {
  entries: DriveTrashEntry[];
  files: number;
  sizeBytes: number;
  more: boolean;
};

export type DriveRestoreResult = {
  restored: Array<{
    id: string;
    path: string;
    files: number;
    renamed: number;
  }>;
  failed: Array<{ id: string; reason: string }>;
};

export type DeviceFileLocation = {
  sourcePath: string;
  deviceId: string;
  deviceName: string;
  drivePath: string | null;
  /** Virtual owner-only path for opening the copy or, when absent, the linked original. */
  linkedPath?: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  updatedAt: number;
};

export type DeviceFileRecordInput = {
  sourcePath: string;
  drivePath?: string;
  sizeBytes: number;
  contentType?: string;
};

export const DRIVE_DIRECT_PUT_PATH = "/api/drive/put";
export const DRIVE_DIRECT_PUT_MAX_BYTES = 32 * 1024 * 1024;

export type DriveDirectPutMeta = {
  path: string;
  sizeBytes: number;
  contentType?: string;
  source?: string;
  ifAbsent?: boolean;
  expectedUpdatedAt?: number;
  sendWithoutSavingIfFull?: boolean;
  driveEpoch?: string;
};

export type DriveChangeEntry = DriveFile & {
  downloadUrl?: string;
  version?: string;
};

export type DriveChangesResult = {
  upserts: DriveChangeEntry[];
  deletions: Array<{ path: string; deletedAt: number }>;
  cursor: number;
  hasMore: boolean;
  resetRequired: boolean;
  driveEpoch?: string;
};

/**
 * `driveEpoch` names the Drive a listing describes: a new one after every "Delete data". A write that sends it back is
 * refused (CONFLICT drive_reset, nothing changed) when the Drive was erased since; one that leaves it out is taken as is.
 * Send it only when a listing gave one: older servers refuse the field, and a computer's own local Drive has none.
 */
export type DriveCalls = {
  "drive.prepareUpload": {
    args: { path: string; sizeBytes: number; contentType?: string; sendWithoutSavingIfFull?: boolean; ifAbsent?: boolean; automaticLinkedFile?: boolean; driveEpoch?: string };
    result: { path: string; uploadId: string; uploadUrl: string; contentType: string; savedToDrive?: false };
  };
  "drive.finalizeUpload": {
    args: { path: string; uploadId: string; contentType?: string; source?: string; ifAbsent?: boolean; expectedUpdatedAt?: number; driveEpoch?: string };
    result: DriveFinalizeResult;
  };
  "drive.fileUrl": {
    args: { path: string };
    result: DriveFileUrl;
  };
  "drive.usage": {
    args: Record<string, never>;
    result: { fileCount: number; totalBytes: number; quota: { totalBytes: number; maxFileBytes: number } };
  };
  "drive.fileUrls": {
    args: { paths: string[] };
    result: { files: Record<string, DriveFileUrl | null> };
  };
  "drive.changes": {
    args: { sinceUpdatedAt: number; limit?: number; includeDownloadUrls?: boolean };
    result: DriveChangesResult;
  };
  "drive.pagePreview": {
    args: { path: string; shape?: PagePreviewShape };
    result: DrivePagePreview;
  };
  "drive.delete": {
    args: { path: string; driveEpoch?: string };
    result: { deleted: boolean };
  };
  "drive.moveToTrash": {
    args: {
      paths: string[];
      exact?: boolean;
      expectedUpdatedAt?: number;
      /**
       * With one folder path ("dir/"): trash exactly these files, as one folder entry, only if every
       * one is still there at that revision (else CONFLICT drive_version_mismatch, nothing moved).
       * Files in the folder that aren't named stay where they are.
       */
      expectedFiles?: DriveExpectedFile[];
      driveEpoch?: string;
    };
    result: { entries: DriveTrashEntry[]; missing: string[] };
  };
  /**
   * Moves files to new paths in place: the same stored bytes (version) under the new path at a new revision, the old
   * path deleted without going to Recently deleted. Each move succeeds or fails on its own.
   */
  "drive.move": {
    args: { moves: DriveMoveRequest[]; driveEpoch?: string };
    result: { moved: Array<DriveFileRecord & { from: string; version: string }>; failed: DriveMoveFailure[] };
  };
  "drive.restore": {
    args: { ids: string[]; driveEpoch?: string };
    result: DriveRestoreResult;
  };
  "drive.deleteForever": {
    args: { ids?: string[]; all?: boolean; driveEpoch?: string };
    result: { deleted: number };
  };
  "drive.list": {
    args: { prefix?: string; limit?: number; after?: string; order?: "path" };
    result: { files: DriveFile[]; more?: boolean; driveEpoch?: string };
  };
  "drive.recordDeviceFiles": {
    args: { deviceId: string; deviceName?: string; files: DeviceFileRecordInput[] };
    result: { recorded: number };
  };
  "drive.locateDeviceFiles": {
    args: { paths: string[]; deviceId?: string };
    result: { files: DeviceFileLocation[] };
  };
};

export type DriveViews = {
  "drive.files": {
    args: { prefix?: string; limit?: number };
    result: DriveFile[];
  };
  "drive.versions": {
    args: { paths: string[] };
    result: DriveFileVersions;
  };
  "drive.trash": {
    args: { limit?: number };
    result: DriveTrashListing;
  };
};
