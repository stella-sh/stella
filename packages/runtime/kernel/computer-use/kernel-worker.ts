import type { MessagePort } from "node:worker_threads";

import { browserWorkerApiSource } from "../browser-use/worker-api-source.js";
import type { installBrowserWorkerApi } from "../browser-use/worker-api.js";
import { installConnectWorkerApi } from "../connectors/connect-worker-api.js";
import { installDriveOpenHook } from "../drive-sync/drive-open-hook.js";
import type {
  BrowserMethod,
  ConnectMethod,
  NodeReplContentItem,
  NodeReplWorkerData,
  ParentToNodeReplWorkerMessage,
  SerializedError,
  SkyMethod,
  WorkerToNodeReplParentMessage,
} from "./protocol.js";

const nodeReplWorkerMain = async (
  installBrowserApi: typeof installBrowserWorkerApi | null,
  installConnectApi: typeof installConnectWorkerApi,
  installDriveHook: typeof installDriveOpenHook,
) => {
  const dynamicImport = new Function(
    "specifier",
    "return import(specifier)",
  ) as (specifier: string) => Promise<unknown>;
  const [
    workerThreads,
    os,
    path,
    vm,
    moduleBuiltin,
    urlBuiltin,
    utilBuiltin,
    asyncHooksBuiltin,
  ] = (await Promise.all([
    dynamicImport("node:worker_threads"),
    dynamicImport("node:os"),
    dynamicImport("node:path"),
    dynamicImport("node:vm"),
    dynamicImport("node:module"),
    dynamicImport("node:url"),
    dynamicImport("node:util"),
    dynamicImport("node:async_hooks"),
  ])) as [
    { parentPort: MessagePort | null; workerData?: NodeReplWorkerData },
    typeof import("node:os"),
    typeof import("node:path"),
    typeof import("node:vm"),
    typeof import("node:module"),
    typeof import("node:url"),
    typeof import("node:util"),
    typeof import("node:async_hooks"),
  ];
  const ipcProcess = globalThis.process as NodeJS.Process & {
    send?: (message: unknown) => boolean;
  };
  const parentPort =
    workerThreads.parentPort ??
    (typeof ipcProcess.send === "function"
      ? {
          postMessage: (message: unknown) => ipcProcess.send!(message),
          on: (_event: "message", listener: (message: unknown) => void) =>
            ipcProcess.on("message", listener),
          off: (_event: "message", listener: (message: unknown) => void) =>
            ipcProcess.off("message", listener),
        }
      : null);
  if (!workerThreads.parentPort && typeof ipcProcess.send === "function") {
    const exitProcess = ipcProcess.exit.bind(ipcProcess);
    ipcProcess.once("disconnect", () => exitProcess(0));
  }
  const standbyMode =
    !workerThreads.workerData &&
    !ipcProcess.env.STELLA_NODE_REPL_WORKER_DATA &&
    ipcProcess.env.STELLA_NODE_REPL_STANDBY === "1";
  let workerData: NodeReplWorkerData | undefined =
    workerThreads.workerData ??
    (ipcProcess.env.STELLA_NODE_REPL_WORKER_DATA
      ? (JSON.parse(
          ipcProcess.env.STELLA_NODE_REPL_WORKER_DATA,
        ) as NodeReplWorkerData)
      : undefined);
  const { builtinModules, createRequire, syncBuiltinESMExports } =
    moduleBuiltin;
  const { fileURLToPath, pathToFileURL } = urlBuiltin;
  const { formatWithOptions, inspect } = utilBuiltin;
  const { AsyncLocalStorage } = asyncHooksBuiltin;

  if (!parentPort || (!workerData && !standbyMode)) {
    throw new Error("Code worker requires a parent transport and data.");
  }

  const origChdir =
    typeof ipcProcess.chdir === "function"
      ? ipcProcess.chdir.bind(ipcProcess)
      : null;

  let kernelRequire = createRequire(
    workerData?.moduleUrl ??
      pathToFileURL(path.join(os.tmpdir(), "stella-node-repl-standby.mjs")).href,
  );
  // In Bun, a small set of Node builtins call process.binding during initial load, which the locks
  // below block. Preload only those builtins here so lazy node:repl and user require() keep working
  // without eagerly loading all ~60 Node builtins on startup.
  if (ipcProcess.versions.bun) {
    for (const name of ["cluster", "http", "https", "zlib"]) {
      try {
        kernelRequire(name);
      } catch {}
    }
  }
  const BLOCKED_NODE_MODULES = new Set([
    "child_process",
    "node:child_process",
    "process",
    "node:process",
    "worker_threads",
    "node:worker_threads",
  ]);
  const blockedCapability = (name: string) => {
    const blocked = function blockedNodeReplCapability() {
      throw new Error(`Direct process access is blocked in code: ${name}`);
    };
    return blocked;
  };
  const lockValue = (
    target: Record<string, unknown>,
    key: string,
    value: unknown,
  ) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, {
      value,
      enumerable: descriptor?.enumerable ?? false,
      writable: false,
      configurable: false,
    });
  };

  const childProcessBuiltin = kernelRequire("node:child_process") as Record<
    string,
    unknown
  >;
  for (const key of Object.keys(childProcessBuiltin)) {
    if (typeof childProcessBuiltin[key] === "function") {
      lockValue(
        childProcessBuiltin,
        key,
        blockedCapability(`node:child_process.${key}`),
      );
    }
  }
  Object.freeze(childProcessBuiltin);

  const workerThreadsBuiltin = kernelRequire("node:worker_threads") as Record<
    string,
    unknown
  >;
  for (const key of Object.keys(workerThreadsBuiltin)) {
    if (typeof workerThreadsBuiltin[key] === "function") {
      lockValue(
        workerThreadsBuiltin,
        key,
        blockedCapability(`node:worker_threads.${key}`),
      );
    }
  }
  lockValue(workerThreadsBuiltin, "parentPort", undefined);
  lockValue(workerThreadsBuiltin, "workerData", undefined);
  Object.freeze(workerThreadsBuiltin);

  const processBuiltin = kernelRequire("node:process") as Record<
    string,
    unknown
  >;
  for (const key of [
    "_linkedBinding",
    "binding",
    "chdir",
    "dlopen",
    "getBuiltinModule",
    "initgroups",
    "kill",
    "setegid",
    "seteuid",
    "setgid",
    "setgroups",
    "setuid",
  ]) {
    if (key in processBuiltin) {
      lockValue(processBuiltin, key, blockedCapability(`node:process.${key}`));
    }
  }
  lockValue(processBuiltin, "mainModule", undefined);
  installDriveHook(kernelRequire("node:fs") as typeof import("node:fs"), path, fileURLToPath, {
    folder: ipcProcess.env.STELLA_DRIVE,
    requests: ipcProcess.env.STELLA_DRIVE_OPEN_DIR,
  });
  syncBuiltinESMExports();

  const isBlockedModuleSpecifier = (specifier: unknown): boolean => {
    if (typeof specifier !== "string") return true;
    const base = specifier.trim().split(/[?#]/, 1)[0] ?? "";
    return BLOCKED_NODE_MODULES.has(base);
  };
  // On Node 22.15+/26+, register an in-thread ESM resolve hook so dynamic import() of blocked
  // modules (including non-literal specifiers) is rejected inside node:repl as well.
  const registerHooks = (
    moduleBuiltin as unknown as {
      registerHooks?: (hooks: {
        resolve: (
          specifier: string,
          context: unknown,
          nextResolve: (specifier: string, context: unknown) => unknown,
        ) => unknown;
      }) => void;
    }
  ).registerHooks;
  if (!ipcProcess.versions.bun && typeof registerHooks === "function") {
    try {
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (isBlockedModuleSpecifier(specifier)) {
            throw new Error(
              `Direct process access is blocked in code: ${specifier}`,
            );
          }
          return nextResolve(specifier, context);
        },
      });
    } catch {}
  }

  const vmContext = vm.createContext();
  const SAFE_HOST_GLOBALS = [
    "AbortController",
    "AbortSignal",
    "atob",
    "Blob",
    "BroadcastChannel",
    "btoa",
    "Buffer",
    "ByteLengthQueuingStrategy",
    "clearImmediate",
    "clearInterval",
    "clearTimeout",
    "CompressionStream",
    "CountQueuingStrategy",
    "crypto",
    "Crypto",
    "CryptoKey",
    "CustomEvent",
    "DecompressionStream",
    "DOMException",
    "Event",
    "EventTarget",
    "fetch",
    "File",
    "FormData",
    "Headers",
    "MessageChannel",
    "MessageEvent",
    "MessagePort",
    "performance",
    "Performance",
    "PerformanceEntry",
    "PerformanceMark",
    "PerformanceMeasure",
    "PerformanceObserver",
    "PerformanceObserverEntryList",
    "PerformanceResourceTiming",
    "queueMicrotask",
    "ReadableByteStreamController",
    "ReadableStream",
    "ReadableStreamBYOBReader",
    "ReadableStreamBYOBRequest",
    "ReadableStreamDefaultController",
    "ReadableStreamDefaultReader",
    "Request",
    "Response",
    "setImmediate",
    "setInterval",
    "setTimeout",
    "structuredClone",
    "SubtleCrypto",
    "TextDecoder",
    "TextDecoderStream",
    "TextEncoder",
    "TextEncoderStream",
    "TransformStream",
    "TransformStreamDefaultController",
    "URL",
    "URLPattern",
    "URLSearchParams",
    "WebSocket",
    "WritableStream",
    "WritableStreamDefaultController",
    "WritableStreamDefaultWriter",
  ] as const;
  for (const name of SAFE_HOST_GLOBALS) {
    if (name in vmContext || !(name in globalThis)) continue;
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    if (!desc) continue;
    try {
      if (desc.get) {
        const hostName = name;
        Object.defineProperty(vmContext, hostName, {
          enumerable: desc.enumerable ?? false,
          configurable: true,
          get() {
            return (globalThis as Record<string, unknown>)[hostName];
          },
          set(val: unknown) {
            Object.defineProperty(vmContext, hostName, {
              value: val,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          },
        });
      } else {
        Object.defineProperty(vmContext, name, desc);
      }
    } catch {}
  }
  vmContext.global = vmContext;
  const guardedRequire = (specifier: string) => {
    if (isBlockedModuleSpecifier(specifier)) {
      throw new Error(`Direct process access is blocked in code: ${specifier}`);
    }
    return kernelRequire(specifier);
  };
  const guardedDynamicImport = async (specifier: string): Promise<unknown> => {
    if (isBlockedModuleSpecifier(specifier)) {
      throw new Error(`Direct process access is blocked in code: ${specifier}`);
    }
    return await dynamicImport(specifier);
  };
  for (const name of builtinModules) {
    if (
      name.startsWith("_") ||
      name.includes("/") ||
      name.includes(":") ||
      BLOCKED_NODE_MODULES.has(name) ||
      name in vmContext
    ) {
      continue;
    }
    const modName = name;
    Object.defineProperty(vmContext, modName, {
      configurable: true,
      enumerable: false,
      get() {
        const loaded = guardedRequire(modName);
        Object.defineProperty(vmContext, modName, {
          value: loaded,
          writable: true,
          enumerable: false,
          configurable: true,
        });
        return loaded;
      },
      set(val: unknown) {
        Object.defineProperty(vmContext, modName, {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      },
    });
  }
  if (standbyMode && !workerData) {
    // Pre-materialize lazy vm.Context global object while idle on standby.
    new vm.Script("void 0").runInContext(vmContext);
    parentPort.postMessage({ type: "standby_ready" });
    const bound = await new Promise<{
      workerData: NodeReplWorkerData;
      processTitle?: string;
    }>((resolve) => {
      const onBind = (message: unknown) => {
        if (
          message &&
          typeof message === "object" &&
          (message as { type?: unknown }).type === "bind" &&
          (message as { workerData?: unknown }).workerData
        ) {
          if ("off" in parentPort && typeof parentPort.off === "function") {
            parentPort.off("message", onBind);
          } else if (
            "removeListener" in parentPort &&
            typeof (parentPort as { removeListener?: unknown }).removeListener ===
              "function"
          ) {
            (
              parentPort as {
                removeListener(event: "message", fn: (m: unknown) => void): void;
              }
            ).removeListener("message", onBind);
          }
          resolve(
            message as { workerData: NodeReplWorkerData; processTitle?: string },
          );
        }
      };
      parentPort.on("message", onBind);
    });
    workerData = bound.workerData;
    if (origChdir) {
      try {
        origChdir(workerData.cwd);
      } catch {
        try {
          origChdir(os.homedir());
        } catch {}
      }
    }
    if (bound.processTitle) {
      try {
        ipcProcess.title = bound.processTitle;
      } catch {}
    }
    kernelRequire = createRequire(workerData.moduleUrl);
  }
  if (!workerData) {
    throw new Error("Code worker requires workerData.");
  }

  const SKY_METHODS: readonly SkyMethod[] = [
    "list_apps",
    "list_windows",
    "get_app_state",
    "wait_for_change",
    "click",
    "drag",
    "perform_secondary_action",
    "press_key",
    "scroll",
    "select_text",
    "set_value",
    "type_text",
    "batch",
  ];
  const OUTPUT_TRUNCATED = "\n...[output truncated]";

  const byteLength = (value: string) => Buffer.byteLength(value, "utf8");
  const truncateUtf8 = (value: string, maxBytes: number): string => {
    if (byteLength(value) <= maxBytes) return value;
    const suffixBytes = byteLength(OUTPUT_TRUNCATED);
    const bodyBytes = Math.max(0, maxBytes - suffixBytes);
    return `${Buffer.from(value).subarray(0, bodyBytes).toString("utf8")}${OUTPUT_TRUNCATED}`;
  };
  const serializedSize = (value: unknown): number => {
    try {
      return byteLength(JSON.stringify(value) ?? "");
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  const exceedsSerializedSize = (value: unknown, maxBytes: number): boolean => {
    if (typeof value === "string") {
      if (value.length * 6 + 2 <= maxBytes) return false;
      return serializedSize(value) > maxBytes;
    }
    if (
      value === null ||
      value === undefined ||
      typeof value === "boolean" ||
      typeof value === "number"
    ) {
      return maxBytes < 5;
    }
    if (typeof value === "bigint") return true;
    let total = 0;
    let needsExact = false;
    const seen = new Set<object>();
    const walk = (v: unknown): boolean => {
      if (v === null || v === undefined) {
        total += 4;
        return total <= maxBytes;
      }
      const t = typeof v;
      if (t === "string") {
        total += (v as string).length * 6 + 2;
        return total <= maxBytes;
      }
      if (t === "boolean") {
        total += 5;
        return total <= maxBytes;
      }
      if (t === "number") {
        total += 24;
        return total <= maxBytes;
      }
      if (t === "bigint") return false;
      if (t !== "object") return true;
      const obj = v as Record<string, unknown>;
      if (typeof obj.toJSON === "function") {
        needsExact = true;
        return false;
      }
      if (seen.has(obj)) return false;
      seen.add(obj);
      if (Array.isArray(obj)) {
        total += 2;
        for (let i = 0; i < obj.length; i++) {
          total += 1;
          if (!walk(obj[i])) {
            seen.delete(obj);
            return false;
          }
        }
        seen.delete(obj);
        return total <= maxBytes;
      }
      total += 2;
      for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue;
        total += key.length * 6 + 4;
        if (total > maxBytes || !walk(obj[key])) {
          seen.delete(obj);
          return false;
        }
      }
      seen.delete(obj);
      return total <= maxBytes;
    };
    if (walk(value)) return false;
    if (needsExact || total > maxBytes) {
      return serializedSize(value) > maxBytes;
    }
    return true;
  };
  const serializeError = (error: unknown): SerializedError => {
    if (error instanceof Error) {
      return {
        name: truncateUtf8(error.name || "Error", 256),
        message: truncateUtf8(error.message || String(error), 16_384),
        ...(error.stack ? { stack: truncateUtf8(error.stack, 65_536) } : {}),
      };
    }
    return { name: "Error", message: truncateUtf8(String(error), 16_384) };
  };
  const post = (message: WorkerToNodeReplParentMessage) =>
    parentPort.postMessage(message);

  let activeEvaluationId: number | null = null;
  type CellCall = { tool: string; args: Record<string, unknown>; ok: boolean; result?: unknown; error?: string };
  let cellCalls: CellCall[] = [];
  let lastToolFailure: { tool: string; line?: number; message: string } | undefined;
  let cellLineOffset = 0;
  const cellLineOf = (stack: string | undefined): number | undefined => {
    const match = stack?.match(/stella-code:(\d+)/);
    return match ? Number(match[1]) : undefined;
  };
  type EvaluationScope = Readonly<{ evaluationId: number }>;
  const evaluationScopes = new AsyncLocalStorage<EvaluationScope>();
  let activeScope: EvaluationScope | null = null;
  const currentEvaluationId = (): number | null => {
    const scope = evaluationScopes.getStore();
    return scope !== undefined && scope === activeScope ? scope.evaluationId : null;
  };
  let content: NodeReplContentItem[] | null = null;
  let contentBytes = 0;
  let contentCursor = 0;
  let outputBuffer = "";
  let outputErrorReject: ((error: Error) => void) | undefined;
  let outputErrorTimer: ReturnType<typeof setTimeout> | undefined;
  let nextSkyCallId = 1;
  let nextBrowserCallId = 1;
  let nextToolCallId = 1;
  let nextConnectCallId = 1;
  let nextCloudBrowserCallId = 1;
  const pendingSkyCalls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const pendingBrowserCalls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const pendingConnectCalls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const pendingCloudBrowserCalls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const pendingToolCalls = new Map<
    number,
    {
      toolName: string;
      args?: Record<string, unknown>;
      line?: number;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  type ToolCallObservation = { observed: boolean };
  type ToolCallSettlement =
    | { ok: true }
    | { ok: false; error: Error; observation: ToolCallObservation };
  const pendingToolSettlements = new Set<Promise<ToolCallSettlement>>();

  const callSky = (method: SkyMethod, args: unknown[]): Promise<unknown> => {
    const evaluationId = currentEvaluationId();
    if (evaluationId === null) {
      return Promise.reject(
        new Error("sky methods may only be called during code evaluation."),
      );
    }
    if (pendingSkyCalls.size >= workerData.maxPendingSkyCalls) {
      return Promise.reject(new Error("Too many pending sky calls."));
    }
    if (exceedsSerializedSize(args, workerData.maxProtocolMessageBytes)) {
      return Promise.reject(
        new Error("sky call arguments exceed the protocol limit."),
      );
    }

    const callId = nextSkyCallId++;
    return new Promise((resolve, reject) => {
      pendingSkyCalls.set(callId, { resolve, reject });
      try {
        post({
          type: "sky-call",
          evaluationId,
          callId,
          method,
          args,
        });
      } catch (error) {
        pendingSkyCalls.delete(callId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  let cachedSky: Readonly<Record<string, (...args: unknown[]) => Promise<unknown>>> | undefined;
  const getSky = () => {
    if (!cachedSky) {
      const skyEntries = SKY_METHODS.map((method) => [
        method,
        (...args: unknown[]) => callSky(method, args),
      ]);
      cachedSky = Object.freeze(Object.fromEntries(skyEntries));
    }
    return cachedSky;
  };

  const callBrowser = (
    method: BrowserMethod,
    args: readonly unknown[],
  ): Promise<unknown> => {
    const evaluationId = currentEvaluationId();
    if (evaluationId === null) {
      return Promise.reject(
        new Error("browser methods may only be called during code evaluation."),
      );
    }
    if (pendingBrowserCalls.size >= workerData.maxPendingBrowserCalls) {
      return Promise.reject(new Error("Too many pending browser calls."));
    }
    if (
      method !== "command" &&
      method !== "chain" &&
      method !== "use" &&
      method !== "downloads"
    ) {
      return Promise.reject(new Error("Invalid browser method."));
    }
    if (exceedsSerializedSize(args, workerData.maxProtocolMessageBytes)) {
      return Promise.reject(
        new Error("browser call arguments exceed the protocol limit."),
      );
    }

    const callId = nextBrowserCallId++;
    return new Promise((resolve, reject) => {
      pendingBrowserCalls.set(callId, { resolve, reject });
      try {
        post({
          type: "browser-call",
          evaluationId,
          callId,
          method,
          args: [...args],
        });
      } catch (error) {
        pendingBrowserCalls.delete(callId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
  let cachedBrowser: ReturnType<typeof installBrowserWorkerApi> | undefined;
  const getBrowser = () => {
    if (!cachedBrowser) {
      cachedBrowser = installBrowserApi!(callBrowser);
    }
    return cachedBrowser;
  };

  const callConnect = (
    method: ConnectMethod,
    args: readonly unknown[],
  ): Promise<unknown> => {
    const evaluationId = currentEvaluationId();
    if (evaluationId === null) {
      return Promise.reject(
        new Error("connect methods may only be called during code evaluation."),
      );
    }
    if (pendingConnectCalls.size >= (workerData.maxPendingConnectCalls ?? 16)) {
      return Promise.reject(new Error("Too many pending connect calls."));
    }
    if (exceedsSerializedSize(args, workerData.maxProtocolMessageBytes)) {
      return Promise.reject(
        new Error("connect call arguments exceed the protocol limit."),
      );
    }

    const callId = nextConnectCallId++;
    return new Promise((resolve, reject) => {
      pendingConnectCalls.set(callId, { resolve, reject });
      try {
        post({
          type: "connect-call",
          evaluationId,
          callId,
          method,
          args: [...args],
        });
      } catch (error) {
        pendingConnectCalls.delete(callId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
  let cachedConnect: ReturnType<typeof installConnectWorkerApi> | undefined;
  const getConnect = () => {
    if (!cachedConnect) {
      cachedConnect = installConnectApi(callConnect);
    }
    return cachedConnect;
  };

  const callCloudBrowser = (
    method: string,
    args: readonly unknown[],
  ): Promise<unknown> => {
    const evaluationId = currentEvaluationId();
    if (evaluationId === null) {
      return Promise.reject(
        new Error("browser methods may only be called during code evaluation."),
      );
    }
    if (pendingCloudBrowserCalls.size >= workerData.maxPendingBrowserCalls) {
      return Promise.reject(new Error("Too many pending browser calls."));
    }
    if (exceedsSerializedSize(args, workerData.maxProtocolMessageBytes)) {
      return Promise.reject(
        new Error("browser call arguments exceed the protocol limit."),
      );
    }
    const callId = nextCloudBrowserCallId++;
    return new Promise((resolve, reject) => {
      pendingCloudBrowserCalls.set(callId, { resolve, reject });
      try {
        post({
          type: "cloud-browser-call",
          evaluationId,
          callId,
          method,
          args: [...args],
        });
      } catch (error) {
        pendingCloudBrowserCalls.delete(callId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
  const cloudBrowser = workerData.cloudBrowserMethods
    ? Object.freeze(
        Object.fromEntries(
          workerData.cloudBrowserMethods.map((method) => [
            method,
            (...args: unknown[]) => callCloudBrowser(method, args),
          ]),
        ),
      )
    : undefined;

  const callTool = (
    toolName: string,
    given: unknown = {},
  ): Promise<unknown> => {
    const args: Record<string, unknown> =
      given === undefined || given === null
        ? {}
        : typeof given === "object" && !Array.isArray(given)
          ? (given as Record<string, unknown>)
          : toolName.startsWith("$")
            ? (given as Record<string, unknown>)
            : { $positional: given };
    const evaluationId = currentEvaluationId();
    if (evaluationId === null) {
      return Promise.reject(
        new Error("tools may only be called during code evaluation."),
      );
    }
    if (
      !args ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      exceedsSerializedSize(args, workerData.maxProtocolMessageBytes)
    ) {
      return Promise.reject(
        new Error(
          `Invalid arguments for ${toolAccess(toolName)}: pass one plain JSON object, e.g. ${toolAccess(toolName)}({ ... }).` +
            (toolName.startsWith("$")
              ? ""
              : ` Run await tools.$describe(${JSON.stringify(toolName)}) for its argument shape.`),
        ),
      );
    }
    if (pendingToolCalls.size >= workerData.maxPendingToolCalls) {
      return Promise.reject(new Error("Too many pending tool calls."));
    }
    const callId = nextToolCallId++;
    const observation: ToolCallObservation = { observed: false };
    const line = workerData.codeShell ? cellLineOf(new Error().stack) : undefined;
    const result = new Promise<unknown>((resolve, reject) => {
      pendingToolCalls.set(callId, {
        toolName,
        resolve,
        reject,
        ...(workerData.codeShell ? { args, ...(line ? { line } : {}) } : {}),
      });
      try {
        post({
          type: "tool-call",
          evaluationId,
          callId,
          toolName,
          args,
        });
      } catch (error) {
        pendingToolCalls.delete(callId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    // Stay in the caller's evaluation context, not the worker IPC callback.
    const call = toolName !== "Read" ? result : result.then((value) => {
      const item = value as Partial<NodeReplContentItem> | null;
      if (item?.type === "audio" && typeof item.path === "string") emitAudio(item.path, item);
      return value;
    });
    pendingToolSettlements.add(
      call.then<ToolCallSettlement, ToolCallSettlement>(
        () => ({ ok: true }),
        (error: unknown) => ({
          ok: false,
          error: error instanceof Error ? error : new Error(String(error)),
          observation,
        }),
      ),
    );
    return new Proxy(call, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (
          property === "then" ||
          property === "catch" ||
          property === "finally"
        ) {
          observation.observed = true;
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const toolFunctions = new Map<
    string,
    (args?: unknown) => Promise<unknown>
  >();
  const refreshToolNames = (toolNames: readonly unknown[]) => {
    const next = new Set<string>();
    for (const toolName of toolNames) {
      if (
        typeof toolName === "string" &&
        toolName.length > 0 &&
        !toolName.startsWith("$")
      ) {
        next.add(toolName);
      }
    }
    for (const existing of [...toolFunctions.keys()]) {
      if (!next.has(existing)) toolFunctions.delete(existing);
    }
    for (const toolName of next) {
      if (!toolFunctions.has(toolName)) {
        toolFunctions.set(
          toolName,
          Object.freeze((args: unknown = {}) => callTool(toolName, args)),
        );
      }
    }
  };
  refreshToolNames(workerData.toolNames);
  const searchTool = Object.freeze((args: Record<string, unknown> = {}) =>
    callTool("$search", args),
  );
  const describeTool = Object.freeze(
    (name: string, options: { cursor?: number } = {}) => {
      if (typeof name !== "string" || name.trim().length === 0) {
        return Promise.reject(
          new Error(
            "tools.$describe requires an exact non-empty tool name string.",
          ),
        );
      }
      if (!options || typeof options !== "object" || Array.isArray(options)) {
        return Promise.reject(
          new Error("tools.$describe options must be an object when provided."),
        );
      }
      return callTool("$describe", { ...options, name });
    },
  );
  const threadOf = (options: unknown) => {
    const thread = (options as { thread?: unknown } | null | undefined)?.thread;
    return typeof thread === "string" && thread.trim() ? { thread: thread.trim() } : {};
  };
  const history = Object.freeze({
    search: (text: string, options: Record<string, unknown> = {}) => {
      const { thread: _thread, ...rest } = options ?? {};
      return callTool("$history", { op: "search", text, options: rest, ...threadOf(options) });
    },
    sql: (query: string, params: unknown[] = []) =>
      callTool("$history", { op: "sql", query, params }),
    threads: () => callTool("$history", { op: "threads" }),
    read: (
      fromSeq: number,
      toSeq: number,
      options: { raw?: boolean; kinds?: unknown; roles?: unknown; maxChars?: unknown; thread?: unknown } = {},
    ) =>
      callTool("$history", {
        op: "read",
        fromSeq,
        toSeq,
        ...threadOf(options),
        ...(options?.raw === true ? { raw: true } : {}),
        ...(options?.kinds !== undefined ? { kinds: options.kinds } : {}),
        ...(options?.roles !== undefined ? { roles: options.roles } : {}),
        ...(options?.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
      }),
  });
  const memory = Object.freeze({
    read: (path: string) => callTool("$memory", { op: "read", path }),
    write: (path: string, content: string, options?: { expectSha?: string }) =>
      callTool("$memory", {
        op: "write",
        path,
        content,
        ...(options === undefined ? {} : { options }),
      }),
    list: () => callTool("$memory", { op: "list" }),
  });
  const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  const toolAccess = (name: string) =>
    IDENTIFIER_RE.test(name)
      ? `tools.${name}`
      : `tools[${JSON.stringify(name)}]`;
  const listTools = Object.freeze(() => [...toolFunctions.keys()].sort());
  const listToolDetails = () =>
    [...toolFunctions.keys()].sort().map((name) =>
      Object.freeze({
        name,
        access: toolAccess(name),
        dotNotation: IDENTIFIER_RE.test(name),
      }),
    );
  const lookupTool = (property: PropertyKey) =>
    property === "$search"
      ? searchTool
      : property === "$describe"
        ? describeTool
        : property === "$list"
          ? listTools
          : typeof property === "string"
            ? toolFunctions.get(property)
            : undefined;
  const PASSTHROUGH_TOOL_PROPERTIES = new Set([
    "then",
    "catch",
    "finally",
    "toJSON",
    "constructor",
    "inspect",
    "asymmetricMatch",
    "$$typeof",
    "nodeType",
    "@@__IMMUTABLE_ITERABLE__@@",
  ]);
  const asCodeValue = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const text = value.trim();
    const first = text[0];
    const last = text[text.length - 1];
    if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return value;
    }
    if (!parsed || typeof parsed !== "object") return value;
    Object.defineProperty(parsed, "toString", { value: () => value, enumerable: false, configurable: true, writable: true });
    return parsed;
  };
  const guessedTools = new Map<string, (args?: unknown) => Promise<unknown>>();
  const guessedTool = (property: string) => {
    let call = guessedTools.get(property);
    if (!call) {
      call = Object.freeze((args: unknown = {}) => callTool(property, args));
      guessedTools.set(property, call);
    }
    return call;
  };
  // The Proxy target stays EXTENSIBLE on purpose: JS Proxy invariants forbid
  // a non-extensible target from reporting own keys it does not have, which
  // would break dynamic key refresh. Immutability from REPL code is enforced
  // by the refusing set/defineProperty/deleteProperty/preventExtensions
  // traps instead (sloppy-mode assignments fail silently; strict-mode ones
  // throw). Descriptors report configurable: true — required by the
  // invariants for keys the target does not own.
  const tools = new Proxy(Object.create(null) as Record<string, unknown>, {
    get: (_target, property) => {
      const value = lookupTool(property);
      if (
        value !== undefined ||
        typeof property !== "string" ||
        PASSTHROUGH_TOOL_PROPERTIES.has(property) ||
        property in Object.prototype
      ) {
        return value;
      }
      return guessedTool(property);
    },
    has: (_target, property) => lookupTool(property) !== undefined,
    ownKeys: () => ["$search", "$describe", "$list", ...toolFunctions.keys()],
    getOwnPropertyDescriptor: (_target, property) => {
      const value = lookupTool(property);
      if (value === undefined) return undefined;
      return { value, enumerable: true, writable: false, configurable: true };
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    setPrototypeOf: () => false,
    preventExtensions: () => false,
  });

  const appendContent = (item: NodeReplContentItem) => {
    const evaluationId = currentEvaluationId();
    if (!content || evaluationId === null) {
      throw new Error(
        "codeRuntime.write may only be called during evaluation.",
      );
    }
    const separatorBytes = content.length > 0 ? 1 : 0;
    if (item.type !== "text") {
      const itemBytes = serializedSize(item);
      if (
        !Number.isFinite(itemBytes) ||
        itemBytes + contentBytes + separatorBytes >
          workerData.maxEvalOutputBytes
      ) {
        throw new Error("Code media output exceeds the evaluation limit.");
      }
      content.push(Object.freeze(item));
      contentBytes += separatorBytes + itemBytes;
      contentCursor += 1;
      post({
        type: "evaluation-content",
        evaluationId,
        cursor: contentCursor,
        item,
      });
      return;
    }
    const remaining =
      workerData.maxEvalOutputBytes - contentBytes - separatorBytes;
    if (remaining <= 0) return;
    const bounded = truncateUtf8(item.text, remaining);
    const boundedItem = Object.freeze({ type: "text" as const, text: bounded });
    content.push(boundedItem);
    contentBytes += separatorBytes + byteLength(bounded);
    contentCursor += 1;
    post({
      type: "evaluation-content",
      evaluationId,
      cursor: contentCursor,
      item: boundedItem,
    });
  };
  const write = (...values: unknown[]) => {
    const rendered = formatWithOptions({ colors: false, depth: 6 }, ...values);
    appendContent({ type: "text", text: rendered });
  };
  const consoleWrite = (...values: unknown[]) => {
    if (content && currentEvaluationId() !== null) write(...values);
  };
  const mediaPath = (value: unknown, helper: "emitImage" | "emitAudio") => {
    if (typeof value !== "string") {
      throw new Error(
        `codeRuntime.${helper} requires an absolute file path or file:// URL.`,
      );
    }
    let absolutePath: string;
    try {
      absolutePath = value.startsWith("file://") ? fileURLToPath(value) : value;
    } catch {
      throw new Error(`codeRuntime.${helper} received an invalid file:// URL.`);
    }
    if (!path.isAbsolute(absolutePath)) {
      throw new Error(
        `codeRuntime.${helper} requires an absolute file path or file:// URL.`,
      );
    }
    return absolutePath;
  };
  const emitImage = (
    value: unknown,
    options: { mimeType?: unknown; detail?: unknown } = {},
  ) => {
    if (
      value &&
      typeof value === "object" &&
      (value as { attached?: unknown }).attached === true &&
      typeof (value as { path?: unknown }).path === "string"
    ) {
      const receiptPath = (value as { path: string }).path;
      if (!path.isAbsolute(receiptPath)) {
        throw new Error(
          "An attached image receipt must contain an absolute path.",
        );
      }
      return Object.freeze({
        type: "image" as const,
        path: receiptPath,
        attached: true as const,
      });
    }
    const absolutePath = mediaPath(value, "emitImage");
    const mimeType =
      options.mimeType === "image/jpeg" ||
      options.mimeType === "image/png" ||
      options.mimeType === "image/gif" ||
      options.mimeType === "image/webp"
        ? options.mimeType
        : undefined;
    const detail =
      options.detail === "auto" ||
      options.detail === "low" ||
      options.detail === "high" ||
      options.detail === "original"
        ? options.detail
        : undefined;
    appendContent({
      type: "image",
      path: absolutePath,
      ...(mimeType ? { mimeType } : {}),
      ...(detail ? { detail } : {}),
    });
    return undefined;
  };
  const emitAudio = (value: unknown, options: { mimeType?: unknown; startSec?: number; endSec?: number } = {}) => {
    const absolutePath = mediaPath(value, "emitAudio");
    appendContent({
      type: "audio",
      path: absolutePath,
      startSec: options.startSec,
      endSec: options.endSec,
      ...(typeof options.mimeType === "string" &&
      options.mimeType.startsWith("audio/")
        ? { mimeType: options.mimeType }
        : {}),
    });
    return undefined;
  };
  const home = os.homedir();
  const tmp = os.tmpdir();
  const status = () =>
    Object.freeze({
      generation: workerData.generation,
      generationStartedAt: workerData.generationStartedAt,
      persistentBindings: true as const,
      state:
        activeEvaluationId === null
          ? ("ready" as const)
          : ("evaluating" as const),
      activeEvaluationId,
    });
  const reset = () => {
    const evaluationId = currentEvaluationId();
    if (evaluationId === null) {
      throw new Error(
        "codeRuntime.reset may only be called during evaluation.",
      );
    }
    const requestedAt = Date.now();
    post({
      type: "reset-request",
      evaluationId,
      requestedAt,
    });
    return Object.freeze({
      reset: true as const,
      reason: "explicit" as const,
      previousGeneration: workerData.generation,
      nextGeneration: workerData.generation + 1,
      bindingsDiscarded: true as const,
      requestedAt,
    });
  };
  const help = (topic?: string) => {
    const entries = {
      bindings:
        "Bindings persist within one kernel generation. A cell's top-level const and let declare like var, so a later cell may declare the same name again.",
      images: workerData.deviceControl
        ? "Browser screenshots attach automatically and return a receipt whose path stays on disk for later tool calls (kept 7 days under the Stella data folder's media/screenshots; tab.screenshot({ path }) saves to a path you choose). Call codeRuntime.emitImage(path, { mimeType, detail }) only for an absolute local path or file:// URL you created yourself; codeRuntime.emitAudio(path, { startSec, endSec }) lets desktop ChatGPT Astra hear up to 180 seconds per turn with ffmpeg and the same Codex CLI sign-in."
        : "Call codeRuntime.emitImage(path, { mimeType, detail }) with an absolute local path or file:// URL to see an image; codeRuntime.emitAudio(path, { startSec, endSec }) lets desktop ChatGPT Astra hear up to 180 seconds per turn with ffmpeg and the same Codex CLI sign-in.",
      reset:
        "codeRuntime.reset() ends the current generation after this cell and discards all bindings. codeRuntime.status() reports the current generation.",
      tools:
        "Use tools.$list() for the exact callable names; tools[name](...) calls any of them, including names that are not valid JavaScript identifiers. Use await tools.$search({ query }) for scoped discovery." +
        (workerData.deviceControl
          ? " Browser and computer APIs are documented by their installed skills."
          : ""),
    } as const;
    if (topic === undefined) {
      return "codeRuntime help topics: bindings, images, reset, tools";
    }
    if (!(topic in entries)) {
      throw new Error(
        "codeRuntime.help topic must be bindings, images, reset, or tools.",
      );
    }
    return entries[topic as keyof typeof entries];
  };
  const codeRuntime = Object.freeze({
    cwd: workerData.cwd,
    home,
    tmp,
    homeDir: home,
    tmpDir: tmp,
    write,
    emitImage,
    emitAudio,
    status,
    reset,
    help,
  });

  let lazyReplServerPromise: Promise<import("node:repl").REPLServer> | null =
    null;
  const getReplServer = (): Promise<import("node:repl").REPLServer> => {
    if (lazyReplServerPromise) return lazyReplServerPromise;
    lazyReplServerPromise = (async () => {
      const [replModule, streamBuiltin] = (await Promise.all([
        dynamicImport("node:repl"),
        dynamicImport("node:stream"),
      ])) as [
        typeof import("node:repl") & { default?: typeof import("node:repl") },
        typeof import("node:stream"),
      ];
      const repl: typeof import("node:repl") =
        typeof replModule.start === "function"
          ? replModule
          : replModule.default!;
      const { PassThrough, Writable } = streamBuiltin;
      const input = new PassThrough();
      const output = new Writable({
        write(chunk, _encoding, done) {
          if (outputErrorReject && chunk) {
            outputBuffer = truncateUtf8(
              outputBuffer + String(chunk),
              Math.min(workerData.maxEvalOutputBytes, 65_536),
            );
            if (/(?:^|\n)Uncaught\b/.test(outputBuffer)) {
              // Node's REPL reports a cell's thrown or rejected error through its domain,
              // prints it as `Uncaught ...`, and never calls server.eval's callback.
              outputErrorTimer ??= setTimeout(() => {
                const reject = outputErrorReject;
                outputErrorTimer = undefined;
                if (!reject) return;
                outputErrorReject = undefined;
                const renderedError = outputBuffer.trim();
                const uncaught = new Error(renderedError);
                const cellAbandonedHostCalls =
                  pendingSkyCalls.size +
                    pendingBrowserCalls.size +
                    pendingConnectCalls.size +
                    pendingCloudBrowserCalls.size +
                    pendingToolCalls.size >
                  0;
                if (
                  cellAbandonedHostCalls &&
                  !/^Uncaught\s+(?:(?:Error\s+\[)?(?:BrowserSessionCommandError|BrowserSessionDisposedError)\]?):/.test(
                    renderedError,
                  )
                ) {
                  uncaught.name = "NodeReplUncaughtError";
                }
                reject(uncaught);
              }, 25);
            }
          }
          done();
        },
      });
      return repl.start({
        input,
        output,
        prompt: "",
        terminal: false,
        useGlobal: false,
        ignoreUndefined: true,
      });
    })();
    return lazyReplServerPromise;
  };

  const shQuote = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(shQuote).join(" ");
    if (value === undefined) {
      throw new TypeError("sh: a value put into the command is undefined, so nothing was run. Check the variable (or environment variable) it comes from.");
    }
    const text = String(value);
    switch (workerData.codeShell?.quoting) {
      case "powershell":
        return `'${text.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
      case "cmd":
        return `"${text.replace(/"/g, '""')}"`;
      default:
        return `'${text.replace(/'/g, `'\\''`)}'`;
    }
  };
  type ShOptions = { cwd?: string; timeout?: number; background?: boolean; check?: boolean; login?: boolean };
  type ShValue = {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    running?: boolean;
    sessionId?: string;
    stopped?: boolean;
    truncated?: boolean;
  };
  const runSh = async (command: string, options: ShOptions = {}) => {
    const value = (await callTool("$sh", {
      command,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.timeout ? { timeout: options.timeout } : {}),
      ...(options.background ? { background: true } : {}),
      ...(typeof options.login === "boolean" ? { login: options.login } : {}),
    })) as ShValue;
    const result = { ...value, ok: value.exitCode === 0 };
    Object.defineProperty(result, "toString", { value: () => value.stdout, enumerable: false });
    if (options.check && value.exitCode !== 0 && !value.running) {
      throw new Error(
        `sh exited ${value.exitCode}: ${command.slice(0, 200)}\n${value.stderr || value.stdout}`.slice(0, 4000),
      );
    }
    return result;
  };
  const shOptions = (value: unknown): ShOptions => {
    if (typeof value === "number") return { timeout: value };
    if (!value || typeof value !== "object") return {};
    const fields = value as Record<string, unknown>;
    const timeout = [fields.timeout, fields.timeout_ms, fields.timeoutMs].find((entry) => typeof entry === "number");
    const background = [fields.background, fields.run_in_background, fields.runInBackground].find(
      (entry) => typeof entry === "boolean",
    );
    return {
      ...(typeof fields.cwd === "string" ? { cwd: fields.cwd } : {}),
      ...(typeof timeout === "number" ? { timeout } : {}),
      ...(typeof background === "boolean" ? { background } : {}),
      ...(typeof fields.check === "boolean" ? { check: fields.check } : {}),
      ...(typeof fields.login === "boolean" ? { login: fields.login } : {}),
    };
  };
  // An argv as one command line. PowerShell runs a quoted name only through `&`; cmd.exe expands %VAR% even inside
  // quotes, so an argv part holding % can't pass there literally and is refused rather than changed.
  const argvCommand = (parts: unknown[]): string => {
    if (workerData.codeShell?.quoting === "cmd" && parts.some((part) => String(part).includes("%"))) {
      throw new TypeError("sh: cmd.exe expands %…% even in quotes, so an argv part with % can't pass literally; write the command as a string.");
    }
    return (workerData.codeShell?.quoting === "powershell" ? "& " : "") + shQuote(parts);
  };
  const noShCommand = () =>
    new TypeError("sh needs a command: sh`cmd`, sh(\"cmd\", { cwd, timeout, background, check }) or sh({ cmd, ...options }).");
  const sh = (first: unknown, ...rest: unknown[]) => {
    if (Array.isArray(first) && "raw" in (first as object)) {
      const parts = first as unknown as string[];
      try {
        return runSh(
          parts.reduce((acc, part, index) => acc + part + (index < rest.length ? shQuote(rest[index]) : ""), ""),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (Array.isArray(first)) {
      try {
        return runSh(argvCommand(first), shOptions(rest[0]));
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (first && typeof first === "object") {
      const fields = first as Record<string, unknown>;
      const command = [fields.cmd, fields.command, fields.script].find((entry) => typeof entry === "string" || Array.isArray(entry));
      if (command === undefined) {
        return Promise.reject(noShCommand());
      }
      try {
        return runSh(Array.isArray(command) ? argvCommand(command) : (command as string), {
          ...shOptions(fields),
          ...shOptions(rest[0]),
        });
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (typeof first !== "string" || first.trim() === "") {
      return Promise.reject(noShCommand());
    }
    return runSh(first, shOptions(rest[0]));
  };
  const codeProcess = workerData.codeShell
    ? Object.freeze({
        env: Object.freeze({ ...(workerData.codeEnv ?? {}) }),
        cwd: () => workerData.cwd,
        platform: ipcProcess.platform,
        arch: ipcProcess.arch,
        version: ipcProcess.version,
        versions: Object.freeze({ ...ipcProcess.versions }),
      })
    : undefined;
  Object.defineProperties(vmContext, {
  codeRuntime: {
    value: codeRuntime,
    enumerable: true,
    writable: false,
    configurable: false,
  },
  nodeRepl: {
    value: codeRuntime,
    enumerable: false,
    writable: false,
    configurable: false,
  },
  ...(workerData.deviceControl
    ? {
        sky: {
          get: getSky,
          enumerable: true,
          configurable: false,
        },
        browser: {
          get: getBrowser,
          enumerable: true,
          configurable: false,
        },
      }
    : cloudBrowser
      ? {
          browser: {
            value: cloudBrowser,
            enumerable: true,
            writable: false,
            configurable: false,
          },
        }
      : {}),
  connect: {
    get: getConnect,
    enumerable: true,
    configurable: false,
  },
  history: {
    value: history,
    enumerable: true,
    writable: false,
    configurable: false,
  },
  ...(workerData.memory
    ? {
        memory: {
          value: memory,
          enumerable: true,
          writable: false,
          configurable: false,
        },
      }
    : {}),
  tools: {
    value: tools,
    enumerable: true,
    writable: false,
    configurable: false,
  },
  ...Object.fromEntries(
    ["functions", "default_api"].map((name) => [
      name,
      { value: tools, enumerable: false, writable: true, configurable: true },
    ]),
  ),
  text: {
    value: consoleWrite,
    enumerable: false,
    writable: true,
    configurable: true,
  },
  print: {
    value: consoleWrite,
    enumerable: false,
    writable: true,
    configurable: true,
  },
  ALL_TOOLS: {
    get: () => listToolDetails(),
    enumerable: false,
    configurable: true,
  },
  console: {
    value: Object.freeze({
      ...console,
      log: consoleWrite,
      info: consoleWrite,
      warn: consoleWrite,
      error: consoleWrite,
      debug: consoleWrite,
    }),
    enumerable: false,
    writable: true,
    configurable: true,
  },
  process: {
    value: codeProcess,
    enumerable: false,
    writable: false,
    configurable: false,
  },
  ...(workerData.codeShell
    ? { sh: { value: sh, enumerable: true, writable: true, configurable: true } }
    : {}),
  require: {
    value: guardedRequire,
    enumerable: false,
    writable: false,
    configurable: false,
  },
});

  const finishEvaluation = () => {
    activeEvaluationId = null;
    activeScope = null;
    pendingSkyCalls.clear();
    pendingBrowserCalls.clear();
    pendingConnectCalls.clear();
    pendingCloudBrowserCalls.clear();
    pendingToolCalls.clear();
    pendingToolSettlements.clear();
    content = null;
    contentBytes = 0;
    contentCursor = 0;
    outputBuffer = "";
    clearTimeout(outputErrorTimer);
    outputErrorTimer = undefined;
    outputErrorReject = undefined;
  };

  const drainPendingToolCalls = async () => {
    let firstFailure: Error | undefined;
    const drainWaitMs =
      Number.isFinite(workerData.maxToolDrainWaitMs) &&
      workerData.maxToolDrainWaitMs > 0
        ? workerData.maxToolDrainWaitMs
        : 60_000;
    const deadlineAt = performance.now() + drainWaitMs;
    while (pendingToolSettlements.size > 0) {
      const batch = [...pendingToolSettlements];
      const remainingMs = deadlineAt - performance.now();
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let settlements =
        remainingMs > 0
          ? await Promise.race([
              Promise.all(batch),
              new Promise<null>((resolve) => {
                deadlineTimer = setTimeout(() => resolve(null), remainingMs);
                deadlineTimer.unref?.();
              }),
            ]).finally(() => clearTimeout(deadlineTimer))
          : null;
      if (settlements === null) {
        const unsettled = [
          ...new Set(
            [...pendingToolCalls.values()].map(
              (pending) => `tools.${pending.toolName}`,
            ),
          ),
        ];
        if (unsettled.length > 0) {
          const timeoutError = new Error(
            `code finished evaluating, but ${unsettled.length} nested tool call(s) started by this cell never settled within ${drainWaitMs}ms: ${unsettled.join(", ")}. The unsettled call(s) were abandoned. Await nested tools.* promises inside the cell so failures and results surface deterministically.`,
          );
          timeoutError.name = "NodeReplDrainTimeoutError";
          throw timeoutError;
        }
        settlements = await Promise.all(batch);
      }
      for (const settlement of batch) pendingToolSettlements.delete(settlement);
      const failure = settlements.find(
        (
          settlement,
        ): settlement is Extract<ToolCallSettlement, { ok: false }> =>
          !settlement.ok && !settlement.observation.observed,
      );
      firstFailure ??= failure?.error;
    }
    if (firstFailure) throw firstFailure;
  };

  const renderEvalValue = (value: unknown): string =>
    value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : typeof value === "boolean" || value === null
          ? String(value)
          : typeof value === "number"
            ? Object.is(value, -0)
              ? "-0"
              : String(value)
            : inspect(value, {
                colors: false,
                depth: 6,
                maxArrayLength: 100,
                maxStringLength: 100_000,
              });

  const evalCellInRepl = async (source: string): Promise<string> => {
    const server = await getReplServer();
    return await new Promise<string>((resolve, reject) => {
      outputErrorReject = reject;
      server.eval(source, vmContext, "stella-code", (error, value) => {
        clearTimeout(outputErrorTimer);
        outputErrorTimer = undefined;
        outputErrorReject = undefined;
        if (error) {
          reject(error);
          return;
        }
        resolve(renderEvalValue(value));
      });
    });
  };

  // The REPL rejects a cell with a top-level `return` before running any of
  // it; such a cell is a function body, so it runs again as one.
  const AsyncFunction = (async () => {}).constructor as new (
    body: string,
  ) => unknown;
  const asFunctionBody = (code: string) => {
    if (!/\breturn\b/.test(code)) return undefined;
    try {
      new AsyncFunction(code);
    } catch {
      return undefined;
    }
    // A `return` inside a callback is not the cell's own: as a function body
    // the cell would lose its result and its bindings. `void` parses wherever
    // `await` does, so without awaits only a top-level `return` fails here.
    try {
      new vm.Script(code.replace(/\bfor\s+await\b/g, "for").replace(/\bawait\b/g, "void"), vmScriptOptions());
      return undefined;
    } catch {}
    return `(async () => {\n${code}\n})()`;
  };

  const vmScriptOptions = (): Record<string, unknown> => ({
    filename: "stella-code",
    // On Bun, vm.Script accepts a policy-enforcing dynamic import callback directly.
    // On Node without --experimental-vm-modules, cells using import() route to evalCellInRepl.
    ...(ipcProcess.versions.bun
      ? { importModuleDynamically: guardedDynamicImport }
      : {}),
  });

  const stripLeadingComments = (code: string): string => {
    let i = 0;
    const n = code.length;
    while (i < n) {
      const c = code.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        i += 1;
        continue;
      }
      if (c === 47 && code.charCodeAt(i + 1) === 47) {
        const nl = code.indexOf("\n", i + 2);
        i = nl < 0 ? n : nl + 1;
        continue;
      }
      if (c === 47 && code.charCodeAt(i + 1) === 42) {
        const end = code.indexOf("*/", i + 2);
        i = end < 0 ? n : end + 2;
        continue;
      }
      break;
    }
    return code.slice(i);
  };

  // Declarations and statement keywords must run in program scope, never wrapped as parenthesized
  // expressions (wrapping `async function foo() {}` or `class C {}` turns them into expressions
  // whose names do not persist on vmContext for subsequent cells).
  const NON_EXPRESSION_START_RE =
    /^(?:(?:async\s+)?function\b|class\b|var\b|let\b|const\b|import\b|export\b|for\b|while\b|do\b|if\b|try\b|switch\b|with\b|throw\b|return\b|\{)/;
  const DYNAMIC_IMPORT_RE = /\bimport\s*\(/;

  // Set once a cell runs as a function body: its own SyntaxError (a failed
  // JSON.parse) must not run it a second time.
  let ranAsBody = false;
  const evalCell = async (source: string): Promise<string> => {
    const trimmed = source.trim();
    const head = stripLeadingComments(source);
    const startsWithBrace = head.startsWith("{") && trimmed.endsWith("}");
    // On Node (without --experimental-vm-modules), route dynamic import() cells to node:repl,
    // which handles ESM dynamic import natively under the registered resolve hook.
    if (!ipcProcess.versions.bun && DYNAMIC_IMPORT_RE.test(source)) {
      return await evalCellInRepl(source);
    }
    if (!startsWithBrace) {
      let programScript: import("node:vm").Script | undefined;
      let syntaxError: unknown;
      try {
        programScript = new vm.Script(source, vmScriptOptions());
      } catch (error) {
        if ((error as Error | undefined)?.name !== "SyntaxError") throw error;
        syntaxError = error;
      }
      if (programScript) {
        const value = await programScript.runInContext(vmContext);
        return renderEvalValue(value);
      }
      const hasAwait = /\bawait\b/.test(source);
      const hasReturn = /\breturn\b/.test(source);
      if (hasAwait && !hasReturn && !NON_EXPRESSION_START_RE.test(head)) {
        const exprSource = trimmed.endsWith(";")
          ? trimmed.slice(0, -1)
          : source;
        let exprScript: import("node:vm").Script | undefined;
        try {
          exprScript = new vm.Script(
            `(async () => (\n${exprSource}\n))()`,
            vmScriptOptions(),
          );
        } catch {
          exprScript = undefined;
        }
        if (exprScript) {
          cellLineOffset = 1;
          const value = await exprScript.runInContext(vmContext);
          return renderEvalValue(value);
        }
      }
      if (hasReturn) {
        const body = asFunctionBody(source);
        if (body !== undefined) {
          cellLineOffset = 1;
          ranAsBody = true;
          const bodyScript = new vm.Script(body, vmScriptOptions());
          const value = await bodyScript.runInContext(vmContext);
          return renderEvalValue(value);
        }
      }
      if (!hasAwait && syntaxError) {
        throw syntaxError;
      }
    }
    if (workerData.codeShell) {
      try {
        new vm.Script(`async function stellaCell() {\n${source}\n}`, vmScriptOptions());
      } catch (error) {
        if ((error as Error | undefined)?.name !== "SyntaxError") throw error;
        cellLineOffset = 1;
        throw error;
      }
    }
    return await evalCellInRepl(source);
  };

  const evaluate = async (evaluationId: number, code: string) => {
    if (activeEvaluationId !== null) {
      post({
        type: "evaluation-error",
        evaluationId,
        error: serializeError(new Error("Code worker is already evaluating.")),
        finalCursor: 0,
      });
      return;
    }

    activeEvaluationId = evaluationId;
    cellCalls = [];
    lastToolFailure = undefined;
    cellLineOffset = 0;
    ranAsBody = false;
    const scope: EvaluationScope = Object.freeze({ evaluationId });
    activeScope = scope;
    content = [];
    contentBytes = 0;
    contentCursor = 0;
    outputBuffer = "";
    await evaluationScopes.run(scope, () => runEvaluation(evaluationId, code));
  };

  const runEvaluation = async (evaluationId: number, code: string) => {
    try {
      let rendered: string;
      try {
        rendered = await evalCell(code);
      } catch (error) {
        const body =
          !ranAsBody && (error as Error | undefined)?.name === "SyntaxError"
            ? asFunctionBody(code)
            : undefined;
        if (body === undefined) throw error;
        cellLineOffset = 1;
        if (!ipcProcess.versions.bun && DYNAMIC_IMPORT_RE.test(code)) {
          rendered = await evalCellInRepl(`await ${body}`);
        } else {
          const bodyScript = new vm.Script(body, vmScriptOptions());
          const value = await bodyScript.runInContext(vmContext);
          rendered = renderEvalValue(value);
        }
      }
      await drainPendingToolCalls();
      if (rendered) appendContent({ type: "text", text: rendered });
      post({
        type: "evaluation-result",
        evaluationId,
        finalCursor: contentCursor,
      });
    } catch (error) {
      post({
        type: "evaluation-error",
        evaluationId,
        error: serializeError(
          workerData.codeShell ? typedCellError(error, cellLineOffset) : error,
        ),
        finalCursor: contentCursor,
      });
    } finally {
      finishEvaluation();
    }
  };

  const typedCellError = (error: unknown, lineOffset: number): unknown => {
    if ((error as { stellaTyped?: boolean } | null | undefined)?.stellaTyped) return error;
    const kept = keepCellCalls();
    // A cell's own errors come from the vm context's realm, so they aren't `instanceof Error` here.
    if (!(error instanceof Error || utilBuiltin.types.isNativeError(error))) {
      return thrownValueFailure(inspect(error, { depth: 2, breakLength: Infinity, maxStringLength: 2_000 }), kept);
    }
    if (error.name === "NodeReplUncaughtError") return error;
    // An error thrown after an await reaches here as the REPL's printed `Uncaught <Name>: <message>` text.
    let name = error.name;
    let text = error.message;
    let stack = error.stack;
    if (/^Uncaught\b/.test(text)) {
      stack = text;
      const lines = text.replace(/^Uncaught:?\s*/, "").split("\n").filter((line) => !/^\s+at\s/.test(line));
      // Node prints `Name: message`; Bun prints `[Name: message]`, followed by the error's own fields in braces.
      const head = lines.join("\n").trim().replace(/^\[([\s\S]*?)\](?: \{[\s\S]*\})?$/, "$1");
      const match = head.match(/^([A-Za-z_$][\w$]*)(?: \[[^\]]*\])?: ([\s\S]*)$/);
      if (!match && !/^[A-Za-z_$][\w$]*Error$/.test(head)) return thrownValueFailure(head, kept);
      name = match ? match[1]! : head;
      text = match ? match[2]! : "";
    }
    const firstLine = (value: string) => value.split("\n")[0]!.slice(0, 200);
    const tool =
      (error as { stellaToolFailure?: { tool: string; line?: number } }).stellaToolFailure ??
      (lastToolFailure && text.includes(firstLine(lastToolFailure.message)) ? lastToolFailure : undefined);
    if (tool && lastToolFailure && tool.tool === lastToolFailure.tool) text = lastToolFailure.message;
    const ownLine = cellLineOf(stack);
    const line = tool?.line ?? (ownLine !== undefined ? ownLine - lineOffset : undefined);
    const kind = tool
      ? "ToolFailure"
      : name === "SyntaxError"
        ? "ParseError"
        : /^Invalid arguments for /.test(text)
          ? "InvalidToolInput"
          : /^tools\.[\w$]+ is not a function|Unknown tool|is not a tool\b/.test(text)
            ? "UnknownTool"
            : "ExecutionFailure";
    const what = tool
      ? `${tool.tool === "$sh" ? "sh" : toolAccess(tool.tool)} failed: ${text}`
      : kind === "ExecutionFailure" || kind === "ParseError"
        ? `${name}: ${text}`
        : text;
    return typedFailure(kind, line, what, kept);
  };

  const keepCellCalls = (): string => {
    const calls = cellCalls;
    const finished = calls.filter((call) => call.ok);
    if (calls.length > 0) {
      Object.defineProperty(vmContext, "lastCalls", {
        value: Object.freeze(calls.slice()),
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
    return finished.length > 0
      ? `\n${finished.length} tool call${finished.length === 1 ? "" : "s"} finished before this and ${finished.length === 1 ? "its result is" : "their results are"} kept in lastCalls (in order, each { tool, args, ok, result }): ${finished
          .slice(0, 8)
          .map((call) => (call.tool === "$sh" ? "sh" : toolAccess(call.tool)))
          .join(", ")}${finished.length > 8 ? ", …" : ""}. Reuse them instead of calling again.`
      : "";
  };

  const thrownValueFailure = (shown: string, kept: string): Error =>
    typedFailure(
      "ExecutionFailure",
      undefined,
      `Uncaught ${shown.slice(0, 4_000)} (a thrown value that isn't an Error has no line; throw new Error(...) for one)`,
      kept,
    );

  const typedFailure = (kind: string, line: number | undefined, what: string, kept: string): Error => {
    const typed = new Error(`${kind}${line ? ` at line ${line}` : ""}: ${what}${kept}`);
    typed.name = kind;
    Object.assign(typed, { stellaTyped: true });
    return typed;
  };

  parentPort.on("message", (message: ParentToNodeReplWorkerMessage) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "evaluate") {
      if (
        !Number.isSafeInteger(message.evaluationId) ||
        typeof message.code !== "string" ||
        byteLength(message.code) > workerData.maxCodeBytes
      ) {
        post({
          type: "evaluation-error",
          evaluationId: message.evaluationId,
          error: serializeError(
            new Error("Invalid or oversized evaluation request."),
          ),
          finalCursor: 0,
        });
        return;
      }
      if (Array.isArray(message.toolNames)) {
        refreshToolNames(message.toolNames);
      }
      if (message.inputs && typeof message.inputs === "object") {
        Object.defineProperty(vmContext, "inputs", {
          value: Object.freeze({ ...message.inputs }),
          enumerable: false,
          writable: true,
          configurable: true,
        });
      }
      void evaluate(message.evaluationId, message.code);
      return;
    }
    if (message.type === "sky-result") {
      const pending = pendingSkyCalls.get(message.callId);
      if (!pending) return;
      pendingSkyCalls.delete(message.callId);
      if (message.ok) pending.resolve(message.value);
      else {
        const error = new Error(message.error.message);
        error.name = message.error.name;
        if (message.error.stack) error.stack = message.error.stack;
        pending.reject(error);
      }
      return;
    }
    if (message.type === "browser-result") {
      const pending = pendingBrowserCalls.get(message.callId);
      if (!pending) return;
      pendingBrowserCalls.delete(message.callId);
      if (message.ok) pending.resolve(message.value);
      else {
        const error = new Error(message.error.message);
        error.name = message.error.name;
        if (message.error.stack) error.stack = message.error.stack;
        pending.reject(error);
      }
      return;
    }
    if (message.type === "cloud-browser-result") {
      const pending = pendingCloudBrowserCalls.get(message.callId);
      if (!pending) return;
      pendingCloudBrowserCalls.delete(message.callId);
      if (message.ok) pending.resolve(message.value);
      else {
        const error = new Error(message.error.message);
        error.name = message.error.name;
        if (message.error.stack) error.stack = message.error.stack;
        pending.reject(error);
      }
      return;
    }
    if (message.type === "connect-result") {
      const pending = pendingConnectCalls.get(message.callId);
      if (!pending) return;
      pendingConnectCalls.delete(message.callId);
      if (message.ok) pending.resolve(message.value);
      else {
        const error = new Error(message.error.message);
        error.name = message.error.name;
        if (message.error.stack) error.stack = message.error.stack;
        pending.reject(error);
      }
      return;
    }
    if (message.type === "tool-result") {
      const pending = pendingToolCalls.get(message.callId);
      if (!pending) return;
      pendingToolCalls.delete(message.callId);
      if (workerData.codeShell && content !== null) {
        cellCalls.push({
          tool: pending.toolName,
          args: pending.args ?? {},
          ok: message.ok,
          ...(message.ok
            ? { result: asCodeValue(message.value) }
            : { error: message.error.message }),
        });
      }
      if (message.ok) pending.resolve(asCodeValue(message.value));
      else {
        const error = new Error(message.error.message);
        error.name = message.error.name;
        if (message.error.stack) error.stack = message.error.stack;
        if (workerData.codeShell) {
          // Not enumerable, so the REPL's printout of an uncaught error doesn't show it.
          Object.defineProperty(error, "stellaToolFailure", {
            value: { tool: pending.toolName, line: pending.line },
            enumerable: false,
          });
          lastToolFailure = {
            tool: pending.toolName,
            ...(pending.line ? { line: pending.line } : {}),
            message: message.error.message.slice(0, 4_000),
          };
        }
        pending.reject(error);
      }
    }
  });

  if (!standbyMode) {
    // Materialize Bun/JSC lazy vm.Context backing global object before reporting ready (zero bindings added).
    new vm.Script("void 0").runInContext(vmContext);
  }
  post({ type: "ready" });
};

let cachedWorkerMainSource: string | null = null;
let cachedConnectApiSource: string | null = null;
let cachedDriveHookSource: string | null = null;
let cachedSourceWithoutBrowser: string | null = null;
let cachedBrowserApiKey: string | null = null;
let cachedSourceWithBrowser: string | null = null;

export const createNodeReplWorkerSource = (includeBrowserApi = true): string => {
  cachedWorkerMainSource ??= nodeReplWorkerMain.toString();
  cachedConnectApiSource ??= installConnectWorkerApi.toString();
  cachedDriveHookSource ??= installDriveOpenHook.toString();
  if (!includeBrowserApi) {
    cachedSourceWithoutBrowser ??= `const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });\n(${cachedWorkerMainSource})(null, (${cachedConnectApiSource}), (${cachedDriveHookSource})).catch((error) => setImmediate(() => { throw error; }))`;
    return cachedSourceWithoutBrowser;
  }
  const browserSource = browserWorkerApiSource();
  if (cachedSourceWithBrowser !== null && cachedBrowserApiKey === browserSource) {
    return cachedSourceWithBrowser;
  }
  cachedBrowserApiKey = browserSource;
  cachedSourceWithBrowser = `const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });\n(${cachedWorkerMainSource})((${browserSource}), (${cachedConnectApiSource}), (${cachedDriveHookSource})).catch((error) => setImmediate(() => { throw error; }))`;
  return cachedSourceWithBrowser;
};
