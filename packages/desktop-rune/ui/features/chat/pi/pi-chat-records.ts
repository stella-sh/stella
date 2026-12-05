import {
  isPiAgentInput,
  isPiAskFirstInput,
  piTerminalNotice,
  isPiScheduledInput,
  piJournalUserMessage,
  piMessageText,
  withPiEntry,
  type PiChatState,
  type PiEntry,
} from "@stella/contracts/pi-chat";
import type { EventRecord, MessageRecord } from "@stella/contracts/local-chat";
import type { DesktopThreadActivityRecord } from "@/features/chat/thread-activity-types";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import { toServerTime } from "@stella/contracts/server-clock";
import { createJournalMessageProjection, withoutSequence } from "@/features/cloud/journal-message-records";

type Turn = {
  userMessageId?: string;
  entryId?: number;
  assistantMessages: number;
  hidden?: true;
};

export type PiTurnIndex = {
  entryId: number;
  userMessageId: string;
  own: boolean;
  journalSeq?: number;
  logId?: string;
};

export type PiChatProjection = {
  records: JournalRecord[];
  messages: MessageRecord[];
  turn: Turn;
  turns: PiTurnIndex[];
  rootId: number | null;
};

const writtenIn = (entry: PiEntry): { journalSeq?: number; logId?: string } => {
  const data = entry.data as { journalSeq?: unknown; localLog?: unknown } | undefined;
  return {
    ...(typeof data?.journalSeq === "number" ? { journalSeq: data.journalSeq } : {}),
    ...(typeof data?.localLog === "string" ? { logId: data.localLog } : {}),
  };
};

type PiUserFacts = {
  journaled: ReturnType<typeof piJournalUserMessage>;
  payload: Record<string, unknown>;
  automation: boolean;
  written: { journalSeq?: number; logId?: string };
};

type PiAssistantFacts = { replied: boolean; terminal: ReturnType<typeof piTerminalNotice> };

type KeptRecord = { record: JournalRecord; turnId: string; at: number; clientMsgId?: string };

type PiChatInput = Pick<PiChatState, "entries" | "requestIds" | "running">;

const sameTurn = (a: Turn, b: Turn): boolean =>
  a.userMessageId === b.userMessageId &&
  a.entryId === b.entryId &&
  a.assistantMessages === b.assistantMessages &&
  a.hidden === b.hidden;

const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean => {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
};

