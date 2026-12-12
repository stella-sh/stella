import type { IntegrationConnection } from "@stella/contracts/backend/integrations";
import { readBackendConnections } from "./backend-accounts.js";
import { connect, type Socket } from "node:net";

import { forkTimeoutFiber } from "./timers.js";
import { parseCliBridgeEndpoint } from "@stella/node-shared/connectors/cli-bridge-endpoint.js";
import type {
  MediaHttpResult,
  MediaOperation,
} from "../cli/media-request.js";
import type {
  XApiHttpResult,
  XApiOperation,
} from "../cli/x-api-request.js";

export type {
  ConnectorTokenStoreRequest,
  ConnectorTokenStoreResult,
} from "@stella/node-shared/connectors/token-store-service.js";

export type ConnectorCredentialResult =
  | { ok: true }
  | { ok: false; reason: "cancelled" | "timeout" | "unsupported" | string };

export type BackendConnectorActionResult =
  | { ok: true; result: unknown }
  | {
      ok: false;
      reason:
        | "not_signed_in"
        | "auth_expired"
        | "connector_unavailable"
        | "action_not_allowed"
        | "backend_error"
        | "bridge_unavailable"
        | string;
      status?: number;
      message?: string;
      requestId?: string;
    };

export type BackendConnectorCatalogAction = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type BackendConnectorActionsResult =
  | {
      ok: true;
      actionCount: number;
      actions: BackendConnectorCatalogAction[];
      nextCursor: string | null;
    }
  | {
      ok: false;
      reason: string;
      status?: number;
      message?: string;
    };

export type DesktopPermissionRequestResult =
  | { ok: true; granted: boolean; alreadyGranted: boolean }
  | { ok: false; reason: string };

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
let nextRequestId = 1;

const isSpawnSuccess = (
  value: unknown,
): value is { ok: true; pid: number; hostPid: number } => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.ok === true &&
    typeof r.pid === "number" &&
    Number.isFinite(r.pid) &&
    typeof r.hostPid === "number" &&
    Number.isFinite(r.hostPid)
  );
};

const isPermissionSuccess = (
  value: unknown,
): value is { ok: true; granted: boolean; alreadyGranted: boolean } => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.ok === true &&
    typeof r.granted === "boolean" &&
    typeof r.alreadyGranted === "boolean"
  );
};

