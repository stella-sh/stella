import { journalLifecycleEvent } from "./journal-activity-files";
import { sentMessageIdsVersion, userMessageEventId } from "./sent-message-ids";
import type {
  Attachment,
  EventRecord,
  MessageRecord,
} from "@stella/contracts/local-chat";
import { isPiAgentText, isPiAskFirstText, piEntryOf } from "@stella/contracts/pi-chat";
import { parseReminderCard, reminderMarkOf } from "@stella/contracts/reminders";
import { parseWelcomeCard, welcomeMarkOf, welcomeText } from "@stella/contracts/welcome-message";
import { parseScheduleNoticeCard } from "@stella/contracts/schedule-notice";
import { parseEmailCard } from "@stella/contracts/email-card";
import { parseViewCard, viewCardQuiet, viewCardToolEvents } from "@stella/contracts/view-card";
import {
  parseSafeguardCard,
  safeguardCardLabel,
  withoutSafeguardRemoved,
} from "@stella/contracts/safeguard-block";
import {
  createJournalAgentsFold,
  journalAgents,
  journalRecordTouchesAgents,
  type JournalAgent,
} from "@stella/contracts/agent-titles";
import { withCodeShownCalls } from "@stella/contracts/code-nested-tools";
import {
  agentToolResultThreadId,
  bareToolName,
} from "@stella/contracts/conversation-agent-activity";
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
import {
  journalMessageTimestamp,
  journalRecordReactions,
  journalTerminalNotice,
  journalMirroredWake,
  journalTurnSeq,
} from "@stella/contracts/conversation-journal-projection";
import { journalUserReactions, resolveJournalReplyRefs } from "@stella/contracts/conversation-journal-projection-phone";
import {
  splitMessageReplyRefs,
  type MessageReaction,
  type ReplyRef,
} from "@stella/contracts/reply-refs";
import { stellaLimitNoticeOfTurn } from "@stella/contracts/stella-usage-limit";
import { freeAllowanceNoticeText } from "@/features/chat/connect-plan/free-allowance-notice-text";

const userEventId = userMessageEventId;

const lifecycleAgentIdsOnTurn = (
  turnRecords: readonly JournalRecord[],
): Set<string> => {
  const ids = new Set<string>();
  for (const record of turnRecords) {
    if (record.kind === "card" && record.card.type === "agent-lifecycle") {
      ids.add(record.card.event.payload.agentId);
    }
  }
  return ids;
};

const startCardedAgentIds = (
  turns: ReadonlyMap<string, readonly JournalRecord[]>,
): Set<string> => {
  const ids = new Set<string>();
  for (const turnRecords of turns.values()) {
    if (!turnRecords.some((record) => record.kind === "message")) continue;
    for (const record of turnRecords) {
      if (
        record.kind === "card" &&
        record.card.type === "agent-lifecycle" &&
        record.card.event.type === "agent-started"
      ) {
        ids.add(record.card.event.payload.agentId);
      }
    }
  }
  return ids;
};

const spawnResultThreadId = (
  record: JournalMessageRecord,
): string | null =>
  record.role === "toolResult" &&
  typeof record.payload.toolName === "string" &&
  bareToolName(record.payload.toolName) === "spawn_agent"
    ? agentToolResultThreadId(record.payload)
    : null;

const mirroredLifecycleEvents = (
  turnId: string,
  turnRecords: readonly JournalRecord[],
  startCarded: (agentId: string) => boolean,
): { spawns: Map<number, EventRecord>; wake: EventRecord | null } => {
  const cardedOnTurn = lifecycleAgentIdsOnTurn(turnRecords);
  const descriptionsByCall = new Map<string, string>();
  for (const record of turnRecords) {
    if (record.kind !== "message" || record.role !== "assistant") continue;
    for (const block of contentBlocks(record.payload)) {
      if (block.type !== "toolCall" || block.name !== "spawn_agent") continue;
      const description = asRecord(block.arguments)?.description;
      if (typeof block.id === "string" && typeof description === "string") {
        descriptionsByCall.set(block.id, description.trim());
      }
    }
  }
  const spawns = new Map<number, EventRecord>();
  const mirroredWake = journalMirroredWake(turnRecords);
  let wake: EventRecord | null = null;
  if (mirroredWake) {
    const { record, outcome } = mirroredWake;
    const timestamp = journalMessageTimestamp(record);
    const base = {
      agentId: mirroredWake.threadId,
      ...(mirroredWake.description ? { description: mirroredWake.description } : {}),
    };
    wake =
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
            payload: {
              ...base,
              ...(outcome.body ? { error: outcome.body } : {}),
            },
          };
  }
  const prompt = turnRecords.find(
    (record): record is JournalMessageRecord =>
      record.kind === "message" && record.role === "user",
  );
  for (const record of turnRecords) {
    if (record.kind !== "message") continue;
    const timestamp = journalMessageTimestamp(record, prompt);
    if (record.role === "user" && record.hidden) continue;
    const threadId = spawnResultThreadId(record);
    if (!threadId || cardedOnTurn.has(threadId) || startCarded(threadId)) continue;
    const callId =
      typeof record.payload.toolCallId === "string" ? record.payload.toolCallId : "";
    const description =
      descriptionsByCall.get(callId) ??
      (() => {
        const details = asRecord(record.payload.details);
        return typeof details?.description === "string" ? details.description : "";
      })();
    spawns.set(record.seq, {
      _id: `cloud:${turnId}:tool-result:${record.seq}:agent-started`,
      timestamp: timestamp + 1,
      type: "agent-started",
      payload: {
        agentId: threadId,
        description,
        agentType: "general",
      },
    });
  }
  return { spawns, wake };
};

