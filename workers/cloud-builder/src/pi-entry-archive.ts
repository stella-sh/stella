import { Effect } from "effect";
import { Buffer } from "node:buffer";
import { PI_CHUNK_PREFIX, readPiJson } from "./pi-sqlite.js";
import type { ConversationLogger } from "./conversation-types.js";

const KEEP_BELOW_HEAD = 64;
const MIN_ARCHIVE_ROWS = 128;
const OBJECT_MAX_ROWS = 2_000;
const OBJECT_MAX_BYTES = 8 * 1024 * 1024;
const OBJECTS_PER_PASS = 4;
const R2_TIMEOUT_MS = 30_000;

const DDL = `CREATE TABLE IF NOT EXISTS pi_entry_archives (
   first_id        INTEGER PRIMARY KEY,
   last_id         INTEGER NOT NULL,
   conversation_id INTEGER NOT NULL,
   rows            INTEGER NOT NULL,
   bytes           INTEGER NOT NULL,
   r2_key          TEXT    NOT NULL,
   state           TEXT    NOT NULL,
   created_at      INTEGER NOT NULL
 )`;

type ArchiveRow = {
  first_id: number;
  last_id: number;
  conversation_id: number;
  rows: number;
  bytes: number;
  r2_key: string;
  state: string;
  created_at: number;
};

// The manifest exists before the first PUT, including on interrupted uploads.
// The same descriptor travels with the JSONL row for recovery without SQLite.
const COLD_DDL = `CREATE TABLE IF NOT EXISTS pi_archive_details (
  id TEXT NOT NULL, first_id INTEGER NOT NULL, parts INTEGER NOT NULL, bytes INTEGER NOT NULL,
  PRIMARY KEY(first_id, id), UNIQUE(id)
) WITHOUT ROWID`;
type Cold = { id: string; parts: number; bytes: number };
const partKey = (key: string, id: string, part: number) => `${key}.details/${id}/${part}`;

type StoredRow = {
  id: number;
  conversation_id: number;
  head: number | null;
  commit_seq: number;
  record: string;
};
type EntryRow = StoredRow & { cold?: Cold };

export type ArchivedPiEntry = { id: number; record: unknown };

export type PiEntrySealer = {
  sealBytes(plain: Uint8Array): Uint8Array;
  openBytes(sealed: Uint8Array): Uint8Array;
} | null;

const pad = (value: number): string => String(value).padStart(12, "0");

const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
  Effect.runPromise(
    Effect.tryPromise({ try: () => work, catch: (error) => error }).pipe(
      Effect.timeoutOrElse({
        duration: ms,
        orElse: () => Effect.fail(new Error("Archive storage timed out.")),
      }),
    ),
  );

const streamThrough = async (
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
): Promise<Uint8Array> =>
  new Uint8Array(
    await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer(),
  );

export class PiEntryArchive {
  constructor(
    private readonly sql: SqlStorage,
    private readonly storage: DurableObjectStorage,
    private readonly bucket: R2Bucket,
    private readonly sealer: () => PiEntrySealer,
    private readonly log: ConversationLogger,
  ) {}

