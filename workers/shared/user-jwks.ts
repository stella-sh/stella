import {
  HYBRID_JWS_ALGORITHM,
  HYBRID_JWS_LABELS,
  parseHybridPublicJwk,
  verifyHybridJwsSignature,
} from "../../packages/contracts/hybrid-jws.js";
import type { AuthKeysRpc } from "./auth-keys.js";
import { releasingStub } from "./rpc-release.js";

export const USER_JWKS_TTL_MS = 10 * 60_000;
export const USER_JWKS_MIN_REFETCH_MS = 60_000;
export const USER_JWKS_FAILURE_BACKOFF_MS = 5_000;
export const USER_JWKS_MAX_STALE_MS = 6 * 60 * 60_000;
const USER_JWKS_LOAD_TIMEOUT_MS = 5_000;

export type UserJwksSource = {
  issuer: string;
  via: "binding" | "public_url";
  load: () => Promise<unknown>;
};

export const USER_JWT_CLASSICAL_ALGORITHM = "RS256" as const;
export const USER_JWT_HYBRID_ALGORITHM = HYBRID_JWS_ALGORITHM;

export type UserJwtAlgorithm = typeof USER_JWT_CLASSICAL_ALGORITHM | typeof USER_JWT_HYBRID_ALGORITHM;

export const isUserJwtAlgorithm = (value: unknown): value is UserJwtAlgorithm =>
  value === USER_JWT_CLASSICAL_ALGORITHM || value === USER_JWT_HYBRID_ALGORITHM;

export type UserVerificationKey =
  | { alg: typeof USER_JWT_CLASSICAL_ALGORITHM; key: CryptoKey }
  | { alg: typeof USER_JWT_HYBRID_ALGORITHM; publicKey: Uint8Array };

export type UserKeyResult =
  | { ok: true; key: UserVerificationKey }
  | { ok: false; reason: "jwks_unavailable" | "unknown_kid" | "invalid_jwk" | "classical_refused" };

type KeySet = {
  keys: Map<string, JsonWebKey>;
  hybrid: Map<string, Uint8Array>;
  hybridOnly: boolean;
  imported: Map<string, CryptoKey>;
  fetchedAtMs: number;
};

/** Issuers this isolate has seen serve an unstaged hybrid key: their RS256 JWTs stay refused here. */
const hybridOnlyIssuers = new Set<string>();

type RefreshFailure = { atMs: number; reason: string };

const keySets = new Map<string, KeySet>();
const failures = new Map<string, RefreshFailure>();

export const bindingJwksSource = (issuer: string, binding: unknown): UserJwksSource => ({
  issuer,
  via: "binding",
  load: () => releasingStub(binding as AuthKeysRpc).publicJwks(),
});

export const publicUrlJwksSource = (issuer: string, fetchImpl: typeof fetch): UserJwksSource => ({
  issuer,
  via: "public_url",
  load: async () => {
    const response = await fetchImpl(`${issuer.replace(/\/+$/, "")}/api/auth/jwks`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(USER_JWKS_LOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`http_${response.status}`);
    return await response.json();
  },
});

const signingKeys = (body: unknown): Pick<KeySet, "keys" | "hybrid" | "hybridOnly"> => {
  const keys = new Map<string, JsonWebKey>();
  const hybrid = new Map<string, Uint8Array>();
  let hybridOnly = false;
  const raw = body && typeof body === "object" && "keys" in body && Array.isArray(body.keys) ? body.keys : [];
  for (const entry of raw as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const jwk = entry as Record<string, unknown>;
    if (typeof jwk.kid !== "string") continue;
    if (jwk.kty === "AKP") {
      const publicKey = parseHybridPublicJwk(jwk);
      if (!publicKey || (jwk.use !== undefined && jwk.use !== "sig")) continue;
      hybrid.set(jwk.kid, publicKey);
      if (jwk.staged !== true) hybridOnly = true;
      continue;
    }
    if (jwk.kty !== "RSA") continue;
    if (typeof jwk.n !== "string" || typeof jwk.e !== "string") continue;
    if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
    if (jwk.use !== undefined && jwk.use !== "sig") continue;
    if (jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes("verify"))) continue;
    keys.set(jwk.kid, { kty: "RSA", n: jwk.n, e: jwk.e });
  }
  return { keys, hybrid, hybridOnly };
};

const failureReason = (error: unknown): string => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.slice(0, 300);
};

