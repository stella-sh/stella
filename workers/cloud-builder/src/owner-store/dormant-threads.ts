import { JOB_STEP_MS, runSlice } from "./job-pace.js";
import { PAUSED_MS, stageMoving } from "./storage-stages.js";
import { scanningHistory } from "./history-owner.js";
import { parseSessionKey } from "../claude-session-key.js";
import { dormantCard } from "./thread-card.js";
import type { ThreadRow } from "./domains/agent-threads.js";
import { archiveRead, DORMANT_PAGES, leaveLane, readWaiting } from "./archive-read.js";
import { canArchiveSession, eraseSession } from "./session-purge.js";
import { placementRemoteThreadAgentId } from "@stella/contracts/placement-thread-id";
import { agentStanding, recordedAgentFacts } from "@stella/contracts/agent-rules";
import { isMemoryMergeThread } from "@stella/contracts/memory-merge-traces";
import type { DormantRef, DormantScope } from "../dormant-index.js";
import type { ShelfId } from "../event-shelf.js";
import { sha256Hex } from "../hash.js";
import { releasingStub } from "../rpc-release.js";
import { historyTables } from './history-format.js';
import { eventSlot, eraseEvents, eventCutoff } from "./event-archive.js";
import { RpcError } from "./errors.js";
import type {
  OwnerContext,
  OwnerDb,
  OwnerDbReader,
  OwnerDomain,
  OwnerJobs,
  OwnerViewContext,
  SqlValue,
} from "./registry.js";
import { owesStarter } from "./domains/starter-debt.js";

const DAY = 86_400_000,
  IDLE = 3 * DAY,
  MAX_BODY = 2 * 1024 * 1024,
  WORKING = "owner.archiveWorking";
const LOOKS = 3;
const SEAL = "threads.sleep",
  ERASE = "threads.sweep";
const READER = {
  id: "dormant.1-read",
  statements: [
    "CREATE TABLE dormant_state(id INTEGER PRIMARY KEY CHECK(id=1),root TEXT NOT NULL,fence INTEGER NOT NULL DEFAULT 0,through INTEGER NOT NULL DEFAULT 0,ticket INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0,phase INTEGER NOT NULL DEFAULT 0,max_rank INTEGER NOT NULL DEFAULT 0,purging INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE dormant_slots(slot INTEGER PRIMARY KEY,name TEXT NOT NULL)",
    "CREATE TABLE dormant_stage(seq INTEGER PRIMARY KEY,thread TEXT NOT NULL,conversation TEXT NOT NULL,slots TEXT NOT NULL)",
    "CREATE TABLE dormant_drain(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,target TEXT NOT NULL,through INTEGER NOT NULL,slots TEXT,slot INTEGER NOT NULL DEFAULT -1,event_root TEXT,event_through INTEGER)",
    "CREATE TABLE dormant_recent(thread TEXT PRIMARY KEY,until INTEGER NOT NULL) WITHOUT ROWID",
    "CREATE INDEX dormant_age ON dormant_recent(until)",
  ],
};

// CREATE INDEX cannot yield. Only build one index per alarm, and only when
// the entire input fits one small step. These are accelerators, never required
// for correctness. Revisit skipped tables after the next sweep has shrunk them.
const OPTIONAL_INDEXES = [
  ["dormant_cancels", "agent_cancel_receipts", "thread_id"],
  ["dormant_messages", "agent_device_messages", "thread_id"],
  ["dormant_watches", "schedules", "target_thread_id"],
  ["dormant_owners", "schedules", "created_by_thread_id"],
  ["dormant_route", "history_routes", "incarnation"],
] as const;
const hasSpace = (ctx: OwnerContext) => ctx.storage.sql.databaseSize < 10_000_000_000 - 256 * 1024 * 1024;
const prepareIndex = (ctx: OwnerContext) => {
  const { db } = ctx;
  const key = "dormant.indexCursor";
  const cursor = Number(db.memory?.get(key) ?? 0);
  if (cursor >= OPTIONAL_INDEXES.length) return;
  db.memory?.set(key, cursor + 1);
  const [name, table, column] = OPTIONAL_INDEXES[cursor]!;
  if (db.one("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", name)) return;
  const small =
    hasSpace(ctx) &&
    !db.one(`SELECT 1 FROM ${table} LIMIT 1 OFFSET 1024`) &&
    !db.one(`SELECT 1 FROM ${table} WHERE length(CAST(${column} AS BLOB))>1024 LIMIT 1`);
  if (!small) {
    console.warn("dormant_index_deferred", name, ctx.storage.sql.databaseSize);
    return;
  }
  const where = table === "schedules" ? ` WHERE ${column} IS NOT NULL` : "";
  ctx.storage.sql.exec(`CREATE INDEX ${name} ON ${table}(${column})${where}`);
};
type State = {
  root: string;
  fence: number;
  through: number;
  ticket: number;
  cursor: number;
  phase: number;
  max_rank: number;
  purging: number;
};
type Row = Record<string, SqlValue>;
const state = (db: OwnerDbReader) => db.one<State>("SELECT * FROM dormant_state WHERE id=1");
const writable = (db: OwnerDbReader) =>
  !db.one("SELECT 1 FROM owner_state WHERE closed=1 OR writable=0 OR deletion_hold=1");
