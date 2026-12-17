import { PI_CHUNKS_DDL } from "./pi-tool-details.js";
import { DurableObjectSqliteDatabase, type DurableObjectSqliteStorage } from "@earendil-works/chord/sqlite/cloudflare";

// DO SQLite limits the entire row, not just each binding. Pi stores
// unbounded JSON in the last column. The other columns are integer IDs and
// bounded identity fields. Leave room for those and the SQLite record header.
const INLINE_BYTES = 1536 * 1024;
const PART_BYTES = 512 * 1024;
// Compact JSON.stringify output never starts with a newline, even if a user
// document has exactly these keys. Keep the marker itself valid JSON (CHECK).
export const PI_CHUNK_PREFIX = '\n{"$stellaPiChunks":"';
const encoder = new TextEncoder();

type Marker = { $stellaPiChunks: string; bytes: number; parts: number; hot?: string | object };
type Cell = string | number | ArrayBuffer | null;

export function readPiJson(sql: SqlStorage, value: string): string {
  if (!value.startsWith(PI_CHUNK_PREFIX)) return value;
  const { $stellaPiChunks: id, parts, bytes } = JSON.parse(value) as Marker;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let next = 0;
  let length = 0;
  let result = "";
  for (const row of sql.exec<{ part: number; data: ArrayBuffer }>(
    "SELECT part, data FROM stella_pi_chunks WHERE id = ? ORDER BY part", id,
  )) {
    if (row.part !== next++) throw new Error("Missing part of a stored Pi record.");
    length += row.data.byteLength;
    result += decoder.decode(row.data, { stream: true });
  }
  if (next !== parts || bytes !== length) throw new Error("Incomplete stored Pi record.");
  return result + decoder.decode();
}

