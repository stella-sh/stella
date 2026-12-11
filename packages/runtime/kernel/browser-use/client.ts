import { serverNow } from "@stella/contracts/server-clock";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { acquireAbortLatch } from "../agent-core/abort-bridge.js";
import {
  getStellaBrowserBridgeEnv,
  getStellaInAppBrowserInitEndpoint,
  getStellaInAppBrowserInitTokenPath,
} from "@stella/node-shared/tools/stella-browser-bridge-config.js";
import {
  forkCancelableTimeout,
  runBrowserUseEffect,
} from "./effect-runtime.js";
import {
  DEFAULT_BROWSER_COMMAND_TIMEOUT_MS,
  DEFAULT_BROWSER_MAX_OUTPUT_BYTES,
  runBrowserCommand,
  type BrowserCommandRunner,
} from "./command-runner.js";
import {
  BROWSER_CHAIN_ACTIONS,
  BROWSER_PROTOCOL_ACTIONS,
  DEFAULT_BROWSER_CHAIN_DELAY_MAX_MS,
  DEFAULT_BROWSER_CHAIN_DELAY_MIN_MS,
  MAX_BROWSER_CHAIN_STEPS,
  MAX_BROWSER_CHAIN_TIMEOUT_MS,
  MAX_BROWSER_CHAIN_WAIT_TIMEOUT_MS,
  requireNonNegativeInteger,
  requirePositiveInteger,
  WORKER_BOUND_BACKEND_PARAM,
  type BrowserChainAction,
  type BrowserProtocolAction,
  type BrowserSessionAction,
} from "./protocol.js";
import {
  rememberableTabUrl,
  reportMentionsTab,
  type RememberedTabs,
  type TaskTabs,
} from "./task-tabs.js";

export {
  WORKER_BOUND_BACKEND_PARAM,
  type BrowserChainAction,
  type BrowserProtocolAction,
  type BrowserSessionAction,
} from "./protocol.js";
import { bunExecutable } from "../shared/bun-executable.js";

const DEFAULT_BROWSER_CHAIN_WAIT_TIMEOUT_MS = 10_000;
const BROWSER_CHAIN_STEP_BUDGET_MS = 1_000;
const MIN_BROWSER_CHAIN_TIMEOUT_MS = 3 * 60_000;
const MAX_BROWSER_TURN_CLEANUP_TIMEOUT_MS = 2_000;
const BROWSER_TAB_RETIRE_TIMEOUT_MS = 10_000;
const BROWSER_TAB_RESTORE_TIMEOUT_MS = 30_000;
const BROWSER_COMMAND_TIMEOUT_GRACE_MS = 5_000;
let lastBrowserOwnerLeaseIssuedAt = 0;

export type BrowserJsonPrimitive = string | number | boolean | null;
export type BrowserJsonValue =
  | BrowserJsonPrimitive
  | readonly BrowserJsonValue[]
  | Readonly<{ [key: string]: BrowserJsonValue }>;
export type BrowserCommandParams = Readonly<Record<string, BrowserJsonValue>>;
export type BrowserBridgeEnvironmentProvider = () => Record<string, string>;
export type InAppBrowserCapability = Readonly<{
  bridgeSessionId: string;
  capabilityExpiresAt: number;
}>;
export type InAppBrowserInitializer = (options: {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs: number;
  sessionId: string;
  turnId: string;
  ownerLeaseId: string;
  ownerLeaseIssuedAt: number;
  recover?: boolean;
}) => Promise<InAppBrowserCapability | boolean>;

export type BrowserCommandResult<TData = unknown> =
  | (Readonly<{
      id: string;
      success: true;
      data?: TData;
    }> &
      Readonly<Record<string, unknown>>)
  | (Readonly<{
      id: string;
      success: false;
      data?: TData;
      error: string;
    }> &
      Readonly<Record<string, unknown>>);

export type BrowserCommandSuccess<TData = unknown> = Extract<
  BrowserCommandResult<TData>,
  { success: true }
>;

export type BrowserCommandAttemptReceipt<TData = unknown> = Readonly<{
  sessionId: string;
  bridgeSessionId: string;
  requestId: string;
  action: string;
  params: BrowserCommandParams;
  result: BrowserCommandResult<TData>;
  attempts: number;
  durationMs: number;
}>;

export type BrowserCommandReceipt<TData = unknown> = Omit<
  BrowserCommandAttemptReceipt<TData>,
  "result"
> &
  Readonly<{ result: BrowserCommandSuccess<TData> }>;

export type BrowserCommandOptions = Readonly<{
  signal?: AbortSignal;
}>;

export type BrowserChainStep = Readonly<{
  action: BrowserChainAction;
  params?: BrowserCommandParams;
}>;

export type BrowserChainOptions = BrowserCommandOptions &
  Readonly<{
    timeoutMs?: number;
    abortOnError?: boolean;
    delay?: Readonly<{
      minMs?: number;
      maxMs?: number;
    }>;
    waitForSelector?: boolean;
    waitTimeoutMs?: number;
    returnSnapshot?: boolean;
    returnScreenshot?: boolean;
    __stellaBrowserBackend?: BrowserBackend;
  }>;

export type BrowserChainStepResult<TData = unknown> = Readonly<{
  step: number;
  action: string;
  success: boolean;
  data?: TData;
  error?: string;
  outcomeUnknown?: boolean;
  durationMs: number;
}>;

export type BrowserChainResult<TData = unknown> = Readonly<{
  results: readonly BrowserChainStepResult<TData>[];
  completed: number;
  total: number;
  totalDurationMs: number;
  snapshot?: string;
  screenshot?: string;
}>;

export type BrowserSessionOptions = Readonly<{
  binaryPath?: string;
  sessionId: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  runner?: BrowserCommandRunner;
  getBridgeEnv?: BrowserBridgeEnvironmentProvider;
  initializeInAppBrowser?: InAppBrowserInitializer;
  ownerLeaseId?: string;
  ownerLeaseIssuedAt?: number;
  turnId?: string;
  taskTabs?: TaskTabs;
  /**
   * Absolute folder (with its `.downloads.jsonl` ledger) where the service
   * saves files this owner downloads in the user's own browser, without
   * Chrome's "Save as" prompt. Stella's browser saves to the same folder.
   */
  downloadDir?: string;
}>;

export type BrowserSessionFactory = (
  options: BrowserSessionOptions,
) => BrowserSessionClient;

export type BrowserTurnEndBehavior = "retain-tabs" | "close-tabs";

export type BrowserBackend = "in-app" | "external";

export interface BrowserSessionClient {
  command<TData = unknown>(
    action: BrowserSessionAction,
    params?: BrowserCommandParams,
    options?: BrowserCommandOptions,
  ): Promise<BrowserCommandReceipt<TData>>;
  chain<TData = unknown>(
    steps: readonly BrowserChainStep[],
    options?: BrowserChainOptions,
  ): Promise<BrowserCommandReceipt<BrowserChainResult<TData>>>;
  selectBackend?(
    backend: BrowserBackend,
  ): Promise<Readonly<{ backend: BrowserBackend }>>;
  resolveDefaultBackend?(): Promise<Readonly<{ backend: BrowserBackend }>>;
  beginTurn?(turnId: string): void;
  endTurn?(turnId: string, behavior: BrowserTurnEndBehavior): Promise<void>;
  retireTabs?(
    backends: readonly BrowserBackend[],
    idleEpoch: number,
  ): Promise<readonly BrowserBackend[]>;
  dispose(): Promise<void>;
}

export type BrowserSessionCommandErrorCode =
  | "command_failed"
  | "execution_failed";

export type BrowserCommandTimeoutSource = "caller" | "runtime-default";

type OwnerRoute = Readonly<{
  capability: InAppBrowserCapability & {
    turnId: string;
    ownerLeaseId: string;
  };
  config: ResolvedExecutionConfig;
}>;

type OwnerRouteState =
  | Readonly<{ kind: "unbound" }>
  | Readonly<{ kind: "bound"; route: OwnerRoute }>
  | Readonly<{ kind: "detached"; route: OwnerRoute }>
  | Readonly<{ kind: "suspect"; route: OwnerRoute | undefined }>;

type OwnerRouteEvent =
  | Readonly<{ type: "bind"; route: OwnerRoute }>
  | Readonly<{ type: "reset" }>
  | Readonly<{ type: "socket-lost" }>
  | Readonly<{ type: "command-failed" }>;

export class BrowserSessionCommandError extends Error {
  readonly code: BrowserSessionCommandErrorCode;
  readonly requestId: string;
  readonly action: string;
  readonly receipt?: BrowserCommandAttemptReceipt;
  readonly timeoutMs?: number;
  readonly timeoutSource?: BrowserCommandTimeoutSource;
  readonly requestDispatched?: boolean;
  readonly outcomeUnknown?: boolean;

  constructor(
    code: BrowserSessionCommandErrorCode,
    message: string,
    options: {
      requestId: string;
      action: string;
      receipt?: BrowserCommandAttemptReceipt;
      timeoutMs?: number;
      timeoutSource?: BrowserCommandTimeoutSource;
      requestDispatched?: boolean;
      outcomeUnknown?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "BrowserSessionCommandError";
    this.code = code;
    this.requestId = options.requestId;
    this.action = options.action;
    this.receipt = options.receipt;
    this.timeoutMs = options.timeoutMs;
    this.timeoutSource = options.timeoutSource;
    this.requestDispatched = options.requestDispatched;
    this.outcomeUnknown = options.outcomeUnknown;
  }
}

export class BrowserSessionDisposedError extends Error {
  constructor() {
    super("BrowserSession has been disposed.");
    this.name = "BrowserSessionDisposedError";
  }
}

type BrowserTransportErrorCode =
  | "authorization_handoff"
  | "connection_closed"
  | "connection_failed"
  | "invalid_response"
  | "output_limit"
  | "request_limit"
  | "timeout"
  | "write_failed";

class BrowserTransportError extends Error {
  readonly code: BrowserTransportErrorCode;
  readonly retryable: boolean;

