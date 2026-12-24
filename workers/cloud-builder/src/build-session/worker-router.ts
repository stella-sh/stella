import { EMOTES_PATH } from "@stella/contracts/emotes";
import { Hono, type MiddlewareHandler } from "hono";
import { TURN_BROKER_HEADERS } from "@stella/contracts/turn-credential-broker";
import { JOURNAL_CHECKPOINT_PATH, JOURNAL_CHECKPOINT_SUMMARY_MAX_BYTES } from "@stella/contracts/journal-checkpoint";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import {
  buildMobilePairingChallenge,
  canonicalDispatchPayloadJson,
  hasMobilePairingProofHeaders,
  readMobileSessionPhone,
  sha256Hex as pairingSha256Hex,
  readMobilePairingProofHeaders,
  verifyMobilePairingProof,
} from "@stella/contracts/turn-plane/pairing-proof";
import type {
  DispatchKeyLookupResponse,
  DispatchSubmitRequest,
} from "@stella/contracts/turn-plane/placement";
import {
  DEVICES_PATH,
  DISPATCH_SUBMIT_PATH,
  PLACEMENT_PROTOCOL,
} from "@stella/contracts/turn-plane/placement";
import {
  CONVERSATION_ID_PATTERN,
  TURN_OWNER_GENERATION_HEADER,
  TURN_OWNER_ID_HEADER,
} from "@stella/contracts/turn-plane/turn-start";
import {
  GOOGLE_OAUTH_CALLBACK_PATH,
  X_OAUTH_CALLBACK_PATH,
} from "@stella/contracts/backend/integrations";
import { PROVIDER_OAUTH_CALLBACK_PATH } from "@stella/contracts/backend/providers";
import { WEB_RENDERER_UPLOAD_PREFIX } from "@stella/contracts/backend/app-source";
import { VIEW_ASK_PATH } from "@stella/contracts/backend/views";
import { PREVIEW_SESSION_CAPABILITY_PATH } from "@stella/contracts/gateway/api";
import { ANON_TRIAL_CAPABILITY_PATH, ANON_TRIAL_SEARCH_PATH } from "@stella/contracts/anon-trial";
import { SITE_GUIDE_COMPLETIONS_PATH, SITE_GUIDE_WARM_PATH } from "@stella/contracts/site-guide";
import { MAPS_RESOLVE_PATH } from "@stella/contracts/map-artifact";
import {
  STELLA_MODELS_PATH,
  STELLA_PROMPTS_PATH,
} from "@stella/contracts/stella-api";
import { bearerCredential } from "../../../shared/bearer.js";
import { verifyUserToken, type VerifiedToken } from "../auth-jwt.js";
import { admitSession, ownerGateRevocations } from "../session-revocation.js";
import { noteOwnerIdentity } from "../owner-identity.js";
import { readBoundedRequestText } from "../bounded-body.js";
import { withBrowserCors } from "../browser-cors.js";
import { withSecurityHeaders } from "../http/security-headers.js";
import { handleBackendRoute } from "../owner-store/routes.js";
import { handleAppSourceReleases } from "../app-source-releases.js";
import {
  HEADER_ISSUER,
  HEADER_OWNER,
  HEADER_SESSION,
  HEADER_SUBJECT,
  HEADER_TOKEN_EXP,
  isWebSocketUpgrade,
  refuseUpgrade,
  trustedInternalRequest,
  SUBPROTOCOL,
  tokenFromSubprotocol,
} from "../conversation-hub.js";
import {
  CLOSE_BAD_REQUEST,
  CLOSE_INTERNAL,
  CLOSE_NOT_FOUND,
  CLOSE_UNAUTHENTICATED,
  HEADER_TOKEN_IAT,
} from "../conversation-types.js";
import { isSlackConversationId } from "../slack/conversation-id.js";
import { devAcceptanceProbesEnabled } from "../dev-acceptance-probes.js";
import {
  dispatchErrorResponse,
  parseDispatchSubmitRequest,
} from "../dispatch-policy.js";
import {
  HEADER_PRESENCE_DEVICE_ID,
  type OwnerGate,
} from "../owner-gate.js";
import { normalizeOwnerGeneration } from "../owner-generation.js";
import { evaluateCloudBuilderReadiness } from "../readiness.js";
import {
  boundedBodyStatus,
  bufferBoundedJsonRequest,
  CLOUD_BUILDER_BODY_LIMITS,
} from "../request-ingress.js";
import { verifyServiceBearerRequestWithAny } from "../service-bearer.js";
import { builderServiceSecret, builderServiceSecrets } from "../secret-rotation.js";
import { DEVICE_REQUEST_MAX_BODY_BYTES } from "@stella/contracts/turn-plane/device-requests";
import { validateTurnBrokerTarget } from "../turn-credential-broker.js";
import { isComputerOnlyExecution, type TurnAuthKind } from "../turn-start-request.js";
import {
  HEADER_TURN_AUTH_KIND,
  parseCloudTurnStartRequest,
  serviceOnlyTurnFields,
  turnStartErrorResponse,
} from "../turn-start-request.js";
import type { Env } from "./shared/env.js";
import {
  HEADER_CONVERSATION_ID,
  json,
  log,
  ORCHESTRATOR_INTERNAL_ORIGIN,
  withInfrastructureDeadline,
} from "./shared/keys.js";
import type { ConversationCaller, DispatchCaller } from "./shared/types.js";
import {
  SOCKET_TICKET_PATH,
  type SocketTicketPurpose,
} from "@stella/contracts/socket-ticket";
import {
  isSocketTicketPurpose,
  isSocketTicketResource,
  issueSocketTicket,
  verifySocketTicket,
} from "../socket-ticket.js";
import { CLAUDE_SESSION_CHUNK_PATH } from "@stella/contracts/backend/claude-sessions";
import { directUploadBody } from "../drive-direct-stream.js";
import { DRIVE_DIRECT_PUT_MAX_BYTES, DRIVE_DIRECT_PUT_PATH, type DriveDirectPutMeta } from "@stella/contracts/backend/drive";
import { rpcErrorStatus, type RpcResponse } from "@stella/contracts/backend/protocol";
import { readSessionObject, verifyClaudeSessionChunkToken } from "../owner-store/domains/claude-sessions.js";
import { requireSignedCaller } from "../http/caller.js";
import { clientIp, rateKeyForIp } from "../http/client-ip.js";
import { ownerGateStub } from "../rpc-release.js";
import { LINKED_FILE_ROUTE, verifyLiveFileUrl } from "../linked-file.js";

const SOCKET_HANDOFF_TIMEOUT_MS = 15_000;

// A WebSocket client that gets an HTTP 4xx before the 101 sees close code 1006.
const authenticateConversationCaller = async (
  request: Request,
  env: Env,
  wantsSocket: boolean,
  requestId: string,
  socketScope?: { purpose: SocketTicketPurpose; resource: string },
  freshRevocations = false,
): Promise<
  { ok: true; caller: ConversationCaller } | { ok: false; response: Response }
