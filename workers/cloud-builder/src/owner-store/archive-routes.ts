import { type CloudChatHandoff, cloudChatHandoffKey, cloudChatTurnKey, cloudChatHandoffModelKey } from "../cloud-chat-admission.js";
import { releasingStub } from "../rpc-release.js";
import type { ArchivedDispatch } from "../archive-catalog.js";
import type { DispatchRow } from "../owner-gate/types.js";
import { readOwnerState } from "./domains/account.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain, OwnerViewContext } from "./registry.js";
import { mediaMutation, moveMedia, serialMedia } from "./media-archive.js";

export type ArchiveIdentity = { ownerId: string; incarnation: string };
export type ArchiveWrite = ArchiveIdentity & { ticket: number };
type Route = { incarnation: string; ready: number; ticket: number };
type Reader = Pick<OwnerViewContext, "ownerId" | "db" | "env">;
export const ARCHIVE_ACTIVE = true;
const JOB = "archive.copy";
const RETRY = 60_000;
const HOT = 6 * 3_600_000;
const ROWS = 128;
const PAGE_BYTES = 512 * 1024;
const ENDED = "'completed','failed','canceled','blocked'";
const reader = {
  id: "archive.1-reader",
  statements: [
    `CREATE TABLE archive_route (id INTEGER PRIMARY KEY CHECK(id = 1), incarnation TEXT NOT NULL,
       ready INTEGER NOT NULL DEFAULT 0, ticket INTEGER NOT NULL DEFAULT 0)`,
  ],
};

export const route = (db: OwnerDbReader) => db.one<Route>("SELECT * FROM archive_route WHERE id = 1");
export const catalog = (ctx: Reader, id: ArchiveIdentity) =>
  releasingStub(ctx.env.ARCHIVE_CATALOGS.getByName(`${ctx.ownerId}:${id.incarnation}`));
const identity = (ctx: Reader, r: Route): ArchiveIdentity => ({ ownerId: ctx.ownerId, incarnation: r.incarnation });

export async function readArchivedDispatch(ctx: OwnerContext, key: string, byId: boolean): Promise<ArchivedDispatch> {
  const r = route(ctx.db);
  if (!r?.ready) return null;
  const id = identity(ctx, r);
  const result = await catalog(ctx, id).dispatch(id, key, byId);
  if (route(ctx.db)?.incarnation !== id.incarnation || readOwnerState(ctx.db).purge) throw new Error("Archive retired");
  return result;
}

// Same handoff as the Drive catalog, per immutable page: durably record
// the incarnation before open, activate reads before import, advance the
// command ticket before RPC, and only retire a source after an ack.
export async function writer(ctx: OwnerContext): Promise<ArchiveWrite> {
  let r = route(ctx.db);
  if (!r) {
    ctx.db.run("INSERT INTO archive_route (id,incarnation) VALUES (1,?)", crypto.randomUUID());
    r = route(ctx.db)!;
  }
  const id = identity(ctx, r);
  if (!r.ready) {
    await catalog(ctx, id).open(id);
    ctx.db.run("UPDATE archive_route SET ready = 1 WHERE incarnation = ?", id.incarnation);
  }
  const write = ctx.db.one<{ ticket: number }>(
    "UPDATE archive_route SET ticket = ticket + 1 WHERE incarnation = ? RETURNING ticket", id.incarnation,
  );
  if (!write) throw new Error("Archive retired");
  return { ...id, ...write };
}

export async function purgeDispatchArchive(ctx: OwnerContext, conversationId: string): Promise<boolean> {
  if (ctx.db.memory?.get(COPYING)) return true;
  if (!route(ctx.db) || readOwnerState(ctx.db).purge) return false;
  const id = await writer(ctx);
  return await catalog(ctx, id).eraseConversation(id, conversationId);
}

export function armArchive(ctx: OwnerContext): void {
  if (!ARCHIVE_ACTIVE || ctx.db.one("SELECT 1 FROM owner_jobs WHERE id = ?", JOB)) return;
  ctx.jobs.schedule(JOB, ctx.now + HOT, null, { id: JOB });
}

const advance = (ctx: OwnerContext, key: string, after: number) => {
  if (after) ctx.storage.kv.put(key, after);
  else ctx.storage.kv.delete(key);
};

