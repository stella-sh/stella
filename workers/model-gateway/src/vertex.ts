/**
 * Google Vertex AI as a host for Meta's Muse models (Muse Ember 1.1 since 2026-12-13). Vertex serves
 * them only through the OpenAI Responses API and signs in with a service account, so this module:
 * - turns the service account JSON (the `VERTEX_SERVICE_ACCOUNT_JSON` secret) into an OAuth token;
 * - turns a shaped chat-completions body into a Responses body;
 * - turns Vertex's Responses stream (or JSON) back into chat-completions chunks, so the rest of the
 *   managed lane (hedging, assembly, usage, billing) sees the same format as Meta's own API.
 * Reasoning stays private, as on Meta's API: encrypted reasoning items and summaries are dropped.
 */

type ServiceAccount = { client_email: string; private_key: string; private_key_id?: string; project_id: string };
type Json = Record<string, unknown>;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const TOKEN_LIFETIME_S = 3600;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

const record = (value: unknown): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;

export const parseVertexServiceAccount = (secret: string): ServiceAccount => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new Error("VERTEX_SERVICE_ACCOUNT_JSON is not valid JSON.");
  }
  const account = record(parsed);
  if (
    typeof account?.client_email !== "string" ||
    typeof account.private_key !== "string" ||
    typeof account.project_id !== "string"
  ) {
    throw new Error("VERTEX_SERVICE_ACCOUNT_JSON lacks client_email, private_key or project_id.");
  }
  return account as unknown as ServiceAccount;
};

/** The Responses endpoint of the account's project; the config's base URL holds a `{project}` slot. */
export const vertexResponsesUrl = (baseURL: string, secret: string): string =>
  `${baseURL.replace("{project}", encodeURIComponent(parseVertexServiceAccount(secret).project_id)).replace(/\/+$/u, "")}/responses`;

// Tokens are kept per isolate by account. Only finished values are shared between requests: a
// pending fetch is never handed to another request (Workers forbid cross-request I/O objects).
const tokens = new Map<string, { token: string; expiresAt: number }>();

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
};
const base64UrlJson = (value: unknown): string => base64Url(new TextEncoder().encode(JSON.stringify(value)));

const pkcs8Bytes = (pem: string): Uint8Array => {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/gu, "").replace(/\s+/gu, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

export const vertexAccessToken = async (
  secret: string,
  fetchFn: typeof fetch,
  now: number,
  signal?: AbortSignal,
): Promise<string> => {
  const account = parseVertexServiceAccount(secret);
  const cached = tokens.get(account.client_email);
  if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > now) return cached.token;
  const issuedAt = Math.floor(now / 1000);
  const unsigned = `${base64UrlJson({ alg: "RS256", typ: "JWT", ...(account.private_key_id ? { kid: account.private_key_id } : {}) })}.${base64UrlJson({
    iss: account.client_email,
    scope: TOKEN_SCOPE,
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + TOKEN_LIFETIME_S,
  })}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)),
  );
  const response = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${base64Url(signature)}`,
    }).toString(),
    ...(signal ? { signal } : {}),
  });
  const json = record(await response.json().catch(() => null));
  const token = json?.access_token;
  if (!response.ok || typeof token !== "string") {
    throw new Error(
      `Google refused the Vertex service account token (status ${response.status}${typeof json?.error === "string" ? `, ${json.error}` : ""}).`,
    );
  }
  const expiresIn = typeof json?.expires_in === "number" ? json.expires_in : TOKEN_LIFETIME_S;
  tokens.set(account.client_email, { token, expiresAt: now + expiresIn * 1000 });
  return token;
};

// ---------------------------------------------------------------------------------------------
// Request: chat completions -> Responses

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const entry = record(part);
      return typeof entry?.text === "string" ? entry.text : "";
    })
    .join("");
};

