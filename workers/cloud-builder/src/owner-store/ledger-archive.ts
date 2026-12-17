import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { DAY_MS, VAST_LOOKBACK_DAYS } from "../gpu/policy.js";
import { RpcError } from "./errors.js";
import { JOB_STEP_MS } from "./job-pace.js";
import { LEDGER_PAGES, leaveLane } from "./archive-read.js";
import { stageMoving } from "./storage-stages.js";
import type { OwnerContext, OwnerDbReader, PurgeResult } from "./registry.js";

const HOUR = 3_600_000;
const HOT = 12 * HOUR;
export const COST_LEDGER_RETENTION_MS = 120 * DAY_MS;
const PACK_ROWS = 512;
const PACK_BYTES = 512 * 1024;
const INDEX_BATCH = 32;
const JOB = LEDGER_PAGES;
const ARCHIVE_WORKING = "owner.archiveWorking";
export const VOICE_HANGUP_ROWS = "category = 'voice' AND id LIKE 'voice:%:hangup' AND charged > 0";

export const LEDGER_ARCHIVE_MIGRATION = {
  id: "billing.11-ledger-archive",
  statements: [
    // No expiry index on the millions of IDs. The expiring pack supplies its own keys.
    `CREATE TABLE billing_ledger_ids (digest BLOB PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID`,
    `CREATE TABLE billing_ledger_packs (
       key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, rows INTEGER NOT NULL,
       first_at INTEGER NOT NULL, first_id TEXT NOT NULL, last_at INTEGER NOT NULL, last_id TEXT NOT NULL
     )`,
    "CREATE INDEX billing_ledger_end ON billing_ledger_packs (last_at, last_id)",
    "CREATE TABLE billing_ledger_garbage (key TEXT PRIMARY KEY)",
    `INSERT OR IGNORE INTO owner_jobs (id, kind, run_at, payload)
       SELECT '${JOB}', '${JOB}', 0, 'null' WHERE EXISTS (SELECT 1 FROM billing_cost_ledger)`,
  ],
};

// Synchronous: recordCost can run inside the charge transaction. Hash the entire
// ID, not request_id (attempts and different kinds of cost can share that).
const digest = (id: string) => new Uint8Array(createHash("sha256").update(id).digest().subarray(0, 16)).buffer;
const prefix = (ctx: OwnerContext) => `billing-ledger/v1/${createHash("sha256").update(ctx.ownerId).digest("hex")}/`;

export const hasLedgerId = (ctx: OwnerContext, id: string): boolean =>
  !!ctx.db.one("SELECT 1 FROM billing_cost_ledger WHERE id = ?", id) ||
  !!ctx.db.one("SELECT 1 FROM billing_ledger_ids WHERE digest = ? AND at >= ?", digest(id), ctx.now - COST_LEDGER_RETENTION_MS);

type LedgerRow = {
  id: string;
  at: number;
  category: string;
  provider: string;
  sku: string | null;
  quantity_json: string | null;
  provider_cost: number;
  basis: string;
  outcome: string;
  ended_by?: string | null;
  reason?: string | null;
  platform?: string | null;
  attempt: number;
  request_id: string | null;
  charged: number;
  from_credit: number;
  tariff_version: string;
  plan: string;
  identity_level: number;
};

type Position = { at: number; id: string };
type Pack = {
  key: string;
  sha256: string;
  rows: number;
  first_at: number;
  first_id: string;
  last_at: number;
  last_id: string;
};

const closed = (db: OwnerDbReader) => !!db.one("SELECT 1 FROM owner_state WHERE id = 1 AND closed = 1");

const readPack = async (ctx: OwnerContext, pack: Pack): Promise<LedgerRow[]> => {
  try {
    const object = await ctx.env.CONVERSATION_ARCHIVE.get(pack.key);
    if (!object || object.size > 16 * 1024 * 1024) throw new Error("Invalid pack size");
    const body = await object.arrayBuffer();
    if (createHash("sha256").update(new Uint8Array(body)).digest("hex") !== pack.sha256) throw new Error("Bad checksum");
    const rows = JSON.parse(new TextDecoder().decode(body)) as LedgerRow[];
    if (!Array.isArray(rows) || rows.length !== pack.rows) throw new Error("Invalid pack length");
    return rows;
  } catch {
    throw new RpcError("UNAVAILABLE", "Cost detail is temporarily unavailable. Retry the request.");
  }
};

