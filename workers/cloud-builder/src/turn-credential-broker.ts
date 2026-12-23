import { CLOUD_AGENT_MOVE_PATH } from "@stella/executor-cloud/cloud-agent-move-protocol";
import { CLOUD_AGENT_MESSAGE_PATH } from "@stella/executor-cloud/cloud-agent-message-protocol";
import { CLOUD_AGENT_HELPERS_PATH } from "@stella/executor-cloud/cloud-agent-helpers-protocol";
import { CLOUD_VIEW_PATH } from "@stella/executor-cloud/cloud-view-protocol";
import { CLOUD_ACTIVITY_PATH, CLOUD_STEPS_PATH } from "@stella/executor-cloud/cloud-activity-protocol";
import { CLOUD_WORLD_CAPABILITY_PATH } from "@stella/executor-cloud/cloud-world-capability-protocol";
import { CLOUD_CODE_CONNECT_PATH } from "@stella/executor-cloud/cloud-code-connect-protocol";
import { CLOUD_BROWSER_BROKER_PATH } from "@stella/executor-cloud/cloud-browser-broker-protocol";
import { CLOUD_CLAUDE_LOGIN_BROKER_PATH } from "@stella/executor-cloud/claude-login-protocol";
import { PI_AGENT_TOOL_PATH } from "@stella/executor-cloud/attached-tool-protocol";
import {
  TURN_BROKER_AUTH_SCHEME,
  TURN_BROKER_HEADERS,
  TURN_BROKER_RESPONSE_HEADERS,
  TURN_BROKER_TURN_STATE_CHECKPOINT_PATH,
  TURN_BROKER_VERSION,
  type TurnBrokerHandoff,
  type TurnBrokerIdentity,
} from "@stella/contracts/turn-credential-broker";
import {
  CLOUD_ORCHESTRATOR_BROKER_PATHS,
  CLOUD_ORCHESTRATOR_EVENTS_REQUEST_MAX_BYTES,
  CLOUD_ORCHESTRATOR_TOOL_REQUEST_MAX_BYTES,
} from "@stella/contracts/cloud-orchestrator-cli";
import { NATIVE_API_PATH } from "@stella/contracts/native-api-tools";
import { sha256Hex } from "./hash.js";

export const TURN_BROKER_MAX_TTL_MS = 30 * 60_000;
export const TURN_BROKER_MAX_REQUESTS = 16_384;
export const TURN_BROKER_REPLAY_WINDOW = 64;

const SEEN_BITMAP_PATTERN = /^[0-9a-f]{1,16}$/;

const parseSeenBitmap = (raw: string | undefined): bigint | null => {
  if (raw === undefined) return 0n;
  if (!SEEN_BITMAP_PATTERN.test(raw)) return null;
  const value = BigInt(`0x${raw}`);
  // Bit 0 represents nextSequence (which by definition is the lowest UNSEEN sequence).
  if ((value & 1n) !== 0n) return null;
  return value;
};

const popcountBigInt = (value: bigint): number => {
  let count = 0;
  let v = value;
  while (v > 0n) {
    v &= v - 1n;
    count += 1;
  }
  return count;
};

/**
 * The replay window as it stands for a request with this number. A number past its end means the oldest missing ones
 * belong to calls that died on the way (a reset, a network error), and the window moves on, one window at most: the
 * missing numbers it leaves behind count as used, so a late or repeated request with one of them is refused.
 */
const replayWindowFor = (
  record: Pick<TurnBrokerRecord, "nextSequence" | "requestCount" | "seenBitmap">,
  sequence: number,
): { nextSequence: number; requestCount: number; bitmap: bigint } => {
  let { nextSequence, requestCount } = record;
  let bitmap = parseSeenBitmap(record.seenBitmap) ?? 0n;
  if (sequence >= nextSequence + 2 * TURN_BROKER_REPLAY_WINDOW) return { nextSequence, requestCount, bitmap };
  while ((bitmap & 1n) === 1n || sequence >= nextSequence + TURN_BROKER_REPLAY_WINDOW) {
    if ((bitmap & 1n) === 0n) requestCount += 1;
    bitmap >>= 1n;
    nextSequence += 1;
  }
  return { nextSequence, requestCount, bitmap };
};

