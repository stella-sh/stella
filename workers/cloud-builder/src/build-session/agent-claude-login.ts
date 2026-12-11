import type { RpcResponse } from "@stella/contracts/backend/protocol";
import {
  parseCloudClaudeLoginAnswer,
  type CloudClaudeLoginAnswer,
} from "@stella/executor-cloud/claude-login-protocol";
import { isUnknownOperation } from "../owner-store/errors.js";
import { ownerGateStub } from "../rpc-release.js";
import { log } from "./shared/keys.js";
import type { TurnRequest } from "./shared/types.js";

const reply = (body: CloudClaudeLoginAnswer, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const passing = (message: string) => reply({ ok: false, reason: "unavailable", message }, 503);

export const serveAgentClaudeLoginRequest = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES">,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "turnId">,
  body: Record<string, unknown>,
): Promise<Response> => {
  const action = typeof body.action === "string" ? body.action.slice(0, 16) : null;
  let response: RpcResponse;
  try {
    response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerCredential({
      kind: "claude",
      args: { ...body, holder: turn.turnId },
      ownerGeneration: turn.ownerGeneration,
    })) as unknown as RpcResponse;
  } catch (error) {
    log("error", "claude_cloud_login_store_unreachable", {
      turnId: turn.turnId,
      action,
      message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    });
    return passing("The owner's store is restarting.");
  }
  if (!response.ok) {
    const outdated = isUnknownOperation(response.error);
    log("error", outdated ? "claude_cloud_login_store_outdated" : "claude_cloud_login_store_failed", {
      turnId: turn.turnId,
      action,
      code: response.error.code,
      message: response.error.message.slice(0, 300),
    });
    if (outdated) return passing("The owner's store hasn't taken the latest deploy yet.");
    if (response.error.retryable) return passing(response.error.message.slice(0, 300));
    const status = response.error.code === "BAD_REQUEST" ? 400 : 409;
    return reply({ ok: false, reason: "unavailable", message: response.error.message.slice(0, 300) }, status);
  }
  const answer = parseCloudClaudeLoginAnswer(response.value);
  return answer
    ? reply(answer)
    : reply({ ok: false, reason: "unavailable", message: "The Claude sign-in answer was unreadable." }, 503);
};
