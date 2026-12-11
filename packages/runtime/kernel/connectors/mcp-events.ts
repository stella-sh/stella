import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

import type { McpEventSource, WatchEvent } from "@stella/contracts/schedule-triggers";

import {
  createBackoff,
  createLineSplitter,
  createSlowBackoff,
  createSourceHealth,
  abortScope,
  createSseParser,
  errorMessage,
  every,
  holdOpen,
  makeWatchEvent,
  sleep,
  type EventSourceHandlers,
  type EventSourceOptions,
  type RunningEventSource,
  type SourceHealth,
} from "../event-sources.js";
import { resolveSecretPlaceholders } from "./connector-bridge.js";
import { ConnectorAuthError, mcpCredentialHeader } from "./mcp-http-session.js";
import { ConnectorRefreshRejectedError, loadConnectorAccessToken } from "./oauth.js";
import {
  removeConnectorBridgeProcessRecord,
  stopConnectorBridgeProcess,
  writeConnectorBridgeProcessRecord,
} from "./process-registry.js";
import { mergeChildEnv, resolveStdioLaunch } from "./stdio-launch.js";
import { forkTimeoutFiber } from "./timers.js";
import type { ConnectorCommandConfig } from "./types.js";

const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-06-18";
const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
const CLIENT_INFO = { name: "stella", version: "0" };
const CLIENT_CAPABILITIES = { extensions: { [EVENTS_EXTENSION]: {} } };
/** Pre-final servers (the ChatGPT dialect) read a top-level `events` capability. */
const LEGACY_CLIENT_CAPABILITIES = { ...CLIENT_CAPABILITIES, events: {} };

const REQUEST_TIMEOUT_MS = 60_000;
const STDIO_DISCOVER_TIMEOUT_MS = 10_000;
const STDIO_EXIT_GRACE_MS = 1_000;
const HEARTBEAT_ASK_MS = 30_000;
const MISSED_HEARTBEATS = 3;
const REPLAY_MAX_AGE_MS = 24 * 60 * 60_000;
const POLL_MIN_MS = 5_000;
const POLL_MAX_MS = 60 * 60_000;
const POLL_DEFAULT_MS = 30_000;
const POLL_MAX_EVENTS = 100;
const POLL_MAX_DRAIN = 20;
const MESSAGE_MAX_CHARS = 4 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2_000;
const AUTH_STATUSES = new Set([401, 403, 407]);

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const UNSUPPORTED = -32026;
/** Errors only a 2026-07-28-era server sends: they identify a modern server, so no `initialize` fallback. */
const MODERN_ERROR_CODES = new Set([-32020, -32021, -32022, -32023, -32024, -32025, -32026, -32027]);

/** Notifications that carry nothing a watch acts on. */
const NOISE = new Set([
  "notifications/progress",
  "notifications/cancelled",
  "notifications/message",
  "notifications/events/heartbeat",
  "notifications/subscriptions/acknowledged",
]);

type Json = Record<string, unknown>;
type RpcMessage = {
  jsonrpc?: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Json;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};
type Notification = { method: string; params: Json };
type NotificationHandler = (notification: Notification) => void;

class McpRpcError extends Error {
  constructor(
    readonly code: number | undefined,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpRpcError";
  }
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpStatusError";
  }
}

/** A failure a quick retry won't fix (a missing extension, an unknown event, a setup problem). */
class SlowRetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlowRetryError";
  }
}

const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const rpcErrorFrom = (error: unknown, fallback: string): McpRpcError => {
  const shape = isJson(error) ? error : {};
  const reason = isJson(shape.data) && typeof shape.data.reason === "string" ? `: ${shape.data.reason}` : "";
  return new McpRpcError(
    typeof shape.code === "number" ? shape.code : undefined,
    `${typeof shape.message === "string" && shape.message ? shape.message : fallback}${reason}`,
    shape.data,
  );
};

const parseMessages = (text: string): RpcMessage[] => {
  const parsed = JSON.parse(text) as unknown;
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(isJson) as RpcMessage[];
};

