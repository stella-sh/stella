import { markTakesJsonPieces, takesJsonPieces } from "@stella/provider-http/json-pieces.ts";
import { requestRoute, type StellaRequestRoute } from "./request-route.ts";
import { splitFastMode } from "@stella/contracts/agent-engine";
import { raceAbort } from "./credential-abort.ts";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import type { PlanUsage } from "@stella/contracts/plan-usage";
import { chatGptAccessPlan, chatGptBareBadRequest, chatGptRefusedSignIn, CHATGPT_PLAN_ERROR_MARK } from "@stella/contracts/chatgpt-siwc";
import { siblingModel } from "@stella/contracts/provider-live-models";
import { CHATGPT_ENGINE_MODELS } from "@stella/contracts/engine-model-catalog";
import { chatGptTierOfModels, isChatGptUsageLimitText } from "@stella/contracts/always-on";
import { noteChatGptOutOfUsage } from "./chatgpt-usage.ts";

export const CHATGPT_PROVIDER_ID = "chatgpt";
const OPENAI_BASE_URL = "https://api.openai.com/v1";
const TRANSPORT_PLACEHOLDER_KEY = "stella-chatgpt-plan";

export type ChatGptTransport = {
  baseUrl: string;
  fetch(input: string | Request, init: RequestInit | undefined, route: StellaRequestRoute): Promise<Response>;
};

export const chatGptModel = (key: string): Model<"openai-responses"> | undefined => {
  const { reference: modelId } = splitFastMode(key);
  const openai = (Object.values(OPENAI_MODELS) as Model<Api>[]).filter(
    (model): model is Model<"openai-responses"> => model.api === "openai-responses",
  );
  const known = openai.find((model) => model.id === modelId || model.id === modelId.replace(/\./g, "-"));
  const template = known ?? siblingModel(openai, modelId) ?? openai.filter((model) => model.reasoning).at(-1);
  if (!template) return undefined;
  return {
    ...template,
    id: key,
    name: known?.name ?? CHATGPT_ENGINE_MODELS.find((option) => option.id === modelId)?.name ?? modelId,
    provider: CHATGPT_PROVIDER_ID,
    baseUrl: OPENAI_BASE_URL,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
};

type PayloadHook = (payload: unknown, model: Model<Api>) => unknown | undefined | Promise<unknown | undefined>;

const isStellaWeb = (tool: unknown): boolean =>
  Boolean(tool) &&
  typeof tool === "object" &&
  (tool as { type?: unknown }).type === "function" &&
  (tool as { name?: unknown }).name === "web";

const withPlanWebSearch = (payload: unknown): unknown => {
  if (!payload || typeof payload !== "object") return payload;
  const body = payload as { tools?: unknown; input?: unknown };
  let offered = false;
  const withoutWeb = (tools: unknown): unknown => {
    if (!Array.isArray(tools) || !tools.some(isStellaWeb)) return tools;
    offered = true;
    return tools.filter((tool) => !isStellaWeb(tool));
  };
  const tools = withoutWeb(body.tools);
  const input = Array.isArray(body.input)
    ? body.input.map((item: unknown) =>
        item && typeof item === "object" && Array.isArray((item as { tools?: unknown }).tools)
          ? { ...(item as object), tools: withoutWeb((item as { tools: unknown }).tools) }
          : item,
      )
    : body.input;
  if (!offered) return payload;
  return { ...body, input, tools: [...(Array.isArray(tools) ? tools : []), { type: "web_search" }] };
};

// Pi journals ordinary text (usable by every engine) with a local audio handle. Only
// the immediate response hears it: never replay a song on every subsequent request.
type AudioRef = { ref: string; callId?: string };
const audioFor = (key: string, context: Context): AudioRef[] => {
  if (splitFastMode(key).reference !== "gpt-6.3-astra") return [];
  const refs: AudioRef[] = [];
  for (let i = context.messages.length - 1; i >= 0; --i) {
    const message = context.messages[i]!;
    if (message.role === "assistant") break;
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const ref = (part as { stella?: { audioRef?: string } }).stella?.audioRef;
      if (ref) refs.push({ ref, ...(message.role === "toolResult" ? { callId: message.toolCallId.split("|")[0] } : {}) });
    }
    if (message.role === "user") break;
  }
  return refs;
};

const failed = (model: Model<Api>, error: unknown): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "error",
  errorMessage: error instanceof Error ? error.message : String(error),
  timestamp: Date.now(),
});

const refusedOrRanOut = (message: string): boolean => chatGptRefusedSignIn(message) || chatGptBareBadRequest(message);

type RenewKey = (refused: string, final?: boolean) => Promise<string | null | undefined>;

