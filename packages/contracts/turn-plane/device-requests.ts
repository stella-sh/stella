import { sha256Hex } from "./pairing-proof.js";

export const DEVICE_REQUEST_METHODS = [
  "linkedFile.read",
  "file.read",
  "file.stat",
  "file.list",
  "officePreview.render",
  "voice.config",
  "voice.executeTool",
  "mcp.listTools",
  "mcp.callTool",
  "claude.login.start",
  "claude.login.finish",
  "claude.login.cancel",
  "savedValues.release",
  "schedules.check",
  "helper.fetch",
] as const;

/** Cloud relay for one range of a file this computer independently authorized. Never takes a local path. */
export const LINKED_FILE_CHUNK_BYTES = 2 * 1024 * 1024;
export type LinkedFileReadParams = {
  linkedPath: string;
  sizeBytes: number;
  offset: number;
  length: number;
};

export type DeviceRequestMethod = (typeof DEVICE_REQUEST_METHODS)[number];

export const isDeviceRequestMethod = (
  value: unknown,
): value is DeviceRequestMethod =>
  typeof value === "string" &&
  (DEVICE_REQUEST_METHODS as readonly string[]).includes(value);

export const deviceRequestPath = (deviceId: string): string =>
  `/owners/me/devices/${encodeURIComponent(deviceId)}/requests`;

export const DEVICE_REQUEST_LIMITS = {
  requestId: 128,
  paramsBytes: 32 * 1024,
  responseBytes: 32 * 1024 * 1024,
  chunkBytes: 32 * 1024,
  concurrentPerDevice: 4,
} as const;

/** A desktop App's call to its helper, from a device that isn't the computer running it (`helper.fetch`). */
export const HELPER_FETCH_LIMITS = {
  /** What the App sends (JSON or text, pictures inline as base64). */
  bodyBytes: 4 * 1024 * 1024,
  /** What the helper answers, as the desktop's own App fetch allows. */
  responseBytes: 8 * 1024 * 1024,
  /** As long as a desktop App may wait for its own helper (a model loading, a picture generating). */
  timeoutMs: 300_000,
  /** Calls in flight to one computer, counted apart from its other requests so a long generation never blocks them. */
  concurrentPerDevice: 8,
} as const;

