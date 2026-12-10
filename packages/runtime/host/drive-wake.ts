import { watch } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { isSyncedDrivePath } from "@stella/contracts/drive-hidden-paths";

// A content write moves mtime to now; a change of mode, ACL or access time (Windows reports reads and ACL edits as
// changes too) leaves it where it was. Allows for coarse filesystem timestamps.
const MTIME_SLACK_MS = 2_000;

/**
 * While the runtime sleeps nothing syncs the Drive folder, so a file saved into it would reach the user's other
 * computers only at the next timed wake. This watches the folder from the desktop process and wakes the runtime on
 * the first new, removed or rewritten synced file. Answers a function that stops watching.
 */
export const wakeOnDriveChange = (stellaDataDir: string, wake: () => void): (() => void) => {
  const folder = path.join(stellaDataDir, "drive");
  const armedAt = Date.now();
  let watcher: ReturnType<typeof watch> | null = null;
  const stop = () => {
    watcher?.close();
    watcher = null;
  };
  const fire = () => {
    if (!watcher) return;
    stop();
    wake();
  };
  try {
    watcher = watch(folder, { recursive: true }, (event, name) => {
      if (typeof name !== "string") return fire();
      if (!isSyncedDrivePath(name.split(path.sep).join("/"))) return;
      if (event !== "change") return fire();
      void lstat(path.join(folder, name)).then(
        (stat) => {
          // A placeholder has no permissions at all; a folder's own change comes with its entries' events.
          if (stat.isDirectory() || (stat.mode & 0o777) === 0 || stat.mtimeMs < armedAt - MTIME_SLACK_MS) return;
          fire();
        },
        fire,
      );
    });
    watcher.on("error", stop);
  } catch {
    watcher = null;
  }
  return stop;
};