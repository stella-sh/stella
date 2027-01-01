import type {
  JsonSchemaToolDescriptor,
  JsonSchemaToolDescriptors,
  ResolvedProvider,
} from "@cloudflare/codemode";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { acquireAbortLatch } from "@stella/runtime/kernel/agent-core/abort-bridge.js";
import {
  forkAbortTimer,
  runToolEffect,
} from "@stella/runtime/kernel/tools/effect-runtime.js";
import {
  cloneBoundedJsonValue,
  truncateUtf8,
  utf8ByteLengthUpTo,
  type BoundedJsonLimits,
} from "./cloud-code-bounds.js";
import {
  CLOUD_CODE_INTRINSIC_NAMES,
  CLOUD_CODE_WORKER_MAX_STRING_BYTES,
  CLOUD_CODE_WORKER_MAX_VALUE_DEPTH,
  CLOUD_CODE_WORKER_MAX_VALUE_ENTRIES,
  CLOUD_CODE_WORKER_MAX_VALUE_NODES,
  CLOUD_CODE_WORKER_VALUE_MAX_BYTES,
  StellaDynamicWorkerExecutor,
  isCloudCodeResourceLimitError,
  loadCloudflareCodeMode,
  type StellaDisposableExecutor,
  type StellaExecuteResult,
  type StellaWorkerCleanupStatus,
} from "./cloud-code-worker-executor.js";

export const CLOUD_CODE_DEFAULT_TIMEOUT_MS = 20_000;
export const CLOUD_CODE_MAX_TIMEOUT_MS = 60_000;
// Longest one nested call may take, above the slowest calls that do answer: a
// media job waits 3.5 minutes, a question card 3. A reply's own deadline can
// make it shorter (`deadlineAt`).
export const CLOUD_CODE_NESTED_CALL_MAX_MS = 4 * 60_000;
// A cell still running this long past its reply's deadline is stopped: by then its nested calls have all been cut off
// at the deadline and it had time to handle that.
const CELL_DEADLINE_GRACE_MS = 15_000;
export const CLOUD_CODE_MAX_SOURCE_BYTES = 128 * 1024;
export const CLOUD_CODE_MAX_TOOL_CALLS = 64;
export const CLOUD_CODE_MAX_CONCURRENT_TOOL_CALLS = 8;
export const CLOUD_CODE_MAX_CATALOG_TOOLS = 64;
export const CLOUD_CODE_MAX_TOOL_DESCRIPTION_BYTES = 4 * 1024;
export const CLOUD_CODE_MAX_SCHEMA_BYTES = 24 * 1024;
export const CLOUD_CODE_MAX_CATALOG_BYTES = 128 * 1024;
export const CLOUD_CODE_MAX_TYPE_DECLARATION_BYTES = 96 * 1024;

const PROVIDER_NAME = "codemode";
const MAX_TOOL_NAME_LENGTH = 160;
const MAX_LOG_LINES = 100;
const MAX_LOG_LINE_LENGTH = 4_000;
const MAX_LOG_TOTAL_BYTES = 100_000;
const CLEANUP_OUTCOME_TIMEOUT_MS = 2_000;
const DISPATCH_FAILURE_PREFIX = "__STELLA_CLOUD_CODE_DISPATCH__";
const UNSAFE_SANITIZED_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export type CloudCodeJsonSchema = JsonSchemaToolDescriptor["inputSchema"];
export type CloudCodeToolApproval = "not_required" | "required";

export type CloudCodeToolCallContext = Readonly<{
  executionId: string;
  toolCallId: string;
  rawName: string;
  sanitizedName: string;
  signal: AbortSignal;
  approvalId?: string;
}>;

export type CloudCodeToolDefinition = Readonly<{
  rawName: string;
  description: string;
  inputSchema: CloudCodeJsonSchema;
  outputSchema?: CloudCodeJsonSchema;
  approval: CloudCodeToolApproval;
  execute: (
    input: unknown,
    context: CloudCodeToolCallContext,
  ) => Promise<unknown> | unknown;
}>;

export type CloudCodeToolNameMapping = Readonly<{
  rawName: string;
  sanitizedName: string;
  approval: CloudCodeToolApproval;
}>;

export type PreparedCloudCodeTools = Readonly<{
  typeDeclarations: string;
  nameMappings: readonly CloudCodeToolNameMapping[];
}>;

export type CloudCodeApprovalDecision =
  | Readonly<{ status: "approved"; approvalId: string }>
  | Readonly<{ status: "denied" }>;

export type CloudCodeApprovalRequest = Readonly<{
  executionId: string;
  toolCallId: string;
  rawName: string;
  sanitizedName: string;
  input: unknown;
  signal: AbortSignal;
}>;

export type CloudCodeApprovalGate = (
  request: CloudCodeApprovalRequest,
) => Promise<CloudCodeApprovalDecision> | CloudCodeApprovalDecision;