// SQLite BINARY orders UTF-8 bytes, not locale or UTF-16 code units.
const newest = (a: Position, b: Position) => b.at - a.at || Buffer.compare(Buffer.from(b.id), Buffer.from(a.id));

export const ledgerPage = async (
  ctx: OwnerContext,
  from: number,
  to: number,
  cursor: Position | null,
  count: number,
): Promise<LedgerRow[]> => {
  if (closed(ctx.db)) throw new RpcError("UNAVAILABLE", "Account closed.");
  const end = cursor && cursor.at < to ? cursor : { at: to, id: "" };
  // Take both sides before yielding. A switch while waiting for R2 cannot
  // introduce duplicates or holes. A redundant time bound lets the existing
  // (at) index seek straight to the cursor even on a multi-million-row DB.
  let page = ctx.db.all<LedgerRow>(
    `SELECT * FROM billing_cost_ledger WHERE at >= ? AND at <= ? AND (at, id) < (?, ?)
     ORDER BY at DESC, id DESC LIMIT ?`,
    from, end.at, end.at, end.id, count,
  );
  const lower = Math.max(from, ctx.now - COST_LEDGER_RETENTION_MS, page.length === count ? page[count - 1]!.at : 0);
  if (lower > end.at) return page;
  // Packs never span a UTC hour. Include every pack straddling the cursor
  // (e.g. a later sweep of GPU ticks), then at most count earlier packs:
  // each of those contributes at least its last row to the eligible range.
  const crossing = ctx.db.all<Pack>(
    `SELECT * FROM billing_ledger_packs WHERE last_at >= ? AND last_at < ?
       AND (last_at, last_id) >= (?, ?) AND (first_at, first_id) < (?, ?)`,
    end.at, (Math.floor(end.at / HOUR) + 1) * HOUR, end.at, end.id, end.at, end.id,
  );
  const earlier = ctx.db.all<Pack>(
    `SELECT * FROM billing_ledger_packs WHERE last_at >= ? AND (last_at, last_id) < (?, ?)
     ORDER BY last_at DESC, last_id DESC LIMIT ?`,
    lower, end.at, end.id, count,
  );
  for (const pack of [...crossing, ...earlier]) {
    if (page.length === count && newest(page[count - 1]!, { at: pack.last_at, id: pack.last_id }) < 0) break;
    for (const row of await readPack(ctx, pack)) {
      if (row.at >= lower && newest(row, end) > 0) page.push(row);
    }
    page = page.sort(newest).slice(0, count);
  }
  if (closed(ctx.db)) throw new RpcError("UNAVAILABLE", "Account closed.");
  return page;
};

const schedule = (ctx: OwnerContext, at: number, cursor: Position | null = null) =>
  ctx.jobs.schedule(JOB, at, cursor, { id: JOB });

export const scheduleLedgerArchive = (ctx: OwnerContext): void => {
  const deadline = ctx.now + HOT + HOUR;
  const pending = ctx.db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id = ?", JOB);
  if ((!pending || pending.run_at > deadline) && !closed(ctx.db)) schedule(ctx, deadline);
};

// Never move the latest cumulative charge (settleGpu), Vast's first meter,
// any meter contributing to an open invoice day or its mutable correction.
// Keep the end of each Vast metadata run too: as the 120-day window slides
// past the first tick, the next surviving tick must have the same metadata.
const keepMeter = (ctx: OwnerContext, row: LedgerRow): boolean => {
  if (row.category !== "gpu") return false;
  if (row.provider === "vast" && row.at >= ctx.now - (VAST_LOOKBACK_DAYS + 2) * DAY_MS) return true;
  if (!row.id.startsWith("gpu:")) return false;
  // The meter IDs are <lease>/<padded seconds>. Explicit index bounds (0
  // immediately follows /) avoid scanning a long lease from its first tick.
  const lease = row.id.split("/", 1)[0];
  const next = ctx.db.one<LedgerRow>(
    "SELECT * FROM billing_cost_ledger WHERE id > ? AND id < ? AND category = 'gpu' ORDER BY id LIMIT 1",
    row.id, `${lease}0`,
  );
  if (!next) return true;
  if (row.provider !== "vast") return false;
  return (
    next.provider !== row.provider ||
    next.sku !== row.sku ||
    next.plan !== row.plan ||
    next.tariff_version !== row.tariff_version ||
    next.identity_level !== row.identity_level ||
    !ctx.db.one(
      "SELECT 1 FROM billing_cost_ledger WHERE id >= ? AND id < ? AND category = 'gpu' AND provider = 'vast' LIMIT 1",
      `${lease}/`, row.id,
    )
  );
};

