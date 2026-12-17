import {
  rpcErrorStatus,
  type RpcResponse,
} from "@stella/contracts/backend/protocol";
import { MEDIA_MODELS } from "@stella/contracts/media-models";
import type {
  MediaOperation,
  XApiOperation,
} from "@stella/contracts/native-api-tools";
import { MESSAGES_TOOL_CALLS } from "@stella/runtime/kernel/tools/defs/messages-tool-def.js";
import { sha256Hex } from "./hash.js";
import { MEDIA_DOCS_URL } from "./owner-store/domains/media.js";
import type { OwnerCrewScope } from "./owner-store/registry.js";
import { ownerGateStub } from "./rpc-release.js";
import { crewScopeForConversation } from "./slack/scope.js";

export type NativeApiTurn = {
  ownerId: string;
  ownerGeneration: string;
  turnId: string;
  threadId?: string;
  conversationId?: string | undefined;
};

type NativeApiEnv = Pick<Cloudflare.Env, "OWNER_GATES" | "DB">;
type ScopedTurn = NativeApiTurn & { crew: OwnerCrewScope | undefined };

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

const reply = (body: unknown, status = 200): Response =>
  NULL_BODY_STATUSES.has(status)
    ? new Response(null, { status, headers: { "cache-control": "no-store" } })
    : Response.json(body, { status, headers: { "cache-control": "no-store" } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const mediaFail = (
  status: number,
  error: string,
  extra: Record<string, unknown> = {},
): Response => reply({ error, ...extra, docsUrl: MEDIA_DOCS_URL }, status);

const rpcFailure = (
  response: Extract<RpcResponse, { ok: false }>,
  media: boolean,
): Response => {
  const { code, message, reason, retryAfterMs } = response.error;
  if (!media) return reply({ error: message, code }, rpcErrorStatus(code));
  const capability = reason === "capability_required";
  return mediaFail(capability ? 402 : rpcErrorStatus(code), message, {
    code: capability ? "CAPABILITY_REQUIRED" : code,
    ...(reason ? { reason } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
};

const internal = async (
  env: NativeApiEnv,
  turn: ScopedTurn,
  name: string,
  args: unknown,
) =>
  (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
    name,
    args,
    ownerGeneration: turn.ownerGeneration,
    ...(turn.crew ? { crew: turn.crew } : {}),
  })) as RpcResponse;

const serveMedia = async (
  env: NativeApiEnv,
  turn: ScopedTurn,
  operation: Partial<MediaOperation> & Record<string, unknown>,
): Promise<Response> => {
  if (operation.op === "models") {
    return reply({
      data: MEDIA_MODELS.map(({ id, name, kind, does, docsUrl }) => ({
        id,
        name,
        kind,
        does,
        docsUrl,
      })),
      docsUrl: MEDIA_DOCS_URL,
    });
  }
  if (operation.op === "job") {
    const jobId =
      typeof operation.jobId === "string" ? operation.jobId.trim() : "";
    if (!jobId) return mediaFail(400, "Missing jobId or clientRequestKey.");
    const response = await internal(env, turn, "media.lookup", { jobId });
    if (!response.ok) return rpcFailure(response, true);
    return response.value
      ? reply(response.value)
      : mediaFail(404, "Media job not found.");
  }
  if (operation.op === "generate") {
    const raw = typeof operation.request === "string" ? operation.request : "";
    let request: unknown = null;
    try {
      request = raw ? JSON.parse(raw) : null;
    } catch {
      request = null;
    }
    if (!isRecord(request))
      return mediaFail(400, "Invalid media generation JSON body.");
    const key =
      typeof operation.idempotencyKey === "string"
        ? operation.idempotencyKey.trim()
        : "";
    const response = await internal(env, turn, "media.generateForTurn", {
      request: {
        ...request,
        ...(key
          ? { clientRequestKey: key, requestHash: await sha256Hex(raw) }
          : {}),
      },
      ...(turn.conversationId ? { conversationId: turn.conversationId } : {}),
      turnId: turn.turnId,
    });
    return response.ok
      ? reply(response.value, 202)
      : rpcFailure(response, true);
  }
  return mediaFail(400, "Unknown media operation.");
};

const X_CALLS: Record<XApiOperation["op"], string> = {
  connectUrl: "x.connectUrl",
  finishConnect: "x.finishConnect",
  connections: "x.connections",
  request: "x.request",
};

const serveX = async (
  env: NativeApiEnv,
  turn: ScopedTurn,
  operation: Partial<XApiOperation> & Record<string, unknown>,
): Promise<Response> => {
  const op = operation.op;
  if (typeof op !== "string" || !Object.hasOwn(X_CALLS, op))
    return reply({ error: "Unknown X operation." }, 400);
  const args =
    op === "finishConnect"
      ? { connectCode: operation.connectCode }
      : op === "request"
        ? {
            ...(operation.method !== undefined
              ? { method: operation.method }
              : {}),
            path: operation.path,
            ...(operation.query !== undefined
              ? { query: operation.query }
              : {}),
            ...(operation.body !== undefined ? { body: operation.body } : {}),
          }
        : {};
  const response = await internal(
    env,
    turn,
    X_CALLS[op as XApiOperation["op"]],
    args,
  );
  if (!response.ok) return rpcFailure(response, false);
  if (op !== "request") return reply(response.value);
  const { status, payload } = response.value as {
    status: number;
    payload: unknown;
  };
  return reply(payload, status);
};

const MESSAGES_CALLS: ReadonlySet<string> = new Set(MESSAGES_TOOL_CALLS);

const serveMessages = async (
  env: NativeApiEnv,
  turn: ScopedTurn,
  operation: Record<string, unknown>,
): Promise<Response> => {
  if (turn.crew) return reply({ error: "Messages belongs to the user's own Stella, not a team." }, 403);
  if (operation.op !== "call" || typeof operation.name !== "string" || !MESSAGES_CALLS.has(operation.name))
    return reply({ error: "Unknown Messages operation." }, 400);
  const response = await internal(env, turn, operation.name, isRecord(operation.args) ? operation.args : {});
  return response.ok ? reply(response.value) : rpcFailure(response, false);
};

export const serveNativeApiRequest = async (
  env: NativeApiEnv,
  turn: NativeApiTurn,
  body: Record<string, unknown>,
): Promise<Response> => {
  if (!isRecord(body.operation))
    return reply({ error: "Missing operation." }, 400);
  if (body.api !== "media" && body.api !== "x" && body.api !== "gpu" && body.api !== "messages")
    return reply({ error: "Unknown API." }, 400);
  const scoped: ScopedTurn = {
    ...turn,
    crew: await crewScopeForConversation(env, turn.conversationId),
  };
  if (body.api === "gpu") {
    if (!turn.threadId || !turn.conversationId || scoped.crew) return reply({ error: "GPUs are for personal tasks only." }, 403);
    const response = await internal(env, scoped, "gpu.task", {
      ...body.operation,
      conversationId: turn.conversationId,
      threadId: turn.threadId,
    });
    return response.ok ? reply(response.value) : rpcFailure(response, false);
  }
  if (body.api === "media") return await serveMedia(env, scoped, body.operation);
  if (body.api === "messages") return await serveMessages(env, scoped, body.operation);
  return await serveX(env, scoped, body.operation);
};