export type CloudCodeFailureCode =
  | "invalid_request"
  | "aborted"
  | "timeout"
  | "approval_required"
  | "approval_denied"
  | "resource_limit"
  | "tool_failed"
  | "sandbox_error"
  | "executor_error";

export type CloudCodeCleanupStatus =
  | StellaWorkerCleanupStatus
  | "dispose_requested";

export type CloudCodeExecutionResult =
  | Readonly<{
      ok: true;
      result: unknown;
      logs?: readonly string[];
    }>
  | Readonly<{
      ok: false;
      code: CloudCodeFailureCode;
      error: string;
      logs?: readonly string[];
      tool?: CloudCodeToolNameMapping;
      nestedTool?: string;
      executorErrorName?: string;
      cleanup?: CloudCodeCleanupStatus;
    }>;

export type CloudCodeExecutionRequest = Readonly<{
  loader: WorkerLoader;
  code: string;
  tools: PreparedCloudCodeTools;
  executionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  approvalGate?: CloudCodeApprovalGate;
  intrinsics?: Readonly<Record<string, CloudCodeIntrinsic>>;
  dynamicTools?: Readonly<Record<string, CloudCodeIntrinsic>>;
  onToolError?: (
    error: unknown,
    context: CloudCodeToolCallContext,
  ) => Promise<void> | void;
  /** When the reply must have its answer back: no nested call, and no cell, runs past it. */
  deadlineAt?: number;
  /** Told once when a nested call is stopped for taking too long, or when the cell is stopped with calls in flight. */
  onStop?: (stop: CloudCodeStop) => void;
}>;

export type CloudCodeStop = Readonly<{
  reason: "nested_limit" | "timeout" | "deadline" | "aborted";
  /** The nested calls this stop cut off, by name (`tools.web`, `history.read`), with how long each had run. */
  calls: readonly Readonly<{ tool: string; elapsedMs: number }>[];
  cleanup?: CloudCodeCleanupStatus;
}>;

type InFlightCalls = Map<number, Readonly<{ tool: string; startedAt: number }>>;

export class CloudCodeNestedLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudCodeNestedLimitError";
  }
}

const INTRINSIC_LABELS: Readonly<Record<string, string>> = {
  $search: "tools.$search",
  $describe: "tools.$describe",
  $connect: "connect",
  $history: "history",
  $browser: "browser",
  $memory: "memory",
};

// Names only: a method name the code passed (`history.read`), never its arguments.
const intrinsicLabel = (name: string, input: unknown): string => {
  const base = INTRINSIC_LABELS[name] ?? name;
  if (base.startsWith("tools.") || !input || typeof input !== "object") return base;
  const record = input as Record<string, unknown>;
  const method = typeof record.method === "string" ? record.method : record.op;
  return typeof method === "string" && /^[A-Za-z]{1,32}$/.test(method) ? `${base}.${method}` : base;
};

const nestedLimitMs = (deadlineAt: number | undefined): number =>
  Math.max(
    1,
    Math.min(
      CLOUD_CODE_NESTED_CALL_MAX_MS,
      deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - Date.now(),
    ),
  );

const inFlightList = (inflight: InFlightCalls): CloudCodeStop["calls"] => {
  const now = Date.now();
  return [...inflight.values()].map((call) => ({ tool: call.tool, elapsedMs: now - call.startedAt }));
};

/**
 * Runs one nested call under its own limit. On the limit its signal aborts,
 * so the tool's own work stops too, and the cell gets an error naming it.
 */
const runBounded = async <T>(
  label: string,
  parent: AbortSignal,
  inflight: InFlightCalls,
  id: number,
  deadlineAt: number | undefined,
  onStop: CloudCodeExecutionRequest["onStop"],
  run: (signal: AbortSignal) => Promise<T> | T,
): Promise<T> => {
  const limitMs = nestedLimitMs(deadlineAt);
  const startedAt = Date.now();
  const limit = AbortSignal.timeout(limitMs);
  const signal = AbortSignal.any([parent, limit]);
  inflight.set(id, { tool: label, startedAt });
  let onLimit: (() => void) | undefined;
  const limited = new Promise<never>((_, reject) => {
    onLimit = () => {
      const elapsedMs = Date.now() - startedAt;
      inflight.delete(id);
      try {
        onStop?.({ reason: "nested_limit", calls: [{ tool: label, elapsedMs }] });
      } catch {
      }
      reject(
        new CloudCodeNestedLimitError(
          `${label} gave no answer within ${Math.max(1, Math.round(limitMs / 1000))} s, so it was stopped. Tell the user what didn't finish, or try another way.`,
        ),
      );
    };
    limit.addEventListener("abort", onLimit, { once: true });
  });
  try {
    const running = Promise.resolve().then(() => run(signal));
    running.catch(() => undefined);
    return await Promise.race([running, limited]);
  } finally {
    if (onLimit) limit.removeEventListener("abort", onLimit);
    inflight.delete(id);
  }
};