export const createPiChatProjection = (): ((state: PiChatInput) => PiChatProjection) => {
  const toMessages = createJournalMessageProjection();
  const users = new WeakMap<PiEntry, PiUserFacts>();
  const assistants = new WeakMap<PiEntry, PiAssistantFacts>();
  const kept = new WeakMap<PiEntry, KeptRecord>();
  const endings = new WeakMap<PiEntry, KeptRecord>();
  const turnIndexes = new WeakMap<PiEntry, PiTurnIndex>();
  const bare = new WeakMap<MessageRecord, MessageRecord>();
  let last: PiChatProjection | null = null;
  let lastInput: PiChatInput | null = null;
  let lastProjected: MessageRecord[] | null = null;

  const userFacts = (entry: PiEntry, message: Parameters<typeof piJournalUserMessage>[0]): PiUserFacts => {
    let facts = users.get(entry);
    if (!facts) {
      const journaled = piJournalUserMessage(message);
      const origin = (message as { originUserMessageId?: unknown }).originUserMessageId;
      facts = {
        journaled,
        payload: {
          ...journaled.message,
          ...(typeof origin === "string" && origin ? { originUserMessageId: origin } : {}),
        },
        automation:
          journaled.hidden && (isPiAskFirstInput(message) || (!isPiAgentInput(message) && !isPiScheduledInput(message))),
        written: writtenIn(entry),
      };
      users.set(entry, facts);
    }
    return facts;
  };

  const assistantFacts = (entry: PiEntry, message: Parameters<typeof piTerminalNotice>[0] & Parameters<typeof piMessageText>[0]): PiAssistantFacts => {
    let facts = assistants.get(entry);
    if (!facts) {
      facts = { replied: piMessageText(message).trim().length > 0, terminal: piTerminalNotice(message) };
      assistants.set(entry, facts);
    }
    return facts;
  };

  const keep = (
    memo: WeakMap<PiEntry, KeptRecord>,
    entry: PiEntry,
    turnId: string,
    at: number,
    clientMsgId: string | undefined,
    make: () => JournalRecord,
  ): JournalRecord => {
    const held = memo.get(entry);
    if (held && held.turnId === turnId && held.at === at && held.clientMsgId === clientMsgId) return held.record;
    const record = make();
    memo.set(entry, { record, turnId, at, ...(clientMsgId !== undefined ? { clientMsgId } : {}) });
    return record;
  };

  const turnIndex = (entry: PiEntry, userMessageId: string, written: PiUserFacts["written"]): PiTurnIndex => {
    const held = turnIndexes.get(entry);
    if (held && held.userMessageId === userMessageId) return held;
    const next: PiTurnIndex = {
      entryId: entry.id,
      userMessageId,
      own: written.journalSeq === undefined && written.logId === undefined,
      ...written,
    };
    turnIndexes.set(entry, next);
    return next;
  };

  const withoutSequenceKept = (message: MessageRecord): MessageRecord => {
    let plain = bare.get(message);
    if (!plain) {
      plain = withoutSequence(message);
      bare.set(message, plain);
    }
    return plain;
  };

  return (state) => {
    if (
      last &&
      lastInput &&
      lastInput.entries === state.entries &&
      lastInput.requestIds === state.requestIds &&
      lastInput.running === state.running
    ) {
      return last;
    }
    const records: JournalRecord[] = [];
    let turnId = "pi:0";
    let turn: Turn = { assistantMessages: 0 };
    const turns: PiTurnIndex[] = [];
    let ending: JournalRecord | undefined;
    let removed: Set<number> | undefined;
    for (const entry of state.entries) {
      if (entry.kind !== "stella.safeguard") continue;
      const choice = entry.data as { state?: unknown; targets?: unknown } | undefined;
      if (choice?.state === "removed" && Array.isArray(choice.targets)) {
        removed ??= new Set();
        for (const target of choice.targets) removed.add(Number(target));
      }
    }
    for (const entry of state.entries) {
      const message = entry.model?.[0];
      if (!message || message.role === "system" || removed?.has(entry.id) || entry.kind === "stella.safeguard") continue;
      const createdAtMs = toServerTime(message.timestamp);
      if (entry.kind === "pi.user" && message.role === "user") {
        if (ending) records.push(ending);
        ending = undefined;
        turnId = `pi:${entry.id}`;
        const facts = userFacts(entry, message);
        const clientMsgId = state.requestIds[entry.id] ?? facts.journaled.clientMsgId;
        turn = {
          userMessageId: clientMsgId ?? `cloud:${turnId}:message:${entry.id}`,
          entryId: entry.id,
          assistantMessages: 0,
          ...(facts.automation ? { hidden: true as const } : {}),
        };
        turns.push(turnIndex(entry, turn.userMessageId!, facts.written));
        const userTurnId = turnId;
        records.push(
          keep(kept, entry, userTurnId, createdAtMs, clientMsgId, () => ({
            seq: entry.id,
            turnId: userTurnId,
            createdAtMs,
            kind: "message",
            role: "user",
            hidden: facts.journaled.hidden,
            ...(clientMsgId ? { clientMsgId } : {}),
            payload: facts.payload,
          })),
        );
        continue;
      }
      const recordTurnId = turnId;
      if (entry.kind === "pi.assistant" && message.role === "assistant" && message.voiceSession) {
        records.push(
          keep(kept, entry, recordTurnId, createdAtMs, undefined, () => ({
            seq: entry.id,
            turnId: recordTurnId,
            createdAtMs,
            kind: "message",
            role: "assistant",
            hidden: false,
            payload: message as unknown as Record<string, unknown>,
          })),
        );
      } else if (turn.hidden || (message.role === "assistant" && message.stella?.hidden)) {
        continue;
      } else if (message.role === "assistant" && ("reminder" in message || "welcome" in message || "viewRestore" in message)) {
        continue;
      } else if (entry.kind === "pi.assistant" && message.role === "assistant") {
        records.push(
          keep(kept, entry, recordTurnId, createdAtMs, undefined, () => ({
            seq: entry.id,
            turnId: recordTurnId,
            createdAtMs,
            kind: "message",
            role: "assistant",
            hidden: false,
            payload: withPiEntry(message, entry.id) as unknown as Record<string, unknown>,
          })),
        );
        const facts = assistantFacts(entry, message);
        if (facts.replied) turn.assistantMessages += 1;
        const terminal = facts.terminal;
        ending = terminal
          ? keep(endings, entry, recordTurnId, createdAtMs, undefined, () => ({
              seq: entry.id,
              turnId: recordTurnId,
              createdAtMs,
              kind: "turn",
              phase: terminal.phase,
              notice: terminal.notice,
            }))
          : undefined;
      } else if (entry.kind === "pi.tool-result" && message.role === "toolResult") {
        records.push(
          keep(kept, entry, recordTurnId, createdAtMs, undefined, () => ({
            seq: entry.id,
            turnId: recordTurnId,
            createdAtMs,
            kind: "message",
            role: "toolResult",
            hidden: false,
            payload: message as unknown as Record<string, unknown>,
          })),
        );
      }
    }
    if (ending && !state.running) records.push(ending);
    const rootId = state.entries[0]?.conversationId ?? null;
    lastInput = state;
    const stableRecords = last && sameItems(last.records, records) ? last.records : records;
    const projected = toMessages(stableRecords);
    let messages = last && projected === lastProjected ? last.messages : projected.map(withoutSequenceKept);
    lastProjected = projected;
    if (last && sameItems(last.messages, messages)) messages = last.messages;
    const stableTurns = last && sameItems(last.turns, turns) ? last.turns : turns;
    if (
      last &&
      stableRecords === last.records &&
      messages === last.messages &&
      stableTurns === last.turns &&
      sameTurn(last.turn, turn) &&
      last.rootId === rootId
    ) {
      return last;
    }
    last = { records: stableRecords, messages, turn, turns: stableTurns, rootId };
    return last;
  };
};

