import type { ActivitySnapshot, TaskStep, TaskTrace } from "@stella/contracts/backend/activity";
import { applyTrace, applySteps, createActivityDomain, getLiveTraceMap, readActivity as readStoredActivity, readLiveTraceEntry } from "@stella/owner-store/domains/activity";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { markDirtyTable, registerIncrementalView, withWriteScope, type FlushDelta } from "../store.js";
import { assertOwnChat, hasChatEntry } from "../chat-owner.js";
import { RpcError } from "../errors.js";

const refusePrivate = (conversationId: string | null | undefined): void => {
  if (conversationId?.startsWith("local_")) {
    throw new RpcError("BAD_REQUEST", "A chat kept on one computer keeps its activity there.", { reason: "conversation_local_to_device" });
  }
};

export {
  ACTIVITY_MIGRATION,
  applySteps,
  applyTrace,
  deleteConversationActivity,
} from "@stella/owner-store/domains/activity";

export const readActivity = (db: OwnerDbReader, conversationId: string, now: number): ActivitySnapshot =>
  readStoredActivity(db, conversationId, now);

const baseActivityDomain = createActivityDomain<OwnerContext>();
const baseActivityView = baseActivityDomain.views["activity.get"];

// Public calls have already parsed their arguments. The broker's internal calls run the same
// parsers inside the shared domain. Scope both paths to the conversation and keep local chats off cloud.
const scopedWrite = <A, R>(table: "activity_steps" | "activity_trace", write: (ctx: OwnerContext, args: A) => R) =>
  (ctx: OwnerContext, args: A): R => {
    const conversationId = (args as { conversationId?: unknown } | null)?.conversationId;
    if (typeof conversationId !== "string") return write(ctx, args);
    refusePrivate(conversationId);
    const agentId = (args as { agentId?: unknown } | null)?.agentId;
    const keys = typeof agentId === "string" && agentId.length > 0
      ? [`conv:${conversationId}`, `agent:${conversationId}:${agentId}`]
      : [`conv:${conversationId}`];
    return withWriteScope(ctx.db, [{ table, keys }], () => {
      const result = write(ctx, args);
      if (table === "activity_trace") markDirtyTable(ctx.db, table, keys);
      return result;
    });
  };

// A cloud task's own writes come with its chat's owner already settled; an app's come with whoever is signed in there.
const ownChatWrite = <A extends { conversationId: string }, R>(write: (ctx: OwnerContext, args: A) => R) =>
  async (ctx: OwnerContext, args: A) => {
    refusePrivate(args.conversationId);
    if (!hasChatEntry(ctx.db, args.conversationId)) await assertOwnChat(ctx, args.conversationId);
    return await write(ctx, args);
  };

const ACTIVITY_PRIVATE_TRACE_PURGE_MIGRATION = {
  id: "activity.6-private-trace-purge",
  statements: ["DELETE FROM activity_trace WHERE substr(conversation_id, 1, 6) = 'local_'"],
};

export const activityDomain = {
  ...baseActivityDomain,
  migrations: [...baseActivityDomain.migrations, ACTIVITY_PRIVATE_TRACE_PURGE_MIGRATION],
  calls: {
    ...baseActivityDomain.calls,
    "activity.steps": {
      ...baseActivityDomain.calls["activity.steps"],
      handler: ownChatWrite(scopedWrite("activity_steps", baseActivityDomain.calls["activity.steps"].handler as typeof applySteps)),
    },
    "activity.trace": {
      ...baseActivityDomain.calls["activity.trace"],
      handler: ownChatWrite(scopedWrite("activity_trace", baseActivityDomain.calls["activity.trace"].handler as typeof applyTrace)),
    },
  },
  internal: {
    ...baseActivityDomain.internal,
    "activity.steps": scopedWrite("activity_steps", baseActivityDomain.internal["activity.steps"]),
    "activity.trace": scopedWrite("activity_trace", baseActivityDomain.internal["activity.trace"]),
  },
  views: {
    ...baseActivityDomain.views,
    "activity.get": {
      ...baseActivityView,
      tables: ["activity_trace", "activity_steps"],
      clock: true,
      scopes: (args) => [
        { table: "activity_trace", key: `conv:${args.conversationId}` },
        { table: "activity_steps", key: `conv:${args.conversationId}` },
      ],
    },
  },
} satisfies OwnerDomain;