const withRenewal = <O extends { apiKey?: string; signal?: AbortSignal }>(
  model: Model<Api>,
  run: (options: O | undefined) => AssistantMessageEventStream,
  options: O | undefined,
  renewKey: RenewKey | undefined,
  signInProblem: (() => string | undefined) | undefined,
): AssistantMessageEventStream => {
  if (!renewKey || !options?.apiKey) return run(options);
  const given = options.apiKey;
  const out = createAssistantMessageEventStream();
  let held: AssistantMessageEvent | undefined;
  const flushStart = () => {
    if (held) out.push(held);
    held = undefined;
  };
  void (async () => {
    const first = run(options);
    let passing = false;
    for await (const event of first) {
      if (!passing && event.type === "start") {
        held = event;
        continue;
      }
      if (!passing && event.type === "error" && event.reason === "error" && refusedOrRanOut(event.error.errorMessage ?? "")) {
        options.signal?.throwIfAborted();
        const key = (await raceAbort(renewKey(given).catch(() => null), options.signal))?.trim();
        if (key && key !== given) {
          held = undefined;
          console.info("[chatgpt] ChatGPT refused the sign-in; renewed it and asking again.");
          const second = run({ ...options, apiKey: key });
          for await (const retried of second) {
            if (retried.type === "error" && retried.reason === "error" && chatGptRefusedSignIn(retried.error.errorMessage ?? "")) {
              await renewKey(key, true).catch(() => null);
            }
            out.push(retried);
          }
          out.end(await second.result());
          return;
        }
        if (!key) {
          const problem = signInProblem?.();
          if (problem) event.error.errorMessage = problem;
        }
      }
      flushStart();
      passing = true;
      out.push(event);
    }
    flushStart();
    out.end(await first.result());
  })().catch((error: unknown) => {
    flushStart();
    const reason = options.signal?.aborted ? "aborted" : "error";
    const message: AssistantMessage = { ...failed(model, error), stopReason: reason };
    out.push({ type: "error", reason, error: message });
    out.end(message);
  });
  return out;
};
const markedError = (message: AssistantMessage): AssistantMessage => {
  if (message.stopReason === "error" && isChatGptUsageLimitText(message.errorMessage)) noteChatGptOutOfUsage(message.model);
  return message.stopReason === "error" && !message.errorMessage?.includes(CHATGPT_PLAN_ERROR_MARK)
    ? {
        ...message,
        errorMessage: `${message.errorMessage?.trim() || "ChatGPT didn't answer."} ${CHATGPT_PLAN_ERROR_MARK}`,
      }
    : message;
};

const planReceipt = async (model: Model<Api>, key: string | undefined, cloudPlan: boolean): Promise<PlanUsage | undefined> => {
  const identity = !cloudPlan && key ? await chatGptAccessPlan(key) : undefined;
  if (!cloudPlan && !identity) return undefined;
  // SIWC has no allowance endpoint. A paid-only model proves paid access, not a particular subscription.
  const tier = identity?.tier ?? (chatGptTierOfModels([model]) === "paid" ? "paid" : undefined);
  return {
    provider: "chatgpt",
    ...(identity?.account ? { account: identity.account } : {}),
    ...(tier ? { tier: tier.charAt(0).toUpperCase() + tier.slice(1).toLowerCase() } : {}),
  };
};

const CHATGPT_IDLE_MS = 120_000;

const marked = <O extends { apiKey?: string; signal?: AbortSignal }>(
  model: Model<Api>,
  run: (options: O | undefined) => AssistantMessageEventStream,
  options: O | undefined,
  renewKey: RenewKey | undefined,
  signInProblem: (() => string | undefined) | undefined,
  cloudPlan: boolean,
): AssistantMessageEventStream => {
  const out = createAssistantMessageEventStream();
  const controller = new AbortController();
  const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let lastProgress = performance.now();
  const checkProgress = () => {
    const remaining = CHATGPT_IDLE_MS - (performance.now() - lastProgress);
    if (remaining > 0) idle = setTimeout(checkProgress, Math.ceil(remaining));
    else controller.abort(new Error("ChatGPT stream timeout: no progress for two minutes."));
  };
  let idle = setTimeout(checkProgress, CHATGPT_IDLE_MS);
  const finishError = (error: unknown) => {
    const reason = options?.signal?.aborted ? "aborted" : "error";
    const message = markedError({ ...failed(model, error), stopReason: reason });
    out.push({ type: "error", reason, error: message });
    out.end(message);
  };
  // Settle the harness even when the transport never finishes its pending read after abort.
  const interrupted = () => {
    clearTimeout(idle);
    finishError(signal.reason);
  };
  if (signal.aborted) {
    interrupted();
    return out;
  }
  signal.addEventListener("abort", interrupted, { once: true });
  let receipt: Promise<PlanUsage | undefined> | undefined;
  void (async () => {
    const inner = withRenewal(model, (attempt) => {
      receipt = planReceipt(model, attempt?.apiKey, cloudPlan).catch(() => undefined);
      return run(attempt);
    }, { ...options, signal } as O, renewKey, signInProblem);
    for await (const event of inner) {
      if (signal.aborted) return;
      lastProgress = performance.now();
      const message = event.type === "done" ? event.message : event.type === "error" ? event.error : undefined;
      if (message && message.usage.totalTokens > 0) {
        const planUsage = await receipt;
        if (planUsage) Object.assign(message, { planUsage });
      }
      out.push(event.type === "error" ? { ...event, error: markedError(event.error) } : event);
    }
    out.end(markedError(await inner.result()));
  })().catch(finishError).finally(() => {
    clearTimeout(idle);
    signal.removeEventListener("abort", interrupted);
  });
  return out;
};

