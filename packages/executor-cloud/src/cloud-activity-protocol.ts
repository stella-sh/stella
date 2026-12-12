import type { StepOp, TaskStep, TraceUpdate } from "@stella/contracts/backend/activity";

export const CLOUD_ACTIVITY_PATH = "/api/cloud/activity";

export type CloudTraceRequest = { turnId: string; trace: TraceUpdate };

export type CloudTraceResponse = { ok: true } | { ok: false; error: string };

export type CloudActivityStepsRequest = { turnId: string; ops: StepOp[] };

export type CloudStepsResponse = { ok: true; steps: TaskStep[] } | { ok: false; error: string };

// Turn history uses a separate endpoint from the task checklist.
export const CLOUD_STEPS_PATH = "/api/cloud/steps";

export const stepKey = (message: { ordinal: number; role: string; payloadJson: string }): string => {
  if (message.ordinal === 0 && message.role === "user") return "0";
  try {
    const payload = JSON.parse(message.payloadJson) as { responseId?: unknown; toolCallId?: unknown; timestamp?: unknown };
    if (message.role === "user" && typeof payload.timestamp === "number") {
      return `u:${payload.timestamp}:${stepHash(message.payloadJson)}`;
    }
    if (message.role === "assistant" && typeof payload.responseId === "string" && payload.responseId) {
      return `a:${payload.responseId}`;
    }
    if (message.role === "toolResult" && typeof payload.toolCallId === "string" && payload.toolCallId) {
      return `r:${payload.toolCallId}`;
    }
  } catch {
    // Keyed by its ordinal below.
  }
  return `${message.ordinal}`;
};

export const trimmedTurnNote = (dropped: number): string =>
  `[${dropped} earlier messages of this long turn were left out of its history to fit.]`;
export const TRIMMED_TURN_NOTE = /^\[\d+ earlier messages of this long turn were left out of its history to fit\.\]$/;

export const stepHash = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
};

export type CloudStepsRequest = {
  conversationId: string;
  turnId: string;
  messages: Array<{ ordinal: number; role: string; payloadJson: string }>;
};