// Install on the first spill, inside the very same transaction as the row.
// Deletes include revision compaction, history archival and privacy erasure;
// upserts may also replace a large row with a small one.
function install(sql: SqlStorage, table: string, column: string) {
  sql.exec(PI_CHUNKS_DDL);
  for (const change of ["DELETE", "UPDATE"] as const) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS stella_pi_${table}_${change}
      AFTER ${change === "UPDATE" ? `UPDATE OF ${column}` : change} ON ${table}
      WHEN substr(OLD.${column}, 1, ${PI_CHUNK_PREFIX.length}) = '${PI_CHUNK_PREFIX}'
      ${change === "UPDATE" ? `AND OLD.${column} IS NOT NEW.${column}` : ""}
      ${table === "document_revisions" && change === "DELETE"
        ? "AND NOT EXISTS (SELECT 1 FROM stella_pi_chunks WHERE id = json_extract(OLD.content, '$.$stellaPiChunks') AND part = -1)"
        : ""}
      BEGIN DELETE FROM stella_pi_chunks WHERE id = json_extract(OLD.${column}, '$.$stellaPiChunks'); END`);
  }
}

// Staged details never enter a Pi transaction as a JS payload. At commit,
// sandwich their raw JSON between the two small portions of the final record.
// This keeps the original chunk format readable by old readers, while current
// readers use only `hot`. No reference is resolved from a user-supplied key:
// it must be pending here, or belong to this same record being rewritten.
const DETAIL = /"details":(\{"\$stellaPiDetails":"([0-9a-f-]{36})","bytes":(\d+))(?=[,}])/;

// Display fields can include arbitrary JSON, including nested braces and
// escaped strings. Replace the complete projection, not just the ref prefix,
// when joining the canonical entry around the original staged bytes.
function endOfProjection(record: string, start: number): number {
  let depth = 1;
  let quoted = false;
  for (let i = start; i < record.length; i++) {
    const c = record[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === "{") depth++;
    else if (!quoted && c === "}" && --depth === 0) return i + 1;
  }
  throw new Error("Invalid tool detail projection.");
}

function attach(sql: SqlStorage, table: string, recordId: Cell, value: string): string {
  const match = DETAIL.exec(value);
  if (!match || (table !== "entries" && table !== "tasks")) return value;
  const [, token, source, size] = match;
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stella_pi_pending'").next().value) return value;
  const pending = sql.exec("SELECT 1 FROM stella_pi_pending WHERE id = ?", source!).next().value;
  let id = source!;
  if (!pending) {
    // Scrub can move the head of a surviving entry. Copy that row's original
    // payload before the ordinary replacement trigger deletes its old parts.
    const row = sql.exec<{ record: string }>(`SELECT record FROM ${table} WHERE id = ?`, recordId).next().value;
    if (!row?.record.startsWith(PI_CHUNK_PREFIX)) return value;
    const old = JSON.parse(row.record) as Marker;
    if (old.$stellaPiChunks !== source || !old.hot) return value;
    id = crypto.randomUUID();
    sql.exec(`INSERT INTO stella_pi_chunks SELECT ?, part, data FROM stella_pi_chunks
      WHERE id = ? AND part > 0 AND part < ?`, id, source!, old.parts - 1);
  }
  const { n, bytes } = sql.exec<{ n: number; bytes: number }>(
    "SELECT count(*) AS n, sum(length(data)) AS bytes FROM stella_pi_chunks WHERE id = ?", id,
  ).one();
  if (!n || bytes !== Number(size)) throw new Error("Incomplete stored tool details.");
  const at = match.index + match[0].length - token!.length;
  const head = value.slice(0, at);
  const end = endOfProjection(value, at + token!.length);
  const tail = value.slice(end);
  // Embed the hot record directly: quoting large View sources a second time
  // can otherwise push a legal display record over the DO row limit.
  const projected = head + token!.replace(source!, id) + value.slice(at + token!.length);
  const hot = projected.length > INLINE_BYTES / 6 ? JSON.parse(projected) : projected;
  const first = encoder.encode(head);
  const last = encoder.encode(tail);
  install(sql, table, "record");
  sql.exec("INSERT INTO stella_pi_chunks (id, part, data) VALUES (?, 0, ?), (?, ?, ?)",
    id, first.buffer, id, n + 1, last.buffer);
  if (pending) sql.exec("DELETE FROM stella_pi_pending WHERE id = ?", id);
  return "\n" + JSON.stringify({ $stellaPiChunks: id, bytes: bytes + first.length + last.length, parts: n + 2, hot } satisfies Marker);
}

export function readHotPiJson(sql: SqlStorage, value: string): string {
  if (!value.startsWith(PI_CHUNK_PREFIX)) return value;
  const { hot } = JSON.parse(value) as Marker;
  return typeof hot === "string" ? hot : hot ? JSON.stringify(hot) : readPiJson(sql, value);
}

export function clearPendingPiDetails(sql: SqlStorage): void {
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stella_pi_pending'").next().value) {
    sql.exec("DELETE FROM stella_pi_pending");
  }
}

// Pi replaces the entire base of a latest-history document every 32 changes.
// During that one transaction, keep the prior base's parts available for its
// replacement. The -1 pin is never visible to a reader: either the transaction
// rolls back, or we unpin (and reclaim every unused part) before committing.
// The committed marker, rows and deletion behavior are unchanged for old builds.
const CLEAR_REVISIONS = "DELETE FROM document_revisions WHERE document_id IN (SELECT value FROM json_each(?))";
type Pinned = Map<number, string>;

function retainBases(sql: SqlStorage, ids: string, pinned: Pinned): void {
  const rows = sql.exec<{ document_id: number; content: string }>(
    `SELECT document_id, content FROM document_revisions
      WHERE document_id IN (SELECT value FROM json_each(?)) AND kind = 'base'
        AND substr(content, 1, ?) = ?`, ids, PI_CHUNK_PREFIX.length, PI_CHUNK_PREFIX,
  ).toArray();
  if (!rows.length) return;
  // Existing objects may have installed the original unconditional cleanup.
  const trigger = "stella_pi_document_revisions_DELETE";
  const ddl = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", trigger).next().value;
  if (!ddl?.sql.includes("part = -1")) {
    sql.exec("DROP TRIGGER IF EXISTS stella_pi_document_revisions_DELETE");
    install(sql, "document_revisions", "content");
  }
  for (const { document_id, content } of rows) {
    if (pinned.has(document_id)) continue;
    const id = (JSON.parse(content) as Marker).$stellaPiChunks;
    sql.exec("INSERT INTO stella_pi_chunks (id, part, data) VALUES (?, -1, X'')", id);
    pinned.set(document_id, id);
  }
}

function spillValue(
  sql: SqlStorage, table: string, column: string, recordId: Cell, value: string, pinned?: Pinned,
): string {
  if (value.includes("$stellaPiDetails")) {
    const marker = attach(sql, table, recordId, value);
    if (marker !== value) return marker;
  }
  if (value.length <= INLINE_BYTES / 3) return value;
  // Bound temporary memory too: do not materialize the whole UTF-8 payload.
  if (value.length <= INLINE_BYTES && encoder.encode(value).byteLength <= INLINE_BYTES) return value;
  install(sql, table, column);
  const previous = typeof recordId === "number" ? pinned?.get(recordId) : undefined;
  const id = previous ?? crypto.randomUUID();
  const block = new Uint8Array(PART_BYTES);
  let bytes = 0;
  let parts = 0;
  // An append to the agents map needn't shift every part of the calls map.
  // These are byte-layout hints only, never instructions for parsing a record.
  const calls = table === "document_revisions" ? value.indexOf(',"calls":{') : -1;
  for (let start = 0; start < value.length;) {
    const stop = Math.min(start + PART_BYTES + 1, calls > start ? calls : value.length);
    const { read, written } = encoder.encodeInto(value.slice(start, stop), block);
    sql.exec(previous
      ? "INSERT INTO stella_pi_chunks (id, part, data) VALUES (?, ?, ?) ON CONFLICT(id, part) DO UPDATE SET data=excluded.data WHERE data IS NOT excluded.data"
      : "INSERT INTO stella_pi_chunks (id, part, data) VALUES (?, ?, ?)",
      id, parts++, written === block.length ? block.buffer : block.slice(0, written).buffer);
    start += read;
    bytes += written;
  }
  if (previous) {
    sql.exec("DELETE FROM stella_pi_chunks WHERE id = ? AND (part = -1 OR part >= ?)", id, parts);
    pinned!.delete(recordId as number);
  }
  console.info(JSON.stringify({ event: "pi_sqlite_spill", table, column, bytes, parts }));
  return "\n" + JSON.stringify({ $stellaPiChunks: id, bytes, parts } satisfies Marker);
}

function spill(sql: SqlStorage, query: string, bindings: Cell[], pinned?: Pinned): void {
  if (pinned && query === CLEAR_REVISIONS && typeof bindings[0] === "string") {
    retainBases(sql, bindings[0], pinned);
    return;
  }
  if (!bindings.some((v) => typeof v === "string" && (v.length > INLINE_BYTES / 3 || v.includes("$stellaPiDetails")))) return;
  const insert = /^INSERT INTO (conversations|entries|tasks|submissions|documents|document_revisions) \(([^)]+)\) (?:VALUES|SELECT) /i.exec(query);
  const scrub = /^UPDATE entries SET head = \?, record = \? WHERE id = \?/i.test(query);
  if (!insert && !scrub) return;
  const table = insert?.[1]?.toLowerCase() ?? "entries";
  const column = table === "document_revisions" ? "content" : "record";
  const columns = insert ? insert[2]!.split(",").map((name) => name.trim()) : ["head", "record", "id"];
  const offset = columns.indexOf(column);
  if (offset < 0) return;
  // Pi packs records in a json_each parameter. Attach staged details and spill
  // any individual row whose inline payload exceeds INLINE_BYTES.
  if (insert && /SELECT $/i.test(insert[0])) {
    const json = bindings[0];
    if (typeof json !== "string") return;
    if (json.length <= INLINE_BYTES / 3 && !json.includes("$stellaPiDetails")) return;
    const rows = JSON.parse(json) as Cell[][];
    let changed = false;
    for (const row of rows) {
      const value = row[offset];
      if (typeof value !== "string") continue;
      const next = spillValue(sql, table, column, row[0]!, value, table === "document_revisions" && row[2] === "base" ? pinned : undefined);
      if (next !== value) {
        row[offset] = next;
        changed = true;
      }
    }
    if (changed) bindings[0] = JSON.stringify(rows);
    return;
  }
  for (let i = offset; i < bindings.length; i += columns.length) {
    const value = bindings[i];
    if (typeof value !== "string") continue;
    bindings[i] = spillValue(sql, table, column, bindings[scrub ? 2 : i - offset]!, value,
      table === "document_revisions" && bindings[i - offset + 2] === "base" ? pinned : undefined);
  }
}

// Chord serializes all operations per storage identity. Share one facade for
// reopen and erase, and expand synchronously while the same read is current,
// before another commit can replace the row and remove its parts.
const stores = new WeakMap<DurableObjectStorage, DurableObjectSqliteStorage>();
export function piStorage(storage: DurableObjectStorage): DurableObjectSqliteStorage {
  let store = stores.get(storage);
  if (!store) {
    const sql = storage.sql;
    // A fresh DO instance cannot have a live producer from a prior isolate.
    // Its orphaned uploads never became Pi records; the trigger drops only
    // uncommitted chunks, not archived or published details.
    clearPendingPiDetails(sql);
    const expand = (row: Record<string, Cell>) => {
      if (typeof row.record === "string") row.record = readHotPiJson(sql, row.record);
      if (typeof row.content === "string") row.content = readPiJson(sql, row.content);
      return row;
    };
    let pinned: Pinned | undefined;
    store = {
      transaction: (closure) => storage.transaction(async () => {
        pinned = new Map();
        try {
          const result = await closure();
          // A replacement may fit inline, or the document may be retired.
          for (const id of pinned.values()) sql.exec("DELETE FROM stella_pi_chunks WHERE id = ?", id);
          return result;
        } finally {
          pinned = undefined;
        }
      }),
      sql: {
        exec(query, ...bindings) {
          spill(sql, query, bindings, pinned);
          const cursor = sql.exec(query, ...bindings);
          return {
            next() {
              const row = cursor.next();
              return row.done ? { done: true } : { done: false, value: expand(row.value) };
            },
            toArray: () => cursor.toArray().map(expand),
          };
        },
      },
    };
    stores.set(storage, store);
  }
  return store;
}

export function piDatabase(storage: DurableObjectStorage) {
  return new DurableObjectSqliteDatabase(piStorage(storage));
}