// Bound the old probabilistic online prune as well as the scheduled backlog
// drain. A failed/delayed refund is still allowed to finish.
export const pruneExpiredLedger = (ctx: OwnerContext): boolean =>
  ctx.storage.sql.exec(
    `DELETE FROM billing_cost_ledger WHERE rowid IN (
       SELECT rowid FROM billing_cost_ledger WHERE at < ? AND NOT (${VOICE_HANGUP_ROWS}) LIMIT ?
     )`,
    ctx.now - COST_LEDGER_RETENTION_MS, PACK_ROWS,
  ).rowsWritten > 0;

const selectBatch = (ctx: OwnerContext, after: Position | null) => {
  const floor = after ?? { at: 0, id: "" };
  const rows: LedgerRow[] = [];
  let last: Position | null = null;
  let bytes = 0;
  let hourEnd = Infinity;
  // Iterate rather than materializing an unbounded number of large quantities.
  for (const row of ctx.storage.sql.exec<LedgerRow>(
    `SELECT * FROM billing_cost_ledger WHERE at >= ? AND at < ? AND (at, id) > (?, ?) AND NOT (${VOICE_HANGUP_ROWS})
     ORDER BY at, id LIMIT ?`,
    floor.at, ctx.now - HOT, floor.at, floor.id, PACK_ROWS,
  )) {
    if (row.at >= hourEnd) break;
    if (last === null) hourEnd = (Math.floor(row.at / HOUR) + 1) * HOUR;
    last = { at: row.at, id: row.id };
    if (keepMeter(ctx, row)) continue;
    rows.push(row);
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes >= PACK_BYTES) break;
  }
  return { rows, last };
};

// Stay below the 100-bind limit without a write per row. A late cleanup
// must never remove a reused ID that has since moved in a newer pack.
const indexRows = (ctx: OwnerContext, rows: LedgerRow[], remove: boolean) => {
  for (let i = 0; i < rows.length; i += INDEX_BATCH) {
    const batch = rows.slice(i, i + INDEX_BATCH);
    // sql-binds: INDEX_BATCH (32 rows) times two values, at most 64.
    const values = batch.map(() => "(?, ?)").join(",");
    const params = batch.flatMap((row) => [digest(row.id), row.at]);
    ctx.db.run(
      remove
        ? `DELETE FROM billing_ledger_ids WHERE (digest, at) IN (VALUES ${values})`
        : `INSERT INTO billing_ledger_ids (digest, at) VALUES ${values}
           ON CONFLICT(digest) DO UPDATE SET at = MAX(at, excluded.at)`,
      ...params,
    );
  }
};

