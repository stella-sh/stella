import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import type { ActionCardResult } from "@stella/contracts/action-cards";
import {
  parseActionCardResultToolResult,
  parseActionCardToolResult,
  parseAskUserToolResult,
  type UserAskRecord,
} from "@stella/contracts/user-ask-deck";
import type { EventRecord } from "@/features/chat/lib/event-transforms";

type ToolResultPayload = {
  toolName?: unknown;
  agentType?: unknown;
  result?: unknown;
  resultPreview?: unknown;
  requestId?: unknown;
  error?: unknown;
};

const askPayload = (event: EventRecord): ToolResultPayload | null => {
  if (!event || event.type !== "tool_result") return null;
  const payload = event.payload as ToolResultPayload | undefined;
  if (!payload || (payload.toolName !== "ask_user" && payload.toolName !== "request_secure_input")) return null;
  if (typeof payload.error === "string" && payload.error) return null;
  return payload;
};

export const deriveTurnAskRecords = (
  events: readonly EventRecord[],
): UserAskRecord[] => {
  const records: UserAskRecord[] = [];
  for (const event of events) {
    const payload = askPayload(event);
    if (!payload) continue;
    const toolCallId = typeof payload.requestId === "string" ? payload.requestId : undefined;
    // A card is the user's own yes, so its record stays in the chat whichever task asked.
    const card = parseActionCardToolResult(payload.result) ?? parseActionCardToolResult(payload.resultPreview);
    if (card) {
      records.push({ id: event._id, ...(toolCallId ? { toolCallId } : {}), createdAt: event.timestamp, defaulted: false, answers: [], card });
      continue;
    }
    if (typeof payload.agentType === "string" && payload.agentType !== AGENT_IDS.ORCHESTRATOR) continue;
    const parsed = parseAskUserToolResult(payload.result) ?? parseAskUserToolResult(payload.resultPreview);
    if (!parsed) continue;
    records.push({
      id: event._id,
      ...(toolCallId ? { toolCallId } : {}),
      createdAt: event.timestamp,
      defaulted: parsed.defaulted,
      answers: parsed.answers,
    });
  }
  return records;
};

/** Card results (paid, sent, …) reported by ask_user card_result calls in these events. */
export const deriveActionCardResults = (events: readonly EventRecord[]): Array<readonly [string, ActionCardResult]> => {
  const found: Array<readonly [string, ActionCardResult]> = [];
  for (const event of events) {
    const payload = askPayload(event);
    if (!payload) continue;
    const entry = parseActionCardResultToolResult(payload.result) ?? parseActionCardResultToolResult(payload.resultPreview);
    if (entry) found.push(entry);
  }
  return found;
};
