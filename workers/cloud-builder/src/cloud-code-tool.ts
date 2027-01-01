import type { TSchema } from "@sinclair/typebox";
import type {
  AgentTool,
  AgentToolResult,
} from "@stella/runtime/kernel/agent-core/types.js";
import type { Value as TypeBoxValue } from "@sinclair/typebox/value";
import {
  CODE_TOOL_NAME,
  LEGACY_NODE_REPL_TOOL_NAME,
  toolRequiresExplicitApproval,
} from "@stella/runtime/kernel/tools/code-tool.js";
import { CODE_TOOL_HISTORY_SENTENCE } from "@stella/runtime/kernel/tools/defs/code-def.js";
import {
  buildDemotedCodeSuffix,
  describeToolCatalogEntry,
  searchToolCatalog,
  type DemotedToolCatalogEntry,
} from "@stella/runtime/kernel/tools/code-catalog.js";
import {
  BrowserText,
  sanitizeToolVisibleText,
} from "@stella/runtime/kernel/tools/safety.js";
import type { ConnectorToolEntry } from "@stella/runtime/kernel/connectors/connector-tools.js";
import {
  runMemoryRequest,
  type MemoryClient,
} from "@stella/node-shared/memory/memory-client.js";
import { AgentToolSuspendedError } from "@stella/runtime/kernel/agent-core/suspension.js";
import {
  isMapRouteArtifact,
  type MapRouteArtifact,
} from "@stella/contracts/map-artifact";
import {
  boundedJsonPreview,
  cloneBoundedJsonValue,
  truncateUtf8,
  type BoundedJsonLimits,
} from "./cloud-code-bounds.js";
import {
  CLOUD_CODE_MAX_CONCURRENT_TOOL_CALLS,
  CLOUD_CODE_MAX_SOURCE_BYTES,
  CLOUD_CODE_MAX_TIMEOUT_MS,
  CLOUD_CODE_MAX_TOOL_CALLS,
  CLOUD_CODE_NESTED_CALL_MAX_MS,
  CloudCodeNestedToolError,
  executeCloudCode,
  prepareCloudCodeTools,
  type CloudCodeExecutionRequest,
  type CloudCodeExecutionResult,
  type CloudCodeIntrinsic,
  type CloudCodeToolDefinition,
} from "./cloud-code-executor.js";
import {
  CLOUD_CODE_BROWSER_INTRINSIC,
  CLOUD_CODE_CONNECT_INTRINSIC,
  CLOUD_CODE_DESCRIBE_INTRINSIC,
  CLOUD_CODE_HISTORY_INTRINSIC,
  CLOUD_CODE_MEMORY_INTRINSIC,
  CLOUD_CODE_SEARCH_INTRINSIC,
} from "./cloud-code-worker-executor.js";
import { sha256Hex } from "./hash.js";
import { forkAbortTimer } from "@stella/runtime/kernel/tools/effect-runtime.js";
import { codeAgentToolBridge, orchestratorBridgeThread, type CodeAgentToolSpec } from "@stella/contracts/worker-code-mode";
import type {
  CloudBrowserClient,
  CloudBrowserScreenshot,
} from "./cloud-browser.js";
import type { ToolReplayPolicy } from "./tool-replay.js";
import { historyReadOptions, historyReadView } from "@stella/contracts/history-search";
import { drawnPartsAsText } from "@stella/contracts/inline-views";
import type { BuiltinNamespace } from "@stella/contracts/native-api-tools";
import { CHAT_SHOWN_TOOLS, splitViewReviews, shownCallParts, type CodeShownCall } from "@stella/contracts/code-nested-tools";
import { cloudBrowserCodeSentence } from "@stella/contracts/cloud-browser";

const CLOUD_CODE_MODEL_OUTPUT_MAX_BYTES = 50_000;
const CLOUD_CODE_NESTED_RESULT_MAX_BYTES = 128 * 1024;
const MAX_INLINE_TOOL_DESCRIPTION_CHARS = 96_000;
const TOOL_DESCRIPTION_CHUNK_CHARS = 64_000;
const MAX_LIFTED_MAPS = 3;
const MAX_LIFTED_SCREENSHOTS = 3;

