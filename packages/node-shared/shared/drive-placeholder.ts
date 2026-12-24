import type { Stats } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Whether a file in the Drive folder is a placeholder for one kept online only. macOS and Linux: no permissions (and,
 * while one is being made in place on a disk without hard links, no blocks yet). Windows keeps its mode bits and denies
 * reading by an access entry instead, so there the file is opened to see. Downloads land whole by rename, so any other
 * file is complete.
 */
export const isDrivePlaceholder = async (filePath: string, stat: Stats): Promise<boolean> => {
  if ((stat.mode & 0o777) === 0) return true;
  if (process.platform === "win32") {
    return await open(filePath, "r").then(
      async (handle) => (await handle.close().catch(() => undefined), false),
      (caught: NodeJS.ErrnoException) => caught?.code === "EPERM" || caught?.code === "EACCES",
    );
  }
  return stat.size > 4096 && stat.blocks === 0;
};
