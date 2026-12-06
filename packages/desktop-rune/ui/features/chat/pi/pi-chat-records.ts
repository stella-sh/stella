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

const sameItems = <T>(a: readonly T[], b: readonly T[], from = 0): boolean => {
  if (a.length !== b.length) return false;
  for (let index = from; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
};

const samePrefix = <T>(a: readonly T[], b: readonly T[], length: number): boolean => {
  if (a === b) return true;
  if (a.length < length || b.length < length) return false;
  for (let index = length - 1; index >= 0; index -= 1) if (a[index] !== b[index]) return false;
  return true;
};

const removedTargets = (entries: readonly PiEntry[]): Set<number> | undefined => {
  let removed: Set<number> | undefined;
  for (const entry of entries) {
    if (entry.kind !== "stella.safeguard") continue;
    const choice = entry.data as { state?: unknown; targets?: unknown } | undefined;
    if (choice?.state === "removed" && Array.isArray(choice.targets)) {
      removed ??= new Set();
      for (const target of choice.targets) removed.add(Number(target));
    }
  }
  return removed;
};

const sameRemoved = (a: Set<number> | undefined, b: Set<number> | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const target of a) if (!b.has(target)) return false;
  return true;
};

const sameRequestIdsBefore = (a: PiChatInput["requestIds"], b: PiChatInput["requestIds"], entryId: number): boolean => {
  if (a === b) return true;
  for (const key in a) if (Number(key) < entryId && a[key as unknown as number] !== b[key as unknown as number]) return false;
  for (const key in b) if (Number(key) < entryId && a[key as unknown as number] !== b[key as unknown as number]) return false;
  return true;
};

type TurnStart = { at: number; records: number; turns: number; ending: JournalRecord | undefined };

