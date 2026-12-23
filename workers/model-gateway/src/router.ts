import {
  STELLA_USAGE_LIMIT_CODE,
  stellaUsageLimitMessage,
  type StellaUsageLimitCause,
  type StellaUsageLimitReason,
} from "@stella/contracts/stella-usage-limit";
import { isAnonTrialMachine } from "@stella/contracts/anon-trial";
import { EdgeUpstreamRequest, type EdgeFetch } from "./edge-upstream.js";
import { billingControl, billingGatewayConfig } from "./billing-control.js";
import {
  GATEWAY_DECISIONS_PATH,
  GATEWAY_HEALTH_PATH,
  GATEWAY_MODEL_REVISION_HEADER,
  GATEWAY_SIGN_IN_REQUIRED_MESSAGE,
  GATEWAY_PREPARE_PATH,
  GATEWAY_RELAY_CANCEL_PATH,
  GATEWAY_RELAY_PREFIX,
  GATEWAY_REQUEST_ID_HEADER,
  GATEWAY_RESOLVE_PATH,
  GATEWAY_SESSION_CAPABILITY_PATH,
  GATEWAY_VALIDATED_RELAY_PREFIX,
  type GatewayProtocol,
  type GatewayResolveRequest,
  parseMinimumGrantHint,
} from "@stella/contracts/gateway/api";
import {
  parseDeviceKeyProof,
  verifyDeviceKeyProof,
} from "@stella/contracts/gateway/dpop";
import { managedModelDescriptor } from "@stella/model-catalog/gateway-resolution";
import { sessionIssuerFor, verifyUserToken } from "./auth-jwt.js";
import {
  bindingJwksSource,
  publicUrlJwksSource,
} from "../../shared/user-jwks.js";
import { issuePreviewSessionCapability } from "./preview-session.js";
import {
  authenticateCapability,
  bearerToken,
  verifySessionDpop,
  type AuthenticatedCapability,
} from "./capability.js";
import { getGatewayConfig, type GatewayConfigStorage } from "./config-cache.js";
import {
  errorResponse,
  GatewayError,
  isGatewayError,
  jsonResponse,
  quotaErrorOptions,
  toGatewayError,
} from "./errors.js";
import type { OwnerRelayAccounting } from "./ledger-client.js";
import {
  managedCancellationIdentity,
  type ManagedCancellationIdentity,
} from "./managed-cancellation.js";
import {
  TEST_UPSTREAMS_HEADER,
  handleManagedRelay,
  summarizeRelayBody,
  type RegionLimits,
  type RequestSummary,
} from "./managed-lane.js";
import { classifyNetwork } from "../../shared/network-class.js";
import { callStartedObject } from "./gates/object-start.js";
import { handleNativeRelay } from "./native-lane.js";
import { handleDecisions } from "./decisions.js";
import { handleByokRelay, isByokRelayPath } from "./byok-lane.js";
import {
  ownerEnforcementAdmission,
  type OwnerEnforcementAdmission,
} from "./owner-enforcement.js";
import type { ContentBlocks } from "./content-block.js";
import { isHeldFromMetaModels } from "./meta-hold.js";
import { RelayTiming } from "./relay-timing.js";
import { INLINE_BODY_MAX_BYTES, relayBodyFromBytes, type RelayBody } from "./relay-body.js";
import type { ResponsesContinuationCache } from "./responses-continuation.js";
import { findInlineDataSpans, liftInlineData } from "./inline-data.js";
import {
  defaultDeps,
  ipHashFrom,
  isGatewayRequestId,
  readJsonObject,
  type GatewayDeps,
} from "./request-util.js";
import { assertAgentTypeAllowed, resolveManagedRoute } from "./resolve.js";
import { sharedGatewayConfigStore } from "./shared-config.js";
import { unreadableKind } from "./unreadable-input.js";

export type VerifiedRelayContext = {
  auth: AuthenticatedCapability;
  deviceKeyHash: string | undefined;
};