export function chatGptProvider(options: {
  models: readonly Model<"openai-responses">[];
  transport?: ChatGptTransport;
  audioDataDir?: string;
  renewKey?: RenewKey;
  signInProblem?: () => string | undefined;
}): Provider {
  const responses = openAIResponsesApi();
  const { transport, audioDataDir } = options;
  const renewKey = transport ? undefined : options.renewKey;
  const signedOut = (model: Model<Api>, given: { apiKey?: string } | undefined): AssistantMessageEventStream | undefined => {
    if (transport || given?.apiKey?.trim()) return undefined;
    const problem = options.signInProblem?.();
    if (!problem) return undefined;
    const out = createAssistantMessageEventStream();
    const message = markedError(failed(model, new Error(problem)));
    out.push({ type: "error", reason: "error", error: message });
    out.end(message);
    return out;
  };
  const asOpenAI = <M extends Model<Api>>(model: M): M => ({ ...model, id: splitFastMode(model.id).reference, provider: "openai", baseUrl: OPENAI_BASE_URL });
  const routed = (route: StellaRequestRoute): typeof fetch | undefined => {
    if (!transport) return undefined;
    const send = ((input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : undefined;
      const url = transport.baseUrl.replace(/\/+$/, "") + (request?.url ?? String(input)).slice(OPENAI_BASE_URL.length);
      // The body stays what the SDK wrote, one string or pieces still to be written: a Request would hold a second copy of it.
      return request ? transport.fetch(new Request(url, request), undefined, route) : transport.fetch(url, init, route);
    }) as typeof fetch;
    return takesJsonPieces(transport.fetch) ? markTakesJsonPieces(send) : send;
  };
  const sent = <O extends { sessionId?: string; fetch?: typeof fetch; onPayload?: PayloadHook }>(
    options: O | undefined,
    key: string,
    context: Context,
  ): O => {
    let sentBody: unknown;
    const refs = !transport && audioDataDir ? audioFor(key, context) : [];
    const fetch = refs.length && audioDataDir ? (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      const { audioResponse } = await import("@stella/runtime/kernel/integrations/codex-audio");
      return audioResponse(request, refs, audioDataDir);
    }) as typeof globalThis.fetch : routed(requestRoute(options, () => sentBody));
    const given = options?.onPayload;
    const onPayload: PayloadHook = async (payload, model) => {
      const next = given ? ((await given(payload, model)) ?? payload) : payload;
      const body = withPlanWebSearch(next);
      sentBody = splitFastMode(key).fastMode && body && typeof body === "object" ? { ...body, service_tier: "priority" } : body;
      return sentBody;
    };
    return { ...options, ...(fetch ? { fetch } : {}), onPayload } as O;
  };
  return createProvider({
    id: CHATGPT_PROVIDER_ID,
    name: "ChatGPT",
    baseUrl: OPENAI_BASE_URL,
    auth: {
      apiKey: {
        name: "ChatGPT plan",
        resolve: async ({ credential }) => {
          const key = credential?.key?.trim() || (transport ? TRANSPORT_PLACEHOLDER_KEY : undefined);
          if (key) return { auth: { apiKey: key }, source: transport ? "Stella cloud" : "Stella" };
          return options.signInProblem?.() ? { auth: {}, source: "Stella" } : undefined;
        },
      },
    },
    models: [...options.models],
    api: {
      "openai-responses": {
        stream: (model, context, streamOptions) =>
          signedOut(model, streamOptions) ??
          marked(
            model,
            (o) => responses.stream(asOpenAI(model), context, sent(o, model.id, context)),
            streamOptions,
            renewKey,
            options.signInProblem,
            Boolean(transport),
          ),
        streamSimple: (model, context, streamOptions) =>
          signedOut(model, streamOptions) ??
          marked(
            model,
            (o) => responses.streamSimple(asOpenAI(model), context, sent(o, model.id, context)),
            streamOptions,
            renewKey,
            options.signInProblem,
            Boolean(transport),
          ),
      },
    },
  });
}
