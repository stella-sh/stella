import {
  HYBRID_JWS_LABELS,
  hybridPublicJwk,
  importHybridJwsSigningKey,
  signHybridJws,
  type HybridJwsSigningKey,
} from "@stella/contracts/hybrid-jws";
import { configured } from "./config.js";

/**
 * publish: the hybrid key is served (staged) and session JWTs stay RS256.
 * sign:    session JWTs are hybrid; the key stays staged, so verifiers still accept RS256 from this issuer.
 * enforce: the key is served unstaged, which retires this issuer's RS256 JWTs at every verifier.
 */
export type SessionJwtRollout = "publish" | "sign" | "enforce";

export type HybridSessionJwt = { key: HybridJwsSigningKey; rollout: SessionJwtRollout };

let cached: { secret: string; kid: string; key: HybridJwsSigningKey } | null = null;

const signingKey = (secret: string, kid: string): HybridJwsSigningKey => {
  if (cached && cached.secret === secret && cached.kid === kid) return cached.key;
  const key = importHybridJwsSigningKey(secret, kid);
  cached = { secret, kid, key };
  return key;
};

/** Null only while no hybrid kid is set; a kid without a usable key throws rather than fall back to RS256. */
export const hybridSessionJwt = (env: unknown): HybridSessionJwt | null => {
  const kid = configured(env, "SESSION_JWT_HYBRID_KID");
  if (!kid) return null;
  const secret = configured(env, "SESSION_JWT_HYBRID_KEY");
  if (!secret) throw new Error("SESSION_JWT_HYBRID_KID is set without SESSION_JWT_HYBRID_KEY.");
  const key = signingKey(secret, kid);
  const rollout = configured(env, "SESSION_JWT_HYBRID_ROLLOUT");
  return { key, rollout: rollout === "publish" || rollout === "sign" ? rollout : "enforce" };
};

export const hybridSessionSigner = (env: unknown): HybridJwsSigningKey | null => {
  const hybrid = hybridSessionJwt(env);
  return hybrid && hybrid.rollout !== "publish" ? hybrid.key : null;
};

export const signHybridSessionJwt = (payload: Record<string, unknown>, key: HybridJwsSigningKey): string =>
  signHybridJws(payload, key, HYBRID_JWS_LABELS.sessionJwt);

export const hybridSessionJwk = (hybrid: HybridSessionJwt): Record<string, unknown> => ({
  ...hybridPublicJwk(hybrid.key.publicKey),
  kid: hybrid.key.kid,
  use: "sig",
  ...(hybrid.rollout === "enforce" ? {} : { staged: true }),
});
