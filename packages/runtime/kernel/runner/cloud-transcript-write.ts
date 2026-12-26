import type {
  CloudJournalOutboxRecord,
  CloudTranscriptOutboxRecord,
  RuntimeStore,
} from "../storage/runtime-store.js";
import { forkDelayedCall, interruptibleCall } from "./cloud-effect-runtime.js";
import { createOutboxDrain } from "./cloud-outbox.js";
import { parseJournalCheckpoint, type JournalCheckpoint } from "@stella/contracts/journal-checkpoint";
import { noteServerDate, serverNow } from "@stella/contracts/server-clock";
import { ConversationGoneError, conversationGoneStatus } from "@stella/contracts/conversation-gone";
import { backoff } from "@stella/contracts/backoff";
import { deliveryVerdict, notFoundIsFinal, otherAccountsRow as heldForAccount } from "@stella/contracts/delivery-verdict";
import type { SafeguardBlockInfo } from "@stella/contracts/safeguard-block";
import {
  parsePiBrainRecord,
  PI_BRAIN_ELSEWHERE_CODE,
  type PiBrainClaim,
  type PiBrainRecord,
} from "@stella/contracts/turn-plane/pi-brain";
import type { BrainLeaseView } from "./brain-lease.js";
import { accountOfToken } from "../shared/work-accounts.js";

export type CloudTranscriptBeginRequest = {
  conversationId: string;
  ownerGeneration: string;
  localTurnId: string;
  clientMsgId: string;
  userMessageJson: string;
  hidden?: boolean;
  recovery?: {
    kind: "precomputed-finish";
    records: CloudTranscriptFinishRecord[];
    phase: CloudTranscriptFinishRequest["phase"];
    notice?: string;
  };
  onLeaseLost?: (reason: string) => void;
  signal?: AbortSignal;
  adoptExisting?: boolean;
  claimBrain?: boolean;
};

export type CloudTranscriptBeginAck = {
  turnId: string;
  leaseToken: string;
  expiresAt: number;
  history: string[];
  contextStartSeq: number;
  contextEndSeq: number;
  promptSeq?: number;
  renewed?: true;
  brain?: { record: PiBrainRecord | null; takenOver?: true };
};

export type CloudTranscriptHistory = {
  history: string[];
  contextStartSeq: number;
  contextEndSeq: number;
  checkpoint?: JournalCheckpoint;
};

export class CloudTranscriptTurnRefusedError extends Error {
  readonly refused = true;
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = "CloudTranscriptTurnRefusedError";
  }
}

export class CloudTranscriptAlreadyAdmittedError extends CloudTranscriptTurnRefusedError {
  constructor() {
    super("The cloud conversation already admitted this message.", "turn_finished");
    this.name = "CloudTranscriptAlreadyAdmittedError";
  }
}

export class CloudTranscriptBrainElsewhereError extends CloudTranscriptTurnRefusedError {
  readonly code = PI_BRAIN_ELSEWHERE_CODE;
  constructor(
    message: string,
    readonly record: PiBrainRecord | null,
  ) {
    super(message, PI_BRAIN_ELSEWHERE_CODE);
    this.name = "CloudTranscriptBrainElsewhereError";
  }
}

export type CloudTranscriptFinishOutcome =
  | { s: "pending" }
  | { s: "delivered" }
  | { s: "dead"; reason: string };

export type CloudTranscriptFinishRecord = {
  ordinal: number;
  role: "assistant" | "toolResult";
  payloadJson: string;
};

export type CloudTranscriptFinishRequest = {
  conversationId: string;
  ownerGeneration: string;
  localTurnId: string;
  leaseToken: string;
  records: CloudTranscriptFinishRecord[];
  phase: "completed" | "failed" | "canceled" | "timeout";
  notice?: string;
  safeguard?: SafeguardBlockInfo;
  failureNotificationUserMessageId?: string;
  onDeliveryFailure?: (message: string) => void;
};

export type CloudTranscriptFinishStatus =
  | { queued: true }
  | {
      queued: false;
      reason: "finish_record_limit_exceeded" | "finish_byte_limit_exceeded";
    };

export type CloudJournalAppendRecord = {
  kind: "message";
  role: "user" | "assistant" | "toolResult";
  payloadJson: string;
  hidden?: boolean;
};

export type CloudJournalAppendRequest = {
  conversationId: string;
  ownerGeneration?: string;
  appendId: string;
  records: CloudJournalAppendRecord[];
  source?: "voice" | "import" | "note";
};

