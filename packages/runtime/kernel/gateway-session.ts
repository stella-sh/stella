import {
  markStellaUsageLimit,
  STELLA_USAGE_LIMIT_MESSAGES,
  STELLA_GATEWAY_LIMIT_CODES,
  stellaUsageLimitReasonOfRefusal,
} from "@stella/contracts/stella-usage-limit";
import { STELLA_SESSION_UNAVAILABLE_MESSAGE } from "@stella/contracts/gateway/model-unavailable";
import { steadyNow } from "@stella/contracts/server-clock";
import { REQUEST_BUDGET_MS, withDeadline } from "@stella/contracts/request-deadline";
import {
  GATEWAY_SESSION_CAPABILITY_PATH,
  type GatewayErrorBody,
  type GatewaySessionCapabilityRequest,
  type GatewaySessionCapabilityResponse,
} from "@stella/contracts/gateway/api";
import {
  GATEWAY_DPOP_MAX_SKEW_MS,
  GATEWAY_DPOP_ALG_HEADER,
  GATEWAY_DPOP_HEADER,
  GATEWAY_DPOP_KEY_HEADER,
  GATEWAY_DPOP_TS_HEADER,
  base64UrlEncode,
  deviceExchangeSigningInput,
  devicePqKeyHash,
  dpopSigningInput,
  serverAcceptsHybridDeviceProofs,
  type GatewayDeviceKeyProof,
} from "@stella/contracts/gateway/dpop";
import { normalizeStellaSiteUrl } from "@stella/contracts/stella-api";
import { GATEWAY_BUDGET_UNLIMITED } from "@stella/contracts/gateway/capability";
import {
  ANON_TRIAL_CAPABILITY_PATH,
  ANON_TRIAL_DEVICE_OWNER,
  ANON_TRIAL_SIGN_IN_MESSAGE,
  isAnonTrialSubject,
  type AnonTrialCapabilityRequest,
} from "@stella/contracts/anon-trial";
import type { DeviceSigner } from "@stella/node-shared/home/device.js";
import { sleep } from "@stella/node-shared/shared/effect-timers.js";
import { trialMachineId } from "./trial-machine.js";
import { isLentAi, LENT_AI_CAPABILITY } from "./lent-ai.js";

export const GATEWAY_SESSION_CAPABILITY_REFRESH_SKEW_MS = 60_000;
const GATEWAY_SESSION_EXCHANGE_TIMEOUT_MS = 15_000;

export const STELLA_GATEWAY_UNCONFIGURED_MESSAGE =
  "Stella model gateway is not configured: the model catalog did not advertise gateway.origin (MODEL_GATEWAY_URL on the backend).";
export const STELLA_GATEWAY_CHALLENGE_REQUIRED_MESSAGE =
  "Stella needs to verify you're human before continuing.";
export const STELLA_GATEWAY_DEVICE_VERIFICATION_MESSAGE =
  "This device could not be verified. Restart Stella and try again.";

const knownGatewayOrigins = new Map<string, string>();

const gatewayClockOffsets = new Map<string, number>();
const GATEWAY_CLOCK_TOLERANCE_MS = 30_000;

const clockKey = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
};

export const gatewayNow = (gatewayUrl: string | null | undefined): number =>
  steadyNow() + (gatewayUrl ? (gatewayClockOffsets.get(clockKey(gatewayUrl)) ?? 0) : 0);

export const gatewayClockOffsetMs = (gatewayUrl: string): number =>
  gatewayNow(gatewayUrl) - Date.now();

export const noteGatewayClock = (
  gatewayUrl: string,
  response: Response,
  sentAt: number,
  receivedAt: number,
): boolean => {
  const serverMs = Date.parse(response.headers.get("date") ?? "");
  if (!Number.isFinite(serverMs)) return false;
  const key = clockKey(gatewayUrl);
  const measured = serverMs + 500 - (sentAt + receivedAt) / 2;
  const slack = GATEWAY_CLOCK_TOLERANCE_MS + Math.max(0, receivedAt - sentAt) / 2;
  const next = Math.abs(measured) <= slack ? 0 : Math.round(measured);
  const previous = gatewayClockOffsets.get(key) ?? 0;
  if (Math.abs(next - previous) <= slack) return false;
  if (next === 0) gatewayClockOffsets.delete(key);
  else gatewayClockOffsets.set(key, next);
  const offset = gatewayClockOffsetMs(gatewayUrl);
  console.warn(
    Math.abs(offset) <= slack
      ? `[gateway-session] This computer's clock agrees with ${key} again.`
      : `[gateway-session] This computer's clock is ${describeClockOffset(offset)} ${key}; device proofs use the gateway's time.`,
  );
  return true;
};

