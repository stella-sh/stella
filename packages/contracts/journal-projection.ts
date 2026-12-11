import { withCodeShownCalls } from "./code-nested-tools.js";
import { agentToolResultThreadId, bareToolName } from "./conversation-agent-activity.js";
import {
  journalMessageTimestamp,
  journalMirroredWake,
  journalRecordReactions,
  journalTerminalNotice,
  journalTurnAgent,
  journalTurnLacksPrompt,
  type JournalMirroredWake,
} from "./conversation-journal-projection.js";
import {
  messageText,
  type JournalCardRecord,
  type JournalFile,
  type JournalMessageRecord,
  type JournalRecord,
  type JournalTurnRecord,
} from "./conversation-protocol.js";
import { journalAgentTitles, journalRecordTouchesAgents } from "./agent-titles.js";
import type { CloudAgentLifecycleCard } from "./cloud-agent-lifecycle.js";
import { EMAIL_CARD_TYPE } from "./email-card.js";
import type { JournalIndex, JournalTurn, JournalView } from "./journal-index.js";
import { journalUserMessage, type JournalUserMessage } from "./journal-user-message.js";
import { isPiAgentText, isPiAskFirstText } from "./pi-chat.js";
import { parseReminderCard, type ReminderCard } from "./reminders.js";
import { splitMessageReplyRefs, toReplyPreview, type MessageReaction, type RawReplyRef } from "./reply-refs.js";
import { parseSafeguardCard, safeguardCardLabel } from "./safeguard-block.js";
import { parseScheduleNoticeCard, type ScheduleNoticeCard } from "./schedule-notice.js";
import { stellaLimitNoticeOfTurn } from "./stella-usage-limit.js";
import { parseViewCard, type ViewCard } from "./view-card.js";
import { parseWelcomeCard, type WelcomeCard } from "./welcome-message.js";

/**
 * One projection of the conversation journal into chat rows, for every client (desktop, web, desktop-local chats and
 * the phone). Rows are neutral: each client maps them to its own row type and adds its own media and view extras.
 *
 * A turn's rows are kept, the same objects, while the turn's records are the same and every answer the turn read from
 * the rest of the conversation (a reply's target, a reaction, whether an agent's start is carded elsewhere, an agent's
 * title) still holds, so a new record costs the turns it changes rather than the whole conversation.
 */

/** A message reply refers to: the record it names, for the client to give the id it shows it under. */
export type JournalRowRef =
  | { kind: "agent"; threadId: string; title: string }
  | { kind: "message"; sequence: number; record: JournalMessageRecord; role: "user" | "assistant"; preview: string };

export type JournalToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown> | undefined;
  index: number;
};

export type JournalChatRow =
  | {
      kind: "user";
      record: JournalMessageRecord;
      at: number;
      message: JournalUserMessage;
      /** Not hidden, blank or an agent's own message. */
      shown: boolean;
      reaction?: MessageReaction;
    }
  /** An agent's outcome a hidden wake prompt carries without a lifecycle card, after each prompt of its turn. */
  | { kind: "wake"; wake: JournalMirroredWake }
  | { kind: "lifecycle"; record: JournalCardRecord; card: CloudAgentLifecycleCard }
  | { kind: "reminder"; record: JournalCardRecord; card: ReminderCard }
  | { kind: "welcome"; record: JournalCardRecord; card: WelcomeCard }
  | { kind: "schedule-notice"; record: JournalCardRecord; card: ScheduleNoticeCard }
  | { kind: "view"; record: JournalCardRecord; card: ViewCard }
  | { kind: "safeguard"; record: JournalCardRecord; label: string }
  | { kind: "files"; record: JournalCardRecord; files: JournalFile[] }
  | {
      kind: "reply";
      record: JournalMessageRecord;
      at: number;
      /** The turn's prompt so far, the user row this reply answers. */
      prompt: JournalMessageRecord | undefined;
      text: string;
      refs: JournalRowRef[];
      calls: JournalToolCall[];
      followedByToolCall: boolean;
      /** After an ask-first prompt: nothing of it shows. */
      quiet: boolean;
    }
  | {
      kind: "result";
      record: JournalMessageRecord;
      at: number;
      callId: string;
      toolName: string;
      quiet: boolean;
      /** A spawn whose agent has no start card anywhere it shows: its start, mirrored here. */
      spawn?: { threadId: string; description: string; at: number };
    }
  | { kind: "notice"; record: JournalTurnRecord & { notice: string }; prompt: JournalMessageRecord | undefined };

