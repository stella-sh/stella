import { Database } from "bun:sqlite";
import { AssistantEntry, ROOT_CONVERSATION_ID, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { messageForSyncedHistory } from "@stella/contracts/inline-views";
import { piJournalUserMessage, piProviderAttachmentPaths, piUserView, type PiUserMessage } from "@stella/contracts/pi-chat";
import { isWelcomeAssistantMessage } from "@stella/contracts/welcome-message";
import { materialize, type Revision } from "./agent-thread-scrub.ts";

/**
 * Which chat of the account a local chat was copied to, and how many of its messages after each batch. The batches are
 * noted before any is handed over; `handedOver` says how many messages were, to which chat, once every batch was.
 */
export type AccountCopy = { to?: string; ends: number[]; handedOver?: { to: string; messages: number } };

const RECORD_MAX_BYTES = 1024 * 1024;

export type CopiedMessage = { role: "user" | "assistant"; payloadJson: string };
type Entry = { kind: string; model?: readonly unknown[]; data?: unknown };

/** What the account gets of an entry, if anything. `whole`: nothing the person sees in it is missing there. */
export const copiedMessage = (entry: Entry): { message?: CopiedMessage; whole: boolean } => {
  const message = entry.model?.[0] as { role?: string; content?: unknown; timestamp?: number } | undefined;
  if (!message || (entry.data as { localOnly?: unknown } | undefined)?.localOnly === true) return { whole: true };
  if (isWelcomeAssistantMessage(message)) return { whole: true };
  if (entry.kind === UserEntry.kind && message.role === "user") {
    const user = message as unknown as PiUserMessage;
    const journaled = piJournalUserMessage(user);
    if (journaled.hidden) return { whole: true };
    const payloadJson = JSON.stringify(journaled.message);
    if (payloadJson.length > RECORD_MAX_BYTES) {
      const { text } = piUserView(user);
      if (!text.trim()) return { whole: false };
      return { message: { role: "user", payloadJson: JSON.stringify({ role: "user", content: text, timestamp: message.timestamp }) }, whole: false };
    }
    return { message: { role: "user", payloadJson }, whole: takesEveryAttachment(user, journaled.message) };
  }
  if (entry.kind === AssistantEntry.kind && message.role === "assistant") {
    const parts = message.content as Array<{ type: string; text?: string }>;
    const whole = parts.every((part) => part.type === "text" || part.type === "thinking" || part.type === "toolCall");
    const content = parts.filter((part) => part.type === "text" && part.text?.trim());
    if (content.length === 0) return { whole };
    const payloadJson = JSON.stringify(messageForSyncedHistory({ ...message, content }));
    if (payloadJson.length > RECORD_MAX_BYTES) return { whole: false };
    return { message: { role: "assistant", payloadJson }, whole };
  }
  return { whole: true };
};

/** Only images go along themselves. Of a file the account gets no more than its name and where it is. */
const takesEveryAttachment = (user: PiUserMessage, copied: Record<string, unknown>): boolean => {
  const imagesIn = (content: unknown) => (Array.isArray(content) ? content.filter((part) => part?.type === "image").length : 0);
  const attached = piUserView(user).display?.attachments ?? [];
  const taken = imagesIn(copied.content);
  return piProviderAttachmentPaths(user).length === 0 && attached.length === taken && imagesIn(user.content) <= taken;
};

/** To read it. Not opened read-only: Apple's SQLite refuses that when the `-wal` beside the file is missing. */
export const openChatFile = (file: string): Database => new Database(file, { readwrite: true, create: false });

/** The latest state of every document of one kind in a chat's file, with the conversation it belongs to. */
export const latestStates = <T>(db: Database, kind: string): Array<{ owner: number; state: T }> =>
  db
    .query<{ id: number; owner: number }, [string, string]>(
      "SELECT id, owner_id AS owner FROM documents WHERE kind IN (?, ?) AND scope_kind = 'conversation' AND retired_at IS NULL",
    )
    .all(kind, JSON.stringify(kind))
    .map(({ id, owner }) => ({
      owner,
      state: (materialize(
        db
          .query<Revision, [number]>("SELECT document_id, seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq")
          .all(id),
      ) ?? {}) as T,
    }));

/**
 * What a local chat's file says about its copy in the account. `whole`: `to` was to get all of it. Not when anything was
 * written in it since, a message or one of its files didn't go along, or an agent worked in it. `handedOver`: and every
 * batch was. Nothing may have the file open.
 */
export type LocalChatCopy = { to?: string; whole: boolean; handedOver: boolean; batches: number; messages: number; lastAt: number };

export const localChatCopy = (file: string): LocalChatCopy => {
  const db = openChatFile(file);
  try {
    const copy = latestStates<AccountCopy>(db, "stella.account-copy").find(({ owner }) => owner === ROOT_CONVERSATION_ID)?.state;
    let whole = !db
      .query(
        `SELECT 1 FROM entries WHERE conversation_id <> ? AND json_extract(record, '$.kind') IN ('${UserEntry.kind}', '${AssistantEntry.kind}', '${ToolResultEntry.kind}')
         UNION ALL SELECT 1 FROM submissions WHERE status = 'queued' LIMIT 1`,
      )
      .get(ROOT_CONVERSATION_ID);
    let messages = 0;
    let lastAt = 0;
    for (const { record } of db
      .query<{ record: string }, [number]>("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id")
      .iterate(ROOT_CONVERSATION_ID)) {
      const entry = JSON.parse(record) as Entry;
      const copied = copiedMessage(entry);
      if (!copied.whole) whole = false;
      if (!copied.message) continue;
      messages += 1;
      lastAt = Math.max(lastAt, (entry.model?.[0] as { timestamp?: number }).timestamp ?? 0);
    }
    return {
      ...(copy?.to ? { to: copy.to } : {}),
      whole: whole && messages > 0 && messages === copy?.ends.at(-1),
      handedOver: copy?.to !== undefined && copy.handedOver?.to === copy.to && copy.handedOver.messages === messages,
      batches: copy?.ends.length ?? 0,
      messages,
      lastAt,
    };
  } finally {
    db.close();
  }
};
