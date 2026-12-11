/**
 * The tools-only MCP server Stella exposes to agent CLIs, with the wire behavior of
 * @modelcontextprotocol/sdk 1.32's `Server`: protocol-version negotiation, ping,
 * cancellation, progress notifications, the JSON-RPC message classification and
 * response shapes, and its error codes and `MCP error <code>: …` messages.
 */

export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

export enum ErrorCode {
  ConnectionClosed = -32000,
  RequestTimeout = -32001,
  ParseError = -32700,
  InvalidRequest = -32600,
  MethodNotFound = -32601,
  InvalidParams = -32602,
  InternalError = -32603,
}

export class McpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`MCP error ${code}: ${message}`);
    this.name = "McpError";
  }
}

export type RequestId = string | number;
type JsonObject = { [key: string]: unknown };

export type JSONRPCRequest = { jsonrpc: "2.0"; id: RequestId; method: string; params?: JsonObject };
export type JSONRPCNotification = { jsonrpc: "2.0"; method: string; params?: JsonObject };
export type JSONRPCResultResponse = { jsonrpc: "2.0"; id: RequestId; result: JsonObject };
export type JSONRPCErrorResponse = { jsonrpc: "2.0"; id?: RequestId; error: { code: number; message: string; data?: unknown } };
export type JSONRPCMessage = JSONRPCRequest | JSONRPCNotification | JSONRPCResultResponse | JSONRPCErrorResponse;

export type McpTransport = {
  sessionId?: string;
  start: () => Promise<void>;
  send: (message: JSONRPCMessage, options?: { relatedRequestId?: RequestId }) => Promise<void>;
  close: () => Promise<void>;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
};

export type TextContent = { type: "text"; text: string; annotations?: JsonObject; _meta?: JsonObject };
export type ImageContent = { type: "image"; data: string; mimeType: string; annotations?: JsonObject; _meta?: JsonObject };
export type ContentBlock = TextContent | ImageContent;

export type CallToolResult = {
  _meta?: JsonObject;
  content: ContentBlock[];
  structuredContent?: JsonObject;
  isError?: boolean;
  [key: string]: unknown;
};

export type CallToolRequest = {
  method: "tools/call";
  params: {
    _meta?: { progressToken?: string | number; [key: string]: unknown };
    task?: { ttl?: number };
    name: string;
    arguments?: Record<string, unknown>;
  };
};

export type ProgressNotification = {
  method: "notifications/progress";
  params: { progressToken: string | number; progress: number; total?: number; message?: string };
};

export type CallToolExtra = {
  signal: AbortSignal;
  sessionId?: string;
  requestId: RequestId;
  _meta?: JsonObject;
  sendNotification: (notification: ProgressNotification) => Promise<void>;
};

export type ServerInfo = { name: string; version: string; title?: string };
export type ListToolsHandler = () => Promise<{ tools: unknown[] }>;
export type CallToolHandler = (request: CallToolRequest, extra: CallToolExtra) => Promise<CallToolResult>;

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const isRequestId = (value: unknown): value is RequestId => typeof value === "string" || Number.isInteger(value);
const hasOnly = (value: JsonObject, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const paramsOk = (value: JsonObject) => !("params" in value) || value.params === undefined || isObject(value.params);

const isRequest = (value: unknown): value is JSONRPCRequest =>
  isObject(value) &&
  hasOnly(value, ["jsonrpc", "id", "method", "params"]) &&
  value.jsonrpc === "2.0" &&
  isRequestId(value.id) &&
  typeof value.method === "string" &&
  paramsOk(value);

const isNotification = (value: unknown): value is JSONRPCNotification =>
  isObject(value) &&
  hasOnly(value, ["jsonrpc", "method", "params"]) &&
  value.jsonrpc === "2.0" &&
  typeof value.method === "string" &&
  paramsOk(value);

const isResponse = (value: unknown): boolean =>
  isObject(value) &&
  value.jsonrpc === "2.0" &&
  ((hasOnly(value, ["jsonrpc", "id", "result"]) && isRequestId(value.id) && isObject(value.result)) ||
    (hasOnly(value, ["jsonrpc", "id", "error"]) &&
      (value.id === undefined || isRequestId(value.id)) &&
      isObject(value.error) &&
      Number.isInteger(value.error.code) &&
      typeof value.error.message === "string"));

const isBase64 = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    atob(value);
    return true;
  } catch {
    return false;
  }
};

const ANNOTATION_KEYS = ["audience", "priority", "lastModified"] as const;
const pick = (value: JsonObject, keys: readonly string[]) => {
  const out: JsonObject = {};
  for (const key of keys) if (value[key] !== undefined) out[key] = value[key];
  return out;
};