> => {
  const issuer = (env.CLOUD_BUILDER_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  const deny = (
    closeCode: number,
    status: number,
    message: string,
    retryable: boolean,
  ): { ok: false; response: Response } => ({
    ok: false,
    response: wantsSocket
      ? refuseUpgrade(request, closeCode, message, {
          retryable,
          ref: requestId,
        })
      : json({ error: message, retryable, ref: requestId }, status),
  });

  if (!issuer) {
    log("error", "conversation_auth_unconfigured", { requestId });
    return deny(
      CLOSE_INTERNAL,
      503,
      "Stella can't open live conversations right now. Try again shortly.",
      true,
    );
  }

  let token = "";
  let ticket = "";
  if (wantsSocket) {
    // The credential rides in Sec-WebSocket-Protocol, never the query string:
    // browsers and React Native cannot set WebSocket request headers, and a
    // URL is the one part of a request that gets logged everywhere.
    const offer = tokenFromSubprotocol(request);
    if (!offer.offered) {
      return deny(CLOSE_BAD_REQUEST, 400, "Unsupported client.", false);
    }
    token = offer.token;
    ticket = offer.ticket;
  } else {
    token = bearerCredential(request.headers.get("authorization")) ?? "";
  }
  if (!token && !ticket) {
    return deny(
      CLOSE_UNAUTHENTICATED,
      401,
      "Sign in to open this conversation.",
      false,
    );
  }

  const authStartedAt = Date.now();
  const revocations = ownerGateRevocations(env, { fresh: wantsSocket || freshRevocations });
  let ticketCaller: VerifiedToken | null = null;
  if (ticket) {
    ticketCaller = socketScope
      ? await verifySocketTicket({
          secret: builderServiceSecrets(env),
          ticket,
          purpose: socketScope.purpose,
          resource: socketScope.resource,
          now: Date.now(),
        }).catch(() => null)
      : null;
    if (!ticketCaller) {
      log("info", "conversation_auth_rejected", {
        requestId,
        reason: "bad_socket_ticket",
      });
      return deny(
        CLOSE_UNAUTHENTICATED,
        401,
        "Your sign-in expired. Sign in again to continue.",
        false,
      );
    }
  }
  const verified = ticketCaller
    ? await admitSession(ticketCaller, revocations)
    : await verifyUserToken(token, env, revocations);
  if (!verified.ok) {
    log(verified.retryable ? "error" : "info", "conversation_auth_rejected", {
      requestId,
      reason: verified.reason,
    });
    return verified.retryable
      ? deny(
          CLOSE_INTERNAL,
          503,
          "Stella couldn't check your sign-in. Try again shortly.",
          true,
        )
      : deny(
          CLOSE_UNAUTHENTICATED,
          401,
          "Your sign-in expired. Sign in again to continue.",
          false,
        );
  }
  await noteOwnerIdentity(env, verified.token);
  logCallerAuthenticated(
    requestId,
    wantsSocket,
    ticketCaller ? "ticket" : wantsSocket ? "legacy_token" : "bearer",
    Date.now() - authStartedAt,
  );
  return { ok: true, caller: { ...verified.token, issuer } };
};

const SLOW_CALLER_AUTH_MS = 250;

const logCallerAuthenticated = (
  requestId: string,
  socket: boolean,
  credential: "ticket" | "legacy_token" | "bearer",
  ms: number,
): void => {
  if (ms < SLOW_CALLER_AUTH_MS) return;
  log("info", "conversation_caller_authenticated", { requestId, socket, credential, ms });
};


const forwardToConversation = async (
  request: Request,
  env: Env,
  conversationId: string,
  doPath: string,
  caller: ConversationCaller,
): Promise<Response> => {
  if (isSlackConversationId(conversationId)) {
    return Response.json({ error: "Conversation not found." }, { status: 404 });
  }
  const source = new URL(request.url);
  const target = new URL(ORCHESTRATOR_INTERNAL_ORIGIN);
  target.pathname = doPath;
  target.search = source.search;
  const forwarded = trustedInternalRequest(request, target.toString(), {
    headers: "http",
    subprotocol: SUBPROTOCOL,
    identity: {
      [HEADER_OWNER]: caller.ownerId,
      [HEADER_SUBJECT]: caller.subject,
      ...(caller.sessionId ? { [HEADER_SESSION]: caller.sessionId } : {}),
      [HEADER_TOKEN_EXP]: String(caller.expiresAtMs),
      [HEADER_TOKEN_IAT]: String(caller.issuedAtMs),
      [HEADER_ISSUER]: caller.issuer,
      [HEADER_CONVERSATION_ID]: conversationId,
    },
  });
  return await env.ORCHESTRATOR_SESSIONS.getByName(conversationId).fetch(
    forwarded,
  );
};

const handleTurnStartRoute = async (
  request: Request,
  env: Env,
  conversationId: string,
  requestId: string,
): Promise<Response> => {
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
    return turnStartErrorResponse(
      "bad_request",
      "conversationId must be 8-128 URL-safe characters.",
      false,
    );
  }
  let ownerId: string;
  let authKind: TurnAuthKind;
  let ownerGeneration: string | null = null;
  let tokenExpiresAtMs: number | null = null;
  if (await verifyServiceBearerRequestWithAny(request, builderServiceSecrets(env))) {
    const headerOwner = request.headers.get(TURN_OWNER_ID_HEADER)?.trim() ?? "";
    ownerGeneration = normalizeOwnerGeneration(
      request.headers.get(TURN_OWNER_GENERATION_HEADER),
    );
    if (!headerOwner || headerOwner.length > 512 || !ownerGeneration) {
      return turnStartErrorResponse(
        "bad_request",
        `Service callers must send ${TURN_OWNER_ID_HEADER} and ${TURN_OWNER_GENERATION_HEADER}.`,
        false,
      );
    }
    ownerId = headerOwner;
    authKind = "service";
  } else {
    const auth = await authenticateConversationCaller(
      request,
      env,
      false,
      requestId,
    );
    if (!auth.ok) {
      const status = auth.response.status;
      await auth.response.body?.cancel().catch(() => undefined);
      return status === 503
        ? turnStartErrorResponse(
            "internal",
            "Stella couldn't check your sign-in. Try again shortly.",
            true,
          )
        : turnStartErrorResponse(
            "unauthorized",
            "Sign in to send messages.",
            false,
          );
    }
    if (isSlackConversationId(conversationId)) {
      return turnStartErrorResponse(
        "forbidden",
        "Slack conversations take turns only from Slack.",
        false,
      );
    }
    ownerId = auth.caller.ownerId;
    tokenExpiresAtMs = auth.caller.expiresAtMs;
    authKind = "user";
  }
  let text: string;
  try {
    text = await readBoundedRequestText(
      request,
      CLOUD_BUILDER_BODY_LIMITS.turn,
      { requireBody: true },
    );
  } catch (error) {
    const status = boundedBodyStatus(error);
    if (status === null) throw error;
    return turnStartErrorResponse(
      "bad_request",
      status === 413 ? "Request body is too large." : "Malformed request body.",
      false,
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return turnStartErrorResponse(
      "bad_request",
      "Malformed JSON request.",
      false,
    );
  }
  const parsed = parseCloudTurnStartRequest(body);
  if (!parsed.ok) {
    return turnStartErrorResponse("bad_request", parsed.message, false);
  }
  if (authKind === "user") {
    const restricted = serviceOnlyTurnFields(parsed.request);
    if (restricted.length > 0) {
      return turnStartErrorResponse(
        "forbidden",
        `${restricted.join(", ")} require service authentication.`,
        false,
      );
    }
  }
  const headers = new Headers({ "content-type": "application/json" });
  headers.set(HEADER_OWNER, ownerId);
  headers.set(HEADER_TURN_AUTH_KIND, authKind);
  headers.set(HEADER_CONVERSATION_ID, conversationId);
  if (ownerGeneration)
    headers.set(TURN_OWNER_GENERATION_HEADER, ownerGeneration);
  if (tokenExpiresAtMs !== null) {
    headers.set(HEADER_TOKEN_EXP, String(tokenExpiresAtMs));
  }
  const response = await env.ORCHESTRATOR_SESSIONS.getByName(
    conversationId,
  ).fetch(`${ORCHESTRATOR_INTERNAL_ORIGIN}/turn`, {
    method: "POST",
    headers,
    body: text,
  });
  log("info", "conversation_turn_start", {
    requestId,
    authKind,
    lane: parsed.request.lane ?? "chat",
    status: response.status,
  });
  return response;
};

const forwardToDevicePresence = async (
  request: Request,
  env: Env,
  deviceId: string,
  caller: ConversationCaller,
): Promise<Response> => {
  const forwarded = trustedInternalRequest(request, "https://owner-gate/presence", {
    headers: "websocket",
    subprotocol: SUBPROTOCOL,
    identity: {
      [HEADER_OWNER]: caller.ownerId,
      [HEADER_TOKEN_EXP]: String(caller.expiresAtMs),
      ...(caller.sessionId ? { [HEADER_SESSION]: caller.sessionId } : {}),
      [HEADER_TOKEN_IAT]: String(caller.issuedAtMs),
      [HEADER_PRESENCE_DEVICE_ID]: deviceId,
    },
  });
  return await ownerGateStub(env.OWNER_GATES, caller.ownerId).fetch(forwarded);
};

const handleDispatchSubmitRoute = async (
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> => {
  const receivedAt = Date.now();
  const startedAt = performance.now();
  let caller: DispatchCaller;
  if (await verifyServiceBearerRequestWithAny(request, builderServiceSecrets(env))) {
    const ownerId = request.headers.get(TURN_OWNER_ID_HEADER)?.trim() ?? "";
    const ownerGeneration = normalizeOwnerGeneration(
      request.headers.get(TURN_OWNER_GENERATION_HEADER),
    );
    if (!ownerId || ownerId.length > 512 || !ownerGeneration) {
      return dispatchErrorResponse(
        "bad_request",
        `Service callers must send ${TURN_OWNER_ID_HEADER} and ${TURN_OWNER_GENERATION_HEADER}.`,
        false,
      );
    }
    caller = { kind: "service", ownerId, ownerGeneration };
  } else {
    const auth = await authenticateConversationCaller(
      request,
      env,
      false,
      requestId,
    );
    if (!auth.ok) {
      const status = auth.response.status;
      await auth.response.body?.cancel().catch(() => undefined);
      return status === 503
        ? dispatchErrorResponse(
            "internal",
            "Stella couldn't check your sign-in. Try again shortly.",
            true,
          )
        : dispatchErrorResponse(
            "unauthorized",
            "Sign in to run this somewhere.",
            false,
          );
    }
    caller = { kind: "user", ownerId: auth.caller.ownerId };
  }
  const authMs = Math.round(performance.now() - startedAt);
  let text: string;
  try {
    text = await readBoundedRequestText(
      request,
      CLOUD_BUILDER_BODY_LIMITS.turn,
      { requireBody: true },
    );
  } catch (error) {
    const status = boundedBodyStatus(error);
    if (status === null) throw error;
    return dispatchErrorResponse(
      "bad_request",
      status === 413 ? "Request body is too large." : "Malformed request body.",
      false,
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return dispatchErrorResponse(
      "bad_request",
      "Malformed JSON request.",
      false,
    );
  }
  const parsed = parseDispatchSubmitRequest(body);
  if (!parsed.ok) {
    return dispatchErrorResponse("bad_request", parsed.message, false);
  }
  let submitted: DispatchSubmitRequest = parsed.request;
  const gate = ownerGateStub(env.OWNER_GATES, caller.ownerId);

  if (caller.kind === "user" && hasMobilePairingProofHeaders(request.headers)) {
    const fields = readMobilePairingProofHeaders(request.headers);
    if (!fields) {
      return dispatchErrorResponse(
        "forbidden",
        "This phone credential is incomplete.",
        false,
      );
    }
    let snapshot: OwnerSnapshot;
    try {
      snapshot = await gate.snapshot();
    } catch {
      return dispatchErrorResponse(
        "internal",
        "Stella can't check your pairing right now. Try again shortly.",
        true,
      );
    }
    const pairing = (snapshot.pairedDevices ?? []).find(
      (candidate) =>
        candidate.mobileDeviceId === fields.mobileDeviceId &&
        candidate.desktopDeviceId === fields.desktopDeviceId,
    );
    const payloadHash = await pairingSha256Hex(
      canonicalDispatchPayloadJson(submitted.payload),
    );
    const verified = await verifyMobilePairingProof({
      fields,
      pairingKey: pairing?.pairingKey,
      expectedChallenge: buildMobilePairingChallenge({
        idempotencyKey: submitted.idempotencyKey,
        conversationId: submitted.conversationId,
        payloadHash,
        kind: submitted.kind,
        subject: submitted.subject,
        ...(submitted.targetMode !== undefined
          ? { targetMode: submitted.targetMode }
          : {}),
        ...(submitted.targetDeviceId
          ? { targetDeviceId: submitted.targetDeviceId }
          : {}),
      }),
    });
    if (!verified.ok) {
      log("error", "dispatch_pairing_proof_rejected", {
        requestId,
        reason: verified.reason,
      });
      return dispatchErrorResponse(
        "forbidden",
        "This phone credential is invalid.",
        false,
      );
    }
    caller = {
      kind: "mobile",
      ownerId: caller.ownerId,
      mobileDeviceId: verified.mobileDeviceId,
      desktopDeviceId: verified.desktopDeviceId,
    };
    submitted = {
      ...submitted,
      ingress: "mobile",
      requestingDeviceId: verified.mobileDeviceId,
    };
  } else if (
    caller.kind === "user" &&
    submitted.ingress !== "desktop" &&
    submitted.ingress !== "browser" &&
    submitted.ingress !== "mobile"
  ) {
    return dispatchErrorResponse(
      "forbidden",
      `${submitted.ingress} ingress requires service authentication or a paired phone credential.`,
      false,
    );
  }

  if (caller.kind === "user" && submitted.ingress === "mobile") {
    const phone = readMobileSessionPhone(request.headers);
    const desktopDeviceId =
      submitted.targetMode === "device"
        ? submitted.targetDeviceId
        : submitted.targetMode === "cloud"
          ? undefined
          : phone?.desktopDeviceId;
    const mobileDeviceId = submitted.requestingDeviceId ?? phone?.mobileDeviceId;
    if (phone && mobileDeviceId && desktopDeviceId) {
      caller = {
        kind: "mobile",
        ownerId: caller.ownerId,
        mobileDeviceId,
        desktopDeviceId,
      };
      submitted = { ...submitted, requestingDeviceId: mobileDeviceId };
    } else {
      const { requestingDeviceId: _unnamedDeviceId, ...unpaired } = submitted;
      submitted = unpaired;
    }
  }

  const gateAt = Date.now();
  const preparationMs = Math.round(performance.now() - startedAt);
  let result: Awaited<ReturnType<OwnerGate["submit"]>>;
  try {
    const sentExecution = (body as { payload?: { execution?: unknown } } | null)?.payload?.execution;
    const computerOnlyProvider = isComputerOnlyExecution(sentExecution)
      ? String((sentExecution as { provider: unknown }).provider)
      : undefined;
    result = await gate.submit({
      request: submitted,
      ...(computerOnlyProvider ? { computerOnlyProvider } : {}),
      ...(caller.kind === "service"
        ? { expectedGeneration: caller.ownerGeneration }
        : {}),
      ...(caller.kind === "mobile"
        ? { pairGrantDeviceId: caller.desktopDeviceId }
        : {}),
    });
  } catch (error) {
    log("error", "dispatch_submit_failed", {
      requestId,
      message: error instanceof Error ? error.message : String(error),
    });
    return dispatchErrorResponse(
      "internal",
      "Stella can't place this right now. Try again shortly.",
      true,
    );
  }
  if (!result.ok) {
    return dispatchErrorResponse(
      result.error.code,
      result.error.message,
      result.error.retryable,
      result.error.retryAfterMs,
    );
  }
  log("info", "dispatch_submitted", {
    requestId,
    dispatchId: result.response.dispatch.dispatchId,
    originUserMessageId: submitted.payload.userMessageEventId,
    ingress: submitted.ingress,
    kind: submitted.kind,
    state: result.response.dispatch.state,
    replayed: result.response.replayed,
    receivedAt,
    gateAt,
    authMs,
    preparationMs,
    totalMs: Math.round(performance.now() - startedAt),
  });
  return Response.json(result.response, {
    status: result.response.replayed ? 200 : 201,
    headers: { "cache-control": "no-store" },
  });
};

const handleDispatchControlRoute = async (
  request: Request,
  env: Env,
  dispatchId: string,
  action: "status" | "cancel" | "withdraw",
  requestId: string,
): Promise<Response> => {
  let ownerId: string;
  if (await verifyServiceBearerRequestWithAny(request, builderServiceSecrets(env))) {
    ownerId = request.headers.get(TURN_OWNER_ID_HEADER)?.trim() ?? "";
    if (!ownerId || ownerId.length > 512) {
      return dispatchErrorResponse(
        "bad_request",
        `Service callers must send ${TURN_OWNER_ID_HEADER}.`,
        false,
      );
    }
  } else {
    const auth = await authenticateConversationCaller(
      request,
      env,
      false,
      requestId,
    );
    if (!auth.ok) {
      const status = auth.response.status;
      await auth.response.body?.cancel().catch(() => undefined);
      return status === 503
        ? dispatchErrorResponse(
            "internal",
            "Stella couldn't check your sign-in. Try again shortly.",
            true,
          )
        : dispatchErrorResponse("unauthorized", "Sign in to continue.", false);
    }
    ownerId = auth.caller.ownerId;
  }
  const gate = ownerGateStub(env.OWNER_GATES, ownerId);
  try {
    if (action === "status") {
      const status = await gate.dispatchStatus(dispatchId);
      return status.ok
        ? Response.json(status.response, {
            headers: { "cache-control": "no-store" },
          })
        : dispatchErrorResponse(
            status.error.code,
            status.error.message,
            status.error.retryable,
          );
    }
    let raw: { cancelRequestId?: unknown; reason?: unknown; conversationId?: unknown } | null = null;
    try {
      raw = JSON.parse(
        await readBoundedRequestText(
          request,
          CLOUD_BUILDER_BODY_LIMITS.tinyControl,
          { requireBody: true },
        ),
      ) as { cancelRequestId?: unknown; reason?: unknown; conversationId?: unknown };
    } catch (error) {
      const status = boundedBodyStatus(error);
      return dispatchErrorResponse(
        "bad_request",
        status === 413
          ? "Request body is too large."
          : "Malformed JSON request.",
        false,
      );
    }
    if (action === "withdraw") {
      const conversationId = typeof raw?.conversationId === "string" ? raw.conversationId.trim() : "";
      if (!conversationId) {
        return dispatchErrorResponse("bad_request", "conversationId is required.", false);
      }
      const withdrawn = await gate.withdrawDispatchKey({ idempotencyKey: dispatchId, conversationId });
      return withdrawn.ok
        ? Response.json(withdrawn.response, { headers: { "cache-control": "no-store" } })
        : dispatchErrorResponse(withdrawn.error.code, withdrawn.error.message, withdrawn.error.retryable);
    }
    const cancelRequestId =
      typeof raw?.cancelRequestId === "string"
        ? raw.cancelRequestId.trim()
        : "";
    if (!cancelRequestId || cancelRequestId.length > 128) {
      return dispatchErrorResponse(
        "bad_request",
        "cancelRequestId is required.",
        false,
      );
    }
    const canceled = await gate.cancelDispatch({
      dispatchId,
      cancelRequestId,
      ...(typeof raw?.reason === "string" && raw.reason.trim()
        ? { reason: raw.reason.trim() }
        : {}),
    });
    return canceled.ok
      ? Response.json(canceled.response, {
          headers: { "cache-control": "no-store" },
        })
      : dispatchErrorResponse(
          canceled.error.code,
          canceled.error.message,
          canceled.error.retryable,
        );
  } catch (error) {
    log("error", "dispatch_control_failed", {
      requestId,
      action,
      message: error instanceof Error ? error.message : String(error),
    });
    return dispatchErrorResponse(
      "internal",
      "Stella can't reach this dispatch right now. Try again shortly.",
      true,
    );
  }
};

// Read-only: lets an outbox holding a send cut off long ago learn whether this account ever took its key, without
// submitting it again. Answers only for the signed-in caller's own account.
const handleDispatchKeyLookupRoute = async (
  request: Request,
  env: Env,
  key: string,
  requestId: string,
): Promise<Response> => {
  const auth = await authenticateConversationCaller(request, env, false, requestId);
  if (!auth.ok) {
    const status = auth.response.status;
    await auth.response.body?.cancel().catch(() => undefined);
    return status === 503
      ? dispatchErrorResponse("internal", "Stella couldn't check your sign-in. Try again shortly.", true)
      : dispatchErrorResponse("unauthorized", "Sign in to continue.", false);
  }
  const idempotencyKey = key.trim();
  if (!idempotencyKey || idempotencyKey.length > 128) {
    return dispatchErrorResponse("bad_request", "idempotencyKey is required.", false);
  }
  try {
    const known = await ownerGateStub(env.OWNER_GATES, auth.caller.ownerId).dispatchKnown(idempotencyKey);
    return Response.json(
      { protocol: PLACEMENT_PROTOCOL, known } satisfies DispatchKeyLookupResponse,
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    log("error", "dispatch_key_lookup_failed", {
      requestId,
      message: error instanceof Error ? error.message : String(error),
    });
    return dispatchErrorResponse("internal", "Stella can't check that message right now. Try again shortly.", true);
  }
};

type RouterEnv = {
  Bindings: Env;
  Variables: { requestId: string; caller: ConversationCaller };
};

type SubRouter = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Promise<Response | null | undefined>;

const mount = (handle: SubRouter): MiddlewareHandler<RouterEnv> =>
  async (c, next) => {
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => c.executionCtx.waitUntil(promise),
      passThroughOnException: () => c.executionCtx.passThroughOnException(),
    } as ExecutionContext;
    const response = await handle(c.req.raw, c.env, ctx);
    if (response) return response;
    await next();
  };

const mountLazy = (
  matches: (pathname: string) => boolean,
  load: () => Promise<SubRouter>,
): MiddlewareHandler<RouterEnv> =>
  async (c, next) => {
    if (!matches(c.req.path)) {
      await next();
      return;
    }
    const handle = await load();
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => c.executionCtx.waitUntil(promise),
      passThroughOnException: () => c.executionCtx.passThroughOnException(),
    } as ExecutionContext;
    const response = await handle(c.req.raw, c.env, ctx);
    if (response) return response;
    await next();
  };

const boundedIngressRequest = async (
  request: Request,
  maxBytes: number,
): Promise<Request | Response> => {
  try {
    return await bufferBoundedJsonRequest(request, maxBytes);
  } catch (error) {
    const status = boundedBodyStatus(error);
    if (status === null) throw error;
    return json(
      {
        code: status === 413 ? "request_too_large" : "bad_request",
        message:
          status === 413
            ? "Request body is too large."
            : "Malformed JSON request.",
      },
      status,
    );
  }
};

const isIntegrationPath = (path: string): boolean =>
  path.startsWith("/api/native-integrations/") ||
  path.startsWith("/api/native-oauth/") ||
  path.startsWith("/api/x/") ||
  path === "/api/gmail/push" ||
  path.startsWith("/api/hooks/") ||
  path === GOOGLE_OAUTH_CALLBACK_PATH ||
  path === X_OAUTH_CALLBACK_PATH ||
  path === PROVIDER_OAUTH_CALLBACK_PATH;

const userAuth = (
  { socket, freshRevocations }: { socket?: "conversation" | "presence"; freshRevocations?: boolean } = {},
): MiddlewareHandler<RouterEnv> =>
  async (c, next) => {
    const auth = await authenticateConversationCaller(
      c.req.raw,
      c.env,
      socket !== undefined,
      c.var.requestId,
      socket === "conversation"
        ? { purpose: "conversation", resource: c.req.param("id") ?? "" }
        : socket === "presence"
          ? { purpose: "presence", resource: c.req.param("deviceId") ?? "" }
          : undefined,
      freshRevocations,
    );
    if (!auth.ok) return auth.response;
    c.set("caller", auth.caller);
    await next();
  };

const jsonBody = (maxBytes: number): MiddlewareHandler<RouterEnv> =>
  async (c, next) => {
    const bounded = await boundedIngressRequest(c.req.raw, maxBytes);
    if (bounded instanceof Response) return bounded;
    c.req.raw = bounded;
    await next();
  };

const socketOnly: MiddlewareHandler<RouterEnv> = async (c, next) => {
  if (c.req.method !== "GET" || !isWebSocketUpgrade(c.req.raw)) {
    return json({ error: "This endpoint speaks WebSocket only." }, 426);
  }
  await next();
};

const methodNotAllowed = (message = "Method not allowed.") => () =>
  json({ error: message }, 405);

const serviceSecret: MiddlewareHandler<RouterEnv> = async (c, next) => {
  if (!(await verifyServiceBearerRequestWithAny(c.req.raw, builderServiceSecrets(c.env)))) {
    return json({ error: "Unauthorized." }, 401);
  }
  await next();
};

const forwardBody = async (
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  url: string,
  request: Request,
  headers: Record<string, string> = {},
): Promise<Response> =>
  await stub.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: await request.text(),
  });