export type LocalOwnerRelay = {
  matchesOwner(ownerId: string): boolean;
  accounting: OwnerRelayAccounting;
  instanceId?: string;
  configStorage?: GatewayConfigStorage;
  preverified?: VerifiedRelayContext;
  ownerEnforcement?: (
    ownerId: string,
    now: number,
  ) => Promise<OwnerEnforcementAdmission>;
  regionLimits?: RegionLimits;
  /** The relayed request's body, read back from the Worker that received it. */
  body?: RelayBody;
  /** Its summary, made by the Worker that received it. */
  summary?: RequestSummary;
  /** The trace id of the receiving Worker's route line, so the two timing lines match exactly. */
  routeTraceId?: string;
  /** The caller's country as the receiving Worker saw it (region lines and the Worker retry). */
  callerCountry?: string;
  /** The receiving Worker's data centre (Cloudflare's `colo`), for the region lines and the Worker retry. */
  callerColo?: string;
  /** Sends a provider request from the receiving Worker (edge-upstream.ts). */
  edgeFetch?: EdgeFetch;
  /** Whether the account is held from Meta models: the receiving Worker's answer, since a busy gate keeps old settings. */
  metaHeld?: boolean;
  /** Counts the calls a provider blocked for their content, for the log line only. */
  contentBlocks?: ContentBlocks;
  /** Owner-isolated in-memory Responses continuation cache (raw UTF-8 bytes). */
  continuation?: ResponsesContinuationCache;
  /** Test accounts on dev only: resets this owner gate, as a memory reset or a deploy would. */
  testReset?: () => void;
  cancellation?: {
    begin(
      identity: ManagedCancellationIdentity,
    ):
      | { canceled: true }
      | { canceled: false; key: string; signal: AbortSignal };
    release(key: string): void;
  };
};

/** A Durable Object still running the previous version answers a method it doesn't have this way. */
/** The caller's country code as Cloudflare saw it (two letters, or T1/XX), and nothing else of its location. */
const callerCountryOf = (request: Request): string | undefined => {
  const country = (request as Request & { cf?: { country?: unknown } }).cf?.country;
  return typeof country === "string" && /^[A-Z0-9]{2}$/u.test(country) ? country : undefined;
};

const BAD_REQUEST_REASON_WAIT_MS = 1_000;
/** Why a call was answered 400, as the error's own code (`previous_response_not_found`, …), for the timing line; never its text. */
const badRequestReason = async (response: Response): Promise<string | undefined> => {
  if (response.status !== 400 || !response.body) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      response.clone().text(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), BAD_REQUEST_REASON_WAIT_MS);
      }),
    ]);
    if (text === null) return "unread";
    const unreadable = unreadableKind(text);
    if (unreadable) return `unreadable_${unreadable}`;
    const error = (JSON.parse(text) as { error?: { code?: unknown; metadata?: { provider_error_code?: unknown } } } | null)?.error;
    const code = error?.metadata?.provider_error_code ?? error?.code;
    return typeof code === "string" && /^[a-z0-9_.-]{1,64}$/iu.test(code) ? code : "provider_400";
  } catch {
    return "provider_400";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};
/** The data centre the caller connected to (an IATA code), as Cloudflare names it. */
const callerColoOf = (request: Request): string | undefined => {
  const colo = (request as Request & { cf?: { colo?: unknown } }).cf?.colo;
  return typeof colo === "string" && /^[A-Z]{3}$/u.test(colo) ? colo : undefined;
};

const isMissingRpcMethod = (error: unknown, method: string): boolean =>
  error instanceof Error &&
  error.message.includes(method) &&
  /does not implement|is not a function|does not have|not found/iu.test(error.message);

const AGENT_TYPE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/u;

export const protocolFromRelayPath = (
  pathname: string,
): GatewayProtocol | null => {
  if (/\/messages$/u.test(pathname)) return "anthropic-messages";
  if (/\/responses$/u.test(pathname)) return "openai-responses";
  if (/\/chat\/completions$/u.test(pathname)) return "openai-completions";
  if (
    /\/models\/.+:(?:streamGenerateContent|generateContent)$/u.test(pathname)
  ) {
    return "google-generative-ai";
  }
  return null;
};