type LockedDynamicWorkerOptions = Readonly<{
  loader: WorkerLoader;
  timeout: number;
  globalOutbound: null;
}>;

export type CloudCodeExecutorFactory = (
  options: LockedDynamicWorkerOptions,
) => StellaDisposableExecutor;

type DispatchFailureCode = Extract<
  CloudCodeFailureCode,
  "approval_required" | "approval_denied" | "resource_limit" | "tool_failed"
>;

type DispatchFailure = Readonly<{
  code: DispatchFailureCode;
  tool: CloudCodeToolNameMapping;
}>;

type CodeClock = Readonly<{
  expired: Promise<void>;
  pause(): void;
  resume(): void;
  dispose(): void;
}>;

const createCodeClock = (timeoutMs: number): CodeClock => {
  let remainingMs = timeoutMs;
  let cancelTimer: (() => void) | null = null;
  let startedAt = 0;
  let inflight = 0;
  let disposed = false;
  let expire: () => void = () => {};
  const expired = new Promise<void>((resolve) => {
    expire = resolve;
  });
  const start = () => {
    if (disposed || cancelTimer !== null) return;
    startedAt = Date.now();
    cancelTimer = forkAbortTimer(remainingMs, () => {
      cancelTimer = null;
      expire();
    });
  };
  const stop = () => {
    if (cancelTimer === null) return;
    cancelTimer();
    cancelTimer = null;
    remainingMs = Math.max(1, remainingMs - (Date.now() - startedAt));
  };
  start();
  return {
    expired,
    pause: () => {
      inflight += 1;
      if (inflight === 1) stop();
    },
    resume: () => {
      inflight = Math.max(0, inflight - 1);
      if (inflight === 0) start();
    },
    dispose: () => {
      disposed = true;
      cancelTimer?.();
      cancelTimer = null;
    },
  };
};

const definitionsByPreparedTools = new WeakMap<
  PreparedCloudCodeTools,
  readonly CloudCodeToolDefinition[]
>();

const CATALOG_SCHEMA_LIMITS: BoundedJsonLimits = Object.freeze({
  maxBytes: CLOUD_CODE_MAX_SCHEMA_BYTES,
  maxDepth: 16,
  maxNodes: 2_048,
  maxEntries: 2_048,
  maxStringBytes: 8 * 1024,
});

const NESTED_VALUE_LIMITS: BoundedJsonLimits = Object.freeze({
  maxBytes: CLOUD_CODE_WORKER_VALUE_MAX_BYTES,
  maxDepth: CLOUD_CODE_WORKER_MAX_VALUE_DEPTH,
  maxNodes: CLOUD_CODE_WORKER_MAX_VALUE_NODES,
  maxEntries: CLOUD_CODE_WORKER_MAX_VALUE_ENTRIES,
  maxStringBytes: CLOUD_CODE_WORKER_MAX_STRING_BYTES,
});

export class CloudCodeConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudCodeConfigurationError";
  }
}

export class CloudCodeNestedToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudCodeNestedToolError";
  }
}

const MAX_NESTED_ERROR_CHARS = 4_000;

const nestedErrorMessage = (error: unknown): string => {
  const raw =
    error instanceof Error && error.message.trim()
      ? error.message
      : "The call failed.";
  return truncateUtf8(raw, MAX_NESTED_ERROR_CHARS, "[error truncated]");
};

export type CloudCodeIntrinsic = (
  input: unknown,
  context: Readonly<{ executionId: string; signal: AbortSignal }>,
) => Promise<unknown> | unknown;

const assertToolName = (rawName: string): void => {
  if (!rawName || rawName !== rawName.trim()) {
    throw new CloudCodeConfigurationError(
      "Cloud code tool names must be non-empty and have no surrounding whitespace.",
    );
  }
  if (rawName.length > MAX_TOOL_NAME_LENGTH) {
    throw new CloudCodeConfigurationError(
      `Cloud code tool name exceeds ${MAX_TOOL_NAME_LENGTH} characters.`,
    );
  }
};

