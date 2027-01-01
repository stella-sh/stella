import type {
  ExecuteResult,
  Executor,
  ResolvedProvider,
  ToolDispatcher,
} from "@cloudflare/codemode";

import { CONNECT_DOCUMENTATION } from "@stella/runtime/kernel/connectors/connect-documentation.js";
import { codeToolAliasMap } from "@stella/runtime/kernel/tools/code-call-guide.js";

type CloudflareCodeModeModule = typeof import("@cloudflare/codemode");

export const CLOUD_CODE_SEARCH_INTRINSIC = "$search";
export const CLOUD_CODE_DESCRIBE_INTRINSIC = "$describe";
export const CLOUD_CODE_CONNECT_INTRINSIC = "$connect";
export const CLOUD_CODE_HISTORY_INTRINSIC = "$history";
export const CLOUD_CODE_BROWSER_INTRINSIC = "$browser";
export const CLOUD_CODE_MEMORY_INTRINSIC = "$memory";
export const CLOUD_CODE_INTRINSIC_NAMES: ReadonlySet<string> = new Set([
  CLOUD_CODE_SEARCH_INTRINSIC,
  CLOUD_CODE_DESCRIBE_INTRINSIC,
  CLOUD_CODE_CONNECT_INTRINSIC,
  CLOUD_CODE_HISTORY_INTRINSIC,
  CLOUD_CODE_BROWSER_INTRINSIC,
  CLOUD_CODE_MEMORY_INTRINSIC,
]);


let cloudflareCodeModePromise: Promise<CloudflareCodeModeModule> | undefined;

export const loadCloudflareCodeMode = (): Promise<CloudflareCodeModeModule> =>
  (cloudflareCodeModePromise ??= import("@cloudflare/codemode"));

export const CLOUD_CODE_WORKER_VALUE_MAX_BYTES = 8 * 1024 * 1024;
export const CLOUD_CODE_WORKER_MAX_VALUE_DEPTH = 16;
export const CLOUD_CODE_WORKER_MAX_VALUE_NODES = 200_000;
export const CLOUD_CODE_WORKER_MAX_VALUE_ENTRIES = 200_000;
export const CLOUD_CODE_WORKER_MAX_STRING_BYTES = 8 * 1024 * 1024;

const WORKER_MAX_LOG_LINES = 100;
const WORKER_MAX_LOG_LINE_BYTES = 4_000;
const WORKER_MAX_LOG_TOTAL_BYTES = 100_000;
const RESOURCE_LIMIT_MARKER = "__STELLA_CLOUD_CODE_RESOURCE_LIMIT__";

export type StellaWorkerCleanupStatus =
  | "disposed"
  | "dispose_failed"
  | "executor_dispose_unavailable";

export type StellaExecuteResult = ExecuteResult & {
  nestedTool?: string;
  executorErrorName?: string;
};

export interface StellaDisposableExecutor extends Executor {
  execute(...args: Parameters<Executor["execute"]>): Promise<StellaExecuteResult>;
  dispose?: () =>
    | StellaWorkerCleanupStatus
    | Promise<StellaWorkerCleanupStatus | void>
    | void;
}

type CodeEntrypoint = Readonly<{
  evaluate: (
    dispatchers: Record<string, ToolDispatcher>,
  ) => Promise<ExecuteResult & { nestedTool?: string }>;
}>;