const describeClockOffset = (offsetMs: number): string => {
  const minutes = Math.round(Math.abs(offsetMs) / 60_000);
  const amount =
    minutes >= 120
      ? `${Math.round(minutes / 60)} hours`
      : minutes >= 2
        ? `${minutes} minutes`
        : `${Math.round(Math.abs(offsetMs) / 1000)} seconds`;
  return `${amount} ${offsetMs > 0 ? "behind" : "ahead of"}`;
};

export const gatewayDeviceVerificationError = (gatewayUrl: string): Error => {
  const offset = gatewayClockOffsetMs(gatewayUrl);
  if (Math.abs(offset) <= GATEWAY_DPOP_MAX_SKEW_MS / 2) {
    return new Error(STELLA_GATEWAY_DEVICE_VERIFICATION_MESSAGE);
  }
  return new Error(
    `This device could not be verified: its clock is ${describeClockOffset(offset)} the real time. Turn on setting the time automatically in this computer's date and time settings, then try again.`,
  );
};

const siteKey = (siteBaseUrl: string): string =>
  normalizeStellaSiteUrl(siteBaseUrl);

export const normalizeGatewayOrigin = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.search || url.hash) return null;
    return trimmed;
  } catch {
    return null;
  }
};

export const rememberStellaGatewayOrigin = (
  siteBaseUrl: string,
  gatewayOrigin: string,
): void => {
  const normalized = normalizeGatewayOrigin(gatewayOrigin);
  if (!normalized) {
    throw new Error(`Invalid Stella model gateway origin: ${gatewayOrigin}`);
  }
  knownGatewayOrigins.set(siteKey(siteBaseUrl), normalized);
};

export const getRememberedStellaGatewayOrigin = (
  siteBaseUrl: string | null | undefined,
): string | null =>
  siteBaseUrl ? (knownGatewayOrigins.get(siteKey(siteBaseUrl)) ?? null) : null;

type CapabilityCacheEntry = {
  capability: string;
  expiresAt: number;
};

const capabilityCache = new Map<string, CapabilityCacheEntry>();
const inFlightExchanges = new Map<string, Promise<CapabilityCacheEntry>>();
const refreshDemand = new Map<string, Map<symbol, number>>();
/**
 * When a session start last spent its whole wait on a busy gateway. A start soon after (the chat's own retry of the
 * same turn) tries once instead of waiting the window out again, so a long outage doesn't stack one wait per retry.
 */
const busyWindowSpentAt = new Map<string, number>();

const REFRESH_JOIN_ROUNDS = 3;

export const CAPABILITY_RETRY_DELAYS_MS = [750, 2_000, 4_000] as const;

const gatewayErrorCode = async (response: Response): Promise<unknown> => {
  try {
    const payload = (await response.clone().json()) as { error?: { code?: unknown } } | null;
    return payload?.error?.code;
  } catch {
    return undefined;
  }
};

export const capabilityRefusalRetryable = async (response: Response): Promise<boolean> => {
  if (response.status !== 402 && response.status !== 429) return false;
  const code = await gatewayErrorCode(response);
  return (response.status === 402 && code === "budget_exhausted") || (response.status === 429 && code === "request_limit");
};

const capabilityCovers = (entry: CapabilityCacheEntry, minimumMicroCents: number | undefined): boolean => {
  if (minimumMicroCents === undefined) return true;
  const budget = decodeJwtPayload(entry.capability)?.budgetMicroCents;
  return typeof budget !== "number" || budget === GATEWAY_BUDGET_UNLIMITED || budget >= minimumMicroCents;
};

