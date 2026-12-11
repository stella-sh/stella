import {
  generateHybridSigningKey,
  hybridPublicKey,
  hybridSign,
  hybridSignatureSizes,
  hybridVerify,
} from "./pq-hybrid.js";

/**
 * Hybrid compact JWS. A public contract: every signer and verifier of Stella-issued tokens follows it.
 *
 * Header:    {"alg":"ES256+ML-DSA-44","typ":"JWT","kid":<kid>}
 * Signature: base64url(hybridSign("p256+mldsa44", secret, <label>, ASCII(<header b64url> "." <payload b64url>)))
 *            = P-256 r||s (64, low-S) || ML-DSA-44 (2420). Both halves sign the "stella-hybrid-sig-v1" prefixed
 *            bytes from pq-hybrid.ts, so neither half is a valid ES256 or RS256 JWS signature.
 * Public JWK: {"kty":"AKP","alg":"ES256+ML-DSA-44","pub":base64url(P-256 uncompressed (65) || ML-DSA-44 (1312))}
 *            An optional "staged":true marks a key that does not yet retire its issuer's classical keys.
 * Secret:    "p256+mldsa44:" base64url(P-256 scalar (32) || ML-DSA-44 seed (32))
 * Labels:    one per token family (HYBRID_JWS_LABELS); a token verifies only under the label it was signed with.
 */

export const HYBRID_JWS_ALGORITHM = "ES256+ML-DSA-44" as const;
export const HYBRID_JWS_KEY_TYPE = "AKP" as const;
export const HYBRID_JWS_SIGNATURE_ALGORITHM = "p256+mldsa44" as const;

export const HYBRID_JWS_LABELS = {
  gatewayCapability: "stella-gateway-capability-jws-v1",
  sessionJwt: "stella-session-jwt-v1",
} as const;

export type HybridJwsLabel = (typeof HYBRID_JWS_LABELS)[keyof typeof HYBRID_JWS_LABELS];

export type HybridPublicJwk = { kty: typeof HYBRID_JWS_KEY_TYPE; alg: typeof HYBRID_JWS_ALGORITHM; pub: string };

const SECRET_PREFIX = `${HYBRID_JWS_SIGNATURE_ALGORITHM}:`;
const SIZES = hybridSignatureSizes(HYBRID_JWS_SIGNATURE_ALGORITHM);
const encoder = new TextEncoder();

export const base64UrlFromBytes = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] as number);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const bytesFromBase64Url = (value: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9_-]*$/u.test(value) || value.length % 4 === 1) return null;
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

export type HybridJwsSigningKey = { kid: string; secretKey: Uint8Array; publicKey: Uint8Array };

export const parseHybridJwsSecret = (value: string | undefined): Uint8Array | null => {
  const trimmed = value?.trim() ?? "";
  if (!trimmed.startsWith(SECRET_PREFIX)) return null;
  const bytes = bytesFromBase64Url(trimmed.slice(SECRET_PREFIX.length));
  if (!bytes || bytes.length !== SIZES.secretKey) return null;
  try {
    hybridPublicKey(HYBRID_JWS_SIGNATURE_ALGORITHM, bytes);
    return bytes;
  } catch {
    return null;
  }
};

export const importHybridJwsSigningKey = (secret: string, kid: string): HybridJwsSigningKey => {
  const secretKey = parseHybridJwsSecret(secret);
  if (!secretKey) throw new Error(`A hybrid signing key is "${SECRET_PREFIX}" followed by 64 base64url bytes.`);
  return { kid, secretKey, publicKey: hybridPublicKey(HYBRID_JWS_SIGNATURE_ALGORITHM, secretKey) };
};

export const generateHybridJwsKey = (): Readonly<{ secret: string; publicJwk: HybridPublicJwk }> => {
  const { secretKey, publicKey } = generateHybridSigningKey(HYBRID_JWS_SIGNATURE_ALGORITHM);
  return { secret: `${SECRET_PREFIX}${base64UrlFromBytes(secretKey)}`, publicJwk: hybridPublicJwk(publicKey) };
};

export const hybridPublicJwk = (publicKey: Uint8Array): HybridPublicJwk => ({
  kty: HYBRID_JWS_KEY_TYPE,
  alg: HYBRID_JWS_ALGORITHM,
  pub: base64UrlFromBytes(publicKey),
});

export const parseHybridPublicJwk = (jwk: unknown): Uint8Array | null => {
  if (!jwk || typeof jwk !== "object") return null;
  const record = jwk as Record<string, unknown>;
  if (record.kty !== HYBRID_JWS_KEY_TYPE || record.alg !== HYBRID_JWS_ALGORITHM) return null;
  if ("priv" in record || "d" in record || typeof record.pub !== "string") return null;
  const publicKey = bytesFromBase64Url(record.pub);
  return publicKey && publicKey.length === SIZES.publicKey ? publicKey : null;
};

export const signHybridJws = (
  payload: Record<string, unknown>,
  key: HybridJwsSigningKey,
  label: HybridJwsLabel,
): string => {
  const header = { alg: HYBRID_JWS_ALGORITHM, typ: "JWT", kid: key.kid };
  const signingInput = `${base64UrlFromBytes(encoder.encode(JSON.stringify(header)))}.${base64UrlFromBytes(
    encoder.encode(JSON.stringify(payload)),
  )}`;
  const signature = hybridSign(HYBRID_JWS_SIGNATURE_ALGORITHM, key.secretKey, label, encoder.encode(signingInput));
  return `${signingInput}.${base64UrlFromBytes(signature)}`;
};

const VERIFIED_CACHE_LIMIT = 256;
const verified = new Map<string, true>();

const cacheKey = (publicKey: Uint8Array, label: HybridJwsLabel, token: string): string =>
  `${label}\u0000${base64UrlFromBytes(publicKey)}\u0000${token}`;

/** Checks only the signature of a three-segment compact JWS; the caller checks header and claims. */
export const verifyHybridJwsSignature = (token: string, publicKey: Uint8Array, label: HybridJwsLabel): boolean => {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const key = cacheKey(publicKey, label, token);
  if (verified.has(key)) {
    verified.delete(key);
    verified.set(key, true);
    return true;
  }
  const signature = bytesFromBase64Url(parts[2] as string);
  if (!signature || signature.length !== SIZES.signature) return false;
  const ok = hybridVerify(
    HYBRID_JWS_SIGNATURE_ALGORITHM,
    publicKey,
    label,
    encoder.encode(`${parts[0]}.${parts[1]}`),
    signature,
  );
  if (!ok) return false;
  verified.set(key, true);
  if (verified.size > VERIFIED_CACHE_LIMIT) verified.delete(verified.keys().next().value as string);
  return true;
};