type AgentMessagePayload = Record<string, unknown>;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const contentBlocks = (
  payload: AgentMessagePayload,
): Array<Record<string, unknown>> =>
  Array.isArray(payload.content)
    ? payload.content
        .map(asRecord)
        .filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];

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
  record: Extract<JournalRecord, { kind: "message" }>,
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

type ActiveUsersIncrementalState = {
  prevInput: readonly JournalRecord[];
  len: number;
  first: JournalRecord | undefined;
  last: JournalRecord | undefined;
  sentIdsVersion: number;
  turns: Map<string, { phase: string | null; userMessageId: string | null }>;
  activeIds: Set<string>;
};

const ACTIVE_USERS_LRU_LIMIT = 8;
const activeUsersExactCache = new WeakMap<
  readonly JournalRecord[],
  {
    len: number;
    first: JournalRecord | undefined;
    last: JournalRecord | undefined;
    sentIdsVersion: number;
    result: Set<string>;
  }
>();
const activeUsersLru: ActiveUsersIncrementalState[] = [];

const sharesPrefix = (
  records: readonly JournalRecord[],
  prev: readonly JournalRecord[],
  prevLen: number,
  prevFirst: JournalRecord | undefined,
  prevLast: JournalRecord | undefined,
): boolean => {
  if (prevLen === 0 || records.length <= prevLen) return false;
  if (records[0] !== prevFirst || records[prevLen - 1] !== prevLast) return false;
  for (let i = 1; i < prevLen - 1; i += 1) {
    if (records[i] !== prev[i]) return false;
  }
  return true;
};

export const activeCloudUserMessageIds = (
  records: readonly JournalRecord[],
): Set<string> => {
  if (!Array.isArray(records)) return new Set();
  const len = records.length;
  const first = records[0];
  const last = len > 0 ? records[len - 1] : undefined;
  const sentIdsVer = sentMessageIdsVersion();
  const exact = activeUsersExactCache.get(records);
  if (
    exact &&
    exact.len === len &&
    exact.first === first &&
    exact.last === last &&
    exact.sentIdsVersion === sentIdsVer
  ) {
    return exact.result;
  }

  for (let idx = activeUsersLru.length - 1; idx >= 0; idx -= 1) {
    const state = activeUsersLru[idx]!;
    if (
      state.sentIdsVersion !== sentIdsVer ||
      !sharesPrefix(records, state.prevInput, state.len, state.first, state.last)
    ) {
      continue;
    }
    let activeChanged = false;
    let nextActive = state.activeIds;
    const ensureMutableActive = () => {
      if (!activeChanged) {
        nextActive = new Set(state.activeIds);
        activeChanged = true;
      }
      return nextActive;
    };
    for (let i = state.len; i < len; i += 1) {
      const record = records[i]!;
      if (record.kind !== "turn" && !(record.kind === "message" && record.role === "user")) {
        continue;
      }
      let turn = state.turns.get(record.turnId);
      const wasActive =
        turn !== undefined && turn.phase === "started" && turn.userMessageId !== null;
      const oldUserId = turn?.userMessageId ?? null;
      if (!turn) {
        turn = { phase: null, userMessageId: null };
        state.turns.set(record.turnId, turn);
      }
      if (record.kind === "turn") turn.phase = record.phase;
      else if (record.kind === "message" && record.role === "user") {
        turn.userMessageId = userEventId(record);
      }
      const isActive = turn.phase === "started" && turn.userMessageId !== null;
      if (wasActive && (!isActive || oldUserId !== turn.userMessageId)) {
        if (oldUserId !== null) ensureMutableActive().delete(oldUserId);
      }
      if (isActive && turn.userMessageId !== null && (!wasActive || oldUserId !== turn.userMessageId)) {
        ensureMutableActive().add(turn.userMessageId);
      }
    }
    state.prevInput = records;
    state.len = len;
    state.last = last;
    state.activeIds = nextActive;
    if (idx !== activeUsersLru.length - 1) {
      activeUsersLru.splice(idx, 1);
      activeUsersLru.push(state);
    }
    activeUsersExactCache.set(records, {
      len,
      first,
      last,
      sentIdsVersion: sentIdsVer,
      result: nextActive,
    });
    return nextActive;
  }

  const turns = new Map<
    string,
    { phase: string | null; userMessageId: string | null }
  >();
  for (let i = 0; i < len; i += 1) {
    const record = records[i]!;
    if (record.kind !== "turn" && !(record.kind === "message" && record.role === "user")) {
      continue;
    }
    let turn = turns.get(record.turnId);
    if (!turn) {
      turn = { phase: null, userMessageId: null };
      turns.set(record.turnId, turn);
    }
    if (record.kind === "turn") turn.phase = record.phase;
    else if (record.kind === "message" && record.role === "user") {
      turn.userMessageId = userEventId(record);
    }
  }
  const activeIds = new Set<string>();
  for (const turn of turns.values()) {
    if (turn.phase === "started" && turn.userMessageId !== null) {
      activeIds.add(turn.userMessageId);
    }
  }
  activeUsersExactCache.set(records, {
    len,
    first,
    last,
    sentIdsVersion: sentIdsVer,
    result: activeIds,
  });
  if (len > 0) {
    activeUsersLru.push({
      prevInput: records,
      len,
      first,
      last,
      sentIdsVersion: sentIdsVer,
      turns,
      activeIds,
    });
    if (activeUsersLru.length > ACTIVE_USERS_LRU_LIMIT) activeUsersLru.shift();
  }
  return activeIds;
};

