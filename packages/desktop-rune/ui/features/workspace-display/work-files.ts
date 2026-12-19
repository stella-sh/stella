import { homedir } from "node:os";
import { join } from "node:path";
import { useEffect, useMemo, useState } from "react";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { userFacingDriveFiles } from "@stella/contracts/drive-hidden-paths";
import {
  deviceFileCopyDigestFolder,
  deviceFileCopyDigestFolderOf,
  deviceFileCopyDigestInput,
} from "@stella/contracts/device-files";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { getDeviceIdOrNull } from "@/platform/desktop/device-id";
import { useDriveLocalOnlyFiles, type DriveLocalOnlyEntry } from "@/features/cloud/drive-local-only";
import { cloudDriveEntry } from "./derive-conversation-files";
import { useFileEntries, type FileEntry } from "./files-index";
import { displayTabKindForPayload } from "./payload-kind";
import type { DisplayTabKind } from "./types";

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
  /** Too large for the plan: never uploaded, it stays on the computer named (streamed from there elsewhere). */
  localOnly?: DriveLocalOnlyEntry;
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

const localOnlyEntriesCache = new WeakMap<readonly DriveLocalOnlyEntry[], DriveWorkEntry[]>();

const localOnlyWorkEntries = (files: readonly DriveLocalOnlyEntry[]): DriveWorkEntry[] => {
  const cached = localOnlyEntriesCache.get(files);
  if (cached) return cached;
  const computed = files.map((file) => {
    const conversationEntry = cloudDriveEntry({ path: file.path, name: file.name, sizeBytes: file.sizeBytes, contentType: file.contentType }, file.modifiedAt);
    const payload = { ...conversationEntry.payload, cloudDrivePath: file.path } as DisplayTabPayload;
    return {
      source: "drive" as const,
      id: `drive-file:${file.path}`,
      kind: displayTabKindForPayload(payload),
      title: file.name,
      filePath: file.path,
      folder: driveFolderOf(file.path),
      contentType: file.contentType,
      createdAt: file.modifiedAt,
      payload,
      localOnly: file,
    };
  });
  localOnlyEntriesCache.set(files, computed);
  return computed;
};

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const copyFolderByPath = new Map<string, string>();
let knownDeviceId: string | null = null;

const copyFolderFor = async (deviceId: string, sourcePath: string): Promise<string> => {
  const key = deviceFileCopyDigestInput(deviceId, sourcePath);
  const known = copyFolderByPath.get(key);
  if (known) return known;
  const folder = deviceFileCopyDigestFolder(await sha256Hex(key));
  copyFolderByPath.set(key, folder);
  return folder;
};

const knownCopyFolders = (pathsKey: string): ReadonlySet<string> | null => {
  if (!knownDeviceId) return null;
  const folders = new Set<string>();
  for (const filePath of pathsKey.split("\0")) {
    const folder = copyFolderByPath.get(deviceFileCopyDigestInput(knownDeviceId, filePath));
    if (!folder) return null;
    folders.add(folder);
  }
  return folders;
};

const isComputerPath = (filePath: string | undefined): filePath is string =>
  !!filePath && (filePath.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(filePath));

const useOwnCopyFolders = (localEntries: readonly FileEntry[], needed: boolean): ReadonlySet<string> => {
  const pathsKey = useMemo(() => {
    if (!needed) return "";
    const unique = new Set<string>();
    for (const entry of localEntries) if (isComputerPath(entry.filePath)) unique.add(entry.filePath);
    return [...unique].sort().join("\0");
  }, [localEntries, needed]);
  const known = useMemo(() => (pathsKey ? knownCopyFolders(pathsKey) : null), [pathsKey]);
  const [folders, setFolders] = useState<ReadonlySet<string>>(() => known ?? NO_FOLDERS);

  useEffect(() => {
    if (!pathsKey || known) return;
    let live = true;
    void (async () => {
      const deviceId = await getDeviceIdOrNull();
      if (!deviceId) return;
      knownDeviceId = deviceId;
      const next = new Set(await Promise.all(pathsKey.split("\0").map((filePath) => copyFolderFor(deviceId, filePath))));
      if (live) setFolders(next);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pathsKey, known]);

  return pathsKey ? (known ?? folders) : NO_FOLDERS;
};

const SEARCH_LIST_PAGE = 500;
const SEARCH_LIST_MAX_PAGES = 40;

// The whole Drive's file list for search, read once per change of the recent-files view (which
// re-emits on every Drive change). Newest first, like drive.files.
let searchListing: { key: readonly DriveFile[]; files: Promise<DriveFile[]> } | null = null;

const listWholeDrive = async (): Promise<DriveFile[]> => {
  const files: DriveFile[] = [];
  let after: string | undefined;
  for (let page = 0; page < SEARCH_LIST_MAX_PAGES; page += 1) {
    const read: { files: DriveFile[]; more?: boolean } = await backendClient.call("drive.list", { order: "path", limit: SEARCH_LIST_PAGE, ...(after !== undefined ? { after } : {}) });
    files.push(...read.files);
    const last = read.files.at(-1)?.path;
    if (!read.more || !last) break;
    after = last;
  }
  return files.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path));
};