const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CALLBACK_BODY_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const MAX_TURN_STATE_CHECKPOINT_BODY_BYTES = 5 * 1024 * 1024;

export const TURN_BROKER_SEARCH_PATH = "/api/cloud/web-search";

export const TURN_BROKER_DRIVE_PATHS = {
  files: "/api/cloud/drive/files",
  stage: "/api/cloud/drive/stage",
  delete: "/api/cloud/drive/delete",
  tree: "/api/cloud/drive/tree",
  locate: "/api/cloud/drive/locate",
} as const;
const DRIVE_PATHS = new Set<string>(Object.values(TURN_BROKER_DRIVE_PATHS));

export const TURN_BROKER_EVENTS_PATH = "/api/cloud/events";
export const TURN_BROKER_MESSAGES_PATH = "/api/cloud/messages";
export const TURN_BROKER_MEMORY_PATH = "/api/cloud/memory";
export const TURN_BROKER_HISTORY_PATH = "/api/cloud/history";

export const TURN_BROKER_USER_ASK_PATH = "/api/cloud/user-ask";

export const TURN_BROKER_VIEW_PATH = CLOUD_VIEW_PATH;

export const TURN_BROKER_ACTIVITY_PATH = CLOUD_ACTIVITY_PATH;
export const TURN_BROKER_STEPS_PATH = CLOUD_STEPS_PATH;

export const TURN_BROKER_AGENT_MOVE_PATH = CLOUD_AGENT_MOVE_PATH;

export const TURN_BROKER_AGENT_MESSAGE_PATH = CLOUD_AGENT_MESSAGE_PATH;

export const TURN_BROKER_AGENT_HELPERS_PATH = CLOUD_AGENT_HELPERS_PATH;

export const TURN_BROKER_CODE_CONNECT_PATH = CLOUD_CODE_CONNECT_PATH;

export const TURN_BROKER_CLOUD_BROWSER_PATH = CLOUD_BROWSER_BROKER_PATH;

export const TURN_BROKER_CLAUDE_LOGIN_PATH = CLOUD_CLAUDE_LOGIN_BROKER_PATH;

export const TURN_BROKER_WORLD_CAPABILITY_PATH = CLOUD_WORLD_CAPABILITY_PATH;

export type TurnBrokerRecord = TurnBrokerIdentity & {
  version: typeof TURN_BROKER_VERSION;
  capabilityHash: string;
  createdAt: number;
  renewedAt?: number;
  expiresAt: number;
  nextSequence: number;
  seenBitmap?: string;
  requestCount: number;
  windowRequestBase?: number;
  state: "active" | "revoked";
  revokedAt?: number;
  lastClaim?: {
    sequence: number;
    requestId: string;
    method: string;
    targetPath: string;
    bodySha256: string;
  };
};

export type TurnBrokerLiveFence = TurnBrokerIdentity & {
  active: boolean;
  canceled: boolean;
  terminal: boolean;
};

export type TurnBrokerTarget = {
  kind:
    | "builder-callback"
    | "drive"
    | "search"
    | "turn-event"
    | "thread-messages"
    | "thread-steps"
    | "memory"
    | "thread-history"
    | "user-ask"
    | "view"
    | "activity"
    | "agent-move"
    | "agent-message"
    | "agent-helpers"
    | "code-connect"
    | "cloud-browser"
    | "agent-tool"
    | "orchestrator-tool"
    | "orchestrator-events"
    | "claude-login"
    | "world-capability"
    | "native-api";
  method: "POST";
  path: string;
  maxBodyBytes: number;
};

export type TurnBrokerEngine = "stella" | "anthropic" | "chatgpt" | "provider";