const CHILD_RUNTIME = String.raw`
const __RESOURCE_LIMIT = "${RESOURCE_LIMIT_MARKER}";
const __MAX_VALUE_BYTES = ${CLOUD_CODE_WORKER_VALUE_MAX_BYTES};
const __MAX_VALUE_DEPTH = ${CLOUD_CODE_WORKER_MAX_VALUE_DEPTH};
const __MAX_VALUE_NODES = ${CLOUD_CODE_WORKER_MAX_VALUE_NODES};
const __MAX_VALUE_ENTRIES = ${CLOUD_CODE_WORKER_MAX_VALUE_ENTRIES};
const __MAX_STRING_BYTES = ${CLOUD_CODE_WORKER_MAX_STRING_BYTES};
const __MAX_LOG_LINES = ${WORKER_MAX_LOG_LINES};
const __MAX_LOG_LINE_BYTES = ${WORKER_MAX_LOG_LINE_BYTES};
const __MAX_LOG_TOTAL_BYTES = ${WORKER_MAX_LOG_TOTAL_BYTES};

function __byteWidth(text, index) {
  const code = text.charCodeAt(index);
  if (code <= 0x7f) return [1, 1];
  if (code <= 0x7ff) return [2, 1];
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return [4, 2];
  }
  return [3, 1];
}

function __utf8Bytes(text, max = Number.MAX_SAFE_INTEGER) {
  let bytes = 0;
  for (let index = 0; index < text.length;) {
    const [width, consumed] = __byteWidth(text, index);
    bytes += width;
    if (bytes > max) return max + 1;
    index += consumed;
  }
  return bytes;
}

function __utf8Prefix(text, maxBytes) {
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const [width, consumed] = __byteWidth(text, index);
    if (bytes + width > maxBytes) break;
    bytes += width;
    index += consumed;
  }
  return index === text.length ? text : text.slice(0, index);
}

function __jsonStringBytes(text, max) {
  let bytes = 2;
  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index);
    let width;
    let consumed = 1;
    if (code === 0x22 || code === 0x5c) width = 2;
    else if (code <= 0x1f) width = 6;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        width = 4;
        consumed = 2;
      } else width = 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) width = 6;
    else [width] = __byteWidth(text, index);
    bytes += width;
    if (bytes > max) return max + 1;
    index += consumed;
  }
  return bytes;
}

function __resourceLimit(detail) {
  throw new Error(__RESOURCE_LIMIT + ":" + detail);
}

function __cloneBoundedJson(root, label) {
  const state = {
    bytes: 0,
    nodes: 0,
    entries: 0,
    ancestors: new WeakSet(),
  };
  const add = (count) => {
    state.bytes += count;
    if (state.bytes > __MAX_VALUE_BYTES) __resourceLimit(label + " bytes");
  };
  const copy = (value, depth) => {
    state.nodes += 1;
    if (state.nodes > __MAX_VALUE_NODES) __resourceLimit(label + " nodes");
    if (depth > __MAX_VALUE_DEPTH) __resourceLimit(label + " depth");
    if (value === null) {
      add(4);
      return null;
    }
    if (typeof value === "string") {
      if (__utf8Bytes(value, __MAX_STRING_BYTES) > __MAX_STRING_BYTES) {
        __resourceLimit(label + " string");
      }
      const remaining = Math.max(0, __MAX_VALUE_BYTES - state.bytes);
      const bytes = __jsonStringBytes(value, remaining);
      if (bytes > remaining) __resourceLimit(label + " bytes");
      state.bytes += bytes;
      return value;
    }
    if (typeof value === "boolean") {
      add(value ? 4 : 5);
      return value;
    }
    if (typeof value === "number") {
      const normalized = Number.isFinite(value) ? value : null;
      add(normalized === null ? 4 : String(normalized).length);
      return normalized;
    }
    if (typeof value !== "object" || value === null) {
      __resourceLimit(label + " unsupported value");
    }
    if (state.ancestors.has(value)) __resourceLimit(label + " cycle");
    state.ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > __MAX_VALUE_ENTRIES - state.entries) {
          __resourceLimit(label + " entries");
        }
        state.entries += value.length;
        add(2 + Math.max(0, value.length - 1));
        const output = new Array(value.length);
        for (let index = 0; index < value.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (descriptor && !("value" in descriptor)) {
            __resourceLimit(label + " accessor");
          }
          output[index] = copy(descriptor ? descriptor.value : null, depth + 1);
        }
        return output;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        __resourceLimit(label + " prototype");
      }
      add(2);
      const output = {};
      let first = true;
      for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        state.entries += 1;
        if (state.entries > __MAX_VALUE_ENTRIES) __resourceLimit(label + " entries");
        if (__utf8Bytes(key, __MAX_STRING_BYTES) > __MAX_STRING_BYTES) {
          __resourceLimit(label + " key");
        }
        const remaining = Math.max(0, __MAX_VALUE_BYTES - state.bytes);
        const keyBytes = __jsonStringBytes(key, remaining);
        if (keyBytes > remaining) __resourceLimit(label + " bytes");
        add(keyBytes + 1 + (first ? 0 : 1));
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) __resourceLimit(label + " accessor");
        const nested = copy(descriptor.value, depth + 1);
        Object.defineProperty(output, key, {
          value: nested,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        first = false;
      }
      return output;
    } finally {
      state.ancestors.delete(value);
    }
  };
  return copy(root, 0);
}

function __safeLogValue(value) {
  if (typeof value === "string") return __utf8Prefix(value, __MAX_LOG_LINE_BYTES);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean" || typeof value === "undefined") return String(value);
  if (typeof value === "bigint") return "[bigint]";
  if (typeof value === "symbol") return "[symbol]";
  if (typeof value === "function") return "[function]";
  if (value === null) return "null";
  return Array.isArray(value) ? "[Array]" : "[Object]";
}

function __errorMessage(error) {
  if (error && typeof error === "object") {
    const descriptor = Object.getOwnPropertyDescriptor(error, "message");
    if (descriptor && "value" in descriptor && typeof descriptor.value === "string") {
      return __utf8Prefix(descriptor.value, __MAX_LOG_LINE_BYTES);
    }
  }
  return "Cloud code execution failed.";
}
`;

