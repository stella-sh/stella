import { readEnv } from "@stella/provider-http/env.ts";
import { buildHeaders, type HeadersLike, type NullableHeaders } from "@stella/provider-http/headers.ts";
import { iterSSEMessages } from "@stella/provider-http/sse.ts";
import {
  APIPromise,
  StainlessClient,
  type ErrorFactory,
  type Fetch,
  type FinalRequestOptions,
  type QueryValue,
  type RawResponse,
  type RequestOptions,
} from "@stella/provider-http/stainless.ts";
import {
  AnthropicError,
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
  WorkloadIdentityError,
} from "./errors.ts";
import { federationTokenCache, OAUTH_API_BETA_HEADER, type FederationConfig, type TokenCache } from "./federation.ts";

export const VERSION = "0.129.0";
const DEFAULT_TIMEOUT = 600_000;

export type ClientOptions = {
  apiKey?: string | null | undefined;
  authToken?: string | null | undefined;
  baseURL?: string | null | undefined;
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  fetch?: Fetch | undefined;
  fetchOptions?: RequestInit | undefined;
  defaultHeaders?: HeadersLike;
  defaultQuery?: Record<string, QueryValue> | undefined;
  dangerouslyAllowBrowser?: boolean | undefined;
  config?: FederationConfig | null | undefined;
  webhookKey?: string | null | undefined;
};

type AuthState = { tokenCache: TokenCache | null; baseURL?: string | undefined };
type InternalOptions = ClientOptions & { __auth?: AuthState; __baseURLIsExplicit?: boolean };

const isRunningInBrowser = () => {
  const scope = globalThis as { window?: { document?: unknown }; navigator?: unknown };
  return typeof scope.window !== "undefined" && typeof scope.window.document !== "undefined" && typeof scope.navigator !== "undefined";
};

const errors: ErrorFactory = {
  userAbort: () => new APIUserAbortError(),
  connection: (cause) => new APIConnectionError({ cause }),
  timeout: () => new APIConnectionTimeoutError(),
  status: (status, body, message, headers) => APIError.generate(status, body, message, headers),
};

const MESSAGE_EVENTS = new Set([
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
]);

/** The SSE events of a Messages stream as parsed JSON, the way the SDK's `Stream` yields them. */
export class Stream<Item = unknown> implements AsyncIterable<Item> {
  constructor(
    private readonly iterator: () => AsyncIterator<Item>,
    readonly controller: AbortController,
  ) {}

  static fromSSEResponse<Item>(response: Response, controller: AbortController, release: () => void = () => {}): Stream<Item> {
    let consumed = false;
    async function* iterate(): AsyncGenerator<Item> {
      if (consumed) throw new AnthropicError("Cannot iterate over a consumed stream, use `.tee()` to split the stream.");
      consumed = true;
      if (!response.body) {
        release();
        controller.abort();
        throw new AnthropicError("Attempted to iterate over a response with no body");
      }
      let done = false;
      try {
        for await (const sse of iterSSEMessages(response.body, controller.signal)) {
          if (sse.event === "completion" || (sse.event && MESSAGE_EVENTS.has(sse.event))) {
            yield JSON.parse(sse.data) as Item;
          } else if (sse.event === "error") {
            let body: unknown;
            try {
              body = JSON.parse(sse.data);
            } catch {
              body = undefined;
            }
            throw new APIError(undefined, body as object | undefined, body ? undefined : sse.data, response.headers);
          }
        }
        done = true;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        throw error;
      } finally {
        if (!done) controller.abort();
        release();
      }
    }
    return new Stream(iterate, controller);
  }

  [Symbol.asyncIterator](): AsyncIterator<Item> {
    return this.iterator();
  }
}

const transformOutputFormat = (params: Record<string, unknown>) => {
  if (!params.output_format) return params;
  const outputConfig = params.output_config as Record<string, unknown> | undefined;
  if (outputConfig?.format) {
    throw new AnthropicError(
      "Both output_format and output_config.format were provided. Please use only output_config.format (output_format is deprecated).",
    );
  }
  const { output_format, ...rest } = params;
  return { ...rest, output_config: { ...outputConfig, format: output_format } };
};

const MODEL_NONSTREAMING_TOKENS: Record<string, number> = {
  "claude-opus-4@20250514": 8192,
  "anthropic.claude-opus-4-1-20250805-v1:0": 8192,
  "claude-opus-4-1@20250805": 8192,
};

type MessageParams = Record<string, unknown> & {
  model?: string;
  max_tokens?: number;
  stream?: boolean;
  betas?: readonly string[];
  user_profile_id?: string | null;
  workspace_id?: string | null;
};

class BetaMessages {
  constructor(private readonly client: BaseAnthropic) {}

