import type { ShelfId } from "./event-shelf.js";
import { sha256Hex } from "./hash.js";
import { gzip, gunzip } from "./owner-store/domains/agent-logs.js";

export type DormantRef = { seq: number; thread: string; conversation: string; rank: number };
export type DormantScope = { kind: "discard" | "thread" | "conversation" | "owner"; target: string; through: number };
export type DormantCard = { text: string; bytes: number; parent: string | null };
export type DormantRank = DormantRef & { parent: string | null; bytes: number };
export type DormantPosition = Pick<DormantRef, "rank" | "thread" | "seq">;
export type DirectoryBatch = {
  ref: DormantRef;
  card?: DormantCard;
  keys: string[];
  body?: string;
  incarnation?: string;
  session?: boolean;
};
const RETIRE_PAGE = 16;
export type RetiringDoc = { seq: number; thread: string; incarnation: string | null; session: number };

// A namespace partition serves either event receipts or sleeper metadata,
// never both. Lookups compare the entire key. The gate publishes a high-water
// sequence only after every alias and the verified body are durable.
export class DormantIndex {
  constructor(
    private storage: DurableObjectStorage,
    private bucket: R2Bucket | undefined,
  ) {}
  private open(id: ShelfId) {
    const { sql, kv } = this.storage;
    const root = kv.get<string>("dormant");
    if (
      kv.get("retired") ||
      kv.get("prefix") ||
      (root && root !== id.prefix) ||
      id.fence < (kv.get<number>("fence") ?? 0)
    )
      throw Error("Retired terminal index");
    if (!root)
      this.storage.transactionSync(() => {
        sql.exec(
          "CREATE TABLE docs(seq INTEGER PRIMARY KEY,thread TEXT NOT NULL,conversation TEXT NOT NULL,key TEXT NOT NULL,digest TEXT NOT NULL,incarnation TEXT,session INTEGER NOT NULL)",
        );
        sql.exec("CREATE INDEX docs_thread ON docs(thread,seq)");
        sql.exec("CREATE INDEX docs_conversation ON docs(conversation,seq)");
        sql.exec(
          "CREATE TABLE refs(alias TEXT NOT NULL,seq INTEGER NOT NULL,thread TEXT NOT NULL,conversation TEXT NOT NULL,rank INTEGER NOT NULL,parent TEXT,bytes INTEGER,card TEXT,PRIMARY KEY(alias,seq)) WITHOUT ROWID",
        );
        sql.exec("CREATE INDEX refs_recent ON refs(alias,rank DESC,thread DESC,seq DESC)");
        sql.exec("CREATE INDEX refs_thread ON refs(thread,seq)");
        sql.exec("CREATE INDEX refs_conversation ON refs(conversation,seq)");
        sql.exec("CREATE INDEX refs_seq ON refs(seq)");
        kv.put("dormant", id.prefix);
      });
    return sql;
  }
  async stage(id: ShelfId, { ref, keys, body, incarnation, session, card }: DirectoryBatch) {
    const sql = this.open(id);
    let digest: string | undefined;
    if (body !== undefined) {
      if (!this.bucket) throw Error("Dormant storage unavailable");
      digest = await sha256Hex(body);
      const key = `${id.prefix}${ref.seq}-${digest}.json.gz`;
      sql.exec(
        "INSERT OR IGNORE INTO docs VALUES(?,?,?,?,?,?,?)",
        ref.seq,
        ref.thread,
        ref.conversation,
        key,
        digest,
        incarnation ?? null,
        session ? 1 : 0,
      );
      if (sql.exec<{ digest: string }>("SELECT digest FROM docs WHERE seq=?", ref.seq).one().digest !== digest)
        throw Error("Dormant generation conflict");
      await this.bucket.put(key, await gzip(body));
      const check = await this.load(id, ref);
      if (check !== body) throw Error("Dormant body verification failed");
    }
    this.storage.transactionSync(() => {
      for (const key of keys) {
        const copy = /^[cot]:/.test(key) ? card : undefined;
        sql.exec(
          "INSERT OR IGNORE INTO refs VALUES(?,?,?,?,?,?,?,?)",
          key,
          ref.seq,
          ref.thread,
          ref.conversation,
          ref.rank,
          copy?.parent ?? null,
          copy?.bytes ?? null,
          copy?.text ?? null,
        );
        if (
          !sql
            .exec(
              "SELECT 1 FROM refs WHERE alias=? AND seq=? AND thread=? AND conversation=? AND rank=? AND parent IS ? AND bytes IS ? AND card IS ?",
              key,
              ref.seq,
              ref.thread,
              ref.conversation,
              ref.rank,
              copy?.parent ?? null,
              copy?.bytes ?? null,
              copy?.text ?? null,
            )
            .toArray().length
        )
          throw Error("Dormant alias verification failed");
      }
    });
    return { digest, count: keys.length };
  }
  lookup(id: ShelfId, key: string, through: number, limit: number, before?: DormantPosition) {
    return this.open(id)
      .exec<DormantRef>(
        `SELECT seq,thread,conversation,rank FROM refs WHERE alias=? AND seq<=?
       ${before ? "AND (rank,thread,seq)<(?,?,?)" : ""}
       ORDER BY rank DESC,thread DESC,seq DESC LIMIT ?`,
        key,
        through,
        ...(before ? [before.rank, before.thread, before.seq] : []),
        Math.min(limit, 64),
      )
      .toArray();
  }
  // A page is rank keys only. A discarded generation consumes no visible
  // position; seq breaks ties while walking arbitrarily long discard runs.
  ranks(id: ShelfId, key: string, through: number, before: DormantPosition | null) {
    return this.open(id)
      .exec<DormantRank>(
        `SELECT seq,thread,conversation,rank,parent,bytes FROM refs
         WHERE alias=? AND seq<=? AND card IS NOT NULL
         ${before ? "AND (rank,thread,seq)<(?,?,?)" : ""}
         ORDER BY rank DESC,thread DESC,seq DESC LIMIT 64`,
        key,
        through,
        ...(before ? [before.rank, before.thread, before.seq] : []),
      )
      .toArray();
  }
  cards(id: ShelfId, key: string, sequences: number[]) {
    if (sequences.length > 16) throw Error("Oversized dormant directory page");
    return this.open(id)
      .exec<{
        seq: number;
        card: string;
      }>("SELECT seq,card FROM refs WHERE alias=? AND seq IN (SELECT value FROM json_each(?)) AND card IS NOT NULL", key, JSON.stringify(sequences))
      .toArray();
  }
  // Only an exact, selected report which did not fit the inline card.
  // Neither the other tables nor the full pack cross the RPC boundary.
  async outcome(id: ShelfId, ref: DormantRef) {
    const pack = JSON.parse(await this.load(id, ref)) as {
      ref: DormantRef;
      rows: { agent_threads?: { thread_id: string; result_json: string | null; error_message: string | null }[] };
    };
    const row = pack.rows.agent_threads?.[0];
    if (pack.ref.seq !== ref.seq || row?.thread_id !== ref.thread) throw Error("Invalid dormant report");
    return { result_json: row.result_json, error_message: row.error_message };
  }
  async load(id: ShelfId, ref: DormantRef) {
    const item = this.open(id)
      .exec<{
        key: string;
        digest: string;
      }>(
        "SELECT key,digest FROM docs WHERE seq=? AND thread=? AND conversation=?",
        ref.seq,
        ref.thread,
        ref.conversation,
      )
      .one();
    const blob = await this.bucket?.get(item.key);
    if (!blob) throw Error("Dormant body unavailable");
    const text = await gunzip(blob.body);
    if ((await sha256Hex(text)) !== item.digest) throw Error("Dormant body damaged");
    return text;
  }
  private selector(scope: DormantScope): [string, ...(string | number)[]] {
    switch (scope.kind) {
      case "discard":
        return ["seq=?", scope.through];
      case "owner":
        return ["seq<=?", scope.through];
      default:
        return [`${scope.kind}=? AND seq<=?`, scope.target, scope.through];
    }
  }
  // Disclose the history retirements first. OwnerGate enqueues each one
  // durably before acknowledging and deleting the last copy of its address.
  retiring(id: ShelfId, scope: DormantScope) {
    const sql = this.open(id);
    this.storage.kv.put("fence", id.fence);
    const [where, ...args] = this.selector(scope);
    return sql
      .exec<RetiringDoc>(`SELECT seq,thread,incarnation,session FROM docs WHERE ${where} ORDER BY seq LIMIT ${RETIRE_PAGE}`, ...args)
      .toArray();
  }
  async erase(id: ShelfId, scope: DormantScope, ack: number[]) {
    const sql = this.open(id),
      [where, ...args] = this.selector(scope);
    this.storage.kv.put("fence", id.fence);
    const docs = sql
      .exec<{ seq: number; key: string }>(`SELECT seq,key FROM docs WHERE ${where} ORDER BY seq LIMIT ${RETIRE_PAGE}`, ...args)
      .toArray();
    if (docs.some((doc) => !ack.includes(doc.seq))) return { done: false, progressed: false };
    if (docs.length) {
      if (!this.bucket) throw Error("Dormant storage unavailable during deletion");
      await this.bucket.delete(docs.map((d) => d.key));
      sql.exec("DELETE FROM docs WHERE seq IN (SELECT value FROM json_each(?))", JSON.stringify(ack));
    }
    // Keep primary t: aliases for every session on later pages. Caller ids
    // must not be reused before the corresponding session acknowledges erase.
    if (docs.length === RETIRE_PAGE) return { done: false, progressed: true };
    const removed = sql.exec(`DELETE FROM refs WHERE (alias,seq) IN (SELECT alias,seq FROM refs WHERE ${where} LIMIT 512)`, ...args).rowsWritten;
    return {
      done: !sql.exec(`SELECT 1 FROM refs WHERE ${where} LIMIT 1`, ...args).toArray().length,
      progressed: removed > 0 || docs.length > 0,
    };
  }
}
