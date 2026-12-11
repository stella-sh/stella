import * as Effect from "effect/Effect";
import { googleWorkspaceRuntime } from "./effect-runtime.js";
import { logToFile } from "./logger.js";

export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

const API_TIMEOUT_MS = 30_000;
const EAGER_REFRESH_THRESHOLD_MS = 5 * 60_000;

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

type RetryPolicy = {
  retries: number;
  noResponseRetries: number;
  firstDelayMs: number;
  methods: ReadonlySet<string>;
  statusRanges: ReadonlyArray<readonly [number, number]>;
  logAttempts: boolean;
};

const API_RETRY: RetryPolicy = {
  retries: 3,
  noResponseRetries: 3,
  firstDelayMs: 1000,
  methods: new Set(["GET", "HEAD", "OPTIONS", "DELETE", "PUT"]),
  statusRanges: [
    [429, 429],
    [500, 599],
  ],
  logAttempts: true,
};

const retryDelayMs = (policy: RetryPolicy, attempt: number) =>
  (attempt === 0 ? policy.firstDelayMs : 0) + ((2 ** attempt - 1) / 2) * 1000;

export type GoogleResponse<T> = {
  data: T;
  status: number;
  statusText: string;
  headers: Headers;
};

export type GoogleErrorInfo = {
  message: string;
  code: number;
  status: string;
  errors?: Array<{ message?: string; domain?: string; reason?: string }>;
  [key: string]: unknown;
};

export class GoogleApiError extends Error {
  readonly status?: number;
  readonly code?: string | number;
  readonly response?: GoogleResponse<unknown>;

