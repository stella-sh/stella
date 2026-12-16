import { serverNow } from "@stella/contracts/server-clock";
import {
  DEVICES_PATH,
  DISPATCH_SUBMIT_PATH,
  PLACEMENT_PROTOCOL,
  dispatchCancelPath,
  dispatchKeyPath,
  dispatchKeyWithdrawPath,
  dispatchPath,
  type DevicesResponse,
  type DispatchCancelRequest,
  type DispatchKeyLookupResponse,
  type DispatchKeyWithdrawRequest,
  type DispatchError,
  type DispatchErrorCode,
  type DispatchStatusResponse,
  type DispatchSubmitRequest,
  type DispatchSubmitResponse,
  type DispatchSummary,
} from "@stella/contracts/turn-plane/placement";
import { notifyCloudSubscriptionRequired } from "./turn-start-client";
import { translateNow } from "@/shared/i18n";

export const PLACEMENT_REQUEST_TIMEOUT_MS = 30_000;

export type PlacementTokenOptions = { forceRefresh?: boolean };
export type PlacementGetToken = (
  options?: PlacementTokenOptions,
) => Promise<string | null>;

const FALLBACK_MESSAGE_KEYS: Record<DispatchErrorCode, string> = {
  unauthorized: "cloudPlacement.errors.unauthorized",
  forbidden: "cloudPlacement.errors.forbidden",
  bad_request: "cloudPlacement.errors.badRequest",
  conflict: "cloudPlacement.errors.conflict",
  not_found: "cloudPlacement.errors.notFound",
  owner_purged: "cloudPlacement.errors.ownerPurged",
  generation_stale: "cloudPlacement.errors.generationStale",
  capability_unavailable: "cloudPlacement.errors.capabilityUnavailable",
  sign_in_required: "cloudPlacement.errors.signInRequired",
  subscription_required: "cloudPlacement.errors.subscriptionRequired",
  owner_suspended: "cloudPlacement.errors.ownerSuspended",
  internal: "cloudPlacement.errors.internal",
};

const ERROR_CODES = new Set<string>(Object.keys(FALLBACK_MESSAGE_KEYS));

const isErrorCode = (value: unknown): value is DispatchErrorCode =>
  typeof value === "string" && ERROR_CODES.has(value);

export class PlacementClientError extends Error {
  readonly code: DispatchErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(args: {
    code: DispatchErrorCode;
    status: number;
    message?: string;
    retryable?: boolean;
    retryAfterMs?: number | null;
  }) {
    const retryAfterMs =
      typeof args.retryAfterMs === "number" &&
      Number.isFinite(args.retryAfterMs) &&
      args.retryAfterMs > 0
        ? Math.round(args.retryAfterMs)
        : null;
    const base = args.message?.trim() || translateNow(FALLBACK_MESSAGE_KEYS[args.code]);
    super(
      retryAfterMs !== null
        ? translateNow("cloudPlacement.errors.retryAfter", {
            message: base,
            seconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
          })
        : base,
    );
    this.name = "PlacementClientError";
    this.code = args.code;
    this.status = args.status;
    this.retryable = args.retryable ?? false;
    this.retryAfterMs = retryAfterMs;
  }

  get isAuth(): boolean {
    return (
      this.code === "unauthorized" ||
      this.code === "forbidden" ||
      this.code === "sign_in_required"
    );
  }
}

export class PlacementTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PlacementTransportError";
  }
}

const codeForStatus = (status: number): DispatchErrorCode => {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    default:
      return "internal";
  }
};

const retryAfterHeaderMs = (response: Response): number | null => {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - serverNow()) : null;
};

const readErrorBody = async (
  response: Response,
): Promise<DispatchError["error"] | null> => {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  const error = (payload as Partial<DispatchError> | null)?.error;
  if (!error || typeof error !== "object") return null;
  const candidate = error as Partial<DispatchError["error"]>;
  if (!isErrorCode(candidate.code)) return null;
  return {
    code: candidate.code,
    message: typeof candidate.message === "string" ? candidate.message : "",
    retryable: candidate.retryable === true,
    ...(typeof candidate.retryAfterMs === "number"
      ? { retryAfterMs: candidate.retryAfterMs }
      : {}),
  };
};

const toClientError = async (
  response: Response,
): Promise<PlacementClientError> => {
  const body = await readErrorBody(response);
  const status = response.status;
  const code = body?.code ?? codeForStatus(status);
  const retryAfterMs =
    body?.retryAfterMs ??
    (status === 429 ? retryAfterHeaderMs(response) : null);
  if (code === "subscription_required") {
    notifyCloudSubscriptionRequired(body?.message);
  }
  return new PlacementClientError({
    code,
    status,
    message: body?.message,
    retryable:
      body?.retryable ?? (status === 409 || status === 429 || status >= 500),
    retryAfterMs,
  });
};

const isDispatchSummary = (value: unknown): value is DispatchSummary => {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DispatchSummary>;
  return (
    typeof candidate.dispatchId === "string" &&
    candidate.dispatchId.length > 0 &&
    (candidate.kind === "chat" || candidate.kind === "agent") &&
    typeof candidate.conversationId === "string" &&
    typeof candidate.state === "string"
  );
};

export type PlacementRequestBase = {
  httpOrigin: string;
  getToken: PlacementGetToken;
  fetch?: typeof fetch;
};

