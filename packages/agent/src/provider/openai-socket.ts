import { createHash } from "node:crypto";
import type { Api, AssistantMessage, AssistantMessageEventStream, Model, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import type { Provider } from "@earendil-works/pi-ai/models";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai/session-resources";
import { getDeclaredTools, normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { JsonPieces, markTakesJsonPieces } from "@stella/provider-http/json-pieces.ts";

const endpoint = "https://api.openai.com/v1/responses";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Prefix = {
  count: number;
  digest: ReturnType<typeof createHash>;
  settings: string;
  completed?: { id: string; outputs: number };
};
const append = (prefix: Prefix, item: unknown) => prefix.digest.update(JSON.stringify(item)).update("\n");
type Continuation = { responseId: string; count: number; digest: string; settings: string };
type Connection = { socket: WebSocket; scope: string; expires: number; previous?: Continuation };
const idle = new Map<string, Connection & { discard: () => void; timer: ReturnType<typeof setTimeout> }>();
let retryAt = 0;

registerSessionResourceCleanup((id) => {
  if (id !== undefined) idle.get(id)?.discard();
  else for (const entry of idle.values()) entry.discard();
});

const park = (session: string, connection: Connection) => {
  const { socket } = connection;
  if (socket.readyState !== WebSocket.OPEN) return;
  idle.get(session)?.discard();
  if (idle.size >= 64) idle.values().next().value?.discard();
  const discard = () => {
    clearTimeout(timer);
    if (idle.get(session)?.socket === socket) idle.delete(session);
    socket.onclose = socket.onerror = null;
    socket.close();
  };
  const timer = setTimeout(discard, 5 * 60_000);
  timer.unref?.();
  socket.onclose = socket.onerror = discard;
  idle.set(session, { ...connection, discard, timer });
};

const connect = async (session: string, scope: string, headers: Headers, signal: AbortSignal, timeout: number) => {
  const cached = idle.get(session);
  if (cached) {
    if (scope === cached.scope && cached.socket.readyState === WebSocket.OPEN && cached.expires > performance.now()) {
      idle.delete(session);
      const { socket, previous, expires } = cached;
      clearTimeout(cached.timer);
      socket.onopen = socket.onclose = socket.onerror = null;
      return { socket, scope, previous, expires };
    }
    cached.discard();
  }
  if (performance.now() < retryAt) return;
  let socket: WebSocket;
  try {
    socket = new WebSocket("wss://api.openai.com/v1/responses", { headers });
  } catch {
    return;
  }
  return new Promise<Connection | undefined>((resolve) => {
    const fail = () => {
      if (!signal.aborted) retryAt = performance.now() + 60_000;
      finish();
      socket.close();
    };
    const finish = (connection?: Connection) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      socket.onopen = socket.onclose = socket.onerror = null;
      resolve(connection);
    };
    const timer = setTimeout(fail, timeout);
    // OpenAI closes a connection after one hour.
    socket.onopen = () => finish({ socket, scope, expires: performance.now() + 55 * 60_000 });
    socket.onerror = socket.onclose = fail;
    signal.addEventListener("abort", fail, { once: true });
  });
};

const encoder = new TextEncoder();
// Return undefined only before submission or on an explicit rejection. An ambiguous disconnect
// after response.create may already have incurred usage; never replay it as a second HTTP call.
const exchange = (socket: WebSocket, frame: string, signal: AbortSignal, timeout: number, prefix: Prefix, continuing: boolean) =>
  new Promise<Response | undefined>((resolve) => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const detach = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", interrupted);
      socket.onclose = socket.onerror = socket.onmessage = null;
    };
    const interrupted = () => {
      detach();
      socket.close();
      const error = new Error("The OpenAI response was interrupted after submission.");
      if (stream) stream.error(error);
      else resolve(new Response(new ReadableStream({ start: (controller) => controller.error(error) })));
    };
    const timer = setTimeout(interrupted, timeout);
    signal.addEventListener("abort", interrupted, { once: true });
    socket.onclose = socket.onerror = interrupted;
    socket.onmessage = ({ data }) => {
      try {
        const event = JSON.parse(data);
        // ChatGPT may announce metadata even for a rejected request. It is not an accepted response.
        if (!stream && event.type === "codex.response.metadata") return;
        if (!stream && event.type === "error") {
          detach();
          socket.close();
          const error = event.error ?? event;
          // Some sockets reject an unavailable ID without a structured code or parameter.
          const rejectedId = error.code === "previous_response_not_found" ||
            (error.type === "invalid_request_error" && (error.param === "previous_response_id" ||
              /^invalid [`'"]?previous_response_id\b/i.test(error.message ?? "")));
          if (error.code === "websocket_connection_limit_reached" || (continuing && rejectedId)) {
            resolve(undefined);
          } else {
            const status = event.status >= 400 && event.status < 600 ? event.status : 400;
            resolve(Response.json({ error }, { status }));
          }
          return;
        }
        if (!stream) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) { stream = controller; },
            cancel: interrupted,
          });
          resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
        }
        const line = /[\r\n]/.test(data) ? JSON.stringify(event) : data;
        stream!.enqueue(encoder.encode(`data: ${line}\n\n`));
        if (["response.completed", "response.incomplete", "response.failed", "error"].includes(event.type)) {
          detach();
          stream!.close();
          if (event.type === "response.completed" && event.response?.id && Array.isArray(event.response.output)) {
            prefix.completed = { id: event.response.id, outputs: event.response.output.length };
          } else socket.close();
        } else {
          timer.refresh();
        }
      } catch {
        interrupted();
      }
    };
    try {
      socket.send(frame);
    } catch {
      interrupted();
    }
  });

const direct = <O extends StreamOptions>(
  model: Model<Api>,
  context: TranscriptContext,
  options: O | undefined,
  run: (options: O | undefined) => AssistantMessageEventStream,
) => {
  const session = options?.sessionId;
  if (
    !session || options.fetch || options.disableContinuation || options.transport === "sse" || options.cacheRetention === "none" ||
    model.api !== "openai-responses" || model.baseUrl !== "https://api.openai.com/v1" || !process.versions.bun ||
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy
  ) return run(options);

  const grammarToolInputProperties = createGrammarToolInputProperties(
    getDeclaredTools(context.messages),
    (model as Model<"openai-responses">).compat?.supportsOpenAIGrammarTools ?? false,
  );
  let pending: { connection: Connection; prefix: Prefix } | undefined;
  const send = markTakesJsonPieces(async (url: string | URL | Request, init?: RequestInit) => {
    const raw = init?.body;
    if (!(raw instanceof JsonPieces)) return fetch(url, init);
    const http = () => fetch(url, { ...init, body: JSON.stringify(raw.value) });
    const body = raw.value as Record<string, unknown>;
    const signal = init?.signal;
    const headers = new Headers(init?.headers);
    if (
      url !== endpoint || !signal || !headers.has("authorization") || body.store !== false || body.stream !== true ||
      !Array.isArray(body.input) || body.previous_response_id !== undefined || body.conversation !== undefined ||
      body.background !== undefined || body.type !== undefined || body.stream_id !== undefined
    ) return http();
    signal.throwIfAborted();
    const scope = hash([model.provider, model.id, body.model, [...headers]]);
    const connection = await connect(session, scope, headers, signal, options.websocketConnectTimeoutMs ?? 4_000);
    if (!connection) {
      signal.throwIfAborted();
      return http();
    }
    const { socket, previous } = connection;
    if (signal.aborted || socket.readyState !== WebSocket.OPEN) {
      socket.close();
      signal.throwIfAborted();
      return http();
    }
    // max_output_tokens limits only the new answer. Pi recomputes it as the context grows.
    const { input, stream: _stream, max_output_tokens, ...settings } = body;
    const prefix: Prefix = { count: input.length, digest: createHash("sha256"), settings: hash(settings) };
    pending = { connection, prefix };
    let from = 0;
    for (let i = 0; i < input.length; i++) {
      if (previous && i === previous.count && previous.settings === prefix.settings &&
          previous.digest === prefix.digest.copy().digest("hex")) from = i;
      append(prefix, input[i]);
    }
    const frame = JSON.stringify({
      type: "response.create",
      ...settings,
      max_output_tokens,
      ...(from ? { previous_response_id: previous?.responseId, input: input.slice(from) } : { input }),
    });
    if (Buffer.byteLength(frame) > 8 * 1024 * 1024) {
      pending = undefined;
      socket.close();
      return http();
    }
    const response = await exchange(socket, frame, signal, options.timeoutMs ?? 600_000, prefix, from > 0);
    if (response) return response;
    pending = undefined;
    return http();
  }) as typeof fetch;

  const finished = (message: AssistantMessage) => {
    if (!pending) return;
    const { connection, prefix } = pending;
    if (!prefix.completed || prefix.completed.id !== message.responseId || options.signal?.aborted ||
        (message.stopReason !== "stop" && message.stopReason !== "toolUse")) {
      connection.socket.close();
      return;
    }
    // Match pi's exact replay, including signed reasoning and tool arguments, not just item IDs.
    const replayModel = { ...model, id: message.model, provider: message.provider };
    const output = convertResponsesMessages(replayModel, normalizeContext({ messages: [message] }), new Set(["openai"]), {
      grammarToolInputProperties,
    }).filter((item) => item.type !== "function_call_output" && item.type !== "custom_tool_call_output");
    connection.previous = undefined;
    if (output.length && output.length === prefix.completed.outputs) {
      for (const item of output) append(prefix, item);
      connection.previous = {
        responseId: prefix.completed.id,
        count: prefix.count + output.length,
        digest: prefix.digest.digest("hex"),
        settings: prefix.settings,
      };
    }
    park(session, connection);
  };
  const result = run({ ...options, fetch: send });
  void result.result().then(finished).catch(() => pending?.connection.socket.close());
  return result;
};

export const withDirectResponses = (provider: Provider): Provider => {
  if (provider.id !== "openai" && provider.id !== "chatgpt") return provider;
  return {
    ...provider,
    stream: (model, context, options) => direct(model, context, options, (o) => provider.stream(model, context, o)),
    streamSimple: (model, context, options) => direct(model, context, options, (o) => provider.streamSimple(model, context, o)),
  };
};