const terminalNoticeEvent = (
  turnId: string,
  turnRecords: readonly JournalRecord[],
  userMessageId: string | undefined,
  noticeText: (notice: string) => string,
): EventRecord | null => {
  const terminal = journalTerminalNotice(turnRecords);
  if (!terminal) return null;
  if (stellaLimitNoticeOfTurn(terminal)) return null;
  return {
    _id: `cloud:${turnId}:notice:${terminal.seq}`,
    timestamp: terminal.createdAtMs,
    sequence: terminal.seq,
    type: "assistant_message",
    payload: {
      text: noticeText(terminal.notice),
      ...(userMessageId ? { userMessageId } : {}),
      source: "cloud-turn-notice",
    },
  };
};

/** What a turn's messages read from the rest of the conversation. */
type JournalTurnContext = {
  userMessageId: (record: JournalMessageRecord) => string;
  startCarded: (agentId: string) => boolean;
  reaction: (seq: number) => MessageReaction | undefined;
  recordsBySeq: Pick<ReadonlyMap<number, JournalRecord>, "get">;
  agentTitles: Pick<ReadonlyMap<string, string>, "get">;
  noticeText: (notice: string) => string;
};

type JournalTurnRead =
  | { from: "userMessageId"; record: JournalMessageRecord; value: string }
  | { from: "startCarded"; key: string; value: boolean }
  | { from: "reaction"; key: number; value: MessageReaction | undefined }
  | { from: "record"; key: number; value: JournalRecord | undefined }
  | { from: "title"; key: string; value: string | undefined }
  | { from: "noticeText"; key: string; value: string };

/** The context, noting each answer it gives, so a turn's messages can be kept while every answer still holds. */
const recordingContext = (
  context: JournalTurnContext,
  reads: JournalTurnRead[],
): JournalTurnContext => ({
  userMessageId: (record) => {
    const value = context.userMessageId(record);
    reads.push({ from: "userMessageId", record, value });
    return value;
  },
  startCarded: (key) => {
    const value = context.startCarded(key);
    reads.push({ from: "startCarded", key, value });
    return value;
  },
  reaction: (key) => {
    const value = context.reaction(key);
    reads.push({ from: "reaction", key, value });
    return value;
  },
  recordsBySeq: {
    get: (key) => {
      const value = context.recordsBySeq.get(key);
      reads.push({ from: "record", key, value });
      return value;
    },
  },
  agentTitles: {
    get: (key) => {
      const value = context.agentTitles.get(key);
      reads.push({ from: "title", key, value });
      return value;
    },
  },
  noticeText: (key) => {
    const value = context.noticeText(key);
    reads.push({ from: "noticeText", key, value });
    return value;
  },
});

