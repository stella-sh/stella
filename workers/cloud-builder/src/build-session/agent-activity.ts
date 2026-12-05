import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { CloudTraceResponse } from "@stella/executor-cloud/cloud-activity-protocol";
import { ownerGateStub } from "../rpc-release.js";
import type { TurnRequest } from "./shared/types.js";

const reply = (body: CloudTraceResponse) => Response.json(body, { headers: { "cache-control": "no-store" } });

export const serveAgentActivityRequest = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES">,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "conversationId" | "originConversationId" | "threadId" | "agentRole">,
  body: Record<string, unknown>,
): Promise<Response> => {
  if (turn.agentRole === "orchestrator" || !turn.threadId) return reply({ ok: false, error: "Only a task keeps a trace." });
  const conversationId = turn.conversationId ?? turn.originConversationId;
  if (!conversationId) return reply({ ok: false, error: "This task has no chat to show its activity in." });
  // Executors from before the checklist's removal still send step ops: they are answered and kept nowhere.
  if (Array.isArray(body.ops)) return reply({ ok: true, steps: [] });
  const trace = body.trace as { line?: unknown; lineAt?: unknown; times?: unknown } | undefined;
  if (!trace || !Array.isArray(trace.times)) return reply({ ok: false, error: "trace.times is a list." });
  const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
    name: "activity.trace",
    args: { conversationId, agentId: turn.threadId, times: trace.times, ...(typeof trace.line === "string" ? { line: trace.line } : {}), ...(typeof trace.lineAt === "number" ? { lineAt: trace.lineAt } : {}) },
    ownerGeneration: turn.ownerGeneration,
  })) as RpcResponse<{ ok: true }>;
  if (!response.ok) return reply({ ok: false, error: response.error.message });
  return reply({ ok: true });
};