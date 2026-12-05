import { driveFileLink, type DriveOwner } from "./CloudFileSource";

export type SaveAsResult = { ok: boolean; path?: string; canceled?: boolean; error?: string };

const nameOf = (path: string): string => path.split("/").pop() || path;

export const canSaveDriveFile = (): boolean => typeof window.desktop?.system?.saveUrlAs === "function";

export const saveDriveFileAs = async (drivePath: string, owner?: DriveOwner, name?: string): Promise<SaveAsResult | undefined> => {
  const saveUrlAs = window.desktop?.system?.saveUrlAs;
  if (!saveUrlAs) return undefined;
  const link = await driveFileLink(drivePath, owner);
  return await saveUrlAs(link.url, name ?? nameOf(drivePath));
};