const isResponseTo = (message: RpcMessage, id: string) =>
  message.id !== undefined && message.id !== null && String(message.id) === id && !message.method;

const encodeHeaderValue = (value: string): string =>
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/u.test(value) && !(value.startsWith("=?base64?") && value.endsWith("?="))
    ? value
    : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;

const offersEvents = (capabilities: unknown): boolean =>
  isJson(capabilities) &&
  ((isJson(capabilities.extensions) && EVENTS_EXTENSION in capabilities.extensions) ||
    isJson(capabilities.events) ||
    (isJson(capabilities.experimental) && EVENTS_EXTENSION in capabilities.experimental));

const withModernMeta = (params: Json | undefined): Json => ({
  ...(params ?? {}),
  _meta: {
    ...(isJson(params?._meta) ? params._meta : {}),
    "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
    "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
    "io.modelcontextprotocol/clientCapabilities": CLIENT_CAPABILITIES,
  },
});

const supportsModern = (error: McpRpcError) =>
  isJson(error.data) && Array.isArray(error.data.supported) && error.data.supported.includes(MODERN_VERSION);

abstract class McpEventConnection {
  era: "modern" | "legacy" = "modern";
  capabilities: unknown;
  abstract readonly transport: "http" | "stdio";

  constructor(
    protected readonly server: ConnectorCommandConfig,
    protected readonly stellaAppDir: string,
  ) {}

  protected params(params: Json | undefined): Json | undefined {
    return this.era === "modern" ? withModernMeta(params) : params;
  }

  /** Whether a failed modern probe means the server only speaks the `initialize` era. */
  protected isLegacyAnswer(error: unknown): boolean {
    if (error instanceof McpRpcError) {
      return !MODERN_ERROR_CODES.has(error.code ?? 0) || (error.code === UNSUPPORTED_PROTOCOL_VERSION && !supportsModern(error));
    }
    return (error instanceof HttpStatusError && error.status >= 400 && error.status < 500) || error instanceof SyntaxError;
  }

  protected async initializeLegacy(signal: AbortSignal) {
    this.era = "legacy";
    const result = await this.request(
      "initialize",
      { protocolVersion: LEGACY_VERSION, capabilities: LEGACY_CLIENT_CAPABILITIES, clientInfo: CLIENT_INFO },
      signal,
    );
    this.capabilities = isJson(result) ? result.capabilities : undefined;
    this.negotiated(isJson(result) && typeof result.protocolVersion === "string" ? result.protocolVersion : LEGACY_VERSION);
    await this.notify("notifications/initialized", signal);
  }

  protected negotiated(_version: string) {}

  abstract connect(signal: AbortSignal): Promise<void>;
  abstract request(method: string, params: Json | undefined, signal: AbortSignal, headers?: Record<string, string>): Promise<unknown>;
  abstract notify(method: string, signal: AbortSignal, params?: Json): Promise<void>;
  /** A long-lived request: its notifications go to `onNotification`; resolves when the server ends it. */
  abstract stream(
    method: string,
    params: Json,
    onNotification: NotificationHandler,
    signal: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<void>;
  /** 2025-06-18: the server's own notification channel (the standalone GET stream, or stdout). */
  abstract listenLegacy(onNotification: NotificationHandler, onOpen: () => Promise<void>, signal: AbortSignal): Promise<void>;
  abstract close(): Promise<void>;
}

class HttpEventConnection extends McpEventConnection {
  readonly transport = "http" as const;
  private sessionId: string | null = null;
  private protocolVersion = MODERN_VERSION;

  private get url(): string {
    if (!this.server.url) throw new SlowRetryError(`${this.server.displayName} has no URL.`);
    return this.server.url;
  }

  protected override negotiated(version: string) {
    this.protocolVersion = version;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const { server } = this;
    let token: string | null;
    try {
      token = await loadConnectorAccessToken(this.stellaAppDir, server.auth?.tokenKey, server);
    } catch (error) {
      if (!(error instanceof ConnectorRefreshRejectedError)) throw error;
      token = null;
    }
    if (token) return mcpCredentialHeader(token, server.auth);
    if (server.auth?.type && server.auth.type !== "none") {
      throw new ConnectorAuthError(0, server.displayName, server.auth.tokenKey, "No stored credential.");
    }
    return {};
  }

