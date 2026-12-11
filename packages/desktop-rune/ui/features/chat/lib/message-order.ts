import {
  keepRepliesBelowQueuedRows,
  placeUnrecordedRows,
  type ChatRowPlace,
  type QueuedRowView,
} from "@stella/contracts/chat-placement";
import type { MessageRecord } from "@stella/contracts/local-chat";

export const assistantOwnerId = (message: MessageRecord): string | undefined => {
  if (message.type !== "assistant_message") return undefined;
  const owner = message.payload?.userMessageId;
  return typeof owner === "string" && owner.length > 0 ? owner : undefined;
};

const keepsItsPlace = (message: MessageRecord): boolean =>
  message.type === "assistant_message" || message.payload?.sendFailed !== undefined;

const placeOf =
  (beforeIds: ReadonlyMap<string, string> | undefined) =>
  (message: MessageRecord): ChatRowPlace => {
    const ownerId = assistantOwnerId(message);
    const sentAfter = message.payload?.sentAfterSequence;
    const beforeId = beforeIds?.get(message._id);
    return {
      id: message._id,
      ...(ownerId ? { ownerId } : {}),
      ...(message.sequence !== undefined ? { sequence: message.sequence } : {}),
      ...(typeof sentAfter === "number" && keepsItsPlace(message)
        ? { afterSequence: sentAfter }
        : {}),
      ...(beforeId ? { beforeId } : {}),
    };
  };

export const placeInConversation = (
  recorded: readonly MessageRecord[],
  unrecorded: readonly MessageRecord[],
  beforeIds?: ReadonlyMap<string, string>,
): MessageRecord[] => placeUnrecordedRows(recorded, unrecorded, placeOf(beforeIds));

export const newestSequence = (messages: readonly MessageRecord[]): number | undefined => {
  let newest: number | undefined;
  for (const { sequence } of messages) {
    if (sequence !== undefined && (newest === undefined || sequence > newest)) newest = sequence;
  }
  return newest;
};

const isShownUserRow = (message: MessageRecord): boolean =>
  message.type === "user_message" &&
  (message.payload?.metadata as { ui?: { visibility?: unknown } } | undefined)?.ui?.visibility !== "hidden";

const entryNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;

const queuedRowView = (message: MessageRecord): QueuedRowView => {
  if (message.type === "assistant_message") {
    const entry = entryNumber(message.payload?.piEntry);
    return { kind: "reply", ...(entry !== undefined ? { entry } : {}), ...(message.sequence !== undefined ? { sequence: message.sequence } : {}) };
  }
  if (!isShownUserRow(message)) return { kind: "other" };
  const entry = entryNumber(message.payload?.sentAfterEntry);
  const sequence = entryNumber(message.payload?.sentAfterSequence);
  if (entry !== undefined) return { kind: "message", sentAfter: { entry, ...(sequence !== undefined ? { sequence } : {}) } };
  return { kind: "message", ...(sequence !== undefined ? { sentAfter: { sequence } } : {}) };
};

/** `keepRepliesBelowQueuedRows` for the chat's records. */
export const keepRepliesBelowQueuedMessages = (messages: MessageRecord[]): MessageRecord[] =>
  keepRepliesBelowQueuedRows(messages, queuedRowView);
