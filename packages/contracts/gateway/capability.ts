import type { CloudExecutionSelection } from "../agent-engine.js";
import type { StellaUsageLimitCause, StellaUsageLimitReason } from "../stella-usage-limit.js";
import { HYBRID_JWS_ALGORITHM, type HybridPublicJwk } from "../hybrid-jws.js";

export const GATEWAY_CAPABILITY_AUDIENCE = "stella-model-gateway" as const;

export type CapabilityAudience = typeof GATEWAY_CAPABILITY_AUDIENCE;

export const GATEWAY_CAPABILITY_ISSUERS = {
  cloudBuilder: "stella-cloud-builder",
} as const;

export type GatewayCapabilityIssuer =
  (typeof GATEWAY_CAPABILITY_ISSUERS)[keyof typeof GATEWAY_CAPABILITY_ISSUERS];

export const GATEWAY_CAPABILITY_ALGORITHM = "ES256" as const;
export const GATEWAY_CAPABILITY_HYBRID_ALGORITHM = HYBRID_JWS_ALGORITHM;

export type GatewayCapabilityKind = "session" | "turn";

export const MANAGED_MODEL_AUDIENCES = ["free", "plus", "pro", "max"] as const;

export type ManagedModelAudience = (typeof MANAGED_MODEL_AUDIENCES)[number];

export type GatewayNativeCredentialProvider = "chatgpt";

export const GATEWAY_BUDGET_UNLIMITED = -1;

export type GatewayTurnBinding = {
  turnId: string;
  conversationId: string;
  execution: CloudExecutionSelection;
};

export type GatewayCapabilityClaims = {
  iss: GatewayCapabilityIssuer;
  aud: CapabilityAudience;
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  gen: string;
  kind: GatewayCapabilityKind;
  audience: ManagedModelAudience;
  agentTypes?: string[];
  budgetMicroCents: number;
  maxRequests?: number;
  dpk?: string;
  dpq?: string;
  turn?: GatewayTurnBinding;
  credential?: GatewayNativeCredentialProvider;
  ledgerScope?: "owner-relay-v2";
  usageLimit?: StellaUsageLimitReason;
  usageCause?: StellaUsageLimitCause;
  /**
   * The account has no hosted models and runs on its own AI: a refusal is worded with STELLA_OWN_AI_NEEDED_MESSAGE.
   * Its own claim rather than `usageCause: "own_ai"`, which gateways from before it refuse outright.
   */
  ownAi?: true;
  lighterUntil?: number;
};

export const GATEWAY_SESSION_CAPABILITY_TTL_MS = 60 * 60 * 1000;
export const GATEWAY_TURN_CAPABILITY_TTL_MS = 30 * 60 * 1000;
export const GATEWAY_CAPABILITY_CLOCK_SKEW_S = 60;

// Derive from the host's WebCrypto definitions: Node/Bun expose the JWK type
type GatewayJsonWebKey = Exclude<Awaited<ReturnType<typeof crypto.subtle.exportKey>>, ArrayBuffer>;

/** `staged` on a hybrid key keeps its issuer's ES256 keys accepted; a hybrid key without it retires them. */
export type GatewayJwks = {
  keys: Array<{
    kid: string;
    jwk: GatewayJsonWebKey | HybridPublicJwk;
    issuer: GatewayCapabilityIssuer;
    staged?: boolean;
  }>;
};

export const isManagedModelAudience = (
  value: unknown,
): value is ManagedModelAudience =>
  typeof value === "string" &&
  (MANAGED_MODEL_AUDIENCES as readonly string[]).includes(value);

export type GatewayCapabilityCloseRequest = {
  jti: string;
  budgetMicroCents: number;
  expiresAt: number;
  ownerId?: string;
  generation?: string;
};

export type GatewayCapabilityCloseResult = {
  spentMicroCents: number;
  reservedMicroCents: number;
};
