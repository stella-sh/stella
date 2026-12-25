import {
  baseName,
  isWorldDrivePath,
  normalizeWorldPath,
  parentPath,
  pathWithin,
} from "./path.js";
import { WORLD_CAPABILITY_TTL_MS } from "../world-capability.js";
import { abortUpload } from "./abort-uploads.js";
import { executeWorldTool, type WorldToolFileApi } from "./tools.js";
import {
  IncrementalSha256,
  sha256BytesHexSync,
  sha256StringHexSync,
} from "./sha256.js";
import {
  WORLD_BLOB_BATCH_MAX_BYTES,
  WORLD_BLOB_BATCH_MAX_COUNT,
  WORLD_BLOB_BATCH_MAX_WIRE_BYTES,
  WORLD_BLOB_FRAME_HEADER_BYTES,
  WORLD_CHUNK_BYTES,
  WORLD_CHANGE_LOG_KEEP_ROWS,
  WORLD_CHANGE_LOG_MAX_ROWS,
  WORLD_FILE_LIMIT_BYTES,
  WORLD_STAGED_FILE_LIMIT_BYTES,
  WORLD_QUOTA_BYTES,
  WORLD_R2_THRESHOLD_BYTES,
  WORLD_DEFERRED_LIST_PATH,
  WORLD_READ_LIMIT_BYTES,
  type WorldBlobPutOutcome,
  type WorldEntry,
  type WorldChanges,
  type WorldListingEntry,
  type WorldToolCall,
  type WorldToolResult,
} from "./types.js";
import {
  ObjectJournal,
  PACK_BYTES,
  type PackedRequest,
  packedRequests,
  readPackedRequest,
  PACK_DEAD_INDEX,
  PACK_MIN_FILES,
  PACK_REWRITE_META,
  PACK_SCHEMA,
  delayPackRewrite,
  readPacked,
  releaseMember,
  type BlobRow,
} from "./packs.js";
import { ARCHIVE_SCHEMA, WorldArchive } from "./history.js";
import { WORLD_ROOT } from "../workspace.js";
import { WORLD_CORE_DIRS, WORLD_SAVES_DIR, isWorldCorePath } from "@stella/contracts/cloud-tool-home";
import {
  WORLD_DATABASE_BUDGET_BYTES,
  WORLD_DATABASE_STAGING_LIMIT_BYTES,
  WORLD_SAVE_QUOTA_BYTES,
  localViewPath,
  savePrefix,
  storedViewPath,
  type WorldView,
} from "./view.js";

import { EXPORT_PIECE_BYTES, ExportMemory, type ExportNeed, type ExportShare, type ExportWaitReport } from "./export-memory.js";

type TarPage = {
  /** How many exports had been opened before this one. */
  order: number;
  manifest: string;
  sqlite: Set<string>;
  objects: Set<string>;
  paused?: { since: number; expire(): void };
};

type EmitChunk = (chunk: Uint8Array) => Promise<void>;

type NodeRow = {
  node_id: number;
  kind: "file" | "dir" | "symlink";
  mode: number;
  mtime: number;
  size: number;
  blob_sha256: string | null;
  target: string | null;
};

type EntryRow = NodeRow & { path: string; from_gen?: number };
type ChunkRow = { bytes: ArrayBuffer };
type MetaRow = { value: string };
type ManifestRow = {
  manifest_id: string;
  parent_manifest_id: string | null;
  fork_id: string;
  revision: number | null;
  sealed: number;
  scrubbed?: number;
  snap_gen: number | null;
  snap_revision: number | null;
};
type TarEntryRow = EntryRow & {
  blob_storage: "sqlite" | "r2" | null;
  blob_r2_key: string | null;
  pack_offset: number | null;
};
type TarPackLookupRow = { path: string; kind: EntryRow["kind"]; mode: number; mtime: number; node_id: number; key: string | null };
type ForkRow = {
  fork_id: string;
  kind: string;
  head_manifest_id: string;
  base_manifest_id: string | null;
  revision: number;
  created_by_thread_id: string | null;
  created_at: number;
};
type ChangeKind = "upsert" | "delete";
type ChangeRow = { revision: number; path: string; kind: ChangeKind };
type PendingChanges = { forkId: string; paths: Map<string, ChangeKind> };

const encoder = new TextEncoder();

class WorldBlobStreamReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private current: Uint8Array<ArrayBufferLike> = new Uint8Array();
  private offset = 0;
  private consumed = 0;

  constructor(
    stream: ReadableStream<Uint8Array>,
    private readonly maxBytes: number,
  ) {
    this.reader = stream.getReader();
  }

  private async next(): Promise<boolean> {
    const part = await this.reader.read();
    if (part.done) return false;
    this.current = part.value;
    this.offset = 0;
    return true;
  }

  async readExact(
    size: number,
    options: { allowEnd?: boolean } = {},
  ): Promise<Uint8Array | null> {
    const output = new Uint8Array(size);
    let written = 0;
    while (written < size) {
      if (this.offset === this.current.byteLength && !(await this.next())) {
        if (written === 0 && options.allowEnd) return null;
        throw new Error("Truncated world blob frame.");
      }
      const available = this.current.byteLength - this.offset;
      const length = Math.min(available, size - written);
      output.set(
        this.current.subarray(this.offset, this.offset + length),
        written,
      );
      this.offset += length;
      written += length;
      this.consumed += length;
      if (this.consumed > this.maxBytes) {
        throw new Error("World blob batch exceeds the 32 MiB request limit.");
      }
    }
    return output;
  }
}

const bytesToHex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const frameLength = (header: Uint8Array): number => {
  const value = new DataView(
    header.buffer,
    header.byteOffset + 32,
    8,
  ).getBigUint64(0, false);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("World blob frame length is invalid.");
  }
  return Number(value);
};

export const WORLD_SCHEMA = [
  ...PACK_SCHEMA,
  ...ARCHIVE_SCHEMA,
  "CREATE TABLE IF NOT EXISTS world_chunks(sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, bytes BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS world_blobs(sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, storage TEXT NOT NULL CHECK(storage IN ('sqlite','r2')), r2_key TEXT)",
  "CREATE TABLE IF NOT EXISTS world_blob_chunks(blob_sha256 TEXT NOT NULL, ordinal INTEGER NOT NULL, chunk_sha256 TEXT NOT NULL, PRIMARY KEY(blob_sha256, ordinal))",
  "CREATE TABLE IF NOT EXISTS world_nodes(node_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('file','dir','symlink')), mode INTEGER NOT NULL, mtime INTEGER NOT NULL, size INTEGER NOT NULL, blob_sha256 TEXT, target TEXT)",
  "CREATE TABLE IF NOT EXISTS world_dirents(manifest_id TEXT NOT NULL, parent_path TEXT NOT NULL, name TEXT NOT NULL, node_id INTEGER NOT NULL, from_gen INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(manifest_id, parent_path, name))",
  "CREATE TABLE IF NOT EXISTS world_manifests(manifest_id TEXT PRIMARY KEY, parent_manifest_id TEXT, fork_id TEXT NOT NULL, history_cursor TEXT, created_at INTEGER NOT NULL, revision INTEGER, sealed INTEGER NOT NULL DEFAULT 0, scrubbed INTEGER NOT NULL DEFAULT 0, snap_gen INTEGER, snap_revision INTEGER)",
  "CREATE TABLE IF NOT EXISTS world_tombstones(manifest_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(manifest_id, path))",
  "CREATE TABLE IF NOT EXISTS world_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS world_forks(fork_id TEXT PRIMARY KEY, kind TEXT CHECK(kind IN ('shared','fork','new')), head_manifest_id TEXT NOT NULL, base_manifest_id TEXT, revision INTEGER NOT NULL, created_by_thread_id TEXT, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS world_changes(fork_id TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('upsert','delete')), PRIMARY KEY(fork_id, revision, path))",
  "CREATE TABLE IF NOT EXISTS world_upload_parts(upload_id TEXT NOT NULL, ordinal INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(upload_id, ordinal))",
  "CREATE TABLE IF NOT EXISTS world_blob_pins(sha256 TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS world_r2_garbage(r2_key TEXT PRIMARY KEY)",
  "CREATE TABLE IF NOT EXISTS world_push_receipts(push_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, previous_revision INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS world_r2_uploads(sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, part_bytes INTEGER NOT NULL, r2_key TEXT NOT NULL, upload_id TEXT NOT NULL, parts TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS world_history(path TEXT NOT NULL, to_gen INTEGER NOT NULL, from_gen INTEGER NOT NULL, node_id INTEGER NOT NULL, PRIMARY KEY(path, to_gen)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS world_gc_blobs(sha256 TEXT PRIMARY KEY) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS world_dirents_manifest ON world_dirents(manifest_id)",
  "CREATE INDEX IF NOT EXISTS world_dirents_manifest_path ON world_dirents(manifest_id, CASE WHEN parent_path = '' THEN name ELSE parent_path || '/' || name END)",
  "CREATE INDEX IF NOT EXISTS world_nodes_blob ON world_nodes(blob_sha256)",
  "CREATE INDEX IF NOT EXISTS world_blob_chunks_chunk ON world_blob_chunks(chunk_sha256)",
  "CREATE INDEX IF NOT EXISTS world_changes_revision ON world_changes(fork_id, revision)",
  "CREATE INDEX IF NOT EXISTS world_manifests_fork ON world_manifests(fork_id)",
  "CREATE INDEX IF NOT EXISTS world_dirents_node ON world_dirents(node_id)",
  "CREATE INDEX IF NOT EXISTS world_manifests_parent ON world_manifests(parent_manifest_id)",
  "CREATE INDEX IF NOT EXISTS world_forks_head ON world_forks(head_manifest_id)",
  "CREATE INDEX IF NOT EXISTS world_forks_base ON world_forks(base_manifest_id)",
  "CREATE INDEX IF NOT EXISTS world_blob_pins_expires ON world_blob_pins(expires_at)",
  "CREATE INDEX IF NOT EXISTS world_history_node ON world_history(node_id)",
  "CREATE INDEX IF NOT EXISTS world_manifests_snap_gen ON world_manifests(snap_gen) WHERE snap_gen IS NOT NULL",
] as const;

const byteView = (value: ArrayBuffer | Uint8Array): Uint8Array =>
  value instanceof Uint8Array ? value : new Uint8Array(value);

const rowEntry = (row: EntryRow): WorldEntry => ({
  path: row.path,
  kind: row.kind,
  mode: row.mode,
  mtime: row.mtime,
  size: row.size,
  ...(row.blob_sha256 ? { sha256: row.blob_sha256 } : {}),
  ...(row.target !== null ? { target: row.target } : {}),
});

const assertStoredPath = (path: string): void => {
  if (isWorldDrivePath(path)) {
    throw new Error(
      `${path} is in the user's drive, which is stored in the drive rather than in the world.`,
    );
  }
};

const sameWorldContent = (
  existing: WorldEntry,
  incoming: WorldListingEntry,
): boolean =>
  existing.kind === incoming.kind &&
  existing.mode === incoming.mode &&
  (existing.kind === "dir" ||
    incoming.mtime === undefined ||
    Math.abs(existing.mtime - incoming.mtime) <= 1) &&
  (existing.kind === "dir" ||
    (existing.kind === "file" &&
      existing.sha256 === incoming.sha256 &&
      existing.size === incoming.size) ||
    (existing.kind === "symlink" && existing.target === incoming.target));

/** SQLite orders TEXT by its UTF-8 bytes, which is code point order; JavaScript's < compares UTF-16 units. */
const compareStoredPaths = (left: string, right: string): number => {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a === b) continue;
    const aSurrogate = a >= 0xd800 && a <= 0xdfff;
    const bSurrogate = b >= 0xd800 && b <= 0xdfff;
    if (aSurrogate !== bSurrogate) return aSurrogate ? 1 : -1;
    return a - b;
  }
  return left.length - right.length;
};

const direntParts = (path: string): { parent: string; name: string } => ({
  parent: parentPath(path),
  name: baseName(path),
});