export const projectPiChat = (state: PiChatInput): PiChatProjection => createPiChatProjection()(state);
export type JournaledPiTurn = {
  userMessageId: string;
  settled: boolean;
};

export const journaledPiTurns = (
  records: readonly JournalRecord[],
  turns: readonly PiTurnIndex[],
  deviceId: string | null,
): Map<number, JournaledPiTurn> => {
  type Found = JournaledPiTurn & { writer: string; entryId: number };
  const found = new Map<string, Found>();
  for (const record of records) {
    let turn = found.get(record.turnId);
    if (!turn) {
      const match = /^(?:desktop|voice):([^:]+):pi:([^:]+):(\d+)$/.exec(record.turnId);
      if (!match) continue;
      turn = { writer: `${match[1]}:${match[2]}`, entryId: Number(match[3]), userMessageId: "", settled: false };
      found.set(record.turnId, turn);
    }
    if (record.kind === "message" && record.role === "user") {
      turn.userMessageId = record.clientMsgId ?? `cloud:${record.turnId}:message:${record.seq}`;
    } else if (record.kind === "turn" && record.phase !== "started") {
      turn.settled = true;
    }
  }
  const own = new Map(turns.filter((turn) => turn.own).map((turn) => [turn.entryId, turn.userMessageId]));
  let writer = [...found.values()].find((turn) => own.get(turn.entryId) === turn.userMessageId)?.writer;
  if (!writer && deviceId) writer = [...found.values()].find((turn) => turn.writer.startsWith(`${deviceId}:`))?.writer;
  const journaled = new Map<number, JournaledPiTurn>();
  if (!writer) return journaled;
  for (const turn of found.values()) {
    if (turn.writer === writer) journaled.set(turn.entryId, { userMessageId: turn.userMessageId, settled: turn.settled });
  }
  return journaled;
};

