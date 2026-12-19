import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  LiveDoc,
  ResetEntry,
  type ContextEdit,
  type Conversation,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
} from "@earendil-works/pi-durable";
import { isErasedMessage } from "@stella/contracts/erased-message";
import { ERASED_PASSAGE_NOTICE, ERASED_RESULT_NOTICE, isWrittenByAgent } from "@stella/contracts/erased-quotes";
import { ERASED_SUMMARY_NOTICE, isErasedSummaryNotice, standInSummary } from "@stella/contracts/erased-summary";
import type { JournalErased } from "@stella/contracts/journal-checkpoint";
import { serverNow } from "@stella/contracts/server-clock";
import { reportTurnEntries } from "../storage/agent-thread-scrub.ts";
import { ERASED_HELD_BACK_ENTRY, type HeldEntry } from "../storage/erase-rows.ts";
import { erasedThreads, type ErasedHere } from "./erased-threads.ts";
import { isSummaryMarker, journalSeqOf, JournalSyncDoc } from "./journal-sync.ts";

const SCAN_PAGE = 200;

const textOf = (message: Message | undefined): string =>
  message?.role !== "user"
    ? ""
    : typeof message.content === "string"
      ? message.content
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

type Stored = Pick<EntryRecord, "id" | "kind" | "model" | "data">;

const reportTurns = (entries: readonly Stored[], erased: Pick<ErasedHere, "at" | "skew">): Set<number> =>
  reportTurnEntries(
    entries.map((entry) => ({ id: entry.id, kind: entry.kind, record: JSON.stringify(entry) })),
    erasedThreads(entries, erased),
  );

/**
 * Which of these entries (what the model would read) quote the erased reports, as they go on without, by this computer's
 * own copy of the reports. It reads the whole conversation, so it runs in a process of its own; undefined when that
 * process gave no answer.
 */
export type QuotesHeld = (held: HeldEntry[], erased: Pick<ErasedHere, "at" | "skew">) => Promise<HeldEntry[] | undefined>;

/** The person's messages are never changed, so they aren't asked about. */
const unquoted = async (held: readonly HeldEntry[], erased: Pick<ErasedHere, "at" | "skew">, quotesHeld: QuotesHeld): Promise<Map<number, Message[]> | undefined> => {
  const asked = held.filter(({ messages }) => messages.some((message) => (message as Message).role !== "user" || isWrittenByAgent(message)));
  if (!erased.at || asked.length === 0) return new Map();
  const changed = await quotesHeld(asked, erased);
  return changed && new Map(changed.map(({ id, messages }) => [id, messages as Message[]]));
};

/**
 * The entries that may quote a report, taken out of the context while nobody could look which do. A turn keeps its place
 * by a notice where its reply was; its tool calls and their results go.
 */
const heldBack = (entries: readonly HeldEntry[]): ContextEdit[] => {
  const goneCalls = new Set<string>();
  return entries.flatMap(({ id, messages }): ContextEdit[] => {
    const target = id as EntryId;
    const message = messages[0] as Message | undefined;
    if (message?.role === "toolResult") {
      if (goneCalls.has(message.toolCallId)) return [{ target, action: "omit" }];
      const { details: _, ...rest } = message;
      return [{ target, action: "replace", messages: [{ ...rest, content: [{ type: "text", text: ERASED_RESULT_NOTICE }] }] }];
    }
    if (isWrittenByAgent(message)) return [{ target, action: "replace", messages: [{ ...message!, content: ERASED_PASSAGE_NOTICE } as Message] }];
    if (message?.role !== "assistant") return [];
    const calls = message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
    for (const call of calls) goneCalls.add(call);
    if (calls.length > 0) return [{ target, action: "omit" }];
    const { responseId: _, ...rest } = message;
    return [{ target, action: "replace", messages: [{ ...rest, api: "stella-erased", content: [{ type: "text", text: ERASED_PASSAGE_NOTICE }] }] }];
  });
};

/**
 * Cleans this computer's copy of a conversation for an erase the cloud told it about: the erased memory updates leave
 * the model's context, and so does the summary, which was written with them in view. What replaces it keeps its place,
 * so nothing else moves. False while a reply is being written; the next look tries again. When nobody can say which
 * entries quote a report, every one that may stays out of the context until the store is clean (`findErasedRows`).
 */
