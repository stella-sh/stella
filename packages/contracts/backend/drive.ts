import type { PagePreviewShape } from "../page-preview.js";

export type DriveFile = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  source: string;
  createdAt: number;
  updatedAt: number;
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
};

export type DriveCalls = {
  "drive.prepareUpload": {
    args: { path: string; sizeBytes: number; contentType?: string; sendWithoutSavingIfFull?: boolean; ifAbsent?: boolean };
    result: { path: string; uploadId: string; uploadUrl: string; contentType: string; savedToDrive?: false };
  };
  "drive.finalizeUpload": {
    args: { path: string; uploadId: string; contentType?: string; source?: string; ifAbsent?: boolean; expectedUpdatedAt?: number };
    result: DriveFinalizeResult;
  };
  "drive.fileUrl": {
    args: { path: string };
    result: DriveFileUrl;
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
    args: { path: string };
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
    };
    result: { entries: DriveTrashEntry[]; missing: string[] };
  };
  "drive.restore": {
    args: { ids: string[] };
    result: DriveRestoreResult;
  };
  "drive.deleteForever": {
    args: { ids?: string[]; all?: boolean };
    result: { deleted: number };
  };
  "drive.list": {
    args: { prefix?: string; limit?: number; after?: string; order?: "path" };
    result: { files: DriveFile[]; more?: boolean };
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
  "drive.storage": {
    args: Record<string, never>;
    result: { fileCount: number; totalBytes: number; sentBytes: number; quota: { totalBytes: number; maxFileBytes: number } };
  };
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
