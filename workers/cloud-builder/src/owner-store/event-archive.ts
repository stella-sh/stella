import { EVENT_PAGES, leaveLane, readWaiting } from "./archive-read.js";
import { JOB_STEP_MS, purgeSlice, runSlice } from "./job-pace.js";
import { PAUSED_MS, stageMoving } from "./storage-stages.js";
import { RpcError } from "./errors.js";
import { sentByStarter } from '@stella/contracts/agent-rules';
import type { EventErase, EventKey, ShelfId } from "../event-shelf.js";
import { isMade, newStoreName, noteMade, retireStore, shelfStore } from "./store-home.js";
import { sha256Hex } from "../hash.js";
import type { OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain, OwnerJobs, OwnerViewContext } from "./registry.js";
import type { EventRow } from "./domains/agent-events.js";
// Avoid a domain initialization cycle through account → schedules → domains.
const readOwnerState = (db: OwnerDbReader) => {
  const row = db.one<{ writable: number; deletion_hold: number; purge_request_id: string | null }>(
    "SELECT writable,deletion_hold,purge_request_id FROM owner_state WHERE id=1",
  );
  return { writable: !row || (row.writable === 1 && row.deletion_hold !== 1), purge: !!row?.purge_request_id };
};

export const EVENT_COPY = "agentEvents.seal";
const EVENT_ERASE = "agentEvents.erase";
/** A cleanup page is in flight. Kept apart from the archive lane: the page holds only names, and the pages it removes
 * belong to one helper of the deleted chat, so no read need wait for it, nor it for a read. */
const ERASING = "events.erasing";
const DAY = 86400000;
/** Events younger than this stay in the account's database, like log text, so a recent helper opens without R2. */
const AGE = 3 * DAY;
const MAX_HOT = 120000;
const MAX_BYTES = 96 * 1024 * 1024;
/** The counts start as a high guess (one event per sequence, 1 KB each) that only the old events' real sizes are taken off,
 * so they can still say "over the limit" when little is left. Few enough to count exactly in one go, once per start. */
const COUNTABLE = 60000;
const COUNTED = "events.counted";
const PAGE = 96;
const BODY = 96 * 1024;
const WORKING = "owner.archiveWorking";
const cost = (p: string) =>
  `(160+length(CAST(${p}.event_key AS BLOB))+length(CAST(${p}.source AS BLOB))+COALESCE(length(CAST(${p}.thread_id AS BLOB)),0)*2+COALESCE(length(CAST(${p}.conversation_id AS BLOB)),0)*2+COALESCE(length(CAST(${p}.turn_id AS BLOB)),0)+COALESCE(length(CAST(${p}.thread_patch AS BLOB)),0)+COALESCE(length(CAST(${p}.turn_patch AS BLOB)),0)+COALESCE(length(CAST(${p}.detail AS BLOB)),0))`;
