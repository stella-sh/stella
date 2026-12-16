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

type Marker = { $stellaPiChunks: string; bytes: number; parts: number };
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
  sql.exec(`CREATE TABLE IF NOT EXISTS stella_pi_chunks (
    id TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, part)
  ) WITHOUT ROWID`);
  for (const change of ["DELETE", "UPDATE"] as const) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS stella_pi_${table}_${change}
      AFTER ${change === "UPDATE" ? `UPDATE OF ${column}` : change} ON ${table}
      WHEN substr(OLD.${column}, 1, ${PI_CHUNK_PREFIX.length}) = '${PI_CHUNK_PREFIX}'
      ${change === "UPDATE" ? `AND OLD.${column} IS NOT NEW.${column}` : ""}
      BEGIN DELETE FROM stella_pi_chunks WHERE id = json_extract(OLD.${column}, '$.$stellaPiChunks'); END`);
  }
}

// Pi's small batches use json_each with a bounded array. Large records always
// use positional VALUES (statements.insertBound); only transform JSON columns,
// never an indexed key, a query parameter, or the array of a small batch.
function spill(sql: SqlStorage, query: string, bindings: Cell[]): void {
  if (!bindings.some((v) => typeof v === "string" && v.length > INLINE_BYTES / 3)) return;
  const insert = /^INSERT INTO (conversations|entries|tasks|submissions|documents|document_revisions) \(([^)]+)\) VALUES /i.exec(query);
  const scrub = /^UPDATE entries SET head = \?, record = \? WHERE id = \?/i.test(query);
  if (!insert && !scrub) return;
  const table = insert?.[1]?.toLowerCase() ?? "entries";
  const column = table === "document_revisions" ? "content" : "record";
  const columns = insert ? insert[2]!.split(",").map((name) => name.trim()) : ["head", "record", "id"];
  const offset = columns.indexOf(column);
  if (offset < 0) return;
  for (let i = offset; i < bindings.length; i += columns.length) {
    const value = bindings[i];
    if (typeof value !== "string" || value.length <= INLINE_BYTES / 3) continue;
    // Bound temporary memory too: do not materialize the whole UTF-8 payload.
    if (value.length <= INLINE_BYTES && encoder.encode(value).byteLength <= INLINE_BYTES) continue;
    install(sql, table, column);
    const id = crypto.randomUUID();
    const block = new Uint8Array(PART_BYTES);
    let bytes = 0;
    let parts = 0;
    for (let start = 0; start < value.length;) {
      const { read, written } = encoder.encodeInto(value.slice(start, start + PART_BYTES + 1), block);
      sql.exec("INSERT INTO stella_pi_chunks (id, part, data) VALUES (?, ?, ?)",
        id, parts++, written === block.length ? block.buffer : block.slice(0, written).buffer);
      start += read;
      bytes += written;
    }
    bindings[i] = "\n" + JSON.stringify({ $stellaPiChunks: id, bytes, parts } satisfies Marker);
    console.info(JSON.stringify({ event: "pi_sqlite_spill", table, column, bytes, parts }));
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
    const expand = (row: Record<string, Cell>) => {
      if (typeof row.record === "string") row.record = readPiJson(sql, row.record);
      if (typeof row.content === "string") row.content = readPiJson(sql, row.content);
      return row;
    };
    store = {
      transaction: (closure) => storage.transaction(closure),
      sql: {
        exec(query, ...bindings) {
          spill(sql, query, bindings);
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