import type { OwnerEvent } from "@stella/contracts/turn-plane/owner-events";
import {
  applyAgentThreadEvent,
  type AgentThreadEffects,
} from "./domains/agent-threads.js";
import { checkConversationReports } from "./domains/agent-reports.js";
import { applyConversationEvent } from "./domains/conversations.js";
import { noteAlwaysOnActivity } from "./domains/always-on.js";
import { noteMemoryActivity } from "./domains/memory-upkeep.js";
import { followScheduledRuns, noteMorningBriefInput } from "./domains/schedules.js";
import { noteUserTurn, userTurnSurface } from "./domains/presence.js";
import { noteRepeatedAskTurn } from "./domains/repeated-asks.js";
import type { OwnerContext } from "./registry.js";

const KIND_ORDER: Record<OwnerEvent["kind"], number> = {
  "conversation.created": 0,
  "turn.started": 1,
  "chat.message": 1,
  "thread.spawned": 2,
  "conversation.index": 3,
  "turn.event": 4,
  "thread.idle": 5,
  "thread.completed": 6,
  "conversation.deleted": 7,
};

export const applyOwnerEventsToStore = (
  ctx: Pick<OwnerContext, "db" | "jobs" | "now">,
  events: readonly OwnerEvent[],
  completed?: ReadonlyMap<string, number>,
): AgentThreadEffects => {
  const { db } = ctx;
  const effects: AgentThreadEffects = { cards: [] };
  const ordered = [...events].sort(
    (left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind],
  );
  for (const event of ordered) {
    switch (event.kind) {
      case "conversation.created":
      case "conversation.index":
      case "conversation.deleted":
        applyConversationEvent(ctx, event);
        break;
      case "turn.started":
        applyConversationEvent(ctx, event);
        applyAgentThreadEvent(db, event, effects, ctx.jobs);
        checkConversationReports(ctx, event.conversationId);
        noteUserTurn(ctx, event);
        noteRepeatedAskTurn(ctx, event);
        break;
      case "chat.message":
        noteRepeatedAskTurn(ctx, { turnKind: "chat", lane: "chat", source: event.source, createdAt: event.createdAt });
        break;
      case "turn.event":
        applyAgentThreadEvent(db, event, effects, ctx.jobs);
        break;
      case "thread.spawned":
      case "thread.idle":
      case "thread.completed":
        if (event.kind === 'thread.completed' && completed?.has(`owner-event:thread.completed:${event.key}`)) break;
        applyAgentThreadEvent(db, event, effects, ctx.jobs);
        break;
    }
  }
  if (ordered.some((event) => event.kind === "chat.message" || (event.kind === "turn.started" && userTurnSurface(event)))) {
    noteMorningBriefInput(ctx);
  }
  followScheduledRuns(ctx, ordered);
  if (ordered.some((event) => event.kind === "turn.started" || event.kind === "thread.completed")) {
    noteMemoryActivity(ctx);
    noteAlwaysOnActivity(ctx);
  }
  return effects;
};
