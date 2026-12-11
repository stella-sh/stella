import type { CloudExecutionSelection } from "../agent-engine.js";
import type { StellaUsageLimitReason } from "../stella-usage-limit.js";

export const GATEWAY_CAPABILITY_AUDIENCE = "stella-model-gateway" as const;

export type CapabilityAudience = typeof GATEWAY_CAPABILITY_AUDIENCE;

export const GATEWAY_CAPABILITY_ISSUERS = {
  cloudBuilder: "stella-cloud-builder",
} as const;

export type GatewayCapabilityIssuer =
  (typeof GATEWAY_CAPABILITY_ISSUERS)[keyof typeof GATEWAY_CAPABILITY_ISSUERS];

export const GATEWAY_CAPABILITY_ALGORITHM = "ES256" as const;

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
  turn?: GatewayTurnBinding;
  credential?: GatewayNativeCredentialProvider;
  ledgerScope?: "owner-relay-v2";
  usageLimit?: StellaUsageLimitReason;
  /**
   * Near a paid limit: until this time (ms), conversations the gateway hasn't
   * seen on the plan's model start on the lighter one.
   */
  lighterUntil?: number;
};

export const GATEWAY_SESSION_CAPABILITY_TTL_MS = 60 * 60 * 1000;
export const GATEWAY_TURN_CAPABILITY_TTL_MS = 30 * 60 * 1000;
export const GATEWAY_CAPABILITY_CLOCK_SKEW_S = 60;

// Derive from the host's WebCrypto definitions: Node/Bun expose the JWK type
type GatewayJsonWebKey = Exclude<Awaited<ReturnType<typeof crypto.subtle.exportKey>>, ArrayBuffer>;

export type GatewayJwks = {
  keys: Array<{ kid: string; jwk: GatewayJsonWebKey; issuer: GatewayCapabilityIssuer }>;
};

export const isManagedModelAudience = (
  value: unknown,
): value is ManagedModelAudience =>
  typeof value === "string" &&
  (MANAGED_MODEL_AUDIENCES as readonly string[]).includes(value);

/** Cloud-builder asks the gateway to stop a replaced session capability taking new requests. */
export type GatewayCapabilityCloseRequest = {
  jti: string;
  budgetMicroCents: number;
  expiresAt: number;
  /** The owner and generation it was minted for: a capability the owner's relay gate accounts is closed there. */
  ownerId?: string;
  generation?: string;
};

/** What the closed capability had spent and still holds for requests in flight. */
export type GatewayCapabilityCloseResult = {
  spentMicroCents: number;
  reservedMicroCents: number;
};
