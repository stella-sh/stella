import type {
  AgentReportOutcome,
  DeviceAgentReport,
} from "@stella/contracts/backend/agent-reports";
import type { AgentReportEnvelope } from "@stella/contracts/agent-wake-prompt";
import { backoff } from "@stella/contracts/backoff";
import { isConversationGone } from "@stella/contracts/conversation-gone";
import { deliveryVerdict } from "@stella/contracts/delivery-verdict";
import { isBrainElsewhere } from "@stella/contracts/turn-plane/pi-brain";
import { boundParentAgentReport } from "./agent-report-bounds.js";
import { forkDelayedCall } from "./cloud-effect-runtime.js";

type AgentReportInboxOptions = {
  deviceId: string;
  getOwnerGeneration: () => Promise<string>;
  watchReports: (
    args: { deviceId: string; ownerGeneration: string },
    onUpdate: (value: unknown) => void,
    onError?: (error: Error) => void,
  ) => (() => void) | null;
  acknowledge: (args: {
    deviceId: string;
    ownerGeneration: string;
    reportId: string;
  }) => Promise<unknown>;
  deliver: (note: {
    conversationId: string;
    requestId: string;
    text: string;
    agentReport?: AgentReportEnvelope;
    untilPlaced?: true;
  }) => Promise<void>;
  canStart?: () => boolean;
};

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;
const SETTLED_KEPT = 1_000;

const OUTCOMES = new Set<AgentReportOutcome>([
  "completed",
  "failed",
  "canceled",
]);

const parseReport = (value: unknown): DeviceAgentReport | null => {
  const record =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : null;
  if (!record) return null;
  const text = (key: string) =>
    typeof record[key] === "string" ? (record[key] as string) : "";
  const outcome = record.outcome as AgentReportOutcome;
  const attemptGeneration = record.attemptGeneration;
  if (
    !text("reportId") ||
    !text("conversationId") ||
    !text("ownerGeneration") ||
    !OUTCOMES.has(outcome) ||
    typeof attemptGeneration !== "number" ||
    !Number.isSafeInteger(attemptGeneration)
  ) {
    return null;
  }
  return {
    reportId: text("reportId"),
    kind: record.kind === "note" ? "note" : "report",
    threadId: text("threadId"),
    attemptGeneration,
    conversationId: text("conversationId"),
    ownerGeneration: text("ownerGeneration"),
    description: text("description") || text("threadId"),
    agentType: text("agentType") || "general",
    outcome,
    text: text("text"),
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
  };
};

const MAX_REPORT_ERROR_CHARS = 30_000;

export const agentReportText = (report: DeviceAgentReport): string => {
  const lines = [
    report.outcome === "completed"
      ? "[Agent completed]"
      : report.outcome === "canceled"
        ? "[Task canceled]"
        : "[Task failed]",
  ];
  if (report.description) lines.push(`description: ${report.description}`);
  if (report.threadId) lines.push(`thread_id: ${report.threadId}`);
  lines.push(`status: ${report.outcome}`);
  if (report.outcome === "completed") {
    lines.push(
      `result: ${boundParentAgentReport(report.text || "The agent completed without a report.", report.threadId)}`,
    );
  } else {
    const error =
      report.text || (report.outcome === "canceled" ? "The agent was canceled." : "The agent failed.");
    lines.push(
      `error: ${
        error.length <= MAX_REPORT_ERROR_CHARS
          ? error
          : `${error.slice(0, MAX_REPORT_ERROR_CHARS)}\n[truncated ${error.length - MAX_REPORT_ERROR_CHARS} chars]`
      }`,
    );
  }
  return lines.join("\n");
};

