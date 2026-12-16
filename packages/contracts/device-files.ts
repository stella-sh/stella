export const DEVICE_FILE_COPY_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  maxFilesPerMessage: 20,
  maxLocatePaths: 50,
} as const;

import { fileKinds } from "./file-categories.js";

export const DEVICE_FILES_DRIVE_FOLDER = "Devices";

export const HIDDEN_DEVICE_FILES_DRIVE_FOLDER = ".devices";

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

export const deviceFileCopyDigestInput = (deviceId: string, sourcePath: string): string =>
  `${deviceId}\0${sourcePath}`;

/** Owner-store lookup key, not a file or a grant. Only the exact source registered
 * by a publisher can satisfy one; a View never needs the local directory name. */
export const deviceFileLinkedPath = (digest: string, sourcePath: string): string =>
  `.linked/${digest}/${sourcePath.slice(Math.max(sourcePath.lastIndexOf("/"), sourcePath.lastIndexOf("\\")) + 1)}`;

/** Decoded Drive paths only. No other private namespace is a View media source. */
export const isLinkedFilePath = (path: string): boolean =>
  /^\.linked\/[a-f0-9]{64}\/[^.\/\\\u0000-\u001f\u007f][^\/\\\u0000-\u001f\u007f]*$/u.test(path);

export const deviceFileCopyDigestFolder = (sourceDigest: string): string =>
  driveSegment(sourceDigest.slice(0, DEVICE_FILE_COPY_DIGEST_CHARS), "file");

const isDeviceCopyFolder = (segment: string | undefined): boolean =>
  segment === DEVICE_FILES_DRIVE_FOLDER || segment === HIDDEN_DEVICE_FILES_DRIVE_FOLDER;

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

type DeviceFileTranslate = (key: string, params?: Record<string, string | number>) => string;

const NOUN_KEYS: Record<DeviceFileNoun, string> = { file: "file", video: "video", "audio file": "audio" };

export const friendlyDeviceNameText = (name: string | null | undefined, t: DeviceFileTranslate): string => {
  const trimmed = (name ?? "").trim().replace(/\.(local|localdomain|lan|home)$/i, "");
  return trimmed || t("deviceFiles.anotherComputer");
};

export const deviceFileElsewhereText = (
  deviceName: string,
  t: DeviceFileTranslate,
  options: { noun?: DeviceFileNoun; oversized?: boolean } = {},
): string => {
  const device = friendlyDeviceNameText(deviceName, t);
  const noun = NOUN_KEYS[options.noun ?? "file"];
  return options.oversized
    ? t(`deviceFiles.elsewhereOversized.${noun}`, { device, limit: COPY_LIMIT_MB })
    : t(`deviceFiles.elsewhere.${noun}`, { device });
};

export const deviceFileMissingText = (
  reason: DeviceFileMissingReason | undefined,
  filePath: string,
  t: DeviceFileTranslate,
  noun: DeviceFileNoun = "file",
): string =>
  reason === "unshared"
    ? t(`deviceFiles.unshared.${NOUN_KEYS[noun]}`)
    : t("deviceFiles.deleted", { name: fileNameOf(filePath) });

export const localPathNotFoundText = (filePath: string, wasOnThisComputer: boolean, t: DeviceFileTranslate): string =>
  t(wasOnThisComputer ? "deviceFiles.goneFromHere" : "deviceFiles.notHere", { name: fileNameOf(filePath) });

export const deviceFileNoPreviewText = (filePath: string, deviceName: string, t: DeviceFileTranslate): string =>
  t("deviceFiles.noPreview", { name: fileNameOf(filePath), device: friendlyDeviceNameText(deviceName, t) });

export const deviceFileUnavailableText = (
  source: DeviceFileSource | null,
  filePath: string,
  t: DeviceFileTranslate,
  noun: DeviceFileNoun = "file",
): string => {
  switch (source?.kind) {
    case "missing":
      return deviceFileMissingText("deleted", filePath, t, noun);
    case "unshared":
      return deviceFileMissingText("unshared", filePath, t, noun);
    case "elsewhere":
      return deviceFileElsewhereText(source.deviceName, t, { noun, oversized: source.oversized });
    case "unreachable":
      return source.message;
    default:
      return t("deviceFiles.couldntOpen", { name: fileNameOf(filePath) });
  }
};
