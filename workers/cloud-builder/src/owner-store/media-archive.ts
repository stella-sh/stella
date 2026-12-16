import type { JobRow } from "./domains/media.js";
import type { OwnerContext, OwnerViewContext } from "./registry.js";
import { readOwnerState } from "./domains/account.js";
import { catalog, route, writer } from "./archive-routes.js";
import { RpcError } from "./errors.js";

export type MediaRecord = JobRow & { ordinal: number };
export type MediaQuery = { clientRequestKey?: string; jobId?: string } | {
  since: number; limit: number; models?: readonly string[]; status?: string;
};
export const mediaArchiveReader = {
  id: "archive.2-media",
  statements: ["CREATE TABLE archive_media (id INTEGER PRIMARY KEY CHECK(id=1), through INTEGER NOT NULL, revision INTEGER NOT NULL)"],
};
export const mediaInFlight = new Set<string>();
const mutex = "archive.mediaMutation";
const moving = "archive.mediaCursor";
const PAGE = 96;
const BYTES = 512 * 1024;
const unavailable = () => new RpcError("UNAVAILABLE", "Media history is unavailable. Try again shortly.", { retryable: true });

// Only deletion and the immutable-page handoff need mutual exclusion. Provider
// polls, settlement, new jobs and hot reads do not wait for a cold pack PUT.
export const serialMedia = async <T>(ctx: OwnerContext, op: () => Promise<T>): Promise<T> => {
  const memory = ctx.db.memory!;
  const prior = memory.get(mutex) as Promise<void> | undefined;
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  memory.set(mutex, done);
  try {
    if (prior) await prior;
    if (readOwnerState(ctx.db).purge) throw unavailable();
    return await op();
  } finally {
    if (memory.get(mutex) === done) memory.delete(mutex);
    release();
  }
};

export const mediaMutation = (ctx: OwnerContext) => ctx.db.memory?.has(mutex);
export const through = (ctx: OwnerViewContext) =>
  ctx.db.one<{ through: number }>("SELECT through FROM archive_media WHERE id = 1")?.through;

export const readMedia = async (ctx: OwnerViewContext, query: MediaQuery): Promise<MediaRecord[]> => {
  const r = route(ctx.db);
  if (!r?.ready) throw unavailable();
  const id = { ownerId: ctx.ownerId, incarnation: r.incarnation };
  const result = await catalog(ctx, id).media(id, query).catch(() => { throw unavailable(); });
  if (route(ctx.db)?.incarnation !== id.incarnation || ctx.db.one("SELECT 1 FROM owner_state WHERE closed OR purge_mode IS NOT NULL")) {
    throw unavailable();
  }
  return result;
};

export const removeMedia = async (ctx: OwnerContext, jobId: string) => {
  if (!route(ctx.db)?.ready) return;
  const write = await writer(ctx);
  await catalog(ctx, write).removeMedia(write, jobId);
  ctx.db.run("UPDATE archive_media SET revision = revision + 1 WHERE id = 1");
};

export const moveMedia = async (ctx: OwnerContext, before: number): Promise<boolean> => {
  const cursor = ctx.storage.kv.get<number>(moving) ?? 0;
  const page = ctx.db.all<{ rid: number; job_id: string; ready: number }>(
    `SELECT rowid AS rid, job_id, status IN ('succeeded','failed','canceled') AND updated_at < ? AND settled_at < ?
         AND NOT EXISTS (SELECT 1 FROM owner_jobs WHERE id IN (
           'media.poll:' || job_id, 'media.expire:' || job_id, 'media.settle:' || job_id, 'media.remove:' || job_id
         )) AS ready
       FROM media_jobs WHERE rowid > ? ORDER BY rowid LIMIT ?`, before, before, cursor, PAGE,
  );
  let last = 0;
  let more = page.length === PAGE;
  const batch: MediaRecord[] = [];
  let bytes = 0;
  for (const { rid, job_id, ready } of page) {
    if (ready && !mediaInFlight.has(job_id)) {
      const record = ctx.db.one<MediaRecord>("SELECT rowid AS ordinal, * FROM media_jobs WHERE job_id = ?", job_id);
      if (record) {
        // Terminal jobs need no provider callback credential in cold storage.
        record.webhook_token = null;
        const size = new TextEncoder().encode(JSON.stringify(record)).byteLength;
        if (batch.length && bytes + size > BYTES) { more = true; break; }
        batch.push(record);
        bytes += size;
      }
    }
    last = rid;
  }
  if (batch.length) {
    const write = await writer(ctx);
    await catalog(ctx, write).putMedia(write, batch);
    if (route(ctx.db)?.ticket !== write.ticket || readOwnerState(ctx.db).purge) return true;
    ctx.storage.transactionSync(() => {
      ctx.db.run(`INSERT INTO archive_media(id,through,revision) VALUES(1,?,1)
          ON CONFLICT(id) DO UPDATE SET through = MAX(through,excluded.through), revision = revision + 1`,
        Math.max(...batch.map((r) => r.updated_at)),
      );
      for (const row of batch) ctx.db.run(
        "DELETE FROM media_jobs WHERE job_id = ? AND settled_at = ? AND updated_at = ? AND status = ?",
        row.job_id, row.settled_at, row.updated_at, row.status,
      );
    });
  }
  if (more) ctx.storage.kv.put(moving, last);
  else ctx.storage.kv.delete(moving);
  return more;
};