const WORLD_KEY = "[0-9a-f]{64}:[0-9a-f]{64}";
const BROKER_SESSION_ID = "(?:[A-Za-z0-9._~-]|%3[Aa]){1,160}";
const { tinyControl } = CLOUD_BUILDER_BODY_LIMITS;

const SLOW_REQUEST_LOG_MS = 1_000;
const ROUTINE_REQUEST_SAMPLE_RATE = 0.02;

const isRoutineRequestLogPath = (path: string): boolean =>
  path === "/api/gpu/heartbeat" ||
  path === "/api/rpc/agentLogs.append" ||
  path === "/api/rpc/claudeSessions.append" ||
  path === "/api/rpc/activity.trace" ||
  path === "/api/rpc/owner.identity" ||
  path === "/api/rpc/drive.list" ||
  path === "/api/rpc/drive.changes" ||
  path === "/api/rpc/drive.fileUrl" ||
  path === "/api/rpc/memory.files.list" ||
  path === "/api/rpc/computerThreads.running" ||
  path === "/api/rpc/computerThreads.start" ||
  path === "/api/rpc/computerThreads.complete" ||
  path === "/api/stella/models" ||
  path === "/owners/me/apps" ||
  path === "/api/socket-ticket" ||
  path === "/api/auth/token" ||
  path === "/api/auth/get-session" ||
  path === "/api/user-asks" ||
  path.endsWith("/history/query") ||
  path.endsWith("/pi-brain") ||
  (path.startsWith("/sessions/") && path.endsWith("/turn-broker")) ||
  (path.startsWith("/internal/worlds/") && path.endsWith("/changes"));

