import { backendClient } from "@/platform/backend/backend-client";
import { deviceFileElsewhereMessage } from "@stella/contracts/device-files";
import { locateReplyFile } from "@/features/cloud/device-file-copy";
import { remoteConversations } from "@stella/contracts/remote-conversations";
import { setPhoneFileSaver, type PhoneSaveResult, type PhoneSaveTarget } from "../../../desktop-rune/ui/shell/phone";
import { fileTypeOf } from "@stella/views/picked-files";
import { phoneMediaOutputs } from "../../js/media-outputs";
import { handFileToSystem, savedFileName, savedFolder } from "../native/save-file";

// The file viewer's Save (desktop-rune PhoneFullscreenViewer, the file name's menu): the file shown,
// wherever it lives, handed to the system's save or share screen (../native/save-file.ts). It is
// found as the viewer found it: on the phone (a saved picture under today's data folder, which iOS
// moves on an update), in the Drive (this account's, or a paired computer's read over the link), or
// as a device file's copy in the Drive. A download goes straight to disk a piece at a time, so a
// long video is never whole in memory.

const COPY_CHUNK = 4 * 1024 * 1024;
const NO_ROOM = "Couldn't save it on this phone.";

const removeFolder = (path: string) => {
  __native.removeFile(path);
  __native.removeFile(path.slice(0, path.lastIndexOf("/")));
};

/** A file on the phone copied to `to` a piece at a time. */
const copyFile = (from: string, to: string): boolean => {
  const size = __native.fileSize(from);
  if (size < 0) return false;
  if (size === 0) return __native.writeFile(to, new Uint8Array());
  for (let at = 0; at < size; at += COPY_CHUNK) {
    const bytes = __native.readFileRange(from, at, Math.min(COPY_CHUNK, size - at));
    if (!bytes || !__native.appendFile(to, bytes)) return false;
  }
  return true;
};

/**
 * A link's bytes written to `to` as they arrive. Any way out before the end stops the download:
 * the phone's fetch keeps whatever arrives for a body nobody reads until it is cancelled.
 */
const downloadTo = async (url: string, to: string): Promise<void> => {
  const response = await fetch(url);
  const reader = response.body?.getReader();
  let finished = false;
  try {
    if (!response.ok) throw new Error(response.status === 404 ? "This file is no longer in the Drive." : `The download failed (${response.status}).`);
    if (!__native.writeFile(to, new Uint8Array())) throw new Error(NO_ROOM);
    if (!reader) {
      finished = true;
      if (!__native.writeFile(to, new Uint8Array(await response.arrayBuffer()))) throw new Error(NO_ROOM);
      return;
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
      if (bytes.byteLength > 0 && !__native.appendFile(to, bytes)) throw new Error(NO_ROOM);
    }
  } finally {
    if (!finished) await reader?.cancel().catch(() => undefined);
  }
};

/** A paired computer's Drive file, read from that computer over the link (its links name its own loopback). */
const readPeerDriveTo = async (owner: string, drivePath: string, to: string): Promise<void> => {
  const read = remoteConversations()?.readDrive;
  if (!read) throw new Error("That computer can’t be reached from here, so its file can’t be saved.");
  if (!__native.writeFile(to, new Uint8Array())) throw new Error(NO_ROOM);
  await read(owner, drivePath, (bytes) => {
    // Throwing stops the reading: no later piece is asked for.
    if (!__native.appendFile(to, bytes)) throw new Error(NO_ROOM);
  });
};

/** Where a path the viewer shows is in this account's Drive, when it is a device file's copy there. */
const deviceFileDriveCopy = async (path: string): Promise<string | null> => {
  const location = await locateReplyFile(path);
  if (!location) return null;
  if (!location.path) throw new Error(deviceFileElsewhereMessage(location.deviceName));
  return location.path;
};

/** A Drive file (this account's, or `owner`'s chat's computer's) downloaded into a fresh folder of its own. */
const fetchDriveFile = async (drivePath: string, owner: string | null | undefined, name: string): Promise<string> => {
  const copy = `${savedFolder()}/${name}`;
  try {
    if (owner) await readPeerDriveTo(owner, drivePath, copy);
    else await downloadTo((await backendClient.call("drive.fileUrl", { path: drivePath })).url, copy);
  } catch (error) {
    removeFolder(copy);
    throw error;
  }
  return copy;
};

async function saveShownFile(target: PhoneSaveTarget): Promise<PhoneSaveResult> {
  const name = savedFileName(target.name);
  const type = fileTypeOf(name) || "application/octet-stream";
  const android = __native.env.platform === "android";
  const handed = async (path: string, temporary: boolean): Promise<PhoneSaveResult> => {
    const saved = await handFileToSystem(path, name, type, temporary);
    return android ? (saved ? "saved" : "canceled") : "handed";
  };
  if ("drivePath" in target) return await handed(await fetchDriveFile(target.drivePath, target.owner, name), true);
  const onPhone = __native.fileSize(target.path) >= 0 ? target.path : phoneMediaOutputs.resolve(target.path);
  if (!onPhone) {
    const drivePath = await deviceFileDriveCopy(target.path);
    if (!drivePath) throw new Error("This file isn't on this phone.");
    return await handed(await fetchDriveFile(drivePath, null, name), true);
  }
  // Android's save screen takes the name it is given; the share sheet names a file by its own
  // name, so on iOS it goes under the name shown (a file is often kept here under another).
  if (android) return await handed(onPhone, false);
  const copy = `${savedFolder()}/${name}`;
  if (!copyFile(onPhone, copy)) {
    removeFolder(copy);
    throw new Error(NO_ROOM);
  }
  return await handed(copy, true);
}

setPhoneFileSaver(saveShownFile);
