import type { GatewayCapabilityClaims } from "@stella/contracts/gateway/capability";

/** How long a desktop call's cancel waits for a call that hasn't arrived yet (its own request id only). */
export const SESSION_CANCELLATION_TTL_MS = 10 * 60_000;

export type ManagedCancellationIdentity =
  | {
      kind: "turn";
      ownerId: string;
      ownerGeneration: string;
      capabilityId: string;
      requestId: string;
      turnId: string;
      conversationId: string;
      expiresAt: number;
    }
  | {
      /** A desktop call: one request id from one device of one owner generation. Its session capability
       * refreshes during a conversation, so the capability id isn't part of it. */
      kind: "session";
      ownerId: string;
      ownerGeneration: string;
      deviceKeyHash: string;
      requestId: string;
      expiresAt: number;
    };

export const managedCancellationIdentity = (args: {
  claims: GatewayCapabilityClaims;
  requestId: string;
  now: number;
}): ManagedCancellationIdentity | null => {
  const { claims } = args;
  if (claims.credential || claims.ledgerScope !== "owner-relay-v2") return null;
  if (claims.kind === "turn" && claims.turn) {
    return {
      kind: "turn",
      ownerId: claims.sub,
      ownerGeneration: claims.gen,
      capabilityId: claims.jti,
      requestId: args.requestId,
      turnId: claims.turn.turnId,
      conversationId: claims.turn.conversationId,
      expiresAt: claims.exp * 1_000,
    };
  }
  if (claims.kind === "session" && claims.dpk) {
    return {
      kind: "session",
      ownerId: claims.sub,
      ownerGeneration: claims.gen,
      deviceKeyHash: claims.dpk,
      requestId: args.requestId,
      expiresAt: args.now + SESSION_CANCELLATION_TTL_MS,
    };
  }
  return null;
};

export const managedCancellationKey = (
  identity: ManagedCancellationIdentity,
): string =>
  identity.kind === "session"
    ? JSON.stringify([
        "session",
        identity.ownerGeneration,
        identity.deviceKeyHash,
        identity.requestId,
      ])
    : JSON.stringify([
        identity.ownerGeneration,
        identity.capabilityId,
        identity.requestId,
        identity.turnId,
        identity.conversationId,
      ]);