const userParts = (content: unknown): Json[] => {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part): Json[] => {
    const entry = record(part);
    if (!entry) return [];
    if (typeof entry.text === "string" && (entry.type === "text" || entry.type === "input_text")) {
      return [{ type: "input_text", text: entry.text }];
    }
    if (entry.type === "image_url") {
      const image = record(entry.image_url);
      const url = typeof entry.image_url === "string" ? entry.image_url : image?.url;
      if (typeof url !== "string") return [];
      return [{ type: "input_image", image_url: url, ...(typeof image?.detail === "string" ? { detail: image.detail } : {}) }];
    }
    if (entry.type === "input_image") return [entry];
    return [];
  });
};

const toolOutput = (content: unknown): string => (typeof content === "string" ? content : textOf(content));

const responsesInput = (messages: unknown[]): { instructions: string | undefined; input: Json[] } => {
  const instructions: string[] = [];
  const input: Json[] = [];
  let leading = true;
  for (const raw of messages) {
    const message = record(raw);
    if (!message) continue;
    const role = message.role;
    if ((role === "system" || role === "developer") && leading) {
      const text = textOf(message.content);
      if (text) instructions.push(text);
      continue;
    }
    leading = false;
    if (role === "system" || role === "developer") {
      input.push({ role: "developer", content: [{ type: "input_text", text: textOf(message.content) }] });
    } else if (role === "user") {
      input.push({ role: "user", content: userParts(message.content) });
    } else if (role === "assistant") {
      const text = textOf(message.content);
      if (text) input.push({ role: "assistant", content: [{ type: "output_text", text }] });
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const rawCall of calls) {
        const call = record(rawCall);
        const fn = record(call?.function);
        if (!call || typeof fn?.name !== "string") continue;
        input.push({
          type: "function_call",
          call_id: typeof call.id === "string" ? call.id : `call_${input.length}`,
          name: fn.name,
          arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
    } else if (role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: typeof message.tool_call_id === "string" ? message.tool_call_id : "",
        output: toolOutput(message.content),
      });
    }
  }
  return { instructions: instructions.length > 0 ? instructions.join("\n\n") : undefined, input };
};

const responsesTools = (tools: unknown): Json[] | undefined => {
  if (!Array.isArray(tools)) return undefined;
  const mapped = tools.flatMap((raw): Json[] => {
    const tool = record(raw);
    const fn = record(tool?.function);
    if (tool?.type !== "function" || !fn || typeof fn.name !== "string") return [];
    return [
      {
        type: "function",
        name: fn.name,
        ...(typeof fn.description === "string" ? { description: fn.description } : {}),
        parameters: fn.parameters ?? { type: "object", properties: {} },
        ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
      },
    ];
  });
  return mapped.length > 0 ? mapped : undefined;
};

const responsesTextFormat = (format: unknown): Json | undefined => {
  const entry = record(format);
  if (!entry) return undefined;
  if (entry.type === "json_schema") {
    const schema = record(entry.json_schema);
    return schema ? { format: { type: "json_schema", ...schema } } : undefined;
  }
  if (entry.type === "json_object" || entry.type === "text") return { format: { type: entry.type } };
  return undefined;
};

const normalizeVertexResponsesTools = (tools: unknown): Json[] | undefined => {
  if (!Array.isArray(tools)) return undefined;
  const mapped = tools.flatMap((raw): Json[] => {
    const tool = record(raw);
    if (!tool || tool.type !== "function") return [];
    const fn = record(tool.function);
    const name = typeof tool.name === "string" ? tool.name : typeof fn?.name === "string" ? fn.name : undefined;
    if (!name) return [];
    const description =
      typeof tool.description === "string"
        ? tool.description
        : typeof fn?.description === "string"
          ? fn.description
          : undefined;
    const parameters = tool.parameters ?? fn?.parameters ?? { type: "object", properties: {} };
    const strict =
      typeof tool.strict === "boolean"
        ? tool.strict
        : typeof fn?.strict === "boolean"
          ? fn.strict
          : undefined;
    return [
      {
        type: "function",
        name,
        ...(description !== undefined ? { description } : {}),
        parameters,
        ...(strict !== undefined ? { strict } : {}),
      },
    ];
  });
  return mapped.length > 0 ? mapped : undefined;
};