  constructor(
    code: BrowserTransportErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "BrowserTransportError";
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}

type ResolvedExecutionConfig = Readonly<{
  binaryPath: string;
  bridgeSessionId: string;
  env: NodeJS.ProcessEnv;
  endpoint:
    | Readonly<{ path: string }>
    | Readonly<{ host: string; port: number }>;
}>;

type PendingResponse = {
  socket: Socket;
  requestId: string;
  maxResponseBytes: number;
  resolve: (result: BrowserCommandResult) => void;
  reject: (error: Error) => void;
  cancelTimeout: () => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

const ALLOWED_ACTIONS = new Set<string>(BROWSER_PROTOCOL_ACTIONS);
const ALLOWED_CHAIN_ACTIONS = new Set<string>(BROWSER_CHAIN_ACTIONS);
const BROWSER_OWNER_LIFECYCLE_ACTIONS = new Set<string>([
  "finalize_tabs",
  "close_owner",
  "release_owner_lease",
]);
const EXTERNAL_ATTACH_PREFLIGHT_TIMEOUT_MS = 2_000;
const OWNER_DAEMON_PROBE_TIMEOUT_MS = 2_000;
const NAVIGATION_ACTIONS = new Set(["navigate", "back", "forward", "reload"]);
const EXTERNAL_ATTACH_PREFLIGHT_CACHE_MS = 5_000;
const EXTERNAL_ATTACH_GRACE_MS = 6_000;
const EXTERNAL_ATTACH_GRACE_POLL_MS = 750;
const BROWSER_REPLACEMENT_REPLAY_SAFE_ACTIONS = new Set<string>([
  "healthcheck",
  "url",
  "title",
  "wait",
  "screenshot",
  "snapshot",
  "content",
  "gettext",
  "getattribute",
  "innertext",
  "innerhtml",
  "inputvalue",
  "boundingbox",
  "isvisible",
  "isenabled",
  "ischecked",
  "count",
  "styles",
  "waitforurl",
  "requests",
  "responsebody",
  "tab_list",
  "cookies_get",
]);
const RESERVED_PARAM_KEYS = new Set([
  "id",
  "action",
  "ownerId",
  "sessionId",
  "turnId",
  "ownerLeaseId",
  "ownerLeaseIssuedAt",
  "downloadDir",
]);
const IMAGE_RESPONSE_ACTIONS = new Set<string>(["screenshot", "chain"]);
const IMAGE_RESPONSE_MAX_BYTES = 64 * 1024 * 1024;

const canReplayAfterManagedReplacement = (
  action: string,
  params: BrowserCommandParams,
): boolean => {
  if (action !== "chain") {
    return BROWSER_REPLACEMENT_REPLAY_SAFE_ACTIONS.has(action);
  }
  const steps = params.steps;
  return (
    Array.isArray(steps) &&
    steps.every(
      (step) =>
        typeof step === "object" &&
        step !== null &&
        !Array.isArray(step) &&
        BROWSER_REPLACEMENT_REPLAY_SAFE_ACTIONS.has(
          String((step as Readonly<Record<string, BrowserJsonValue>>).action),
        ),
    )
  );
};

const requireNonEmptyString = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  if (value.includes("\0")) {
    throw new TypeError(`${name} must not contain a null byte.`);
  }
  return value;
};

const isAbortSignal = (value: unknown): value is AbortSignal =>
  typeof value === "object" &&
  value !== null &&
  "aborted" in value &&
  typeof value.aborted === "boolean" &&
  "addEventListener" in value &&
  typeof value.addEventListener === "function";

const abortReason = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : new Error("Browser command aborted.");

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw abortReason(signal);
};

const combineSignals = (
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined => {
  if (!first) return second;
  if (!second || first === second) return first;
  return AbortSignal.any([first, second]);
};

const isUnavailableInitializerError = (error: Error) =>
  "code" in error &&
  ["ENOENT", "ECONNREFUSED", "EADDRNOTAVAIL"].includes(
    String((error as NodeJS.ErrnoException).code),
  );

const AUTHORIZATION_HANDOFF_ERROR =
  /outside its authorized session|session capability expired|stale browser (?:turn|owner lease) rejected|extension delegation expired|does not match this owner session/i;

const isAuthorizationHandoffError = (error: string | undefined): boolean =>
  typeof error === "string" && AUTHORIZATION_HANDOFF_ERROR.test(error);

export const initializeStellaInAppBrowser: InAppBrowserInitializer = async ({
  env,
  signal,
  timeoutMs,
  sessionId,
  turnId,
  ownerLeaseId,
  ownerLeaseIssuedAt,
  recover,
}) => {
  throwIfAborted(signal);
  let token = "";
  try {
    token = readFileSync(
      getStellaInAppBrowserInitTokenPath(env),
      "utf8",
    ).trim();
  } catch {
    return false;
  }
  if (!token) return false;
  const endpoint = getStellaInAppBrowserInitEndpoint(env);

  return await new Promise<InAppBrowserCapability | boolean>(
    (resolve, reject) => {
      let settled = false;
      let connected = false;
      let buffer = "";
      const socket =
        "path" in endpoint
          ? createConnection({ path: endpoint.path })
          : createConnection({ host: endpoint.host, port: endpoint.port });

      const cleanup = () => {
        cancelTimeout();
        signal?.removeEventListener("abort", onAbort);
        socket.removeAllListeners();
        if (!socket.destroyed) socket.destroy();
      };
      const finish = (value: InAppBrowserCapability | boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => fail(abortReason(signal!));
      const cancelTimeout = forkCancelableTimeout(Math.max(1, timeoutMs), () =>
        fail(
          new Error(
            `In-app browser initialization timed out after ${timeoutMs}ms.`,
          ),
        ),
      );

      signal?.addEventListener("abort", onAbort, { once: true });
      socket.setEncoding("utf8");
      socket.once("connect", () => {
        connected = true;
        socket.write(
          `${JSON.stringify({
            action: "ensure",
            token,
            sessionId,
            turnId,
            ownerLeaseId,
            ownerLeaseIssuedAt,
            ...(recover ? { recover: true } : {}),
          })}\n`,
        );
      });
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 16 * 1024) {
          fail(
            new Error("In-app browser initialization response is too large."),
          );
          return;
        }
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        try {
          const response = JSON.parse(buffer.slice(0, newline)) as Record<
            string,
            unknown
          >;
          const data = response.data;
          if (
            response.success === true &&
            typeof data === "object" &&
            data !== null &&
            !Array.isArray(data) &&
            typeof (data as Record<string, unknown>).bridgeSessionId ===
              "string" &&
            ((data as Record<string, unknown>).bridgeSessionId as string).trim()
              .length > 0 &&
            typeof (data as Record<string, unknown>).capabilityExpiresAt ===
              "number" &&
            Number.isSafeInteger(
              (data as Record<string, unknown>).capabilityExpiresAt,
            )
          ) {
            finish(
              Object.freeze({
                bridgeSessionId: (data as Record<string, unknown>)
                  .bridgeSessionId as string,
                capabilityExpiresAt: (data as Record<string, unknown>)
                  .capabilityExpiresAt as number,
              }),
            );
            return;
          }
          fail(
            new Error(
              typeof response.error === "string"
                ? response.error
                : "Failed to initialize the in-app browser.",
            ),
          );
        } catch (error) {
          fail(
            new Error(
              `In-app browser initialization returned invalid JSON: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ),
          );
        }
      });
      socket.once("error", (error) => {
        if (!connected && isUnavailableInitializerError(error)) {
          finish(false);
          return;
        }
        fail(error);
      });
      socket.once("close", () => {
        if (!settled) {
          fail(new Error("In-app browser initialization connection closed."));
        }
      });
    },
  );
};

export const readStellaBrowserExtensionStatus = async ({
  env,
  signal,
  timeoutMs,
}: Readonly<{
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs: number;
}>): Promise<boolean | undefined> => {
  if (signal?.aborted) return undefined;
  let token = "";
  try {
    token = readFileSync(getStellaInAppBrowserInitTokenPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  if (!token) return undefined;
  const endpoint = getStellaInAppBrowserInitEndpoint(env);
  return await new Promise<boolean | undefined>((resolve) => {
    let settled = false;
    let buffer = "";
    const socket =
      "path" in endpoint
        ? createConnection({ path: endpoint.path })
        : createConnection({ host: endpoint.host, port: endpoint.port });
    const finish = (value: boolean | undefined) => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
      resolve(value);
    };
    const onAbort = () => finish(undefined);
    const cancelTimeout = forkCancelableTimeout(Math.max(1, timeoutMs), () =>
      finish(undefined),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ action: "extension_status", token })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 16 * 1024) {
        finish(undefined);
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as {
          success?: unknown;
          data?: { connected?: unknown } | null;
        };
        const connected = response.data?.connected;
        finish(
          response.success === true && typeof connected === "boolean"
            ? connected
            : undefined,
        );
      } catch {
        finish(undefined);
      }
    });
    socket.once("error", () => finish(undefined));
    socket.once("close", () => finish(undefined));
  });
};

const probeBrowserDaemon = async ({
  endpoint,
  request,
  timeoutMs,
}: Readonly<{
  endpoint: ResolvedExecutionConfig["endpoint"];
  request: Readonly<Record<string, unknown>>;
  timeoutMs: number;
}>): Promise<boolean> =>
  await new Promise<boolean>((resolve) => {
    let settled = false;
    let buffer = "";
    const socket =
      "path" in endpoint
        ? createConnection({ path: endpoint.path })
        : createConnection({ host: endpoint.host, port: endpoint.port });
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
      resolve(value);
    };
    const cancelTimeout = forkCancelableTimeout(Math.max(1, timeoutMs), () =>
      finish(false),
    );
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        if (buffer.length > 16 * 1024) finish(false);
        return;
      }
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as {
          success?: unknown;
        };
        finish(response.success === true);
      } catch {
        finish(false);
      }
    });
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
  });

const validateJson = (
  value: unknown,
  name: string,
  ancestors: Set<object>,
  depth: number,
): void => {
  if (depth > 32)
    throw new TypeError(`${name} exceeds the maximum depth of 32.`);
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${name} must contain only finite numbers.`);
    }
    return;
  }
  if (typeof value !== "object") {
    throw new TypeError(`${name} must contain only JSON values.`);
  }
  if (ancestors.has(value)) {
    throw new TypeError(`${name} must not contain circular references.`);
  }

  ancestors.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      validateJson(entry, `${name}[${index}]`, ancestors, depth + 1),
    );
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${name} must contain only plain JSON objects.`);
    }
    Object.entries(value).forEach(([key, entry]) =>
      validateJson(entry, `${name}.${key}`, ancestors, depth + 1),
    );
  }
  ancestors.delete(value);
};

const validateParams = (
  value: BrowserCommandParams | undefined,
  name = "params",
): BrowserCommandParams => {
  if (value === undefined) return Object.freeze({});
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be a plain JSON object.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${name} must be a plain JSON object.`);
  }
  for (const key of Object.keys(value)) {
    if (RESERVED_PARAM_KEYS.has(key)) {
      throw new TypeError(`${name}.${key} is managed by BrowserSession.`);
    }
  }
  validateJson(value, name, new Set(), 0);
  return Object.freeze(
    JSON.parse(JSON.stringify(value)) as Record<string, BrowserJsonValue>,
  );
};

const validateBrowserBackend = (
  value: unknown,
  name: string,
): BrowserBackend => {
  if (value !== "in-app" && value !== "external") {
    throw new TypeError(`${name} must be 'in-app' or 'external'.`);
  }
  return value;
};

const validateAction = (
  value: unknown,
  name = "action",
): BrowserProtocolAction => {
  const action = requireNonEmptyString(value, name);
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new TypeError(
      `${name} is not an allowed browser protocol action: ${action}`,
    );
  }
  return action as BrowserProtocolAction;
};

