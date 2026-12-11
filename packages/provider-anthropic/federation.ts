import { AnthropicError, WorkloadIdentityError } from "./errors.ts";
import type { Fetch } from "@stella/provider-http/stainless.ts";

/** The `config` pi-ai passes for workload identity federation (the only config shape it builds). */
export type FederationConfig = {
  organization_id: string;
  workspace_id?: string | undefined;
  base_url?: string | undefined;
  authentication: {
    type: "oidc_federation";
    federation_rule_id: string;
    service_account_id?: string | undefined;
    identity_token: { source: "file"; path: string } | { source: "value"; value: string };
  };
};

export const OAUTH_API_BETA_HEADER = "oauth-2025-04-20";
const FEDERATION_BETA_HEADER = "oidc-federation-2026-04-01";
const TOKEN_ENDPOINT = "/v1/oauth/token";
const ADVISORY_REFRESH_SECONDS = 120;
const MANDATORY_REFRESH_SECONDS = 30;
const ADVISORY_BACKOFF_SECONDS = 5;
const MAX_TOKEN_RESPONSE_BYTES = 1 << 20;
const MAX_ERROR_BODY_CHARS = 2000;
const SAFE_ERROR_KEYS = new Set(["error", "error_description", "error_uri"]);

const nowSeconds = () => Math.floor(Date.now() / 1000);

const redactSensitive = (body: unknown): unknown => {
  if (body == null) return body;
  if (typeof body === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      if (body.length <= MAX_ERROR_BODY_CHARS) return body;
      return `${body.slice(0, MAX_ERROR_BODY_CHARS)}... <${body.length - MAX_ERROR_BODY_CHARS} more chars>`;
    }
    return JSON.stringify(redactSensitive(parsed));
  }
  if (typeof body === "object" && !Array.isArray(body)) {
    return Object.fromEntries(Object.entries(body).filter(([key]) => SAFE_ERROR_KEYS.has(key)));
  }
  return null;
};

const readLimitedText = async (response: Response): Promise<string> => {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (received + value.length > MAX_TOKEN_RESPONSE_BYTES) {
      const remaining = MAX_TOKEN_RESPONSE_BYTES - received;
      if (remaining > 0) chunks.push(value.subarray(0, remaining));
      await reader.cancel();
      break;
    }
    chunks.push(value);
    received += value.length;
  }
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8").decode(bytes);
};

const requireSecureTokenEndpoint = (baseURL: string) => {
  if (!baseURL) return;
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch (error) {
    throw new WorkloadIdentityError(`Invalid token endpoint base URL "${baseURL}": ${error}`);
  }
  if (url.protocol === "https:") return;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (url.protocol === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "::1")) return;
  throw new WorkloadIdentityError(`Refusing to send credential over non-https token endpoint "${baseURL}"`);
};

const identityToken = (source: FederationConfig["authentication"]["identity_token"]): (() => Promise<string>) => {
  if (source.source === "value") {
    if (!source.value) throw new AnthropicError("Identity token value is empty");
    return async () => source.value;
  }
  const path = source.path;
  if (!path) throw new AnthropicError("Identity token file path is empty");
  return async () => {
    const { readFile } = await import("node:fs/promises");
    let content: string;
    try {
      content = await readFile(path, "utf-8");
    } catch (error) {
      throw new AnthropicError(`Failed to read identity token file at ${path}: ${error}`);
    }
    const token = content.trim();
    if (!token) throw new AnthropicError(`Identity token file at ${path} is empty`);
    return token;
  };
};

type Token = { token: string; expiresAt: number | null };

