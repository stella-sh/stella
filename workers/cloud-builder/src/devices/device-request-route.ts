import {
  DEVICE_REQUEST_CLOUD_ASKER,
  DEVICE_REQUEST_DEVICE_HEADERS,
  DEVICE_REQUEST_DEVICE_PROOF_MAX_SKEW_MS,
  DEVICE_REQUEST_LIMITS,
  DEVICE_REQUEST_MAX_BODY_BYTES,
  buildDeviceRequestChallenge,
  buildDeviceRequestDeviceProofMessage,
  deviceRequestParamsHash,
  deviceRequestParamsMaxBytes,
  deviceRequesterLabel,
  isDeviceClaudeLoginRequestMethod,
  isDeviceFileRequestMethod,
  isDeviceMcpRequestMethod,
  isDeviceRequestMethod,
  type DeviceRequestBody,
} from "@stella/contracts/turn-plane/device-requests";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import {
  MOBILE_PAIRING_HEADERS,
  hasMobilePairingProofHeaders,
  readMobileSessionPhone,
  verifyMobilePairingProof,
} from "@stella/contracts/turn-plane/pairing-proof";
import { verifyRegisteredDeviceProof } from "../owner-gate/presence.js";
import { DEVICE_PROOF_ALGS_HEADER, DEVICE_PROOF_ALGS_VALUE } from "@stella/contracts/gateway/dpop";
import {
  HEADER_OWNER,
  HEADER_SESSION,
  HEADER_SUBJECT,
  HEADER_TOKEN_EXP,
} from "../conversation-types.js";
import { deviceRequestErrorResponse } from "../device-request-relay.js";
import {
  HEADER_DEVICE_REQUEST_ID,
  HEADER_DEVICE_REQUEST_METHOD,
  HEADER_DEVICE_REQUEST_MOBILE_ID,
  HEADER_PRESENCE_DEVICE_ID,
} from "../owner-gate.js";
import type { Env } from "../build-session/shared/env.js";
import { log } from "../build-session/shared/keys.js";
import type { ConversationCaller } from "../build-session/shared/types.js";
import { ownerGateStub } from "../rpc-release.js";

export const handleDeviceRequestRoute = async (
  request: Request,
  env: Env,
  deviceId: string,
  caller: ConversationCaller,
): Promise<Response> => {
  const response = await routeDeviceRequest(request, env, deviceId, caller);
  const advertised = new Response(response.body, response);
  advertised.headers.set(DEVICE_PROOF_ALGS_HEADER, DEVICE_PROOF_ALGS_VALUE);
  return advertised;
};