// A turn can finish before its start RPC answers or before recovery binds
// the turn ID. Keep every potentially matching receipt; age alone says
// nothing. A dispatch must already exist before a cloud start can run.
async function sweepReceipts(ctx: OwnerContext): Promise<boolean> {
  const key = "archive.terminalCursor";
  const after = ctx.storage.kv.get<number>(key) ?? 0;
  const page = ctx.db.all<{ rid: number; dispatch_id: string | null; state: string | null; created_at: number }>(
    `SELECT t.rowid AS rid, t.created_at, d.dispatch_id, d.state FROM cloud_dispatch_terminals t
       LEFT JOIN dispatches d ON d.cloud_turn_id = t.turn_id AND d.owner_generation = t.owner_generation AND d.placement = 'cloud'
       WHERE t.rowid > ? ORDER BY t.rowid LIMIT ?`, after, ROWS,
  );
  const first = ctx.db.one<{ at: number | null }>(
    `SELECT MIN(created_at) AS at FROM dispatches WHERE cloud_turn_id IS NULL
       AND state IN ('cloud_committed','cancel_pending','reconciliation_required')`,
  )?.at ?? Infinity;
  const remove = page.filter((t) => !t.dispatch_id && t.created_at < first).map((t) => t.rid);
  if (remove.length) ctx.storage.sql.exec("DELETE FROM cloud_dispatch_terminals WHERE rowid IN (SELECT value FROM json_each(?))", JSON.stringify(remove));
  for (const row of page) {
    if (row.dispatch_id && row.state && !["completed", "blocked", "failed", "canceled"].includes(row.state)) {
      await ctx.host.finishDispatch?.(row.dispatch_id);
    }
  }
  advance(ctx, key, page.length === ROWS ? page.at(-1)!.rid : 0);
  return page.length === ROWS;
}

async function copyDispatches(ctx: OwnerContext): Promise<boolean> {
  const key = "archive.dispatchCursor";
  const after = ctx.storage.kv.get<number>(key) ?? 0;
  const sql = ctx.storage.sql;
  const batch: DispatchRow[] = [];
  let bytes = 0;
  const conversations = new Set<string>();
  let last = 0;
  let more = false;
  const page = ctx.db.all<{ rid: number; dispatch_id: string; ready: number; gate_held: number }>(
    `SELECT rowid AS rid, dispatch_id, state IN (${ENDED}) AND updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM owner_jobs WHERE id = 'archive.report:' || dispatch_id)
         AND (updated_at < ? OR NOT EXISTS (SELECT 1 FROM dispatch_offers o
              WHERE o.dispatch_id = dispatches.dispatch_id AND o.status = 'returned')) AS ready, gate_held
       FROM dispatches WHERE rowid > ? ORDER BY rowid LIMIT ?`, ctx.now - HOT, ctx.now - 86_400_000, after, ROWS,
  );
  for (const entry of page) {
    if (entry.ready && entry.gate_held) await ctx.host.finishDispatch?.(entry.dispatch_id);
    if (entry.ready && !entry.gate_held) {
      const row = ctx.db.one<DispatchRow>("SELECT * FROM dispatches WHERE dispatch_id = ?", entry.dispatch_id);
      if (row) {
        if (row.cloud_turn_id && row.placement === "cloud") {
          const receipt = ctx.db.one<{ result_json: string | null }>(
            "SELECT result_json FROM cloud_dispatch_terminals WHERE turn_id = ? AND owner_generation = ?",
            row.cloud_turn_id, row.owner_generation,
          );
          if (receipt?.result_json) row.result_json = receipt.result_json;
        }
        const size = new TextEncoder().encode(JSON.stringify(row)).byteLength;
        const bucket = `${Math.floor(row.updated_at / 86_400_000)}:${row.conversation_id}`;
        if (batch.length && (bytes + size > PAGE_BYTES || (conversations.size >= 8 && !conversations.has(bucket)))) {
          more = true;
          break;
        }
        batch.push(row);
        conversations.add(bucket);
        bytes += size;
      }
    }
    last = entry.rid;
  }
  more ||= page.length === ROWS;
  if (batch.length) {
    if (readOwnerState(ctx.db).purge) return false;
    const write = await writer(ctx);
    await catalog(ctx, write).putDispatches(write, batch);
    if (route(ctx.db)?.ticket !== write.ticket || readOwnerState(ctx.db).purge) return true;
    ctx.storage.transactionSync(() => {
      for (const row of batch) {
        if (!sql.exec(`DELETE FROM dispatches WHERE dispatch_id = ? AND revision = ? AND gate_held = 0
            AND state = ? AND routing_fingerprint = ? RETURNING 1`,
          row.dispatch_id, row.revision, row.state, row.routing_fingerprint).toArray().length) continue;
        sql.exec("DELETE FROM dispatch_offers WHERE dispatch_id = ?", row.dispatch_id);
        // No live admission, release or delayed handoff can consult these
        // after the dispatch ends, releases its gate and has a durable guard.
        const kv = ctx.storage.kv;
        const handoff = kv.get<CloudChatHandoff>(cloudChatHandoffKey(row.dispatch_id));
        const turn = handoff?.phase === "registered" ? handoff.authority.turnId : handoff?.turnId;
        if (turn) kv.delete(cloudChatTurnKey(turn));
        kv.delete(cloudChatHandoffKey(row.dispatch_id));
        kv.delete(cloudChatHandoffModelKey(row.dispatch_id));
        if (row.cloud_turn_id) sql.exec(`DELETE FROM cloud_dispatch_terminals WHERE turn_id = ? AND owner_generation = ?
          AND NOT EXISTS (SELECT 1 FROM dispatches WHERE cloud_turn_id = ? AND owner_generation = ?)`,
          row.cloud_turn_id, row.owner_generation, row.cloud_turn_id, row.owner_generation);
      }
    });
  }
  advance(ctx, key, more ? last : 0);
  return more;
}