  private async baseHeaders(): Promise<Record<string, string>> {
    return {
      ...(this.server.headers ?? {}),
      ...(await this.authHeaders()),
      "mcp-protocol-version": this.protocolVersion,
      ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
    };
  }

  private async check(response: Response, label: string): Promise<Response> {
    if (AUTH_STATUSES.has(response.status)) {
      const text = await response.text().catch(() => "");
      throw new ConnectorAuthError(response.status, this.server.displayName, this.server.auth?.tokenKey, text);
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    let message: RpcMessage | undefined;
    try {
      message = parseMessages(text).find((entry) => entry.error);
    } catch {
    }
    if (message?.error) throw rpcErrorFrom(message.error, `${label} failed.`);
    throw new HttpStatusError(
      response.status,
      `${this.server.displayName} answered ${response.status} to ${label}${text.trim() ? `: ${text.trim().slice(0, 200)}` : "."}`,
    );
  }

  private async post(message: RpcMessage, signal: AbortSignal, extra?: Record<string, string>): Promise<Response> {
    const params = message.params ?? {};
    const name = typeof params.name === "string" ? params.name : typeof params.uri === "string" ? params.uri : undefined;
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(await this.baseHeaders()),
        ...(message.method ? { "mcp-method": message.method } : {}),
        ...(name !== undefined ? { "mcp-name": encodeHeaderValue(name) } : {}),
        ...(extra ?? {}),
      },
      body: JSON.stringify(message),
      signal,
    });
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId && this.era === "legacy") this.sessionId = sessionId;
    return await this.check(response, message.method ?? "a request");
  }

  /** Reads a JSON or SSE response, routing notifications, until the answer to `id` (or the end of the stream). */
  private async consume(
    response: Response,
    id: string | null,
    onNotification: NotificationHandler | undefined,
  ): Promise<{ answered: boolean; result?: unknown }> {
    const route = (message: RpcMessage): { answered: boolean; result?: unknown } | null => {
      if (id !== null && isResponseTo(message, id)) {
        if (message.error) throw rpcErrorFrom(message.error, "The request failed.");
        return { answered: true, result: message.result };
      }
      if (message.method && (message.id === undefined || message.id === null)) {
        onNotification?.({ method: message.method, params: isJson(message.params) ? message.params : {} });
      }
      return null;
    };
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      const text = await response.text();
      if (!text.trim()) return { answered: false };
      for (const message of parseMessages(text)) {
        const outcome = route(message);
        if (outcome) return outcome;
      }
      return { answered: false };
    }
    if (!response.body) return { answered: false };
    let outcome: { answered: boolean; result?: unknown } | null = null;
    let failure: unknown;
    const onLine = createSseParser({
      onMessage: ({ data }) => {
        if (outcome || failure) return;
        let message: RpcMessage;
        try {
          message = JSON.parse(data) as RpcMessage;
        } catch {
          return;
        }
        try {
          outcome = isJson(message) ? route(message) : null;
        } catch (error) {
          failure = error;
        }
      },
    });
    const lines = createLineSplitter(onLine, MESSAGE_MAX_CHARS);
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    try {
      while (!outcome && !failure) {
        const { done, value } = await reader.read();
        if (done) break;
        lines.write(decoder.decode(value, { stream: true }));
      }
    } finally {
      if (outcome || failure) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    if (failure) throw failure;
    return outcome ?? { answered: false };
  }

  async connect(signal: AbortSignal) {
    try {
      const result = await this.request("server/discover", {}, signal);
      this.capabilities = isJson(result) ? result.capabilities : undefined;
      return;
    } catch (error) {
      if (signal.aborted || !this.isLegacyAnswer(error)) throw error;
    }
    this.protocolVersion = LEGACY_VERSION;
    this.sessionId = null;
    await this.initializeLegacy(signal);
  }

  async request(method: string, params: Json | undefined, signal: AbortSignal, headers?: Record<string, string>) {
    const id = randomUUID();
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const body = this.params(params);
    const response = await this.post({ jsonrpc: "2.0", id, method, ...(body ? { params: body } : {}) }, bounded, headers);
    const outcome = await this.consume(response, id, undefined);
    if (!outcome.answered) throw new Error(`${this.server.displayName} did not answer ${method}.`);
    return outcome.result;
  }

  async notify(method: string, signal: AbortSignal, params?: Json) {
    const response = await this.post(
      { jsonrpc: "2.0", method, ...(params ? { params } : {}) },
      AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    );
    await response.body?.cancel().catch(() => undefined);
  }

  async stream(
    method: string,
    params: Json,
    onNotification: NotificationHandler,
    signal: AbortSignal,
    headers?: Record<string, string>,
  ) {
    const id = randomUUID();
    const response = await this.post({ jsonrpc: "2.0", id, method, params: this.params(params) }, signal, headers);
    await this.consume(response, id, onNotification);
  }

  async listenLegacy(onNotification: NotificationHandler, onOpen: () => Promise<void>, signal: AbortSignal) {
    const response = await fetch(this.url, {
      method: "GET",
      headers: { accept: "text/event-stream", ...(await this.baseHeaders()) },
      signal,
    });
    if (response.status === 405) {
      await response.body?.cancel().catch(() => undefined);
      throw new SlowRetryError(`${this.server.displayName} doesn't send notifications (it has no notification stream).`);
    }
    await this.check(response, "the notification stream");
    try {
      await onOpen();
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
    await this.consume(response, null, onNotification);
  }

  async close() {
    if (this.era !== "legacy" || !this.sessionId || !this.server.url) return;
    const headers = await this.baseHeaders().catch(() => ({}));
    await fetch(this.server.url, { method: "DELETE", headers, signal: AbortSignal.timeout(3_000) })
      .then((response) => response.body?.cancel())
      .catch(() => undefined);
    this.sessionId = null;
  }
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onNotification?: NotificationHandler;
};