const projectJournalTurn = (
  turnId: string,
  turnRecords: readonly JournalRecord[],
  context: JournalTurnContext,
): MessageRecord[] => {
  const messageEventId = (record: JournalMessageRecord): string =>
    record.role === "user"
      ? context.userMessageId(record)
      : `cloud:${record.turnId}:message:${record.seq}`;
  const events: EventRecord[] = [];
  let userMessageId: string | undefined;
  let turnUserRecord: JournalMessageRecord | undefined;
  let quiet = false;
  const mirrored = mirroredLifecycleEvents(turnId, turnRecords, context.startCarded);
  const promptAhead = turnRecords.some(
    (record) => record.kind === "message" && record.role === "user",
  );
  const beforePrompt: EventRecord[] = [];
  let viewRowOpened = false;

  for (const record of turnRecords) {
    const lifecycle = journalLifecycleEvent(record);
    if (lifecycle) {
      if (promptAhead && !turnUserRecord) beforePrompt.push(lifecycle);
      else events.push(lifecycle);
      continue;
    }
    const reminder = record.kind === "card" ? parseReminderCard(record.card) : null;
    if (reminder) {
      events.push({
        _id: `cloud:${turnId}:reminder:${record.seq}`,
        timestamp: record.createdAtMs,
        sequence: record.seq,
        type: "assistant_message",
        payload: {
          text: reminder.text,
          metadata: { reminder: reminderMarkOf(reminder) },
        },
      });
      continue;
    }
    const welcome = record.kind === "card" ? parseWelcomeCard(record.card) : null;
    if (welcome) {
      events.push({
        _id: `cloud:${turnId}:welcome:${record.seq}`,
        timestamp: record.createdAtMs,
        sequence: record.seq,
        type: "assistant_message",
        payload: { text: welcomeText(welcomeMarkOf(welcome)), metadata: { welcome: welcomeMarkOf(welcome) } },
      });
      continue;
    }
    const scheduleNotice = record.kind === "card" ? parseScheduleNoticeCard(record.card) : null;
    if (scheduleNotice) {
      events.push({
        _id: `cloud:${turnId}:schedule-notice:${record.seq}`,
        timestamp: record.createdAtMs,
        sequence: record.seq,
        type: "assistant_message",
        payload: { text: "", metadata: { scheduleNotice } },
      });
      continue;
    }
    if (record.kind === "card" && parseEmailCard(record.card)) continue;
    // A view card carries each version as the `view` call and result Stella's own views make, so
    // every surface reads it the same way. A task's versions sit in a hidden message (views and their
    // history still read it): the chat shows the view only where Stella shows it in a reply. A
    // restore is a row of its own, where it happened.
    const viewCard = record.kind === "card" ? parseViewCard(record.card) : null;
    if (viewCard) {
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
            // Of the turn, so its views move under the turn's reply (`moveTurnCardsToReply`).
            ...(userMessageId ? { userMessageId } : {}),
            ...(viewCardQuiet(viewCard) ? { metadata: { ui: { visibility: "hidden" } } } : {}),
          },
        });
      }
      const requestId = `cloud:${turnId}:view-call:${record.seq}`;
      const { call, result } = viewCardToolEvents(viewCard);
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
      continue;
    }
    const safeguard = record.kind === "card" ? parseSafeguardCard(record.card) : null;
    const safeguardLabel = safeguard ? safeguardCardLabel(safeguard) : null;
    if (safeguardLabel) {
      events.push({
        _id: `cloud:${turnId}:safeguard:${record.seq}`,
        timestamp: record.createdAtMs,
        sequence: record.seq,
        type: "assistant_message",
        payload: { text: safeguardLabel, source: "cloud-turn-notice" },
      });
      continue;
    }
    if (record.kind !== "message") continue;
    const timestamp = journalMessageTimestamp(record, turnUserRecord);
    if (record.role === "user") {
      turnUserRecord = record;
      userMessageId = context.userMessageId(record);
      const message = journalUserMessage(record.payload);
      const userText = message.text;
      const attachments = userAttachments(message);
      const blank = message.blank;
      const unshown = blank || isPiAgentText(userText);
      quiet = isPiAskFirstText(userText);
      const reaction = context.reaction(record.seq);
      events.push({
        _id: userMessageId,
        timestamp,
        sequence: record.seq,
        type: "user_message",
        payload: {
          ...textPayload(
            unshown && !record.hidden ? { ...record, hidden: true } : record,
            userText,
          ),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(reaction ? { reaction } : {}),
        },
      });
      if (mirrored.wake) events.push(mirrored.wake);
      events.push(...beforePrompt.splice(0));
      continue;
    }
    if (quiet) continue;

    if (record.role === "assistant") {
      const { text, refs } = splitMessageReplyRefs(record.payload);
      const followedByToolCall =
        record.payload.followedByToolCall === true ||
        contentBlocks(record.payload).some((block) => block.type === "toolCall");
      if (text) {
        events.push({
          _id: `cloud:${turnId}:message:${record.seq}`,
          timestamp,
          sequence: record.seq,
          type: "assistant_message",
          payload: textPayload(
            record,
            text,
            userMessageId,
            resolveJournalReplyRefs({
              raw: refs,
              recordsBySeq: context.recordsBySeq,
              turnUserRecord,
              agentTitles: context.agentTitles,
              messageId: messageEventId,
            }),
            followedByToolCall,
          ),
        });
      }
      for (const [index, block] of contentBlocks(record.payload).entries()) {
        if (block.type !== "toolCall") continue;
        const toolCallId =
          typeof block.id === "string" && block.id
            ? block.id
            : `cloud:${turnId}:tool:${record.seq}:${index}`;
        const toolName =
          typeof block.name === "string" && block.name ? block.name : "tool";
        events.push({
          _id: `cloud:${turnId}:tool-request:${record.seq}:${index}`,
          timestamp: timestamp + index + 1,
          type: "tool_request",
          requestId: toolCallId,
          payload: {
            toolName,
            ...(asRecord(block.arguments)
              ? { args: block.arguments as Record<string, unknown> }
              : {}),
          },
        });
      }
      continue;
    }

    const toolCallId =
      typeof record.payload.toolCallId === "string"
        ? record.payload.toolCallId
        : `cloud:${turnId}:tool-result:${record.seq}`;
    const toolName =
      typeof record.payload.toolName === "string"
        ? record.payload.toolName
        : "tool";
    const resultText = messageText(record.payload);
    const details = asRecord(record.payload.details);
    const shownIn = record.payload.shownIn;
    events.push({
      _id:
        typeof shownIn === "string"
          ? `cloud:${turnId}:tool-result:${record.seq}:${toolCallId}`
          : `cloud:${turnId}:tool-result:${record.seq}`,
      timestamp,
      type: "tool_result",
      requestId: toolCallId,
      payload: {
        toolName,
        agentType: "orchestrator",
        result: details ?? resultText,
        resultPreview: resultText,
        ...(details ?? {}),
        ...(record.payload.isError === true
          ? { error: resultText || "Tool failed." }
          : {}),
      },
    });
    const spawn = mirrored.spawns.get(record.seq);
    if (spawn) events.push(spawn);
  }
  const notice = terminalNoticeEvent(turnId, turnRecords, userMessageId, context.noticeText);
  if (notice) events.push(notice);
  return groupEventsIntoMessages(events);
};

const sameReaction = (
  left: MessageReaction | undefined,
  right: MessageReaction | undefined,
): boolean =>
  left === right ||
  (left !== undefined && right !== undefined && left.emoji === right.emoji && left.at === right.at);