const sendRequest = (
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const id = nextRequestId++;
    let buffer = "";
    let settled = false;

    const endpoint = parseCliBridgeEndpoint(socketPath);
    const socket: Socket = connect(endpoint.path);
    const cancelTimeout = forkTimeoutFiber(timeoutMs, () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`cli-bridge: timed out after ${timeoutMs}ms`));
    });

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      socket.destroy();
      reject(error);
    };

    socket.setEncoding("utf-8");
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          id,
          method,
          params,
          ...(endpoint.token ? { auth: endpoint.token } : {}),
        })}\n`,
      );
    });
    socket.on("data", (chunk: string) => {
      if (settled) return;
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) return;
      const line = buffer.slice(0, newlineIndex);
      try {
        const message = JSON.parse(line) as
          | { id: string | number; result: unknown }
          | { id: string | number; error: { message: string } };
        if ("error" in message) {
          fail(
            new Error(message.error?.message ?? "cli-bridge: handler error"),
          );
          return;
        }
        if (settled) return;
        settled = true;
        cancelTimeout();
        socket.end();
        resolve(message.result);
      } catch (error) {
        fail(
          new Error(
            `cli-bridge: invalid response (${(error as Error).message})`,
          ),
        );
      }
    });
    socket.on("error", (error) => fail(error));
    socket.on("close", () => {
      if (settled) return;
      fail(new Error("cli-bridge: connection closed without a response"));
    });
  });

export const requestConnectorCredentialFromBridge = async ({
  socketPath,
  tokenKey,
  displayName,
  authType,
  resourceUrl,
  oauthClientId,
  oauthResource,
  scopes,
  preregisteredOAuth,
  description,
  placeholder,
  caller,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  tokenKey: string;
  displayName: string;
  authType?: "api_key" | "oauth";
  resourceUrl?: string;
  oauthClientId?: string;
  oauthResource?: string;
  scopes?: string[];
  preregisteredOAuth?: {
    clientId: string;
    authorizationEndpoint: string;
    tokenEndpoint?: string;
    responseType?: "code" | "token";
    resourceUrl?: string;
    oauthResource?: string | null;
    callbackUrl?: string;
    callbackId?: string;
    callbackMode?: "local" | "external";
    scopeSeparator?: string;
    usesPkce?: boolean;
    authorizationRedirectParam?: string;
    authorizationParams?: Record<string, string>;
    tokenRedirectParam?: string;
    tokenAuth?: "body" | "basic";
    tokenExchange?: {
      type: "backend";
      provider: string;
    };
  };
  description?: string;
  placeholder?: string;
  caller?: { conversationId?: string; agentId?: string; toolCallId?: string };
  timeoutMs?: number;
}): Promise<ConnectorCredentialResult> => {
  const result = await sendRequest(
    socketPath,
    "connector.requestCredential",
    {
      tokenKey,
      displayName,
      authType,
      resourceUrl,
      oauthClientId,
      oauthResource,
      scopes,
      preregisteredOAuth,
      description,
      placeholder,
      ...(caller ? { caller } : {}),
    },
    timeoutMs,
  );
  if (!result || typeof result !== "object") {
    return { ok: false, reason: "invalid_response" };
  }
  const record = result as Record<string, unknown>;
  if (record.ok === true) return { ok: true };
  return {
    ok: false,
    reason:
      typeof record.reason === "string" && record.reason
        ? record.reason
        : "unknown",
  };
};

export const cancelConnectorCredentialFromBridge = async ({
  socketPath,
  caller,
  timeoutMs = 10_000,
}: {
  socketPath: string;
  caller: { conversationId?: string; toolCallId?: string };
  timeoutMs?: number;
}): Promise<void> => {
  await sendRequest(socketPath, "connector.cancelCredential", { caller }, timeoutMs);
};

export const requestBackendConnectorActionFromBridge = async ({
  socketPath,
  connectorId,
  action,
  input,
  requestId,
  account,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  connectorId: string;
  action: string;
  input: Record<string, unknown>;
  requestId?: string;
  account?: string;
  timeoutMs?: number;
}): Promise<BackendConnectorActionResult> => {
  const result = await sendRequest(
    socketPath,
    "connector.runBackendAction",
    { connectorId, action, input, requestId, ...(account ? { account } : {}) },
    timeoutMs,
  );
  if (!result || typeof result !== "object") {
    return { ok: false, reason: "invalid_response" };
  }
  const record = result as Record<string, unknown>;
  if (record.ok === true) return { ok: true, result: record.result };
  return {
    ok: false,
    reason:
      typeof record.reason === "string" && record.reason
        ? record.reason
        : "bridge_unavailable",
    ...(typeof record.status === "number" ? { status: record.status } : {}),
    ...(typeof record.message === "string" ? { message: record.message } : {}),
    ...(typeof record.requestId === "string"
      ? { requestId: record.requestId }
      : {}),
  };
};

export const requestBackendConnectionsFromBridge = async ({
  socketPath,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  timeoutMs?: number;
}): Promise<IntegrationConnection[] | null> => {
  const result = await sendRequest(
    socketPath,
    "connector.listBackendConnections",
    {},
    timeoutMs,
  ).catch(() => null);
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  return record.ok === true ? readBackendConnections(record) : null;
};

export const requestBackendConnectorActionsFromBridge = async ({
  socketPath,
  connectorId,
  action,
  query,
  cursor,
  limit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  connectorId: string;
  action?: string;
  query?: string;
  cursor?: string;
  limit?: number;
  timeoutMs?: number;
}): Promise<BackendConnectorActionsResult> => {
  const result = await sendRequest(
    socketPath,
    "connector.listBackendActions",
    { connectorId, action, query, cursor, limit },
    timeoutMs,
  );
  if (!result || typeof result !== "object") {
    return { ok: false, reason: "invalid_response" };
  }
  const record = result as Record<string, unknown>;
  if (record.ok !== true) {
    return {
      ok: false,
      reason:
        typeof record.reason === "string" && record.reason
          ? record.reason
          : "bridge_unavailable",
      ...(typeof record.status === "number" ? { status: record.status } : {}),
      ...(typeof record.message === "string"
        ? { message: record.message }
        : {}),
    };
  }
  if (!Array.isArray(record.actions)) {
    return { ok: false, reason: "invalid_response" };
  }
  const actions = record.actions.flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const candidate = value as Record<string, unknown>;
    const name = typeof candidate.name === "string" ? candidate.name : "";
    if (!/^[A-Z][A-Z0-9_]{1,127}$/u.test(name)) return [];
    const inputSchema =
      candidate.inputSchema &&
      typeof candidate.inputSchema === "object" &&
      !Array.isArray(candidate.inputSchema)
        ? (candidate.inputSchema as Record<string, unknown>)
        : undefined;
    return [
      {
        name,
        ...(typeof candidate.title === "string"
          ? { title: candidate.title }
          : {}),
        ...(typeof candidate.description === "string"
          ? { description: candidate.description }
          : {}),
        ...(inputSchema ? { inputSchema } : {}),
      },
    ];
  });
  return {
    ok: true,
    actionCount:
      typeof record.actionCount === "number" &&
      Number.isSafeInteger(record.actionCount) &&
      record.actionCount >= 0
        ? record.actionCount
        : actions.length,
    actions,
    nextCursor:
      typeof record.nextCursor === "string" ? record.nextCursor : null,
  };
};

export type AutomationDaemonSpawnParams = {
  daemonSocketPath: string;
  pidPath: string;
  logPath: string;
  sessionId: string;
  stateDir: string;
  env?: Record<string, string>;
};

export type AutomationDaemonSpawnResult =
  | { ok: true; pid: number; hostPid: number }
  | { ok: false; reason: string };

/**
 * Ask the desktop host (via the worker's CLI bridge) to spawn the
 * desktop_automation daemon so macOS attributes its Accessibility (TCC)
 * checks to the live Stella.app process instead of the detached worker's
 * (possibly dead) responsibility chain.
 */
export const requestAutomationDaemonSpawnFromBridge = async ({
  socketPath,
  params,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  params: AutomationDaemonSpawnParams;
  timeoutMs?: number;
}): Promise<AutomationDaemonSpawnResult> => {
  let result: unknown;
  try {
    result = await sendRequest(
      socketPath,
      "computerUse.spawnAutomationDaemon",
      params,
      timeoutMs,
    );
  } catch (error) {
    return {
      ok: false,
      reason: (error as Error).message || "bridge_unavailable",
    };
  }
  if (!result || typeof result !== "object") {
    return { ok: false, reason: "invalid_response" };
  }
  const record = result as Record<string, unknown>;
  if (isSpawnSuccess(record)) {
    return { ok: true, pid: record.pid, hostPid: record.hostPid };
  }
  return {
    ok: false,
    reason:
      typeof record.reason === "string" && record.reason
        ? record.reason
        : "unsupported",
  };
};

export const requestMediaFromBridge = async ({
  socketPath,
  operation,
  deviceId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  operation: MediaOperation;
  deviceId?: string;
  timeoutMs?: number;
}): Promise<MediaHttpResult> => {
  const result = await sendRequest(
    socketPath,
    "media.request",
    { ...operation, ...(deviceId ? { deviceId } : {}) },
    timeoutMs,
  );
  const record =
    result && typeof result === "object"
      ? (result as Record<string, unknown>)
      : null;
  if (!record || typeof record.status !== "number") {
    throw new Error("cli-bridge: invalid media response");
  }
  return { status: record.status, body: record.body };
};

export const requestXApiFromBridge = async ({
  socketPath,
  operation,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  operation: XApiOperation;
  timeoutMs?: number;
}): Promise<XApiHttpResult> => {
  const result = await sendRequest(socketPath, "x.request", operation, timeoutMs);
  const record =
    result && typeof result === "object"
      ? (result as Record<string, unknown>)
      : null;
  if (!record || typeof record.status !== "number") {
    throw new Error("cli-bridge: invalid X response");
  }
  return { status: record.status, body: record.body };
};

export const requestDesktopPermissionFromBridge = async ({
  socketPath,
  kind,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  socketPath: string;
  kind: "accessibility" | "accessibility-status" | "screen";
  timeoutMs?: number;
}): Promise<DesktopPermissionRequestResult> => {
  const result = await sendRequest(
    socketPath,
    "system.requestPermission",
    { kind },
    timeoutMs,
  );
  if (!result || typeof result !== "object") {
    return { ok: false, reason: "invalid_response" };
  }
  const record = result as Record<string, unknown>;
  if (isPermissionSuccess(record)) {
    return {
      ok: true,
      granted: record.granted,
      alreadyGranted: record.alreadyGranted,
    };
  }
  return {
    ok: false,
    reason:
      typeof record.reason === "string" && record.reason
        ? record.reason
        : "unavailable",
  };
};

export class AccountMcpError extends Error {
  constructor(
    message: string,
    readonly reason: string | undefined,
    readonly status: number,
  ) {
    super(message);
    this.name = "AccountMcpError";
  }
}

export const requestAccountMcpFromBridge = async ({
  socketPath,
  op,
  args,
  timeoutMs = 150_000,
}: {
  socketPath: string;
  op: "list" | "put" | "remove" | "call";
  args: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<unknown> => {
  const result = (await sendRequest(
    socketPath,
    "connector.accountMcp",
    { op, args },
    timeoutMs,
  )) as { status?: unknown; body?: unknown } | null;
  const status = typeof result?.status === "number" ? result.status : 0;
  const body =
    result?.body && typeof result.body === "object"
      ? (result.body as Record<string, unknown>)
      : null;
  if (body?.ok === true) return body.value;
  const error =
    body?.error && typeof body.error === "object"
      ? (body.error as Record<string, unknown>)
      : body;
  throw new AccountMcpError(
    typeof error?.message === "string" && error.message
      ? error.message
      : typeof error?.error === "string"
        ? error.error
        : `The account's MCP servers are unavailable (${status}).`,
    typeof error?.reason === "string"
      ? error.reason
      : typeof error?.code === "string"
        ? error.code
        : undefined,
    status,
  );
};