class StdioEventConnection extends McpEventConnection {
  readonly transport = "stdio" as const;
  private child: ChildProcessWithoutNullStreams | null = null;
  private recordPath: Promise<string | null> = Promise.resolve(null);
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private listener: NotificationHandler | null = null;
  private exitError: Error | null = null;
  private exitWaiters = new Set<(error: Error) => void>();
  private stderr = "";

  private async start() {
    const { server } = this;
    if (!server.command) throw new SlowRetryError(`${server.displayName} has no command.`);
    const sessionId = randomUUID();
    const workerPid = Number.parseInt(process.env.STELLA_RUNTIME_WORKER_PID ?? "", 10);
    const env = mergeChildEnv(process.env, {
      ...(await resolveSecretPlaceholders(this.stellaAppDir, server)),
      STELLA_CONNECTOR_BRIDGE: "1",
      STELLA_CONNECTOR_ID: server.id,
      STELLA_CONNECTOR_SESSION: sessionId,
    });
    const launch = resolveStdioLaunch(server.command, server.args ?? [], { env, ...(server.cwd ? { cwd: server.cwd } : {}) });
    const child = spawn(launch.command, launch.args, {
      cwd: server.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.child = child;
    if (child.pid) {
      this.recordPath = writeConnectorBridgeProcessRecord(this.stellaAppDir, {
        sessionId,
        pid: child.pid,
        ownerPid: process.pid,
        ...(Number.isInteger(workerPid) && workerPid > 0 ? { workerPid } : {}),
        connectorId: server.id,
        displayName: server.displayName,
        command: server.command,
        args: server.args ?? [],
        ...(server.cwd ? { cwd: server.cwd } : {}),
        startedAt: Date.now(),
        processGroup: process.platform !== "win32",
      });
    }
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
    });
    const decoder = new StringDecoder("utf8");
    const lines = createLineSplitter((line) => this.receive(line), MESSAGE_MAX_CHARS);
    child.stdout.on("data", (chunk: Buffer) => lines.write(decoder.write(chunk)));
    child.stdin.on("error", (error) => this.fail(error));
    child.on("error", (error) => this.fail(error));
    child.on("exit", (code, exitSignal) => {
      const tail = this.stderr.trim().split(/\r?\n/u).slice(-3).join(" ").slice(-300);
      const how = code !== null ? `status ${code}` : `signal ${exitSignal ?? "unknown"}`;
      this.fail(new Error(`${server.displayName} exited (${how})${tail ? `: ${tail}` : "."}`));
    });
  }