export const createAgentReportInbox = (options: AgentReportInboxOptions) => {
  let stopped = true;
  let epoch = 0;
  let unsubscribe: (() => void) | null = null;
  let restartCancel: (() => void) | null = null;
  const inFlight = new Set<string>();
  const retries = new Map<string, () => void>();
  const attempts = new Map<string, number>();
  const settled = new Set<string>();
  let restartAttempts = 0;

  const giveUp = (reportId: string) => {
    attempts.delete(reportId);
    settled.add(reportId);
    if (settled.size > SETTLED_KEPT) settled.delete(settled.values().next().value!);
  };

  const clearRetries = () => {
    for (const cancel of retries.values()) cancel();
    retries.clear();
  };

  const deliver = async (
    report: DeviceAgentReport,
    startEpoch: number,
  ): Promise<void> => {
    if (
      stopped ||
      startEpoch !== epoch ||
      inFlight.has(report.reportId) ||
      settled.has(report.reportId) ||
      retries.has(report.reportId)
    )
      return;
    inFlight.add(report.reportId);
    try {
      const delivered = await options.deliver(
        report.kind === "note"
          ? { conversationId: report.conversationId, requestId: report.reportId, text: report.text, untilPlaced: true }
          : {
              conversationId: report.conversationId,
              requestId: `agent-report:${report.reportId}`,
              untilPlaced: true,
              text: agentReportText(report),
              agentReport: {
                threadId: report.threadId,
                attemptGeneration: report.attemptGeneration,
                outcome: report.outcome,
                ...(report.description ? { description: report.description } : {}),
              },
            },
      ).then(
        () => true,
        (error: unknown) => {
          if (!isConversationGone(error)) throw error;
          if (!attempts.has(report.reportId)) console.warn("[agent-report-inbox] report's conversation is gone for this account; dropping it", report.reportId);
          return false;
        },
      );
      if (stopped || startEpoch !== epoch) return;
      try {
        await options.acknowledge({
          deviceId: options.deviceId,
          ownerGeneration: report.ownerGeneration,
          reportId: report.reportId,
        });
        attempts.delete(report.reportId);
        if (!delivered) giveUp(report.reportId);
      } catch (error) {
        const verdict = deliveryVerdict(error);
        if (verdict !== "gone" && verdict !== "stale" && verdict !== "refused") throw error;
        console.warn(
          `[agent-report-inbox] report acknowledgement ${verdict === "gone" ? "is no longer held for this device" : "refused"}; not retrying`,
          report.reportId,
          error instanceof Error ? error.message : error,
        );
        giveUp(report.reportId);
      }
    } catch (error) {
      if (isBrainElsewhere(error)) {
        attempts.delete(report.reportId);
        return;
      }
      const attempt = (attempts.get(report.reportId) ?? 0) + 1;
      attempts.set(report.reportId, attempt);
      const delayMs = backoff(attempt, RETRY_MS, RETRY_MAX_MS);
      console.warn(
        `[agent-report-inbox] delivery will retry in ${Math.round(delayMs / 1000)}s`,
        report.reportId,
        error instanceof Error ? error.message : error,
      );
      if (!stopped && startEpoch === epoch && !retries.has(report.reportId)) {
        retries.set(
          report.reportId,
          forkDelayedCall(delayMs, () => {
            retries.delete(report.reportId);
            void deliver(report, startEpoch);
          }),
        );
      }
    } finally {
      inFlight.delete(report.reportId);
    }
  };

  const restartLater = (startEpoch: number) => {
    restartCancel?.();
    restartAttempts += 1;
    restartCancel = forkDelayedCall(backoff(restartAttempts, RETRY_MS, RETRY_MAX_MS), () => {
      restartCancel = null;
      if (startEpoch === epoch) start();
    });
  };

  const start = () => {
    if (options.canStart?.() === false) {
      stop();
      return;
    }
    stop();
    stopped = false;
    const startEpoch = ++epoch;
    void options
      .getOwnerGeneration()
      .then(async (value) => {
        const ownerGeneration = value.trim();
        if (stopped || startEpoch !== epoch || !ownerGeneration) return;
        unsubscribe = options.watchReports(
          { deviceId: options.deviceId, ownerGeneration },
          (rows) => {
            if (stopped || startEpoch !== epoch || !Array.isArray(rows)) return;
            restartAttempts = 0;
            for (const row of rows) {
              const report = parseReport(row);
              if (report?.ownerGeneration === ownerGeneration) {
                void deliver(report, startEpoch);
              }
            }
          },
          () => {
            if (startEpoch !== epoch) return;
            unsubscribe?.();
            unsubscribe = null;
            restartLater(startEpoch);
          },
        );
      })
      .catch(() => {
        if (startEpoch !== epoch) return;
        restartLater(startEpoch);
      });
  };

  const stop = () => {
    stopped = true;
    epoch += 1;
    unsubscribe?.();
    unsubscribe = null;
    restartCancel?.();
    restartCancel = null;
    clearRetries();
    attempts.clear();
    settled.clear();
  };

  return { start, stop };
};
