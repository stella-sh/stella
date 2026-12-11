import { driveFileLink, type DriveOwner } from "./CloudFileSource";

export type SaveAsResult = { ok: boolean; path?: string; canceled?: boolean; error?: string };

const nameOf = (path: string): string => path.split("/").pop() || path;

/** Whether this window can save a Drive file to the computer (the desktop app; not the web). */
export const canSaveDriveFile = (): boolean => typeof window.desktop?.system?.saveUrlAs === "function";

/**
 * Asks where to save a Drive file (the account's, or a paired computer's for `owner`) and downloads it there.
 * Undefined where saving isn't available.
 */
export const saveDriveFileAs = async (drivePath: string, owner?: DriveOwner, name?: string): Promise<SaveAsResult | undefined> => {
  const saveUrlAs = window.desktop?.system?.saveUrlAs;
  if (!saveUrlAs) return undefined;
  const link = await driveFileLink(drivePath, owner);
  return await saveUrlAs(link.url, name ?? nameOf(drivePath));
};
