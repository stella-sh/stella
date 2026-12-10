import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { VIEW_ASK_SYSTEM } from "@stella/views/ask";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import {
  VIEW_ASK_LIMITS,
  VIEW_ASK_OWN_AI_NEEDED_MESSAGE,
  VIEW_ASK_OWN_AI_REASON,
  VIEW_ASK_PICK_MODEL_MESSAGE,
  VIEW_FETCH_LIMITS,
  type ViewFetchArgs,
  type ViewFetchResult,
} from "@stella/contracts/backend/views";
import { isComputerOnlyProviderId } from "@stella/contracts/backend/providers";
import { stellaOwnAiNeeded, stripStellaUsageLimitMark } from "@stella/contracts/stella-usage-limit";
import { ownAiAskExecution, type OwnAiAskExecution } from "./engines.js";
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

/** `execution` is set when the ask runs on the account's own AI (its API key or ChatGPT plan), not Stella's model. */
export type ViewAskGrant = { token: string; audience: ManagedModelAudience; execution?: OwnAiAskExecution };

const EXECUTION: Extract<CloudExecutionSelection, { engine: "stella" }> = {
  engine: "stella",
  provider: "stella",
  model: MODEL,
  reasoningEffort: "low",
};

const ownAiRefusal = (message: string): RpcError =>
  new RpcError("FORBIDDEN", message, { retryable: false, reason: VIEW_ASK_OWN_AI_REASON });

const askGrant = async (ctx: OwnerContext): Promise<ViewAskGrant> => {
  const snapshot = await ctx.host.snapshot();
  // An account without Stella's hosted models asks on its own AI, the way its cloud turns run; with nothing connected
  // that can answer from the cloud it is told so before an ask is counted.
  const own = snapshot.allowance.ownAi ? ownAiAskExecution(ctx.db, snapshot) : null;
  if (snapshot.allowance.ownAi && !own) {
    const keyed = (snapshot.connectedProviders ?? []).some((provider) => !isComputerOnlyProviderId(provider));
    throw ownAiRefusal(keyed ? VIEW_ASK_PICK_MODEL_MESSAGE : VIEW_ASK_OWN_AI_NEEDED_MESSAGE);
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "views.ask",
    { count: VIEW_ASK_LIMITS.perHour, windowMs: 60 * 60_000 },
    "Views asked Stella too often. Try again in a few minutes.",
  );
  if (!ctx.env.MODEL_GATEWAY || !ctx.env.MODEL_GATEWAY_URL?.trim()) throw new RpcError("UNAVAILABLE", "Stella's model isn't reachable right now.");
  const capability = await mintTurnCapability(ctx.env, {
    ownerId: ctx.ownerId,
    ownerGeneration: snapshot.ownerGeneration,
    turnId: `view-ask-${crypto.randomUUID()}`,
    conversationId: "view-ask",
    execution: own ?? EXECUTION,
    audience: snapshot.allowance.audience,
    budgetMicroCents: Math.min(snapshot.allowance.budgetMicroCents, RUN_BUDGET_MICRO_CENTS),
    agentTypes: ["general"],
  });
  return { token: capability.token, audience: snapshot.allowance.audience, ...(own ? { execution: own } : {}) };
};

const RAW_STATUS = /^\s*(?:\d{3}\b[:\s-]*)+/u;

/**
 * A model error as the person reads it: the message inside a gateway or provider JSON body, never "402: {…}".
 * `fallback` stands in when the text has nothing readable.
 */
export const readableModelError = (raw: string | null | undefined, fallback: string): string => {
  const text = (raw ?? "").replace(/\s+/gu, " ").trim();
  if (!text) return fallback;
  const start = text.indexOf("{");
  if (start >= 0) {
    try {
      const body = JSON.parse(text.slice(start)) as { error?: unknown; message?: unknown };
      const error = body.error;
      const inner =
        typeof error === "string"
          ? error
          : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
            ? (error as { message: string }).message
            : typeof body.message === "string"
              ? body.message
              : "";
      if (inner.trim()) return stripStellaUsageLimitMark(inner).slice(0, 300);
    } catch {
      const quoted = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(text)?.[1];
      if (quoted) return stripStellaUsageLimitMark(quoted.replace(/\\(.)/gu, "$1")).slice(0, 300);
    }
    return fallback;
  }
  const plain = stripStellaUsageLimitMark(text.replace(RAW_STATUS, ""));
  return plain ? plain.slice(0, 300) : fallback;
};

