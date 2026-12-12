import type { ActivitySnapshot } from "@stella/contracts/backend/activity";
import { applyTrace, applySteps, createActivityDomain, readActivity as readStoredActivity } from "@stella/owner-store/domains/activity";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { withWriteScope } from "../store.js";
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
    return withWriteScope(ctx.db, [{ table, keys: [`conv:${conversationId}`] }], () => write(ctx, args));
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
      handler: scopedWrite("activity_steps", baseActivityDomain.calls["activity.steps"].handler as typeof applySteps),
    },
    "activity.trace": {
      ...baseActivityDomain.calls["activity.trace"],
      handler: scopedWrite("activity_trace", baseActivityDomain.calls["activity.trace"].handler as typeof applyTrace),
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
