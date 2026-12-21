import {
  addTraceTimes,
  applyStepOps,
  STEP_LIMITS,
  type TaskStep,
  LEGACY_BOARD_REMOVED,
  plainLine,
  TRACE_LIMITS,
  type ActivitySnapshot,
  type LegacyBoardOpResult,
  type TaskTrace,
} from "@stella/contracts/backend/activity";
import { array, json, number, object, optional, string } from "../args.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { CoreDomain, OwnerCoreContext, OwnerCoreViewContext, OwnerDb, OwnerDbReader } from "../core.js";

export const ACTIVITY_MIGRATION = {
  id: "activity.1-init",
  statements: [
    `CREATE TABLE activity_boards (
       conversation_id TEXT PRIMARY KEY,
       items_json TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE activity_steps (
       conversation_id TEXT NOT NULL,
       agent_id TEXT NOT NULL,
       steps_json TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (conversation_id, agent_id)
     )`,
  ],
};

export const ACTIVITY_BOARD_IDS_MIGRATION = {
  id: "activity.2-board-id-high-water",
  statements: ["ALTER TABLE activity_boards ADD COLUMN id_high INTEGER NOT NULL DEFAULT 0"],
};

export const ACTIVITY_STEPS_RECENT_MIGRATION = {
  id: "activity.3-steps-recent",
  statements: ["CREATE INDEX IF NOT EXISTS activity_steps_recent ON activity_steps (conversation_id, updated_at DESC)"],
};

export const ACTIVITY_BOARD_REMOVED_MIGRATION = {
  id: "activity.4-board-removed",
  statements: ["DELETE FROM activity_boards"],
};

export const ACTIVITY_TRACE_MIGRATION = {
  id: "activity.5-trace",
  statements: [
    "DELETE FROM activity_steps",
    `CREATE TABLE activity_trace (
       conversation_id TEXT NOT NULL,
       agent_id TEXT NOT NULL,
       trace_json TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (conversation_id, agent_id)
     )`,
    "CREATE INDEX activity_trace_recent ON activity_trace (conversation_id, updated_at DESC)",
    "CREATE INDEX activity_trace_age ON activity_trace (updated_at)",
  ],
};

const CONVERSATION_PATTERN = /^[\w.:-]{1,160}$/u;
const STEPS_RATE = { count: 600, windowMs: 60_000 };
/** Checklists of tasks this old are no longer shown or kept. */
const STEPS_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_STEP_ROWS = 60;
const TRACE_RATE = { count: 300, windowMs: 60_000 };
const TRACE_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_TRACE_ROWS = 60;
const TRACE_PERSIST_MS = 30_000;
const TRACE_PRUNE_MS = 10 * 60_000;
const TRACE_MEM_KEY = "activity.trace.mem";
const TRACE_PRUNE_AT_KEY = "activity.trace.prunedAt";
const LEGACY_BOARD_MAX_OPS = 20;

export type LiveTraceEntry = {
  trace: TaskTrace;
  updatedAt: number;
  persistedAt: number;
};

type TraceMemoryMap = Map<string, Map<string, LiveTraceEntry>>;

export const getLiveTraceMap = (db: OwnerDbReader): TraceMemoryMap | undefined =>
  (db as { memory?: Map<string, unknown> }).memory?.get(TRACE_MEM_KEY) as TraceMemoryMap | undefined;

const ensureLiveTraceMap = (db: OwnerDb): TraceMemoryMap | undefined => {
  if (!db.memory) return undefined;
  let map = db.memory.get(TRACE_MEM_KEY) as TraceMemoryMap | undefined;
  if (!map) {
    map = new Map();
    db.memory.set(TRACE_MEM_KEY, map);
  }
  return map;
};

export const readLiveTraceEntry = (
  db: OwnerDbReader,
  conversationId: string,
  agentId: string,
  now: number,
): LiveTraceEntry | undefined => {
  const entry = getLiveTraceMap(db)?.get(conversationId)?.get(agentId);
  if (!entry || entry.updatedAt <= now - TRACE_KEEP_MS) return undefined;
  return entry;
};

const conversationArg = string({ min: 1, max: 160, pattern: CONVERSATION_PATTERN });

