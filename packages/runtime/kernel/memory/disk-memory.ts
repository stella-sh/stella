import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  MEMORY_LIST_MAX_FILES,
  createMemoryClient,
  isMemoryPath,
  type MemoryClient,
  type MemoryClientRole,
  type MemoryFileInfo,
  type MemoryFileStore,
} from "@stella/node-shared/memory/memory-client.js";
import {
  recoverMemoryFileIntents,
  writeMemoryFileCas,
} from "@stella/node-shared/memory/memory-file-cas.js";
import { MEMORIES_DIR } from "@stella/node-shared/memory/memory-layout.js";

import { withFileWriteLock } from "../tools/file-write-lock.js";

const MAX_WALK_ENTRIES = 5_000;

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;

const MAX_INFO_CACHE_ENTRIES = MEMORY_LIST_MAX_FILES * 2;

const createDiskMemoryStore = (stellaDataDir: string): MemoryFileStore => {
  const absolute = (relative: string): string =>
    path.join(stellaDataDir, ...relative.split("/"));

  const infoCache = new Map<
    string,
    { mtimeMs: number; ctimeMs: number; size: number; ino: number; info: MemoryFileInfo }
  >();

  const rememberInfo = (
    file: string,
    stat: { mtimeMs: number; ctimeMs: number; size: number; ino: number },
    entry: MemoryFileInfo,
  ) => {
    infoCache.delete(file);
    infoCache.set(file, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      info: entry,
    });
    while (infoCache.size > MAX_INFO_CACHE_ENTRIES) {
      const oldest = infoCache.keys().next().value;
      if (oldest === undefined) break;
      infoCache.delete(oldest);
    }
  };

  const readBytes = async (relative: string): Promise<Uint8Array | null> => {
    try {
      return new Uint8Array(await fs.readFile(absolute(relative)));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      if (errorCode(error) === "EISDIR") {
        throw new Error(`memory: ${relative} is a directory, not a file.`);
      }
      throw error;
    }
  };

  const info = async (relative: string): Promise<MemoryFileInfo | null> => {
    const file = absolute(relative);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) {
      infoCache.delete(file);
      return null;
    }
    const cached = infoCache.get(file);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size &&
      cached.ino === stat.ino &&
      cached.info.path === relative
    ) {
      return cached.info;
    }
    const bytes = await fs.readFile(file).catch(() => null);
    if (!bytes) {
      infoCache.delete(file);
      return null;
    }
    const entry: MemoryFileInfo = {
      path: relative,
      size: bytes.byteLength,
      sha: sha256(bytes),
      updatedAt: Math.trunc(stat.mtimeMs),
    };
    rememberInfo(file, stat, entry);
    return entry;
  };

  return {
    read: readBytes,
    write: (relative, bytes, sha, expectSha) => {
      const file = absolute(relative);
      // The desktop's memory sync writes these files from another process, so the write is a compare-and-swap
      // on the file itself (memory-file-cas.ts), never a check followed by a rename that could replace its file.
      return withFileWriteLock(file, async () => {
        await recoverMemoryFileIntents(file, null);
        const current = await readBytes(relative);
        const currentSha = current ? sha256(current) : null;
        if (expectSha !== undefined && currentSha !== expectSha) {
          return { ok: false as const, actualSha: currentSha };
        }
        if (currentSha === sha) return { ok: true as const };
        const outcome = await writeMemoryFileCas(file, bytes, currentSha, null);
        infoCache.delete(file);
        if (outcome.status === "moved") {
          const now = await readBytes(relative);
          return { ok: false as const, actualSha: now ? sha256(now) : null };
        }
        return { ok: true as const };
      });
    },
    list: async () => {
      const relatives: string[] = [];
      let visited = 0;
      const walk = async (relativeDir: string): Promise<void> => {
        const entries = await fs
          .readdir(absolute(relativeDir), { withFileTypes: true })
          .catch(() => []);
        for (const entry of entries.sort((left, right) =>
          left.name.localeCompare(right.name),
        )) {
          visited += 1;
          if (
            visited > MAX_WALK_ENTRIES ||
            relatives.length > MEMORY_LIST_MAX_FILES
          ) {
            return;
          }
          if (entry.name.startsWith(".")) continue;
          const relative = `${relativeDir}/${entry.name}`;
          if (entry.isDirectory()) await walk(relative);
          else if (entry.isFile() && isMemoryPath(relative)) {
            relatives.push(relative);
          }
        }
      };
      await walk(MEMORIES_DIR);
      const files = await Promise.all(relatives.map(info));
      return files.filter((file): file is MemoryFileInfo => file !== null);
    },
  };
};

export const createDiskMemory = (
  stellaDataDir: string,
  enabled: () => boolean,
  role: MemoryClientRole = "orchestrator",
): MemoryClient => {
  const client = createMemoryClient(createDiskMemoryStore(stellaDataDir), { role });
  const assertEnabled = () => {
    if (!enabled()) throw new Error("memory is turned off for this user.");
  };
  return {
    read: async (path) => {
      assertEnabled();
      return await client.read(path);
    },
    write: async (path, content, options) => {
      assertEnabled();
      return await client.write(path, content, options);
    },
    list: async () => {
      assertEnabled();
      return await client.list();
    },
  };
};