export type CloudTranscriptWriterOptions = {
  deviceId: string;
  store: RuntimeStore;
  brainLeases?: BrainLeaseView;
  /** For a chat: null as well while its work belongs to another account than the one signed in. */
  getAuthToken: (conversationId?: string) => string | null;
  getBaseUrl: () => Promise<string | null>;
  /** For a chat: that of the account its work belongs to. */
  getOwnerGeneration?: (conversationId?: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  heartbeatIntervalMs?: number;
  onDurableDeliveryFailure?: (failure: {
    conversationId: string;
    localTurnId: string;
    userMessageId: string;
    message: string;
  }) => void;
  onLog?: (
    level: "info" | "error",
    event: string,
    fields: Record<string, unknown>,
  ) => void;
  isResumableTurn?: (localTurnId: string) => boolean;
  onAssistantRecords?: (payloadJsons: string[], conversationId: string) => void;
};

export type CloudTranscriptWriter = {
  history: (conversationId: string) => Promise<CloudTranscriptHistory>;
  peekHistory: (conversationId: string) => CloudTranscriptHistory | null;
  refreshHistory: (conversationId: string) => Promise<void>;
  begin: (
    request: CloudTranscriptBeginRequest,
  ) => Promise<CloudTranscriptBeginAck>;
  promptSeq: (
    conversationId: string,
    ack: CloudTranscriptBeginAck,
  ) => Promise<number | undefined>;
  priorTurnPromptSeq: (
    conversationId: string,
    throughSeq: number,
  ) => Promise<number | undefined>;
  finish: (
    request: CloudTranscriptFinishRequest,
  ) => Promise<CloudTranscriptFinishStatus>;
  finishOutcome: (
    conversationId: string,
    localTurnId: string,
  ) => CloudTranscriptFinishOutcome;
  append: (
    request: CloudJournalAppendRequest,
  ) => Promise<{ queued: true; replayed: boolean }>;
  pending: () => number;
  resume: () => void;
  networkChanged: () => void;
  stop: () => void;
};

const FINISH_LOST_REASONS = new Set([
  "conversation_not_found",
  "turn_expired",
  "lease_mismatch",
  "idempotency_conflict",
]);
const FINISH_MAX_ROWS = 1024;
const FINISH_MAX_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 60_000;
const TURN_BUSY_RETRY_MS = 3_000;
const NO_AUTH_RETRY_MS = 4_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const RENEWAL_TIMEOUT_MS = 5_000;
const RENEWAL_RETRY_MS = [500, 1_000, 2_000, 4_000] as const;

type BeginPayload = {
  deviceId: string;
  expectedOwnerGeneration: string;
  localTurnId: string;
  clientMsgId: string;
  userMessageJson: string;
  hidden?: boolean;
  brain?: PiBrainClaim;
};

type RenewPayload = {
  deviceId: string;
  expectedOwnerGeneration: string;
  localTurnId: string;
  leaseToken: string;
  renewOnly: true;
};

type FinishPayload = {
  deviceId: string;
  expectedOwnerGeneration: string;
  localTurnId: string;
  leaseToken: string;
  records: CloudTranscriptFinishRecord[];
  phase: CloudTranscriptFinishRequest["phase"];
  notice?: string;
  safeguard?: SafeguardBlockInfo;
};

type JournalAppendPayload = {
  deviceId: string;
  expectedOwnerGeneration: string;
  localTurnId: string;
  source: "voice" | "import" | "note";
  records: CloudJournalAppendRecord[];
};

type AttemptResult =
  | {
      kind: "ack";
      begin?: CloudTranscriptBeginAck;
    }
  | { kind: "dead_letter"; reason: string; userMessage?: string }
  | {
      kind: "terminal";
      reason:
        | "conversation_deleted"
        | "conversation_not_found"
        | "lease_mismatch"
        | "turn_expired"
        | "turn_finished"
        | "turn_canceled"
        | "owner_generation_stale"
        | "idempotency_conflict"
        | typeof PI_BRAIN_ELSEWHERE_CODE;
      message?: string;
      record?: PiBrainRecord | null;
    }
  | { kind: "retry"; delayMs: number; reason: string };

type JournalAttemptResult =
  | { kind: "ack" }
  | { kind: "dead_letter"; reason: string }
  | { kind: "retry"; delayMs: number; reason: string };

type BeginWaiter = {
  resolve: (ack: CloudTranscriptBeginAck) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  onLeaseLost?: (reason: string) => void;
};

const jsonBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

const normalizeOwnerGeneration = (value: string): string => {
  const generation = value.trim();
  if (!generation || generation.length > 512 || /\s/.test(generation)) {
    throw new Error("Cloud transcript owner generation is invalid.");
  }
  return generation;
};

const outboxId = (
  kind: "begin" | "finish",
  deviceId: string,
  conversationId: string,
  localTurnId: string,
): string =>
  `cloud-transcript:${JSON.stringify([
    kind,
    deviceId,
    conversationId,
    localTurnId,
  ])}`;

const journalOutboxId = (
  deviceId: string,
  conversationId: string,
  appendId: string,
): string =>
  `cloud-journal:${JSON.stringify([deviceId, conversationId, appendId])}`;

const isJournalNote = (payloadJson: string): boolean => {
  try {
    return (JSON.parse(payloadJson) as { source?: unknown }).source === "note";
  } catch {
    return false;
  }
};

const parseBeginAck = (value: unknown): CloudTranscriptBeginAck | null => {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.renewed === true &&
    typeof candidate.turnId === "string" &&
    candidate.turnId &&
    typeof candidate.leaseToken === "string" &&
    candidate.leaseToken &&
    typeof candidate.expiresAt === "number" &&
    Number.isFinite(candidate.expiresAt)
  ) {
    return {
      turnId: candidate.turnId,
      leaseToken: candidate.leaseToken,
      expiresAt: candidate.expiresAt,
      history: [],
      contextStartSeq: -1,
      contextEndSeq: -1,
      renewed: true,
    };
  }
  if (
    typeof candidate.turnId !== "string" ||
    !candidate.turnId ||
    typeof candidate.leaseToken !== "string" ||
    !candidate.leaseToken ||
    typeof candidate.expiresAt !== "number" ||
    !Number.isFinite(candidate.expiresAt) ||
    !Array.isArray(candidate.history) ||
    !candidate.history.every((entry) => typeof entry === "string") ||
    typeof candidate.contextStartSeq !== "number" ||
    !Number.isInteger(candidate.contextStartSeq) ||
    typeof candidate.contextEndSeq !== "number" ||
    !Number.isInteger(candidate.contextEndSeq)
  ) {
    return null;
  }
  return {
    turnId: candidate.turnId,
    leaseToken: candidate.leaseToken,
    expiresAt: candidate.expiresAt,
    history: candidate.history,
    contextStartSeq: candidate.contextStartSeq,
    contextEndSeq: candidate.contextEndSeq,
    ...(typeof candidate.promptSeq === "number" &&
    Number.isInteger(candidate.promptSeq) &&
    candidate.promptSeq >= 0
      ? { promptSeq: candidate.promptSeq }
      : {}),
    ...parseBrainAck(candidate.brain),
  };
};

const parseBrainAck = (
  value: unknown,
): Pick<CloudTranscriptBeginAck, "brain"> => {
  if (!value || typeof value !== "object") return {};
  const brain = value as { record?: unknown; takenOver?: unknown };
  if (brain.record !== null && (!brain.record || typeof brain.record !== "object")) return {};
  const record = brain.record === null ? null : parsePiBrainRecord(brain.record);
  if (brain.record !== null && !record) return {};
  return {
    brain: { record, ...(brain.takenOver === true ? { takenOver: true as const } : {}) },
  };
};

const failureNotificationUserMessageId = (
  entry: CloudTranscriptOutboxRecord,
): string | null => {
  if (!entry.recoveryJson) return null;
  try {
    const parsed = JSON.parse(entry.recoveryJson) as {
      failureNotificationUserMessageId?: unknown;
    };
    return typeof parsed.failureNotificationUserMessageId === "string" &&
      parsed.failureNotificationUserMessageId.trim()
      ? parsed.failureNotificationUserMessageId.trim()
      : null;
  } catch {
    return null;
  }
};

const parseDeadLetterResponse = async (
  response: Response,
): Promise<{ reason: string; userMessage?: string }> => {
  const body = (await response.json().catch(() => null)) as {
    code?: unknown;
    message?: unknown;
  } | null;
  const code =
    typeof body?.code === "string" && /^[a-z0-9_]{1,64}$/.test(body.code)
      ? body.code
      : `http_${response.status}`;
  const message =
    typeof body?.message === "string" && body.message.trim()
      ? body.message.trim().slice(0, 500)
      : undefined;
  return {
    reason: code,
    ...(message ? { userMessage: message } : {}),
  };
};