  private hasTable(name: string): boolean {
    return (
      this.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?`,
          name,
        )
        .one().count > 0
    );
  }

  allKeys(): string[] {
    if (!this.hasTable("pi_entry_archives")) return [];
    const keys = this.sql
      .exec<{ r2_key: string }>(`SELECT r2_key FROM pi_entry_archives`)
      .toArray()
      .map((row) => row.r2_key);
    if (this.hasTable("pi_archive_details")) {
      for (const row of this.sql.exec<Cold & { r2_key: string }>(
        `SELECT d.*, a.r2_key FROM pi_archive_details d JOIN pi_entry_archives a USING(first_id)`,
      )) {
        for (let part = 0; part < row.parts; part++) keys.push(partKey(row.r2_key, row.id, part));
      }
    }
    return keys;
  }

  /** Exact original UTF-8 entry, not just its details. Never inflate it for session/history reads. */
  async *readColdEntry(id: string): AsyncGenerator<Uint8Array> {
    if (!this.hasTable("pi_archive_details")) return;
    const cold = this.sql.exec<Cold & { r2_key: string }>(
      `SELECT d.*, a.r2_key FROM pi_archive_details d JOIN pi_entry_archives a USING(first_id)
       WHERE d.id = ? AND a.state = 'committed'`, id,
    ).toArray()[0];
    if (!cold) return;
    let remaining = cold.bytes;
    for (let part = 0; part < cold.parts; part++) {
      const bytes = await this.readBytes(partKey(cold.r2_key, cold.id, part));
      if (!bytes) throw new Error("Missing archived Pi detail part.");
      remaining -= bytes.byteLength;
      yield bytes;
    }
    if (remaining !== 0) throw new Error("Incomplete archived Pi details.");
  }

  private async uploadCold(key: string, cold: Cold): Promise<void> {
    const sealer = this.sealer();
    let remaining = cold.bytes;
    for (let part = 0; part < cold.parts; part++) {
      const { data } = this.sql.exec<{ data: ArrayBuffer }>(
        `SELECT data FROM stella_pi_chunks WHERE id = ? AND part = ?`, cold.id, part,
      ).one();
      remaining -= data.byteLength;
      const bytes = new Uint8Array(data);
      await this.bucket.put(partKey(key, cold.id, part), sealer ? sealer.sealBytes(bytes) : bytes, {
        customMetadata: { sealed: sealer ? "1" : "0" },
      });
    }
    if (remaining !== 0) throw new Error("Incomplete stored Pi details.");
  }

  // In the same transaction as changing the archive index. Reconcile from
  // the surviving rows even on replay after a successful R2 overwrite.
  private retire(object: ArchiveRow, kept: EntryRow[]): number {
    const ids = new Set(kept.map(row => row.cold?.id));
    let retired = 0;
    for (const cold of this.sql.exec<Cold>(
      `SELECT * FROM pi_archive_details WHERE first_id = ?`, object.first_id,
    ).toArray()) {
      if (ids.has(cold.id)) continue;
      for (let part = 0; part < cold.parts; part++) this.enqueue(partKey(object.r2_key, cold.id, part));
      this.sql.exec(`DELETE FROM pi_archive_details WHERE id = ?`, cold.id);
      retired++;
    }
    return retired;
  }

  private enqueue(key: string): void {
    this.sql.exec(`INSERT OR IGNORE INTO purge_queue (r2_key, queued_at) VALUES (?, ?)`, key, Date.now());
  }

  private discard(object: ArchiveRow): void {
    this.storage.transactionSync(() => {
      this.retire(object, []);
      this.enqueue(object.r2_key);
      this.sql.exec(`DELETE FROM pi_entry_archives WHERE first_id = ?`, object.first_id);
    });
  }

  async prune(prefix: string, stop: () => boolean, now: number): Promise<number> {
    if (!this.hasTable("entries") || !this.hasTable("conversations")) return 0;
    this.sql.exec(DDL);
    this.sql.exec(COLD_DDL);
    let moved = 0;
    let objects = 0;
    for (const pending of this.sql
      .exec<ArchiveRow>(`SELECT * FROM pi_entry_archives WHERE state = 'uploading' ORDER BY first_id`)
      .toArray()) {
      if (stop() || objects >= OBJECTS_PER_PASS) return moved;
      moved += await this.upload(pending);
      objects += 1;
    }
    for (const { conversationId, below } of this.prunable()) {
      for (;;) {
        if (stop() || objects >= OBJECTS_PER_PASS) return moved;
        const range = this.nextRange(conversationId, below, prefix, now);
        if (!range) break;
        moved += await this.upload(range);
        objects += 1;
      }
    }
    return moved;
  }

  private prunable(): Array<{ conversationId: number; below: number }> {
    const conversations = this.sql
      .exec<{ id: number; record: string }>(`SELECT id, record FROM conversations`)
      .toArray();
    const forked = new Set<number>();
    for (const row of conversations) {
      try {
        const parent = (JSON.parse(readPiJson(this.sql, row.record)) as { parent?: { conversationId?: unknown } }).parent;
        if (typeof parent?.conversationId === "number") forked.add(parent.conversationId);
      } catch {
        forked.add(row.id);
      }
    }
    const busy = new Set(
      this.hasTable("tasks")
        ? this.sql
            .exec<{ conversation_id: number }>(
              `SELECT DISTINCT conversation_id FROM tasks WHERE status != 'terminal'`,
            )
            .toArray()
            .map((row) => row.conversation_id)
        : [],
    );
    const out: Array<{ conversationId: number; below: number }> = [];
    for (const { id } of conversations) {
      if (forked.has(id) || busy.has(id)) continue;
      const marker = this.sql
        .exec<{ head: number }>(
          `SELECT head FROM entries WHERE conversation_id = ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1`,
          id,
        )
        .toArray()[0];
      if (!marker || !Number.isSafeInteger(marker.head)) continue;
      const below = marker.head - KEEP_BELOW_HEAD;
      const count = this.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM entries WHERE conversation_id = ? AND id < ?`,
          id,
          below,
        )
        .one().count;
      if (count >= MIN_ARCHIVE_ROWS) out.push({ conversationId: id, below });
    }
    return out;
  }

  private nextRange(
    conversationId: number,
    below: number,
    prefix: string,
    now: number,
  ): ArchiveRow | null {
    const sizes = this.sql
      .exec<{ id: number; bytes: number }>(
        `SELECT id, CASE WHEN substr(record, 1, ?) = ? THEN json_extract(record, '$.bytes')
                         ELSE length(CAST(record AS BLOB)) END AS bytes FROM entries
          WHERE conversation_id = ? AND id < ? ORDER BY id LIMIT ?`,
        PI_CHUNK_PREFIX.length,
        PI_CHUNK_PREFIX,
        conversationId,
        below,
        OBJECT_MAX_ROWS,
      )
      .toArray();
    if (sizes.length === 0) return null;
    let bytes = 0;
    let rows = 0;
    let lastId = sizes[0]!.id;
    for (const row of sizes) {
      if (rows > 0 && bytes + row.bytes > OBJECT_MAX_BYTES) break;
      bytes += row.bytes;
      rows += 1;
      lastId = row.id;
    }
    const firstId = sizes[0]!.id;
    const range: ArchiveRow = {
      first_id: firstId,
      last_id: lastId,
      conversation_id: conversationId,
      rows,
      bytes,
      r2_key: `${prefix}/pi-entries/${conversationId}/${pad(firstId)}-${pad(lastId)}-${crypto.randomUUID()}.jsonl.gz`,
      state: "uploading",
      created_at: now,
    };
    this.sql.exec(
      `INSERT INTO pi_entry_archives
         (first_id, last_id, conversation_id, rows, bytes, r2_key, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'uploading', ?)
       ON CONFLICT(first_id) DO UPDATE SET last_id = excluded.last_id,
         rows = excluded.rows, bytes = excluded.bytes, r2_key = excluded.r2_key`,
      range.first_id,
      range.last_id,
      range.conversation_id,
      range.rows,
      range.bytes,
      range.r2_key,
      range.created_at,
    );
    return range;
  }

  private async upload(range: ArchiveRow): Promise<number> {
    const rows: EntryRow[] = this.sql
      .exec<StoredRow>(
        `SELECT id, conversation_id, head, commit_seq, record FROM entries
          WHERE conversation_id = ? AND id >= ? AND id <= ? ORDER BY id`,
        range.conversation_id,
        range.first_id,
        range.last_id,
      )
      .toArray();
    if (rows.length === 0) {
      this.discard(range);
      return 0;
    }
    let text = "";
    const details = { records: 0, objects: 0, bytes: 0 };
    for (const row of rows) {
      let record: string | undefined;
      if (row.record.startsWith(PI_CHUNK_PREFIX)) {
        const marker = JSON.parse(row.record);
        if (marker.hot) {
          const cold = { id: marker.$stellaPiChunks, parts: marker.parts, bytes: marker.bytes };
          this.sql.exec(
            `INSERT INTO pi_archive_details (id, first_id, parts, bytes) VALUES (?, ?, ?, ?)
             ON CONFLICT(first_id, id) DO NOTHING`,
            cold.id, range.first_id, cold.parts, cold.bytes,
          );
          record = typeof marker.hot === "string" ? marker.hot : JSON.stringify(marker.hot);
          row.cold = cold;
          await this.uploadCold(range.r2_key, cold);
          details.records++;
          details.objects += cold.parts;
          details.bytes += cold.bytes;
        }
      }
      text += `${JSON.stringify({ ...row, record: record ?? readPiJson(this.sql, row.record) })}\n`;
    }
    const packed = await streamThrough(new TextEncoder().encode(text), new CompressionStream("gzip"));
    const sealer = this.sealer();
    const body = sealer ? sealer.sealBytes(packed) : packed;
    // Do not race PUTs against a timer: abandoning a live write could
    // recreate the object after erase has already drained its purge key.
    await this.bucket.put(range.r2_key, body, {
      customMetadata: { sealed: sealer ? "1" : "0", rows: String(rows.length) },
    });
    // A thread scrub can change the source rows while R2 is in flight.
    // Never publish that stale snapshot or delete its newer replacements.
    const committed = this.storage.transactionSync(() => {
      let index = 0;
      for (const row of this.sql.exec<{ id: number; record: string }>(
        `SELECT id, record FROM entries WHERE conversation_id = ? AND id BETWEEN ? AND ? ORDER BY id`,
        range.conversation_id, range.first_id, range.last_id,
      )) {
        const original = rows[index++];
        if (row.id !== original?.id || row.record !== original.record) return false;
      }
      if (index !== rows.length) return false;
      this.retire(range, rows);
      this.sql.exec(
        `DELETE FROM entries WHERE conversation_id = ? AND id >= ? AND id <= ?`,
        range.conversation_id,
        range.first_id,
        range.last_id,
      );
      this.sql.exec(
        `UPDATE pi_entry_archives SET state = 'committed', rows = ? WHERE first_id = ?`,
        rows.length,
        range.first_id,
      );
      return true;
    });
    if (!committed) {
      this.discard(range);
      return 0;
    }
    if (details.records) this.log("info", "pi_details_archived", details);
    this.log("info", "pi_entries_archived", {
      piConversationId: range.conversation_id,
      firstId: range.first_id,
      lastId: range.last_id,
      rows: rows.length,
      bytes: range.bytes,
      objectBytes: body.byteLength,
    });
    return rows.length;
  }

  /** Writes each committed object again without the entries `drop` picks from it; returns how many went. */
  async rewrite(
    drop: (entries: ArchivedPiEntry[]) => Promise<Set<number>>,
    /** Sees the entries of a conversation that is gone as a whole, before its objects go. */
    discarding?: (entries: ArchivedPiEntry[]) => Promise<void>,
  ): Promise<number> {
    const entriesOf = (rows: EntryRow[]): ArchivedPiEntry[] => rows.map((row) => ({ id: row.id, record: JSON.parse(row.record) as unknown }));
    if (!this.hasTable("pi_entry_archives")) return 0;
    this.sql.exec(COLD_DDL);
    let dropped = 0;
    for (const object of this.sql
      .exec<ArchiveRow>(`SELECT * FROM pi_entry_archives ORDER BY first_id`)
      .toArray()) {
      // Scrub has already deleted targeted child conversations from SQLite.
      // Cancel partial uploads too: SQLite still owns their surviving rows,
      // and the next prune uses a fresh key, safe from delayed purge retries.
      if (object.state === "uploading" || !this.sql.exec(
        `SELECT id FROM conversations WHERE id = ?`, object.conversation_id,
      ).toArray().length) {
        if (discarding && object.state !== "uploading") await discarding(entriesOf(await this.readLast(object)));
        this.discard(object);
        dropped += object.state === "uploading" ? 0 : object.rows;
        continue;
      }
      const rows = await this.readRows(object);
      if (!rows) {
        this.discard(object);
        continue;
      }
      const gone = await drop(entriesOf(rows));
      if (gone.size === 0) {
        dropped += this.storage.transactionSync(() => this.retire(object, rows));
        continue;
      }
      const kept = rows.filter((row) => !gone.has(row.id));
      let text = "";
      for (const row of kept) text += `${JSON.stringify(row)}\n`;
      const packed = await streamThrough(new TextEncoder().encode(text), new CompressionStream("gzip"));
      const sealer = this.sealer();
      const body = sealer ? sealer.sealBytes(packed) : packed;
      await this.bucket.put(object.r2_key, body, {
        customMetadata: { sealed: sealer ? "1" : "0", rows: String(kept.length) },
      });
      this.storage.transactionSync(() => {
        this.retire(object, kept);
        this.sql.exec(`UPDATE pi_entry_archives SET rows = ? WHERE first_id = ?`, kept.length, object.first_id);
      });
      dropped += gone.size;
    }
    return dropped;
  }

  private async readBytes(key: string): Promise<Uint8Array | null> {
    const stored = await this.readStored(key);
    return stored && this.opened(stored);
  }

  private async readStored(key: string): Promise<{ bytes: Uint8Array; sealed: boolean } | null> {
    const stored = await withTimeout(this.bucket.get(key), R2_TIMEOUT_MS);
    if (!stored) return null;
    return { bytes: new Uint8Array(await stored.arrayBuffer()), sealed: stored.customMetadata?.sealed === "1" };
  }

  private opened({ bytes, sealed }: { bytes: Uint8Array; sealed: boolean }): Uint8Array {
    if (!sealed) return bytes;
    const sealer = this.sealer();
    if (!sealer) throw new Error("Journal encryption key unavailable.");
    return sealer.openBytes(bytes);
  }

  /** The rows of an object about to be discarded. One that is missing or damaged never holds that up; storage out of reach does. */
  private async readLast(object: ArchiveRow): Promise<EntryRow[]> {
    const stored = await this.readStored(object.r2_key);
    try {
      if (!stored) throw new Error("Missing.");
      const rows = await this.parseRows(this.opened(stored));
      for (const row of rows) JSON.parse(row.record);
      return rows;
    } catch (error) {
      this.log("error", "pi_entries_discarded_unread", { firstId: object.first_id, rows: object.rows, message: error instanceof Error ? error.name : "" });
      return [];
    }
  }

  private async readRows(object: ArchiveRow): Promise<EntryRow[] | null> {
    const bytes = await this.readBytes(object.r2_key);
    if (!bytes) {
      // The pre-sidecar uploader committed an empty retry without a PUT,
      // leaving the *planned* row count intact. Only those legacy keys can
      // have this shape. Never treat a failed GET or malformed data as empty.
      const legacy = `/pi-entries/${object.conversation_id}/${pad(object.first_id)}-${pad(object.last_id)}.jsonl.gz`;
      if (!object.r2_key.endsWith(legacy) || this.sql.exec(
        `SELECT 1 FROM pi_archive_details WHERE first_id = ? LIMIT 1`, object.first_id,
      ).toArray().length) throw new Error("Missing archived Pi entries during erase.");
      this.log("error", "pi_entries_legacy_archive_missing", {
        firstId: object.first_id, lastId: object.last_id, plannedRows: object.rows,
      });
      return null;
    }
    return await this.parseRows(bytes);
  }

  private async parseRows(bytes: Uint8Array): Promise<EntryRow[]> {
    const text = Buffer.from(await streamThrough(bytes, new DecompressionStream("gzip"))).toString("utf8");
    const out: EntryRow[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      out.push(JSON.parse(line) as EntryRow);
    }
    return out;
  }

  hasArchived(conversationId: number, beforeId?: number): boolean {
    if (!this.hasTable("pi_entry_archives")) return false;
    return (
      this.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM pi_entry_archives
            WHERE conversation_id = ? AND state = 'committed' AND first_id < ?`,
          conversationId,
          beforeId ?? Number.MAX_SAFE_INTEGER,
        )
        .one().count > 0
    );
  }

  async read(
    conversationId: number,
    options: { beforeId?: number; limit?: number } = {},
  ): Promise<{ entries: ArchivedPiEntry[]; hasOlder: boolean }> {
    if (!this.hasTable("pi_entry_archives")) return { entries: [], hasOlder: false };
    const before = options.beforeId ?? Number.MAX_SAFE_INTEGER;
    const objects = this.sql
      .exec<ArchiveRow>(
        `SELECT * FROM pi_entry_archives
          WHERE conversation_id = ? AND state = 'committed' AND first_id < ?
          ORDER BY first_id DESC`,
        conversationId,
        before,
      )
      .toArray();
    const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
    const collected: ArchivedPiEntry[][] = [];
    let count = 0;
    let index = 0;
    for (; index < objects.length && count < limit; index += 1) {
      const rows = (await this.readObject(objects[index]!)).filter((row) => row.id < before);
      collected.unshift(rows);
      count += rows.length;
    }
    let entries = collected.flat();
    let hasOlder = index < objects.length;
    if (entries.length > limit) {
      entries = entries.slice(entries.length - limit);
      hasOlder = true;
    }
    return { entries, hasOlder };
  }

  private async readObject(object: ArchiveRow): Promise<ArchivedPiEntry[]> {
    const bytes = await this.readBytes(object.r2_key);
    if (!bytes) {
      this.log("error", "pi_entries_archive_missing", { r2Key: object.r2_key });
      return [];
    }
    const text = Buffer.from(
      await streamThrough(bytes, new DecompressionStream("gzip")),
    ).toString("utf8");
    const out: ArchivedPiEntry[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line) as EntryRow;
        out.push({ id: row.id, record: JSON.parse(row.record) });
      } catch {
      }
    }
    return out;
  }
}
