import {
  BACKFILL_BATCH_RECORDS,
  MAX_CLIENT_RECORDS,
  type JournalRecord,
  type LiveTurnSnapshot,
} from "./conversation-protocol.js";
import type { SocketStatus } from "./conversation-socket.js";
import type { TurnHold } from "./turn-hold.js";
import { workingToolName } from "./working-status.js";

export type LiveTurn = {
  turnId: string;
  toolName: string | null;
  toolCallId: string | null;
  toolLabel: string | null;
  hold: TurnHold | null;
};

const startedLiveTurn = (turnId: string): LiveTurn => ({
  turnId,
  toolName: null,
  toolCallId: null,
  toolLabel: null,
  hold: null,
});

export type ConversationViewState = {
  conversationId: string;
  status: SocketStatus;
  statusMessage: string | null;
  statusRetryable: boolean;
  epoch: number | null;
  headSeq: number;
  records: readonly JournalRecord[];
  live: LiveTurn | null;
  title: string;
  floorSeq: number;
  hasOlder: boolean;
  loadingOlder: boolean;
  olderNotice: string | null;
};

export const EMPTY_JOURNAL_RECORDS: readonly JournalRecord[] = [];

export const initialConversationViewState = (
  conversationId: string,
): ConversationViewState => ({
  conversationId,
  status: "idle",
  statusMessage: null,
  statusRetryable: true,
  epoch: null,
  headSeq: -1,
  records: EMPTY_JOURNAL_RECORDS,
  live: null,
  title: "",
  floorSeq: 0,
  hasOlder: false,
  loadingOlder: false,
  olderNotice: null,
});

export const OLDER_TIMEOUT_MS = 15_000;
export const TEARDOWN_GRACE_MS = 5_000;
export const MAX_RETAINED_STORES = 8;

export const MAX_READ_BACK_RECORDS = 15_000;

export const OLDER_LIMIT_NOTICE = "That's as far back as Stella can show here.";
export const OLDER_INCOMPLETE_NOTICE =
  "Couldn't load that part of this conversation. Try again.";
export const OLDER_EXHAUSTED_NOTICE =
  "That's the start of what Stella still has.";

export const olderWouldExceedRetainedLimit = (
  records: readonly JournalRecord[],
  limit: number = MAX_CLIENT_RECORDS,
): boolean => records.length + BACKFILL_BATCH_RECORDS > limit;

export const liveTurnFromReady = (
  live: LiveTurnSnapshot | null,
): LiveTurn | null => {
  if (!live) return null;
  const running = [...live.tools].reverse().find((tool) => tool.phase === "start");
  return {
    turnId: live.turnId,
    toolName: running?.name ?? null,
    toolCallId: running?.toolCallId ?? null,
    toolLabel: running?.label ?? null,
    hold: live.hold ?? null,
  };
};

export const liveTurnWithTool = (
  live: LiveTurn | null,
  tool: {
    turnId: string;
    toolCallId: string;
    name: string;
    label?: string;
    phase: "start" | "end";
    argsPreview?: string;
  },
): LiveTurn => {
  const current =
    live && live.turnId === tool.turnId ? live : startedLiveTurn(tool.turnId);
  if (tool.phase === "end" && current.toolCallId && current.toolCallId !== tool.toolCallId) {
    return current;
  }
  return {
    ...current,
    // A tool starting means the turn is working: whatever held it (a sign-in, a usage limit) has let go.
    ...(tool.phase === "start" ? { hold: null } : {}),
    toolName: tool.phase === "start" ? workingToolName(tool.name, tool.argsPreview) : null,
    toolCallId: tool.phase === "start" ? tool.toolCallId : null,
    toolLabel: tool.phase === "start" ? (tool.label ?? null) : null,
  };
};

export const liveTurnWithHold = (
  live: LiveTurn | null,
  frame: { turnId: string; hold: TurnHold | null },
): LiveTurn | null => {
  if (live?.turnId === frame.turnId) return { ...live, hold: frame.hold };
  return frame.hold ? { ...startedLiveTurn(frame.turnId), hold: frame.hold } : live;
};