export const createCloudTranscriptWriter = (
  options: CloudTranscriptWriterOptions,
): CloudTranscriptWriter => {
  const doFetch = options.fetchImpl ?? fetch;
  const log = options.onLog ?? (() => {});
  const beginWaiters = new Map<string, BeginWaiter[]>();
  const finishFailureCallbacks = new Map<string, (message: string) => void>();
  const historyWindows = new Map<string, CloudTranscriptHistory>();
  const historyRefreshes = new Map<string, Promise<void>>();
  const historyCacheVersions = new Map<string, number>();
  type ActiveBegin = {
    ack: CloudTranscriptBeginAck;
    entry: CloudTranscriptOutboxRecord;
    onLeaseLost?: (reason: string) => void;
    failures: { count: number; since: number; reason: string } | null;
    interruptRenewal: (() => void) | null;
    cancelRenewal: (() => void) | null;
  };
  const activeBegins = new Map<string, ActiveBegin>();
  const heartbeatIntervalMs = Math.max(
    10,
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
  );
  let connectionsSuspectSince: number | null = null;
  let stopped = false;

  const loadHistory = async (
    conversationId: string,
  ): Promise<CloudTranscriptHistory> => {
    if (stopped) {
      throw new Error("Cloud transcript writer is stopped.");
    }
    const token = options.getAuthToken(conversationId);
    if (!token) throw new Error("Sign in to load cloud conversation history.");
    const baseUrl = await options.getBaseUrl();
    if (!baseUrl) {
      throw new Error("Cloud conversation history is unavailable.");
    }
    const response = await doFetch(
      `${baseUrl.replace(
        /\/+$/,
        "",
      )}/conversations/${encodeURIComponent(conversationId)}/history`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      const gone = conversationGoneStatus(response.status);
      if (gone) {
        throw new ConversationGoneError(
          gone === 404 ? "Cloud conversation was not found." : "Cloud conversation was deleted.",
          gone,
        );
      }
      throw new Error("Cloud conversation history could not be loaded.");
    }
    const body = (await response.json()) as Partial<CloudTranscriptHistory>;
    if (
      !Array.isArray(body.history) ||
      !body.history.every((entry) => typeof entry === "string") ||
      typeof body.contextStartSeq !== "number" ||
      !Number.isInteger(body.contextStartSeq) ||
      typeof body.contextEndSeq !== "number" ||
      !Number.isInteger(body.contextEndSeq)
    ) {
      throw new Error("Cloud conversation history response is malformed.");
    }
    const checkpoint = parseJournalCheckpoint(body.checkpoint);
    return {
      history: body.history,
      contextStartSeq: body.contextStartSeq,
      contextEndSeq: body.contextEndSeq,
      ...(checkpoint ? { checkpoint } : {}),
    };
  };

  const readPriorTurnPromptSeq = async (
    conversationId: string,
    throughSeq: number,
  ): Promise<number | undefined> => {
    const token = options.getAuthToken(conversationId);
    const baseUrl = token ? await options.getBaseUrl() : null;
    if (!token || !baseUrl || stopped) return undefined;
    const response = await doFetch(
      `${baseUrl.replace(
        /\/+$/,
        "",
      )}/conversations/${encodeURIComponent(conversationId)}/history/query`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          op: "sql",
          query:
            "SELECT MIN(seq) AS seq FROM journal WHERE +kind = 'message' AND role = 'user' AND turn_id = (SELECT turn_id FROM journal WHERE +kind = 'message' AND role = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1)",
          params: [throughSeq],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) return undefined;
    const rows = (await response.json().catch(() => null)) as unknown;
    const seq = Array.isArray(rows)
      ? (rows[0] as { seq?: unknown } | undefined)?.seq
      : undefined;
    return typeof seq === "number" && Number.isInteger(seq) ? seq : undefined;
  };

  const readPromptSeq = async (
    conversationId: string,
    ack: CloudTranscriptBeginAck,
  ): Promise<number | undefined> => {
    if (ack.promptSeq !== undefined) return ack.promptSeq;
    const token = options.getAuthToken(conversationId);
    const baseUrl = token ? await options.getBaseUrl() : null;
    if (!token || !baseUrl || stopped) return undefined;
    const response = await doFetch(
      `${baseUrl.replace(
        /\/+$/,
        "",
      )}/conversations/${encodeURIComponent(conversationId)}/history/query`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          op: "sql",
          query:
            "SELECT seq FROM journal WHERE turn_id = ? AND kind = 'message' AND role = 'user' ORDER BY seq LIMIT 1",
          params: [ack.turnId],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) return undefined;
    const rows = (await response.json().catch(() => null)) as unknown;
    const seq = Array.isArray(rows)
      ? (rows[0] as { seq?: unknown } | undefined)?.seq
      : undefined;
    return typeof seq === "number" && Number.isInteger(seq) ? seq : undefined;
  };

  const clearHistory = (conversationId: string): void => {
    historyWindows.delete(conversationId);
    historyCacheVersions.set(
      conversationId,
      (historyCacheVersions.get(conversationId) ?? 0) + 1,
    );
  };

  const refreshHistory = (conversationId: string): Promise<void> => {
    if (stopped) return Promise.resolve();
    const existing = historyRefreshes.get(conversationId);
    if (existing) return existing;
    const cacheVersion = historyCacheVersions.get(conversationId) ?? 0;
    const refresh = loadHistory(conversationId)
      .then((window) => {
        if (
          !stopped &&
          (historyCacheVersions.get(conversationId) ?? 0) === cacheVersion
        ) {
          historyWindows.set(conversationId, window);
        }
      })
      .catch((error: unknown) => {
        log("error", "cloud_transcript_history_refresh_failed", {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (historyRefreshes.get(conversationId) === refresh) {
          historyRefreshes.delete(conversationId);
        }
      });
    historyRefreshes.set(conversationId, refresh);
    return refresh;
  };

  const refreshHistoryAfterFinishAck = (conversationId: string): void => {
    const existing = historyRefreshes.get(conversationId);
    if (existing) {
      void existing.then(() => refreshHistory(conversationId));
      return;
    }
    void refreshHistory(conversationId);
  };

  const httpRetry = (entry: { attempts: number }, status: number): Extract<AttemptResult, { kind: "retry" }> => ({
    kind: "retry",
    delayMs: status === 429 || status >= 500 ? backoff(entry.attempts + 1, BASE_RETRY_MS, MAX_RETRY_MS) : MAX_RETRY_MS,
    reason: `http_${status}`,
  });

  /** The account a pass sends for, null for a guest. */
  type ForAccount = { account?: string | null };
  /**
   * One request, sent with one sign-in. An answer other than "taken" counts only while that account is still signed in
   * afterwards: "not found" for another one says nothing about this row.
   */
  const post = async (
    entry: { conversationId: string; attempts: number } & ForAccount,
    route: string,
    body: string,
    renewal?: { freshConnection: boolean; signal: AbortSignal },
  ): Promise<Response | Extract<AttemptResult, { kind: "retry" }>> => {
    const token = options.getAuthToken(entry.conversationId);
    if (!token) return { kind: "retry", delayMs: NO_AUTH_RETRY_MS, reason: "signed_out" };
    const account = accountOfToken(token);
    const changed = { kind: "retry", delayMs: NO_AUTH_RETRY_MS, reason: "account_changed" } as const;
    if (entry.account !== undefined && entry.account !== account) return changed;
    const baseUrl = await options.getBaseUrl();
    if (!baseUrl) return { kind: "retry", delayMs: NO_AUTH_RETRY_MS, reason: "realtime_unconfigured" };
    try {
      const response = await doFetch(
        `${baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(entry.conversationId)}/${route}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body,
          signal: renewal
            ? AbortSignal.any([renewal.signal, AbortSignal.timeout(RENEWAL_TIMEOUT_MS)])
            : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ...(renewal?.freshConnection ? { keepalive: false } : {}),
        },
      );
      if (response.ok) return response;
      const after = options.getAuthToken(entry.conversationId);
      return after !== null && accountOfToken(after) === account ? response : changed;
    } catch {
      return { kind: "retry", delayMs: backoff(entry.attempts + 1, BASE_RETRY_MS, MAX_RETRY_MS), reason: "network" };
    }
  };

  const attempt = async (
    entry: CloudTranscriptOutboxRecord & ForAccount,
    renewal?: {
      leaseToken: string;
      freshConnection: boolean;
      signal: AbortSignal;
    },
  ): Promise<AttemptResult> => {
    if (!entry.ownerGeneration) {
      return {
        kind: "dead_letter",
        reason: "owner_generation_missing",
      };
    }
    const response = await post(
      entry,
      `local-turns/${entry.kind === "begin" ? "begin" : "finish"}`,
      renewal
        ? JSON.stringify({
            deviceId: entry.deviceId,
            expectedOwnerGeneration: entry.ownerGeneration,
            localTurnId: entry.localTurnId,
            leaseToken: renewal.leaseToken,
            renewOnly: true,
          } satisfies RenewPayload)
        : entry.payloadJson,
      renewal,
    );
    if (!(response instanceof Response)) return response;

    noteServerDate(response);
    if (response.ok) {
      if (entry.kind === "finish") return { kind: "ack" };
      const ack = parseBeginAck(await response.json().catch(() => null));
      if (ack?.brain) {
        options.brainLeases?.note(entry.conversationId, ack.brain.record);
      }
      if (ack) {
        return {
          kind: "ack",
          begin: ack,
        };
      }
      return {
        kind: "retry",
        delayMs: backoff(entry.attempts + 1, BASE_RETRY_MS, MAX_RETRY_MS),
        reason: "invalid_begin_ack",
      };
    }
    if (response.status === 409) {
      const body = (await response.json().catch(() => null)) as {
        code?: unknown;
        message?: unknown;
        record?: unknown;
      } | null;
      if (body?.code === PI_BRAIN_ELSEWHERE_CODE) {
        const record = parsePiBrainRecord(body.record);
        if (record) options.brainLeases?.note(entry.conversationId, record);
        return {
          kind: "terminal",
          reason: PI_BRAIN_ELSEWHERE_CODE,
          ...(typeof body.message === "string" && body.message.trim()
            ? { message: body.message.trim().slice(0, 500) }
            : {}),
          record,
        };
      }
      if (
        body?.code === "lease_mismatch" ||
        body?.code === "turn_expired" ||
        body?.code === "turn_finished" ||
        body?.code === "turn_canceled" ||
        body?.code === "idempotency_conflict"
      ) {
        return { kind: "terminal", reason: body.code };
      }
      if (deliveryVerdict(body) === "stale") {
        return { kind: "terminal", reason: "owner_generation_stale" };
      }
      return {
        kind: "retry",
        delayMs: TURN_BUSY_RETRY_MS,
        reason: "turn_busy",
      };
    }
    if (deliveryVerdict({ status: response.status }) === "gone") {
      return { kind: "terminal", reason: response.status === 410 ? "conversation_deleted" : "conversation_not_found" };
    }
    if (response.status === 413 || (entry.kind === "begin" && response.status === 400)) {
      return {
        kind: "dead_letter",
        ...(await parseDeadLetterResponse(response)),
      };
    }
    return httpRetry(entry, response.status);
  };

  const attemptJournal = async (
    entry: CloudJournalOutboxRecord & ForAccount,
  ): Promise<JournalAttemptResult> => {
    if (!entry.ownerGeneration) {
      return { kind: "dead_letter", reason: "owner_generation_missing" };
    }
    const response = await post(entry, "journal", entry.payloadJson);
    if (!(response instanceof Response)) return response;
    if (response.ok) return { kind: "ack" };
    if (response.status === 409) {
      const body = (await response.json().catch(() => null)) as {
        code?: unknown;
      } | null;
      if (body?.code === "idempotency_conflict") {
        return { kind: "dead_letter", reason: "idempotency_conflict" };
      }
      if (deliveryVerdict(body) === "stale") {
        return { kind: "dead_letter", reason: "owner_generation_stale" };
      }
      return {
        kind: "retry",
        delayMs: TURN_BUSY_RETRY_MS,
        reason:
          typeof body?.code === "string" ? body.code : "conversation_busy",
      };
    }
    if (response.status === 400 || response.status === 413) {
      const parsed = await parseDeadLetterResponse(response);
      return { kind: "dead_letter", reason: parsed.reason };
    }
    if (deliveryVerdict({ status: response.status }) === "gone") {
      return { kind: "dead_letter", reason: response.status === 410 ? "conversation_deleted" : "conversation_not_found" };
    }
    return httpRetry(entry, response.status);
  };

  const reconstructInterruptedFinish = (
    entry: CloudTranscriptOutboxRecord,
  ): Pick<FinishPayload, "records" | "phase" | "notice"> => {
    const canceled = {
      records: [] as CloudTranscriptFinishRecord[],
      phase: "canceled" as const,
      notice: "The local turn was interrupted before it could finish.",
    };
    if (!entry.recoveryJson) return canceled;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.recoveryJson);
    } catch {
      parsed = null;
    }
    const precomputed = parsed as {
      kind?: unknown;
      records?: unknown;
      phase?: unknown;
      notice?: unknown;
    } | null;
    if (precomputed?.kind === "precomputed-finish") {
      const records = Array.isArray(precomputed.records)
        ? (precomputed.records as CloudTranscriptFinishRecord[])
        : [];
      const phase =
        precomputed.phase === "completed" ||
        precomputed.phase === "failed" ||
        precomputed.phase === "canceled" ||
        precomputed.phase === "timeout"
          ? precomputed.phase
          : null;
      const structurallyValid =
        phase !== null &&
        records.length <= FINISH_MAX_ROWS &&
        records.every(
          (record, ordinal) =>
            record?.ordinal === ordinal &&
            (record.role === "assistant" || record.role === "toolResult") &&
            typeof record.payloadJson === "string",
        );
      if (
        structurallyValid &&
        jsonBytes({
          deviceId: entry.deviceId,
          expectedOwnerGeneration: entry.ownerGeneration,
          localTurnId: entry.localTurnId,
          leaseToken: "",
          records,
          phase,
          ...(typeof precomputed.notice === "string" &&
          precomputed.notice.trim()
            ? { notice: precomputed.notice.trim() }
            : {}),
        }) <= FINISH_MAX_BYTES
      ) {
        return {
          records,
          phase,
          ...(typeof precomputed.notice === "string" &&
          precomputed.notice.trim()
            ? { notice: precomputed.notice.trim() }
            : {}),
        };
      }
      log("error", "cloud_transcript_precomputed_recovery_invalid", {
        conversationId: entry.conversationId,
        localTurnId: entry.localTurnId,
      });
      return canceled;
    }
    log("error", "cloud_transcript_recovery_metadata_invalid", {
      conversationId: entry.conversationId,
      localTurnId: entry.localTurnId,
    });
    return canceled;
  };

  const persistInterruptedRecovery = (
    entry: CloudTranscriptOutboxRecord,
    ack: CloudTranscriptBeginAck,
  ): void => {
    const ownerGeneration = entry.ownerGeneration;
    if (!ownerGeneration) {
      throw new Error(
        "Cloud transcript recovery is missing its owner generation.",
      );
    }
    const recovered = reconstructInterruptedFinish(entry);
    const payload: FinishPayload = {
      deviceId: entry.deviceId,
      expectedOwnerGeneration: ownerGeneration,
      localTurnId: entry.localTurnId,
      leaseToken: ack.leaseToken,
      ...recovered,
    };
    options.store.replaceCloudTranscriptOutbox(entry.id, {
      id: outboxId(
        "finish",
        entry.deviceId,
        entry.conversationId,
        entry.localTurnId,
      ),
      kind: "finish",
      conversationId: entry.conversationId,
      deviceId: entry.deviceId,
      ownerGeneration,
      localTurnId: entry.localTurnId,
      payloadJson: JSON.stringify(payload),
      recoveryJson: null,
    });
    log("info", "cloud_transcript_begin_recovered", {
      conversationId: entry.conversationId,
      localTurnId: entry.localTurnId,
    });
  };

  const renewalRetryDelay = (failures: number): number =>
    RENEWAL_RETRY_MS[Math.min(failures, RENEWAL_RETRY_MS.length) - 1] ??
    heartbeatIntervalMs;

  const noteRenewalFailure = (
    active: ActiveBegin,
    result: Extract<AttemptResult, { kind: "retry" }>,
  ): number => {
    const prior = active.failures;
    const failures = {
      count: (prior?.count ?? 0) + 1,
      since: prior?.since ?? Date.now(),
      reason: result.reason,
    };
    active.failures = failures;
    if (prior?.reason !== result.reason) {
      log("error", "cloud_transcript_renewal_failing", {
        conversationId: active.entry.conversationId,
        localTurnId: active.entry.localTurnId,
        reason: result.reason,
        failures: failures.count,
        leaseExpiresInMs: active.ack.expiresAt - serverNow(),
      });
    }
    return Math.min(heartbeatIntervalMs, renewalRetryDelay(failures.count));
  };

  const noteRenewed = (active: ActiveBegin): void => {
    const { failures } = active;
    active.failures = null;
    if (!failures) return;
    log("info", "cloud_transcript_renewal_recovered", {
      conversationId: active.entry.conversationId,
      localTurnId: active.entry.localTurnId,
      reason: failures.reason,
      failures: failures.count,
      outageMs: Date.now() - failures.since,
    });
  };

  const endActive = (
    id: string,
    active: ActiveBegin,
    result: Extract<AttemptResult, { kind: "dead_letter" | "terminal" }>,
  ): void => {
    dropActive(id);
    try {
      active.onLeaseLost?.(result.reason);
    } catch {
      log("error", "cloud_transcript_lease_lost_callback_failed", {
        conversationId: active.entry.conversationId,
        localTurnId: active.entry.localTurnId,
        reason: result.reason,
      });
    }
    clearHistory(active.entry.conversationId);
    if (result.kind === "dead_letter") {
      options.store.deadLetterCloudTranscriptOutbox(id, result.reason);
    } else {
      options.store.deleteCloudTranscriptOutbox(id);
    }
    log("error", "cloud_transcript_heartbeat_terminal", {
      conversationId: active.entry.conversationId,
      localTurnId: active.entry.localTurnId,
      reason: result.reason,
    });
  };

  const scheduleRenewal = (
    id: string,
    active: ActiveBegin,
    delayMs: number,
  ): void => {
    active.cancelRenewal?.();
    active.cancelRenewal = null;
    if (stopped || active.interruptRenewal || activeBegins.get(id) !== active) {
      return;
    }
    active.cancelRenewal = forkDelayedCall(Math.max(10, delayMs), () => {
      active.cancelRenewal = null;
      void renew(id, active);
    });
  };

  const renew = async (id: string, active: ActiveBegin): Promise<void> => {
    if (stopped || active.interruptRenewal || activeBegins.get(id) !== active) {
      return;
    }
    const suspectedAt = connectionsSuspectSince;
    const call = interruptibleCall<AttemptResult>(
      (signal) =>
        attempt(active.entry, {
          leaseToken: active.ack.leaseToken,
          freshConnection: suspectedAt !== null || active.failures !== null,
          signal,
        }),
      { kind: "retry", delayMs: 0, reason: "network_changed" },
    );
    active.interruptRenewal = call.interrupt;
    let nextMs = heartbeatIntervalMs;
    try {
      const result = await call.result.catch(
        (error: unknown): AttemptResult => ({
          kind: "retry",
          delayMs: heartbeatIntervalMs,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      if (stopped || activeBegins.get(id) !== active) return;
      if (result.kind === "retry") {
        nextMs = noteRenewalFailure(active, result);
        return;
      }
      if (result.kind !== "ack") {
        if (
          result.reason === "conversation_not_found" &&
          !notFoundIsFinal({ row: active.entry.ownerGeneration, current: await currentOwnerGeneration() })
        ) {
          nextMs = noteRenewalFailure(active, { kind: "retry", delayMs: heartbeatIntervalMs, reason: result.reason });
          return;
        }
        endActive(id, active, result);
        return;
      }
      if (connectionsSuspectSince === suspectedAt) connectionsSuspectSince = null;
      if (result.begin) {
        active.ack = result.begin.renewed
          ? {
              ...active.ack,
              leaseToken: result.begin.leaseToken,
              expiresAt: result.begin.expiresAt,
            }
          : result.begin;
      }
      noteRenewed(active);
    } finally {
      active.interruptRenewal = null;
      scheduleRenewal(id, active, nextMs);
    }
  };

  const dropActive = (id: string): void => {
    const active = activeBegins.get(id);
    if (!active) return;
    activeBegins.delete(id);
    active.cancelRenewal?.();
    active.cancelRenewal = null;
    active.interruptRenewal?.();
  };

  const renewActiveNow = (): void => {
    for (const [id, active] of activeBegins) scheduleRenewal(id, active, 0);
  };

  const isParkedForResume = (entry: CloudTranscriptOutboxRecord): boolean => {
    if (entry.kind !== "begin" || beginWaiters.has(entry.id)) return false;
    try {
      return options.isResumableTurn?.(entry.localTurnId) === true;
    } catch {
      return false;
    }
  };

  const currentOwnerGeneration = async (): Promise<string | null> =>
    (await options.getOwnerGeneration?.().catch(() => null)) ?? null;
  /** It stays on this computer until its account is signed in again. */
  const otherAccountsRow = (row: { conversationId: string; ownerGeneration: string | null }, current: string | null): boolean =>
    heldForAccount({ row: row.ownerGeneration, current }) ||
    (options.getAuthToken() !== null && options.getAuthToken(row.conversationId) === null);

  type SendingAccount = { generation: string | null; account: string | null };
  /** Null as well when the account changed while its generation was read: they are only used together. */
  const sendingAccount = async (): Promise<SendingAccount | null> => {
    const before = options.getAuthToken();
    if (!before) return null;
    const account = accountOfToken(before);
    const generation = await currentOwnerGeneration();
    const after = options.getAuthToken();
    return after && accountOfToken(after) === account ? { generation, account } : null;
  };

  const sendableTurnRows = (generation: string | null): CloudTranscriptOutboxRecord[] =>
    options.store
      .listCloudTranscriptOutbox()
      .filter(
        (entry) => !activeBegins.has(entry.id) && !isParkedForResume(entry) && !otherAccountsRow(entry, generation),
      );

  const turnPass = async ({ generation, account }: SendingAccount): Promise<number | null> => {
    let nextRetryMs: number | null = null;
    const entries = sendableTurnRows(generation)
      .sort(
        (left, right) =>
          Number(beginWaiters.has(right.id)) -
          Number(beginWaiters.has(left.id)),
      );
    for (const entry of entries) {
      if (stopped) break;
      options.store.markCloudTranscriptOutboxAttempt(entry.id);
      const answer = await attempt({
        ...entry,
        attempts: entry.attempts + 1,
        account,
      });
      const result: AttemptResult =
        answer.kind === "terminal" &&
        answer.reason === "conversation_not_found" &&
        !notFoundIsFinal({ row: entry.ownerGeneration, current: generation })
          ? { kind: "retry", delayMs: MAX_RETRY_MS, reason: "conversation_not_found_unconfirmed" }
          : answer;
      if (result.kind === "dead_letter") {
        if (entry.kind === "begin") {
          clearHistory(entry.conversationId);
        }
        const durableFailureUserMessageId =
          entry.kind === "finish"
            ? failureNotificationUserMessageId(entry)
            : null;
        const onDeliveryFailure = finishFailureCallbacks.get(entry.id);
        finishFailureCallbacks.delete(entry.id);
        const failureMessage =
          result.userMessage ??
          "This response could not be synced to your cloud conversation.";
        if (durableFailureUserMessageId) {
          options.store.deadLetterCloudTranscriptOutboxWithFailureNotice({
            id: entry.id,
            reason: result.reason,
            conversationId: entry.conversationId,
            deviceId: entry.deviceId,
            localTurnId: entry.localTurnId,
            userMessageId: durableFailureUserMessageId,
            message: failureMessage,
          });
        } else {
          options.store.deadLetterCloudTranscriptOutbox(
            entry.id,
            result.reason,
          );
        }
        if (durableFailureUserMessageId && options.onDurableDeliveryFailure) {
          try {
            options.onDurableDeliveryFailure({
              conversationId: entry.conversationId,
              localTurnId: entry.localTurnId,
              userMessageId: durableFailureUserMessageId,
              message: failureMessage,
            });
          } catch {
            log("error", "cloud_transcript_durable_failure_notice_failed", {
              conversationId: entry.conversationId,
              localTurnId: entry.localTurnId,
              reason: result.reason,
            });
          }
        } else if (onDeliveryFailure) {
          try {
            onDeliveryFailure(failureMessage);
          } catch {
            log(
              "error",
              "cloud_transcript_delivery_failure_callback_failed",
              {
                conversationId: entry.conversationId,
                localTurnId: entry.localTurnId,
                reason: result.reason,
              },
            );
          }
        }
        const waiters = beginWaiters.get(entry.id);
        if (waiters?.length) {
          const error = new CloudTranscriptTurnRefusedError(
            result.reason === "http_413"
              ? "The cloud transcript request exceeds the supported protocol limits."
              : "The cloud transcript request was rejected as malformed.",
            result.reason,
          );
          for (const waiter of waiters) {
            waiter.cleanup();
            waiter.reject(error);
          }
          beginWaiters.delete(entry.id);
        }
        log("error", "cloud_transcript_delivery_dead_lettered", {
          conversationId: entry.conversationId,
          localTurnId: entry.localTurnId,
          kind: entry.kind,
          reason: result.reason,
        });
        continue;
      }
      if (result.kind === "terminal") {
        if (entry.kind === "begin") {
          clearHistory(entry.conversationId);
        }
        const onDeliveryFailure = finishFailureCallbacks.get(entry.id);
        finishFailureCallbacks.delete(entry.id);
        if (entry.kind === "finish" && FINISH_LOST_REASONS.has(result.reason)) {
          options.store.deadLetterCloudTranscriptOutbox(entry.id, result.reason);
          onDeliveryFailure?.(
            "This response could not be synced to your cloud conversation.",
          );
        } else {
          options.store.deleteCloudTranscriptOutbox(entry.id);
        }
        dropActive(entry.id);
        const waiters = beginWaiters.get(entry.id);
        if (waiters?.length) {
          const error =
            result.reason === "turn_finished"
              ? new CloudTranscriptAlreadyAdmittedError()
              : result.reason === PI_BRAIN_ELSEWHERE_CODE
                ? new CloudTranscriptBrainElsewhereError(
                    result.message ??
                      "Stella for this chat runs on another host now.",
                    result.record ?? null,
                  )
                : new CloudTranscriptTurnRefusedError(
                  result.reason === "conversation_deleted"
                    ? "The cloud conversation was deleted before the local turn could start."
                    : result.reason === "conversation_not_found"
                      ? "The cloud conversation isn't in the account signed in on this computer."
                      : "The cloud local turn no longer owns the conversation.",
                  result.reason,
                );
          for (const waiter of waiters) {
            waiter.cleanup();
            waiter.reject(error);
          }
          beginWaiters.delete(entry.id);
        }
        log("error", "cloud_transcript_delivery_terminal", {
          conversationId: entry.conversationId,
          localTurnId: entry.localTurnId,
          kind: entry.kind,
          reason: result.reason,
        });
        continue;
      }
      if (result.kind === "retry") {
        nextRetryMs =
          nextRetryMs === null
            ? result.delayMs
            : Math.min(nextRetryMs, result.delayMs);
        log(
          result.reason.startsWith("http_") ? "error" : "info",
          "cloud_transcript_delivery_retry",
          {
            conversationId: entry.conversationId,
            localTurnId: entry.localTurnId,
            kind: entry.kind,
            reason: result.reason,
          },
        );
        continue;
      }

      if (entry.kind === "finish") {
        finishFailureCallbacks.delete(entry.id);
        options.store.deleteCloudTranscriptOutbox(entry.id);
        refreshHistoryAfterFinishAck(entry.conversationId);
        continue;
      }
      const ack = result.begin;
      if (!ack) {
        nextRetryMs =
          nextRetryMs === null
            ? MAX_RETRY_MS
            : Math.min(nextRetryMs, MAX_RETRY_MS);
        continue;
      }
      const waiters = beginWaiters.get(entry.id);
      if (waiters?.length) {
        const onLeaseLost = waiters.find(
          (waiter) => waiter.onLeaseLost,
        )?.onLeaseLost;
        const active: ActiveBegin = {
          ack,
          entry,
          ...(onLeaseLost ? { onLeaseLost } : {}),
          failures: null,
          interruptRenewal: null,
          cancelRenewal: null,
        };
        activeBegins.set(entry.id, active);
        scheduleRenewal(entry.id, active, heartbeatIntervalMs);
        beginWaiters.delete(entry.id);
        for (const waiter of waiters) {
          waiter.cleanup();
          waiter.resolve(ack);
        }
      } else {
        persistInterruptedRecovery(entry, ack);
      }
    }
    return !stopped && sendableTurnRows(generation).length > 0 ? (nextRetryMs ?? 0) : null;
  };

  const journalPass = async ({ generation, account }: SendingAccount): Promise<number | null> => {
    let nextRetryMs: number | null = null;
    const blockedConversations = new Set<string>();
    const deadConversations = new Map<string, string>();
    for (const entry of options.store.listCloudJournalOutbox()) {
      if (stopped) break;
      if (blockedConversations.has(entry.conversationId)) continue;
      if (otherAccountsRow(entry, generation)) continue;
      const deadBefore = deadConversations.get(entry.conversationId);
      if (deadBefore !== undefined) {
        options.store.deadLetterCloudJournalOutbox(
          entry.id,
          `after_dead_letter:${deadBefore}`.slice(0, 200),
        );
        log("error", "cloud_journal_delivery_dead_lettered", {
          conversationId: entry.conversationId,
          appendId: entry.appendId,
          reason: "after_dead_letter",
        });
        continue;
      }
      options.store.markCloudJournalOutboxAttempt(entry.id);
      const answer = await attemptJournal({
        ...entry,
        attempts: entry.attempts + 1,
        account,
      });
      const result: JournalAttemptResult =
        answer.kind === "dead_letter" &&
        answer.reason === "conversation_not_found" &&
        !notFoundIsFinal({ row: entry.ownerGeneration, current: generation })
          ? { kind: "retry", delayMs: MAX_RETRY_MS, reason: "conversation_not_found_unconfirmed" }
          : answer;
      if (result.kind === "ack") {
        options.store.deleteCloudJournalOutbox(entry.id);
        continue;
      }
      if (result.kind === "dead_letter") {
        options.store.deadLetterCloudJournalOutbox(entry.id, result.reason);
        log("error", "cloud_journal_delivery_dead_lettered", {
          conversationId: entry.conversationId,
          appendId: entry.appendId,
          reason: result.reason,
        });
        if (!isJournalNote(entry.payloadJson)) {
          deadConversations.set(entry.conversationId, entry.appendId);
        }
        continue;
      }
      blockedConversations.add(entry.conversationId);
      nextRetryMs =
        nextRetryMs === null
          ? result.delayMs
          : Math.min(nextRetryMs, result.delayMs);
      log(
        result.reason.startsWith("http_") ? "error" : "info",
        "cloud_journal_delivery_retry",
        {
          conversationId: entry.conversationId,
          appendId: entry.appendId,
          reason: result.reason,
        },
      );
    }
    return !stopped && options.store.listCloudJournalOutbox().some((entry) => !otherAccountsRow(entry, generation))
      ? (nextRetryMs ?? 0)
      : null;
  };

  const logDrainFailure = (error: unknown) =>
    log("error", "cloud_transcript_drain_failed", { error: error instanceof Error ? error.message : String(error) });
  const turns = createOutboxDrain<SendingAccount>({
    account: sendingAccount,
    signedOutWaitMs: NO_AUTH_RETRY_MS,
    pending: () => sendableTurnRows(null).length > 0,
    pass: turnPass,
    onError: logDrainFailure,
  });
  const journal = createOutboxDrain<SendingAccount>({
    account: sendingAccount,
    signedOutWaitMs: NO_AUTH_RETRY_MS,
    pending: () => options.store.countCloudJournalOutbox() > 0,
    pass: journalPass,
    onError: logDrainFailure,
  });

  const resume = (): void => {
    if (stopped) return;
    turns.schedule(0);
    journal.schedule(0);
    renewActiveNow();
  };

  const networkChanged = (): void => {
    if (stopped) return;
    connectionsSuspectSince = performance.now();
    for (const active of activeBegins.values()) active.interruptRenewal?.();
    resume();
  };

  resume();

  return {
    history: loadHistory,
    peekHistory: (conversationId) => historyWindows.get(conversationId) ?? null,
    refreshHistory,
    promptSeq: (conversationId, ack) =>
      readPromptSeq(conversationId, ack).catch(() => undefined),
    priorTurnPromptSeq: (conversationId, throughSeq) =>
      readPriorTurnPromptSeq(conversationId, throughSeq).catch(() => undefined),
    begin: (request) => {
      if (stopped) {
        return Promise.reject(new Error("Cloud transcript writer is stopped."));
      }
      const id = outboxId(
        "begin",
        options.deviceId,
        request.conversationId,
        request.localTurnId,
      );
      const stored = options.store.getCloudTranscriptOutbox(id);
      if (stored?.deadLetteredAt != null) {
        return Promise.reject(
          new CloudTranscriptTurnRefusedError(
            "The cloud transcript request was rejected as malformed.",
            "dead_lettered",
          ),
        );
      }
      const adopted = stored?.kind === "begin" ? stored : undefined;
      let ownerGeneration: string;
      try {
        ownerGeneration = normalizeOwnerGeneration(
          adopted?.ownerGeneration ?? request.ownerGeneration,
        );
      } catch (error) {
        return Promise.reject(error);
      }
      const payload: BeginPayload = {
        deviceId: options.deviceId,
        expectedOwnerGeneration: ownerGeneration,
        localTurnId: request.localTurnId,
        clientMsgId: request.clientMsgId,
        userMessageJson: request.userMessageJson,
        ...(request.hidden ? { hidden: true } : {}),
        ...(options.brainLeases && request.claimBrain !== false
          ? { brain: options.brainLeases.claim(request.conversationId) }
          : {}),
      };
      if (request.adoptExisting && !adopted && !activeBegins.has(id)) {
        return Promise.reject(
          new CloudTranscriptTurnRefusedError(
            "The cloud turn's begin record is gone; the turn can no longer resume.",
            "begin_gone",
          ),
        );
      }
      const payloadJson = adopted?.payloadJson ?? JSON.stringify(payload);
      const recoveryJson = adopted
        ? adopted.recoveryJson
        : request.recovery
          ? JSON.stringify(request.recovery)
          : null;
      const active = activeBegins.get(id);
      if (active) {
        if (
          active.entry.kind !== "begin" ||
          active.entry.conversationId !== request.conversationId ||
          active.entry.deviceId !== options.deviceId ||
          active.entry.ownerGeneration !== ownerGeneration ||
          active.entry.localTurnId !== request.localTurnId ||
          active.entry.payloadJson !== payloadJson ||
          active.entry.recoveryJson !== recoveryJson
        ) {
          return Promise.reject(
            new Error(
              "Cloud transcript turn id was reused with different authority or payload.",
            ),
          );
        }
        if (request.onLeaseLost) {
          active.onLeaseLost = request.onLeaseLost;
        }
        return request.signal?.aborted
          ? Promise.reject(new Error("Run canceled."))
          : Promise.resolve(active.ack);
      }
      if (!adopted) {
        options.store.putCloudTranscriptOutbox({
          id,
          kind: "begin",
          conversationId: request.conversationId,
          deviceId: options.deviceId,
          ownerGeneration,
          localTurnId: request.localTurnId,
          payloadJson,
          recoveryJson,
        });
      }
      return new Promise<CloudTranscriptBeginAck>((resolve, reject) => {
        const waiters = beginWaiters.get(id) ?? [];
        const onAbort = () => {
          const current = beginWaiters.get(id) ?? [];
          const remaining = current.filter((waiter) => waiter !== entry);
          if (remaining.length) beginWaiters.set(id, remaining);
          else beginWaiters.delete(id);
          entry.cleanup();
          reject(new Error("Run canceled."));
        };
        const entry: BeginWaiter = {
          resolve,
          reject,
          cleanup: () => request.signal?.removeEventListener("abort", onAbort),
          ...(request.onLeaseLost ? { onLeaseLost: request.onLeaseLost } : {}),
        };
        if (request.signal?.aborted) {
          reject(new Error("Run canceled."));
          resume();
          return;
        }
        request.signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(entry);
        beginWaiters.set(id, waiters);
        resume();
      });
    },
    finish: async (request) => {
      const ownerGeneration = normalizeOwnerGeneration(request.ownerGeneration);
      const tooManyRecords = request.records.length > FINISH_MAX_ROWS;
      if (tooManyRecords) {
        log("error", "cloud_transcript_finish_oversized", {
          conversationId: request.conversationId,
          localTurnId: request.localTurnId,
          records: request.records.length,
          limit: FINISH_MAX_ROWS,
        });
      }
      const payload: FinishPayload = {
        deviceId: options.deviceId,
        expectedOwnerGeneration: ownerGeneration,
        localTurnId: request.localTurnId,
        leaseToken: request.leaseToken,
        records: request.records,
        phase: request.phase,
        ...(request.notice ? { notice: request.notice } : {}),
        ...(request.safeguard ? { safeguard: request.safeguard } : {}),
      };
      const payloadBytes = jsonBytes(payload);
      const tooManyBytes = payloadBytes > FINISH_MAX_BYTES;
      if (tooManyBytes) {
        log("error", "cloud_transcript_finish_oversized", {
          conversationId: request.conversationId,
          localTurnId: request.localTurnId,
          bytes: payloadBytes,
          limit: FINISH_MAX_BYTES,
        });
      }
      const beginId = outboxId(
        "begin",
        options.deviceId,
        request.conversationId,
        request.localTurnId,
      );
      const finishId = outboxId(
        "finish",
        options.deviceId,
        request.conversationId,
        request.localTurnId,
      );
      options.store.replaceCloudTranscriptOutbox(beginId, {
        id: finishId,
        kind: "finish",
        conversationId: request.conversationId,
        deviceId: options.deviceId,
        ownerGeneration,
        localTurnId: request.localTurnId,
        payloadJson: JSON.stringify(payload),
        recoveryJson: request.failureNotificationUserMessageId
          ? JSON.stringify({
              failureNotificationUserMessageId:
                request.failureNotificationUserMessageId,
            })
          : null,
      });
      dropActive(beginId);
      if (tooManyRecords || tooManyBytes) {
        const reason = tooManyRecords
          ? "finish_record_limit_exceeded"
          : "finish_byte_limit_exceeded";
        options.store.deadLetterCloudTranscriptOutbox(finishId, reason);
        return { queued: false, reason };
      }
      if (request.onDeliveryFailure) {
        finishFailureCallbacks.set(finishId, request.onDeliveryFailure);
      }
      resume();
      if (options.onAssistantRecords) {
        const assistantPayloads = request.records
          .filter((record) => record.role === "assistant")
          .map((record) => record.payloadJson);
        if (assistantPayloads.length > 0) {
          try {
            options.onAssistantRecords(assistantPayloads, request.conversationId);
          } catch {}
        }
      }
      return { queued: true };
    },
    append: async (request) => {
      if (stopped) {
        throw new Error("Cloud transcript writer is stopped.");
      }
      const appendId = request.appendId.trim();
      if (!appendId || request.records.length === 0) {
        throw new Error("Cloud journal append requires an id and records.");
      }
      const ownerGeneration = normalizeOwnerGeneration(
        request.ownerGeneration ?? (await options.getOwnerGeneration?.(request.conversationId)) ?? "",
      );
      const payload: JournalAppendPayload = {
        deviceId: options.deviceId,
        expectedOwnerGeneration: ownerGeneration,
        localTurnId: appendId,
        source: request.source ?? "voice",
        records: request.records,
      };
      const { replayed } = options.store.putCloudJournalOutbox({
        id: journalOutboxId(options.deviceId, request.conversationId, appendId),
        conversationId: request.conversationId,
        deviceId: options.deviceId,
        ownerGeneration,
        appendId,
        payloadJson: JSON.stringify(payload),
      });
      journal.schedule(0);
      return { queued: true, replayed };
    },
    finishOutcome: (conversationId, localTurnId) => {
      const row = options.store.getCloudTranscriptOutbox(
        outboxId("finish", options.deviceId, conversationId, localTurnId),
      );
      if (!row) return { s: "delivered" };
      return row.deadLetteredAt !== null
        ? { s: "dead", reason: row.lastError ?? "dead_lettered" }
        : { s: "pending" };
    },
    pending: () =>
      options.store.countCloudTranscriptOutbox() +
      options.store.countCloudJournalOutbox(),
    resume,
    networkChanged,
    stop: () => {
      if (stopped) return;
      stopped = true;
      turns.stop();
      journal.stop();
      const error = new Error("Cloud transcript writer stopped.");
      for (const waiters of beginWaiters.values()) {
        for (const waiter of waiters) {
          waiter.cleanup();
          waiter.reject(error);
        }
      }
      beginWaiters.clear();
      for (const id of [...activeBegins.keys()]) dropActive(id);
      finishFailureCallbacks.clear();
      historyWindows.clear();
      historyRefreshes.clear();
      historyCacheVersions.clear();
    },
  };
};
