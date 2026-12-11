// A conversation's activity (`@stella/contracts/backend/activity`): each task's step checklist
// (`activity.steps`, from a task's `steps` tool or Claude Code's own task tools). Devices watch
// `activity.get`. Shared by the account's cloud store, which also says what it knows of those
// tasks, and a computer's own store when no one is signed in, whose UI overlays its own tasks.
// The conversation board this domain also kept is gone: `activity.board` answers apps from before
// its removal and stores nothing, and its old rows were cleared.
import {
  applyStepOps,
  LEGACY_BOARD_REMOVED,
  STEP_LIMITS,
  type ActivitySnapshot,
  type LegacyBoardOpResult,
  type TaskStep,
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

/** `activity.get` reads a chat's newest checklists in time order instead of every checklist the chat kept. */
export const ACTIVITY_STEPS_RECENT_MIGRATION = {
  id: "activity.3-steps-recent",
  statements: ["CREATE INDEX IF NOT EXISTS activity_steps_recent ON activity_steps (conversation_id, updated_at DESC)"],
};

/**
 * The board is gone: its topics are cleared. The table stays (empty, never read) so a store
 * rolled back to code from before the removal still opens.
 */
export const ACTIVITY_BOARD_REMOVED_MIGRATION = {
  id: "activity.4-board-removed",
  statements: ["DELETE FROM activity_boards"],
};

const CONVERSATION_PATTERN = /^[\w.:-]{1,160}$/u;
const STEPS_RATE = { count: 600, windowMs: 60_000 };
/** Checklists of tasks this old are no longer shown or kept. */
const STEPS_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_STEP_ROWS = 60;
/** The most ops an old app's board call is answered for. */
const LEGACY_BOARD_MAX_OPS = 20;

const conversationArg = string({ min: 1, max: 160, pattern: CONVERSATION_PATTERN });

export const parseJson = <T>(text: string | null | undefined, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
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

/** What a store knows of the tasks with checklists: their status. */
export type ActivityTaskSource = {
  tasks(db: OwnerDbReader, conversationId: string, wanted: ReadonlySet<string>): ActivitySnapshot["tasks"];
};

const NO_TASKS: ActivityTaskSource = { tasks: () => ({}) };

export const readActivity = (
  db: OwnerDbReader,
  conversationId: string,
  now: number,
  source: ActivityTaskSource = NO_TASKS,
): ActivitySnapshot => {
  const steps = readSteps(db, conversationId, now);
  return { items: [], steps, tasks: source.tasks(db, conversationId, new Set(Object.keys(steps))) };
};

/** An old app's `board` call (its orchestrator's tool, a person's Dismiss): nothing is kept. */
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

/** Forgets a deleted conversation's checklists. */
export const deleteConversationActivity = (db: OwnerDb, conversationId: string): void => {
  db.run("DELETE FROM activity_steps WHERE conversation_id = ?", conversationId);
};

/** The activity domain, with what this store knows of the tasks. */
export const createActivityDomain = <C extends OwnerCoreContext = OwnerCoreContext, V extends OwnerCoreViewContext = OwnerCoreViewContext>(
  source: ActivityTaskSource = NO_TASKS,
) =>
  ({
    name: "activity",
    migrations: [ACTIVITY_MIGRATION, ACTIVITY_BOARD_IDS_MIGRATION, ACTIVITY_STEPS_RECENT_MIGRATION, ACTIVITY_BOARD_REMOVED_MIGRATION],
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
    },
    views: {
      "activity.get": {
        parse: object({ conversationId: conversationArg }),
        read: (ctx, args) => readActivity(ctx.db, args.conversationId, ctx.now, source),
      },
    },
    internal: {
      // A cloud task's `steps` tool (turn broker).
      "activity.steps": (ctx: C, args: unknown) => stepsLimited(ctx, stepsArgs(args) as StepsArgs),
    },
    purge: (ctx: C) => {
      ctx.db.run("DELETE FROM activity_steps");
      return { pending: false };
    },
  }) satisfies CoreDomain<C, V>;
