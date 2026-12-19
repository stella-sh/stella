import type { EntryRecord } from "@earendil-works/pi-durable";
import type { JournalErased } from "@stella/contracts/journal-checkpoint";
import { isMemoryMergeThread, reportedThreadOf } from "@stella/contracts/memory-merge-traces";
import { journalSeqOf } from "./journal-sync.ts";

/** An erase as this computer cleaned for it: when it was done here, and how far this computer's clock ran ahead of the cloud's. */
export type ErasedHere = JournalErased & { here: number; skew?: number };

/** The memory updates an erase took away: every one reported up to then. One from after it stays. */
export const erasedThreads = (
  entries: Iterable<Pick<EntryRecord, "model" | "data">>,
  erased: Pick<ErasedHere, "at" | "skew">,
): ((threadId: string) => boolean) => {
  const later = new Set<string>();
  for (const entry of entries) {
    const message = entry.model?.[0];
    const threadId = reportedThreadOf(message);
    // Only what was said here carries this computer's clock.
    const at = erased.at + (journalSeqOf(entry) === undefined ? (erased.skew ?? 0) : 0);
    if (threadId && Number((message as { timestamp?: unknown }).timestamp) > at) later.add(threadId);
  }
  return (threadId) => isMemoryMergeThread(threadId) && !later.has(threadId);
};