export const EVENT_READER = {
  id: "event-shelf.1-read",
  statements: [
    `CREATE TABLE event_archive(id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, fence INTEGER NOT NULL DEFAULT 0, hot INTEGER NOT NULL, bytes INTEGER NOT NULL, highest INTEGER NOT NULL)`,
    `CREATE TABLE event_sectors(slot INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
    `CREATE TABLE event_cold(thread_id TEXT PRIMARY KEY,through INTEGER NOT NULL) WITHOUT ROWID`,
    `CREATE TABLE event_seal(id INTEGER PRIMARY KEY CHECK(id=1),seqs TEXT NOT NULL, digest TEXT NOT NULL)`,
    `CREATE TABLE event_erases(id INTEGER PRIMARY KEY,type TEXT NOT NULL,target TEXT NOT NULL,through INTEGER NOT NULL,slot INTEGER NOT NULL DEFAULT -1)`,
    `CREATE TRIGGER event_grow AFTER INSERT ON agent_events BEGIN UPDATE event_archive SET highest=max(highest,NEW.seq),hot=hot+1,bytes=bytes+${cost("NEW")} WHERE id=1; END`,
    `CREATE TRIGGER event_shrink AFTER DELETE ON agent_events BEGIN UPDATE event_archive SET hot=max(0,hot-1),bytes=max(0,bytes-${cost("OLD")}) WHERE id=1; END`,
    `CREATE TABLE event_facts(seq INTEGER PRIMARY KEY,event_key TEXT UNIQUE,kind TEXT NOT NULL,thread_id TEXT,conversation_id TEXT,turn_id TEXT,detail TEXT,expires INTEGER)`,
    `CREATE INDEX event_fact_thread ON event_facts(thread_id,kind,seq)`,
    `CREATE INDEX event_fact_turn ON event_facts(turn_id) WHERE turn_id IS NOT NULL`,
    `CREATE INDEX event_fact_expire ON event_facts(expires) WHERE expires IS NOT NULL`,
    `CREATE TRIGGER event_move_cleanup AFTER DELETE ON agent_turns BEGIN DELETE FROM event_facts WHERE turn_id=OLD.turn_id; END`,
    `CREATE TABLE event_health(seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,event_key TEXT,thread_id TEXT,conversation_id TEXT,attempt_generation INTEGER,source TEXT,thread_patch TEXT,detail TEXT,created_at INTEGER NOT NULL)`,
    `CREATE INDEX event_health_expire ON event_health(created_at)`,
    `CREATE INDEX event_health_thread ON event_health(thread_id,seq)`,
    `CREATE VIEW agent_workflow_events AS SELECT seq,event_key,kind,thread_id,conversation_id,turn_id,detail FROM agent_events
  UNION ALL SELECT seq,event_key,kind,thread_id,conversation_id,turn_id,detail FROM event_facts`,
    `CREATE VIEW agent_health_events AS SELECT seq,kind,event_key,thread_id,conversation_id,attempt_generation,source,thread_patch,detail,created_at FROM agent_events
  UNION ALL SELECT * FROM event_health`,
  ],
};

type State = { root: string; fence: number; hot: number; bytes: number };
type Read = Pick<OwnerViewContext, "db" | "env" | "ownerId">;
const state = (db: OwnerDbReader) => db.one<State>("SELECT root,fence,hot,bytes FROM event_archive WHERE id=1");
const prefixOf = (st: State) => `event-pages/v1/${st.root}/`;
const shelfId = (db: OwnerDbReader, st: State, name: string): ShelfId => ({ prefix: prefixOf(st), fence: st.fence, made: isMade(db, name) });
// Partitioning is only for load distribution. Collisions cannot determine
// equality. 256 sectors for a billion exact receipts at the 5-year target.
export const eventSlot = (key: string): number => {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  hash ^= hash >>> 16;
  return hash & 255;
};
const timeline = (row: Pick<EventKey, "thread_id" | "conversation_id">) =>
  eventSlot(row.thread_id ?? `conv:${row.conversation_id ?? ""}`);
const sector = (db: OwnerDbReader, slot: number) =>
  db.one<{ name: string }>("SELECT name FROM event_sectors WHERE slot=?", slot)?.name;
const register = (db: OwnerDb, slot: number): string => {
  const existing = sector(db, slot);
  if (existing) return existing;
  const name = newStoreName(db);
  db.run("INSERT INTO event_sectors VALUES(?,?)", slot, name);
  return name;
};
const stub = shelfStore;
const groups = <T>(items: readonly T[], fn: (item: T) => number) => {
  const out = new Map<number, T[]>();
  for (const item of items) {
    const k = fn(item),
      g = out.get(k) ?? [];
    g.push(item);
    out.set(k, g);
  }
  return [...out];
};
const parallel = async <T>(values: T[], work: (value: T) => Promise<void>, width = 4) => {
  for (let i = 0; i < values.length; i += width) await Promise.all(values.slice(i, i + width).map(work));
};
/** A page of events has its keys spread over as many shelves, each perhaps asleep, and an erase visits them all. Those
 * calls carry a few keys and no events, so make them together: four at a time held a single read for 5 s on Cloudflare. */
const KEY_SHELVES = 48;
const ERASE_SHELVES = 16;
const READ_LOOKS = 3;
const same = (db: OwnerDbReader, st: State) => {
  const current = state(db);
  return current?.root === st.root && current.fence === st.fence;
};

export const expectEventSeal = (db: OwnerDb): void => {
  const s = state(db);
  if (!s) return;
  const runAt = Date.now() + (s.hot >= MAX_HOT || s.bytes >= MAX_BYTES ? 0 : AGE);
  const scheduled = db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id=?", EVENT_COPY);
  if (!scheduled)
    db.run(
      "INSERT OR IGNORE INTO owner_jobs(id,kind,run_at,payload,attempts) VALUES(?,?,?,'{}',0)",
      EVENT_COPY,
      EVENT_COPY,
      runAt,
    );
  else if (runAt + 30000 < scheduled.run_at) db.run("UPDATE owner_jobs SET run_at=? WHERE id=?", runAt, EVENT_COPY);
};

/** Archive may have claimed a key but not yet retired its SQL row. Treat both
 * copies of that *same sequence* as one. For true repeats the first wins. */
const lookup = async (ctx: Read, st: State, keys: string[]) => {
  const result = new Map<string, number>();
  await parallel(groups(keys, eventSlot), async ([slot, items]) => {
    const name = sector(ctx.db, slot);
    if (!name) return;
    const seqs = await stub(ctx, name).find(shelfId(ctx.db, st, name), items);
    for (const [i, seq] of seqs.entries()) if (seq !== null) result.set(items[i]!, seq);
  }, KEY_SHELVES);
  return result;
};
/** Archived copies of a helper's own live events. Its names are spread over many shelves, each perhaps asleep, so ask the
 * one shelf that holds this helper's pages first; only names it may have, or an older page without a list, go further. */
const repeats = async (ctx: Read, st: State, shelf: string, threadId: string, keys: string[]) => {
  if (!keys.length) return new Map<string, number>();
  // While a release rolls out, a shelf may not know this question yet.
  const maybe = await stub(ctx, shelf).mayHold(shelfId(ctx.db, st, shelf), threadId, keys).catch(() => null);
  return lookup(ctx, st, maybe ?? keys);
};
export const coldReceipts = async (ctx: Read, keys: string[]): Promise<ReadonlyMap<string, number>> => {
  const st = state(ctx.db);
  if (!st || !keys.length) return new Map();
  // A publication may move an existing row between lookup and its caller.
  // Capture it before yielding: an in-flight seal cannot reopen the key.
  const live = ctx.db.all<{ event_key: string; seq: number }>(
    "SELECT event_key,seq FROM agent_events WHERE event_key IN (SELECT value FROM json_each(?))",
    JSON.stringify(keys),
  );
  const result = await lookup(ctx, st, keys);
  for (const row of live) if (!result.has(row.event_key)) result.set(row.event_key, row.seq);
  if (!same(ctx.db, st)) throw Error("Event receipt changed during deletion; retry");
  // An erase is authoritative immediately, even if its R2 sweep needs retries.
  if (result.size && ctx.db.one("SELECT 1 FROM event_erases LIMIT 1")) {
    for (const [key, seq] of result) {
      const name = sector(ctx.db, eventSlot(key));
      if (!name || live.some((row) => row.seq === seq)) continue;
      const owner = await stub(ctx, name).subject(shelfId(ctx.db, st, name), seq);
      if (
        !owner ||
        ctx.db.one(
          `SELECT 1 FROM event_erases WHERE through>=? AND ((type='thread' AND target=?) OR (type='conversation' AND target=?)) LIMIT 1`,
          seq,
          owner.thread_id,
          owner.conversation_id,
        )
      )
        result.delete(key);
    }
  }
  if (!same(ctx.db, st)) throw Error("Event receipt changed during deletion; retry");
  return result;
};

export const coldThrough = (db: OwnerDbReader, threadId: string) =>
  db.one<{ through: number }>("SELECT through FROM event_cold WHERE thread_id=?", threadId)?.through ?? 0;
const pageUnavailable = () => new RpcError("UNAVAILABLE", "Archived events are temporarily unavailable. Retry from the same cursor.", {
  retryable: true,
});
// Read keys and sizes first, never materialize all 201 event patches to
// decide how many fit. A single large event must still advance the cursor.
export const hotEventPage = (db: OwnerDbReader, thread: string, after: number, limit: number) => {
  const sizes = db.all<{bytes: number}>(
    `SELECT ${cost("agent_events")} bytes FROM agent_events WHERE thread_id=? AND seq>? ORDER BY seq LIMIT ?`,
    thread, after, limit,
  );
  let take = 0, used = 0;
  for (const row of sizes) {
    if (take && used + row.bytes > 512 * 1024) break;
    used += row.bytes;
    take++;
  }
  const rows = db.all<EventRow>(
    "SELECT * FROM agent_events WHERE thread_id=? AND seq>? ORDER BY seq LIMIT ?", thread, after, take,
  );
  return { rows, more: take < sizes.length };
};
/** Hot rows already known not to repeat an archived key. A key has one hot row at a time, so only that row can claim it
 * later and the answer never changes. Without this a helper at work has the same shelves asked again on every read. */
const FIRST = "events.first";
const FIRST_MAX = 20_000;
const firstRows = (db: OwnerDbReader, root: string): Set<number> => {
  const held = db.memory?.get(FIRST) as { root: string; seqs: Set<number> } | undefined;
  if (held?.root === root && held.seqs.size < FIRST_MAX) return held.seqs;
  const seqs = new Set<number>();
  db.memory?.set(FIRST, { root, seqs });
  return seqs;
};
const readEventPage = async (
  ctx: Read,
  args: { threadId: string; after?: number },
  through: number,
  limit: number,
): Promise<{ rows: EventRow[]; more: boolean }> => {
  const { threadId } = args,
    after = args.after ?? 0,
    db = ctx.db;
  const st = state(db),
    name = sector(db, eventSlot(threadId));
  if (!st || !name) throw pageUnavailable();
  // Snapshot the hot suffix before yielding. Seal can now run in either order,
  // but a single read can neither skip nor double-observe a boundary record.
  const {rows: hot, more: hotMore} = hotEventPage(db, threadId, after, limit);
  let cold: EventRow[] = [];
  let coldMore = false;
  try {
    if (after < through) {
      const page = await stub(ctx, name).read(shelfId(db, st, name), threadId, after, through, limit);
      cold = page.rows;
      coldMore = page.more;
    }
  } catch {
    throw pageUnavailable();
  }
  // A partial archived prefix must never be followed by newer hot rows:
  // resuming after those would permanently skip the intervening events.
  let suffix = coldMore ? [] : hot;
  if (!coldMore && cold.length < limit && hot.length) {
    try {
      const first = firstRows(db, st.root);
      const asked = hot.filter((row) => !first.has(row.seq));
      const known = await repeats(ctx, st, name, threadId, asked.map((row) => row.event_key));
      suffix = hot.filter((row) => (known.get(row.event_key) ?? row.seq) === row.seq);
      for (const row of asked) if ((known.get(row.event_key) ?? row.seq) === row.seq) first.add(row.seq);
    } catch {
      throw pageUnavailable();
    }
  }
  if (!same(db, st)) throw pageUnavailable();
  if (db.one("SELECT 1 FROM event_erases LIMIT 1")) {
    const visible = (row: EventRow) =>
      !db.one(
        `SELECT 1 FROM event_erases WHERE through>=? AND ((type='thread' AND target=?) OR (type='conversation' AND target=?)) LIMIT 1`,
        row.seq,
        row.thread_id,
        row.conversation_id,
      );
    cold = cold.filter(visible);
    suffix = suffix.filter(visible);
  }
  const more = hotMore || coldMore || (suffix.length < hot.length && hot.length === limit);
  if (more && !cold.length && !suffix.length) throw pageUnavailable();
  return {
    rows: [...cold, ...suffix].slice(0, limit),
    more,
  };
};

/** A deletion starting mid-read voids that read, also for a helper it does not concern. Read again then. */
export const readEvents = async (ctx: Read, args: { threadId: string; after?: number }, limit: number) => {
  for (let looks = 1; ; looks++) {
    const seen = state(ctx.db);
    try {
      return await readEventPage(ctx, args, coldThrough(ctx.db, args.threadId), limit);
    } catch (error) {
      const now = state(ctx.db);
      if (looks === READ_LOOKS || !seen || now?.root !== seen.root || now.fence === seen.fence) throw error;
    }
  }
};

const asKey = (e: EventRow): EventKey => ({
  seq: e.seq,
  event_key: e.event_key,
  thread_id: e.thread_id,
  conversation_id: e.conversation_id,
});
const prepare = (ctx: OwnerContext, st: State): EventRow[] => {
  const { db } = ctx;
  const pending = db.one<{ seqs: string }>("SELECT seqs FROM event_seal WHERE id=1");
  if (pending)
    return db.all<EventRow>(
      "SELECT * FROM agent_events WHERE seq IN (SELECT value FROM json_each(?)) ORDER BY seq",
      pending.seqs,
    );
  const first = db.one<EventRow>("SELECT * FROM agent_events ORDER BY seq LIMIT 1");
  if (!first) {
    // Activation uses two index seeks (not a full journal scan). Reconcile
    // any pre-activation holes and the starting byte estimate once drained.
    if (st.hot || st.bytes) db.run("UPDATE event_archive SET hot=0,bytes=0 WHERE id=1");
    return [];
  }
  const recent = (row: EventRow) => row.created_at > ctx.now - AGE;
  let { hot, bytes: size } = st;
  if (
    (hot >= MAX_HOT || size >= MAX_BYTES) &&
    recent(first) &&
    db.memory &&
    !db.memory.has(COUNTED) &&
    !db.one("SELECT 1 FROM agent_events LIMIT 1 OFFSET ?", COUNTABLE)
  ) {
    ({ hot, size } = db.one<{ hot: number; size: number }>(
      `SELECT count(*) hot,COALESCE(SUM(${cost("agent_events")}),0) size FROM agent_events`,
    )!);
    db.run("UPDATE event_archive SET hot=?,bytes=? WHERE id=1", hot, size);
    db.memory.set(COUNTED, true);
  }
  const pressed = hot >= MAX_HOT || size >= MAX_BYTES;
  // Over the limit, recent events go too, but only once no older ones are left.
  const all = pressed && recent(first);
  if (!all && recent(first)) return [];
  const page: EventRow[] = [];
  let bytes = 0;
  const byThread = first.thread_id !== null;
  for (const row of ctx.storage.sql.exec<EventRow>(
    byThread
      ? "SELECT * FROM agent_events WHERE thread_id=? ORDER BY seq LIMIT ?"
      : first.conversation_id !== null
        ? "SELECT * FROM agent_events WHERE conversation_id=? AND thread_id IS NULL ORDER BY seq LIMIT ?"
        : "SELECT * FROM agent_events WHERE thread_id IS NULL AND conversation_id IS NULL AND seq>=? ORDER BY seq LIMIT ?",
    first.thread_id ?? first.conversation_id ?? first.seq,
    PAGE,
  )) {
    if (row.conversation_id !== first.conversation_id || (!all && recent(row))) break;
    page.push(row);
    bytes += JSON.stringify(row).length;
    if (bytes >= BODY) break;
  }
  return page;
};

// Only operational facts remain synchronous. They are smaller than log rows,
// carry no payload patches and expire with the workflow that consumes them.
const keepFact = (db: OwnerDb, e: EventRow, now: number) => {
  const view = e.kind === "view_published" || e.kind === "views_told";
  const move =
    (e.kind === "attempt_started" || e.kind === "resumed") &&
    !!e.turn_id &&
    !!(e.detail?.includes('"outside"') || e.detail?.includes('"moved"'));
  const stop = e.kind === "command_dropped" && e.detail?.includes('"stop"');
  const report = e.kind === "report_failed" || e.kind === "report_dropped";
  const expires = move || e.kind === "view_published" ? null : e.created_at + 8 * DAY;
  if (e.kind === "views_told")
    db.run(`DELETE FROM event_facts WHERE thread_id=? AND kind='view_published' AND seq<?`, e.thread_id, e.seq);
  if ((view || move || stop || report) && (expires === null || expires > now || report || e.kind === "views_told")) {
    db.run(
      "INSERT OR IGNORE INTO event_facts VALUES(?,?,?,?,?,?,?,?)",
      e.seq,
      e.event_key,
      e.kind,
      e.thread_id,
      e.conversation_id,
      move ? e.turn_id : null,
      e.detail,
      expires,
    );
  }
  if (e.created_at < now - 90 * DAY) return;
  const device =
    !!e.source.startsWith("device:") &&
    ["spawned", "attempt_started", "resumed", "completed", "failed", "attempt_ended", "waiting_for_user"].includes(e.kind);
  const lifecycle = [
    "spawned",
    "attempt_started",
    "resumed",
    "completed",
    "canceled",
    "paused",
    "failed",
    "attempt_ended",
    "waiting_for_user",
  ].includes(e.kind);
  const diagnostic = e.kind === "terminal_ignored" || e.kind === "report_missing";
  if (!lifecycle && !diagnostic) return;
  const detail = (e.detail ? JSON.parse(e.detail) : null) ?? {};
  const projected = Object.fromEntries(
    ["messageId", "reportId", "from", "executor", "startMissing", "stopped", "reason"]
      .filter((k) => detail[k] !== undefined)
      .map((k) => [k, detail[k]]),
  );
  if(e.kind==='resumed' && typeof detail.from==='string' && e.thread_id){
    const task=db.one<{parent_thread_id:string|null;conversation_id:string;origin_conversation_id:string|null}>(
      'SELECT parent_thread_id,conversation_id,origin_conversation_id FROM agent_threads WHERE thread_id=?',e.thread_id);
    if(task)projected.starter=sentByStarter({parentThreadId:task.parent_thread_id,conversationIds:[task.conversation_id,task.origin_conversation_id]},detail.from);
  }
  const oldError = e.kind === "canceled" && e.thread_patch ? JSON.parse(e.thread_patch)?.error_message : null;
  db.run(
    "INSERT OR IGNORE INTO event_health VALUES(?,?,?,?,?,?,?,?,?,?)",
    e.seq,
    e.kind,
    diagnostic ? e.event_key.slice(0, 28) : null,
    e.thread_id,
    e.conversation_id,
    e.attempt_generation,
    device ? e.source : null,
    oldError ? JSON.stringify({ error_message: oldError }) : null,
    Object.keys(projected).length ? JSON.stringify(projected) : null,
    e.created_at,
  );
};

/** One resumable page. A small durable sequence list pins the exact page on
 * retries even if more records arrive, the clock advances or R2 goes away. */
export const sealEvents = async (ctx: OwnerContext): Promise<number> => {
  const { db } = ctx,
    st = state(db);
  if (!st || !stageMoving(db, "events") || !readOwnerState(db).writable || db.one("SELECT 1 FROM event_erases LIMIT 1")) return 0;
  const page = prepare(ctx, st);
  if (!page.length) return 0;
  const seqs = JSON.stringify(page.map((e) => e.seq));
  const pending = db.one<{ seqs: string; digest: string }>("SELECT seqs,digest FROM event_seal");
  const digest = await sha256Hex(JSON.stringify(page));
  if (!same(db, st)) return 0;
  if (pending && (pending.seqs !== seqs || pending.digest !== digest)) throw Error("Event seal source changed");
  db.run("INSERT OR IGNORE INTO event_seal VALUES(1,?,?)", seqs, digest);
  const keep = new Set<number>();
  await parallel(
    groups(page.map(asKey), (e) => eventSlot(e.event_key)),
    async ([slot, keys]) => {
      if (!same(db, st)) return;
      const name = register(db, slot);
      const seen = await stub(ctx, name).claim(shelfId(db, st, name), keys);
      if (!same(db, st)) return;
      noteMade(db, name);
      for (const [i, key] of keys.entries()) {
        const previous = seen[i];
        if (!previous || previous > key.seq) throw Error("Event receipt order mismatch");
        if (previous === key.seq) keep.add(key.seq);
      }
    },
    KEY_SHELVES,
  );
  if (!same(db, st)) return 0;
  const canonical = page.filter((e) => keep.has(e.seq));
  if (canonical.length) {
    const name = register(db, timeline(canonical[0]!));
    const [wanted, actual] = await Promise.all([sha256Hex(JSON.stringify(canonical)), stub(ctx, name).seal(shelfId(db, st, name), canonical)]);
    if (actual !== wanted) throw Error("Event timeline readback mismatch");
  }
  if (!same(db, st) || !readOwnerState(db).writable) return 0;
  ctx.storage.transactionSync(() => {
    if (canonical.length) noteMade(db, sector(db, timeline(canonical[0]!))!);
    const first = page[0]!;
    if (first.thread_id !== null)
      db.run(
        "INSERT INTO event_cold VALUES(?,?) ON CONFLICT(thread_id) DO UPDATE SET through=MAX(through,excluded.through)",
        first.thread_id,
        page.at(-1)!.seq,
      );
    for (const event of canonical) keepFact(db, event, ctx.now);
    db.run("DELETE FROM agent_events WHERE seq IN (SELECT value FROM json_each(?))", seqs);
    db.run("DELETE FROM event_seal");
  });
  return page.length;
};
/** A deletion only concerns rows at or below the then-current sequence. A
 * reused helper/conversation id gets a new suffix, never the old body. */
/** How much the pages kept in the shelves take up, in all and in the largest one. */
export const keptEventPages = async (ctx: Read) => {
  const st = state(ctx.db);
  const names = st ? ctx.db.all<{ name: string }>("SELECT name FROM event_sectors").map((row) => row.name) : [];
  const total = { shelves: names.length, pages: 0, bytes: 0, largestBytes: 0, largestDatabase: 0 };
  await parallel(names, async (name) => {
    const one = await stub(ctx, name).keptSize(shelfId(ctx.db, st!, name));
    total.pages += one.pages;
    total.bytes += one.bytes;
    total.largestBytes = Math.max(total.largestBytes, one.bytes);
    total.largestDatabase = Math.max(total.largestDatabase, one.database);
  }, 16);
  return total;
};

export type EventCutoff = { root: string; highest: number };
export const eventCutoff = (db: OwnerDbReader) => db.one<EventCutoff>("SELECT root,highest FROM event_archive WHERE id=1");
export const eraseEvents = (
  db: OwnerDb,
  jobs: OwnerJobs,
  type: EventErase["type"],
  target: string,
  cutoff = eventCutoff(db),
) => {
  if (!cutoff || state(db)?.root !== cutoff.root) return;
  const column = type === "thread" ? "thread_id" : "conversation_id";
  for (const table of ["event_facts", "event_health"]) db.run(`DELETE FROM ${table} WHERE ${column}=? AND seq<=?`, target, cutoff.highest);
  if (type === "thread") db.run("DELETE FROM event_cold WHERE thread_id=? AND through<=?", target, cutoff.highest);
  db.run("UPDATE event_archive SET fence=fence+1 WHERE id=1");
  db.run(
    `DELETE FROM event_seal WHERE EXISTS(SELECT 1 FROM agent_events WHERE ${column}=? AND seq<=? AND seq IN (SELECT value FROM json_each(event_seal.seqs)))`,
    target,
    cutoff.highest,
  );
  db.run("INSERT INTO event_erases(type,target,through) VALUES(?,?,?)", type, target, cutoff.highest);
  jobs.schedule(EVENT_ERASE, 0, {}, { id: EVENT_ERASE });
};

const erasePage = async (ctx: OwnerContext) => {
  const { db } = ctx,
    st = state(db);
  if (!st) return false;
  const erases = db.all<{ id: number; type: EventErase["type"]; target: string; through: number; slot: number }>(
    "SELECT * FROM event_erases ORDER BY id LIMIT 48",
  );
  if (!erases.length) return false;
  const start = erases[0]!.slot;
  const batch = erases.filter((e) => e.slot === start),
    ids = JSON.stringify(batch.map((e) => e.id));
  const slots = db.all<{ name: string; slot: number }>(
    "SELECT slot,name FROM event_sectors WHERE slot>? ORDER BY slot LIMIT ?",
    start,
    ERASE_SHELVES,
  );
  const specs = batch.map((e) => ({ type: e.type, id: e.target, through: e.through }));
  let complete = true;
  await parallel(slots, async ({ name }) => {
    const result = await stub(ctx, name).erase(shelfId(db, st, name), specs);
    if (!result.complete) complete = false;
    if (same(db, st))
      for (const [thread, through] of result.removed)
        db.run("DELETE FROM event_cold WHERE thread_id=? AND through<=?", thread, through);
  }, ERASE_SHELVES);
  if (!same(db, st) || !complete) return true;
  if (slots.length < ERASE_SHELVES) db.run("DELETE FROM event_erases WHERE id IN (SELECT value FROM json_each(?))", ids);
  else db.run("UPDATE event_erases SET slot=? WHERE id IN (SELECT value FROM json_each(?))", slots.at(-1)!.slot, ids);
  return !!db.one("SELECT 1 FROM event_erases LIMIT 1");
};

const purgePage = async (ctx: OwnerContext): Promise<{ pending: boolean; progressed?: boolean }> => {
  const { db } = ctx;
  ctx.jobs.cancel(EVENT_COPY);
  ctx.jobs.cancel(EVENT_ERASE);
  const st = state(db);
  if (!st) {
    db.run("DELETE FROM agent_events WHERE seq IN (SELECT seq FROM agent_events LIMIT 512)");
    return { pending: !!db.one("SELECT 1 FROM agent_events LIMIT 1"), progressed: true };
  }
  db.run("UPDATE event_archive SET fence=fence+1 WHERE id=1");
  if (db.memory?.has(WORKING) || db.memory?.has(ERASING)) return { pending: true };
  const sectors = db.all<{ slot: number; name: string }>("SELECT * FROM event_sectors LIMIT 8");
  await parallel(sectors, async ({ slot, name }) => {
    await retireStore(ctx, "shelf", name);
    db.run("DELETE FROM event_sectors WHERE slot=? AND name=?", slot, name);
  });
  if (db.one("SELECT 1 FROM event_sectors LIMIT 1")) return { pending: true, progressed: true };
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) throw Error("Event storage unavailable for purge");
  const page = await bucket.list({ prefix: prefixOf(st), limit: 1000 });
  if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
  if (page.truncated) return { pending: true, progressed: sectors.length > 0 || page.objects.length > 0 };
  for (const table of ["agent_events", "event_facts", "event_health", "event_erases", "event_seal"]) {
    db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} LIMIT 2000)`);
    if (db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return { pending: true, progressed: true };
  }
  db.run("DELETE FROM event_cold WHERE thread_id IN (SELECT thread_id FROM event_cold LIMIT 2000)");
  if (db.one("SELECT 1 FROM event_cold LIMIT 1")) return { pending: true, progressed: true };
  db.run("UPDATE event_archive SET root=?,hot=0,bytes=0,highest=0 WHERE id=1", crypto.randomUUID());
  return { pending: false };
};

