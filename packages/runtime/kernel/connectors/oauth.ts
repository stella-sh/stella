import { serverNow } from "@stella/contracts/server-clock";
import http from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { URL } from "node:url";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { acquireAbortLatch } from "../agent-core/abort-bridge.js";
import {
  forkTimeoutFiber,
  runConnectorEffect,
  tryConnectorOp,
} from "./effect-runtime.js";
import {
  thisConnectorCredentialProcess,
  type ConnectorRemoval,
  type ConnectorTokenPayload,
} from "@stella/node-shared/connectors/token-store.js";
import { sleep } from "@stella/node-shared/shared/effect-timers.js";
import { steadyNow } from "@stella/contracts/server-clock";
import { ConnectorAuthError } from "./mcp-http-session.js";
import {
  SIGN_IN_PAGE_HEADERS,
  signInErrorHtml,
  signInSuccessHtml,
} from "@stella/contracts/sign-in-page";

export type { ConnectorTokenPayload } from "@stella/node-shared/connectors/token-store.js";

import {
  ConnectorCredentialUpgradeRequiredError,
  connectorCredentialStore,
  createConnectorTokenStoreBroker,
  hasConnectorTokenStoreBroker,
  setConnectorTokenStoreBroker,
  type BrokeredConnectorToken,
  type ConnectorTokenStoreBroker,
} from "./token-store-broker.js";

export {
  ConnectorCredentialUpgradeRequiredError,
  createConnectorTokenStoreBroker,
  hasConnectorTokenStoreBroker,
  setConnectorTokenStoreBroker,
  type ConnectorTokenStoreBroker,
};

type OAuthProviderErrorLike = Error & {
  providerError?: string;
  providerErrorDescription?: string;
};

type DeviceAuthorizationResponse = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
};

type AuthorizationServerMetadata = {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
};

export type ConnectorOAuthCallbackWaiter = (args: {
  state: string;
  redirectUri: string;
  callbackId?: string;
  signal?: AbortSignal;
}) => Promise<{
  waitForCallback?: Promise<ConnectorOAuthCallbackResult>;
  waitForCode: Promise<string>;
}>;

export type ConnectorOAuthCallbackResult = {
  state: string;
  code?: string;
  accessToken?: string;
  expiresIn?: number;
  scope?: string;
};

export type PreregisteredConnectorOAuthTokenAuth = "body" | "basic";
export type PreregisteredConnectorOAuthResponseType = "code" | "token";

const DISCOVERY_TIMEOUT_MS = 5_000;
const OAUTH_DISCOVERY_HEADER = "MCP-Protocol-Version";
const OAUTH_DISCOVERY_VERSION = "2024-11-05";
export const saveConnectorTokenPayload = async (
  stellaAppDir: string,
  tokenKey: string,
  payload: ConnectorTokenPayload,
) => {
  await connectorCredentialStore(stellaAppDir).save(tokenKey, payload, { kind: "sign-in" });
};

const loadConnectorTokenEntry = (
  stellaAppDir: string,
  tokenKey: string,
): Promise<BrokeredConnectorToken> => connectorCredentialStore(stellaAppDir).load(tokenKey);

/**
 * Registers `tokenKey` with the credential authority as used by a connector
 * being added and not yet in the configuration, so a removal in any process
 * keeps the key until the returned release runs (or this process exits).
 */
export const claimConnectorTokenReference = async (
  stellaAppDir: string,
  tokenKey?: string,
): Promise<() => Promise<void>> => {
  if (!tokenKey) return async () => undefined;
  const store = connectorCredentialStore(stellaAppDir);
  const claimId = await store.claim(tokenKey, thisConnectorCredentialProcess());
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await store.releaseClaim(claimId);
  };
};

/** Removes connector `id` and the credentials nothing else uses, as one step of the credential authority. */
export const removeConnectorWithCredentials = (
  stellaAppDir: string,
  id: string,
): Promise<ConnectorRemoval> => connectorCredentialStore(stellaAppDir).removeConnector(id);

/** The provider refused the stored refresh grant; only a new sign-in restores this key. */
export class ConnectorRefreshRejectedError extends Error {
  readonly kind = "refresh_rejected" as const;
  constructor(
    readonly tokenKey: string,
    detail: string,
  ) {
    super(`The saved sign-in for "${tokenKey}" was refused by its provider: ${detail}`);
    this.name = "ConnectorRefreshRejectedError";
  }
}

const usablePayload = (payload: ConnectorTokenPayload | null) =>
  payload?.accessToken ? payload : null;

const needsRefresh = (payload: ConnectorTokenPayload) =>
  Boolean(payload.expiresAt && payload.expiresAt <= serverNow() + 30_000);

const REFRESH_WAIT_POLL_MS = 250;
/** A holder's exchange times out at 60s; waiting well past it means the holder is stuck, so give up retryably. */
const REFRESH_WAIT_LIMIT_MS = 130_000;

