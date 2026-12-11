import type { ActivitySnapshot } from "@stella/contracts/backend/activity";
import { applyTrace, createActivityDomain, readActivity as readStoredActivity } from "@stella/owner-store/domains/activity";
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
  applyTrace,
  deleteConversationActivity,
} from "@stella/owner-store/domains/activity";

export const readActivity = (db: OwnerDbReader, conversationId: string, now: number): ActivitySnapshot =>
  readStoredActivity(db, conversationId, now);

const baseActivityDomain = createActivityDomain<OwnerContext>();
const baseTraceCall = baseActivityDomain.calls["activity.trace"];
const baseTraceInternal = baseActivityDomain.internal["activity.trace"];
const baseActivityView = baseActivityDomain.views["activity.get"];
type TraceCallArgs = { conversationId: string; agentId: string; line?: string; lineAt?: number; times: number[] };
const baseTraceHandler = baseTraceCall.handler as (ctx: OwnerContext, args: TraceCallArgs) => ReturnType<typeof applyTrace>;

const ACTIVITY_PRIVATE_TRACE_PURGE_MIGRATION = {
  id: "activity.6-private-trace-purge",
  statements: ["DELETE FROM activity_trace WHERE substr(conversation_id, 1, 6) = 'local_'"],
};

export const activityDomain = {
  ...baseActivityDomain,
  migrations: [...baseActivityDomain.migrations, ACTIVITY_PRIVATE_TRACE_PURGE_MIGRATION],
  calls: {
    ...baseActivityDomain.calls,
    "activity.trace": {
      ...baseTraceCall,
      handler: ((ctx: OwnerContext, args: TraceCallArgs) => {
        refusePrivate(args.conversationId);
        return withWriteScope(ctx.db, [{ table: "activity_trace", keys: [`conv:${args.conversationId}`] }], () =>
          baseTraceHandler(ctx, args),
        );
      }) as never,
    },
  },
  internal: {
    ...baseActivityDomain.internal,
    "activity.trace": (ctx, args) => {
      const conversationId = typeof (args as { conversationId?: unknown } | null)?.conversationId === "string"
        ? (args as { conversationId: string }).conversationId
        : null;
      refusePrivate(conversationId);
      return conversationId
        ? withWriteScope(ctx.db, [{ table: "activity_trace", keys: [`conv:${conversationId}`] }], () =>
            baseTraceInternal(ctx, args),
          )
        : baseTraceInternal(ctx, args);
    },
  },
  views: {
    ...baseActivityDomain.views,
    "activity.get": {
      ...baseActivityView,
      tables: ["activity_trace"],
      clock: true,
      scopes: (args) => [{ table: "activity_trace", key: `conv:${args.conversationId}` }],
    },
  },
} satisfies OwnerDomain;
