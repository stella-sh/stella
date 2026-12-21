import { createHash, randomUUID } from "node:crypto";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  ProviderStreams,
  SimpleStreamOptions,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai/session-resources";
import { getDeclaredTools, normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { GATEWAY_REQUEST_ID_HEADER } from "@stella/contracts/gateway/api";
import { JsonPieces, markTakesJsonPieces } from "@stella/provider-http/json-pieces.ts";

const MAX_SESSIONS = 64;
const IDLE_TTL_MS = 10 * 60_000;
const MAX_DELTA_BYTES = 256 * 1024;
const MAX_CONTINUED_BODY_BYTES = 768 * 1024;
const OPENAI_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);

const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
};

const canonicalDigest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");

const shortHash = (value: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const expectedGatewayReplayItems = (output: readonly unknown[]): Record<string, unknown>[] => {
  const replay: Record<string, unknown>[] = [];
  let textBlockIndex = 0;
  for (const raw of output) {
    if (!isRecord(raw)) continue;
    if (raw.type === "reasoning") {
      if (typeof raw.encrypted_content === "string" && raw.encrypted_content.length > 0) {
        replay.push({ ...raw, summary: Array.isArray(raw.summary) ? raw.summary : [] });
      }
    } else if (raw.type === "message") {
      const content = Array.isArray(raw.content) ? raw.content : [];
      const parts: string[] = [];
      for (const part of content) {
        if (!isRecord(part)) continue;
        if (part.type === "output_text" && typeof part.text === "string") parts.push(part.text);
        else if (part.type === "refusal" && typeof part.refusal === "string") parts.push(part.refusal);
      }
      const fallbackId = textBlockIndex === 0 ? "msg_pi_0" : `msg_pi_0_${textBlockIndex}`;
      textBlockIndex += 1;
      let msgId = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : fallbackId;
      if (msgId.length > 64) msgId = `msg_${shortHash(msgId)}`;
      const phase = raw.phase === "commentary" || raw.phase === "final_answer" ? raw.phase : undefined;
      replay.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: parts.join(""), annotations: [] }],
        status: "completed",
        id: msgId,
        ...(phase !== undefined ? { phase } : {}),
      });
    } else if (raw.type === "function_call") {
      const callId = typeof raw.call_id === "string" ? raw.call_id : "";
      const itemId = typeof raw.id === "string" && raw.id.startsWith("fc_") ? raw.id : undefined;
      const name = typeof raw.name === "string" ? raw.name : "";
      const rawArgs = typeof raw.arguments === "string" ? raw.arguments : "{}";
      let canonicalArgs = rawArgs;
      try {
        canonicalArgs = JSON.stringify(JSON.parse(rawArgs));
      } catch {
        // Keep raw string.
      }
      replay.push({
        type: "function_call",
        ...(itemId !== undefined ? { id: itemId } : {}),
        call_id: callId,
        name,
        status: "completed",
        arguments: canonicalArgs,
      });
    }
  }
  return replay;
};

type Prefix = {
  scope: string;
  count: number;
  digest: ReturnType<typeof createHash>;
  settings: string;
  completed?: { id: string; output: unknown[] };
};

const appendItem = (prefix: Prefix, item: unknown): void => {
  prefix.digest.update(JSON.stringify(item)).update("\n");
};

type Continuation = {
  scope: string;
  responseId: string;
  count: number;
  digest: string;
  settings: string;
};

type ParkedEntry = Continuation & {
  discard: () => void;
  timer: ReturnType<typeof setTimeout>;
};

const sessions = new Map<string, ParkedEntry>();

registerSessionResourceCleanup((id) => {
  if (id !== undefined) sessions.get(id)?.discard();
  else for (const entry of sessions.values()) entry.discard();
});

export const clearStellaContinuationSessions = (): void => {
  for (const entry of sessions.values()) entry.discard();
};

