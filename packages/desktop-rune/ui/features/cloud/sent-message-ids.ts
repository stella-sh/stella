import type { JournalMessageRecord } from "@stella/contracts/conversation-protocol";

// A message sent from this client shows first as a pending row keyed by the client's id. The
// journal records it under the id the server gave it (the placement dispatch id, `dsp:…`), so
// without this the chat would drop the pending row and insert a new one: the bubble remounts and
// plays its entrance again. A recorded message therefore shows under the id it was sent with: the
// one this window learned when the send was taken (`aliasSentMessageId`), else the sender's own id
// that the record carries (`originUserMessageId`), so it keeps that id after a restart and in
// every window.
const clientIdByJournalId = new Map<string, string>();
let sentMessageIdsRevision = 0;

export const sentMessageIdsVersion = (): number => sentMessageIdsRevision;

export const journalUserMessageId = (record: JournalMessageRecord): string =>
  record.clientMsgId ?? `cloud:${record.turnId}:message:${record.seq}`;

/** The message this window sent as `clientId` is recorded as `journalId`: it keeps showing as `clientId`. */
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

/** The event id of a journal user message: the id its sender showed it under. */
export const userMessageEventId = (record: JournalMessageRecord): string => {
  const journalId = journalUserMessageId(record);
  return clientIdByJournalId.get(journalId) ?? originId(record) ?? journalId;
};