export async function cleanErasedContext(
  harness: Harness,
  root: Conversation,
  erased: JournalErased,
  /** Runs before the store counts as clean, so a stop in between does it again. */
  beforeDone: () => Promise<void>,
  quotesHeld: QuotesHeld,
  context: Context,
): Promise<boolean> {
  // Nothing below waits for a reply by itself when there is nothing to take out, and an engine's session may be writing one.
  if ((await harness.snapshot(LiveDoc, root.id, context))?.run) return false;
  const here = { ...erased, skew: Date.now() - serverNow() };
  const view = await root.context(context);
  const messages = view.entries.filter((entry) => entry.id !== view.head?.id);
  const gone = reportTurns(messages, here);
  const contributed = new Map(view.entries.map((entry, index) => [entry.id as number, view.contributions[index] ?? []]));
  const held = messages.filter((entry) => !gone.has(entry.id)).map((entry) => ({ id: entry.id, messages: contributed.get(entry.id) ?? [] }));
  const changed = await unquoted(held, here, quotesHeld);
  if ((await harness.snapshot(LiveDoc, root.id, context))?.run) return false;
  if (!changed) {
    // Behind a summary there may be earlier reports.
    const first = view.head ? 0 : Math.min(...gone);
    const may = messages.filter((entry) => !gone.has(entry.id) && entry.id > first);
    // What another edit took out stays out, whatever happens to that edit.
    const edits = heldBack(may.map((entry) => ({ id: entry.id, messages: entry.model ?? [] }))).map((edit): ContextEdit =>
      contributed.get(edit.target)?.length ? edit : { target: edit.target, action: "omit" },
    );
    if (edits.length > 0) {
      const written = await root.submit(
        { type: "write", requestId: `erased-held-back:${erased.epoch}`, entry: { kind: ERASED_HELD_BACK_ENTRY, edits, data: { epoch: erased.epoch } } },
        context,
      );
      if ((await written.status(context)).status !== "done") return false;
    }
  }
  const targets: ContextEdit[] = [
    ...[...gone].map((target) => ({ target: target as EntryId, action: "omit" as const })),
    ...[...(changed ?? [])].map(([target, messages]) => ({ target: target as EntryId, action: "replace" as const, messages })),
  ];
  if (targets.length > 0) {
    const omitted = await root.submit(
      { type: "write", requestId: `erased-omitted:${erased.epoch}`, entry: { kind: "stella.erased-omitted", edits: targets } },
      context,
    );
    if ((await omitted.status(context)).status !== "done") return false;
  }
  const marker = view.head;
  if (marker && isSummaryMarker(marker) && !isErasedSummaryNotice(textOf(marker.model?.[0]))) {
    const kept = messages[0];
    const known = (marker.data as { journalCheckpoint?: unknown } | undefined)?.journalCheckpoint;
    const seq = typeof known === "number" ? known : journalSeqOf(kept) === undefined ? undefined : journalSeqOf(kept)! - 1;
    const replaced = await root.submit(
      {
        type: "write",
        requestId: `erased-summary:${erased.epoch}`,
        entry: {
          kind: CompactionEntry.kind,
          head: kept?.id ?? "self",
          model: [{ role: "user", content: seq === undefined ? ERASED_SUMMARY_NOTICE : standInSummary(undefined, seq), timestamp: Date.now() }],
          data: { reason: "threshold", ...(typeof known === "number" ? { journalCheckpoint: known } : {}) },
        },
      },
      context,
    );
    if ((await replaced.status(context)).status !== "done") return false;
  }
  await beforeDone();
  await harness.commit(async (tx) => {
    const doc = await tx.doc(JournalSyncDoc, root.id);
    doc.cleaned = { ...here, here: Date.now() };
    return undefined;
  }, context);
  return true;
}

/**
 * What this store still has from before `keptId`, for the notes written again after an erase: the newest `maxChars` or
 * so, in order, without summaries, erased messages and messages taken out of the context.
 */
export async function messagesBefore(
  harness: Harness,
  root: Conversation,
  keptId: EntryId,
  maxChars: number,
  toolResultChars: number,
  erased: Pick<ErasedHere, "at" | "skew">,
  quotesHeld: QuotesHeld,
  context: Context,
): Promise<Message[]> {
  const found: EntryRecord[] = [];
  const omitted = new Set<number>();
  let room = maxChars;
  await harness.commit(async (tx) => {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanEntries({ conversationId: root.id, order: "descending" }, SCAN_PAGE, cursor);
      for (const entry of page.items) {
        for (const edit of entry.edits ?? []) if (edit.action === "omit") omitted.add(edit.target);
        if (entry.id >= keptId || room <= 0) continue;
        // A context the user cleared stays cleared.
        if (entry.kind === ResetEntry.kind && !isSummaryMarker(entry)) {
          room = 0;
          break;
        }
        const message = entry.model?.[0];
        if (!message || isSummaryMarker(entry) || omitted.has(entry.id) || isErasedMessage(message)) continue;
        if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") continue;
        const size = JSON.stringify(message.content).length;
        room -= message.role === "toolResult" ? Math.min(size, toolResultChars) : size;
        found.push(entry);
      }
      cursor = room > 0 ? page.next : undefined;
    } while (cursor !== undefined);
    return undefined;
  }, context);
  const entries = found.reverse();
  const drop = reportTurns(entries, erased);
  const kept = entries.filter((entry) => !drop.has(entry.id) && !omitted.has(entry.id)).map((entry) => ({ id: entry.id as number, messages: [entry.model![0]!] }));
  const changed = await unquoted(kept, erased, quotesHeld);
  if (!changed) return kept.flatMap(({ messages }) => messages.filter((message) => message.role === "user" && !isWrittenByAgent(message)));
  return kept.flatMap(({ id, messages }) => changed.get(id) ?? messages);
}
