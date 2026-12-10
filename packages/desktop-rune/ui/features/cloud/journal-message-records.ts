import { journalLifecycleEvent } from "./journal-activity-files";
import { sentMessageIdsVersion, userMessageEventId } from "./sent-message-ids";
import type {
  Attachment,
  EventRecord,
  MessageRecord,
} from "@stella/contracts/local-chat";
import { piEntryOf } from "@stella/contracts/pi-chat";
import { reminderMarkOf } from "@stella/contracts/reminders";
import { welcomeMarkOf } from "@stella/contracts/welcome-message";
import { welcomeTextHere } from "@/features/welcome/welcome-text";
import { viewCardQuiet, viewCardToolEvents } from "@stella/contracts/view-card";
import { withoutSafeguardRemoved } from "@stella/contracts/safeguard-block";
import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import { assistantOwnerId, placeInConversation } from "@/features/chat/lib/message-order";
import { groupEventsIntoMessages } from "@/features/chat/lib/group-events-into-messages";
import {
  journalUserMessage,
  type JournalUserMessage,
} from "@stella/contracts/journal-user-message";
import { driveAttachmentRef } from "./drive-attachment-previews";
import {
  messageText,
  type JournalMessageRecord,
  type JournalRecord,
} from "@stella/contracts/conversation-protocol";
import { journalMessageTimestamp, journalTurnOnlyPrompts } from "@stella/contracts/conversation-journal-projection";
import {
  journalWindowStamp,
  nextJournalIndex,
  sameJournalWindow,
  type JournalIndex,
  type JournalWindowStamp,
} from "@stella/contracts/journal-index";
import {
  projectJournal,
  type JournalRowRef,
  type JournalTurnRows,
} from "@stella/contracts/journal-projection";
import type { ReplyRef } from "@stella/contracts/reply-refs";
import { freeAllowanceNoticeText } from "@/features/chat/connect-plan/free-allowance-notice-text";
import { safeguardCardText, turnNoticeText } from "@/features/chat/turn-notice-text";
import { translateNow } from "@/shared/i18n";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const userAttachments = (message: JournalUserMessage): Attachment[] => [
  ...message.inlineImages.map((image) => ({
    url: `data:${image.mimeType};base64,${image.data}`,
    mimeType: image.mimeType,
  })),
  ...message.declaredFiles.map(
    (file): Attachment => ({
      kind: "file",
      ...(file.name ? { name: file.name } : {}),
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      ...(file.size !== undefined ? { size: file.size } : {}),
      ...(file.path ? { path: file.path, url: file.path } : {}),
    }),
  ),
  ...message.drivePaths.map(driveAttachmentRef),
];

