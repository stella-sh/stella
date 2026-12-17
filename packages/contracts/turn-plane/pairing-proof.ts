import { readAgentLineage } from "../agent-depth.js";
import type { DispatchPayload } from "./placement.js";

export const MOBILE_PAIRING_PROOF_VERSION =
  "stella-mobile-bridge-pair-proof-v1" as const;

export const MOBILE_PAIRING_CHALLENGE_VERSION =
  "execution-placement-v1" as const;

export const MOBILE_PAIRING_PROOF_MAX_SKEW_MS = 5 * 60_000;

export const MOBILE_PAIRING_HEADERS = {
  mobileDeviceId: "x-stella-mobile-device-id",
  desktopDeviceId: "x-stella-mobile-desktop-device-id",
  proof: "x-stella-mobile-pair-proof",
  issuedAt: "x-stella-mobile-pair-proof-issued-at",
  challenge: "x-stella-mobile-pair-proof-challenge",
  mobilePublicKey: "x-stella-mobile-public-key",
} as const;

export const MOBILE_PAIRING_LIMITS = {
  deviceId: 256,
  challenge: 512,
  publicKey: 128,
  proof: 128,
} as const;

export type MobilePairingChallengeInput = {
  idempotencyKey: string;
  conversationId: string;
  payloadHash: string;
  kind: "chat" | "agent";
  subject: "portable" | "computer" | "cloud";
  targetMode?: "automatic" | "cloud" | "device";
  targetDeviceId?: string;
};

export const buildMobilePairingChallenge = (
  input: MobilePairingChallengeInput,
): string => {
  const parts: string[] = [
    MOBILE_PAIRING_CHALLENGE_VERSION,
    input.idempotencyKey,
    input.conversationId,
    input.payloadHash,
    input.kind,
    input.subject,
  ];
  if (input.targetMode !== undefined || input.targetDeviceId) {
    parts.push(input.targetMode ?? "automatic", input.targetDeviceId ?? "");
  }
  return parts.join(":");
};

export type MobilePairingProofMessageInput = {
  desktopDeviceId: string;
  mobileDeviceId: string;
  challenge: string;
  mobilePublicKey?: string;
  issuedAt: number;
};

export const buildMobilePairingProofMessage = (
  input: MobilePairingProofMessageInput,
): string =>
  [
    MOBILE_PAIRING_PROOF_VERSION,
    input.desktopDeviceId,
    input.mobileDeviceId,
    input.challenge,
    input.mobilePublicKey ?? "",
    String(input.issuedAt),
  ].join("\n");

const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const sha256Hex = async (value: string): Promise<string> =>
  toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));

export const hmacSha256Hex = async (
  key: string,
  message: string,
): Promise<string> => {
  const imported = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", imported, encoder.encode(message)),
    ),
  );
};

export const constantTimeEqualHex = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
};

export type MobilePairingProofFields = {
  mobileDeviceId: string;
  desktopDeviceId: string;
  challenge: string;
  proof: string;
  issuedAt: number;
  mobilePublicKey?: string;
};

const bounded = (value: string | null, max: number): string => {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : "";
};

export const hasMobilePairingProofHeaders = (headers: Headers): boolean =>
  Boolean(headers.get(MOBILE_PAIRING_HEADERS.proof)?.trim());

export const readMobileSessionPhone = (
  headers: Headers,
): { mobileDeviceId: string; desktopDeviceId?: string } | null => {
  const mobileDeviceId = bounded(
    headers.get(MOBILE_PAIRING_HEADERS.mobileDeviceId),
    MOBILE_PAIRING_LIMITS.deviceId,
  );
  if (!mobileDeviceId) return null;
  const desktopDeviceId = bounded(
    headers.get(MOBILE_PAIRING_HEADERS.desktopDeviceId),
    MOBILE_PAIRING_LIMITS.deviceId,
  );
  return { mobileDeviceId, ...(desktopDeviceId ? { desktopDeviceId } : {}) };
};