const handleSessionCapability = async (
  request: Request,
  env: Env,
  deps: GatewayDeps,
  traceId: string,
): Promise<Response> => {
  const token = bearerToken(request);
  if (!token) {
    throw new GatewayError(
      401,
      "unauthorized",
      "A Better Auth bearer token is required.",
    );
  }
  const sessionIssuer = sessionIssuerFor(
    token,
    env.STELLA_BACKEND_URL,
    env.PREVIEW_BACKEND_HOST_SUFFIX,
  );
  const verified = await verifyUserToken(
    token,
    sessionIssuer.preview
      ? publicUrlJwksSource(sessionIssuer.issuer, deps.fetch)
      : bindingJwksSource(sessionIssuer.issuer, env.AUTH_KEYS),
  );
  if (!verified.ok) {
    if (verified.retryable) {
      console.warn(
        `[model-gateway] trace=${traceId} session auth unavailable: ${verified.reason}`,
      );
      throw new GatewayError(
        503,
        "internal",
        "Sign-in verification is temporarily unavailable.",
        {
          retryable: true,
        },
      );
    }
    throw new GatewayError(
      401,
      "unauthorized",
      "The bearer token is not a valid Stella sign-in.",
    );
  }
  const networkClass = await classifyNetwork(request, env.ASN_POLICY);
  const body = await readJsonObject(request, { allowEmpty: true });
  const deviceKey = parseDeviceKeyProof(body.deviceKey);
  if (!deviceKey) {
    throw new GatewayError(
      400,
      "dpop_invalid",
      "The device key proof is invalid: malformed.",
    );
  }
  const rawTurnstileToken = body.turnstileToken;
  if (
    rawTurnstileToken !== undefined &&
    (typeof rawTurnstileToken !== "string" || rawTurnstileToken.length > 4_096)
  ) {
    throw new GatewayError(
      400,
      "bad_request",
      "turnstileToken must be a string of at most 4096 characters.",
    );
  }
  const minimumMicroCents = parseMinimumGrantHint(body.minimumMicroCents);
  const machine = isAnonTrialMachine(body.machine) ? body.machine : undefined;
  const ownerId = verified.token.ownerId;
  const deviceProof = await verifyDeviceKeyProof({
    proof: deviceKey,
    ownerId,
    gatewayOrigin: new URL(request.url).origin,
    now: deps.now(),
  });
  if (!deviceProof.ok) {
    throw new GatewayError(
      400,
      "dpop_invalid",
      `The device key proof is invalid: ${deviceProof.reason}.`,
    );
  }
  const enforcement = await ownerEnforcementAdmission(env, ownerId, deps.now());
  if (enforcement.suspended) {
    throw new GatewayError(
      403,
      "owner_suspended",
      "This account is suspended from model access.",
    );
  }
  const audience = "free";
  const ownerGate = env.OWNER_RELAY_GATE.get(
    env.OWNER_RELAY_GATE.idFromName(ownerId),
  );
  const ownerAdmission = await ownerGate.admitMint({
    audience,
    throttled: enforcement.throttled,
    ...(env.STELLA_TEST_ACCOUNTS === "1" && verified.token.testAccount
      ? { testAccount: true }
      : {}),
  });
  if (!ownerAdmission.ok) {
    throw new GatewayError(
      429,
      "rate_limited",
      ownerAdmission.refused === "refused_attempts"
        ? "Too many refused capability exchanges for this account. Wait a while before trying again."
        : "Too many capability exchanges for this account.",
      quotaErrorOptions({
        scope: "owner",
        now: deps.now(),
        resetAt: ownerAdmission.resetAt,
      }),
    );
  }
  let issuedAudience: string | undefined;
  // Only a refusal of the person (4xx: a proof, challenge or sign-in the backend turned down) counts towards
  // GATEWAY_REFUSED_MINTS_PER_HOUR. Our own failures (5xx, a thrown error, an account still resetting) don't:
  // a client retrying through an outage would otherwise be locked out for up to an hour after it.
  let refusedPerson = false;
  try {
    const ipHash = await ipHashFrom(request);
    const result = sessionIssuer.preview
      ? await issuePreviewSessionCapability({
          issuer: sessionIssuer.issuer,
          token,
          request: {
            deviceKey,
            ipHash,
            networkClass,
            ...(machine ? { machine } : {}),
            ...(minimumMicroCents !== undefined ? { minimumMicroCents } : {}),
            ...(rawTurnstileToken !== undefined
              ? { turnstileToken: rawTurnstileToken }
              : {}),
          },
          fetch: deps.fetch,
          traceId,
        })
      : await billingControl(env).issueSessionCapability({
          ownerId,
          sessionId: verified.token.sessionId,
          sessionIssuedAtMs: verified.token.issuedAtMs,
          ipHash,
          networkClass,
          deviceKeyHash: deviceProof.deviceKeyHash,
          ...(deviceProof.hybrid ? { devicePqKey: deviceProof.hybrid } : {}),
          ...(machine ? { machine } : {}),
          ...(minimumMicroCents !== undefined ? { minimumMicroCents } : {}),
          ...(rawTurnstileToken !== undefined
            ? { turnstileToken: rawTurnstileToken }
            : {}),
        });
    if (!result.ok) {
      if (result.status === 403 && result.code === "challenge_required") {
        throw new GatewayError(
          403,
          "challenge_required",
          "Complete the verification challenge and try again.",
        );
      }
      if (result.code === "account_resetting") {
        throw new GatewayError(
          503,
          "account_resetting",
          "Stella is still deleting this account's data. Try again in a moment.",
          { retryable: true },
        );
      }
      if (result.status === 403 && result.code === "sign_in_required") {
        throw new GatewayError(
          403,
          "sign_in_required",
          GATEWAY_SIGN_IN_REQUIRED_MESSAGE,
        );
      }
      if (result.code) {
        throw new GatewayError(
          result.status ?? 503,
          result.code,
          "A session capability could not be issued.",
          {
            retryable: result.retryable,
          },
        );
      }
      if (result.retryable || result.status === null) {
        throw new GatewayError(
          503,
          "internal",
          "Session capabilities are temporarily unavailable.",
          {
            retryable: true,
          },
        );
      }
      throw new GatewayError(
        403,
        "unauthorized",
        "A session capability could not be issued for this account.",
      );
    }
    issuedAudience = result.body.audience;
    return jsonResponse(200, result.body, traceId);
  } catch (error) {
    refusedPerson = error instanceof GatewayError && error.status >= 400 && error.status < 500;
    throw error;
  } finally {
    const settlePromise = ownerGate
      .settleMint({
        admissionId: ownerAdmission.admissionId,
        ...(issuedAudience !== undefined ? { issuedAudience } : refusedPerson ? {} : { unavailable: true }),
      })
      .catch(() => undefined);
    if (issuedAudience !== undefined) {
      deps.waitUntil(settlePromise);
    } else {
      await settlePromise;
    }
  }
};