const withTimeout = async <T>(operation: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("jwks_load_timeout")), timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const refresh = async (source: UserJwksSource, previous: KeySet | undefined): Promise<KeySet | RefreshFailure> => {
  const startedAtMs = Date.now();
  try {
    const loaded = signingKeys(await withTimeout(source.load(), USER_JWKS_LOAD_TIMEOUT_MS));
    if (loaded.keys.size === 0 && loaded.hybrid.size === 0) throw new Error("jwks_has_no_signing_keys");
    const keySet: KeySet = { ...loaded, imported: new Map(), fetchedAtMs: Date.now() };
    keySets.set(source.issuer, keySet);
    if (keySet.hybridOnly) hybridOnlyIssuers.add(source.issuer);
    failures.delete(source.issuer);
    console.log(
      JSON.stringify({
        event: "user_jwks_loaded",
        issuer: source.issuer,
        via: source.via,
        keys: keySet.keys.size,
        hybridKeys: keySet.hybrid.size,
        hybridOnly: hybridOnlyIssuers.has(source.issuer),
        ms: keySet.fetchedAtMs - startedAtMs,
      }),
    );
    return keySet;
  } catch (error) {
    const failure = { atMs: Date.now(), reason: failureReason(error) };
    failures.set(source.issuer, failure);
    console.warn(
      JSON.stringify({
        event: "user_jwks_refresh_failed",
        issuer: source.issuer,
        via: source.via,
        reason: failure.reason,
        ms: failure.atMs - startedAtMs,
        lastGoodAgeMs: previous ? failure.atMs - previous.fetchedAtMs : null,
      }),
    );
    return failure;
  }
};

const holds = (keySet: KeySet | undefined, alg: UserJwtAlgorithm, kid: string): boolean =>
  (alg === USER_JWT_HYBRID_ALGORITHM ? keySet?.hybrid : keySet?.keys)?.has(kid) === true;

const resolveKeySet = async (source: UserJwksSource, alg: UserJwtAlgorithm, kid: string): Promise<KeySet | null> => {
  const now = Date.now();
  const cached = keySets.get(source.issuer);
  const ageMs = cached ? now - cached.fetchedAtMs : Number.POSITIVE_INFINITY;
  const due =
    ageMs >= USER_JWKS_TTL_MS || (!holds(cached, alg, kid) && ageMs >= USER_JWKS_MIN_REFETCH_MS);
  if (!due) return cached ?? null;
  const lastFailure = failures.get(source.issuer);
  const refreshed =
    lastFailure && now - lastFailure.atMs < USER_JWKS_FAILURE_BACKOFF_MS
      ? lastFailure
      : await refresh(source, cached);
  if ("keys" in refreshed) return refreshed;
  if (cached && Date.now() - cached.fetchedAtMs < USER_JWKS_MAX_STALE_MS && holds(cached, alg, kid)) return cached;
  return null;
};

export const userSigningKey = async (
  source: UserJwksSource,
  alg: UserJwtAlgorithm,
  kid: string,
): Promise<UserKeyResult> => {
  if (alg === USER_JWT_CLASSICAL_ALGORITHM && hybridOnlyIssuers.has(source.issuer)) {
    return { ok: false, reason: "classical_refused" };
  }
  const keySet = await resolveKeySet(source, alg, kid);
  if (!keySet) return { ok: false, reason: "jwks_unavailable" };
  if (alg === USER_JWT_HYBRID_ALGORITHM) {
    const publicKey = keySet.hybrid.get(kid);
    return publicKey ? { ok: true, key: { alg, publicKey } } : { ok: false, reason: "unknown_kid" };
  }
  if (keySet.hybridOnly || hybridOnlyIssuers.has(source.issuer)) return { ok: false, reason: "classical_refused" };
  const existing = keySet.imported.get(kid);
  if (existing) return { ok: true, key: { alg, key: existing } };
  const jwk = keySet.keys.get(kid);
  if (!jwk) return { ok: false, reason: "unknown_kid" };
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    keySet.imported.set(kid, key);
    return { ok: true, key: { alg, key } };
  } catch {
    return { ok: false, reason: "invalid_jwk" };
  }
};

export const verifyUserJwtSignature = async (token: string, key: UserVerificationKey): Promise<boolean> => {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  if (key.alg === USER_JWT_HYBRID_ALGORITHM) {
    return verifyHybridJwsSignature(token, key.publicKey, HYBRID_JWS_LABELS.sessionJwt);
  }
  const base64 = (parts[2] as string).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  const signature = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key.key,
    signature,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
};