const requestOnce = async (
  args: PlacementRequestBase & {
    path: string;
    method: "GET" | "POST";
    body?: unknown;
  },
  token: string,
): Promise<Response> => {
  const fetchImpl = args.fetch ?? globalThis.fetch;
  try {
    return await fetchImpl(
      `${args.httpOrigin}${args.path}`,
      {
        method: args.method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(args.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        signal: AbortSignal.timeout(PLACEMENT_REQUEST_TIMEOUT_MS),
      },
    );
  } catch (error) {
    const name = (error as { name?: unknown })?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new PlacementTransportError(
        translateNow("cloudPlacement.errors.timedOut"),
        { cause: error },
      );
    }
    throw new PlacementTransportError(
      translateNow("cloudPlacement.errors.unreachable"),
      { cause: error },
    );
  }
};

const placementRequest = async (
  args: PlacementRequestBase & {
    path: string;
    method: "GET" | "POST";
    body?: unknown;
  },
): Promise<Response> => {
  const token = (await args.getToken())?.trim();
  if (!token) {
    throw new PlacementClientError({ code: "unauthorized", status: 0 });
  }
  let response = await requestOnce(args, token);
  if (response.status === 401) {
    const refreshed = (await args.getToken({ forceRefresh: true }))?.trim();
    if (refreshed && refreshed !== token) {
      response = await requestOnce(args, refreshed);
    }
  }
  return response;
};

const readDispatch = async (response: Response): Promise<DispatchSummary> => {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const dispatch = (
    payload as Partial<DispatchSubmitResponse | DispatchStatusResponse> | null
  )?.dispatch;
  if (!isDispatchSummary(dispatch)) {
    throw new PlacementClientError({
      code: "internal",
      status: response.status,
      message: translateNow("cloudPlacement.errors.malformedReceipt"),
      retryable: true,
    });
  }
  return dispatch;
};

export const submitDispatch = async (
  args: PlacementRequestBase & { request: DispatchSubmitRequest },
): Promise<DispatchSummary> => {
  const response = await placementRequest({
    ...args,
    path: DISPATCH_SUBMIT_PATH,
    method: "POST",
    body: args.request,
  });
  if (!response.ok) throw await toClientError(response);
  return await readDispatch(response);
};

export const getDispatchStatus = async (
  args: PlacementRequestBase & { dispatchId: string },
): Promise<DispatchSummary | null> => {
  const response = await placementRequest({
    ...args,
    path: dispatchPath(args.dispatchId),
    method: "GET",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw await toClientError(response);
  return await readDispatch(response);
};

export const cancelDispatch = async (
  args: PlacementRequestBase & {
    dispatchId: string;
    cancelRequestId: string;
    reason?: string;
  },
): Promise<DispatchSummary> => {
  const body: DispatchCancelRequest = {
    protocol: PLACEMENT_PROTOCOL,
    cancelRequestId: args.cancelRequestId,
    ...(args.reason ? { reason: args.reason } : {}),
  };
  const response = await placementRequest({
    ...args,
    path: dispatchCancelPath(args.dispatchId),
    method: "POST",
    body,
  });
  if (!response.ok) throw await toClientError(response);
  return await readDispatch(response);
};

export const withdrawDispatchKey = async (
  args: PlacementRequestBase & { idempotencyKey: string; conversationId: string },
): Promise<DispatchSummary> => {
  const body: DispatchKeyWithdrawRequest = {
    protocol: PLACEMENT_PROTOCOL,
    conversationId: args.conversationId,
  };
  const response = await placementRequest({
    ...args,
    path: dispatchKeyWithdrawPath(args.idempotencyKey),
    method: "POST",
    body,
  });
  if (!response.ok) throw await toClientError(response);
  return await readDispatch(response);
};

// null = no answer (offline, an error, or a server without this lookup); the caller asks again later.
export const lookupDispatchKey = async (
  args: PlacementRequestBase & { idempotencyKey: string },
): Promise<boolean | null> => {
  try {
    const response = await placementRequest({
      ...args,
      path: dispatchKeyPath(args.idempotencyKey),
      method: "GET",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const payload = (await response.json().catch(() => null)) as Partial<DispatchKeyLookupResponse> | null;
    return typeof payload?.known === "boolean" ? payload.known : null;
  } catch {
    return null;
  }
};

export const listExecutionDevices = async (
  args: PlacementRequestBase,
): Promise<DevicesResponse> => {
  const response = await placementRequest({
    ...args,
    path: DEVICES_PATH,
    method: "GET",
  });
  if (!response.ok) throw await toClientError(response);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const devices = (payload as Partial<DevicesResponse> | null)?.devices;
  if (!Array.isArray(devices)) {
    throw new PlacementClientError({
      code: "internal",
      status: response.status,
      message: translateNow("cloudPlacement.errors.malformedDevices"),
      retryable: true,
    });
  }
  const cloud = (payload as Partial<DevicesResponse> | null)?.cloud;
  return {
    protocol: PLACEMENT_PROTOCOL,
    devices: devices.filter(
      (device): device is DevicesResponse["devices"][number] =>
        Boolean(device) &&
        typeof device === "object" &&
        typeof (device as { deviceId?: unknown }).deviceId === "string",
    ),
    cloud: {
      capabilities: Array.isArray(cloud?.capabilities)
        ? cloud.capabilities
        : [],
    },
  };
};