  constructor(
    message: string,
    options: {
      response?: GoogleResponse<unknown>;
      cause?: unknown;
      code?: string | number;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.response = options.response;
    this.status = options.response?.status;
    this.code = options.code;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object";

const extractErrorInfo = (
  response: GoogleResponse<unknown>,
  ok: boolean,
): GoogleErrorInfo => {
  const { data } = response;
  let message = `Request failed with status code ${response.status}`;
  if (typeof data === "string") message = data;
  if (isRecord(data) && data.error && !ok) {
    const error = data.error;
    if (typeof error === "string") {
      return { message: error, code: response.status, status: response.statusText };
    }
    if (isRecord(error)) {
      if (typeof error.message === "string") message = error.message;
      const status =
        typeof error.status === "string" ? error.status : response.statusText;
      const code =
        typeof error.code === "number" ? error.code : response.status;
      if (Array.isArray(error.errors)) {
        const messages = error.errors
          .filter(
            (entry): entry is { message: string } =>
              isRecord(entry) && typeof entry.message === "string",
          )
          .map((entry) => entry.message);
        return Object.assign(
          { message: messages.join("\n") || message, code, status },
          error,
        );
      }
      return Object.assign({ message, code, status }, error);
    }
  }
  return { message, code: response.status, status: response.statusText };
};

type ResponseType = "auto" | "arraybuffer";

const readResponseData = async (
  response: Response,
  responseType: ResponseType,
): Promise<unknown> => {
  if (response.status === 204) return "";
  if (responseType === "arraybuffer") return response.arrayBuffer();
  const contentType = response.headers.get("content-type")?.toLowerCase();
  if (contentType === undefined) return response.text();
  if (contentType.includes("application/json")) {
    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  if (/^text\//.test(contentType)) return response.text();
  return response.arrayBuffer();
};

const networkErrorCode = (cause: unknown): string | number | undefined => {
  if (cause instanceof DOMException) return cause.name;
  if (isRecord(cause) && (typeof cause.code === "string" || typeof cause.code === "number")) {
    return cause.code;
  }
  return undefined;
};

type HttpRequest = {
  method: HttpMethod;
  url: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  responseType?: ResponseType;
  timeoutMs?: number;
  signal?: AbortSignal;
  retry: RetryPolicy;
};

const requestSignal = (request: HttpRequest) => {
  if (!request.timeoutMs) return request.signal;
  const timeout = AbortSignal.timeout(request.timeoutMs);
  return request.signal && !request.signal.aborted
    ? AbortSignal.any([request.signal, timeout])
    : timeout;
};

const shouldRetry = (
  request: HttpRequest,
  error: GoogleApiError,
  attempt: number,
) => {
  const { retry } = request;
  if (request.signal?.aborted) return false;
  if (error.code === "AbortError") return false;
  if (!error.response && attempt >= retry.noResponseRetries) return false;
  if (!retry.methods.has(request.method)) return false;
  const status = error.response?.status;
  if (
    status &&
    !retry.statusRanges.some(([min, max]) => status >= min && status <= max)
  ) {
    return false;
  }
  return attempt < retry.retries;
};

const sendHttpRequest = async <T>(
  request: HttpRequest,
): Promise<GoogleResponse<T>> => {
  for (let attempt = 0; ; attempt += 1) {
    let error: GoogleApiError;
    try {
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: requestSignal(request),
      });
      const result: GoogleResponse<unknown> = {
        data: await readResponseData(response, request.responseType ?? "auto"),
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      };
      const ok =
        (response.status >= 200 && response.status < 300) ||
        response.status === 304;
      if (ok) return result as GoogleResponse<T>;
      const info = extractErrorInfo(result, response.ok);
      if (request.responseType === "arraybuffer" && result.data instanceof ArrayBuffer) {
        try {
          result.data = JSON.parse(Buffer.from(result.data).toString("utf8")) as unknown;
        } catch {}
      }
      error = new GoogleApiError(info.message, {
        response: result,
        cause: info,
        code: info.code,
      });
    } catch (cause) {
      error = new GoogleApiError(
        cause instanceof Error ? cause.message : "Unexpected Google API error",
        { cause, code: networkErrorCode(cause) },
      );
    }
    if (!shouldRetry(request, error, attempt)) throw error;
    if (request.retry.logAttempts) {
      logToFile(`Retrying request to ${request.url}, attempt #${attempt + 1}`);
      logToFile(`Error: ${error.message}`);
    }
    await googleWorkspaceRuntime.runPromise(
      Effect.sleep(retryDelayMs(request.retry, attempt)),
    );
  }
};

export type GoogleCredentials = {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
  scope?: string;
  token_type?: string | null;
  id_token?: string | null;
};

export type GoogleOAuthClientOptions = {
  /** Replaces the access token the client holds through the credential authority's refresh turn. */
  refresh: (replacing: string | null) => Promise<GoogleCredentials>;
};

export type GoogleApiRequest = {
  method: HttpMethod;
  url: string;
  body?: string;
  headers?: Record<string, string>;
  responseType?: ResponseType;
  signal?: AbortSignal;
};

export class GoogleOAuthClient {
  credentials: GoogleCredentials = {};

  constructor(private readonly options: GoogleOAuthClientOptions) {}

  setCredentials(credentials: GoogleCredentials): void {
    this.credentials = credentials;
  }

  private isTokenExpiring(): boolean {
    const expiryDate = this.credentials.expiry_date;
    return expiryDate
      ? expiryDate <= Date.now() + EAGER_REFRESH_THRESHOLD_MS
      : false;
  }

  private refreshing: Promise<GoogleCredentials> | null = null;

  private refreshTokens(): Promise<GoogleCredentials> {
    if (this.refreshing) return this.refreshing;
    const next = this.options
      .refresh(this.credentials.access_token ?? null)
      .finally(() => {
        if (this.refreshing === next) this.refreshing = null;
      });
    this.refreshing = next;
    return next;
  }

  async refreshAccessToken(): Promise<{ credentials: GoogleCredentials }> {
    const tokens = await this.refreshTokens();
    tokens.refresh_token = this.credentials.refresh_token;
    this.credentials = tokens;
    return { credentials: this.credentials };
  }

  private async authorizationHeader(): Promise<string> {
    const current = this.credentials;
    if (!current.access_token && !current.refresh_token) {
      throw new Error(
        "No access, refresh token, API key or refresh handler callback is set.",
      );
    }
    if (current.access_token && !this.isTokenExpiring()) {
      current.token_type = current.token_type || "Bearer";
      return `${current.token_type} ${current.access_token}`;
    }
    let tokens: GoogleCredentials;
    try {
      tokens = await this.refreshTokens();
    } catch (error) {
      if (
        error instanceof GoogleApiError &&
        (error.response?.status === 403 || error.response?.status === 404)
      ) {
        error.message = `Could not refresh access token: ${error.message}`;
      }
      throw error;
    }
    current.token_type = current.token_type || "Bearer";
    tokens.refresh_token = current.refresh_token;
    this.credentials = tokens;
    return `${current.token_type} ${tokens.access_token}`;
  }

  async request<T>(
    request: GoogleApiRequest,
    reAuthRetried = false,
  ): Promise<GoogleResponse<T>> {
    try {
      const authorization = await this.authorizationHeader();
      return await sendHttpRequest<T>({
        ...request,
        headers: { ...request.headers, authorization },
        timeoutMs: API_TIMEOUT_MS,
        retry: API_RETRY,
      });
    } catch (error) {
      const status =
        error instanceof GoogleApiError ? error.response?.status : undefined;
      const { access_token, refresh_token, expiry_date } = this.credentials;
      if (
        !reAuthRetried &&
        (status === 401 || status === 403) &&
        access_token &&
        refresh_token &&
        !expiry_date
      ) {
        await this.refreshAccessToken();
        return this.request<T>(request, true);
      }
      throw error;
    }
  }
}

export type GoogleApiMethod = {
  method: HttpMethod;
  url: string;
  requiredParams: readonly string[];
  pathParams: readonly string[];
};

type QueryValue = string | number | boolean | null | undefined;
export type GoogleApiParams = {
  requestBody?: unknown;
  [key: string]: QueryValue | readonly QueryValue[] | unknown;
};

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const encodeRfc3986 = (value: string) =>
  encodeURIComponent(value.replace(LONE_SURROGATE, "\uFFFD")).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const encodePathSegment = (name: string, value: unknown) => {
  if (value === undefined || value === null) return "";
  const text = String(value);
  if (text === "." || text === "..") {
    throw new Error(`Invalid value ${text} for ${name}`);
  }
  return encodeRfc3986(text);
};

const encodeMultiSegmentPath = (name: string, value: unknown) => {
  if (value === undefined || value === null) return "";
  const text = String(value);
  if (text && text.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(
      `Value for ${name} must not contain segments that are exactly . or ..`,
    );
  }
  return text.split("/").map(encodeRfc3986).join("/");
};

const expandUrl = (template: string, params: Record<string, unknown>) =>
  template.replace(/\{(\+?)([a-zA-Z0-9_$-]+)\}/g, (_match, plus: string, name: string) =>
    plus
      ? encodeMultiSegmentPath(name, params[name])
      : encodePathSegment(name, params[name]),
  );

const serializeQueryValue = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value ?? "");

export const buildGoogleQuery = (params: Record<string, unknown>): string => {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (item === undefined) continue;
      pairs.push(`${encodeRfc3986(key)}=${encodeRfc3986(serializeQueryValue(item))}`);
    }
  }
  return pairs.join("&");
};