const federationProvider = (config: FederationConfig, baseURL: string, fetchImpl: Fetch, userAgent: string) => {
  const readToken = identityToken(config.authentication.identity_token);
  return async (): Promise<Token> => {
    requireSecureTokenEndpoint(baseURL);
    const jwt = await readToken();
    if (jwt.length > 16 * 1024) {
      throw new WorkloadIdentityError(`Identity token is ${Math.ceil(jwt.length / 1024)} KiB, exceeds the 16 KiB assertion limit`);
    }
    const body: Record<string, string> = {
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
      federation_rule_id: config.authentication.federation_rule_id,
      organization_id: config.organization_id,
    };
    if (config.authentication.service_account_id) body.service_account_id = config.authentication.service_account_id;
    if (config.workspace_id) body.workspace_id = config.workspace_id;
    const url = `${baseURL}${TOKEN_ENDPOINT}`;
    let response: Response;
    try {
      response = await fetchImpl.call(undefined, url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "anthropic-beta": `${OAUTH_API_BETA_HEADER},${FEDERATION_BETA_HEADER}`,
          "User-Agent": userAgent,
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw new WorkloadIdentityError(`Failed to reach token endpoint ${url}: ${error}`);
    }
    const requestId = response.headers.get("Request-Id");
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const redacted = redactSensitive(text);
      let hint = "";
      if (response.status === 401) {
        const middle = config.workspace_id
          ? ""
          : "If your federation rule is scoped to multiple workspaces, set the ANTHROPIC_WORKSPACE_ID environment variable, the 'workspace_id' config key, or the `workspaceId` option. ";
        hint = ` Ensure your federation rule matches your identity token. ${middle}View your authentication events in the Workload identity page of Claude Console for more details.`;
      }
      throw new WorkloadIdentityError(
        `Token exchange failed with status ${response.status}${requestId ? ` (request-id ${requestId})` : ""}: ${redacted}${hint}`,
        response.status,
        redacted,
        requestId,
      );
    }
    const text = await readLimitedText(response);
    let data: { access_token?: string; expires_in?: unknown; token_type?: string };
    try {
      data = JSON.parse(text);
    } catch {
      throw new WorkloadIdentityError(`Token endpoint returned non-JSON response (status ${response.status})`, response.status, redactSensitive(text), requestId);
    }
    if (!data.access_token) {
      throw new WorkloadIdentityError(`Token endpoint response missing access_token: ${JSON.stringify(redactSensitive(data))}`, response.status, redactSensitive(data), requestId);
    }
    if (data.token_type && data.token_type.toLowerCase() !== "bearer") {
      throw new WorkloadIdentityError(`Token endpoint response: unsupported token_type "${data.token_type}" (want Bearer)`, response.status, redactSensitive(data), requestId);
    }
    const expiresIn = Number(data.expires_in);
    if (!Number.isFinite(expiresIn)) {
      throw new WorkloadIdentityError(`Token endpoint response missing required fields: ${JSON.stringify(redactSensitive(data))}`, response.status, redactSensitive(data), requestId);
    }
    return { token: data.access_token, expiresAt: nowSeconds() + expiresIn };
  };
};

export class TokenCache {
  private cached: Token | null = null;
  private pending: Promise<Token> | null = null;
  private forceNext = false;
  private lastAdvisoryError = 0;

  constructor(private readonly provider: () => Promise<Token>) {}

  async getToken(): Promise<string> {
    const force = this.forceNext;
    this.forceNext = false;
    const cached = this.cached;
    if (force || cached == null) return (await this.refresh(force)).token;
    if (cached.expiresAt == null) return cached.token;
    const remaining = cached.expiresAt - nowSeconds();
    if (remaining > ADVISORY_REFRESH_SECONDS) return cached.token;
    if (remaining > MANDATORY_REFRESH_SECONDS) {
      if (!this.pending && nowSeconds() - this.lastAdvisoryError >= ADVISORY_BACKOFF_SECONDS) {
        this.load().catch(() => {
          this.lastAdvisoryError = nowSeconds();
        });
      }
      return cached.token;
    }
    return (await this.refresh()).token;
  }

  invalidate(): void {
    this.cached = null;
    this.forceNext = true;
  }

  private refresh(force = false): Promise<Token> {
    if (this.pending && !force) return this.pending;
    return this.load();
  }

  private load(): Promise<Token> {
    this.pending = this.provider().then(
      (token) => {
        this.cached = token;
        this.pending = null;
        return token;
      },
      (error: unknown) => {
        this.pending = null;
        throw error;
      },
    );
    return this.pending;
  }
}

export const federationTokenCache = (config: FederationConfig, baseURL: string, fetchImpl: Fetch, userAgent: string) => {
  if (config.authentication?.type !== "oidc_federation") {
    throw new WorkloadIdentityError(`authentication.type "${(config.authentication as { type?: string })?.type}" is not a known authentication type`);
  }
  const effectiveBaseURL = (config.base_url || baseURL).replace(/\/+$/, "");
  return {
    cache: new TokenCache(federationProvider(config, effectiveBaseURL, fetchImpl, userAgent)),
    baseURL: config.base_url ? config.base_url.replace(/\/+$/, "") : undefined,
  };
};
