export const DEVICE_FILE_COPY_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  maxFilesPerMessage: 20,
  maxLocatePaths: 50,
} as const;

export const DEVICE_FILES_DRIVE_FOLDER = "Devices";
export const HIDDEN_DEVICE_FILES_DRIVE_FOLDER = ".devices";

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

/** The digest folder of a computer's Drive copy (`Devices/<computer>/<digest>/<name>`), or null for any other Drive path. */
export const deviceFileCopyDigestFolderOf = (drivePath: string): string | null => {
  const segments = drivePath.replace(/^\/+/, "").split("/");
  return segments.length === 4 && segments[0] === DEVICE_FILES_DRIVE_FOLDER ? segments[2] || null : null;
};

export const deviceFileCopyDrivePath = (args: {
  deviceName: string;
  sourceDigest: string;
  fileName: string;
}): string =>
  [
    DEVICE_FILES_DRIVE_FOLDER,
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

/** Owner-store lookup key, not a file or a grant. Only the exact source registered
 * by a publisher can satisfy one; a View never needs the local directory name. */
export const deviceFileLinkedPath = (digest: string, sourcePath: string): string =>
  `.linked/${digest}/${sourcePath.slice(Math.max(sourcePath.lastIndexOf("/"), sourcePath.lastIndexOf("\\")) + 1)}`;

/** Decoded Drive paths only. No other private namespace is a View media source. */
export const isLinkedFilePath = (path: string): boolean =>
  /^\.linked\/[a-f0-9]{64}\/[^.\/\\\u0000-\u001f\u007f][^\/\\\u0000-\u001f\u007f]*$/u.test(path);