/** Another process is still exchanging this key's refresh grant; a later attempt reuses its result. */
export class ConnectorRefreshBusyError extends Error {
  readonly kind = "refresh_busy" as const;
  readonly retryable = true;
  constructor(readonly tokenKey: string) {
    super(`The sign-in for "${tokenKey}" is being refreshed elsewhere; try again shortly.`);
    this.name = "ConnectorRefreshBusyError";
  }
}

/**
 * The credential authority admits one process at a time to a key's refresh
 * and hands it the row read under its lock, so a caller whose earlier read
 * predates another refresh's commit reuses that result instead of submitting
 * the grant it replaced. The commit is conditional on the revision that read
 * saw: a key relinked, refreshed elsewhere or removed meanwhile keeps what it
 * holds now. A writer without revisions is refused before any exchange.
 */
const refreshFromCurrentRow = async (
  stellaAppDir: string,
  tokenKey: string,
  replacing?: string,
): Promise<ConnectorTokenPayload | null> => {
  const store = connectorCredentialStore(stellaAppDir);
  const startedAt = steadyNow();
  const stale = (payload: ConnectorTokenPayload) =>
    needsRefresh(payload) || (replacing !== undefined && payload.accessToken === replacing);
  for (;;) {
    const turn = await store.beginRefresh(tokenKey, thisConnectorCredentialProcess());
    const payload = usablePayload(turn.payload);
    if (!turn.admitted) {
      if (!payload || !stale(payload)) return payload;
      if (steadyNow() - startedAt > REFRESH_WAIT_LIMIT_MS) {
        throw new ConnectorRefreshBusyError(tokenKey);
      }
      await sleep(REFRESH_WAIT_POLL_MS);
      continue;
    }
    if (turn.revision === undefined) {
      await store.endRefresh(tokenKey, turn.lease).catch(() => undefined);
      throw new ConnectorCredentialUpgradeRequiredError("refresh a connector's sign-in");
    }
    let committed = false;
    try {
      if (!payload || !stale(payload)) return payload;
      let next: ConnectorTokenPayload | null;
      try {
        next = await exchangeRefreshGrant(payload);
      } catch (error) {
        if (!isRefreshGrantRejection(error)) throw error;
        const current = await loadConnectorTokenEntry(stellaAppDir, tokenKey);
        if (current.revision !== turn.revision) return usablePayload(current.payload);
        throw new ConnectorRefreshRejectedError(
          tokenKey,
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!next) return null;
      const saved = await store.save(tokenKey, next, {
        kind: "refresh",
        expectedRevision: turn.revision,
        lease: turn.lease,
      });
      committed = saved.committed;
      return saved.committed ? next : usablePayload(saved.payload);
    } finally {
      if (!committed) await store.endRefresh(tokenKey, turn.lease).catch(() => undefined);
    }
  }
};

const connectorRefreshLatches = new Map<
  string,
  Deferred.Deferred<ConnectorTokenPayload | null, unknown>
>();

const refreshConnectorAccessTokenDeduped = (
  stellaAppDir: string,
  tokenKey: string,
  replacing?: string,
): Effect.Effect<ConnectorTokenPayload | null, unknown> =>
  Effect.gen(function* () {
    const latchKey = `${stellaAppDir}\0${tokenKey}`;
    const inflight = connectorRefreshLatches.get(latchKey);
    if (inflight) {
      return yield* Deferred.await(inflight);
    }
    const latch = Deferred.makeUnsafe<ConnectorTokenPayload | null, unknown>();
    connectorRefreshLatches.set(latchKey, latch);
    const exit = yield* Effect.exit(
      tryConnectorOp(() => refreshFromCurrentRow(stellaAppDir, tokenKey, replacing)),
    );
    if (connectorRefreshLatches.get(latchKey) === latch) {
      connectorRefreshLatches.delete(latchKey);
    }
    yield* Deferred.done(latch, exit);
    return yield* exit;
  });

/**
 * Replaces `replacing`, an access token the caller found expired or refused,
 * through the credential authority's refresh turn; a key that already holds
 * a newer token returns it without another exchange.
 */
export const refreshConnectorAccessToken = (
  stellaAppDir: string,
  tokenKey: string,
  replacing: string,
): Promise<ConnectorTokenPayload | null> =>
  runConnectorEffect(refreshConnectorAccessTokenDeduped(stellaAppDir, tokenKey, replacing));

/**
 * With `owner`, a refused refresh grant surfaces as that connector's
 * ConnectorAuthError so the caller's reauthorization prompt can replace it.
 */
export const loadConnectorTokenPayload = async (
  stellaAppDir: string,
  tokenKey?: string,
  owner?: { displayName: string },
): Promise<ConnectorTokenPayload | null> => {
  if (!tokenKey) return null;
  const key = tokenKey;
  try {
    return await runConnectorEffect(
      Effect.gen(function* () {
        const { payload } = yield* tryConnectorOp(() =>
          loadConnectorTokenEntry(stellaAppDir, key),
        );
        const usable = usablePayload(payload);
        if (!usable || !needsRefresh(usable)) return usable;
        return yield* refreshConnectorAccessTokenDeduped(stellaAppDir, key);
      }),
    );
  } catch (error) {
    if (owner && error instanceof ConnectorRefreshRejectedError) {
      throw new ConnectorAuthError(401, owner.displayName, key, error.message);
    }
    throw error;
  }
};

const normalizeScopes = (scopes?: string[]) => {
  if (!Array.isArray(scopes)) return [];
  const normalized: string[] = [];
  for (const scope of scopes) {
    const trimmed = scope.trim();
    if (trimmed && !normalized.includes(trimmed)) normalized.push(trimmed);
  }
  return normalized;
};

const tokenExpiresAt = (value: unknown) => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return serverNow() + value * 1000;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber)) {
    return serverNow() + asNumber * 1000;
  }
  const asDate = Date.parse(value);
  return Number.isFinite(asDate) ? asDate : undefined;
};