const handleResolve = async (
  request: Request,
  env: Env,
  deps: GatewayDeps,
  traceId: string,
  preparationMode: "background" | "await",
): Promise<Response> => {
  const auth = await authenticateCapability(request, env, {
    now: deps.now(),
    allowProbe: true,
  });
  await verifySessionDpop({ request, auth, now: deps.now() });
  const body = (await readJsonObject(
    request,
  )) as Partial<GatewayResolveRequest>;
  const agentType =
    typeof body.agentType === "string" ? body.agentType.trim() : "";
  if (!agentType || !AGENT_TYPE_PATTERN.test(agentType)) {
    throw new GatewayError(400, "bad_request", "agentType is required.");
  }
  assertAgentTypeAllowed(auth.claims, agentType);
  if (auth.claims.credential) {
    throw new GatewayError(
      400,
      "bad_request",
      "Native-lane capabilities pin their model at admission; there is nothing to resolve.",
    );
  }
  const requestedModel =
    typeof body.model === "string" ? body.model.trim() : undefined;
  const route = resolveManagedRoute({
    claims: auth.claims,
    agentType,
    requestedModel,
  });
  const ownerScoped =
    auth.claims.ledgerScope === "owner-relay-v2" && !auth.probe;
  const preparation = ownerScoped
    ? env.OWNER_RELAY_GATE.get(
        env.OWNER_RELAY_GATE.idFromName(auth.claims.sub),
      ).prepare(auth.claims.sub, traceId)
    : getGatewayConfig(
        billingGatewayConfig(env),
        deps.waitUntil,
        deps.now,
        undefined,
        sharedGatewayConfigStore(env),
      ).then(() => undefined);
  if (preparationMode === "await") await preparation;
  else deps.waitUntil(preparation.catch(() => undefined));
  return jsonResponse(200, managedModelDescriptor(route), traceId);
};

