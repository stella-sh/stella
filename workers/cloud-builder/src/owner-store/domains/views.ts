import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { VIEW_ASK_SYSTEM } from "@stella/views/ask";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import { VIEW_ASK_LIMITS, VIEW_FETCH_LIMITS, type ViewFetchArgs, type ViewFetchResult } from "@stella/contracts/backend/views";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { relayViewFetch } from "../../http/view-fetch.js";
import { ownerGateStub } from "../../rpc-release.js";
import { gatewayRelayBaseUrl } from "@stella/contracts/gateway/api";
import { mintTurnCapability } from "../../capability-signer.js";
import { object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { GlobalContext, OwnerContext, OwnerDomain } from "../registry.js";
import type { Parser } from "../args.js";

const MODEL = "stella/light";
const RUN_BUDGET_MICRO_CENTS = 5_000_000;

export type ViewAskGrant = { token: string; audience: ManagedModelAudience };

const EXECUTION: Extract<CloudExecutionSelection, { engine: "stella" }> = {
  engine: "stella",
  provider: "stella",
  model: MODEL,
  reasoningEffort: "low",
};

const askGrant = async (ctx: OwnerContext): Promise<ViewAskGrant> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "views.ask",
    { count: VIEW_ASK_LIMITS.perHour, windowMs: 60 * 60_000 },
    "Views asked Stella too often. Try again in a few minutes.",
  );
  if (!ctx.env.MODEL_GATEWAY || !ctx.env.MODEL_GATEWAY_URL?.trim()) throw new RpcError("UNAVAILABLE", "Stella's model isn't reachable right now.");
  const snapshot = await ctx.host.snapshot();
  const capability = await mintTurnCapability(ctx.env, {
    ownerId: ctx.ownerId,
    ownerGeneration: snapshot.ownerGeneration,
    turnId: `view-ask-${crypto.randomUUID()}`,
    conversationId: "view-ask",
    execution: EXECUTION,
    audience: snapshot.allowance.audience,
    budgetMicroCents: Math.min(snapshot.allowance.budgetMicroCents, RUN_BUDGET_MICRO_CENTS),
    ...(snapshot.allowance.ownAi ? { ownAi: true as const } : {}),
    agentTypes: ["general"],
  });
  return { token: capability.token, audience: snapshot.allowance.audience };
};

export const runViewAskModel = async (
  env: Pick<Cloudflare.Env, "MODEL_GATEWAY" | "MODEL_GATEWAY_URL">,
  grant: ViewAskGrant,
  args: { prompt: string; system?: string; images?: ReadonlyArray<{ data: string; mimeType: string }> },
  onDelta?: (delta: string) => void,
): Promise<{ text: string; model: string }> => {
  const gateway = env.MODEL_GATEWAY;
  const origin = env.MODEL_GATEWAY_URL?.trim() ?? "";
  if (!gateway || !origin) throw new RpcError("UNAVAILABLE", "Stella's model isn't reachable right now.");
  const [{ createModels }, { stellaModel, stellaProvider }, { piModelSpec }] = await Promise.all([
    import("@earendil-works/pi-ai/models"),
    import("@stella/agent/provider/stella"),
    import("../../orchestrator/support.js"),
  ]);
  const spec = piModelSpec("general", EXECUTION, grant.audience);
  const relayBaseUrl = gatewayRelayBaseUrl(origin);
  const models = createModels();
  models.setProvider(
    stellaProvider({
      access: {
        relayBaseUrl,
        capability: async () => grant.token,
        fetch: async (outgoingRequest, init) => {
          const outgoing =
            outgoingRequest instanceof Request
              ? new Request(outgoingRequest, init)
              : new Request(String(outgoingRequest), init);
          outgoing.headers.set("authorization", `Bearer ${grant.token}`);
          return await gateway.fetch(outgoing);
        },
      },
      models: [spec],
    }),
  );
  const system = args.system?.trim();
  const images = args.images ?? [];
  const context = {
    systemPrompt: system ? `${VIEW_ASK_SYSTEM}\n\n${system}` : VIEW_ASK_SYSTEM,
    messages: [
      {
        role: "user" as const,
        content: images.length
          ? [{ type: "text" as const, text: args.prompt }, ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }))]
          : args.prompt,
        timestamp: Date.now(),
      },
    ],
  };
  const options = { maxTokens: VIEW_ASK_LIMITS.maxOutputTokens, signal: AbortSignal.timeout(VIEW_ASK_LIMITS.timeoutMs) };
  const model = stellaModel(spec, relayBaseUrl);
  let answer;
  if (onDelta) {
    const stream = models.streamSimple(model, context, options);
    for await (const event of stream) {
      if (event.type === "text_delta" && event.delta) onDelta(event.delta);
    }
    answer = await stream.result();
  } else {
    answer = await models.completeSimple(model, context, options);
  }
  if (answer.stopReason === "error" || answer.stopReason === "aborted") {
    const reason = (answer.errorMessage ?? "").replace(/\s+/gu, " ").trim().slice(0, 300);
    throw new RpcError("UNAVAILABLE", reason || "Stella's model didn't answer.");
  }
  const text = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
  return { text, model: MODEL };
};

const ask = async (ctx: OwnerContext, args: { prompt: string; system?: string }): Promise<{ text: string; model: string }> => {
  const prompt = args.prompt.trim();
  if (!prompt) throw new RpcError("BAD_REQUEST", "ask needs a prompt.");
  const grant = await askGrant(ctx);
  return await runViewAskModel(ctx.env, grant, { prompt, ...(args.system?.trim() ? { system: args.system } : {}) });
};

