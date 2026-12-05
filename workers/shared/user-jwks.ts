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

export type UserKeyResult =
  | { ok: true; key: CryptoKey }
  | { ok: false; reason: "jwks_unavailable" | "unknown_kid" | "invalid_jwk" };

type KeySet = {
  keys: Map<string, JsonWebKey>;
  imported: Map<string, CryptoKey>;
  fetchedAtMs: number;
};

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

const rsaSigningKeys = (body: unknown): Map<string, JsonWebKey> => {
  const keys = new Map<string, JsonWebKey>();
  const raw = body && typeof body === "object" && "keys" in body && Array.isArray(body.keys) ? body.keys : [];
  for (const entry of raw as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const jwk = entry as Record<string, unknown>;
    if (typeof jwk.kid !== "string" || jwk.kty !== "RSA") continue;
    if (typeof jwk.n !== "string" || typeof jwk.e !== "string") continue;
    if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
    if (jwk.use !== undefined && jwk.use !== "sig") continue;
    if (jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes("verify"))) continue;
    keys.set(jwk.kid, { kty: "RSA", n: jwk.n, e: jwk.e });
  }
  return keys;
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
    const keys = rsaSigningKeys(await withTimeout(source.load(), USER_JWKS_LOAD_TIMEOUT_MS));
    if (keys.size === 0) throw new Error("jwks_has_no_rsa_signing_keys");
    const keySet: KeySet = { keys, imported: new Map(), fetchedAtMs: Date.now() };
    keySets.set(source.issuer, keySet);
    failures.delete(source.issuer);
    console.log(
      JSON.stringify({
        event: "user_jwks_loaded",
        issuer: source.issuer,
        via: source.via,
        keys: keys.size,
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

const resolveKeySet = async (source: UserJwksSource, kid: string): Promise<KeySet | null> => {
  const now = Date.now();
  const cached = keySets.get(source.issuer);
  const ageMs = cached ? now - cached.fetchedAtMs : Number.POSITIVE_INFINITY;
  const due =
    ageMs >= USER_JWKS_TTL_MS || (!cached?.keys.has(kid) && ageMs >= USER_JWKS_MIN_REFETCH_MS);
  if (!due) return cached ?? null;
  const lastFailure = failures.get(source.issuer);
  const refreshed =
    lastFailure && now - lastFailure.atMs < USER_JWKS_FAILURE_BACKOFF_MS
      ? lastFailure
      : await refresh(source, cached);
  if ("keys" in refreshed) return refreshed;
  if (cached && Date.now() - cached.fetchedAtMs < USER_JWKS_MAX_STALE_MS && cached.keys.has(kid)) return cached;
  return null;
};

export const userSigningKey = async (source: UserJwksSource, kid: string): Promise<UserKeyResult> => {
  const keySet = await resolveKeySet(source, kid);
  if (!keySet) return { ok: false, reason: "jwks_unavailable" };
  const existing = keySet.imported.get(kid);
  if (existing) return { ok: true, key: existing };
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
    return { ok: true, key };
  } catch {
    return { ok: false, reason: "invalid_jwk" };
  }
};