type LiftedScreenshot = CloudBrowserScreenshot["image"];

const CODE_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  CODE_TOOL_NAME,
  LEGACY_NODE_REPL_TOOL_NAME,
  "multi_tool_use_parallel",
]);

const cloudCodeToolDescription = (browser: boolean): string =>
  `Run JavaScript with top-level await in Stella's cloud code runtime — a fresh isolated sandbox per call. Call the immutable globals directly: connect, history, tools${browser ? ", and browser" : ""}. End with an expression to return its value; console.log lines come back in a [console] section. Bindings do not persist between calls and there is no cell_id, codeRuntime, or sky${browser ? "" : ", or browser"} in this session, so do the whole computation in one call and return a structured-cloneable value. The sandbox has no network and no secrets of its own; reach the outside world only through tools${browser ? ", connect, and browser" : " and connect"}. ${browser ? `${CLOUD_CODE_BROWSER_SENTENCE} ` : ""}tools exposes allowed Stella tools. tools.$list() returns every exact name (ALL_TOOLS holds each with its access expression); non-identifier names require bracket notation such as tools[\"mcp.server/tool\"](...). A wrong name fails with the closest real ones. Use tools.$search({ query: \"<capability>\" }) for ranked signatures, and tools.$describe(name) for a complete unfamiliar schema. Use Promise.all for independent calls. Nested tools retain permissions, cancellation, and route artifacts, and a failing nested call rejects with the tool's own error so you can catch it; tools requiring explicit approval are unavailable inside code and must be called directly. Every action of a connected service is a tool here too, named <service>_<action> (tools.gmail_send_email) and found with tools.$search; connect manages the connections themselves (connect.documentation()). ` +
  `${CODE_TOOL_HISTORY_SENTENCE} ` +
  `One execution may make at most ${CLOUD_CODE_MAX_TOOL_CALLS} nested tool calls, with at most ${CLOUD_CODE_MAX_CONCURRENT_TOOL_CALLS} running concurrently, and runs its own code for at most ${Math.round(CLOUD_CODE_MAX_TIMEOUT_MS / 1000)} seconds; time spent waiting on a nested call doesn't count, but a nested call that hasn't answered within ${Math.round(CLOUD_CODE_NESTED_CALL_MAX_MS / 60_000)} minutes (less when the reply is running out of time) is stopped and rejects with an error naming it.`;

const CLOUD_CODE_BROWSER_SENTENCE = cloudBrowserCodeSentence({
  screenshots: `attaches a picture to this code call's result (up to ${MAX_LIFTED_SCREENSHOTS} per call)`,
  handoffEnd:
    "Make it the last call in that code cell: the task pauses there, and when it continues, this code call's result says whether sign-in was approved, canceled, or expired; on approval, browser.open the site again and carry on signed in.",
});

const CLOUD_CODE_PARAMETERS = {
  type: "object",
  properties: {
    code: {
      type: "string",
      minLength: 1,
      maxLength: CLOUD_CODE_MAX_SOURCE_BYTES,
      description: "JavaScript to evaluate with top-level await.",
    },
    timeout_ms: {
      type: "integer",
      minimum: 1,
      maximum: CLOUD_CODE_MAX_TIMEOUT_MS,
      description: "Optional evaluation timeout in milliseconds.",
    },
  },
  required: ["code"],
  additionalProperties: false,
} as const;

type CloudCodeParameters = Readonly<{
  code: string;
  timeout_ms?: number;
}>;

export type CloudCodeSourceAgentTool = AgentTool & {
  approval?: unknown;
  outputSchema?: TSchema;
  workingText?: string;
  demoted?: {
    searchTerms?: readonly string[];
    requiredConnectorProvider?: string;
    namespace?: BuiltinNamespace;
  };
  replay?: ToolReplayPolicy;
};

