import { historyContextStart } from "./history-context";
import { journalAgents, type JournalAgent } from "@stella/contracts/agent-titles";
import { completeJournalWindowRecords } from "@stella/contracts/conversation-journal-projection";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import {
  releasedJournalFacts,
  withReleasedAgents,
  type JournalMessageProjection,
  type ReleasedJournalFacts,
} from "./journal-message-records";

/**
 * How much history a chat holds at its end: once it holds more than `above` records, it may go back
 * to its newest `keep` (or a little more, to start where nothing near the end would change).
 */
export type HistoryBound = {
  keep: number;
  above: number;
  /** Minimum records to release per trim (defaults to 200). */
  minReleased?: number;
  /** Records above the end considered settled for card-only turn cuts (defaults to 200). */
  settled?: number;
};

/** A release lets go of at least a page of history, or none. */
const MIN_RELEASED_RECORDS = 200;
/** How many starts are tried when the first would change what the chat shows. */
const MAX_STARTS_TRIED = 8;
/**
 * A card-only turn (a view's versions, an agent's lifecycle) may outlive the start of the window and
 * lose its earlier cards, as it does in any freshly opened window, but only this many records or more
 * above the end, so its row moves nowhere the reader is.
 */
const SETTLED_RECORDS = 200;

type TurnSpan = { indexes: number[]; cardOnly: boolean };

const turnSpans = (records: readonly JournalRecord[]): Map<string, TurnSpan> => {
  const spans = new Map<string, TurnSpan>();
  records.forEach((record, index) => {
    const span = spans.get(record.turnId);
    if (span) {
      span.indexes.push(index);
      span.cardOnly &&= record.kind === "card";
    } else {
      spans.set(record.turnId, { indexes: [index], cardOnly: record.kind === "card" });
    }
  });
  return spans;
};

/**
 * For every start, whether a window starting there would cut through a turn that can't be cut: one
 * with messages, or one whose kept part comes within `SETTLED_RECORDS` of the end. Found in one pass
 * over the turns, so a long turn at the end of a long chat costs its length once, not once per start
 * it rules out.
 */
const barredStarts = (spans: ReadonlyMap<string, TurnSpan>, length: number, settledRecords: number): Uint8Array => {
  const settled = length - settledRecords;
  // A turn bars the starts in (from, last]; `edges` counts those ranges opening and closing.
  const edges = new Int32Array(length + 2);
  for (const { indexes, cardOnly } of spans.values()) {
    const last = indexes.at(-1)!;
    let from = indexes[0]!;
    if (cardOnly) {
      // A start at or below its last settled record keeps a settled part of it, so only later ones are barred.
      for (let at = indexes.length - 1; at >= 0; at -= 1) {
        if (indexes[at]! > settled) continue;
        from = indexes[at]!;
        break;
      }
    }
    if (from >= last) continue;
    edges[from + 1]! += 1;
    edges[last + 1]! -= 1;
  }
  const barred = new Uint8Array(length + 1);
  let open = 0;
  for (let start = 0; start <= length; start += 1) {
    open += edges[start]!;
    if (open > 0) barred[start] = 1;
  }
  return barred;
};

/** The card-only turns a window starting at `start`, which `barredStarts` allows, cuts through. */
const turnsCutAt = (spans: ReadonlyMap<string, TurnSpan>, start: number): Set<string> => {
  const cut = new Set<string>();
  for (const [turnId, { indexes }] of spans) {
    if (indexes[0]! < start && indexes.at(-1)! >= start) cut.add(turnId);
  }
  return cut;
};

/** Whether a window holds a message the chat shows: one of only hidden work and cards opens an empty chat. */
const showsAMessage = (window: readonly JournalRecord[]): boolean =>
  window.some((record) => record.kind === "message" && !record.hidden);

const sameAgent = (left: JournalAgent, right: JournalAgent | undefined): boolean =>
  right !== undefined && left.title === right.title && left.status === right.status;

export type HistoryRelease = { fromSeq: number; released: ReleasedJournalFacts };

/**
 * Where the window `records` can go back to under `bound`, and what the chat must keep knowing once
 * it has; null when they hold no more than it allows or no start lets go of a page while leaving what
 * the chat shows as it is: every kept turn's messages (the chat's own `projection`) but card-only turns
 * settled far above the end, every agent's title and status, and at least one message it shows.
 */
export const boundedHistoryRelease = (
  records: readonly JournalRecord[],
  hasOlder: boolean,
  bound: HistoryBound,
  projection: JournalMessageProjection,
  released: ReleasedJournalFacts | undefined,
): HistoryRelease | null => {
  if (records.length <= bound.above) return null;
  const minReleased = bound.minReleased ?? MIN_RELEASED_RECORDS;
  const settledRecords = bound.settled ?? SETTLED_RECORDS;
  const latestStart = Math.min(records.length - bound.keep, historyContextStart(records));
  if (latestStart < minReleased) return null;
  const spans = turnSpans(records);
  const barred = barredStarts(spans, records.length, settledRecords);
  let known: ReleasedJournalFacts | undefined;
  let tried = 0;
  for (let start = latestStart; start >= minReleased && tried < MAX_STARTS_TRIED; start -= 1) {
    if (barred[start]) continue;
    const cut = turnsCutAt(spans, start);
    tried += 1;
    const window = completeJournalWindowRecords(records.slice(start), true);
    const dropsLeadingTurn = window.length < records.length - start && !cut.has(records[start]!.turnId);
    known ??= releasedJournalFacts(completeJournalWindowRecords(records, hasOlder), released);
    if (dropsLeadingTurn || !showsAMessage(window) || !projection.keepsEveryTurn(window, cut, known)) continue;
    const agents = withReleasedAgents(journalAgents(window), known.agents);
    let same = true;
    for (const [threadId, agent] of known.agents) {
      if (sameAgent(agent, agents.get(threadId))) continue;
      same = false;
      break;
    }
    if (same) return { fromSeq: records[start]!.seq, released: known };
  }
  return null;
};