const COPYING = "archive.copying";
export async function archivePage(ctx: OwnerContext): Promise<void> {
  if (ctx.db.memory?.get(COPYING)) return;
  const slot = "owner.archiveWorking";
  if (ctx.db.memory?.has(slot)) {
    ctx.jobs.schedule(JOB, Date.now() + 5_000, null, { id: JOB });
    return;
  }
  ctx.db.memory?.set(slot, true);
  ctx.db.memory?.set(COPYING, true);
  try {
    await movePage(ctx);
  } finally {
    ctx.db.memory?.delete(COPYING);
    ctx.db.memory?.delete(slot);
  }
}

async function movePage(ctx: OwnerContext): Promise<void> {
  if (!ARCHIVE_ACTIVE || readOwnerState(ctx.db).purge) return;
  const receipts = await sweepReceipts(ctx);
  const dispatches = await copyDispatches(ctx);
  if (readOwnerState(ctx.db).purge) return;
  const media = await serialMedia(ctx, () => moveMedia(ctx, ctx.now - HOT));
  if (readOwnerState(ctx.db).purge) return;
  if (!receipts && !dispatches && !media && !ctx.db.one("SELECT 1 FROM media_jobs LIMIT 1") && !ctx.db.one("SELECT 1 FROM dispatches LIMIT 1") &&
      !ctx.db.one("SELECT 1 FROM cloud_dispatch_terminals LIMIT 1")) {
    ctx.jobs.cancel(JOB);
    return;
  }
  ctx.jobs.schedule(JOB, Date.now() + (dispatches || receipts || media ? 2_000 : 30 * 60_000), null, { id: JOB });
}

export const archiveDomain = {
  name: "archive",
  migrations: [reader, {
    id: "archive.3-enable", writerFloor: 9,
    statements: [
      "INSERT OR IGNORE INTO owner_jobs(id,kind,run_at,payload,attempts) VALUES ('archive.copy','archive.copy',0,'null',0)",
    ],
  }],
  jobs: {
    "archive.report": { maxAttempts: Infinity, run: async (ctx, raw) => {
      if (readOwnerState(ctx.db).purge) return;
      const { dispatchId, from } = raw as { dispatchId: string; from?: DispatchRow["state"] };
      await ctx.host.finishDispatch?.(dispatchId, from);
    } },
    [JOB]: { maxAttempts: Infinity, run: (ctx) => {
      if (readOwnerState(ctx.db).purge) return;
      if (!ARCHIVE_ACTIVE) {
        // Reader rollback must not consume the activation seed.
        ctx.jobs.schedule(JOB, ctx.now + 30 * 60_000, null, { id: JOB });
        return;
      }
      // A crash or R2 failure leaves this retry armed. Do not hold up the
      // serialized queue of admission, billing and message delivery jobs.
      ctx.jobs.schedule(JOB, ctx.now + RETRY, null, { id: JOB });
      ctx.host.runArchive?.(() => archivePage(ctx));
    } },
  },
  purge: async (ctx, mode) => {
    ctx.jobs.cancel(JOB);
    if (ctx.db.memory?.get(COPYING) || mediaMutation(ctx)) return { pending: true };
    if (!route(ctx.db)) return { pending: false };
    const write = await writer(ctx);
    const pending = await catalog(ctx, write).purge(write, mode === "delete");
    if (!pending) ctx.db.run("DELETE FROM archive_media");
    if (!pending && mode === "delete") ctx.db.run("DELETE FROM archive_route");
    // The catalog returns true only after deleting a bounded slice. The
    // copying/mutation fence above is a wait, not a reason to spin.
    return { pending, progressed: pending };
  },
} satisfies OwnerDomain;