export type JournalTurnRows = {
  readonly turnId: string;
  readonly turn: JournalTurn;
  /** The turn's records with each chat-shown call made inside `code` written out (`withCodeShownCalls`). */
  readonly records: readonly JournalRecord[];
  readonly rows: readonly JournalChatRow[];
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export const journalToolCalls = (record: JournalMessageRecord): JournalToolCall[] => {
  if (!Array.isArray(record.payload.content)) return [];
  const calls: JournalToolCall[] = [];
  record.payload.content.forEach((value: unknown, index: number) => {
    const block = asRecord(value);
    if (!block || block.type !== "toolCall") return;
    calls.push({
      id: typeof block.id === "string" && block.id ? block.id : `cloud:${record.turnId}:tool:${record.seq}:${index}`,
      name: typeof block.name === "string" && block.name ? block.name : "tool",
      args: asRecord(block.arguments) ?? undefined,
      index,
    });
  });
  return calls;
};

/** What a turn reads from the rest of the conversation. */
type TurnContext = {
  recordAt: (seq: number) => JournalRecord | undefined;
  reaction: (seq: number) => MessageReaction | undefined;
  startCarded: (agentId: string) => boolean;
  agentTitle: (threadId: string) => string | undefined;
};

type TurnRead =
  | { from: "record"; key: number; value: JournalRecord | undefined }
  | { from: "reaction"; key: number; value: MessageReaction | undefined }
  | { from: "startCarded"; key: string; value: boolean }
  | { from: "title"; key: string; value: string | undefined };

const recording = (context: TurnContext, reads: TurnRead[]): TurnContext => ({
  recordAt: (key) => {
    const value = context.recordAt(key);
    reads.push({ from: "record", key, value });
    return value;
  },
  reaction: (key) => {
    const value = context.reaction(key);
    reads.push({ from: "reaction", key, value });
    return value;
  },
  startCarded: (key) => {
    const value = context.startCarded(key);
    reads.push({ from: "startCarded", key, value });
    return value;
  },
  agentTitle: (key) => {
    const value = context.agentTitle(key);
    reads.push({ from: "title", key, value });
    return value;
  },
});

const sameReaction = (left: MessageReaction | undefined, right: MessageReaction | undefined): boolean =>
  left === right || (left !== undefined && right !== undefined && left.emoji === right.emoji && left.at === right.at);

const readsHold = (reads: readonly TurnRead[], context: TurnContext): boolean =>
  reads.every((read) => {
    switch (read.from) {
      case "record":
        return context.recordAt(read.key) === read.value;
      case "reaction":
        return sameReaction(context.reaction(read.key), read.value);
      case "startCarded":
        return context.startCarded(read.key) === read.value;
      case "title":
        return context.agentTitle(read.key) === read.value;
    }
  });

const replyRefs = (
  raw: readonly RawReplyRef[],
  prompt: JournalMessageRecord | undefined,
  context: TurnContext,
): JournalRowRef[] => {
  const refs: JournalRowRef[] = [];
  const seen = new Set<string>();
  const push = (key: string, ref: JournalRowRef) => {
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  for (const ref of raw) {
    if (ref.kind === "agent") {
      push(`a:${ref.threadId}`, { kind: "agent", threadId: ref.threadId, title: context.agentTitle(ref.threadId) ?? "" });
      continue;
    }
    const record = context.recordAt(ref.sequence);
    if (!record || record.kind !== "message" || record.hidden) continue;
    if (record.role !== "user" && record.role !== "assistant") continue;
    if (prompt && record.seq === prompt.seq) continue;
    push(`m:${record.seq}`, {
      kind: "message",
      sequence: ref.sequence,
      record,
      role: record.role,
      preview: toReplyPreview(
        record.role === "assistant" ? splitMessageReplyRefs(record.payload).text : messageText(record.payload),
      ),
    });
  }
  const turnAgent = prompt ? journalTurnAgent(prompt) : null;
  if (turnAgent) {
    push(`a:${turnAgent.threadId}`, {
      kind: "agent",
      threadId: turnAgent.threadId,
      title: context.agentTitle(turnAgent.threadId) ?? turnAgent.title ?? "",
    });
  }
  return refs;
};

const spawnDescriptions = (records: readonly JournalRecord[]): Map<string, string> => {
  const byCall = new Map<string, string>();
  for (const record of records) {
    if (record.kind !== "message" || record.role !== "assistant") continue;
    for (const call of journalToolCalls(record)) {
      if (call.name !== "spawn_agent") continue;
      const description = call.args?.description;
      if (typeof description !== "string") continue;
      byCall.set(call.id, description.trim());
    }
  }
  return byCall;
};

const spawnThreadId = (record: JournalMessageRecord): string | null =>
  typeof record.payload.toolName === "string" && bareToolName(record.payload.toolName) === "spawn_agent"
    ? agentToolResultThreadId(record.payload)
    : null;

const turnRows = (turnId: string, records: readonly JournalRecord[], context: TurnContext): JournalChatRow[] => {
  const rows: JournalChatRow[] = [];
  const cardedOnTurn = new Set<string>();
  for (const record of records) {
    if (record.kind === "card" && record.card.type === "agent-lifecycle") cardedOnTurn.add(record.card.event.payload.agentId);
  }
  const wake = journalMirroredWake(records);
  const firstPrompt = records.find(
    (record): record is JournalMessageRecord => record.kind === "message" && record.role === "user",
  );
  let descriptions: Map<string, string> | undefined;
  const beforePrompt: JournalChatRow[] = [];
  let prompt: JournalMessageRecord | undefined;
  let quiet = false;
  for (const record of records) {
    if (record.kind === "card") {
      const card = record.card;
      if (card.type === "agent-lifecycle") {
        const row: JournalChatRow = { kind: "lifecycle", record, card };
        if (firstPrompt && !prompt) beforePrompt.push(row);
        else rows.push(row);
        continue;
      }
      if (card.type === "files") {
        rows.push({ kind: "files", record, files: card.files });
        continue;
      }
      const reminder = parseReminderCard(card);
      if (reminder) {
        rows.push({ kind: "reminder", record, card: reminder });
        continue;
      }
      const welcome = parseWelcomeCard(card);
      if (welcome) {
        rows.push({ kind: "welcome", record, card: welcome });
        continue;
      }
      const notice = parseScheduleNoticeCard(card);
      if (notice) {
        rows.push({ kind: "schedule-notice", record, card: notice });
        continue;
      }
      if (card.type === EMAIL_CARD_TYPE) continue;
      const view = parseViewCard(card);
      if (view) {
        rows.push({ kind: "view", record, card: view });
        continue;
      }
      const safeguard = parseSafeguardCard(card);
      const label = safeguard ? safeguardCardLabel(safeguard) : null;
      if (label) rows.push({ kind: "safeguard", record, label });
      continue;
    }
    if (record.kind !== "message") continue;
    const at = journalMessageTimestamp(record, prompt);
    if (record.role === "user") {
      prompt = record;
      const message = journalUserMessage(record.payload);
      quiet = isPiAskFirstText(message.text);
      const reaction = context.reaction(record.seq);
      rows.push({
        kind: "user",
        record,
        at,
        message,
        shown: !record.hidden && !message.blank && !isPiAgentText(message.text),
        ...(reaction ? { reaction } : {}),
      });
      if (wake) rows.push({ kind: "wake", wake });
      rows.push(...beforePrompt.splice(0));
      continue;
    }
    if (record.role === "assistant") {
      const { text, refs } = splitMessageReplyRefs(record.payload);
      const calls = journalToolCalls(record);
      rows.push({
        kind: "reply",
        record,
        at,
        prompt,
        text,
        refs: text && !quiet ? replyRefs(refs, prompt, context) : [],
        calls,
        followedByToolCall: record.payload.followedByToolCall === true || calls.length > 0,
        quiet,
      });
      continue;
    }
    const threadId = quiet ? null : spawnThreadId(record);
    const toolCallId = record.payload.toolCallId;
    const callId = typeof toolCallId === "string" ? toolCallId : `cloud:${turnId}:tool-result:${record.seq}`;
    const spawned = threadId && !cardedOnTurn.has(threadId) && !context.startCarded(threadId);
    rows.push({
      kind: "result",
      record,
      at,
      callId,
      toolName: typeof record.payload.toolName === "string" ? record.payload.toolName : "tool",
      quiet,
      ...(spawned
        ? {
            spawn: {
              threadId,
              description:
                (descriptions ??= spawnDescriptions(records)).get(typeof toolCallId === "string" ? toolCallId : "") ??
                (() => {
                  const description = asRecord(record.payload.details)?.description;
                  return typeof description === "string" ? description : "";
                })(),
              at: journalMessageTimestamp(record, firstPrompt) + 1,
            },
          }
        : {}),
    });
  }
  const terminal = journalTerminalNotice(records);
  if (terminal && !stellaLimitNoticeOfTurn(terminal)) rows.push({ kind: "notice", record: terminal, prompt });
  return rows;
};

const REACTORS: JournalView = {
  id: "reactors",
  test: (record) =>
    record.kind === "message" && record.role === "assistant" && !record.hidden && journalRecordReactions(record).length > 0,
};

const AGENT_RECORDS: JournalView = { id: "agent-records", test: journalRecordTouchesAgents };

const AGENT_STARTS: JournalView = {
  id: "agent-starts",
  test: (record) =>
    record.kind === "card" && record.card.type === "agent-lifecycle" && record.card.event.type === "agent-started",
};

const NO_REACTIONS: ReadonlyMap<number, MessageReaction> = new Map();
const reactionsByView = new WeakMap<
  readonly JournalRecord[],
  { first: JournalRecord | undefined; reactions: ReadonlyMap<number, MessageReaction> }
>();

/** The reaction Stella left on each shown user message, by its record: a reply may react to any earlier one. */
const windowReactions = (index: JournalIndex): ReadonlyMap<number, MessageReaction> => {
  const reactors = index.view(REACTORS);
  if (!reactors.length) return NO_REACTIONS;
  const cached = reactionsByView.get(reactors);
  if (cached && cached.first === index.records[0]) return cached.reactions;
  const reactions = new Map<number, MessageReaction>();
  for (const record of reactors) {
    if (record.kind !== "message") continue;
    for (const reaction of journalRecordReactions(record)) {
      const target = index.recordAt(reaction.sequence);
      if (!target || target.kind !== "message" || target.role !== "user" || target.hidden || target.seq >= record.seq) {
        continue;
      }
      reactions.set(reaction.sequence, { emoji: reaction.emoji, at: journalMessageTimestamp(record) });
    }
  }
  reactionsByView.set(reactors, { first: index.records[0], reactions });
  return reactions;
};

const titlesByView = new WeakMap<readonly JournalRecord[], ReadonlyMap<string, string>>();

const windowAgentTitles = (index: JournalIndex): ReadonlyMap<string, string> => {
  const records = index.view(AGENT_RECORDS);
  let titles = titlesByView.get(records);
  if (!titles) {
    titles = journalAgentTitles(records);
    titlesByView.set(records, titles);
  }
  return titles;
};

const turnHasMessage = (turn: JournalTurn): boolean => {
  const memo = turn.memo as { hasMessage?: boolean };
  return (memo.hasMessage ??= turn.records.some((record) => record.kind === "message"));
};

/**
 * Agents whose start card shows: a turn shows its cards only once it holds a message, so until then a spawn's own
 * start is mirrored where the spawn's result is.
 */
const windowStartCarded = (index: JournalIndex, cut: JournalTurn | undefined): ReadonlySet<string> => {
  const carded = new Set<string>();
  for (const record of index.view(AGENT_STARTS)) {
    if (record.kind !== "card" || record.card.type !== "agent-lifecycle") continue;
    const turn = index.turn(record.turnId);
    if (turn && turn !== cut && turnHasMessage(turn)) carded.add(record.card.event.payload.agentId);
  }
  return carded;
};

/** A window's context, per leading cut: a cut turn's start cards don't show, so they don't stand in for a spawn's. */
const contexts = new WeakMap<JournalIndex, { cut: JournalTurn | undefined; context: TurnContext }>();

const contextOf = (index: JournalIndex, cut: JournalTurn | undefined): TurnContext => {
  const held = contexts.get(index);
  let context = held && held.cut === cut ? held.context : undefined;
  if (!context) {
    let reactions: ReadonlyMap<number, MessageReaction> | undefined;
    let startCarded: ReadonlySet<string> | undefined;
    let titles: ReadonlyMap<string, string> | undefined;
    context = {
      recordAt: index.recordAt,
      reaction: (seq) => (reactions ??= windowReactions(index)).get(seq),
      startCarded: (agentId) => (startCarded ??= windowStartCarded(index, cut)).has(agentId),
      agentTitle: (threadId) => (titles ??= windowAgentTitles(index)).get(threadId),
    };
    contexts.set(index, { cut, context });
  }
  return context;
};

type TurnMemo = { rows?: JournalTurnRows & { reads: readonly TurnRead[] } };

const rowsOf = (turn: JournalTurn, context: TurnContext): JournalTurnRows => {
  const memo = turn.memo as TurnMemo;
  const cached = memo.rows;
  if (cached && readsHold(cached.reads, context)) return cached;
  const reads: TurnRead[] = [];
  const records = withCodeShownCalls(turn.records);
  const projected = {
    turnId: turn.turnId,
    turn,
    records,
    rows: turnRows(turn.turnId, records, recording(context, reads)),
    reads,
  };
  memo.rows = projected;
  return projected;
};

/**
 * A window that starts inside a turn (older records not loaded yet) whose prompt is in the older part: its replies
 * would show with nothing above them, so the turn waits until the older page arrives.
 */
export const journalLeadingTurnCut = (index: JournalIndex, hasOlder: boolean): JournalTurn | undefined => {
  const first = index.records[0];
  const turn = hasOlder && first ? index.turn(first.turnId) : undefined;
  if (!turn) return undefined;
  const memo = turn.memo as { lacksPrompt?: boolean };
  return (memo.lacksPrompt ??= journalTurnLacksPrompt(turn.records)) ? turn : undefined;
};

/**
 * The chat's rows, turn by turn in the order the chat shows them. `index` is the journal window without the records
 * a safeguard removed (`withoutSafeguardRemoved`); `hasOlder` says older records exist that the window lacks.
 */
export const projectJournal = (index: JournalIndex, options: { hasOlder?: boolean } = {}): JournalTurnRows[] => {
  const cut = journalLeadingTurnCut(index, options.hasOlder === true);
  const context = contextOf(index, cut);
  const turns: JournalTurnRows[] = [];
  for (const turn of index.turns) {
    if (turn !== cut) turns.push(rowsOf(turn, context));
  }
  return turns;
};

