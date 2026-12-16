import {
  MEMORY_SYNC_MAX_BYTES,
  MEMORY_SYNC_MAX_FILES,
  createMemoryClient,
  isSyncedMemoryPath,
  memorySha,
  memorySyncTooLargeMessage,
  memorySyncTooManyMessage,
  prepareMemorySync,
  type MemoryClient,
  type MemoryClientRole,
  type MemoryFileInfo,
  type MemoryFileStore,
} from "@stella/node-shared/memory/memory-client.js";
import {
  MAIN_MEMORY_RELATIVE_PATH,
  MEMORIES_DIR,
  PERSONALITY_FILE,
  RULES_MEMORY_RELATIVE_PATH,
} from "@stella/node-shared/memory/memory-layout.js";
import { MEMORY_LAYOUT_BACKUP_DIR } from "@stella/node-shared/memory/memory-layout-2.js";
import { releasingStub } from "./rpc-release.js";
import { worldName } from "./workspace.js";
import type { WorldEntry, WorldListingEntry } from "./world/types.js";

export const WORLD_STELLA_DIR = ".stella";
export const WORLD_PERSONALITY_FILE = PERSONALITY_FILE;

export type MemoryWorld = Readonly<{
  head(): Promise<{ revision: number }>;
  stat(path: string): Promise<WorldEntry | null>;
  list(
    prefix: string,
    options: { limit: number },
  ): Promise<{ entries: WorldEntry[]; cursor?: string }>;
  readFile(path: string): Promise<Uint8Array | null>;
  readFiles?(paths: readonly string[]): Promise<Array<Uint8Array | null>>;
  putBlob(
    stream: ReadableStream<Uint8Array>,
    input: { sha256: string; size: number },
  ): Promise<unknown>;
  commitShell(input: {
    baseRevision: number;
    reads: { paths: string[]; children: string[] };
    entries: WorldListingEntry[];
    deleted: string[];
  }): Promise<{ status: string }>;
  erasePaths(paths: readonly string[]): Promise<number>;
}>;

export const ownerMemoryWorld = async (
  worlds: Cloudflare.Env["WORLDS"],
  ownerId: string,
): Promise<MemoryWorld> => {
  // An unreleased RPC result holds its call open until GC.
  const stub = releasingStub(worlds.getByName(await worldName(ownerId)));
  return {
    head: () => stub.head(),
    stat: (path) => stub.stat(path),
    list: (prefix, options) => stub.list(prefix, options),
    readFile: (path) => stub.readFile(path),
    readFiles: async (paths) => {
      try {
        return await stub.readFiles([...paths]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/does not have method|not a function|method .* not found/iu.test(message)) {
          throw error;
        }
        return await Promise.all(paths.map((path) => stub.readFile(path)));
      }
    },
    putBlob: (stream, input) => stub.putBlob(stream, input),
    commitShell: (input) => stub.commitShell(input),
    erasePaths: (paths) => stub.erasePaths(paths),
  };
};

export const worldStellaPath = (relative: string): string =>
  `${WORLD_STELLA_DIR}/${relative}`;

const decoder = new TextDecoder();

export const readWorldStellaText = async (
  world: MemoryWorld,
  relative: string,
): Promise<string | null> => {
  const bytes = await world.readFile(worldStellaPath(relative));
  return bytes === null ? null : decoder.decode(bytes);
};

export const readWorldStellaTexts = async (
  world: MemoryWorld,
  relatives: readonly string[],
): Promise<Array<string | null>> => {
  const paths = relatives.map(worldStellaPath);
  const results = world.readFiles
    ? await world.readFiles(paths)
    : await Promise.all(paths.map((path) => world.readFile(path)));
  return results.map((bytes) => (bytes === null ? null : decoder.decode(bytes)));
};

/** main.md and rules.md as a task's startup reads them. */
export const readTaskMemory = async (world: MemoryWorld): Promise<{ main?: string; rules?: string }> => {
  const [main, rules] = await readWorldStellaTexts(world, [MAIN_MEMORY_RELATIVE_PATH, RULES_MEMORY_RELATIVE_PATH]);
  return { ...(main ? { main } : {}), ...(rules ? { rules } : {}) };
};

