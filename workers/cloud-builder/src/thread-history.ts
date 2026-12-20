import { DurableObject } from "cloudflare:workers";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { AGENT_LOG_MOVED_REASON } from "@stella/contracts/backend/agent-logs";
import { agentLogsDomain, gzip, gunzip, inlineMs, setAgentLogHolder } from "./owner-store/domains/agent-logs.js";
import { claudeSessionsDomain, packSessionTail } from "./owner-store/domains/claude-sessions.js";
import { RpcError, toBackendError, unknownOperation } from "./owner-store/errors.js";
import { abandon, arrive, depart, isArriving, isBlank, isLeaving, stay, type Departing } from "./store-move.js";
import { releasingStub } from "./rpc-release.js";
import { createOwnerRegistry, type OwnerContext, type OwnerDb, type OwnerHost } from "./owner-store/registry.js";
import { RATE_LIMIT_MIGRATION } from "./owner-store/rate-limit.js";
import {
  fingerprint,
  threadSummary,
  type ThreadSummary,
  historyPrefix,
  historyTables,
  matchKey,
  type HistoryAuthority,
  type HistoryEntry,
  type HistoryIdentity,
  type HistoryRow,
} from "./owner-store/history-format.js";

// Exactly these two domains, never the owner's other RPCs, run here. They have
// no callbacks into OwnerGate. The gate can move or retire us while R2 is slow.
const registry = createOwnerRegistry([agentLogsDomain, claudeSessionsDomain]);
// One thread per object: use the sequence itself as the rowid. A second
// (thread, seq) tree would be redundant, as would repeating the thread in the
// replay index. Preserve every v1 column so the same parsers and SQL run on
// both sides during the cutover. Future schema changes append a version here.
const HISTORY_DDL = [
  ...RATE_LIMIT_MIGRATION.statements,
  `CREATE TABLE agent_log_records (
    thread_id TEXT NOT NULL, seq INTEGER PRIMARY KEY, record_key TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL, role TEXT NOT NULL, payload_json TEXT NOT NULL,
    holder TEXT NOT NULL, created_at INTEGER NOT NULL, segment TEXT, revision INTEGER)`,
  `CREATE INDEX history_checkpoint ON agent_log_records(seq) WHERE role = 'checkpoint'`,
  `CREATE INDEX history_tail ON agent_log_records(seq) WHERE segment IS NULL AND revision IS NULL`,
  `CREATE INDEX history_previews ON agent_log_records(seq) WHERE revision IS NOT NULL`,
  `CREATE TABLE agent_log_holders (
    thread_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, holder TEXT NOT NULL,
    cwd TEXT, updated_at INTEGER NOT NULL, archive_after INTEGER, cwd_holder TEXT)`,
  ...claudeSessionsDomain.migrations.flatMap((m) => m.statements),
  "CREATE TABLE session_tail (key TEXT PRIMARY KEY, bytes BLOB NOT NULL, group_id TEXT NOT NULL)",
  "CREATE TABLE session_retired (key TEXT PRIMARY KEY)",
  `CREATE INDEX session_by_object ON claude_session_chunks(object_key) WHERE object_key GLOB 'tail:*'`,
];
const TAIL_MS = 120_000;
const TAIL_BYTES = 1024 * 1024;
const TAIL_ROWS = 256;
/** A helper's recent log text stays in its own database, as long as it did in the account's, so opening it needs no
 * fetch from R2. Past this size the helper packs its text within TAIL_MS instead. */
const RECENT_MAX_BYTES = 64 * 1024 * 1024;
const recentMs = (ctx: OwnerContext): number =>
  ctx.storage.sql.databaseSize >= RECENT_MAX_BYTES ? 0 : inlineMs(ctx);
/** When to wake for text written from `first` to `last`: once for up to a day of it, not once per record coming of age. */
const packAt = (ctx: OwnerContext, first: number, last: number): number => {
  const window = recentMs(ctx);
  const soonest = Date.now() + TAIL_MS;
  return window ? Math.max(soonest, Math.max(first, Math.min(last, first + window / 3)) + window) : soonest;
};

const unavailable = () => new RpcError("UNAVAILABLE", "History storage is unavailable. Please retry.");