const BROWSER_GLOBAL_LINES = [
  "    const __browserCall = (method, args) => {",
  "      let end = args.length;",
  "      while (end > 0 && args[end - 1] === undefined) end -= 1;",
  '      return __dispatch("$browser", [{ method, args: args.slice(0, end) }]);',
  "    };",
  "    const browser = Object.freeze({",
  '      open: (url, options) => __browserCall("open", [url, options]),',
  '      navigate: (url) => __browserCall("navigate", [url]),',
  '      observe: () => __browserCall("observe", []),',
  '      click: (selector) => __browserCall("click", [selector]),',
  '      fill: (selector, value) => __browserCall("fill", [selector, value]),',
  '      press: (selector, key) => __browserCall("press", [selector, key]),',
  '      select: (selector, value) => __browserCall("select", [selector, value]),',
  '      wait: (selector, timeoutMs) => __browserCall("wait", [selector, timeoutMs]),',
  '      tabs: () => __browserCall("tabs", []),',
  '      focusTab: (tabId) => __browserCall("focusTab", [tabId]),',
  '      back: () => __browserCall("back", []),',
  '      forward: () => __browserCall("forward", []),',
  '      reload: () => __browserCall("reload", []),',
  '      hover: (selector) => __browserCall("hover", [selector]),',
  '      scroll: (options) => __browserCall("scroll", [options]),',
  '      check: (selector) => __browserCall("check", [selector]),',
  '      uncheck: (selector) => __browserCall("uncheck", [selector]),',
  '      text: (selector) => __browserCall("text", [selector]),',
  '      screenshot: (options) => __browserCall("screenshot", [options]),',
  '      evaluate: (script, arg) => __browserCall("evaluate", arg === undefined ? [script] : [script, arg]),',
  '      cookies: (urls) => __browserCall("cookies", [urls]),',
  '      setCookies: (cookies) => __browserCall("setCookies", [cookies]),',
  '      clearCookies: () => __browserCall("clearCookies", []),',
  '      requests: (options) => __browserCall("requests", [options]),',
  '      responseBody: (url) => __browserCall("responseBody", [url]),',
  '      close: () => __browserCall("close", []),',
  '      requestLoginTakeover: (options) => __browserCall("requestLoginTakeover", [options]),',
  '      requestDeviceCodeFixture: (options) => __browserCall("requestDeviceCodeFixture", [options]),',
  "    });",
] as const;