/** A tar size field: octal up to 8 GiB, GNU base-256 (read by GNU tar and bsdtar) past it. */
const tarSize = (value: number): Uint8Array => {
  if (value < 8 ** 11) return tarOctal(value, 12);
  const field = new Uint8Array(12);
  let rest = BigInt(value);
  for (let index = 11; index > 0; index -= 1) {
    field[index] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  field[0] = 0x80;
  return field;
};

const tarOctal = (value: number, length: number): Uint8Array =>
  encoder.encode(value.toString(8).padStart(length - 1, "0") + "\0");

const tarString = (value: string, length: number): Uint8Array => {
  const output = new Uint8Array(length);
  output.set(encoder.encode(value).subarray(0, length));
  return output;
};

/*
 * Schema 6: snapshots are copy-on-write. A checkpoint no longer copies the live tree; it records the snapshot
 * generation (world_meta snap_gen) and bumps it. Live rows carry the generation they were written in (from_gen); a live
 * row some snapshot can see (from_gen < snap_gen) is moved to world_history (path, from_gen, to_gen) when it is
 * replaced or deleted, and anything else is changed in place. Snapshot G is the live rows with from_gen <= G plus the
 * history rows with from_gen <= G < to_gen, so a checkpoint writes O(1) rows and a change O(changed) rows. Manifests
 * sealed before schema 6 keep their full copies in world_dirents and read as before. World code older than this schema
 * cannot read a schema-6 snapshot (it refuses: such manifests keep revision NULL) and its full-scan GC would drop nodes
 * only history still uses, so cloud-builder never rolls back below it.
 */
// Schema 7 only adds nullable offsets and empty tables. Deploy its readers and
// collector first; a worker which writes packs must never roll back below 7.
// Schema 8 also reads immutable archive pages (including past the SQL history
// boundary); roll back only to its reader once archiving has begun.
const WORLD_SCHEMA_VERSION = "8";
const SNAP_GEN_META = "snap_gen";
const GC_FULL_META = "gc_full";
const GC_MANIFEST_META = "gc_manifest:";
const STORED_BYTES_META = "stored_bytes:";
const CHANGE_COUNT_META = "change_count:";
const DIRENT_PATH_EXPR =
  "CASE WHEN d.parent_path = '' THEN d.name ELSE d.parent_path || '/' || d.name END";
const NON_DRIVE_DIRENT_SQL =
  "NOT (d.parent_path = '' AND d.name = 'drive') AND d.parent_path <> 'drive' AND substr(d.parent_path, 1, 6) <> 'drive/'";
const SAVES_DIRENT_SQL = `(d.parent_path = '${WORLD_SAVES_DIR}' OR substr(d.parent_path, 1, ${WORLD_SAVES_DIR.length + 1}) = '${WORLD_SAVES_DIR}/')`;
const SAVE_ACCESS_META = "save_access:";
const LEGACY_SAVE_META = "legacy_save";
const UPLOAD_PART_META = "upload_part:";
/** R2 multipart parts other than the last must all be one size of at least 5 MiB. */
export const WORLD_R2_MIN_PART_BYTES = 5 * 1024 * 1024;
// Only a paused stream (never an active read) can be abandoned. Explicitly
// close it before unlinking sources; a normal long pull can take many hours.
const WORLD_EXPORT_IDLE_MS = 30 * 60_000;
export const WORLD_R2_MAX_PART_BYTES = 96 * 1024 * 1024;
const WORLD_R2_UPLOAD_TTL_MS = 7 * 86_400_000;

type WorldR2UploadRow = {
  sha256: string;
  size: number;
  part_bytes: number;
  r2_key: string;
  upload_id: string;
  parts: string;
  created_at: number;
};

export type WorldR2UploadState = { exists: true } | { exists: false; parts: number[] };

export type WorldR2UploadTarget = {
  r2Key: string;
  uploadId: string;
  size: number;
  partBytes: number;
  parts: Record<number, string>;
};
const IS_DRIVE_DIRENT_SQL =
  "((d.parent_path = '' AND d.name = 'drive') OR d.parent_path = 'drive' OR substr(d.parent_path, 1, 6) = 'drive/')";
const SQL_IN_CHUNK_SIZE = 90;
const CHANGE_INSERT_BATCH_SIZE = 20;
const CHANGES_SINCE_COALESCE_LIMIT = 1_000;
const TAR_OUTPUT_COALESCE_BYTES = 64 * 1024;
const TAR_BLOB_PREFETCH_MAX_COUNT = 64;
const TAR_BLOB_PREFETCH_MAX_BYTES = 2 * 1024 * 1024;
const EXPORT_GROUPS_AHEAD = 4;
/** Past this many exports at once each looks up fewer files at a time: the rows of a page take memory too. */
const EXPORTS_WITH_FULL_PAGES = 16;
/** Paths looked through at a time for the packs an export needs. */
const PACK_LOOKUP_ROWS = 4_096;
/** With fewer packed files than this, path order takes few reads as it is. */
const PACK_ORDER_MIN_FILES = 256;
/** Packs an export takes together: enough of them that it can keep all connections to storage busy. */
const PACKS_AT_ONCE_BYTES = 8 * 1024 * 1024;
const PACKS_AT_ONCE = 16;
const EXPORT_SIGN_OF_LIFE_MS = 10_000;
const EXPORT_SIGN_OF_LIFE_BYTES = 32 * 1024;
/**
 * How long an uploaded file is kept before the save that lists it commits. It must outlast a slow save and its retries:
 * a file dropped earlier is asked for again, so a save longer than this never ends.
 */
const WORLD_BLOB_PIN_TTL_MS = 6 * 60 * 60_000;
const GC_ALARM_DELAY_MS = 1_000;

const splitUstarPath = (
  value: string,
): { name: string; prefix: string } | null => {
  if (value.length <= 100 && !/[^\x00-\x7f]/u.test(value)) {
    return { name: value, prefix: "" };
  }
  if (encoder.encode(value).byteLength <= 100) {
    return { name: value, prefix: "" };
  }
  let best = -1;
  for (let index = value.indexOf("/"); index > 0; index = value.indexOf("/", index + 1)) {
    if (
      encoder.encode(value.slice(0, index)).byteLength <= 155 &&
      encoder.encode(value.slice(index + 1)).byteLength <= 100
    ) {
      best = index;
    }
  }
  return best < 0
    ? null
    : { name: value.slice(best + 1), prefix: value.slice(0, best) };
};

type TarHeaderOptions = {
  archivePath?: string;
  linkTarget?: string;
  size?: number;
  typeFlag?: number;
};

const tarHeader = (
  entry: WorldEntry,
  options: TarHeaderOptions = {},
): Uint8Array => {
  const header = new Uint8Array(512);
  const archivePath =
    options.archivePath ??
    (entry.kind === "dir" ? `${entry.path}/` : entry.path);
  // A PAX record carries the real value when it cannot fit in the legacy ustar fields.
  const pathParts = splitUstarPath(archivePath) ?? {
    name: "PaxFiles/stella",
    prefix: "",
  };
  const linkTarget = options.linkTarget ?? entry.target ?? "";
  header.set(tarString(pathParts.name, 100), 0);
  header.set(tarOctal(entry.mode & 0o7777, 8), 100);
  header.set(tarOctal(0, 8), 108);
  header.set(tarOctal(0, 8), 116);
  header.set(
    tarSize(options.size ?? (entry.kind === "file" ? entry.size : 0)),
    124,
  );
  // A time before 1970 has no ustar form; its PAX record carries it.
  header.set(tarOctal(Math.max(0, Math.floor(entry.mtime / 1000)), 12), 136);
  header.fill(0x20, 148, 156);
  header[156] =
    options.typeFlag ??
    (entry.kind === "file" ? 0x30 : entry.kind === "dir" ? 0x35 : 0x32);
  // Keep a nonempty legacy linkname for readers that determine link type
  // before applying the authoritative PAX linkpath (notably libarchive).
  header.set(
    tarString(
      encoder.encode(linkTarget).byteLength <= 100
        ? linkTarget
        : "PaxLinks/stella",
      100,
    ),
    157,
  );
  header.set(encoder.encode("ustar\0"), 257);
  header.set(encoder.encode("00"), 263);
  header.set(tarString(pathParts.prefix, 155), 345);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.set(
    encoder.encode(checksum.toString(8).padStart(6, "0") + "\0 "),
    148,
  );
  return header;
};

const paxRecord = (key: "path" | "linkpath" | "mtime" | "comment", value: string): Uint8Array => {
  const body = `${key}=${value}\n`;
  let length = encoder.encode(`0 ${body}`).byteLength;
  for (;;) {
    const record = encoder.encode(`${length} ${body}`);
    if (record.byteLength === length) return record;
    length = record.byteLength;
  }
};

const paxPayload = (entry: WorldEntry): Uint8Array | null => {
  const records: Uint8Array[] = [];
  const archivePath = entry.kind === "dir" ? `${entry.path}/` : entry.path;
  // Old multipart uploaders could store equal-length bytes under the wrong
  // SHA. Let a streaming restore verify those files against the original hash.
  // PAX comment is ignored by ordinary tar, including older sandboxes.
  const checked = entry.kind === "file" && entry.size >= WORLD_R2_THRESHOLD_BYTES && entry.sha256;
  if (checked || !splitUstarPath(archivePath)) records.push(paxRecord("path", archivePath));
  if (checked) records.push(paxRecord("comment", "stella-sha256:" + checked));
  if (
    entry.kind === "symlink" &&
    encoder.encode(entry.target ?? "").byteLength > 100
  ) {
    records.push(paxRecord("linkpath", entry.target ?? ""));
  }
  // The ustar header holds whole seconds; milliseconds ride in a PAX record so a restore keeps them, and so does a
  // time before 1970 (a signed decimal: -1 ms is "-0.001").
  if (entry.mtime % 1000 !== 0 || entry.mtime < 0) {
    const magnitude = Math.abs(entry.mtime);
    records.push(
      paxRecord(
        "mtime",
        `${entry.mtime < 0 ? "-" : ""}${Math.floor(magnitude / 1000)}.${String(magnitude % 1000).padStart(3, "0")}`,
      ),
    );
  }
  if (records.length === 0) return null;
  const payload = new Uint8Array(
    records.reduce((total, record) => total + record.byteLength, 0),
  );
  let offset = 0;
  for (const record of records) {
    payload.set(record, offset);
    offset += record.byteLength;
  }
  return payload;
};

/** A global PAX header with nothing but a comment. Large enough that curl's limit of 1 KB/s over a minute sees it. */
const tarComment = (): Uint8Array => {
  const start = encoder.encode(`${EXPORT_SIGN_OF_LIFE_BYTES} comment=`);
  const block = new Uint8Array(512 + EXPORT_SIGN_OF_LIFE_BYTES).fill(0x20);
  block.set(tarHeader(
    { path: "PaxHeaders/stella", kind: "file", mode: 0o644, mtime: 0, size: EXPORT_SIGN_OF_LIFE_BYTES },
    { typeFlag: 0x67 },
  ));
  block.set(start, 512);
  block[block.byteLength - 1] = 0x0a;
  return block;
};

export class WorldSqlStore implements WorldToolFileApi {
  private readonly objects: ObjectJournal;
  private readonly archive: WorldArchive;
  private pendingChanges: PendingChanges | null = null;
  private readonly changeCounts = new Map<string, number>();
  private readonly forkCache = new Map<string, ForkRow>();
  private readonly saveAccessCache = new Map<string, number>();
  private readonly changeFloorCache = new Map<string, number>();
  private readonly writeFenceCache = new Map<string, Record<string, number>>();
  /** Stored bytes of live files by bucket ("world" = outside saves, "save:<key>"), mirroring world_meta stored_bytes:*. */
  private readonly storedBytesCache = new Map<string, number>();
  /** Byte changes of the running mutation, by bucket; written to world_meta when it commits. */
  private pendingStoredBytes: Map<string, number> | null = null;
  private readonly cleanParentCache = new Map<string, string | null>();
  private liveParentIdCache: { liveId: string; parentId: string | null } | null =
    null;
  private snapGenCache: number | null = null;
  private verifiedDirs: Set<string> | null = null;
  private readonly streamingExports = new Set<symbol>();
  private readonly tarPages = new Set<TarPage>();
  private exportsOpened = 0;
  /** Told, at most once a minute, that exports had to wait for memory. */
  onExportsWaited: (report: ExportWaitReport) => void = () => undefined;
  /** The pack an export last began to read from storage: one that starts now joins there. */
  private exportsAtPack = "";
  private readonly exportMemory = new ExportMemory(
    () => this.now(),
    () => this.tarPages.size,
    (request, givenUp) => readPackedRequest(this.bucket, request, givenUp),
    (report) => this.onExportsWaited(report),
  );
  private r2ScopeCache: string | null = null;
  private durableGcDirtyCache: boolean | null = null;
  private earliestPinExpiryCache: number | null | undefined = undefined;

  constructor(
    private readonly sql: SqlStorage,
    private readonly bucket: Pick<R2Bucket, "get" | "put" | "delete" | "createMultipartUpload" | "resumeMultipartUpload">,
    private readonly now: () => number,
    private readonly worldScope: string,
    private readonly atomic: (run: () => void) => void,
  ) {
    this.objects = new ObjectJournal(sql, bucket, now);
    this.archive = new WorldArchive(sql, bucket, this.objects, () => this.scopedR2Prefix(), atomic, () => this.streamingExports.size > 0);
  }

  /** Snapshot lookups can now also await R2 pages. Hold the same fence as tar
   * readers until a complete response is ready, including across cold GC. */
  async reading<T>(run: () => Promise<T>): Promise<T> {
    const token = Symbol("read");
    this.streamingExports.add(token);
    try {
      return await run();
    } finally {
      this.streamingExports.delete(token);
    }
  }
  private isGcDirty(): boolean {
    if (this.durableGcDirtyCache !== null) return this.durableGcDirtyCache;
    const row = this.sql
      .exec<MetaRow>("SELECT value FROM world_meta WHERE key = 'gc_dirty'")
      .toArray()[0];
    this.durableGcDirtyCache = row?.value === "1";
    return this.durableGcDirtyCache;
  }

  private markGcDirty(): void {
    if (this.durableGcDirtyCache === true) return;
    this.durableGcDirtyCache = true;
    this.sql.exec(
      "INSERT INTO world_meta(key, value) VALUES ('gc_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
    );
  }

  private clearGcDirty(): void {
    this.durableGcDirtyCache = false;
    this.sql.exec("DELETE FROM world_meta WHERE key = 'gc_dirty'");
  }

  private earliestPinExpiry(): number | null {
    if (this.earliestPinExpiryCache !== undefined) {
      return this.earliestPinExpiryCache;
    }
    const row = this.sql
      .exec<{ earliest: number | null }>(
        "SELECT MIN(expires_at) AS earliest FROM world_blob_pins",
      )
      .toArray()[0];
    const earliest =
      typeof row?.earliest === "number" && Number.isFinite(row.earliest)
        ? row.earliest
        : null;
    this.earliestPinExpiryCache = earliest;
    return earliest;
  }

  nextGcAlarmAt(): number | null {
    if (this.isGcDirty() || this.objects.pending() || this.archive.pending(this.snapGen())) {
      return this.now() + GC_ALARM_DELAY_MS;
    }
    const due = [this.earliestPinExpiry(), this.packRewriteAt()].filter((at) => at !== null);
    return due.length ? Math.max(this.now(), Math.min(...due)) + GC_ALARM_DELAY_MS : null;
  }

  needsGc(): boolean {
    return this.nextGcAlarmAt() !== null;
  }

  private r2Scope(): string {
    if (this.r2ScopeCache) return this.r2ScopeCache;
    const existing = this.sql
      .exec<MetaRow>("SELECT value FROM world_meta WHERE key = 'r2_scope'")
      .toArray()[0]?.value;
    if (existing) {
      this.r2ScopeCache = existing;
      return existing;
    }
    const generated = this.worldScope
      ? sha256StringHexSync(this.worldScope).slice(0, 32)
      : crypto.randomUUID().replaceAll("-", "");
    this.sql.exec(
      "INSERT OR IGNORE INTO world_meta(key, value) VALUES ('r2_scope', ?)",
      generated,
    );
    const stored =
      this.sql
        .exec<MetaRow>("SELECT value FROM world_meta WHERE key = 'r2_scope'")
        .toArray()[0]?.value ?? generated;
    this.r2ScopeCache = stored;
    return stored;
  }

  scopedR2Prefix(): string {
    return `world-blobs/${this.r2Scope()}/`;
  }

  private newScopedR2Key(sha256: string): string {
    return `${this.scopedR2Prefix()}${sha256}/${crypto.randomUUID()}`;
  }

  private blobR2Key(blob: Pick<BlobRow, "sha256" | "r2_key">): string {
    return blob.r2_key ?? `blobs/${blob.sha256}`;
  }

  private invalidateCaches(): void {
    this.forkCache.clear();
    this.changeFloorCache.clear();
    this.writeFenceCache.clear();
    this.storedBytesCache.clear();
    this.pendingStoredBytes = null;
    this.cleanParentCache.clear();
    this.liveParentIdCache = null;
    this.snapGenCache = null;
    this.changeCounts.clear();
    this.durableGcDirtyCache = null;
    this.earliestPinExpiryCache = undefined;
  }

  initialize(): void {
    let previousVersion: string | undefined;
    try {
      previousVersion = this.sql
        .exec<MetaRow>(
          "SELECT value FROM world_meta WHERE key = 'schema_version'",
        )
        .toArray()[0]?.value;
    } catch {
      previousVersion = undefined;
    }
    // A later writer can be rolled back to this reader. A subsequent re-upgrade
    // must then revisit any old-format files written during the rollback.
    if (previousVersion === WORLD_SCHEMA_VERSION) {
      this.sql.exec("DELETE FROM world_meta WHERE key = 'packs_swept'");
      this.sql.exec(PACK_DEAD_INDEX);
      return;
    }
    // Tables first: an older world gets its new columns before any index names them.
    for (const statement of WORLD_SCHEMA) {
      if (statement.startsWith("CREATE TABLE")) this.sql.exec(statement);
    }
    // Added columns take their defaults without rewriting any row, so a world of any size upgrades in O(1).
    const direntColumns = this.sql
      .exec<{ name: string }>("PRAGMA table_info(world_dirents)")
      .toArray();
    if (!direntColumns.some((column) => column.name === "from_gen")) {
      this.sql.exec("ALTER TABLE world_dirents ADD COLUMN from_gen INTEGER NOT NULL DEFAULT 0");
    }
    const manifestColumns = this.sql
      .exec<{ name: string }>("PRAGMA table_info(world_manifests)")
      .toArray();
    if (!manifestColumns.some((column) => column.name === "revision")) {
      this.sql.exec("ALTER TABLE world_manifests ADD COLUMN revision INTEGER");
    }
    if (!manifestColumns.some((column) => column.name === "scrubbed")) {
      this.sql.exec(
        "ALTER TABLE world_manifests ADD COLUMN scrubbed INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!manifestColumns.some((column) => column.name === "snap_gen")) {
      this.sql.exec("ALTER TABLE world_manifests ADD COLUMN snap_gen INTEGER");
    }
    if (!manifestColumns.some((column) => column.name === "snap_revision")) {
      this.sql.exec("ALTER TABLE world_manifests ADD COLUMN snap_revision INTEGER");
    }
    const blobColumns = this.sql
      .exec<{ name: string }>("PRAGMA table_info(world_blobs)")
      .toArray();
    if (!blobColumns.some((column) => column.name === "pack_offset")) {
      this.sql.exec("ALTER TABLE world_blobs ADD COLUMN pack_offset INTEGER");
    }
    if (!blobColumns.some((column) => column.name === "r2_key")) {
      this.sql.exec("ALTER TABLE world_blobs ADD COLUMN r2_key TEXT");
    }
    for (const statement of WORLD_SCHEMA) {
      if (!statement.startsWith("CREATE TABLE")) this.sql.exec(statement);
    }
    this.sql.exec(
      `UPDATE world_manifests
          SET revision = (SELECT f.revision FROM world_forks f WHERE f.head_manifest_id = world_manifests.manifest_id)
        WHERE revision IS NULL
          AND EXISTS (SELECT 1 FROM world_forks f WHERE f.head_manifest_id = world_manifests.manifest_id)`,
    );
    const shared = this.sql
      .exec<ForkRow>("SELECT * FROM world_forks WHERE fork_id = 'shared'")
      .toArray()[0];
    if (!shared) {
      const live = `live:${crypto.randomUUID()}`;
      const ts = this.now();
      this.sql.exec(
        "INSERT INTO world_manifests(manifest_id, parent_manifest_id, fork_id, history_cursor, created_at, revision, sealed, scrubbed) VALUES (?, NULL, 'shared', NULL, ?, 0, 0, 0)",
        live,
        ts,
      );
      this.sql.exec(
        "INSERT INTO world_forks(fork_id, kind, head_manifest_id, base_manifest_id, revision, created_by_thread_id, created_at) VALUES ('shared', 'shared', ?, NULL, 0, NULL, ?)",
        live,
        ts,
      );
      this.sql.exec(
        "INSERT INTO world_meta(key, value) VALUES ('change_floor:shared', '0')",
      );
    }
    this.r2Scope();
    if (previousVersion !== undefined && Number(previousVersion) < 6) {
      // Tombstones were never read; schema 6 stops keeping them. Garbage the old full-scan collection would have found
      // is swept once, in bounded batches; after that, collection only looks at what a change released.
      this.sql.exec("DELETE FROM world_tombstones");
      this.sql.exec(
        "INSERT INTO world_meta(key, value) VALUES (?, '') ON CONFLICT(key) DO UPDATE SET value = ''",
        GC_FULL_META,
      );
      this.durableGcDirtyCache = null;
      this.markGcDirty();
    }
    this.sql.exec(
      "INSERT INTO world_meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      WORLD_SCHEMA_VERSION,
    );
  }

  /** The generation the next snapshot gets. Live rows written now carry it as from_gen. */
  private snapGen(): number {
    if (this.snapGenCache !== null) return this.snapGenCache;
    const value = Number(
      this.sql
        .exec<MetaRow>("SELECT value FROM world_meta WHERE key = ?", SNAP_GEN_META)
        .toArray()[0]?.value ?? "0",
    );
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid world snapshot generation.");
    this.snapGenCache = value;
    return value;
  }

  /**
   * A live row has left the live tree (the caller already replaced or deleted it in world_dirents). If a snapshot can
   * see it, it moves to world_history; otherwise its node goes, unless something else still points at it.
   */
  private retireLiveRow(row: EntryRow): void {
    const gen = this.snapGen();
    const fromGen = row.from_gen ?? 0;
    if (fromGen < gen) {
      // A path is closed at most once per generation: its next live row starts at this generation and is changed in
      // place. Should one ever be closed twice, the first version stays and the world keeps working.
      const kept = this.sql.exec(
        "INSERT INTO world_history(path, to_gen, from_gen, node_id) VALUES (?, ?, ?, ?) ON CONFLICT(path, to_gen) DO NOTHING",
        row.path,
        gen,
        fromGen,
        row.node_id,
      );
      if (kept.rowsWritten > 0) return;
    }
    this.dropNodeIfUnused(row.node_id);
  }

  /** Deletes a node nothing points at any more; its blob becomes a collection candidate. */
  private dropNodeIfUnused(nodeId: number, erase = false): void {
    const dropped = this.sql
      .exec<{ blob_sha256: string | null }>(
        `DELETE FROM world_nodes
          WHERE node_id = ?
            AND NOT EXISTS (SELECT 1 FROM world_dirents WHERE node_id = ?)
            AND NOT EXISTS (SELECT 1 FROM world_history WHERE node_id = ?)
          RETURNING blob_sha256`,
        nodeId,
        nodeId,
        nodeId,
      )
      .toArray()[0];
    if (dropped?.blob_sha256) {
      const sha = dropped.blob_sha256;
      this.noteBlobCandidate(sha);
      if (erase) this.unpinBlobs([sha]);
      else if (this.deferredWindow() > this.now() && this.blobRow(sha)?.storage === "r2") {
        this.pinBlob(sha, this.now() + WORLD_CAPABILITY_TTL_MS);
      }
    }
  }

  // A deferred restore has one non-renewable capability for the tar and
  // every subsequent range. Remember that an export could still be fetching,
  // not a pin per listed file per sandbox. Only actual releases get a durable
  // grace period; opening another tar never prolongs an already retired hash.
  private deferredThrough?: number;

  private deferredWindow(): number {
    return this.deferredThrough ??= Number(this.sql.exec<MetaRow>(
      "SELECT value FROM world_meta WHERE key='deferred_through'",
    ).toArray()[0]?.value ?? 0);
  }

  private startDeferredWindow(): void {
    const until = this.now() + WORLD_CAPABILITY_TTL_MS;
    this.sql.exec("INSERT OR REPLACE INTO world_meta(key,value) VALUES ('deferred_through',?)", String(until));
    this.deferredThrough = until;
  }

  private noteBlobCandidate(sha256: string): void {
    this.sql.exec("INSERT OR IGNORE INTO world_gc_blobs(sha256) VALUES (?)", sha256);
    this.markGcDirty();
  }

  private normalizeForkId(fork = "shared"): string {
    if (fork !== "shared") {
      throw new Error(`Invalid world fork: ${fork}`);
    }
    return fork;
  }

  private forkRow(fork = "shared"): ForkRow {
    const forkId = this.normalizeForkId(fork);
    const cached = this.forkCache.get(forkId);
    if (cached) return cached;
    const row = this.sql
      .exec<ForkRow>("SELECT * FROM world_forks WHERE fork_id = ?", forkId)
      .toArray()[0];
    if (!row) throw new Error(`World fork not found: ${forkId}`);
    this.forkCache.set(forkId, row);
    return row;
  }

  /**
   * Drops the oldest revisions until the log is back to WORLD_CHANGE_LOG_KEEP_ROWS, and raises the floor to the last
   * revision dropped. A sandbox at or past the floor still pulls just its changes; only one further behind
   * re-downloads the whole world. (Clearing the whole log here sent every sandbox of the owner into that full
   * download at once whenever one big save crossed the cap.) The newest revision always stays.
   */
  private trimChangeLog(forkId: string, revision: number): number {
    const cut = this.sql
      .exec<{ revision: number }>(
        "SELECT revision FROM world_changes WHERE fork_id = ? ORDER BY revision DESC LIMIT 1 OFFSET ?",
        forkId,
        WORLD_CHANGE_LOG_KEEP_ROWS,
      )
      .toArray()[0];
    const floor = cut ? Math.min(cut.revision, revision - 1) : 0;
    if (floor > this.changeFloor(forkId)) {
      this.sql.exec("DELETE FROM world_changes WHERE fork_id = ? AND revision <= ?", forkId, floor);
      this.sql.exec(
        "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        `change_floor:${forkId}`,
        String(floor),
      );
      this.changeFloorCache.set(forkId, floor);
    }
    return this.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM world_changes WHERE fork_id = ?", forkId)
      .one().count;
  }

  private changeFloor(forkId: string): number {
    const cached = this.changeFloorCache.get(forkId);
    if (cached !== undefined) return cached;
    const value = Number(
      this.sql
        .exec<MetaRow>(
          "SELECT value FROM world_meta WHERE key = ?",
          `change_floor:${forkId}`,
        )
        .toArray()[0]?.value ?? "0",
    );
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid world change floor.");
    }
    this.changeFloorCache.set(forkId, value);
    return value;
  }

  private revision(fork = "shared"): number {
    return this.forkRow(fork).revision;
  }

  /** Where a live file's bytes count: null for the drive, "save:<key>" under saves/<key>, otherwise "world". */
  private bytesBucket(path: string): string | null {
    if (isWorldDrivePath(path)) return null;
    const prefix = `${WORLD_SAVES_DIR}/`;
    if (!path.startsWith(prefix)) return "world";
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    return `save:${slash < 0 ? rest : rest.slice(0, slash)}`;
  }

  /**
   * Stored bytes of a bucket's live files. Kept in world_meta and moved by every change, so a quota check reads one
   * row; a bucket without a counter yet is summed once.
   */
  private storedBytes(bucket: string): number {
    const cached = this.storedBytesCache.get(bucket);
    if (cached !== undefined) return cached;
    const key = `${STORED_BYTES_META}${bucket}`;
    const stored = this.sql
      .exec<MetaRow>("SELECT value FROM world_meta WHERE key = ?", key)
      .toArray()[0]?.value;
    let total = stored === undefined ? Number.NaN : Number(stored);
    if (!Number.isSafeInteger(total)) {
      const manifest = this.liveManifest();
      total =
        bucket === "world"
          ? this.sql
              .exec<{ total: number }>(
                `SELECT COALESCE(SUM(n.size), 0) AS total
                   FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
                  WHERE d.manifest_id = ? AND n.kind = 'file' AND ${NON_DRIVE_DIRENT_SQL} AND NOT ${SAVES_DIRENT_SQL}`,
                manifest,
              )
              .one().total
          : this.subtreeStoredBytes(savePrefix(bucket.slice("save:".length)), manifest);
      this.sql.exec(
        "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        key,
        String(total),
      );
      // The sum already includes what the running mutation wrote so far.
      this.pendingStoredBytes?.delete(bucket);
    }
    this.storedBytesCache.set(bucket, total);
    return total;
  }

  private nonSaveStoredBytes(): number {
    return this.storedBytes("world");
  }

  private adjustLiveStoredBytes(path: string, delta: number): void {
    if (delta === 0) return;
    const bucket = this.bytesBucket(path);
    if (bucket === null) return;
    if (!this.pendingStoredBytes) {
      throw new Error("World bytes changed outside a mutation.");
    }
    this.pendingStoredBytes.set(bucket, (this.pendingStoredBytes.get(bucket) ?? 0) + delta);
  }

  /** Moves the counters of buckets that have one; a bucket without a counter is summed when first asked. */
  private commitStoredBytes(pending: Map<string, number>): void {
    for (const [bucket, delta] of pending) {
      if (delta === 0) continue;
      this.sql.exec(
        "UPDATE world_meta SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT) WHERE key = ?",
        delta,
        `${STORED_BYTES_META}${bucket}`,
      );
      const cached = this.storedBytesCache.get(bucket);
      if (cached !== undefined) this.storedBytesCache.set(bucket, cached + delta);
    }
  }

  /** After a failed mutation the counters it touched may not match the rows; they are summed again when next asked. */
  private forgetStoredBytes(buckets: Iterable<string>): void {
    for (const bucket of buckets) {
      this.sql.exec("DELETE FROM world_meta WHERE key = ?", `${STORED_BYTES_META}${bucket}`);
    }
  }

  private getLiveParentId(liveId: string): string | null {
    if (this.liveParentIdCache && this.liveParentIdCache.liveId === liveId) {
      return this.liveParentIdCache.parentId;
    }
    const row = this.sql
      .exec<{ parent_manifest_id: string | null }>(
        "SELECT parent_manifest_id FROM world_manifests WHERE manifest_id = ?",
        liveId,
      )
      .toArray()[0];
    const parentId = row?.parent_manifest_id ?? null;
    this.liveParentIdCache = { liveId, parentId };
    return parentId;
  }

  private clearCleanParent(forkId: string): void {
    if (this.cleanParentCache.get(forkId) === null) return;
    this.cleanParentCache.set(forkId, null);
    this.sql.exec(
      "DELETE FROM world_meta WHERE key = ?",
      `clean_parent:${forkId}`,
    );
  }

  private noteChange(forkId: string, path: string, kind: ChangeKind): void {
    if (!this.pendingChanges) {
      throw new Error("World change was recorded outside a mutation.");
    }
    if (this.pendingChanges.forkId !== forkId) {
      throw new Error("A world mutation cannot span forks.");
    }
    this.pendingChanges.paths.set(path, kind);
  }

  private async mutate<T>(
    fork: string | undefined,
    operation: () => Promise<T> | T,
  ): Promise<{
    value: T;
    revision: number;
  }> {
    const forkId = this.forkRow(fork).fork_id;
    const outer = this.pendingChanges === null;
    if (outer) {
      this.pendingChanges = { forkId, paths: new Map() };
      this.pendingStoredBytes = new Map();
      this.verifiedDirs = new Set();
    } else if (this.pendingChanges?.forkId !== forkId) {
      throw new Error("A world mutation cannot span forks.");
    }
    try {
      const value = await operation();
      if (!outer) return { value, revision: this.revision(forkId) };
      this.commitStoredBytes(this.pendingStoredBytes!);
      const changes = this.pendingChanges!.paths;
      if (changes.size === 0) return { value, revision: this.revision(forkId) };
      const forkRow = this.forkRow(forkId);
      const revision = forkRow.revision + 1;
      this.sql.exec(
        "UPDATE world_forks SET revision = ? WHERE fork_id = ?",
        revision,
        forkId,
      );
      forkRow.revision = revision;
      this.sql.exec(
        "UPDATE world_manifests SET revision = ? WHERE manifest_id = ?",
        revision,
        forkRow.head_manifest_id,
      );
      this.clearCleanParent(forkId);
      // Never keep an oversized single revision just because it is the latest.
      // Raising the floor forces only readers behind this save to resync.
      if (changes.size > WORLD_CHANGE_LOG_MAX_ROWS) {
        this.sql.exec("DELETE FROM world_changes WHERE fork_id=?", forkId);
        this.sql.exec("INSERT OR REPLACE INTO world_meta(key,value) VALUES(?,?),(?,'0')",
          `change_floor:${forkId}`, String(revision), `${CHANGE_COUNT_META}${forkId}`);
        this.changeFloorCache.set(forkId, revision);
        this.changeCounts.set(forkId, 0);
        return { value, revision };
      }
      const changeList = [...changes];
      for (let i = 0; i < changeList.length; i += CHANGE_INSERT_BATCH_SIZE) {
        const batch = changeList.slice(i, i + CHANGE_INSERT_BATCH_SIZE);
        // sql-binds: CHANGE_INSERT_BATCH_SIZE (20) rows x 4 columns = 80
        const placeholders = batch.map(() => "(?, ?, ?, ?)").join(", ");
        const bindings: unknown[] = [];
        for (const [path, kind] of batch) {
          bindings.push(forkId, revision, path, kind);
        }
        this.sql.exec(
          `INSERT INTO world_changes(fork_id, revision, path, kind) VALUES ${placeholders}`,
          ...bindings,
        );
      }
      // The log's size lives in world_meta, so a woken object doesn't count the whole log before its first save.
      const countKey = `${CHANGE_COUNT_META}${forkId}`;
      let count = this.changeCounts.get(forkId);
      if (count === undefined) {
        const stored = Number(
          this.sql
            .exec<MetaRow>("SELECT value FROM world_meta WHERE key = ?", countKey)
            .toArray()[0]?.value ?? Number.NaN,
        );
        count = Number.isSafeInteger(stored)
          ? stored + changes.size
          : this.sql
              .exec<{
                count: number;
              }>(
                "SELECT COUNT(*) AS count FROM world_changes WHERE fork_id = ?",
                forkId,
              )
              .one().count;
      } else {
        count += changes.size;
      }
      if (count > WORLD_CHANGE_LOG_MAX_ROWS) count = this.trimChangeLog(forkId, revision);
      this.sql.exec(
        "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        countKey,
        String(count),
      );
      this.changeCounts.set(forkId, count);
      return { value, revision };
    } catch (error) {
      if (outer) {
        const touched = [...(this.pendingStoredBytes?.keys() ?? [])];
        this.invalidateCaches();
        this.forgetStoredBytes(touched);
      }
      throw error;
    } finally {
      if (outer) {
        this.pendingChanges = null;
        this.pendingStoredBytes = null;
        this.verifiedDirs = null;
      }
    }
  }

  private liveManifest(fork = "shared"): string {
    return this.forkRow(fork).head_manifest_id;
  }

  private entryRow(path: string, manifestId: string): EntryRow | null {
    const parts = direntParts(path);
    return (
      this.sql
        .exec<EntryRow>(
          `SELECT (? || CASE WHEN parent_path = '' THEN '' ELSE '/' END || name) AS path,
              n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target, d.from_gen
         FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
        WHERE d.manifest_id = ? AND d.parent_path = ? AND d.name = ?`,
          parts.parent,
          manifestId,
          parts.parent,
          parts.name,
        )
        .toArray()[0] ?? null
    );
  }

  async stat(input: string): Promise<WorldEntry | null> {
    const path = normalizeWorldPath(input, { allowRoot: true });
    if (path === "")
      return { path: "", kind: "dir", mode: 0o755, mtime: 0, size: 0 };
    const row = this.entryRow(path, this.liveManifest());
    return row ? rowEntry(row) : null;
  }

  private indexedRangeRows(
    manifestId: string,
    after: string,
    before: string | null,
    limit: number,
  ): EntryRow[] {
    if (before === null) {
      return this.sql
        .exec<EntryRow>(
          `SELECT ${DIRENT_PATH_EXPR} AS path,
                  n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target
             FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
            WHERE d.manifest_id = ?
              AND (${DIRENT_PATH_EXPR}) > ?
            ORDER BY ${DIRENT_PATH_EXPR}
            LIMIT ?`,
          manifestId,
          after,
          limit,
        )
        .toArray();
    }
    return this.sql
      .exec<EntryRow>(
        `SELECT ${DIRENT_PATH_EXPR} AS path,
                n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target
           FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
          WHERE d.manifest_id = ?
            AND (${DIRENT_PATH_EXPR}) > ?
            AND (${DIRENT_PATH_EXPR}) < ?
          ORDER BY ${DIRENT_PATH_EXPR}
          LIMIT ?`,
        manifestId,
        after,
        before,
        limit,
      )
      .toArray();
  }

  private subtreeRows(prefix: string, manifestId: string): EntryRow[] {
    if (prefix === "") {
      return this.sql
        .exec<EntryRow>(
          `SELECT ${DIRENT_PATH_EXPR} AS path,
                  n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target, d.from_gen
             FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
            WHERE d.manifest_id = ?
            ORDER BY ${DIRENT_PATH_EXPR}`,
          manifestId,
        )
        .toArray();
    }
    const exact = this.entryRow(prefix, manifestId);
    const descendants = this.sql
      .exec<EntryRow>(
        `SELECT ${DIRENT_PATH_EXPR} AS path,
                n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target, d.from_gen
           FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
          WHERE d.manifest_id = ?
            AND (${DIRENT_PATH_EXPR}) > ?
            AND (${DIRENT_PATH_EXPR}) < ?
          ORDER BY ${DIRENT_PATH_EXPR}`,
        manifestId,
        `${prefix}/`,
        `${prefix}0`,
      )
      .toArray();
    return exact ? [exact, ...descendants] : descendants;
  }

  private subtreeStoredBytes(prefix: string, manifestId: string): number {
    if (isWorldDrivePath(prefix)) return 0;
    const exact = this.entryRow(prefix, manifestId);
    let total = exact?.kind === "file" ? exact.size : 0;
    if (!exact || exact.kind === "dir") {
      const desc = this.sql
        .exec<{ total: number }>(
          `SELECT COALESCE(SUM(n.size), 0) AS total
             FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
            WHERE d.manifest_id = ?
              AND (${DIRENT_PATH_EXPR}) > ?
              AND (${DIRENT_PATH_EXPR}) < ?
              AND n.kind = 'file'
              AND ${NON_DRIVE_DIRENT_SQL}`,
          manifestId,
          `${prefix}/`,
          `${prefix}0`,
        )
        .one();
      total += desc.total;
    }
    return total;
  }

  async list(
    input: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<{ entries: WorldEntry[]; cursor?: string }> {
    const prefix = normalizeWorldPath(input, { allowRoot: true });
    const cursor = options.cursor ? normalizeWorldPath(options.cursor) : "";
    const limit = Math.max(
      1,
      Math.min(10_000, Math.floor(options.limit ?? 1_000)),
    );
    const manifest = this.liveManifest();
    let rows: EntryRow[];
    if (prefix === "") {
      rows = this.indexedRangeRows(manifest, cursor, null, limit + 1);
    } else {
      const out: EntryRow[] = [];
      if (cursor < prefix) {
        const exact = this.entryRow(prefix, manifest);
        if (exact) out.push(exact);
      }
      const remaining = limit + 1 - out.length;
      if (remaining > 0) {
        const prefixSlash = `${prefix}/`;
        const rangeStart = cursor > prefixSlash ? cursor : prefixSlash;
        out.push(
          ...this.indexedRangeRows(manifest, rangeStart, `${prefix}0`, remaining),
        );
      }
      rows = out;
    }
    const hasMore = rows.length > limit;
    const entries = rows.slice(0, limit).map(rowEntry);
    const next = hasMore ? entries.at(-1)?.path : undefined;
    return { entries, ...(next ? { cursor: next } : {}) };
  }

  private blobRow(sha256: string): BlobRow | null {
    return (
      this.sql
        .exec<BlobRow>(
          "SELECT sha256, size, storage, r2_key, pack_offset FROM world_blobs WHERE sha256 = ?",
          sha256,
        )
        .toArray()[0] ?? null
    );
  }

  private blobRows(sha256s: readonly string[]): Map<string, BlobRow> {
    const result = new Map<string, BlobRow>();
    const unique = [...new Set(sha256s)];
    for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
      const batch = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
      // sql-binds: at most SQL_IN_CHUNK_SIZE (90) per batch
      const placeholders = batch.map(() => "?").join(", ");
      const rows = this.sql
        .exec<BlobRow>(
          `SELECT sha256, size, storage, r2_key, pack_offset FROM world_blobs WHERE sha256 IN (${placeholders})`,
          ...batch,
        )
        .toArray();
      for (const row of rows) result.set(row.sha256, row);
    }
    return result;
  }

  private databaseFull(incoming: number): boolean {
    return incoming > 0 && this.sql.databaseSize + incoming > WORLD_DATABASE_BUDGET_BYTES;
  }

  private async storeBlobInR2(sha256: string, bytes: Uint8Array): Promise<void> {
    const r2Key = this.newScopedR2Key(sha256);
    this.objects.begin(r2Key);
    try {
      await this.bucket.put(r2Key, bytes);
      this.atomic(() => {
        const inserted = this.sql.exec(
          "INSERT OR IGNORE INTO world_blobs(sha256, size, storage, r2_key) VALUES (?, ?, 'r2', ?)",
          sha256,
          bytes.byteLength,
          r2Key,
        );
        if (inserted.rowsWritten) this.objects.published(r2Key);
      });
    } finally {
      this.objects.abandon(r2Key);
    }
  }

  /**
   * Stores a batch's small files outside the full database: a few as an object each, more as one pack. Written one by
   * one, a save of 50,000 files makes 50,000 R2 writes and takes the better part of an hour.
   */
  private async storeSmallFiles(files: Map<string, Uint8Array>): Promise<void> {
    // Another batch may have stored some of them since they were read.
    for (const sha256 of this.blobRows([...files.keys()]).keys()) {
      this.pinBlob(sha256);
      files.delete(sha256);
    }
    if (files.size <= PACK_MIN_FILES) {
      const written = await Promise.allSettled([...files].map(async ([sha256, bytes]) => {
        await this.storeBlobInR2(sha256, bytes);
        this.pinBlob(sha256);
      }));
      // Not before every write has ended: one still running could outlive the workspace's deletion.
      for (const result of written) if (result.status === "rejected") throw result.reason;
      return;
    }
    let size = 0;
    const members = [...files].map(([sha256, { byteLength }]) => {
      const member = { sha256, size: byteLength, offset: size };
      size += byteLength;
      return member;
    });
    const bytes = new Uint8Array(size);
    for (const { sha256, offset } of members) bytes.set(files.get(sha256)!, offset);
    files.clear();
    await this.publishPack(bytes, members, (file, key) => {
      const added = this.sql.exec(
        "INSERT OR IGNORE INTO world_blobs(sha256, size, storage, r2_key, pack_offset) VALUES (?, ?, 'r2', ?, ?)",
        file.sha256, file.size, key, file.offset,
      );
      this.pinBlob(file.sha256);
      return added.rowsWritten > 0;
    });
  }

  /**
   * Writes a pack and, once R2 has checked and kept it, points the files at it in one transaction. A file `link` turns
   * down (stored elsewhere meanwhile, or gone) counts as a dead member, so its bytes are rewritten away like any other's.
   */
  private async publishPack<T extends { sha256: string; size: number }>(
    bytes: Uint8Array,
    files: readonly T[],
    link: (file: T, key: string) => boolean,
    finish?: () => void,
  ): Promise<void> {
    const key = `${this.scopedR2Prefix()}packs/1/${crypto.randomUUID()}`;
    this.objects.begin(key);
    try {
      if (files.length) await this.bucket.put(key, bytes, { sha256: sha256BytesHexSync(bytes) });
      this.atomic(() => {
        const linked = files.filter((file) => link(file, key));
        if (linked.length) {
          this.sql.exec(
            "INSERT INTO world_packs(key, bytes, members, live_bytes, live_count, count) VALUES (?, ?, ?, ?, ?, ?)",
            key, bytes.byteLength, JSON.stringify(linked.map(({ sha256 }) => sha256)),
            linked.reduce((sum, file) => sum + file.size, 0), linked.length, files.length,
          );
          this.objects.published(key);
          if (linked.length < files.length) delayPackRewrite(this.sql, this.now());
        }
        finish?.();
      });
    } finally {
      this.objects.abandon(key);
    }
  }

  /** When the next pack holding bytes of no file is due to be rewritten, or null when every pack is whole. */
  private packRewriteAt(): number | null {
    if (!this.sql.exec("SELECT 1 FROM world_packs WHERE live_count < count LIMIT 1").toArray().length) return null;
    const due = this.sql.exec<MetaRow>("SELECT value FROM world_meta WHERE key = ?", PACK_REWRITE_META).toArray()[0];
    return Math.max(Number(due?.value ?? 0), this.packRetryAt);
  }

  private packRetryAt = 0;
  private packAfter = "";

  /**
   * Rewrites one pack without the bytes of files that are gone, so deleting one file really deletes it however long its
   * neighbours live. One pack a call, and only once collection has settled: a deleted folder then takes its packs out
   * whole instead of rewriting each of them on the way. Runs beside reads and saves: the old object goes only at a
   * later collection, which waits for every read that may have looked it up.
   */
  async rewritePack(): Promise<void> {
    if (this.isGcDirty()) return;
    const due = this.packRewriteAt();
    if (due === null) {
      this.sql.exec("DELETE FROM world_meta WHERE key = ?", PACK_REWRITE_META);
      return;
    }
    if (due > this.now()) return;
    const next = () => this.sql.exec<{ key: string; members: string }>(
      "SELECT key, members FROM world_packs WHERE live_count < count AND key > ? ORDER BY key LIMIT 1", this.packAfter,
    ).toArray()[0];
    let pack = next();
    if (!pack) {
      this.packAfter = "";
      pack = next()!;
    }
    // Past it before trying: one unreadable pack must not keep the others from being cleaned.
    this.packAfter = pack.key;
    try {
      await this.rewriteWithoutDead(pack.key, JSON.parse(pack.members) as string[]);
      this.packRetryAt = 0;
    } catch (error) {
      this.packRetryAt = this.now() + 30_000;
      console.error(JSON.stringify({ level: "error", event: "world_pack_rewrite_failed", reason: String(error).slice(0, 200) }));
    }
  }

  private async rewriteWithoutDead(key: string, members: string[]): Promise<void> {
    const rows = [...this.blobRows(members).values()]
      .filter((row) => row.r2_key === key && row.pack_offset !== null)
      .sort((left, right) => left.pack_offset! - right.pack_offset!);
    const object = await this.bucket.get(key);
    if (!object) {
      // Its bytes are gone already, those of the files still in it included. Nothing is left to erase.
      this.sql.exec("UPDATE world_packs SET count = live_count WHERE key = ?", key);
      throw new Error(`Missing world pack with ${rows.length} files.`);
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    let length = 0;
    const files = rows.map((row) => {
      const from = row.pack_offset!;
      if (from + row.size > bytes.byteLength) throw new Error("Truncated world pack.");
      // Move the files that stay to the front. A damaged one moves as it is: it must not keep erased bytes alive.
      if (sha256BytesHexSync(bytes.subarray(from, from + row.size)) !== row.sha256) {
        console.error(JSON.stringify({ level: "error", event: "world_pack_member_damaged", sha256: row.sha256 }));
      }
      bytes.copyWithin(length, from, from + row.size);
      const file = { sha256: row.sha256, size: row.size, offset: length, from };
      length += row.size;
      return file;
    });
    await this.publishPack(
      bytes.subarray(0, length),
      files,
      (file, to) => this.sql.exec(
        "UPDATE world_blobs SET r2_key = ?, pack_offset = ? WHERE sha256 = ? AND r2_key = ? AND pack_offset = ?",
        to, file.offset, file.sha256, key, file.from,
      ).rowsWritten > 0,
      () => {
        this.sql.exec("DELETE FROM world_packs WHERE key = ?", key);
        this.objects.retire(key);
      },
    );
  }

  private async storeBlob(
    bytes: Uint8Array,
    expectedSha?: string,
  ): Promise<string> {
    if (bytes.byteLength > WORLD_STAGED_FILE_LIMIT_BYTES)
      throw new Error("File exceeds the 256 MiB limit for files written through the world.");
    const sha256 = sha256BytesHexSync(bytes);
    if (expectedSha && expectedSha !== sha256)
      throw new Error(
        `Blob sha256 mismatch: expected ${expectedSha}, received ${sha256}.`,
      );
    if (this.blobRow(sha256)) return sha256;
    if (bytes.byteLength > WORLD_R2_THRESHOLD_BYTES || this.databaseFull(bytes.byteLength)) {
      await this.storeBlobInR2(sha256, bytes);
      return sha256;
    }
    if (bytes.byteLength <= WORLD_CHUNK_BYTES) {
      this.sql.exec(
        "INSERT OR IGNORE INTO world_chunks(sha256, size, bytes) VALUES (?, ?, ?)",
        sha256,
        bytes.byteLength,
        bytes,
      );
      this.sql.exec(
        "INSERT INTO world_blob_chunks(blob_sha256, ordinal, chunk_sha256) VALUES (?, 0, ?)",
        sha256,
        sha256,
      );
    } else {
      for (
        let offset = 0, ordinal = 0;
        offset < bytes.byteLength;
        offset += WORLD_CHUNK_BYTES, ordinal += 1
      ) {
        const chunk = bytes.subarray(
          offset,
          Math.min(bytes.byteLength, offset + WORLD_CHUNK_BYTES),
        );
        const chunkSha = sha256BytesHexSync(chunk);
        this.sql.exec(
          "INSERT OR IGNORE INTO world_chunks(sha256, size, bytes) VALUES (?, ?, ?)",
          chunkSha,
          chunk.byteLength,
          chunk,
        );
        this.sql.exec(
          "INSERT INTO world_blob_chunks(blob_sha256, ordinal, chunk_sha256) VALUES (?, ?, ?)",
          sha256,
          ordinal,
          chunkSha,
        );
      }
    }
    this.sql.exec(
      "INSERT INTO world_blobs(sha256, size, storage) VALUES (?, ?, 'sqlite')",
      sha256,
      bytes.byteLength,
    );
    return sha256;
  }

  async maintainHistory(): Promise<void> {
    await this.archive.step(this.snapGen(), (node) => this.dropNodeIfUnused(node));
  }

  private async blobBytes(
    sha256: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    const blob = this.blobRow(sha256) ?? await this.archive.get("b", sha256);
    if (!blob) throw new Error(`Missing world blob ${sha256}.`);
    if (length === 0) return new Uint8Array();
    if (blob.storage === "r2") {
      const object = await this.bucket.get(this.blobR2Key(blob), {
        range: { offset: offset + (blob.pack_offset ?? 0), length },
      });
      if (!object) throw new Error(`Missing world R2 blob ${sha256}.`);
      const bytes = new Uint8Array(await object.arrayBuffer());
      if (bytes.byteLength !== length) throw new Error("Truncated world blob.");
      return bytes;
    }
    const first = Math.floor(offset / WORLD_CHUNK_BYTES);
    const last = Math.floor(
      Math.max(offset, offset + length - 1) / WORLD_CHUNK_BYTES,
    );
    const rows = this.sql
      .exec<ChunkRow>(
        `SELECT c.bytes FROM world_blob_chunks bc JOIN world_chunks c ON c.sha256 = bc.chunk_sha256
        WHERE bc.blob_sha256 = ? AND bc.ordinal BETWEEN ? AND ? ORDER BY bc.ordinal`,
        sha256,
        first,
        last,
      )
      .toArray();
    const joined = new Uint8Array(
      rows.reduce((total, row) => total + byteView(row.bytes).byteLength, 0),
    );
    let cursor = 0;
    for (const row of rows) {
      const bytes = byteView(row.bytes);
      joined.set(bytes, cursor);
      cursor += bytes.byteLength;
    }
    const inside = offset - first * WORLD_CHUNK_BYTES;
    return joined.slice(inside, inside + length);
  }

  async readFile(
    input: string,
    options: { offset?: number; length?: number; sha256?: string } = {},
  ): Promise<Uint8Array | null> {
    const path = normalizeWorldPath(input);
    const row = this.entryRow(path, this.liveManifest());
    if (!row) return null;
    if (row.kind !== "file" || !row.blob_sha256)
      throw new Error(`Path is not a file: ${path}`);
    if (options.sha256 !== undefined && row.blob_sha256 !== options.sha256) return null;
    if (
      options.offset !== undefined &&
      (!Number.isSafeInteger(options.offset) || options.offset < 0)
    ) {
      throw new Error("readFile offset must be a non-negative integer.");
    }
    if (
      options.length !== undefined &&
      (!Number.isSafeInteger(options.length) || options.length < 0)
    ) {
      throw new Error("readFile length must be a non-negative integer.");
    }
    const offset = options.offset ?? 0;
    const available = Math.max(0, row.size - offset);
    const requested =
      options.length ?? Math.min(available, WORLD_READ_LIMIT_BYTES);
    if (requested > WORLD_READ_LIMIT_BYTES)
      throw new Error("readFile length exceeds 8 MiB.");
    return this.blobBytes(
      row.blob_sha256,
      offset,
      Math.min(available, requested),
    );
  }

  private ensureParents(path: string, manifest: string, forkId: string): void {
    const segments = path.split("/").slice(0, -1);
    let current = "";
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment;
      if (this.verifiedDirs?.has(current)) continue;
      const existing = this.entryRow(current, manifest);
      if (existing) {
        if (existing.kind !== "dir")
          throw new Error(`Parent path is not a directory: ${current}`);
        this.verifiedDirs?.add(current);
        continue;
      }
      const node = this.sql
        .exec<{
          node_id: number;
        }>(
          "INSERT INTO world_nodes(kind, mode, mtime, size, blob_sha256, target) VALUES ('dir', 493, ?, 0, NULL, NULL) RETURNING node_id",
          this.now(),
        )
        .one();
      const parts = direntParts(current);
      this.sql.exec(
        "INSERT INTO world_dirents(manifest_id, parent_path, name, node_id, from_gen) VALUES (?, ?, ?, ?, ?)",
        manifest,
        parts.parent,
        parts.name,
        node.node_id,
        this.snapGen(),
      );
      this.verifiedDirs?.add(current);
      this.noteChange(forkId, current, "upsert");
    }
  }

  private putNode(
    entry: WorldListingEntry,
    manifest: string,
    forkId: string,
    knownPrior?: EntryRow | null,
  ): WorldEntry {
    const path = normalizeWorldPath(entry.path);
    assertStoredPath(path);
    this.ensureParents(path, manifest, forkId);
    // A directory this mutation created on the way to another path is not in the caller's view of what existed.
    const prior =
      knownPrior === undefined || (knownPrior === null && this.verifiedDirs?.has(path))
        ? this.entryRow(path, manifest)
        : knownPrior;
    const mtime = entry.mtime ?? this.now();
    const node = this.sql
      .exec<{
        node_id: number;
      }>(
        "INSERT INTO world_nodes(kind, mode, mtime, size, blob_sha256, target) VALUES (?, ?, ?, ?, ?, ?) RETURNING node_id",
        entry.kind,
        entry.mode,
        mtime,
        entry.size,
        entry.sha256 ?? null,
        entry.target ?? null,
      )
      .one();
    const parts = direntParts(path);
    this.sql.exec(
      "INSERT INTO world_dirents(manifest_id, parent_path, name, node_id, from_gen) VALUES (?, ?, ?, ?, ?) ON CONFLICT(manifest_id, parent_path, name) DO UPDATE SET node_id = excluded.node_id, from_gen = excluded.from_gen",
      manifest,
      parts.parent,
      parts.name,
      node.node_id,
      this.snapGen(),
    );
    if (prior) this.retireLiveRow(prior);
    const oldBytes = prior?.kind === "file" ? prior.size : 0;
    const newBytes = entry.kind === "file" ? entry.size : 0;
    this.adjustLiveStoredBytes(path, newBytes - oldBytes);
    if (entry.kind === "dir") this.verifiedDirs?.add(path);
    else this.verifiedDirs?.delete(path);
    this.noteChange(forkId, path, "upsert");
    return {
      path,
      kind: entry.kind,
      mode: entry.mode,
      mtime,
      size: entry.size,
      ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
      ...(entry.target !== undefined ? { target: entry.target } : {}),
    };
  }

  async writeFile(
    input: string,
    bytes: Uint8Array,
    options: { mode?: number; mtime?: number; baseRevision?: number } = {},
  ): Promise<WorldEntry & { revision: number }> {
    const forkId = this.forkRow().fork_id;
    const path = normalizeWorldPath(input);
    if (options.baseRevision !== undefined) {
      const crossing = this.fencedConflictPaths(forkId, options.baseRevision, [
        path,
      ]);
      if (crossing.length > 0) {
        throw new Error(`world_write_fence_conflict: ${crossing.join(", ")}`);
      }
    }
    const mutation = await this.mutate(forkId, async () => {
      if (bytes.byteLength > WORLD_READ_LIMIT_BYTES)
        throw new Error(
          "writeFile bytes exceed 8 MiB; use a streamed blob upload.",
        );
      const manifest = this.liveManifest(forkId);
      const prior = this.entryRow(path, manifest);
      if (prior && prior.kind !== "file")
        throw new Error(`Path is not a file: ${path}`);
      assertStoredPath(path);
      const priorSize = prior?.kind === "file" ? prior.size : 0;
      const projectedSize =
        this.nonSaveStoredBytes() - priorSize + bytes.byteLength;
      if (projectedSize > WORLD_QUOTA_BYTES)
        throw new Error("world_quota_exceeded");
      const sha256 = await this.storeBlob(bytes);
      return this.putNode(
        {
          path,
          kind: "file",
          mode: options.mode ?? prior?.mode ?? 0o644,
          mtime: options.mtime ?? this.now(),
          size: bytes.byteLength,
          sha256,
        },
        manifest,
        forkId,
        prior,
      );
    });
    return { ...mutation.value, revision: mutation.revision };
  }

  async mkdir(
    input: string,
    options: { mode?: number } = {},
  ): Promise<{ revision: number }> {
    const forkId = this.forkRow().fork_id;
    const mutation = await this.mutate(forkId, async () => {
      const path = normalizeWorldPath(input);
      const manifest = this.liveManifest(forkId);
      const existing = this.entryRow(path, manifest);
      if (existing) {
        if (existing.kind !== "dir")
          throw new Error(
            `Path already exists and is not a directory: ${path}`,
          );
        return;
      }
      this.putNode(
        {
          path,
          kind: "dir",
          mode: options.mode ?? 0o755,
          mtime: this.now(),
          size: 0,
        },
        manifest,
        forkId,
        null,
      );
    });
    return { revision: mutation.revision };
  }

  private deleteLiveEntryRow(
    entry: EntryRow,
    manifest: string,
    forkId: string,
  ): void {
    const parts = direntParts(entry.path);
    this.sql.exec(
      "DELETE FROM world_dirents WHERE manifest_id = ? AND parent_path = ? AND name = ?",
      manifest,
      parts.parent,
      parts.name,
    );
    this.retireLiveRow(entry);
    if (entry.kind === "file") {
      this.adjustLiveStoredBytes(entry.path, -entry.size);
    }
    if (entry.kind === "dir") this.verifiedDirs?.delete(entry.path);
    this.noteChange(forkId, entry.path, "delete");
  }

  async remove(
    input: string,
    options: { recursive?: boolean } = {},
  ): Promise<{ revision: number }> {
    const forkId = this.forkRow().fork_id;
    const mutation = await this.mutate(forkId, async () => {
      const path = normalizeWorldPath(input);
      const manifest = this.liveManifest(forkId);
      const exact = this.entryRow(path, manifest);
      if (exact && exact.kind !== "dir") {
        this.deleteLiveEntryRow(exact, manifest, forkId);
        return;
      }
      if (exact && !options.recursive) {
        if (this.hasChildren(path, forkId)) {
          throw new Error(`Directory is not empty: ${path}`);
        }
        this.deleteLiveEntryRow(exact, manifest, forkId);
        return;
      }
      const entries = this.subtreeRows(path, manifest);
      if (entries.length === 0) throw new Error(`Path not found: ${path}`);
      if (!options.recursive && entries.some((entry) => entry.path !== path))
        throw new Error(`Directory is not empty: ${path}`);
      for (const entry of entries.sort(
        (left, right) => right.path.length - left.path.length,
      )) {
        this.deleteLiveEntryRow(entry, manifest, forkId);
      }
    });
    return { revision: mutation.revision };
  }

  async rename(
    fromInput: string,
    toInput: string,
  ): Promise<{ revision: number }> {
    const forkId = this.forkRow().fork_id;
    const mutation = await this.mutate(forkId, async () => {
      const from = normalizeWorldPath(fromInput);
      const to = normalizeWorldPath(toInput);
      assertStoredPath(to);
      if (pathWithin(to, from))
        throw new Error("Cannot rename a path into itself.");
      const manifest = this.liveManifest(forkId);
      const fromRow = this.entryRow(from, manifest);
      if (fromRow && fromRow.kind !== "dir") {
        if (this.entryRow(to, manifest))
          throw new Error(`Path already exists: ${to}`);
        this.ensureParents(to, manifest, forkId);
        const toParts = direntParts(to);
        this.sql.exec(
          "INSERT INTO world_dirents(manifest_id, parent_path, name, node_id, from_gen) VALUES (?, ?, ?, ?, ?)",
          manifest,
          toParts.parent,
          toParts.name,
          fromRow.node_id,
          this.snapGen(),
        );
        if (fromRow.kind === "file") {
          this.adjustLiveStoredBytes(to, fromRow.size);
        }
        this.noteChange(forkId, to, "upsert");
        this.deleteLiveEntryRow(fromRow, manifest, forkId);
        return;
      }
      const entries = this.subtreeRows(from, manifest);
      if (entries.length === 0) throw new Error(`Path not found: ${from}`);
      if (this.entryRow(to, manifest))
        throw new Error(`Path already exists: ${to}`);
      this.ensureParents(to, manifest, forkId);
      for (const row of entries) {
        const suffix = row.path.slice(from.length);
        const nextPath = `${to}${suffix}`;
        const parts = direntParts(nextPath);
        this.sql.exec(
          "INSERT INTO world_dirents(manifest_id, parent_path, name, node_id, from_gen) VALUES (?, ?, ?, ?, ?)",
          manifest,
          parts.parent,
          parts.name,
          row.node_id,
          this.snapGen(),
        );
        if (row.kind === "file") {
          this.adjustLiveStoredBytes(nextPath, row.size);
        }
        this.noteChange(forkId, nextPath, "upsert");
      }
      for (const row of [...entries].sort(
        (left, right) => right.path.length - left.path.length,
      )) {
        this.deleteLiveEntryRow(row, manifest, forkId);
      }
    });
    return { revision: mutation.revision };
  }

  async symlink(input: string, target: string): Promise<{ revision: number }> {
    const forkId = this.forkRow().fork_id;
    const mutation = await this.mutate(forkId, async () => {
      const path = normalizeWorldPath(input);
      const manifest = this.liveManifest(forkId);
      if (this.entryRow(path, manifest))
        throw new Error(`Path already exists: ${path}`);
      this.putNode(
        {
          path,
          kind: "symlink",
          mode: 0o777,
          mtime: this.now(),
          size: encoder.encode(target).byteLength,
          target,
        },
        manifest,
        forkId,
        null,
      );
    });
    return { revision: mutation.revision };
  }

  private pinBlob(sha256: string, expiresAt = this.now() + WORLD_BLOB_PIN_TTL_MS): void {
    this.sql.exec(
      "INSERT INTO world_blob_pins(sha256, expires_at) VALUES (?, ?) ON CONFLICT(sha256) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at)",
      sha256,
      expiresAt,
    );
    if (
      this.earliestPinExpiryCache === null ||
      (typeof this.earliestPinExpiryCache === "number" &&
        expiresAt < this.earliestPinExpiryCache)
    ) {
      this.earliestPinExpiryCache = expiresAt;
    } else if (this.earliestPinExpiryCache !== undefined) {
      this.earliestPinExpiryCache = undefined;
    }
  }

  private async storeIncomingBlob(
    reader: WorldBlobStreamReader,
    expectedSha256: string,
    size: number,
    overflow?: (bytes: Uint8Array) => Promise<void>,
  ): Promise<WorldBlobPutOutcome> {
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > WORLD_STAGED_FILE_LIMIT_BYTES
    ) {
      throw new Error("World blob frame length is invalid.");
    }
    if (size <= WORLD_R2_THRESHOLD_BYTES) {
      const bytes =
        size === 0 ? new Uint8Array(0) : await reader.readExact(size);
      if (!bytes) throw new Error("Truncated world blob frame.");
      const receivedSha256 = sha256BytesHexSync(bytes);
      if (receivedSha256 !== expectedSha256) {
        return {
          sha256: expectedSha256,
          accepted: false,
          error: `sha256 mismatch: received ${receivedSha256}`,
        };
      }
      const stored = this.blobRow(expectedSha256);
      if (!stored && this.databaseFull(size)) {
        if (overflow) await overflow(bytes);
        else {
          await this.storeBlobInR2(expectedSha256, bytes);
          this.pinBlob(expectedSha256);
        }
        return { sha256: expectedSha256, accepted: true };
      }
      if (stored) {
        if (stored.size !== size) {
          return {
            sha256: expectedSha256,
            accepted: false,
            error: "stored blob size does not match the frame",
          };
        }
      } else if (size <= WORLD_CHUNK_BYTES) {
        this.sql.exec(
          "INSERT OR IGNORE INTO world_chunks(sha256, size, bytes) VALUES (?, ?, ?)",
          expectedSha256,
          size,
          bytes,
        );
        this.sql.exec(
          "INSERT INTO world_blob_chunks(blob_sha256, ordinal, chunk_sha256) VALUES (?, 0, ?)",
          expectedSha256,
          expectedSha256,
        );
        this.sql.exec(
          "INSERT INTO world_blobs(sha256, size, storage, r2_key) VALUES (?, ?, 'sqlite', NULL)",
          expectedSha256,
          size,
        );
      } else {
        for (
          let offset = 0, part = 0;
          offset < size;
          offset += WORLD_CHUNK_BYTES, part += 1
        ) {
          const chunk = bytes.subarray(
            offset,
            Math.min(size, offset + WORLD_CHUNK_BYTES),
          );
          const chunkSha256 = sha256BytesHexSync(chunk);
          this.sql.exec(
            "INSERT OR IGNORE INTO world_chunks(sha256, size, bytes) VALUES (?, ?, ?)",
            chunkSha256,
            chunk.byteLength,
            chunk,
          );
          this.sql.exec(
            "INSERT INTO world_blob_chunks(blob_sha256, ordinal, chunk_sha256) VALUES (?, ?, ?)",
            expectedSha256,
            part,
            chunkSha256,
          );
        }
        this.sql.exec(
          "INSERT INTO world_blobs(sha256, size, storage, r2_key) VALUES (?, ?, 'sqlite', NULL)",
          expectedSha256,
          size,
        );
      }
      this.pinBlob(expectedSha256);
      return { sha256: expectedSha256, accepted: true };
    }
    // Legacy images can still send 4–256 MiB in a single request. Stream to
    // the pending key rather than quietly staging a second unbounded SQL queue.
    const key = this.newScopedR2Key(expectedSha256);
    this.objects.begin(key);
    const hasher = new IncrementalSha256();
    let remaining = size;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!remaining) { controller.close(); return; }
        const part = await reader.readExact(Math.min(remaining, WORLD_CHUNK_BYTES));
        if (!part) throw new Error("Truncated world blob frame.");
        hasher.update(part);
        remaining -= part.length;
        controller.enqueue(part);
      },
    });
    try {
      await this.bucket.put(key, body.pipeThrough(new FixedLengthStream(size)));
      const received = hasher.digestHex();
      if (received !== expectedSha256) {
        return { sha256: expectedSha256, accepted: false, error: `sha256 mismatch: received ${received}` };
      }
      const inserted = this.sql.exec(
        "INSERT OR IGNORE INTO world_blobs(sha256, size, storage, r2_key) VALUES (?, ?, 'r2', ?)",
        expectedSha256, size, key,
      );
      if (inserted.rowsWritten) this.objects.published(key);
      this.pinBlob(expectedSha256);
      return { sha256: expectedSha256, accepted: true };
    } finally {
      this.objects.abandon(key);
    }
  }
  private async commitStagedBlob(uploadId: string, sha256: string, size: number): Promise<string | null> {
    const r2Stream = new FixedLengthStream(size);
    const chunkCount = Math.ceil(size / WORLD_CHUNK_BYTES);
    const hasher = new IncrementalSha256();
    let part = 0;
    const staged = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (part >= chunkCount) {
          controller.close();
          return;
        }
        const row = this.sql
          .exec<{ bytes: ArrayBuffer }>(
            "SELECT bytes FROM world_upload_parts WHERE upload_id = ? AND ordinal = ?",
            uploadId,
            part,
          )
          .one();
        part += 1;
        const bytes = byteView(row.bytes);
        hasher.update(bytes);
        controller.enqueue(bytes);
      },
    });
    const r2Key = this.newScopedR2Key(sha256);
    this.objects.begin(r2Key);
    try {
      await this.bucket.put(r2Key, staged.pipeThrough(r2Stream));
      const received = hasher.digestHex();
      if (received !== sha256) return received;
      const inserted = this.sql.exec(
        "INSERT OR IGNORE INTO world_blobs(sha256, size, storage, r2_key) VALUES (?, ?, 'r2', ?)",
        sha256, size, r2Key,
      );
      if (inserted.rowsWritten) this.objects.published(r2Key);
      return null;
    } finally {
      this.objects.abandon(r2Key);
    }
  }

  private readonly finalizingParts = new Set<string>();

  /**
   * One piece of a blob too large for one request (the edge refuses request bodies over 100 MB). Pieces start on a
   * chunk boundary and may arrive again; the blob is checked and stored once every chunk is in. Returns the blob's
   * outcome after the last piece, or null while pieces are still missing.
   */
  async putBlobPart(
    stream: ReadableStream<Uint8Array>,
    input: { sha256: string; size: number; offset: number; length: number },
  ): Promise<WorldBlobPutOutcome | null> {
    const { sha256, size, offset, length } = input;
    if (
      !/^[0-9a-f]{64}$/u.test(sha256) ||
      !Number.isSafeInteger(size) ||
      size <= WORLD_R2_THRESHOLD_BYTES ||
      size > WORLD_STAGED_FILE_LIMIT_BYTES ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length <= 0 ||
      offset % WORLD_CHUNK_BYTES !== 0 ||
      offset + length > size ||
      (offset + length !== size && length % WORLD_CHUNK_BYTES !== 0)
    ) {
      throw new Error("World blob part is invalid.");
    }
    const existing = this.blobRow(sha256);
    if (existing) {
      await stream.cancel().catch(() => undefined);
      if (existing.size !== size) {
        return { sha256, accepted: false, error: "stored blob size does not match the frame" };
      }
      this.pinBlob(sha256);
      return offset + length === size ? { sha256, accepted: true } : null;
    }
    const uploadId = `part:${sha256}:${size}`;
    if (this.finalizingParts.has(uploadId)) {
      await stream.cancel().catch(() => undefined);
      return null;
    }
    const first = offset / WORLD_CHUNK_BYTES;
    const last = first + Math.ceil(length / WORLD_CHUNK_BYTES) - 1;
    const restaged = this.sql
      .exec<{ bytes: number }>(
        "SELECT COALESCE(SUM(length(bytes)), 0) AS bytes FROM world_upload_parts WHERE upload_id = ? AND ordinal BETWEEN ? AND ?",
        uploadId,
        first,
        last,
      )
      .one().bytes;
    if (this.sql.databaseSize + length - restaged > WORLD_DATABASE_STAGING_LIMIT_BYTES) {
      await stream.cancel().catch(() => undefined);
      throw new Error("world_quota_exceeded");
    }
    this.sql.exec(
      "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      `${UPLOAD_PART_META}${uploadId}`,
      String(this.now()),
    );
    const reader = new WorldBlobStreamReader(stream, length);
    for (let at = 0, ordinal = offset / WORLD_CHUNK_BYTES; at < length; ordinal += 1) {
      const chunkLength = Math.min(WORLD_CHUNK_BYTES, length - at);
      const chunk = await reader.readExact(chunkLength);
      if (!chunk) throw new Error("Truncated world blob part.");
      // Concurrent streamed uploads may have consumed headroom since the
      // up-front check. Recheck after each await, before allocating the chunk.
      if (this.sql.databaseSize + chunk.length > WORLD_DATABASE_STAGING_LIMIT_BYTES) throw new Error("world_quota_exceeded");
      this.sql.exec(
        "INSERT OR REPLACE INTO world_upload_parts(upload_id, ordinal, bytes) VALUES (?, ?, ?)",
        uploadId,
        ordinal,
        chunk,
      );
      at += chunkLength;
    }
    if (await reader.readExact(1, { allowEnd: true })) {
      throw new Error("World blob part exceeds its declared length.");
    }
    if (this.finalizingParts.has(uploadId)) return null;
    const chunkCount = Math.ceil(size / WORLD_CHUNK_BYTES);
    const staged = this.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM world_upload_parts WHERE upload_id = ?", uploadId)
      .one().count;
    if (staged < chunkCount) return null;
    const discard = () => {
      this.sql.exec("DELETE FROM world_upload_parts WHERE upload_id = ?", uploadId);
      this.sql.exec("DELETE FROM world_meta WHERE key = ?", `${UPLOAD_PART_META}${uploadId}`);
    };
    this.finalizingParts.add(uploadId);
    let mismatch: string | null;
    try {
      mismatch = await this.commitStagedBlob(uploadId, sha256, size);
    } finally {
      discard();
      this.finalizingParts.delete(uploadId);
    }
    if (mismatch !== null) {
      return { sha256, accepted: false, error: `sha256 mismatch: received ${mismatch}` };
    }
    this.pinBlob(sha256);
    return { sha256, accepted: true };
  }

  hasBlobParts(): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM world_meta WHERE key > ? AND key < ? LIMIT 1", UPLOAD_PART_META, `${UPLOAD_PART_META.slice(0, -1)};`)
        .toArray().length > 0
    );
  }

  dropStaleBlobParts(): number {
    const cutoff = this.now() - 86_400_000;
    const stale = this.sql
      .exec<MetaRow & { key: string }>(
        "SELECT key, value FROM world_meta WHERE key > ? AND key < ?",
        UPLOAD_PART_META,
        `${UPLOAD_PART_META.slice(0, -1)};`,
      )
      .toArray()
      .filter((row) => Number(row.value) < cutoff);
    for (const row of stale) {
      this.sql.exec("DELETE FROM world_upload_parts WHERE upload_id = ?", row.key.slice(UPLOAD_PART_META.length));
      this.sql.exec("DELETE FROM world_meta WHERE key = ?", row.key);
    }
    return stale.length;
  }

  async beginR2Upload(sha256: string, size: number, partBytes: number): Promise<WorldR2UploadState> {
    if (
      !/^[0-9a-f]{64}$/u.test(sha256) ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > WORLD_FILE_LIMIT_BYTES ||
      !Number.isSafeInteger(partBytes) ||
      partBytes < WORLD_R2_MIN_PART_BYTES ||
      partBytes > WORLD_R2_MAX_PART_BYTES
    ) {
      throw new Error("World blob upload is invalid.");
    }
    const existing = this.blobRow(sha256);
    if (existing) {
      if (existing.size !== size) throw new Error("Stored blob size does not match the upload.");
      this.pinBlob(sha256);
      return { exists: true };
    }
    const pending = this.r2UploadRow(sha256);
    if (pending && pending.size === size && pending.part_bytes === partBytes) {
      // The caller supplies a whole-file hash, not a proof for each part. A
      // previous sender may have read a different file after listing it. Reuse
      // the upload ID, but require this sender to overwrite every part.
      return { exists: false, parts: [] };
    }
    if (pending) {
      this.queueAbort(pending);
      await this.tryAbort(pending);
    }
    const r2Key = this.newScopedR2Key(sha256);
    const upload = await this.bucket.createMultipartUpload(r2Key);
    const raced = this.r2UploadRow(sha256);
    if (raced || this.blobRow(sha256)) {
      const extra = { r2_key: r2Key, upload_id: upload.uploadId };
      this.queueAbort(extra);
      await this.tryAbort(extra);
      return this.beginR2Upload(sha256, size, partBytes);
    }
    this.sql.exec(
      "INSERT INTO world_r2_uploads(sha256, size, part_bytes, r2_key, upload_id, parts, created_at) VALUES (?, ?, ?, ?, ?, '{}', ?)",
      sha256,
      size,
      partBytes,
      r2Key,
      upload.uploadId,
      this.now(),
    );
    return { exists: false, parts: [] };
  }

  r2UploadTarget(sha256: string): WorldR2UploadTarget | null {
    const row = this.r2UploadRow(sha256);
    if (!row) return null;
    return {
      r2Key: row.r2_key,
      uploadId: row.upload_id,
      size: row.size,
      partBytes: row.part_bytes,
      parts: this.r2UploadParts(row),
    };
  }

  recordR2Part(sha256: string, uploadId: string, partNumber: number, etag: string): boolean {
    const row = this.r2UploadRow(sha256);
    if (!row || row.upload_id !== uploadId) return false;
    const parts = this.r2UploadParts(row);
    parts[partNumber] = etag;
    this.sql.exec(
      "UPDATE world_r2_uploads SET parts = ? WHERE sha256 = ? AND upload_id = ?",
      JSON.stringify(parts),
      sha256,
      uploadId,
    );
    return true;
  }

  async finishR2Upload(sha256: string, uploadId: string): Promise<boolean> {
    const row = this.r2UploadRow(sha256);
    if (!row || row.upload_id !== uploadId) return this.blobRow(sha256) !== null;
    this.sql.exec("DELETE FROM world_r2_uploads WHERE sha256 = ? AND upload_id = ?", sha256, uploadId);
    const inserted = this.sql.exec(
      "INSERT OR IGNORE INTO world_blobs(sha256, size, storage, r2_key) VALUES (?, ?, 'r2', ?)",
      sha256,
      row.size,
      row.r2_key,
    );
    if (inserted.rowsWritten === 0) this.objects.retire(row.r2_key);
    this.pinBlob(sha256);
    return true;
  }

  async discardR2Upload(sha256: string, uploadId: string): Promise<void> {
    const row = this.r2UploadRow(sha256);
    if (!row || row.upload_id !== uploadId) return;
    this.queueAbort(row);
    await this.tryAbort(row);
  }

  private async deleteR2Garbage(limit: number): Promise<void> {
    const keys = this.sql
      .exec<{ r2_key: string }>("SELECT r2_key FROM world_r2_garbage LIMIT ?", limit)
      .toArray()
      .map((row) => row.r2_key);
    for (const key of keys) {
      if (this.tarUses("objects", key)) continue;
      if (this.sql.exec("SELECT 1 FROM world_blobs WHERE r2_key = ? LIMIT 1", key).toArray().length > 0) {
        this.sql.exec("DELETE FROM world_r2_garbage WHERE r2_key = ?", key);
        continue;
      }
      try {
        await this.bucket.delete(key);
        this.sql.exec("DELETE FROM world_r2_garbage WHERE r2_key = ?", key);
      } catch {
        // Left queued; the world's next collection tries it again.
      }
    }
  }

  pushReceiptLookup(pushId: string): { known: true; revision: number; previousRevision: number } | { known: false } {
    const receipt = this.pushReceipt(pushId);
    return receipt
      ? { known: true, revision: receipt.revision, previousRevision: receipt.previous_revision }
      : { known: false };
  }

  private pushReceipt(pushId: string): { revision: number; previous_revision: number } | null {
    return (
      this.sql
        .exec<{ revision: number; previous_revision: number }>(
          "SELECT revision, previous_revision FROM world_push_receipts WHERE push_id = ?",
          pushId,
        )
        .toArray()[0] ?? null
    );
  }

  private recordPushReceipt(pushId: string | undefined, revision: number, previousRevision: number): void {
    if (!pushId) return;
    this.sql.exec(
      "INSERT OR IGNORE INTO world_push_receipts(push_id, revision, previous_revision, created_at) VALUES (?, ?, ?, ?)",
      pushId,
      revision,
      previousRevision,
      this.now(),
    );
  }

  dropOldPushReceipts(): void {
    this.sql.exec("DELETE FROM world_push_receipts WHERE created_at < ?", this.now() - 86_400_000);
  }

  hasR2Garbage(): boolean {
    return this.sql.exec("SELECT 1 FROM world_r2_garbage LIMIT 1").toArray().length > 0;
  }

  hasR2Uploads(): boolean {
    return this.sql.exec("SELECT 1 FROM world_r2_uploads LIMIT 1").toArray().length > 0 || this.pendingAborts(1).length > 0;
  }

  /** Abandons uploads to R2 that stopped more than a week ago (R2 itself forgets unfinished uploads after that). */
  async dropStaleR2Uploads(): Promise<number> {
    const stale = this.sql
      .exec<WorldR2UploadRow>(
        "SELECT * FROM world_r2_uploads WHERE created_at < ? LIMIT 32",
        this.now() - WORLD_R2_UPLOAD_TTL_MS,
      )
      .toArray();
    for (const row of stale) this.queueAbort(row);
    await this.retryAborts();
    return stale.length;
  }

  private r2UploadRow(sha256: string): WorldR2UploadRow | null {
    return (
      this.sql.exec<WorldR2UploadRow>("SELECT * FROM world_r2_uploads WHERE sha256 = ?", sha256).toArray()[0] ?? null
    );
  }

  private r2UploadParts(row: WorldR2UploadRow): Record<number, string> {
    const parsed = JSON.parse(row.parts) as Record<string, string>;
    return Object.fromEntries(Object.entries(parsed).map(([n, etag]) => [Number(n), etag]));
  }

  // Transfer ownership before the first await. An assembled-but-unpublished
  // object can exist even after R2 reports NoSuchUpload; remove both forms.
  private queueAbort(row: { r2_key: string; upload_id: string; sha256?: string }): void {
    this.sql.exec("INSERT OR IGNORE INTO world_meta(key, value) VALUES (?, ?)", "abort_upload:" + row.upload_id, row.r2_key);
    if (row.sha256) {
      this.sql.exec("DELETE FROM world_r2_uploads WHERE sha256 = ? AND upload_id = ?", row.sha256, row.upload_id);
    }
  }

  private pendingAborts(limit: number, after = "") {
    return this.sql.exec<{ r2_key: string; upload_id: string }>(
      "SELECT value AS r2_key, substr(key, length('abort_upload:') + 1) AS upload_id FROM world_meta WHERE key > ? AND key < 'abort_upload;' ORDER BY key LIMIT ?",
      "abort_upload:" + after, limit,
    ).toArray();
  }

  private async tryAbort(row: { r2_key: string; upload_id: string }): Promise<void> {
    try {
      await abortUpload(this.bucket, row.r2_key, row.upload_id);
      const sha256 = row.r2_key.split("/").at(-2);
      if (!sha256 || this.blobRow(sha256)?.r2_key !== row.r2_key) await this.bucket.delete(row.r2_key);
    } catch {
      const key = "abort_failed:" + row.upload_id;
      const first = this.sql.exec<MetaRow>("SELECT value FROM world_meta WHERE key = ?", key).toArray()[0]?.value;
      if (first === undefined) this.sql.exec("INSERT INTO world_meta(key, value) VALUES (?, ?)", key, String(this.now()));
      else if (this.now() - Number(first) >= 86_400_000) {
        console.warn(JSON.stringify({ event: "world_multipart_abort_delayed", upload: sha256StringHexSync(row.upload_id).slice(0, 16) }));
      }
      return; // Keep the durable entry for the alarm or account purge.
    }
    this.sql.exec("DELETE FROM world_meta WHERE key = ?", "abort_failed:" + row.upload_id);
    this.sql.exec("DELETE FROM world_meta WHERE key = ? AND value = ?", "abort_upload:" + row.upload_id, row.r2_key);
  }

  // Retain the cursor across alarms and resets. A failing page should not
  // starve every later upload. Wrap only on the next pass, not within a page.
  async retryAborts(): Promise<boolean> {
    const after = this.sql.exec<MetaRow>("SELECT value FROM world_meta WHERE key = 'abort_cursor'").toArray()[0]?.value;
    const page = this.pendingAborts(32, after);
    if (page.length === 32) {
      this.sql.exec("INSERT OR REPLACE INTO world_meta(key, value) VALUES ('abort_cursor', ?)", page[31]!.upload_id);
    } else if (after) this.sql.exec("DELETE FROM world_meta WHERE key = 'abort_cursor'");
    for (const row of page) await this.tryAbort(row);
    if (this.pendingAborts(1).length) return false;
    this.sql.exec("DELETE FROM world_meta WHERE key = 'abort_cursor'");
    return true;
  }

  async abortWorkspaceUploads(): Promise<boolean> {
    const rows = this.sql.exec<WorldR2UploadRow>("SELECT * FROM world_r2_uploads LIMIT 32").toArray();
    for (const row of rows) this.queueAbort(row);
    return await this.retryAborts() && rows.length < 32;
  }

  async putBlobs(
    stream: ReadableStream<Uint8Array>,
  ): Promise<WorldBlobPutOutcome[]> {
    const reader = new WorldBlobStreamReader(
      stream,
      WORLD_BLOB_BATCH_MAX_WIRE_BYTES,
    );
    const outcomes: WorldBlobPutOutcome[] = [];
    // Files the full database can't take, at most one pack's worth. The outcomes that accept them are only returned
    // once they are stored.
    let files = new Map<string, Uint8Array>();
    let filesBytes = 0;
    const flush = async (): Promise<void> => {
      const batch = files;
      files = new Map();
      filesBytes = 0;
      if (batch.size) await this.storeSmallFiles(batch);
    };
    let declaredBytes = 0;
    for (;;) {
      const header = await reader.readExact(WORLD_BLOB_FRAME_HEADER_BYTES, {
        allowEnd: true,
      });
      if (!header) {
        await flush();
        return outcomes;
      }
      if (outcomes.length >= WORLD_BLOB_BATCH_MAX_COUNT) {
        throw new Error("World blob batch exceeds the 512 blob limit.");
      }
      const sha256 = bytesToHex(header.subarray(0, 32));
      const size = frameLength(header);
      declaredBytes += size;
      if (declaredBytes > WORLD_BLOB_BATCH_MAX_BYTES) {
        throw new Error("World blob batch exceeds the 32 MiB request limit.");
      }
      outcomes.push(await this.storeIncomingBlob(reader, sha256, size, async (bytes) => {
        if (files.has(sha256)) return;
        if (filesBytes + size > PACK_BYTES) await flush();
        files.set(sha256, bytes);
        filesBytes += size;
      }));
    }
  }

  async putBlob(
    stream: ReadableStream<Uint8Array>,
    input: { sha256: string; size: number },
  ): Promise<WorldBlobPutOutcome> {
    if (!/^[0-9a-f]{64}$/u.test(input.sha256)) {
      throw new Error("World blob sha256 is invalid.");
    }
    const reader = new WorldBlobStreamReader(stream, input.size);
    const outcome = await this.storeIncomingBlob(
      reader,
      input.sha256,
      input.size,
    );
    if (await reader.readExact(1, { allowEnd: true })) {
      throw new Error("World blob body exceeds its declared length.");
    }
    return outcome;
  }

  async tool(call: WorldToolCall): Promise<WorldToolResult> {
    const forkId = this.forkRow().fork_id;
    const scoped: WorldToolFileApi = {
      stat: (path) => this.stat(path),
      list: (prefix, options = {}) => this.list(prefix, options),
      readFile: (path, options = {}) => this.readFile(path, options),
      writeFile: (path, bytes, options = {}) =>
        this.writeFile(path, bytes, options),
      remove: (path, options = {}) => this.remove(path, options),
      rename: (from, to) => this.rename(from, to),
    };
    const result = await executeWorldTool(scoped, call, WORLD_ROOT);
    return { ...result, revision: this.revision(forkId) };
  }

  private manifestRow(manifestId: string): ManifestRow | null {
    return (
      this.sql
        .exec<ManifestRow>(
          "SELECT manifest_id, parent_manifest_id, fork_id, revision, sealed, scrubbed, snap_gen, snap_revision FROM world_manifests WHERE manifest_id = ?",
          manifestId,
        )
        .toArray()[0] ?? null
    );
  }

  private manifestEntries(
    manifestId: string,
    cursor: string,
    limit: number,
  ): EntryRow[] {
    return this.indexedRangeRows(manifestId, cursor, null, limit);
  }

  /**
   * One page of a schema-6 snapshot in path order: the live rows written before it merged with the history rows it
   * saw. Each path has at most one version visible to a generation, so the two never repeat a path.
   */
  private async snapshotRows<T extends EntryRow>(
    snapshot: ManifestRow,
    cursor: string,
    before: string | null,
    limit: number,
    includeCursor: boolean,
    withBlob: boolean,
  ): Promise<T[]> {
    if (snapshot.snap_gen === null) throw new Error("Manifest is not a generation snapshot.");
    const live = this.forkRow(snapshot.fork_id).head_manifest_id;
    const gen = snapshot.snap_gen;
    const after = includeCursor ? ">=" : ">";
    const blobColumns = withBlob ? ", b.storage AS blob_storage, b.r2_key AS blob_r2_key, b.pack_offset" : "";
    const blobJoin = withBlob ? "LEFT JOIN world_blobs b ON b.sha256 = n.blob_sha256" : "";
    const liveRows = this.sql
      .exec<T>(
        `SELECT ${DIRENT_PATH_EXPR} AS path,
                n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target${blobColumns}
           FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id ${blobJoin}
          WHERE d.manifest_id = ?
            AND (${DIRENT_PATH_EXPR}) ${after} ?
            ${before === null ? "" : `AND (${DIRENT_PATH_EXPR}) < ?`}
            AND d.from_gen <= ?
          ORDER BY ${DIRENT_PATH_EXPR}
          LIMIT ?`,
        ...(before === null ? [live, cursor, gen, limit] : [live, cursor, before, gen, limit]),
      )
      .toArray();
    const historyRows = this.sql
      .exec<T>(
        `SELECT h.path AS path,
                n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target${blobColumns}
           FROM world_history h JOIN world_nodes n ON n.node_id = h.node_id ${blobJoin}
          WHERE h.path ${after} ?
            ${before === null ? "" : "AND h.path < ?"}
            AND h.from_gen <= ? AND h.to_gen > ?
          ORDER BY h.path
          LIMIT ?`,
        ...(before === null ? [cursor, gen, gen, limit] : [cursor, before, gen, gen, limit]),
      )
      .toArray();
    const cold = await this.archive.versions(gen, cursor, before, limit, includeCursor);
    if (cold.length) {
      const locators = withBlob ? await this.archive.locators(cold.flatMap((r) => r.blob_sha256 ? [r.blob_sha256] : [])) : undefined;
      for (const row of cold) {
        if (withBlob && row.blob_sha256) {
          const blob = locators?.get(row.blob_sha256);
          if (!blob) throw new Error("Missing workspace snapshot file.");
          Object.assign(row, { blob_storage: blob.storage, blob_r2_key: blob.r2_key, pack_offset: blob.pack_offset });
        } else if (withBlob) Object.assign(row, { blob_storage: null, blob_r2_key: null, pack_offset: null });
        historyRows.push(row as EntryRow as T);
      }
      historyRows.sort((a, b) => compareStoredPaths(a.path, b.path));
    }
    if (historyRows.length === 0) return liveRows;
    const merged: T[] = [];
    let left = 0;
    let right = 0;
    while (merged.length < limit && (left < liveRows.length || right < historyRows.length)) {
      if (
        right >= historyRows.length ||
        (left < liveRows.length && compareStoredPaths(liveRows[left]!.path, historyRows[right]!.path) < 0)
      ) {
        merged.push(liveRows[left]!);
        left += 1;
      } else {
        merged.push(historyRows[right]!);
        right += 1;
      }
    }
    return merged;
  }

  viewTarRanges(view: WorldView): Array<{ from: string; to: string | null }> {
    const ranges = [{ from: ".stella", to: ".stella0" }];
    if (view.key) ranges.push({ from: `${savePrefix(view.key)}/`, to: `${savePrefix(view.key)}0` });
    return ranges;
  }

  private tarPageRows(
    manifestId: string,
    cursor: string,
    limit: number,
    before: string | null = null,
    includeCursor = false,
  ): TarEntryRow[] {
    const afterCursor = includeCursor ? ">=" : ">";
    if (before !== null) {
      return this.sql
        .exec<TarEntryRow>(
          `SELECT ${DIRENT_PATH_EXPR} AS path,
                  n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target,
                  b.storage AS blob_storage, b.r2_key AS blob_r2_key, b.pack_offset
             FROM world_dirents d
             JOIN world_nodes n ON n.node_id = d.node_id
             LEFT JOIN world_blobs b ON b.sha256 = n.blob_sha256
            WHERE d.manifest_id = ?
              AND (${DIRENT_PATH_EXPR}) ${afterCursor} ?
              AND (${DIRENT_PATH_EXPR}) < ?
            ORDER BY ${DIRENT_PATH_EXPR}
            LIMIT ?`,
          manifestId,
          cursor,
          before,
          limit,
        )
        .toArray();
    }
    return this.sql
      .exec<TarEntryRow>(
        `SELECT ${DIRENT_PATH_EXPR} AS path,
                n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target,
                b.storage AS blob_storage, b.r2_key AS blob_r2_key, b.pack_offset
           FROM world_dirents d
           JOIN world_nodes n ON n.node_id = d.node_id
           LEFT JOIN world_blobs b ON b.sha256 = n.blob_sha256
          WHERE d.manifest_id = ?
            AND (${DIRENT_PATH_EXPR}) ${afterCursor} ?
          ORDER BY ${DIRENT_PATH_EXPR}
          LIMIT ?`,
        manifestId,
        cursor,
        limit,
      )
      .toArray();
  }

  /** The folders of these paths, and the packs that hold their files, for one step along them. */
  private tarPackLookup(manifestId: string, cursor: string, before: string | null, includeCursor: boolean): TarPackLookupRow[] {
    return this.sql.exec<TarPackLookupRow>(
      `SELECT ${DIRENT_PATH_EXPR} AS path, n.kind, n.mode, n.mtime, n.node_id, CASE WHEN b.pack_offset IS NULL THEN NULL ELSE b.r2_key END AS key
         FROM world_dirents d
         JOIN world_nodes n ON n.node_id = d.node_id
         LEFT JOIN world_blobs b ON b.sha256 = n.blob_sha256
        WHERE d.manifest_id = ? AND (${DIRENT_PATH_EXPR}) ${includeCursor ? ">=" : ">"} ?${before === null ? "" : ` AND (${DIRENT_PATH_EXPR}) < ?`}
        ORDER BY ${DIRENT_PATH_EXPR}
        LIMIT ?`,
      manifestId, cursor, ...(before === null ? [] : [before]), PACK_LOOKUP_ROWS,
    ).toArray();
  }

  /**
   * The files of these paths that lie in one pack, in the order they lie there. It starts from the nodes the paths had
   * when they were looked up: from the pack's contents it would go through the same file in every other save. A path
   * saved since then has a new node and comes with the changes. The plus signs keep SQLite from the index on paths: it
   * would go through all of them for every file, instead of straight from the file to its path.
   */
  private tarPackRows(manifestId: string, key: string, nodes: readonly number[], ranges: readonly { from: string; to: string | null }[]): TarEntryRow[] {
    return this.sql.exec<TarEntryRow>(
      `SELECT ${DIRENT_PATH_EXPR} AS path,
              n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target,
              b.storage AS blob_storage, b.r2_key AS blob_r2_key, b.pack_offset
         FROM (SELECT DISTINCT value AS node_id FROM json_each(?)) m
         CROSS JOIN world_nodes n ON n.node_id = m.node_id
         CROSS JOIN world_blobs b ON b.sha256 = n.blob_sha256
         CROSS JOIN world_dirents d ON d.node_id = n.node_id
        WHERE b.r2_key = ? AND b.pack_offset IS NOT NULL AND n.kind = 'file' AND +d.manifest_id = ?
          AND (${ranges.map(({ to }) => `(+(${DIRENT_PATH_EXPR}) >= ?${to === null ? "" : ` AND +(${DIRENT_PATH_EXPR}) < ?`})`).join(" OR ")})
        ORDER BY b.pack_offset, path`,
      JSON.stringify(nodes), key, manifestId, ...ranges.flatMap(({ from, to }) => to === null ? [from] : [from, to]),
    ).toArray();
  }

  private readCleanParent(forkId: string): string | null {
    if (this.cleanParentCache.has(forkId)) {
      return this.cleanParentCache.get(forkId) ?? null;
    }
    const raw =
      this.sql
        .exec<MetaRow>(
          "SELECT value FROM world_meta WHERE key = ?",
          `clean_parent:${forkId}`,
        )
        .toArray()[0]?.value ?? null;
    this.cleanParentCache.set(forkId, raw);
    return raw;
  }

  private setCleanParent(
    forkId: string,
    liveId: string,
    revision: number,
    manifestId: string,
  ): void {
    const encoded = `${liveId}|${revision}|${manifestId}`;
    this.cleanParentCache.set(forkId, encoded);
    this.sql.exec(
      "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      `clean_parent:${forkId}`,
      encoded,
    );
  }

  async checkpoint(options: {
    historyCursor: string;
  }): Promise<{ manifestId: string; forkId: string }> {
    const fork = this.forkRow();
    const forkId = fork.fork_id;
    const revision = fork.revision;
    const live = fork.head_manifest_id;
    const cleanRaw = this.readCleanParent(forkId);
    const expectedPrefix = `${live}|${revision}|`;
    if (cleanRaw && cleanRaw.startsWith(expectedPrefix)) {
      const parentId = cleanRaw.slice(expectedPrefix.length);
      if (parentId) {
        const updated = this.sql.exec(
          "UPDATE world_manifests SET history_cursor = ?, fork_id = ?, revision = CASE WHEN snap_gen IS NULL THEN COALESCE(revision, ?) ELSE revision END WHERE manifest_id = ? AND sealed = 1 AND scrubbed = 0",
          options.historyCursor,
          forkId,
          revision,
          parentId,
        );
        if (updated.rowsWritten > 0) {
          return { manifestId: parentId, forkId };
        }
      }
    }
    // A snapshot is a generation, not a copy: it sees the live rows written before it, and every row a later change
    // replaces or deletes moves to world_history (see retireLiveRow). Its revision stays NULL so that world code from
    // before schema 6, which cannot read it, refuses to export it rather than sending an empty tree.
    const gen = this.snapGen();
    const currentParentId = this.getLiveParentId(live);
    let manifestId = sha256StringHexSync(JSON.stringify([forkId, "snapshot", live, gen, revision]));
    while (this.manifestRow(manifestId)) {
      manifestId = sha256StringHexSync(JSON.stringify([manifestId, crypto.randomUUID()]));
    }
    this.sql.exec(
      "INSERT INTO world_manifests(manifest_id, parent_manifest_id, fork_id, history_cursor, created_at, revision, sealed, scrubbed, snap_gen, snap_revision) VALUES (?, ?, ?, ?, ?, NULL, 1, 0, ?, ?)",
      manifestId,
      currentParentId,
      forkId,
      options.historyCursor,
      this.now(),
      gen,
      revision,
    );
    this.sql.exec(
      "UPDATE world_manifests SET parent_manifest_id = ?, revision = ? WHERE manifest_id = ?",
      manifestId,
      revision,
      live,
    );
    this.sql.exec(
      "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      SNAP_GEN_META,
      String(gen + 1),
    );
    this.snapGenCache = gen + 1;
    this.liveParentIdCache = { liveId: live, parentId: manifestId };
    this.setCleanParent(forkId, live, revision, manifestId);
    return { manifestId, forkId };
  }
  private fencedConflictPaths(
    forkId: string,
    baseRevision: number,
    paths: readonly string[],
  ): string[] {
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
      throw new Error("World revision must be a non-negative integer.");
    }
    const fenced = Object.entries(this.writeFences(forkId)).filter(
      ([, revision]) => revision > baseRevision,
    );
    if (fenced.length === 0) return [];
    const crossing = new Set<string>();
    for (const rawPath of paths) {
      const normalized = normalizeWorldPath(rawPath);
      if (fenced.some(([prefix]) => !prefix || pathWithin(normalized, prefix))) {
        crossing.add(normalized);
      }
    }
    return [...crossing].sort().slice(0, 20);
  }

  async erasePaths(inputs: readonly string[]): Promise<number> {
    const forkId = this.forkRow().fork_id;
    const paths = [...new Set(inputs.map((input) => normalizeWorldPath(input)))];
    let removed = 0;
    await this.mutate(forkId, async () => {
      const fences = { ...this.writeFences(forkId) };
      const revision = this.revision(forkId) + 1;
      const manifest = this.liveManifest(forkId);
      for (const path of paths) {
        const entries = this.subtreeRows(path, manifest);
        if (entries.length > 0) {
          for (const entry of entries.sort(
            (left, right) => right.path.length - left.path.length,
          )) {
            this.deleteLiveEntryRow(entry, manifest, forkId);
            if (entry.blob_sha256) this.unpinBlobs([entry.blob_sha256]);
          }
          removed += 1;
        } else {
          this.noteChange(forkId, path, "delete");
        }
        fences[path] = revision;
      }
      // A single conservative fence replaces old per-path barriers. This never
      // authorizes a stale write and bounds the size of the JSON metadata row.
      if (Object.keys(fences).length > 512) {
        for (const key of Object.keys(fences)) delete fences[key];
        fences[""] = revision;
      }
      this.sql.exec(
        "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        `write_fence:${forkId}`,
        JSON.stringify(fences),
      );
      this.writeFenceCache.set(forkId, fences);
    });
    this.purgeHistory(paths);
    return removed;
  }

  private writeFences(forkId: string): Record<string, number> {
    const cached = this.writeFenceCache.get(forkId);
    if (cached) return cached;
    const raw = this.sql
      .exec<MetaRow>(
        "SELECT value FROM world_meta WHERE key = ?",
        `write_fence:${forkId}`,
      )
      .toArray()[0]?.value;
    const parsed = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    this.writeFenceCache.set(forkId, parsed);
    return parsed;
  }

  purgeHistory(inputs: readonly string[]): number {
    // What this releases leaves its packs as soon as it is collected.
    this.sql.exec("INSERT OR REPLACE INTO world_meta(key, value) VALUES (?, '0')", PACK_REWRITE_META);
    const forkId = this.forkRow().fork_id;
    const live = this.liveManifest(forkId);
    const gen = this.snapGen();
    let dropped = 0;
    const released = new Set<number>();
    /** Generations [from, to) whose snapshots saw something purged; they are marked scrubbed. */
    const hidden: Array<[number, number]> = [];
    for (const input of inputs) {
      const path = normalizeWorldPath(input);
      const parts = direntParts(path);
      const under = `${path}/`;
      this.archive.scrub(path, gen);
      // Snapshots sealed before schema 6 hold full copies.
      const affected = this.sql
        .exec<{ manifest_id: string }>(
          `SELECT DISTINCT manifest_id FROM world_dirents
            WHERE manifest_id <> ?
              AND ((parent_path = ? AND name = ?) OR parent_path = ?
                OR substr(parent_path, 1, ?) = ?)`,
          live,
          parts.parent,
          parts.name,
          path,
          under.length,
          under,
        )
        .toArray();
      if (affected.length > 0) {
        for (let i = 0; i < affected.length; i += SQL_IN_CHUNK_SIZE) {
          const batch = affected
            .slice(i, i + SQL_IN_CHUNK_SIZE)
            .map((row) => row.manifest_id);
          // sql-binds: at most SQL_IN_CHUNK_SIZE (90) per batch
          const placeholders = batch.map(() => "?").join(", ");
          this.sql.exec(
            `UPDATE world_manifests SET scrubbed = 1 WHERE manifest_id IN (${placeholders})`,
            ...batch,
          );
        }
        for (const row of this.sql
          .exec<{ node_id: number }>(
            `DELETE FROM world_dirents
              WHERE manifest_id <> ?
                AND ((parent_path = ? AND name = ?) OR parent_path = ?
                  OR substr(parent_path, 1, ?) = ?)
              RETURNING node_id`,
            live,
            parts.parent,
            parts.name,
            path,
            under.length,
            under,
          )
          .toArray()) {
          dropped += 1;
          released.add(row.node_id);
        }
      }
      // Earlier versions kept for schema-6 snapshots.
      for (const [query, ...bindings] of [
        ["DELETE FROM world_history WHERE path = ? RETURNING from_gen, to_gen, node_id", path],
        [
          "DELETE FROM world_history WHERE path > ? AND path < ? RETURNING from_gen, to_gen, node_id",
          under,
          `${path}0`,
        ],
      ] as const) {
        for (const row of this.sql
          .exec<{ from_gen: number; to_gen: number; node_id: number }>(query, ...bindings)
          .toArray()) {
          dropped += 1;
          hidden.push([row.from_gen, row.to_gen]);
          released.add(row.node_id);
        }
      }
      // A live row stays, but snapshots taken while it existed stop seeing it.
      for (const row of this.subtreeRows(path, live)) {
        const fromGen = row.from_gen ?? 0;
        if (fromGen >= gen) continue;
        const rowParts = direntParts(row.path);
        this.sql.exec(
          "UPDATE world_dirents SET from_gen = ? WHERE manifest_id = ? AND parent_path = ? AND name = ?",
          gen,
          live,
          rowParts.parent,
          rowParts.name,
        );
        hidden.push([fromGen, gen]);
      }
    }
    hidden.sort((left, right) => left[0] - right[0]);
    let span: [number, number] | null = null;
    const scrubSpan = ([from, to]: [number, number]): void => {
      this.sql.exec(
        "UPDATE world_manifests SET scrubbed = 1 WHERE snap_gen >= ? AND snap_gen < ? AND scrubbed = 0",
        from,
        to,
      );
    };
    for (const [from, to] of hidden) {
      if (span && from <= span[1]) span[1] = Math.max(span[1], to);
      else {
        if (span) scrubSpan(span);
        span = [from, to];
      }
    }
    if (span) scrubSpan(span);
    for (const nodeId of released) this.dropNodeIfUnused(nodeId, true);
    this.clearCleanParent(forkId);
    return dropped;
  }
  async manifest(
    manifestId: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<{ entries: WorldEntry[]; cursor?: string } | null> {
    const meta = this.manifestRow(manifestId) ?? await this.archive.get("m", manifestId);
    if (!meta) return null;
    const limit = Math.max(
      1,
      Math.min(10_000, Math.floor(options.limit ?? 1_000)),
    );
    const rows =
      meta.snap_gen !== null
        ? await this.snapshotRows<EntryRow>(meta, options.cursor ?? "", null, limit + 1, false, false)
        : this.manifestEntries(manifestId, options.cursor ?? "", limit + 1);
    const entries = rows.slice(0, limit).map(rowEntry);
    const next = rows.length > limit ? entries.at(-1)?.path : undefined;
    return { entries, ...(next ? { cursor: next } : {}) };
  }

  async head(): Promise<{
    manifestId: string;
    parentManifestId?: string;
    revision: number;
  }> {
    const fork = this.forkRow();
    const live = fork.head_manifest_id;
    const parentId = this.getLiveParentId(live);
    return {
      manifestId: live,
      ...(parentId ? { parentManifestId: parentId } : {}),
      revision: fork.revision,
    };
  }

  private unpinBlobs(sha256s: readonly string[]): void {
    if (sha256s.length === 0 || this.earliestPinExpiryCache === null) return;
    const unique = [...new Set(sha256s)];
    let removed = 0;
    for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
      const batch = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
      // sql-binds: at most SQL_IN_CHUNK_SIZE (90) per batch
      const placeholders = batch.map(() => "?").join(", ");
      removed += this.sql.exec(
        `DELETE FROM world_blob_pins WHERE sha256 IN (${placeholders})`,
        ...batch,
      ).rowsWritten;
    }
    if (removed > 0) {
      this.earliestPinExpiryCache = undefined;
    }
  }

  async pushChanges(
    pushed: {
      entries: WorldListingEntry[];
      deleted: string[];
      baseRevision?: number;
      backgroundBase?: WorldListingEntry[];
      pushId?: string;
    },
    view?: WorldView,
  ): Promise<{
    missingBlobs: string[];
    revision: number;
    previousRevision: number;
  }> {
    const receipt = pushed.pushId ? this.pushReceipt(pushed.pushId) : null;
    if (receipt) {
      return { missingBlobs: [], revision: receipt.revision, previousRevision: receipt.previous_revision };
    }
    const input = view ? this.storedViewChanges(pushed, view) : pushed;
    const before = pushed.backgroundBase;
    const expected = before && new Map(
      (view ? this.storedViewChanges({ entries: before, deleted: [] }, view).entries : before)
        .map((entry) => [normalizeWorldPath(entry.path), entry]),
    );
    const forkId = this.forkRow().fork_id;
    const previousRevision = this.revision(forkId);
    const manifest = this.liveManifest(forkId);
    if (input.baseRevision !== undefined) {
      const crossing = this.fencedConflictPaths(forkId, input.baseRevision, [
        ...input.entries.map((entry) => entry.path),
        ...input.deleted,
      ]);
      if (crossing.length > 0) {
        throw new Error(`world_write_fence_conflict: ${crossing.join(", ")}`);
      }
    }
    const entries: WorldListingEntry[] = [];
    const existingByPath = new Map<string, EntryRow | null>();
    const fileEntries: WorldListingEntry[] = [];
    for (const entry of input.entries) {
      const path = normalizeWorldPath(entry.path);
      if (isWorldDrivePath(path)) continue;
      if (
        !Number.isSafeInteger(entry.mode) ||
        entry.mode < 0 ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      ) {
        throw new Error(`Invalid world listing entry: ${entry.path}`);
      }
      const existing = existingByPath.has(path)
        ? existingByPath.get(path)!
        : this.entryRow(path, manifest);
      existingByPath.set(path, existing);
      if (existing && sameWorldContent(rowEntry(existing), entry)) continue;
      if (expected) {
        const prior = expected.get(path);
        if (existing ? !prior || !sameWorldContent(rowEntry(existing), prior) : prior) throw new Error("world_write_fence_conflict");
      }
      const normalized = { ...entry, path };
      entries.push(normalized);
      if (normalized.kind === "file") {
        if (!normalized.sha256)
          throw new Error(`File listing is missing sha256: ${entry.path}`);
        fileEntries.push(normalized);
      }
    }
    if (fileEntries.length > 0) {
      const blobs = this.blobRows(fileEntries.map((entry) => entry.sha256!));
      const missing: WorldListingEntry[] = [];
      for (const entry of fileEntries) {
        const blob = blobs.get(entry.sha256!);
        if (!blob) missing.push(entry);
        else if (blob.size !== entry.size)
          throw new Error(`Blob size mismatch for ${entry.path}.`);
      }
      if (missing.length > 0) {
        // By path: files are sent, and so packed, in this order, and a restore reads them in the same one.
        missing.sort((left, right) => (left.path < right.path ? -1 : 1));
        return {
          missingBlobs: [...new Set(missing.map((entry) => entry.sha256!))],
          revision: previousRevision,
          previousRevision,
        };
      }
    }
    const deleted = [
      ...new Set(input.deleted.map((path) => normalizeWorldPath(path))),
    ]
      .filter((path) => !isWorldDrivePath(path))
      .sort((left, right) => right.length - left.length);
    if (entries.length === 0 && deleted.length === 0) {
      this.recordPushReceipt(pushed.pushId, previousRevision, previousRevision);
      return { missingBlobs: [], revision: previousRevision, previousRevision };
    }
    const deletedRows = new Map<string, EntryRow | null>();
    if (expected) {
      for (const path of deleted) {
        const current = this.entryRow(path, manifest);
        const prior = expected.get(path);
        if (current && (!prior || !sameWorldContent(rowEntry(current), prior))) throw new Error("world_write_fence_conflict");
        deletedRows.set(path, current);
      }
    }
    if (fileEntries.length > 0) {
      const saveRoot = view?.key ? `${savePrefix(view.key)}/` : null;
      let saveDelta = 0;
      let worldDelta = 0;
      const count = (path: string, bytes: number) => {
        if (saveRoot && path.startsWith(saveRoot)) saveDelta += bytes;
        else worldDelta += bytes;
      };
      const finalEntryByPath = new Map<string, WorldListingEntry>();
      for (const entry of entries) finalEntryByPath.set(entry.path, entry);
      for (const [path, entry] of finalEntryByPath) {
        const prior = existingByPath.get(path) ?? null;
        if (prior?.kind === "file") count(path, -prior.size);
        if (entry.kind === "file") count(path, entry.size);
      }
      for (const path of deleted) {
        if (finalEntryByPath.has(path)) continue;
        const prior = existingByPath.has(path)
          ? existingByPath.get(path)!
          : this.entryRow(path, manifest);
        deletedRows.set(path, prior);
        if (prior?.kind === "file") count(path, -prior.size);
      }
      if (
        (saveDelta > 0 &&
          this.storedBytes(`save:${view!.key}`) + saveDelta > WORLD_SAVE_QUOTA_BYTES) ||
        (worldDelta > 0 && this.nonSaveStoredBytes() + worldDelta > WORLD_QUOTA_BYTES)
      )
        throw new Error("world_quota_exceeded");
    }
    const mutation = await this.mutate(forkId, async () => {
      const live = this.liveManifest(forkId);
      const deletedSet = new Set<string>();
      for (const path of deleted) {
        const row = deletedRows.has(path)
          ? deletedRows.get(path)!
          : this.entryRow(path, live);
        if (!row) continue;
        if (row.kind === "dir" && this.hasChildren(path, forkId)) continue;
        this.deleteLiveEntryRow(row, live, forkId);
        deletedSet.add(path);
      }
      const unpinShas: string[] = [];
      for (const entry of entries.sort(
        (left, right) => left.path.length - right.path.length,
      )) {
        const prior = deletedSet.has(entry.path)
          ? null
          : existingByPath.has(entry.path)
            ? existingByPath.get(entry.path)!
            : undefined;
        this.putNode(entry, live, forkId, prior);
        deletedSet.delete(entry.path);
        existingByPath.delete(entry.path);
        if (entry.kind === "file" && entry.sha256) {
          unpinShas.push(entry.sha256);
        }
      }
      this.unpinBlobs(unpinShas);
    });
    this.recordPushReceipt(pushed.pushId, mutation.revision, previousRevision);
    if (view?.key) this.touchSave(view.key);
    return { missingBlobs: [], revision: mutation.revision, previousRevision };
  }

  private storedViewChanges(
    input: { entries: WorldListingEntry[]; deleted: string[]; baseRevision?: number },
    view: WorldView,
  ): { entries: WorldListingEntry[]; deleted: string[]; baseRevision?: number } {
    const entries: WorldListingEntry[] = [];
    for (const entry of input.entries) {
      const local = normalizeWorldPath(entry.path);
      if (WORLD_CORE_DIRS.has(local) && entry.kind !== "dir") continue;
      const path = storedViewPath(view, local);
      if (path !== null) entries.push({ ...entry, path });
    }
    const deleted: string[] = [];
    for (const input_ of input.deleted) {
      const local = normalizeWorldPath(input_);
      if (WORLD_CORE_DIRS.has(local)) continue;
      const path = storedViewPath(view, local);
      if (path !== null) deleted.push(path);
    }
    return {
      entries,
      deleted,
      ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
    };
  }

  children(input: string, limit = 10_000, after = ""): WorldEntry[] {
    const path = normalizeWorldPath(input, { allowRoot: true });
    return this.sql
      .exec<EntryRow>(
        `SELECT ${DIRENT_PATH_EXPR} AS path,
                n.node_id, n.kind, n.mode, n.mtime, n.size, n.blob_sha256, n.target
           FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
          WHERE d.manifest_id = ? AND d.parent_path = ? AND d.name > ?
          ORDER BY d.name
          LIMIT ?`,
        this.liveManifest(),
        path,
        after,
        limit,
      )
      .toArray()
      .map(rowEntry);
  }

  touchSave(key: string): void {
    if (!key) return;
    const now = this.now();
    const seen = this.saveAccessCache.get(key);
    if (seen !== undefined && now - seen < 3_600_000) return;
    // Refreshing a read lease must never reject an export under pressure.
    // For a nonexistent view there is no stored save which can expire yet.
    if (!this.entryRow(savePrefix(key), this.liveManifest())) return;
    this.saveAccessCache.set(key, now);
    this.sql.exec(
      "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      `${SAVE_ACCESS_META}${key}`,
      String(now),
    );
  }

  saves(): Array<{ key: string; accessedAt: number; bytes: number }> {
    const manifest = this.liveManifest();
    const access = new Map(
      this.sql
        .exec<MetaRow & { key: string }>(
          "SELECT key, value FROM world_meta WHERE key > ? AND key < ?",
          SAVE_ACCESS_META,
          `${SAVE_ACCESS_META.slice(0, -1)};`,
        )
        .toArray()
        .map((row) => [row.key.slice(SAVE_ACCESS_META.length), Number(row.value)]),
    );
    const rows = this.sql
      .exec<{ name: string }>(
        `SELECT d.name AS name
           FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
          WHERE d.manifest_id = ? AND d.parent_path = '${WORLD_SAVES_DIR}' AND n.kind = 'dir'
          ORDER BY d.name`,
        manifest,
      )
      .toArray();
    return rows.map((row) => {
      let accessedAt = access.get(row.name);
      if (accessedAt === undefined || !Number.isFinite(accessedAt)) {
        this.saveAccessCache.delete(row.name);
        this.touchSave(row.name);
        accessedAt = this.now();
      }
      return { key: row.name, accessedAt, bytes: this.storedBytes(`save:${row.name}`) };
    });
  }

  /** Whether any save exists, without counting their bytes. */
  hasSaves(): boolean {
    return (
      this.sql
        .exec<{ found: number }>(
          `SELECT 1 AS found FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
            WHERE d.manifest_id = ? AND d.parent_path = '${WORLD_SAVES_DIR}' AND n.kind = 'dir' LIMIT 1`,
          this.liveManifest(),
        )
        .toArray().length > 0
    );
  }

  async expireSaves(maxAgeMs: number): Promise<string[]> {
    const cutoff = this.now() - maxAgeMs;
    const expired = this.saves().filter((save) => save.accessedAt < cutoff);
    const removed: string[] = [];
    for (const save of expired) {
      try {
        await this.remove(savePrefix(save.key), { recursive: true });
        this.purgeHistory([savePrefix(save.key)]);
      } catch {
        continue;
      }
      this.sql.exec("DELETE FROM world_meta WHERE key = ?", `${SAVE_ACCESS_META}${save.key}`);
      this.sql.exec("DELETE FROM world_meta WHERE key = ?", `${STORED_BYTES_META}save:${save.key}`);
      this.storedBytesCache.delete(`save:${save.key}`);
      this.saveAccessCache.delete(save.key);
      removed.push(save.key);
    }
    return removed;
  }

  async moveLegacyWorkspaceToSave(): Promise<string | null> {
    const done = this.sql
      .exec<MetaRow>("SELECT value FROM world_meta WHERE key = ?", LEGACY_SAVE_META)
      .toArray()[0];
    const manifest = this.liveManifest();
    // One primary-key range per parent: an OR over both, ordered by path, made SQLite walk the whole live tree.
    const roots = (["", ".stella"] as const)
      .flatMap((parent) =>
        this.sql
          .exec<{ name: string }>(
            "SELECT name FROM world_dirents WHERE manifest_id = ? AND parent_path = ?",
            manifest,
            parent,
          )
          .toArray()
          .map((row) => (parent ? `${parent}/${row.name}` : row.name)),
      )
      .sort(compareStoredPaths)
      .filter(
        (path) =>
          path !== ".stella" &&
          path !== WORLD_SAVES_DIR &&
          !isWorldDrivePath(path) &&
          !isWorldCorePath(path),
      );
    if (done && roots.length === 0) return null;
    const stamp = new Date(this.now()).toISOString();
    const key =
      roots.length === 0
        ? ""
        : done
          ? `before-${stamp.slice(0, 10)}-${stamp.slice(11, 19).replaceAll(":", "")}`
          : `before-${stamp.slice(0, 10)}`;
    for (const path of roots) {
      await this.rename(path, `${savePrefix(key)}/${path}`);
    }
    if (key) this.touchSave(key);
    if (!done)
      this.sql.exec(
        "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        LEGACY_SAVE_META,
        key || "-",
      );
    return key || null;
  }

  private hasChildren(path: string, forkId: string): boolean {
    return (
      this.sql
        .exec<{ found: number }>(
          "SELECT 1 AS found FROM world_dirents WHERE manifest_id = ? AND parent_path = ? LIMIT 1",
          this.liveManifest(forkId),
          path,
        )
        .toArray().length > 0
    );
  }

  async pushDiff(input: {
    entries: WorldListingEntry[];
    deleted: string[];
    baseRevision?: number;
  }): Promise<{ missingBlobs: string[]; revision: number }> {
    const forkId = this.forkRow().fork_id;
    const manifest = this.liveManifest(forkId);
    if (input.baseRevision !== undefined) {
      const crossing = this.fencedConflictPaths(forkId, input.baseRevision, [
        ...input.entries.map((entry) => entry.path),
        ...input.deleted,
      ]);
      if (crossing.length > 0) {
        throw new Error(`world_write_fence_conflict: ${crossing.join(", ")}`);
      }
    }
    const fileEntries: WorldListingEntry[] = [];
    for (const entry of input.entries) {
      assertStoredPath(normalizeWorldPath(entry.path));
      if (
        !Number.isSafeInteger(entry.mode) ||
        entry.mode < 0 ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      ) {
        throw new Error(`Invalid world listing entry: ${entry.path}`);
      }
      if (entry.kind !== "file") continue;
      if (!entry.sha256)
        throw new Error(`File listing is missing sha256: ${entry.path}`);
      fileEntries.push(entry);
    }
    if (fileEntries.length > 0) {
      const blobs = this.blobRows(fileEntries.map((entry) => entry.sha256!));
      const missing = new Set<string>();
      for (const entry of fileEntries) {
        const blob = blobs.get(entry.sha256!);
        if (!blob) missing.add(entry.sha256!);
        else if (blob.size !== entry.size)
          throw new Error(`Blob size mismatch for ${entry.path}.`);
      }
      if (missing.size > 0) {
        return {
          missingBlobs: [...missing].sort(),
          revision: this.revision(forkId),
        };
      }
    }
    const normalizedDeleted = input.deleted
      .map((path) => normalizeWorldPath(path))
      .sort((left, right) => left.length - right.length);
    const minimalDeleted: string[] = [];
    for (const path of normalizedDeleted) {
      if (!minimalDeleted.some((parent) => pathWithin(path, parent))) {
        minimalDeleted.push(path);
      }
    }
    let deltaBytes = 0;
    for (const delPath of minimalDeleted) {
      deltaBytes -= this.subtreeStoredBytes(delPath, manifest);
    }
    const finalEntryByPath = new Map<string, WorldListingEntry>();
    for (const entry of input.entries) {
      finalEntryByPath.set(normalizeWorldPath(entry.path), entry);
    }
    const existingByPath = new Map<string, EntryRow | null>();
    for (const [path, entry] of finalEntryByPath) {
      const coveredByDelete = minimalDeleted.some((del) =>
        pathWithin(path, del),
      );
      if (!coveredByDelete) {
        const prior = this.entryRow(path, manifest);
        existingByPath.set(path, prior);
        if (prior?.kind === "file" && !isWorldDrivePath(path)) {
          deltaBytes -= prior.size;
        }
      } else {
        existingByPath.set(path, null);
      }
      if (entry.kind === "file" && !isWorldDrivePath(path)) {
        deltaBytes += entry.size;
      }
    }
    if (this.nonSaveStoredBytes() + deltaBytes > WORLD_QUOTA_BYTES)
      throw new Error("world_quota_exceeded");
    const mutation = await this.mutate(forkId, async () => {
      const live = this.liveManifest(forkId);
      for (const path of [...minimalDeleted].sort(
        (left, right) => right.length - left.length,
      )) {
        const rows = this.subtreeRows(path, live);
        for (const row of rows.sort(
          (left, right) => right.path.length - left.path.length,
        )) {
          this.deleteLiveEntryRow(row, live, forkId);
        }
      }
      const unpinShas: string[] = [];
      for (const entry of [...input.entries].sort(
        (left, right) => left.path.length - right.path.length,
      )) {
        const normalizedPath = normalizeWorldPath(entry.path);
        const prior = existingByPath.has(normalizedPath)
          ? existingByPath.get(normalizedPath)!
          : undefined;
        this.putNode(entry, live, forkId, prior);
        existingByPath.delete(normalizedPath);
        if (entry.kind === "file" && entry.sha256) {
          unpinShas.push(entry.sha256);
        }
      }
      this.unpinBlobs(unpinShas);
    });
    return { missingBlobs: [], revision: mutation.revision };
  }

  async usage(): Promise<{
    databaseBytes: number;
    revision: number;
    files: number;
    storedBytes: number;
    quotaBytes: number;
    driveEntries: number;
    driveBytes: number;
  }> {
    const fork = this.forkRow();
    const row = this.sql
      .exec<{
        files: number | null;
        stored_bytes: number | null;
        save_bytes: number | null;
        drive_entries: number | null;
        drive_bytes: number | null;
      }>(
        `SELECT
           SUM(CASE WHEN ${NON_DRIVE_DIRENT_SQL} AND n.kind = 'file' THEN 1 ELSE 0 END) AS files,
           SUM(CASE WHEN ${NON_DRIVE_DIRENT_SQL} AND n.kind = 'file' THEN n.size ELSE 0 END) AS stored_bytes,
           SUM(CASE WHEN ${SAVES_DIRENT_SQL} AND n.kind = 'file' THEN n.size ELSE 0 END) AS save_bytes,
           SUM(CASE WHEN ${IS_DRIVE_DIRENT_SQL} THEN 1 ELSE 0 END) AS drive_entries,
           SUM(CASE WHEN ${IS_DRIVE_DIRENT_SQL} AND n.kind = 'file' THEN n.size ELSE 0 END) AS drive_bytes
         FROM world_dirents d JOIN world_nodes n ON n.node_id = d.node_id
         WHERE d.manifest_id = ?`,
        fork.head_manifest_id,
      )
      .one();
    const stored = row.stored_bytes ?? 0;
    // A full count anyway: the counter of bytes outside saves takes it.
    const worldBytes = stored - (row.save_bytes ?? 0);
    this.sql.exec(
      "INSERT INTO world_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      `${STORED_BYTES_META}world`,
      String(worldBytes),
    );
    this.storedBytesCache.set("world", worldBytes);
    return {
      revision: fork.revision,
      databaseBytes: this.sql.databaseSize,
      files: row.files ?? 0,
      storedBytes: stored,
      quotaBytes: WORLD_QUOTA_BYTES,
      driveEntries: row.drive_entries ?? 0,
      driveBytes: row.drive_bytes ?? 0,
    };
  }

  async commitShell(input: {
    baseRevision: number;
    reads: { paths: readonly string[]; children: readonly string[] };
    entries: WorldListingEntry[];
    deleted: string[];
  }): Promise<
    | { status: "committed"; revision: number }
    | { status: "conflict"; paths: string[] }
    | { status: "missing_blobs"; missingBlobs: string[] }
  > {
    if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0) {
      throw new Error("World revision must be a non-negative integer.");
    }
    const forkId = this.forkRow().fork_id;
    if (input.baseRevision < this.changeFloor(forkId)) {
      return { status: "conflict", paths: [] };
    }
    const crossing = this.fencedConflictPaths(forkId, input.baseRevision, [
      ...input.entries.map((entry) => entry.path),
      ...input.deleted,
    ]);
    if (crossing.length > 0) {
      return { status: "conflict", paths: crossing };
    }
    const changed = this.sql
      .exec<{ path: string }>(
        "SELECT DISTINCT path FROM world_changes WHERE fork_id = ? AND revision > ?",
        forkId,
        input.baseRevision,
      )
      .toArray()
      .map((row) => row.path);
    if (changed.length > 0) {
      const read = new Set(input.reads.paths);
      const listed = new Set(input.reads.children);
      const written = new Set([
        ...input.entries.map((entry) => entry.path),
        ...input.deleted,
      ]);
      const conflicts = changed.filter((path) => {
        const slash = path.lastIndexOf("/");
        const parent = slash < 0 ? "" : path.slice(0, slash);
        return (
          read.has(path) ||
          listed.has(parent) ||
          written.has(path) ||
          input.deleted.some((deleted) => pathWithin(path, deleted))
        );
      });
      if (conflicts.length > 0) {
        return { status: "conflict", paths: conflicts.sort().slice(0, 20) };
      }
    }
    if (input.entries.length === 0 && input.deleted.length === 0) {
      return { status: "committed", revision: this.revision(forkId) };
    }
    const pushed = await this.pushDiff({
      entries: input.entries,
      deleted: input.deleted,
    });
    if (pushed.missingBlobs.length > 0) {
      return { status: "missing_blobs", missingBlobs: pushed.missingBlobs };
    }
    return { status: "committed", revision: pushed.revision };
  }

  async changesSince(revision: number, view?: WorldView): Promise<WorldChanges> {
    const changes = await this.changesSinceStored(revision);
    if (!view) return changes;
    if (view.key) this.touchSave(view.key);
    return {
      ...changes,
      entries: changes.entries.flatMap((entry) => {
        const path = localViewPath(view, entry.path);
        return path === null ? [] : [{ ...entry, path }];
      }),
      deleted: changes.deleted.flatMap((stored) => {
        const path = localViewPath(view, stored);
        return path === null ? [] : [path];
      }),
    };
  }

  private async changesSinceStored(revision: number): Promise<WorldChanges> {
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new Error("World revision must be a non-negative integer.");
    }
    const fork = this.forkRow();
    const forkId = fork.fork_id;
    const current = fork.revision;
    const floor = this.changeFloor(forkId);
    if (revision < floor) {
      return {
        revision: current,
        entries: [],
        deleted: [],
        resync: true,
      };
    }
    if (revision >= current) {
      return {
        revision: current,
        entries: [],
        deleted: [],
        resync: false,
      };
    }
    const rows = this.sql
      .exec<ChangeRow>(
        "SELECT revision, path, kind FROM world_changes WHERE fork_id = ? AND revision > ? ORDER BY revision, path LIMIT ?",
        forkId,
        revision,
        CHANGES_SINCE_COALESCE_LIMIT + 1,
      )
      .toArray();
    if (rows.length === 0) {
      return {
        revision: current,
        entries: [],
        deleted: [],
        resync: false,
      };
    }
    let targetRevision: number;
    let selectedRows: ChangeRow[];
    if (rows.length <= CHANGES_SINCE_COALESCE_LIMIT) {
      targetRevision = current;
      selectedRows = rows;
    } else {
      const lastRevision = rows[CHANGES_SINCE_COALESCE_LIMIT]!.revision;
      const firstRevision = rows[0]!.revision;
      if (lastRevision === firstRevision) {
        targetRevision = firstRevision;
        selectedRows = this.sql
          .exec<ChangeRow>(
            "SELECT revision, path, kind FROM world_changes WHERE fork_id = ? AND revision = ? ORDER BY path",
            forkId,
            firstRevision,
          )
          .toArray();
      } else {
        selectedRows = rows.filter((row) => row.revision < lastRevision);
        targetRevision = selectedRows.at(-1)!.revision;
      }
    }
    const uniquePaths = [
      ...new Set(
        selectedRows
          .map((row) => row.path)
          .filter((path) => !isWorldDrivePath(path)),
      ),
    ].sort();
    const manifest = fork.head_manifest_id;
    const entries: WorldEntry[] = [];
    const deleted: string[] = [];
    for (const path of uniquePaths) {
      const entry = this.entryRow(path, manifest);
      if (entry) entries.push(rowEntry(entry));
      else deleted.push(path);
    }
    return {
      revision: targetRevision,
      entries,
      deleted,
      resync: false,
    };
  }

  // Admission hint only, never the plan. Resolve the actual locations again
  // after queueing; a migration could have replaced them in the meantime.
  smallStandaloneBatch(hashes: string[]): boolean {
    if (hashes.length < 6 || hashes.length > 64 || hashes.some((sha) => !/^[0-9a-f]{64}$/u.test(sha))) return false;
    const rows = this.blobRows(hashes);
    let bytes = 0;
    for (const hash of hashes) {
      const row = rows.get(hash);
      if (!row || row.storage !== "r2" || row.pack_offset !== null) return false;
      bytes += row.size;
    }
    return bytes <= WORLD_CHUNK_BYTES;
  }

  /** The incremental client asks for the files in apply order. Resolve the entire
   * group before sending even the first byte (a missing file means re-list). */
  async download(sha256s: string[]) {
    if (!sha256s.length || sha256s.length > 64 || sha256s.some((sha) => !/^[0-9a-f]{64}$/u.test(sha))) {
      throw new Error("Invalid world download.");
    }
    const rows = this.blobRows(sha256s);
    const missing = sha256s.filter((sha) => !rows.has(sha));
    if (missing.length) for (const [sha, file] of await this.archive.locators(missing)) rows.set(sha, file);
    let total = 0;
    for (const sha of sha256s) {
      const row = rows.get(sha);
      if (!row) return null;
      total += row.size;
      if (total > WORLD_READ_LIMIT_BYTES) throw new Error("World download exceeds 8 MiB.");
    }
    return {
      size: total,
      send: async (emit: EmitChunk) => {
        // A whole fan-out lane, including any coalesced gaps, gets 512 KiB.
        // Never retain a prefetched pack while reading SQLite or single keys.
        let buffer: Uint8Array | undefined;
        const prefetched = new Map<string, Uint8Array>();
        if (total <= WORLD_CHUNK_BYTES && [...rows.values()].every((row) => row.pack_offset !== null)) {
          const gap = Math.floor((WORLD_CHUNK_BYTES - total) / sha256s.length);
          await readPacked(this.bucket, rows.values(), prefetched, Math.min(gap, 16_384));
        }
        for (let i = 0; i < sha256s.length; i++) {
          const row = rows.get(sha256s[i]!)!;
          if (!row.size) continue;
          const data = prefetched.get(row.sha256);
          if (data) {
            await emit(data);
            continue;
          }
          if (row.storage === "r2" && row.pack_offset === null && row.size <= WORLD_CHUNK_BYTES) {
            // The stopgap wrote small files as individual objects. Start up to
            // six GETs together; wait for every started GET even on failure,
            // and write in the request's order, not the order of completion.
            const group = [row];
            let bytes = row.size;
            while (group.length < 6 && i + 1 < sha256s.length) {
              const next = rows.get(sha256s[i + 1]!)!;
              if (!next.size || next.storage !== "r2" || next.pack_offset !== null || bytes + next.size > WORLD_CHUNK_BYTES) break;
              group.push(next);
              bytes += next.size;
              i++;
            }
            const results = await Promise.allSettled(group.map(async (file) => {
              const object = await this.bucket.get(this.blobR2Key(file), { range: { offset: 0, length: file.size } });
              if (!object) throw new Error("Missing world R2 blob.");
              const data = new Uint8Array(await object.arrayBuffer());
              if (data.length !== file.size) throw new Error("Truncated world R2 blob.");
              return data;
            }));
            for (const result of results) {
              if (result.status === "rejected") throw result.reason;
              await emit(result.value);
            }
            continue;
          }
          // Consecutive packed members in request order share one
          // R2 range. Never bridge a gap, a repeated member or another key.
          let length = row.size;
          if (row.pack_offset !== null && row.r2_key) {
            while (i + 1 < sha256s.length) {
              const next = rows.get(sha256s[i + 1]!)!;
              if (next.r2_key !== row.r2_key || next.pack_offset !== row.pack_offset + length) break;
              length += next.size;
              i++;
            }
          }
          buffer = await this.sendRange(emit, row, 0, length, buffer);
        }
      },
    };
  }

  private async sendRange(emit: EmitChunk, blob: BlobRow, offset: number, length: number, buffer?: Uint8Array) {
    if (!length) return;
    if (blob.storage === "r2") {
      const object = await this.bucket.get(this.blobR2Key(blob), {
        range: { offset: offset + (blob.pack_offset ?? 0), length },
      });
      if (!object) throw new Error("Missing world R2 blob.");
      // A native pipe has no progress callback. Reuse one bounded buffer and
      // reset the idle clock only after the receiver accepted the next chunk.
      const reader = object.body.getReader({ mode: "byob" });
      buffer ??= new Uint8Array(128 * 1024);
      let remaining = length;
      try {
        while (remaining) {
          const { value, done }: ReadableStreamReadResult<Uint8Array> = await reader.readAtLeast(Math.min(buffer.length, remaining), buffer);
          if (done || !value.byteLength || value.byteLength > remaining) throw new Error("Truncated world R2 blob.");
          await emit(value);
          remaining -= value.byteLength;
          buffer = new Uint8Array(value.buffer);
        }
      } finally {
        if (remaining) void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      return buffer;
    }
    const end = offset + length;
    while (offset < end) {
      const ordinal = Math.floor(offset / WORLD_CHUNK_BYTES);
      const chunk = this.sql.exec<ChunkRow>(
        `SELECT c.bytes FROM world_blob_chunks bc JOIN world_chunks c ON c.sha256 = bc.chunk_sha256
          WHERE bc.blob_sha256 = ? AND bc.ordinal = ?`, blob.sha256, ordinal,
      ).toArray()[0];
      if (!chunk) throw new Error("Missing world blob chunk.");
      const from = offset % WORLD_CHUNK_BYTES;
      const count = Math.min(end - offset, WORLD_CHUNK_BYTES - from);
      const data = byteView(chunk.bytes).subarray(from, from + count);
      if (data.byteLength !== count) throw new Error("Truncated world blob.");
      await emit(data);
      offset += count;
    }
  }

  async exportBlob(
    sha256: string,
    range?: { offset: number; length: number },
  ) {
    if (!/^[0-9a-f]{64}$/u.test(sha256)) return null;
    const blob = this.blobRow(sha256) ?? await this.archive.get("b", sha256);
    if (!blob) return null;
    const { offset, length } = range ?? { offset: 0, length: blob.size };
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length < 0 || offset + length > blob.size) throw new Error("Invalid world range.");
    return { size: length, send: async (emit: EmitChunk) => { await this.sendRange(emit, blob, offset, length); } };
  }

  private fetchSingleChunkBlobsByShas(
    shas: readonly string[],
  ): Map<string, Uint8Array> {
    const prefetched = new Map<string, Uint8Array>();
    if (shas.length === 0) return prefetched;
    // sql-binds: at most TAR_BLOB_PREFETCH_MAX_COUNT (64) shas per group
    const placeholders = shas.map(() => "?").join(", ");
    const fetched = this.sql
      .exec<{ blob_sha256: string; bytes: ArrayBuffer }>(
        `SELECT bc.blob_sha256, c.bytes
           FROM world_blob_chunks bc
           JOIN world_chunks c ON c.sha256 = bc.chunk_sha256
          WHERE bc.ordinal = 0 AND bc.blob_sha256 IN (${placeholders})`,
        ...shas,
      )
      .toArray();
    for (const item of fetched) {
      prefetched.set(item.blob_sha256, byteView(item.bytes));
    }
    return prefetched;
  }

  private blobChunk(sha256: string, ordinal: number): Uint8Array {
    const row = this.sql.exec<ChunkRow>(
      `SELECT c.bytes FROM world_blob_chunks bc JOIN world_chunks c ON c.sha256 = bc.chunk_sha256
        WHERE bc.blob_sha256 = ? AND bc.ordinal = ?`,
      sha256, ordinal,
    ).toArray()[0];
    if (!row) throw new Error(`Missing world blob chunk ${sha256}#${ordinal}.`);
    return byteView(row.bytes);
  }

  blobLocation(
    sha256: string,
    readCold: <T>(run: () => Promise<T>) => Promise<T> = (run) => this.reading(run),
  ) {
    if (!/^[0-9a-f]{64}$/u.test(sha256)) return null;
    const blob = this.blobRow(sha256);
    // A hot lookup is synchronous. The Worker streams standalone keys
    // directly; only the asynchronous archive lookup needs a read slot.
    if (blob) return this.location(blob);
    return readCold(async () => {
      const cold = await this.archive.get("b", sha256);
      return cold ? this.location(cold) : null;
    });
  }

  private location(blob: BlobRow): { size: number; r2Key?: string } {
    return blob.storage === "r2" && blob.pack_offset === null
      ? { size: blob.size, r2Key: this.blobR2Key(blob) } : { size: blob.size };
  }

  async exportTar(
    manifestId?: string,
    view?: WorldView,
    options: { deferR2?: boolean } = {},
    readPage: <T>(run: () => Promise<T>) => Promise<T> = (run) => this.reading(run),
  ): Promise<{
    manifestId: string;
    revision: number;
    body: ReadableStream<Uint8Array>;
  }> {
    if (view?.key) this.touchSave(view.key);
    if (this.pendingChanges) {
      throw new Error("World cannot be exported during a mutation.");
    }
    const fork = this.forkRow();
    const forkId = fork.fork_id;
    const exportedManifestId = manifestId ?? fork.head_manifest_id;
    const manifest = this.manifestRow(exportedManifestId) ?? await this.archive.get("m", exportedManifestId);
    if (!manifest) {
      throw new Error(`World manifest not found: ${exportedManifestId}`);
    }
    if (manifest.fork_id !== forkId) {
      throw new Error("World manifest does not belong to the requested fork.");
    }
    const revision = manifest.revision ?? manifest.snap_revision;
    if (revision === null) {
      throw new Error("World manifest has no recorded revision.");
    }
    const live = manifest.sealed !== 1;
    const snapshot = manifest.snap_gen !== null ? manifest : null;
    if (
      live &&
      (fork.head_manifest_id !== exportedManifestId ||
        fork.revision !== revision)
    ) {
      throw new Error("World live manifest changed before export.");
    }
    const store = this;
    /*
     * A live export no longer stops when the world changes under it. Its revision header is the revision it started
     * at, and every reader goes on to pull the changes since that revision, so a path saved mid-export (sent in its
     * old or its new form, or not at all) is set right by that pull. Aborting instead meant that with many sandboxes
     * saving every few seconds an export of a large world almost never finished, and each sandbox started it over.
     * Pin just the current physical locations, not all of workspace storage.
     * No newer export can claim a retired location: lookup is serialized with
     * retirement, and published object keys are never reused.
     */
    if (options.deferR2) this.startDeferredWindow();
    const lease: TarPage = { order: store.exportsOpened++, manifest: exportedManifestId, sqlite: new Set(), objects: new Set() };
    store.tarPages.add(lease);
    const finishExport = (): void => {
      store.tarPages.delete(lease);
      store.exportMemory.exportEnded();
    };
    let leftBehind = false;
    const zeroPad = new Uint8Array(512);
    const deferred: Array<{ path: string; sha256: string; size: number; mode: number; mtime: number }> = [];
    async function* generate(): AsyncGenerator<Uint8Array> {
      const pendingParts: Uint8Array[] = [];
      let pendingBytes = 0;
      const pushPart = (part: Uint8Array): void => {
        if (part.byteLength === 0) return;
        pendingParts.push(part);
        pendingBytes += part.byteLength;
      };
      const flushParts = (): Uint8Array | null => {
        if (pendingBytes === 0) return null;
        const merged = new Uint8Array(pendingBytes);
        let off = 0;
        for (const part of pendingParts) {
          merged.set(part, off);
          off += part.byteLength;
        }
        pendingParts.length = 0;
        pendingBytes = 0;
        return merged;
      };

      const pushEntry = (entry: WorldEntry): void => {
        const pax = paxPayload(entry);
        if (pax) {
          pushPart(
            tarHeader(entry, {
              archivePath: "PaxHeaders/stella",
              linkTarget: "",
              size: pax.byteLength,
              typeFlag: 0x78,
            }),
          );
          pushPart(pax);
          const paxPadding = (512 - (pax.byteLength % 512)) % 512;
          if (paxPadding) pushPart(zeroPad.subarray(0, paxPadding));
        }
        pushPart(tarHeader(entry));
      };

      // What a page is sent in: files loaded together, or one file that is streamed in pieces.
      type Group = ExportNeed & { rows: TarEntryRow[]; packed: PackedRequest[]; sqlite: string[]; streamed: boolean; share?: ExportShare; loading?: Promise<void> };
      const memory = store.exportMemory;
      let clock: Promise<null> | null = null;
      // Whole pieces are read then, gaps included: the files in them are nearly all wanted, and one read costs the same.
      let inPackOrder = false;
      const gone = (): boolean => leftBehind || !store.tarPages.has(lease);

      const isDeferred = (row: TarEntryRow): boolean =>
        options.deferR2 === true && row.kind === "file" && row.blob_sha256 !== null && row.size > 0 &&
        row.blob_storage === "r2" && row.pack_offset === null;
      const isSent = (row: TarEntryRow): boolean =>
        !isWorldDrivePath(row.path) && !(options.deferR2 && row.path === WORLD_DEFERRED_LIST_PATH);
      const hasContent = (row: TarEntryRow): boolean =>
        row.kind === "file" && row.blob_sha256 !== null && row.size > 0 && isSent(row) && !isDeferred(row);
      const isStreamed = (row: TarEntryRow): boolean =>
        hasContent(row) && row.pack_offset === null && (row.blob_storage === "r2" || row.size > WORLD_CHUNK_BYTES);

      const planGroup = (rows: TarEntryRow[]): Group => {
        const packed = new Map<string, BlobRow>();
        const sqlite = new Map<string, number>();
        const streamed = rows.length === 1 && isStreamed(rows[0]!);
        for (const row of streamed ? [] : rows) {
          if (!hasContent(row)) continue;
          if (row.pack_offset === null) sqlite.set(row.blob_sha256!, row.size);
          else {
            packed.set(row.blob_sha256!, {
              sha256: row.blob_sha256!, size: row.size, storage: "r2",
              r2_key: row.blob_r2_key, pack_offset: row.pack_offset,
            });
          }
        }
        return {
          rows, packed: packedRequests(packed.values(), inPackOrder ? EXPORT_PIECE_BYTES : undefined, EXPORT_PIECE_BYTES), sqlite: [...sqlite.keys()], streamed,
          own: [...sqlite.values()].reduce((sum, size) => sum + size, 0),
        };
      };
      const isEmpty = (group: Group): boolean => group.packed.length === 0 && group.own === 0;

      /**
       * Where to end `rows` so that the last piece of a pack isn't needed in part now and in part later: exports only
       * share pieces they ask for whole. Rows that don't come in that order stay as they are.
       */
      const wholePieces = (rows: readonly TarEntryRow[], from: number, end: number): number => {
        let last: string | null = null;
        for (let at = Math.min(end, rows.length - 1); at >= from + (end - from) / 4; at -= 1) {
          const row = rows[at]!;
          if (!hasContent(row) || row.pack_offset === null) continue;
          const piece = `${row.blob_r2_key}:${Math.floor(row.pack_offset / EXPORT_PIECE_BYTES)}`;
          if (last !== null && piece !== last) return at + 1;
          last = piece;
        }
        return end;
      };

      /** The page's next group from `at` on. */
      const nextGroup = (rows: readonly TarEntryRow[], at: number): Group => {
        const limit = memory.groupBytes();
        const seen = new Set<string>();
        let bytes = 0;
        let sqlite = 0;
        let sqliteBytes = 0;
        let end = at;
        // In pack order what counts is how much of the packs is read, not the files alone.
        let pack: string | null = null;
        let packStart = 0;
        let packsBefore = 0;
        for (; end < rows.length; end += 1) {
          const row = rows[end]!;
          if (isStreamed(row)) {
            if (end === at) end += 1;
            break;
          }
          if (!hasContent(row) || seen.has(row.blob_sha256!)) continue;
          const inDatabase = row.pack_offset === null;
          if (inPackOrder && row.blob_r2_key !== pack) {
            packsBefore = bytes;
            pack = row.blob_r2_key;
            packStart = row.pack_offset!;
          }
          const upTo = inPackOrder ? packsBefore + row.pack_offset! + row.size - packStart : bytes + row.size;
          if (seen.size > 0 && upTo > limit) break;
          if (inDatabase && sqlite > 0 && (sqlite >= TAR_BLOB_PREFETCH_MAX_COUNT || sqliteBytes + row.size > TAR_BLOB_PREFETCH_MAX_BYTES)) break;
          seen.add(row.blob_sha256!);
          bytes = upTo;
          if (inDatabase) {
            sqlite += 1;
            sqliteBytes += row.size;
          }
        }
        return planGroup(rows.slice(at, end < rows.length && !isStreamed(rows[end - 1]!) ? wholePieces(rows, at, end) : end));
      };

      const load = async (group: Group, share: ExportShare): Promise<void> => {
        group.share = share;
        const data = store.fetchSingleChunkBlobsByShas(group.sqlite);
        const pieces = await Promise.all(share.pieces.map((piece) => piece.data));
        group.packed.forEach(({ items, offset }, index) => {
          for (const item of items) {
            data.set(item.sha256, pieces[index]!.subarray(item.offset - offset, item.offset - offset + item.size));
          }
        });
        if (!share.released) share.data = data;
      };
      const takeAndLoad = async (group: Group, urgent = false): Promise<void> =>
        await load(group, await memory.take(group, lease, gone, urgent));
      const drop = (group: Group): void => {
        // One still loading gives its share back once its reads are over, not while they fill memory.
        if (group.loading) void group.loading.catch(() => undefined).then(() => group.share?.release());
        else group.share?.release();
      };

      /** Pieces sent are copies, so none keeps the files it came from in memory while a slow reader has yet to take it. */
      const settleParts = (): void => {
        const kept = flushParts();
        if (kept) pushPart(kept);
      };

      const emitGroup = async function* (group: Group): AsyncGenerator<Uint8Array> {
        for (let index = 0; index < group.rows.length; index += 1) {
          const row = group.rows[index]!;
          const entry = rowEntry(row);
          if (!isSent(row)) continue;
          if (isDeferred(row)) {
            deferred.push({ path: entry.path, sha256: row.blob_sha256!, size: entry.size, mode: entry.mode, mtime: entry.mtime });
            continue;
          }
          pushEntry(entry);
          if (hasContent(row)) {
            if (isStreamed(row) && row.blob_storage === "r2") {
              const pre = flushParts();
              if (pre) yield pre;
              const r2Key = row.blob_r2_key ?? `blobs/${row.blob_sha256}`;
              const object = await store.bucket.get(r2Key);
              if (!object) throw new Error(`Missing world R2 blob ${row.blob_sha256}.`);
              const reader = (object.body as ReadableStream<Uint8Array>).getReader();
              let seen = 0;
              try {
                for (;;) {
                  const next = await reader.read();
                  if (next.done) break;
                  seen += next.value.byteLength;
                  yield next.value;
                }
              } finally {
                void reader.cancel().catch(() => undefined);
              }
              if (seen !== entry.size) throw new Error(`World R2 blob ${row.blob_sha256} size mismatch during export.`);
            } else {
              for (let at = 0; at < entry.size; ) {
                const chunkAt = isStreamed(row) ? Math.floor(at / WORLD_CHUNK_BYTES) : 0;
                if (isStreamed(row) && at % WORLD_CHUNK_BYTES === 0) group.share?.release();
                if (!group.share || group.share.released) {
                  // In the middle of a file, or given back while its reader was slow: ahead of those who start one.
                  if (isStreamed(row)) {
                    group.share = await memory.take(
                      { packed: [], own: Math.min(WORLD_CHUNK_BYTES, entry.size - chunkAt * WORLD_CHUNK_BYTES) }, lease, gone, true,
                    );
                    group.share.data = new Map([[row.blob_sha256!, store.blobChunk(row.blob_sha256!, chunkAt)]]);
                  } else {
                    const rest = planGroup(group.rows.slice(index));
                    group.packed = rest.packed;
                    group.sqlite = rest.sqlite;
                    group.own = rest.own;
                    await takeAndLoad(group, true);
                  }
                }
                const from = at - chunkAt * WORLD_CHUNK_BYTES;
                const until = Math.min(entry.size - chunkAt * WORLD_CHUNK_BYTES, isStreamed(row) ? WORLD_CHUNK_BYTES : entry.size, from + TAR_OUTPUT_COALESCE_BYTES);
                // No variable for the file: it would keep the whole piece in memory while a slow reader pauses.
                if ((group.share!.data!.get(row.blob_sha256!)?.byteLength ?? 0) < until) throw new Error(`Missing world blob ${row.blob_sha256}#${chunkAt}.`);
                pushPart(group.share!.data!.get(row.blob_sha256!)!.subarray(from, until));
                at += until - from;
                if (pendingBytes >= TAR_OUTPUT_COALESCE_BYTES) yield flushParts()!;
              }
            }
            const padding = (512 - (entry.size % 512)) % 512;
            if (padding) pushPart(zeroPad.subarray(0, padding));
          }
          if (pendingBytes >= TAR_OUTPUT_COALESCE_BYTES) yield flushParts()!;
        }
      };

      /**
       * Waits between two entries. The clients give up on an export that sends nothing for 60 seconds, so while this
       * waits it sends a comment, which every tar reader passes over.
       */
      const meanwhile = async function* <T>(work: Promise<T>): AsyncGenerator<Uint8Array, T> {
        const settled = work.then((value) => ({ value }));
        settled.catch(() => undefined);
        let quietSince = store.now();
        for (;;) {
          // One clock at a time, shared by all of this export's waits: most are over in milliseconds.
          clock ??= scheduler.wait(EXPORT_SIGN_OF_LIFE_MS / 2).then(() => {
            clock = null;
            return null;
          });
          const done = await Promise.race([settled, clock]);
          if (done) return done.value;
          if (store.now() - quietSince < EXPORT_SIGN_OF_LIFE_MS) continue;
          quietSince = store.now();
          const pre = flushParts();
          if (pre) yield pre;
          yield tarComment();
        }
      };

      const emitPage = async function* (
        rows: readonly TarEntryRow[],
      ): AsyncGenerator<Uint8Array> {
        const ahead: Group[] = [];
        let at = 0;
        try {
          for (;;) {
            // Reads ahead while memory is free, so a single export stays as fast as with large groups. Never past a
            // streamed file: an export that waits for memory must not hold any.
            while (at < rows.length && ahead.length < EXPORT_GROUPS_AHEAD && !ahead.at(-1)?.streamed && (ahead.at(-1)?.share || !ahead.length)) {
              const group = nextGroup(rows, at);
              at += group.rows.length;
              ahead.push(group);
              const share = group.streamed || isEmpty(group) ? null : memory.spare(group, lease);
              if (!share) continue;
              group.loading = load(group, share);
              group.loading.catch(() => undefined);
            }
            const group = ahead[0];
            if (!group) return;
            if (!group.streamed && !isEmpty(group)) {
              if (!group.loading) group.loading = takeAndLoad(group);
              yield* meanwhile(group.loading);
              group.loading = undefined;
            }
            yield* emitGroup(group);
            settleParts();
            drop(group);
            ahead.shift();
          }
        } finally {
          for (const group of ahead) drop(group);
        }
      };
      const ranges = view ? store.viewTarRanges(view) : [{ from: "", to: null }];
      const inView = (rows: TarEntryRow[]): TarEntryRow[] =>
        view ? rows.flatMap((row) => {
          const path = localViewPath(view, row.path);
          return path === null ? [] : [{ ...row, path }];
        }) : rows;

      /**
       * First the packed files, pack by pack in the order they lie there: neighbours in a folder are often saved into
       * different packs, and in path order nearly every one took a read of its own. Every pack is read once, in large
       * pieces, and an export that starts later joins the others where they are, so that all of them share the reads.
       * What this leaves out (a pack rewritten meanwhile has a new name, which is never used twice) comes in path order.
       *
       * Their folders go ahead of them: the clients that merge an export put its entries in place one after the other.
       * They come once more in path order, which sets the times that writing into them moved. A folder its owner can't
       * write to would refuse files that come later, so everything in one waits for path order, where it follows it.
       */
      const sentPacks = new Set<string>();
      const closedFolders: string[] = [];
      const inClosedFolder = (path: string): boolean => closedFolders.some((folder) => path.startsWith(folder));
      const sent = (row: TarEntryRow): boolean =>
        row.pack_offset !== null && sentPacks.has(row.blob_r2_key!) && !inClosedFolder(row.path);
      if (!snapshot) {
        const packs = new Map<string, number[]>();
        let packedFiles = 0;
        for (const range of ranges) {
          for (let cursor = range.from, first = true; ; first = false) {
            const step = yield* meanwhile(readPage(async () => store.tarPackLookup(exportedManifestId, cursor, range.to, first)));
            for (const { path, kind, mode, mtime, node_id, key } of step) {
              if (key !== null) {
                const nodes = packs.get(key);
                if (nodes) nodes.push(node_id);
                else packs.set(key, [node_id]);
                packedFiles += 1;
              }
              const local = view ? localViewPath(view, path) : path;
              if (kind !== "dir" || local === null || isWorldDrivePath(local) || inClosedFolder(path)) continue;
              if ((mode & 0o700) !== 0o700) {
                closedFolders.push(`${path}/`);
                continue;
              }
              pushEntry({ path: local, kind, mode, mtime, size: 0 });
              if (pendingBytes >= TAR_OUTPUT_COALESCE_BYTES) yield flushParts()!;
            }
            if (step.length < PACK_LOOKUP_ROWS) break;
            cursor = step.at(-1)!.path;
          }
        }
        if (packedFiles >= PACK_ORDER_MIN_FILES) {
          const left = [...packs.keys()].sort();
          inPackOrder = true;
          while (left.length > 0) {
            const rows = yield* meanwhile(readPage(async () => {
              lease.sqlite.clear();
              lease.objects.clear();
              const loaded = memory.packs();
              const page: TarEntryRow[] = [];
              for (let bytes = 0; left.length > 0 && bytes < PACKS_AT_ONCE_BYTES && lease.objects.size < PACKS_AT_ONCE; ) {
                let at = left.findIndex((key) => loaded.has(key));
                if (at < 0) {
                  at = Math.max(0, left.findIndex((key) => key > store.exportsAtPack));
                  store.exportsAtPack = left[at]!;
                }
                const [key] = left.splice(at, 1);
                lease.objects.add(key!);
                const wanted = store.tarPackRows(exportedManifestId, key!, packs.get(key!)!, ranges).filter((row) => !inClosedFolder(row.path));
                if (wanted.length > 0) bytes += wanted.at(-1)!.pack_offset! + wanted.at(-1)!.size - wanted[0]!.pack_offset!;
                for (const row of wanted) page.push(row);
                packs.delete(key!);
              }
              return page;
            }));
            const seen = inView(rows);
            if (seen.length > 0) yield* emitPage(seen);
            for (const key of lease.objects) sentPacks.add(key);
          }
          inPackOrder = false;
        }
      }
      for (const range of ranges) {
        let cursor = range.from;
        let includeCursor = true;
        for (;;) {
          // Acquire and publish the exact page pins in the same read turn as
          // the lookup. Between pages only a cursor and owned bytes survive;
          // the next lookup sees the current hot/cold root after any GC step.
          const pageRows = store.tarPages.size > EXPORTS_WITH_FULL_PAGES ? 128 : 512;
          const rows = yield* meanwhile(readPage(async () => {
            const page = snapshot
              ? await store.snapshotRows<TarEntryRow>(snapshot, cursor, range.to, pageRows, includeCursor, true)
              : store.tarPageRows(exportedManifestId, cursor, pageRows, range.to, includeCursor);
            lease.sqlite.clear();
            lease.objects.clear();
            for (const row of page) {
              if (row.blob_storage === "sqlite" && row.blob_sha256) lease.sqlite.add(row.blob_sha256);
              if (row.blob_r2_key) lease.objects.add(row.blob_r2_key);
            }
            return page;
          }));
          if (rows.length === 0) break;
          // A full page goes on in the next one.
          if (rows.length === pageRows) rows.length = wholePieces(rows, 0, rows.length);
          cursor = rows.at(-1)!.path;
          includeCursor = false;
          const seen = inView(sentPacks.size === 0 ? rows : rows.filter((row) => !sent(row)));
          if (seen.length > 0) yield* emitPage(seen);
        }
      }
      if (options.deferR2) {
        const list = new TextEncoder().encode(JSON.stringify(deferred));
        pushPart(
          tarHeader(
            { path: WORLD_DEFERRED_LIST_PATH, kind: "file", mode: 0o600, mtime: Date.now(), size: list.byteLength },
          ),
        );
        pushPart(list);
        const listPadding = (512 - (list.byteLength % 512)) % 512;
        if (listPadding) pushPart(zeroPad.subarray(0, listPadding));
      }
      pushPart(new Uint8Array(1024));
      const tail = flushParts();
      if (tail) yield tail;
    }
    const iterator = generate();
    return {
      manifestId: exportedManifestId,
      revision,
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            delete lease.paused;
            const next = await iterator.next();
            if (next.done) {
              finishExport();
              controller.close();
            } else if (store.tarPages.has(lease)) {
              controller.enqueue(next.value);
              lease.paused = {
                since: store.now(),
                expire: () => {
                  controller.error(new Error("Workspace export idle for 30 minutes. Restart the download."));
                  void iterator.return(undefined).catch(() => undefined);
                },
              };
            }
          } catch (error) {
            finishExport();
            throw error;
          }
        },
        async cancel() {
          delete lease.paused;
          // Seen by an export that waits for memory: it leaves the line instead of loading files for nobody.
          leftBehind = true;
          try {
            await iterator.return(undefined);
          } finally {
            finishExport();
          }
        },
      }),
    };
  }

  private expireIdleExports(): void {
    const oldest = this.now() - WORLD_EXPORT_IDLE_MS;
    for (const lease of this.tarPages) {
      if (lease.paused && lease.paused.since < oldest) {
        lease.paused.expire();
        this.tarPages.delete(lease);
        this.exportMemory.exportEnded();
      }
    }
  }

  /** Account deletion still waits for the whole stream. Ordinary collection
   * only waits for page lookup, then observes that page's physical pins. */
  exportsStreaming(): boolean {
    this.expireIdleExports();
    return this.streamingExports.size > 0 || this.tarPages.size > 0;
  }

  private tarUses(field: "sqlite" | "objects", key: string): boolean {
    for (const page of this.tarPages) if (page[field].has(key)) return true;
    return false;
  }

  // Rotate past protected rows. An export sitting on the first page of
  // candidates must not prevent reclamation of later pages.
  private gcAfter = "";

  /**
   * Collection looks only at what changes released: blobs whose last node went (world_gc_blobs), blobs whose upload pin
   * expired, and manifests whose child was collected. Nodes go as soon as nothing points at them (dropNodeIfUnused).
   * A world upgraded from schema 5 is swept in full once, a phase per call, for what the old full scans would have found.
   */
  async collectGarbage(limit: number): Promise<boolean> {
    this.expireIdleExports();
    if (this.streamingExports.size) {
      this.markGcDirty();
      return false;
    }
    if (this.earliestPinExpiry() !== null && this.earliestPinExpiry()! <= this.now()) {
      for (const row of this.sql
        .exec<{ sha256: string }>(
          "DELETE FROM world_blob_pins WHERE sha256 IN (SELECT sha256 FROM world_blob_pins WHERE expires_at <= ? LIMIT ?) RETURNING sha256",
          this.now(), limit,
        )
        .toArray()) {
        this.sql.exec("INSERT OR IGNORE INTO world_gc_blobs(sha256) VALUES (?)", row.sha256);
      }
      this.earliestPinExpiryCache = undefined;
      this.earliestPinExpiry();
    }
    let more = false;
    const held = new Set([...this.tarPages].map((page) => GC_MANIFEST_META + page.manifest));
    // A collected manifest releases its parent, so a chain is followed within one call (up to the limit).
    for (let examined = 0; ; ) {
      const released = this.sql
        .exec<{ key: string }>(
          "SELECT key FROM world_meta WHERE key > ? AND key < ? LIMIT ?",
          GC_MANIFEST_META,
          `${GC_MANIFEST_META.slice(0, -1)};`,
          limit - examined + held.size,
        )
        .toArray()
        .filter(({ key }) => {
          if (!held.has(key)) return true;
          more = true;
          return false;
        }).slice(0, limit - examined);
      if (released.length === 0) break;
      for (const { key } of released) {
        this.sql.exec("DELETE FROM world_meta WHERE key = ?", key);
        const manifest = this.manifestRow(key.slice(GC_MANIFEST_META.length));
        if (manifest && this.manifestUnreferenced(manifest.manifest_id)) this.dropManifest(manifest);
      }
      examined += released.length;
      if (examined >= limit) {
        more = true;
        break;
      }
    }
    const sweep = this.sql
      .exec<MetaRow>("SELECT value FROM world_meta WHERE key = ?", GC_FULL_META)
      .toArray()[0];
    if (sweep && this.sweepStep(sweep.value, limit)) more = true;
    const candidates = this.sql
      .exec<{ sha256: string }>("SELECT sha256 FROM world_gc_blobs WHERE sha256 > ? ORDER BY sha256 LIMIT ?", this.gcAfter, limit)
      .toArray();
    if (this.gcAfter) more = true;
    this.gcAfter = candidates.length === limit ? candidates.at(-1)!.sha256 : "";
    for (const { sha256 } of candidates) {
      if (this.tarUses("sqlite", sha256)) {
        more = true;
        continue;
      }
      this.sql.exec("DELETE FROM world_gc_blobs WHERE sha256 = ?", sha256);
      if (!this.blobReferenced(sha256)) this.dropBlob(sha256);
    }
    if (candidates.length === limit) more = true;
    // Clear the dirty bit before yielding: another mutation can set it again.
    if (more) {
      this.markGcDirty();
    } else {
      this.clearGcDirty();
    }
    await this.deleteR2Garbage(limit);
    await this.objects.drain(limit, (key) => this.tarUses("objects", key));
    return more;
  }

  private manifestUnreferenced(manifestId: string): boolean {
    return (
      this.sql
        .exec<{ found: number }>(
          `SELECT 1 AS found FROM world_forks WHERE head_manifest_id = ? OR base_manifest_id = ?
           UNION ALL
           SELECT 1 AS found FROM world_manifests WHERE parent_manifest_id = ?
           LIMIT 1`,
          manifestId,
          manifestId,
          manifestId,
        )
        .toArray().length === 0
    );
  }

  /** Removes a manifest nothing refers to and the rows only it could see; its parent may be next. */
  private dropManifest(manifest: ManifestRow): void {
    const released = new Set<number>();
    if (manifest.snap_gen === null) {
      for (const row of this.sql
        .exec<{ node_id: number }>(
          "DELETE FROM world_dirents WHERE manifest_id = ? RETURNING node_id",
          manifest.manifest_id,
        )
        .toArray()) {
        released.add(row.node_id);
      }
      this.sql.exec("DELETE FROM world_tombstones WHERE manifest_id = ?", manifest.manifest_id);
    } else {
      const gen = manifest.snap_gen;
      const seen = this.sql
        .exec<{ path: string; to_gen: number; from_gen: number; node_id: number }>(
          "SELECT path, to_gen, from_gen, node_id FROM world_history WHERE from_gen <= ? AND to_gen > ?",
          gen,
          gen,
        )
        .toArray();
      for (const row of seen) {
        const stillSeen =
          this.sql
            .exec<{ found: number }>(
              "SELECT 1 AS found FROM world_manifests WHERE snap_gen >= ? AND snap_gen < ? AND manifest_id <> ? LIMIT 1",
              row.from_gen,
              row.to_gen,
              manifest.manifest_id,
            )
            .toArray().length > 0;
        if (stillSeen) continue;
        this.sql.exec("DELETE FROM world_history WHERE path = ? AND to_gen = ?", row.path, row.to_gen);
        released.add(row.node_id);
      }
    }
    this.sql.exec("DELETE FROM world_manifests WHERE manifest_id = ?", manifest.manifest_id);
    for (const nodeId of released) this.dropNodeIfUnused(nodeId);
    if (manifest.parent_manifest_id) {
      this.sql.exec(
        "INSERT OR IGNORE INTO world_meta(key, value) VALUES (?, '')",
        `${GC_MANIFEST_META}${manifest.parent_manifest_id}`,
      );
      this.markGcDirty();
    }
  }

  private blobReferenced(sha256: string): boolean {
    return (
      this.sql
        .exec<{ found: number }>(
          `SELECT 1 AS found FROM world_blob_pins WHERE sha256 = ?
           UNION ALL
           SELECT 1 AS found FROM world_nodes n
            WHERE n.blob_sha256 = ?
              AND (EXISTS (SELECT 1 FROM world_dirents d WHERE d.node_id = n.node_id)
                OR EXISTS (SELECT 1 FROM world_history h WHERE h.node_id = n.node_id))
           LIMIT 1`,
          sha256,
          sha256,
        )
        .toArray().length > 0
    );
  }

  private dropBlob(sha256: string): void {
    const blob = this.blobRow(sha256);
    if (!blob) return;
    this.unlinkStorage(blob);
    this.sql.exec("DELETE FROM world_blobs WHERE sha256 = ? AND r2_key IS ?", sha256, blob.r2_key);
  }

  private unlinkStorage(blob: BlobRow): void {
    const { sha256 } = blob;
    this.sql.exec("DELETE FROM world_stage WHERE sha256 = ?", sha256);
    if (blob.pack_offset !== null && blob.r2_key) {
      releaseMember(this.sql, blob.r2_key, blob.size, this.now());
    } else if (blob.storage === "r2" && blob.r2_key !== null && blob.r2_key.startsWith(this.scopedR2Prefix())) {
      if (!this.archive.shared(blob.r2_key)) this.objects.retire(blob.r2_key);
    }
    if (blob.storage !== "sqlite") return;
    const chunks = this.sql
      .exec<{ chunk_sha256: string }>(
        "DELETE FROM world_blob_chunks WHERE blob_sha256 = ? RETURNING chunk_sha256",
        sha256,
      )
      .toArray();
    for (const { chunk_sha256: chunk } of chunks) {
      this.sql.exec(
        "DELETE FROM world_chunks WHERE sha256 = ? AND NOT EXISTS (SELECT 1 FROM world_blob_chunks WHERE chunk_sha256 = ?)",
        chunk,
        chunk,
      );
    }
  }

  /**
   * One step of the sweep a world upgraded from schema 5 gets once: unreferenced manifests, then nodes, then blobs (in
   * sha order, resuming where the last step stopped), then chunks. Returns whether steps remain.
   */
  private sweepStep(state: string, limit: number): boolean {
    const [phase = "manifests", cursor = ""] = state === "" ? [] : state.split("|");
    const next = (value: string): true => {
      this.sql.exec("UPDATE world_meta SET value = ? WHERE key = ?", value, GC_FULL_META);
      return true;
    };
    if (phase === "manifests") {
      let dropped = 0;
      while (dropped < limit) {
        const manifest = this.sql
          .exec<{ manifest_id: string }>(
            `SELECT m.manifest_id FROM world_manifests m
              WHERE NOT EXISTS (
                SELECT 1 FROM world_forks f
                 WHERE f.head_manifest_id = m.manifest_id OR f.base_manifest_id = m.manifest_id
              )
                AND NOT EXISTS (
                  SELECT 1 FROM world_manifests child
                   WHERE child.parent_manifest_id = m.manifest_id
                )
              LIMIT 1`,
          )
          .toArray()[0];
        if (!manifest) break;
        if ([...this.tarPages].some((page) => page.manifest === manifest.manifest_id)) return true;
        const row = this.manifestRow(manifest.manifest_id);
        if (row) this.dropManifest(row);
        dropped += 1;
      }
      return dropped === limit ? true : next("nodes|");
    }
    if (phase === "nodes") {
      for (const row of this.sql
        .exec<{ blob_sha256: string | null }>(
          `DELETE FROM world_nodes
            WHERE NOT EXISTS (SELECT 1 FROM world_dirents d WHERE d.node_id = world_nodes.node_id)
              AND NOT EXISTS (SELECT 1 FROM world_history h WHERE h.node_id = world_nodes.node_id)
            RETURNING blob_sha256`,
        )
        .toArray()) {
        if (row.blob_sha256) this.sql.exec("INSERT OR IGNORE INTO world_gc_blobs(sha256) VALUES (?)", row.blob_sha256);
      }
      return next("blobs|");
    }
    if (phase === "blobs") {
      const found = this.sql
        .exec<{ sha256: string }>(
          `SELECT b.sha256 FROM world_blobs b
            WHERE b.sha256 > ?
              AND NOT EXISTS (SELECT 1 FROM world_blob_pins p WHERE p.sha256 = b.sha256)
              AND NOT EXISTS (
                SELECT 1 FROM world_nodes n
                 WHERE n.blob_sha256 = b.sha256
                   AND (EXISTS (SELECT 1 FROM world_dirents d WHERE d.node_id = n.node_id)
                     OR EXISTS (SELECT 1 FROM world_history h WHERE h.node_id = n.node_id))
              )
            ORDER BY b.sha256
            LIMIT ?`,
          cursor,
          limit,
        )
        .toArray();
      for (const { sha256 } of found) {
        if (this.tarUses("sqlite", sha256)) this.noteBlobCandidate(sha256);
        else this.dropBlob(sha256);
      }
      return found.length === limit ? next(`blobs|${found.at(-1)!.sha256}`) : next("chunks|");
    }
    this.sql.exec(
      "DELETE FROM world_chunks WHERE NOT EXISTS (SELECT 1 FROM world_blob_chunks bc WHERE bc.chunk_sha256 = world_chunks.sha256)",
    );
    this.sql.exec("DELETE FROM world_meta WHERE key = ?", GC_FULL_META);
    return false;
  }
}