// Must match @stella/owner-store/domains/activity cutoffs and limits exactly.
const STEPS_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_STEP_ROWS = 60;
const TRACE_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_TRACE_ROWS = 60;

const parseJsonSafe = <T>(text: string | null | undefined, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

type CachedTraceRow = { agentId: string; trace: TaskTrace; updatedAt: number };
type CachedStepRow = { agentId: string; steps: TaskStep[]; updatedAt: number };

type IncrementalActivityState = {
  trace: Map<string, CachedTraceRow>;
  steps: Map<string, CachedStepRow>;
  traceCapped: boolean;
  stepsCapped: boolean;
};

const buildActivitySnapshot = (
  traceMap: Map<string, CachedTraceRow>,
  stepsMap: Map<string, CachedStepRow>,
): ActivitySnapshot => {
  const trace: ActivitySnapshot["trace"] = {};
  const sortedTrace = [...traceMap.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TRACE_ROWS);
  for (const row of sortedTrace) trace[row.agentId] = row.trace;

  const steps: ActivitySnapshot["steps"] = {};
  const sortedSteps = [...stepsMap.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_STEP_ROWS);
  for (const row of sortedSteps) steps[row.agentId] = { steps: row.steps, updatedAt: row.updatedAt };

  return { items: [], steps, trace, tasks: {} };
};

const extractDirtyAgents = (
  delta: FlushDelta,
  table: "activity_trace" | "activity_steps",
  conversationId: string,
): string[] | null => {
  const scopeKeys = delta.scopes.get(table);
  if (!scopeKeys) return null;
  const prefix = `agent:${conversationId}:`;
  const agents: string[] = [];
  for (const k of scopeKeys) {
    if (k.startsWith(prefix)) agents.push(k.slice(prefix.length));
  }
  return agents.length > 0 && agents.length <= 50 ? agents : null;
};

registerIncrementalView<{ conversationId: string }, ActivitySnapshot, IncrementalActivityState>(
  "activity.get",
  {
    init(ctx, args) {
      const now = ctx.now;
      const traceRows = ctx.db.all<{ agent_id: string; trace_json: string; updated_at: number }>(
        "SELECT agent_id, trace_json, updated_at FROM activity_trace WHERE conversation_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ?",
        args.conversationId,
        now - TRACE_KEEP_MS,
        MAX_TRACE_ROWS,
      );
      const trace = new Map<string, CachedTraceRow>();
      for (const row of traceRows) {
        const parsed = parseJsonSafe<TaskTrace | null>(row.trace_json, null);
        if (parsed) trace.set(row.agent_id, { agentId: row.agent_id, trace: parsed, updatedAt: row.updated_at });
      }
      const liveConv = getLiveTraceMap(ctx.db)?.get(args.conversationId);
      if (liveConv) {
        for (const [agentId, entry] of liveConv) {
          if (entry.updatedAt <= now - TRACE_KEEP_MS) continue;
          const prev = trace.get(agentId);
          if (!prev || entry.updatedAt >= prev.updatedAt) {
            trace.set(agentId, { agentId, trace: entry.trace, updatedAt: entry.updatedAt });
          }
        }
      }
      const stepRows = ctx.db.all<{ agent_id: string; steps_json: string; updated_at: number }>(
        "SELECT agent_id, steps_json, updated_at FROM activity_steps WHERE conversation_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ?",
        args.conversationId,
        now - STEPS_KEEP_MS,
        MAX_STEP_ROWS,
      );
      const steps = new Map<string, CachedStepRow>();
      for (const row of stepRows) {
        steps.set(row.agent_id, {
          agentId: row.agent_id,
          steps: parseJsonSafe<TaskStep[]>(row.steps_json, []),
          updatedAt: row.updated_at,
        });
      }
      const state: IncrementalActivityState = {
        trace,
        steps,
        traceCapped: traceRows.length >= MAX_TRACE_ROWS,
        stepsCapped: stepRows.length >= MAX_STEP_ROWS,
      };
      return { value: buildActivitySnapshot(trace, steps), state };
    },
    apply(ctx, args, prev, delta) {
      if (delta.written === null) return null;
      const now = ctx.now;
      const nextTrace = new Map(prev.trace);
      const nextSteps = new Map(prev.steps);
      let traceCapped = prev.traceCapped;
      let stepsCapped = prev.stepsCapped;

      if (delta.written.has("activity_trace")) {
        const dirtyAgents = extractDirtyAgents(delta, "activity_trace", args.conversationId);
        if (dirtyAgents === null) return null;
        const missingFromMemory: string[] = [];
        for (const agentId of dirtyAgents) {
          const live = readLiveTraceEntry(ctx.db, args.conversationId, agentId, now);
          if (live) {
            nextTrace.set(agentId, { agentId, trace: live.trace, updatedAt: live.updatedAt });
          } else {
            missingFromMemory.push(agentId);
          }
        }
        if (missingFromMemory.length > 0) {
          const placeholders = missingFromMemory.map(() => "?").join(", "); // sql-binds: missingFromMemory bounded to <= 50 by extractDirtyAgents
          const found = new Set<string>();
          for (const row of ctx.db.all<{ agent_id: string; trace_json: string; updated_at: number }>(
            `SELECT agent_id, trace_json, updated_at FROM activity_trace WHERE conversation_id = ? AND agent_id IN (${placeholders})`,
            args.conversationId,
            ...missingFromMemory,
          )) {
            found.add(row.agent_id);
            const parsed = row.updated_at > now - TRACE_KEEP_MS ? parseJsonSafe<TaskTrace | null>(row.trace_json, null) : null;
            if (parsed) {
              nextTrace.set(row.agent_id, { agentId: row.agent_id, trace: parsed, updatedAt: row.updated_at });
            } else if (nextTrace.delete(row.agent_id) && prev.traceCapped) {
              return null;
            }
          }
          for (const a of missingFromMemory) {
            if (!found.has(a) && nextTrace.delete(a) && prev.traceCapped) return null;
          }
        }
      }

      if (delta.written.has("activity_steps")) {
        const dirtyAgents = extractDirtyAgents(delta, "activity_steps", args.conversationId);
        if (dirtyAgents === null) return null;
        const placeholders = dirtyAgents.map(() => "?").join(", "); // sql-binds: dirtyAgents bounded to <= 50 by extractDirtyAgents
        const found = new Set<string>();
        for (const row of ctx.db.all<{ agent_id: string; steps_json: string; updated_at: number }>(
          `SELECT agent_id, steps_json, updated_at FROM activity_steps WHERE conversation_id = ? AND agent_id IN (${placeholders})`,
          args.conversationId,
          ...dirtyAgents,
        )) {
          found.add(row.agent_id);
          if (row.updated_at > now - STEPS_KEEP_MS) {
            nextSteps.set(row.agent_id, {
              agentId: row.agent_id,
              steps: parseJsonSafe<TaskStep[]>(row.steps_json, []),
              updatedAt: row.updated_at,
            });
          } else if (nextSteps.delete(row.agent_id) && prev.stepsCapped) {
            return null;
          }
        }
        for (const a of dirtyAgents) {
          if (!found.has(a) && nextSteps.delete(a) && prev.stepsCapped) return null;
        }
      }

      // Prune expired entries; if pruning drops a row while capped, fall back to full read.
      for (const [agentId, row] of nextTrace) {
        if (row.updatedAt <= now - TRACE_KEEP_MS) {
          if (prev.traceCapped) return null;
          nextTrace.delete(agentId);
        }
      }
      for (const [agentId, row] of nextSteps) {
        if (row.updatedAt <= now - STEPS_KEEP_MS) {
          if (prev.stepsCapped) return null;
          nextSteps.delete(agentId);
        }
      }

      const sortedTrace = [...nextTrace.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TRACE_ROWS);
      const sortedSteps = [...nextSteps.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_STEP_ROWS);
      traceCapped = traceCapped || sortedTrace.length >= MAX_TRACE_ROWS;
      stepsCapped = stepsCapped || sortedSteps.length >= MAX_STEP_ROWS;

      const trimmedTrace = new Map(sortedTrace.map((r) => [r.agentId, r]));
      const trimmedSteps = new Map(sortedSteps.map((r) => [r.agentId, r]));
      return {
        value: buildActivitySnapshot(trimmedTrace, trimmedSteps),
        state: { trace: trimmedTrace, steps: trimmedSteps, traceCapped, stepsCapped },
      };
    },
  },
);
