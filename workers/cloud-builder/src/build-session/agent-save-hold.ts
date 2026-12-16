import type { SandboxUnsavedHold } from "../sandbox-container.js";
import { conversationWorldName } from "../slack/scope.js";
import { turnSaveKey, worldName } from "../workspace.js";
import { agentExecutionMarkerKey } from "./shared/keys.js";
import type { AgentExecutionMarker, TurnRequest } from "./shared/types.js";

/** When this attempt's executor started: changes since then are the ones a turn that never saved may have left. */
export const agentStartedAt = async (
  storage: Pick<DurableObjectStorage, "get">,
  turn: TurnRequest,
): Promise<number | undefined> => {
  if (!Number.isSafeInteger(turn.attemptGeneration)) return undefined;
  const marker = await storage
    .get<AgentExecutionMarker>(agentExecutionMarkerKey(turn.turnId, turn.attemptGeneration!))
    .catch(() => undefined);
  return marker?.startedAt;
};

/**
 * What a sandbox needs to save, or hold and retry saving, the workspace of a turn whose executor did not save it.
 * Undefined for turns with nothing of their own to save (orchestrators, turns without a thread).
 */
export const agentSaveHold = async (
  host: { env: { DB?: D1Database } },
  turn: TurnRequest,
  reason: string,
): Promise<Omit<SandboxUnsavedHold, "sandboxId" | "holder"> | undefined> => {
  if (turn.agentRole === "orchestrator" || !turn.threadId || !Number.isSafeInteger(turn.attemptGeneration)) return undefined;
  const conversationId = turn.originConversationId ?? turn.conversationId;
  const world = await conversationWorldName(host.env, turn.ownerId, conversationId, worldName).catch(() => undefined);
  if (!world) return undefined;
  return {
    ownerId: turn.ownerId,
    ownerGeneration: turn.ownerGeneration,
    threadId: turn.threadId,
    worldName: world,
    view: turnSaveKey(turn),
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
    ...(conversationId ? { conversationId } : {}),
    worldError: reason,
  };
};

