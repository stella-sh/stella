export const DEVICE_FILE_COPY_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  maxFilesPerMessage: 20,
  maxLocatePaths: 50,
} as const;

import { fileKinds } from "./file-categories.js";

export const DEVICE_FILES_DRIVE_FOLDER = "Devices";

/**
 * Where the copy of a linked file a person wouldn't open goes (a log, code, data, an archive, a
 * folder's manifest): a hidden dot folder, so it stays out of Files, Search and the phone on every
 * device, while the reply's link still opens it from the Drive. Pictures, video, audio, documents,
 * pages and 3D models stay under DEVICE_FILES_DRIVE_FOLDER, listed as the user's. Copies a computer
 * saved under DEVICE_FILES_DRIVE_FOLDER before this (or saves there still, on an older version) keep
 * their path; the owner store leaves them out of listings once a device-file record proves them a copy.
 */
export const HIDDEN_DEVICE_FILES_DRIVE_FOLDER = ".devices";

/** True when a person opens this kind of file (the Files list's everyday kinds), by its name and content type. */
export const isPersonFacingFile = (fileName: string, contentType?: string | null): boolean =>
  fileKinds([{ name: fileName, folder: null, contentType: contentType ?? null }])[0]!.everyday;

const MAX_SEGMENT_CHARS = 120;

export const friendlyDeviceName = (name: string | null | undefined): string => {
  const trimmed = (name ?? "").trim().replace(/\.(local|localdomain|lan|home)$/i, "");
  return trimmed || "another computer";
};

const driveSegment = (value: string, fallback: string): string => {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f/\\]/g, "-")
    .replace(/^\.+$/, "")
    .trim()
    .slice(0, MAX_SEGMENT_CHARS);
  return cleaned || fallback;
};

const DEVICE_FILE_COPY_DIGEST_CHARS = 12;

/**
 * What a computer's Drive copy of one of its files is keyed by: `sourceDigest`
 * is the SHA-256 hex of this text, and its first characters name the copy's
 * folder, so the computer that owns the file can tell its own copies apart.
 */
export const deviceFileCopyDigestInput = (deviceId: string, sourcePath: string): string =>
  `${deviceId}\0${sourcePath}`;

/** The folder segment `deviceFileCopyDrivePath` makes from a `sourceDigest`. */
export const deviceFileCopyDigestFolder = (sourceDigest: string): string =>
  driveSegment(sourceDigest.slice(0, DEVICE_FILE_COPY_DIGEST_CHARS), "file");

const isDeviceCopyFolder = (segment: string | undefined): boolean =>
  segment === DEVICE_FILES_DRIVE_FOLDER || segment === HIDDEN_DEVICE_FILES_DRIVE_FOLDER;

/** The digest folder of a computer's Drive copy (`Devices/<computer>/<digest>/<name>` or its hidden `.devices/…` twin), or null for any other Drive path. */
export const deviceFileCopyDigestFolderOf = (drivePath: string): string | null => {
  const segments = drivePath.replace(/^\/+/, "").split("/");
  return segments.length === 4 && isDeviceCopyFolder(segments[0]) ? segments[2] || null : null;
};


export const deviceFileCopyDrivePath = (args: {
  deviceName: string;
  sourceDigest: string;
  fileName: string;
  contentType?: string | null;
}): string =>
  [
    isPersonFacingFile(args.fileName, args.contentType) ? DEVICE_FILES_DRIVE_FOLDER : HIDDEN_DEVICE_FILES_DRIVE_FOLDER,
    driveSegment(friendlyDeviceName(args.deviceName), "computer"),
    deviceFileCopyDigestFolder(args.sourceDigest),
    driveSegment(args.fileName, "file"),
  ].join("/");

export type DeviceFileCandidate = {
  sourcePath: string;
  deviceId: string;
  drivePath: string | null;
  updatedAt: number;
};

export const pickDeviceFileLocation = <T extends DeviceFileCandidate>(
  candidates: readonly T[],
  sourcePath: string,
  readerDeviceId?: string | null,
): T | null => {
  const matching = candidates
    .filter((candidate) => candidate.sourcePath === sourcePath)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const elsewhere = matching.filter(
    (candidate) => candidate.deviceId !== readerDeviceId,
  );
  return elsewhere[0] ?? matching[0] ?? null;
};

export type DeviceFileSource =
  | { kind: "local" }
  | { kind: "drive"; deviceName: string }
  | { kind: "device"; deviceName: string }
  | { kind: "elsewhere"; deviceName: string; oversized: boolean }
  | { kind: "missing" }
  | { kind: "unshared" }
  | { kind: "unreachable"; message: string };

export type DeviceFileMissingReason = "deleted" | "unshared";

export type DeviceFileNoun = "file" | "video" | "audio file";

const fileNameOf = (filePath: string): string =>
  filePath.split(/[\\/]/).pop() || filePath;

const COPY_LIMIT_MB = Math.round(DEVICE_FILE_COPY_LIMITS.maxFileBytes / (1024 * 1024));

export const deviceFileElsewhereMessage = (
  deviceName: string,
  options: { noun?: DeviceFileNoun; oversized?: boolean } = {},
): string => {
  const device = friendlyDeviceName(deviceName);
  const noun = options.noun ?? "file";
  return options.oversized
    ? `This ${noun} is on ${device}, which isn't online. It's over ${COPY_LIMIT_MB} MB, too large for a copy in your Drive, so open Stella on ${device} to see it.`
    : `This ${noun} is on ${device}, which isn't online. Open Stella on ${device} to see it here.`;
};

export const deviceFileMissingMessage = (
  reason: DeviceFileMissingReason | undefined,
  filePath: string,
  noun: DeviceFileNoun = "file",
): string =>
  reason === "unshared"
    ? `This ${noun} isn't on this computer or on any of your other computers that are online, and no copy of it is in your Drive.`
    : `File no longer available — ${fileNameOf(filePath)} was moved or deleted.`;

export const localPathNotFoundMessage = (
  filePath: string,
  wasOnThisComputer: boolean,
): string =>
  wasOnThisComputer
    ? `${fileNameOf(filePath)} is no longer on this computer. It was moved or deleted.`
    : `${fileNameOf(filePath)} isn't on this computer. It may be on another of your computers.`;

export const deviceFileNoPreviewMessage = (filePath: string, deviceName: string): string => {
  const device = friendlyDeviceName(deviceName);
  return `${fileNameOf(filePath)} is on ${device}. Stella can't preview this kind of file, so open it on ${device}.`;
};

export const deviceFileUnavailableMessage = (
  source: DeviceFileSource | null,
  filePath: string,
  noun: DeviceFileNoun = "file",
): string => {
  switch (source?.kind) {
    case "missing":
      return deviceFileMissingMessage("deleted", filePath, noun);
    case "unshared":
      return deviceFileMissingMessage("unshared", filePath, noun);
    case "elsewhere":
      return deviceFileElsewhereMessage(source.deviceName, {
        noun,
        oversized: source.oversized,
      });
    case "unreachable":
      return source.message;
    default:
      return `Couldn't open ${fileNameOf(filePath)}.`;
  }
};