/** Inline data smaller than this (icons, tiny attachments) isn't counted in the size log. */
const INLINE_DATA_LOG_MIN_BYTES = 1024;

const handleRelay = async (
  request: Request,
  env: Env,
  deps: GatewayDeps,
  traceId: string,
  localOwner?: LocalOwnerRelay,
): Promise<Response> => {
  const timing = new RelayTiming();
  // In the owner gate the request was rebuilt without Cloudflare's data, so the Worker's reading rides along.
  const callerCountry = localOwner ? localOwner.callerCountry : callerCountryOf(request);
  const callerColo = localOwner ? localOwner.callerColo : callerColoOf(request);
  let status: number | undefined;
  let refusal: { code: string; message?: string; quotaScope?: string } | undefined;
  let reason: string | undefined;
  let lane = "unknown";
  let forwarded = false;
  let ledgerScope: "owner-relay-v2" | "capability" | undefined;
  let turn: { turnId: string; conversationId: string } | undefined;
  let cancellationKey: string | undefined;
  let usageLimit: StellaUsageLimitReason | undefined;
  let usageCause: StellaUsageLimitCause | undefined;
  // Sizes only, never content: how big relayed bodies are and how much of them is inline base64 data.
  let bodySize: { bodyBytes: number; inlineDataCount: number; inlineDataBytes: number } | undefined;
  try {
    const auth = localOwner?.preverified
      ? localOwner.preverified.auth
      : await authenticateCapability(request, env, {
          now: deps.now(),
          allowProbe: true,
        });
    timing.mark("authenticated");
    usageLimit = auth.claims.usageLimit;
    usageCause = auth.claims.usageCause;
    ledgerScope = auth.claims.ledgerScope ?? "capability";
    if (auth.claims.turn) {
      turn = {
        turnId: auth.claims.turn.turnId,
        conversationId: auth.claims.turn.conversationId,
      };
    }
    lane = auth.claims.credential ? "native" : "managed";
    if (
      new URL(request.url).pathname.startsWith(
        GATEWAY_VALIDATED_RELAY_PREFIX + "/",
      ) &&
      (auth.claims.credential ||
        !request.headers.has(GATEWAY_MODEL_REVISION_HEADER))
    ) {
      throw new GatewayError(
        400,
        "bad_request",
        "This route requires a managed model descriptor revision.",
      );
    }
    if (
      localOwner &&
      (!localOwner.matchesOwner(auth.claims.sub) ||
        auth.probe ||
        auth.claims.credential ||
        auth.claims.ledgerScope !== "owner-relay-v2")
    ) {
      throw new GatewayError(
        403,
        "capability_invalid",
        "This request does not belong to this owner executor.",
      );
    }
    if (localOwner?.testReset && request.headers.get(TEST_UPSTREAMS_HEADER)?.trim() === "reset-gate") {
      localOwner.testReset();
    }
    if (localOwner?.cancellation) {
      const presentedRequestId = request.headers
        .get(GATEWAY_REQUEST_ID_HEADER)
        ?.trim();
      if (isGatewayRequestId(presentedRequestId)) {
        const identity = managedCancellationIdentity({
          claims: auth.claims,
          requestId: presentedRequestId,
          now: deps.now(),
        });
        if (identity) {
          const cancellation = localOwner.cancellation.begin(identity);
          if (cancellation.canceled) {
            throw new GatewayError(
              499,
              "canceled",
              "The model request was canceled.",
            );
          }
          cancellationKey = cancellation.key;
          request = new Request(request, {
            signal: AbortSignal.any([request.signal, cancellation.signal]),
          });
        }
      }
    }
    if (
      !localOwner &&
      !auth.probe &&
      !auth.claims.credential &&
      auth.claims.ledgerScope === "owner-relay-v2"
    ) {
      const deviceKeyHash = await verifySessionDpop({
        request,
        auth,
        now: deps.now(),
      });
      forwarded = true;
      const ownerGateId = env.OWNER_RELAY_GATE.idFromName(auth.claims.sub);
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? null
          : await request.arrayBuffer();
      if (body) {
        const spans = findInlineDataSpans(body, INLINE_DATA_LOG_MIN_BYTES);
        bodySize = {
          bodyBytes: body.byteLength,
          inlineDataCount: spans.length,
          inlineDataBytes: spans.reduce((sum, span) => sum + span.end - span.start, 0),
        };
      }
      // A large body is summarized here, where the bytes already are (parsed within this isolate's parse
      // budget and let go at once), so the gate reads it back and parses it once instead of twice. A small
      // body rides along inline and is summarized by the gate as before; one that doesn't summarize goes
      // without, and the gate answers it exactly as before.
      const summary =
        body && body.byteLength > INLINE_BODY_MAX_BYTES
          ? await summarizeRelayBody(relayBodyFromBytes(body), request, auth.claims.turn?.conversationId).catch(
              () => undefined,
            )
          : undefined;
      // Large inline data (screenshots, attachments) stays here: the gate gets the text with a marker in
      // place of each payload and streams the bytes from here into each request it sends (inline-data.ts).
      // Lifted only after the summary, which reads the whole body as before, so token estimates and keys
      // don't change; a gate still on the previous version reads the whole body back with readBody.
      const bytes = body ? new Uint8Array(body) : null;
      // Only when no parsed string holds the marker prefix (however it was escaped), so nothing a user wrote
      // can stand in for a marker: such a body, and one without a summary, goes as it is.
      const markerFree = summary?.markerPrefixInText === false;
      const lifted = bytes && markerFree ? await timing.measure("inlineLiftMs", () => liftInlineData(bytes)) : null;
      const openLifted = lifted?.open;
      const sliceLifted = lifted?.slice;
      const liftedText = lifted?.text;
      const relayed = {
        url: request.url,
        method: request.method,
        headers: [...request.headers.entries()],
        verified: { auth, deviceKeyHash },
        routeTraceId: traceId,
        ...(callerCountry ? { callerCountry } : {}),
        ...(callerColo ? { callerColo } : {}),
        metaHeld: isHeldFromMetaModels(env, auth.claims.sub),
        edgeFetch: async (init: Parameters<EdgeFetch>[0]) => new EdgeUpstreamRequest(init, deps.fetch),
        markerFree,
        ...(lifted && liftedText && openLifted
          ? {
              lifted: {
                bodyBytes: lifted.textBytes,
                readBody: async () => liftedText(),
                ...(lifted.textBytes <= INLINE_BODY_MAX_BYTES ? { body: liftedText() } : {}),
                items: lifted.items,
                readData: async (marker: string) => {
                  const stream = openLifted(marker);
                  if (!stream) throw new Error("Unknown inline data marker.");
                  return stream;
                },
                ...(sliceLifted
                  ? {
                      readDataSlice: async (marker: string, start: number, end: number) => {
                        const bytes = sliceLifted(marker, start, end);
                        if (!bytes) throw new Error("Unknown inline data slice.");
                        return bytes;
                      },
                    }
                  : {}),
              },
            }
          : {}),
      };
      // The gate reads the body back from here each time it shapes it, rather than holding it for
      // the whole call (relay-body.ts); a gate still on the previous version takes it whole.
      const response = await callStartedObject("OwnerRelayGate", async () => {
        const gate = env.OWNER_RELAY_GATE.get(ownerGateId);
        try {
          return await gate.relayVerifiedBody({
            ...relayed,
            bodyBytes: body?.byteLength ?? 0,
            readBody: async () => body ?? new ArrayBuffer(0),
            ...(body && body.byteLength <= INLINE_BODY_MAX_BYTES ? { body } : {}),
            ...(summary ? { summary } : {}),
          });
        } catch (error) {
          if (!isMissingRpcMethod(error, "relayVerifiedBody")) throw error;
          return await gate.relayVerified({ url: relayed.url, method: relayed.method, headers: relayed.headers, verified: relayed.verified, body });
        }
      });
      status = response.status;
      reason = await badRequestReason(response);
      return response;
    }
    if (auth.claims.credential) {
      const response = await handleNativeRelay({
        request,
        env,
        deps,
        traceId,
        auth,
      });
      status = response.status;
      reason = await badRequestReason(response);
      return response;
    }
    const protocol = protocolFromRelayPath(new URL(request.url).pathname);
    if (!protocol) {
      throw new GatewayError(404, "bad_request", "Unknown relay path.");
    }
    const response = await handleManagedRelay({
      request,
      env,
      deps,
      traceId,
      auth,
      ...(localOwner?.preverified !== undefined
        ? { verifiedDeviceKeyHash: localOwner.preverified.deviceKeyHash, dpopPreverified: true }
        : {}),
      protocol,
      timing,
      ownerAccounting: localOwner?.accounting,
      ...(localOwner?.instanceId ? { ownerInstanceId: localOwner.instanceId } : {}),
      configStorage: localOwner?.configStorage,
      sharedConfig: sharedGatewayConfigStore(env),
      ownerEnforcement: localOwner?.ownerEnforcement,
      ...(localOwner?.regionLimits ? { regionLimits: localOwner.regionLimits } : {}),
      ...(callerCountry ? { callerCountry } : {}),
      ...(callerColo ? { callerColo } : {}),
      ...(localOwner?.edgeFetch ? { edgeFetch: localOwner.edgeFetch } : {}),
      ...(localOwner?.metaHeld !== undefined ? { metaHeld: localOwner.metaHeld } : {}),
      ...(localOwner?.contentBlocks ? { contentBlocks: localOwner.contentBlocks } : {}),
      ...(localOwner?.body ? { body: localOwner.body } : {}),
      ...(localOwner?.summary ? { summary: localOwner.summary } : {}),
      ...(localOwner?.continuation ? { continuation: localOwner.continuation } : {}),
    });
    status = response.status;
    reason = await badRequestReason(response);
    if (cancellationKey && localOwner?.cancellation) {
      const key = cancellationKey;
      cancellationKey = undefined;
      localOwner.cancellation?.release(key);
    }
    return response;
  } catch (error) {
    if (
      usageLimit &&
      isGatewayError(error) &&
      error.code === "budget_exhausted"
    ) {
      status = 402;
      refusal = { code: STELLA_USAGE_LIMIT_CODE, quotaScope: "owner" };
      throw new GatewayError(
        402,
        STELLA_USAGE_LIMIT_CODE,
        stellaUsageLimitMessage(usageLimit, usageCause),
        { retryable: false, quota: { scope: "owner" } },
      );
    }
    const gatewayError = toGatewayError(error);
    status = gatewayError.status;
    refusal = {
      code: gatewayError.code,
      // Only the gateway's own sentences (an execution_mismatch names both model ids), never an arbitrary error's text.
      ...(isGatewayError(error) ? { message: gatewayError.message.slice(0, 300) } : {}),
      ...(gatewayError.quota ? { quotaScope: gatewayError.quota.scope } : {}),
    };
    throw error;
  } finally {
    if (cancellationKey) localOwner?.cancellation?.release(cancellationKey);
    console.info(
      JSON.stringify({
        event: forwarded
          ? "gateway_relay_route_timing"
          : "gateway_relay_timing",
        execution: localOwner ? "owner" : "worker",
        executorInstanceId: localOwner?.instanceId,
        traceId,
        ...(localOwner?.routeTraceId ? { routeTraceId: localOwner.routeTraceId } : {}),
        lane,
        ledgerScope,
        status,
        ...refusal,
        ...(reason ? { reason } : {}),
        ...turn,
        ...bodySize,
        ...timing.snapshot(),
      }),
    );
  }
};