  private fail(error: Error) {
    if (this.exitError) return;
    this.exitError = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const waiter of this.exitWaiters) waiter(error);
    this.exitWaiters.clear();
  }

  private write(message: RpcMessage) {
    const child = this.child;
    if (!child || this.exitError) throw this.exitError ?? new Error(`${this.server.displayName} is not running.`);
    child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
      if (error) this.fail(error);
    });
  }

  private receive(line: string) {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (!isJson(message)) return;
    const hasId = message.id !== undefined && message.id !== null;
    if (message.method && hasId) {
      try {
        this.write(
          message.method === "ping"
            ? { jsonrpc: "2.0", id: message.id, result: {} }
            : { jsonrpc: "2.0", id: message.id, error: { code: METHOD_NOT_FOUND, message: "Method not found" } },
        );
      } catch {
      }
      return;
    }
    if (message.method) {
      const notification = { method: message.method, params: isJson(message.params) ? message.params : {} };
      const meta = isJson(notification.params._meta) ? notification.params._meta : {};
      const subscription = meta[SUBSCRIPTION_ID];
      if (subscription !== undefined && subscription !== null) {
        this.pending.get(String(subscription))?.onNotification?.(notification);
        return;
      }
      const open = [...this.pending.values()].find((entry) => entry.onNotification);
      (open?.onNotification ?? this.listener)?.(notification);
      return;
    }
    if (!hasId) return;
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    this.pending.delete(String(message.id));
    if (message.error) pending.reject(rpcErrorFrom(message.error, "The request failed."));
    else pending.resolve(message.result);
  }

  private call(
    method: string,
    params: Json | undefined,
    signal: AbortSignal,
    onNotification?: NotificationHandler,
  ): Promise<unknown> {
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("Stopped."));
        return;
      }
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        if (onNotification) {
          try {
            this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "Stopped by the client." } });
          } catch {
          }
        }
        reject(signal.reason instanceof Error ? signal.reason : new Error("Stopped."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const settle = <T>(done: (value: T) => void) => (value: T) => {
        signal.removeEventListener("abort", onAbort);
        done(value);
      };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject), ...(onNotification ? { onNotification } : {}) });
      const body = this.params(params);
      try {
        this.write({ jsonrpc: "2.0", id, method, ...(body ? { params: body } : {}) });
      } catch (error) {
        this.pending.delete(id);
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async connect(signal: AbortSignal) {
    await this.start();
    try {
      const result = await this.call(
        "server/discover",
        {},
        AbortSignal.any([signal, AbortSignal.timeout(STDIO_DISCOVER_TIMEOUT_MS)]),
      );
      this.capabilities = isJson(result) ? result.capabilities : undefined;
      return;
    } catch (error) {
      if (signal.aborted || this.exitError) throw this.exitError ?? error;
      if (error instanceof McpRpcError && !this.isLegacyAnswer(error)) throw error;
    }
    await this.initializeLegacy(signal);
  }

  async request(method: string, params: Json | undefined, signal: AbortSignal) {
    return await this.call(method, params, AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
  }

  async notify(method: string, _signal: AbortSignal, params?: Json) {
    this.write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  async stream(method: string, params: Json, onNotification: NotificationHandler, signal: AbortSignal) {
    await this.call(method, params, signal, onNotification);
  }

  async listenLegacy(onNotification: NotificationHandler, onOpen: () => Promise<void>, signal: AbortSignal) {
    this.listener = onNotification;
    try {
      await onOpen();
      await new Promise<void>((resolve, reject) => {
        if (this.exitError) {
          reject(this.exitError);
          return;
        }
        const onExit = (error: Error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        };
        const onAbort = () => {
          this.exitWaiters.delete(onExit);
          resolve();
        };
        this.exitWaiters.add(onExit);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      this.listener = null;
    }
  }

  async close() {
    const child = this.child;
    this.child = null;
    this.fail(new Error(`${this.server.displayName} was disconnected.`));
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<boolean>((resolve) => {
        const cancel = forkTimeoutFiber(STDIO_EXIT_GRACE_MS, () => resolve(false));
        child.once("exit", () => {
          cancel();
          resolve(true);
        });
      });
      child.stdin.end();
      if (!(await exited)) {
        await stopConnectorBridgeProcess(
          { pid: child.pid, ownChild: true },
          { processGroup: process.platform !== "win32", reason: `stopping MCP events from ${this.server.displayName}` },
        );
      }
    }
    if (child?.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
      }
    }
    await this.recordPath.then(removeConnectorBridgeProcessRecord);
  }
}

type RunContext = {
  connection: McpEventConnection;
  server: ConnectorCommandConfig;
  source: McpEventSource;
  signal: AbortSignal;
  health: SourceHealth;
  ready: () => void;
  getCursor: () => string | null;
  setCursor: (value: unknown) => void;
};

const noEventsMessage = (server: ConnectorCommandConfig) =>
  `${server.displayName} doesn't offer MCP events (${EVENTS_EXTENSION}).`;

const occurrenceEvent = (occurrence: unknown, fallbackName: string | undefined): WatchEvent => {
  const entry = isJson(occurrence) ? occurrence : {};
  return makeWatchEvent("mcp", entry.data, {
    ...(typeof entry.eventId === "string" && entry.eventId ? { id: entry.eventId } : {}),
    ...(typeof entry.name === "string" ? { name: entry.name } : fallbackName ? { name: fallbackName } : {}),
  });
};

const paramHeaders = (inputSchema: unknown, args: Json | undefined): Record<string, string> => {
  const properties = isJson(inputSchema) && isJson(inputSchema.properties) ? inputSchema.properties : {};
  const headers: Record<string, string> = {};
  for (const [key, property] of Object.entries(properties)) {
    const header = isJson(property) ? property["x-mcp-header"] : undefined;
    const value = args?.[key];
    if (typeof header !== "string" || !header) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      headers[`mcp-param-${header.toLowerCase()}`] = encodeHeaderValue(String(value));
    }
  }
  return headers;
};

const missingMethod = (error: unknown) => error instanceof McpRpcError && error.code === METHOD_NOT_FOUND;

const findEvent = async (context: RunContext, name: string): Promise<Json | null> => {
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    let result: unknown;
    try {
      result = await context.connection.request("events/list", cursor ? { cursor } : {}, context.signal);
    } catch (error) {
      if (missingMethod(error)) throw new SlowRetryError(noEventsMessage(context.server));
      throw error;
    }
    const events = isJson(result) && Array.isArray(result.events) ? result.events : [];
    const match = events.find((entry): entry is Json => isJson(entry) && entry.name === name);
    if (match) return match;
    cursor = isJson(result) && typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    if (!cursor) return null;
  }
  return null;
};