/**
 * Normalizes a shaped OpenAI Responses body into Google Vertex AI's Responses format:
 * extracts leading system/developer text into `instructions`, strips foreign `reasoning` items,
 * normalizes message/tool items, sets `store: false` and `stream: true`, and removes Meta-only fields.
 */
export const responsesBodyToVertexResponses = (responsesBody: string, model: string): string => {
  const src = JSON.parse(responsesBody) as Json;
  const instructionsParts: string[] = [];
  if (typeof src.instructions === "string" && src.instructions.trim().length > 0) {
    instructionsParts.push(src.instructions);
  }
  const input: Json[] = [];
  const rawInput = typeof src.input === "string"
    ? [{ role: "user", content: src.input }]
    : Array.isArray(src.input)
      ? src.input
      : [];
  let leading = true;
  for (const raw of rawInput) {
    const item = record(raw);
    if (!item) continue;
    if (item.type === "reasoning") continue;
    const role = item.role;
    if ((role === "system" || role === "developer") && leading) {
      const text = textOf(item.content);
      if (text) instructionsParts.push(text);
      continue;
    }
    leading = false;
    if (role === "system" || role === "developer") {
      input.push({ role: "developer", content: [{ type: "input_text", text: textOf(item.content) }] });
    } else if (role === "user") {
      input.push({ role: "user", content: userParts(item.content) });
    } else if (role === "assistant" || item.type === "message") {
      const text = textOf(item.content);
      if (text) input.push({ role: "assistant", content: [{ type: "output_text", text }] });
    } else if (item.type === "function_call") {
      input.push({
        type: "function_call",
        call_id: typeof item.call_id === "string" ? item.call_id : `call_${input.length}`,
        name: typeof item.name === "string" ? item.name : "",
        arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
      });
    } else if (item.type === "function_call_output") {
      input.push({
        type: "function_call_output",
        call_id: typeof item.call_id === "string" ? item.call_id : "",
        output: toolOutput(item.output),
      });
    }
  }
  const instructions = instructionsParts.length > 0 ? instructionsParts.join("\n\n") : undefined;
  const tools = normalizeVertexResponsesTools(src.tools);
  const reasoning = record(src.reasoning);
  const effort = typeof reasoning?.effort === "string" ? reasoning.effort : typeof src.reasoning_effort === "string" ? src.reasoning_effort : undefined;
  const body: Json = {
    model,
    input,
    ...(instructions ? { instructions } : {}),
    ...(tools ? { tools, tool_choice: src.tool_choice ?? "auto" } : {}),
    ...(typeof src.parallel_tool_calls === "boolean" ? { parallel_tool_calls: src.parallel_tool_calls } : {}),
    ...(typeof effort === "string" && effort ? { reasoning: { effort } } : {}),
    ...(typeof src.max_output_tokens === "number" ? { max_output_tokens: src.max_output_tokens } : {}),
    ...(typeof src.temperature === "number" ? { temperature: src.temperature } : {}),
    ...(typeof src.top_p === "number" ? { top_p: src.top_p } : {}),
    ...(src.text && typeof src.text === "object" ? { text: src.text } : {}),
    ...(typeof src.prompt_cache_key === "string" ? { prompt_cache_key: src.prompt_cache_key } : {}),
    store: false,
    stream: true,
  };
  return JSON.stringify(body);
};
/** A shaped chat-completions body (already normalized for a direct Meta host) as a Vertex Responses body. */
export const chatBodyToVertexResponses = (chatBody: string, model: string): string => {
  const chat = JSON.parse(chatBody) as Json;
  const { instructions, input } = responsesInput(Array.isArray(chat.messages) ? chat.messages : []);
  const reasoning = record(chat.reasoning);
  const effort = typeof chat.reasoning_effort === "string" ? chat.reasoning_effort : reasoning?.effort;
  const maxOutput = chat.max_completion_tokens ?? chat.max_tokens;
  const tools = responsesTools(chat.tools);
  const text = responsesTextFormat(chat.response_format);
  const body: Json = {
    model,
    input,
    ...(instructions ? { instructions } : {}),
    ...(tools ? { tools, tool_choice: "auto" } : {}),
    ...(typeof chat.parallel_tool_calls === "boolean" ? { parallel_tool_calls: chat.parallel_tool_calls } : {}),
    ...(typeof effort === "string" ? { reasoning: { effort } } : {}),
    ...(typeof maxOutput === "number" ? { max_output_tokens: maxOutput } : {}),
    ...(typeof chat.temperature === "number" ? { temperature: chat.temperature } : {}),
    ...(typeof chat.top_p === "number" ? { top_p: chat.top_p } : {}),
    ...(text ? { text } : {}),
    ...(typeof chat.prompt_cache_key === "string" ? { prompt_cache_key: chat.prompt_cache_key } : {}),
    stream: chat.stream === true,
    store: false,
  };
  return JSON.stringify(body);
};