export const parseJson = <T>(text: string | null | undefined, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

const readTrace = (db: OwnerDbReader, conversationId: string, now: number): ActivitySnapshot["trace"] => {
  const cutoff = now - TRACE_KEEP_MS;
  const merged = new Map<string, { trace: TaskTrace; updatedAt: number }>();
  for (const row of db.all<{ agent_id: string; trace_json: string; updated_at: number }>(
    "SELECT agent_id, trace_json, updated_at FROM activity_trace WHERE conversation_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ?",
    conversationId,
    cutoff,
    MAX_TRACE_ROWS,
  )) {
    const parsed = parseJson<TaskTrace | null>(row.trace_json, null);
    if (parsed) merged.set(row.agent_id, { trace: parsed, updatedAt: row.updated_at });
  }
  const liveConv = getLiveTraceMap(db)?.get(conversationId);
  if (liveConv) {
    for (const [agentId, entry] of liveConv) {
      if (entry.updatedAt <= cutoff) continue;
      const prev = merged.get(agentId);
      if (!prev || entry.updatedAt >= prev.updatedAt) {
        merged.set(agentId, { trace: entry.trace, updatedAt: entry.updatedAt });
      }
    }
  }
  const trace: ActivitySnapshot["trace"] = {};
  for (const [agentId, row] of [...merged.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_TRACE_ROWS)) {
    trace[agentId] = row.trace;
  }
  return trace;
};

const readSteps = (db: OwnerDbReader, conversationId: string, now: number): ActivitySnapshot["steps"] => {
  const steps: ActivitySnapshot["steps"] = {};
  for (const row of db.all<{ agent_id: string; steps_json: string; updated_at: number }>(
    "SELECT agent_id, steps_json, updated_at FROM activity_steps WHERE conversation_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ?",
    conversationId,
    now - STEPS_KEEP_MS,
    MAX_STEP_ROWS,
  )) {
    steps[row.agent_id] = { steps: parseJson<TaskStep[]>(row.steps_json, []), updatedAt: row.updated_at };
  }
  return steps;
};

// Task state comes from the thread ledger. Avoid a second read of every thread and report
// for every trace tick; only the checklists and tool trace live here.
export const readActivity = (db: OwnerDbReader, conversationId: string, now: number): ActivitySnapshot => ({
  items: [],
  steps: readSteps(db, conversationId, now),
  trace: readTrace(db, conversationId, now),
  tasks: {},
});

export const legacyBoard = (args: { ops: unknown[] }): { results: LegacyBoardOpResult[]; items: readonly never[] } => ({
  results: args.ops.slice(0, LEGACY_BOARD_MAX_OPS).map((op) => {
    const id = op && typeof op === "object" && typeof (op as { id?: unknown }).id === "string" ? (op as { id: string }).id : undefined;
    return { ...(id ? { id } : {}), ok: false as const, error: LEGACY_BOARD_REMOVED };
  }),
  items: [],
});

export const applySteps = (
  ctx: OwnerCoreContext,
  args: { conversationId: string; agentId: string; ops: unknown[] },
): { steps: TaskStep[] } => {
  const current = parseJson<TaskStep[]>(
    ctx.db.one<{ steps_json: string }>(
      "SELECT steps_json FROM activity_steps WHERE conversation_id = ? AND agent_id = ?",
      args.conversationId,
      args.agentId,
    )?.steps_json,
    [],
  );
  const steps = applyStepOps(current, args.ops);
  const text = JSON.stringify(steps);
  if (text !== JSON.stringify(current)) {
    ctx.db.run(
      `INSERT INTO activity_steps (conversation_id, agent_id, steps_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (conversation_id, agent_id) DO UPDATE SET steps_json = excluded.steps_json, updated_at = excluded.updated_at`,
      args.conversationId,
      args.agentId,
      text,
      ctx.now,
    );
    ctx.db.run("DELETE FROM activity_steps WHERE updated_at < ?", ctx.now - STEPS_KEEP_MS);
  }
  return { steps };
};

export const applyTrace = (
  ctx: OwnerCoreContext,
  args: { conversationId: string; agentId: string; line?: string; lineAt?: number; times: number[] },
): { ok: true } => {
  const liveMap = ensureLiveTraceMap(ctx.db);
  let convMap = liveMap?.get(args.conversationId);
  const cached = convMap?.get(args.agentId);
  const current = cached
    ? cached.trace
    : parseJson<TaskTrace | null>(
        ctx.db.one<{ trace_json: string }>(
          "SELECT trace_json FROM activity_trace WHERE conversation_id = ? AND agent_id = ?",
          args.conversationId,
          args.agentId,
        )?.trace_json,
        null,
      );
  const line = args.line === undefined ? undefined : plainLine(args.line).slice(0, TRACE_LIMITS.maxLineChars);
  const lineAt = Math.min(args.lineAt ?? ctx.now, ctx.now);
  const newer = line !== undefined && line !== "" && !(current?.lineAt !== undefined && lineAt < current.lineAt);
  const next: TaskTrace = {
    ...(newer ? { line, lineAt } : current?.line ? { line: current.line, ...(current.lineAt ? { lineAt: current.lineAt } : {}) } : {}),
    ...addTraceTimes(current ?? undefined, args.times, ctx.now),
  };
  const shouldPersist = !liveMap || !cached || ctx.now - cached.persistedAt >= TRACE_PERSIST_MS;
  if (liveMap) {
    if (!convMap) {
      if (liveMap.size >= 64) liveMap.clear();
      convMap = new Map();
      liveMap.set(args.conversationId, convMap);
    }
    if (convMap.size >= MAX_TRACE_ROWS * 2 && !convMap.has(args.agentId)) {
      const oldestKey = convMap.keys().next().value;
      if (oldestKey !== undefined) convMap.delete(oldestKey);
    }
    convMap.set(args.agentId, {
      trace: next,
      updatedAt: ctx.now,
      persistedAt: shouldPersist ? ctx.now : cached!.persistedAt,
    });
  }
  if (shouldPersist) {
    ctx.db.run(
      `INSERT INTO activity_trace (conversation_id, agent_id, trace_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (conversation_id, agent_id) DO UPDATE SET trace_json = excluded.trace_json, updated_at = excluded.updated_at`,
      args.conversationId,
      args.agentId,
      JSON.stringify(next),
      ctx.now,
    );
    const lastPruned = ctx.db.memory?.get(TRACE_PRUNE_AT_KEY);
    if (typeof lastPruned !== "number" || ctx.now - lastPruned >= TRACE_PRUNE_MS) {
      ctx.db.run("DELETE FROM activity_trace WHERE updated_at < ?", ctx.now - TRACE_KEEP_MS);
      ctx.db.memory?.set(TRACE_PRUNE_AT_KEY, ctx.now);
    }
  }
  return { ok: true };
};

const legacyBoardArgs = object({
  conversationId: conversationArg,
  ops: array(json({ maxBytes: 4096 }), { max: LEGACY_BOARD_MAX_OPS }),
  defaultSeq: optional(number({ int: true, min: 0 })),
});

const stepsArgs = object({
  conversationId: conversationArg,
  agentId: string({ min: 1, max: 200 }),
  ops: array(json({ maxBytes: 8192 }), { max: STEP_LIMITS.maxOpsPerCall }),
});

type StepsArgs = { conversationId: string; agentId: string; ops: unknown[] };

const stepsLimited = (ctx: OwnerCoreContext, args: StepsArgs) => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "activity.steps", STEPS_RATE, "Steps were updated too often. Please wait a moment.");
  return applySteps(ctx, args);
};