export type CloudConnectClient = Readonly<{
  discover(query: string): Promise<unknown>;
  connectors(): Promise<unknown>;
  addMcp(options: Readonly<Record<string, unknown>>): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  tools(reserved?: ReadonlySet<string>): Promise<ConnectorToolEntry[]>;
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    reserved?: ReadonlySet<string>,
  ): Promise<unknown>;
}>;

export type CloudHistoryClient = Readonly<{
  search(text: string, options: unknown): Promise<unknown>;
  sql(query: string, params: readonly SqlStorageValue[]): unknown;
  read(fromSeq: number, toSeq: number): Promise<unknown>;
  thread?(args: Record<string, unknown>): Promise<unknown>;
}>;

export type CloudCodeExecute = (
  request: CloudCodeExecutionRequest,
) => Promise<CloudCodeExecutionResult>;

export type CreateCloudCodeAgentToolOptions = Readonly<{
  loader: WorkerLoader;
  tools: readonly CloudCodeSourceAgentTool[];
  executionScope: string;
  connect?: CloudConnectClient;
  history?: CloudHistoryClient;
  memory?: MemoryClient;
  browser?: CloudBrowserClient;
  executeCode?: CloudCodeExecute;
  agentTools?: readonly CodeAgentToolSpec[];
  bridgeScope?: string;
  /** When this reply must be answering: nested calls and cells stop by then. */
  deadline?: () => Promise<number | undefined>;
  /** Structured log line: names and times only, never code, arguments or chat text. */
  log?: (event: string, fields: Record<string, unknown>) => void;
}>;

// Listing connected services' tools waits on outside servers; a cell must not wait on it forever.
const CONNECTOR_TOOLS_WAIT_MS = 10_000;

const withinMs = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  new Promise<T>((resolve) => {
    const cancel = forkAbortTimer(ms, () => resolve(fallback));
    promise.then(
      (value) => {
        cancel();
        resolve(value);
      },
      () => {
        cancel();
        resolve(fallback);
      },
    );
  });

const NESTED_RESULT_LIMITS: BoundedJsonLimits = Object.freeze({
  maxBytes: CLOUD_CODE_NESTED_RESULT_MAX_BYTES,
  maxDepth: 16,
  maxNodes: 4_096,
  maxEntries: 4_096,
  maxStringBytes: CLOUD_CODE_NESTED_RESULT_MAX_BYTES,
});

export const isCloudCodeReachableTool = (
  tool: Pick<CloudCodeSourceAgentTool, "name" | "approval">,
): boolean =>
  !CODE_EXCLUDED_TOOL_NAMES.has(tool.name) &&
  !tool.name.startsWith("$") &&
  !toolRequiresExplicitApproval(tool.approval);

const modelTextForResult = (
  result: CloudCodeExecutionResult,
  browserText: BrowserText,
): string => {
  const sections: string[] = [];
  if (result.ok) {
    sections.push(
      result.result === undefined
        ? ""
        : typeof result.result === "string"
          ? result.result
          : boundedJsonPreview(result.result, CLOUD_CODE_MODEL_OUTPUT_MAX_BYTES),
    );
  } else {
    sections.push(`Error (${result.code}): ${result.error}`);
  }
  if (result.logs && result.logs.length > 0) {
    sections.push(`[console]\n${result.logs.join("\n")}`);
  }
  return truncateUtf8(
    sanitizeToolVisibleText(sections.filter(Boolean).join("\n\n"), {
      keep: (value) => browserText.has(value),
    }),
    CLOUD_CODE_MODEL_OUTPUT_MAX_BYTES,
  );
};

const textOfContent = (
  content: AgentToolResult<unknown>["content"],
): string | null => {
  if (content.length === 1 && content[0]?.type === "text") {
    return content[0].text;
  }
  const texts = content.flatMap((block) =>
    block.type === "text" ? [block.text] : [],
  );
  return texts.length === content.length && texts.length > 0
    ? texts.join("\n")
    : null;
};