const firstTokenExpiresAt = (...values: unknown[]) => {
  for (const value of values) {
    const expiresAt = tokenExpiresAt(value);
    if (expiresAt) return expiresAt;
  }
  return undefined;
};

const base64Url = (buffer: Buffer) =>
  buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/u, "");

const sha256 = (value: string) =>
  base64Url(createHash("sha256").update(value).digest());

const fetchWithTimeout = async (
  url: string,
  init: RequestInit = {},
  timeoutMs = DISCOVERY_TIMEOUT_MS,
) => {
  const timeoutController = new AbortController();
  const upstreamSignal = init.signal ?? undefined;
  return await runConnectorEffect(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(
          Effect.sleep(timeoutMs).pipe(
            Effect.flatMap(() =>
              Effect.sync(() => timeoutController.abort()),
            ),
          ),
          { startImmediately: true },
        );
        if (upstreamSignal) {
          if (upstreamSignal.aborted) {
            timeoutController.abort(upstreamSignal.reason);
          } else {
            const latch = yield* acquireAbortLatch(upstreamSignal);
            yield* Effect.forkScoped(
              Deferred.await(latch).pipe(
                Effect.flatMap(() =>
                  Effect.sync(() =>
                    timeoutController.abort(upstreamSignal.reason),
                  ),
                ),
              ),
              { startImmediately: true },
            );
          }
        }
        return yield* tryConnectorOp(() =>
          fetch(url, { ...init, signal: timeoutController.signal }),
        );
      }),
    ),
  );
};

class OAuthHttpError extends Error {
  constructor(
    url: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`${url} failed (${status}): ${body.slice(0, 500)}`);
    this.name = "OAuthHttpError";
  }
}

const fetchJson = async <T>(
  url: string,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<T> => {
  const response = await fetchWithTimeout(url, init, timeoutMs);
  const text = await response.text();
  if (!response.ok) {
    throw new OAuthHttpError(url, response.status, text);
  }
  return JSON.parse(text) as T;
};

/**
 * RFC 6749 §5.2: a refused refresh grant is `invalid_grant` on a 400 (some
 * providers use 401). Stella's backend exchange relays the provider's code as
 * `provider_error`. Anything else (timeouts, 5xx, other codes) may succeed on
 * a later attempt.
 */
const isRefreshGrantRejection = (error: unknown) => {
  if (!(error instanceof OAuthHttpError)) return false;
  if (error.status !== 400 && error.status !== 401) return false;
  try {
    const body = JSON.parse(error.body) as { error?: unknown; provider_error?: unknown };
    return body?.error === "invalid_grant" || body?.provider_error === "invalid_grant";
  } catch {
    return false;
  }
};

const providerError = (
  error?: string | null,
  errorDescription?: string | null,
) => {
  const suffix = errorDescription ? `: ${errorDescription}` : "";
  const err = new Error(
    error
      ? `OAuth provider returned ${error}${suffix}`
      : `OAuth provider returned an error${suffix}`,
  ) as OAuthProviderErrorLike;
  err.providerError = error ?? undefined;
  err.providerErrorDescription = errorDescription ?? undefined;
  return err;
};

const shouldRetryWithoutScopes = (error: unknown) => {
  const provider = error as Partial<OAuthProviderErrorLike>;
  const text = `${provider.providerError ?? ""} ${provider.providerErrorDescription ?? ""} ${
    error instanceof Error ? error.message : ""
  }`;
  return /\binvalid[_ -]?scope\b/i.test(text);
};

const wellKnownAuthorizationServerUrls = (issuer: string) => {
  const parsed = new URL(issuer);
  const trimmed = parsed.pathname.trim().replace(/^\/+|\/+$/gu, "");
  const canonical = "/.well-known/oauth-authorization-server";
  const paths = trimmed
    ? [`${canonical}/${trimmed}`, `/${trimmed}${canonical}`, canonical]
    : [canonical];
  const candidates: string[] = [];
  for (const candidatePath of paths) {
    const candidate = new URL(parsed.origin);
    candidate.pathname = candidatePath;
    const url = candidate.toString();
    if (!candidates.includes(url)) candidates.push(url);
  }
  return candidates;
};

const discoverProtectedResourceMetadata = async (
  resourceUrl: string,
  signal?: AbortSignal,
) => {
  const unauthenticated = await fetchWithTimeout(resourceUrl, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      [OAUTH_DISCOVERY_HEADER]: OAUTH_DISCOVERY_VERSION,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "oauth-discovery",
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "stella", version: "0" },
      },
    }),
    signal,
  }).catch(() => null);
  const wwwAuthenticate = unauthenticated?.headers.get("www-authenticate");
  const match = wwwAuthenticate?.match(/resource_metadata="([^"]+)"/i);
  if (match?.[1]) return match[1];

  const parsed = new URL(resourceUrl);
  const candidates = [
    `${parsed.origin}/.well-known/oauth-protected-resource${parsed.pathname}`,
    `${parsed.origin}/.well-known/oauth-protected-resource`,
  ];
  for (const candidate of candidates) {
    const response = await fetchWithTimeout(candidate, {
      headers: { [OAUTH_DISCOVERY_HEADER]: OAUTH_DISCOVERY_VERSION },
      signal,
    }).catch(() => null);
    if (response?.ok) return candidate;
  }
  throw new Error(`Could not discover OAuth metadata for ${resourceUrl}.`);
};

