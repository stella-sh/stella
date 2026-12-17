import { conversationName } from "../helper-host-name.js";
import { isCloudAgentHelperTool, type CloudAgentHelpersResponse } from "@stella/executor-cloud/cloud-agent-helpers-protocol";
import { releasingStub } from "../rpc-release.js";
import { log } from "./shared/keys.js";
import type { TurnRequest } from "./shared/types.js";

const reply = (body: CloudAgentHelpersResponse) => Response.json(body, { headers: { "cache-control": "no-store" } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const serveAgentHelpersRequest = async (
  env: Pick<Cloudflare.Env, "ORCHESTRATOR_SESSIONS">,
  turn: TurnRequest,
  body: Record<string, unknown>,
): Promise<Response> => {
  if (turn.agentRole === "orchestrator" || !turn.threadId) return reply({ ok: false, error: "Only a task starts helpers this way." });
  const conversationId = turn.conversationId ?? turn.originConversationId;
  if (!conversationId) return reply({ ok: false, error: "This task has no conversation to start helpers in." });
  const { name, callId, args } = body;
  if (typeof name !== "string" || !isCloudAgentHelperTool(name)) return reply({ ok: false, error: "That isn't a helper tool." });
  if (typeof callId !== "string" || !callId || callId.length > 512 || !isRecord(args)) {
    return reply({ ok: false, error: "That helper request could not be read. Try again." });
  }
  try {
    const result = await releasingStub(env.ORCHESTRATOR_SESSIONS.getByName(conversationName(conversationId))).taskHelperTool({
      ownerId: turn.ownerId,
      ownerGeneration: turn.ownerGeneration,
      conversationId,
      task: {
        threadId: turn.threadId,
        turnId: turn.turnId,
        attemptGeneration: turn.attemptGeneration ?? 1,
        depth: turn.agentDepth,
        ...(turn.parentThreadId ? { parentThreadId: turn.parentThreadId } : {}),
        label: turn.description?.trim() || "An agent",
        ...(turn.execution ? { execution: turn.execution } : {}),
      },
      callId,
      name,
      args,
    });
    return reply(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("error", "agent_helper_tool_failed", { threadId: turn.threadId, name, message });
    return reply({
      ok: false,
      error:
        name === "spawn_agent"
          ? "Stella's cloud couldn't be reached, so the agent may or may not have started. Look for it in history.threads() before starting it again."
          : "Stella's cloud couldn't be reached. Try again.",
    });
  }
};