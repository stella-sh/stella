import { useEffect, useMemo, useState } from "react";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { userFacingDriveFiles } from "@stella/contracts/drive-hidden-paths";
import {
  deviceFileCopyDigestFolder,
  deviceFileCopyDigestFolderOf,
  deviceFileCopyDigestInput,
} from "@stella/contracts/device-files";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useBackendValue, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { getDeviceIdOrNull } from "@/platform/desktop/device-id";
import { cloudDriveEntry } from "./derive-conversation-files";
import { useFileEntries, type FileEntry } from "./files-index";
import { displayTabKindForPayload } from "./payload-kind";
import type { DisplayTabKind } from "./types";

/**
 * The files Files, Search and the rail's Files menu list: this computer's own files (what Stella made and
 * opened here) and the account's Drive, each file once.
 *
 * A file linked in a reply is also copied to Drive (`Devices/<computer>/<digest>/<name>`) so the user's
 * other devices can open it. On the computer that has the file, that copy is the same file again, so it
 * is left out here; other devices still list it.
 */

const DRIVE_LIST_LIMIT = 200;
const DRIVE_VIEW_ARGS = { limit: DRIVE_LIST_LIMIT };

type DriveFile = { path: string; name: string; sizeBytes: number; contentType: string; updatedAt: number };

export type DriveWorkEntry = {
  source: "drive";
  id: string;
  kind: DisplayTabKind;
  title: string;
  filePath: string;
  folder: string;
  contentType: string;
  createdAt: number;
  payload: DisplayTabPayload;
};

export type WorkFileEntry = FileEntry | DriveWorkEntry;

const NO_DRIVE_FILES: DriveFile[] = [];
const NO_FOLDERS: ReadonlySet<string> = new Set();

const driveFolderOf = (drivePath: string) => {
  const slash = drivePath.lastIndexOf("/");
  return slash > 0 ? drivePath.slice(0, slash) : "";
};

const driveWorkEntriesCache = new WeakMap<readonly DriveFile[], DriveWorkEntry[]>();

const driveWorkEntries = (files: readonly DriveFile[]): DriveWorkEntry[] => {
  const cached = driveWorkEntriesCache.get(files);
  if (cached) return cached;
  const computed = userFacingDriveFiles(files).map((file) => {
    const conversationEntry = cloudDriveEntry({ path: file.path, name: file.name, sizeBytes: file.sizeBytes, contentType: file.contentType }, file.updatedAt);
    const payload = { ...conversationEntry.payload, cloudDrivePath: file.path } as DisplayTabPayload;
    return {
      source: "drive" as const,
      id: `drive-file:${file.path}`,
      kind: displayTabKindForPayload(payload),
      title: file.name,
      filePath: file.path,
      folder: driveFolderOf(file.path),
      contentType: file.contentType,
      createdAt: file.updatedAt,
      payload,
    };
  });
  driveWorkEntriesCache.set(files, computed);
  return computed;
};

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** Digest folder per local path, kept across renders: a path's copy folder never changes. */
const copyFolderByPath = new Map<string, string>();

const copyFolderFor = async (deviceId: string, sourcePath: string): Promise<string> => {
  const key = deviceFileCopyDigestInput(deviceId, sourcePath);
  const known = copyFolderByPath.get(key);
  if (known) return known;
  const folder = deviceFileCopyDigestFolder(await sha256Hex(key));
  copyFolderByPath.set(key, folder);
  return folder;
};

const isComputerPath = (filePath: string | undefined): filePath is string =>
  !!filePath && (filePath.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(filePath));

/** The Drive copy folders of this computer's own listed files; empty until they are known, and off a computer. */
const useOwnCopyFolders = (localEntries: readonly FileEntry[], needed: boolean): ReadonlySet<string> => {
  // One string for the sorted paths, so the effect reruns only when the set of paths changes.
  const pathsKey = useMemo(() => {
    if (!needed) return "";
    const unique = new Set<string>();
    for (const entry of localEntries) if (isComputerPath(entry.filePath)) unique.add(entry.filePath);
    return [...unique].sort().join("\0");
  }, [localEntries, needed]);
  const [folders, setFolders] = useState<ReadonlySet<string>>(NO_FOLDERS);

  useEffect(() => {
    if (!pathsKey) return;
    let live = true;
    void (async () => {
      const deviceId = await getDeviceIdOrNull();
      if (!deviceId) return;
      const next = new Set(await Promise.all(pathsKey.split("\0").map((filePath) => copyFolderFor(deviceId, filePath))));
      if (live) setFolders(next);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pathsKey]);

  return pathsKey ? folders : NO_FOLDERS;
};

export function useWorkFileEntries(): readonly WorkFileEntry[] {
  const { isCloudConversationReady } = useCloudConversationSession();
  const localOwner = useLocalOwnerMode();
  const localEntries = useFileEntries();
  const driveFiles = (useBackendValue("drive.files", isCloudConversationReady || localOwner ? DRIVE_VIEW_ARGS : "skip") as DriveFile[] | undefined) ?? NO_DRIVE_FILES;
  const hasDeviceCopies = useMemo(() => driveFiles.some((file) => deviceFileCopyDigestFolderOf(file.path) !== null), [driveFiles]);
  const ownCopyFolders = useOwnCopyFolders(localEntries, hasDeviceCopies);

  return useMemo<readonly WorkFileEntry[]>(() => {
    if (driveFiles.length === 0) return localEntries;
    const drive = driveWorkEntries(driveFiles).filter((entry) => {
      const folder = deviceFileCopyDigestFolderOf(entry.filePath);
      return !(folder && ownCopyFolders.has(folder));
    });
    const inDrive = new Set(drive.map((entry) => entry.filePath));
    return [...localEntries.filter((entry) => !(entry.payload?.cloudDrivePath && inDrive.has(entry.payload.cloudDrivePath))), ...drive];
  }, [driveFiles, localEntries, ownCopyFolders]);
}
