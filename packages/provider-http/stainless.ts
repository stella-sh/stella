import { JsonPieces, takesJsonPieces } from "./json-pieces.ts";
import { buildHeaders, type HeadersLike, type NullableHeaders } from "./headers.ts";
import { stainlessPlatformHeaders } from "./platform.ts";

/**
 * The HTTP layer of the Stainless-generated OpenAI and Anthropic SDKs, kept to what
 * their request methods do on the wire: URL and header assembly, the JSON body,
 * the time-to-headers timeout, retries with `retry-after`, the abort and
 * connection-error mapping, and the status-error construction.
 */

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type QueryValue = string | number | boolean | null | undefined;

export type RequestOptions = {
  method?: "get" | "post" | "put" | "patch" | "delete";
  path?: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  headers?: HeadersLike;
  maxRetries?: number;
  stream?: boolean;
  timeout?: number;
  signal?: AbortSignal | null;
  fetchOptions?: RequestInit;
  idempotencyKey?: string;
  defaultBaseURL?: string;
};

export type FinalRequestOptions = RequestOptions & { method: NonNullable<RequestOptions["method"]>; path: string };

export type RawResponse = {
  response: Response;
  options: FinalRequestOptions;
  controller: AbortController;
  release: () => void;
};

const abandonedBodies =
  typeof FinalizationRegistry === "function" ? new FinalizationRegistry<() => void>((release) => release()) : null;

export type ErrorFactory = {
  userAbort: (signal: AbortSignal | null | undefined) => Error;
  connection: (cause: Error) => Error;
  timeout: (cause: Error) => Error;
  status: (status: number, body: unknown, message: string | undefined, headers: Headers) => Error;
};

export type StainlessClientOptions = {
  baseURL: string;
  timeout: number;
  maxRetries: number;
  fetch?: Fetch;
  fetchOptions?: RequestInit;
  defaultHeaders?: HeadersLike;
  defaultQuery?: Record<string, QueryValue>;
};

const isAbsoluteURL = (url: string) => /^[a-z][a-z0-9+.-]*:/i.test(url);

const isEmpty = (value: Record<string, unknown> | undefined | null) => {
  if (!value) return true;
  for (const _ in value) return false;
  return true;
};

const castToError = (error: unknown): Error => {
  if (error instanceof Error) return error;
  if (typeof error === "object" && error !== null) {
    try {
      return new Error(JSON.stringify(error));
    } catch {
      // Not serialisable.
    }
  }
  return new Error(String(error));
};

const isAbortError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (("name" in error && (error as { name?: unknown }).name === "AbortError") ||
    ("message" in error && String((error as { message?: unknown }).message).includes("FetchRequestCanceledException")));

const safeJSON = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const stringifyQuery = (query: Record<string, QueryValue>): string =>
  Object.entries(query)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
      }
      if (value === null) return `${encodeURIComponent(key)}=`;
      throw new Error(`Cannot stringify type ${typeof value}; Expected string, number, boolean, or null.`);
    })
    .join("&");

const sleep = (ms: number, signal: AbortSignal | null | undefined) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const defaultFetch: Fetch = (input, init) => fetch(input, init);

export class APIPromise<T> extends Promise<T> {
  private parsed?: Promise<T>;

  constructor(
    private readonly responsePromise: Promise<RawResponse>,
    private readonly parseResponse: (raw: RawResponse) => Promise<T>,
  ) {
    super((resolve) => resolve(null as T));
  }

  static override get [Symbol.species]() {
    return Promise;
  }

  asResponse(): Promise<Response> {
    return this.responsePromise.then((raw) => raw.response);
  }

  async withResponse(): Promise<{ data: T; response: Response; request_id: string | null }> {
    const [data, response] = await Promise.all([this.parse(), this.asResponse()]);
    return { data, response, request_id: response.headers.get("x-request-id") };
  }

  parse(): Promise<T> {
    this.parsed ??= this.responsePromise.then((raw) => this.parseResponse(raw));
    return this.parsed;
  }

  override then<R1 = T, R2 = never>(
    onfulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.parse().then(onfulfilled, onrejected);
  }

  override catch<R = never>(onrejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<T | R> {
    return this.parse().catch(onrejected);
  }

  override finally(onfinally?: (() => void) | null): Promise<T> {
    return this.parse().finally(onfinally);
  }
}

export abstract class StainlessClient {
  baseURL: string;
  timeout: number;
  maxRetries: number;
  fetch: Fetch;
  fetchOptions: RequestInit | undefined;
  protected readonly clientOptions: StainlessClientOptions;

  protected abstract readonly sdkVersion: string;
  protected abstract readonly errors: ErrorFactory;
  protected abstract baseHeaders(options: FinalRequestOptions, timeout: number, retryCount: number): HeadersLike;
  protected abstract authHeaders(options: FinalRequestOptions): Promise<HeadersLike>;
  protected abstract validateHeaders(headers: NullableHeaders): void;