type PerViewWindows = Map<string, { start: number; count: number }>;

const reserveFetch = (ctx: OwnerContext, args: { viewId?: string }): { ok: true } => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "views.fetch", { count: VIEW_FETCH_LIMITS.perMinute, windowMs: 60_000 }, "Views fetched too often. Try again in a minute.");
  enforceOwnerRateLimit(ctx.db, ctx.now, "views.fetch.hour", { count: VIEW_FETCH_LIMITS.perHour, windowMs: 60 * 60_000 }, "Views fetched too often this hour. Try again later.");
  const viewId = args.viewId;
  if (viewId && ctx.db.memory) {
    let windows = ctx.db.memory.get("views.fetch.perView") as PerViewWindows | undefined;
    if (!windows) ctx.db.memory.set("views.fetch.perView", (windows = new Map()));
    for (const [id, window] of windows) if (ctx.now - window.start >= 60_000) windows.delete(id);
    const window = windows.get(viewId) ?? { start: ctx.now, count: 0 };
    if (window.count >= VIEW_FETCH_LIMITS.perViewPerMinute) {
      throw new RpcError("RATE_LIMITED", `This view fetched more than ${VIEW_FETCH_LIMITS.perViewPerMinute} times in a minute. Try again shortly.`, { retryAfterMs: window.start + 60_000 - ctx.now });
    }
    window.count += 1;
    windows.set(viewId, window);
  }
  return { ok: true };
};

const hostOf = (value: string | undefined): string | null => {
  try {
    return value ? new URL(value).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

const relayFetch = async (ctx: GlobalContext, args: ViewFetchArgs): Promise<ViewFetchResult> => {
  const allowed = (await ownerGateStub(ctx.env.OWNER_GATES, ctx.caller.ownerId).ownerRpc({
    name: "views.reserveFetch",
    args: args.viewId ? { viewId: args.viewId } : {},
    caller: ctx.caller,
  })) as RpcResponse;
  if (!allowed.ok) {
    throw new RpcError(allowed.error.code, allowed.error.message, {
      retryable: allowed.error.retryable,
      ...(allowed.error.retryAfterMs !== undefined ? { retryAfterMs: allowed.error.retryAfterMs } : {}),
    });
  }
  const env = ctx.env as Cloudflare.Env & Partial<Record<"CLOUD_BUILDER_PUBLIC_URL" | "MODEL_GATEWAY_URL" | "STELLA_AUTH_URL", string>>;
  const ownHosts = [env.CLOUD_BUILDER_PUBLIC_URL, env.MODEL_GATEWAY_URL, env.STELLA_AUTH_URL].map(hostOf).filter((host): host is string => Boolean(host));
  const started = Date.now();
  try {
    const result = await relayViewFetch(args, { ownHosts });
    console.log(JSON.stringify({ event: "view_fetch", owner: ctx.caller.ownerId, host: new URL(result.url).host, status: result.status, bytes: result.body.length, ms: Date.now() - started }));
    return result;
  } catch (error) {
    console.log(JSON.stringify({ event: "view_fetch_refused", owner: ctx.caller.ownerId, message: error instanceof Error ? error.message : String(error), ms: Date.now() - started }));
    throw error;
  }
};

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u;
const headersArg: Parser<Record<string, string>> = (value, path = "headers") => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RpcError("BAD_REQUEST", `${path} must be an object of header names to values.`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > VIEW_FETCH_LIMITS.maxHeaders) throw new RpcError("BAD_REQUEST", `${path} takes up to ${VIEW_FETCH_LIMITS.maxHeaders} headers.`);
  const out: Record<string, string> = {};
  for (const [name, entry] of entries) {
    if (!HEADER_NAME.test(name)) throw new RpcError("BAD_REQUEST", `${path} has a name that isn't a header name.`);
    if (typeof entry !== "string" && typeof entry !== "number") throw new RpcError("BAD_REQUEST", `${path}.${name} must be a string.`);
    out[name] = String(entry);
  }
  return out;
};

const VIEW_ID_PATTERN = /^[\w.:/-]{1,200}$/u;

export const viewsDomain = {
  name: "views",
  calls: {
    "views.ask": {
      scope: "owner",
      maxBodyBytes: (VIEW_ASK_LIMITS.maxPromptChars + VIEW_ASK_LIMITS.maxSystemChars) * 4 + 1024,
      parse: object({
        prompt: string({ max: VIEW_ASK_LIMITS.maxPromptChars }),
        system: optional(string({ max: VIEW_ASK_LIMITS.maxSystemChars })),
      }),
      handler: ask,
    },
    "views.fetch": {
      scope: "global",
      parse: object({
        url: string({ min: 1, max: 8_192 }),
        method: optional(string({ min: 1, max: 16, pattern: /^[A-Za-z]+$/u })),
        headers: optional(headersArg),
        body: optional(string({ max: VIEW_FETCH_LIMITS.maxRequestBodyBytes })),
        viewId: optional(string({ min: 1, max: 200, pattern: VIEW_ID_PATTERN })),
      }),
      handler: relayFetch,
    },
    "views.reserveFetch": {
      scope: "owner",
      parse: object({ viewId: optional(string({ min: 1, max: 200, pattern: VIEW_ID_PATTERN })) }),
      handler: reserveFetch,
    },
  },
  internal: {
    "views.askGrant": (ctx: OwnerContext) => askGrant(ctx),
    "views.reserveAskFetch": (ctx: OwnerContext) => reserveFetch(ctx, {}),
  },
} satisfies OwnerDomain;
