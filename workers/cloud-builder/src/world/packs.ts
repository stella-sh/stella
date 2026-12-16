/** Format 1: an immutable object of concatenated, uncompressed file bytes. Every
 * range is local to the owning workspace. Never hand the key to a client, even
 * for an entry at offset zero. Empty files require no R2 operation on read. */
export const PACK_BYTES = 8 * 1024 * 1024;
export const PACK_FILES = 512;
export const PACK_SCHEMA = [
  // The small reverse map is kept per pack, not a new index over an owner's entire
  // world_blobs table. Creating that index during an upgrade can itself fill a DO.
  `CREATE TABLE IF NOT EXISTS world_packs(
     key TEXT PRIMARY KEY, bytes INTEGER NOT NULL, members TEXT NOT NULL,
     live_bytes INTEGER NOT NULL, live_count INTEGER NOT NULL, count INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS world_packs_sparse ON world_packs(key)
   WHERE 2 * live_bytes < bytes OR 2 * live_count < count`,
  `CREATE INDEX IF NOT EXISTS world_packs_small ON world_packs(key) WHERE bytes<1048576 AND count<64`,
  `CREATE TABLE IF NOT EXISTS world_pending_objects(key TEXT PRIMARY KEY, created_at INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS world_stage(sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL)`,
] as const;

export type BlobRow = {
  sha256: string;
  size: number;
  storage: "sqlite" | "r2";
  r2_key: string | null;
  pack_offset: number | null;
};

// Keep a poisoned source and its hot index. Neither a failed hash nor a
// matching length is permission to delete the only available bytes.
export const quarantine = (sql: SqlStorage, row: BlobRow): void => {
  const added = sql.exec("INSERT OR IGNORE INTO world_meta(key,value) VALUES (?,?)", "bad_blob:" + row.sha256, row.r2_key ?? "sqlite");
  if (row.pack_offset !== null && row.r2_key) {
    sql.exec("INSERT OR IGNORE INTO world_meta(key,value) VALUES (?, '1')", "bad_pack:" + row.r2_key);
  }
  if (added.rowsWritten) console.error(JSON.stringify({ event: "world_blob_quarantined", sha256: row.sha256 }));
};

type Range = { sha256: string; offset: number; size: number };

/** A restore reads a group of nearby file ranges with one GET per pack, not
 * one per file. Don't read a whole pack to serve two distant one-byte files. */
export const readPacked = async (
  bucket: Pick<R2Bucket, "get">,
  blobs: Iterable<BlobRow>,
  into: Map<string, Uint8Array>,
  concurrency: 4 | 6 = 4,
  isolateMissing = false,
  maxGap = 16_384,
): Promise<void> => {
  const groups = new Map<string, Range[]>();
  for (const row of blobs) {
    if (row.pack_offset === null || row.size === 0) continue;
    if (!row.r2_key) throw new Error("Missing world pack key.");
    const group = groups.get(row.r2_key) ?? [];
    group.push({ sha256: row.sha256, offset: row.pack_offset, size: row.size });
    groups.set(row.r2_key, group);
  }
  const requests: { key: string; items: Range[]; offset: number; length: number }[] = [];
  for (const [key, items] of groups) {
    items.sort((a, b) => a.offset - b.offset);
    for (const item of items) {
      const last = requests.at(-1);
      if (last?.key === key && item.offset - last.offset - last.length <= maxGap) {
        last.items.push(item);
        last.length = item.offset + item.size - last.offset;
      } else {
        requests.push({ key, items: [item], offset: item.offset, length: item.size });
      }
    }
  }
  // Limit parallelism and retained memory even for badly fragmented pages.
  for (let i = 0; i < requests.length; i += concurrency) {
    const results = await Promise.allSettled(requests.slice(i, i + concurrency).map(async ({ key, items, offset, length }) => {
      const object = await bucket.get(key, { range: { offset, length } });
      if (!object && isolateMissing) return;
      if (!object) throw new Error("Missing world pack.");
      const data = new Uint8Array(await object.arrayBuffer());
      if (data.length !== length && isolateMissing) return;
      if (data.length !== length) throw new Error("Truncated world pack.");
      for (const item of items) {
        const start = item.offset - offset;
        into.set(item.sha256, data.subarray(start, start + item.size));
      }
    }));
    // Don't release the caller's read lane with sibling GETs still in flight.
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
};

/** Called in the transaction which unlinks the member. A pack is retired only
 * after its *last* member has gone. No key is ever reused. */
export const releaseMember = (sql: SqlStorage, key: string, size: number): void => {
  const row = sql.exec<{ live_count: number }>(
    "UPDATE world_packs SET live_count=live_count-1, live_bytes=live_bytes-? WHERE key=? RETURNING live_count",
    size, key,
  ).one();
  if (row.live_count === 0) {
    sql.exec("DELETE FROM world_packs WHERE key=?", key);
    sql.exec("DELETE FROM world_meta WHERE key IN (?,?)", "rewrite:" + key, "bad_pack:" + key);
    sql.exec("INSERT OR IGNORE INTO world_pending_objects(key, created_at) VALUES (?, 0)", key);
  }
};
/** New object keys go here *before* PUT. Publishing a key removes the entry in
 * the same SQL transaction. Unpublished objects (including interrupted PUTs)
 * and retired objects share the retryable deletion queue. */
export class ObjectJournal {
  private readonly writing = new Set<string>();

  constructor(
    private readonly sql: SqlStorage,
    private readonly bucket: Pick<R2Bucket, "delete">,
    private readonly now: () => number,
  ) {}

  begin(key: string): void {
    this.sql.exec("INSERT INTO world_pending_objects(key, created_at) VALUES (?, ?)", key, this.now());
    this.writing.add(key);
  }

  published(key: string): void {
    this.sql.exec("DELETE FROM world_pending_objects WHERE key=?", key);
    this.writing.delete(key);
  }

  abandon(key: string): void {
    this.writing.delete(key);
  }

  retire(key: string): void {
    this.sql.exec("INSERT OR IGNORE INTO world_pending_objects(key, created_at) VALUES (?, 0)", key);
  }

  pending(): boolean {
    return this.sql.exec("SELECT 1 FROM world_pending_objects LIMIT 1").toArray().length > 0;
  }

  private after = "";

  async drain(limit: number, retained: (key: string) => boolean): Promise<void> {
    const keys = this.sql.exec<{ key: string }>(
      "SELECT key FROM world_pending_objects WHERE key > ? AND created_at < ? ORDER BY key LIMIT ?",
      this.after, this.now() - 60_000, limit,
    ).toArray().map(({ key }) => key);
    this.after = keys.length === limit ? keys.at(-1)! : "";
    const removable = keys.filter((key) => !this.writing.has(key) && !retained(key));
    if (!removable.length) return;
    await this.bucket.delete(removable);
    for (const key of removable) this.sql.exec("DELETE FROM world_pending_objects WHERE key=?", key);
  }
}