  constructor(options: StainlessClientOptions) {
    this.clientOptions = options;
    this.baseURL = options.baseURL;
    this.timeout = options.timeout;
    this.maxRetries = options.maxRetries;
    this.fetch = options.fetch ?? defaultFetch;
    this.fetchOptions = options.fetchOptions;
  }

  protected platformHeaders(): Record<string, string> {
    return stainlessPlatformHeaders(this.sdkVersion);
  }

  get<T>(path: string, options?: RequestOptions) {
    return this.request<T>({ ...options, method: "get", path });
  }

  post<T>(path: string, options?: RequestOptions) {
    return this.request<T>({ ...options, method: "post", path });
  }

  request<T>(options: FinalRequestOptions, parse: (raw: RawResponse) => Promise<T> = (raw) => this.parseResponse<T>(raw)): APIPromise<T> {
    return new APIPromise<T>(this.makeRequest(options, null), parse);
  }

  /**
   * The SDK's URL: base + path, then one query of the path's, the default and the request's.
   * Only OpenAI lifts a query off the base URL first (keeping its repeated keys); Anthropic
   * concatenates the path onto it as-is.
   */
  buildURL(path: string, query: Record<string, QueryValue> | undefined, defaultBaseURL?: string): string {
    const base = defaultBaseURL && !this.baseURLOverridden() ? defaultBaseURL : this.baseURL;
    let baseQuery: Record<string, string> = {};
    let baseParams: URLSearchParams | undefined;
    let url: URL;
    if (isAbsoluteURL(path)) {
      url = new URL(path);
    } else if (this.liftsBaseURLQuery && base.includes("?")) {
      const parsed = new URL(base);
      baseParams = new URLSearchParams(parsed.search);
      baseQuery = Object.fromEntries(baseParams);
      parsed.search = "";
      parsed.hash = "";
      url = new URL(parsed.toString() + (parsed.pathname.endsWith("/") && path.startsWith("/") ? path.slice(1) : path));
    } else {
      url = new URL(base + (base.endsWith("/") && path.startsWith("/") ? path.slice(1) : path));
    }
    const defaultQuery = this.clientOptions.defaultQuery;
    const pathQuery = Object.fromEntries(url.searchParams);
    let overriding: Record<string, QueryValue> | undefined;
    let merged = query;
    if (!isEmpty(baseQuery) || !isEmpty(defaultQuery) || !isEmpty(pathQuery)) {
      overriding = { ...pathQuery, ...defaultQuery, ...query };
      merged = { ...baseQuery, ...overriding };
    }
    if (merged && typeof merged === "object" && !Array.isArray(merged)) {
      url.search = stringifyQuery(merged);
      if (baseParams && overriding) {
        const seen = new Set<string>();
        const repeated = new Set<string>();
        for (const key of baseParams.keys()) {
          if (seen.has(key) && !Object.prototype.hasOwnProperty.call(overriding, key)) repeated.add(key);
          seen.add(key);
        }
        if (repeated.size) {
          const result = new URLSearchParams();
          for (const [key, value] of url.searchParams) if (!repeated.has(key)) result.append(key, value);
          for (const [key, value] of baseParams) if (repeated.has(key)) result.append(key, value);
          url.search = result.toString();
        }
      }
    }
    return url.toString();
  }

  protected readonly liftsBaseURLQuery: boolean = false;

  protected baseURLOverridden(): boolean {
    return false;
  }

  protected async buildRequest(options: FinalRequestOptions, retryCount: number) {
    const url = this.buildURL(options.path, options.query, options.defaultBaseURL);
    const timeout = options.timeout ?? this.timeout;
    let body: NonNullable<RequestInit["body"]> | undefined;
    let bodyHeaders: HeadersLike;
    if (options.body !== undefined && options.body !== null) {
      const raw = options.body;
      if (
        ArrayBuffer.isView(raw) ||
        raw instanceof ArrayBuffer ||
        raw instanceof FormData ||
        raw instanceof URLSearchParams ||
        raw instanceof Blob ||
        raw instanceof ReadableStream
      ) {
        body = raw as NonNullable<RequestInit["body"]>;
      } else if (typeof raw === "string" && buildHeaders([options.headers]).values.has("content-type")) {
        body = raw;
      } else if (takesJsonPieces(this.fetch)) {
        // Written while it is sent, so a large request is never also one string.
        body = new JsonPieces(raw) as unknown as NonNullable<RequestInit["body"]>;
        bodyHeaders = { "content-type": "application/json" };
      } else {
        body = JSON.stringify(raw);
        bodyHeaders = { "content-type": "application/json" };
      }
    }
    const headers = buildHeaders([
      this.baseHeaders(options, timeout, retryCount),
      await this.authHeaders(options),
      this.clientOptions.defaultHeaders,
      bodyHeaders,
      options.headers,
    ]);
    this.validateHeaders(headers);
    this.prepareHeaders(headers.values, options);
    const init: RequestInit & { duplex?: "half" } = {
      method: options.method.toUpperCase(),
      headers: headers.values,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(this.fetchOptions ?? {}),
      ...(options.fetchOptions ?? {}),
    };
    return { url, init, timeout };
  }