const discoverAuthorizationServerMetadata = async (
  authorizationServer: string,
  signal?: AbortSignal,
): Promise<AuthorizationServerMetadata> => {
  for (const candidate of wellKnownAuthorizationServerUrls(
    authorizationServer,
  )) {
    const response = await fetchWithTimeout(candidate, {
      headers: { [OAUTH_DISCOVERY_HEADER]: OAUTH_DISCOVERY_VERSION },
      signal,
    }).catch(() => null);
    if (!response?.ok) continue;
    const metadata = (await response
      .json()
      .catch(() => null)) as Partial<AuthorizationServerMetadata> | null;
    if (metadata?.authorization_endpoint && metadata.token_endpoint) {
      return {
        authorization_endpoint: metadata.authorization_endpoint,
        token_endpoint: metadata.token_endpoint,
        ...(metadata.registration_endpoint
          ? { registration_endpoint: metadata.registration_endpoint }
          : {}),
        ...(metadata.scopes_supported
          ? { scopes_supported: metadata.scopes_supported }
          : {}),
      };
    }
  }
  throw new Error(
    `Could not discover OAuth authorization metadata for ${authorizationServer}.`,
  );
};

const exchangeRefreshGrant = async (
  payload: ConnectorTokenPayload,
): Promise<ConnectorTokenPayload | null> => {
  if (!payload.refreshToken || !payload.clientId) {
    return null;
  }
  if (payload.tokenExchange?.type === "backend") {
    const authToken =
      process.env.STELLA_NATIVE_OAUTH_BACKEND_AUTH_TOKEN?.trim() ||
      process.env.STELLA_LLM_PROXY_TOKEN?.trim();
    if (!authToken) return null;
    const token = await fetchJson<{
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      api_domain?: string;
      resource_url?: string;
      instance_url?: string;
      api_base_url_for_customer?: string;
    }>(
      payload.tokenExchange.endpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          provider: payload.tokenExchange.provider,
          grant_type: "refresh_token",
          client_id: payload.clientId,
          refresh_token: payload.refreshToken,
        }),
      },
      60_000,
    );
    return {
      ...payload,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? payload.refreshToken,
      expiresAt: tokenExpiresAt(token.expires_in),
      scopes: token.scope
        ? normalizeScopes(token.scope.split(/\s+/u))
        : payload.scopes,
      resourceUrl:
        token.api_domain ??
        token.resource_url ??
        token.instance_url ??
        token.api_base_url_for_customer ??
        payload.resourceUrl,
    };
  }
  if (!payload.tokenEndpoint) return null;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: payload.clientId,
    refresh_token: payload.refreshToken,
  });
  if (payload.resourceUrl) body.set("resource", payload.resourceUrl);
  const token = await fetchJson<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    api_domain?: string;
    resource_url?: string;
    instance_url?: string;
    api_base_url_for_customer?: string;
  }>(
    payload.tokenEndpoint,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    },
    60_000,
  );
  return {
    ...payload,
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? payload.refreshToken,
    expiresAt: tokenExpiresAt(token.expires_in),
    scopes: token.scope
      ? normalizeScopes(token.scope.split(/\s+/u))
      : payload.scopes,
    resourceUrl:
      token.api_domain ??
      token.resource_url ??
      token.instance_url ??
      token.api_base_url_for_customer ??
      payload.resourceUrl,
  };
};

export const loadConnectorAccessToken = async (
  stellaAppDir: string,
  tokenKey?: string,
  owner?: { displayName: string },
): Promise<string | null> => {
  return (
    (await loadConnectorTokenPayload(stellaAppDir, tokenKey, owner))?.accessToken ?? null
  );
};

/** Whether `tokenKey` holds a usable credential; a refused refresh grant counts as none. */
export const hasConnectorAccessToken = async (
  stellaAppDir: string,
  tokenKey?: string,
): Promise<boolean> => {
  try {
    return Boolean(await loadConnectorAccessToken(stellaAppDir, tokenKey));
  } catch (error) {
    if (error instanceof ConnectorRefreshRejectedError) return false;
    throw error;
  }
};