export type PiPendingRows = {
  messages: MessageRecord[];
  journalUserIds: ReadonlyMap<string, string>;
  beforeIds: ReadonlyMap<string, string>;
};

const NO_PENDING_ROWS: PiPendingRows = { messages: [], journalUserIds: new Map(), beforeIds: new Map() };

type RecordWindow = {
  hasOlder: boolean;
  startSeq: number | null;
};

type RecordedTurns = {
  rowOf: (turn: PiTurnIndex) => string | undefined;
  firstInWindow: (isBeforeWindow: (turn: PiTurnIndex) => boolean) => number;
  nextAfter: (turn: PiTurnIndex) => string | undefined;
};

const recordedTurns = (
  turns: readonly PiTurnIndex[],
  recordedRowOf: (turn: PiTurnIndex) => string | undefined,
): RecordedTurns => {
  const rows = new Array<string | undefined>(turns.length);
  const at = new Map<PiTurnIndex, number>();
  let ascending = true;
  for (let index = 0; index < turns.length; index += 1) {
    rows[index] = recordedRowOf(turns[index]!);
    at.set(turns[index]!, index);
    if (index > 0 && turns[index]!.entryId <= turns[index - 1]!.entryId) ascending = false;
  }
  let next: Array<string | undefined> | undefined;
  return {
    rowOf: (turn) => {
      const index = at.get(turn);
      return index === undefined ? recordedRowOf(turn) : rows[index];
    },
    firstInWindow: (isBeforeWindow) => {
      const from = turns.findLastIndex(isBeforeWindow) + 1;
      for (let index = from; index < turns.length; index += 1) {
        if (rows[index] !== undefined) return turns[index]!.entryId;
      }
      return Number.POSITIVE_INFINITY;
    },
    nextAfter: (turn) => {
      const index = at.get(turn);
      if (index !== undefined && ascending) {
        if (!next) {
          next = new Array<string | undefined>(turns.length);
          let later: string | undefined;
          for (let at = turns.length - 1; at >= 0; at -= 1) {
            next[at] = later;
            later = rows[at] ?? later;
          }
        }
        return next[index];
      }
      for (let later = 0; later < turns.length; later += 1) {
        if (turns[later]!.entryId <= turn.entryId) continue;
        if (rows[later] !== undefined) return rows[later];
      }
      return undefined;
    },  };
};
const answering = new WeakMap<MessageRecord, { userMessageId: string; message: MessageRecord }>();

const answeringTo = (message: MessageRecord, userMessageId: string): MessageRecord => {
  const kept = answering.get(message);
  if (kept?.userMessageId === userMessageId) return kept.message;
  const next = { ...message, payload: { ...message.payload, userMessageId } };
  answering.set(message, { userMessageId, message: next });
  return next;
};

type LogIndex = { prefix: string; written: Set<number>; logIds: Set<string> };

const logIndexes = new WeakMap<readonly MessageRecord[], LogIndex>();

const logIndex = (log: readonly MessageRecord[], prefix: string): LogIndex => {
  const kept = logIndexes.get(log);
  if (kept?.prefix === prefix) return kept;
  const written = new Set<number>();
  const logIds = new Set<string>();
  const note = (id: string) => {
    logIds.add(id);
    if (!id.startsWith(prefix)) return;
    const entryId = /^(\d+)/.exec(id.slice(prefix.length))?.[1];
    if (entryId) written.add(Number(entryId));
  };
  for (const message of log) {
    note(message._id);
    for (const event of message.toolEvents) note(event._id);
  }
  const index = { prefix, written, logIds };
  logIndexes.set(log, index);
  return index;
};