const validateChainAction = (
  value: unknown,
  name: string,
): BrowserChainAction => {
  const action = requireNonEmptyString(value, name);
  if (!ALLOWED_CHAIN_ACTIONS.has(action)) {
    throw new TypeError(
      `${name} is not an allowed browser chain action: ${action}`,
    );
  }
  return action as BrowserChainAction;
};

const validateCommandOptions = (
  value: BrowserCommandOptions | undefined,
): BrowserCommandOptions => {
  if (value === undefined) return Object.freeze({});
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("command options must be an object.");
  }
  if (value.signal !== undefined && !isAbortSignal(value.signal)) {
    throw new TypeError("signal must be an AbortSignal.");
  }
  return Object.freeze({ signal: value.signal });
};

const validateChain = (value: unknown): readonly BrowserChainStep[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("steps must be a non-empty array of browser commands.");
  }
  if (value.length > MAX_BROWSER_CHAIN_STEPS) {
    throw new RangeError(
      `steps must contain at most ${MAX_BROWSER_CHAIN_STEPS} commands.`,
    );
  }
  return Object.freeze(
    value.map((entry, index) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new TypeError(
          `steps[${index}] must be a browser command object.`,
        );
      }
      const record = entry as {
        action?: unknown;
        params?: BrowserCommandParams;
      };
      return Object.freeze({
        action: validateChainAction(record.action, `steps[${index}].action`),
        params: validateParams(record.params, `steps[${index}].params`),
      });
    }),
  );
};

const validateChainOptions = (
  value: BrowserChainOptions | undefined,
): BrowserChainOptions => {
  if (value === undefined) return Object.freeze({});
  validateCommandOptions(value);
  const booleanKeys = [
    "abortOnError",
    "waitForSelector",
    "returnSnapshot",
    "returnScreenshot",
  ] as const;
  for (const key of booleanKeys) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      throw new TypeError(`${key} must be a boolean.`);
    }
  }
  const waitTimeoutMs =
    value.waitTimeoutMs === undefined
      ? undefined
      : requirePositiveInteger(value.waitTimeoutMs, "waitTimeoutMs");
  if (
    waitTimeoutMs !== undefined &&
    waitTimeoutMs > MAX_BROWSER_CHAIN_WAIT_TIMEOUT_MS
  ) {
    throw new RangeError(
      `waitTimeoutMs must be at most ${MAX_BROWSER_CHAIN_WAIT_TIMEOUT_MS}.`,
    );
  }
  const timeoutMs =
    value.timeoutMs === undefined
      ? undefined
      : requirePositiveInteger(value.timeoutMs, "timeoutMs");
  if (timeoutMs !== undefined && timeoutMs > MAX_BROWSER_CHAIN_TIMEOUT_MS) {
    throw new RangeError(
      `timeoutMs must be at most ${MAX_BROWSER_CHAIN_TIMEOUT_MS}.`,
    );
  }
  let delay: BrowserChainOptions["delay"];
  if (value.delay !== undefined) {
    if (
      typeof value.delay !== "object" ||
      value.delay === null ||
      Array.isArray(value.delay)
    ) {
      throw new TypeError("delay must be an object.");
    }
    const minMs = requireNonNegativeInteger(
      value.delay.minMs ?? DEFAULT_BROWSER_CHAIN_DELAY_MIN_MS,
      "delay.minMs",
    );
    const maxMs = requireNonNegativeInteger(
      value.delay.maxMs ?? DEFAULT_BROWSER_CHAIN_DELAY_MAX_MS,
      "delay.maxMs",
    );
    if (minMs > maxMs) {
      throw new RangeError(
        "delay.minMs must be less than or equal to delay.maxMs.",
      );
    }
    delay = Object.freeze({ minMs, maxMs });
  }
  return Object.freeze({
    signal: value.signal,
    timeoutMs,
    abortOnError: value.abortOnError,
    delay,
    waitForSelector: value.waitForSelector,
    waitTimeoutMs,
    returnSnapshot: value.returnSnapshot,
    returnScreenshot: value.returnScreenshot,
    __stellaBrowserBackend:
      value.__stellaBrowserBackend === undefined
        ? undefined
        : validateBrowserBackend(
            value.__stellaBrowserBackend,
            WORKER_BOUND_BACKEND_PARAM,
          ),
  });
};

const defaultBinaryPath = (): string => {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  let current = moduleDir;
  for (let depth = 0; depth < 8; depth += 1) {
    const candidates = [
      path.join(
        current,
        "desktop",
        "stella-browser",
        "bin",
        "stella-browser.js",
      ),
      path.join(current, "stella-browser", "bin", "stella-browser.js"),
    ];
    const match = candidates.find((candidate) => existsSync(candidate));
    if (match) return match;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(
    moduleDir,
    "..",
    "..",
    "..",
    "desktop",
    "stella-browser",
    "bin",
    "stella-browser.js",
  );
};

const isJavaScriptShim = (binaryPath: string): boolean =>
  [".js", ".cjs", ".mjs"].includes(path.extname(binaryPath).toLowerCase());

const getSocketDir = (env: NodeJS.ProcessEnv): string => {
  const explicit = env.STELLA_BROWSER_SOCKET_DIR?.trim();
  if (explicit) return explicit;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) return path.join(runtimeDir, "stella-browser");
  const homeDir = os.homedir().trim();
  if (homeDir) return path.join(homeDir, ".stella-browser");
  return path.join(os.tmpdir(), "stella-browser");
};

export const getBrowserDaemonPort = (sessionId: string): number => {
  let hash = 0;
  for (const character of sessionId) {
    hash = (Math.imul(hash, 31) + character.codePointAt(0)!) | 0;
  }
  return 49_152 + (Math.abs(hash) % 16_383);
};

const isResponseRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeResponse = (
  value: unknown,
  expectedId: string,
): BrowserCommandResult => {
  if (!isResponseRecord(value) || typeof value.success !== "boolean") {
    throw new BrowserTransportError(
      "invalid_response",
      "Browser daemon returned a response without a boolean success field.",
      { retryable: true },
    );
  }
  if (typeof value.id !== "string" || value.id !== expectedId) {
    throw new BrowserTransportError(
      "invalid_response",
      `Browser daemon response ID did not match request ${expectedId}.`,
      { retryable: true },
    );
  }
  if (
    !value.success &&
    value.error !== undefined &&
    typeof value.error !== "string"
  ) {
    throw new BrowserTransportError(
      "invalid_response",
      "Browser daemon returned a non-string error.",
      { retryable: true },
    );
  }
  if (value.success) {
    return Object.freeze({ ...value, id: expectedId, success: true });
  }
  return Object.freeze({
    ...value,
    id: expectedId,
    success: false,
    error:
      typeof value.error === "string" && value.error.trim()
        ? value.error
        : "stella-browser command failed.",
  });
};

const getChainTimeoutMs = (
  commandTimeoutMs: number,
  steps: readonly BrowserChainStep[],
  options: BrowserChainOptions,
): number => {
  if (options.timeoutMs !== undefined) return options.timeoutMs;
  const selectorWaitSteps =
    options.waitForSelector === false
      ? 0
      : steps.filter((step) => step.params?.selector || step.params?.ref)
          .length;
  const waitTimeoutMs =
    options.waitTimeoutMs ?? DEFAULT_BROWSER_CHAIN_WAIT_TIMEOUT_MS;
  const delayCount = Math.max(0, steps.length - 1);
  const maxDelayMs = options.delay?.maxMs ?? 0;
  const requestedBudget =
    commandTimeoutMs +
    steps.length * BROWSER_CHAIN_STEP_BUDGET_MS +
    selectorWaitSteps * waitTimeoutMs +
    delayCount * maxDelayMs +
    (options.returnSnapshot ? commandTimeoutMs : 0) +
    (options.returnScreenshot ? commandTimeoutMs : 0);
  return Math.max(
    MIN_BROWSER_CHAIN_TIMEOUT_MS,
    Math.min(MAX_BROWSER_CHAIN_TIMEOUT_MS, requestedBudget),
  );
};

const leaseFingerprint = (leaseId: string): string =>
  createHash("sha256").update(leaseId).digest("hex").slice(0, 12);

const withBackendNavigationTimeout = (
  action: string,
  params: BrowserCommandParams,
  commandTimeoutMs: number,
): BrowserCommandParams =>
  NAVIGATION_ACTIONS.has(action) &&
  params.timeout === undefined &&
  commandTimeoutMs > BROWSER_COMMAND_TIMEOUT_GRACE_MS * 2
    ? Object.freeze({
        ...params,
        timeout: commandTimeoutMs - BROWSER_COMMAND_TIMEOUT_GRACE_MS,
      })
    : params;

const getCommandDeadline = (
  commandTimeoutMs: number,
  params: BrowserCommandParams,
): Readonly<{
  timeoutMs: number;
  source: BrowserCommandTimeoutSource;
}> => {
  const requestedTimeout = params.timeout;
  if (
    typeof requestedTimeout !== "number" ||
    !Number.isSafeInteger(requestedTimeout) ||
    requestedTimeout < 0
  ) {
    return Object.freeze({
      timeoutMs: commandTimeoutMs,
      source: "runtime-default",
    });
  }

  const timeoutMs = Math.max(
    commandTimeoutMs,
    requestedTimeout + BROWSER_COMMAND_TIMEOUT_GRACE_MS,
  );
  return Object.freeze({
    timeoutMs,
    source: timeoutMs > commandTimeoutMs ? "caller" : "runtime-default",
  });
};

export class BrowserSession implements BrowserSessionClient {
  readonly sessionId: string;
  readonly cwd: string;

