import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  LiveDoc,
  ResetEntry,
  type Conversation,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
} from "@earendil-works/pi-durable";
import { isErasedMessage } from "@stella/contracts/erased-message";
import { ERASED_SUMMARY_NOTICE, isErasedSummaryNotice, standInSummary } from "@stella/contracts/erased-summary";
import type { JournalErased } from "@stella/contracts/journal-checkpoint";
import { serverNow } from "@stella/contracts/server-clock";
import { reportTurnEntries } from "../storage/agent-thread-scrub.ts";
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
 * Cleans this computer's copy of a conversation for an erase the cloud told it about: the erased memory updates leave
 * the model's context, and so does the summary, which was written with them in view. What replaces it keeps its place,
 * so nothing else moves. False while a reply is being written; the next look tries again.
 */
export async function cleanErasedContext(
  harness: Harness,
  root: Conversation,
  erased: JournalErased,
  /** Runs before the store counts as clean, so a stop in between does it again. */
  beforeDone: () => Promise<void>,
  context: Context,
): Promise<boolean> {
  // Nothing below waits for a reply by itself when there is nothing to take out, and an engine's session may be writing one.
  if ((await harness.snapshot(LiveDoc, root.id, context))?.run) return false;
  const here = { ...erased, skew: Date.now() - serverNow() };
  const view = await root.context(context);
  const messages = view.entries.filter((entry) => entry.id !== view.head?.id);
  const targets = [...reportTurns(messages, here)].map((target) => ({ target: target as EntryId, action: "omit" as const }));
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
  return entries.filter((entry) => !drop.has(entry.id) && !omitted.has(entry.id)).map((entry) => entry.model![0]!);
}
