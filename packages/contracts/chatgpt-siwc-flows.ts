import { serverNow } from "./server-clock.js";
import {
  CHATGPT_SIWC,
  ChatGptError,
  chatGptCodeExchangeErrorFrom,
  chatGptErrorFrom,
  chatGptTokenSet,
  hasChatGptPlanUsage,
  parseChatGptModels,
  type ChatGptCallback,
  type ChatGptIdentity,
  type ChatGptModel,
  type ChatGptRegistration,
  type ChatGptTokenSet,
} from "./chatgpt-siwc.js";
import { createPkce } from "./oauth-pkce.js";

type FetchOptions = { fetch?: typeof fetch; signal?: AbortSignal };

const REQUEST_TIMEOUT_MS = 30_000;
const CLOCK_SKEW_S = 5;

const timedFetch = async (
  options: FetchOptions,
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> => {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    return await (options.fetch ?? globalThis.fetch)(url, { ...init, signal, redirect: "manual" });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ChatGptError("network_error", "Couldn't reach ChatGPT. Check your connection and try again.", true);
  }
};

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
};

export type ChatGptDiscovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  revocation_endpoint?: string;
};

let discoveryCache: Promise<ChatGptDiscovery> | null = null;

export const chatGptDiscovery = (options: FetchOptions = {}): Promise<ChatGptDiscovery> => {
  discoveryCache ??= (async () => {
    const response = await timedFetch(options, CHATGPT_SIWC.discoveryUrl, {
      headers: { accept: "application/json" },
    });
    const body = (await readJson(response)) as Record<string, unknown> | undefined;
    const sameOrigin = (value: unknown) => {
      if (typeof value !== "string") return false;
      try {
        return new URL(value).origin === CHATGPT_SIWC.issuer;
      } catch {
        return false;
      }
    };
    if (
      !response.ok ||
      !body ||
      body.issuer !== CHATGPT_SIWC.issuer ||
      !sameOrigin(body.authorization_endpoint) ||
      !sameOrigin(body.token_endpoint) ||
      !sameOrigin(body.jwks_uri) ||
      (body.revocation_endpoint !== undefined && !sameOrigin(body.revocation_endpoint))
    ) {
      throw new ChatGptError(
        "discovery_failed",
        "ChatGPT sign-in is temporarily unavailable. Try again shortly.",
        true,
      );
    }
    return body as unknown as ChatGptDiscovery;
  })().catch((error: unknown) => {
    discoveryCache = null;
    throw error;
  });
  return discoveryCache;
};

export type ChatGptPendingSignIn = {
  state: string;
  nonce: string;
  verifier: string;
  challenge: string;
};

const randomToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

export const createChatGptPendingSignIn = async (): Promise<ChatGptPendingSignIn> => {
  const { verifier, challenge } = await createPkce();
  return { state: randomToken(), nonce: randomToken(), verifier, challenge };
};

const postForm = async (
  body: Record<string, string>,
  options: FetchOptions,
): Promise<Record<string, unknown>> => {
  const discovery = await chatGptDiscovery(options);
  const response = await timedFetch(options, discovery.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(body).toString(),
  });
  const json = await readJson(response);
  if (!response.ok) {
    throw body.grant_type === "authorization_code"
      ? chatGptCodeExchangeErrorFrom(json, response.status)
      : chatGptErrorFrom(json, response.status);
  }
  if (!json || typeof json !== "object") {
    throw new ChatGptError("invalid_token_response", "ChatGPT returned an unexpected response. Try again.", true);
  }
  return json as Record<string, unknown>;
};