const move = async (ctx: OwnerContext, rows: LedgerRow[]) => {
  const first = rows[0]!;
  const last = rows.at(-1)!;
  const body = JSON.stringify(rows);
  const key = prefix(ctx) + crypto.randomUUID();
  const sha256 = createHash("sha256").update(body).digest("hex");
  const pack = { key, sha256, rows: rows.length, first_at: first.at, first_id: first.id, last_at: last.at, last_id: last.id };
  // Persist intent before issuing the PUT. A crash, failed verification or
  // changed batch leaves garbage for the next pass, never a dangling pointer.
  ctx.db.run("INSERT INTO billing_ledger_garbage (key) VALUES (?)", key);
  await ctx.env.CONVERSATION_ARCHIVE.put(key, body);
  await readPack(ctx, pack);
  if (closed(ctx.db)) return;
  const ids = JSON.stringify(rows.map((row) => row.id));
  ctx.storage.transactionSync(() => {
    const current = ctx.db.all<LedgerRow>(
      "SELECT * FROM billing_cost_ledger WHERE id IN (SELECT value FROM json_each(?)) ORDER BY at, id", ids,
    );
    if (JSON.stringify(current) !== body) throw new Error("Ledger changed during archival; retrying.");
    ctx.db.run(
      `INSERT INTO billing_ledger_packs (key, sha256, rows, first_at, first_id, last_at, last_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      key, sha256, rows.length, first.at, first.id, last.at, last.id,
    );
    indexRows(ctx, rows, false);
    ctx.db.run("DELETE FROM billing_cost_ledger WHERE id IN (SELECT value FROM json_each(?))", ids);
    ctx.db.run("DELETE FROM billing_ledger_garbage WHERE key = ?", key);
  });
};

const retire = async (ctx: OwnerContext, pack: Pack) => {
  const rows = await readPack(ctx, pack);
  if (closed(ctx.db)) return;
  ctx.storage.transactionSync(() => {
    indexRows(ctx, rows, true);
    ctx.db.run("DELETE FROM billing_ledger_packs WHERE key = ?", pack.key);
    ctx.db.run("INSERT INTO billing_ledger_garbage (key) VALUES (?)", pack.key);
  });
};

const collectGarbage = async (ctx: OwnerContext) => {
  const row = ctx.db.one<{ key: string }>("SELECT key FROM billing_ledger_garbage LIMIT 1");
  if (!row) return;
  await ctx.env.CONVERSATION_ARCHIVE.delete(row.key);
  ctx.db.run("DELETE FROM billing_ledger_garbage WHERE key = ?", row.key);
};

const archivePass = async (ctx: OwnerContext, cursor: Position | null) => {
  await collectGarbage(ctx);
  const oldest = ctx.db.one<Pack>("SELECT * FROM billing_ledger_packs ORDER BY last_at LIMIT 1");
  const expiry = oldest ? oldest.last_at + COST_LEDGER_RETENTION_MS + 1 : Infinity;
  if (oldest && expiry <= ctx.now) {
    await retire(ctx, oldest);
  } else if (stageMoving(ctx.db, "archive") && !closed(ctx.db)) {
    if (pruneExpiredLedger(ctx)) {
      schedule(ctx, Date.now() + JOB_STEP_MS);
      return;
    }
    const { rows, last } = selectBatch(ctx, cursor);
    if (rows.length) await move(ctx, rows);
    if (last) {
      if (!closed(ctx.db)) schedule(ctx, Date.now() + JOB_STEP_MS, last);
      return;
    }
  }
  if (closed(ctx.db)) return;
  const inline = ctx.db.one("SELECT 1 FROM billing_cost_ledger LIMIT 1");
  const next = Math.min(expiry, inline ? ctx.now + HOUR : Infinity);
  if (Number.isFinite(next)) schedule(ctx, Math.max(Date.now() + JOB_STEP_MS, next));
  else ctx.jobs.cancel(JOB);
};

// Share the owner's scratch budget with the other archive movers. No
// account-wide concurrency block: foreground reads and writes can interleave.
const runArchive = async (ctx: OwnerContext, payload: unknown) => {
  if (closed(ctx.db)) return;
  const cursor = payload as Position | null;
  const memory = ctx.db.memory;
  if (memory?.has(ARCHIVE_WORKING)) {
    schedule(ctx, ctx.now + 5_000, cursor);
    return;
  }
  memory?.set(ARCHIVE_WORKING, JOB);
  try {
    await archivePass(ctx, cursor);
  } finally {
    if (memory) leaveLane(memory);
  }
};

export const ledgerArchiveJobs = {
  [JOB]: {
    maxAttempts: Infinity,
    run: (ctx: OwnerContext, payload: unknown) => {
      if (closed(ctx.db)) return;
      // Do not hold the owner's serialized job drain (including device
      // deliveries) over R2. Keep the old cursor durable until the page
      // commits; runArchive releases owner.archiveWorking on every exit.
      if (!ctx.host.runArchive) return runArchive(ctx, payload);
      schedule(ctx, ctx.now + 60_000, payload as Position | null);
      ctx.host.runArchive(() => runArchive(ctx, payload));
    },
  },
};

export const purgeLedgerArchive = async (ctx: OwnerContext): Promise<PurgeResult> => {
  ctx.jobs.cancel(JOB);
  // The account is already closed: no further PUT may start. Do not pass
  // the deletion barrier while one is in flight. A restarted object also
  // sweeps keys with no published manifest (crashes before the switch).
  if (ctx.db.memory?.get(ARCHIVE_WORKING) === JOB) return { pending: true };
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  for (let batch = 0; batch < 8; batch++) {
    const listed = await bucket.list({ prefix: prefix(ctx), limit: 1_000 });
    if (!listed.objects.length) {
      if (listed.truncated) return { pending: true, progressed: batch > 0 };
      ctx.db.run("DELETE FROM billing_ledger_garbage");
      // The final closed-owner erase handles manifests and digest rows.
      return { pending: false };
    }
    await bucket.delete(listed.objects.map((o) => o.key));
  }
  return { pending: true, progressed: true };
};