const structuredText = (text: string): unknown => {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text;
  }
};

const nestedValueForCode = (
  rawName: string,
  result: AgentToolResult<unknown>,
): unknown => {
  if (result.isError) {
    throw new CloudCodeNestedToolError(
      textOfContent(result.content.filter((block) => block.type === "text")) ?? `Nested tool "${rawName}" failed.`,
    );
  }
  const pictured = result.content.some((block) => block.type === "image");
  const text = textOfContent(pictured ? result.content.filter((block) => block.type === "text") : result.content);
  const value = cloneBoundedJsonValue(
    text === null ? { content: result.content } : structuredText(text),
    NESTED_RESULT_LIMITS,
  );
  if (!value.ok) {
    throw new CloudCodeNestedToolError(
      `Nested tool "${rawName}" returned too much data.`,
    );
  }
  return value.value;
};

const collectLiftedMaps = (
  details: unknown,
  sink: MapRouteArtifact[],
): void => {
  if (!details || typeof details !== "object" || Array.isArray(details)) return;
  const record = details as Record<string, unknown>;
  const candidates = Array.isArray(record.maps) ? record.maps : [record.map];
  for (const candidate of candidates) {
    if (sink.length >= MAX_LIFTED_MAPS) return;
    if (isMapRouteArtifact(candidate)) sink.push(candidate);
  }
};

// Workers forbid `new Function`, so only a validator without code generation
// (TypeBox's `Value.Check`, not Ajv) can run here.
type TypeBoxValueModule = typeof TypeBoxValue;

let typeBoxValuePromise: Promise<TypeBoxValueModule> | undefined;

const loadTypeBoxValue = (): Promise<TypeBoxValueModule> =>
  (typeBoxValuePromise ??= import("@sinclair/typebox/value").then(
    (module) => module.Value,
  ));

type LiftedArtifacts = {
  callId: string;
  maps: MapRouteArtifact[];
  shownCalls: CodeShownCall[];
  pictures: { data: string; mimeType: string }[];
};

const definitionForBridgedTool = (
  tool: CodeAgentToolSpec,
  bridgeThread: string | undefined,
  lifted: Map<string, LiftedArtifacts>,
): CloudCodeToolDefinition => ({
  rawName: tool.name,
  description: tool.description,
  inputSchema: tool.parameters,
  approval: "not_required",
  execute: async (input, context) => {
    const callId = lifted.get(context.executionId)?.callId;
    const bridge = callId && bridgeThread ? codeAgentToolBridge({ threadId: bridgeThread, callId }) : undefined;
    if (!bridge) {
      throw new CloudCodeNestedToolError(`A background code job can't call ${tool.name}; do that from a new code call.`);
    }
    const outcome = await bridge(tool.name, asRecord(input));
    if (outcome.isError) throw new CloudCodeNestedToolError(outcome.text || `${tool.name} failed and gave no reason.`);
    return outcome.text;
  },
});

const definitionForAgentTool = (
  tool: CloudCodeSourceAgentTool,
  value: TypeBoxValueModule,
  lifted: Map<string, LiftedArtifacts>,
): CloudCodeToolDefinition => ({
  rawName: tool.name,
  description: tool.description,
  inputSchema: tool.parameters,
  ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
  approval: toolRequiresExplicitApproval(tool.approval)
    ? "required"
    : "not_required",
  execute: async (input, context) => {
    if (
      Object.getOwnPropertySymbols(tool.parameters).includes(
        Symbol.for("TypeBox.Kind"),
      ) &&
      !value.Check(tool.parameters, input)
    ) {
      throw new CloudCodeNestedToolError(
        `Nested tool "${tool.name}" received invalid arguments.`,
      );
    }
    const result = await tool.execute(
      context.toolCallId,
      input as Record<string, unknown>,
      context.signal,
    );
    const sink = lifted.get(context.executionId);
    if (sink) {
      collectLiftedMaps(result.details, sink.maps);
      for (const block of result.content) {
        if (block.type === "image" && sink.pictures.length < MAX_LIFTED_SCREENSHOTS) sink.pictures.push({ data: block.data, mimeType: block.mimeType });
      }
      if (CHAT_SHOWN_TOOLS.has(tool.name)) {
        const shown = shownCallParts(tool.name, asRecord(input), result.details);
        sink.shownCalls.push({
          id: context.toolCallId,
          toolName: tool.name,
          args: shown.args,
          text: textOfContent(result.content) ?? "",
          ...(shown.details !== undefined ? { details: shown.details } : {}),
          ...(result.isError ? { isError: true as const } : {}),
        });
      }
    }
    return nestedValueForCode(tool.name, result);
  },
});