const park = (sessionId: string, continuation: Continuation): void => {
  sessions.get(sessionId)?.discard();
  if (sessions.size >= MAX_SESSIONS) sessions.values().next().value?.discard();
  const discard = () => {
    clearTimeout(timer);
    if (sessions.get(sessionId)?.timer === timer) sessions.delete(sessionId);
  };
  const timer = setTimeout(discard, IDLE_TTL_MS);
  timer.unref?.();
  sessions.set(sessionId, { ...continuation, discard, timer });
};

const take = (sessionId: string): Continuation | undefined => {
  const entry = sessions.get(sessionId);
  if (!entry) return undefined;
  entry.discard();
  return {
    scope: entry.scope,
    responseId: entry.responseId,
    count: entry.count,
    digest: entry.digest,
    settings: entry.settings,
  };
};

const isContinuationMissingResponse = async (response: Response): Promise<boolean> => {
  if (response.status !== 400 && response.status !== 409) return false;
  try {
    const payload = (await response.clone().json()) as {
      error?: { code?: unknown; param?: unknown };
    } | null;
    const code = payload?.error?.code;
    const param = payload?.error?.param;
    return code === "previous_response_not_found" || param === "previous_response_id";
  } catch {
    return false;
  }
};

const extractCompletedResponse = async (
  response: Response,
): Promise<{ id: string; output: unknown[] } | undefined> => {
  if (!response.ok) return undefined;
  try {
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.clone().text();
    if (contentType.includes("text/event-stream")) {
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim();
        if (!line || !line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        const event = JSON.parse(data) as { type?: unknown; response?: { id?: unknown; output?: unknown } };
        if (
          event?.type === "response.completed" &&
          typeof event.response?.id === "string" &&
          Array.isArray(event.response.output)
        ) {
          return { id: event.response.id, output: event.response.output };
        }
      }
      return undefined;
    }
    const parsed = JSON.parse(text) as { id?: unknown; output?: unknown } | null;
    if (typeof parsed?.id === "string" && Array.isArray(parsed.output)) {
      return { id: parsed.id, output: parsed.output };
    }
  } catch {
    // Ignore parse errors; continuation simply won't park.
  }
  return undefined;
};

type ContinuationStreamOptions = StreamOptions & { disableContinuation?: boolean };
type ContinuationSimpleOptions = SimpleStreamOptions & { disableContinuation?: boolean };