export type TurnBrokerClaimFailure = {
  ok: false;
  status: 400 | 401 | 403 | 409 | 410 | 413 | 429;
  code:
    | "malformed"
    | "unauthorized"
    | "expired"
    | "wrong_owner"
    | "wrong_generation"
    | "wrong_turn"
    | "wrong_attempt"
    | "inactive"
    | "canceled"
    | "terminal"
    | "replay"
    | "out_of_order"
    | "limit_exceeded"
    | "target_denied"
    | "body_too_large";
  nextSequence?: number;
};

export type TurnBrokerClaimResult =
  | {
      ok: true;
      disposition: "claim" | "replay";
      record: TurnBrokerRecord;
      target: TurnBrokerTarget;
    }
  | TurnBrokerClaimFailure;

export type TurnBrokerPreflightResult =
  | {
      ok: true;
      target: TurnBrokerTarget;
      sequence: number;
      requestId: string;
    }
  | TurnBrokerClaimFailure;

const failure = (
  status: TurnBrokerClaimFailure["status"],
  code: TurnBrokerClaimFailure["code"],
): TurnBrokerClaimFailure => ({ ok: false, status, code });

const sequenceFailure = (
  code: "replay" | "out_of_order",
  record: Pick<TurnBrokerRecord, "nextSequence">,
): TurnBrokerClaimFailure => ({ ...failure(409, code), nextSequence: record.nextSequence });

const boundedIdentityPart = (value: unknown, max = 512): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/u.test(value);

const validIdentity = (identity: TurnBrokerIdentity): boolean =>
  boundedIdentityPart(identity.sessionId) &&
  boundedIdentityPart(identity.ownerId) &&
  boundedIdentityPart(identity.ownerGeneration) &&
  boundedIdentityPart(identity.turnId) &&
  Number.isSafeInteger(identity.attemptGeneration) &&
  identity.attemptGeneration > 0;

const validRecord = (record: TurnBrokerRecord): boolean => {
  const bitmap = parseSeenBitmap(record.seenBitmap);
  if (bitmap === null) return false;
  const seenAhead = popcountBigInt(bitmap);
  const validLastClaim =
    record.requestCount === 0
      ? record.lastClaim === undefined
      : record.lastClaim !== undefined &&
        Number.isSafeInteger(record.lastClaim.sequence) &&
        record.lastClaim.sequence >= 1 &&
        record.lastClaim.sequence < record.nextSequence + TURN_BROKER_REPLAY_WINDOW &&
        UUID_PATTERN.test(record.lastClaim.requestId) &&
        record.lastClaim.method === "POST" &&
        boundedIdentityPart(record.lastClaim.targetPath, 2_048) &&
        /^[0-9a-f]{64}$/.test(record.lastClaim.bodySha256);
  return (
    validIdentity(record) &&
    record.version === TURN_BROKER_VERSION &&
    /^[0-9a-f]{64}$/.test(record.capabilityHash) &&
    Number.isSafeInteger(record.createdAt) &&
    record.createdAt >= 0 &&
    (record.renewedAt === undefined ||
      (Number.isSafeInteger(record.renewedAt) &&
        record.renewedAt >= record.createdAt)) &&
    Number.isSafeInteger(record.expiresAt) &&
    record.expiresAt > (record.renewedAt ?? record.createdAt) &&
    record.expiresAt - (record.renewedAt ?? record.createdAt) <=
      TURN_BROKER_MAX_TTL_MS &&
    Number.isSafeInteger(record.nextSequence) &&
    record.nextSequence > 0 &&
    Number.isSafeInteger(record.requestCount) &&
    record.requestCount >= 0 &&
    record.nextSequence - 1 + seenAhead === record.requestCount &&
    (record.windowRequestBase === undefined ||
      (Number.isSafeInteger(record.windowRequestBase) &&
        record.windowRequestBase >= 0 &&
        record.windowRequestBase <= record.requestCount)) &&
    ((record.state === "active" && record.revokedAt === undefined) ||
      (record.state === "revoked" &&
        Number.isSafeInteger(record.revokedAt) &&
        Number(record.revokedAt) >= record.createdAt)) &&
    validLastClaim
  );
};