const catalogEntryForTool = (
  tool: CloudCodeSourceAgentTool,
): DemotedToolCatalogEntry & {
  description: string;
  parameters: Record<string, unknown>;
} => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters as unknown as Record<string, unknown>,
  ...(tool.outputSchema
    ? { outputSchema: tool.outputSchema as unknown as Record<string, unknown> }
    : {}),
  ...(tool.approval !== undefined ? { approval: tool.approval } : {}),
  ...(tool.label ? { label: tool.label } : {}),
  ...(tool.workingText ? { workingText: tool.workingText } : {}),
  ...(tool.demoted ? { demoted: tool.demoted } : {}),
});

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const searchIntrinsic =
  (catalog: readonly DemotedToolCatalogEntry[]): CloudCodeIntrinsic =>
  async (input) => {
    const args = asRecord(input);
    const query = typeof args.query === "string" ? args.query : "";
    if (!query.trim()) {
      throw new Error("tools.$search requires a non-empty query string.");
    }
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    return searchToolCatalog(catalog, query, limit);
  };

const describeIntrinsic =
  (
    catalog: readonly (DemotedToolCatalogEntry & {
      description: string;
      parameters: Record<string, unknown>;
    })[],
  ): CloudCodeIntrinsic =>
  async (input) => {
    const args = asRecord(input);
    const name = typeof args.name === "string" ? args.name.trim() : "";
    const tool = catalog.find((entry) => entry.name === name);
    if (!tool) {
      throw new Error(
        `Tool "${name}" is unknown or not available to describe in this context.`,
      );
    }
    const description = describeToolCatalogEntry(tool);
    const serialized = JSON.stringify(description);
    const cursor = typeof args.cursor === "number" ? args.cursor : undefined;
    if (serialized.length <= MAX_INLINE_TOOL_DESCRIPTION_CHARS) {
      if (cursor !== undefined && cursor !== 0) {
        throw new Error(
          `Tool "${name}" does not have another description page.`,
        );
      }
      return description;
    }
    const start = cursor ?? 0;
    if (start >= serialized.length) {
      throw new Error(
        `Tool "${name}" description cursor is past the end of the document.`,
      );
    }
    let end = Math.min(serialized.length, start + TOOL_DESCRIPTION_CHUNK_CHARS);
    if (end < serialized.length && /[\uD800-\uDBFF]/.test(serialized.charAt(end - 1))) {
      end -= 1;
    }
    const nextCursor = end < serialized.length ? end : undefined;
    return {
      name,
      complete: nextCursor === undefined,
      format: "lossless-json-chunks",
      totalChars: serialized.length,
      totalBytes: new TextEncoder().encode(serialized).byteLength,
      sha256: await sha256Hex(serialized),
      cursor: start,
      chunk: serialized.slice(start, end),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      instruction:
        "Concatenate chunk values in cursor order, requesting each nextCursor with await tools.$describe(name, { cursor: nextCursor }), then JSON.parse the exact combined string. No schema fields were clipped.",
    };
  };

type ConnectMethod = "discover" | "connectors" | "addMcp" | "remove";

const CONNECT_METHODS: ReadonlySet<string> = new Set<ConnectMethod>([
  "discover",
  "connectors",
  "addMcp",
  "remove",
]);

