/** Most files one folder compare-and-trash (drive.moveToTrash expectedFiles) may name. */
export const DRIVE_FOLDER_TRASH_MAX_FILES = 1_000;
/** Most JSON bytes of expectedFiles a caller puts in one call, under the smallest store's request cap (256 KiB local). */
export const DRIVE_FOLDER_TRASH_MAX_BYTES = 192 * 1024;

/** One file a folder compare-and-trash expects, at the revision the caller last saw. */
export type DriveExpectedFile = { path: string; updatedAt: number };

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
};

export type DrivePagePreview = {
  path: string;
  version: string;
  url: string;
  expiresAt: number;
};

export type DriveFileVersions = Record<string, string | null>;

export const DRIVE_VERSIONS_MAX_PATHS = 200;

/**
 * A produced-files batch key from a writer that keeps write receipts. Keys without it come from
 * writers older than receipts, whose retry can't be told from a new batch once that batch's file was
 * deleted, so the store never commits one it holds no receipt or legacy key for.
 */
export const driveBatchKey = (key: string): string => `r:${key}`;

export const isReceiptBatchKey = (key: string): boolean => key.startsWith("r:");

/** How long a deleted Drive file stays in Recently deleted before it is gone for good. */
export const DRIVE_TRASH_RETENTION_DAYS = 30;
/** The most files or folders one delete, restore or delete-forever names. */
export const DRIVE_TRASH_MAX_ITEMS = 50;

/**
 * One thing the owner deleted from Drive, kept in Recently deleted until `purgeAt`: a file, or a
 * folder with every file that was under it. It no longer counts toward the Drive's storage, and its
 * share links stopped working when it was deleted.
 */
export type DriveTrashEntry = {
  id: string;
  /** Where it was: the file's path, or the folder's (no trailing slash). */
  path: string;
  name: string;
  kind: "file" | "folder";
  /** The files it holds (1 for a file). */
  files: number;
  sizeBytes: number;
  /** A file's content type; null for a folder. */
  contentType: string | null;
  deletedAt: number;
  purgeAt: number;
};

export type DriveTrashListing = {
  entries: DriveTrashEntry[];
  /** Everything in Recently deleted, past this page too. */
  files: number;
  sizeBytes: number;
  more: boolean;
};

export type DriveRestoreResult = {
  restored: Array<{
    id: string;
    /** Where it is again: its old path, unless a file had taken that place. */
    path: string;
    files: number;
    /** Files put back under a new name because another file now holds their old path. */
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

export type DriveCalls = {
  "drive.prepareUpload": {
    /**
     * sendWithoutSavingIfFull: a chat image the full Drive can't take is
     * staged for the model instead, under a server-chosen path in
     * UNSAVED_ATTACHMENT_ROOT (result savedToDrive false). Finalize it the same way.
     *
     * ifAbsent: create-only, kept with the upload so its finalize is create-only
     * whatever it sends. An upload prepared while its path is empty is
     * create-only too: a file that appears at the path before it finalizes stays
     * (finalize answers keptExisting). Servers that predate this refuse the
     * argument, so a client that needs it fails closed against them.
     */
    args: { path: string; sizeBytes: number; contentType?: string; sendWithoutSavingIfFull?: boolean; ifAbsent?: boolean };
    result: { path: string; uploadId: string; uploadUrl: string; contentType: string; savedToDrive?: false };
  };
  "drive.finalizeUpload": {
    /**
     * ifAbsent: create-only. When the path already holds another file at the
     * final commit, that file stays, this upload is discarded, and the result
     * is the kept file with keptExisting true. An upload prepared create-only
     * (see drive.prepareUpload) finalizes this way even without it.
     */
    args: { path: string; uploadId: string; contentType?: string; source?: string; ifAbsent?: boolean };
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
  "drive.pagePreview": {
    args: { path: string; shape?: PagePreviewShape };
    result: DrivePagePreview;
  };
  /** One file a view removes (`stella.removeFile`): to Recently deleted, like any other delete. */
  "drive.delete": {
    args: { path: string };
    result: { deleted: boolean };
  };
  /**
   * Deletes files and folders (each path a file, or a folder: every file under `path/`) into
   * Recently deleted. `missing` names paths that held nothing.
   */
  "drive.moveToTrash": {
    /**
     * A path ending in `/` is a folder (everything under it). Otherwise, with `exact` the path is
     * a file only; without it, a file, else a folder of that name.
     *
     * `expectedUpdatedAt`: atomic compare-and-trash for a single file path (no trailing `/`).
     * The server checks `updatedAt === expectedUpdatedAt` in the same atomic step and rejects a
     * mismatch with `CONFLICT` (`drive_version_mismatch`). Older servers without this field reject
     * it with `BAD_REQUEST` and delete nothing (fail-closed).
     */
    args: { paths: string[]; exact?: boolean; expectedUpdatedAt?: number; expectedFiles?: DriveExpectedFile[] };
    result: { entries: DriveTrashEntry[]; missing: string[] };
  };
  /** Puts Recently deleted entries back where they were. */
  "drive.restore": {
    args: { ids: string[] };
    result: DriveRestoreResult;
  };
  /** Removes Recently deleted entries for good: the named ones, or everything with `all`. */
  "drive.deleteForever": {
    args: { ids?: string[]; all?: boolean };
    result: { deleted: number };
  };
  "drive.list": {
    /** `after`: with a prefix, the paths past it: the last path of the page before, or a folder path ending in `/`, whose files it skips. */
    args: { prefix?: string; limit?: number; after?: string };
    /** `more`: files past this page (a backend from before it was added leaves it out). */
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
  "drive.files": {
    args: { prefix?: string; limit?: number };
    result: DriveFile[];
  };
  "drive.versions": {
    args: { paths: string[] };
    result: DriveFileVersions;
  };
  /** Recently deleted, newest first. */
  "drive.trash": {
    args: { limit?: number };
    result: DriveTrashListing;
  };
};