const COMMIT_ATTEMPTS = 3;

export type MemoryEpochFence = () => Promise<string>;

const ERASED_WHILE_WRITING =
  "memory: Stella's memory was erased while this was being written; nothing was written.";

const removeIfUnchanged = async (
  target: MemoryWorld,
  fence: MemoryEpochFence,
  path: string,
  expectSha: string,
): Promise<
  | { status: "deleted" | "missing" }
  | { status: "conflict"; actualSha: string | null }
  | { status: "busy" }
> => {
  for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
    const { revision } = await target.head();
    await fence();
    const current = await target.stat(path);
    if (!current) return { status: "missing" };
    if (current.kind !== "file" || current.sha256 !== expectSha) {
      return { status: "conflict", actualSha: current.sha256 ?? null };
    }
    const committed = await target.commitShell({
      baseRevision: revision,
      reads: { paths: [path], children: [] },
      entries: [],
      deleted: [path],
    });
    if (committed.status === "committed") return { status: "deleted" };
  }
  return { status: "busy" };
};

const createWorldMemoryStore = (
  world: () => Promise<MemoryWorld>,
  fence?: MemoryEpochFence,
  turnEpoch?: string,
  onWrite?: () => Promise<void> | void,
): MemoryFileStore => ({
  read: async (relative) => (await world()).readFile(worldStellaPath(relative)),
  write: async (relative, bytes, sha, expectSha) => {
    const store = await world();
    const path = worldStellaPath(relative);
    let epoch = turnEpoch;
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
      const { revision } = await store.head();
      if (fence) {
        const open = await fence();
        epoch ??= open;
        if (open !== epoch) throw new Error(ERASED_WHILE_WRITING);
      }
      const current = await store.stat(path);
      if (current && current.kind !== "file") {
        throw new Error(`memory: ${relative} is not a file.`);
      }
      const currentSha = current?.sha256 ?? null;
      if (expectSha !== undefined && currentSha !== expectSha) {
        return { ok: false, actualSha: currentSha };
      }
      if (current === null && relative.startsWith(`${MEMORIES_DIR}/`)) {
        const { files, cutShort } = await listWorldMemoryFiles(store);
        const held = files.filter(
          (file) => file.path.startsWith(`${MEMORIES_DIR}/`) && isSyncedMemoryPath(file.path),
        ).length;
        if (cutShort || held >= MEMORY_SYNC_MAX_FILES) {
          throw new MemorySyncFileError(memorySyncTooManyMessage(relative));
        }
      }
      if (currentSha === sha) return { ok: true };
      await store.putBlob(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        { sha256: sha, size: bytes.byteLength },
      );
      const committed = await store.commitShell({
        baseRevision: revision,
        reads: { paths: [path], children: [] },
        entries: [
          {
            path,
            kind: "file",
            mode: current?.mode ?? 0o644,
            size: bytes.byteLength,
            sha256: sha,
          },
        ],
        deleted: [],
      });
      if (committed.status === "committed") {
        await onWrite?.();
        return { ok: true };
      }
      if (committed.status === "missing_blobs") {
        throw new Error(
          `memory: the workspace did not keep the content for ${relative}; nothing was written. Try again.`,
        );
      }
    }
    throw new Error(
      `memory: ${relative} kept changing while it was being written; nothing was written. Try again.`,
    );
  },
  list: async () => (await listWorldMemoryFiles(await world())).files,
});

const MEMORY_LIST_MAX_ENTRIES = Math.max(10_000, MEMORY_SYNC_MAX_FILES * 2);

const listWorldMemoryFiles = async (
  store: MemoryWorld,
): Promise<{ files: MemoryFileInfo[]; cutShort: boolean }> => {
  const [personality, nested] = await Promise.all([
    store.stat(worldStellaPath(PERSONALITY_FILE)),
    store.list(worldStellaPath(MEMORIES_DIR), {
      limit: MEMORY_LIST_MAX_ENTRIES,
    }),
  ]);
  return {
    files: [personality, ...nested.entries].flatMap((entry) =>
      entry?.kind === "file" && entry.sha256
        ? [
            {
              path: entry.path.slice(WORLD_STELLA_DIR.length + 1),
              size: entry.size,
              sha: entry.sha256,
              updatedAt: entry.mtime,
            },
          ]
        : [],
    ),
    cutShort: nested.cursor !== undefined,
  };
};