const connectIntrinsic =
  (client: CloudConnectClient | undefined): CloudCodeIntrinsic =>
  async (input) => {
    const request = asRecord(input);
    const method = typeof request.method === "string" ? request.method : "";
    if (!CONNECT_METHODS.has(method)) {
      throw new Error(`connect.${method || "?"} is not a connect method.`);
    }
    if (!client) {
      throw new Error(
        "connect is unavailable in this session: connected services could not be reached.",
      );
    }
    return await invokeCloudConnect(
      client,
      method,
      Array.isArray(request.args) ? request.args : [],
    );
  };

export const invokeCloudConnect = async (
  client: CloudConnectClient,
  method: string,
  args: readonly unknown[],
): Promise<unknown> => {
  if (!CONNECT_METHODS.has(method)) {
    throw new Error(`connect.${method || "?"} is not a connect method.`);
  }
  switch (method as ConnectMethod) {
    case "discover":
      return await client.discover(String(args[0] ?? ""));
    case "connectors":
      return await client.connectors();
    case "addMcp":
      return await client.addMcp(asRecord(args[0]));
    case "remove":
      return await client.remove(String(args[0] ?? ""));
  }
};

const historyIntrinsic =
  (client: CloudHistoryClient | undefined): CloudCodeIntrinsic =>
  async (input) => {
    const request = asRecord(input);
    const args = Array.isArray(request.args) ? request.args : [];
    if (!client) {
      throw new Error("history is unavailable in this session.");
    }
    const threadOf = (options: unknown): string | undefined => {
      const thread = asRecord(options).thread;
      return typeof thread === "string" && thread.trim() ? thread.trim() : undefined;
    };
    const elsewhere = async (query: Record<string, unknown>) => {
      if (!client.thread) throw new Error("Other threads' history is unavailable in this session.");
      return await client.thread(query);
    };
    switch (request.method) {
      case "threads":
        return await elsewhere({ op: "threads" });
      case "search": {
        if (typeof args[0] !== "string" || !args[0].trim()) {
          throw new Error("history.search requires the text to look for.");
        }
        const thread = threadOf(args[1]);
        if (thread) {
          const { thread: _thread, ...options } = asRecord(args[1]);
          return await elsewhere({ op: "search", text: args[0], options, thread });
        }
        return await client.search(args[0], args[1] ?? {});
      }
      case "sql":
        if (typeof args[0] !== "string" || !args[0].trim()) {
          throw new Error("history.sql requires a non-empty query string.");
        }
        if (args[1] !== undefined && !Array.isArray(args[1])) {
          throw new Error("history.sql params must be an array.");
        }
        return client.sql(args[0], (args[1] ?? []) as SqlStorageValue[]);
      case "read":
        if (!Number.isSafeInteger(args[0]) || !Number.isSafeInteger(args[1])) {
          throw new Error("history.read requires integer fromSeq and toSeq.");
        }
        {
          const options = asRecord(args[2]);
          const view = options.raw === true ? undefined : historyReadOptions(options);
          const thread = threadOf(options);
          const rows = thread
            ? await elsewhere({ op: "read", fromSeq: args[0], toSeq: args[1], thread })
            : await client.read(args[0] as number, args[1] as number);
          return view ? historyReadView(rows, view, drawnPartsAsText) : rows;
        }
      default:
        throw new Error(
          `history.${String(request.method ?? "?")} is not a history method.`,
        );
    }
  };

const memoryIntrinsic =
  (client: MemoryClient): CloudCodeIntrinsic =>
  async (input) =>
    await runMemoryRequest(client, input);

const isScreenshotResult = (
  value: unknown,
): value is CloudBrowserScreenshot =>
  Boolean(value) &&
  typeof value === "object" &&
  typeof (value as { image?: { data?: unknown } }).image?.data === "string";