type Resume = TurnStart & {
  entries: readonly PiEntry[];
  removed: Set<number> | undefined;
  requestIds: PiChatInput["requestIds"];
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
  let resume: Resume | null = null;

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
    const entries = state.entries;
    const removed = removedTargets(entries);
    const resumable =
      last !== null &&
      resume !== null &&
      resume.at < entries.length &&
      entries[resume.at] === resume.entries[resume.at] &&
      sameRemoved(resume.removed, removed) &&
      sameRequestIdsBefore(resume.requestIds, state.requestIds, entries[resume.at]!.id) &&
      samePrefix(entries, resume.entries, resume.at);
    const from = resumable ? resume!.at : 0;
    const reused = resumable ? resume!.records : 0;
    const records: JournalRecord[] = resumable ? last!.records.slice(0, reused) : [];
    const turns: PiTurnIndex[] = resumable ? last!.turns.slice(0, resume!.turns) : [];
    let ending: JournalRecord | undefined = resumable ? resume!.ending : undefined;
    let turnId = "pi:0";
    let turn: Turn = { assistantMessages: 0 };
    let turnStart: TurnStart | null = null;
    for (let at = from; at < entries.length; at += 1) {
      const entry = entries[at]!;
      const message = entry.model?.[0];
      if (!message || message.role === "system" || removed?.has(entry.id) || entry.kind === "stella.safeguard") continue;
      const createdAtMs = toServerTime(message.timestamp);
      if (entry.kind === "pi.user" && message.role === "user") {
        turnStart = { at, records: records.length, turns: turns.length, ending };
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
    const rootId = entries[0]?.conversationId ?? null;
    lastInput = state;
    resume = turnStart ? { ...turnStart, entries, removed, requestIds: state.requestIds } : null;
    const stableRecords = last && sameItems(last.records, records, reused) ? last.records : records;
    const projected = toMessages(stableRecords);
    let messages: MessageRecord[];
    if (last && projected === lastProjected) {
      messages = last.messages;
    } else {
      const before = lastProjected;
      const beforeMessages = last?.messages;
      messages = new Array<MessageRecord>(projected.length);
      for (let index = 0; index < projected.length; index += 1) {
        const message = projected[index]!;
        messages[index] = before && beforeMessages && before[index] === message ? beforeMessages[index]! : withoutSequenceKept(message);
      }
    }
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
  firstInWindow: (isBeforeWindow: (turn: PiTurnIndex) => boolean) => number;
  nextAfter: (turn: PiTurnIndex) => string | undefined;
};

type TurnCore = {
  items: PiTurnIndex[];
  at: Map<PiTurnIndex, number[]>;
  byUser: Map<string, number[]>;
  bySeq: Map<number, number[]>;
  byUserUnsequenced: Map<string, number[]>;
  byEntryUnsequenced: Map<number, number[]>;
  firstDescent: number;
  logKeys: Map<string, { keys: Map<string, number[]>; upTo: number }>;
};

type TurnTable = {
  core: TurnCore;
  length: number;
  ascending: boolean;
  indexOf: (turn: PiTurnIndex) => number | undefined;
  user: (userMessageId: string) => PiTurnIndex | undefined;
  indexes: <K>(map: Map<K, number[]>, key: K) => readonly number[];
};

const turnTables = new WeakMap<readonly PiTurnIndex[], TurnTable>();
let latestCore: TurnCore | null = null;

const addIndex = <K>(map: Map<K, number[]>, key: K, index: number) => {
  const list = map.get(key);
  if (list) list.push(index);
  else map.set(key, [index]);
};

const NO_INDEXES: readonly number[] = [];

const growCore = (core: TurnCore, turns: readonly PiTurnIndex[]) => {
  for (let index = core.items.length; index < turns.length; index += 1) {
    const turn = turns[index]!;
    core.items.push(turn);
    addIndex(core.at, turn, index);
    addIndex(core.byUser, turn.userMessageId, index);
    if (index > 0 && core.firstDescent === Number.POSITIVE_INFINITY && turn.entryId <= turns[index - 1]!.entryId) {
      core.firstDescent = index;
    }
    if (turn.journalSeq !== undefined) {
      addIndex(core.bySeq, turn.journalSeq, index);
    } else {
      addIndex(core.byUserUnsequenced, turn.userMessageId, index);
      addIndex(core.byEntryUnsequenced, turn.entryId, index);
    }
  }
};

const viewOf = (core: TurnCore, length: number): TurnTable => {
  const below = (list: readonly number[] | undefined): readonly number[] => {
    if (!list) return NO_INDEXES;
    if (list[list.length - 1]! < length) return list;
    const kept = list.filter((index) => index < length);
    return kept.length ? kept : NO_INDEXES;
  };
  return {
    core,
    length,
    ascending: core.firstDescent >= length,
    indexOf: (turn) => {
      const list = below(core.at.get(turn));
      return list.length ? list[list.length - 1] : undefined;
    },
    user: (userMessageId) => {
      const list = below(core.byUser.get(userMessageId));
      return list.length ? core.items[list[list.length - 1]!] : undefined;
    },
    indexes: (map, key) => below(map.get(key)),
  };
};

const turnTable = (turns: readonly PiTurnIndex[]): TurnTable => {
  const held = turnTables.get(turns);
  if (held) return held;
  let core = latestCore;
  if (!core || !samePrefix(turns, core.items, Math.min(turns.length, core.items.length))) {
    core = {
      items: [],
      at: new Map(),
      byUser: new Map(),
      bySeq: new Map(),
      byUserUnsequenced: new Map(),
      byEntryUnsequenced: new Map(),
      firstDescent: Number.POSITIVE_INFINITY,
      logKeys: new Map(),
    };
  }
  growCore(core, turns);
  latestCore = core;
  const table = viewOf(core, turns.length);
  turnTables.set(turns, table);
  return table;
};

const logKeysOf = (table: TurnTable, prefix: string): Map<string, number[]> => {
  const core = table.core;
  let held = core.logKeys.get(prefix);
  if (!held) {
    held = { keys: new Map(), upTo: 0 };
    core.logKeys.set(prefix, held);
  }
  for (let index = held.upTo; index < table.length; index += 1) {
    const turn = core.items[index]!;
    if (turn.logId !== undefined) addIndex(held.keys, turn.logId, index);
    addIndex(held.keys, turn.userMessageId, index);
    addIndex(held.keys, `${prefix}${turn.entryId}`, index);
  }
  if (table.length > held.upTo) held.upTo = table.length;
  return held.keys;
};

const firstAtOrAfter = (sorted: readonly number[], index: number): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid]! < index) low = mid + 1;
    else high = mid;
  }
  return low;
};

const recordedTurns = (
  turns: readonly PiTurnIndex[],
  table: TurnTable,
  recorded: readonly number[],
  recordedRowOf: (turn: PiTurnIndex) => string | undefined,
): RecordedTurns => ({
  firstInWindow: (isBeforeWindow) => {
    const at = firstAtOrAfter(recorded, turns.findLastIndex(isBeforeWindow) + 1);
    return at < recorded.length ? turns[recorded[at]!]!.entryId : Number.POSITIVE_INFINITY;
  },
  nextAfter: (turn) => {
    const index = table.indexOf(turn);
    if (index !== undefined && table.ascending) {
      const at = firstAtOrAfter(recorded, index + 1);
      return at < recorded.length ? recordedRowOf(turns[recorded[at]!]!) : undefined;
    }
    for (const later of recorded) {
      if (turns[later]!.entryId > turn.entryId) return recordedRowOf(turns[later]!);
    }
    return undefined;
  },
});