const MEMORY_GLOBAL_LINES = [
  "    const __memoryCall = (op, fields) => {",
  "      const request = { op };",
  "      for (const [key, value] of Object.entries(fields)) {",
  "        if (value !== undefined) request[key] = value;",
  "      }",
  '      return __dispatch("$memory", [request]);',
  "    };",
  "    const memory = Object.freeze({",
  '      read: (path) => __memoryCall("read", { path }),',
  '      write: (path, content, options) => __memoryCall("write", { path, content, options }),',
  '      list: () => __memoryCall("list", {}),',
  "    });",
] as const;

const buildWorkerModule = (
  normalizedCode: string,
  timeoutMs: number,
  toolNames: readonly string[],
  browser: boolean,
  memory = false,
): string =>
  [
    'import { WorkerEntrypoint } from "cloudflare:workers";',
    CHILD_RUNTIME,
    "export default class StellaCodeExecutor extends WorkerEntrypoint {",
    "  async evaluate(__dispatchers = {}) {",
    "    const __logs = [];",
    "    let __logBytes = 0;",
    "    const __pushLog = (prefix, args) => {",
    "      if (__logs.length >= __MAX_LOG_LINES || __logBytes >= __MAX_LOG_TOTAL_BYTES) return;",
    "      let line = prefix;",
    "      const count = Math.min(args.length, 32);",
    "      for (let index = 0; index < count; index += 1) {",
    '        const separator = line ? " " : "";',
    "        const remaining = Math.min(__MAX_LOG_LINE_BYTES, __MAX_LOG_TOTAL_BYTES - __logBytes) - __utf8Bytes(line);",
    "        if (remaining <= 0) break;",
    "        const piece = separator + __safeLogValue(args[index]);",
    "        line += __utf8Prefix(piece, remaining);",
    "      }",
    "      const bytes = __utf8Bytes(line, __MAX_LOG_LINE_BYTES);",
    "      if (bytes <= 0) return;",
    "      __logs.push(line);",
    "      __logBytes += bytes;",
    "    };",
    '    console.log = (...args) => __pushLog("", args);',
    '    console.warn = (...args) => __pushLog("[warn]", args);',
    '    console.error = (...args) => __pushLog("[error]", args);',
    `    const __TOOL_NAMES = ${JSON.stringify(toolNames)};`,
    `    const __TOOL_ALIASES = ${JSON.stringify(codeToolAliasMap(new Set(toolNames)))};`,
    `    const __CONNECT_DOCUMENTATION = ${JSON.stringify(CONNECT_DOCUMENTATION)};`,
    "    const __IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;",
    "    // The deadline measures code time only: it pauses while a host call is",
    "    // in flight (a connect card waiting on the user, an image job, a",
    "    // connector action), the way a device REPL cell yields around long",
    "    // tool calls. The host mirrors this on its own clock.",
    `    let __remainingMs = ${timeoutMs};`,
    "    let __timer = null;",
    "    let __timerStartedAt = 0;",
    "    let __inflight = 0;",
    "    let __rejectTimeout = () => {};",
    "    const __timeoutPromise = new Promise((_, reject) => { __rejectTimeout = reject; });",
    "    const __startClock = () => {",
    "      if (__timer !== null) return;",
    "      __timerStartedAt = Date.now();",
    '      __timer = setTimeout(() => __rejectTimeout(new Error("Execution timed out")), __remainingMs);',
    "    };",
    "    const __pauseClock = () => {",
    "      if (__timer === null) return;",
    "      clearTimeout(__timer);",
    "      __timer = null;",
    "      __remainingMs = Math.max(1, __remainingMs - (Date.now() - __timerStartedAt));",
    "    };",
    // Track the actual rejection, not the last tool called: code may catch it and throw something else.
    "    const __nestedErrors = new WeakMap();",
    "    const __dispatch = async (name, args) => {",
    '      const safeArgs = __cloneBoundedJson(args, "tool input");',
    "      const argsJson = JSON.stringify(safeArgs);",
    "      __inflight += 1;",
    "      if (__inflight === 1) __pauseClock();",
    "      let responseJson;",
    "      try {",
    "        responseJson = await __dispatchers.codemode.call(name, argsJson);",
    "      } finally {",
    "        __inflight -= 1;",
    "        if (__inflight === 0) __startClock();",
    "      }",
    '      if (typeof responseJson !== "string" || __utf8Bytes(responseJson, __MAX_VALUE_BYTES + 4096) > __MAX_VALUE_BYTES + 4096) {',
    '        __resourceLimit("tool result envelope");',
    "      }",
    "      const data = JSON.parse(responseJson);",
    '      if (data && typeof data.error === "string") {',
    "        const error = new Error(__utf8Prefix(data.error, __MAX_LOG_LINE_BYTES));",
    "        __nestedErrors.set(error, name);",
    "        throw error;",
    "      }",
    '      return __cloneBoundedJson(data ? data.result : undefined, "tool result");',
    "    };",
    "    const __toolFunctions = new Map();",
    "    for (const __name of __TOOL_NAMES) {",
    "      __toolFunctions.set(__name, Object.freeze((args = {}) => __dispatch(__name, [args])));",
    "    }",
    '    const __searchTool = Object.freeze((args = {}) => __dispatch("$search", [args]));',
    "    const __describeTool = Object.freeze((name, options = {}) => {",
    '      if (typeof name !== "string" || name.trim().length === 0) {',
    '        return Promise.reject(new Error("tools.$describe requires an exact non-empty tool name string."));',
    "      }",
    '      if (!options || typeof options !== "object" || Array.isArray(options)) {',
    '        return Promise.reject(new Error("tools.$describe options must be an object when provided."));',
    "      }",
    '      const bare = name.trim().replace(/^(?:tools|functions|default_api)\\./, "").replace(/^(?:tools|functions|default_api)\\[\\s*["\']([^"\']+)["\']\\s*\\]$/, "$1");',
    '      return __dispatch("$describe", [{ ...options, name: __resolveGuess(bare) ?? bare }]);',
    "    });",
    "    const __access = (name) => (__IDENTIFIER_RE.test(name) ? \"tools.\" + name : \"tools[\" + JSON.stringify(name) + \"]\");",
    "    const ALL_TOOLS = Object.freeze(",
    "      [...__TOOL_NAMES].sort().map((name) =>",
    "        Object.freeze({ name, access: __access(name), dotNotation: __IDENTIFIER_RE.test(name) }),",
    "      ),",
    "    );",
    "    const __listTools = Object.freeze(() => [...__TOOL_NAMES].sort());",
    "    // A name a model guessed (another harness's tool name, another case, functions./default_api. prefixes) runs",
    "    // as the real tool when it clearly means one; any other name fails with the closest real ones.",
    '    const __comparable = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");',
    "    const __resolveGuess = (called) => {",
    "      if (__toolFunctions.has(called)) return called;",
    "      const wanted = __comparable(called);",
    "      if (!wanted) return undefined;",
    "      const same = __TOOL_NAMES.filter((name) => __comparable(name) === wanted);",
    "      if (same.length === 1) return same[0];",
    "      const tail = called.split(/[.:/]|__/).filter(Boolean).at(-1);",
    "      if (tail && tail !== called) {",
    "        const resolved = __resolveGuess(tail);",
    "        if (resolved) return resolved;",
    "      }",
    "      const alias = __TOOL_ALIASES[wanted];",
    "      return alias && (alias.startsWith(\"$\") || __toolFunctions.has(alias)) ? alias : undefined;",
    "    };",
    "    const __distance = (left, right) => {",
    "      let previous = Array.from({ length: right.length + 1 }, (_, index) => index);",
    "      for (let i = 1; i <= left.length; i += 1) {",
    "        const current = [i];",
    "        for (let j = 1; j <= right.length; j += 1) {",
    "          current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));",
    "        }",
    "        previous = current;",
    "      }",
    "      return previous[right.length];",
    "    };",
    "    const __unknownTool = (called) => {",
    "      const wanted = __comparable(called);",
    "      const close = __TOOL_NAMES.map((name) => {",
    "        const candidate = __comparable(name);",
    "        const distance = wanted && (candidate.includes(wanted) || wanted.includes(candidate)) ? 1 : __distance(candidate, wanted) + 1;",
    "        return { name, distance };",
    "      })",
    "        .filter(({ distance }) => distance <= Math.max(3, Math.ceil(wanted.length / 2)))",
    "        .sort((left, right) => left.distance - right.distance || left.name.localeCompare(right.name))",
    "        .slice(0, 3)",
    "        .map(({ name }) => __access(name));",
    "      return new TypeError(",
    "        __access(called) + \" doesn't exist.\" + (close.length > 0 ? \" Closest: \" + close.join(\", \") + \".\" : \"\") +",
    "          \" await tools.$list() lists every name; await tools.$describe(name) shows one's input. Each tool takes one object argument.\",",
    "      );",
    "    };",
    '    const __NOT_TOOLS = new Set(["then", "catch", "finally", "toJSON", "constructor", "prototype", "valueOf", "toString", "inspect", "length", "name", "asymmetricMatch", "nodeType", "$$typeof"]);',
    "    const __lookupTool = (property) => {",
    '      if (property === "$search") return __searchTool;',
    '      if (property === "$describe") return __describeTool;',
    '      if (property === "$list") return __listTools;',
    '      if (typeof property !== "string") return undefined;',
    "      const known = __toolFunctions.get(property);",
    "      if (known) return known;",
    "      if (__NOT_TOOLS.has(property)) return undefined;",
    "      const resolved = __resolveGuess(property);",
    "      if (resolved) return resolved === property ? undefined : __lookupTool(resolved);",
    "      return Object.freeze(() => Promise.reject(__unknownTool(property)));",
    "    };",
    "    const tools = new Proxy(Object.create(null), {",
    "      get: (_target, property) => __lookupTool(property),",
    "      has: (_target, property) => typeof property === \"string\" && (property.startsWith(\"$\") ? [\"$search\", \"$describe\", \"$list\"].includes(property) : __resolveGuess(property) !== undefined),",
    '      ownKeys: () => ["$search", "$describe", "$list", ...__TOOL_NAMES],',
    "      getOwnPropertyDescriptor: (_target, property) => {",
    "        const value = typeof property === \"string\" && (property.startsWith(\"$\") || __toolFunctions.has(property)) ? __lookupTool(property) : undefined;",
    "        if (value === undefined) return undefined;",
    "        return { value, enumerable: true, writable: false, configurable: true };",
    "      },",
    "      set: () => false,",
    "      defineProperty: () => false,",
    "      deleteProperty: () => false,",
    "      setPrototypeOf: () => false,",
    "    });",
    "    // OpenAI models write functions.<name>(...), Gemini default_api.<name>(...): both are tools.",
    "    const functions = tools;",
    "    const default_api = tools;",
    "    const __requireNonEmptyString = (value, name) => {",
    '      if (typeof value !== "string" || !value.trim()) {',
    '        throw new TypeError("connect: " + name + " must be a non-empty string.");',
    "      }",
    "      return value.trim();",
    "    };",
    "    const __requirePlainObject = (value, name) => {",
    '      if (value === null || typeof value !== "object" || Array.isArray(value)) {',
    '        throw new TypeError("connect: " + name + " must be a plain object.");',
    "      }",
    "      return value;",
    "    };",
    '    const __connectCall = (method, args) => __dispatch("$connect", [{ method, args }]);',
    "    const __connectClient = Object.freeze({",
    "      documentation: () => __CONNECT_DOCUMENTATION,",
    '      discover: (query) => __connectCall("discover", [__requireNonEmptyString(query, "query")]),',
    '      connectors: () => __connectCall("connectors", []),',
    '      addMcp: (options) => __connectCall("addMcp", [__requirePlainObject(options, "options")]),',
    '      remove: (id) => __connectCall("remove", [__requireNonEmptyString(id, "id")]),',
    "    });",
    '    const __REPLACED_BY_TOOLS = new Set(["call", "actions", "schema"]);',
    "    const connect = new Proxy(__connectClient, {",
    "      get: (target, property, receiver) => {",
    '        if (typeof property === "string" && __REPLACED_BY_TOOLS.has(property)) {',
    '          throw new TypeError("connect." + property + " no longer exists: connected services\' actions are tools. Find one with await tools.$search({ query }), see its schema with await tools.$describe(name), and call it as await tools.<name>(args).");',
    "        }",
    "        return Reflect.get(target, property, receiver);",
    "      },",
    "    });",
    '    const __historyCall = (method, args) => __dispatch("$history", [{ method, args }]);',
    "    const history = Object.freeze({",
    '      search: (text, options = {}) => __historyCall("search", [text, options]),',
    '      sql: (query, params = []) => __historyCall("sql", [query, params]),',
    '      threads: () => __historyCall("threads", []),',
    '      read: (fromSeq, toSeq, options = {}) => __historyCall("read", [fromSeq, toSeq, options]),',
    "    });",
    ...(browser ? BROWSER_GLOBAL_LINES : []),
    ...(memory ? MEMORY_GLOBAL_LINES : []),
    "    try {",
    "      __startClock();",
    "      const result = await Promise.race([",
    `        (${normalizedCode})(),`,
    "        __timeoutPromise,",
    "      ]);",
    '      const safeResult = result === undefined ? undefined : __cloneBoundedJson(result, "result");',
    "      return { result: safeResult, logs: __logs };",
    "    } catch (error) {",
    "      return { result: undefined, error: __errorMessage(error), nestedTool: __nestedErrors.get(error), logs: __logs };",
    "    }",
    "  }",
    "}",
  ].join("\n");

