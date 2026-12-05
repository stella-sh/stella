import { processLike, readEnv } from "@stella/provider-http/env.ts";
import { GoogleAuth, type GoogleAuthOptions } from "./auth.ts";
import { generateContentRequest, generateContentResponse, type ConverterContext } from "./converters.ts";
import type * as Types from "./types.ts";

export * from "./types.ts";

const SDK_VERSION = "3.6.1";
const GOOGLE_AI_API_DEFAULT_VERSION = "v1";
const VERTEX_AI_API_DEFAULT_VERSION = "v1beta1";
const VERTEX_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const MULTI_REGIONAL_LOCATIONS = new Set(["us", "eu"]);

export enum ResourceScope {
  COLLECTION = "COLLECTION",
}

export enum FinishReason {
  FINISH_REASON_UNSPECIFIED = "FINISH_REASON_UNSPECIFIED",
  STOP = "STOP",
  MAX_TOKENS = "MAX_TOKENS",
  SAFETY = "SAFETY",
  RECITATION = "RECITATION",
  LANGUAGE = "LANGUAGE",
  OTHER = "OTHER",
  BLOCKLIST = "BLOCKLIST",
  PROHIBITED_CONTENT = "PROHIBITED_CONTENT",
  SPII = "SPII",
  MALFORMED_FUNCTION_CALL = "MALFORMED_FUNCTION_CALL",
  IMAGE_SAFETY = "IMAGE_SAFETY",
  IMAGE_PROHIBITED_CONTENT = "IMAGE_PROHIBITED_CONTENT",
  IMAGE_OTHER = "IMAGE_OTHER",
  NO_IMAGE = "NO_IMAGE",
  IMAGE_RECITATION = "IMAGE_RECITATION",
  UNEXPECTED_TOOL_CALL = "UNEXPECTED_TOOL_CALL",
  TOO_MANY_TOOL_CALLS = "TOO_MANY_TOOL_CALLS",
  MISSING_THOUGHT_SIGNATURE = "MISSING_THOUGHT_SIGNATURE",
  MALFORMED_RESPONSE = "MALFORMED_RESPONSE",
  ESCALATION = "ESCALATION",
  PUP_LIMITED_DISABLED = "PUP_LIMITED_DISABLED",
  CONTINUATION = "CONTINUATION",
  MODEL_ARMOR = "MODEL_ARMOR",
}

export enum FunctionCallingConfigMode {
  MODE_UNSPECIFIED = "MODE_UNSPECIFIED",
  AUTO = "AUTO",
  ANY = "ANY",
  NONE = "NONE",
  VALIDATED = "VALIDATED",
}

export enum ThinkingLevel {
  THINKING_LEVEL_UNSPECIFIED = "THINKING_LEVEL_UNSPECIFIED",
  MINIMAL = "MINIMAL",
  LOW = "LOW",
  MEDIUM = "MEDIUM",
  HIGH = "HIGH",
  XHIGH = "XHIGH",
}

export enum Type {
  TYPE_UNSPECIFIED = "TYPE_UNSPECIFIED",
  STRING = "STRING",
  NUMBER = "NUMBER",
  INTEGER = "INTEGER",
  BOOLEAN = "BOOLEAN",
  ARRAY = "ARRAY",
  OBJECT = "OBJECT",
  NULL = "NULL",
}

export class ApiError extends Error {
  status: number;