const app = new Hono<RouterEnv>();

app.use(async (c, next) => {
  const requestId = c.req.header("cf-ray") ?? crypto.randomUUID();
  c.set("requestId", requestId);
  const startedAt = Date.now();
  try {
    await next();
  } finally {
    const ms = Date.now() - startedAt;
    const status = c.res.status;
    const path = c.req.path.startsWith("/workspace-apps/")
      ? "/workspace-apps/[session]"
      : c.req.path.startsWith("/drive-pages/")
        ? "/drive-pages/[session]"
        : new URL(c.req.url).pathname;
    if (
      status >= 400 ||
      ms >= SLOW_REQUEST_LOG_MS ||
      !isRoutineRequestLogPath(path) ||
      Math.random() < ROUTINE_REQUEST_SAMPLE_RATE
    ) {
      log(status >= 500 ? "error" : "info", "request", {
        requestId,
        method: c.req.method,
        path,
        status,
        ms,
      });
    }
  }
});

app.post("/api/gpu/heartbeat", async (c) => {
  const { gpuHeartbeat } = await import("../gpu/heartbeat.js");
  return gpuHeartbeat(c.req.raw, c.env as unknown as Cloudflare.Env);
});
app.get("/healthz", () => json({ ok: true, service: "stella-v2-cloud-builder" }));
app.get("/version", (c) => {
  const env = c.env as unknown as Record<string, unknown>;
  const metadata = env.CF_VERSION_METADATA as
    | { id?: string; tag?: string; timestamp?: string }
    | undefined;
  const commit =
    typeof env.STELLA_BUILD_COMMIT === "string" ? env.STELLA_BUILD_COMMIT : null;
  return json({
    service: "stella-v2-cloud-builder",
    versionId: metadata?.id ?? null,
    versionTag: metadata?.tag ?? null,
    deployedAt: metadata?.timestamp ?? null,
    commit,
    source: "https://github.com/stella-sh/stella",
    ...(commit
      ? { commitUrl: `https://github.com/stella-sh/stella/commit/${commit}` }
      : {}),
  });
});
app.get("/readyz", (c) => {
  const readiness = evaluateCloudBuilderReadiness(c.env);
  return json(
    {
      ok: readiness.ready,
      service: "stella-v2-cloud-builder",
      checks: { missing: readiness.missing, invalid: readiness.invalid },
    },
    readiness.ready ? 200 : 503,
  );
});
app.get(STELLA_PROMPTS_PATH, async (c) => {
  const { stellaPromptsResponse } = await import("../prompts/route.js");
  return stellaPromptsResponse(c.req.raw);
});
app.get(EMOTES_PATH, async (c) => {
  const { emotesResponse } = await import("../emotes/route.js");
  return emotesResponse(c.req.raw, (c.env as unknown as Cloudflare.Env).DB);
});
app.get("/.well-known/stella", async (c) => {
  const { discoveryRoute } = await import("../selfhost/discovery.js");
  return await discoveryRoute(c.env as unknown as Cloudflare.Env);
});
app.all("/api/r2/:rest{.*}", async (c) => {
  const { handleR2ProxyRoute } = await import("../r2-proxy.js");
  return (await handleR2ProxyRoute(c.req.raw, c.env)) ?? json({ error: "Not found." }, 404);
});
// A same-origin call only. No bearer or browser cookie goes to the delivery binding.
app.post("/api/account/delivery", async (c) => {
  const { deliver, empty } = await import("../auth/account-delivery.js");
  const config = c.env as unknown as import("../auth/account-delivery.js").DeliveryConfig;
  try {
    return await deliver(c.req.raw, config.ACCOUNT_DELIVERY_DIGESTS, async (headers) => {
      const { handleAuthRoute } = await import("../auth/routes.js");
      return handleAuthRoute(new Request(new URL("/api/auth/get-session", c.req.url), { headers }), c.env);
    }, c.env.DB, config.ACCOUNT_DELIVERY);
  } catch {
    return empty(503);
  }
});