const pendingDemandOf = (key: string): number | undefined => {
  const demand = refreshDemand.get(key);
  if (!demand || demand.size === 0) return undefined;
  let total = 0;
  for (const minimum of demand.values()) total += minimum;
  return total > 0 ? total : undefined;
};

export const forgetGatewaySessionCapabilities = (): void => {
  capabilityCache.clear();
};

export const decodeJwtPayload = (
  token: string,
): Record<string, unknown> | null => {
  const [, payload] = token.split(".");
  if (!payload) return null;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return decoded && typeof decoded === "object"
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const jwtStringClaim = (
  payload: Record<string, unknown>,
  claim: string,
): string =>
  typeof payload[claim] === "string" ? payload[claim].trim() : "";

export const ownerIdFromBetterAuthToken = (token: string): string | null => {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  return jwtStringClaim(payload, "sub") || null;
};

export const isTrialSessionCapability = (capability: string): boolean => {
  const payload = decodeJwtPayload(capability);
  return payload ? isAnonTrialSubject(jwtStringClaim(payload, "sub")) : false;
};

export const trialSignInRequiredResponse = (): Response =>
  new Response(
    JSON.stringify({
      error: { code: "sign_in_required", message: ANON_TRIAL_SIGN_IN_MESSAGE },
    }),
    { status: 403, headers: { "content-type": "application/json" } },
  );

export const sessionCapabilityJti = (capability: string): string | null => {
  const payload = decodeJwtPayload(capability);
  if (!payload) return null;
  return jwtStringClaim(payload, "jti") || null;
};

const CLASSICAL_PROOF_SERVER_RECHECK_MS = 60 * 60_000;
const classicalProofServers = new Map<string, number>();

export const hybridDeviceProofsFor = (signer: DeviceSigner, server: string): boolean =>
  Boolean(signer.hybrid) && (classicalProofServers.get(clockKey(server)) ?? 0) <= steadyNow();

/** Only a server that does not advertise hybrid device proofs ever gets a classical fallback. */
export const noteHybridProofRefused = (server: string, response: Response): boolean => {
  if (serverAcceptsHybridDeviceProofs(response.headers)) return false;
  classicalProofServers.set(clockKey(server), steadyNow() + CLASSICAL_PROOF_SERVER_RECHECK_MS);
  return true;
};

export const noteClassicalProofRefused = (signer: DeviceSigner, server: string, response: Response): boolean => {
  if (!signer.hybrid || !serverAcceptsHybridDeviceProofs(response.headers)) return false;
  classicalProofServers.delete(clockKey(server));
  return true;
};

export const deviceKeyProofForSigner = async (args: {
  signer: DeviceSigner;
  ownerId: string;
  gatewayOrigin: string;
  now: number;
  hybrid: boolean;
}): Promise<GatewayDeviceKeyProof> => {
  const input = deviceExchangeSigningInput({
    ownerId: args.ownerId,
    gatewayOrigin: args.gatewayOrigin,
    timestamp: args.now,
  });
  const hybrid = args.hybrid ? args.signer.hybrid : undefined;
  return hybrid
    ? {
        alg: hybrid.alg,
        publicKey: base64UrlEncode(hybrid.publicKey),
        signature: await hybrid.sign(input),
        timestamp: args.now,
      }
    : {
        alg: args.signer.alg,
        publicKey: base64UrlEncode(args.signer.rawPublicKey),
        signature: await args.signer.sign(input),
        timestamp: args.now,
      };
};

export const dpopHeadersForSessionCapability = async (args: {
  signer: DeviceSigner;
  capability: string;
  method: string;
  pathname: string;
  requestId: string;
  now: number;
}): Promise<Record<string, string>> => {
  if (args.capability === LENT_AI_CAPABILITY) return {};
  const payload = decodeJwtPayload(args.capability);
  const jti = payload ? jwtStringClaim(payload, "jti") : "";
  if (!payload || !jti) {
    throw new Error("Stella model gateway returned an invalid session capability.");
  }
  const timestamp = args.now;
  const input = dpopSigningInput({
    method: args.method,
    pathname: args.pathname,
    jti,
    requestId: args.requestId,
    timestamp,
  });
  const pqKeyHash = jwtStringClaim(payload, "dpq");
  if (pqKeyHash) {
    const hybrid = args.signer.hybrid;
    if (!hybrid || devicePqKeyHash(hybrid.publicKey) !== pqKeyHash) {
      throw new Error("Stella model gateway bound the session to a different device key.");
    }
    return {
      [GATEWAY_DPOP_HEADER]: await hybrid.sign(input),
      [GATEWAY_DPOP_KEY_HEADER]: base64UrlEncode(hybrid.publicKey),
      [GATEWAY_DPOP_TS_HEADER]: String(timestamp),
      [GATEWAY_DPOP_ALG_HEADER]: hybrid.alg,
    };
  }
  return {
    [GATEWAY_DPOP_HEADER]: await args.signer.sign(input),
    [GATEWAY_DPOP_KEY_HEADER]: base64UrlEncode(args.signer.rawPublicKey),
    [GATEWAY_DPOP_TS_HEADER]: String(timestamp),
    [GATEWAY_DPOP_ALG_HEADER]: args.signer.alg,
  };
};

const authIdentity = (token: string): string => {
  const payload = decodeJwtPayload(token);
  if (!payload) return `token:${token}`;
  const audience = Array.isArray(payload.aud)
    ? payload.aud.join(",")
    : jwtStringClaim(payload, "aud");
  const anonymous =
    typeof payload.isAnonymous === "boolean" ? String(payload.isAnonymous) : "";
  return [
    "jwt",
    jwtStringClaim(payload, "iss"),
    jwtStringClaim(payload, "sub"),
    jwtStringClaim(payload, "tokenIdentifier"),
    audience,
    anonymous,
  ].join(":");
};

type SessionCredential =
  | { kind: "account"; authToken: string }
  | { kind: "trial"; backendUrl: string };

const credentialIdentity = (credential: SessionCredential): string =>
  credential.kind === "account"
    ? authIdentity(credential.authToken)
    : `trial:${siteKey(credential.backendUrl)}`;

const cacheKey = (args: {
  gatewayOrigin: string;
  credential: SessionCredential;
  signer: DeviceSigner;
}): string =>
  [
    args.gatewayOrigin,
    credentialIdentity(args.credential),
    base64UrlEncode(args.signer.rawPublicKey),
  ].join("|");

const readGatewayError = async (
  response: Response,
): Promise<{ code?: string; message?: string }> => {
  try {
    const body = (await response.json()) as Partial<GatewayErrorBody>;
    const error = body?.error;
    return {
      code: typeof error?.code === "string" ? error.code : undefined,
      message: typeof error?.message === "string" ? error.message : undefined,
    };
  } catch {
    return {};
  }
};

const ACCOUNT_RESET_RETRY_MS = 2_000;
const ACCOUNT_RESET_WAIT_MS = 120_000;

/** The backend's database can stop answering for ~30 s; a session start keeps asking that long before it fails. */
const UNAVAILABLE_RETRY_WINDOW_MS = 45_000;
const UNAVAILABLE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 6_000] as const;
/** A computer that can't reach the gateway at all (offline, no DNS, refused) gets one quick second try. */
const UNREACHABLE_RETRY_MS = 1_000;

