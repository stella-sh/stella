import type { RpcResponse } from "@stella/contracts/backend/protocol";
import {
  CODE_WAKE_TEXT_MAX_CHARS,
  type CodeWakeRequest,
  type CodeWakeResponse,
} from "@stella/executor-cloud/code-wake-protocol";
import { verifyCodeWakeCapability } from "../code-wake-capability.js";
import { ownerGateStub, releasingStub } from "../rpc-release.js";
import { builderServiceSecrets } from "../secret-rotation.js";
import type { Env } from "./shared/env.js";

const EVENT_ID = /^(?:background-exit|background-idle|restart-shells):[A-Za-z0-9:_-]{1,200}$/u;

const reply = (body: CodeWakeResponse, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

export const serveCodeWake = async (request: Request, env: Env): Promise<Response> => {
  if (request.method !== "POST") return reply({ ok: false, error: "Method not allowed." }, 405);
  const capability = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
  const claims = capability
    ? await verifyCodeWakeCapability({ secrets: builderServiceSecrets(env), capability, now: Date.now() })
    : null;
  if (!claims) return reply({ ok: false, error: "Not authorized." }, 401);
  const body = (await request.json().catch(() => null)) as Partial<CodeWakeRequest> | null;
  if (
    !body ||
    body.threadId !== claims.t ||
    typeof body.eventId !== "string" ||
    !EVENT_ID.test(body.eventId) ||
    typeof body.text !== "string" ||
    !body.text.trim() ||
    !Number.isSafeInteger(body.remaining) ||
    Number(body.remaining) < 0 ||
    typeof body.incarnation !== "string" ||
    !/^[A-Za-z0-9-]{1,64}$/u.test(body.incarnation) ||
    !Number.isSafeInteger(body.revision) ||
    Number(body.revision) < 0
  ) {
    return reply({ ok: false, error: "Bad request." }, 400);
  }
  const text = body.text.length > CODE_WAKE_TEXT_MAX_CHARS ? `${body.text.slice(0, CODE_WAKE_TEXT_MAX_CHARS - 2)}\n…` : body.text;
  const response = (await ownerGateStub(env.OWNER_GATES, claims.o).ownerInternal({
    name: "agentThreads.backgroundWake",
    args: { ownerGeneration: claims.g, threadId: claims.t, eventId: body.eventId, text },
    ownerGeneration: claims.g,
  })) as RpcResponse<unknown>;
  const gone = !response.ok && (response.error.code === "NOT_FOUND" || response.error.code === "CONFLICT");
  // A finished task rejects wakes even when the keeper still has a live sibling or sent an idle notice.
  if (body.remaining === 0 && (response.ok || gone)) {
    await releasingStub(env.Sandbox.getByName(claims.s.toLowerCase()))
      .settleBackgroundHold(claims.t, { incarnation: body.incarnation!, revision: body.revision! })
      .catch(() => undefined);
  }
  console.log(
    JSON.stringify({
      level: response.ok ? "info" : "warn",
      event: "code_wake",
      threadId: claims.t,
      eventId: body.eventId,
      remaining: body.remaining,
      ...(response.ok ? {} : { code: response.error.code, message: response.error.message }),
    }),
  );
  if (response.ok) return reply({ ok: true });
  if (gone) return reply({ ok: false, error: response.error.message, gone: true });
  return reply({ ok: false, error: response.error.message }, 503);
};