  constructor(options: { message: string; status: number }) {
    super(options.message);
    this.name = "ApiError";
    this.status = options.status;
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

export class GenerateContentResponse {
  sdkHttpResponse?: { headers?: Record<string, string> };
  candidates?: Types.Candidate[];
  createTime?: string;
  modelVersion?: string;
  promptFeedback?: Types.GenerateContentResponsePromptFeedback;
  responseId?: string;
  usageMetadata?: Types.GenerateContentResponseUsageMetadata;
  modelStatus?: unknown;

  get text(): string | undefined {
    const parts = this.candidates?.[0]?.content?.parts;
    if (parts?.length === 0) return undefined;
    let text = "";
    let any = false;
    for (const part of parts ?? []) {
      if (typeof part.text !== "string" || part.thought === true) continue;
      any = true;
      text += part.text;
    }
    return any ? text : undefined;
  }

  get functionCalls(): Types.FunctionCall[] | undefined {
    const calls = (this.candidates?.[0]?.content?.parts ?? []).flatMap((part) => (part.functionCall ? [part.functionCall] : []));
    return calls.length === 0 ? undefined : calls;
  }
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type HttpOptions = {
  baseUrl?: string;
  baseUrlResourceScope?: ResourceScope;
  apiVersion?: string;
  headers?: Record<string, string>;
  timeout?: number;
  fetch?: Fetch;
  extraBody?: Record<string, unknown>;
};

export type GoogleGenAIOptions = {
  vertexai?: boolean;
  enterprise?: boolean;
  apiKey?: string;
  project?: string;
  location?: string;
  apiVersion?: string;
  googleAuthOptions?: GoogleAuthOptions;
  httpOptions?: HttpOptions;
};

const stringToBoolean = (value: string | undefined) => value !== undefined && value.toLowerCase() === "true";

const resolveCloudFlag = (options: GoogleGenAIOptions): boolean => {
  if (options.enterprise !== undefined || options.vertexai !== undefined) {
    if (options.enterprise !== undefined && options.vertexai !== undefined && options.enterprise !== options.vertexai) {
      throw new Error("enterprise and vertexAI flags have conflicting values, please set enterprise value only.");
    }
    return (options.enterprise ?? options.vertexai) as boolean;
  }
  const enterprise = readEnv("GOOGLE_GENAI_USE_ENTERPRISE");
  if (enterprise !== undefined) return stringToBoolean(enterprise);
  const vertex = readEnv("GOOGLE_GENAI_USE_VERTEXAI");
  if (vertex !== undefined) return stringToBoolean(vertex);
  return false;
};

const apiKeyFromEnv = () => readEnv("GOOGLE_API_KEY") || readEnv("GEMINI_API_KEY") || undefined;

/** The `gl-node/…` label: the Node build's `process.version`, or `web` where the SDK would load its web build. */
const runtimeLabel = () => {
  const navigatorAgent = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
  const proc = processLike();
  return `gl-node/${navigatorAgent === "Cloudflare-Workers" || !proc?.version ? "web" : proc.version}`;
};

/** patchHttpOptions: a JSON copy of the base with each request option laid over it (objects merged one level). */
const patchHttpOptions = (base: HttpOptions, patch: HttpOptions): HttpOptions => {
  const patched = JSON.parse(JSON.stringify(base)) as HttpOptions & Record<string, unknown>;
  if (base.fetch) patched.fetch = base.fetch;
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === "object") {
      patched[key] = { ...(patched[key] as object | undefined), ...value };
    } else if (value !== undefined) {
      patched[key] = value;
    }
  }
  return patched;
};

class ApiClient {
  readonly vertexai: boolean;
  project: string | undefined;
  location: string | undefined;
  readonly apiKey: string | undefined;
  readonly httpOptions: HttpOptions;
  private readonly googleAuth?: GoogleAuth;

  constructor(options: {
    vertexai: boolean;
    project?: string | undefined;
    location?: string | undefined;
    apiKey?: string | undefined;
    apiVersion?: string | undefined;
    httpOptions?: HttpOptions | undefined;
    googleAuthOptions?: GoogleAuthOptions | undefined;
  }) {
    this.vertexai = options.vertexai;
    this.project = options.project;
    this.location = options.location;
    this.apiKey = options.apiKey;
    const customBaseUrl = options.httpOptions?.baseUrl;
    const init: HttpOptions = {};
    if (this.vertexai) {
      if (!this.location && !this.apiKey && !customBaseUrl) this.location = "global";
      const sufficient = (this.project && this.location) || this.apiKey;
      if (!sufficient && !customBaseUrl) {
        throw new Error("Authentication is not set up. Please provide either a project and location, or an API key, or a custom base URL.");
      }
      const constructorAuth = (options.project && options.location) || !!options.apiKey;
      if (customBaseUrl && !constructorAuth) {
        init.baseUrl = customBaseUrl;
        this.project = undefined;
        this.location = undefined;
      } else if ((this.apiKey && !this.project) || this.location === "global") {
        init.baseUrl = "https://aiplatform.googleapis.com/";
      } else if (this.project && this.location && MULTI_REGIONAL_LOCATIONS.has(this.location)) {
        init.baseUrl = `https://aiplatform.${this.location}.rep.googleapis.com/`;
      } else if (this.project && this.location) {
        init.baseUrl = `https://${this.location}-aiplatform.googleapis.com/`;
      }
      init.apiVersion = options.apiVersion ?? VERTEX_AI_API_DEFAULT_VERSION;
    } else {
      if (!this.apiKey) console.warn("API key should be set when using the Gemini API.");
      init.apiVersion = options.apiVersion ?? GOOGLE_AI_API_DEFAULT_VERSION;
      init.baseUrl = "https://generativelanguage.googleapis.com/";
    }
    init.headers = this.defaultHeaders();
    this.httpOptions = options.httpOptions ? patchHttpOptions(init, options.httpOptions) : init;
    if (this.apiKey === undefined) {
      const auth = { ...options.googleAuthOptions };
      if (!auth.scopes) {
        auth.scopes = [VERTEX_SCOPE];
      } else if (
        (typeof auth.scopes === "string" && auth.scopes !== VERTEX_SCOPE) ||
        (Array.isArray(auth.scopes) && auth.scopes.indexOf(VERTEX_SCOPE) < 0)
      ) {
        throw new Error(`Invalid auth scopes. Scopes must include: ${VERTEX_SCOPE}`);
      }
      this.googleAuth = new GoogleAuth(auth);
    }
  }

