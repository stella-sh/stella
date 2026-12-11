export type WorldKind = "file" | "dir" | "symlink";

export type WorldEntry = {
  path: string;
  kind: WorldKind;
  mode: number;
  mtime: number;
  size: number;
  sha256?: string;
  target?: string;
};

export type WorldListingEntry = Omit<WorldEntry, "mtime"> & { mtime?: number };

export type WorldToolCall = {
  name: "Read" | "Write" | "Edit" | "Grep" | "apply_patch" | "glob";
  arguments: Record<string, unknown>;
};

export type WorldToolResult = { ok: boolean; output: string; revision: number };

export type WorldChanges = {
  revision: number;
  entries: WorldEntry[];
  deleted: string[];
  resync: boolean;
};

export type WorldBlobPutOutcome =
  | { sha256: string; accepted: true }
  | { sha256: string; accepted: false; error: string };

export const WORLD_CHUNK_BYTES = 512 * 1024;
export const WORLD_BLOB_FRAME_HEADER_BYTES = 40;
export const WORLD_BLOB_BATCH_MAX_BYTES = 32 * 1024 * 1024;
export const WORLD_BLOB_BATCH_MAX_COUNT = 512;
export const WORLD_BLOB_BATCH_MAX_WIRE_BYTES =
  WORLD_BLOB_BATCH_MAX_BYTES +
  WORLD_BLOB_BATCH_MAX_COUNT * WORLD_BLOB_FRAME_HEADER_BYTES;
export const WORLD_R2_THRESHOLD_BYTES = 4 * 1024 * 1024;
/**
 * Largest single file a save holds: as big as a save may be (and about the sandbox's whole disk). Such files go to R2
 * in parts straight from the sandbox; 16 MiB parts allow up to 160 GiB, so the save, not R2, is the bound.
 */
export const WORLD_FILE_LIMIT_BYTES = 20 * 1024 * 1024 * 1024;
/** Largest file the world itself takes in (staged in its database): the older upload paths, and small writes. */
export const WORLD_STAGED_FILE_LIMIT_BYTES = 256 * 1024 * 1024;
export const WORLD_READ_LIMIT_BYTES = 8 * 1024 * 1024;
export const WORLD_QUOTA_BYTES = 4 * 1024 * 1024 * 1024;
export const WORLD_PATH_LIMIT_BYTES = 1024;
export const WORLD_CHANGE_LOG_MAX_ROWS = 10_000;

/** The last entry of an export that left its R2-stored files out: the list of them, moved out of the workspace on arrival. */
export const WORLD_DEFERRED_LIST_PATH = ".stella-world-deferred.json";
/**
 * Beside the world root: the large files' index entries, written by the restore so the executor's first save scan takes
 * their sums instead of reading files still arriving. The executor reads the same name (`world-sync.ts`).
 */
export const WORLD_DEFERRED_INDEX_NAME = ".stella-world-deferred-index.json";
