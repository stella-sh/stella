import { backendClient } from "@/platform/backend/backend-client";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { pickDeviceFileLocation } from "@stella/contracts/device-files";
import { putSignedUpload } from "@stella/contracts/request-deadline";
import { uploadDriveFile } from "@stella/contracts/backend/drive-upload";
import { uiState } from "@/platform/ui-state";
import { driveFileLink } from "./CloudFileSource";
import { translateNow } from "@/shared/i18n";

const isControlCharacter = (char: string): boolean => {
  const code = char.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
};

const nameOf = (filePath: string): string =>
  Array.from(filePath.split(/[\\/]/).pop() ?? "", (char) =>
    isControlCharacter(char) ? "-" : char,
  ).join("") || "file";

const sharedDrivePath = (name: string): string =>
  `shared/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID().slice(0, 8)}/${name}`;

const drivePathFor = async (filePath: string, blob: Blob | null): Promise<string> => {
  const direct = driveLinkPath(filePath);
  if (direct) return direct;
  const { files } = await backendClient.call("drive.locateDeviceFiles", {
    paths: [filePath],
  });
  const located = pickDeviceFileLocation(files, filePath)?.drivePath;
  if (located) return located;
  if (!blob) throw new Error(translateNow("cloudDrive.share.notInDrive"));
  return await uploadSharedCopy(filePath, blob);
};

const uploadSharedCopy = async (filePath: string, blob: Blob): Promise<string> => {
  const name = nameOf(filePath);
  const contentType = attachmentContentType({ declared: blob.type, name });
  const finalized = await uploadDriveFile(
    backendClient,
    { path: sharedDrivePath(name), sizeBytes: blob.size, contentType, finalizeContentType: contentType, source: "share" },
    async (prepared) => {
      const put = await putSignedUpload({
        url: prepared.uploadUrl,
        body: blob,
        contentType: prepared.contentType,
      });
      if (!put.ok) throw new Error(translateNow("cloudDrive.uploadFailedStatus", { status: put.status }));
    },
    { nextPath: () => sharedDrivePath(name) },
  );
  return finalized.path;
};

export type SharedFile = { url: string; slug: string; path: string };

export const shareDriveFile = async (drivePath: string): Promise<SharedFile> => {
  const link = await backendClient.call("shares.shareFile", { path: drivePath });
  return { url: link.url, slug: link.slug, path: drivePath };
};

const remember = async (key: string, shared: Promise<SharedFile>): Promise<SharedFile> => {
  const file = await shared;
  rememberSharedCopy(key, file.path);
  return file;
};

/** A paired computer's Drive file is shared as a copy uploaded to this account's `shared/` folder. */
export const sharePeerDriveFile = async (drivePath: string, owner: string): Promise<SharedFile> =>
  remember(`peer:${owner}:${drivePath.replaceAll("\\", "/").split("/").filter(Boolean).join("/")}`, (async () => {
    const { url } = await driveFileLink(drivePath, owner);
    const response = await fetch(url);
    if (!response.ok) throw new Error(translateNow("cloudDrive.share.peerReadFailed"));
    return await shareDriveFile(await uploadSharedCopy(drivePath, await response.blob()));
  })());

const readFileBlob = async (path: string): Promise<Blob | null> => {
  const read = await window.desktop?.display?.readFile?.(path, { conversationId: null });
  if (!read || read.missing) return null;
  const bytes = read.bytes;
  const part = bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
  return new Blob([part], { type: read.mimeType || "application/octet-stream" });
};

/** A file on this computer is shared from its Drive copy when it has one, else from a copy uploaded to `shared/`. */
export const shareLocalFile = async (filePath: string): Promise<SharedFile> => {
  const direct = driveLinkPath(filePath);
  if (direct) return await shareDriveFile(direct);
  return await remember(
    `local:${filePath}`,
    drivePathFor(filePath, null)
      .catch(async () => drivePathFor(filePath, await readFileBlob(filePath)))
      .then(shareDriveFile),
  );
};

// Which Drive file each shared copy went to, so the Share menu knows the copy's link is live.
const COPIES_KEY = "stella:sharedFileCopies";
const MAX_COPIES = 300;

const readCopies = (): Record<string, string> => {
  try {
    const parsed = JSON.parse(uiState.getItem(COPIES_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
};

const writeCopies = (copies: Record<string, string>): void => {
  const entries = Object.entries(copies).slice(-MAX_COPIES);
  if (entries.length === 0) uiState.removeItem(COPIES_KEY);
  else uiState.setItem(COPIES_KEY, JSON.stringify(Object.fromEntries(entries)));
};

export const rememberedSharedCopy = (key: string): string | null => {
  const path = readCopies()[key];
  return typeof path === "string" ? path : null;
};

const rememberSharedCopy = (key: string, path: string): void => {
  const copies = readCopies();
  delete copies[key];
  copies[key] = path;
  writeCopies(copies);
};

export const forgetSharedCopy = (key: string): void => {
  const copies = readCopies();
  if (!(key in copies)) return;
  delete copies[key];
  writeCopies(copies);
};