const identity = (s: State): ShelfId => ({ prefix: `thread-pages/v1/${s.root}/`, fence: s.fence });
const same = (db: OwnerDbReader, s: State) => {
  const now = state(db);
  return now?.root === s.root && now.fence === s.fence;
};
const slotName = (db: OwnerDbReader, slot: number) =>
  db.one<{ name: string }>("SELECT name FROM dormant_slots WHERE slot=?", slot)?.name;
const register = (db: OwnerDb, slot: number) => {
  const name = slotName(db, slot);
  if (name) return name;
  const id = crypto.randomUUID();
  db.run("INSERT INTO dormant_slots VALUES(?,?)", slot, id);
  return id;
};
const stub = (ctx: Pick<OwnerContext, "env">, name: string) => releasingStub(ctx.env.EVENT_SHELVES.getByName(name));
const retry = () => new RpcError("UNAVAILABLE", "This agent’s history is unavailable. Retry in a moment.");
const parallel = async <T>(items: T[], fn: (item: T) => Promise<void>) => {
  for (let i = 0; i < items.length; i += 4) {
    const results = await Promise.allSettled(items.slice(i, i + 4).map(fn));
    for (const item of results) if (item.status === "rejected") throw item.reason;
  }
};

// Keep the column names with the data. A restoration names only the original
// columns, so columns added by a subsequent migration get their SQL defaults.
const byTurn = "turn_id IN (SELECT turn_id FROM agent_turns WHERE thread_id=?)";
const parts = {
  agent_threads: "thread_id=?",
  agent_turns: "thread_id=?",
  agent_turn_files: byTurn,
  agent_dispatch_prompts: byTurn,
  agent_hosted_turns: "thread_id=?",
  agent_report_outbox: "thread_id=?",
  agent_cancel_receipts: "thread_id=?",
  agent_device_messages: "thread_id=?",
  agent_starter_inputs: "thread_id=?",
  event_facts: "thread_id=? AND expires IS NULL",
  event_cold: "thread_id=?",
  history_routes: "thread_id=?",
  agent_log_holders: "thread_id=?",
};
type Part = keyof typeof parts;
const tables = Object.keys(parts) as Part[];
type Pack = { ref: DormantRef; rows: Partial<Record<Part, Row[]>> };
const tkey = (id: string) => `t:${id}`;
const aliases = ({ ref, rows }: Pack) => {
  const keys = new Set([tkey(ref.thread)]);
  const add = (prefix: string, x: unknown) => {
    if (typeof x === "string" && x) keys.add(`${prefix}:${x}`);
  };
  const thread = rows.agent_threads?.[0];
  if (thread) {
    add("c", ref.conversation);
    add("o", thread.origin_conversation_id);
    add("p", thread.parent_thread_id);
    if (thread.executor_device_id) add("t", placementRemoteThreadAgentId(ref.thread));
  }
  for (const row of rows.agent_turns ?? []) {
    add("u", row.turn_id);
    add("m", row.client_msg_id);
    add("d", row.dispatch_id);
  }
  for (const row of rows.agent_cancel_receipts ?? []) add("x", row.cancel_request_id);
  for (const row of rows.agent_report_outbox ?? []) add("r", row.report_id);
  const grouped = new Map<number, string[]>();
  for (const k of keys) {
    const i = eventSlot(k),
      g = grouped.get(i) ?? [];
    g.push(k);
    grouped.set(i, g);
  }
  return grouped;
};
const waiting = (row: Row) =>
  agentStanding(recordedAgentFacts({ status: String(row.status), resultJson: row.result_json as string | null }))
    .state === "waiting";