const textPayload = (
  record: JournalMessageRecord,
  text: string,
  userMessageId?: string,
  replyRefs?: ReplyRef[],
  followedByToolCall?: boolean,
): Record<string, unknown> => {
  const voiceSession = asRecord(record.payload.voiceSession);
  const reminder = asRecord(record.payload.reminder);
  const displayContext =
    record.role === "user"
      ? journalUserMessage(record.payload).displayContext
      : undefined;
  const metadata = {
    ...(record.hidden ? { ui: { visibility: "hidden" as const } } : {}),
    ...(displayContext ? { context: displayContext } : {}),
    ...(voiceSession ? { voiceSession } : {}),
    ...(reminder ? { reminder } : {}),
    ...((replyRefs && replyRefs.length > 0) || followedByToolCall
      ? {
          runtime: {
            ...(replyRefs && replyRefs.length > 0 ? { replyRefs } : {}),
            ...(followedByToolCall ? { followedByToolCall: true } : {}),
          },
        }
      : {}),
  };
  return {
    text,
    ...(record.role === "user" && typeof record.payload.originUserMessageId === "string"
      ? { originUserMessageId: record.payload.originUserMessageId } : {}),
    ...(userMessageId ? { userMessageId } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(typeof record.payload.source === "string"
      ? { source: record.payload.source }
      : {}),
    ...(asRecord(record.payload.usage) ? { usage: record.payload.usage } : {}),
    ...(record.role === "assistant" && piEntryOf(record.payload) !== undefined
      ? { piEntry: piEntryOf(record.payload) }
      : {}),
    ...(record.role === "user" && typeof record.payload.sentAfterEntry === "number"
      ? { sentAfterEntry: record.payload.sentAfterEntry }
      : {}),
    ...(record.role === "user" && Number.isSafeInteger(record.payload.sentAfterSeq)
      ? { sentAfterSequence: record.payload.sentAfterSeq }
      : {}),
  };
};

const messageEventId = (record: JournalMessageRecord): string =>
  record.role === "user" ? userMessageEventId(record) : `cloud:${record.turnId}:message:${record.seq}`;

const replyRefOf = (ref: JournalRowRef): ReplyRef =>
  ref.kind === "agent"
    ? ref
    : { kind: "message", sequence: ref.sequence, id: messageEventId(ref.record), role: ref.role, preview: ref.preview };

const turnMessages = ({ turnId, rows }: JournalTurnRows): MessageRecord[] => {
  const events: EventRecord[] = [];
  let userMessageId: string | undefined;
  let viewRowOpened = false;
  for (const row of rows) {
    switch (row.kind) {
      case "lifecycle":
        events.push(journalLifecycleEvent(row.record)!);
        break;
      case "reminder":
        events.push({
          _id: `cloud:${turnId}:reminder:${row.record.seq}`,
          timestamp: row.record.createdAtMs,
          sequence: row.record.seq,
          type: "assistant_message",
          payload: { text: row.card.text, metadata: { reminder: reminderMarkOf(row.card) } },
        });
        break;
      case "welcome":
        events.push({
          _id: `cloud:${turnId}:welcome:${row.record.seq}`,
          timestamp: row.record.createdAtMs,
          sequence: row.record.seq,
          type: "assistant_message",
          payload: { text: welcomeTextHere(welcomeMarkOf(row.card)), metadata: { welcome: welcomeMarkOf(row.card) } },
        });
        break;
      case "schedule-notice":
        events.push({
          _id: `cloud:${turnId}:schedule-notice:${row.record.seq}`,
          timestamp: row.record.createdAtMs,
          sequence: row.record.seq,
          type: "assistant_message",
          payload: { text: "", metadata: { scheduleNotice: row.card } },
        });
        break;
      case "view": {
        const { record, card } = row;
        if (!viewRowOpened) {
          viewRowOpened = true;
          events.push({
            _id: `cloud:${turnId}:view:${record.seq}`,
            timestamp: record.createdAtMs,
            sequence: record.seq,
            type: "assistant_message",
            payload: {
              text: "",
              source: "view-card",
              ...(userMessageId ? { userMessageId } : {}),
              ...(viewCardQuiet(card) ? { metadata: { ui: { visibility: "hidden" } } } : {}),
            },
          });
        }
        const requestId = `cloud:${turnId}:view-call:${record.seq}`;
        const { call, result } = viewCardToolEvents(card);
        events.push({
          _id: `cloud:${turnId}:view-request:${record.seq}`,
          timestamp: record.createdAtMs,
          type: "tool_request",
          requestId,
          payload: call,
        });
        events.push({
          _id: `cloud:${turnId}:view-result:${record.seq}`,
          timestamp: record.createdAtMs,
          type: "tool_result",
          requestId,
          payload: { ...result, result: result.details, ...result.details },
        });
        break;
      }
      case "safeguard":
        events.push({
          _id: `cloud:${turnId}:safeguard:${row.record.seq}`,
          timestamp: row.record.createdAtMs,
          sequence: row.record.seq,
          type: "assistant_message",
          payload: { text: safeguardCardText(row.record.kind === "card" ? row.record.card : undefined, row.label), source: "cloud-turn-notice" },
        });
        break;
      case "user": {
        const { record, message } = row;
        userMessageId = userMessageEventId(record);
        const attachments = userAttachments(message);
        events.push({
          _id: userMessageId,
          timestamp: row.at,
          sequence: record.seq,
          type: "user_message",
          payload: {
            ...textPayload(!row.shown && !record.hidden ? { ...record, hidden: true } : record, message.text),
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(row.reaction ? { reaction: row.reaction } : {}),
            ...(row.continuesRun ? { continuesRun: true } : {}),
          },
        });
        break;
      }
      case "wake": {
        const { record, outcome, threadId, description } = row.wake;
        const base = { agentId: threadId, ...(description ? { description } : {}) };
        const timestamp = journalMessageTimestamp(record);
        events.push(
          outcome.kind === "completed"
            ? {
                _id: `cloud:${turnId}:wake:${record.seq}:agent-completed`,
                timestamp,
                type: "agent-completed",
                payload: { ...base, result: outcome.body },
              }
            : {
                _id: `cloud:${turnId}:wake:${record.seq}:agent-${outcome.kind}`,
                timestamp,
                type: outcome.kind === "failed" ? "agent-failed" : "agent-canceled",
                payload: { ...base, ...(outcome.body ? { error: outcome.body } : {}) },
              },
        );
        break;
      }
      case "reply": {
        if (row.quiet) break;
        const { record } = row;
        if (row.text) {
          events.push({
            _id: `cloud:${turnId}:message:${record.seq}`,
            timestamp: row.at,
            sequence: record.seq,
            type: "assistant_message",
            payload: textPayload(record, row.text, userMessageId, row.refs.map(replyRefOf), row.followedByToolCall),
          });
        }
        for (const call of row.calls) {
          events.push({
            _id: `cloud:${turnId}:tool-request:${record.seq}:${call.index}`,
            timestamp: row.at + call.index + 1,
            type: "tool_request",
            requestId: call.id,
            payload: { toolName: call.name, ...(call.args ? { args: call.args } : {}) },
          });
        }
        break;
      }
      case "result": {
        if (row.quiet) break;
        const { record } = row;
        const resultText = messageText(record.payload);
        const details = asRecord(record.payload.details);
        events.push({
          _id:
            typeof record.payload.shownIn === "string"
              ? `cloud:${turnId}:tool-result:${record.seq}:${row.callId}`
              : `cloud:${turnId}:tool-result:${record.seq}`,
          timestamp: row.at,
          type: "tool_result",
          requestId: row.callId,
          payload: {
            toolName: row.toolName,
            agentType: "orchestrator",
            result: details ?? resultText,
            resultPreview: resultText,
            ...(details ?? {}),
            ...(record.payload.isError === true ? { error: resultText || translateNow("cloudActivity.toolFailed") } : {}),
          },
        });
        if (row.spawn) {
          events.push({
            _id: `cloud:${turnId}:tool-result:${record.seq}:agent-started`,
            timestamp: row.spawn.at,
            type: "agent-started",
            payload: { agentId: row.spawn.threadId, description: row.spawn.description, agentType: "general" },
          });
        }
        break;
      }
      case "notice":
        events.push({
          _id: `cloud:${turnId}:notice:${row.record.seq}`,
          timestamp: row.record.createdAtMs,
          sequence: row.record.seq,
          type: "assistant_message",
          payload: {
            text: turnNoticeText(row.record.notice),
            ...(userMessageId ? { userMessageId } : {}),
            source: "cloud-turn-notice",
          },
        });
        break;
      case "files":
        break;
    }
  }
  return groupEventsIntoMessages(events, continuesRun);
};

const continuesRun = (message: { type: string; payload?: Record<string, unknown> }): boolean =>
  message.type === "user_message" && message.payload?.continuesRun === true;

const continuedRows = new WeakMap<MessageRecord, MessageRecord>();

const asContinuing = (message: MessageRecord): MessageRecord => {
  if (continuesRun(message)) return message;
  let marked = continuedRows.get(message);
  if (!marked) {
    marked = { ...message, payload: { ...message.payload, continuesRun: true } };
    continuedRows.set(message, marked);
  }
  return marked;
};

const isVisibleReply = (message: MessageRecord): boolean =>
  message.type === "assistant_message" && !isUiHiddenChatMessagePayload(message.payload ?? null);

const unshownToolsAt = (messages: readonly MessageRecord[]): number => {
  const at = messages.findLastIndex((message) => message.type === "user_message");
  if (at < 0 || messages[at]!.toolEvents.length === 0) return -1;
  return messages.slice(at + 1).some(isVisibleReply) ? -1 : at;
};

const withToolEvents = new WeakMap<MessageRecord, { tools: readonly EventRecord[]; message: MessageRecord }>();

const withTools = (message: MessageRecord, tools: readonly EventRecord[], before: boolean): MessageRecord => {
  const kept = withToolEvents.get(message);
  if (kept?.tools === tools) return kept.message;
  const next: MessageRecord = {
    ...message,
    toolEvents: before ? [...tools, ...message.toolEvents] : [...tools],
  };
  withToolEvents.set(message, { tools, message: next });
  return next;
};

const NO_TOOLS: readonly EventRecord[] = [];

type RunLink = { runningOn: boolean; carried: readonly EventRecord[] | undefined };

type LinkedTurns = {
  turns: readonly JournalTurnRows[];
  raw: MessageRecord[][];
  linked: MessageRecord[][];
  entering: RunLink[];
  prompts: boolean[];
  offsets: number[];
  messages: MessageRecord[];
};

const hasPrompt = (messages: readonly MessageRecord[]): boolean =>
  messages.some((message) => message.type === "user_message");

const linkContinuedRuns = (
  turns: readonly JournalTurnRows[],
  raw: readonly MessageRecord[][],
  prompts: readonly boolean[],
  from: number,
  entering: RunLink,
  linked: MessageRecord[][],
  enteringAt: RunLink[],
): void => {
  const laterPrompt = new Array<boolean>(turns.length);
  for (let index = turns.length - 1, later = false; index >= from; index -= 1) {
    laterPrompt[index] = later;
    later ||= prompts[index]!;
  }
  let runningOn = entering.runningOn;
  let carried = entering.carried;
  for (let index = from; index < turns.length; index += 1) {
    enteringAt[index] = { runningOn, carried };
    let turn = raw[index]!;
    const prompt = turn.findIndex((message) => message.type === "user_message");
    if (prompt < 0) {
      linked[index] = turn;
      continue;
    }
    if (runningOn) {
      turn = turn.map((message, at) => (at === prompt ? asContinuing(message) : message));
      if (carried) {
        const reply = turn.findIndex((message, at) => at > prompt && isVisibleReply(message));
        const target = reply >= 0 ? reply : turn.findLastIndex((message) => message.type === "user_message");
        turn = turn.map((message, at) => (at === target ? withTools(message, carried!, true) : message));
      }
    }
    carried = undefined;
    runningOn = turns[index]!.runsOn || (runningOn && journalTurnOnlyPrompts(turns[index]!.turn.records));
    const unshown = runningOn && laterPrompt[index] ? unshownToolsAt(turn) : -1;
    if (unshown >= 0) {
      carried = turn[unshown]!.toolEvents;
      turn = turn.map((message, at) => (at === unshown ? withTools(message, NO_TOOLS, false) : message));
    }
    linked[index] = turn;
  }
  enteringAt[turns.length] = { runningOn, carried };
};

const NOT_RUNNING: RunLink = { runningOn: false, carried: undefined };

const linkTurns = (
  turns: readonly JournalTurnRows[],
  key: string,
  previous: LinkedTurns | null,
): LinkedTurns => {
  const shared = previous ? Math.min(previous.turns.length, turns.length) : 0;
  let same = 0;
  while (same < shared && previous!.turns[same] === turns[same]) same += 1;
  const raw = previous ? previous.raw.slice(0, same) : [];
  const prompts = previous ? previous.prompts.slice(0, same) : [];
  for (let index = same; index < turns.length; index += 1) {
    raw[index] = messagesOf(turns[index]!, key);
    prompts[index] = hasPrompt(raw[index]!);
  }
  let from = same;
  if (previous && same > 0) {
    const promptBefore = previous.prompts.indexOf(true, same) >= 0;
    const promptNow = prompts.indexOf(true, same) >= 0;
    if (promptBefore !== promptNow) {
      const last = prompts.lastIndexOf(true, same - 1);
      from = last >= 0 ? last : 0;
    }
  } else {
    from = 0;
  }
  const linked = previous ? previous.linked.slice(0, from) : [];
  const entering = previous ? previous.entering.slice(0, from) : [];
  linkContinuedRuns(turns, raw, prompts, from, previous && from > 0 ? previous.entering[from]! : NOT_RUNNING, linked, entering);
  const offsets = previous ? previous.offsets.slice(0, from + 1) : [0];
  const messages = previous ? previous.messages.slice(0, offsets[from]) : [];
  for (let index = from; index < turns.length; index += 1) {
    for (const message of linked[index]!) messages.push(message);
    offsets[index + 1] = messages.length;
  }
  return { turns, raw, linked, entering, prompts, offsets, messages };
};

const mappingKey = (): string => `${sentMessageIdsVersion()}\n${freeAllowanceNoticeText("[stella/free_allowance]")}`;

const mapped = new WeakMap<JournalTurnRows, { key: string; messages: MessageRecord[] }>();

const messagesOf = (turn: JournalTurnRows, key: string): MessageRecord[] => {
  const cached = mapped.get(turn);
  if (cached?.key === key) return cached.messages;
  const messages = turnMessages(turn);
  mapped.set(turn, { key, messages });
  return messages;
};

export const createJournalMessageProjection = (): ((
  journaled: readonly JournalRecord[],
  hasOlder?: boolean,
) => MessageRecord[]) => {
  let index: JournalIndex | null = null;
  let last: {
    journaled: readonly JournalRecord[];
    stamp: JournalWindowStamp;
    hasOlder: boolean;
    key: string;
    messages: MessageRecord[];
  } | null = null;
  let linkedTurns: LinkedTurns | null = null;
  let linkedKey = "";
  return (journaled, hasOlder = false) => {
    if (!Array.isArray(journaled)) return [];
    const key = mappingKey();
    if (
      last?.journaled === journaled &&
      sameJournalWindow(last.stamp, journaled) &&
      last.hasOlder === hasOlder &&
      last.key === key
    ) {
      return last.messages;
    }
    index = nextJournalIndex(index, withoutSafeguardRemoved(journaled));
    const turns = projectJournal(index, { hasOlder });
    linkedTurns = linkTurns(turns, key, linkedKey === key ? linkedTurns : null);
    linkedKey = key;
    const messages = linkedTurns.messages.slice();
    last = { journaled, stamp: journalWindowStamp(journaled), hasOlder, key, messages };
    return messages;
  };
};

export const journalRecordsToMessageRecords = (
  journaled: readonly JournalRecord[],
): MessageRecord[] => createJournalMessageProjection()(journaled);

const activeUsers = new WeakMap<
  readonly JournalRecord[],
  { version: number; stamp: JournalWindowStamp; ids: Set<string> }
>();

export const activeCloudUserMessageIds = (
  records: readonly JournalRecord[],
): Set<string> => {
  if (!Array.isArray(records)) return new Set();
  const version = sentMessageIdsVersion();
  const cached = activeUsers.get(records);
  if (cached?.version === version && sameJournalWindow(cached.stamp, records)) return cached.ids;
  const turns = new Map<string, { phase: string | null; user: JournalMessageRecord | null }>();
  for (const record of records) {
    if (record.kind !== "turn" && !(record.kind === "message" && record.role === "user")) continue;
    let turn = turns.get(record.turnId);
    if (!turn) turns.set(record.turnId, (turn = { phase: null, user: null }));
    if (record.kind === "turn") turn.phase = record.phase;
    else turn.user = record;
  }
  const ids = new Set<string>();
  for (const turn of turns.values()) {
    if (turn.phase === "started" && turn.user) ids.add(userMessageEventId(turn.user));
  }
  activeUsers.set(records, { version, stamp: journalWindowStamp(records), ids });
  return ids;
};

export const withoutSequence = ({
  sequence: _otherLogSequence,
  ...message
}: MessageRecord): MessageRecord => message;
export const mergeCanonicalMessagesWithLocalCache = (
  canonical: readonly MessageRecord[],
  local: readonly MessageRecord[],
  activeUserMessageIds: ReadonlySet<string> = new Set(),
): MessageRecord[] => {
  if (local.length === 0) return canonical as MessageRecord[];

  const canonicalIds = new Set(canonical.map((message) => message._id));
  const canonicalAssistantCounts = new Map<string, number>();
  for (const message of canonical) {
    const owner = assistantOwnerId(message);
    if (!owner) continue;
    canonicalAssistantCounts.set(
      owner,
      (canonicalAssistantCounts.get(owner) ?? 0) + 1,
    );
  }

  const localAssistantOrdinals = new Map<string, number>();
  const unacknowledged = local.filter((message) => {
    if (canonicalIds.has(message._id)) return false;
    const owner = assistantOwnerId(message);
    if (message.payload?.source === "cloud-sync-error") {
      return owner !== undefined && canonicalIds.has(owner);
    }
    if (!owner) return activeUserMessageIds.has(message._id);
    if (!activeUserMessageIds.has(owner)) return false;
    const ordinal = (localAssistantOrdinals.get(owner) ?? 0) + 1;
    localAssistantOrdinals.set(owner, ordinal);
    return ordinal > (canonicalAssistantCounts.get(owner) ?? 0);
  });

  return placeInConversation(canonical, unacknowledged.map(withoutSequence));
};