const browserIntrinsic =
  (
    client: CloudBrowserClient,
    screenshots: Map<string, LiftedScreenshot[]>,
    texts: ReadonlyMap<string, BrowserText>,
  ): CloudCodeIntrinsic =>
  async (input, context) => {
    const request = asRecord(input);
    const method = typeof request.method === "string" ? request.method : "";
    const args = Array.isArray(request.args) ? request.args : [];
    if (method === "screenshot") {
      const sink = screenshots.get(context.executionId);
      if (!sink) throw new Error("browser.screenshot ran outside a code call.");
      if (sink.length >= MAX_LIFTED_SCREENSHOTS) {
        throw new Error(
          `One code call can take at most ${MAX_LIFTED_SCREENSHOTS} screenshots.`,
        );
      }
      const result = await client.call(method, args, context.signal);
      if (!isScreenshotResult(result)) {
        throw new Error("Cloud browser returned an invalid screenshot.");
      }
      sink.push(result.image);
      return {
        screenshot: `attached as image ${sink.length} of this code call's result`,
        width: result.image.width,
        height: result.image.height,
      };
    }
    const text = texts.get(context.executionId);
    try {
      const result = await client.call(method, args, context.signal);
      text?.add(result);
      return result;
    } catch (error) {
      if (error instanceof Error) text?.add(error.message);
      throw error;
    }
  };

export type CloudCodeAgentTool = AgentTool & {
  without(names: readonly string[]): AgentTool;
};