const readsHold = (
  reads: readonly JournalTurnRead[],
  context: JournalTurnContext,
): boolean =>
  reads.every((read) => {
    switch (read.from) {
      case "userMessageId":
        return context.userMessageId(read.record) === read.value;
      case "startCarded":
        return context.startCarded(read.key) === read.value;
      case "reaction":
        return sameReaction(context.reaction(read.key), read.value);
      case "record":
        return context.recordsBySeq.get(read.key) === read.value;
      case "title":
        return context.agentTitles.get(read.key) === read.value;
      case "noticeText":
        return context.noticeText(read.key) === read.value;
    }
  });

const sameRecords = (
  left: readonly JournalRecord[],
  right: readonly JournalRecord[],
): boolean =>
  left.length === right.length && left.every((record, index) => record === right[index]);

type ProjectedJournalTurn = {
  records: readonly JournalRecord[];
  reads: readonly JournalTurnRead[];
  messages: readonly MessageRecord[];
};

/**
 * What the chat knew from history it has let go of (`ConversationStore.releaseBefore`): the agents it
 * had met and the agents whose start it had carded. A window that no longer holds their records
 * still reads them, so neither its kept turns nor the turns that arrive later read anything else.
 */
export type ReleasedJournalFacts = {
  agents: ReadonlyMap<string, JournalAgent>;
  startCarded: ReadonlySet<string>;
};

/**
 * `agents` with what `released` knew of each: its follow-up labels, its title when it has none, and
 * every agent the window no longer holds.
 */
export const withReleasedAgents = (
  agents: ReadonlyMap<string, JournalAgent>,
  released: ReadonlyMap<string, JournalAgent> | undefined,
): Map<string, JournalAgent> => {
  const merged = new Map(agents);
  if (!released) return merged;
  for (const [threadId, before] of released) {
    const agent = merged.get(threadId);
    if (!agent) {
      merged.set(threadId, before);
      continue;
    }
    const known = agent.followUpTitles ?? [];
    const followUpTitles = known.concat(
      (before.followUpTitles ?? []).filter((label) => !known.includes(label)),
    );
    const title = agent.title ?? before.title;
    const { title: _title, followUpTitles: _labels, ...rest } = agent;
    merged.set(threadId, {
      ...rest,
      ...(title && !followUpTitles.includes(title) ? { title } : {}),
      ...(followUpTitles.length > 0 ? { followUpTitles } : {}),
    });
  }
  return merged;
};

/** The agents whose start the window's turns card, with those the released history carded. */
const windowStartCarded = (
  byTurn: ReadonlyMap<string, readonly JournalRecord[]>,
  released: ReleasedJournalFacts | undefined,
): Set<string> => {
  const carded = startCardedAgentIds(byTurn);
  for (const agentId of released?.startCarded ?? []) carded.add(agentId);
  return carded;
};

/** The window's agents, with what the released history knew of them. */
const windowAgents = (
  agents: ReadonlyMap<string, JournalAgent>,
  released: ReleasedJournalFacts | undefined,
): ReadonlyMap<string, JournalAgent> =>
  released?.agents.size ? withReleasedAgents(agents, released.agents) : agents;

/** A window's records as the projection reads them: grouped by turn, with its messages by seq. */
const journalWindow = (journaled: readonly JournalRecord[]) => {
  const withoutSafeguard = withoutSafeguardRemoved(journaled);
  const records = withCodeShownCalls(withoutSafeguard);
  const byTurn = new Map<string, JournalRecord[]>();
  const recordsBySeq = new Map<number, JournalMessageRecord>();
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    const turn = byTurn.get(record.turnId);
    if (turn) turn.push(record);
    else byTurn.set(record.turnId, [record]);
    if (record.kind === "message") recordsBySeq.set(record.seq, record);
  }
  return {
    records,
    byTurn,
    recordsBySeq,
    rewritten: withoutSafeguard.length !== journaled.length || records.length !== journaled.length,
  };
};

/** What `journaled` and what was released before it know, to read on once `journaled` is let go of. */
export const releasedJournalFacts = (
  journaled: readonly JournalRecord[],
  released: ReleasedJournalFacts | undefined,
): ReleasedJournalFacts => {
  const { records, byTurn } = journalWindow(journaled);
  return {
    agents: withReleasedAgents(journalAgents(records), released?.agents),
    startCarded: windowStartCarded(byTurn, released),
  };
};

export type JournalMessageProjection = ((
  journaled: readonly JournalRecord[],
  released?: ReleasedJournalFacts,
) => MessageRecord[]) & {
  /**
   * Whether projecting `journaled` would keep the messages of every one of its turns but `except` as
   * they are now (the same records, and every fact they read from the rest of the conversation
   * unchanged). Nothing is projected or kept.
   */
  keepsEveryTurn: (
    journaled: readonly JournalRecord[],
    except: ReadonlySet<string>,
    released: ReleasedJournalFacts | undefined,
  ) => boolean;
};

const PROJECTION_LRU_LIMIT = 8;

/** What a window's turns read from the whole of it, each worked out the first time a turn asks. */
type ContextCache = {
  startCarded?: ReadonlySet<string> | undefined;
  reactions?: ReadonlyMap<number, MessageReaction> | undefined;
  agents?: ReadonlyMap<string, JournalAgent> | undefined;
};

const currentNoticeKey = (): string =>
  freeAllowanceNoticeText("[stella/free_allowance]");

