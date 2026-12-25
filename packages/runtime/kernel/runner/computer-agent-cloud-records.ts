import { backoff } from "@stella/contracts/backoff";
import { deliveryVerdict } from "@stella/contracts/delivery-verdict";
import type { RuntimeStore } from "../storage/runtime-store.js";
import type { AgentToolSnapshot } from "../tools/types.js";
import { raceWithTimeoutError } from "./cloud-effect-runtime.js";
import { createOutboxDrain, firstDue } from "./cloud-outbox.js";
import { resolveJwtOwnerScope } from "@stella/node-shared/shared/jwt-owner-scope.js";
import { currentWorkAccount, isOtherAccounts, OTHER_ACCOUNT_MESSAGE } from "../shared/work-accounts.js";

const CLOUD_RECORD_TIMEOUT_MS = 30_000;
const NO_AUTH_RETRY_MS = 4_000;
const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 60_000;

type LocalTerminalStatus = "completed" | "error" | "canceled";

type ComputerAgentStartPayload = {
  conversationId: string;
  description: string;
  agentType: string;
  parentAgentId?: string;
  scheduled?: true;
};

type ComputerAgentTerminalPayload = {
  status: LocalTerminalStatus;
  result?: string;
  error?: string;
  waitingFor?: string;
  wakers?: string[];
  done?: true;
  finished?: true;
  fallback?: UnrecordedReport;
};

export type UnrecordedReport = {
  conversationId: string;
  report: string;
};

type ComputerAgentCancelPayload = {
  reason?: string;
};

type ComputerAgentCloudOutboxStore = Pick<
  RuntimeStore,
  | "putComputerAgentCloudOutbox"
  | "listComputerAgentCloudOutbox"
  | "countComputerAgentCloudOutbox"
  | "markComputerAgentCloudOutboxRetry"
  | "resumeComputerAgentCloudOutbox"
  | "getComputerAgentCloudThreadAuthority"
  | "hasUnscopedComputerAgentCloudOutbox"
  | "hasComputerAgentCloudOutbox"
  | "isComputerAgentCloudGenerationRetired"
  | "bindComputerAgentCloudThreadAuthority"
  | "retireComputerAgentCloudGeneration"
  | "deleteComputerAgentCloudOutbox"
  | "deleteSentComputerAgentCloudOutbox"
>;

export type ComputerAgentAttempt = {
  readonly threadId: string;
  readonly attemptGeneration: number;
  readonly ownerGeneration: string;
};

export type ComputerAgentCloudRecords = {
  create: (args: {
    agentId: string;
    conversationId: string;
    description: string;
    agentType: string;
    attemptGeneration: number;
    ownerGeneration: string;
    parentAgentId?: string;
    scheduled?: true;
  }) => Promise<{ agentId: string }>;
  complete: (args: {
    agentId: string;
    attemptGeneration: number;
    status: LocalTerminalStatus;
    result?: string;
    error?: string;
    waitingFor?: string;
    wakers?: string[];
    done?: true;
    finished?: true;
    ownerGeneration: string;
    fallback?: UnrecordedReport;
  }) => Promise<void>;
  get: (agentId: string) => Promise<AgentToolSnapshot | null>;
  cancel: (
    attempt: ComputerAgentAttempt,
    reason?: string,
  ) => Promise<{ canceled: boolean }>;
  pending: () => number;
  hasPending: (threadId: string) => boolean;
  dropQueuedStarts: (threadId: string) => number;
  resume: () => void;
  stop: () => void;
};

