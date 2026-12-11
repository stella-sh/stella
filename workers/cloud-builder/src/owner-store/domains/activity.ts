// The account's activity (`@stella/owner-store/domains/activity`, shared with a computer's own
// store): in the cloud it also says what the account knows of the tasks with checklists.
import type { ActivitySnapshot, ActivityTaskStatus } from "@stella/contracts/backend/activity";
import { applySteps, createActivityDomain, readActivity as readStoredActivity, type ActivityTaskSource } from "@stella/owner-store/domains/activity";
import { isPlacementThreadId, placementRemoteThreadAgentId } from "@stella/contracts/placement-thread-id";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { withWriteScope } from "../store.js";
import { endedWaiting, resultTextOf } from "./agent-reports.js";

export {
  ACTIVITY_MIGRATION,
  applySteps,
  deleteConversationActivity,
} from "@stella/owner-store/domains/activity";

/** How much of a finished task's first report line the activity list keeps. */
const RESULT_LINE_MAX_CHARS = 200;

type ThreadRow = { thread_id: string; description: string; status: string; result_json: string | null; updated_at: number };

const taskStatus = (row: ThreadRow): ActivityTaskStatus => {
  // A task whose turn ended waiting (on its helpers, a reply or a device) is still at work.
  const status: ActivityTaskStatus["status"] = endedWaiting(row)
    ? "waiting"
    : row.status === "completed" || row.status === "failed" || row.status === "canceled"
      ? row.status
      : row.status === "running"
        ? "running"
        : "waiting";
  const result = status === "completed" ? resultTextOf(row.result_json).split(/\r?\n/u).find((line) => line.trim())?.trim().slice(0, RESULT_LINE_MAX_CHARS + 1) : undefined;
  return {
    status,
    ...(row.description ? { title: row.description.slice(0, 80) } : {}),
    ...(result ? { result } : {}),
    ...(status === "completed" || status === "failed" || status === "canceled" ? { finishedAt: row.updated_at } : {}),
  };
};

const THREAD_COLUMNS = "thread_id, description, status, result_json, updated_at";
const NON_TERMINAL = new Set<ActivityTaskStatus["status"]>(["running", "waiting"]);

/**
 * When a task last reported (its attempts each report once, when they end). Point lookup on
 * `agent_report_outbox_thread` avoids SQLite's ephemeral IN-list rowsRead overhead; memoized per call.
 */
const lastReportAt = (db: OwnerDbReader, threadId: string): number | undefined =>
  db.one<{ at: number | null }>("SELECT MAX(created_at) AS at FROM agent_report_outbox WHERE thread_id = ? AND kind = 'report'", threadId)?.at ?? undefined;

/**
 * What the account knows of the tasks the checklists name, by thread id or its device alias. Each is
 * read by its id, however long ago it ran or however many tasks the chat had since.
 */
const readTasks = (db: OwnerDbReader, conversationId: string, wanted: ReadonlySet<string>): ActivitySnapshot["tasks"] => {
  const tasks: ActivitySnapshot["tasks"] = {};
  if (wanted.size === 0) return tasks;
  const reportedCache = new Map<string, number | undefined>();
  const add = (key: string, row: ThreadRow) => {
    const status = taskStatus(row);
    let reportedAt: number | undefined;
    if (NON_TERMINAL.has(status.status)) {
      if (reportedCache.has(row.thread_id)) {
        reportedAt = reportedCache.get(row.thread_id);
      } else {
        reportedAt = lastReportAt(db, row.thread_id);
        reportedCache.set(row.thread_id, reportedAt);
      }
    }
    tasks[key] = reportedAt === undefined ? status : { ...status, reportedAt };
  };
  for (const id of wanted) {
    if (isPlacementThreadId(id)) continue;
    const row = db.one<ThreadRow>(`SELECT ${THREAD_COLUMNS} FROM agent_threads WHERE thread_id = ?`, id);
    if (row) add(row.thread_id, row);
  }
  const aliases = new Set([...wanted].filter(isPlacementThreadId));
  if (aliases.size > 0) {
    // Scan only thread_id via the covering index first so we avoid reading large result_json blobs
    // for unrelated historical computer tasks; then fetch full columns only for matched ids.
    for (const row of db.all<{ thread_id: string }>(
      "SELECT thread_id FROM agent_threads WHERE conversation_id = ? AND executor_device_id IS NOT NULL",
      conversationId,
    )) {
      const alias = placementRemoteThreadAgentId(row.thread_id);
      if (!aliases.has(alias)) continue;
      const full = db.one<ThreadRow>(`SELECT ${THREAD_COLUMNS} FROM agent_threads WHERE thread_id = ?`, row.thread_id);
      if (full) add(alias, full);
      aliases.delete(alias);
      if (aliases.size === 0) break;
    }
  }
  return tasks;
};

const accountTasks: ActivityTaskSource = { tasks: readTasks };

export const readActivity = (db: OwnerDbReader, conversationId: string, now: number): ActivitySnapshot =>
  readStoredActivity(db, conversationId, now, accountTasks);

const baseActivityDomain = createActivityDomain<OwnerContext>(accountTasks);
const baseStepsCall = baseActivityDomain.calls["activity.steps"];
const baseStepsInternal = baseActivityDomain.internal["activity.steps"];
const baseActivityView = baseActivityDomain.views["activity.get"];
const baseStepsHandler = baseStepsCall.handler as (ctx: OwnerContext, args: { conversationId: string; agentId: string; ops: unknown[] }) => ReturnType<typeof applySteps>;

export const activityDomain = {
  ...baseActivityDomain,
  calls: {
    ...baseActivityDomain.calls,
    "activity.steps": {
      ...baseStepsCall,
      handler: ((ctx: OwnerContext, args: { conversationId: string; agentId: string; ops: unknown[] }) =>
        withWriteScope(ctx.db, [{ table: "activity_steps", keys: [`conv:${args.conversationId}`] }], () =>
          baseStepsHandler(ctx, args),
        )) as never,
    },
  },
  internal: {
    ...baseActivityDomain.internal,
    "activity.steps": (ctx, args) => {
      const conversationId = typeof (args as { conversationId?: unknown } | null)?.conversationId === "string"
        ? (args as { conversationId: string }).conversationId
        : null;
      return conversationId
        ? withWriteScope(ctx.db, [{ table: "activity_steps", keys: [`conv:${conversationId}`] }], () =>
            baseStepsInternal(ctx, args),
          )
        : baseStepsInternal(ctx, args);
    },
  },
  views: {
    ...baseActivityDomain.views,
    "activity.get": {
      ...baseActivityView,
      tables: ["activity_steps", "agent_threads", "agent_report_outbox"],
      clock: true,
      scopes: (args) => [{ table: "activity_steps", key: `conv:${args.conversationId}` }],
    },
  },
} satisfies OwnerDomain;
