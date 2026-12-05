import { promises as fs } from "node:fs";
import path from "node:path";

import { resolveRuntimeStatePath } from "@stella/node-shared/home/stella-paths.js";
import {
  MEMORY_SYNC_MAX_BYTES,
  isSyncedMemoryPath,
  memorySyncTooLargeMessage,
} from "@stella/node-shared/memory/memory-client.js";
import {
  MAIN_MEMORY_RELATIVE_PATH,
  RULES_MEMORY_RELATIVE_PATH,
  memoryCapNote,
} from "@stella/node-shared/memory/memory-layout.js";
import { residentMemoryChars } from "@stella/node-shared/memory/resident-doc-shape.js";

export const memoryPathForFile = (
  absolutePath: string,
  stellaDataDir?: string,
): string | null => {
  const root = path.resolve(stellaDataDir?.trim() || resolveRuntimeStatePath());
  const relative = path.relative(root, path.resolve(absolutePath));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  const memoryPath = relative.split(path.sep).join("/");
  return isSyncedMemoryPath(memoryPath) ? memoryPath : null;
};

export const memorySyncNoteForFile = async (
  absolutePath: string,
  stellaDataDir?: string,
  readFile?: (absolutePath: string) => Promise<Buffer>,
): Promise<string | undefined> => {
  try {
    const memoryPath = memoryPathForFile(absolutePath, stellaDataDir);
    if (!memoryPath) return undefined;
    const notes: string[] = [];
    const bytes = readFile ? await readFile(absolutePath) : null;
    const size = bytes ? bytes.length : (await fs.stat(absolutePath)).size;
    if (size > MEMORY_SYNC_MAX_BYTES) {
      notes.push(
        `${memorySyncTooLargeMessage(memoryPath, size)} Make it smaller (tighten it, or split it into more area files) so it syncs.`,
      );
    }
    if (
      memoryPath === MAIN_MEMORY_RELATIVE_PATH ||
      memoryPath === RULES_MEMORY_RELATIVE_PATH
    ) {
      const capNote = memoryCapNote(
        memoryPath,
        residentMemoryChars(bytes ? bytes.toString("utf8") : await fs.readFile(absolutePath, "utf8")),
      );
      if (capNote) notes.push(capNote);
    }
    return notes.length > 0 ? notes.join("\n") : undefined;
  } catch {
    return undefined;
  }
};