export type HelperFetchParams = {
  /** The App's file on the computer, as its Apps entry records it. */
  filePath: string;
  /** Path and query on the helper, from "/". */
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

export type HelperFetchResult = { status: number; statusText: string; headers: Record<string, string>; body: string };

/** The biggest request body any method takes, for the route's first size check. */
export const DEVICE_REQUEST_MAX_BODY_BYTES = HELPER_FETCH_LIMITS.bodyBytes + 64 * 1024;

export const deviceRequestParamsMaxBytes = (method: DeviceRequestMethod): number =>
  method === "schedules.check" ? 512 * 1024 : method === "helper.fetch" ? HELPER_FETCH_LIMITS.bodyBytes + 32 * 1024 : DEVICE_REQUEST_LIMITS.paramsBytes;

export const DEVICE_REQUEST_NOT_SENT_HEADER = "x-stella-request-not-sent";

export const deviceRequestStartTimeoutMs = (
  method: DeviceRequestMethod,
): number =>
  method === "helper.fetch"
    ? HELPER_FETCH_LIMITS.timeoutMs + 15_000
    : method === "voice.executeTool" ||
  method === "mcp.callTool" ||
  method === "mcp.listTools" ||
  method === "claude.login.finish"
    ? 120_000
    : method === "schedules.check"
      ? 60_000
    : method === "claude.login.start"
      ? 60_000
    : method === "officePreview.render"
      ? 45_000
      : 30_000;

export const DEVICE_REQUEST_IDLE_TIMEOUT_MS = 30_000;

export const DEVICE_FILE_REQUEST_METHODS = [
  "file.read",
  "file.stat",
  "file.list",
  "officePreview.render",
] as const satisfies readonly DeviceRequestMethod[];

export const isDeviceFileRequestMethod = (
  value: unknown,
): value is (typeof DEVICE_FILE_REQUEST_METHODS)[number] =>
  typeof value === "string" &&
  (DEVICE_FILE_REQUEST_METHODS as readonly string[]).includes(value);

export const DEVICE_MCP_REQUEST_METHODS = [
  "mcp.listTools",
  "mcp.callTool",
] as const satisfies readonly DeviceRequestMethod[];

export const isDeviceMcpRequestMethod = (
  value: unknown,
): value is (typeof DEVICE_MCP_REQUEST_METHODS)[number] =>
  typeof value === "string" &&
  (DEVICE_MCP_REQUEST_METHODS as readonly string[]).includes(value);

export const DEVICE_CLAUDE_LOGIN_REQUEST_METHODS = [
  "claude.login.start",
  "claude.login.finish",
  "claude.login.cancel",
] as const satisfies readonly DeviceRequestMethod[];

export const isDeviceClaudeLoginRequestMethod = (
  value: unknown,
): value is (typeof DEVICE_CLAUDE_LOGIN_REQUEST_METHODS)[number] =>
  typeof value === "string" &&
  (DEVICE_CLAUDE_LOGIN_REQUEST_METHODS as readonly string[]).includes(value);

export const DEVICE_REQUEST_CLOUD_ASKER = "cloud";

export type DeviceRequestBody = {
  requestId: string;
  method: DeviceRequestMethod;
  params: Record<string, unknown>;
};

export const DEVICE_REQUEST_CHALLENGE_VERSION = "device-request-v1" as const;

export const buildDeviceRequestChallenge = (input: {
  requestId: string;
  method: DeviceRequestMethod;
  paramsHash: string;
  targetDeviceId?: string;
}): string =>
  [
    DEVICE_REQUEST_CHALLENGE_VERSION,
    input.requestId,
    input.method,
    input.paramsHash,
    ...(input.targetDeviceId ? [input.targetDeviceId] : []),
  ].join(":");

export const DEVICE_REQUEST_DEVICE_PROOF_VERSION =
  "stella-device-request-proof-v1" as const;

export const DEVICE_REQUEST_DEVICE_HEADERS = {
  deviceId: "x-stella-requester-device-id",
  signature: "x-stella-requester-proof",
  issuedAt: "x-stella-requester-proof-issued-at",
  alg: "x-stella-requester-proof-alg",
  publicKey: "x-stella-requester-proof-key",
} as const;

export const DEVICE_REQUEST_DEVICE_PROOF_MAX_SKEW_MS = 5 * 60_000;

export const buildDeviceRequestDeviceProofMessage = (input: {
  requesterDeviceId: string;
  targetDeviceId: string;
  challenge: string;
  issuedAt: number;
}): string =>
  [
    DEVICE_REQUEST_DEVICE_PROOF_VERSION,
    input.requesterDeviceId,
    input.targetDeviceId,
    input.challenge,
    String(input.issuedAt),
  ].join("\0");

export const deviceRequesterLabel = (deviceId: string): string =>
  `device:${deviceId}`;

export const deviceRequestParamsHash = (paramsJson: string): Promise<string> =>
  sha256Hex(paramsJson);

export type DeviceRequestErrorCode =
  | "device_offline"
  | "device_busy"
  | "timeout"
  | "forbidden"
  | "not_found"
  | "too_large"
  | "bad_request"
  | "unauthorized"
  | "failed";

export const DEVICE_REQUEST_ERROR_STATUS: Readonly<
  Record<DeviceRequestErrorCode, number>
> = {
  device_offline: 503,
  device_busy: 429,
  timeout: 504,
  forbidden: 403,
  not_found: 404,
  too_large: 413,
  bad_request: 400,
  unauthorized: 401,
  failed: 502,
};

export type DeviceRequestServerFrame =
  | {
      type: "request";
      requestId: string;
      method: DeviceRequestMethod;
      paramsJson: string;
      mobileDeviceId: string;
    }
  | { type: "request.cancel"; requestId: string };

export type DeviceRequestDeviceFrame =
  | {
      type: "response.start";
      requestId: string;
      contentType: string;
      sizeBytes?: number;
    }
  | { type: "response.chunk"; requestId: string; data: string }
  | { type: "response.end"; requestId: string }
  | {
      type: "response.error";
      requestId: string;
      code: DeviceRequestErrorCode;
      message: string;
    };
