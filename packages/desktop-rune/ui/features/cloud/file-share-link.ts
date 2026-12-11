import { backendClient } from "@/platform/backend/backend-client";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { pickDeviceFileLocation } from "@stella/contracts/device-files";
import { putSignedUpload } from "@stella/contracts/request-deadline";
import { uploadDriveFile } from "@stella/contracts/backend/drive-upload";
import { driveFileLink } from "./CloudFileSource";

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
  if (!blob) throw new Error("This file isn't in your Drive yet.");
  return await uploadSharedCopy(filePath, blob);
};

const uploadSharedCopy = async (filePath: string, blob: Blob): Promise<string> => {
  const name = nameOf(filePath);
  const contentType = attachmentContentType({ declared: blob.type, name });
  // A new copy to share: a path taken meanwhile means another one, never sharing that other file.
  const finalized = await uploadDriveFile(
    backendClient,
    { path: sharedDrivePath(name), sizeBytes: blob.size, contentType, finalizeContentType: contentType, source: "share" },
    async (prepared) => {
      const put = await putSignedUpload({
        url: prepared.uploadUrl,
        body: blob,
        contentType: prepared.contentType,
      });
      if (!put.ok) throw new Error(`Upload failed (${put.status}).`);
    },
    { nextPath: () => sharedDrivePath(name) },
  );
  return finalized.path;
};

export const publicDriveLink = async (drivePath: string): Promise<string> => {
  const link = await backendClient.call("shares.shareFile", { path: drivePath });
  return link.url;
};

/**
 * A public link to a paired computer's Drive file. That file lives in the other computer's Drive, so its
 * path names nothing (or a different file) in this account's: its bytes, read from that computer, are shared
 * as a new copy.
 */
export const publicPeerDriveLink = async (drivePath: string, owner: string): Promise<string> => {
  const { url } = await driveFileLink(drivePath, owner);
  const response = await fetch(url);
  if (!response.ok) throw new Error("Couldn't read this file from the computer it's on.");
  return await publicDriveLink(await uploadSharedCopy(drivePath, await response.blob()));
};

export const publicFileLink = async (
  filePath: string,
  blob: Blob | null,
): Promise<string> => publicDriveLink(await drivePathFor(filePath, blob));