/** The desktop's explicit stop for one of its calls. A dropped connection never cancels (a retry collects the result). */
const handleRelayCancel = async (
  request: Request,
  env: Env,
  deps: GatewayDeps,
  traceId: string,
): Promise<Response> => {
  const auth = await authenticateCapability(request, env, { now: deps.now(), allowProbe: false });
  const requestId = request.headers.get(GATEWAY_REQUEST_ID_HEADER)?.trim();
  if (
    auth.claims.kind !== "session" ||
    auth.claims.credential ||
    auth.claims.ledgerScope !== "owner-relay-v2"
  ) {
    throw new GatewayError(403, "capability_invalid", "This capability cannot cancel a managed request.");
  }
  if (!isGatewayRequestId(requestId)) {
    throw new GatewayError(400, "bad_request", "The cancellation request is invalid.");
  }
  await verifySessionDpop({ request, auth, now: deps.now() });
  const identity = managedCancellationIdentity({ claims: auth.claims, requestId, now: deps.now() });
  if (!identity) {
    throw new GatewayError(403, "capability_invalid", "This capability cannot cancel a managed request.");
  }
  const result = await env.OWNER_RELAY_GATE.get(env.OWNER_RELAY_GATE.idFromName(identity.ownerId)).cancelManagedRequest(identity);
  console.info(
    JSON.stringify({ event: "gateway_relay_cancel", traceId, requestId, canceled: result.canceled, ...(result.limited ? { limited: true } : {}) }),
  );
  if (result.limited) {
    throw new GatewayError(429, "rate_limited", "Too many cancellations; try again shortly.", { retryable: true });
  }
  return jsonResponse(200, { canceled: result.canceled }, traceId);
};

