import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { AgentTaskMessageResult, AgentTaskWakersResult } from "@stella/contracts/backend/agent-threads";
import type { CloudAgentMessageResponse } from "@stella/executor-cloud/cloud-agent-message-protocol";
import { sha256Hex } from "../hash.js";
import { ownerGateStub } from "../rpc-release.js";
import type { TurnRequest } from "./shared/types.js";

const reply = (body: CloudAgentMessageResponse) => Response.json(body, { headers: { "cache-control": "no-store" } });

export const serveAgentMessageRequest = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES">,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "turnId" | "attemptGeneration" | "threadId" | "agentRole">,
  body: Record<string, unknown>,
): Promise<Response> => {
  if (turn.agentRole === "orchestrator" || !turn.threadId) return reply({ ok: false, error: "Only an agent sends messages this way." });
  if (body.wakers === true) {
    const teammates = Array.isArray(body.teammates)
      ? body.teammates.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256).slice(0, 16)
      : [];
    const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
      name: "agentThreads.taskWakers",
      args: { ownerGeneration: turn.ownerGeneration, threadId: turn.threadId, teammates, turnId: turn.turnId },
      ownerGeneration: turn.ownerGeneration,
    })) as RpcResponse<AgentTaskWakersResult>;
    if (!response.ok) return reply({ ok: false, error: response.error.message });
    return reply({
      ok: true,
      text: "",
      starter: false,
      wakers: response.value.wakers,
      ...(response.value.startedWork ? { startedWork: true as const } : {}),
      ...(response.value.owedHelpers ? { owedHelpers: true as const } : {}),
      ...(response.value.owesStarter ? { owesStarter: true as const } : {}),
    });
  }
  if (Array.isArray(body.admitted)) {
    const messageIds = body.admitted
      .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256)
      .slice(0, 200);
    if (!Number.isSafeInteger(turn.attemptGeneration)) return reply({ ok: false, error: "This turn has no attempt." });
    const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
      name: "agentThreads.admitted",
      args: { threadId: turn.threadId, attemptGeneration: turn.attemptGeneration, messageIds },
      ownerGeneration: turn.ownerGeneration,
    })) as RpcResponse<{ admitted: number }>;
    if (!response.ok) return reply({ ok: false, error: response.error.message });
    return reply({ ok: true, text: "", starter: false });
  }
  const to = typeof body.to === "string" ? body.to.trim() : "";
  const callId = typeof body.callId === "string" ? body.callId : "";
  const done = body.done === true;
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!to || !callId || (!done && !message)) return reply({ ok: false, error: "Pass thread_id and message." });
  const messageId = `cloud-msg:${(await sha256Hex(`${turn.threadId}\0${turn.turnId}\0${turn.attemptGeneration ?? 1}\0${callId}`)).slice(0, 48)}`;
  const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
    name: "agentThreads.taskMessage",
    args: {
      ownerGeneration: turn.ownerGeneration,
      threadId: turn.threadId,
      messageId,
      to,
      ...(done ? { done: true } : { text: message }),
      ...(turn.turnId ? { turnId: turn.turnId } : {}),
      ...(Array.isArray(body.consumed)
        ? {
            consumed: body.consumed
              .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256)
              .slice(-200),
          }
        : {}),
    },
    ownerGeneration: turn.ownerGeneration,
  })) as RpcResponse<AgentTaskMessageResult>;
  if (!response.ok) return reply({ ok: false, error: response.error.message });
  return reply({ ok: true, text: response.value.text, starter: response.value.starter });
};