// A successful PUT alone does not authorize a deletion. Read and decompress
// the immutable object, compare the exact payload strings, then publish its key.
const logPack = async (ctx: OwnerContext, threadId: string, rows: HistoryRow[]): Promise<string> => {
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) throw unavailable();
  const handle = crypto.randomUUID();
  const key = `${ctx.historyPrefix}log/${handle}.json.gz`;
  const text = JSON.stringify({ threadId, records: rows.map((row) => [row.seq, row.payload_json]) });
  await bucket.put(key, await gzip(text));
  const copy = await bucket.get(key);
  if (!copy || (await gunzip(copy.body)) !== text) throw new Error("Log bundle readback failed");
  return `@${handle}`;
};

/** The oldest log text due for packing. */
const tailRows = (ctx: OwnerContext): HistoryRow[] => {
  const due = Date.now() - recentMs(ctx);
  const rows: HistoryRow[] = [];
  let bytes = 0;
  for (const row of ctx.storage.sql.exec(
    `SELECT * FROM agent_log_records WHERE segment IS NULL AND revision IS NULL ORDER BY seq LIMIT ?`,
    TAIL_ROWS,
  )) {
    if ((row.created_at as number) > due) break;
    rows.push(row);
    bytes += (row.payload_json as string).length;
    if (bytes >= TAIL_BYTES) break;
  }
  return rows;
};

export class ThreadHistory extends DurableObject<Cloudflare.Env> {
  private readonly memory = new Map<string, unknown>([["history.shard", true]]);
  private readonly db: OwnerDb = {
    all: <T extends HistoryRow>(query: string, ...params: SqlStorageValue[]) =>
      this.ctx.storage.sql.exec<T>(query, ...params).toArray(),
    one: <T extends HistoryRow>(query: string, ...params: SqlStorageValue[]) =>
      this.ctx.storage.sql.exec<T>(query, ...params).toArray()[0] ?? null,
    run: (query, ...params) => {
      this.ctx.storage.sql.exec(query, ...params);
    },
    transaction: (fn) => this.ctx.storage.transactionSync(fn),
    memory: this.memory,
  };

  // Serialize only this helper. In particular a slow archive or a failed import
  // never takes the owner's input gate. Do not reset the DO on a protocol error.
  private tail = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async context(id: HistoryIdentity): Promise<OwnerContext> {
    const storage = this.ctx.storage;
    if (storage.kv.get("retired") || isArriving(storage)) throw unavailable();
    const current = storage.kv.get<HistoryIdentity>("identity");
    if (current && storage.kv.get("schema") !== 1) throw unavailable();
    if (!current) {
      // Reached through a wrong binding. Answering would show a full history as empty.
      if (id.made) throw unavailable();
      storage.transactionSync(() => {
        for (const statement of HISTORY_DDL) this.db.run(statement);
        storage.kv.put("schema", 1);
        storage.kv.put("identity", { ownerId: id.ownerId, threadId: id.threadId, incarnation: id.incarnation });
      });
    } else if (current.ownerId !== id.ownerId || current.threadId !== id.threadId || current.incarnation !== id.incarnation) {
      throw unavailable();
    }
    const forbidden = (): never => {
      throw new Error("A history operation attempted an owner-only operation");
    };
    return {
      ownerId: id.ownerId,
      caller: null,
      db: this.db,
      env: this.env,
      storage,
      now: Date.now(),
      historyPrefix: await historyPrefix(id),
      get host(): OwnerHost {
        return forbidden();
      },
      jobs: { schedule: forbidden, cancel: forbidden, soon: forbidden },
    };
  }