  get converterContext(): ConverterContext {
    return { vertex: this.vertexai, project: this.project, location: this.location };
  }

  defaultHeaders(): Record<string, string> {
    const label = `google-genai-sdk/${SDK_VERSION} ${runtimeLabel()}`;
    return { "User-Agent": label, "x-goog-api-client": label, "Content-Type": "application/json" };
  }

  private requestUrl(httpOptions: HttpOptions, path: string, method: string): URL {
    if (httpOptions.baseUrl === undefined || httpOptions.apiVersion === undefined) {
      throw new Error("HTTP options are not correctly set.");
    }
    const baseUrl = httpOptions.baseUrl.endsWith("/") ? httpOptions.baseUrl.slice(0, -1) : httpOptions.baseUrl;
    const elements = [baseUrl];
    if (httpOptions.apiVersion !== "") elements.push(httpOptions.apiVersion);
    const prependProject =
      !(httpOptions.baseUrl && httpOptions.baseUrlResourceScope === ResourceScope.COLLECTION) &&
      this.vertexai &&
      !!this.project &&
      !!this.location &&
      !path.startsWith("projects/") &&
      !(method === "GET" && path.startsWith("publishers/google/models"));
    if (prependProject) elements.push(`projects/${this.project}/locations/${this.location}`);
    if (path !== "") elements.push(path);
    return new URL(elements.join("/"));
  }

  private async headers(httpOptions: HttpOptions, url: string): Promise<Headers> {
    const headers = new Headers();
    for (const [key, value] of Object.entries(httpOptions.headers ?? {})) headers.append(key, value);
    if (httpOptions.timeout && httpOptions.timeout > 0) {
      headers.append("X-Server-Timeout", String(Math.ceil(httpOptions.timeout / 1000)));
    }
    if (this.apiKey !== undefined) {
      if (this.apiKey.startsWith("auth_tokens/")) throw new Error("Ephemeral tokens are only supported by the live API.");
      if (headers.get("x-goog-api-key") === null) headers.append("x-goog-api-key", this.apiKey);
      return headers;
    }
    if (!this.googleAuth) throw new Error("Trying to set google-auth headers but googleAuth is unset");
    for (const [key, value] of await this.googleAuth.getRequestHeaders(url)) {
      if (headers.get(key) === null) headers.append(key, value);
    }
    return headers;
  }

