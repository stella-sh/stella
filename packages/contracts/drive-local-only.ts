/**
 * Drive files too large for the plan. A file in a computer's Drive folder over the plan's per-file limit never goes to
 * the cloud: it stays on that computer, and other devices stream it from there over Stella's file relay (the live path
 * linked files use) while that computer is online. The computer keeps a small record of such files, in the Drive's
 * internal namespace, one per computer, so every device can list them and say why they are only there.
 */
import { isHiddenDrivePath, STELLA_INTERNAL_DRIVE_ROOT } from "./drive-hidden-paths";
import { isLinkedFilePath } from "./device-files";

/** One record per computer: `<root>/<16 hex of sha256(deviceId)>.json`. */
export const DRIVE_LOCAL_ONLY_ROOT = `${STELLA_INTERNAL_DRIVE_ROOT}/local-only`;
export const DRIVE_LOCAL_ONLY_MAX_FILES = 500;
export const DRIVE_LOCAL_ONLY_MAX_BYTES = 256 * 1024;

export type DriveLocalOnlyFile = {
  /** Where it is in the Drive. */
  path: string;
  sizeBytes: number;
  contentType: string;
  modifiedAt: number;
  /** The computer's live link for it (opened with drive.fileUrl), absent while it isn't registered yet. */
  linkedPath?: string;
};

export type DriveLocalOnlyRecord = {
  v: 1;
  deviceId: string;
  deviceName: string;
  /** The plan's per-file limit these files are over, when the computer knew it. */
  limitBytes?: number;
  updatedAt: number;
  files: DriveLocalOnlyFile[];
};

export const isDriveLocalOnlyRecordPath = (drivePath: string): boolean =>
  drivePath.startsWith(`${DRIVE_LOCAL_ONLY_ROOT}/`) && /^[a-f0-9]{16}\.json$/.test(drivePath.slice(DRIVE_LOCAL_ONLY_ROOT.length + 1));

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** The record's text as written by a computer, or null when it isn't one. Entries that don't parse are dropped. */
export const parseDriveLocalOnlyRecord = (raw: string): DriveLocalOnlyRecord | null => {
  if (raw.length > DRIVE_LOCAL_ONLY_MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const deviceId = text(record.deviceId, 256);
  if (record.v !== 1 || !deviceId || !Array.isArray(record.files)) return null;
  const files: DriveLocalOnlyFile[] = [];
  for (const entry of record.files.slice(0, DRIVE_LOCAL_ONLY_MAX_FILES)) {
    if (!entry || typeof entry !== "object") continue;
    const file = entry as Record<string, unknown>;
    const path = text(file.path, 4_000);
    const sizeBytes = count(file.sizeBytes);
    const modifiedAt = count(file.modifiedAt);
    if (!path || isHiddenDrivePath(path) || path.startsWith("/") || sizeBytes === null || modifiedAt === null) continue;
    const linkedPath = text(file.linkedPath, 4_000);
    files.push({
      path,
      sizeBytes,
      contentType: text(file.contentType, 200) ?? "application/octet-stream",
      modifiedAt,
      ...(linkedPath && isLinkedFilePath(linkedPath) ? { linkedPath } : {}),
    });
  }
  const limitBytes = count(record.limitBytes);
  return {
    v: 1,
    deviceId,
    deviceName: text(record.deviceName, 200) ?? "",
    ...(limitBytes ? { limitBytes } : {}),
    updatedAt: count(record.updatedAt) ?? 0,
    files,
  };
};

const MB = 1024 * 1024;
/** "500 MB", "2 GB": how the plan's limit reads in a sentence. */
export const formatDriveFileLimit = (bytes: number): string =>
  bytes >= 1024 * MB ? `${Math.round((bytes / (1024 * MB)) * 10) / 10} GB` : `${Math.round(bytes / MB)} MB`;

/** Whether an upload was refused because the file is over the plan's per-file limit (not because the Drive is full). */
export const isDriveFileTooLargeError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const { reason, message } = error as { reason?: unknown; message?: unknown };
  if (reason === "file_too_large" || reason === "file_too_large_replacing") return true;
  return reason === "quota_exceeded" && typeof message === "string" && /per-file limit/i.test(message);
};