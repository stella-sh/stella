import { serverNow } from "@stella/contracts/server-clock";
import {
  DEVICES_PATH,
  DISPATCH_SUBMIT_PATH,
  PLACEMENT_PROTOCOL,
  dispatchCancelPath,
  dispatchKeyWithdrawPath,
  dispatchPath,
  type DevicesResponse,
  type DispatchCancelRequest,
  type DispatchKeyWithdrawRequest,
  type DispatchError,
  type DispatchErrorCode,
  type DispatchStatusResponse,
  type DispatchSubmitRequest,
  type DispatchSubmitResponse,
  type DispatchSummary,
} from "@stella/contracts/turn-plane/placement";
import { CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE } from "@stella/contracts/backend/billing";
import { notifyCloudSubscriptionRequired } from "./turn-start-client";

export const PLACEMENT_REQUEST_TIMEOUT_MS = 30_000;

export type PlacementTokenOptions = { forceRefresh?: boolean };
export type PlacementGetToken = (
  options?: PlacementTokenOptions,
) => Promise<string | null>;

export const PLACEMENT_SIGN_IN_REQUIRED_MESSAGE =
  "Sign in to Stella to send cloud messages.";

const FALLBACK_MESSAGES: Record<DispatchErrorCode, string> = {
  unauthorized: PLACEMENT_SIGN_IN_REQUIRED_MESSAGE,
  forbidden: "This account can't send to that conversation.",
  bad_request:
    "That message couldn't be sent as written. Edit it and try again.",
  conflict:
    "This message was already sent with different content. Send it again as a new message.",
  not_found: "That cloud turn is no longer available.",
  owner_purged:
    "This account's cloud data was reset. Start a new conversation.",
  generation_stale: "This request started before the account data was reset.",
  capability_unavailable:
    "No computer with what this needs is online right now.",
  sign_in_required: "Sign in to Stella to use cloud tasks.",
  subscription_required: CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
  owner_suspended: "This account can't use Stella's cloud right now.",
  internal: "That didn't send. Try again.",
};

const ERROR_CODES = new Set<string>(Object.keys(FALLBACK_MESSAGES));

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
    const base = args.message?.trim() || FALLBACK_MESSAGES[args.code];
    super(
      retryAfterMs !== null
        ? `${base} Try again in ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s.`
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
        "The cloud placement request timed out. Try again.",
        { cause: error },
      );
    }
    throw new PlacementTransportError(
      "Stella's cloud could not be reached. Check the connection and try again.",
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
      message: "Stella's cloud returned a malformed dispatch receipt.",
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

/** The dispatch a send's key already made, or a canceled record that keeps it from ever running. */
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
      message: "Stella's cloud returned a malformed device list.",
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