/** What a refused or failed model call becomes: own-AI refusals keep their reason; 4xx refusals aren't retried. */
const modelFailure = (message: string, status: number | null): RpcError => {
  if (stellaOwnAiNeeded(message)) return ownAiRefusal(message);
  if (status === 429) return new RpcError("RATE_LIMITED", message);
  if (status === 400 || status === 413) return new RpcError("BAD_REQUEST", message, { retryable: false });
  if (status !== null && status >= 400 && status < 500) return new RpcError("FORBIDDEN", message, { retryable: false });
  return new RpcError("UNAVAILABLE", message);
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
  const relayBaseUrl = gatewayRelayBaseUrl(origin);
  // The gateway's own refusal (or the provider's, relayed for an own key), read where it is produced so the App
  // shows its message and never the client library's "402: {…}".
  let refusal: { message: string; status: number } | null = null;
  const send = async (outgoingRequest: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const outgoing =
      outgoingRequest instanceof Request ? new Request(outgoingRequest, init) : new Request(String(outgoingRequest), init);
    outgoing.headers.set("authorization", `Bearer ${grant.token}`);
    const response = await gateway.fetch(outgoing);
    if (!response.ok) {
      const body = await response.clone().text().catch(() => "");
      refusal = { message: readableModelError(body, `The model answered ${response.status}.`), status: response.status };
    }
    return response;
  };
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const models = createModels();
  const execution = grant.execution;
  let model;
  let modelName: string;
  if (!execution) {
    const [{ stellaModel, stellaProvider }, { piModelSpec }] = await Promise.all([
      import("@stella/agent/provider/stella"),
      import("../../orchestrator/support.js"),
    ]);
    const spec = piModelSpec("general", EXECUTION, grant.audience);
    models.setProvider(stellaProvider({ access: { relayBaseUrl, capability: async () => grant.token, fetch: send }, models: [spec] }));
    model = stellaModel(spec, relayBaseUrl);
    modelName = MODEL;
  } else if (execution.engine === "chatgpt") {
    const { chatGptModel, chatGptProvider } = await import("@stella/agent/provider/chatgpt");
    const plan = chatGptModel(execution.model);
    if (!plan) throw new RpcError("BAD_REQUEST", `${execution.model} isn't a ChatGPT plan model Stella can ask. Pick another in the model picker.`, { retryable: false });
    models.setProvider(chatGptProvider({ models: [plan], transport: { baseUrl: relayBaseUrl, fetch: (request) => send(request) } }));
    model = plan;
    modelName = execution.model;
  } else {
    const { accountByokProvider, listedAccountProviderModel } = await import("@stella/agent/provider/account-byok");
    const listed = await listedAccountProviderModel(execution.provider, execution.model);
    if (!listed) {
      throw new RpcError("BAD_REQUEST", `${execution.model} isn't a model Stella can reach on your ${execution.provider} key. Pick another in the model picker.`, {
        retryable: false,
      });
    }
    models.setProvider(
      accountByokProvider({ providerId: execution.provider, models: [listed], transport: { gatewayOrigin: origin, fetch: (request) => send(request) } }),
    );
    model = { ...listed, provider: execution.provider };
    modelName = execution.model;
  }
  const system = args.system?.trim();
  const images = args.images ?? [];
  if (images.length && !model.input.includes("image")) {
    throw new RpcError("BAD_REQUEST", `This App sent an image, but ${modelName} doesn't read images. Pick a model that does, or ask without images.`, {
      retryable: false,
    });
  }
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
    const fallback = answer.stopReason === "aborted" ? "The model took too long to answer." : execution ? "Your AI didn't answer." : "Stella's model didn't answer.";
    const failed = refusal as { message: string; status: number } | null;
    throw modelFailure(failed?.message ?? readableModelError(answer.errorMessage, fallback), failed?.status ?? null);
  }
  const text = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
  return { text, model: modelName };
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