type ComputerAgentCloudRecordOptions = {
  deviceId: string;
  store: ComputerAgentCloudOutboxStore;
  getAuthToken: () => string | null;
  backend: {
    start: (args: Record<string, unknown>, ownerScope: string) => Promise<unknown>;
    complete: (args: Record<string, unknown>, ownerScope: string) => Promise<unknown>;
    cancel: (args: Record<string, unknown>, ownerScope: string) => Promise<unknown>;
    get: (args: Record<string, unknown>, ownerScope: string) => Promise<unknown>;
  };
  onTerminalUnrecorded?: (args: {
    threadId: string;
    attemptGeneration: number;
  } & UnrecordedReport) => void;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;

const withTimeout = <T>(promise: Promise<T>): Promise<T> =>
  raceWithTimeoutError(
    promise,
    CLOUD_RECORD_TIMEOUT_MS,
    () =>
      new Error(
        "Stella's cloud did not acknowledge the computer agent within 30s.",
      ),
  );

export const completeComputerThread = async (
  call: (args: Record<string, unknown>) => Promise<unknown>,
  args: Record<string, unknown> & {
    status: "completed" | "failed" | "canceled";
    error?: string;
  },
): Promise<unknown> => await call(args);

const snapshotStatus = (record: Record<string, unknown>): unknown =>
  record.agentStatus === "paused" ? "canceled" : record.status;

/** Whether a scope of `resolveJwtOwnerScope` is this account's. */
const scopeIsOf = (scope: string, account: string): boolean => {
  try {
    const at = scope.indexOf(":");
    const named = JSON.parse(scope.slice(at + 1)) as unknown;
    return Array.isArray(named) ? named[1] === account : typeof named === "string" && named.split("|").at(-1) === account;
  } catch {
    return false;
  }
};

const parseSnapshot = (value: unknown): AgentToolSnapshot | null => {
  const record = asRecord(value);
  if (!record) return null;
  const id = record.id ?? record.threadId;
  const status = snapshotStatus(record);
  const description = record.description;
  const startedAt = record.startedAt;
  const completedAt = record.completedAt;
  if (
    typeof id !== "string" ||
    !["running", "completed", "error", "canceled"].includes(
      typeof status === "string" ? status : "",
    ) ||
    typeof description !== "string" ||
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    (completedAt !== null &&
      (typeof completedAt !== "number" || !Number.isFinite(completedAt)))
  ) {
    return null;
  }
  return {
    id,
    status: status as AgentToolSnapshot["status"],
    description,
    startedAt,
    completedAt,
    ...(typeof record.result === "string" ? { result: record.result } : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  };
};

const outboxId = (
  deviceId: string,
  threadId: string,
  attemptGeneration: number,
  ownerGeneration: string,
  kind: "start" | "terminal" | "cancel",
): string =>
  `computer-agent-cloud:${JSON.stringify([
    deviceId,
    threadId,
    attemptGeneration,
    ownerGeneration,
    kind,
  ])}`;

const errorMessage = (error: unknown): string =>
  error instanceof Error && error.message.trim()
    ? error.message.trim()
    : String(error);

const parsePayload = <T>(payloadJson: string): T =>
  JSON.parse(payloadJson) as T;

const START_REJECTION_REASONS = new Set([
  "conversation_not_found",
  "thread_identity_conflict",
  "attempt_replay_conflict",
  "attempt_stale",
  "attempt_not_next",
  "initial_attempt_invalid",
]);

const startRejectionCode = (error: unknown): string | null => {
  const reason = asRecord(error)?.reason;
  return typeof reason === "string" && START_REJECTION_REASONS.has(reason)
    ? "COMPUTER_AGENT_START_REJECTED"
    : null;
};

export class CloudAgentStartAdmissionError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(args: {
    code: string;
    message: string;
    retryable: boolean;
  }) {
    super(args.message);
    this.name = "CloudAgentStartAdmissionError";
    this.code = args.code;
    this.retryable = args.retryable;
  }
}

export const isCloudAgentStartAdmissionError = (
  error: unknown,
): error is CloudAgentStartAdmissionError =>
  error instanceof CloudAgentStartAdmissionError ||
  (asRecord(error)?.name === "CloudAgentStartAdmissionError" &&
    typeof asRecord(error)?.code === "string" &&
    typeof asRecord(error)?.retryable === "boolean");

type StartAdmissionWaiter = {
  state: "pending" | "acknowledged" | "rejected";
  error?: CloudAgentStartAdmissionError;
};

export const createComputerAgentCloudRecords = (
  options: ComputerAgentCloudRecordOptions,
): ComputerAgentCloudRecords => {
  let lastKnownOwnerScope = resolveJwtOwnerScope(options.getAuthToken());
  const startAdmissionWaiters = new Map<string, Set<StartAdmissionWaiter>>();

  const settleStartAdmission = (
    id: string,
    state: "acknowledged" | "rejected",
    error?: CloudAgentStartAdmissionError,
  ): void => {
    const waiters = startAdmissionWaiters.get(id);
    if (!waiters) return;
    for (const waiter of waiters) {
      waiter.state = state;
      waiter.error = error;
    }
    startAdmissionWaiters.delete(id);
  };

  const admissionError = (args: {
    code: string;
    retryable: boolean;
    message: string;
  }): CloudAgentStartAdmissionError =>
    new CloudAgentStartAdmissionError(args);

  const rejectStart = (entry: { id: string; kind: string }, code: string, retryable: boolean, message: string): void => {
    if (entry.kind === "start") settleStartAdmission(entry.id, "rejected", admissionError({ code, retryable, message }));
  };

  const currentOwnerScope = (): string | null => {
    const scope = resolveJwtOwnerScope(options.getAuthToken());
    if (scope) lastKnownOwnerScope = scope;
    return scope;
  };

  const authorityForThread = (
    threadId: string,
    ownerGeneration: string,
    allowBind: boolean,
  ): { ownerScope: string; ownerGeneration: string } | null => {
    const existing =
      options.store.getComputerAgentCloudThreadAuthority(threadId);
    if (
      existing &&
      existing?.ownerGeneration === ownerGeneration &&
      existing.ownerScope === (currentOwnerScope() ?? lastKnownOwnerScope)
    ) {
      return existing;
    }
    if (options.store.hasUnscopedComputerAgentCloudOutbox(threadId)) {
      return null;
    }
    const candidate = currentOwnerScope() ?? lastKnownOwnerScope;
    if (
      !candidate ||
      options.store.isComputerAgentCloudGenerationRetired({
        threadId,
        ownerScope: candidate,
        ownerGeneration,
      })
    ) {
      return null;
    }
    return allowBind
      ? options.store.bindComputerAgentCloudThreadAuthority(
          threadId,
          candidate,
          ownerGeneration,
        )
      : null;
  };

  const unrecorded = (entry: { kind: string; threadId: string; attemptGeneration: number; payloadJson: string }): void => {
    if (entry.kind !== "terminal" || !options.onTerminalUnrecorded) return;
    let fallback: UnrecordedReport | undefined;
    try {
      fallback = parsePayload<ComputerAgentTerminalPayload>(entry.payloadJson).fallback;
    } catch {
      return;
    }
    if (!fallback?.report.trim()) return;
    options.onTerminalUnrecorded({
      threadId: entry.threadId,
      attemptGeneration: entry.attemptGeneration,
      ...fallback,
    });
  };

  const waitingTerminal = (payloadJson: string): boolean => {
    try {
      return Boolean(parsePayload<ComputerAgentTerminalPayload>(payloadJson).waitingFor);
    } catch {
      return false;
    }
  };

  const deliver = async (
    entry: ReturnType<
      ComputerAgentCloudOutboxStore["listComputerAgentCloudOutbox"]
    >[number],
    ownerScope: string,
  ): Promise<void> => {
    if (entry.kind === "start") {
      const payload = parsePayload<ComputerAgentStartPayload>(
        entry.payloadJson,
      );
      const raw = await withTimeout(
        options.backend.start({
          threadId: entry.threadId,
          conversationId: payload.conversationId,
          originDeviceId: options.deviceId,
          description: payload.description,
          agentType: payload.agentType,
          attemptGeneration: entry.attemptGeneration,
          ownerGeneration: entry.ownerGeneration,
          ...(payload.parentAgentId ? { parentThreadId: payload.parentAgentId } : {}),
          ...(payload.scheduled ? { scheduled: true as const } : {}),
        }, ownerScope),
      );
      if (asRecord(raw)?.threadId !== entry.threadId) {
        throw admissionError({
          code: "COMPUTER_AGENT_START_PROTOCOL_INVALID",
          retryable: false,
          message:
            "Stella's cloud returned the wrong computer-agent thread id.",
        });
      }
      return;
    }

    if (entry.kind === "terminal") {
      const payload = parsePayload<ComputerAgentTerminalPayload>(
        entry.payloadJson,
      );
      await withTimeout(
        completeComputerThread((args) => options.backend.complete(args, ownerScope), {
          threadId: entry.threadId,
          originDeviceId: options.deviceId,
          attemptGeneration: entry.attemptGeneration,
          ownerGeneration: entry.ownerGeneration,
          status: payload.status === "error" ? "failed" : payload.status,
          ...(payload.result ? { result: payload.result } : {}),
          ...(payload.error ? { error: payload.error } : {}),
          ...(payload.waitingFor ? { waitingFor: payload.waitingFor } : {}),
          ...(payload.waitingFor && payload.wakers ? { wakers: payload.wakers.slice(0, 20) } : {}),
          ...(payload.done && !payload.waitingFor ? { done: true } : {}),
          ...(payload.finished && !payload.waitingFor && !payload.result ? { finished: true } : {}),
        }),
      );
      return;
    }

    const payload = parsePayload<ComputerAgentCancelPayload>(entry.payloadJson);
    await withTimeout(
      options.backend.cancel({
        threadId: entry.threadId,
        originDeviceId: options.deviceId,
        attemptGeneration: entry.attemptGeneration,
        ownerGeneration: entry.ownerGeneration,
        ...(payload.reason ? { reason: payload.reason } : {}),
      }, ownerScope),
    );
  };

  const pass = async (ownerScope: string): Promise<number | null> => {
    while (!outbox.stopped) {
      if (currentOwnerScope() !== ownerScope) return 0;
      const lanes = new Set<string>();
      const due = firstDue(
        options.store.listComputerAgentCloudOutbox(ownerScope).filter((candidate) => {
          if (lanes.has(candidate.threadId)) return false;
          lanes.add(candidate.threadId);
          return true;
        }),
        MAX_RETRY_MS,
      );
      if (!due || "waitMs" in due) return due?.waitMs ?? null;
      const entry = due.row;
      const authority = options.store.getComputerAgentCloudThreadAuthority(
        entry.threadId,
      );
      if (
        !entry.ownerGeneration ||
        !authority ||
        authority.ownerScope !== ownerScope ||
        authority.ownerGeneration !== entry.ownerGeneration
      ) {
        rejectStart(entry, "OWNER_DATA_GENERATION_STALE", false, "OWNER_DATA_GENERATION_STALE: computer-agent start was rejected for a retired or mismatched owner generation.");
        unrecorded(entry);
        if (entry.ownerGeneration) {
          options.store.retireComputerAgentCloudGeneration({
            threadId: entry.threadId,
            ownerScope,
            ownerGeneration: entry.ownerGeneration,
          });
        } else {
          options.store.deleteComputerAgentCloudOutbox(entry.id);
        }
        continue;
      }
      try {
        await deliver(entry, ownerScope);
        if (outbox.stopped) return null;
        const ownerScopeAfterDelivery = currentOwnerScope();
        const authorityAfterDelivery =
          options.store.getComputerAgentCloudThreadAuthority(entry.threadId);
        if (
          !authorityAfterDelivery ||
          authorityAfterDelivery.ownerScope !== ownerScope ||
          authorityAfterDelivery.ownerGeneration !== entry.ownerGeneration
        ) {
          rejectStart(entry, "OWNER_DATA_GENERATION_STALE", false, "OWNER_DATA_GENERATION_STALE: computer-agent ownership changed before the exact start acknowledgement was durable locally.");
          if (entry.ownerGeneration) {
            options.store.retireComputerAgentCloudGeneration({
              threadId: entry.threadId,
              ownerScope,
              ownerGeneration: entry.ownerGeneration,
            });
          }
          continue;
        }
        if (ownerScopeAfterDelivery !== ownerScope) {
          options.store.markComputerAgentCloudOutboxRetry({
            id: entry.id,
            error: "auth_identity_changed_during_delivery",
            nextAttemptAt: Date.now() + BASE_RETRY_MS,
          });
          rejectStart(entry, "COMPUTER_AGENT_START_ACK_PENDING", true, "Computer-agent start may have reached the cloud, but authentication changed before its exact acknowledgement was durable locally.");
          return 0;
        }
        options.store.deleteSentComputerAgentCloudOutbox(entry.id, entry.payloadJson);
        if (entry.kind === "start") {
          settleStartAdmission(entry.id, "acknowledged");
        }
      } catch (error) {
        if (outbox.stopped) return null;
        const verdict = deliveryVerdict(error);
        if (verdict === "stale" && entry.ownerGeneration) {
          rejectStart(entry, "OWNER_DATA_GENERATION_STALE", false, errorMessage(error));
          options.store.retireComputerAgentCloudGeneration({
            threadId: entry.threadId,
            ownerScope,
            ownerGeneration: entry.ownerGeneration,
          });
          continue;
        }
        const code = startRejectionCode(error);
        if (
          entry.kind === "start" &&
          (isCloudAgentStartAdmissionError(error) ||
            code === "COMPUTER_AGENT_START_REJECTED")
        ) {
          const rejected = isCloudAgentStartAdmissionError(error)
            ? error
            : admissionError({
                code: code ?? "COMPUTER_AGENT_START_REJECTED",
                retryable: false,
                message: errorMessage(error),
              });
          options.store.deleteComputerAgentCloudOutbox(entry.id);
          settleStartAdmission(entry.id, "rejected", rejected);
          continue;
        }
        if (entry.kind === "terminal" && asRecord(error)?.code === "BAD_REQUEST" && waitingTerminal(entry.payloadJson)) {
          options.store.deleteSentComputerAgentCloudOutbox(entry.id, entry.payloadJson);
          continue;
        }
        if (entry.kind !== "start" && asRecord(error)?.code === "NOT_FOUND") {
          unrecorded(entry);
          options.store.deleteComputerAgentCloudOutbox(entry.id);
          continue;
        }
        if (verdict === "refused") {
          console.warn("[computer-agent-cloud-records] dropping a record the cloud refused for good", entry.kind, entry.threadId, errorMessage(error));
          rejectStart(entry, "COMPUTER_AGENT_START_REJECTED", false, errorMessage(error));
          unrecorded(entry);
          options.store.deleteComputerAgentCloudOutbox(entry.id);
          continue;
        }
        const delayMs = backoff(entry.attempts + 1, BASE_RETRY_MS, MAX_RETRY_MS);
        options.store.markComputerAgentCloudOutboxRetry({
          id: entry.id,
          error: errorMessage(error),
          nextAttemptAt: Date.now() + delayMs,
        });
        rejectStart(entry, "COMPUTER_AGENT_START_ACK_PENDING", true, errorMessage(error));
        continue;
      }
    }
    return null;
  };

  const outbox = createOutboxDrain<string>({
    account: currentOwnerScope,
    signedOutWaitMs: NO_AUTH_RETRY_MS,
    pending: () => options.store.countComputerAgentCloudOutbox() > 0,
    pass,
    onError: (error) => console.warn("[computer-agent-cloud-records] drain failed", errorMessage(error)),
  });

  const enqueue = async (given: {
    kind: "start" | "terminal" | "cancel";
    threadId: string;
    attemptGeneration: number;
    ownerGeneration: string;
    payload: unknown;
  }): Promise<void> => {
    const account = currentWorkAccount();
    const ownerScope = currentOwnerScope() ?? lastKnownOwnerScope;
    const others =
      account !== undefined &&
      (isOtherAccounts(options.getAuthToken(), account) ||
        (currentOwnerScope() === null && ownerScope !== null && !scopeIsOf(ownerScope, account)));
    // Under another account this only waits for its own to come back, with the generation it was recorded under.
    const own = others ? options.store.getComputerAgentCloudThreadAuthority(given.threadId) : null;
    const authority = others
      ? own && scopeIsOf(own.ownerScope, account)
        ? own
        : null
      : authorityForThread(given.threadId, given.ownerGeneration, given.kind !== "cancel");
    const args = others && authority ? { ...given, ownerGeneration: authority.ownerGeneration } : given;
    if (!authority && args.kind === "terminal" && (args.payload as ComputerAgentTerminalPayload).fallback) {
      unrecorded({
        kind: "terminal",
        threadId: args.threadId,
        attemptGeneration: args.attemptGeneration,
        payloadJson: JSON.stringify(args.payload),
      });
      return;
    }
    if (!authority && (ownerScope || args.kind !== "start")) {
      const message = others
        ? OTHER_ACCOUNT_MESSAGE
        : `OWNER_DATA_GENERATION_STALE: ${args.kind} was rejected for a retired or mismatched computer-agent generation.`;
      throw args.kind === "start"
        ? admissionError({
            code: others ? "COMPUTER_AGENT_START_REJECTED" : "OWNER_DATA_GENERATION_STALE",
            retryable: false,
            message,
          })
        : new Error(message);
    }
    const id = outboxId(
      options.deviceId,
      args.threadId,
      args.attemptGeneration,
      args.ownerGeneration,
      args.kind,
    );
    const startWaiter: StartAdmissionWaiter | null =
      args.kind === "start" ? { state: "pending" } : null;
    if (startWaiter) {
      const waiters = startAdmissionWaiters.get(id) ?? new Set();
      waiters.add(startWaiter);
      startAdmissionWaiters.set(id, waiters);
    }
    try {
      options.store.putComputerAgentCloudOutbox({
        id,
        kind: args.kind,
        threadId: args.threadId,
        attemptGeneration: args.attemptGeneration,
        ownerScope: authority?.ownerScope ?? null,
        ownerGeneration: args.ownerGeneration,
        payloadJson: JSON.stringify(args.payload),
      });
      await outbox.drain();
      if (
        authority &&
        options.store.isComputerAgentCloudGenerationRetired({
          threadId: args.threadId,
          ownerScope: authority.ownerScope,
          ownerGeneration: args.ownerGeneration,
        })
      ) {
        const message = `OWNER_DATA_GENERATION_STALE: ${args.kind} was rejected by the canonical owner lifecycle.`;
        throw args.kind === "start"
          ? admissionError({
              code: "OWNER_DATA_GENERATION_STALE",
              retryable: false,
              message,
            })
          : new Error(message);
      }
      if (startWaiter?.state === "pending") {
        startWaiter.state = "rejected";
        startWaiter.error = admissionError({
          code: "COMPUTER_AGENT_START_ACK_PENDING",
          retryable: true,
          message:
            "Computer-agent execution was not started because the cloud did not durably acknowledge its exact start attempt.",
        });
      }
      if (startWaiter?.state === "rejected") {
        throw (
          startWaiter.error ??
          admissionError({
            code: "COMPUTER_AGENT_START_ACK_PENDING",
            retryable: true,
            message:
              "Computer-agent execution was not started because its exact cloud acknowledgement is still pending.",
          })
        );
      }
    } finally {
      if (startWaiter) {
        const waiters = startAdmissionWaiters.get(id);
        waiters?.delete(startWaiter);
        if (waiters?.size === 0) startAdmissionWaiters.delete(id);
      }
    }
  };

  const records: ComputerAgentCloudRecords = {
    create: async (args) => {
      await enqueue({
        kind: "start",
        threadId: args.agentId,
        attemptGeneration: args.attemptGeneration,
        ownerGeneration: args.ownerGeneration,
        payload: {
          conversationId: args.conversationId,
          description: args.description,
          agentType: args.agentType,
          ...(args.parentAgentId ? { parentAgentId: args.parentAgentId } : {}),
          ...(args.scheduled ? { scheduled: true as const } : {}),
        } satisfies ComputerAgentStartPayload,
      });
      return { agentId: args.agentId };
    },

    complete: async (args) => {
      await enqueue({
        kind: "terminal",
        threadId: args.agentId,
        attemptGeneration: args.attemptGeneration,
        ownerGeneration: args.ownerGeneration,
        payload: {
          status: args.status,
          ...(args.result ? { result: args.result } : {}),
          ...(args.error ? { error: args.error } : {}),
          ...(args.waitingFor ? { waitingFor: args.waitingFor } : {}),
          ...(args.waitingFor && args.wakers ? { wakers: args.wakers } : {}),
          ...(args.done && !args.waitingFor ? { done: true as const } : {}),
          ...(args.finished && !args.waitingFor && !args.result ? { finished: true as const } : {}),
          ...(args.fallback ? { fallback: args.fallback } : {}),
        } satisfies ComputerAgentTerminalPayload,
      });
    },

    get: async (agentId) => {
      if (!currentOwnerScope()) return null;
      const authority =
        options.store.getComputerAgentCloudThreadAuthority(agentId);
      if (!authority || authority.ownerScope !== currentOwnerScope())
        return null;
      try {
        return parseSnapshot(
          await withTimeout(
            options.backend.get({
              threadId: agentId,
              originDeviceId: options.deviceId,
              ownerGeneration: authority.ownerGeneration,
            }, authority.ownerScope),
          ),
        );
      } catch (error) {
        if (deliveryVerdict(error) === "stale") {
          options.store.retireComputerAgentCloudGeneration({
            threadId: agentId,
            ownerScope: authority.ownerScope,
            ownerGeneration: authority.ownerGeneration,
          });
        }
        return null;
      }
    },

    cancel: async (attempt, reason) => {
      await enqueue({
        kind: "cancel",
        threadId: attempt.threadId,
        attemptGeneration: attempt.attemptGeneration,
        ownerGeneration: attempt.ownerGeneration,
        payload: {
          ...(reason ? { reason } : {}),
        } satisfies ComputerAgentCancelPayload,
      });
      return { canceled: true };
    },

    pending: () => options.store.countComputerAgentCloudOutbox(),
    hasPending: (threadId) => options.store.hasComputerAgentCloudOutbox(threadId),
    dropQueuedStarts: (threadId) => {
      const ownerScope = currentOwnerScope() ?? lastKnownOwnerScope;
      if (!ownerScope) return 0;
      let dropped = 0;
      for (const entry of options.store.listComputerAgentCloudOutbox(ownerScope)) {
        if (entry.threadId !== threadId || entry.kind !== "start") continue;
        options.store.deleteComputerAgentCloudOutbox(entry.id);
        settleStartAdmission(
          entry.id,
          "rejected",
          admissionError({
            code: "COMPUTER_AGENT_START_REJECTED",
            retryable: false,
            message: "This agent was stopped before its cloud heard that it started again.",
          }),
        );
        dropped += 1;
      }
      return dropped;
    },
    resume: () => {
      const ownerScope = currentOwnerScope();
      if (ownerScope) {
        options.store.resumeComputerAgentCloudOutbox(ownerScope);
      }
      outbox.resume();
    },
    stop: () => {
      outbox.stop();
      const error = admissionError({
        code: "COMPUTER_AGENT_START_ACK_PENDING",
        retryable: true,
        message:
          "Computer-agent execution was not started because cloud admission stopped before an exact acknowledgement.",
      });
      for (const id of startAdmissionWaiters.keys()) {
        settleStartAdmission(id, "rejected", error);
      }
    },
  };

  records.resume();
  return records;
};