/** A connection that was made and then dropped, rather than one that never opened. */
const DROPPED_CONNECTION_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET"]);

const errorCode = (error: Error): string => {
  const own = (error as { code?: unknown }).code;
  const cause = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof own === "string" ? own : typeof cause === "string" ? cause : "";
};

/**
 * "busy": the gateway or backend answered that it couldn't right now, took too long, or dropped the connection,
 * which a database pause on the backend looks like. "unreachable": no connection could be made at all.
 */
const exchangeFailure = (error: unknown): "busy" | "unreachable" | null => {
  if (error instanceof GatewaySessionExchangeError) {
    return error.code !== "account_resetting" && (error.status === 502 || error.status === 503 || error.status === 504)
      ? "busy"
      : null;
  }
  if (!(error instanceof Error)) return null;
  if (error.name === "TimeoutError") return "busy";
  if (!(error instanceof TypeError)) return null;
  return DROPPED_CONNECTION_CODES.has(errorCode(error)) ? "busy" : "unreachable";
};

/** Settles with `promise`, or rejects as soon as `signal` aborts (the work itself carries on for other callers). */
export const untilAborted = <T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

/** The gateway stayed busy (502/503/504, timeouts, dropped connections) for a session start's whole wait. */
export class GatewaySessionUnavailableError extends Error {
  readonly status: number | undefined;
  constructor(cause: unknown) {
    super(STELLA_SESSION_UNAVAILABLE_MESSAGE, { cause });
    this.name = "GatewaySessionUnavailableError";
    this.status = cause instanceof GatewaySessionExchangeError ? cause.status : undefined;
  }
}