export const callGoogleApi = async <T>(
  client: GoogleOAuthClient,
  spec: GoogleApiMethod,
  input: GoogleApiParams,
  options: { responseType?: ResponseType; signal?: AbortSignal } = {},
): Promise<GoogleResponse<T>> => {
  const { requestBody, ...params } = input;
  const missing = spec.requiredParams.filter((name) => params[name] === undefined);
  if (missing.length > 0) {
    throw new Error(`Missing required parameters: ${missing.join(", ")}`);
  }
  const path = expandUrl(spec.url, params);
  for (const name of spec.pathParams) delete params[name];
  const query = buildGoogleQuery(params);
  return client.request<T>({
    method: spec.method,
    url: query ? `${path}?${query}` : path,
    ...(requestBody
      ? {
          body: JSON.stringify(requestBody),
          headers: { "content-type": "application/json" },
        }
      : {}),
    responseType: options.responseType,
    signal: options.signal,
  });
};

export type Nullable<T> = T | null | undefined;

export const googleApiMethod = (
  httpMethod: GoogleApiMethod["method"],
  url: string,
  requiredParams: readonly string[] = [],
  pathParams: readonly string[] = requiredParams,
): GoogleApiMethod => ({ method: httpMethod, url, requiredParams, pathParams });

export const googleApiEndpoint =
  <P extends GoogleApiParams, R>(client: GoogleOAuthClient, spec: GoogleApiMethod) =>
  (params: P): Promise<GoogleResponse<R>> =>
    callGoogleApi<R>(client, spec, params);