export const completeChatGptSignIn = async (
  args: {
    callback: ChatGptCallback;
    verifier: string;
    nonce: string;
    redirectUri: string;
    expectedSubject?: string;
  },
  options: FetchOptions = {},
): Promise<ChatGptRegistration> => {
  const json = await postForm(
    {
      grant_type: "authorization_code",
      client_id: args.callback.clientId,
      code: args.callback.code,
      code_verifier: args.verifier,
      redirect_uri: args.redirectUri,
      resource: CHATGPT_SIWC.resource,
    },
    options,
  );
  const tokens = chatGptTokenSet(json);
  if (!tokens.idToken) {
    throw new ChatGptError("invalid_id_token", "ChatGPT didn't return a verifiable identity. Sign in again.");
  }
  const identity = await verifyChatGptIdToken(
    tokens.idToken,
    { clientId: args.callback.clientId, nonce: args.nonce },
    options,
  );
  if (args.expectedSubject && identity.subject !== args.expectedSubject) {
    throw new ChatGptError(
      "account_mismatch",
      "That's a different ChatGPT account. Sign in with the original account, or add this one separately.",
    );
  }
  return {
    ...identity,
    clientId: args.callback.clientId,
    idToken: tokens.idToken,
    tokens,
    planUsage: hasChatGptPlanUsage(tokens.scopes),
  };
};

export const refreshChatGptTokens = async (
  args: { clientId: string; refreshToken: string; scopes: readonly string[]; subject: string },
  options: FetchOptions = {},
): Promise<ChatGptTokenSet> => {
  // Fetch the issuer's current signing keys *before* spending a rotating refresh token. An outage
  // then leaves the saved credential intact; it is never a reason to accept an unverified identity.
  const discovery = await chatGptDiscovery(options);
  const keys = await fetchJwks(discovery.jwks_uri, options, true);
  const json = await postForm(
    {
      grant_type: "refresh_token",
      client_id: args.clientId,
      refresh_token: args.refreshToken,
      resource: CHATGPT_SIWC.resource,
    },
    options,
  );
  const tokens = chatGptTokenSet(json, serverNow(), args.scopes);
  if (tokens.idToken) {
    const identity = await checkChatGptIdToken(tokens.idToken, { clientId: args.clientId }, options, keys);
    if (identity.subject !== args.subject) {
      throw new ChatGptError("account_mismatch", "The refreshed ChatGPT identity changed. Sign in again.");
    }
  }
  return tokens;
};

export const revokeChatGptRefreshToken = async (
  args: { clientId: string; refreshToken: string },
  options: FetchOptions = {},
): Promise<boolean> => {
  let endpoint: string | undefined;
  try {
    endpoint = (await chatGptDiscovery(options)).revocation_endpoint;
  } catch {
    return false;
  }
  if (!endpoint) return false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await timedFetch(
        options,
        endpoint,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: args.refreshToken,
            token_type_hint: "refresh_token",
            client_id: args.clientId,
          }).toString(),
        },
        10_000,
      );
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 200) return true;
      if (response.status < 500) return false;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
};

export const listChatGptModels = async (
  accessToken: string,
  options: FetchOptions = {},
): Promise<ChatGptModel[]> => {
  const response = await timedFetch(options, CHATGPT_SIWC.modelsUrl, {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
  });
  const json = await readJson(response);
  if (!response.ok) throw chatGptErrorFrom(json, response.status);
  return parseChatGptModels(json);
};

/** One renewal per request. A second explicit rejection is reported to the same
 * keeper, without spending another refresh token or retrying the request again. */
export const listChatGptModelsWithRenewal = async (
  token: string,
  renew: (refused: string, final?: boolean) => Promise<string | null | undefined>,
  options: FetchOptions = {},
): Promise<ChatGptModel[]> => {
  let access = token;
  for (;;) {
    try {
      return await listChatGptModels(access, options);
    } catch (error) {
      if (!(error instanceof ChatGptError)) throw error;
      const ranOut = error.status === 400 && error.code === "api_error" && error.message === "Bad Request";
      if (error.status !== 401 && (!ranOut || access !== token)) throw error;
      const next = await renew(access, access !== token).catch(() => null);
      if (!next || access !== token || next === token) throw error;
      access = next;
    }
  }
};

