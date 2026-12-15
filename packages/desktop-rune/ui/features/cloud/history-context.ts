import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import { journalUserMessage } from "@stella/contracts/journal-user-message";
import { isPiAgentText } from "@stella/contracts/pi-chat";
import { splitMessageReplyRefs } from "@stella/contracts/reply-refs";

// Keep a screen plus scrollback, even when the journal is mostly background work.
// A card may be the only row in an otherwise silent suffix. Never let it, tool
// calls, or an assistant's <no-reply/> stand in for conversation history.
const HISTORY_CONTEXT_ROWS = 24;
const readable = new WeakMap<JournalRecord, boolean>();

function isConversationMessage(record: JournalRecord): boolean {
  if (record.kind !== "message" || record.hidden) return false;
  const known = readable.get(record);
  if (known !== undefined) return known;
  let shown = false;
  if (record.role === "user") {
    const prompt = journalUserMessage(record.payload);
    shown = !prompt.blank && !isPiAgentText(prompt.text);
  } else if (record.role === "assistant") {
    shown = !!splitMessageReplyRefs(record.payload).text.trim();
  }
  readable.set(record, shown);
  return shown;
}

/** Latest safe cut, including the prompt for the first kept reply. */
export function historyContextStart(records: readonly JournalRecord[]): number {
  let needed = HISTORY_CONTEXT_ROWS;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (!isConversationMessage(record) || --needed > 0) continue;
    if (record.kind === "message" && record.role === "user") return i;
    return records.findIndex((r) => r.turnId === record.turnId);
  }
  return 0;
}

/** Last actual conversation entry, not necessarily the last journal entry. */
export function lastConversationIndex(records: readonly JournalRecord[]): number {
  for (let i = records.length - 1; i >= 0; i--) {
    if (isConversationMessage(records[i]!)) return i;
  }
  return -1;
}