const replayBound = (cursor: string | null) => (cursor ? { maxAgeMs: REPLAY_MAX_AGE_MS } : {});

const runPush = async (context: RunContext, event: string, headers: Record<string, string>) => {
  const { connection, server, source, signal } = context;
  let heartbeatMs = HEARTBEAT_ASK_MS;
  let lastMessageAt = Date.now();
  let terminated: McpRpcError | null = null;
  let silent = false;
  await abortScope(signal, async (streamSignal, endStream) => {
    const stopWatchdog =
      connection.transport === "http"
        ? every(1_000, () => {
            if (Date.now() - lastMessageAt <= MISSED_HEARTBEATS * heartbeatMs) return;
            silent = true;
            endStream();
          })
        : undefined;
    try {
      const cursor = context.getCursor();
      await connection.stream(
        "events/stream",
        { name: event, arguments: source.arguments ?? {}, cursor, ...replayBound(cursor), heartbeatMs: HEARTBEAT_ASK_MS },
        ({ method, params }) => {
          lastMessageAt = Date.now();
          switch (method) {
            case "notifications/events/active":
              if (typeof params.heartbeatMs === "number" && params.heartbeatMs > 0) heartbeatMs = params.heartbeatMs;
              context.setCursor(params.cursor);
              context.ready();
              break;
            case "notifications/events/event":
              context.ready();
              context.health.event(occurrenceEvent(params, event));
              context.setCursor(params.cursor);
              break;
            case "notifications/events/heartbeat":
              context.setCursor(params.cursor);
              break;
            case "notifications/events/error":
              context.health.fail(
                `${server.displayName} reported a problem with "${event}": ${rpcErrorFrom(params.error, "unknown error").message}`,
              );
              break;
            case "notifications/events/terminated":
              terminated = rpcErrorFrom(params.error, "The subscription ended.");
              endStream();
              break;
          }
        },
        streamSignal,
        headers,
      );
    } catch (error) {
      if (!terminated && !silent) throw error;
    } finally {
      stopWatchdog?.();
    }
  });
  if (terminated) throw terminated;
  if (silent && !signal.aborted) throw new Error(`${server.displayName} stopped sending heartbeats for "${event}".`);
};