class GatewayDeviceProofRefused extends Error {
  constructor(
    readonly clockMoved: boolean,
    readonly hybridUnsupported = false,
    readonly hybridAdvertised = false,
  ) {
    super(STELLA_GATEWAY_DEVICE_VERIFICATION_MESSAGE);
    this.name = "GatewayDeviceProofRefused";
  }
}

export class GatewaySessionExchangeError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, code?: string, message?: string) {
    const reason =
      code && STELLA_GATEWAY_LIMIT_CODES.has(code)
        ? code === "tier_paused"
          ? "plan_limit"
          : stellaUsageLimitReasonOfRefusal(message)
        : null;
    const shown = reason
      ? markStellaUsageLimit(reason, message?.trim() || STELLA_USAGE_LIMIT_MESSAGES[reason])
      : message;
    super(
      `Stella model gateway refused the session capability exchange (HTTP ${status}${code ? ` ${code}` : ""}${shown ? `: ${shown}` : ""})`,
    );
    this.name = "GatewaySessionExchangeError";
    this.status = status;
    this.code = code;
  }
}

const isSessionCapabilityResponse = (
  value: unknown,
): value is GatewaySessionCapabilityResponse => {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<GatewaySessionCapabilityResponse>;
  return (
    typeof candidate.capability === "string" &&
    candidate.capability.length > 0 &&
    typeof candidate.expiresAt === "number" &&
    Number.isFinite(candidate.expiresAt)
  );
};

const exchangeOnce = async (args: {
  gatewayOrigin: string;
  authToken: string;
  signer: DeviceSigner;
  fetchImpl: typeof fetch;
  now: () => number;
  turnstileToken?: string;
  minimumMicroCents?: number;
}): Promise<CapabilityCacheEntry> => {
  const ownerId = ownerIdFromBetterAuthToken(args.authToken);
  if (!ownerId) {
    throw new Error("Stella sign-in token is missing its owner identity.");
  }
  const hybrid = hybridDeviceProofsFor(args.signer, args.gatewayOrigin);
  const deviceKey = await deviceKeyProofForSigner({
    signer: args.signer,
    ownerId,
    gatewayOrigin: new URL(args.gatewayOrigin).origin,
    now: args.now(),
    hybrid,
  });
  const machine = await trialMachineId();
  const body: GatewaySessionCapabilityRequest = {
    deviceKey,
    ...(machine ? { machine } : {}),
    ...(args.minimumMicroCents !== undefined
      ? { minimumMicroCents: args.minimumMicroCents }
      : {}),
    ...(args.turnstileToken
      ? { turnstileToken: args.turnstileToken }
      : {}),
  };
  const sentAt = steadyNow();
  const response = await args.fetchImpl(
    `${args.gatewayOrigin}${GATEWAY_SESSION_CAPABILITY_PATH}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${args.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GATEWAY_SESSION_EXCHANGE_TIMEOUT_MS),
    },
  );
  const clockMoved = noteGatewayClock(
    args.gatewayOrigin,
    response,
    sentAt,
    steadyNow(),
  );
  if (!response.ok) {
    const { code, message } = await readGatewayError(response);
    if (
      (response.status === 400 || response.status === 401) &&
      code === "dpop_invalid"
    ) {
      throw new GatewayDeviceProofRefused(
        clockMoved,
        hybrid && noteHybridProofRefused(args.gatewayOrigin, response),
        !hybrid && noteClassicalProofRefused(args.signer, args.gatewayOrigin, response),
      );
    }
    throw new GatewaySessionExchangeError(response.status, code, message);
  }
  const payload = (await response.json()) as unknown;
  if (!isSessionCapabilityResponse(payload)) {
    throw new Error(
      "Stella model gateway returned a malformed session capability response",
    );
  }
  return { capability: payload.capability, expiresAt: payload.expiresAt };
};

const trialExchangeOnce = async (args: {
  gatewayOrigin: string;
  backendUrl: string;
  signer: DeviceSigner;
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<CapabilityCacheEntry> => {
  const machine = await trialMachineId();
  const hybrid = hybridDeviceProofsFor(args.signer, args.backendUrl);
  const body: AnonTrialCapabilityRequest = {
    deviceKey: await deviceKeyProofForSigner({
      signer: args.signer,
      ownerId: ANON_TRIAL_DEVICE_OWNER,
      gatewayOrigin: new URL(args.gatewayOrigin).origin,
      now: args.now(),
      hybrid,
    }),
    ...(machine ? { machine } : {}),
  };
  const sentAt = steadyNow();
  const response = await args.fetchImpl(
    `${normalizeStellaSiteUrl(args.backendUrl)}${ANON_TRIAL_CAPABILITY_PATH}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GATEWAY_SESSION_EXCHANGE_TIMEOUT_MS),
    },
  );
  const clockMoved = noteGatewayClock(args.gatewayOrigin, response, sentAt, steadyNow());
  if (!response.ok) {
    const { code, message } = await readGatewayError(response);
    if (response.status === 400 && code === "dpop_invalid") {
      throw new GatewayDeviceProofRefused(
        clockMoved,
        hybrid && noteHybridProofRefused(args.backendUrl, response),
        !hybrid && noteClassicalProofRefused(args.signer, args.backendUrl, response),
      );
    }
    throw new GatewaySessionExchangeError(response.status, code, message);
  }
  const payload = (await response.json()) as unknown;
  if (!isSessionCapabilityResponse(payload)) {
    throw new Error("Stella returned a malformed trial capability response");
  }
  return { capability: payload.capability, expiresAt: payload.expiresAt };
};

