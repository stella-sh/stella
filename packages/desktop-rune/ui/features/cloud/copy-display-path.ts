import type { DriveTrashEntry } from "@stella/contracts/backend/drive";
import { HIDDEN_DEVICE_FILES_DRIVE_FOLDER } from "@stella/contracts/device-files";
import { translateNow } from "@/shared/i18n";

// Recently deleted and restore receipts use the same friendly location as Files. The
// actual path, including the publisher's hash, stays untouched for all Drive calls.
export const copyDisplayPath = (path: string): string => {
  const [root, device, , name] = path.split("/");
  if (root !== HIDDEN_DEVICE_FILES_DRIVE_FOLDER) return path;
  return [translateNow("shell.files.copies.title"), device, name].filter(Boolean).join("/");
};
export const copyDisplayName = (entry: DriveTrashEntry): string =>
  entry.kind === "folder" && entry.path === HIDDEN_DEVICE_FILES_DRIVE_FOLDER ? copyDisplayPath(entry.path) : entry.name;