const wholeDriveFor = (key: readonly DriveFile[]): Promise<DriveFile[]> => {
  if (searchListing?.key === key) return searchListing.files;
  const files = listWholeDrive();
  searchListing = { key, files };
  files.catch(() => {
    if (searchListing?.files === files) searchListing = null;
  });
  return files;
};

/**
 * The whole Drive's files while `active` (for search), given the drive.files view's newest ones;
 * those until the whole Drive has been listed, or when it can't be.
 */
export const useSearchDriveFiles = <T extends DriveFile>(recent: T[], active: boolean): T[] => {
  const [loaded, setLoaded] = useState<{ key: readonly DriveFile[]; files: T[] } | null>(null);
  const wanted = active && recent.length >= DRIVE_LIST_LIMIT;
  useEffect(() => {
    if (!wanted || loaded?.key === recent) return;
    let live = true;
    wholeDriveFor(recent).then(
      (files) => {
        if (live) setLoaded({ key: recent, files: files as T[] });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [wanted, recent, loaded]);
  if (!wanted) return recent;
  return loaded && loaded.key === recent ? loaded.files : (loaded?.files ?? recent);
};

// This computer's Drive folder (runtime drive-sync keeps the account's Drive in <data dir>/drive).
const localDriveRoot = (): string | null => {
  try {
    return join(process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"), "drive");
  } catch {
    return null;
  }
};

/** The Drive path a file in this computer's Drive folder stands for, or null for any other path. */
const drivePathOfLocal = (filePath: string | undefined, root: string | null): string | null => {
  if (!root || !filePath || filePath.length <= root.length + 1 || !filePath.startsWith(root)) return null;
  const separator = filePath[root.length];
  if (separator !== "/" && separator !== "\\") return null;
  return filePath.slice(root.length + 1).split(/[\\/]/u).join("/");
};

const mergeEntries = (
  localEntries: readonly FileEntry[],
  driveFiles: readonly DriveFile[],
  ownCopyFolders: ReadonlySet<string>,
  localOnly: readonly DriveLocalOnlyEntry[] = [],
): readonly WorkFileEntry[] => {
  const listed = driveFiles.length === 0 ? [] : driveWorkEntries(driveFiles).filter((entry) => {
    const folder = deviceFileCopyDigestFolderOf(entry.filePath);
    return !(folder && ownCopyFolders.has(folder));
  });
  const inCloud = new Set(listed.map((entry) => entry.filePath));
  const held = localOnly.length === 0 ? [] : localOnlyWorkEntries(localOnly).filter((entry) => !inCloud.has(entry.filePath));
  const drive = held.length === 0 ? listed : [...listed, ...held].sort((a, b) => b.createdAt - a.createdAt);
  const inDrive = new Set(drive.map((entry) => entry.filePath));
  // This account's Drive files the list already has: the Drive's own entries, and ones opened as Drive files (all
  // there is offline, before the Drive's list loads).
  const shown = new Set(inDrive);
  for (const entry of localEntries) {
    if (entry.payload?.cloudDrivePath && !entry.payload.cloudDriveOwner) shown.add(entry.payload.cloudDrivePath);
  }
  const root = localDriveRoot();
  // A file opened by its path in this computer's Drive folder is that Drive file: listed once, as the Drive's.
  const listedElsewhere = (entry: FileEntry) =>
    entry.payload?.cloudDrivePath ? inDrive.has(entry.payload.cloudDrivePath) : shown.has(drivePathOfLocal(entry.filePath, root) ?? "");
  const local = localEntries.filter((entry) => !listedElsewhere(entry));
  return drive.length === 0 && local.length === localEntries.length ? localEntries : [...local, ...drive];
};

/**
 * The files list: this computer's recent files and the newest Drive files. With `searching`, also
 * `searchEntries`: the same with every Drive file, once the whole Drive has been listed.
 */
export function useWorkFileEntriesForSearch(searching: boolean): { entries: readonly WorkFileEntry[]; searchEntries: readonly WorkFileEntry[] } {
  const { isCloudConversationReady } = useCloudConversationSession();
  const localOwner = useLocalOwnerMode();
  const localEntries = useFileEntries();
  const driveFiles = (useBackendValue("drive.files", isCloudConversationReady || localOwner ? DRIVE_VIEW_ARGS : "skip") as DriveFile[] | undefined) ?? NO_DRIVE_FILES;
  const searchDriveFiles = useSearchDriveFiles(driveFiles, searching);
  const hasDeviceCopies = useMemo(() => searchDriveFiles.some((file) => deviceFileCopyDigestFolderOf(file.path) !== null), [searchDriveFiles]);
  const ownCopyFolders = useOwnCopyFolders(localEntries, hasDeviceCopies);
  const localOnly = useDriveLocalOnlyFiles(isCloudConversationReady && !localOwner);

  const entries = useMemo(() => mergeEntries(localEntries, driveFiles, ownCopyFolders, localOnly), [driveFiles, localEntries, localOnly, ownCopyFolders]);
  const searchEntries = useMemo(
    () => (searchDriveFiles === driveFiles ? entries : mergeEntries(localEntries, searchDriveFiles, ownCopyFolders, localOnly)),
    [driveFiles, entries, localEntries, localOnly, ownCopyFolders, searchDriveFiles],
  );
  return { entries, searchEntries };
}

export function useWorkFileEntries(): readonly WorkFileEntry[] {
  return useWorkFileEntriesForSearch(false).entries;
}