type IncrementalProjectionState = {
  prevInput: readonly JournalRecord[];
  len: number;
  first: JournalRecord | undefined;
  last: JournalRecord | undefined;
  sentIdsVersion: number;
  noticeKey: string;
  byTurn: Map<string, JournalRecord[]>;
  recordsBySeq: Map<number, JournalMessageRecord>;
  turnOrder: string[];
  turnSeqById: Map<string, number>;
  turnOffsetById: Map<string, number>;
  projected: Map<string, ProjectedJournalTurn>;
  messages: MessageRecord[];
  startCarded: ReadonlySet<string> | undefined;
  reactions: ReadonlyMap<number, MessageReaction> | undefined;
  agents: ReadonlyMap<string, JournalAgent> | undefined;
  /** The released history this state was projected with (the same object, or none). */
  released: ReleasedJournalFacts | undefined;
  hasGlobalCodeShownOrSafeguard: boolean;
};

const mayTriggerGlobalPrepassOrCrossTurnRead = (record: JournalRecord): boolean => {
  if (record.kind === "card") {
    return (
      record.card.type === "safeguard" ||
      record.card.type === "agent-lifecycle"
    );
  }
  if (record.kind === "turn") {
    return record.safeguard !== undefined;
  }
  if (record.kind !== "message") return false;
  if (journalRecordTouchesAgents(record)) return true;
  if (record.role === "toolResult") {
    const toolName = record.payload.toolName;
    if (toolName === "code" || toolName === "node_repl") {
      const details = asRecord(record.payload.details);
      if (Array.isArray(details?.shownCalls) && details.shownCalls.length > 0) {
        return true;
      }
    }
    if (typeof toolName === "string" && bareToolName(toolName) === "spawn_agent") {
      return true;
    }
    return false;
  }
  if (record.role === "user") {
    return record.hidden;
  }
  return !record.hidden && journalRecordReactions(record).length > 0;
};

/**
 * Journal records to chat messages, turn by turn. A projection keeps each turn's messages, the same objects,
 * while the turn's records and everything it read from the rest of the conversation stay the same, so a new
 * record costs the turns it changes rather than the whole conversation. `released` is what the chat knew
 * of history it let go of (a bounded window, `history-bound.ts`); its turns read on from it.
 */
