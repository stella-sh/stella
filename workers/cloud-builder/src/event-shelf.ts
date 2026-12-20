import {
  DormantIndex,
  type DirectoryBatch,
  type DormantScope,
  type DormantRef,
  type DormantPosition,
} from "./dormant-index.js";
import { DurableObject } from "cloudflare:workers";
import { gzip, gunzip } from "./owner-store/domains/agent-logs.js";
import { sha256Hex } from "./hash.js";
import { abandon, arrive, depart, isArriving, isBlank, isLeaving, stay, type Departing } from "./store-move.js";
import { releasingStub } from "./rpc-release.js";
import type { EventRow } from "./owner-store/domains/agent-events.js";

export type EventKey = Pick<EventRow, "seq" | "event_key" | "conversation_id" | "thread_id">;
export type EventErase = { type: "conversation" | "thread"; id: string; through: number };
/** `made`: the account knows this shelf holds something. A release behind neither sends nor reads it. */
export type ShelfId = { prefix: string; fence: number; made?: boolean };

type Pack = {
  key: string;
  digest: string;
  lo: number;
  hi: number;
  thread_id: string | null;
  conversation_id: string | null;
};

/** A page at most this large zipped is also kept here, so opening a helper's old events needs no second trip. R2 still has
 * every page: a release that doesn't know this table reads there. */
const KEPT_PAGE = 128 * 1024;

/** A name's 53-bit fingerprint. Two names may share one, so a match is only a reason to look the name up. */
const fingerprint = (text: string): number => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
};

/** A fixed number of *occupied* partitions per owner, not an actor per event.
 * The two index orders are independent: receipt by the entire globally unique
 * event key, timeline by helper. Both store the exact strings, never hashes.
 * Every operation comes from OwnerGate, including partition creation. */