const runWithContinuation = <TOptions extends ContinuationStreamOptions>(
  model: Model<Api>,
  context: TranscriptContext,
  options: TOptions | undefined,
  run: (nextOptions: TOptions) => AssistantMessageEventStream,
): AssistantMessageEventStream => {
  const sessionId = options?.sessionId;
  const baseFetch = options?.fetch;
  if (
    model.api !== "openai-responses" ||
    !sessionId ||
    !baseFetch ||
    options?.disableContinuation ||
    options?.cacheRetention === "none"
  ) {
    return run((options ?? {}) as TOptions);
  }

  const grammarToolInputProperties = createGrammarToolInputProperties(
    getDeclaredTools(normalizeContext(context).messages),
    (model as Model<"openai-responses">).compat?.supportsOpenAIGrammarTools ?? false,
  );
  let pending: Prefix | undefined;

  const send = markTakesJsonPieces(async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = url instanceof Request ? url.url : String(url);
    const method = (url instanceof Request ? url.method : init?.method) ?? "GET";
    if (method !== "POST" || !new URL(urlStr).pathname.endsWith("/responses")) {
      return baseFetch(url, init);
    }

    const raw = init?.body;
    let bodyObj: Record<string, unknown> | null = null;
    let rawText: string | undefined;
    if (raw instanceof JsonPieces) {
      if (isRecord(raw.value)) bodyObj = raw.value;
    } else if (typeof raw === "string") {
      rawText = raw;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (isRecord(parsed)) bodyObj = parsed;
      } catch {
        bodyObj = null;
      }
    }
    if (
      !bodyObj ||
      !Array.isArray(bodyObj.input) ||
      bodyObj.previous_response_id !== undefined ||
      bodyObj.conversation !== undefined ||
      bodyObj.background !== undefined
    ) {
      return baseFetch(url, raw instanceof JsonPieces ? { ...init, body: JSON.stringify(raw.value) } : init);
    }

    const input = bodyObj.input;
    const { input: _input, stream: _stream, max_output_tokens, previous_response_id: _prev, ...settings } = bodyObj;
    const scope = hash([model.provider, model.id, bodyObj.model]);
    const prefix: Prefix = {
      scope,
      count: input.length,
      digest: createHash("sha256"),
      settings: hash(settings),
    };
    pending = prefix;

    const previous = take(sessionId);
    let from = 0;
    for (let i = 0; i < input.length; i++) {
      if (
        previous &&
        previous.scope === scope &&
        i === previous.count &&
        previous.settings === prefix.settings &&
        previous.digest === prefix.digest.copy().digest("hex")
      ) {
        from = i;
      }
      appendItem(prefix, input[i]);
    }

    const fullBodyStr = rawText ?? JSON.stringify(bodyObj);
    const fullBytes = Buffer.byteLength(fullBodyStr);
    let response: Response;
    if (from > 0 && from < input.length && previous && fullBytes <= MAX_CONTINUED_BODY_BYTES) {
      const deltaStr = JSON.stringify({
        model: bodyObj.model,
        stream: bodyObj.stream,
        previous_response_id: previous.responseId,
        input: input.slice(from),
        ...(max_output_tokens !== undefined ? { max_output_tokens } : {}),
      });
      if (Buffer.byteLength(deltaStr) <= MAX_DELTA_BYTES) {
        response = await baseFetch(url, { ...init, body: deltaStr });
        if (await isContinuationMissingResponse(response)) {
          void response.body?.cancel().catch(() => undefined);
          const retryHeaders = new Headers(init?.headers);
          retryHeaders.set(GATEWAY_REQUEST_ID_HEADER, randomUUID());
          response = await baseFetch(url, { ...init, headers: retryHeaders, body: fullBodyStr });
        }
      } else {
        response = await baseFetch(url, { ...init, body: fullBodyStr });
      }
    } else {
      response = await baseFetch(url, { ...init, body: fullBodyStr });
    }

    const completed = await extractCompletedResponse(response);
    if (completed) prefix.completed = completed;
    return response;
  }) as typeof fetch;

  const finished = (message: AssistantMessage): void => {
    if (!pending) return;
    const prefix = pending;
    if (
      !prefix.completed ||
      prefix.completed.id !== message.responseId ||
      options?.signal?.aborted ||
      (message.stopReason !== "stop" && message.stopReason !== "toolUse")
    ) {
      return;
    }
    const replayModel = { ...model, id: message.model, provider: message.provider };
    const output = convertResponsesMessages(
      replayModel,
      normalizeContext({ messages: [message] }),
      OPENAI_TOOL_CALL_PROVIDERS,
      { grammarToolInputProperties },
    ).filter((item) => item.type !== "function_call_output" && item.type !== "custom_tool_call_output");

    const gatewayReplay = expectedGatewayReplayItems(prefix.completed.output);
    if (
      output.length > 0 &&
      output.length === gatewayReplay.length &&
      canonicalDigest(output) === canonicalDigest(gatewayReplay)
    ) {
      for (const item of output) appendItem(prefix, item);
      park(sessionId, {
        scope: prefix.scope,
        responseId: prefix.completed.id,
        count: prefix.count + output.length,
        digest: prefix.digest.digest("hex"),
        settings: prefix.settings,
      });
    }
  };

  const result = run({ ...options, fetch: send } as TOptions);
  void result.result().then(finished).catch(() => undefined);
  return result;
};

export const withStellaResponsesContinuation = (streams: ProviderStreams): ProviderStreams => ({
  stream: (model, context, options) =>
    runWithContinuation(model, context, options as ContinuationStreamOptions | undefined, (next) =>
      streams.stream(model, context, next),
    ),
  streamSimple: (model, context, options) =>
    runWithContinuation(model, context, options as ContinuationSimpleOptions | undefined, (next) =>
      streams.streamSimple(model, context, next),
    ),
});