export const prepareCloudCodeTools = async (
  tools: readonly CloudCodeToolDefinition[],
): Promise<PreparedCloudCodeTools> => {
  const { generateTypesFromJsonSchema, sanitizeToolName } =
    await loadCloudflareCodeMode();
  if (tools.length > CLOUD_CODE_MAX_CATALOG_TOOLS) {
    throw new CloudCodeConfigurationError(
      `Cloud code catalog exceeds ${CLOUD_CODE_MAX_CATALOG_TOOLS} tools.`,
    );
  }
  const rawNames = new Set<string>();
  const sanitizedToRaw = new Map<string, string>();
  const definitions: CloudCodeToolDefinition[] = [];
  const nameMappings: CloudCodeToolNameMapping[] = [];
  const descriptors = Object.create(null) as JsonSchemaToolDescriptors;
  let catalogBytes = 0;

  for (const candidate of tools) {
    assertToolName(candidate.rawName);
    if (
      candidate.approval !== "not_required" &&
      candidate.approval !== "required"
    ) {
      throw new CloudCodeConfigurationError(
        `Cloud code tool "${candidate.rawName}" must declare an approval policy.`,
      );
    }
    if (rawNames.has(candidate.rawName)) {
      throw new CloudCodeConfigurationError(
        `Duplicate cloud code tool name "${candidate.rawName}".`,
      );
    }
    if (
      utf8ByteLengthUpTo(
        candidate.description,
        CLOUD_CODE_MAX_TOOL_DESCRIPTION_BYTES,
      ) > CLOUD_CODE_MAX_TOOL_DESCRIPTION_BYTES
    ) {
      throw new CloudCodeConfigurationError(
        `Cloud code tool "${candidate.rawName}" description exceeds ${CLOUD_CODE_MAX_TOOL_DESCRIPTION_BYTES} bytes.`,
      );
    }

    const inputSchema = cloneBoundedJsonValue(
      candidate.inputSchema,
      CATALOG_SCHEMA_LIMITS,
    );
    if (!inputSchema.ok) {
      throw new CloudCodeConfigurationError(
        `Cloud code tool "${candidate.rawName}" input schema exceeds its catalog budget.`,
      );
    }
    const outputSchema = candidate.outputSchema
      ? cloneBoundedJsonValue(candidate.outputSchema, CATALOG_SCHEMA_LIMITS)
      : undefined;
    if (outputSchema && !outputSchema.ok) {
      throw new CloudCodeConfigurationError(
        `Cloud code tool "${candidate.rawName}" output schema exceeds its catalog budget.`,
      );
    }

    const sanitizedName = sanitizeToolName(candidate.rawName);
    if (
      !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(sanitizedName) ||
      UNSAFE_SANITIZED_NAMES.has(sanitizedName)
    ) {
      throw new CloudCodeConfigurationError(
        `Cloud code tool "${candidate.rawName}" sanitizes to unsafe identifier "${sanitizedName}".`,
      );
    }
    const collidingRawName = sanitizedToRaw.get(sanitizedName);
    if (collidingRawName && collidingRawName !== candidate.rawName) {
      throw new CloudCodeConfigurationError(
        `Cloud code tools "${collidingRawName}" and "${candidate.rawName}" both sanitize to "${sanitizedName}".`,
      );
    }

    rawNames.add(candidate.rawName);
    sanitizedToRaw.set(sanitizedName, candidate.rawName);
    const definition = Object.freeze({ ...candidate });
    const mapping = Object.freeze({
      rawName: candidate.rawName,
      sanitizedName,
      approval: candidate.approval,
    });
    definitions.push(definition);
    nameMappings.push(mapping);
    const description =
      candidate.approval === "required"
        ? `${candidate.description} Requires explicit user approval.`
        : candidate.description;
    catalogBytes +=
      utf8ByteLengthUpTo(candidate.rawName) +
      utf8ByteLengthUpTo(sanitizedName) +
      utf8ByteLengthUpTo(description) +
      inputSchema.bytes +
      (outputSchema?.ok ? outputSchema.bytes : 0);
    if (catalogBytes > CLOUD_CODE_MAX_CATALOG_BYTES) {
      throw new CloudCodeConfigurationError(
        `Cloud code catalog exceeds ${CLOUD_CODE_MAX_CATALOG_BYTES} bytes.`,
      );
    }
    descriptors[candidate.rawName] = {
      description,
      inputSchema: inputSchema.value as CloudCodeJsonSchema,
      ...(outputSchema?.ok
        ? { outputSchema: outputSchema.value as CloudCodeJsonSchema }
        : {}),
    };
  }

  let typeDeclarations: string;
  try {
    typeDeclarations = generateTypesFromJsonSchema(descriptors);
  } catch {
    throw new CloudCodeConfigurationError(
      "Cloud code catalog could not be converted into bounded type declarations.",
    );
  }
  if (
    utf8ByteLengthUpTo(
      typeDeclarations,
      CLOUD_CODE_MAX_TYPE_DECLARATION_BYTES,
    ) > CLOUD_CODE_MAX_TYPE_DECLARATION_BYTES
  ) {
    throw new CloudCodeConfigurationError(
      `Cloud code type declarations exceed ${CLOUD_CODE_MAX_TYPE_DECLARATION_BYTES} bytes.`,
    );
  }
  const prepared = Object.freeze({
    typeDeclarations,
    nameMappings: Object.freeze(nameMappings),
  });
  definitionsByPreparedTools.set(prepared, Object.freeze(definitions));
  return prepared;
};

const validateTimeout = (timeoutMs: number | undefined): number | null => {
  const timeout = timeoutMs ?? CLOUD_CODE_DEFAULT_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(timeout) ||
    timeout <= 0 ||
    timeout > CLOUD_CODE_MAX_TIMEOUT_MS
  ) {
    return null;
  }
  return timeout;
};