const contentBlock = (block: unknown, index: number): ContentBlock | JsonObject => {
  if (!isObject(block)) throw new Error(`content[${index}] must be an object`);
  const annotations = isObject(block.annotations) ? pick(block.annotations, ANNOTATION_KEYS) : undefined;
  const tail = { ...(annotations ? { annotations } : {}), ...(isObject(block._meta) ? { _meta: block._meta } : {}) };
  switch (block.type) {
    case "text":
      if (typeof block.text !== "string") break;
      return { type: "text", text: block.text, ...tail };
    case "image":
    case "audio":
      if (!isBase64(block.data) || typeof block.mimeType !== "string") break;
      return { type: block.type, data: block.data, mimeType: block.mimeType, ...tail };
    case "resource_link":
      if (typeof block.name !== "string" || typeof block.uri !== "string") break;
      return {
        ...pick(block, ["name", "title", "icons", "uri", "description", "mimeType", "size"]),
        ...(annotations ? { annotations } : {}),
        ...(isObject(block._meta) ? { _meta: block._meta } : {}),
        type: "resource_link",
      };
    case "resource": {
      const resource = block.resource;
      if (!isObject(resource) || typeof resource.uri !== "string") break;
      const base = pick(resource, ["uri", "mimeType", "_meta"]);
      if (typeof resource.text === "string") return { type: "resource", resource: { ...base, text: resource.text }, ...tail };
      if (isBase64(resource.blob)) return { type: "resource", resource: { ...base, blob: resource.blob }, ...tail };
      break;
    }
  }
  throw new Error(`content[${index}] is not a valid content block`);
};

/** CallToolResultSchema's parse: `content` defaults to [], blocks are normalized, other keys pass through. */
const normalizeCallToolResult = (result: unknown): CallToolResult => {
  if (!isObject(result)) throw new Error("result must be an object");
  const { _meta, content, structuredContent, isError, ...rest } = result;
  if (_meta !== undefined && !isObject(_meta)) throw new Error("_meta must be an object");
  if (content !== undefined && !Array.isArray(content)) throw new Error("content must be an array");
  if (structuredContent !== undefined && !isObject(structuredContent)) throw new Error("structuredContent must be an object");
  if (isError !== undefined && typeof isError !== "boolean") throw new Error("isError must be a boolean");
  return {
    ...(_meta !== undefined ? { _meta } : {}),
    content: ((content as unknown[] | undefined) ?? []).map(contentBlock) as ContentBlock[],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isError !== undefined ? { isError } : {}),
    ...rest,
  };
};

const parseMeta = (meta: unknown): JsonObject | undefined => {
  if (meta === undefined) return undefined;
  if (!isObject(meta)) throw new Error("params._meta must be an object");
  const token = meta.progressToken;
  if (token !== undefined && typeof token !== "string" && !Number.isInteger(token)) {
    throw new Error("params._meta.progressToken must be a string or an integer");
  }
  return meta;
};

const parseCallToolRequest = (request: JSONRPCRequest): CallToolRequest => {
  const params = request.params;
  if (!isObject(params)) throw new Error("params must be an object");
  const _meta = parseMeta(params._meta);
  if (params.task !== undefined && (!isObject(params.task) || (params.task.ttl !== undefined && typeof params.task.ttl !== "number"))) {
    throw new Error("params.task must be an object with an optional numeric ttl");
  }
  if (typeof params.name !== "string") throw new Error("params.name must be a string");
  if (params.arguments !== undefined && !isObject(params.arguments)) throw new Error("params.arguments must be an object");
  return {
    method: "tools/call",
    params: {
      ...(_meta !== undefined ? { _meta } : {}),
      ...(params.task !== undefined ? { task: params.task as { ttl?: number } } : {}),
      name: params.name,
      ...(params.arguments !== undefined ? { arguments: params.arguments as Record<string, unknown> } : {}),
    },
  };
};

const parseInitialize = (request: JSONRPCRequest): { protocolVersion: string } => {
  const params = request.params;
  if (!isObject(params)) throw new Error("params must be an object");
  parseMeta(params._meta);
  if (typeof params.protocolVersion !== "string") throw new Error("params.protocolVersion must be a string");
  if (!isObject(params.capabilities)) throw new Error("params.capabilities must be an object");
  const info = params.clientInfo;
  if (!isObject(info) || typeof info.name !== "string" || typeof info.version !== "string") {
    throw new Error("params.clientInfo must have a string name and version");
  }
  return { protocolVersion: params.protocolVersion };
};

const parseOptionalParams = (request: JSONRPCRequest) => {
  if (request.params === undefined) return;
  if (!isObject(request.params)) throw new Error("params must be an object");
  parseMeta(request.params._meta);
};

export class McpServer {
  private transport?: McpTransport;
  private readonly handlerControllers = new Map<RequestId, AbortController>();
  private listTools?: ListToolsHandler;
  private callTool?: CallToolHandler;
  onerror?: (error: Error) => void;

  constructor(
    private readonly serverInfo: ServerInfo,
    private readonly options: { capabilities: { tools: JsonObject }; instructions?: string },
  ) {}

