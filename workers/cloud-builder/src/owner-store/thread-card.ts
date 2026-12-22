import type { DormantCard } from "../dormant-index.js";
import type { ThreadRow } from "./domains/agent-threads.js";
import { resultWaitingFor, resultWakers } from "@stella/contracts/agent-waiting";

const columns = [
  "thread_id",
  "conversation_id",
  "origin_conversation_id",
  "parent_thread_id",
  "parent_turn_id",
  "description",
  "placement",
  "agent_type",
  "executor_device_id",
  "origin_device_id",
  "harness",
  "attempt_generation",
  "status",
  "created_at",
  "updated_at",
  "requested_model",
  "hold_reason",
] as const;
export const CARD_COLUMNS = columns.join(",");
export type ThreadCard = Pick<ThreadRow, (typeof columns)[number] | "result_json" | "error_message" | "idle_json">;
export const INLINE = 4096;
export const outcomeBytes = (row: ThreadCard) => {
  const encoder = new TextEncoder();
  return encoder.encode(row.result_json ?? "").length + encoder.encode(row.error_message ?? "").length;
};
// Old clients render finalText directly. Make a preview unmistakable even
// without the new field. Nothing on a delivery or storage path uses this.
export const preview = (row: ThreadCard) => {
  const notice = "[Report shortened. Open this helper's thread for the full report.]";
  const shorten = (s: string) => `${s.slice(0, 240).trimEnd()}...\n\n${notice}`;
  if (row.error_message) row.error_message = shorten(row.error_message);
  if (row.result_json) {
    let text = row.result_json;
    try {
      const parsed = JSON.parse(text) as { finalText?: unknown } | null;
      text = typeof parsed?.finalText === "string" ? parsed.finalText : "";
    } catch {
      /* Legacy plain text. */
    }
    const waitingFor = resultWaitingFor(row.result_json);
    const wakers = waitingFor ? resultWakers(row.result_json) : undefined;
    row.result_json = JSON.stringify({
      finalText: text ? shorten(text) : notice,
      ...(waitingFor ? { waitingFor: waitingFor.slice(0, 200), ...(wakers ? { wakers } : {}) } : {}),
    });
  }
};
export const directoryOnly = (row: ThreadCard) => {
  const waitingFor = resultWaitingFor(row.result_json);
  row.result_json = waitingFor ? JSON.stringify({ waitingFor, wakers: resultWakers(row.result_json) }) : null;
  row.error_message = null;
};
export const dormantCard = (thread: ThreadRow): DormantCard => {
  const row = Object.fromEntries(columns.map((key) => [key, thread[key]])) as ThreadCard;
  row.result_json = thread.result_json;
  row.error_message = thread.error_message;
  const bytes = outcomeBytes(row);
  if (bytes > INLINE) preview(row);
  return { text: JSON.stringify(row), parent: row.parent_thread_id, bytes };
};