const sortedIndexes = (indexes: Set<number>): number[] => [...indexes].sort((a, b) => a - b);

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
  const table = turnTable(projection.turns);
  const recordedIndexes = new Set<number>();
  for (const seq of userIdsBySeq.keys()) {
    for (const index of table.indexes(table.core.bySeq, seq)) recordedIndexes.add(index);
  }
  for (const id of userIds) {
    for (const index of table.indexes(table.core.byUserUnsequenced, id)) {
      if (!journaled.get(projection.turns[index]!.entryId)?.userMessageId) recordedIndexes.add(index);
    }
  }
  for (const [entryId, journal] of journaled) {
    if (!journal.userMessageId || !userIds.has(journal.userMessageId)) continue;
    for (const index of table.indexes(table.core.byEntryUnsequenced, entryId)) recordedIndexes.add(index);
  }
  const recorded = recordedTurns(projection.turns, table, sortedIndexes(recordedIndexes), recordedRowOf);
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


const rowEntryId = (message: MessageRecord): number | undefined => {
  const tail = /:(\d+)$/.exec(message._id)?.[1];
  return tail ? Number(tail) : undefined;
};

type LogCandidate = { message: MessageRecord; at: number; turn: PiTurnIndex | undefined; entryId: number };

type LogCandidates = { messages: readonly MessageRecord[]; table: TurnTable; candidates: LogCandidate[] };

let latestCandidates: LogCandidates | null = null;
const candidatesByMessages = new WeakMap<readonly MessageRecord[], LogCandidates>();

const shadowsEarlierTurn = (table: TurnTable, from: number): boolean => {
  for (let index = from; index < table.length; index += 1) {
    if (table.core.byUser.get(table.core.items[index]!.userMessageId)![0]! < from) return true;
  }
  return false;
};

const ownLogCandidates = (projection: PiChatProjection, table: TurnTable): LogCandidate[] => {
  const { messages } = projection;
  const held = candidatesByMessages.get(messages);
  if (held?.table === table) return held.candidates;
  const previous = latestCandidates;
  let same = 0;
  let candidates: LogCandidate[] = [];
  if (
    previous &&
    previous.table.core === table.core &&
    previous.table.length <= table.length &&
    !shadowsEarlierTurn(table, previous.table.length)
  ) {
    const shared = Math.min(previous.messages.length, messages.length);
    while (same < shared && previous.messages[same] === messages[same]) same += 1;
    let keep = previous.candidates.length;
    while (keep > 0 && previous.candidates[keep - 1]!.at >= same) keep -= 1;
    candidates = previous.candidates.slice(0, keep);
  }
  for (let at = same; at < messages.length; at += 1) {
    const message = messages[at]!;
    const owner =
      message.type === "user_message"
        ? message._id
        : typeof message.payload?.userMessageId === "string"
          ? message.payload.userMessageId
          : undefined;
    const turn = owner ? table.user(owner) : undefined;
    if (owner && (!turn || !turn.own)) continue;
    const entryId = message.type === "user_message" ? turn?.entryId : rowEntryId(message);
    if (entryId === undefined) continue;
    candidates.push({ message, at, turn, entryId });
  }
  latestCandidates = { messages, table, candidates };
  candidatesByMessages.set(messages, latestCandidates);
  return candidates;
};

const recordedInLog = new WeakMap<LogIndex, { table: TurnTable; recorded: number[] }>();

const logRecordedIndexes = (index: LogIndex, table: TurnTable): number[] => {
  const kept = recordedInLog.get(index);
  if (kept?.table === table) return kept.recorded;
  const keys = logKeysOf(table, index.prefix);
  const found = new Set<number>();
  for (const id of index.logIds) {
    for (const at of table.indexes(keys, id)) found.add(at);
  }
  const recorded = sortedIndexes(found);
  recordedInLog.set(index, { table, recorded });
  return recorded;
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
  const index = logIndex(log, prefix);
  const { written, logIds } = index;
  const table = turnTable(projection.turns);
  const recordedRowOf = (turn: PiTurnIndex): string | undefined => {
    if (turn.logId !== undefined && logIds.has(turn.logId)) return turn.logId;
    if (logIds.has(turn.userMessageId)) return turn.userMessageId;
    const entryRow = `${prefix}${turn.entryId}`;
    return logIds.has(entryRow) ? entryRow : undefined;
  };
  const recorded = recordedTurns(projection.turns, table, logRecordedIndexes(index, table), recordedRowOf);
  const fromEntry = hasOlder ? recorded.firstInWindow(() => false) : Number.NEGATIVE_INFINITY;
  const journalUserIds = new Map<string, string>();
  const beforeIds = new Map<string, string>();
  const firstRow = log[0]?._id;
  const messages: MessageRecord[] = [];
  for (const { message, turn, entryId } of ownLogCandidates(projection, table)) {
    if (turn ? turn.entryId < fromEntry : hasOlder) continue;
    if (written.has(entryId) || logIds.has(message._id)) continue;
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