export const beginConnectorDeviceOAuth = async (args: {
  clientId: string;
  deviceAuthorizationEndpoint: string;
  scopes?: string[];
  signal?: AbortSignal;
}): Promise<DeviceAuthorizationResponse> => {
  const body = new URLSearchParams({
    client_id: args.clientId,
  });
  const scopes = normalizeScopes(args.scopes);
  if (scopes.length > 0) body.set("scope", scopes.join(" "));
  return await fetchJson<DeviceAuthorizationResponse>(
    args.deviceAuthorizationEndpoint,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
      signal: args.signal,
    },
    60_000,
  );
};

const connectorAuthAbortError = (signal?: AbortSignal) =>
  signal?.reason instanceof Error
    ? signal.reason
    : new Error("Connector authorization cancelled.");

const sleepWithAbort = (ms: number, signal?: AbortSignal): Promise<void> =>
  runConnectorEffect(
    Effect.scoped(
      Effect.gen(function* () {
        if (!signal) {
          return yield* Effect.sleep(ms);
        }
        if (signal.aborted) {
          return yield* Effect.fail(connectorAuthAbortError(signal));
        }
        const abortLatch = yield* acquireAbortLatch(signal);
        yield* Effect.raceFirst(
          Effect.sleep(ms),
          Deferred.await(abortLatch).pipe(
            Effect.flatMap(() =>
              Effect.fail(connectorAuthAbortError(signal)),
            ),
          ),
        );
      }),
    ),
  );

export const completeConnectorDeviceOAuth = async (
  stellaAppDir: string,
  args: {
    tokenKey: string;
    clientId: string;
    tokenEndpoint: string;
    authorization: DeviceAuthorizationResponse;
    scopes?: string[];
    resourceUrl?: string;
    signal?: AbortSignal;
  },
) => {
  let intervalMs = Math.max(0, args.authorization.interval ?? 5) * 1000;
  const expiresAt = performance.now() + args.authorization.expires_in * 1000;
  while (performance.now() < expiresAt) {
    await sleepWithAbort(intervalMs, args.signal);
    const body = new URLSearchParams({
      client_id: args.clientId,
      device_code: args.authorization.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    const response = await fetchWithTimeout(
      args.tokenEndpoint,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
        signal: args.signal,
      },
      60_000,
    );
    const payload = (await response.json().catch(() => null)) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    } | null;
    if (response.ok && payload?.access_token) {
      const scopes = payload.scope
        ? normalizeScopes(payload.scope.split(/\s+/u))
        : normalizeScopes(args.scopes);
      await saveConnectorTokenPayload(stellaAppDir, args.tokenKey, {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token,
        expiresAt: tokenExpiresAt(payload.expires_in),
        clientId: args.clientId,
        tokenEndpoint: args.tokenEndpoint,
        resourceUrl: args.resourceUrl,
        scopes,
      });
      return;
    }
    const error = payload?.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      intervalMs += 5_000;
      continue;
    }
    throw providerError(error, payload?.error_description);
  }
  throw new Error("Timed out waiting for connector authorization.");
};

export const deleteConnectorAccessTokens = async (
  stellaAppDir: string,
  tokenKeys: Iterable<string | undefined>,
) => {
  const keys = [
    ...new Set([...tokenKeys].filter((key): key is string => Boolean(key))),
  ];
  if (keys.length === 0) return;
  await connectorCredentialStore(stellaAppDir).delete(keys);
};

const callbackIdFromResourceUrl = (resourceUrl: string) =>
  base64Url(createHash("sha256").update(resourceUrl).digest().subarray(0, 9));

const appendCallbackId = (redirectUri: string, callbackId: string) => {
  const parsed = new URL(redirectUri);
  const pathName = parsed.pathname.endsWith("/")
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;
  parsed.pathname = `${pathName || "/callback"}/${callbackId}`;
  return parsed.toString();
};

const callbackBindHost = (callbackUrl?: string) => {
  if (!callbackUrl) return "127.0.0.1";
  try {
    const parsed = new URL(callbackUrl);
    const host = parsed.hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1"
      ? "127.0.0.1"
      : "0.0.0.0";
  } catch {
    return "127.0.0.1";
  }
};

