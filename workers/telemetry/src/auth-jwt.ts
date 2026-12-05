import { userSigningKey, type UserJwksSource } from "../../shared/user-jwks.js";
import { CLOCK_SKEW_S } from "./constants.js";

export type VerifyResult =
  | { ok: true; ownerId: string }
  | { ok: false; reason: string; retryable: boolean };

const fail = (reason: string, retryable = false): VerifyResult => ({ ok: false, reason, retryable });

const decode = (value: string): Uint8Array => {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const objectSegment = (value: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(decode(value)));
    return typeof parsed === "object" && parsed !== null
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
};

const matchesAudience = (value: unknown): boolean =>
  value === "stella" || (Array.isArray(value) && value.includes("stella"));

export const verifyUserToken = async (token: string, keys: UserJwksSource): Promise<VerifyResult> => {
  const issuer = keys.issuer.replace(/\/+$/, "");
  if (!issuer) return fail("issuer_not_configured", true);
  const parts = token.split(".");
  if (parts.length !== 3) return fail("malformed");
  const header = objectSegment(parts[0]!);
  const payload = objectSegment(parts[1]!);
  if (!header || !payload || header.alg !== "RS256") return fail("malformed_or_alg");
  const kid = typeof header.kid === "string" ? header.kid : "";
  const subject = typeof payload.sub === "string" ? payload.sub.trim() : "";
  const exp = typeof payload.exp === "number" ? payload.exp : null;
  if (!kid || !subject || exp === null) return fail("missing_claim");
  const now = Math.floor(Date.now() / 1000);
  if (now > exp + CLOCK_SKEW_S) return fail("expired");
  if (typeof payload.nbf === "number" && now < payload.nbf - CLOCK_SKEW_S) return fail("not_yet_valid");
  if (typeof payload.iat === "number" && now < payload.iat - CLOCK_SKEW_S) return fail("issued_in_future");
  if (payload.iss !== issuer) return fail("wrong_issuer");
  if (!matchesAudience(payload.aud)) return fail("wrong_audience");

  const signingKey = await userSigningKey(keys, kid);
  if (!signingKey.ok) return fail(signingKey.reason, true);
  const key = signingKey.key;
  try {
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      decode(parts[2]!),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    return valid ? { ok: true, ownerId: subject } : fail("bad_signature");
  } catch {
    return fail("bad_signature");
  }
};