type Jwk = { kty?: string; kid?: string; n?: string; e?: string };

let jwksCache: { uri: string; keys: Promise<Jwk[]> } | null = null;

const fetchJwks = (uri: string, options: FetchOptions, refresh: boolean): Promise<Jwk[]> => {
  if (!refresh && jwksCache?.uri === uri) return jwksCache.keys;
  const keys = (async () => {
    const response = await timedFetch(options, uri, { headers: { accept: "application/json" } });
    const body = (await readJson(response)) as { keys?: unknown } | undefined;
    if (!response.ok || !Array.isArray(body?.keys) ||
        !body.keys.some((key: Jwk | null) => key?.kty === "RSA" && key.n && key.e)) {
      throw new ChatGptError(
        "identity_verification_unavailable",
        "ChatGPT identity verification is temporarily unavailable. Try again shortly.",
        true,
      );
    }
    return body.keys as Jwk[];
  })();
  jwksCache = { uri, keys };
  keys.catch(() => {
    if (jwksCache?.keys === keys) jwksCache = null;
  });
  return keys;
};

const decodeSegment = (segment: string): Uint8Array<ArrayBuffer> => {
  const padded = segment.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0)) as Uint8Array<ArrayBuffer>;
};

const invalidIdToken = () =>
  new ChatGptError("invalid_id_token", "ChatGPT's identity couldn't be verified. Sign in again.");

const checkChatGptIdToken = async (
  idToken: string,
  expected: { clientId: string; nonce?: string; now?: number },
  options: FetchOptions,
  refreshKeys?: Jwk[],
): Promise<ChatGptIdentity> => {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw invalidIdToken();
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(decodeSegment(headerPart))) as Record<string, unknown>;
    claims = JSON.parse(new TextDecoder().decode(decodeSegment(payloadPart))) as Record<string, unknown>;
  } catch {
    throw invalidIdToken();
  }
  if (!header || !claims || header.alg !== "RS256" || !signaturePart) throw invalidIdToken();
  const discovery = await chatGptDiscovery(options);
  const now = Math.floor((expected.now ?? serverNow()) / 1000);
  const audience = claims.aud;
  const audiences = Array.isArray(audience) ? audience : [audience];
  if (
    claims.iss !== discovery.issuer ||
    !audiences.includes(expected.clientId) ||
    (claims.azp !== undefined && claims.azp !== expected.clientId) ||
    (audiences.length > 1 && claims.azp !== expected.clientId) ||
    typeof claims.exp !== "number" ||
    (!refreshKeys && claims.exp + CLOCK_SKEW_S < now) ||
    typeof claims.iat !== "number" ||
    (!refreshKeys && claims.iat - CLOCK_SKEW_S > now) ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    (expected.nonce !== undefined && claims.nonce !== expected.nonce)
  ) {
    throw invalidIdToken();
  }
  const findKey = (keys: Jwk[]) =>
    keys.find(
      (key) =>
        key.kty === "RSA" &&
        typeof key.n === "string" &&
        typeof key.e === "string" &&
        (header.kid === undefined || key.kid === header.kid),
    );
  let jwk = findKey(refreshKeys ?? await fetchJwks(discovery.jwks_uri, options, false));
  if (!jwk) jwk = findKey(await fetchJwks(discovery.jwks_uri, options, true));
  if (!jwk) throw invalidIdToken();
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      decodeSegment(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw invalidIdToken();

  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, 320) : undefined;
  const email = text(claims.email);
  const name = text(claims.name);
  return {
    subject: claims.sub,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
  };
};

export const verifyChatGptIdToken = async (
  idToken: string,
  expected: { clientId: string; nonce?: string; now?: number },
  options: FetchOptions = {},
): Promise<ChatGptIdentity> => checkChatGptIdToken(idToken, expected, options);