export class EventShelf extends DurableObject<Cloudflare.Env> {
  private sleepers() {
    return new DormantIndex(this.ctx.storage, this.env.CONVERSATION_ARCHIVE);
  }
  stageDormant(id: ShelfId, batch: DirectoryBatch) {
    return this.serial(() => this.sleepers().stage(id, batch));
  }
  findDormant(id: ShelfId, key: string, through: number, limit: number, before?: DormantPosition) {
    return this.sleepers().lookup(id, key, through, limit, before);
  }
  dormantRanks(id: ShelfId, key: string, through: number, before: DormantPosition | null) {
    return this.sleepers().ranks(id, key, through, before);
  }
  dormantCards(id: ShelfId, key: string, sequences: number[]) {
    return this.sleepers().cards(id, key, sequences);
  }
  dormantOutcome(id: ShelfId, ref: DormantRef) {
    return this.sleepers().outcome(id, ref);
  }
  readDormant(id: ShelfId, ref: DormantRef) {
    return this.sleepers().load(id, ref);
  }
  retiringDormant(id: ShelfId, scope: DormantScope) {
    return this.serial(async () => this.sleepers().retiring(id, scope));
  }
  eraseDormant(id: ShelfId, scope: DormantScope, ack: number[]) {
    return this.serial(() => this.sleepers().erase(id, scope, ack));
  }
  private tail = Promise.resolve();
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  /** One page of this store for the Worker it moves to. See store-move.ts. */
  depart(cursor: Parameters<Departing["depart"]>[0], made = false) {
    return this.serial(() => depart(this.ctx.storage, cursor, made));
  }
  stay(copy?: string) {
    return this.serial(() => stay(this.ctx.storage, copy));
  }
  arrive(made = false): Promise<{ done: boolean; wrote: number }> {
    return this.serial(() => arrive(this.ctx.storage, this.elsewhere, made));
  }
  abandon() {
    return this.serial(() => abandon(this.ctx.storage, this.elsewhere));
  }
  private readonly elsewhere = () => releasingStub((this.env.SHELF_STORES as DurableObjectNamespace<EventShelf>).getByName(this.ctx.id.name!));
  private openToWrite(id: ShelfId) {
    if (isLeaving(this.ctx.storage)) throw Error("Event shelf is moving");
    return this.open(id);
  }
  private named = false;
  private open(id: ShelfId) {
    const { kv, sql } = this.ctx.storage;
    if (kv.get("retired") || isArriving(this.ctx.storage) || id.fence < (kv.get<number>("fence") ?? 0)) throw Error("Event shelf has been retired");
    const prefix = kv.get<string>("prefix");
    if (prefix && prefix !== id.prefix) throw Error("Event shelf identity mismatch");
    // Reached through a wrong binding. Answering would show archived events as gone.
    if (!prefix && id.made) throw Error("Event shelf is not here");
    if (!prefix)
      this.ctx.storage.transactionSync(() => {
        sql.exec(
          "CREATE TABLE receipts(seq INTEGER PRIMARY KEY,event_key TEXT NOT NULL UNIQUE, thread_id TEXT, conversation_id TEXT)",
        );
        sql.exec("CREATE INDEX receipts_thread ON receipts(thread_id) WHERE thread_id IS NOT NULL");
        sql.exec("CREATE INDEX receipts_conversation ON receipts(conversation_id) WHERE conversation_id IS NOT NULL");
        sql.exec(
          "CREATE TABLE packs(lo INTEGER PRIMARY KEY, hi INTEGER NOT NULL, thread_id TEXT, conversation_id TEXT, key TEXT NOT NULL, digest TEXT NOT NULL, verified INTEGER NOT NULL)",
        );
        sql.exec("CREATE INDEX packs_thread ON packs(thread_id, hi)");
        sql.exec("CREATE INDEX packs_conversation ON packs(conversation_id)");
        kv.put("prefix", id.prefix);
      });
    if (!this.named) {
      // The trigger also cleans up after a release that does not know this table.
      sql.exec("CREATE TABLE IF NOT EXISTS pack_names(lo INTEGER PRIMARY KEY, names BLOB NOT NULL)");
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS pack_names_gone AFTER DELETE ON packs BEGIN DELETE FROM pack_names WHERE lo=OLD.lo; END",
      );
      sql.exec("CREATE TABLE IF NOT EXISTS pack_bodies(lo INTEGER PRIMARY KEY, body BLOB NOT NULL)");
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS pack_bodies_gone AFTER DELETE ON packs BEGIN DELETE FROM pack_bodies WHERE lo=OLD.lo; END",
      );
      this.named = true;
    }
    return sql;
  }

  /** A retry after an interrupted apply is the same event iff seq matches.
   * Receipts may be present *before* publication, never absent afterward. */
  claim(id: ShelfId, keys: EventKey[]): Promise<number[]> {
    return this.serial(async () => {
      const sql = this.openToWrite(id);
      return this.ctx.storage.transactionSync(() =>
        keys.map((e) => {
          sql.exec(
            "INSERT INTO receipts VALUES(?,?,?,?) ON CONFLICT(event_key) DO NOTHING",
            e.seq,
            e.event_key,
            e.thread_id,
            e.conversation_id,
          );
          return sql.exec<{ seq: number }>("SELECT seq FROM receipts WHERE event_key=?", e.event_key).one().seq;
        }),
      );
    });
  }
  subject(id: ShelfId, seq: number) {
    return (
      this.open(id)
        .exec<{
          thread_id: string | null;
          conversation_id: string | null;
        }>("SELECT thread_id,conversation_id FROM receipts WHERE seq=?", seq)
        .toArray()[0] ?? null
    );
  }
  find(id: ShelfId, keys: string[]): (number | null)[] {
    const sql = this.open(id);
    return keys.map(
      (key) => sql.exec<{ seq: number }>("SELECT seq FROM receipts WHERE event_key=?", key).toArray()[0]?.seq ?? null,
    );
  }

  /** Which of these names this helper's pages may already hold, from this shelf alone. Null: a page here has no list. */
  mayHold(id: ShelfId, threadId: string, keys: string[]): string[] | null {
    const sql = this.open(id);
    const wanted = new Map(keys.map((key) => [fingerprint(key), key]));
    if (wanted.size !== new Set(keys).size) return null;
    const held = new Set<string>();
    for (const { names } of sql.exec<{ names: ArrayBuffer | null }>(
      "SELECT n.names FROM packs p LEFT JOIN pack_names n ON n.lo=p.lo WHERE p.thread_id=?",
      threadId,
    )) {
      if (!names) return null;
      for (const name of new Float64Array(names)) {
        const key = wanted.get(name);
        if (key !== undefined) held.add(key);
      }
    }
    return [...held];
  }

  seal(id: ShelfId, rows: EventRow[]): Promise<string> {
    return this.serial(async () => {
      const sql = this.openToWrite(id);
      const bucket = this.env.CONVERSATION_ARCHIVE;
      if (!bucket) throw Error("Event archive unavailable");
      const first = rows[0]!,
        hi = rows.at(-1)!.seq;
      const text = JSON.stringify(rows),
        digest = await sha256Hex(text);
      const key = `${id.prefix}${first.seq}-${hi}-${digest}.json.gz`;
      // Durably register the name before writing, including objects that
      // were uploaded but never made visible. Deletion covers both states.
      sql.exec(
        "INSERT OR IGNORE INTO packs VALUES (?,?,?,?,?,?,0)",
        first.seq,
        hi,
        first.thread_id,
        first.conversation_id,
        key,
        digest,
      );
      const pack = sql.exec<Pack>("SELECT * FROM packs WHERE lo=?", first.seq).one();
      if (pack.digest !== digest || pack.hi !== hi || pack.key !== key) throw Error("Event seal changed during retry");
      if (first.thread_id !== null)
        sql.exec(
          "INSERT OR IGNORE INTO pack_names VALUES(?,?)",
          first.seq,
          Float64Array.from(rows, (row) => fingerprint(row.event_key)).buffer,
        );
      const zipped = await gzip(text);
      await bucket.put(key, zipped);
      const object = await bucket.get(key);
      if (!object || (await gunzip(object.body)) !== text) throw Error("Event archive readback mismatch");
      this.ctx.storage.transactionSync(() => {
        if (zipped.byteLength <= KEPT_PAGE) sql.exec("INSERT OR IGNORE INTO pack_bodies VALUES(?,?)", first.seq, zipped);
        sql.exec("UPDATE packs SET verified=1 WHERE lo=?", first.seq);
      });
      return sql.exec<{ digest: string }>("SELECT digest FROM packs WHERE lo=? AND verified=1", first.seq).one().digest;
    });
  }

  /** How much the kept pages take up here. Sizes only. */
  keptSize(id: ShelfId): { pages: number; bytes: number; database: number } {
    const kept = this.open(id).exec<{ pages: number; bytes: number }>("SELECT count(*) pages, COALESCE(SUM(length(body)),0) bytes FROM pack_bodies").one();
    return { ...kept, database: this.ctx.storage.sql.databaseSize };
  }
  private async kept(pack: Pack): Promise<string | null> {
    const row = this.ctx.storage.sql.exec<{ body: ArrayBuffer }>("SELECT body FROM pack_bodies WHERE lo=?", pack.lo).toArray()[0];
    if (!row) return null;
    const text = await gunzip(new Blob([row.body]).stream()).catch(() => null);
    return text !== null && (await sha256Hex(text)) === pack.digest ? text : null;
  }
  private async fetched(pack: Pack): Promise<string> {
    const object = await this.env.CONVERSATION_ARCHIVE?.get(pack.key);
    if (!object) throw Error("Stored event page unavailable");
    const text = await gunzip(object.body);
    if ((await sha256Hex(text)) !== pack.digest) throw Error("Stored event page damaged");
    return text;
  }

  async read(
    id: ShelfId,
    threadId: string,
    after: number,
    through: number,
    limit: number,
  ): Promise<{ rows: EventRow[]; more: boolean }> {
    const sql = this.open(id);
    const packs = sql
      .exec<Pack>(
        `SELECT * FROM packs WHERE thread_id=? AND hi>? AND hi<=? AND verified=1 ORDER BY hi LIMIT ?`,
        threadId,
        after,
        through,
        limit,
      )
      .toArray();
    const rows: EventRow[] = [];
    let bytes = 0;
    for (const pack of packs) {
      const text = (await this.kept(pack)) ?? (await this.fetched(pack));
      for (const row of JSON.parse(text) as EventRow[]) {
        if (row.thread_id !== threadId || row.seq < pack.lo || row.seq > pack.hi)
          throw Error("Event page identity mismatch");
        if (row.seq <= after) continue;
        bytes += new TextEncoder().encode(JSON.stringify(row)).length;
        if (rows.length && bytes > 512 * 1024) return { rows, more: true };
        rows.push(row);
        if (rows.length === limit) return { rows, more: true };
      }
    }
    return { rows, more: false };
  }

  /** Generation ordering also fences late writes from a reset OwnerGate.
   * Rows disappear only after every corresponding body has been deleted. */
  erase(id: ShelfId, specs: EventErase[]): Promise<{ complete: boolean; removed: Array<[string, number]> }> {
    return this.serial(async () => {
      const sql = this.openToWrite(id);
      this.ctx.storage.kv.put("fence", id.fence);
      let budget = 1024;
      const removed: Array<[string, number]> = [];
      for (const spec of specs) {
        const column = spec.type === "conversation" ? "conversation_id" : "thread_id";
        const packs = sql
          .exec<Pack>(`SELECT * FROM packs WHERE ${column}=? AND hi<=? LIMIT 128`, spec.id, spec.through)
          .toArray();
        if (packs.length) {
          if (!this.env.CONVERSATION_ARCHIVE) throw Error("Event archive unavailable during deletion");
          await this.env.CONVERSATION_ARCHIVE.delete(packs.map((p) => p.key));
          sql.exec("DELETE FROM packs WHERE lo IN (SELECT value FROM json_each(?))", JSON.stringify(packs.map((p) => p.lo)));
          for (const pack of packs) if (pack.thread_id) removed.push([pack.thread_id, pack.hi]);
          if (packs.length === 128) return { complete: false, removed };
        }
        budget -= sql.exec(
          `DELETE FROM receipts WHERE seq IN (SELECT seq FROM receipts WHERE ${column}=? AND seq<=? LIMIT ?)`,
          spec.id,
          spec.through,
          budget,
        ).rowsWritten;
        if (budget <= 0) return { complete: false, removed };
      }
      return { complete: true, removed };
    });
  }
  retire(made = false): Promise<void> {
    return this.serial(async () => {
      if (made && isBlank(this.ctx.storage)) throw Error("Event shelf is not here");
      const erased = this.ctx.storage.deleteAll();
      // Not after a wait: a shelf cut off in between would look brand new.
      this.ctx.storage.kv.put("retired", true);
      await erased;
    });
  }
}
