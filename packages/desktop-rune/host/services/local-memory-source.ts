import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { MemorySyncFile } from "@stella/contracts/backend/home";
import { MEMORY_LIST_MAX_FILES, isMemoryPath, isSyncedMemoryPath } from "@stella/node-shared/memory/memory-client";
import { MEMORIES_DIR, PERSONALITY_FILE } from "@stella/node-shared/memory/memory-layout";
import { updateLocalModelPreferences } from "@stella/node-shared/preferences/local-preferences";
import type { LocalMemorySource } from "@stella/owner-store/domains/local-memory";

const MAX_WALK_ENTRIES = 5_000;

const fileOf = async (root: string, relative: string): Promise<MemorySyncFile | null> => {
  const absolute = join(root, ...relative.split("/"));
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat?.isFile()) return null;
  const bytes = await fs.readFile(absolute).catch(() => null);
  if (!bytes) return null;
  return { path: relative, size: bytes.byteLength, sha: createHash("sha256").update(bytes).digest("hex"), updatedAt: Math.trunc(stat.mtimeMs) };
};

export const localMemorySource = (root: string): LocalMemorySource => ({
  setEnabled: (memoryEnabled) => updateLocalModelPreferences(root, { memoryEnabled, memoryChoice: memoryEnabled }).memoryEnabled,
  async list() {
    const relatives: string[] = [PERSONALITY_FILE];
    let visited = 0;
    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(join(root, ...dir.split("/")), { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (++visited > MAX_WALK_ENTRIES || relatives.length > MEMORY_LIST_MAX_FILES) return;
        if (entry.name.startsWith(".")) continue;
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.isFile() && isMemoryPath(relative)) relatives.push(relative);
      }
    };
    await walk(MEMORIES_DIR);
    const files = await Promise.all(relatives.map((relative) => fileOf(root, relative)));
    return files.filter((file): file is MemorySyncFile => file !== null);
  },
  async read(path) {
    if (!isSyncedMemoryPath(path)) return null;
    const bytes = await fs.readFile(join(root, ...path.split("/"))).catch(() => null);
    return bytes ? { content: bytes.toString("utf8"), sha: createHash("sha256").update(bytes).digest("hex") } : null;
  },
});