const traceArgs = object({
  conversationId: conversationArg,
  agentId: string({ min: 1, max: 200 }),
  line: optional(string({ min: 0, max: 400 })),
  lineAt: optional(number({ min: 0 })),
  times: array(number({ min: 0 }), { max: TRACE_LIMITS.maxTimesPerCall }),
});

type TraceArgs = { conversationId: string; agentId: string; line?: string; lineAt?: number; times: number[] };

const traceLimited = (ctx: OwnerCoreContext, args: TraceArgs) => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "activity.trace", TRACE_RATE, "Activity was updated too often. Please wait a moment.");
  return applyTrace(ctx, args);
};

export const deleteConversationActivity = (db: OwnerDb, conversationId: string): void => {
  getLiveTraceMap(db)?.delete(conversationId);
  db.run("DELETE FROM activity_steps WHERE conversation_id = ?", conversationId);
  db.run("DELETE FROM activity_trace WHERE conversation_id = ?", conversationId);
};

export const createActivityDomain = <C extends OwnerCoreContext = OwnerCoreContext, V extends OwnerCoreViewContext = OwnerCoreViewContext>() =>
  ({
    name: "activity",
    migrations: [ACTIVITY_MIGRATION, ACTIVITY_BOARD_IDS_MIGRATION, ACTIVITY_STEPS_RECENT_MIGRATION, ACTIVITY_BOARD_REMOVED_MIGRATION, ACTIVITY_TRACE_MIGRATION],
    calls: {
      "activity.board": {
        scope: "owner",
        parse: legacyBoardArgs as never,
        handler: ((_ctx: C, args: { ops: unknown[] }) => legacyBoard(args)) as never,
      },
      "activity.steps": {
        scope: "owner",
        parse: stepsArgs as never,
        handler: stepsLimited as never,
      },
      "activity.trace": {
        scope: "owner",
        parse: traceArgs as never,
        handler: traceLimited as never,
      },
    },
    views: {
      "activity.get": {
        parse: object({ conversationId: conversationArg }),
        read: (ctx, args) => readActivity(ctx.db, args.conversationId, ctx.now),
      },
    },
    internal: {
      "activity.steps": (ctx: C, args: unknown) => stepsLimited(ctx, stepsArgs(args) as StepsArgs),
      "activity.trace": (ctx: C, args: unknown) => traceLimited(ctx, traceArgs(args) as TraceArgs),
    },
    purge: (ctx: C) => {
      getLiveTraceMap(ctx.db)?.clear();
      ctx.db.run("DELETE FROM activity_steps");
      ctx.db.run("DELETE FROM activity_trace");
      return { pending: false };
    },
  }) satisfies CoreDomain<C, V>;