const disposeResource = async (
  resource: unknown,
): Promise<"disposed" | "unavailable" | "failed"> => {
  if (
    (typeof resource !== "object" && typeof resource !== "function") ||
    resource === null
  ) {
    return "unavailable";
  }
  const symbols = Symbol as typeof Symbol & {
    asyncDispose?: symbol;
    dispose?: symbol;
  };
  const record = resource as Record<PropertyKey, unknown>;
  // Fetcher string properties are RPC stubs, not evidence of a local disposal API.
  const candidates: PropertyKey[] = [
    ...(symbols.asyncDispose ? [symbols.asyncDispose] : []),
    ...(symbols.dispose ? [symbols.dispose] : []),
  ];
  for (const key of candidates) {
    const method = record[key];
    if (typeof method !== "function") continue;
    try {
      await (method as () => unknown).call(resource);
      return "disposed";
    } catch {
      return "failed";
    }
  }
  return "unavailable";
};

export class StellaDynamicWorkerExecutor implements StellaDisposableExecutor {
  readonly #loader: WorkerLoader;
  readonly #timeoutMs: number;
  #worker: WorkerStub | undefined;
  #entrypoint: CodeEntrypoint | undefined;
  #disposePromise: Promise<StellaWorkerCleanupStatus> | undefined;
  #closed = false;
  #started = false;