app.all("/api/auth/device-pairing/:name", async (c) => {
  const { handleDevicePairingRoute } = await import("../selfhost/pairing.js");
  return await handleDevicePairingRoute(c.req.raw, c.env as unknown as Cloudflare.Env);
});
app.all("/api/auth/:rest{.*}", async (c) => {
  const { handleAuthRoute } = await import("../auth/routes.js");
  return await handleAuthRoute(c.req.raw, c.env);
});

app.post("/internal/agents/code-wake", async (c) => {
  const { serveCodeWake } = await import("./code-wake.js");
  return await serveCodeWake(c.req.raw, c.env as unknown as Env);
});
app.all(`/internal/worlds/:world{${WORLD_KEY}}/:op{export|changes|push}`, async (c) => {
  const op = c.req.param("op") as "export" | "changes" | "push";
  const { handleWorldRoute } = await import("./owner-purge-transfer.js");
  return handleWorldRoute(c.req.raw, c.env, c.req.param("world"), { kind: op });
});
app.all(`/internal/worlds/:world{${WORLD_KEY}}/upload/:sha256{[0-9a-f]{64}}`, async (c) => {
  const { handleWorldRoute } = await import("./owner-purge-transfer.js");
  return handleWorldRoute(c.req.raw, c.env, c.req.param("world"), {
    kind: "upload",
    sha256: c.req.param("sha256"),
  });
});
app.all(`/internal/worlds/:world{${WORLD_KEY}}/blob/:sha256{[0-9a-f]{64}}`, async (c) => {
  const { handleWorldRoute } = await import("./owner-purge-transfer.js");
  return handleWorldRoute(c.req.raw, c.env, c.req.param("world"), {
    kind: "blob",
    sha256: c.req.param("sha256"),
  });
});

app.get("/drive-pages/:rest{.*}", async (c) => {
  const { serveDrivePage } = await import("../drive-page-preview.js");
  return await serveDrivePage(c.req.raw, c.env);
});

app.get("/owners/me/apps", userAuth(), (c) => json({ apps: [] }));
app.all("/owners/me/apps", methodNotAllowed("Method not allowed"));