  private readonly configuredBinaryPath?: string;
  private readonly configuredEnv: NodeJS.ProcessEnv;
  private readonly commandTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly signal?: AbortSignal;
  private readonly runner: BrowserCommandRunner;
  private readonly getBridgeEnv: BrowserBridgeEnvironmentProvider;
  private readonly initializeInAppBrowser: InAppBrowserInitializer;
  private readonly configuredOwnerLeaseId?: string;
  private readonly configuredOwnerLeaseIssuedAt?: number;
  private readonly configuredTurnId?: string;
  private readonly downloadDir?: string;
  private configuredLeaseConsumed = false;
  private activeTurn?: Readonly<{
    turnId: string;
    ownerLeaseId: string;
    ownerLeaseIssuedAt: number;
  }>;
  private executionConfig?: ResolvedExecutionConfig;
  private selectedBackend: BrowserBackend = "in-app";
  private backendChosen = false;
  private readonly activeTurnBackends = new Set<BrowserBackend>();
  private readonly taskTabs?: TaskTabs;
  private readonly restoreChecked = new WeakMap<object, Set<BrowserBackend>>();
  private usedInApp = false;
  private socket?: Socket;
  private connectingSocket?: Socket;
  private readChunks: Buffer[] = [];
  private readBytes = 0;
  private pending?: PendingResponse;
  private fallbackAttempted = false;
  private route: OwnerRouteState = { kind: "unbound" };
  private externalAttachCheckedUntil = 0;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(options: BrowserSessionOptions) {
    if (typeof options !== "object" || options === null) {
      throw new TypeError("BrowserSession options are required.");
    }
    this.sessionId = requireNonEmptyString(options.sessionId, "sessionId");
    this.cwd = requireNonEmptyString(options.cwd, "cwd");
    this.configuredBinaryPath =
      options.binaryPath === undefined
        ? undefined
        : requireNonEmptyString(options.binaryPath, "binaryPath");
    this.configuredEnv = { ...(options.env ?? {}) };
    this.commandTimeoutMs = requirePositiveInteger(
      options.commandTimeoutMs ?? DEFAULT_BROWSER_COMMAND_TIMEOUT_MS,
      "commandTimeoutMs",
    );
    this.maxOutputBytes = requirePositiveInteger(
      options.maxOutputBytes ?? DEFAULT_BROWSER_MAX_OUTPUT_BYTES,
      "maxOutputBytes",
    );
    if (options.signal !== undefined && !isAbortSignal(options.signal)) {
      throw new TypeError("signal must be an AbortSignal.");
    }
    if (options.runner !== undefined && typeof options.runner !== "function") {
      throw new TypeError("runner must be a function.");
    }
    if (
      options.getBridgeEnv !== undefined &&
      typeof options.getBridgeEnv !== "function"
    ) {
      throw new TypeError("getBridgeEnv must be a function.");
    }
    if (
      options.initializeInAppBrowser !== undefined &&
      typeof options.initializeInAppBrowser !== "function"
    ) {
      throw new TypeError("initializeInAppBrowser must be a function.");
    }
    this.signal = options.signal;
    this.taskTabs = options.taskTabs;
    this.runner = options.runner ?? runBrowserCommand;
    this.getBridgeEnv = options.getBridgeEnv ?? getStellaBrowserBridgeEnv;
    this.initializeInAppBrowser =
      options.initializeInAppBrowser ?? initializeStellaInAppBrowser;
    this.configuredOwnerLeaseId =
      options.ownerLeaseId === undefined
        ? randomUUID()
        : requireNonEmptyString(options.ownerLeaseId, "ownerLeaseId");
    this.configuredOwnerLeaseIssuedAt = requirePositiveInteger(
      options.ownerLeaseIssuedAt ??
        Math.max(serverNow(), lastBrowserOwnerLeaseIssuedAt + 1),
      "ownerLeaseIssuedAt",
    );
    lastBrowserOwnerLeaseIssuedAt = Math.max(
      lastBrowserOwnerLeaseIssuedAt,
      this.configuredOwnerLeaseIssuedAt,
    );
    this.configuredTurnId =
      options.turnId === undefined
        ? undefined
        : requireNonEmptyString(options.turnId, "turnId");
    if (options.downloadDir !== undefined) {
      const downloadDir = requireNonEmptyString(
        options.downloadDir,
        "downloadDir",
      );
      if (!path.isAbsolute(downloadDir)) {
        throw new TypeError("downloadDir must be an absolute path.");
      }
      this.downloadDir = downloadDir;
    }
    this.signal?.addEventListener("abort", this.onSessionAbort, { once: true });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  beginTurn(turnId: string): void {
    this.assertOpen();
    const validatedTurnId = requireNonEmptyString(turnId, "turnId");
    if (this.activeTurn?.turnId === validatedTurnId) return;
    if (this.activeTurn) {
      throw new Error(
        `Browser turn ${this.activeTurn.turnId} must end before ${validatedTurnId} begins.`,
      );
    }
    this.activeTurnBackends.clear();
    this.activeTurn = this.createTurnLease(validatedTurnId);
    this.resetOwnerBinding();
  }

  async endTurn(
    turnId: string,
    behavior: BrowserTurnEndBehavior,
  ): Promise<void> {
    const validatedTurnId = requireNonEmptyString(turnId, "turnId");
    const turn = this.activeTurn;
    if (!turn || turn.turnId !== validatedTurnId) return;
    await this.enqueue(async () => {
      try {
        await this.cleanupTurn(turn, false, behavior === "close-tabs");
      } finally {
        if (this.activeTurn === turn) this.activeTurn = undefined;
        this.activeTurnBackends.clear();
        this.resetOwnerBinding();
        if (this.socket) {
          this.invalidateSocket(
            this.socket,
            new BrowserTransportError(
              "connection_closed",
              "Browser turn completed.",
            ),
          );
        }
      }
    });
  }

  async retireTabs(
    backends: readonly BrowserBackend[],
    idleEpoch: number,
  ): Promise<readonly BrowserBackend[]> {
    if (this.disposed) return [];
    return await this.enqueue(async () => {
      // A background sweep never borrows a live turn's lease: a task that started or used its tabs since the sweep
      // picked it keeps them. A finished task's session still holds the turn its last browser call began (nothing
      // ends it when the run ends, and its kernel lives on for hours), so with the task-tabs ledger the ledger
      // alone says whether the task is idle; that leftover turn is then dropped and the task's next browser call
      // begins a fresh one.
      const idle = () =>
        this.taskTabs
          ? this.taskTabs.idleSince(this.sessionId, idleEpoch)
          : !this.activeTurn;
      if (!idle()) return [];
      const targets = [...new Set([...this.activeTurnBackends, ...backends])];
      this.activeTurn = undefined;
      const turn = this.createTurnLease(randomUUID());
      const retired: BrowserBackend[] = [];
      try {
        for (const backend of targets) {
          if (!idle()) break;
          try {
            if (await this.retireTabsOnBackend(turn, backend, idle)) {
              retired.push(backend);
            }
          } catch {}
        }
        const leaseBackend = targets.includes("external")
          ? "external"
          : targets[0];
        if (leaseBackend) {
          await this.cleanupTurnOnBackend(
            turn,
            leaseBackend,
            true,
            false,
            true,
          ).catch(() => undefined);
        }
      } finally {
        if (!this.activeTurn) {
          this.activeTurnBackends.clear();
          this.resetOwnerBinding();
          if (this.socket) {
            this.invalidateSocket(
              this.socket,
              new BrowserTransportError(
                "connection_closed",
                "Browser tabs retired.",
              ),
            );
          }
        }
      }
      return retired;
    });
  }

  private async retireTabsOnBackend(
    turn: Readonly<{
      turnId: string;
      ownerLeaseId: string;
      ownerLeaseIssuedAt: number;
    }>,
    backend: BrowserBackend,
    idle: () => boolean,
  ): Promise<boolean> {
    if (backend === "in-app" && !this.usedInApp) {
      this.taskTabs?.retired(
        this.sessionId,
        backend,
        undefined,
        this.taskTabs.handedOff(this.sessionId, backend),
      );
      return true;
    }
    const deadline = performance.now() + BROWSER_TAB_RETIRE_TIMEOUT_MS;
    const config = await this.ensureInAppBrowserReady(
      this.route.kind === "bound"
        ? this.route.route.config
        : this.resolveExecutionConfig(),
      turn,
      undefined,
      deadline,
    );
    if (
      backend === "external" &&
      (await readStellaBrowserExtensionStatus({
        env: config.env,
        timeoutMs: EXTERNAL_ATTACH_PREFLIGHT_TIMEOUT_MS,
      })) === false
    ) {
      return false;
    }
    const send = async (action: string, extra: Record<string, unknown> = {}) => {
      const response = await this.ownerRoundTrip(
        turn,
        backend,
        action,
        extra,
        undefined,
        deadline,
      );
      if (!response.success) throw new Error(response.error);
      return response;
    };
    const listing = (await send("tab_list")).data as
      | {
          tabs?: Array<{
            tabId?: number;
            url?: string;
            title?: string;
            active?: boolean;
          }>;
          activeTabId?: number | null;
        }
      | undefined;
    const open = (listing?.tabs ?? []).filter(
      (tab): tab is typeof tab & { tabId: number } =>
        typeof tab.tabId === "number",
    );
    const { left, report } = this.taskTabs?.toRetire(this.sessionId, backend) ?? {
      left: [],
    };
    const keep = open
      .filter(
        (tab) =>
          left.includes(tab.tabId) ||
          (report !== undefined && reportMentionsTab(report, tab)),
      )
      .map((tab) => ({ tabId: tab.tabId, status: "handoff" }));
    if (!idle()) return false;
    const finalized = await send("finalize_tabs", {
      keep,
      preserveMarked: true,
    });
    const finalizedData = finalized.data as
      | { closedTabIds?: unknown; releasedTabIds?: unknown }
      | undefined;
    const closedTabIds = new Set(
      (finalizedData?.closedTabIds as number[] | undefined) ?? [],
    );
    const releasedTabIds = Array.isArray(finalizedData?.releasedTabIds)
      ? finalizedData.releasedTabIds.filter((tabId): tabId is number =>
          Number.isInteger(tabId),
        )
      : keep.map((entry) => entry.tabId);
    const closed = open.filter(
      (tab) =>
        closedTabIds.has(tab.tabId) &&
        typeof tab.url === "string" &&
        rememberableTabUrl(tab.url),
    );
    const activeIndex = closed.findIndex((tab) =>
      listing?.activeTabId != null
        ? tab.tabId === listing.activeTabId
        : tab.active === true,
    );
    this.taskTabs?.retired(
      this.sessionId,
      backend,
      closed.length > 0
        ? {
            tabs: closed.map((tab) => ({
              url: tab.url!,
              title: tab.title ?? "",
            })),
            activeIndex: Math.max(0, activeIndex),
            closedAt: Date.now(),
          }
        : undefined,
      releasedTabIds,
    );
    return true;
  }

  private async restoreRememberedTabs(
    turn: Readonly<{
      turnId: string;
      ownerLeaseId: string;
      ownerLeaseIssuedAt: number;
    }>,
    backend: BrowserBackend,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!this.taskTabs) return;
    const checked = this.restoreChecked.get(turn) ?? new Set<BrowserBackend>();
    this.restoreChecked.set(turn, checked);
    if (checked.has(backend)) return;
    checked.add(backend);
    const remembered: RememberedTabs | undefined =
      this.taskTabs.takeRemembered(this.sessionId, backend);
    if (!remembered) return;
    const deadline = performance.now() + BROWSER_TAB_RESTORE_TIMEOUT_MS;
    const send = async (action: string, extra: Record<string, unknown> = {}) => {
      const response = await this.ownerRoundTrip(
        turn,
        backend,
        action,
        extra,
        signal,
        deadline,
      );
      if (!response.success) throw new Error(response.error);
      return response;
    };
    let reopened = 0;
    try {
      const listed = await send("tab_list");
      // Tabs handed to the user can still be listed for this task (Stella's own browser adopts them again); they
      // aren't the task's open work.
      const handedOff = new Set(this.taskTabs.handedOff(this.sessionId, backend));
      const open = (
        (listed.data as { tabs?: Array<{ tabId?: unknown }> } | undefined)?.tabs ?? []
      ).filter((tab) => !(typeof tab.tabId === "number" && handedOff.has(tab.tabId)));
      if (open.length > 0) return;
      const reopenedTabIds: Array<number | undefined> = [];
      for (const tab of remembered.tabs) {
        const created = await send("tab_new", { url: tab.url });
        const tabId = (created.data as { tabId?: unknown } | undefined)?.tabId;
        reopenedTabIds.push(typeof tabId === "number" ? tabId : undefined);
        reopened += 1;
      }
      const activeTabId = reopenedTabIds[remembered.activeIndex];
      await send(
        "tab_switch",
        activeTabId !== undefined
          ? { tabId: activeTabId }
          : { index: handedOff.size + remembered.activeIndex },
      );
    } catch {
      if (reopened === 0) {
        this.taskTabs.putBack(this.sessionId, backend, remembered);
      }
    }
  }