const routeDeviceRequest = async (
  request: Request,
  env: Env,
  deviceId: string,
  caller: ConversationCaller,
): Promise<Response> => {
  const text = await request.text();
  if (text.length > DEVICE_REQUEST_MAX_BODY_BYTES) {
    return deviceRequestErrorResponse("bad_request", "Request body is too large.");
  }
  let body: Partial<DeviceRequestBody>;
  try {
    body = JSON.parse(text) as Partial<DeviceRequestBody>;
  } catch {
    return deviceRequestErrorResponse("bad_request", "Malformed JSON request.");
  }
  const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
  const method = body.method;
  const params = body.params;
  if (
    !requestId ||
    requestId.length > DEVICE_REQUEST_LIMITS.requestId ||
    !/^[A-Za-z0-9._:-]+$/.test(requestId) ||
    !isDeviceRequestMethod(method) ||
    !params ||
    typeof params !== "object" ||
    Array.isArray(params)
  ) {
    return deviceRequestErrorResponse("bad_request", "Malformed device request.");
  }
  if (method === "linkedFile.read") {
    return deviceRequestErrorResponse("forbidden", "Linked files are opened through Drive only.");
  }
  if (method === "savedValues.release") {
    return deviceRequestErrorResponse(
      "forbidden",
      "Saved values reach a cloud task through Stella's cloud only.",
    );
  }
  if (method === "schedules.check") {
    return deviceRequestErrorResponse("forbidden", "A watch's check reaches a computer through Stella's cloud only.");
  }
  if (isDeviceMcpRequestMethod(method)) {
    return deviceRequestErrorResponse(
      "forbidden",
      "MCP servers on a computer are reached through Stella's agents, not directly.",
    );
  }
  if (isDeviceClaudeLoginRequestMethod(method)) {
    return deviceRequestErrorResponse(
      "forbidden",
      "Claude sign-ins on another computer go through Settings › AI plans.",
    );
  }
  const paramsJson = JSON.stringify(params);
  if (paramsJson.length > deviceRequestParamsMaxBytes(method)) {
    return deviceRequestErrorResponse("bad_request", "Request params are too large.");
  }

  const gate = ownerGateStub(env.OWNER_GATES, caller.ownerId);
  let snapshot: OwnerSnapshot;
  try {
    snapshot = await gate.snapshot();
  } catch {
    return deviceRequestErrorResponse("failed", "Stella can't check your pairing right now. Try again shortly.");
  }
  const paramsHash = await deviceRequestParamsHash(paramsJson);
  const isOwnerComputer = (id: string) =>
    (snapshot.devices ?? []).some((candidate) => candidate.deviceId === id);

  let asker: string;
  const requesterDeviceId =
    request.headers.get(DEVICE_REQUEST_DEVICE_HEADERS.deviceId)?.trim() ?? "";
  if (method === "helper.fetch") {
    // A desktop App's helper serves that App on every device of the account (the phone, the web, another
    // computer), so the owner's session reaches it on any of the owner's computers. That computer answers
    // only for an App it saved with that helper itself, and reaches nothing but that helper.
    if (!isOwnerComputer(deviceId)) {
      return deviceRequestErrorResponse("forbidden", "That computer isn't one of yours.");
    }
    asker = `session:${caller.sessionId ?? caller.subject}`;
  } else if (requesterDeviceId) {
    const requester = (snapshot.devices ?? []).find(
      (candidate) => candidate.deviceId === requesterDeviceId,
    );
    const signature =
      request.headers.get(DEVICE_REQUEST_DEVICE_HEADERS.signature)?.trim() ?? "";
    const proofAlg = request.headers.get(DEVICE_REQUEST_DEVICE_HEADERS.alg)?.trim() || undefined;
    const proofKey = request.headers.get(DEVICE_REQUEST_DEVICE_HEADERS.publicKey)?.trim() || undefined;
    const issuedAt = Number(
      request.headers.get(DEVICE_REQUEST_DEVICE_HEADERS.issuedAt)?.trim() ?? "",
    );
    const fresh =
      Number.isFinite(issuedAt) &&
      issuedAt > 0 &&
      Math.abs(Date.now() - issuedAt) <= DEVICE_REQUEST_DEVICE_PROOF_MAX_SKEW_MS;
    let storeFailed = false;
    const verified =
      isDeviceFileRequestMethod(method) &&
      requesterDeviceId !== deviceId &&
      isOwnerComputer(deviceId) &&
      Boolean(requester) &&
      Boolean(signature) &&
      fresh &&
      (await verifyRegisteredDeviceProof({
        db: env.DB,
        registeredPublicKey: requester!.publicKey,
        ...(proofAlg !== undefined ? { alg: proofAlg } : {}),
        ...(proofKey !== undefined ? { publicKey: proofKey } : {}),
        now: Date.now(),
        message: buildDeviceRequestDeviceProofMessage({
          requesterDeviceId,
          targetDeviceId: deviceId,
          challenge: buildDeviceRequestChallenge({
            requestId,
            method,
            paramsHash,
            targetDeviceId: deviceId,
          }),
          issuedAt,
        }),
        signature,
      }).catch((error: unknown) => {
        storeFailed = true;
        log("error", "device_key_pin_unavailable", {
          ownerId: caller.ownerId,
          message: error instanceof Error ? error.message : String(error),
        });
        return false;
      }));
    if (storeFailed) {
      return deviceRequestErrorResponse("failed", "Stella couldn't check this computer's key just now. Try again.");
    }
    if (!verified) {
      log("error", "device_request_proof_rejected", {
        ownerId: caller.ownerId,
        reason: "device_proof",
        registered: Boolean(requester),
      });
      return deviceRequestErrorResponse(
        "forbidden",
        "That computer can't be reached from this one.",
      );
    }
    asker = deviceRequesterLabel(requesterDeviceId);
  } else if (!hasMobilePairingProofHeaders(request.headers)) {
    const phone = readMobileSessionPhone(request.headers);
    const notConnected = deviceRequestErrorResponse(
      "forbidden",
      "This phone isn't connected to that computer. Choose it again under Where Stella works in the chat settings.",
    );
    if (!phone || !isOwnerComputer(deviceId)) return notConnected;
    const chosenDesktopId = phone.desktopDeviceId ?? deviceId;
    if (chosenDesktopId !== deviceId && !isDeviceFileRequestMethod(method)) {
      return notConnected;
    }
    if (
      phone.mobileDeviceId === DEVICE_REQUEST_CLOUD_ASKER ||
      phone.mobileDeviceId.startsWith(deviceRequesterLabel(""))
    ) {
      return deviceRequestErrorResponse("bad_request", "Malformed phone id.");
    }
    asker = phone.mobileDeviceId;
  } else {
    const mobileDeviceId =
      request.headers.get(MOBILE_PAIRING_HEADERS.mobileDeviceId)?.trim() ?? "";
    const pairedDesktopId =
      request.headers.get(MOBILE_PAIRING_HEADERS.desktopDeviceId)?.trim() || deviceId;
    const crossDevice = pairedDesktopId !== deviceId;
    if (crossDevice && (!isDeviceFileRequestMethod(method) || !isOwnerComputer(deviceId))) {
      return deviceRequestErrorResponse(
        "forbidden",
        "This phone isn't connected to that computer. Choose it again under Where Stella works in the chat settings.",
      );
    }
    const pairing = (snapshot.pairedDevices ?? []).find(
      (candidate) =>
        candidate.mobileDeviceId === mobileDeviceId &&
        candidate.desktopDeviceId === pairedDesktopId,
    );
    const verified = await verifyMobilePairingProof({
      headers: request.headers,
      pairingKey: pairing?.pairingKey,
      expectedChallenge: buildDeviceRequestChallenge({
        requestId,
        method,
        paramsHash,
        ...(crossDevice ? { targetDeviceId: deviceId } : {}),
      }),
    });
    if (!verified.ok || verified.desktopDeviceId !== pairedDesktopId) {
      log("error", "device_request_proof_rejected", {
        ownerId: caller.ownerId,
        reason: verified.ok ? "device_mismatch" : verified.reason,
        crossDevice,
      });
      return deviceRequestErrorResponse(
        "forbidden",
        "This phone isn't connected to that computer. Choose it again under Where Stella works in the chat settings.",
      );
    }
    if (
      verified.mobileDeviceId === DEVICE_REQUEST_CLOUD_ASKER ||
      verified.mobileDeviceId.startsWith(deviceRequesterLabel(""))
    ) {
      return deviceRequestErrorResponse("bad_request", "Malformed phone id.");
    }
    asker = verified.mobileDeviceId;
  }

  const headers = new Headers({ "content-type": "application/json" });
  headers.set(HEADER_OWNER, caller.ownerId);
  headers.set(HEADER_SUBJECT, caller.subject);
  if (caller.sessionId) headers.set(HEADER_SESSION, caller.sessionId);
  headers.set(HEADER_TOKEN_EXP, String(caller.expiresAtMs));
  headers.set(HEADER_PRESENCE_DEVICE_ID, deviceId);
  headers.set(HEADER_DEVICE_REQUEST_MOBILE_ID, asker);
  headers.set(HEADER_DEVICE_REQUEST_ID, requestId);
  headers.set(HEADER_DEVICE_REQUEST_METHOD, method);
  return await gate.fetch("https://owner-gate/device-request", {
    method: "POST",
    headers,
    body: paramsJson,
    signal: request.signal,
  });
};
