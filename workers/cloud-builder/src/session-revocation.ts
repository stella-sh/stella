import type { VerifiedToken, VerifyResult } from "./auth-jwt.js";
import { log, withInfrastructureDeadline } from "./build-session/shared/keys.js";
import { skipReplicasFor } from "./d1-replica.js";
import { ownerGateStub } from "./rpc-release.js";

export type SessionRevocations = {
  minIatMs: number;
  sessionIds: readonly string[];
};

export type SessionRevocation =
  | { minIatMs: number; sessionIds: readonly string[]; keepSockets?: true }
  | { sessionId: string };

export type SessionHolder = { issuedAtMs?: number; sessionId?: string };

export const sessionRevokedBy = (
  revocations: SessionRevocations,
  holder: SessionHolder,
): boolean => {
  // JWT `iat` has second precision.
  if (
    revocations.minIatMs > 0 &&
    (holder.issuedAtMs ?? 0) < Math.floor(revocations.minIatMs / 1000) * 1000
  )
    return true;
  return !!holder.sessionId && revocations.sessionIds.includes(holder.sessionId);
};

const REVOCATION_CACHE_MS = 30_000;
const REVOCATION_LOOKUP_TIMEOUT_MS = 8_000;
const REVOCATION_STALE_FALLBACK_MS = 10 * 60_000;
const CACHE_MAX = 10_000;
const cache = new Map<string, { revocations: SessionRevocations; fetchedAtMs: number }>();

export const forgetSessionRevocations = (ownerId: string): void => {
  cache.delete(ownerId);
};

const NO_REVOCATIONS: SessionRevocations = { minIatMs: 0, sessionIds: [] };

const isMissingRevocationMethod = (error: unknown): boolean =>
  error instanceof Error &&
  error.message.includes('does not implement the method "sessionRevocations"');

const ownerSessionRevocations = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES">,
  ownerId: string,
  fresh: boolean,
): Promise<SessionRevocations> => {
  const now = Date.now();
  const cached = cache.get(ownerId);
  if (!fresh && cached && now - cached.fetchedAtMs < REVOCATION_CACHE_MS) return cached.revocations;
  let revocations: SessionRevocations;
  try {
    revocations = await withInfrastructureDeadline(
      ownerGateStub(env.OWNER_GATES, ownerId).sessionRevocations(),
      REVOCATION_LOOKUP_TIMEOUT_MS,
      "session revocation lookup timed out",
    );
  } catch (error) {
    if (isMissingRevocationMethod(error)) return NO_REVOCATIONS;
    const known = cache.get(ownerId);
    if (known && Date.now() - known.fetchedAtMs < REVOCATION_STALE_FALLBACK_MS) {
      log("info", "session_revocations_stale_used", {
        ownerId,
        ageMs: Date.now() - known.fetchedAtMs,
        message: error instanceof Error ? error.message : String(error),
      });
      return known.revocations;
    }
    throw error;
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(ownerId, { revocations, fetchedAtMs: now });
  return revocations;
};

export type RevocationSource = (ownerId: string) => SessionRevocations | Promise<SessionRevocations>;

export const ownerGateRevocations =
  (env: Pick<Cloudflare.Env, "OWNER_GATES">, { fresh = false } = {}): RevocationSource =>
  (ownerId) =>
    ownerSessionRevocations(env, ownerId, fresh);

export const admitSession = async (
  token: VerifiedToken,
  revocations: RevocationSource,
): Promise<VerifyResult> => {
  let current: SessionRevocations;
  try {
    current = await revocations(token.ownerId);
  } catch (error) {
    return {
      ok: false,
      reason: `revocation_unavailable:${error instanceof Error ? error.message : "unknown"}`,
      retryable: true,
    };
  }
  return sessionRevokedBy(current, token)
    ? { ok: false, reason: "session_revoked", retryable: false }
    : { ok: true, token };
};

export const revokeOwnerSessions = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES">,
  ownerId: string,
  revocation: SessionRevocation,
): Promise<void> => {
  forgetSessionRevocations(ownerId);
  try {
    await ownerGateStub(env.OWNER_GATES, ownerId).revokeSessions(revocation);
  } finally {
    forgetSessionRevocations(ownerId);
  }
};

/** An ended session's row can outlive it on a D1 replica for this long at most; an older replica isn't believed. */
export const REPLICA_MAX_LAG_MS = 15 * 60_000;

/** The owner gate's own list, never a remembered one, and null unless the account is open. A failure throws. */
export const liveAccountRevocations = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES">,
  ownerId: string,
): Promise<SessionRevocations | null> =>
  await withInfrastructureDeadline(
    ownerGateStub(env.OWNER_GATES, ownerId).liveAccountRevocations(),
    REVOCATION_LOOKUP_TIMEOUT_MS,
    "session revocation lookup timed out",
  );

/**
 * Ends one session. When the owner gate can't record it, the account's sign-ins are read from the primary only
 * until no believed replica still has the session. Throws when neither could be recorded.
 */
export const revokeSessionOrSkipReplicas = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES" | "D1_REPLICA_READERS">,
  ownerId: string,
  sessionId: string,
): Promise<void> => {
  try {
    await revokeOwnerSessions(env, ownerId, { sessionId });
  } catch (error) {
    log("error", "session_revoke_failed", { message: error instanceof Error ? error.message : String(error) });
    await skipReplicasFor(env, ownerId, REPLICA_MAX_LAG_MS + 5 * 60_000);
  }
};