export const liveTurnAfterRecords = (
  live: LiveTurn | null,
  records: readonly JournalRecord[],
  liveAsOfSeq = -1,
): LiveTurn | null => {
  let next = live;
  for (const record of records) {
    if (record.kind !== "turn" || record.seq <= liveAsOfSeq) continue;
    if (record.phase === "started") {
      if (next?.turnId !== record.turnId) next = startedLiveTurn(record.turnId);
    } else if (next?.turnId === record.turnId) {
      next = null;
    }
  }
  return next;
};

export const appendJournalRecords = (
  view: Pick<
    ConversationViewState,
    "records" | "hasOlder" | "floorSeq" | "headSeq"
  >,
  incoming: readonly JournalRecord[],
  options: { replaceRetained?: boolean; overflow?: number } = {},
): {
  records: readonly JournalRecord[];
  fresh: readonly JournalRecord[];
  hasOlder: boolean;
  headSeq: number;
} | null => {
  if (!incoming.length) return null;
  const retained = options.replaceRetained
    ? EMPTY_JOURNAL_RECORDS
    : view.records;
  const lastStored = retained.at(-1)?.seq ?? -1;
  const fresh = incoming.filter((record) => record.seq > lastStored);
  if (!fresh.length) return null;
  const restart = lastStored >= 0 && fresh[0]!.seq > lastStored + 1;
  let records = (restart ? EMPTY_JOURNAL_RECORDS : retained).concat(fresh);
  let hasOlder = options.replaceRetained
    ? fresh[0]!.seq > view.floorSeq
    : view.hasOlder || restart;
  if (records.length > MAX_CLIENT_RECORDS + (options.overflow ?? 0)) {
    records = records.slice(records.length - MAX_CLIENT_RECORDS);
    hasOlder = true;
  }
  if (records[0] && records[0].seq > view.floorSeq) hasOlder = true;
  return {
    records,
    fresh,
    hasOlder,
    headSeq: Math.max(view.headSeq, records.at(-1)?.seq ?? -1),
  };
};

export const olderRangeIsComplete = (
  incoming: readonly JournalRecord[],
  range?: { complete?: boolean; fromSeq?: number; toSeq?: number },
): boolean => {
  const fromSeq = range?.fromSeq;
  const toSeq = range?.toSeq;
  if (fromSeq === undefined || toSeq === undefined) return range?.complete !== false;
  return (
    incoming.length === toSeq - fromSeq + 1 &&
    incoming.every((record, index) => record.seq === fromSeq + index)
  );
};

export const trimRetainedRecords = (
  view: Pick<ConversationViewState, "records" | "floorSeq">,
  keepFromSeq?: number | null,
): { records: readonly JournalRecord[]; hasOlder: boolean } | null => {
  if (view.records.length <= MAX_CLIENT_RECORDS) return null;
  let start = view.records.length - MAX_CLIENT_RECORDS;
  if (keepFromSeq !== undefined && keepFromSeq !== null) {
    const kept = view.records.findIndex((record) => record.seq >= keepFromSeq);
    if (kept >= 0) start = Math.min(start, kept);
  }
  if (start <= 0) return null;
  const records = view.records.slice(start);
  return { records, hasOlder: true };
};

export const olderPageJoins = (
  view: Pick<ConversationViewState, "records">,
  range?: { toSeq?: number },
): boolean => {
  const oldest = view.records[0]?.seq;
  return oldest === undefined || range?.toSeq === undefined || range.toSeq === oldest - 1;
};

export const prependOlderRecords = (
  view: Pick<ConversationViewState, "records" | "floorSeq">,
  page: readonly JournalRecord[],
):
  | { kind: "prepended"; records: readonly JournalRecord[]; hasOlder: boolean }
  | { kind: "stale" }
  | { kind: "exhausted" } => {
  const oldest = view.records[0]?.seq;
  const older = page
    .filter((record) => oldest === undefined || record.seq < oldest)
    .sort((a, b) => a.seq - b.seq);
  if (!older.length) {
    return oldest !== undefined && oldest > view.floorSeq
      ? { kind: "stale" }
      : { kind: "exhausted" };
  }
  if (oldest !== undefined && older.at(-1)!.seq !== oldest - 1) return { kind: "stale" };
  const records = older.concat(view.records);
  return {
    kind: "prepended",
    records,
    hasOlder: (records[0]?.seq ?? 0) > view.floorSeq,
  };
};