  protected prepareHeaders(_headers: Headers, _options: FinalRequestOptions): void {}

  protected shouldRetry(response: Response, _options: FinalRequestOptions): boolean {
    const header = response.headers.get("x-should-retry");
    if (header === "true") return true;
    if (header === "false") return false;
    return response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500;
  }

  protected retryDelayMs(retriesRemaining: number, maxRetries: number, headers?: Headers): number {
    let delay: number | undefined;
    const retryAfterMs = headers?.get("retry-after-ms");
    if (retryAfterMs) {
      const value = Number.parseFloat(retryAfterMs);
      if (!Number.isNaN(value)) delay = value;
    }
    const retryAfter = headers?.get("retry-after");
    if (retryAfter && !delay) {
      const seconds = Number.parseFloat(retryAfter);
      delay = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
    }
    if (delay === undefined || !(delay > 0 && delay <= 2 ** 31 - 1)) {
      const attempt = maxRetries - retriesRemaining;
      delay = Math.min(0.5 * 2 ** attempt, 8) * (1 - Math.random() * 0.25) * 1000;
    }
    return delay;
  }

  protected async makeRequest(options: FinalRequestOptions, retriesRemaining: number | null): Promise<RawResponse> {
    const maxRetries = options.maxRetries ?? this.maxRetries;
    const remaining = retriesRemaining ?? maxRetries;
    const { url, timeout, ...built } = await this.buildRequest(options, maxRetries - remaining);
    let init: RequestInit | undefined = built.init;
    if (options.signal?.aborted) throw this.errors.userAbort(options.signal);

    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeout);
    let response: Response | Error;
    try {
      const sending = this.fetch.call(undefined, url, { ...init, signal: controller.signal });
      // Nothing here needs the serialized body while the response is on its way, which can take minutes.
      init = undefined;
      delete (built as { init?: RequestInit }).init;
      response = await sending;
    } catch (error) {
      response = castToError(error);
    } finally {
      clearTimeout(timer);
    }

    if (response instanceof Error) {
      options.signal?.removeEventListener("abort", abort);
      if (options.signal?.aborted) throw this.errors.userAbort(options.signal);
      const isTimeout =
        isAbortError(response) ||
        /timed? ?out/i.test(String(response) + ("cause" in response ? String(response.cause) : ""));
      if (remaining) return this.retryRequest(options, remaining, maxRetries);
      if (isTimeout) throw this.errors.timeout(response);
      throw this.errors.connection(response);
    }

    if (!response.ok) {
      const retry = this.shouldRetry(response, options);
      if (remaining && retry) {
        await response.body?.cancel().catch(() => {});
        options.signal?.removeEventListener("abort", abort);
        return this.retryRequest(options, remaining, maxRetries, response.headers);
      }
      const text = await response.text().catch((error: unknown) => castToError(error).message);
      options.signal?.removeEventListener("abort", abort);
      const json = safeJSON(text);
      throw this.errors.status(response.status, json, json ? undefined : text, response.headers);
    }

    const signal = options.signal;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener("abort", abort);
      if (response.body) abandonedBodies?.unregister(release);
    };
    if (signal && response.body) abandonedBodies?.register(response.body, release, release);
    return { response, options, controller, release };
  }

  private async retryRequest(
    options: FinalRequestOptions,
    retriesRemaining: number,
    maxRetries: number,
    headers?: Headers,
  ): Promise<RawResponse> {
    try {
      await sleep(this.retryDelayMs(retriesRemaining, maxRetries, headers), options.signal);
    } catch {
      throw this.errors.userAbort(options.signal);
    }
    return this.makeRequest(options, retriesRemaining - 1);
  }

  /** The SDKs' default parse: a stream for `stream: true`, JSON for JSON, else text. */
  protected async parseResponse<T>(raw: RawResponse): Promise<T> {
    const { response, options } = raw;
    if (options.stream) return this.streamFrom(raw) as T;
    try {
      return await this.parseBody<T>(response);
    } finally {
      raw.release();
    }
  }

  private async parseBody<T>(response: Response): Promise<T> {
    if (response.status === 204) return null as T;
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mediaType?.includes("application/json") || mediaType?.endsWith("+json")) {
      if (response.headers.get("content-length") === "0") return undefined as T;
      const text = await response.text();
      if (!text) return undefined as T;
      const json = JSON.parse(text) as unknown;
      if (json && typeof json === "object" && !Array.isArray(json)) {
        Object.defineProperty(json, "_request_id", { value: response.headers.get("x-request-id"), enumerable: false });
      }
      return json as T;
    }
    return (await response.text()) as T;
  }

  protected abstract streamFrom(raw: RawResponse): unknown;
}