const blocked = (db: OwnerDbReader, id: string, now: number) => {
  if (db.one("SELECT 1 FROM dormant_recent WHERE thread=? AND until>?", id, now)) return true;
  for (const sql of [
    "SELECT 1 FROM agent_commands WHERE thread_id=? AND state IN ('pending','offered')",
    "SELECT 1 FROM agent_device_messages WHERE thread_id=? AND delivered_at IS NULL",
    "SELECT 1 FROM agent_report_outbox WHERE thread_id=? AND state IN ('pending','offered')",
    "SELECT 1 FROM agent_report_outbox WHERE requester_id=? AND requester_kind='agent' AND state IN ('pending','offered')",
    "SELECT 1 FROM agent_teammate_waits WHERE waiter_thread_id=?",
    "SELECT 1 FROM agent_teammate_waits WHERE teammate_thread_id=?",
    "SELECT 1 FROM schedules WHERE target_thread_id=? AND (status='active' OR run_state='firing')",
    "SELECT 1 FROM schedules WHERE created_by_thread_id=? AND (status='active' OR run_state='firing')",
    "SELECT 1 FROM memory_upkeep WHERE pending_thread_id=?",
    "SELECT 1 FROM always_on_reflection WHERE pending_thread_id=?",
    "SELECT 1 FROM agent_events WHERE thread_id=?",
    "SELECT 1 FROM history_copy WHERE thread_id=?",
    "SELECT 1 FROM history_uploads WHERE thread_id=?",
    "SELECT 1 FROM history_deletions WHERE thread_id=?",
    "SELECT 1 FROM history_conflicts WHERE thread_id=?",
    // sql-binds: each independent statement tests just one thread id.
    ...historyTables.map((table) => `SELECT 1 FROM ${table} WHERE thread_id=?`),
  ])
    if (db.one(sql + " LIMIT 1", id)) return true;
  return owesStarter(db, id);
};
const capture = (ctx: OwnerContext, id: string, seq: number): Pack | undefined => {
  const { db, now } = ctx;
  // Erasing Memory finds these helpers by the start of their name, which a directory of hashed names can't answer.
  if (scanningHistory(db) || isMemoryMergeThread(id)) return;
  const stale = now - IDLE;
  const thread = db.one<Row>("SELECT * FROM agent_threads WHERE thread_id=?", id);
  const holder = db.one<Row>("SELECT * FROM agent_log_holders WHERE thread_id=?", id);
  const route = db.one<Row>("SELECT * FROM history_routes WHERE thread_id=?", id);
  if (!thread && !route && !holder) return;
  if (Number(holder?.updated_at ?? 0) > stale || Number(route?.synced_at ?? 0) > stale) return;
  if (thread) {
    if (
      !["completed", "failed", "canceled"].includes(String(thread.status)) ||
      Number(thread.updated_at) > stale ||
      thread.hold_reason ||
      thread.owes_starter ||
      waiting(thread)
    )
      return;
    if (thread.parent_thread_id) {
      const parent = db.one<Row>("SELECT * FROM agent_threads WHERE thread_id=?", thread.parent_thread_id);
      if (parent && (waiting(parent) || !["completed", "failed", "canceled"].includes(String(parent.status)))) return;
    }
    for (const child of ctx.storage.sql.exec<Row>("SELECT * FROM agent_threads WHERE parent_thread_id=?", id))
      if (!["completed", "failed", "canceled"].includes(String(child.status)) || waiting(child)) return;
  }
  if (blocked(db, id, now)) return;
  const ref = {
    thread: id,
    conversation: String(thread?.conversation_id ?? route?.conversation_id ?? holder?.conversation_id ?? ""),
    rank: Number(thread?.updated_at ?? holder?.updated_at ?? 0),
    seq,
  };
  const rows: Pack["rows"] = {};
  let bytes = 0;
  for (const table of tables) {
    for (const row of ctx.storage.sql.exec<Row>(`SELECT * FROM ${table} WHERE ${parts[table]}`, id)) {
      if (Number(row.updated_at ?? row.created_at ?? 0) > stale) return;
      if (table === "agent_turns" && ["running", "waiting_for_user"].includes(String(row.status))) return;
      // Preserve the existing 90-day diagnostic checks only for anomalous
      // rows, not a duplicate report stream for every healthy task.
      if (
        table === "agent_report_outbox" &&
        Number(row.updated_at) >= now - 90 * DAY &&
        (row.state === "dropped" ||
          (row.kind === "report" &&
            row.requester_kind === "conversation" &&
            thread?.parent_thread_id &&
            thread.parent_thread_id !== id))
      )
        return;
      bytes += new TextEncoder().encode(JSON.stringify(row)).length;
      if (bytes > MAX_BODY) return;
      (rows[table] ??= []).push(row);
    }
  }
  // A non-live unacknowledged suffix consists exclusively of dropped or
  // superseded commands. Their eight-day tombstones may expire while asleep.
  // Carry their settled frontier as well as every sequence row, not just MAX.
  const saved = rows.agent_threads?.[0];
  if (saved)
    for (const input of rows.agent_starter_inputs ?? [])
      saved.starter_ack = Math.max(Number(saved.starter_ack ?? 0), Number(input.seq));
  return { ref, rows };
};
const restore = (db: OwnerDb, pack: Pack) => {
  for (const table of tables)
    for (const row of pack.rows[table] ?? []) {
      const columns = Object.keys(row);
      // sql-binds: one validated row per statement, at most 100 columns.
      if (!columns.length || columns.length > 100 || columns.some((k) => !/^\w+$/.test(k))) throw Error("Invalid dormant schema");
      db.run(
        `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        ...Object.values(row),
      );
    }
};
const queue = (db: OwnerDb, jobs: OwnerJobs, scope: DormantScope, slots: string | null = null) => {
  // Freeze both authorities at deletion time: the published sleeper generation
  // and the last sequence in this particular event archive. A retry can arrive
  // after a new session or even a reset has reused the same logical id.
  const cutoff = scope.kind === "conversation" ? eventCutoff(db) : null;
  db.run(
    "INSERT INTO dormant_drain(kind,target,through,slots,event_root,event_through) VALUES (?,?,?,?,?,?)",
    scope.kind,
    scope.target,
    scope.through,
    slots,
    cutoff?.root ?? null,
    cutoff?.highest ?? null,
  );
  jobs.schedule(ERASE, 0, {}, { id: ERASE });
};
export const eraseDormant = (db: OwnerDb, jobs: OwnerJobs, kind: "conversation" | "thread", target: string) => {
  const s = state(db);
  if (!s || !writable(db)) return;
  db.run("UPDATE dormant_state SET fence=fence+1 WHERE id=1");
  queue(db, jobs, { kind, target, through: s.through });
  if (kind === "thread") db.run("DELETE FROM dormant_recent WHERE thread=?", target);
  else
    db.run(
      "DELETE FROM dormant_recent WHERE thread IN (SELECT thread_id FROM agent_threads WHERE conversation_id=? UNION SELECT thread_id FROM history_routes WHERE conversation_id=?)",
      target, target,
    );
};
const cancelStage = (ctx: OwnerContext) => {
  const stage = ctx.db.one<{ seq: number; slots: string; thread: string }>("SELECT * FROM dormant_stage");
  if (stage) {
    ctx.db.run("UPDATE dormant_state SET fence=fence+1 WHERE id=1");
    queue(ctx.db, ctx.jobs, { kind: "discard", target: stage.thread, through: stage.seq }, stage.slots);
    ctx.db.run("DELETE FROM dormant_stage");
  }
};
export const sleepThread = async (ctx: OwnerContext, id: string, batch?: { bytes: number }) => {
  const { db } = ctx,
    s = state(db);
  if (
    !s ||
    !writable(db) ||
    db.one("SELECT 1 FROM dormant_stage LIMIT 1") ||
    db.one("SELECT 1 FROM dormant_drain WHERE kind<>'discard' LIMIT 1")
  )
    return false;
  const pack = capture(ctx, id, s.ticket + 1);
  if (!pack) return false;
  // Keep the original row for legacy sessions which cannot confirm their
  // owner independently. Computer sessions always require recorded ownership.
  const thread = pack.rows.agent_threads?.[0];
  if (thread && thread.placement !== "computer") {
    const safe = await canArchiveSession(ctx, id).catch(() => false);
    if (!same(db, s) || !writable(db) || state(db)?.ticket !== s.ticket) return false;
    if (!safe) {
      db.run("INSERT OR REPLACE INTO dormant_recent(thread,until) VALUES(?,?)", id, ctx.now + DAY);
      return false;
    }
  }
  const card = thread ? dormantCard(thread as ThreadRow) : undefined;
  if (card && new TextEncoder().encode(card.text).length > 16 * 1024) return false;
  const grouped = aliases(pack),
    body = JSON.stringify(pack),
    slot = eventSlot(tkey(id)),
    slots = JSON.stringify([...grouped.keys()]);
  const bytes = new TextEncoder().encode(body).length;
  if (batch) batch.bytes += bytes;
  if (bytes > MAX_BODY) return false;
  const inc = pack.rows.history_routes?.[0]?.incarnation;
  ctx.storage.transactionSync(() => {
    db.run("UPDATE dormant_state SET ticket=? WHERE id=1", pack.ref.seq);
    db.run("INSERT INTO dormant_stage VALUES(?,?,?,?)", pack.ref.seq, id, pack.ref.conversation, slots);
    for (const index of grouped.keys()) register(db, index);
  });
  try {
    const digest = await sha256Hex(body);
    await parallel([...grouped], async ([index, keys]) => {
      if (!same(db, s) || !writable(db)) throw retry();
      const result = await stub(ctx, slotName(db, index)!).stageDormant(identity(s), {
        ref: pack.ref,
        ...(card && keys.some((k) => /^[cot]:/.test(k)) ? { card } : {}),
        keys,
        ...(index === slot
          ? { body, session: !!pack.rows.agent_threads, ...(inc ? { incarnation: String(inc) } : {}) }
          : {}),
      });
      if (result.count !== keys.length || (index === slot && result.digest !== digest))
        throw Error("Dormant verification mismatch");
    });
    if (!same(db, s) || !writable(db) || body !== JSON.stringify(capture(ctx, id, pack.ref.seq))) return false;
    ctx.storage.transactionSync(() => {
      for (const table of [...tables].reverse()) db.run(`DELETE FROM ${table} WHERE ${parts[table]}`, id);
      db.run("UPDATE dormant_state SET through=?,max_rank=MAX(max_rank,?) WHERE id=1", pack.ref.seq, pack.ref.rank);
      db.run("DELETE FROM dormant_stage");
      db.run("DELETE FROM dormant_recent WHERE thread=?", id);
    });
    return true;
  } finally {
    cancelStage(ctx);
  }
};
const live = (db: OwnerDbReader, ref: DormantRef) =>
  !db.one(
    `SELECT 1 FROM dormant_drain WHERE (kind='discard' AND through=?) OR (through>=? AND (kind='owner' OR (kind='thread' AND target=?) OR (kind='conversation' AND target=?))) LIMIT 1`,
    ref.seq,
    ref.seq,
    ref.thread,
    ref.conversation,
  );
// A page-size limit alone is not a request limit: the first visible alias
// may follow many pages of tombstones. Keep room for ordinary 200-id and
// 500-card requests. Never translate exhausted budgets into false absence.
const readBudget = () => {
  let calls = 768, references = 16_384, restoreBytes = 8 * 1024 * 1024;
  return {
    call: () => { if (--calls < 0) throw retry(); },
    page: (n: number) => { if ((references -= n) < 0) throw retry(); },
    body: () => { if (restoreBytes < MAX_BODY) throw retry(); },
    restored: (body: string) => { restoreBytes -= new TextEncoder().encode(body).byteLength; },
  };
};
type ReadBudget = ReturnType<typeof readBudget>;

// Read-only directory access. The owner fence and publication cursor are
// checked again before releasing the page; no per-thread state stays here.
export const dormantDirectory = (ctx: OwnerViewContext) => {
  const { db } = ctx,
    s = state(db);
  if (!s?.through || !writable(db)) return;
  return {
    budget: readBudget(),
    id: identity(s),
    through: s.through,
    maxRank: s.max_rank,
    visible: (ref: DormantRef) => live(db, ref),
    shelf: (key: string) => {
      const name = slotName(db, eventSlot(key));
      return name ? stub(ctx, name) : undefined;
    },
    check: () => {
      if (!same(db, s) || state(db)?.through !== s.through || !writable(db)) throw retry();
    },
  };
};
const warm = (db: OwnerDbReader, id: string) =>
  !!db.one("SELECT 1 FROM agent_threads WHERE thread_id=?", id) ||
  !!db.one("SELECT 1 FROM history_routes WHERE thread_id=?", id) ||
  !!db.one("SELECT 1 FROM agent_log_holders WHERE thread_id=?", id);
const remember = (ctx: OwnerContext, id: string) => {
  const { db, now } = ctx;
  if (!db.one("SELECT 1 FROM dormant_recent WHERE thread=? AND until>?", id, now + 3600000))
    db.run(
      `INSERT INTO dormant_recent VALUES(?,?) ON CONFLICT(thread) DO UPDATE SET until=excluded.until`,
      id,
      now + 2 * 3600000,
    );
};
const hydrate = async (ctx: OwnerContext, s: State, ref: DormantRef, budget: ReadBudget) => {
  const { db } = ctx;
  if (!live(db, ref) || warm(db, ref.thread)) return;
  const pending = `dormant.restore:${ref.seq}`;
  const found = db.memory?.get(pending) as Promise<void> | undefined;
  if (found) return found;
  const restoreOnce = async () => {
    const name = slotName(db, eventSlot(tkey(ref.thread)));
    if (!name) throw retry();
    budget.body();
    budget.call();
    const text = await stub(ctx, name).readDormant(identity(s), ref);
    budget.restored(text);
    const pack = JSON.parse(text) as Pack;
    if (
      pack.ref.seq !== ref.seq ||
      pack.ref.thread !== ref.thread ||
      pack.ref.conversation !== ref.conversation ||
      !same(db, s) ||
      !writable(db)
    )
      throw retry();
    if (!live(db, ref) || warm(db, ref.thread)) return;
    ctx.storage.transactionSync(() => {
      if (!hasSpace(ctx)) throw retry();
      restore(db, pack);
      remember(ctx, ref.thread);
      queue(
        db,
        ctx.jobs,
        { kind: "discard", target: ref.thread, through: ref.seq },
        JSON.stringify([...aliases(pack).keys()]),
      );
    });
  };
  const work = restoreOnce();
  db.memory?.set(pending, work);
  try {
    await work;
  } finally {
    db.memory?.delete(pending);
  }
};
// A source row can only be a leftover if the published helper is asleep.
// Reattach its original route before resuming reclamation. An index failure
// is not evidence of absence; do not create a competing authority.
export const wakeHistorySource = async (ctx: OwnerContext, id: string): Promise<boolean> => {
  const { db } = ctx, s = state(db);
  if (!s || !s.through) return false;
  const budget = readBudget();
  const refs = await resolveAlias(ctx, s, tkey(id), 2, budget, true);
  if (!same(db, s) || !writable(db) || state(db)?.through !== s.through) throw retry();
  for (const ref of refs) {
    if (ref.thread !== id) continue;
    if (!live(db, ref)) return true;
    await hydrate(ctx, s, ref, budget);
    if (!same(db, s) || !writable(db) || !warm(db, id)) throw retry();
    return true;
  }
  return false;
};
// Never use the number of pending drains as an overfetch estimate. One
// conversation tombstone alone can hide arbitrarily many consecutive rows.
const resolveAlias = async (ctx: OwnerContext, s: State, key: string, limit: number, budget: ReadBudget, protectPrimary = false) => {
  const { db } = ctx;
  const index = slotName(db, eventSlot(key));
  if (!index) return [];
  const shelf = stub(ctx, index);
  const visible: DormantRef[] = [];
  let before: DormantRef | undefined;
  for (;;) {
    budget.call();
    const page: DormantRef[] = await shelf.findDormant(identity(s), key, s.through, 64, before);
    budget.page(page.length);
    for (const ref of page) {
      if (live(db, ref)) {
        visible.push(ref);
        if (visible.length === limit) return visible;
      } else if (
        protectPrimary &&
        key === tkey(ref.thread) &&
        !db.one("SELECT 1 FROM dormant_drain WHERE kind='discard' AND through=?", ref.seq)
      )
        throw retry();
    }
    if (page.length < 64) return visible;
    before = page.at(-1);
  }
};
const idsIn = (value: unknown) => {
  const ids = new Set<string>();
  const collect = (key: string, value: unknown, depth: number) => {
    if (depth > 5 || ids.size > 600) return;
    if (Array.isArray(value)) {
      for (const item of value) collect(key, item, depth + 1);
      return;
    }
    if (value && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) collect(name, item, depth + 1);
      return;
    }
    if (typeof value !== "string" || !value || value.length > 1024) return;
    if (/(?:thread_?ids?$|^to$|^from$|^wakers?$|^teammates?$|^taskId$|^recipientId$)/i.test(key)) ids.add(tkey(value));
    if (/^(?:turnId|turn_id|parentTurnId)$/.test(key)) ids.add(`u:${value}`);
    if (["moveId", "clientMsgId", "client_msg_id"].includes(key)) ids.add(`m:${value}`);
    if (key === "dispatchId") ids.add(`d:${value}`);
    if (key === "cancelRequestId") ids.add(`x:${value}`);
    if (key === "reportId") ids.add(`r:${value}`);
  };
  collect("", value, 0);
  return ids;
};
const scans = new Set([
  "agentThreads.forConversation",
  "agentThreads.recent",
  "agentThreads.links",
  "agentThreads.directory",
  "agentThreads.get",
]);
export const mayHaveDormant = (name: string) =>
  name === "history.forgetSession" ||
  /^(?:agent(?:Threads|Reports|Logs|Events)|computerThreads|claudeSessions|schedules|schedule|ownerEvents)\./.test(
    name,
  );
const HOT: Record<string, string> = {
  u: "SELECT thread_id FROM agent_turns WHERE turn_id=?",
  m: "SELECT thread_id FROM agent_turns WHERE client_msg_id=?",
  d: "SELECT thread_id FROM agent_turns WHERE dispatch_id=?",
  r: "SELECT thread_id FROM agent_report_outbox WHERE report_id=?",
  x: "SELECT thread_id FROM agent_cancel_receipts WHERE cancel_request_id=?",
};
/** Explicit lookups are hydrated before any mutation, lease or delivery is
 * attempted, including internal routes, alarm payloads and the Live path.
 * Live and recently active rows need no shelf access. */
export const prepareDormant = (ctx: OwnerContext, name: string, args: unknown): Promise<void> | undefined => {
  if (!mayHaveDormant(name) || scans.has(name) || !dormantLookup(ctx, name, args)) return;
  const { db } = ctx,
    root = state(db)?.root;
  // Look once it is this request's turn, and again if the directory changes
  // meanwhile: another helper going to sleep or being deleted is no reason to
  // refuse this one. An account reset is.
  return archiveRead(db, async () => {
    for (let looks = 1; ; looks++) {
      const seen = state(db);
      if (!seen || !writable(db) || seen.root !== root) throw retry();
      try {
        return await dormantLookup(ctx, name, args)?.();
      } catch (error) {
        if (looks === LOOKS || (same(db, seen) && state(db)?.through === seen.through)) throw error;
      }
    }
  });
};
const dormantLookup = (ctx: OwnerContext, name: string, args: unknown): (() => Promise<void>) | undefined => {
  const { db } = ctx,
    s = state(db);
  if (!s || !writable(db)) return;
  const hotId = (args as { threadId?: string } | undefined)?.threadId;
  if (
    name === "agentEvents.forThread" &&
    hotId &&
    (db.one("SELECT 1 FROM agent_events WHERE thread_id=? LIMIT 1", hotId) ||
      db.one("SELECT 1 FROM event_cold WHERE thread_id=?", hotId))
  )
    return;
  const queries = new Map<string, number>();
  const add = (key: string, limit = 1) => {
    if (slotName(db, eventSlot(key))) queries.set(key, limit);
  };
  const needParent = new Set<string>();
  const request = (key: string): void => {
    const value = key.slice(2);
    if (key.startsWith("t:")) {
      if (warm(db, value)) {
        const row = db.one<{ parent_thread_id: string | null; updated_at: number }>(
          "SELECT parent_thread_id,updated_at FROM agent_threads WHERE thread_id=?",
          value,
        );
        if (!row || row.updated_at < ctx.now - IDLE + 60000) remember(ctx, value);
        if (row?.parent_thread_id) needParent.add(row.parent_thread_id);
        return;
      }
      if (
        name.startsWith("agentEvents.") &&
        (db.one("SELECT 1 FROM agent_events WHERE thread_id=? LIMIT 1", value) ||
          db.one("SELECT 1 FROM event_cold WHERE thread_id=?", value))
      )
        return;
    } else {
      const sql = HOT[key[0]!];
      if (sql) {
        const hit = db.one<{ thread_id: string | null }>(sql, value);
        if (hit) {
          if (hit.thread_id) request(tkey(hit.thread_id));
          return;
        }
      }
    }
    add(key);
  };
  const ids = idsIn(args);
  // A dormant helper must still veto a session for a different conversation.
  if (name.startsWith("claudeSessions.") && typeof hotId === "string") {
    const helper = parseSessionKey(hotId)?.helper;
    if (helper) ids.add(tkey(helper));
  }
  // A paused schedule may target an old helper. Reactivation and run-now
  // carry only the schedule id; resolve both endpoints before validation.
  const scheduleId = (args as { scheduleId?: string } | undefined)?.scheduleId;
  if (name.startsWith("schedules.") && typeof scheduleId === "string") {
    const target = db.one<{ target_thread_id: string | null; created_by_thread_id: string | null }>(
      "SELECT target_thread_id,created_by_thread_id FROM schedules WHERE schedule_id=?",
      scheduleId,
    );
    if (target?.target_thread_id) ids.add(tkey(target.target_thread_id));
    if (target?.created_by_thread_id) ids.add(tkey(target.created_by_thread_id));
  }
  for (const key of ids) request(key);
  for (const parent of needParent) if (!warm(db, parent)) add(tkey(parent));
  const input = (args ?? {}) as { threadId?: string };
  if (name === "agentThreads.taskWakers" && input.threadId) add("p:" + input.threadId, 32);
  if (!queries.size) return;
  return async () => {
    try {
      const budget = readBudget();
      const all = new Map<number, DormantRef>();
      await parallel([...queries], async ([key, limit]) => {
        const protect =
          ids.has(key) &&
          (name === "computerThreads.start" ||
            name === "ownerEvents.apply" ||
            name === "history.forgetSession" ||
            name.startsWith("claudeSessions.") ||
            name.startsWith("agentLogs.") ||
            name === "agentEvents.append");
        for (const ref of await resolveAlias(ctx, s, key, limit, budget, protect)) all.set(ref.seq, ref);
      });
      // A newer publication can have moved a just-resolved alias. Retry
      // before acting rather than letting an old snapshot report absence.
      if (!same(db, s) || state(db)?.through !== s.through) throw retry();
      const refs = [...all.values()];
      for (const ref of refs) await hydrate(ctx, s, ref, budget);
      // A reply can walk up to its original starter after either endpoint was
      // asleep. Restore ancestors before executing the caller's operation.
      let frontier = refs.map((ref) => ref.thread);
      const seen = new Set(frontier);
      for (let hop = 0; frontier.length && hop < 16; hop++) {
        const parents = new Set<string>();
        for (const thread of frontier) {
          const p = db.one<{ parent_thread_id: string | null }>(
            "SELECT parent_thread_id FROM agent_threads WHERE thread_id=?",
            thread,
          )?.parent_thread_id;
          if (p && !seen.has(p)) {
            parents.add(p);
            seen.add(p);
          }
        }
        frontier = [...parents];
        for (const parent of frontier) {
          if (warm(db, parent)) continue;
          for (const ref of await resolveAlias(ctx, s, tkey(parent), 1, budget)) await hydrate(ctx, s, ref, budget);
        }
      }
      if (!same(db, s) || !writable(db)) throw retry();
    } catch {
      throw retry();
    }
  };
};
// Directory work has no short-lived RPC state. An incomplete stage is below
// publication and discarded on restart. A wake transfers the route back to
// the gate, so its cleanup must NEVER retire the underlying history actor.
type Drain = DormantScope & {
  id: number; slot: number; slots: string | null; event_root: string | null; event_through: number | null;
};
export const sweepDormant = async (ctx: OwnerContext, progress = { progressed: false }) => {
  const { db } = ctx,
    s = state(db),
    q = db.one<Drain>("SELECT * FROM dormant_drain ORDER BY id LIMIT 1");
  if (!s || !q) return false;
  const slots = db.all<{ slot: number; name: string }>(
    `SELECT slot,name FROM dormant_slots WHERE slot>? AND (? IS NULL OR slot IN (SELECT value FROM json_each(?))) ORDER BY slot LIMIT 8`,
    q.slot,
    q.slots,
    q.slots,
  );
  const scope = { kind: q.kind, through: q.through, target: q.target };
  let complete = true;
  await parallel(slots, async ({ name }) => {
    const docs = await stub(ctx, name).retiringDormant(identity(s), scope);
    if (!same(db, s)) {
      complete = false;
      return;
    }
    if (q.kind !== "discard") {
      for (const doc of docs) {
        // A BuildSession records the owner, not a thread incarnation. The primary
        // alias blocks a new start until this session has retired. Even if an
        // old deployment bypassed that check, never erase a newer hot session.
        const reused = q.kind !== "owner" && db.one("SELECT 1 FROM agent_threads WHERE thread_id=?", doc.thread);
        if (doc.session && !reused && (await eraseSession(ctx, doc.thread, true)) === "pending") {
          complete = false;
          return;
        }
        if (!same(db, s)) {
          complete = false;
          return;
        }
        if (doc.incarnation) {
          db.run(
            "INSERT OR IGNORE INTO history_deletions(incarnation,thread_id,legacy) VALUES(?,?,0)",
            doc.incarnation,
            doc.thread,
          );
          ctx.jobs.schedule("history.retire", 0, {}, { id: "history.retire" });
        }
        if (q.kind === "conversation" && q.event_root && q.event_through !== null) {
          eraseEvents(db, ctx.jobs, "thread", doc.thread, { root: q.event_root, highest: q.event_through });
        }
      }
    }
    const result = await stub(ctx, name).eraseDormant(identity(s), scope, docs.map((d) => d.seq));
    if (!result.done) complete = false;
    if (result.progressed) progress.progressed = true;
  });
  if (!same(db, s) || !complete) return true;
  progress.progressed = true;
  if (slots.length === 8) db.run("UPDATE dormant_drain SET slot=? WHERE id=?", slots.at(-1)!.slot, q.id);
  else db.run("DELETE FROM dormant_drain WHERE id=?", q.id);
  return !!db.one("SELECT 1 FROM dormant_drain LIMIT 1");
};
const scan = async (ctx: OwnerContext) => {
  const { db } = ctx,
    s = state(db);
  if (!s || !writable(db)) return;
  prepareIndex(ctx);
  cancelStage(ctx);
  db.run(
    "DELETE FROM dormant_recent WHERE thread IN (SELECT thread FROM dormant_recent WHERE until<? LIMIT 512)",
    ctx.now,
  );
  const source = ["agent_threads", "history_routes", "agent_log_holders"][s.phase]!;
  const candidates = db.all<{ n: number; thread_id: string }>(
    `SELECT rowid n,thread_id FROM ${source} WHERE rowid>? ORDER BY rowid LIMIT 64`,
    s.cursor,
  );
  const start = Date.now();
  // Count bytes too: a dozen large snapshots can leave compression and
  // readback buffers alive together until the next collection. Allow one
  // oversized (up to MAX_BODY) helper to make progress in its own slice.
  const batch = { bytes: 0 };
  let cursor = s.cursor,
    attempts = 0;
  for (const { n, thread_id: id } of candidates) {
    if (!same(db, s) || !writable(db)) return;
    if ((db.memory && readWaiting(db.memory)) || !stageMoving(db, "dormant")) break;
    cursor = n;
    if (
      s.phase === 0 ||
      (!db.one("SELECT 1 FROM agent_threads WHERE thread_id=?", id) &&
        (s.phase === 1 || !db.one("SELECT 1 FROM history_routes WHERE thread_id=?", id)))
    ) {
      if (await sleepThread(ctx, id, batch)) {
        attempts++;
        await scheduler.wait(10);
      }
    }
    if ((db.memory && readWaiting(db.memory)) || batch.bytes >= 384 * 1024 || attempts >= 12 || Date.now() - start > 1800) break;
  }
  if (!same(db, s)) return;
  const done = candidates.length < 64 && cursor === (candidates.at(-1)?.n ?? s.cursor);
  db.run("UPDATE dormant_state SET cursor=?,phase=? WHERE id=1", done ? 0 : cursor, done ? (s.phase + 1) % 3 : s.phase);
  if (done && s.phase === 2) {
    if (Number(db.memory?.get("dormant.indexCursor")) >= OPTIONAL_INDEXES.length)
      db.memory?.delete("dormant.indexCursor");
    ctx.jobs.schedule(SEAL, Date.now() + 3600000, {}, { id: SEAL });
  }
};
const work = (ctx: OwnerContext, kind: string) => {
  const { db } = ctx;
  if (!state(db)) return;
  if (!writable(db)) {
    if (kind === SEAL && db.one("SELECT 1 FROM owner_state WHERE closed=0"))
      ctx.jobs.schedule(SEAL, Date.now() + 60000, {}, { id: SEAL });
    return;
  }
  if (kind === SEAL && !stageMoving(db, "dormant")) {
    ctx.jobs.schedule(SEAL, Date.now() + PAUSED_MS, {}, { id: SEAL });
    return;
  }
  const next = (ms: number) => ctx.jobs.schedule(kind, Date.now() + ms, {}, { id: kind });
  next(5000);
  if (db.memory?.has(WORKING) || Number(db.memory?.get("owner.archiveCooldown") ?? 0) > Date.now()) {
    next(JOB_STEP_MS);
    return;
  }
  // Event reads go beside putting helpers to sleep (archiveRead), not beside a deletion's drain.
  db.memory?.set(WORKING, kind === SEAL ? DORMANT_PAGES : true);
  ctx.waitUntil!(
    (async () => {
      try {
        if (kind === SEAL) await scan(ctx);
        else {
          // A page is at most 8 partitions × 16 sessions, with four concurrent calls.
          await runSlice(() => sweepDormant(ctx), () => !writable(db) || !!db.memory?.has("owner.archiveReadTail"));
          if (!writable(db)) return;
          if (db.one("SELECT 1 FROM dormant_drain LIMIT 1")) next(JOB_STEP_MS);
          else ctx.jobs.cancel(kind);
        }
      } catch (e) {
        console.warn("dormant_archive_deferred", String(e));
      } finally {
        if (kind === SEAL && db.memory) leaveLane(db.memory);
        else db.memory?.delete(WORKING);
        db.memory?.set("owner.archiveCooldown", Date.now() + 350);
      }
    })(),
  );
};
const purge = async (ctx: OwnerContext) => {
  const { db } = ctx,
    s = state(db);
  if (!s) return { pending: false };
  ctx.jobs.cancel(SEAL);
  ctx.jobs.cancel(ERASE);
  if (db.memory?.has(WORKING)) return { pending: true };
  if (!s.purging) {
    ctx.storage.transactionSync(() => {
      cancelStage(ctx);
      db.run("UPDATE dormant_state SET fence=fence+1,purging=1 WHERE id=1");
      queue(db, ctx.jobs, { kind: "owner", target: "", through: s.ticket });
    });
  }
  const progress = { progressed: !s.purging };
  if (await sweepDormant(ctx, progress)) return { pending: true, ...progress };
  if (db.one("SELECT 1 FROM history_deletions LIMIT 1")) return { pending: true, ...progress };
  const slots = db.all<{ slot: number; name: string }>("SELECT * FROM dormant_slots LIMIT 8");
  await parallel(slots, async ({ name, slot }) => {
    await stub(ctx, name).retire();
    db.run("DELETE FROM dormant_slots WHERE slot=? AND name=?", slot, name);
  });
  if (db.one("SELECT 1 FROM dormant_slots LIMIT 1")) return { pending: true, progressed: true };
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) throw retry();
  const page = await bucket.list({ prefix: identity(s).prefix, limit: 1000 });
  if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
  if (page.truncated) return { pending: true, progressed: progress.progressed || slots.length > 0 || page.objects.length > 0 };
  db.run("DELETE FROM dormant_recent WHERE thread IN (SELECT thread FROM dormant_recent LIMIT 1024)");
  if (db.one("SELECT 1 FROM dormant_recent LIMIT 1")) return { pending: true, progressed: true };
  db.run(
    "UPDATE dormant_state SET through=0,ticket=0,root=?,cursor=0,phase=0,max_rank=0,purging=0 WHERE id=1",
    crypto.randomUUID(),
  );
  ctx.jobs.cancel(ERASE);
  if (db.one("SELECT 1 FROM owner_state WHERE purge_mode='reset' AND closed=0"))
    ctx.jobs.schedule(SEAL, Date.now() + 60000, {}, { id: SEAL });
  return { pending: false };
};
export const dormantDomain = {
  name: "dormant",
  migrations: [READER],
  jobs: {
    [SEAL]: { run: (ctx) => work(ctx, SEAL), maxAttempts: Infinity },
    [ERASE]: { run: (ctx) => work(ctx, ERASE), maxAttempts: Infinity },
  },
  purge,
} satisfies OwnerDomain;