  /** Only before the route flips. Higher tickets fence an RPC retried after eviction. */
  importPage(id: HistoryIdentity, ticket: number, page: HistoryEntry[]): Promise<string> {
    return this.serial(async () => {
      const ctx = await this.context(id);
      const kv = ctx.storage.kv;
      if (isLeaving(ctx.storage) || kv.get("live") || ticket <= (kv.get<number>("ticket") ?? 0)) throw unavailable();
      const due = Date.now() - recentMs(ctx);
      const inline = page.flatMap((e) =>
        e.table === "agent_log_records" && e.row && e.row.segment === null && e.row.revision === null ? [e.row] : [],
      );
      const sealed = new Set(inline.filter((row) => (row.created_at as number) <= due));
      const recent = inline.flatMap((row) => (sealed.has(row) ? [] : [row.created_at as number]));
      if (recent.length) {
        const at = packAt(ctx, recent[0]!, recent.at(-1)!);
        if (((await ctx.storage.getAlarm()) ?? Infinity) > at) await ctx.storage.setAlarm(at);
      }
      const pack = sealed.size ? await logPack(ctx, id.threadId, [...sealed]) : null;
      const verified = ctx.storage.transactionSync(() => {
        kv.put("ticket", ticket);
        for (const { table, key, row } of page) {
          if (!row) {
            this.db.run(`DELETE FROM ${table} WHERE ${matchKey(table)}`, id.threadId, ...key);
            continue;
          }
          if (row.thread_id !== id.threadId) throw unavailable();
          const columns = Object.keys(row);
          if (columns.length > 100) throw unavailable();
          const values = sealed.has(row) ? { ...row, segment: pack, payload_json: "" } : row;
          // sql-binds: one history row at a time, checked at most 100 columns above.
          this.db.run(
            `INSERT OR REPLACE INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
            ...columns.map((c) => values[c]!),
          );
        }
        return page.map(({ table, key, row }) => {
          const stored = this.db.one<HistoryRow>(`SELECT * FROM ${table} WHERE ${matchKey(table)}`, id.threadId, ...key);
          if (pack && stored?.segment === pack && stored.payload_json === "" && row) {
            // logPack already compared every (seq, text) with its R2 readback.
            stored.segment = null;
            stored.payload_json = row.payload_json!;
          }
          return { table, key, row: stored };
        });
      });
      return await fingerprint(verified);
    });
  }

  operate(
    id: HistoryAuthority,
    name: string,
    args: unknown,
  ): Promise<{ response: RpcResponse; summary?: ThreadSummary; revision?: number }> {
    return this.serial(async () => {
      try {
        const ctx = await this.context(id);
        const kv = ctx.storage.kv;
        const epoch = kv.get<number>("epoch") ?? -1;
        // On its way to another Worker it only answers reads, and nothing about it may change.
        if (isLeaving(ctx.storage) && (name !== "agentLogs.read" || id.epoch > epoch)) throw unavailable();
        if (id.epoch < epoch) throw new RpcError("CONFLICT", "This agent moved.", { reason: AGENT_LOG_MOVED_REASON });
        if (!kv.get("live")) kv.put("live", true);
        const moved = id.holder && id.epoch > epoch;
        if (moved) {
          // A -> B -> A may happen between two reads. Each epoch seals previews,
          // even if the current holder's name is unchanged.
          if (id.epoch > 0) this.db.run("UPDATE agent_log_records SET revision = NULL WHERE revision IS NOT NULL");
          setAgentLogHolder(this.db, {
            threadId: id.threadId,
            conversationId: id.conversationId,
            holder: id.holder!,
            cwd: id.cwd,
            now: ctx.now,
          });
          kv.put("epoch", id.epoch);
        }
        const append = name === "agentLogs.append" || name === "agentLogs.cloudAppend";
        const adding = append || name === "claudeSessions.append" || name === "claudeSessions.commitStaged";
        // At the maximum wire rate, a timer alone is not a bound. If R2 is
        // unavailable or behind, keep this helper's tail retryable instead of
        // letting it consume the rest of its index. Never gate reads or purge.
        const pressed = adding && ctx.storage.sql.databaseSize >= 512 * 1024 * 1024;
        if (
          pressed &&
          (this.db.one("SELECT 1 FROM agent_log_records WHERE segment IS NULL AND revision IS NULL LIMIT 1 OFFSET 1023") ||
            this.db.one("SELECT 1 FROM session_tail LIMIT 1 OFFSET 1023"))
        ) {
          await ctx.storage.setAlarm(Date.now());
          throw unavailable();
        }
        const call = registry.calls.get(name);
        const internal = registry.internal.get(name);
        if (!internal && call?.scope !== "owner") throw unknownOperation(name);
        const value = call?.scope === "owner" ? await call.handler(ctx, args as never) : await internal!(ctx, args);
        if (adding || (moved && id.epoch > 0)) {
          const at = pressed
            ? Date.now() + 1_000
            : append && !moved
              ? packAt(ctx, ctx.now, Infinity)
              : Date.now() + TAIL_MS;
          if (((await ctx.storage.getAlarm()) ?? Infinity) > at) await ctx.storage.setAlarm(at);
        }
        const response: RpcResponse = { ok: true, value: value ?? null };
        if (!append) return { response };
        const revision = (kv.get<number>("revision") ?? 0) + 1;
        kv.put("revision", revision);
        return { response, summary: threadSummary(this.db, id.threadId), revision };
      } catch (error) {
        if (!(error instanceof RpcError)) console.error("history operation failed", name, String(error));
        return { response: { ok: false, error: toBackendError(error) } };
      }
    });
  }

  async alarm(): Promise<void> {
    await this.serial(async () => {
      const id = this.ctx.storage.kv.get<HistoryIdentity>("identity");
      if (!id || this.ctx.storage.kv.get("retired") || isLeaving(this.ctx.storage)) return;
      const ctx = await this.context(id);
      // Rearm before the first network await: after a crash the hot tail is
      // authoritative and the alarm can simply start again.
      await ctx.storage.setAlarm(Date.now() + 60_000);
      for (let pass = 0; pass < 8; pass++) {
        const rows = tailRows(ctx);
        if (!rows.length) {
          const retired = this.db.all<{ key: string }>("SELECT key FROM session_retired LIMIT 500");
          if (retired.length) {
            if (!this.env.CONVERSATION_ARCHIVE) throw unavailable();
            await this.env.CONVERSATION_ARCHIVE.delete(retired.map((r) => r.key));
            for (const row of retired) this.db.run("DELETE FROM session_retired WHERE key = ?", row.key);
            continue;
          }
          if (!(await packSessionTail(ctx))) {
            const recent = (order: "ASC" | "DESC") =>
              this.db.one<{ created_at: number }>(
                `SELECT created_at FROM agent_log_records WHERE segment IS NULL AND revision IS NULL ORDER BY seq ${order} LIMIT 1`,
              )?.created_at;
            const first = recent("ASC");
            if (first === undefined) await ctx.storage.deleteAlarm();
            else await ctx.storage.setAlarm(packAt(ctx, first, recent("DESC") ?? first));
            return;
          }
          continue;
        }
        const key = await logPack(ctx, id.threadId, rows);
        // REPLACE on the same INTEGER PRIMARY KEY would leave a near-empty
        // page per record. Free the whole range before writing its short index.
        ctx.storage.transactionSync(() => {
          this.db.run(
            "DELETE FROM agent_log_records WHERE seq BETWEEN ? AND ? AND segment IS NULL AND revision IS NULL",
            rows[0]!.seq!,
            rows.at(-1)!.seq!,
          );
          for (const r of rows) {
            this.db.run(
              `INSERT INTO agent_log_records
              (seq, thread_id, record_key, conversation_id, role, payload_json, holder, created_at, segment)
              VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
              r.seq!,
              r.thread_id!,
              r.record_key!,
              r.conversation_id!,
              r.role!,
              r.holder!,
              r.created_at!,
              key,
            );
          }
        });
      }
      await ctx.storage.setAlarm(Date.now() + 1_000);
    });
  }

  // This object holds exactly one thread. Count table B-trees, not a scan of
  // owner rows, and return only a number for the deletion audit.
  retainedRows(): Promise<number> {
    return this.serial(async () => {
      if (!this.ctx.storage.kv.get("identity") || this.ctx.storage.kv.get("retired")) throw unavailable();
      return historyTables.reduce((n, table) => n + this.db.one<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n, 0);
    });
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
  private readonly elsewhere = () => releasingStub((this.env.HISTORY_STORES as DurableObjectNamespace<ThreadHistory>).getByName(this.ctx.id.name!));

  retire(made = false): Promise<void> {
    return this.serial(async () => {
      if (made && isBlank(this.ctx.storage)) throw unavailable();
      await this.ctx.storage.deleteAlarm();
      const erased = this.ctx.storage.deleteAll();
      // No user data, just a fence against a delayed import or append. A new
      // thread with the same name always gets a different random object id.
      // Not after a wait: a store cut off in between would look brand new.
      this.ctx.storage.kv.put("retired", true);
      await erased;
    });
  }
}