export const createJournalMessageProjection = (): JournalMessageProjection => {
  const exactCache = new WeakMap<
    readonly JournalRecord[],
    {
      len: number;
      first: JournalRecord | undefined;
      last: JournalRecord | undefined;
      sentIdsVersion: number;
      noticeKey: string;
      released: ReleasedJournalFacts | undefined;
      messages: MessageRecord[];
      /** The state that projected this array, while it still holds exactly it. */
      state: IncrementalProjectionState;
    }
  >();
  const lruStates: IncrementalProjectionState[] = [];
  /** Agents folded from the newest window's records, reading only records added since the last call. */
  const agentsOf = createJournalAgentsFold();

  /** What a window's turns read from the rest of the conversation. */
  const windowContext = (
    records: readonly JournalRecord[],
    byTurn: ReadonlyMap<string, readonly JournalRecord[]>,
    recordsBySeq: ReadonlyMap<number, JournalMessageRecord>,
    released: ReleasedJournalFacts | undefined,
    cache: ContextCache,
    agentsFrom: (records: readonly JournalRecord[]) => ReadonlyMap<string, JournalAgent> = agentsOf,
  ): JournalTurnContext => ({
    userMessageId: userEventId,
    startCarded: (agentId) => (cache.startCarded ??= windowStartCarded(byTurn, released)).has(agentId),
    reaction: (seq) => (cache.reactions ??= journalUserReactions(records)).get(seq),
    recordsBySeq,
    agentTitles: {
      get: (threadId) => (cache.agents ??= windowAgents(agentsFrom(records), released)).get(threadId)?.title,
    },
    noticeText: freeAllowanceNoticeText,
  });

  /** The turns the newest projection holds, to keep while they read the same. */
  const latestProjected = (): ReadonlyMap<string, ProjectedJournalTurn> | undefined =>
    lruStates.at(-1)?.projected;

  const touchLru = (state: IncrementalProjectionState): void => {
    const idx = lruStates.indexOf(state);
    if (idx >= 0) {
      if (idx !== lruStates.length - 1) {
        lruStates.splice(idx, 1);
        lruStates.push(state);
      }
      return;
    }
    lruStates.push(state);
    if (lruStates.length > PROJECTION_LRU_LIMIT) lruStates.shift();
  };

  const project = (journaled: readonly JournalRecord[], released?: ReleasedJournalFacts): MessageRecord[] => {
    if (!Array.isArray(journaled)) return [];
    const len = journaled.length;
    const first = journaled[0];
    const last = len > 0 ? journaled[len - 1] : undefined;
    const sentIdsVer = sentMessageIdsVersion();
    const noticeKey = currentNoticeKey();

    const exact = exactCache.get(journaled);
    if (
      exact &&
      exact.len === len &&
      exact.first === first &&
      exact.last === last &&
      exact.sentIdsVersion === sentIdsVer &&
      exact.noticeKey === noticeKey &&
      exact.released === released &&
      exact.state.prevInput === journaled &&
      lruStates.includes(exact.state)
    ) {
      // The newest projection again, so what `keepsEveryTurn` compares against is this window's turns.
      touchLru(exact.state);
      return exact.messages;
    }

    // Fast path: incremental tail append on an existing cached conversation state.
    let matchedPrefixState: IncrementalProjectionState | undefined;
    for (let idx = lruStates.length - 1; idx >= 0; idx -= 1) {
      const candidate = lruStates[idx]!;
      if (
        sharesPrefix(
          journaled,
          candidate.prevInput,
          candidate.len,
          candidate.first,
          candidate.last,
        )
      ) {
        matchedPrefixState = candidate;
        break;
      }
    }

    if (
      matchedPrefixState &&
      !matchedPrefixState.hasGlobalCodeShownOrSafeguard &&
      matchedPrefixState.sentIdsVersion === sentIdsVer &&
      matchedPrefixState.noticeKey === noticeKey &&
      matchedPrefixState.released === released
    ) {
      const state = matchedPrefixState;
      const lastTurnId =
        state.turnOrder.length > 0
          ? state.turnOrder[state.turnOrder.length - 1]!
          : null;
      const prevSecondLastSeq =
        state.turnOrder.length >= 2
          ? (state.turnSeqById.get(state.turnOrder[state.turnOrder.length - 2]!) ?? -1)
          : -1;
      const lastTurnSeq =
        lastTurnId !== null ? (state.turnSeqById.get(lastTurnId) ?? -1) : -1;

      // Validate the entire delta before mutating state:
      // - no cross-turn reads/prepass triggers
      // - no revisit of any earlier turn (neither pre-existing nor interleaved within delta)
      // - new turns stay strictly monotonic in journalTurnSeq order
      let canApplyIncrementally = true;
      let activeTailTurnId = lastTurnId;
      const deltaNewTurns = new Map<string, JournalRecord[]>();
      const deltaTouchedOrder: string[] = [];
      let touchesLastTurn = false;

      for (let i = state.len; i < len; i += 1) {
        const rec = journaled[i]!;
        if (mayTriggerGlobalPrepassOrCrossTurnRead(rec)) {
          canApplyIncrementally = false;
          break;
        }
        if (rec.turnId === lastTurnId) {
          // Returning to lastTurnId after another turn started in delta would interleave turns.
          if (activeTailTurnId !== lastTurnId) {
            canApplyIncrementally = false;
            break;
          }
          touchesLastTurn = true;
          continue;
        }
        if (state.byTurn.has(rec.turnId)) {
          canApplyIncrementally = false;
          break;
        }
        const existingNew = deltaNewTurns.get(rec.turnId);
        if (existingNew) {
          if (activeTailTurnId !== rec.turnId) {
            canApplyIncrementally = false;
            break;
          }
          existingNew.push(rec);
        } else {
          deltaNewTurns.set(rec.turnId, [rec]);
          deltaTouchedOrder.push(rec.turnId);
          activeTailTurnId = rec.turnId;
        }
      }

      if (canApplyIncrementally) {
        // Compute projected journalTurnSeq for every touched turn and verify strict monotonicity
        // BEFORE mutating `state`.
        const nextLastTurnRecords =
          touchesLastTurn && lastTurnId !== null
            ? [
                ...state.byTurn.get(lastTurnId)!,
                ...journaled.slice(state.len).filter((r) => r.turnId === lastTurnId),
              ]
            : null;
        const nextLastTurnSeq = nextLastTurnRecords
          ? journalTurnSeq(nextLastTurnRecords)
          : lastTurnSeq;
        if (nextLastTurnRecords && nextLastTurnSeq < prevSecondLastSeq) {
          canApplyIncrementally = false;
        }
        // A turn holding an agent's start card cards that start only once it holds a message
        // (`startCardedAgentIds`); its first message changes what earlier turns show, so they are checked again.
        if (
          nextLastTurnRecords &&
          lastTurnId !== null &&
          !state.byTurn.get(lastTurnId)!.some((record) => record.kind === "message") &&
          nextLastTurnRecords.some((record) => record.kind === "message") &&
          lifecycleAgentIdsOnTurn(nextLastTurnRecords).size > 0
        ) {
          canApplyIncrementally = false;
        }
        let cursorSeq = nextLastTurnSeq;
        const newTurnSeqs = new Map<string, number>();
        if (canApplyIncrementally) {
          for (const newTurnId of deltaTouchedOrder) {
            const seq = journalTurnSeq(deltaNewTurns.get(newTurnId)!);
            if (seq < cursorSeq) {
              canApplyIncrementally = false;
              break;
            }
            newTurnSeqs.set(newTurnId, seq);
            cursorSeq = seq;
          }
        }

        if (canApplyIncrementally) {
          const orderedDirtyTurns: string[] = [];
          let dirtyOffset = state.messages.length;

          if (touchesLastTurn && lastTurnId !== null && nextLastTurnRecords) {
            state.byTurn.set(lastTurnId, nextLastTurnRecords);
            state.turnSeqById.set(lastTurnId, nextLastTurnSeq);
            dirtyOffset = state.turnOffsetById.get(lastTurnId) ?? state.messages.length;
            orderedDirtyTurns.push(lastTurnId);
          }
          for (const newTurnId of deltaTouchedOrder) {
            const recs = deltaNewTurns.get(newTurnId)!;
            state.byTurn.set(newTurnId, recs);
            state.turnOrder.push(newTurnId);
            state.turnSeqById.set(newTurnId, newTurnSeqs.get(newTurnId)!);
            orderedDirtyTurns.push(newTurnId);
          }
          for (let i = state.len; i < len; i += 1) {
            const rec = journaled[i]!;
            if (rec.kind === "message") {
              state.recordsBySeq.set(rec.seq, rec);
            }
          }

          // The delta touches no agent, reaction or lifecycle card (`mayTriggerGlobalPrepassOrCrossTurnRead`),
          // so what the state already read of agents and reactions still holds. Which turns card an
          // agent's start also depends on which turns hold a message, which the delta may change.
          state.startCarded = undefined;
          const context = windowContext(journaled, state.byTurn, state.recordsBySeq, released, state);

          const messages = state.messages.slice(0, dirtyOffset);
          for (const turnId of orderedDirtyTurns) {
            const turnRecords = state.byTurn.get(turnId)!;
            state.turnOffsetById.set(turnId, messages.length);
            const reads: JournalTurnRead[] = [];
            const turn: ProjectedJournalTurn = {
              records: turnRecords.slice(),
              reads,
              messages: projectJournalTurn(
                turnId,
                turnRecords,
                recordingContext(context, reads),
              ),
            };
            state.projected.set(turnId, turn);
            for (const message of turn.messages) messages.push(message);
          }
          state.prevInput = journaled;
          state.len = len;
          state.last = last;
          state.messages = messages;
          touchLru(state);
          exactCache.set(journaled, {
            len,
            first,
            last,
            sentIdsVersion: sentIdsVer,
            noticeKey,
            released,
            messages,
            state,
          });
          return messages;
        }
      }
    }

    // Full turn-by-turn projection. It still reuses each unchanged turn from the state it grew from or,
    // when the window moved (history let go of at its start, `released`), from the newest projection.
    const priorState = matchedPrefixState ?? lruStates.at(-1);
    const priorProjected = priorState?.projected;
    const { records, byTurn, recordsBySeq, rewritten: hasGlobalCodeShownOrSafeguard } = journalWindow(journaled);
    const cache: ContextCache = {};
    const context = windowContext(records, byTurn, recordsBySeq, released, cache);
    let reused = false;

    const turnSeqById = new Map<string, number>();
    const turnEntries: Array<[string, JournalRecord[], number]> = [];
    for (const [turnId, turnRecords] of byTurn) {
      const seq = journalTurnSeq(turnRecords);
      turnSeqById.set(turnId, seq);
      turnEntries.push([turnId, turnRecords, seq]);
    }
    turnEntries.sort((a, b) => a[2] - b[2]);

    const messages: MessageRecord[] = [];
    const next = new Map<string, ProjectedJournalTurn>();
    const turnOrder: string[] = [];
    const turnOffsetById = new Map<string, number>();
    for (let i = 0; i < turnEntries.length; i += 1) {
      const [turnId, turnRecords] = turnEntries[i]!;
      turnOrder.push(turnId);
      turnOffsetById.set(turnId, messages.length);
      const prior = priorProjected?.get(turnId);
      let turn =
        prior && sameRecords(prior.records, turnRecords) && readsHold(prior.reads, context)
          ? prior
          : undefined;
      if (turn) reused = true;
      if (!turn) {
        const reads: JournalTurnRead[] = [];
        turn = {
          records: turnRecords.slice(),
          reads,
          messages: projectJournalTurn(turnId, turnRecords, recordingContext(context, reads)),
        };
      }
      next.set(turnId, turn);
      for (const message of turn.messages) messages.push(message);
    }

    const newState: IncrementalProjectionState = {
      prevInput: journaled,
      len,
      first,
      last,
      sentIdsVersion: sentIdsVer,
      noticeKey,
      byTurn,
      recordsBySeq,
      turnOrder,
      turnSeqById,
      turnOffsetById,
      projected: next,
      messages,
      startCarded: cache.startCarded,
      reactions: cache.reactions,
      agents: cache.agents,
      released,
      hasGlobalCodeShownOrSafeguard,
    };
    // The state this one grew from is superseded: the same chat's window, now this one (one that moved
    // lets go of the history it held, as the bounded window means to).
    if (priorState && (priorState === matchedPrefixState || reused)) {
      const idx = lruStates.indexOf(priorState);
      if (idx >= 0) lruStates.splice(idx, 1);
    }
    if (len > 0) touchLru(newState);
    exactCache.set(journaled, {
      len,
      first,
      last,
      sentIdsVersion: sentIdsVer,
      noticeKey,
      released,
      messages,
      state: newState,
    });
    return messages;
  };

  return Object.assign(project, {
    keepsEveryTurn: (
      journaled: readonly JournalRecord[],
      except: ReadonlySet<string>,
      released: ReleasedJournalFacts | undefined,
    ): boolean => {
      const projected = latestProjected();
      if (!projected) return false;
      const { records, byTurn, recordsBySeq } = journalWindow(journaled);
      const context = windowContext(records, byTurn, recordsBySeq, released, {}, journalAgents);
      for (const [turnId, turnRecords] of byTurn) {
        if (except.has(turnId)) continue;
        const prior = projected.get(turnId);
        if (!prior || !sameRecords(prior.records, turnRecords) || !readsHold(prior.reads, context)) return false;
      }
      return true;
    },
  });
};

export const journalRecordsToMessageRecords = (
  journaled: readonly JournalRecord[],
): MessageRecord[] => createJournalMessageProjection()(journaled);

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