export const sealJob = (ctx: OwnerContext) => {
  const db = ctx.db;
  if (!state(db) || readOwnerState(db).purge) return;
  if (!stageMoving(db, "events")) {
    ctx.jobs.schedule(EVENT_COPY, Date.now() + PAUSED_MS, {}, { id: EVENT_COPY });
    return;
  }
  ctx.jobs.schedule(EVENT_COPY, Date.now() + 5000, {}, { id: EVENT_COPY });
  if (db.memory?.has(WORKING) || Number(db.memory?.get("owner.archiveCooldown") ?? 0) > Date.now()) {
    ctx.jobs.schedule(EVENT_COPY, Date.now() + JOB_STEP_MS, {}, { id: EVENT_COPY });
    return;
  }
  if (db.one("SELECT 1 FROM event_erases LIMIT 1")) return;
  db.memory?.set(WORKING, EVENT_PAGES);
  const work = async () => {
    let moved = 0;
    const start = Date.now();
    try {
      db.run(
        `DELETE FROM event_facts WHERE seq IN (
        SELECT seq FROM event_facts WHERE expires<? AND NOT EXISTS (
          SELECT 1 FROM agent_report_outbox o WHERE o.report_id=json_extract(event_facts.detail,'$.reportId')
            AND o.state IN ('pending','offered')) LIMIT 512)`,
        start,
      );
      db.run(
        "DELETE FROM event_health WHERE seq IN (SELECT seq FROM event_health WHERE created_at<? LIMIT 1024)",
        start - 90 * DAY,
      );
      // Event reads go beside this mover (archiveRead); it stops only for a read that has to wait for it.
      for (let i = 0; i < 64 && moved < 400 && Date.now() - start < 3800; i++) {
        if (db.memory && readWaiting(db.memory)) break;
        const count = await sealEvents(ctx);
        if (!count) {
          if (stageMoving(db, "events") && !db.one("SELECT 1 FROM event_erases LIMIT 1") && readOwnerState(db).writable) {
            const row = db.one<{ created_at: number }>("SELECT created_at FROM agent_events ORDER BY seq LIMIT 1");
            if (row)
              ctx.jobs.schedule(
                EVENT_COPY,
                Math.max(Date.now() + 5000, Math.min(Date.now() + AGE, row.created_at + AGE)),
                {},
                { id: EVENT_COPY },
              );
            else ctx.jobs.cancel(EVENT_COPY);
          }
          break;
        }
        moved += count;
        if (db.memory && readWaiting(db.memory)) break;
        await scheduler.wait(20);
      }
    } catch (err) {
      console.warn("event_archive_deferred", String(err));
    } finally {
      if (db.memory) leaveLane(db.memory);
      db.memory?.set("owner.archiveCooldown", Date.now() + 350);
      if (moved) console.log(JSON.stringify({ event: "event_seal", moved, ms: Date.now() - start }));
    }
  };
  ctx.waitUntil!(work());
};