  async requestStream(request: {
    path: string;
    body: string;
    httpOptions?: HttpOptions | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<AsyncGenerator<{ headers: Record<string, string>; json: () => Promise<unknown> }>> {
    const httpOptions = request.httpOptions ? patchHttpOptions(this.httpOptions, request.httpOptions) : this.httpOptions;
    const url = this.requestUrl(httpOptions, request.path, "POST");
    if (url.searchParams.get("alt") !== "sse") url.searchParams.set("alt", "sse");
    const urlString = url.toString();
    const body = httpOptions.extraBody && Object.keys(httpOptions.extraBody).length > 0 ? mergeExtraBody(request.body, httpOptions.extraBody) : request.body;
    const headers = await this.headers(httpOptions, urlString);
    const fetchImpl = httpOptions.fetch ?? fetch;
    const timeout = httpOptions.timeout;
    const callerSignal = request.abortSignal;
    let signal: AbortSignal | undefined;
    if ((timeout && timeout > 0) || callerSignal) {
      const controller = new AbortController();
      if (timeout && timeout > 0) {
        const timer = setTimeout(() => controller.abort(), timeout);
        (timer as { unref?: () => void }).unref?.();
      }
      if (callerSignal?.aborted) controller.abort();
      else callerSignal?.addEventListener("abort", () => controller.abort());
      signal = controller.signal;
    }
    let response: Response;
    try {
      response = await fetchImpl(urlString, { body, headers, method: "POST", signal });
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error(`exception ${error} sending request`, { cause: error });
    }
    await throwErrorIfNotOK(response);
    return processStreamResponse(response);
  }
}

const mergeExtraBody = (body: string, extra: Record<string, unknown>): string => {
  const merged = JSON.parse(body) as Record<string, unknown>;
  const deepMerge = (target: Record<string, any>, source: Record<string, any>) => {
    for (const [key, value] of Object.entries(source)) {
      if (value && typeof value === "object" && !Array.isArray(value) && target[key] && typeof target[key] === "object" && !Array.isArray(target[key])) {
        deepMerge(target[key], value);
      } else {
        target[key] = value;
      }
    }
  };
  deepMerge(merged, extra);
  return JSON.stringify(merged);
};

const throwIfStreamErrorChunk = (text: string) => {
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    return;
  }
  if (json !== null && typeof json === "object" && "error" in json && json.error !== null && typeof json.error === "object") {
    const { status, code } = json.error;
    if (typeof code === "number" && code >= 400 && code < 600) {
      throw new ApiError({ message: `got status: ${status}. ${JSON.stringify(json)}`, status: code });
    }
  }
};

const throwErrorIfNotOK = async (response: Response) => {
  if (response.ok) return;
  const status = response.status;
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : { error: { message: await response.text(), code: response.status, status: response.statusText } };
  const message = JSON.stringify(body);
  if (status >= 400 && status < 600) throw new ApiError({ message, status });
  throw new Error(message);
};

const DELIMITERS = ["\n\n", "\r\r", "\r\n\r\n"];

async function* processStreamResponse(response: Response): AsyncGenerator<{ headers: Record<string, string>; json: () => Promise<unknown> }> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Response body is empty");
  const decoder = new TextDecoder("utf-8");
  const headers = Object.fromEntries(response.headers.entries());
  try {
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (buffer.trim().length > 0) throw new Error("Incomplete JSON segment at the end");
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      throwIfStreamErrorChunk(chunk);
      buffer += chunk;
      for (;;) {
        let index = -1;
        let length = 0;
        for (const delimiter of DELIMITERS) {
          const at = buffer.indexOf(delimiter);
          if (at !== -1 && (index === -1 || at < index)) {
            index = at;
            length = delimiter.length;
          }
        }
        if (index === -1) break;
        const event = buffer.substring(0, index).trim();
        buffer = buffer.substring(index + length);
        if (!event.startsWith("data:")) continue;
        const data = event.substring("data:".length).trim();
        throwIfStreamErrorChunk(data);
        const part = new Response(data, { headers: response.headers, status: response.status, statusText: response.statusText });
        yield { headers, json: () => part.json() };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const shouldDisableAfc = (config: Types.GenerateContentConfig | undefined) => {
  if (config?.automaticFunctionCalling?.disable) return true;
  if (!(config?.tools ?? []).some(isCallableTool)) return true;
  const maxCalls = config?.automaticFunctionCalling?.maximumRemoteCalls;
  if ((maxCalls && (maxCalls < 0 || !Number.isInteger(maxCalls))) || maxCalls == 0) {
    console.warn(
      "Invalid maximumRemoteCalls value provided for automatic function calling. Disabled automatic function calling. Please provide a valid integer value greater than 0. maximumRemoteCalls provided:",
      maxCalls,
    );
    return true;
  }
  return false;
};

const isCallableTool = (tool: unknown) =>
  typeof tool === "object" && tool !== null && "callTool" in tool && typeof (tool as { callTool?: unknown }).callTool === "function";

export class Models {
  constructor(private readonly apiClient: ApiClient) {}

  /**
   * Streams one generateContent call. Automatic function calling with callable tools and the SDK's
   * automatic continuation (extra requests that resume a stream) are not part of Stella's surface.
   */
  generateContentStream = async (params: Types.GenerateContentParameters): Promise<AsyncGenerator<GenerateContentResponse>> => {
    const config = params.config;
    if (config?.responseSchema && !config.responseJsonSchema && Object.keys(config.responseSchema).includes("$schema")) {
      config.responseJsonSchema = config.responseSchema;
      delete config.responseSchema;
    }
    if (!shouldDisableAfc(config)) {
      throw new Error("Automatic function calling with callable tools is not supported by Stella's Google GenAI client.");
    }
    const continuation = config?.automaticContinuation == null ? true : Boolean(config.automaticContinuation);
    if (continuation) {
      throw new Error("Automatic continuation is not supported by Stella's Google GenAI client; set config.automaticContinuation to false.");
    }
    const context = this.apiClient.converterContext;
    const { model, body } = generateContentRequest(context, params as unknown as Record<string, unknown>);
    const stream = await this.apiClient.requestStream({
      path: `${model}:streamGenerateContent?alt=sse`,
      body: JSON.stringify(body),
      httpOptions: config?.httpOptions,
      abortSignal: config?.abortSignal,
    });
    return (async function* () {
      for await (const chunk of stream) {
        const converted = generateContentResponse(context, (await chunk.json()) as Record<string, unknown>);
        converted.sdkHttpResponse = { headers: chunk.headers };
        yield Object.assign(new GenerateContentResponse(), converted);
      }
    })();
  };
}

export class GoogleGenAI {
  readonly vertexai: boolean;
  readonly apiKey: string | undefined;
  readonly project: string | undefined;
  readonly location: string | undefined;
  readonly apiVersion: string | undefined;
  readonly models: Models;
  protected readonly apiClient: ApiClient;

  constructor(options: GoogleGenAIOptions = {}) {
    this.vertexai = resolveCloudFlag(options);
    if ((options.project || options.location) && !this.vertexai) {
      throw new Error("Project and location are not supported for Gemini API backend.");
    }
    const envApiKey = apiKeyFromEnv();
    const envProject = readEnv("GOOGLE_CLOUD_PROJECT");
    const envLocation = readEnv("GOOGLE_CLOUD_LOCATION");
    let apiKey = options.apiKey ?? envApiKey;
    let project = options.project ?? envProject;
    let location = options.location ?? envLocation;
    if (!this.vertexai && !apiKey) console.warn("API key should be set when using the Gemini API.");
    if (this.vertexai) {
      if (options.googleAuthOptions?.credentials) {
        apiKey = undefined;
      }
      if (!options.project && !options.location && (envProject || envLocation) && options.apiKey) {
        project = undefined;
        location = undefined;
      } else if ((options.project || options.location) && !options.apiKey && envApiKey) {
        apiKey = undefined;
      } else if (!options.project && !options.location && !options.apiKey && (envProject || envLocation) && envApiKey) {
        apiKey = undefined;
      }
      if (!location && !apiKey) location = "global";
    }
    const baseUrl = options.httpOptions?.baseUrl || (this.vertexai ? readEnv("GOOGLE_VERTEX_BASE_URL") : readEnv("GOOGLE_GEMINI_BASE_URL"));
    if (baseUrl) {
      if (options.httpOptions) options.httpOptions.baseUrl = baseUrl;
      else options.httpOptions = { baseUrl };
    }
    const envApiVersion = readEnv("GOOGLE_GENAI_API_VERSION") || undefined;
    const resolvedEnvApiVersion = envApiVersion === "beta" ? (this.vertexai ? "v1beta1" : "v1beta") : envApiVersion;
    this.apiVersion = options.apiVersion ?? (options.httpOptions?.apiVersion !== undefined ? undefined : resolvedEnvApiVersion);
    this.apiKey = apiKey;
    this.project = project;
    this.location = location;
    this.apiClient = new ApiClient({
      vertexai: this.vertexai,
      project,
      location,
      apiKey,
      apiVersion: this.apiVersion,
      httpOptions: options.httpOptions,
      googleAuthOptions: options.googleAuthOptions,
    });
    this.models = new Models(this.apiClient);
  }
}
