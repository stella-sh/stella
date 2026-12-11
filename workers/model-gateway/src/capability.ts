import {
  GATEWAY_AUTHORIZATION_HEADER,
  GATEWAY_REQUEST_ID_HEADER,
} from "@stella/contracts/gateway/api";
import {
  GATEWAY_BUDGET_UNLIMITED,
  GATEWAY_CAPABILITY_AUDIENCE,
  GATEWAY_CAPABILITY_ISSUERS,
  type GatewayCapabilityClaims,
  type GatewayJwks,
} from "@stella/contracts/gateway/capability";
import {
  importCapabilityVerificationKeys,
  verifyCapability,
  type CapabilityVerificationFailure,
  type CapabilityVerificationKeys,
} from "@stella/contracts/gateway/jwt";
import { verifyDpopRequest } from "@stella/contracts/gateway/dpop";
import { bearerCredential } from "../../shared/bearer.js";
import { GatewayError } from "./errors.js";

export const RELAY_PROBE_SECRET_HEADER = "x-stella-relay-probe-secret" as const;

export type AuthenticatedCapability = {
  claims: GatewayCapabilityClaims;
  probe: boolean;
};

const DEVICE_KEY_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

const hasValidDeviceKeyHash = (claims: GatewayCapabilityClaims): boolean =>
  (claims.dpk === undefined || DEVICE_KEY_HASH_PATTERN.test(claims.dpk)) &&
  (claims.dpq === undefined || (claims.dpk !== undefined && DEVICE_KEY_HASH_PATTERN.test(claims.dpq)));

export const dpopRequestIdFrom = (request: Request): string =>
  request.headers.get(GATEWAY_REQUEST_ID_HEADER)?.trim() ?? "";

export const verifySessionDpop = async (args: {
  request: Request;
  auth: AuthenticatedCapability;
  now: number;
}): Promise<string | undefined> => {
  const { claims, probe } = args.auth;
  if (claims.kind !== "session" || probe) return undefined;
  if (!claims.dpk) {
    throw new GatewayError(
      401,
      "capability_invalid",
      "The session capability is not bound to a device key.",
    );
  }
  const result = await verifyDpopRequest({
    headers: args.request.headers,
    method: args.request.method,
    pathname: new URL(args.request.url).pathname,
    jti: claims.jti,
    requestId: dpopRequestIdFrom(args.request),
    expectedDeviceKeyHash: claims.dpk,
    ...(claims.dpq ? { expectedPqKeyHash: claims.dpq } : {}),
    now: args.now,
  });
  if (!result.ok) {
    throw new GatewayError(
      401,
      "dpop_invalid",
      `The device proof is invalid: ${result.reason}.`,
    );
  }
  return result.deviceKeyHash;
};

let keyCache: {
  raw: string;
  keys: Promise<CapabilityVerificationKeys>;
} | null = null;

const CAPABILITY_JWKS_PART = /^CAPABILITY_JWKS_[A-Z0-9_]+$/u;

type CapabilityJwksEnv = Pick<Env, "CAPABILITY_JWKS">;

const jwksParts = (env: CapabilityJwksEnv): Array<[string, string]> => [
  ["CAPABILITY_JWKS", env.CAPABILITY_JWKS ?? ""],
  ...Object.entries(env as unknown as Record<string, unknown>)
    .filter((entry): entry is [string, string] => CAPABILITY_JWKS_PART.test(entry[0]) && typeof entry[1] === "string")
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
];

const refuseAll = (why: string): GatewayJwks => {
  console.error(`[model-gateway] ${why}; refusing all capabilities`);
  return { keys: [] };
};

const mergeJwks = (parts: Array<[string, string]>): GatewayJwks => {
  const keys: GatewayJwks["keys"][number][] = [];
  for (const [name, raw] of parts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return refuseAll(`${name} is not a GatewayJwks document`);
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as GatewayJwks).keys)) {
      return refuseAll(`${name} is not a GatewayJwks document`);
    }
    keys.push(...(parsed as GatewayJwks).keys);
  }
  const kids = keys.map((key) => key.kid);
  if (new Set(kids).size !== kids.length) return refuseAll("CAPABILITY_JWKS and its CAPABILITY_JWKS_* parts list a kid twice");
  return { keys };
};