export const readMobilePairingProofHeaders = (
  headers: Headers,
): MobilePairingProofFields | null => {
  const mobileDeviceId = bounded(
    headers.get(MOBILE_PAIRING_HEADERS.mobileDeviceId),
    MOBILE_PAIRING_LIMITS.deviceId,
  );
  const desktopDeviceId = bounded(
    headers.get(MOBILE_PAIRING_HEADERS.desktopDeviceId),
    MOBILE_PAIRING_LIMITS.deviceId,
  );
  const challenge = bounded(
    headers.get(MOBILE_PAIRING_HEADERS.challenge),
    MOBILE_PAIRING_LIMITS.challenge,
  );
  const proof = bounded(
    headers.get(MOBILE_PAIRING_HEADERS.proof),
    MOBILE_PAIRING_LIMITS.proof,
  );
  const rawIssuedAt = headers.get(MOBILE_PAIRING_HEADERS.issuedAt)?.trim() ?? "";
  const issuedAt = Number(rawIssuedAt);
  if (
    !mobileDeviceId ||
    !desktopDeviceId ||
    !challenge ||
    !proof ||
    !rawIssuedAt ||
    !Number.isFinite(issuedAt)
  ) {
    return null;
  }
  const mobilePublicKeyRaw = bounded(
    headers.get(MOBILE_PAIRING_HEADERS.mobilePublicKey),
    MOBILE_PAIRING_LIMITS.publicKey,
  );
  const mobilePublicKey = /^[A-Za-z0-9_-]+$/.test(mobilePublicKeyRaw)
    ? mobilePublicKeyRaw
    : "";
  return {
    mobileDeviceId,
    desktopDeviceId,
    challenge,
    proof,
    issuedAt,
    ...(mobilePublicKey ? { mobilePublicKey } : {}),
  };
};

export type PairingHmacKey = string & { readonly __brand: "PairingHmacKey" };

export type MobilePairingProofRejection =
  | "missing"
  | "malformed"
  | "expired"
  | "challenge_mismatch"
  | "unpaired"
  | "signature";

export type MobilePairingProofResult =
  | {
      ok: true;
      mobileDeviceId: string;
      desktopDeviceId: string;
      challenge: string;
      issuedAt: number;
    }
  | { ok: false; reason: MobilePairingProofRejection };

export const verifyMobilePairingProof = async (input: {
  headers?: Headers;
  fields?: MobilePairingProofFields | null;
  pairingKey?: PairingHmacKey | null;
  expectedChallenge: string;
  now?: number;
  maxSkewMs?: number;
}): Promise<MobilePairingProofResult> => {
  const fields =
    input.fields ??
    (input.headers ? readMobilePairingProofHeaders(input.headers) : null);
  if (!fields) {
    return {
      ok: false,
      reason:
        input.headers && hasMobilePairingProofHeaders(input.headers)
          ? "malformed"
          : "missing",
    };
  }
  const pairingKey = input.pairingKey?.trim() ?? "";
  if (!pairingKey) return { ok: false, reason: "unpaired" };
  const now = input.now ?? Date.now();
  const skew = input.maxSkewMs ?? MOBILE_PAIRING_PROOF_MAX_SKEW_MS;
  if (!(fields.issuedAt > 0) || Math.abs(now - fields.issuedAt) > skew) {
    return { ok: false, reason: "expired" };
  }
  if (input.expectedChallenge !== fields.challenge) {
    return { ok: false, reason: "challenge_mismatch" };
  }
  const expected = await hmacSha256Hex(
    pairingKey,
    buildMobilePairingProofMessage({
      desktopDeviceId: fields.desktopDeviceId,
      mobileDeviceId: fields.mobileDeviceId,
      challenge: fields.challenge,
      ...(fields.mobilePublicKey !== undefined
        ? { mobilePublicKey: fields.mobilePublicKey }
        : {}),
      issuedAt: fields.issuedAt,
    }),
  );
  if (!constantTimeEqualHex(expected, fields.proof.toLowerCase())) {
    return { ok: false, reason: "signature" };
  }
  return {
    ok: true,
    mobileDeviceId: fields.mobileDeviceId,
    desktopDeviceId: fields.desktopDeviceId,
    challenge: fields.challenge,
    issuedAt: fields.issuedAt,
  };
};

