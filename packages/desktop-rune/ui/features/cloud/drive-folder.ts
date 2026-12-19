import { useEffect, useMemo, useState } from "react";
import type { DisplayFolderListing } from "@stella/contracts/desktop/desktop-types";
import { remoteConversations } from "@stella/contracts/remote-conversations";
import { backendClient } from "@/platform/backend/backend-client";
import { translateNow } from "@/shared/i18n";
import { readDriveLocalOnlyFiles } from "./drive-local-only";

export type DrivePathKind = "file" | "folder" | "missing";

type DriveCaller = Pick<typeof backendClient, "call">;

export const driveFor = (owner: string | null | undefined): DriveCaller | null =>
  owner ? (remoteConversations()?.drive?.(owner) ?? null) : backendClient;

const known = new Map<string, Promise<DrivePathKind>>();

export const forgetDrivePathKinds = (): void => known.clear();

export const resolveDrivePathKind = (path: string, owner?: string | null): Promise<DrivePathKind> => {
  const key = `${owner ?? ""}\0${path}`;
  const cached = known.get(key);
  if (cached) return cached;
  const drive = driveFor(owner);
  if (!drive) return Promise.reject(new Error(translateNow("cloudDrive.file.computerOffline")));
  const lookup = Promise.all([
    drive.call("drive.list", { prefix: path, limit: 1 }),
    drive.call("drive.list", { prefix: `${path}/`, limit: 1 }),
  ]).then(async ([exact, under]): Promise<DrivePathKind> => {
    if (exact.files[0]?.path === path) return "file";
    if (under.files.length > 0) return "folder";
    // Too large for the plan: never in the cloud, but a file of the Drive all the same (it streams from its computer).
    if (owner) return "missing";
    const held = await readDriveLocalOnlyFiles();
    return held.some((file) => file.path === path) ? "file" : held.some((file) => file.path.startsWith(`${path}/`)) ? "folder" : "missing";
  });
  known.set(key, lookup);
  lookup.catch(() => known.delete(key));
  return lookup;
};

export const useDrivePathKinds = (paths: readonly string[], owner: string | null): ReadonlyMap<string, DrivePathKind> => {
  const joined = paths.join("\n");
  const [kinds, setKinds] = useState<ReadonlyMap<string, DrivePathKind>>(() => new Map());
  useEffect(() => {
    if (!joined) return;
    let live = true;
    for (const path of joined.split("\n")) {
      resolveDrivePathKind(path, owner).then(
        (kind) => {
          if (!live) return;
          setKinds((current) => (current.get(path) === kind ? current : new Map(current).set(path, kind)));
        },
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [joined, owner]);
  return useMemo(() => kinds, [kinds]);
};

export const DRIVE_LIST_MAX = 500;
const DRIVE_MAX_PAGES = 40;
const LEGACY_LIST_LIMIT = 2_000;

type ListedFile = { path: string; name: string; sizeBytes: number; updatedAt: number };

export const listDriveFolder = async (folder: string, owner: string | null): Promise<DisplayFolderListing> => {
  const drive = driveFor(owner);
  if (!drive) throw new Error(translateNow("cloudDrive.file.computerOffline"));
  const prefix = `${folder}/`;
  const folders = new Map<string, number>();
  const files = new Map<string, DisplayFolderListing["entries"][number]>();
  const take = (listed: readonly ListedFile[]) => {
    for (const file of listed) {
      if (!file.path.startsWith(prefix)) continue;
      const rest = file.path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) {
        files.set(file.path, { name: file.name || rest, path: file.path, kind: "file", sizeBytes: file.sizeBytes, modifiedAt: file.updatedAt });
        continue;
      }
      const name = rest.slice(0, slash);
      folders.set(name, Math.max(folders.get(name) ?? 0, file.updatedAt));
    }
  };
  let after: string | undefined;
  let complete = false;
  for (let page = 0; page < DRIVE_MAX_PAGES; page += 1) {
    let read: { files: ListedFile[]; more?: boolean };
    try {
      read = await drive.call("drive.list", { prefix, limit: DRIVE_LIST_MAX, ...(after ? { after } : {}) });
    } catch (error) {
      if (after) break;
      throw error;
    }
    if (read.more === undefined) {
      if (page === 0 && read.files.length >= DRIVE_LIST_MAX) {
        read = await drive.call("drive.list", { prefix, limit: LEGACY_LIST_LIMIT });
      }
      take(read.files);
      complete = read.files.length !== DRIVE_LIST_MAX && read.files.length < LEGACY_LIST_LIMIT;
      break;
    }
    take(read.files);
    const last = read.files[read.files.length - 1]?.path;
    if (!read.more || !last) {
      complete = true;
      break;
    }
    const rest = last.startsWith(prefix) ? last.slice(prefix.length) : "";
    const slash = rest.indexOf("/");
    after = slash < 0 ? last : `${prefix}${rest.slice(0, slash + 1)}`;
  }
  // Files too large for the plan stay on the computer holding them; they are listed where they are all the same.
  if (!owner) {
    const listed = new Set(files.keys());
    take((await readDriveLocalOnlyFiles())
      .filter((file) => !listed.has(file.path))
      .map((file) => ({ path: file.path, name: file.name, sizeBytes: file.sizeBytes, updatedAt: file.modifiedAt })));
  }
  const directories = [...folders].map(([name, modifiedAt]) => ({ name, path: `${prefix}${name}`, kind: "directory" as const, sizeBytes: 0, modifiedAt }));
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return { path: folder, entries: [...directories.sort(byName), ...[...files.values()].sort(byName)], truncated: !complete };
};