  private async ownerRoundTrip(
    turn: Readonly<{
      turnId: string;
      ownerLeaseId: string;
      ownerLeaseIssuedAt: number;
    }>,
    backend: BrowserBackend,
    action: string,
    extra: Record<string, unknown>,
    signal: AbortSignal | undefined,
    deadline: number,
  ): Promise<BrowserCommandResult> {
    const timeoutMs = Math.max(1, Math.ceil(deadline - performance.now()));
    await this.ensureConnected(signal, deadline, timeoutMs);
    const requestId = randomUUID();
    return await this.roundTrip(
      {
        id: requestId,
        action,
        ...extra,
        ownerId: this.sessionId,
        sessionId: this.sessionId,
        turnId: turn.turnId,
        ownerLeaseId: turn.ownerLeaseId,
        ownerLeaseIssuedAt: turn.ownerLeaseIssuedAt,
        ...(backend === "external" ? { browserBackend: "extension" } : {}),
        ...(backend === "external" && this.downloadDir
          ? { downloadDir: this.downloadDir }
          : {}),
      },
      requestId,
      signal,
      deadline,
      timeoutMs,
    );
  }

  async command<TData = unknown>(
    action: BrowserSessionAction,
    params?: BrowserCommandParams,
    options?: BrowserCommandOptions,
  ): Promise<BrowserCommandReceipt<TData>> {
    const validatedAction = validateAction(action);
    const validatedParams = withBackendNavigationTimeout(
      validatedAction,
      validateParams(params),
      this.commandTimeoutMs,
    );
    const validatedOptions = validateCommandOptions(options);
    this.assertOpen();
    const deadline = getCommandDeadline(this.commandTimeoutMs, validatedParams);
    return await this.enqueue(async () =>
      this.execute<TData>(
        validatedAction,
        validatedParams,
        combineSignals(this.signal, validatedOptions.signal),
        deadline.timeoutMs,
        deadline.source,
      ),
    );
  }

  async chain<TData = unknown>(
    steps: readonly BrowserChainStep[],
    options?: BrowserChainOptions,
  ): Promise<BrowserCommandReceipt<BrowserChainResult<TData>>> {
    const validatedSteps = validateChain(steps);
    const validatedOptions = validateChainOptions(options);
    this.assertOpen();

    const protocolSteps = validatedSteps.map((step) => ({
      action: step.action,
      ...step.params,
    }));
    const delay = validatedOptions.delay
      ? {
          min:
            validatedOptions.delay.minMs ?? DEFAULT_BROWSER_CHAIN_DELAY_MIN_MS,
          max:
            validatedOptions.delay.maxMs ?? DEFAULT_BROWSER_CHAIN_DELAY_MAX_MS,
        }
      : undefined;
    const chainTimeoutMs = getChainTimeoutMs(
      this.commandTimeoutMs,
      validatedSteps,
      validatedOptions,
    );
    const params = validateParams({
      steps: protocolSteps,
      timeout: chainTimeoutMs,
      ...(validatedOptions.abortOnError === undefined
        ? {}
        : { abortOnError: validatedOptions.abortOnError }),
      ...(delay ? { delay } : {}),
      ...(validatedOptions.waitForSelector === undefined
        ? {}
        : { waitForSelector: validatedOptions.waitForSelector }),
      ...(validatedOptions.waitTimeoutMs === undefined
        ? {}
        : { waitTimeout: validatedOptions.waitTimeoutMs }),
      ...(validatedOptions.returnSnapshot === undefined
        ? {}
        : { returnSnapshot: validatedOptions.returnSnapshot }),
      ...(validatedOptions.returnScreenshot === undefined
        ? {}
        : { returnScreenshot: validatedOptions.returnScreenshot }),
      ...(validatedOptions.__stellaBrowserBackend === undefined
        ? {}
        : {
            [WORKER_BOUND_BACKEND_PARAM]:
              validatedOptions.__stellaBrowserBackend,
          }),
    });

    return await this.enqueue(async () =>
      this.execute<BrowserChainResult<TData>>(
        "chain",
        params,
        combineSignals(this.signal, validatedOptions.signal),
        chainTimeoutMs + BROWSER_COMMAND_TIMEOUT_GRACE_MS,
        validatedOptions.timeoutMs === undefined ? "runtime-default" : "caller",
      ),
    );
  }

  async selectBackend(
    backend: BrowserBackend,
  ): Promise<Readonly<{ backend: BrowserBackend }>> {
    if (backend !== "in-app" && backend !== "external") {
      throw new TypeError("browser backend must be 'in-app' or 'external'.");
    }
    this.assertOpen();
    return await this.enqueue(async () => {
      this.assertOpen();
      this.selectedBackend = backend;
      this.backendChosen = true;
      return Object.freeze({ backend });
    });
  }