const validateExecutionId = (executionId: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(executionId);

const boundedLogs = (
  logs: string[] | undefined,
): readonly string[] | undefined => {
  if (!logs) return undefined;
  const bounded: string[] = [];
  let totalBytes = 0;
  for (const line of logs) {
    if (bounded.length >= MAX_LOG_LINES || totalBytes >= MAX_LOG_TOTAL_BYTES) {
      break;
    }
    if (typeof line !== "string") continue;
    const remaining = Math.min(
      MAX_LOG_LINE_LENGTH,
      MAX_LOG_TOTAL_BYTES - totalBytes,
    );
    const value = truncateUtf8(line, remaining, "[log truncated]");
    const bytes = utf8ByteLengthUpTo(value, remaining);
    if (bytes <= 0 || bytes > remaining) continue;
    bounded.push(value);
    totalBytes += bytes;
  }
  return Object.freeze(bounded);
};

const dispatchMarker = (failure: DispatchFailure): string =>
  `${DISPATCH_FAILURE_PREFIX}:${failure.code}:${failure.tool.sanitizedName}`;

const requestDisposal = async (
  resource: unknown,
): Promise<CloudCodeCleanupStatus> => {
  if (
    (typeof resource !== "object" && typeof resource !== "function") ||
    resource === null
  ) {
    return "executor_dispose_unavailable";
  }

  const symbols = Symbol as typeof Symbol & {
    asyncDispose?: symbol;
    dispose?: symbol;
  };
  const record = resource as Record<PropertyKey, unknown>;
  const candidates: PropertyKey[] = [
    ...(symbols.asyncDispose ? [symbols.asyncDispose] : []),
    ...(symbols.dispose ? [symbols.dispose] : []),
    "dispose",
    "close",
  ];
  for (const key of candidates) {
    const dispose = record[key];
    if (typeof dispose !== "function") continue;
    try {
      const result = (dispose as () => unknown).call(resource);
      const settled = await result;
      if (
        settled === "disposed" ||
        settled === "dispose_failed" ||
        settled === "executor_dispose_unavailable"
      ) {
        return settled;
      }
      return "disposed";
    } catch {
      return "dispose_failed";
    }
  }
  return "executor_dispose_unavailable";
};

const dispatchFailureResult = (
  failure: DispatchFailure,
  logs?: string[],
): CloudCodeExecutionResult => {
  const action =
    failure.code === "approval_required"
      ? "requires explicit approval"
      : failure.code === "approval_denied"
        ? "was not approved"
        : failure.code === "resource_limit"
          ? "exceeded the nested-call resource limit"
          : "failed";
  const bounded = boundedLogs(logs);
  return {
    ok: false,
    code: failure.code,
    error: `Cloud code tool "${failure.tool.rawName}" ${action}.`,
    tool: failure.tool,
    ...(bounded ? { logs: bounded } : {}),
  };
};

const mapExecutorResult = (
  result: StellaExecuteResult,
  dispatchFailure: DispatchFailure | undefined,
): CloudCodeExecutionResult => {
  const logs = boundedLogs(result.logs);
  if (dispatchFailure) {
    return dispatchFailureResult(dispatchFailure, result.logs);
  }
  if (result.executorErrorName) {
    return {
      ok: false,
      code: "executor_error",
      error: "Cloud code executor failed.",
      executorErrorName: result.executorErrorName,
    };
  }
  if (result.error) {
    if (result.nestedTool) {
      return {
        ok: false,
        code: "tool_failed",
        nestedTool: result.nestedTool,
        error: truncateUtf8(result.error, 4_000, "[error truncated]"),
        ...(logs ? { logs } : {}),
      };
    }
    if (result.error === "Execution timed out") {
      return {
        ok: false,
        code: "timeout",
        error: "Cloud code execution timed out.",
        ...(logs ? { logs } : {}),
      };
    }
    if (isCloudCodeResourceLimitError(result.error)) {
      return {
        ok: false,
        code: "resource_limit",
        error: "Cloud code execution exceeded its value resource limit.",
        ...(logs ? { logs } : {}),
      };
    }
    return {
      ok: false,
      code: "sandbox_error",
      error: truncateUtf8(result.error, 4_000, "[error truncated]"),
      ...(logs ? { logs } : {}),
    };
  }
  if (result.result === undefined) {
    return {
      ok: true,
      result: undefined,
      ...(logs ? { logs } : {}),
    };
  }
  const boundedResult = cloneBoundedJsonValue(
    result.result,
    NESTED_VALUE_LIMITS,
  );
  if (!boundedResult.ok) {
    return {
      ok: false,
      code: "resource_limit",
      error: "Cloud code execution exceeded its value resource limit.",
      ...(logs ? { logs } : {}),
    };
  }
  return {
    ok: true,
    result: boundedResult.value,
    ...(logs ? { logs } : {}),
  };
};

const createProvider = (
  definitions: readonly CloudCodeToolDefinition[],
  mappings: readonly CloudCodeToolNameMapping[],
  executionId: string,
  signalController: AbortController,
  approvalGate: CloudCodeApprovalGate | undefined,
  onToolError: CloudCodeExecutionRequest["onToolError"],
  setDispatchFailure: (failure: DispatchFailure) => void,
  intrinsics: CloudCodeExecutionRequest["intrinsics"],
  clock: Pick<CodeClock, "pause" | "resume">,
  dynamicTools: CloudCodeExecutionRequest["dynamicTools"],
  inflight: InFlightCalls,
  deadlineAt: number | undefined,
  onStop: CloudCodeExecutionRequest["onStop"],
): ResolvedProvider => {
  const fns: Record<string, (...args: unknown[]) => Promise<unknown>> =
    Object.create(null) as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
  let sequence = 0;
  let activeCalls = 0;
  let callIds = 0;
  const bounded = <T>(
    label: string,
    run: (signal: AbortSignal) => Promise<T> | T,
  ): Promise<T> =>
    runBounded(label, signalController.signal, inflight, (callIds += 1), deadlineAt, onStop, run);

  for (const [name, intrinsic] of Object.entries(intrinsics ?? {})) {
    if (!CLOUD_CODE_INTRINSIC_NAMES.has(name)) {
      throw new CloudCodeConfigurationError(
        `Cloud code intrinsic "${name}" is not a reserved intrinsic name.`,
      );
    }
    fns[name] = async (...args: unknown[]): Promise<unknown> => {
      if (signalController.signal.aborted) {
        throw new Error("Cloud code execution was canceled.");
      }
      const boundedInput = cloneBoundedJsonValue(args[0], NESTED_VALUE_LIMITS);
      if (!boundedInput.ok) {
        throw new Error(`${name} input exceeded the sandbox value limit.`);
      }
      let result: unknown;
      clock.pause();
      try {
        result = await bounded(intrinsicLabel(name, boundedInput.value), (signal) =>
          intrinsic(boundedInput.value, { executionId, signal }),
        );
      } catch (error) {
        if (signalController.signal.aborted) {
          throw new Error("Cloud code execution was canceled.");
        }
        throw new Error(nestedErrorMessage(error));
      } finally {
        clock.resume();
      }
      if (result === undefined) return undefined;
      const boundedResult = cloneBoundedJsonValue(result, NESTED_VALUE_LIMITS);
      if (!boundedResult.ok) {
        throw new Error(`${name} result exceeded the sandbox value limit.`);
      }
      return boundedResult.value;
    };
  }

  const preparedNames = new Set(definitions.map((tool) => tool.rawName));
  for (const [name, run] of Object.entries(dynamicTools ?? {})) {
    if (name.startsWith("$") || preparedNames.has(name) || name in fns) continue;
    fns[name] = async (...args: unknown[]): Promise<unknown> => {
      if (signalController.signal.aborted) {
        throw new Error("Cloud code execution was canceled.");
      }
      if (
        sequence >= CLOUD_CODE_MAX_TOOL_CALLS ||
        activeCalls >= CLOUD_CODE_MAX_CONCURRENT_TOOL_CALLS
      ) {
        throw new Error(
          `One code execution may make at most ${CLOUD_CODE_MAX_TOOL_CALLS} tool calls, ${CLOUD_CODE_MAX_CONCURRENT_TOOL_CALLS} at a time.`,
        );
      }
      const boundedInput = cloneBoundedJsonValue(args[0] ?? {}, NESTED_VALUE_LIMITS);
      if (!boundedInput.ok) {
        throw new Error(`${name} input exceeded the sandbox value limit.`);
      }
      sequence += 1;
      activeCalls += 1;
      let result: unknown;
      clock.pause();
      try {
        result = await bounded(`tools.${name}`, (signal) =>
          run(boundedInput.value, { executionId, signal }),
        );
      } catch (error) {
        if (signalController.signal.aborted) {
          throw new Error("Cloud code execution was canceled.");
        }
        throw new Error(nestedErrorMessage(error));
      } finally {
        clock.resume();
        activeCalls -= 1;
      }
      if (result === undefined) return undefined;
      const boundedResult = cloneBoundedJsonValue(result, NESTED_VALUE_LIMITS);
      if (!boundedResult.ok) {
        throw new Error(`${name} result exceeded the sandbox value limit.`);
      }
      return boundedResult.value;
    };
  }

  definitions.forEach((tool, index) => {
    const mapping = mappings[index];
    if (!mapping || mapping.rawName !== tool.rawName) {
      throw new CloudCodeConfigurationError(
        "Prepared cloud code tool mappings are inconsistent.",
      );
    }

    fns[tool.rawName] = async (...args: unknown[]): Promise<unknown> => {
      const toolCallId = `${executionId}:${sequence + 1}:${mapping.sanitizedName}`;
      let countedActiveCall = false;
      clock.pause();
      const contextBase = {
        executionId,
        toolCallId,
        rawName: mapping.rawName,
        sanitizedName: mapping.sanitizedName,
        signal: signalController.signal,
      } as const;

      const fail = (code: DispatchFailureCode): never => {
        const failure = { code, tool: mapping } as const;
        setDispatchFailure(failure);
        if (!signalController.signal.aborted) signalController.abort();
        throw new Error(dispatchMarker(failure));
      };

      try {
        if (sequence >= CLOUD_CODE_MAX_TOOL_CALLS) {
          return fail("resource_limit");
        }
        sequence += 1;
        if (activeCalls >= CLOUD_CODE_MAX_CONCURRENT_TOOL_CALLS) {
          return fail("resource_limit");
        }
        activeCalls += 1;
        countedActiveCall = true;
        if (args.length !== 1) return fail("tool_failed");
        if (signalController.signal.aborted) {
          throw new Error("Cloud code execution was canceled.");
        }
        const boundedInput = cloneBoundedJsonValue(
          args[0],
          NESTED_VALUE_LIMITS,
        );
        if (!boundedInput.ok) return fail("resource_limit");
        const input = boundedInput.value;
        let approvalId: string | undefined;

        if (tool.approval === "required") {
          if (!approvalGate) return fail("approval_required");
          let decision: CloudCodeApprovalDecision;
          try {
            decision = await approvalGate({ ...contextBase, input });
          } catch {
            return fail("approval_denied");
          }
          if (signalController.signal.aborted) {
            throw new Error("Cloud code execution was canceled.");
          }
          if (
            decision.status !== "approved" ||
            typeof decision.approvalId !== "string" ||
            !decision.approvalId.trim()
          ) {
            return fail("approval_denied");
          }
          approvalId = decision.approvalId;
        }

        let context: CloudCodeToolCallContext = Object.freeze({
          ...contextBase,
          ...(approvalId ? { approvalId } : {}),
        });
        try {
          const result = await bounded(`tools.${mapping.rawName}`, (signal) => {
            context = Object.freeze({ ...context, signal });
            return tool.execute(input, context);
          });
          if (signalController.signal.aborted) {
            throw new Error("Cloud code execution was canceled.");
          }
          if (result === undefined) return undefined;
          const boundedResult = cloneBoundedJsonValue(
            result,
            NESTED_VALUE_LIMITS,
          );
          if (!boundedResult.ok) return fail("resource_limit");
          return boundedResult.value;
        } catch (error) {
          if (signalController.signal.aborted) {
            throw new Error("Cloud code execution was canceled.");
          }
          if (
            error instanceof CloudCodeNestedToolError ||
            error instanceof CloudCodeNestedLimitError
          ) {
            throw new Error(nestedErrorMessage(error));
          }
          try {
            await onToolError?.(error, context);
          } catch {
          }
          return fail("tool_failed");
        }
      } finally {
        clock.resume();
        if (countedActiveCall) activeCalls -= 1;
      }
    };
  });

  return { name: PROVIDER_NAME, fns };
};

const createProductionExecutor: CloudCodeExecutorFactory = (options) =>
  new StellaDynamicWorkerExecutor({
    loader: options.loader,
    timeout: options.timeout,
  });

export const executeCloudCode = (
  request: CloudCodeExecutionRequest,
): Promise<CloudCodeExecutionResult> =>
  executeCloudCodeWithExecutorFactory(request, createProductionExecutor);

export const executeCloudCodeWithExecutorFactory = async (
  request: CloudCodeExecutionRequest,
  executorFactory: CloudCodeExecutorFactory,
): Promise<CloudCodeExecutionResult> => {
  const definitions = definitionsByPreparedTools.get(request.tools);
  if (!definitions) {
    return {
      ok: false,
      code: "invalid_request",
      error: "Cloud code tools were not prepared by this runtime.",
    };
  }
  const timeout = validateTimeout(request.timeoutMs);
  if (timeout === null) {
    return {
      ok: false,
      code: "invalid_request",
      error: `Cloud code timeout must be an integer from 1 to ${CLOUD_CODE_MAX_TIMEOUT_MS} milliseconds.`,
    };
  }
  if (!request.code.trim()) {
    return {
      ok: false,
      code: "invalid_request",
      error: "Cloud code source must not be empty.",
    };
  }
  if (
    utf8ByteLengthUpTo(request.code, CLOUD_CODE_MAX_SOURCE_BYTES) >
    CLOUD_CODE_MAX_SOURCE_BYTES
  ) {
    return {
      ok: false,
      code: "invalid_request",
      error: `Cloud code source exceeds ${CLOUD_CODE_MAX_SOURCE_BYTES} bytes.`,
    };
  }

  const executionId = request.executionId ?? crypto.randomUUID();
  if (!validateExecutionId(executionId)) {
    return {
      ok: false,
      code: "invalid_request",
      error: "Cloud code execution id is invalid.",
    };
  }
  if (request.signal?.aborted) {
    return {
      ok: false,
      code: "aborted",
      error: "Cloud code execution was canceled.",
    };
  }

  const signalController = new AbortController();
  let dispatchFailure: DispatchFailure | undefined;
  // The host starts before worker loading. Let the child return its timeout and logs first.
  const clock = createCodeClock(timeout + 1_000);
  const inflight: InFlightCalls = new Map();
  const { deadlineAt, onStop } = request;
  const provider = createProvider(
    definitions,
    request.tools.nameMappings,
    executionId,
    signalController,
    request.approvalGate,
    request.onToolError,
    (failure) => {
      dispatchFailure ??= failure;
    },
    request.intrinsics,
    clock,
    request.dynamicTools,
    inflight,
    deadlineAt,
    onStop,
  );

  const boundedExecution = Effect.scoped(
    Effect.gen(function* () {
      const resource = yield* Effect.acquireRelease(
        Effect.sync(() => {
          try {
            // An omitted globalOutbound inherits the parent's full network.
            const executor = executorFactory({
              loader: request.loader,
              timeout,
              globalOutbound: null,
            });
            let disposal: Promise<CloudCodeCleanupStatus> | undefined;
            return {
              ok: true as const,
              executor,
              disposeOnce: () =>
                (disposal ??= requestDisposal(executor).catch(
                  (): CloudCodeCleanupStatus => "dispose_failed",
                )),
            };
          } catch {
            return { ok: false as const };
          }
        }),
        (acquired) => {
          if (!acquired.ok) return Effect.void;
          if (!signalController.signal.aborted) signalController.abort();
          return Effect.raceFirst(
            Effect.promise(acquired.disposeOnce),
            Effect.sleep(CLEANUP_OUTCOME_TIMEOUT_MS).pipe(
              Effect.as<CloudCodeCleanupStatus>("dispose_failed"),
            ),
          ).pipe(Effect.asVoid);
        },
      );
      if (!resource.ok) {
        return {
          ok: false,
          code: "executor_error",
          error: "Cloud code executor could not be created.",
        } as const;
      }

      const awaitCleanup = (): Effect.Effect<CloudCodeCleanupStatus> =>
        Effect.raceFirst(
          Effect.promise(resource.disposeOnce),
          Effect.sleep(CLEANUP_OUTCOME_TIMEOUT_MS).pipe(
            Effect.as<CloudCodeCleanupStatus>("dispose_failed"),
          ),
        );

      const interrupt = (
        code: "aborted" | "timeout",
        error: string,
        reason: CloudCodeStop["reason"] = code,
      ): Effect.Effect<CloudCodeExecutionResult> =>
        Effect.sync(() => {
          const calls = inFlightList(inflight);
          if (!signalController.signal.aborted) signalController.abort();
          return calls;
        }).pipe(
          Effect.flatMap((calls) =>
            awaitCleanup().pipe(
              Effect.tap((cleanup) =>
                Effect.sync(() => {
                  try {
                    onStop?.({ reason, calls, cleanup });
                  } catch {
                  }
                }),
              ),
            ),
          ),
          Effect.map((cleanup): CloudCodeExecutionResult => ({ ok: false, code, error, cleanup })),
        );

      const execution = Effect.tryPromise({
        try: () => resource.executor.execute(request.code, [provider]),
        catch: () => undefined,
      }).pipe(
        Effect.map(
          (result): CloudCodeExecutionResult =>
            result
              ? mapExecutorResult(result, dispatchFailure)
              : {
                  ok: false,
                  code: "executor_error",
                  error: "Cloud code executor failed.",
                },
        ),
      );

      const abortLatch = yield* acquireAbortLatch(request.signal);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.dispose()));
      const pastDeadline =
        deadlineAt === undefined
          ? Effect.never
          : Effect.sleep(Math.max(0, deadlineAt + CELL_DEADLINE_GRACE_MS - Date.now())).pipe(
              Effect.flatMap(() =>
                interrupt(
                  "timeout",
                  "Cloud code execution was stopped: the reply has to be answered now.",
                  "deadline",
                ),
              ),
            );
      return yield* Effect.raceFirst(
        execution,
        Effect.raceFirst(
          Effect.raceFirst(
            Effect.promise(() => clock.expired).pipe(
              Effect.flatMap(() =>
                interrupt("timeout", "Cloud code execution timed out."),
              ),
            ),
            pastDeadline,
          ),
          Deferred.await(abortLatch).pipe(
            Effect.flatMap(() =>
              interrupt("aborted", "Cloud code execution was canceled."),
            ),
          ),
        ),
      );
    }),
  );

  return runToolEffect(boundedExecution);
};