export const createCloudCodeAgentTool = async (
  options: CreateCloudCodeAgentToolOptions,
): Promise<CloudCodeAgentTool> => {
  const sourceTools = options.tools.filter(isCloudCodeReachableTool);
  const value = await loadTypeBoxValue();
  const lifted = new Map<string, LiftedArtifacts>();
  const liftedScreenshots = new Map<string, LiftedScreenshot[]>();
  const browserTexts = new Map<string, BrowserText>();
  const bridgedTools = options.agentTools ?? [];
  const definitions = [
    ...sourceTools.map((tool) => definitionForAgentTool(tool, value, lifted)),
    ...bridgedTools.map((tool) =>
      definitionForBridgedTool(tool, options.bridgeScope ? orchestratorBridgeThread(options.bridgeScope) : undefined, lifted),
    ),
  ];
  const prepared = await prepareCloudCodeTools(definitions);
  const preparedWithout = new Map<string, ReturnType<typeof prepareCloudCodeTools>>();
  const toolsWithout = (withheld: ReadonlySet<string>) => {
    if (withheld.size === 0) return Promise.resolve(prepared);
    const key = [...withheld].sort().join("\0");
    let next = preparedWithout.get(key);
    if (!next) {
      next = prepareCloudCodeTools(
        definitions.filter((definition) => !withheld.has(definition.rawName)),
      );
      preparedWithout.set(key, next);
    }
    return next;
  };
  const catalog: ReturnType<typeof catalogEntryForTool>[] = [
    ...sourceTools.map(catalogEntryForTool),
    ...bridgedTools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
  ];
  const demoted = catalog.filter((entry) => entry.demoted !== undefined);
  const reservedNames: ReadonlySet<string> = new Set(catalog.map((entry) => entry.name));
  const connect = options.connect;
  const intrinsics: Record<string, CloudCodeIntrinsic> = {
    [CLOUD_CODE_CONNECT_INTRINSIC]: connectIntrinsic(connect),
    [CLOUD_CODE_HISTORY_INTRINSIC]: historyIntrinsic(options.history),
    ...(options.browser
      ? {
          [CLOUD_CODE_BROWSER_INTRINSIC]: browserIntrinsic(
            options.browser,
            liftedScreenshots,
            browserTexts,
          ),
        }
      : {}),
    ...(options.memory
      ? {
          [CLOUD_CODE_MEMORY_INTRINSIC]: memoryIntrinsic(options.memory),
        }
      : {}),
  };
  const executeCode = options.executeCode ?? executeCloudCode;

  const executeWithout =
    (withheld: ReadonlySet<string>): AgentTool["execute"] =>
    async (toolCallId, params, signal) => {
      const args = params as CloudCodeParameters;
      const executionId = `code:${await sha256Hex(
        `${options.executionScope}\0${toolCallId}`,
      )}`;
      const sink: LiftedArtifacts = { callId: toolCallId, maps: [], shownCalls: [], pictures: [] };
      lifted.set(executionId, sink);
      const screenshots: LiftedScreenshot[] = [];
      liftedScreenshots.set(executionId, screenshots);
      const browserText = new BrowserText();
      browserTexts.set(executionId, browserText);
      const deadlineAt = await options.deadline?.().catch(() => undefined);
      const connectorTools =
        connect && /\btools\b|\bALL_TOOLS\b/u.test(args.code)
          ? await withinMs(connect.tools(reservedNames), CONNECTOR_TOOLS_WAIT_MS, [])
          : [];
      const liveCatalog = [
        ...catalog.filter((entry) => !withheld.has(entry.name)),
        ...connectorTools,
      ];
      let result: CloudCodeExecutionResult;
      try {
        result = await executeCode({
          loader: options.loader,
          code: args.code,
          tools: await toolsWithout(withheld),
          executionId,
          intrinsics: {
            ...intrinsics,
            [CLOUD_CODE_SEARCH_INTRINSIC]: searchIntrinsic(liveCatalog),
            [CLOUD_CODE_DESCRIBE_INTRINSIC]: describeIntrinsic(liveCatalog),
          },
          ...(connect && connectorTools.length > 0
            ? {
                dynamicTools: Object.fromEntries(
                  connectorTools.map((entry) => [
                    entry.name,
                    async (input: unknown) =>
                      await connect.callTool(entry.name, asRecord(input), reservedNames),
                  ]),
                ),
              }
            : {}),
          ...(args.timeout_ms === undefined
            ? {}
            : { timeoutMs: args.timeout_ms }),
          ...(signal ? { signal } : {}),
          ...(deadlineAt !== undefined ? { deadlineAt } : {}),
          onStop: (stop) =>
            options.log?.("cloud_code_stopped", {
              callId: toolCallId,
              reason: stop.reason,
              calls: stop.calls,
              ...(stop.cleanup ? { cleanup: stop.cleanup } : {}),
            }),
        });
      } finally {
        lifted.delete(executionId);
        liftedScreenshots.delete(executionId);
        browserTexts.delete(executionId);
      }
      const suspension = options.browser?.suspension();
      if (suspension) throw new AgentToolSuspendedError(suspension);
      const { maps } = sink;
      const { shownCalls, withReviews } = splitViewReviews(sink.shownCalls);
      const text = withReviews(modelTextForResult(result, browserText));
      return {
        content: [
          { type: "text", text },
          ...[...screenshots, ...sink.pictures].map((image) => ({
            type: "image" as const,
            data: image.data,
            mimeType: image.mimeType,
          })),
        ],
        details: {
          code: result.ok
            ? { ok: true, output: text, toolCallId }
            : {
                ok: false,
                code: result.code,
                error: result.error,
                ...(result.nestedTool ? { nestedTool: result.nestedTool } : {}),
                ...(result.executorErrorName ? { executorErrorName: result.executorErrorName } : {}),
                ...(result.tool ? { tool: result.tool } : {}),
                ...(result.cleanup ? { cleanup: result.cleanup } : {}),
                toolCallId,
              },
          ...(maps.length > 0 ? { maps } : {}),
          ...(shownCalls.length > 0 ? { shownCalls } : {}),
        },
        isError: !result.ok,
      };
    };
  const tool: AgentTool = {
    name: CODE_TOOL_NAME,
    label: "Code",
    workingText: "Running code",
    description: `${cloudCodeToolDescription(Boolean(options.browser))}${buildDemotedCodeSuffix(demoted)}`,
    parameters: CLOUD_CODE_PARAMETERS as unknown as TSchema,
    execute: executeWithout(new Set()),
  };
  return {
    ...tool,
    without: (names) => ({ ...tool, execute: executeWithout(new Set(names)) }),
  };
};