  onListTools(handler: ListToolsHandler) {
    this.listTools = handler;
  }

  onCallTool(handler: CallToolHandler) {
    this.callTool = handler;
  }

  async connect(transport: McpTransport): Promise<void> {
    if (this.transport) {
      throw new Error(
        "Already connected to a transport. Call close() before connecting to a new transport, or use a separate Protocol instance per connection.",
      );
    }
    this.transport = transport;
    const previousClose = transport.onclose;
    transport.onclose = () => {
      previousClose?.();
      this.handleClose();
    };
    const previousError = transport.onerror;
    transport.onerror = (error) => {
      previousError?.(error);
      this.onerror?.(error);
    };
    const previousMessage = transport.onmessage;
    transport.onmessage = (message) => {
      previousMessage?.(message);
      if (isResponse(message)) {
        this.onerror?.(new Error(`Received a response for an unknown message ID: ${JSON.stringify(message)}`));
      } else if (isRequest(message)) {
        this.handleRequest(message);
      } else if (isNotification(message)) {
        this.handleNotification(message);
      } else {
        this.onerror?.(new Error(`Unknown message type: ${JSON.stringify(message)}`));
      }
    };
    await transport.start();
  }

  async close(): Promise<void> {
    await this.transport?.close();
  }

  private handleClose() {
    for (const controller of this.handlerControllers.values()) controller.abort();
    this.handlerControllers.clear();
    this.transport = undefined;
  }

  private handleNotification(notification: JSONRPCNotification) {
    if (notification.method !== "notifications/cancelled") return;
    const params = notification.params;
    if (!isObject(params) || !isRequestId(params.requestId)) return;
    if (params.reason !== undefined && typeof params.reason !== "string") return;
    if (!params.requestId) return;
    this.handlerControllers.get(params.requestId)?.abort(params.reason);
  }

  private handler(request: JSONRPCRequest): ((extra: CallToolExtra) => Promise<JsonObject>) | undefined {
    switch (request.method) {
      case "initialize":
        return async () => {
          const { protocolVersion } = parseInitialize(request);
          return {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion) ? protocolVersion : LATEST_PROTOCOL_VERSION,
            capabilities: this.options.capabilities,
            serverInfo: this.serverInfo,
            ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
          };
        };
      case "ping":
        return async () => {
          parseOptionalParams(request);
          return {};
        };
      case "tools/list": {
        const listTools = this.listTools;
        if (!listTools) return undefined;
        return async () => {
          parseOptionalParams(request);
          return listTools();
        };
      }
      case "tools/call": {
        const callTool = this.callTool;
        if (!callTool) return undefined;
        return async (extra) => {
          const result = await callTool(parseCallToolRequest(request), extra);
          try {
            return normalizeCallToolResult(result);
          } catch (error) {
            throw new McpError(ErrorCode.InvalidParams, `Invalid tools/call result: ${(error as Error).message}`);
          }
        };
      }
      default:
        return undefined;
    }
  }

  private handleRequest(request: JSONRPCRequest) {
    const transport = this.transport;
    const handler = this.handler(request);
    if (!handler) {
      transport
        ?.send({ jsonrpc: "2.0", id: request.id, error: { code: ErrorCode.MethodNotFound, message: "Method not found" } })
        .catch((error) => this.onerror?.(new Error(`Failed to send an error response: ${error}`)));
      return;
    }
    const controller = new AbortController();
    this.handlerControllers.set(request.id, controller);
    const extra: CallToolExtra = {
      signal: controller.signal,
      ...(transport?.sessionId !== undefined ? { sessionId: transport.sessionId } : {}),
      requestId: request.id,
      ...(isObject(request.params?._meta) ? { _meta: request.params._meta } : {}),
      sendNotification: async (notification) => {
        if (controller.signal.aborted) return;
        if (!this.transport) throw new Error("Not connected");
        await this.transport.send({ ...notification, jsonrpc: "2.0" } as JSONRPCMessage, { relatedRequestId: request.id });
      },
    };
    Promise.resolve()
      .then(() => handler(extra))
      .then(
        async (result) => {
          if (controller.signal.aborted) return;
          await transport?.send({ result, jsonrpc: "2.0", id: request.id } as JSONRPCMessage);
        },
        async (error: { code?: unknown; message?: string; data?: unknown }) => {
          if (controller.signal.aborted) return;
          await transport?.send({
            jsonrpc: "2.0",
            id: request.id,
            error: {
              code: Number.isSafeInteger(error.code) ? (error.code as number) : ErrorCode.InternalError,
              message: error.message ?? "Internal error",
              ...(error.data !== undefined ? { data: error.data } : {}),
            },
          });
        },
      )
      .catch((error) => this.onerror?.(new Error(`Failed to send response: ${error}`)))
      .finally(() => {
        if (this.handlerControllers.get(request.id) === controller) this.handlerControllers.delete(request.id);
      });
  }
}