  constructor(
    options: Readonly<{
      loader: WorkerLoader;
      timeout: number;
    }>,
  ) {
    this.#loader = options.loader;
    this.#timeoutMs = options.timeout;
  }

  async execute(
    code: string,
    providersOrFns:
      | ResolvedProvider[]
      | Record<string, (...args: unknown[]) => Promise<unknown>>,
  ): Promise<StellaExecuteResult> {
    if (this.#closed || this.#started) {
      return { result: undefined, error: "Cloud code executor is closed." };
    }
    this.#started = true;
    if (
      !Array.isArray(providersOrFns) ||
      providersOrFns.length !== 1 ||
      providersOrFns[0]?.name !== "codemode"
    ) {
      return {
        result: undefined,
        error: "Cloud code executor received an invalid provider surface.",
      };
    }

    const { normalizeCode, sanitizeToolName, ToolDispatcher } =
      await loadCloudflareCodeMode();
    let normalized: string;
    try {
      normalized = normalizeCode(code);
    } catch {
      return { result: undefined, error: "Cloud code source is invalid." };
    }

    const sanitizedFns: Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    > = Object.create(null) as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    const sanitizedNames = new Map<string, string>();
    for (const [rawName, fn] of Object.entries(providersOrFns[0].fns)) {
      const sanitizedName = sanitizeToolName(rawName);
      const collision = sanitizedNames.get(sanitizedName);
      if (collision && collision !== rawName) {
        return {
          result: undefined,
          error: "Cloud code executor received colliding tool names.",
        };
      }
      sanitizedNames.set(sanitizedName, rawName);
      sanitizedFns[sanitizedName] = fn;
    }
    const dispatchers = {
      codemode: new ToolDispatcher(sanitizedFns),
    };
    const toolNames = [...sanitizedNames.keys()].filter(
      (name) => !CLOUD_CODE_INTRINSIC_NAMES.has(name),
    );

    try {
      this.#worker = this.#loader.load({
        compatibilityDate: "2025-06-01",
        mainModule: "executor.js",
        modules: {
          "executor.js": buildWorkerModule(
            normalized,
            this.#timeoutMs,
            toolNames,
            sanitizedNames.has(CLOUD_CODE_BROWSER_INTRINSIC),
            sanitizedNames.has(CLOUD_CODE_MEMORY_INTRINSIC),
          ),
        },
        globalOutbound: null,
      });
      this.#entrypoint =
        this.#worker.getEntrypoint() as unknown as CodeEntrypoint;
      const { result, error, logs, nestedTool } = await this.#entrypoint.evaluate(dispatchers);
      // Never forward arbitrary sandbox fields or tool names into host telemetry.
      const rawName = nestedTool && sanitizedNames.get(nestedTool);
      return { result, error, logs, ...(rawName ? { nestedTool: rawName } : {}) };
    } catch (error) {
      return {
        result: undefined,
        error: "Cloud code executor failed.",
        executorErrorName: error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
          ? error.name : "UnknownError",
      };
    } finally {
      await this.dispose();
    }
  }

  dispose(): Promise<StellaWorkerCleanupStatus> {
    this.#closed = true;
    this.#disposePromise ??= (async () => {
      const entrypoint = this.#entrypoint;
      const worker = this.#worker;
      this.#entrypoint = undefined;
      this.#worker = undefined;
      const entrypointStatus = await disposeResource(entrypoint);
      const workerStatus = await disposeResource(worker);
      if (entrypointStatus === "failed" || workerStatus === "failed") {
        return "dispose_failed";
      }
      if (entrypointStatus === "disposed" || workerStatus === "disposed") {
        return "disposed";
      }
      return this.#started ? "executor_dispose_unavailable" : "disposed";
    })();
    return this.#disposePromise;
  }
}

export const isCloudCodeResourceLimitError = (error: string): boolean =>
  error.startsWith(RESOURCE_LIMIT_MARKER);
