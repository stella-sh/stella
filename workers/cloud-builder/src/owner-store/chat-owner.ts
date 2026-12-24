import { AGENT_LOG_OWNERSHIP_CONFLICT_REASON } from "@stella/contracts/backend/agent-logs";
import { releasingStub } from "../rpc-release.js";
import { RpcError } from "./errors.js";
import type { OwnerContext, OwnerDbReader } from "./registry.js";

const CHAT_ANSWER_MS = 5_000;

export const hasChatEntry = (db: OwnerDbReader, conversationId: string): boolean =>
  !!db.one("SELECT 1 FROM conversations WHERE conversation_id = ?", conversationId);

/** A chat's entry reaches the account after its first turn, so without one the chat itself says whose it is. */
export const assertOwnChat = async (ctx: OwnerContext, conversationId: string): Promise<void> => {
  const chat = await Promise.race([
    releasingStub(ctx.env.ORCHESTRATOR_SESSIONS.getByName(conversationId)).chatOwner(),
    scheduler.wait(CHAT_ANSWER_MS),
  ]).catch(() => undefined);
  if (!chat) throw new RpcError("UNAVAILABLE", "This chat can't be checked right now. It will retry shortly.");
  if (chat.ownerId && chat.ownerId !== ctx.ownerId) {
    console.warn("chat_write_refused_other_account");
    throw new RpcError("CONFLICT", "This chat belongs to another account, so nothing was saved here. Don't try again.", {
      reason: AGENT_LOG_OWNERSHIP_CONFLICT_REASON,
    });
  }
  if (chat.deleted) throw new RpcError("NOT_FOUND", "This conversation was deleted.");
  if (!chat.ownerId) throw new RpcError("UNAVAILABLE", "This chat hasn't reached your account yet. It will retry shortly.");
};