  create(params: MessageParams, options?: RequestOptions): APIPromise<unknown> {
    const modified = transformOutputFormat(params) as MessageParams;
    const { betas, user_profile_id, workspace_id, ...body } = modified;
    let timeout = options?.timeout ?? this.client.options.timeout;
    if (!body.stream && timeout == null) {
      timeout = this.client.calculateNonstreamingTimeout(
        body.max_tokens ?? 0,
        body.model ? MODEL_NONSTREAMING_TOKENS[body.model] : undefined,
      );
    }
    return this.client.post("/v1/messages?beta=true", {
      body,
      timeout: timeout ?? DEFAULT_TIMEOUT,
      ...options,
      headers: buildHeaders([
        {
          ...(betas?.toString() != null ? { "anthropic-beta": betas.toString() } : undefined),
          ...(user_profile_id != null ? { "anthropic-user-profile-id": user_profile_id } : undefined),
          ...(workspace_id != null ? { "anthropic-workspace-id": workspace_id } : undefined),
        },
        options?.headers,
      ]),
      stream: modified.stream ?? false,
    });
  }
}

export class BaseAnthropic extends StainlessClient {
  apiKey: string | null;
  authToken: string | null;
  readonly options: InternalOptions;
  protected readonly sdkVersion = VERSION;
  protected readonly errors = errors;
  private readonly authState: AuthState;
  private readonly baseURLIsExplicit: boolean;
  private readonly usedTokenCache = new WeakSet<FinalRequestOptions>();
  private readonly refreshedFor401 = new WeakSet<FinalRequestOptions>();