// ---------------------------------------------------------------------------------------------
// Response: Responses -> chat completions

const chatUsage = (usage: unknown): Json | undefined => {
  const entry = record(usage);
  if (!entry) return undefined;
  const prompt = typeof entry.input_tokens === "number" ? entry.input_tokens : 0;
  const completion = typeof entry.output_tokens === "number" ? entry.output_tokens : 0;
  const cached = record(entry.input_tokens_details)?.cached_tokens;
  const reasoning = record(entry.output_tokens_details)?.reasoning_tokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: typeof entry.total_tokens === "number" ? entry.total_tokens : prompt + completion,
    ...(typeof cached === "number" ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(typeof reasoning === "number" ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
};

const finishReason = (response: Json | undefined, calledTools: boolean): string => {
  const incomplete = record(response?.incomplete_details)?.reason;
  if (response?.status === "incomplete") return incomplete === "content_filter" ? "content_filter" : "length";
  return calledTools ? "tool_calls" : "stop";
};

const errorOf = (event: Json): { code: number; message: string } => {
  const error = record(event.error) ?? record(record(event.response)?.error);
  const message = typeof error?.message === "string" ? error.message : "Vertex AI ended the reply with an error.";
  const code = typeof error?.code === "number" ? error.code : 502;
  return { code, message };
};

/** Vertex's Responses event stream as chat-completions chunks (`data: {...}` frames ending in `[DONE]`). */
const chatStreamFromResponses = (body: ReadableStream<Uint8Array>, fallbackModel: string): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let id = "chatcmpl-vertex";
  const model = fallbackModel;
  let created = Math.floor(Date.now() / 1000);
  let roleSent = false;
  let ended = false;
  const toolIndexByItem = new Map<string, number>();
  const frame = (controller: TransformStreamDefaultController<Uint8Array>, choice: Json, extra: Json = {}): void => {
    controller.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, ...choice }], ...extra })}\n\n`,
      ),
    );
  };
  const delta = (controller: TransformStreamDefaultController<Uint8Array>, value: Json): void => {
    frame(controller, { delta: roleSent ? value : { role: "assistant", ...value }, finish_reason: null });
    roleSent = true;
  };
  const end = (controller: TransformStreamDefaultController<Uint8Array>, choice: Json, extra: Json = {}): void => {
    if (ended) return;
    ended = true;
    frame(controller, choice, extra);
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
  };
  const handle = (controller: TransformStreamDefaultController<Uint8Array>, event: Json): void => {
    const type = event.type;
    const response = record(event.response);
    if (response) {
      if (typeof response.id === "string") id = `chatcmpl-${response.id}`;
      if (typeof response.created_at === "number") created = response.created_at;
    }
    switch (type) {
      case "response.output_text.delta":
        if (typeof event.delta === "string" && event.delta) delta(controller, { content: event.delta });
        return;
      case "response.output_item.added": {
        const item = record(event.item);
        if (item?.type !== "function_call") return;
        const index = toolIndexByItem.size;
        toolIndexByItem.set(typeof item.id === "string" ? item.id : `item_${index}`, index);
        delta(controller, {
          tool_calls: [
            {
              index,
              id: typeof item.call_id === "string" ? item.call_id : `call_${index}`,
              type: "function",
              function: { name: typeof item.name === "string" ? item.name : "", arguments: "" },
            },
          ],
        });
        return;
      }
      case "response.function_call_arguments.delta": {
        const index = typeof event.item_id === "string" ? toolIndexByItem.get(event.item_id) : undefined;
        if (index === undefined || typeof event.delta !== "string") return;
        delta(controller, { tool_calls: [{ index, function: { arguments: event.delta } }] });
        return;
      }
      case "response.completed":
      case "response.incomplete": {
        const usage = chatUsage(response?.usage);
        end(controller, { delta: {}, finish_reason: finishReason(response, toolIndexByItem.size > 0) }, usage ? { usage } : {});
        return;
      }
      case "response.failed":
      case "error": {
        const error = errorOf(event);
        const usage = chatUsage(response?.usage);
        end(controller, { delta: { content: "" }, finish_reason: "error" }, { error, ...(usage ? { usage } : {}) });
        return;
      }
      default:
        return;
    }
  };
  const drain = (controller: TransformStreamDefaultController<Uint8Array>, flush: boolean): void => {
    buffer = buffer.replace(/\r\n/gu, "\n");
    let cut = buffer.indexOf("\n\n");
    while (cut >= 0 || (flush && buffer.trim())) {
      const block = cut >= 0 ? buffer.slice(0, cut) : buffer;
      buffer = cut >= 0 ? buffer.slice(cut + 2) : "";
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data && data !== "[DONE]") {
        try {
          const event = record(JSON.parse(data));
          if (event) handle(controller, event);
        } catch {
          // A frame that isn't JSON carries nothing the chat stream can use.
        }
      }
      cut = buffer.indexOf("\n\n");
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        drain(controller, false);
      },
      flush(controller) {
        buffer += decoder.decode();
        drain(controller, true);
        // A stream that stopped without a closing event isn't finished: no `[DONE]`, so the lane
        // treats it as cut off rather than complete.
      },
    }),
  );
};

const chatCompletionFromResponse = (response: Json, fallbackModel: string): Json => {
  const output = Array.isArray(response.output) ? response.output : [];
  let content = "";
  const toolCalls: Json[] = [];
  for (const raw of output) {
    const item = record(raw);
    if (item?.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        const entry = record(part);
        if (entry?.type === "output_text" && typeof entry.text === "string") content += entry.text;
      }
    } else if (item?.type === "function_call") {
      toolCalls.push({
        id: typeof item.call_id === "string" ? item.call_id : `call_${toolCalls.length}`,
        type: "function",
        function: { name: item.name, arguments: typeof item.arguments === "string" ? item.arguments : "{}" },
      });
    }
  }
  const usage = chatUsage(response.usage);
  return {
    id: typeof response.id === "string" ? `chatcmpl-${response.id}` : "chatcmpl-vertex",
    object: "chat.completion",
    created: typeof response.created_at === "number" ? response.created_at : Math.floor(Date.now() / 1000),
    model: fallbackModel,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
        finish_reason: finishReason(response, toolCalls.length > 0),
      },
    ],
    ...(usage ? { usage } : {}),
  };
};

/**
 * Vertex's reply in chat-completions form, named `model` (the id Meta's own API reports, so clients
 * see one name whichever host served); refusals (non-2xx) pass through as they are.
 */
export const vertexResponseAsChat = async (response: Response, model: string): Promise<Response> => {
  if (!response.ok || !response.body) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    headers.set("content-type", "text/event-stream");
    return new Response(chatStreamFromResponses(response.body, model), { status: response.status, headers });
  }
  const json = record(await response.json().catch(() => null));
  headers.set("content-type", "application/json");
  if (!json) {
    return new Response(JSON.stringify({ error: { message: "Vertex AI sent a reply that isn't JSON.", code: 502 } }), {
      status: 502,
      headers,
    });
  }
  return new Response(JSON.stringify(chatCompletionFromResponse(json, model)), { status: response.status, headers });
};