export const handleRequest = async (  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  deps: GatewayDeps = defaultDeps(ctx),
  localOwner?: LocalOwnerRelay,
): Promise<Response> => {
  const traceId = crypto.randomUUID();
  const url = new URL(request.url);
  try {
    if (
      localOwner &&
      !url.pathname.startsWith(GATEWAY_RELAY_PREFIX + "/") &&
      !url.pathname.startsWith(GATEWAY_VALIDATED_RELAY_PREFIX + "/")
    ) {
      throw new GatewayError(
        404,
        "bad_request",
        "Owner executors accept model requests only.",
      );
    }
    if (url.pathname === GATEWAY_HEALTH_PATH) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        throw new GatewayError(405, "bad_request", "Method not allowed.");
      }
      return jsonResponse(200, { ok: true }, traceId);
    }
    if (url.pathname === GATEWAY_DECISIONS_PATH) {
      if (request.method !== "POST")
        throw new GatewayError(405, "bad_request", "Method not allowed.");
      return await handleDecisions(request, env, traceId);
    }
    if (url.pathname === GATEWAY_SESSION_CAPABILITY_PATH) {
      if (request.method !== "POST")
        throw new GatewayError(405, "bad_request", "Method not allowed.");
      try {
        return await handleSessionCapability(request, env, deps, traceId);
      } catch (error) {
        const refused = toGatewayError(error);
        console.warn(
          JSON.stringify({
            event: "gateway_session_mint_refused",
            traceId,
            status: refused.status,
            code: refused.code,
            message: refused.message,
            ...(refused.quota ? { quotaScope: refused.quota.scope } : {}),
          }),
        );
        throw error;
      }
    }
    if (
      url.pathname === GATEWAY_RESOLVE_PATH ||
      url.pathname === GATEWAY_PREPARE_PATH
    ) {
      if (request.method !== "POST")
        throw new GatewayError(405, "bad_request", "Method not allowed.");
      return await handleResolve(
        request,
        env,
        deps,
        traceId,
        url.pathname === GATEWAY_PREPARE_PATH ? "await" : "background",
      );
    }
    if (!localOwner && url.pathname === GATEWAY_RELAY_CANCEL_PATH) {
      if (request.method !== "POST")
        throw new GatewayError(405, "bad_request", "Method not allowed.");
      return await handleRelayCancel(request, env, deps, traceId);
    }
    if (!localOwner && isByokRelayPath(url.pathname)) {
      if (request.method !== "POST")
        throw new GatewayError(405, "bad_request", "Method not allowed.");
      return await handleByokRelay({ request, env, deps, traceId });
    }
    if (
      url.pathname === GATEWAY_VALIDATED_RELAY_PREFIX ||
      url.pathname.startsWith(`${GATEWAY_VALIDATED_RELAY_PREFIX}/`) ||
      url.pathname === GATEWAY_RELAY_PREFIX ||
      url.pathname.startsWith(`${GATEWAY_RELAY_PREFIX}/`)
    ) {
      if (request.method !== "POST")
        throw new GatewayError(405, "bad_request", "Method not allowed.");
      return await handleRelay(request, env, deps, traceId, localOwner);
    }
    throw new GatewayError(404, "bad_request", "Not found.");
  } catch (error) {
    if (!isGatewayError(error)) {
      console.error(
        `[model-gateway] trace=${traceId} unhandled: ${error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error)}`,
      );
    } else if (error.status >= 500) {
      console.error(
        `[model-gateway] trace=${traceId} ${error.code}: ${error.message}`,
      );
    }
    return errorResponse(toGatewayError(error), traceId);
  }
};