const runPoll = async (context: RunContext, event: string, headers: Record<string, string>) => {
  const { connection, source, signal } = context;
  let drained = 0;
  while (!signal.aborted) {
    const cursor = context.getCursor();
    const result = await connection.request(
      "events/poll",
      { name: event, arguments: source.arguments ?? {}, cursor, ...replayBound(cursor), maxEvents: POLL_MAX_EVENTS },
      signal,
      headers,
    );
    const body = isJson(result) ? result : {};
    context.ready();
    for (const occurrence of Array.isArray(body.events) ? body.events : []) {
      context.health.event(occurrenceEvent(occurrence, event));
    }
    context.setCursor(body.cursor);
    if (body.hasMore === true && drained < POLL_MAX_DRAIN) {
      drained += 1;
      continue;
    }
    drained = 0;
    const next = typeof body.nextPollMs === "number" && Number.isFinite(body.nextPollMs) ? body.nextPollMs : POLL_DEFAULT_MS;
    await sleep(Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, next)), signal);
  }
};

const runEvent = async (context: RunContext, event: string) => {
  const { connection, server } = context;
  if (connection.era === "modern" && !offersEvents(connection.capabilities)) {
    throw new SlowRetryError(noEventsMessage(server));
  }
  const descriptor = await findEvent(context, event);
  if (!descriptor) throw new SlowRetryError(`${server.displayName} has no event named "${event}".`);
  const delivery = Array.isArray(descriptor.delivery) ? descriptor.delivery.filter((mode) => typeof mode === "string") : ["poll"];
  const headers = connection.transport === "http" ? paramHeaders(descriptor.inputSchema, context.source.arguments) : {};
  try {
    if (delivery.includes("push")) {
      try {
        await runPush(context, event, headers);
        return;
      } catch (error) {
        if (!(error instanceof McpRpcError && error.code === UNSUPPORTED && delivery.includes("poll"))) throw error;
      }
    }
    if (delivery.includes("poll")) {
      await runPoll(context, event, headers);
      return;
    }
  } catch (error) {
    if (missingMethod(error)) throw new SlowRetryError(noEventsMessage(server));
    throw error;
  }
  if (delivery.includes("webhook")) {
    throw new SlowRetryError(
      `${server.displayName} delivers "${event}" only by webhook; use a cloud webhook watch for it instead.`,
    );
  }
  throw new SlowRetryError(`${server.displayName} offers "${event}" by no delivery Stella can use (${delivery.join(", ")}).`);
};

