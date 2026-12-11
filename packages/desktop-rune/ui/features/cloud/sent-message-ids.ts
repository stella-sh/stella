import type { JournalMessageRecord } from "@stella/contracts/conversation-protocol";

const clientIdByJournalId = new Map<string, string>();
let sentMessageIdsRevision = 0;

export const sentMessageIdsVersion = (): number => sentMessageIdsRevision;

export const journalUserMessageId = (record: JournalMessageRecord): string =>
  record.clientMsgId ?? `cloud:${record.turnId}:message:${record.seq}`;

export const aliasSentMessageId = (journalId: string, clientId: string): void => {
  if (journalId === clientId || clientIdByJournalId.get(journalId) === clientId) return;
  clientIdByJournalId.set(journalId, clientId);
  sentMessageIdsRevision += 1;
};

export const rememberSentMessageId = (
  record: JournalMessageRecord,
  clientMsgId: string,
): void => aliasSentMessageId(journalUserMessageId(record), clientMsgId);

const originId = (record: JournalMessageRecord): string | undefined => {
  const origin = (record.payload as { originUserMessageId?: unknown } | undefined)?.originUserMessageId;
  return typeof origin === "string" && origin.length > 0 ? origin : undefined;
};

export const userMessageEventId = (record: JournalMessageRecord): string => {
  const journalId = journalUserMessageId(record);
  return clientIdByJournalId.get(journalId) ?? originId(record) ?? journalId;
};