const capabilityFromAuthorization = (headers: Headers): string | null => {
  const authorization = headers.get("authorization")?.trim() ?? "";
  const prefix = `${TURN_BROKER_AUTH_SCHEME} `;
  if (!authorization.startsWith(prefix)) return null;
  const capability = authorization.slice(prefix.length);
  return CAPABILITY_PATTERN.test(capability) ? capability : null;
};

const equalHash = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
};

const randomCapability = (
  randomBytes: (bytes: Uint8Array) => Uint8Array = (bytes) =>
    crypto.getRandomValues(bytes),
): string => {
  const bytes = randomBytes(new Uint8Array(32));
  if (bytes.byteLength !== 32) {
    throw new Error("Turn broker entropy source returned the wrong length.");
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
};

const normalizedBrokerEndpoint = (value: string): string => {
  const endpoint = new URL(value);
  const localHttp =
    endpoint.protocol === "http:" &&
    (endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost");
  if (
    (endpoint.protocol !== "https:" && !localHttp) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search
  ) {
    throw new Error(
      "Turn broker endpoint must be a credential-free HTTPS URL.",
    );
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/u, "");
  return endpoint.toString().replace(/\/$/u, "");
};

export const issueTurnBrokerCredential = async (args: {
  identity: TurnBrokerIdentity;
  endpoint: string;
  now: number;
  ttlMs: number;
  randomBytes?: (bytes: Uint8Array) => Uint8Array;
}): Promise<{ handoff: TurnBrokerHandoff; record: TurnBrokerRecord }> => {
  if (!validIdentity(args.identity)) {
    throw new Error("Turn broker requires an exact bounded turn identity.");
  }
  if (
    !Number.isSafeInteger(args.now) ||
    args.now < 0 ||
    !Number.isSafeInteger(args.ttlMs) ||
    args.ttlMs <= 0 ||
    args.ttlMs > TURN_BROKER_MAX_TTL_MS
  ) {
    throw new Error("Turn broker lifetime is outside the bounded window.");
  }
  const endpoint = normalizedBrokerEndpoint(args.endpoint);
  const capability = randomCapability(args.randomBytes);
  if (!CAPABILITY_PATTERN.test(capability)) {
    throw new Error("Turn broker generated an invalid capability.");
  }
  const capabilityHash = await sha256Hex(capability);
  const expiresAt = args.now + args.ttlMs;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new Error("Turn broker expiry is outside the safe integer range.");
  }
  return {
    handoff: {
      ...args.identity,
      version: TURN_BROKER_VERSION,
      endpoint,
      capability,
      expiresAt,
      initialSequence: 1,
    },
    record: {
      ...args.identity,
      version: TURN_BROKER_VERSION,
      capabilityHash,
      createdAt: args.now,
      expiresAt,
      nextSequence: 1,
      requestCount: 0,
      state: "active",
    },
  };
};

export const revokeTurnBrokerCredential = (
  record: TurnBrokerRecord,
  now: number,
): TurnBrokerRecord => {
  if (!validRecord(record) || !Number.isSafeInteger(now) || now < 0) {
    throw new Error("Turn broker record cannot be revoked safely.");
  }
  return {
    ...record,
    state: "revoked",
    revokedAt: Math.max(record.createdAt, now),
  };
};

export const renewTurnBrokerCredential = (
  record: TurnBrokerRecord,
  now: number,
  ttlMs: number,
): TurnBrokerRecord | null => {
  if (
    !validRecord(record) ||
    record.state !== "active" ||
    !Number.isSafeInteger(now) ||
    now < record.createdAt ||
    now >= record.expiresAt ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0 ||
    ttlMs > TURN_BROKER_MAX_TTL_MS
  ) {
    return null;
  }
  return {
    ...record,
    renewedAt: now,
    expiresAt: Math.max(record.expiresAt, now + ttlMs),
    windowRequestBase: record.requestCount,
  };
};

export const turnBrokerStorageKey = (
  identity: Pick<TurnBrokerIdentity, "turnId" | "attemptGeneration">,
): string =>
  `turn-broker:${encodeURIComponent(identity.turnId)}:${identity.attemptGeneration}`;

const exactPath = (targetPath: string): URL | null => {
  if (
    !targetPath.startsWith("/") ||
    targetPath.startsWith("//") ||
    targetPath.includes("\\") ||
    targetPath.includes("#") ||
    /[\u0000-\u001f\u007f]/u.test(targetPath)
  ) {
    return null;
  }
  try {
    const parsed = new URL(targetPath, "https://turn-broker.invalid");
    const rawPathname = targetPath.split("?", 1)[0]!;
    if (
      parsed.origin !== "https://turn-broker.invalid" ||
      parsed.pathname !== rawPathname ||
      /%(?:2e|2f|5c)/iu.test(rawPathname)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

export const validateTurnBrokerTarget = (
  methodValue: unknown,
  targetPath: unknown,
): TurnBrokerTarget | null => {
  if (typeof methodValue !== "string" || typeof targetPath !== "string") {
    return null;
  }
  if (methodValue !== "POST") return null;
  const parsed = exactPath(targetPath);
  if (!parsed || parsed.search) return null;

  if (parsed.pathname === TURN_BROKER_SEARCH_PATH) {
    return {
      kind: "search",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (DRIVE_PATHS.has(parsed.pathname)) {
    return {
      kind: "drive",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_EVENTS_PATH) {
    return {
      kind: "turn-event",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_STEPS_PATH) {
    return {
      kind: "thread-steps",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_MESSAGES_PATH) {
    return {
      kind: "thread-messages",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_MEMORY_PATH) {
    return {
      kind: "memory",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_HISTORY_PATH) {
    return {
      kind: "thread-history",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_USER_ASK_PATH) {
    return {
      kind: "user-ask",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_VIEW_PATH) {
    return {
      kind: "view",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_ACTIVITY_PATH) {
    return {
      kind: "activity",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_AGENT_MOVE_PATH) {
    return {
      kind: "agent-move",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_AGENT_MESSAGE_PATH) {
    return {
      kind: "agent-message",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_AGENT_HELPERS_PATH) {
    return {
      kind: "agent-helpers",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === PI_AGENT_TOOL_PATH) {
    return {
      kind: "agent-tool",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_CLOUD_BROWSER_PATH) {
    return {
      kind: "cloud-browser",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_CLAUDE_LOGIN_PATH) {
    return {
      kind: "claude-login",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_WORLD_CAPABILITY_PATH) {
    return {
      kind: "world-capability",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CONTROL_BODY_BYTES,
    };
  }
  if (parsed.pathname === NATIVE_API_PATH) {
    return {
      kind: "native-api",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_CODE_CONNECT_PATH) {
    return {
      kind: "code-connect",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_CALLBACK_BODY_BYTES,
    };
  }
  if (parsed.pathname === TURN_BROKER_TURN_STATE_CHECKPOINT_PATH) {
    return {
      kind: "builder-callback",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: MAX_TURN_STATE_CHECKPOINT_BODY_BYTES,
    };
  }
  if (parsed.pathname === CLOUD_ORCHESTRATOR_BROKER_PATHS.tool) {
    return {
      kind: "orchestrator-tool",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: CLOUD_ORCHESTRATOR_TOOL_REQUEST_MAX_BYTES,
    };
  }
  if (parsed.pathname === CLOUD_ORCHESTRATOR_BROKER_PATHS.events) {
    return {
      kind: "orchestrator-events",
      method: "POST",
      path: parsed.pathname,
      maxBodyBytes: CLOUD_ORCHESTRATOR_EVENTS_REQUEST_MAX_BYTES,
    };
  }
  return null;
};

export const turnBrokerTargetMatchesEngine = (
  target: TurnBrokerTarget,
  engine: TurnBrokerEngine,
): boolean => {
  if (
    target.kind === "orchestrator-tool" ||
    target.kind === "orchestrator-events" ||
    target.kind === "claude-login"
  ) {
    return engine === "anthropic";
  }
  if (target.kind === "agent-tool") return engine !== "anthropic";
  return true;
};

const integerHeader = (headers: Headers, name: string): number | null => {
  const raw = headers.get(name)?.trim() ?? "";
  if (!/^[1-9][0-9]{0,14}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
};

export const preflightTurnBrokerRequest = async (args: {
  record: TurnBrokerRecord;
  headers: Headers;
  now: number;
}): Promise<TurnBrokerPreflightResult> => {
  const { record, headers } = args;
  if (!validRecord(record) || !Number.isSafeInteger(args.now) || args.now < 0) {
    return failure(400, "malformed");
  }
  const capability = capabilityFromAuthorization(headers);
  if (!capability) return failure(401, "unauthorized");
  if (!equalHash(await sha256Hex(capability), record.capabilityHash)) {
    return failure(401, "unauthorized");
  }
  if (record.state !== "active") return failure(410, "inactive");
  if (args.now >= record.expiresAt) return failure(401, "expired");
  if (headers.get(TURN_BROKER_HEADERS.ownerId) !== record.ownerId) {
    return failure(403, "wrong_owner");
  }
  if (
    headers.get(TURN_BROKER_HEADERS.ownerGeneration) !== record.ownerGeneration
  ) {
    return failure(403, "wrong_generation");
  }
  if (headers.get(TURN_BROKER_HEADERS.turnId) !== record.turnId) {
    return failure(403, "wrong_turn");
  }
  if (
    integerHeader(headers, TURN_BROKER_HEADERS.attemptGeneration) !==
    record.attemptGeneration
  ) {
    return failure(403, "wrong_attempt");
  }
  const sequence = integerHeader(headers, TURN_BROKER_HEADERS.sequence);
  const requestId = headers.get(TURN_BROKER_HEADERS.requestId)?.trim() ?? "";
  if (sequence === null || !UUID_PATTERN.test(requestId)) {
    return failure(400, "malformed");
  }
  const target = validateTurnBrokerTarget(
    headers.get(TURN_BROKER_HEADERS.targetMethod),
    headers.get(TURN_BROKER_HEADERS.targetPath),
  );
  if (!target) return failure(403, "target_denied");
  const { nextSequence, bitmap } = replayWindowFor(record, sequence);
  if (sequence >= nextSequence + TURN_BROKER_REPLAY_WINDOW) {
    return sequenceFailure("out_of_order", record);
  }
  const alreadySeen =
    sequence < nextSequence ||
    ((bitmap >> BigInt(sequence - nextSequence)) & 1n) !== 0n;
  if (
    alreadySeen &&
    !(
      target.kind === "builder-callback" &&
      record.lastClaim?.sequence === sequence &&
      record.lastClaim.requestId === requestId &&
      record.lastClaim.method === target.method &&
      record.lastClaim.targetPath === target.path
    )
  ) {
    return sequenceFailure("replay", record);
  }
  return { ok: true, target, sequence, requestId };
};

export const claimTurnBrokerRequest = async (args: {
  record: TurnBrokerRecord;
  live: TurnBrokerLiveFence;
  headers: Headers;
  now: number;
  bodyBytes: number;
  bodySha256: string;
}): Promise<TurnBrokerClaimResult> => {
  const { record, live, headers } = args;
  if (
    !validIdentity(live) ||
    typeof live.active !== "boolean" ||
    typeof live.canceled !== "boolean" ||
    typeof live.terminal !== "boolean" ||
    !Number.isSafeInteger(args.bodyBytes) ||
    args.bodyBytes < 0 ||
    !/^[0-9a-f]{64}$/.test(args.bodySha256)
  ) {
    return failure(400, "malformed");
  }

  const preflight = await preflightTurnBrokerRequest({
    record,
    headers,
    now: args.now,
  });
  if (!preflight.ok) return preflight;

  const ownerId = headers.get(TURN_BROKER_HEADERS.ownerId);
  const ownerGeneration = headers.get(TURN_BROKER_HEADERS.ownerGeneration);
  const turnId = headers.get(TURN_BROKER_HEADERS.turnId);
  const attemptGeneration = integerHeader(
    headers,
    TURN_BROKER_HEADERS.attemptGeneration,
  );
  if (ownerId !== record.ownerId || ownerId !== live.ownerId) {
    return failure(403, "wrong_owner");
  }
  if (
    ownerGeneration !== record.ownerGeneration ||
    ownerGeneration !== live.ownerGeneration
  ) {
    return failure(403, "wrong_generation");
  }
  if (turnId !== record.turnId || turnId !== live.turnId) {
    return failure(403, "wrong_turn");
  }
  if (
    attemptGeneration !== record.attemptGeneration ||
    attemptGeneration !== live.attemptGeneration
  ) {
    return failure(403, "wrong_attempt");
  }
  if (record.sessionId !== live.sessionId) return failure(403, "wrong_turn");
  if (!live.active) return failure(410, "inactive");
  if (live.canceled) return failure(410, "canceled");
  if (live.terminal) return failure(410, "terminal");

  const { sequence, requestId, target } = preflight;
  if (args.bodyBytes > target.maxBodyBytes) {
    return failure(413, "body_too_large");
  }
  const window = replayWindowFor(record, sequence);
  if (sequence >= window.nextSequence + TURN_BROKER_REPLAY_WINDOW) {
    return sequenceFailure("out_of_order", record);
  }
  const bitmap = window.bitmap;
  const offset = sequence >= window.nextSequence ? BigInt(sequence - window.nextSequence) : -1n;
  const alreadySeen = offset < 0n || ((bitmap >> offset) & 1n) !== 0n;
  if (alreadySeen) {
    const exactReplay =
      target.kind === "builder-callback" &&
      record.lastClaim?.sequence === sequence &&
      record.lastClaim.requestId === requestId &&
      record.lastClaim.method === target.method &&
      record.lastClaim.targetPath === target.path &&
      record.lastClaim.bodySha256 === args.bodySha256;
    return exactReplay
      ? { ok: true, disposition: "replay", record, target }
      : sequenceFailure("replay", record);
  }
  if (
    window.requestCount - (record.windowRequestBase ?? 0) >=
    TURN_BROKER_MAX_REQUESTS
  ) {
    return failure(429, "limit_exceeded");
  }

  let nextBitmap = bitmap | (1n << offset);
  let nextSequence = window.nextSequence;
  while ((nextBitmap & 1n) === 1n) {
    nextBitmap >>= 1n;
    nextSequence += 1;
  }
  const { seenBitmap: _oldBitmap, ...baseRecord } = record;
  return {
    ok: true,
    disposition: "claim",
    target,
    record: {
      ...baseRecord,
      nextSequence,
      ...(nextBitmap !== 0n ? { seenBitmap: nextBitmap.toString(16) } : {}),
      requestCount: window.requestCount + 1,
      lastClaim: {
        sequence,
        requestId,
        method: target.method,
        targetPath: target.path,
        bodySha256: args.bodySha256,
      },
    },
  };
};

export class TurnBrokerBodyTooLargeError extends Error {
  constructor() {
    super("Turn broker request body exceeded its route limit.");
    this.name = "TurnBrokerBodyTooLargeError";
  }
}

export const readTurnBrokerRequestBody = async (
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("Turn broker body limit is invalid.");
  }
  const declared = request.headers.get("content-length");
  if (declared) {
    const parsed = Number(declared);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxBytes) {
      throw new TurnBrokerBodyTooLargeError();
    }
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new TurnBrokerBodyTooLargeError();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
};

export const turnBrokerDenialResponse = (
  denied: TurnBrokerClaimFailure,
): Response =>
  Response.json(
    { error: "Turn broker authority is unavailable." },
    {
      status: denied.status,
      headers: {
        "cache-control": "no-store",
        [TURN_BROKER_RESPONSE_HEADERS.denial]: "1",
        ...(denied.status === 409 && Number.isSafeInteger(denied.nextSequence)
          ? { [TURN_BROKER_RESPONSE_HEADERS.nextSequence]: String(denied.nextSequence) }
          : {}),
      },
    },
  );