app.use(mount(handleBackendRoute));
app.use(
  mountLazy(
    (path) => path === STELLA_MODELS_PATH,
    async () => (await import("../catalog/models.js")).handleStellaModelsRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === PREVIEW_SESSION_CAPABILITY_PATH,
    async () => (await import("../billing/preview-session-capability.js")).handlePreviewSessionCapabilityRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === ANON_TRIAL_CAPABILITY_PATH,
    async () => (await import("../billing/anon-trial.js")).handleAnonTrialCapabilityRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === SITE_GUIDE_COMPLETIONS_PATH || path === SITE_GUIDE_WARM_PATH,
    async () => (await import("../site-guide/route.js")).handleSiteGuideRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === ANON_TRIAL_SEARCH_PATH,
    async () => (await import("../billing/anon-trial.js")).handleAnonTrialSearchRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path.startsWith("/api/media/v1/"),
    async () => (await import("../media/routes.js")).handleMediaRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === MAPS_RESOLVE_PATH,
    async () => (await import("../maps/routes.js")).handleMapsRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === "/api/dictation/transcribe",
    async () => (await import("../dictation/transcribe-route.js")).handleDictationTranscribeRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === VIEW_ASK_PATH,
    async () => (await import("../http/view-ask-route.js")).handleViewAskRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path.startsWith("/api/cloud/projects/github/"),
    async () => (await import("../projects/routes.js")).handleProjectsRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === "/api/app-source/bootstrap",
    async () => (await import("../app-source-bootstrap.js")).handleAppSourceBootstrap,
  ),
);
app.use(mount(handleAppSourceReleases));
app.use(
  mountLazy(
    (path) => path === "/api/app-source/share" || path.startsWith("/api/app-source/share/"),
    async () => {
      const { handleAppSourceShare } = await import("../app-source-share.js");
      return (request, env) => handleAppSourceShare(request, env);
    },
  ),
);
app.use(
  mountLazy(
    (path) => path.startsWith("/web-renderer/") || path.startsWith(WEB_RENDERER_UPLOAD_PREFIX),
    async () => {
      const { handleWebRendererRoute } = await import("../web-renderer.js");
      return (request, env, ctx) =>
        handleWebRendererRoute(request, env, (promise) => ctx.waitUntil(promise));
    },
  ),
);
app.use(
  mountLazy(
    (path) => path === "/api/stripe/webhook",
    async () => (await import("../billing/routes.js")).handleBillingRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path.startsWith("/api/admin/"),
    async () => (await import("../admin/routes.js")).handleAdminRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path.startsWith("/api/mobile/"),
    async () => (await import("../devices/routes.js")).handleDevicesRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path === "/api/user-asks" || path.startsWith("/api/user-asks/"),
    async () => (await import("../user-asks/routes.js")).handleUserAsksRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path.startsWith("/api/voice/"),
    async () => (await import("../voice/routes.js")).handleVoiceRoute,
  ),
);
app.use(
  mountLazy(
    isIntegrationPath,
    async () => (await import("../integrations/routes.js")).handleIntegrationsRoute,
  ),
);
app.use(
  mountLazy(
    (path) => path.startsWith("/api/slack/"),
    async () => (await import("../slack/routes.js")).handleSlackRoute,
  ),
);