const callbackPortFromUrl = (callbackUrl?: string) => {
  if (!callbackUrl) return undefined;
  try {
    const parsed = new URL(callbackUrl);
    const port = Number(parsed.port);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
};

const notWaitingPage = signInErrorHtml(
  "Nothing is waiting for this connection. Start it again from Stella.",
  { heading: "Couldn't connect" },
);

const createOAuthCallbackListener = async (
  state: string,
  options: {
    resourceUrl: string;
    signal?: AbortSignal;
    callbackPort?: number;
    callbackUrl?: string;
    callbackId?: string;
  },
) =>
  await new Promise<{
    redirectUri: string;
    waitForCallback: Promise<ConnectorOAuthCallbackResult>;
    waitForCode: Promise<string>;
  }>((resolve, reject) => {
    let settled = false;
    let redirectUri = "";
    let cancelHardTimeout: (() => void) | null = null;
    let callbackResolver:
      | ((callback: ConnectorOAuthCallbackResult) => void)
      | null = null;
    let callbackRejecter: ((error: Error) => void) | null = null;
    const server = http.createServer((req, res) => {
      const host = req.headers.host;
      if (!host || !req.url || !redirectUri) {
        res.writeHead(404, SIGN_IN_PAGE_HEADERS).end(notWaitingPage);
        return;
      }
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname !== new URL(redirectUri).pathname) {
        res.writeHead(404, SIGN_IN_PAGE_HEADERS).end(notWaitingPage);
        return;
      }
      const code = url.searchParams.get("code");
      const accessToken = url.searchParams.get("access_token");
      const returnedState = url.searchParams.get("state");
      const error = url.searchParams.get("error");
      const errorDescription = url.searchParams.get("error_description");
      if (error) {
        settled = true;
        cancelHardTimeout?.();
        res.writeHead(400, SIGN_IN_PAGE_HEADERS).end(
          signInErrorHtml(
            "The app didn't give Stella access. You can close this tab and try again in Stella.",
            {
              heading: "Couldn't connect",
              details: errorDescription ? `${error}: ${errorDescription}` : error,
            },
          ),
        );
        server.close();
        callbackRejecter?.(providerError(error, errorDescription));
        return;
      }
      if ((!code && !accessToken) || returnedState !== state) {
        res.writeHead(400, SIGN_IN_PAGE_HEADERS).end(notWaitingPage);
        return;
      }
      res
        .writeHead(200, SIGN_IN_PAGE_HEADERS)
        .end(
          signInSuccessHtml(
            "Stella can use this app now. Return to Stella; you can close this tab.",
            "Connected",
          ),
        );
      settled = true;
      cancelHardTimeout?.();
      server.close();
      const expiresIn = Number(url.searchParams.get("expires_in"));
      const expires = Number(url.searchParams.get("expires"));
      callbackResolver?.({
        state,
        ...(code ? { code } : {}),
        ...(accessToken ? { accessToken } : {}),
        ...((Number.isFinite(expiresIn) && expiresIn > 0) ||
        (Number.isFinite(expires) && expires > 0)
          ? { expiresIn: Number.isFinite(expiresIn) ? expiresIn : expires }
          : {}),
        ...(url.searchParams.get("scope")
          ? { scope: url.searchParams.get("scope")! }
          : {}),
      });
    });
    const waitForCallback = new Promise<ConnectorOAuthCallbackResult>(
      (callbackResolve, callbackReject) => {
        callbackResolver = callbackResolve;
        callbackRejecter = callbackReject;
      },
    );
    const waitForCode = waitForCallback.then((callback) => {
      if (!callback.code) {
        throw new Error("OAuth callback did not include a code.");
      }
      return callback.code;
    });
    const onAbort = () => {
      if (settled) return null;
      settled = true;
      cancelHardTimeout?.();
      server.close();
      const error = new Error(
        options.signal?.reason instanceof Error
          ? options.signal.reason.message
          : "Connector authorization cancelled.",
      );
      callbackRejecter?.(error);
      return error;
    };
    if (options.signal) {
      if (options.signal.aborted) {
        reject(onAbort() ?? new Error("Connector authorization cancelled."));
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    server.on("error", reject);
    server.listen(
      options.callbackPort ?? callbackPortFromUrl(options.callbackUrl) ?? 0,
      callbackBindHost(options.callbackUrl),
      () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        const baseRedirectUri =
          options.callbackUrl ?? `http://127.0.0.1:${port}/callback`;
        redirectUri = appendCallbackId(
          baseRedirectUri,
          options.callbackId ?? callbackIdFromResourceUrl(options.resourceUrl),
        );
        resolve({ redirectUri, waitForCallback, waitForCode });
      },
    );
    cancelHardTimeout = forkTimeoutFiber(5 * 60_000, () => {
      if (settled) return;
      settled = true;
      server.close();
      callbackRejecter?.(
        new Error("Timed out waiting for connector authorization."),
      );
    });
  });

export const connectConnectorOAuth = async (
  stellaAppDir: string,
  args: {
    tokenKey: string;
    resourceUrl: string;
    openUrl: (url: string) => Promise<void> | void;
    scopes?: string[];
    oauthClientId?: string;
    oauthResource?: string;
    callbackPort?: number;
    callbackUrl?: string;
    callbackId?: string;
    signal?: AbortSignal;
  },
) => {
  const metadataUrl = await discoverProtectedResourceMetadata(
    args.resourceUrl,
    args.signal,
  );
  const protectedResource = await fetchJson<{
    authorization_servers?: string[];
  }>(metadataUrl, { signal: args.signal });
  const authorizationServer = protectedResource.authorization_servers?.[0];
  if (!authorizationServer) {
    throw new Error(`No authorization server advertised by ${metadataUrl}.`);
  }
  const authMetadata = await discoverAuthorizationServerMetadata(
    authorizationServer,
    args.signal,
  );
  if (!authMetadata.registration_endpoint && !args.oauthClientId) {
    throw new Error(
      `No dynamic registration endpoint advertised by ${authorizationServer}.`,
    );
  }

  const configuredScopes = args.scopes ? normalizeScopes(args.scopes) : null;
  const discoveredScopes = configuredScopes
    ? []
    : normalizeScopes(authMetadata.scopes_supported);
  const oauthResource = args.oauthResource?.trim() || args.resourceUrl;

  const runAuthorization = async (scopes: string[]) => {
    const state = randomUUID();
    const verifier = base64Url(randomBytes(32));
    const callback = await createOAuthCallbackListener(state, {
      resourceUrl: args.resourceUrl,
      signal: args.signal,
      callbackPort: args.callbackPort,
      callbackUrl: args.callbackUrl,
      callbackId: args.callbackId,
    });

    const client = args.oauthClientId
      ? { client_id: args.oauthClientId }
      : await fetchJson<{ client_id: string }>(
          authMetadata.registration_endpoint!,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              client_name: "Stella",
              redirect_uris: [callback.redirectUri],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            }),
            signal: args.signal,
          },
          60_000,
        );
    const authorizationUrl = new URL(authMetadata.authorization_endpoint);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", client.client_id);
    authorizationUrl.searchParams.set("redirect_uri", callback.redirectUri);
    authorizationUrl.searchParams.set("state", state);
    authorizationUrl.searchParams.set("code_challenge", sha256(verifier));
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
    if (oauthResource)
      authorizationUrl.searchParams.set("resource", oauthResource);
    if (scopes.length > 0)
      authorizationUrl.searchParams.set("scope", scopes.join(" "));
    const codePromise = callback.waitForCode;
    codePromise.catch(() => undefined);
    await args.openUrl(authorizationUrl.toString());

    const code = await codePromise;
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      redirect_uri: callback.redirectUri,
      code_verifier: verifier,
    });
    if (oauthResource) body.set("resource", oauthResource);
    const token = await fetchJson<{
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    }>(
      authMetadata.token_endpoint,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: args.signal,
      },
      60_000,
    );
    const grantedScopes = token.scope
      ? normalizeScopes(token.scope.split(/\s+/u))
      : scopes;
    await saveConnectorTokenPayload(stellaAppDir, args.tokenKey, {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: tokenExpiresAt(token.expires_in),
      clientId: client.client_id,
      tokenEndpoint: authMetadata.token_endpoint,
      resourceUrl: oauthResource,
      scopes: grantedScopes,
    });
    return { tokenKey: args.tokenKey };
  };

  try {
    return await runAuthorization(configuredScopes ?? discoveredScopes);
  } catch (error) {
    if (
      !configuredScopes &&
      discoveredScopes.length > 0 &&
      shouldRetryWithoutScopes(error)
    ) {
      return await runAuthorization([]);
    }
    throw error;
  }
};