const runNotifications = async (context: RunContext) => {
  const { connection, server, source, signal } = context;
  const resource = source.resource;
  const onNotification: NotificationHandler = ({ method, params }) => {
    if (method === "notifications/subscriptions/acknowledged") {
      context.ready();
      const granted = isJson(params.notifications) ? params.notifications.resourceSubscriptions : undefined;
      if (resource && !(Array.isArray(granted) && granted.includes(resource))) {
        context.health.fail(`${server.displayName} won't send updates for ${resource}.`);
      }
      return;
    }
    if (NOISE.has(method)) return;
    context.ready();
    const { _meta: _ignored, ...data } = params;
    context.health.event(makeWatchEvent("mcp", data, { name: method }));
  };
  if (connection.era === "modern") {
    await connection.stream(
      "subscriptions/listen",
      {
        notifications: {
          toolsListChanged: true,
          promptsListChanged: true,
          resourcesListChanged: true,
          eventsListChanged: true,
          ...(resource ? { resourceSubscriptions: [resource] } : {}),
        },
      },
      onNotification,
      signal,
    );
    return;
  }
  await connection.listenLegacy(
    onNotification,
    async () => {
      if (resource) await connection.request("resources/subscribe", { uri: resource }, signal);
      context.ready();
    },
    signal,
  );
};

const describeFailure = (
  error: unknown,
  server: ConnectorCommandConfig,
  source: McpEventSource,
): { message: string; slow: boolean } => {
  const name = server.displayName;
  if (error instanceof ConnectorAuthError || error instanceof ConnectorRefreshRejectedError) {
    return { message: `${name} needs signing in again.`, slow: true };
  }
  if (error instanceof SlowRetryError) return { message: error.message, slow: true };
  if (error instanceof McpRpcError) {
    const subject = source.event ? `"${source.event}"` : "notifications";
    if (error.code === FORBIDDEN) return { message: `${name} refused ${subject}: ${error.message}`, slow: true };
    if (error.code === NOT_FOUND) return { message: `${name} no longer offers ${subject}: ${error.message}`, slow: true };
    if (error.code === INVALID_PARAMS) {
      return { message: `${name} rejected the arguments for ${subject}: ${error.message}`, slow: true };
    }
    if (error.code === METHOD_NOT_FOUND) return { message: noEventsMessage(server), slow: true };
  }
  return { message: `${name}: ${errorMessage(error)}`, slow: false };
};

/** Holds one MCP event subscription open (or the server's notifications when no event is named), reconnecting on its own. */
export const startMcpEventSource = (
  server: ConnectorCommandConfig,
  source: McpEventSource,
  handlers: EventSourceHandlers,
  options: EventSourceOptions,
): RunningEventSource => {
  const health = createSourceHealth(handlers);
  const backoff = createBackoff();
  const slow = createSlowBackoff();
  let cursor: string | null = options.cursor ?? null;

  return holdOpen(async (signal) => {
    while (!signal.aborted) {
      const connection: McpEventConnection =
        server.transport === "stdio"
          ? new StdioEventConnection(server, options.stellaAppDir)
          : new HttpEventConnection(server, options.stellaAppDir);
      let reachedReady = false;
      let delay = 0;
      const context: RunContext = {
        connection,
        server,
        source,
        signal,
        health,
        ready: () => {
          if (!reachedReady) {
            reachedReady = true;
            backoff.reset();
            slow.reset();
          }
          health.ok();
        },
        getCursor: () => cursor,
        setCursor: (value) => {
          if (typeof value !== "string" || !value) {
            cursor = null;
            return;
          }
          if (value === cursor) return;
          cursor = value;
          health.cursor(value);
        },
      };
      try {
        await connection.connect(signal);
        if (source.event) await runEvent(context, source.event);
        else await runNotifications(context);
        delay = backoff.next();
      } catch (error) {
        if (signal.aborted) break;
        const failure = describeFailure(error, server, source);
        if (failure.slow || !reachedReady) health.fail(failure.message);
        delay = failure.slow ? slow.next() : backoff.next();
      } finally {
        await connection.close().catch(() => undefined);
      }
      await sleep(delay * (0.8 + Math.random() * 0.4), signal);
    }
  });
};