export const piPendingRows = (args: {
  projection: PiChatProjection;
  journaled: ReadonlyMap<number, JournaledPiTurn>;
  canonical: readonly MessageRecord[];
  window: RecordWindow;
}): PiPendingRows => {
  const { projection, journaled, canonical, window } = args;
  const opening = !window.hasOlder;
  const userIds = new Set<string>();
  const userIdsBySeq = new Map<number, string>();
  for (const message of canonical) {
    if (message.type !== "user_message") continue;
    userIds.add(message._id);
    if (message.sequence !== undefined) userIdsBySeq.set(message.sequence, message._id);
  }
  const recordedRowOf = (turn: PiTurnIndex): string | undefined => {
    if (turn.journalSeq !== undefined) return userIdsBySeq.get(turn.journalSeq);
    const id = journaled.get(turn.entryId)?.userMessageId || turn.userMessageId;
    return userIds.has(id) ? id : undefined;
  };
  const recorded = recordedTurns(projection.turns, recordedRowOf);
  const fromEntry = opening
    ? Number.NEGATIVE_INFINITY
    : recorded.firstInWindow(
        (turn) =>
          turn.journalSeq !== undefined && window.startSeq !== null && turn.journalSeq < window.startSeq,
      );
  const pending = projection.turns.filter(
    (turn) => turn.own && turn.entryId >= fromEntry && journaled.get(turn.entryId)?.settled !== true,
  );
  if (pending.length === 0 && !opening) return NO_PENDING_ROWS;
  const canonicalReplies = new Map<string, number>();
  for (const message of canonical) {
    const owner = message.type === "assistant_message" ? message.payload?.userMessageId : undefined;
    if (typeof owner === "string") canonicalReplies.set(owner, (canonicalReplies.get(owner) ?? 0) + 1);
  }
  const byUser = new Map(pending.map((turn) => [turn.userMessageId, turn]));
  const journalUserIds = new Map<string, string>();
  const beforeIds = new Map<string, string>();
  const firstRow = canonical[0]?._id;
  const replies = new Map<string, number>();
  const messages: MessageRecord[] = [];
  for (const message of projection.messages) {
    const owner =
      message.type === "user_message"
        ? message._id
        : typeof message.payload?.userMessageId === "string"
          ? message.payload.userMessageId
          : undefined;
    if (!owner) {
      if (opening && message.type === "assistant_message") {
        messages.push(message);
        if (firstRow) beforeIds.set(message._id, firstRow);
      }
      continue;
    }
    const turn = byUser.get(owner);
    if (!turn) continue;
    const journal =
      journaled.get(turn.entryId) ??
      (userIds.has(turn.userMessageId) ? { userMessageId: turn.userMessageId, settled: false } : undefined);
    if (!journal) {
      const before = recorded.nextAfter(turn);
      if (before) beforeIds.set(message._id, before);
      messages.push(message);
      continue;
    }
    if (message.type === "user_message") continue;
    if (journal.userMessageId && journal.userMessageId !== turn.userMessageId) {
      journalUserIds.set(turn.userMessageId, journal.userMessageId);
    }
    const target = journal.userMessageId || turn.userMessageId;
    const ordinal = (replies.get(target) ?? 0) + 1;
    replies.set(target, ordinal);
    if (ordinal <= (canonicalReplies.get(target) ?? 0)) continue;
    messages.push(target === turn.userMessageId ? message : answeringTo(message, target));
  }
  return messages.length === 0 && journalUserIds.size === 0
    ? NO_PENDING_ROWS
    : { messages, journalUserIds, beforeIds };
};