export const createWorldMemory = (
  world: () => Promise<MemoryWorld>,
  fence?: MemoryEpochFence,
  turnEpoch?: string,
  onWrite?: () => Promise<void> | void,
  role: MemoryClientRole = "orchestrator",
): MemoryClient =>
  createMemoryClient(createWorldMemoryStore(world, fence, turnEpoch, onWrite), { role });

export const createWorldMemoryFile = async (
  world: () => Promise<MemoryWorld>,
  fence: MemoryEpochFence,
  relative: string,
  bytes: Uint8Array,
): Promise<string | null> => {
  const sha = await memorySha(bytes);
  const outcome = await createWorldMemoryStore(world, fence).write(
    relative,
    bytes,
    sha,
    null,
  );
  return outcome.ok ? sha : null;
};

export const MEMORY_SYNC_READ_MAX_BYTES = MEMORY_SYNC_MAX_BYTES;

export class MemorySyncFileError extends Error {}

const syncedPath = (path: string): string => {
  if (!isSyncedMemoryPath(path)) {
    throw new MemorySyncFileError(
      `${JSON.stringify(path)} is not a memory file.`,
    );
  }
  return path;
};

export const createWorldMemorySync = (
  world: () => Promise<MemoryWorld>,
  fence: MemoryEpochFence,
) => {
  const store = createWorldMemoryStore(world, fence);
  return {
    list: async (): Promise<MemoryFileInfo[]> => {
      const { files, cutShort } = await listWorldMemoryFiles(await world());
      if (cutShort) {
        throw new MemorySyncFileError(
          "Cloud memory holds more files than sync handles.",
        );
      }
      return files.filter((file) => isSyncedMemoryPath(file.path));
    },
    read: async (
      input: string,
    ): Promise<{ content: string; sha: string } | null> => {
      const path = syncedPath(input);
      const entry = await (await world()).stat(worldStellaPath(path));
      if (!entry || entry.kind !== "file") return null;
      if (entry.size > MEMORY_SYNC_READ_MAX_BYTES) {
        throw new MemorySyncFileError(memorySyncTooLargeMessage(path, entry.size));
      }
      const bytes = await store.read(path);
      if (bytes === null) return null;
      return { content: decoder.decode(bytes), sha: await memorySha(bytes) };
    },
    write: async (
      input: string,
      content: string,
      expectSha: string | null,
    ): Promise<
      | { status: "written"; sha: string; bytes: number }
      | { status: "conflict"; actualSha: string | null }
    > => {
      const path = syncedPath(input);
      let prepared: { bytes: Uint8Array; sha: string };
      try {
        prepared = await prepareMemorySync(path, content);
      } catch (error) {
        throw new MemorySyncFileError(
          error instanceof Error ? error.message : String(error),
        );
      }
      const outcome = await store.write(
        path,
        prepared.bytes,
        prepared.sha,
        expectSha,
      );
      return outcome.ok
        ? {
            status: "written",
            sha: prepared.sha,
            bytes: prepared.bytes.byteLength,
          }
        : { status: "conflict", actualSha: outcome.actualSha };
    },
    remove: async (
      input: string,
      expectSha: string,
    ): Promise<
      | { status: "deleted" | "missing" }
      | { status: "conflict"; actualSha: string | null }
    > => {
      const relative = syncedPath(input);
      const outcome = await removeIfUnchanged(
        await world(),
        fence,
        worldStellaPath(relative),
        expectSha,
      );
      if (outcome.status !== "busy") return outcome;
      throw new Error(
        `memory: ${relative} kept changing while it was being deleted; nothing was deleted. Try again.`,
      );
    },
  };
};

export const WORLD_MEMORY_WIPE_PATHS: readonly string[] = [
  worldStellaPath(MEMORIES_DIR),
  worldStellaPath(WORLD_PERSONALITY_FILE),
  worldStellaPath(MEMORY_LAYOUT_BACKUP_DIR),
];

export const wipeWorldMemory = (world: MemoryWorld): Promise<number> =>
  world.erasePaths(WORLD_MEMORY_WIPE_PATHS);