  constructor({ baseURL = readEnv("ANTHROPIC_BASE_URL"), apiKey, authToken, ...rest }: InternalOptions = {}) {
    const resolvedApiKey = apiKey === undefined ? (readEnv("ANTHROPIC_API_KEY") ?? null) : apiKey;
    const resolvedAuthToken = authToken === undefined ? (readEnv("ANTHROPIC_AUTH_TOKEN") ?? null) : authToken;
    const { __auth: inherited, __baseURLIsExplicit, ...opts } = rest;
    const options: InternalOptions = {
      apiKey: resolvedApiKey,
      authToken: resolvedAuthToken,
      ...opts,
      baseURL: baseURL || "https://api.anthropic.com",
    };
    if (!options.dangerouslyAllowBrowser && isRunningInBrowser()) {
      throw new AnthropicError(
        "It looks like you're running in a browser-like environment.\n\nThis is disabled by default, as it risks exposing your secret API credentials to attackers.\nIf you understand the risks and have appropriate mitigations in place,\nyou can set the `dangerouslyAllowBrowser` option to `true`, e.g.,\n\nnew Anthropic({ apiKey, dangerouslyAllowBrowser: true });\n",
      );
    }
    const customHeaders = readEnv("ANTHROPIC_CUSTOM_HEADERS");
    if (customHeaders) {
      const parsed: Record<string, string> = {};
      for (const line of customHeaders.split("\n")) {
        const colon = line.indexOf(":");
        if (colon >= 0) parsed[line.substring(0, colon).trim()] = line.substring(colon + 1).trim();
      }
      options.defaultHeaders = { ...parsed, ...(options.defaultHeaders as Record<string, string> | undefined) };
    }
    const maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(maxRetries)) throw new AnthropicError(`maxRetries must be an integer`);
    if (maxRetries < 0) throw new AnthropicError(`maxRetries must be a positive integer`);
    super({
      baseURL: options.baseURL as string,
      timeout: options.timeout ?? DEFAULT_TIMEOUT,
      maxRetries,
      fetch: options.fetch,
      fetchOptions: options.fetchOptions,
      defaultHeaders: options.defaultHeaders,
      defaultQuery: options.defaultQuery,
    });
    this.options = options;
    this.baseURLIsExplicit = __baseURLIsExplicit ?? !!baseURL;
    this.apiKey = typeof resolvedApiKey === "string" ? resolvedApiKey : null;
    this.authToken = typeof resolvedAuthToken === "string" ? resolvedAuthToken : null;
    if (inherited) {
      this.authState = inherited;
      if (!this.baseURLIsExplicit && inherited.baseURL) this.baseURL = inherited.baseURL;
    } else {
      this.authState = { tokenCache: null };
      if (this.apiKey == null && this.authToken == null && options.config != null) {
        const resolved = federationTokenCache(options.config, this.baseURL, this.fetch, this.getUserAgent());
        this.authState.tokenCache = resolved.cache;
        if (resolved.baseURL) {
          this.authState.baseURL = resolved.baseURL;
          if (!this.baseURLIsExplicit) this.baseURL = resolved.baseURL;
        }
      }
    }
  }

  _shouldResolveDefaultCredentials(): boolean {
    return true;
  }

  getUserAgent(): string {
    return `Anthropic/JS ${VERSION}`;
  }

  withOptions(options: Partial<ClientOptions>): this {
    const overridesAuth = "apiKey" in options || "authToken" in options || "config" in options;
    const Constructor = this.constructor as new (options: InternalOptions) => this;
    return new Constructor({
      ...this.options,
      ...(this.baseURLIsExplicit ? { baseURL: this.baseURL } : {}),
      maxRetries: this.maxRetries,
      timeout: this.timeout,
      fetch: this.fetch,
      fetchOptions: this.fetchOptions,
      apiKey: this.apiKey,
      authToken: this.authToken,
      ...options,
      ...(overridesAuth ? {} : { __auth: this.authState }),
      __baseURLIsExplicit: "baseURL" in options ? true : this.baseURLIsExplicit,
    });
  }

  calculateNonstreamingTimeout(maxTokens: number, maxNonstreamingTokens?: number): number {
    const maxTime = 60 * 60 * 1000;
    const defaultTime = 60 * 10 * 1000;
    const expectedTime = (maxTime * maxTokens) / 128000;
    if (expectedTime > defaultTime || (maxNonstreamingTokens != null && maxTokens > maxNonstreamingTokens)) {
      throw new AnthropicError(
        "Streaming is required for operations that may take longer than 10 minutes. See https://github.com/anthropics/anthropic-sdk-typescript#long-requests for more details",
      );
    }
    return defaultTime;
  }

  protected override baseURLOverridden(): boolean {
    return this.baseURL !== "https://api.anthropic.com";
  }

  protected baseHeaders(_options: FinalRequestOptions, timeout: number, retryCount: number): HeadersLike {
    return {
      Accept: "application/json",
      "User-Agent": this.getUserAgent(),
      "X-Stainless-Retry-Count": String(retryCount),
      "X-Stainless-Timeout": String(Math.trunc(timeout / 1000)),
      ...this.platformHeaders(),
      ...(this.options.dangerouslyAllowBrowser ? { "anthropic-dangerous-direct-browser-access": "true" } : undefined),
      "anthropic-version": "2023-06-01",
    };
  }

  protected async authHeaders(options: FinalRequestOptions): Promise<HeadersLike> {
    if (this.authState.tokenCache && this.apiKey == null) {
      const token = await this.authState.tokenCache.getToken();
      this.usedTokenCache.add(options);
      return { Authorization: `Bearer ${token}` };
    }
    return buildHeaders([
      this.apiKey == null ? undefined : { "X-Api-Key": this.apiKey },
      this.authToken == null ? undefined : { Authorization: `Bearer ${this.authToken}` },
    ]);
  }

  protected validateHeaders({ values, nulls }: NullableHeaders): void {
    if (values.get("x-api-key") || values.get("authorization")) return;
    if (this.authState.tokenCache) return;
    if (nulls.has("x-api-key") || nulls.has("authorization")) return;
    throw new Error(
      'Could not resolve authentication method. Expected one of apiKey, authToken, credentials, config, or profile to be set. Or for one of the "X-Api-Key" or "Authorization" headers to be explicitly omitted',
    );
  }

  protected override prepareHeaders(headers: Headers): void {
    if (!this.authState.tokenCache || this.apiKey != null) return;
    const existing = headers
      .get("anthropic-beta")
      ?.split(",")
      .map((value) => value.trim());
    if (!existing?.includes(OAUTH_API_BETA_HEADER)) {
      headers.set("anthropic-beta", [...(existing ?? []), OAUTH_API_BETA_HEADER].join(","));
    }
  }

  protected override shouldRetry(response: Response, options: FinalRequestOptions): boolean {
    if (
      response.status === 401 &&
      this.authState.tokenCache &&
      this.usedTokenCache.has(options) &&
      !this.refreshedFor401.has(options)
    ) {
      this.refreshedFor401.add(options);
      this.authState.tokenCache.invalidate();
      return true;
    }
    return super.shouldRetry(response, options);
  }

  protected streamFrom(raw: RawResponse): unknown {
    return Stream.fromSSEResponse(raw.response, raw.controller, raw.release);
  }
}

export class Anthropic extends BaseAnthropic {
  static Anthropic = this;
  static DEFAULT_TIMEOUT = DEFAULT_TIMEOUT;
  static AnthropicError = AnthropicError;
  static APIError = APIError;
  static APIConnectionError = APIConnectionError;
  static APIConnectionTimeoutError = APIConnectionTimeoutError;
  static APIUserAbortError = APIUserAbortError;
  static NotFoundError = NotFoundError;
  static ConflictError = ConflictError;
  static RateLimitError = RateLimitError;
  static BadRequestError = BadRequestError;
  static AuthenticationError = AuthenticationError;
  static InternalServerError = InternalServerError;
  static PermissionDeniedError = PermissionDeniedError;
  static UnprocessableEntityError = UnprocessableEntityError;

  readonly beta = { messages: new BetaMessages(this) };
}

export declare namespace Anthropic {
  export type RequestOptions = import("@stella/provider-http/stainless.ts").RequestOptions;
}

export default Anthropic;
export {
  AnthropicError,
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIPromise,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
  WorkloadIdentityError,
};