export const connectPreregisteredConnectorOAuth = async (
  stellaAppDir: string,
  args: {
    tokenKey: string;
    clientId: string;
    authorizationEndpoint: string;
    tokenEndpoint?: string;
    openUrl: (url: string) => Promise<void> | void;
    responseType?: PreregisteredConnectorOAuthResponseType;
    scopes?: string[];
    resourceUrl?: string;
    oauthResource?: string | null;
    scopeSeparator?: string;
    usesPkce?: boolean;
    authorizationClientIdParam?: string;
    authorizationRedirectParam?: string;
    authorizationParams?: Record<string, string>;
    tokenRedirectParam?: string;
    tokenAuth?: PreregisteredConnectorOAuthTokenAuth;
    tokenExchange?: {
      type: "backend";
      endpoint: string;
      provider: string;
      authToken?: string | null;
    };
    callbackPort?: number;
    callbackUrl?: string;
    callbackId?: string;
    callbackWaiter?: ConnectorOAuthCallbackWaiter;
    signal?: AbortSignal;
  },
) => {
  const scopes = normalizeScopes(args.scopes);
  const state = randomUUID();
  const responseType = args.responseType ?? "code";
  const usesPkce = responseType === "code" && args.usesPkce !== false;
  const verifier = usesPkce ? base64Url(randomBytes(32)) : undefined;
  const callback = args.callbackWaiter
    ? (() => {
        const fallbackCodePromise = (result: ConnectorOAuthCallbackResult) => {
          if (!result.code) {
            throw new Error("OAuth callback did not include a code.");
          }
          return result.code;
        };
        return args.callbackWaiter!({
          state,
          redirectUri: args.callbackUrl!,
          callbackId: args.callbackId,
          signal: args.signal,
        }).then((waiter) => {
          const waitForCallback: Promise<ConnectorOAuthCallbackResult> =
            waiter.waitForCallback ??
            waiter.waitForCode.then((code) => ({ state, code }));
          return {
            redirectUri: args.callbackUrl!,
            waitForCallback,
            waitForCode:
              waiter.waitForCode ?? waitForCallback.then(fallbackCodePromise),
          };
        });
      })()
    : await createOAuthCallbackListener(state, {
        resourceUrl: args.resourceUrl ?? args.authorizationEndpoint,
        signal: args.signal,
        callbackPort: args.callbackPort,
        callbackUrl: args.callbackUrl,
        callbackId: args.callbackId,
      });
  const resolvedCallback = await callback;

  const authorizationUrl = new URL(args.authorizationEndpoint);
  authorizationUrl.searchParams.set("response_type", responseType);
  authorizationUrl.searchParams.set(
    args.authorizationClientIdParam ?? "client_id",
    args.clientId,
  );
  authorizationUrl.searchParams.set(
    args.authorizationRedirectParam ?? "redirect_uri",
    resolvedCallback.redirectUri,
  );
  authorizationUrl.searchParams.set("state", state);
  if (usesPkce && verifier) {
    authorizationUrl.searchParams.set("code_challenge", sha256(verifier));
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
  }
  authorizationUrl.searchParams.set("access_type", "offline");
  authorizationUrl.searchParams.set("prompt", "consent");
  for (const [key, value] of Object.entries(args.authorizationParams ?? {})) {
    if (key && value) authorizationUrl.searchParams.set(key, value);
  }
  const oauthResource =
    args.oauthResource === null
      ? undefined
      : args.oauthResource?.trim() || args.resourceUrl;
  if (oauthResource)
    authorizationUrl.searchParams.set("resource", oauthResource);
  if (scopes.length > 0) {
    authorizationUrl.searchParams.set(
      "scope",
      scopes.join(args.scopeSeparator ?? " "),
    );
  }

  const callbackPromise = resolvedCallback.waitForCallback;
  callbackPromise.catch(() => undefined);
  resolvedCallback.waitForCode.catch(() => undefined);
  await args.openUrl(authorizationUrl.toString());

  const callbackResult = await callbackPromise;
  if (responseType === "token") {
    if (!callbackResult.accessToken) {
      throw new Error("OAuth callback did not include an access token.");
    }
    await saveConnectorTokenPayload(stellaAppDir, args.tokenKey, {
      accessToken: callbackResult.accessToken,
      expiresAt: callbackResult.expiresIn
        ? serverNow() + callbackResult.expiresIn * 1000
        : undefined,
      clientId: args.clientId,
      resourceUrl: args.resourceUrl,
      scopes: callbackResult.scope
        ? normalizeScopes(callbackResult.scope.split(/\s+/u))
        : scopes,
    });
    return { tokenKey: args.tokenKey };
  }
  const code = callbackResult.code;
  if (!code) {
    throw new Error("OAuth callback did not include a code.");
  }
  const exchangeToken = async () => {
    if (!args.tokenEndpoint) {
      throw new Error("OAuth token endpoint is missing.");
    }
    if (args.tokenExchange?.type !== "backend") {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        [args.tokenRedirectParam ?? "redirect_uri"]: resolvedCallback.redirectUri,
      });
      if (args.tokenAuth !== "basic") body.set("client_id", args.clientId);
      if (usesPkce && verifier) body.set("code_verifier", verifier);
      if (oauthResource) body.set("resource", oauthResource);
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
      };
      if (args.tokenAuth === "basic") {
        headers.authorization = `Basic ${Buffer.from(`${args.clientId}:`).toString("base64")}`;
      }
      return await fetchJson<{
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        expires?: number;
        scope?: string;
        api_domain?: string;
        resource_url?: string;
        instance_url?: string;
        api_base_url_for_customer?: string;
      }>(
        args.tokenEndpoint,
        {
          method: "POST",
          headers,
          body,
          signal: args.signal,
        },
        60_000,
      );
    }
    return await fetchJson<{
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      expires?: number;
      scope?: string;
      api_domain?: string;
      resource_url?: string;
      instance_url?: string;
      api_base_url_for_customer?: string;
    }>(
      args.tokenExchange.endpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(args.tokenExchange.authToken
            ? { authorization: `Bearer ${args.tokenExchange.authToken}` }
            : {}),
        },
        body: JSON.stringify({
          provider: args.tokenExchange.provider,
          client_id: args.clientId,
          code,
          state,
          redirect_uri: resolvedCallback.redirectUri,
          ...(usesPkce && verifier ? { code_verifier: verifier } : {}),
        }),
        signal: args.signal,
      },
      60_000,
    );
  };

  const token = await exchangeToken();
  await saveConnectorTokenPayload(stellaAppDir, args.tokenKey, {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: firstTokenExpiresAt(token.expires_in, token.expires),
    clientId: args.clientId,
    tokenEndpoint:
      args.tokenExchange?.type === "backend" ? undefined : args.tokenEndpoint,
    tokenExchange:
      args.tokenExchange?.type === "backend"
        ? {
            type: "backend",
            endpoint: args.tokenExchange.endpoint,
            provider: args.tokenExchange.provider,
          }
        : undefined,
    resourceUrl:
      token.api_domain ??
      token.resource_url ??
      token.instance_url ??
      token.api_base_url_for_customer ??
      args.resourceUrl,
    scopes: token.scope ? normalizeScopes(token.scope.split(/\s+/u)) : scopes,
  });
  return { tokenKey: args.tokenKey };
};