export const eventArchiveDomain = {
  name: "event-shelf",
  migrations: [EVENT_READER],
  jobs: {
    [EVENT_COPY]: { run: sealJob, maxAttempts: Infinity },
    [EVENT_ERASE]: {
      run: (ctx) => {
        ctx.jobs.schedule(EVENT_ERASE, Date.now() + 5000, {}, { id: EVENT_ERASE });
        if (ctx.db.memory?.has(ERASING)) return;
        ctx.db.memory?.set(ERASING, true);
        ctx.waitUntil!(
          runSlice(() => erasePage(ctx), () => !!readOwnerState(ctx.db).purge)
            .then((more) => {
              // An account purge cancels this job and erases the rest itself.
              if (readOwnerState(ctx.db).purge) return;
              if (more || ctx.db.one("SELECT 1 FROM event_erases LIMIT 1"))
                ctx.jobs.schedule(EVENT_ERASE, Date.now() + JOB_STEP_MS, {}, { id: EVENT_ERASE });
              else ctx.jobs.cancel(EVENT_ERASE);
            })
            .catch((error) => console.warn("event_erase_deferred", String(error)))
            .finally(() => ctx.db.memory?.delete(ERASING)),
        );
      },
      maxAttempts: Infinity,
    },
  },
  purge: (ctx) => purgeSlice(() => purgePage(ctx)),
} satisfies OwnerDomain;