export const verificationKeys = (
  env: CapabilityJwksEnv,
): Promise<CapabilityVerificationKeys> => {
  const parts = jwksParts(env);
  const raw = JSON.stringify(parts);
  if (!keyCache || keyCache.raw !== raw) {
    keyCache = { raw, keys: importCapabilityVerificationKeys(mergeJwks(parts)) };
  }
  return keyCache.keys;
};

const MAX_CAPABILITY_LENGTH = 16_384 - "Bearer ".length;

export const bearerToken = (request: Request): string | null =>
  bearerCredential(
    request.headers.get(GATEWAY_AUTHORIZATION_HEADER),
    MAX_CAPABILITY_LENGTH,
  );

export const capabilityFailureError = (
  reason: CapabilityVerificationFailure,
): GatewayError => {
  switch (reason) {
    case "expired":
      return new GatewayError(
        401,
        "capability_expired",
        "The capability has expired.",
      );
    case "not_yet_valid":
      return new GatewayError(
        401,
        "capability_invalid",
        "The capability is not valid yet.",
      );
    case "classical_refused":
      return new GatewayError(
        401,
        "capability_invalid",
        "The capability's signature algorithm is retired for its issuer.",
      );
    case "unknown_key":
      return new GatewayError(
        401,
        "capability_invalid",
        "The capability was signed by an unknown key.",
      );
    case "bad_signature":
      return new GatewayError(
        401,
        "capability_invalid",
        "The capability signature is invalid.",
      );
    case "issuer_mismatch":
    case "audience_mismatch":
    case "invalid_claims":
    case "malformed":
    default:
      return new GatewayError(
        401,
        "capability_invalid",
        "The capability is malformed.",
      );
  }
};

const constantTimeEqual = (a: string, b: string): boolean => {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
};

type RelayProbeEnv = { STELLA_RELAY_PROBE_SECRET?: string };

export const probeCapability = (
  request: Request,
  env: RelayProbeEnv,
  now: number,
): GatewayCapabilityClaims | null => {
  const header = request.headers.get(RELAY_PROBE_SECRET_HEADER)?.trim();
  const secret = env.STELLA_RELAY_PROBE_SECRET?.trim();
  if (!header || !secret || !constantTimeEqual(header, secret)) return null;
  const nowSeconds = Math.floor(now / 1000);
  return {
    iss: GATEWAY_CAPABILITY_ISSUERS.cloudBuilder,
    aud: GATEWAY_CAPABILITY_AUDIENCE,
    sub: "probe|stella-ops",
    jti: `probe-${crypto.randomUUID()}`,
    iat: nowSeconds,
    exp: nowSeconds + 300,
    gen: "probe",
    kind: "session",
    audience: "pro",
    budgetMicroCents: GATEWAY_BUDGET_UNLIMITED,
  };
};

export const authenticateCapability = async (
  request: Request,
  env: Pick<Env, "CAPABILITY_JWKS"> & RelayProbeEnv,
  options: { now?: number; allowProbe?: boolean } = {},
): Promise<AuthenticatedCapability> => {
  const now = options.now ?? Date.now();
  if (options.allowProbe) {
    const probe = probeCapability(request, env, now);
    if (probe) return { claims: probe, probe: true };
  }
  const token = bearerToken(request);
  if (!token) {
    throw new GatewayError(
      401,
      "unauthorized",
      "A capability bearer token is required.",
    );
  }
  const keys = await verificationKeys(env);
  const result = await verifyCapability(token, keys, { now });
  if (!result.ok) throw capabilityFailureError(result.reason);
  if (!hasValidDeviceKeyHash(result.claims)) {
    throw capabilityFailureError("invalid_claims");
  }
  return { claims: result.claims, probe: false };
};