export const DISPATCH_PAYLOAD_WIRE_FIELDS = {
  schemaVersion: true,
  prompt: true,
  conversationId: true,
  clientMsgId: true,
  userMessageEventId: true,
  locale: true,
  attachments: true,
  context: true,
  execution: true,
  description: true,
  threadId: true,
  model: true,
  handoff: true,
  hidden: true,
  brainEpoch: true,
  scheduledAgent: true,
  lineage: true,
  scheduled: true,
  owesStarter: true,
} as const satisfies Record<keyof DispatchPayload, boolean>;

const wireLineage = (payload: DispatchPayload) => {
  const lineage = readAgentLineage(payload.lineage);
  return lineage && (lineage.depth > 1 || lineage.startedBy) ? lineage : undefined;
};

export const canonicalDispatchPayloadJson = (
  payload: DispatchPayload,
): string => {
  const lineage = wireLineage(payload);
  return JSON.stringify({
    schemaVersion: 1,
    prompt: payload.prompt,
    conversationId: payload.conversationId,
    clientMsgId: payload.clientMsgId,
    ...(payload.userMessageEventId
      ? { userMessageEventId: payload.userMessageEventId }
      : {}),
    ...(payload.locale ? { locale: payload.locale } : {}),
    ...(payload.attachments && payload.attachments.length > 0
      ? { attachments: payload.attachments }
      : {}),
    ...(payload.context && (payload.context.text || payload.context.display)
      ? {
          context: {
            ...(payload.context.text ? { text: payload.context.text } : {}),
            ...(payload.context.display
              ? { display: payload.context.display }
              : {}),
          },
        }
      : {}),
    ...(payload.execution
      ? {
          execution: {
            engine: payload.execution.engine,
            provider: payload.execution.provider,
            model: payload.execution.model,
            reasoningEffort: payload.execution.reasoningEffort,
            ...(payload.execution.fastMode ? { fastMode: true } : {}),
          },
        }
      : {}),
    ...(payload.description ? { description: payload.description } : {}),
    ...(payload.threadId ? { threadId: payload.threadId } : {}),
    ...(payload.model ? { model: payload.model } : {}),
    ...(payload.handoff === true ? { handoff: true } : {}),
    ...(payload.hidden === true ? { hidden: true } : {}),
    ...(typeof payload.brainEpoch === "number" && Number.isSafeInteger(payload.brainEpoch)
      ? { brainEpoch: payload.brainEpoch }
      : {}),
    ...(payload.scheduledAgent?.description
      ? {
          scheduledAgent: {
            description: payload.scheduledAgent.description,
            ...(payload.scheduledAgent.ownPlan === true ? { ownPlan: true } : {}),
            ...(payload.scheduledAgent.topTier === true ? { topTier: true } : {}),
            ...(payload.scheduledAgent.noReport === true ? { noReport: true } : {}),
            ...(payload.scheduledAgent.agentType === "messages" ? { agentType: "messages" } : {}),
            ...(payload.scheduledAgent.model ? { model: payload.scheduledAgent.model } : {}),
          },
        }
      : {}),
    ...(lineage ? { lineage } : {}),
    ...(payload.scheduled === true ? { scheduled: true } : {}),
    ...(payload.owesStarter === true ? { owesStarter: true } : {}),
  });
};

/** The canonical bytes the same payload had before the wire carried its lineage or its scheduled flag. */
export const legacyDispatchPayloadJsons = (payload: DispatchPayload): string[] => {
  // Every combination of the fields added since (lineage, scheduled, owesStarter) left out.
  let forms: DispatchPayload[] = [payload];
  for (const strip of [
    (form: DispatchPayload): DispatchPayload | undefined => {
      if (!wireLineage(form)) return undefined;
      const { lineage: _lineage, ...rest } = form;
      return rest;
    },
    (form: DispatchPayload): DispatchPayload | undefined => {
      if (form.scheduled !== true) return undefined;
      const { scheduled: _scheduled, ...rest } = form;
      return rest;
    },
    (form: DispatchPayload): DispatchPayload | undefined => {
      if (form.owesStarter !== true) return undefined;
      const { owesStarter: _owesStarter, ...rest } = form;
      return rest;
    },
  ]) {
    forms = [...forms, ...forms.flatMap((form) => strip(form) ?? [])];
  }
  return [...new Set(forms.map(canonicalDispatchPayloadJson))].filter((json) => json !== canonicalDispatchPayloadJson(payload));
};