  async resolveDefaultBackend(): Promise<
    Readonly<{ backend: BrowserBackend }>
  > {
    this.assertOpen();
    if (this.backendChosen) {
      return Object.freeze({ backend: this.selectedBackend });
    }
    const connected = await readStellaBrowserExtensionStatus({
      env: this.resolveExecutionConfig().env,
      ...(this.signal ? { signal: this.signal } : {}),
      timeoutMs: EXTERNAL_ATTACH_PREFLIGHT_TIMEOUT_MS,
    }).catch(() => undefined);
    return await this.enqueue(async () => {
      if (!this.backendChosen) {
        this.selectedBackend = connected === true ? "external" : "in-app";
        this.backendChosen = true;
      }
      return Object.freeze({ backend: this.selectedBackend });
    });
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposed = true;
      this.signal?.removeEventListener("abort", this.onSessionAbort);
      const turn = this.activeTurn;
      const releaseLease = this.enqueue(async () => {
        if (!turn) return;
        try {
          await this.cleanupTurn(turn, true, false);
        } catch {
        } finally {
          if (this.activeTurn === turn) this.activeTurn = undefined;
          this.activeTurnBackends.clear();
        }
      });
      this.disposePromise = releaseLease.finally(() =>
        this.closeClientTransport(),
      );
    }
    return this.disposePromise;
  }

  private readonly onSessionAbort = () => {
    if (this.socket)
      this.invalidateSocket(this.socket, abortReason(this.signal!));
    this.connectingSocket?.destroy(abortReason(this.signal!));
  };

  private assertOpen(): void {
    if (this.disposed) throw new BrowserSessionDisposedError();
  }

  private createTurnLease(turnId: string) {
    if (!this.configuredLeaseConsumed) {
      this.configuredLeaseConsumed = true;
      return Object.freeze({
        turnId,
        ownerLeaseId: this.configuredOwnerLeaseId!,
        ownerLeaseIssuedAt: this.configuredOwnerLeaseIssuedAt!,
      });
    }
    const ownerLeaseIssuedAt = Math.max(
      serverNow(),
      lastBrowserOwnerLeaseIssuedAt + 1,
    );
    lastBrowserOwnerLeaseIssuedAt = ownerLeaseIssuedAt;
    return Object.freeze({
      turnId,
      ownerLeaseId: randomUUID(),
      ownerLeaseIssuedAt,
    });
  }

  private ensureTurn() {
    if (!this.activeTurn) {
      this.beginTurn(this.configuredTurnId ?? randomUUID());
    }
    return this.activeTurn!;
  }

  private async cleanupTurn(
    turn: Readonly<{
      turnId: string;
      ownerLeaseId: string;
      ownerLeaseIssuedAt: number;
    }>,
    allowDisposed: boolean,
    finalizeTabs = true,
  ): Promise<void> {
    const backends = [...this.activeTurnBackends];
    if (!finalizeTabs) {
      const releaseBackend = backends.includes("external")
        ? "external"
        : backends[0];
      if (releaseBackend) {
        await this.cleanupTurnOnBackend(
          turn,
          releaseBackend,
          allowDisposed,
          false,
          true,
        );
      }
      return;
    }
    let firstError: unknown;
    for (const [index, backend] of backends.entries()) {
      try {
        await this.cleanupTurnOnBackend(
          turn,
          backend,
          allowDisposed,
          true,
          index === backends.length - 1,
        );
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async cleanupTurnOnBackend(
    turn: Readonly<{
      turnId: string;
      ownerLeaseId: string;
      ownerLeaseIssuedAt: number;
    }>,
    backend: BrowserBackend,
    allowDisposed: boolean,
    finalizeTabs: boolean,
    releaseLease: boolean,
  ): Promise<void> {
    const timeoutMs = Math.min(
      this.commandTimeoutMs,
      MAX_BROWSER_TURN_CLEANUP_TIMEOUT_MS,
    );
    const deadline = performance.now() + timeoutMs;
    if (
      backend === "external" &&
      (await readStellaBrowserExtensionStatus({
        env: this.resolveExecutionConfig().env,
        timeoutMs: Math.min(EXTERNAL_ATTACH_PREFLIGHT_TIMEOUT_MS, timeoutMs),
      })) === false
    ) {
      return;
    }
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      await this.connectOnce(undefined, deadline, timeoutMs, allowDisposed);
    }
    const send = async (action: "finalize_tabs" | "release_owner_lease") => {
      const requestId = randomUUID();
      return await this.roundTrip(
        {
          id: requestId,
          action,
          ...(action === "finalize_tabs"
            ? { keep: [], preserveMarked: true }
            : {}),
          ownerId: this.sessionId,
          sessionId: this.sessionId,
          turnId: turn.turnId,
          ownerLeaseId: turn.ownerLeaseId,
          ownerLeaseIssuedAt: turn.ownerLeaseIssuedAt,
          ...(backend === "external" ? { browserBackend: "extension" } : {}),
        },
        requestId,
        undefined,
        deadline,
        timeoutMs,
        allowDisposed,
      );
    };
    if (!finalizeTabs) {
      if (releaseLease) await send("release_owner_lease");
      return;
    }
    if (!releaseLease) {
      await send("finalize_tabs");
      return;
    }
    try {
      await send("finalize_tabs");
    } finally {
      await send("release_owner_lease").catch(() => undefined);
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private closeClientTransport(): void {
    const error = new BrowserSessionDisposedError();
    this.connectingSocket?.destroy(error);
    this.connectingSocket = undefined;
    if (this.socket) this.invalidateSocket(this.socket, error);
  }

  private isManagedBridge(config?: ResolvedExecutionConfig): boolean {
    return (
      (config ?? this.executionConfig ?? this.bootstrapExecutionConfig()).env
        .STELLA_BROWSER_MANAGED_BRIDGE === "1"
    );
  }

  private bootstrapExecutionConfig(): ResolvedExecutionConfig {
    this.executionConfig = undefined;
    return this.resolveExecutionConfig();
  }

  private resolveExecutionConfig(): ResolvedExecutionConfig {
    if (this.executionConfig) return this.executionConfig;

    const bridgeEnv = this.getBridgeEnv();
    if (typeof bridgeEnv !== "object" || bridgeEnv === null) {
      throw new TypeError("getBridgeEnv must return an environment object.");
    }
    const bridgeSessionId = requireNonEmptyString(
      bridgeEnv.STELLA_BROWSER_SESSION,
      "bridge environment STELLA_BROWSER_SESSION",
    );
    const binaryPath = this.configuredBinaryPath ?? defaultBinaryPath();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...bridgeEnv,
      ...this.configuredEnv,
      STELLA_BROWSER_SESSION: bridgeSessionId,
      STELLA_BROWSER_OWNER_ID: this.sessionId,
    };
    if (isJavaScriptShim(binaryPath)) env.ELECTRON_RUN_AS_NODE = "1";

    const endpoint =
      process.platform === "win32"
        ? Object.freeze({
            host: "127.0.0.1",
            port: getBrowserDaemonPort(bridgeSessionId),
          })
        : Object.freeze({
            path: path.join(getSocketDir(env), `${bridgeSessionId}.sock`),
          });
    this.executionConfig = Object.freeze({
      binaryPath,
      bridgeSessionId,
      env,
      endpoint,
    });
    return this.executionConfig;
  }

  private bindOwnerRoute(
    capability: InAppBrowserCapability & {
      turnId: string;
      ownerLeaseId: string;
    },
  ): ResolvedExecutionConfig {
    const current = this.resolveExecutionConfig();
    const validatedSessionId = requireNonEmptyString(
      capability.bridgeSessionId,
      "bridgeSessionId",
    );
    const env: NodeJS.ProcessEnv = {
      ...current.env,
      STELLA_BROWSER_SESSION: validatedSessionId,
    };
    const endpoint =
      process.platform === "win32"
        ? Object.freeze({
            host: "127.0.0.1",
            port: getBrowserDaemonPort(validatedSessionId),
          })
        : Object.freeze({
            path: path.join(getSocketDir(env), `${validatedSessionId}.sock`),
          });
    const config = Object.freeze({
      binaryPath: current.binaryPath,
      bridgeSessionId: validatedSessionId,
      env,
      endpoint,
    });
    if (this.socket && current.bridgeSessionId !== validatedSessionId) {
      this.invalidateSocket(
        this.socket,
        new BrowserTransportError(
          "connection_closed",
          "Browser capability switched daemon sessions.",
          { retryable: true },
        ),
        true,
      );
    }
    this.transitionRoute({
      type: "bind",
      route: Object.freeze({
        capability: Object.freeze({ ...capability }),
        config,
      }),
    });
    return config;
  }

  private resetOwnerBinding(): void {
    this.transitionRoute({ type: "reset" });
  }

  private transitionRoute(event: OwnerRouteEvent): void {
    const current = this.route;
    switch (event.type) {
      case "bind":
        this.route = { kind: "bound", route: event.route };
        this.executionConfig = event.route.config;
        return;
      case "reset":
        this.route = { kind: "unbound" };
        this.executionConfig = undefined;
        return;
      case "socket-lost":
        if (current.kind === "bound") {
          this.route = { kind: "detached", route: current.route };
        }
        return;
      case "command-failed":
        this.route = {
          kind: "suspect",
          route:
            current.kind === "bound" || current.kind === "detached"
              ? current.route
              : current.kind === "suspect"
                ? current.route
                : undefined,
        };
        return;
    }
  }

  private async execute<TData>(
    action: string,
    params: BrowserCommandParams,
    signal: AbortSignal | undefined,
    timeoutMs = this.commandTimeoutMs,
    timeoutSource: BrowserCommandTimeoutSource = "runtime-default",
  ): Promise<BrowserCommandReceipt<TData>> {
    this.assertOpen();
    throwIfAborted(signal);
    const turn = this.ensureTurn();
    const requestedBackend = params[WORKER_BOUND_BACKEND_PARAM];
    if (
      requestedBackend !== undefined &&
      requestedBackend !== "in-app" &&
      requestedBackend !== "external"
    ) {
      throw new TypeError(
        `${WORKER_BOUND_BACKEND_PARAM} must be 'in-app' or 'external'.`,
      );
    }
    const backend = (requestedBackend ??
      this.selectedBackend) as BrowserBackend;
    const requestParams =
      requestedBackend === undefined
        ? params
        : Object.fromEntries(
            Object.entries(params).filter(
              ([key]) => key !== WORKER_BOUND_BACKEND_PARAM,
            ),
          );
    let config =
      this.route.kind === "bound"
        ? this.route.route.config
        : this.resolveExecutionConfig();
    const requestId = randomUUID();
    const request = {
      id: requestId,
      action,
      ...requestParams,
      ownerId: this.sessionId,
      sessionId: this.sessionId,
      turnId: turn.turnId,
      ownerLeaseId: turn.ownerLeaseId,
      ownerLeaseIssuedAt: turn.ownerLeaseIssuedAt,
      ...(backend === "external" ? { browserBackend: "extension" } : {}),
      ...(backend === "external" && this.downloadDir
        ? { downloadDir: this.downloadDir }
        : {}),
    };
    const startedAt = performance.now();
    const deadline = startedAt + timeoutMs;
    let response: BrowserCommandResult<TData>;
    let attempts = 0;
    let requestDispatched = false;

    try {
      for (;;) {
        attempts += 1;
        try {
          if (!BROWSER_OWNER_LIFECYCLE_ACTIONS.has(action)) {
            config = await this.ensureInAppBrowserReady(
              config,
              turn,
              signal,
              deadline,
            );
          }
          await this.ensureConnected(signal, deadline, timeoutMs);
          if (
            backend === "external" &&
            !BROWSER_OWNER_LIFECYCLE_ACTIONS.has(action)
          ) {
            await this.assertExternalBrowserAttached(
              config.env,
              signal,
              deadline,
            );
          }
          if (!BROWSER_OWNER_LIFECYCLE_ACTIONS.has(action)) {
            await this.restoreRememberedTabs(turn, backend, signal);
          }
          this.activeTurnBackends.add(backend);
          requestDispatched = true;
          if (!BROWSER_OWNER_LIFECYCLE_ACTIONS.has(action)) {
            if (backend === "in-app") this.usedInApp = true;
            this.taskTabs?.used(this.sessionId, backend);
          }
          response = (await this.roundTrip(
            request,
            requestId,
            signal,
            deadline,
            timeoutMs,
          )) as BrowserCommandResult<TData>;
          if (
            backend === "external" &&
            !response.success &&
            /extension (?:proxy unavailable|delegation expired|delegation .*revoked)/i.test(
              response.error,
            )
          ) {
            throw new BrowserTransportError(
              "connection_closed",
              response.error,
              { retryable: true },
            );
          }
          if (
            !response.success &&
            isAuthorizationHandoffError(response.error)
          ) {
            throw new BrowserTransportError(
              "authorization_handoff",
              response.error,
              { retryable: true },
            );
          }
          break;
        } catch (cause) {
          this.assertOpen();
          throwIfAborted(signal);
          this.markManagedCapabilityForRecovery(cause);
          const managedBridge =
            this.resolveExecutionConfig().env.STELLA_BROWSER_MANAGED_BRIDGE ===
            "1";
          if (
            managedBridge &&
            requestDispatched &&
            cause instanceof BrowserTransportError &&
            cause.code !== "authorization_handoff" &&
            !canReplayAfterManagedReplacement(action, params)
          ) {
            throw new BrowserTransportError(
              cause.code,
              `${cause.message} The '${action}' command may have completed before the managed browser backend disconnected, so Stella will not replay it automatically. Its outcome is unknown; inspect the current page and tab state before deciding whether to retry.`,
              { cause },
            );
          }
          if (
            attempts >= 2 ||
            !(cause instanceof BrowserTransportError) ||
            !cause.retryable ||
            this.remainingTime(deadline) <= 0
          ) {
            throw cause;
          }
          if (this.socket) this.invalidateSocket(this.socket, cause);
        }
      }
    } catch (cause) {
      this.assertOpen();
      const message =
        cause instanceof Error
          ? cause.message
          : `Browser daemon request failed: ${String(cause)}`;
      const abortSource = signal?.aborted
        ? signal.reason instanceof Error
          ? `${signal.reason.name}: ${signal.reason.message}`
          : String(signal.reason ?? "AbortSignal")
        : undefined;
      const provenance = `owner=${this.sessionId} turn=${turn.turnId} lease#=${leaseFingerprint(turn.ownerLeaseId)} request=${requestId} action=${action}`;
      const timedOut =
        (cause instanceof BrowserTransportError && cause.code === "timeout") ||
        /timed out/i.test(message);
      const timeoutProvenance = timedOut
        ? ` [browser deadline: timeoutMs=${timeoutMs} source=${timeoutSource} dispatched=${requestDispatched} outcome=${requestDispatched ? "unknown" : "not-started"}] ${
            requestDispatched
              ? "Next: the page may be loading, frozen or blocked by a dialog. Check it cheaply with await tab.url(); if this tab keeps timing out, close it and continue in a new one from browser.tabs.new(). Confirm a mutating action did not happen before repeating it."
              : `Nothing was sent: the ${backend === "external" ? "user's browser (extension)" : "in-app browser"} did not accept the command in time. Retry once; if it fails again, ${backend === "external" ? 'continue in Stella\'s browser with browser.use("in-app")' : 'try browser.use("external") if the extension is connected'}, or report the exact error.`
          }`
        : "";
      throw new BrowserSessionCommandError(
        "execution_failed",
        `${message}${abortSource ? ` (abort source: ${abortSource})` : ""}${timeoutProvenance} [browser provenance: ${provenance}]`,
        {
          requestId,
          action,
          ...(timedOut
            ? {
                timeoutMs,
                timeoutSource,
                requestDispatched,
                outcomeUnknown: requestDispatched,
              }
            : {}),
          cause,
        },
      );
    }

    const receipt: BrowserCommandAttemptReceipt<TData> = Object.freeze({
      sessionId: this.sessionId,
      bridgeSessionId: config.bridgeSessionId,
      requestId,
      action,
      params,
      result: response,
      attempts,
      durationMs: Math.round(performance.now() - startedAt),
    });
    if (!response.success) {
      const timedOut = /(?:tim(?:ed)?\s*out|timeout|execution budget)/i.test(
        response.error,
      );
      const requestedTimeout = params.timeout;
      const reportedTimeoutMs =
        timedOut &&
        typeof requestedTimeout === "number" &&
        Number.isSafeInteger(requestedTimeout) &&
        requestedTimeout >= 0
          ? requestedTimeout
          : timeoutMs;
      const reportedTimeoutSource: BrowserCommandTimeoutSource =
        timedOut && reportedTimeoutMs === requestedTimeout
          ? "caller"
          : timeoutSource;
      const reportedOutcomeUnknown =
        timedOut && response.outcomeUnknown === true;
      const outcomeUnknownReason =
        reportedOutcomeUnknown &&
        typeof response.outcomeUnknownReason === "string" &&
        response.outcomeUnknownReason.trim()
          ? response.outcomeUnknownReason
          : undefined;
      const message = timedOut
        ? `${response.error} [browser deadline: timeoutMs=${reportedTimeoutMs} source=${reportedTimeoutSource} dispatched=true outcome=${reportedOutcomeUnknown ? "unknown" : "failed"}]${outcomeUnknownReason ? ` ${outcomeUnknownReason}` : ""}`
        : response.error;
      throw new BrowserSessionCommandError("command_failed", message, {
        requestId,
        action,
        receipt,
        ...(timedOut
          ? {
              timeoutMs: reportedTimeoutMs,
              timeoutSource: reportedTimeoutSource,
              requestDispatched: true,
              outcomeUnknown: reportedOutcomeUnknown,
            }
          : {}),
      });
    }
    if (
      action === "mark_tab" &&
      typeof requestParams.tabId === "number" &&
      (requestParams.status === "handoff" ||
        requestParams.status === "deliverable")
    ) {
      this.taskTabs?.leftForUser(this.sessionId, backend, requestParams.tabId);
    }
    return receipt as BrowserCommandReceipt<TData>;
  }

  private async assertExternalBrowserAttached(
    env: NodeJS.ProcessEnv,
    signal: AbortSignal | undefined,
    deadline: number,
  ): Promise<void> {
    if (performance.now() < this.externalAttachCheckedUntil) return;
    const graceUntil =
      performance.now() +
      Math.min(EXTERNAL_ATTACH_GRACE_MS, this.remainingTime(deadline) / 2);
    let connected: boolean | undefined;
    for (;;) {
      const budgetMs = Math.min(
        EXTERNAL_ATTACH_PREFLIGHT_TIMEOUT_MS,
        this.remainingTime(deadline),
      );
      if (budgetMs <= 0) return;
      connected = await readStellaBrowserExtensionStatus({
        env,
        ...(signal ? { signal } : {}),
        timeoutMs: budgetMs,
      });
      throwIfAborted(signal);
      if (connected !== false) break;
      if (performance.now() + EXTERNAL_ATTACH_GRACE_POLL_MS > graceUntil) break;
      await runBrowserUseEffect(
        Effect.scoped(
          Effect.gen(function* () {
            const abortLatch = yield* acquireAbortLatch(signal);
            yield* Effect.raceFirst(
              Effect.sleep(EXTERNAL_ATTACH_GRACE_POLL_MS),
              Deferred.await(abortLatch),
            );
          }),
        ),
      );
      throwIfAborted(signal);
    }
    if (connected === true) {
      this.externalAttachCheckedUntil =
        performance.now() + EXTERNAL_ATTACH_PREFLIGHT_CACHE_MS;
      return;
    }
    if (connected !== false) return;
    throw new Error(
      "Extension not connected: the user's own browser is reachable only " +
        "through the Stella Browser extension, and it is not connected to " +
        "this Stella. Nothing was sent. Continue in Stella's browser " +
        '(browser.use("in-app")), which has only the logins made in it; for ' +
        "a step that needs the user's account there, leave its sign-in page " +
        "open in a Stella browser tab and ask the user to sign in once.",
    );
  }

  private remainingTime(deadline: number): number {
    return Math.max(0, Math.ceil(deadline - performance.now()));
  }

  private async ensureInAppBrowserReady(
    config: ResolvedExecutionConfig,
    turn: Readonly<{
      turnId: string;
      ownerLeaseId: string;
      ownerLeaseIssuedAt: number;
    }>,
    signal: AbortSignal | undefined,
    deadline: number,
  ): Promise<ResolvedExecutionConfig> {
    const bound = this.route.kind === "bound" ? this.route.route : undefined;
    if (
      bound?.capability.turnId === turn.turnId &&
      bound.capability.ownerLeaseId === turn.ownerLeaseId &&
      bound.capability.capabilityExpiresAt > Date.now()
    ) {
      return bound.config;
    }
    const restored = await this.restoreResponsiveOwnerRoute(turn, deadline);
    if (restored) return restored.config;
    const recover = this.route.kind === "suspect";
    const remainingMs = this.remainingTime(deadline);
    if (remainingMs <= 0) {
      throw new Error(
        "Browser command timed out during in-app initialization.",
      );
    }
    const initConfig =
      recover && this.executionConfig
        ? this.executionConfig
        : this.bootstrapExecutionConfig();
    const initialized = await this.initializeInAppBrowser({
      env: initConfig.env,
      signal,
      timeoutMs: remainingMs,
      sessionId: this.sessionId,
      turnId: turn.turnId,
      ownerLeaseId: turn.ownerLeaseId,
      ownerLeaseIssuedAt: turn.ownerLeaseIssuedAt,
      ...(recover ? { recover: true } : {}),
    });
    if (initialized === true) {
      return this.bindOwnerRoute({
        bridgeSessionId: initConfig.bridgeSessionId,
        capabilityExpiresAt: Number.MAX_SAFE_INTEGER,
        turnId: turn.turnId,
        ownerLeaseId: turn.ownerLeaseId,
      });
    }
    if (initialized && typeof initialized === "object") {
      return this.bindOwnerRoute({
        ...initialized,
        turnId: turn.turnId,
        ownerLeaseId: turn.ownerLeaseId,
      });
    }
    if (this.isManagedBridge(initConfig)) {
      throw new BrowserTransportError(
        "connection_failed",
        "Managed browser initialization did not return an authorized successor endpoint.",
        { retryable: true },
      );
    }
    return config;
  }

  private async restoreResponsiveOwnerRoute(
    turn: Readonly<{
      turnId: string;
      ownerLeaseId: string;
      ownerLeaseIssuedAt: number;
    }>,
    deadline: number,
  ): Promise<OwnerRoute | undefined> {
    const state = this.route;
    if (state.kind !== "suspect") return undefined;
    const { route } = state;
    if (
      !route ||
      route.capability.turnId !== turn.turnId ||
      route.capability.ownerLeaseId !== turn.ownerLeaseId ||
      route.capability.capabilityExpiresAt <= Date.now()
    ) {
      return undefined;
    }
    const timeoutMs = Math.min(
      OWNER_DAEMON_PROBE_TIMEOUT_MS,
      this.remainingTime(deadline) / 2,
    );
    if (timeoutMs <= 0) return undefined;
    const responsive = await probeBrowserDaemon({
      endpoint: route.config.endpoint,
      request: {
        id: randomUUID(),
        action: "healthcheck",
        ownerId: this.sessionId,
        sessionId: this.sessionId,
        turnId: turn.turnId,
        ownerLeaseId: turn.ownerLeaseId,
        ownerLeaseIssuedAt: turn.ownerLeaseIssuedAt,
      },
      timeoutMs,
    });
    if (!responsive || this.route !== state) return undefined;
    this.transitionRoute({ type: "bind", route });
    return route;
  }

  private markManagedCapabilityForRecovery(cause: unknown): void {
    if (
      !(cause instanceof BrowserTransportError) ||
      (!cause.retryable && cause.code !== "timeout") ||
      !this.isManagedBridge()
    ) {
      return;
    }
    this.transitionRoute({ type: "command-failed" });
  }

  private async ensureConnected(
    signal: AbortSignal | undefined,
    deadline: number,
    timeoutMs: number,
  ): Promise<void> {
    if (this.socket && !this.socket.destroyed && this.socket.writable) return;
    try {
      await this.connectOnce(signal, deadline, timeoutMs);
      return;
    } catch (initialError) {
      throwIfAborted(signal);
      if (this.isManagedBridge()) {
        throw initialError;
      }
      if (this.fallbackAttempted) throw initialError;
      this.fallbackAttempted = true;

      let fallbackError: unknown;
      try {
        await this.startDaemonFallback(signal, deadline, timeoutMs);
      } catch (cause) {
        fallbackError = cause;
      }
      try {
        await this.connectOnce(signal, deadline, timeoutMs);
      } catch (reconnectError) {
        const details = [
          reconnectError instanceof Error
            ? reconnectError.message
            : String(reconnectError),
          fallbackError instanceof Error
            ? `Startup fallback failed: ${fallbackError.message}`
            : fallbackError
              ? `Startup fallback failed: ${String(fallbackError)}`
              : "",
        ]
          .filter(Boolean)
          .join("\n");
        throw new BrowserTransportError("connection_failed", details, {
          retryable: true,
          cause: reconnectError,
        });
      }
    }
  }

  private async startDaemonFallback(
    signal: AbortSignal | undefined,
    deadline: number,
    commandBudgetMs: number,
  ): Promise<void> {
    const config = this.resolveExecutionConfig();
    const shim = isJavaScriptShim(config.binaryPath);
    const timeoutMs = this.remainingTime(deadline);
    if (timeoutMs <= 0) {
      throw new BrowserTransportError(
        "timeout",
        `Browser command timed out after ${commandBudgetMs}ms.`,
      );
    }
    await this.runner({
      command: shim ? bunExecutable() : config.binaryPath,
      args: [
        ...(shim ? [config.binaryPath] : []),
        "service",
        "ensure",
        "--session",
        config.bridgeSessionId,
        "--json",
      ],
      cwd: this.cwd,
      env: config.env,
      signal,
      timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
    });
  }

  private async connectOnce(
    signal: AbortSignal | undefined,
    deadline: number,
    commandBudgetMs: number,
    allowDisposed = false,
  ): Promise<void> {
    if (!allowDisposed) this.assertOpen();
    throwIfAborted(signal);
    const timeoutMs = this.remainingTime(deadline);
    if (timeoutMs <= 0) {
      throw new BrowserTransportError(
        "timeout",
        `Browser command timed out after ${commandBudgetMs}ms.`,
      );
    }
    const config = this.resolveExecutionConfig();
    const endpoint =
      "path" in config.endpoint
        ? config.endpoint.path
        : `${config.endpoint.host}:${config.endpoint.port}`;
    const session = this;

    await runBrowserUseEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const connected = Deferred.makeUnsafe<void, Error>();
          const onConnect = () => {
            Deferred.doneUnsafe(connected, Effect.void);
          };
          const onError = (cause: Error) => {
            Deferred.doneUnsafe(
              connected,
              Effect.fail(
                new BrowserTransportError(
                  "connection_failed",
                  `Failed to connect to browser daemon at ${endpoint}: ${cause.message}`,
                  { retryable: true, cause },
                ),
              ),
            );
          };
          const socket = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const created =
                "path" in config.endpoint
                  ? createConnection({ path: config.endpoint.path })
                  : createConnection({
                      host: config.endpoint.host,
                      port: config.endpoint.port,
                    });
              session.connectingSocket = created;
              created.once("connect", onConnect);
              created.once("error", onError);
              return created;
            }),
            (created, exit) =>
              Effect.sync(() => {
                created.removeListener("connect", onConnect);
                created.removeListener("error", onError);
                if (session.connectingSocket === created) {
                  session.connectingSocket = undefined;
                }
                if (exit._tag !== "Success") created.destroy();
              }),
          );
          const abortLatch = yield* acquireAbortLatch(signal);
          yield* Effect.raceFirst(
            Deferred.await(connected),
            Effect.raceFirst(
              Effect.sleep(timeoutMs).pipe(
                Effect.flatMap(() =>
                  Effect.fail(
                    new BrowserTransportError(
                      "timeout",
                      `Timed out connecting to browser daemon at ${endpoint}.`,
                    ),
                  ),
                ),
              ),
              Deferred.await(abortLatch).pipe(
                Effect.flatMap(() => Effect.fail(abortReason(signal!))),
              ),
            ),
          );
          if (session.disposed && !allowDisposed) {
            return yield* Effect.fail(new BrowserSessionDisposedError());
          }
          socket.setNoDelay(true);
          socket.unref();
          session.installSocket(socket);
          session.fallbackAttempted = false;
        }),
      ),
    );
  }

  private installSocket(socket: Socket): void {
    if (this.socket && this.socket !== socket) {
      this.invalidateSocket(
        this.socket,
        new BrowserTransportError(
          "connection_closed",
          "Browser daemon connection was replaced.",
          { retryable: true },
        ),
      );
    }
    this.socket = socket;
    this.resetReadBuffer();
    socket.on("data", (chunk: Buffer) => this.onSocketData(socket, chunk));
    socket.on("error", (cause) =>
      this.invalidateSocket(
        socket,
        new BrowserTransportError(
          "connection_closed",
          `Browser daemon connection failed: ${cause.message}`,
          { retryable: true, cause },
        ),
      ),
    );
    socket.on("close", () =>
      this.invalidateSocket(
        socket,
        new BrowserTransportError(
          "connection_closed",
          "Browser daemon closed the connection before responding.",
          { retryable: true },
        ),
      ),
    );
  }

  private roundTrip(
    request: Readonly<Record<string, unknown>>,
    requestId: string,
    signal: AbortSignal | undefined,
    deadline: number,
    commandBudgetMs: number,
    allowDisposed = false,
  ): Promise<BrowserCommandResult> {
    if (!allowDisposed) this.assertOpen();
    throwIfAborted(signal);
    const socket = this.socket;
    if (!socket || socket.destroyed || !socket.writable) {
      throw new BrowserTransportError(
        "connection_closed",
        "Browser daemon connection is not writable.",
        { retryable: true },
      );
    }
    if (this.pending) {
      throw new BrowserTransportError(
        "write_failed",
        "BrowserSession attempted to overlap daemon requests.",
      );
    }
    const frame = Buffer.from(`${JSON.stringify(request)}\n`, "utf8");
    if (frame.byteLength > this.maxOutputBytes) {
      throw new BrowserTransportError(
        "request_limit",
        `Browser daemon request exceeded the ${this.maxOutputBytes}-byte limit.`,
      );
    }
    const timeoutMs = this.remainingTime(deadline);
    if (timeoutMs <= 0) {
      throw new BrowserTransportError(
        "timeout",
        `Browser command timed out after ${commandBudgetMs}ms.`,
      );
    }

    return new Promise<BrowserCommandResult>((resolve, reject) => {
      const cancelTimeout = forkCancelableTimeout(timeoutMs, () => {
        this.invalidateSocket(
          socket,
          new BrowserTransportError(
            "timeout",
            `Browser command timed out after ${commandBudgetMs}ms.`,
          ),
        );
      });
      const onAbort = () => this.invalidateSocket(socket, abortReason(signal!));
      this.pending = {
        socket,
        requestId,
        maxResponseBytes: IMAGE_RESPONSE_ACTIONS.has(String(request.action))
          ? Math.max(this.maxOutputBytes, IMAGE_RESPONSE_MAX_BYTES)
          : this.maxOutputBytes,
        resolve,
        reject,
        cancelTimeout,
        signal,
        onAbort,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.write(frame, (cause) => {
        if (!cause) return;
        this.invalidateSocket(
          socket,
          new BrowserTransportError(
            "write_failed",
            `Failed to write browser daemon request: ${cause.message}`,
            { retryable: true, cause },
          ),
        );
      });
    });
  }

  private onSocketData(socket: Socket, chunk: Buffer): void {
    if (socket !== this.socket) return;
    if (!this.pending) {
      this.invalidateSocket(
        socket,
        new BrowserTransportError(
          "invalid_response",
          "Browser daemon sent an unsolicited response.",
          { retryable: true },
        ),
      );
      return;
    }
    const limit = this.pending.maxResponseBytes;
    const chunkNewline = chunk.indexOf(0x0a);
    if (chunkNewline < 0) {
      this.readChunks.push(chunk);
      this.readBytes += chunk.byteLength;
      if (this.readBytes > limit) {
        this.invalidateSocket(
          socket,
          new BrowserTransportError(
            "output_limit",
            `Browser daemon response exceeded the ${limit}-byte limit.`,
          ),
        );
      }
      return;
    }
    if (this.readBytes + chunkNewline > limit) {
      this.invalidateSocket(
        socket,
        new BrowserTransportError(
          "output_limit",
          `Browser daemon response exceeded the ${limit}-byte limit.`,
        ),
      );
      return;
    }

    this.readChunks.push(chunk.subarray(0, chunkNewline));
    const responseFrame = Buffer.concat(this.readChunks).toString("utf8").trim();
    const remainder = chunk
      .subarray(chunkNewline + 1)
      .toString("utf8")
      .trim();
    this.resetReadBuffer();
    if (remainder) {
      this.invalidateSocket(
        socket,
        new BrowserTransportError(
          "invalid_response",
          "Browser daemon sent multiple responses for one serialized request.",
          { retryable: true },
        ),
      );
      return;
    }

    try {
      const parsed: unknown = JSON.parse(responseFrame);
      const response = normalizeResponse(parsed, this.pending.requestId);
      const pending = this.takePending();
      pending?.resolve(response);
    } catch (cause) {
      this.invalidateSocket(
        socket,
        cause instanceof BrowserTransportError
          ? cause
          : new BrowserTransportError(
              "invalid_response",
              `Browser daemon returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
              { retryable: true, cause },
            ),
      );
    }
  }

  private resetReadBuffer(): void {
    this.readChunks = [];
    this.readBytes = 0;
  }

  private takePending(): PendingResponse | undefined {
    const pending = this.pending;
    if (!pending) return undefined;
    this.pending = undefined;
    pending.cancelTimeout();
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    return pending;
  }

  private invalidateSocket(
    socket: Socket,
    error: Error,
    preserveCapability = false,
  ): void {
    if (socket !== this.socket) return;
    this.socket = undefined;
    if (!preserveCapability) this.transitionRoute({ type: "socket-lost" });
    this.resetReadBuffer();
    const pending = this.takePending();
    socket.removeAllListeners();
    if (!socket.destroyed) socket.destroy();
    pending?.reject(error);
  }
}

export const createBrowserSession = (
  options: BrowserSessionOptions,
): BrowserSessionClient => new BrowserSession(options);