export type GatewaySessionClientArgs = {
  gatewayOrigin: () => string | null;
  getAuthToken: () => Promise<string | undefined> | string | undefined;
  refreshAuthToken?: () => Promise<string | undefined> | string | undefined;
  getChallengeToken?: () => Promise<string | undefined>;
  getDeviceSigner: () => Promise<DeviceSigner> | DeviceSigner;
  trialBackendUrl?: () => string | null | undefined;
  fetch?: typeof fetch;
  now?: () => number;
};

export type GatewaySessionClient = {
  getCapability(): Promise<string | undefined>;
  refreshCapability(
    rejected?: string,
    options?: { minimumMicroCents?: number },
  ): Promise<string | undefined>;
  invalidate(): Promise<void>;
  getDeviceSigner(): Promise<DeviceSigner>;
};

export const createGatewaySessionClient = (
  args: GatewaySessionClientArgs,
): GatewaySessionClient => {
  if (isLentAi()) {
    let lentSigner: Promise<DeviceSigner> | null = null;
    return {
      getCapability: async () => LENT_AI_CAPABILITY,
      refreshCapability: async () => undefined,
      invalidate: async () => {},
      getDeviceSigner: () => (lentSigner ??= Promise.resolve(args.getDeviceSigner())),
    };
  }
  const clock = (gatewayOrigin: string): number =>
    args.now ? args.now() : gatewayNow(gatewayOrigin);
  const fetchImpl = args.fetch ?? globalThis.fetch;
  let signerPromise: Promise<DeviceSigner> | null = null;

  const getDeviceSigner = (): Promise<DeviceSigner> => {
    if (signerPromise) return signerPromise;
    const pending = Promise.resolve(args.getDeviceSigner());
    signerPromise = pending;
    void pending.catch(() => {
      if (signerPromise === pending) signerPromise = null;
    });
    return pending;
  };

  const requireOrigin = (): string => {
    const origin = args.gatewayOrigin();
    if (!origin) throw new Error(STELLA_GATEWAY_UNCONFIGURED_MESSAGE);
    return origin;
  };

  const exchange = async (
    gatewayOrigin: string,
    credential: SessionCredential,
    wanted?: { rejected: string; minimumMicroCents?: number },
  ): Promise<CapabilityCacheEntry> => {
    const signer = await getDeviceSigner();
    const key = cacheKey({
      gatewayOrigin,
      credential,
      signer,
    });
    const inFlight = inFlightExchanges.get(key);
    if (inFlight) {
      const joined = await inFlight;
      if (!wanted || (joined.capability !== wanted.rejected && capabilityCovers(joined, wanted.minimumMicroCents))) return joined;
    }
    const landed = wanted ? capabilityCache.get(key) : undefined;
    if (
      wanted &&
      landed &&
      landed.capability !== wanted.rejected &&
      landed.expiresAt - GATEWAY_SESSION_CAPABILITY_REFRESH_SKEW_MS > clock(gatewayOrigin) &&
      capabilityCovers(landed, wanted.minimumMicroCents)
    ) {
      return landed;
    }
    const demand = pendingDemandOf(key);
    const minimumMicroCents =
      demand === undefined
        ? wanted?.minimumMicroCents
        : Math.max(demand, wanted?.minimumMicroCents ?? 0);
    const work = (async () => {
      let currentAuthToken = credential.kind === "account" ? credential.authToken : "";
      let refreshedAuth = false;
      let challenged = false;
      let clockRetried = false;
      let hybridFallenBack = false;
      let turnstileToken: string | undefined;
      const resetWaitUntil = steadyNow() + ACCOUNT_RESET_WAIT_MS;
      const spentAt = busyWindowSpentAt.get(key);
      const unavailableUntil =
        spentAt !== undefined && steadyNow() - spentAt < UNAVAILABLE_RETRY_WINDOW_MS
          ? steadyNow()
          : steadyNow() + UNAVAILABLE_RETRY_WINDOW_MS;
      let unavailable = 0;
      let unreachableRetried = false;
      while (true) {
        try {
          if (credential.kind === "trial") {
            return await trialExchangeOnce({
              gatewayOrigin,
              backendUrl: credential.backendUrl,
              signer,
              fetchImpl,
              now: () => clock(gatewayOrigin),
            });
          }
          return await exchangeOnce({
            gatewayOrigin,
            authToken: currentAuthToken,
            signer,
            fetchImpl,
            now: () => clock(gatewayOrigin),
            turnstileToken,
            ...(minimumMicroCents !== undefined ? { minimumMicroCents } : {}),
          });
        } catch (error) {
          if (error instanceof GatewayDeviceProofRefused) {
            if ((error.hybridUnsupported || error.hybridAdvertised) && !hybridFallenBack) {
              hybridFallenBack = true;
              continue;
            }
            if (error.clockMoved && !clockRetried) {
              clockRetried = true;
              continue;
            }
            throw gatewayDeviceVerificationError(gatewayOrigin);
          }
          const failure = exchangeFailure(error);
          if (failure === "unreachable" && !unreachableRetried) {
            unreachableRetried = true;
            await sleep(UNREACHABLE_RETRY_MS);
            continue;
          }
          if (failure === "busy") {
            const delay = UNAVAILABLE_RETRY_DELAYS_MS[Math.min(unavailable, UNAVAILABLE_RETRY_DELAYS_MS.length - 1)]!;
            if (steadyNow() + delay < unavailableUntil) {
              unavailable += 1;
              await sleep(delay);
              continue;
            }
            busyWindowSpentAt.set(key, steadyNow());
            throw new GatewaySessionUnavailableError(error);
          }
          if (credential.kind === "trial") throw error;
          if (
            error instanceof GatewaySessionExchangeError &&
            error.status === 401 &&
            !refreshedAuth &&
            !turnstileToken &&
            args.refreshAuthToken
          ) {
            refreshedAuth = true;
            const refresh = args.refreshAuthToken;
            const refreshed = (
              await withDeadline(
                { label: "Refreshing your Stella sign-in", timeoutMs: REQUEST_BUDGET_MS.lookup },
                async () => await refresh(),
              )
            )?.trim();
            if (refreshed && refreshed !== currentAuthToken) {
              currentAuthToken = refreshed;
              continue;
            }
          }
          if (
            error instanceof GatewaySessionExchangeError &&
            error.code === "account_resetting" &&
            steadyNow() < resetWaitUntil
          ) {
            await sleep(ACCOUNT_RESET_RETRY_MS);
            continue;
          }
          if (
            error instanceof GatewaySessionExchangeError &&
            error.status === 403 &&
            error.code === "challenge_required" &&
            !challenged
          ) {
            challenged = true;
            try {
              turnstileToken = (await args.getChallengeToken?.())?.trim();
            } catch {
              throw new Error(STELLA_GATEWAY_CHALLENGE_REQUIRED_MESSAGE);
            }
            if (!turnstileToken) {
              throw new Error(STELLA_GATEWAY_CHALLENGE_REQUIRED_MESSAGE);
            }
            continue;
          }
          throw error;
        }
      }
    })();
    inFlightExchanges.set(key, work);
    try {
      const entry = await work;
      busyWindowSpentAt.delete(key);
      capabilityCache.set(key, entry);
      return entry;
    } finally {
      if (inFlightExchanges.get(key) === work) inFlightExchanges.delete(key);
    }
  };

  const currentCredential = async (): Promise<SessionCredential | null> => {
    const authToken = (await args.getAuthToken())?.trim();
    if (authToken) return { kind: "account", authToken };
    const backendUrl = args.trialBackendUrl?.()?.trim();
    return backendUrl ? { kind: "trial", backendUrl } : null;
  };

  const getCapability = async (
    forceRefresh: boolean,
    rejected?: string,
    minimumMicroCents?: number,
  ): Promise<string | undefined> => {
    const gatewayOrigin = requireOrigin();
    const credential = await currentCredential();
    if (!credential) return undefined;
    const signer = await getDeviceSigner();
    const key = cacheKey({
      gatewayOrigin,
      credential,
      signer,
    });
    if (rejected) {
      const usable = (entry: CapabilityCacheEntry | undefined): entry is CapabilityCacheEntry =>
        entry !== undefined &&
        entry.capability !== rejected &&
        entry.expiresAt - GATEWAY_SESSION_CAPABILITY_REFRESH_SKEW_MS > clock(gatewayOrigin) &&
        capabilityCovers(entry, minimumMicroCents);
      const demandId = Symbol("refresh");
      const demand = refreshDemand.get(key) ?? new Map<symbol, number>();
      demand.set(demandId, minimumMicroCents ?? 0);
      refreshDemand.set(key, demand);
      try {
        for (let round = 0; round < REFRESH_JOIN_ROUNDS; round += 1) {
          const cached = capabilityCache.get(key);
          if (usable(cached)) return cached.capability;
          const inFlight = inFlightExchanges.get(key);
          if (!inFlight) break;
          const joined = await inFlight;
          if (usable(joined)) return joined.capability;
        }
        if (capabilityCache.get(key)?.capability === rejected) capabilityCache.delete(key);
        return (await exchange(gatewayOrigin, credential, { rejected, ...(minimumMicroCents !== undefined ? { minimumMicroCents } : {}) }))
          .capability;
      } finally {
        demand.delete(demandId);
        if (demand.size === 0 && refreshDemand.get(key) === demand) refreshDemand.delete(key);
      }
    }
    if (forceRefresh) {
      capabilityCache.delete(key);
    } else {
      const cached = capabilityCache.get(key);
      if (
        cached &&
        cached.expiresAt - GATEWAY_SESSION_CAPABILITY_REFRESH_SKEW_MS > clock(gatewayOrigin)
      ) {
        return cached.capability;
      }
      capabilityCache.delete(key);
    }
    return (await exchange(gatewayOrigin, credential)).capability;
  };

  return {
    getCapability: () => getCapability(false),
    refreshCapability: (rejected, options) =>
      getCapability(true, rejected?.trim() || undefined, options?.minimumMicroCents),
    getDeviceSigner,
    invalidate: async () => {
      const gatewayOrigin = args.gatewayOrigin();
      const credential = await currentCredential();
      if (!gatewayOrigin || !credential) return;
      const signer = await getDeviceSigner();
      capabilityCache.delete(cacheKey({ gatewayOrigin, credential, signer }));
    },
  };
};