app.all("/api/together/:slug{[A-Za-z0-9_-]{16,64}}/socket", socketOnly, async (c) => {
  const headers = new Headers(c.req.raw.headers);
  headers.delete("cookie");
  headers.delete("authorization");
  headers.set("x-stella-client", rateKeyForIp(clientIp(c.req.raw)));
  return await c.env.APP_ROOMS.getByName(c.req.param("slug")).fetch(new Request(c.req.raw, { headers }));
});
app.all("/dictation/socket", socketOnly, async (c) => {
  const receivedAt = Date.now();
  const auth = await authenticateConversationCaller(
    c.req.raw,
    c.env,
    true,
    c.var.requestId,
    { purpose: "dictation", resource: "" },
  );
  if (!auth.ok) return auth.response;
  const [{ handleMuseTranscribeSocket }, { ownerDictationControl }, { requestPlatform }] = await Promise.all([
    import("../muse-transcribe-socket.js"),
    import("../voice/routes.js"),
    import("../billing/cost-ending.js"),
  ]);
  return await handleMuseTranscribeSocket({
    request: c.req.raw,
    env: c.env,
    control: ownerDictationControl(c.env, auth.caller.ownerId, requestPlatform(c.req.raw)),
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    timing: {
      requestId: c.var.requestId,
      receivedAt,
      authMs: Date.now() - receivedAt,
    },
  });
});
app.all(
  "/owners/me/devices/:deviceId{[A-Za-z0-9._~-]{1,256}}/presence",
  socketOnly,
  userAuth({ socket: "presence" }),
  (c) =>
    forwardToDevicePresence(c.req.raw, c.env, c.req.param("deviceId"), c.var.caller),
);
app.post(
  "/owners/me/devices/:deviceId{[A-Za-z0-9._~-]{1,256}}/requests",
  userAuth(),
  jsonBody(DEVICE_REQUEST_MAX_BODY_BYTES),
  async (c) => {
    const { handleDeviceRequestRoute } = await import("../devices/device-request-route.js");
    return handleDeviceRequestRoute(c.req.raw, c.env, c.req.param("deviceId"), c.var.caller);
  },
);
app.get(DEVICES_PATH, userAuth(), async (c) => {
  try {
    return Response.json(
      await ownerGateStub(c.env.OWNER_GATES, c.var.caller.ownerId).devices(),
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    log("error", "owner_devices_failed", {
      requestId: c.var.requestId,
      message: error instanceof Error ? error.message : String(error),
    });
    return Response.json(
      {
        protocol: PLACEMENT_PROTOCOL,
        error: "Stella can't list your computers right now.",
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
});

app.post(DISPATCH_SUBMIT_PATH, (c) =>
  handleDispatchSubmitRoute(c.req.raw, c.env, c.var.requestId),
);
const DISPATCH_ID = "[A-Za-z0-9._:~%-]{1,96}";
app.get(`${DISPATCH_SUBMIT_PATH}/:dispatchId{${DISPATCH_ID}}`, (c) =>
  handleDispatchControlRoute(c.req.raw, c.env, c.req.param("dispatchId"), "status", c.var.requestId),
);
app.post(`${DISPATCH_SUBMIT_PATH}/:dispatchId{${DISPATCH_ID}}/cancel`, (c) =>
  handleDispatchControlRoute(c.req.raw, c.env, c.req.param("dispatchId"), "cancel", c.var.requestId),
);
app.post(`${DISPATCH_SUBMIT_PATH}/keys/:key{${DISPATCH_ID}}/withdraw`, (c) =>
  handleDispatchControlRoute(c.req.raw, c.env, c.req.param("key"), "withdraw", c.var.requestId),
);
app.all(`${DISPATCH_SUBMIT_PATH}/keys/:key{${DISPATCH_ID}}/withdraw`, methodNotAllowed());
app.get(`${DISPATCH_SUBMIT_PATH}/keys/:key{${DISPATCH_ID}}`, (c) =>
  handleDispatchKeyLookupRoute(c.req.raw, c.env, c.req.param("key"), c.var.requestId),
);
app.all(`${DISPATCH_SUBMIT_PATH}/keys/:key{${DISPATCH_ID}}`, methodNotAllowed());
app.all(`${DISPATCH_SUBMIT_PATH}/:dispatchId{${DISPATCH_ID}}`, methodNotAllowed());
app.all(`${DISPATCH_SUBMIT_PATH}/:dispatchId{${DISPATCH_ID}}/cancel`, methodNotAllowed());

const SOCKET_TICKET_BATCH_MAX = 6;
const validSocketTicketSpec = (
  purpose: unknown,
  resource: unknown,
): { purpose: SocketTicketPurpose; resource: string } | null => {
  const res = resource ?? "";
  if (
    !isSocketTicketPurpose(purpose) ||
    !isSocketTicketResource(res, purpose) ||
    ((purpose === "conversation" || purpose === "presence") && !res) ||
    ((purpose === "live" || purpose === "dictation") && res)
  ) {
    return null;
  }
  return { purpose, resource: res };
};

app.post(SOCKET_TICKET_PATH, userAuth({ freshRevocations: true }), jsonBody(4096), async (c) => {
  const body = (await c.req.raw.json().catch(() => null)) as {
    purpose?: unknown;
    resource?: unknown;
    batch?: unknown;
  } | null;
  const primary = validSocketTicketSpec(body?.purpose, body?.resource);
  if (!primary) {
    return json({ error: "Invalid socket ticket request." }, 400);
  }
  const secret = builderServiceSecret(c.env);
  const now = Date.now();
  const batchSpecs: Array<{ purpose: SocketTicketPurpose; resource: string }> = [];
  if (Array.isArray(body?.batch)) {
    for (const item of body.batch.slice(0, SOCKET_TICKET_BATCH_MAX)) {
      if (!item || typeof item !== "object") continue;
      const spec = validSocketTicketSpec(
        (item as { purpose?: unknown }).purpose,
        (item as { resource?: unknown }).resource,
      );
      if (spec) batchSpecs.push(spec);
    }
  }
  const [issued, ...batchIssued] = await Promise.all([
    issueSocketTicket({
      secret,
      token: c.var.caller,
      purpose: primary.purpose,
      resource: primary.resource,
      now,
    }),
    ...batchSpecs.map((spec) =>
      issueSocketTicket({
        secret,
        token: c.var.caller,
        purpose: spec.purpose,
        resource: spec.resource,
        now,
      }),
    ),
  ]);
  const tickets: Record<string, { ticket: string; expiresAtMs: number }> = {};
  for (let i = 0; i < batchSpecs.length; i += 1) {
    const spec = batchSpecs[i]!;
    const entry = batchIssued[i];
    if (entry) tickets[`${spec.purpose}:${spec.resource}`] = entry;
  }
  return new Response(
    JSON.stringify(
      batchSpecs.length > 0 ? { ...issued, tickets } : issued,
    ),
    {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );
});
app.all(SOCKET_TICKET_PATH, methodNotAllowed());

app.get(CLAUDE_SESSION_CHUNK_PATH, async (c) => {
  const token = c.req.query("t") ?? "";
  if (!token || token.length > 2_048) {
    return json({ error: "Invalid chunk token." }, 401);
  }
  const verified = await verifyClaudeSessionChunkToken({
    secrets: builderServiceSecrets(c.env),
    token,
    now: Date.now(),
  });
  if (!verified) {
    return json({ error: "Chunk token expired or invalid." }, 401);
  }
  const bucket = c.env.CONVERSATION_ARCHIVE;
  if (!bucket) {
    return json({ error: "Session archive unavailable." }, 503);
  }
  const object = await readSessionObject(bucket, verified.objectKey);
  if (!object) {
    return json({ error: "Session chunk not found." }, 404);
  }
  return new Response(object.body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "x-stella-chunk-encoding": verified.encoding,
      "cache-control": "private, max-age=300",
    },
  });
});

app.get(LINKED_FILE_ROUTE, async (c) => {
  const grant = await verifyLiveFileUrl(c.env, new URL(c.req.url));
  if (!grant) return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
  const url = new URL("https://owner-gate/linked-file");
  url.searchParams.set("path", grant.path);
  url.searchParams.set("revision", String(grant.revision));
  const range = c.req.header("range");
  return ownerGateStub(c.env.OWNER_GATES, grant.ownerId).fetch(url.toString(), {
    method: c.req.raw.method, headers: range === undefined ? {} : { range }, signal: c.req.raw.signal,
  });
});

/**
 * Off: apps take this 404 as a server without direct uploads and use drive.prepareUpload until they restart.
 * Before turning it on, test a direct upload on an account whose Drive has moved out of its own database.
 */
const DIRECT_PUT_OFF: boolean = true;

app.post(DRIVE_DIRECT_PUT_PATH, async (c) => {
  if (DIRECT_PUT_OFF) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  const verified = await requireSignedCaller(c.req.raw, c.env);
  if (!verified.ok) {
    return Response.json(
      { ok: false, error: { code: verified.error.code, message: verified.error.message, retryable: false } },
      { status: rpcErrorStatus(verified.error.code), headers: { "cache-control": "no-store" } },
    );
  }
  const metaHeader = c.req.header("x-stella-drive-meta");
  if (!metaHeader || metaHeader.length > 4_096) {
    return Response.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Missing X-Stella-Drive-Meta header.", retryable: false } },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  let meta: DriveDirectPutMeta;
  try {
    meta = JSON.parse(metaHeader) as DriveDirectPutMeta;
  } catch {
    return Response.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Invalid X-Stella-Drive-Meta JSON.", retryable: false } },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  // The size is fixed before anything is stored: a body without Content-Length, over the limit, or other than the
  // size the client declared is refused, and the stream into storage ends in an error if it carries more or less.
  const lengthHeader = c.req.header("content-length");
  const declaredLen = lengthHeader === undefined || lengthHeader.trim() === "" ? Number.NaN : Number(lengthHeader);
  if (!Number.isSafeInteger(declaredLen) || declaredLen < 0) {
    return Response.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "A direct upload needs its Content-Length.", retryable: false } },
      { status: 411, headers: { "cache-control": "no-store" } },
    );
  }
  if (declaredLen > DRIVE_DIRECT_PUT_MAX_BYTES) {
    return Response.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Direct upload exceeds 32 MB limit.", retryable: false } },
      { status: 413, headers: { "cache-control": "no-store" } },
    );
  }
  if (typeof meta.sizeBytes === "number" && meta.sizeBytes !== declaredLen) {
    return Response.json(
      { ok: false, error: { code: "CONFLICT", message: "Upload size mismatch.", retryable: false } },
      { status: 409, headers: { "cache-control": "no-store" } },
    );
  }
  const bucket = c.env.DRIVE;
  if (!bucket) {
    return Response.json(
      { ok: false, error: { code: "UNAVAILABLE", message: "Drive storage is unavailable.", retryable: true } },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  const gate = ownerGateStub(c.env.OWNER_GATES, verified.caller.ownerId);
  // The key is filed as a cleanup debt before any byte is stored, so nothing written here outlives a failed commit.
  const prepared = (await gate.drivePrepareDirectPut({
    direct: { path: meta.path, sizeBytes: declaredLen, ...(meta.driveEpoch !== undefined ? { driveEpoch: meta.driveEpoch } : {}) },
    caller: verified.caller,
  })) as RpcResponse;
  if (!prepared.ok) {
    return Response.json(prepared, {
      status: rpcErrorStatus(prepared.error.code),
      headers: { "cache-control": "no-store" },
    });
  }
  const target = prepared.value as { path: string; uploadId: string; r2Key: string; debtId: string; writeUntil?: number };
  const contentType = typeof meta.contentType === "string" && meta.contentType.trim() ? meta.contentType.trim() : "application/octet-stream";
  try {
    const bytes = directUploadBody(c.req.raw.body, declaredLen, target.writeUntil);
    await bucket.put(target.r2Key, bytes, { httpMetadata: { contentType } });
  } catch (error) {
    log("info", "drive_direct_put_body_failed", {
      ownerId: verified.caller.ownerId,
      declaredBytes: declaredLen,
      message: error instanceof Error ? error.message : String(error),
    });
    return Response.json(
      { ok: false, error: { code: "CONFLICT", message: "The upload didn't arrive whole. Try it again.", retryable: true } },
      { status: 409, headers: { "cache-control": "no-store" } },
    );
  }
  // Even an error response can follow a successful commit (lost reply or replay).
  // Only the durable cleanup job may delete this key. It checks live files and trash;
  // a successful commit cancels the debt atomically with installing the file.
  const response = (await gate.driveCommitDirectPut({
    direct: {
      path: target.path,
      uploadId: target.uploadId,
      r2Key: target.r2Key,
      debtId: target.debtId,
      sizeBytes: declaredLen,
      contentType,
      ...(meta.source ? { source: meta.source } : {}),
      ...(meta.ifAbsent ? { ifAbsent: true } : {}),
      ...(meta.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: meta.expectedUpdatedAt } : {}),
      ...(meta.driveEpoch !== undefined ? { driveEpoch: meta.driveEpoch } : {}),
    },
    caller: verified.caller,
  })) as RpcResponse;
  return Response.json(response, {
    status: response.ok ? 200 : rpcErrorStatus(response.error.code),
    headers: { "cache-control": "no-store" },
  });
});

app.all("/conversations/:id/socket", socketOnly, userAuth({ socket: "conversation" }), async (c) => {
  const conversationId = c.req.param("id");
  const requestId = c.var.requestId;
  const startedAt = Date.now();
  if (isSlackConversationId(conversationId)) {
    return refuseUpgrade(c.req.raw, CLOSE_NOT_FOUND, "Conversation not found.");
  }
  log("info", "conversation_socket_forwarding", { requestId, conversationId });
  try {
    return await withInfrastructureDeadline(
      forwardToConversation(c.req.raw, c.env, conversationId, "/socket", c.var.caller),
      SOCKET_HANDOFF_TIMEOUT_MS,
      "conversation socket hand-off timed out",
    );
  } catch (error) {
    log("error", "conversation_socket_forward_failed", {
      requestId,
      conversationId,
      ms: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    });
    return refuseUpgrade(
      c.req.raw,
      CLOSE_INTERNAL,
      "Stella couldn't open this conversation. Try again.",
      { retryable: true, ref: requestId },
    );
  }
});
app.post("/conversations/:id/turns", (c) =>
  handleTurnStartRoute(c.req.raw, c.env, c.req.param("id"), c.var.requestId),
);
app.get("/conversations/:id/history", userAuth(), (c) =>
  forwardToConversation(c.req.raw, c.env, c.req.param("id"), "/history", c.var.caller),
);
app.post("/conversations/:id/history/query", userAuth(), jsonBody(tinyControl), (c) =>
  forwardToConversation(c.req.raw, c.env, c.req.param("id"), "/history/query", c.var.caller),
);
app.post(
  `/conversations/:id${JOURNAL_CHECKPOINT_PATH}`,
  userAuth(),
  jsonBody(JOURNAL_CHECKPOINT_SUMMARY_MAX_BYTES + 4096),
  (c) => forwardToConversation(c.req.raw, c.env, c.req.param("id"), JOURNAL_CHECKPOINT_PATH, c.var.caller),
);
app.get("/conversations/:id/pi-brain", userAuth(), (c) =>
  forwardToConversation(c.req.raw, c.env, c.req.param("id"), "/pi-brain", c.var.caller),
);
app.post("/conversations/:id/pi-brain", userAuth(), jsonBody(tinyControl), (c) =>
  forwardToConversation(c.req.raw, c.env, c.req.param("id"), "/pi-brain", c.var.caller),
);
app.post("/conversations/:id/prewarm", userAuth(), jsonBody(tinyControl), (c) =>
  forwardToConversation(c.req.raw, c.env, c.req.param("id"), "/prewarm", c.var.caller),
);
app.post(
  "/conversations/:id/journal",
  userAuth(),
  jsonBody(CLOUD_BUILDER_BODY_LIMITS.conversationAppend),
  (c) => forwardToConversation(c.req.raw, c.env, c.req.param("id"), "/journal", c.var.caller),
);
const localTurn = (operation: "begin" | "finish" | "tool" | "hold", maxBytes: number) => {
  app.post(`/conversations/:id/local-turns/${operation}`, async (c) => {
    const timingStartedAt = performance.now();
    const auth = await authenticateConversationCaller(
      c.req.raw,
      c.env,
      false,
      c.var.requestId,
    );
    if (!auth.ok) return auth.response;
    const authMs = Math.round(performance.now() - timingStartedAt);
    const bounded = await boundedIngressRequest(c.req.raw, maxBytes);
    if (bounded instanceof Response) return bounded;
    const forwardStartedAt = performance.now();
    const response = await forwardToConversation(
      bounded,
      c.env,
      c.req.param("id"),
      `/local-turns/${operation}`,
      auth.caller,
    );
    const totalMs = Math.round(performance.now() - timingStartedAt);
    if (response.status >= 400 || totalMs >= 500) {
      log(response.status >= 500 ? "error" : "info", "conversation_local_turn_request_timing", {
        requestId: c.var.requestId,
        operation,
        status: response.status,
        authMs,
        durableObjectMs: Math.round(performance.now() - forwardStartedAt),
        totalMs,
      });
    }
    return response;
  });
};
localTurn("begin", CLOUD_BUILDER_BODY_LIMITS.localTurnBegin);
localTurn("finish", CLOUD_BUILDER_BODY_LIMITS.localTurnFinish);
localTurn("tool", CLOUD_BUILDER_BODY_LIMITS.tinyControl);
localTurn("hold", CLOUD_BUILDER_BODY_LIMITS.tinyControl);

app.all("/cloud-home/:rest{.*}", userAuth(), async (c, next) => {
  const [{ handleUserCloudHomeRoute }, { cloudHomeLeaseRunner }] = await Promise.all([
    import("../cloud-home-routes.js"),
    import("./owner-purge-transfer.js"),
  ]);
  const response = await handleUserCloudHomeRoute({
    request: c.req.raw,
    env: c.env,
    ownerId: c.var.caller.ownerId,
    withLease: cloudHomeLeaseRunner(c.env),
  });
  if (response) return response;
  await next();
});

app.all(`/sessions/:sessionId{${BROKER_SESSION_ID}}/turn-broker`, async (c) => {
  const brokerSessionId = c.req.param("sessionId");
  const request = c.req.raw;
  const piConversation = /^pi(?::|%3[Aa])([A-Za-z0-9._~-]{1,128})$/u.exec(brokerSessionId)?.[1];
  const response = piConversation
    ? await c.env.ORCHESTRATOR_SESSIONS.getByName(piConversation).fetch(
        new Request("https://orchestrator-session/pi-turn-broker", request),
      )
    : await c.env.BUILD_SESSIONS.getByName(brokerSessionId).fetch(
        new Request("https://build-session/turn-broker", request),
      );
  if (devAcceptanceProbesEnabled(c.env)) {
    const diagnosticTarget = validateTurnBrokerTarget(
      request.headers.get(TURN_BROKER_HEADERS.targetMethod),
      request.headers.get(TURN_BROKER_HEADERS.targetPath),
    );
    log("info", "turn_broker_public_response", {
      threadId: brokerSessionId,
      targetKind: diagnosticTarget?.kind ?? "rejected",
      status: response.status,
    });
  }
  return response;
});


app.post("/conversations/:id/cancel", serviceSecret, jsonBody(tinyControl), (c) =>
  forwardBody(
    c.env.ORCHESTRATOR_SESSIONS.getByName(c.req.param("id")),
    "https://orchestrator-session/cancel",
    c.req.raw,
  ),
);
app.get("/conversations/:id/journal", serviceSecret, (c) => {
  const probe = new URL("https://orchestrator-session/journal");
  probe.search = new URL(c.req.url).search;
  return c.env.ORCHESTRATOR_SESSIONS.getByName(c.req.param("id")).fetch(
    probe.toString(),
    { method: "GET" },
  );
});
app.post("/sessions/:sessionId/cancel", serviceSecret, jsonBody(tinyControl), (c) =>
  forwardBody(
    c.env.BUILD_SESSIONS.getByName(c.req.param("sessionId")),
    "https://build-session/cancel",
    c.req.raw,
  ),
);
app.post("/sessions/:sessionId/expire", serviceSecret, jsonBody(tinyControl), (c) =>
  forwardBody(
    c.env.BUILD_SESSIONS.getByName(c.req.param("sessionId")),
    "https://build-session/expire-agent-turn",
    c.req.raw,
  ),
);
app.post("/internal/sandboxes/retire", serviceSecret, jsonBody(tinyControl), async (c) => {
  const { retireSandboxInstance } = await import("./session-sandbox.js");
  return retireSandboxInstance(c.env, c.req.raw);
});

app.notFound(async (c) =>
  (await verifyServiceBearerRequestWithAny(c.req.raw, builderServiceSecrets(c.env)))
    ? json({ error: "Not found." }, 404)
    : json({ error: "Unauthorized." }, 401),
);
app.onError((error) => {
  throw error;
});

export const worker = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return withBrowserCors(
      request,
      async () => withSecurityHeaders(request, await app.fetch(request, env, ctx)),
      env,
    );
  },
  async scheduled(controller, env, ctx) {
    const { runScheduled } = await import("../cron.js");
    await runScheduled(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