export const piAgentActivityEvents = (records: readonly DesktopThreadActivityRecord[]): EventRecord[] => {
  const events: EventRecord[] = [];
  for (const record of records) {
    if (record.source !== "stella" || !record.pi) continue;
    const identity = { agentId: record.threadId, attemptGeneration: record.attemptGeneration ?? 1 };
    events.push({
      _id: `pi:${record.threadId}:started`,
      timestamp: record.startedAt,
      type: "agent-started",
      payload: { ...identity, description: record.description, agentType: record.agentType },
    });
    const endedAt = record.completedAt ?? record.startedAt;
    if (record.status === "completed") {
      events.push({
        _id: `pi:${record.threadId}:completed`,
        timestamp: endedAt,
        type: "agent-completed",
        payload: { ...identity, result: record.result ?? "" },
      });
    } else if (record.status === "error" || record.status === "canceled") {
      events.push({
        _id: `pi:${record.threadId}:${record.status}`,
        timestamp: endedAt,
        type: record.status === "error" ? "agent-failed" : "agent-canceled",
        payload: { ...identity, ...(record.error ? { error: record.error } : {}) },
      });
    }
  }
  return events.sort((a, b) => a.timestamp - b.timestamp || (a._id < b._id ? -1 : 1));
};


const rowEntryId = (message: MessageRecord, turns: ReadonlyMap<string, PiTurnIndex>): number | undefined => {
  if (message.type === "user_message") return turns.get(message._id)?.entryId;
  const tail = /:(\d+)$/.exec(message._id)?.[1];
  return tail ? Number(tail) : undefined;
};

export const piPendingLogRows = (args: {
  projection: PiChatProjection;
  log: readonly MessageRecord[];
  conversationId: string;
  hasOlder: boolean;
}): PiPendingRows => {
  const { projection, log, conversationId, hasOlder } = args;
  if (projection.messages.length === 0) return NO_PENDING_ROWS;
  const prefix = `pi:${conversationId}:${projection.rootId ?? ""}:`;
  const { written, logIds } = logIndex(log, prefix);
  const turns = new Map(projection.turns.map((turn) => [turn.userMessageId, turn]));
  const recordedRowOf = (turn: PiTurnIndex): string | undefined => {
    if (turn.logId !== undefined && logIds.has(turn.logId)) return turn.logId;
    if (logIds.has(turn.userMessageId)) return turn.userMessageId;
    const entryRow = `${prefix}${turn.entryId}`;
    return logIds.has(entryRow) ? entryRow : undefined;
  };
  const recorded = recordedTurns(projection.turns, recordedRowOf);
  const fromEntry = hasOlder ? recorded.firstInWindow(() => false) : Number.NEGATIVE_INFINITY;
  const journalUserIds = new Map<string, string>();
  const beforeIds = new Map<string, string>();
  const firstRow = log[0]?._id;
  const messages: MessageRecord[] = [];
  for (const message of projection.messages) {
    const owner =
      message.type === "user_message"
        ? message._id
        : typeof message.payload?.userMessageId === "string"
          ? message.payload.userMessageId
          : undefined;
    const turn = owner ? turns.get(owner) : undefined;
    if (owner && (!turn || !turn.own)) continue;
    if (turn ? turn.entryId < fromEntry : hasOlder) continue;
    const entryId = rowEntryId(message, turns);
    if (entryId === undefined || written.has(entryId) || logIds.has(message._id)) continue;
    const logUserId = turn && !logIds.has(turn.userMessageId) ? `${prefix}${turn.entryId}` : undefined;
    if (turn && logUserId && logIds.has(logUserId)) {
      journalUserIds.set(turn.userMessageId, logUserId);
      if (message.type === "user_message") continue;
      messages.push(answeringTo(message, logUserId));
      continue;
    }
    const before = turn ? recorded.nextAfter(turn) : firstRow;
    if (before) beforeIds.set(message._id, before);
    messages.push(message);
  }
  return messages.length === 0 && journalUserIds.size === 0
    ? NO_PENDING_ROWS
    : { messages, journalUserIds, beforeIds };
};
