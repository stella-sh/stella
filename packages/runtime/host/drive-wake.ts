import { watch } from "node:fs";
import path from "node:path";
import { isSyncedDrivePath } from "@stella/contracts/drive-hidden-paths";

/**
 * While the runtime sleeps nothing syncs the Drive folder, so a file saved into it would reach the user's other
 * computers only at the next timed wake. This watches the folder from the desktop process and wakes the runtime on
 * the first change to a synced path. Answers a function that stops watching.
 */
export const wakeOnDriveChange = (stellaDataDir: string, wake: () => void): (() => void) => {
  let watcher: ReturnType<typeof watch> | null = null;
  const stop = () => {
    watcher?.close();
    watcher = null;
  };
  try {
    watcher = watch(path.join(stellaDataDir, "drive"), { recursive: true }, (_event, name) => {
      if (typeof name === "string" && !isSyncedDrivePath(name.split(path.sep).join("/"))) return;
      stop();
      wake();
    });
    watcher.on("error", stop);
  } catch {
    watcher = null;
  }
  return stop;
};