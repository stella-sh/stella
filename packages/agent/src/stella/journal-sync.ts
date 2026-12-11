import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  defineDoc,
  defineEntry,
  InboxDoc,
  type Conversation,
  type Cursor,
  type EntryDraft,
  type EntryId,
  type EntryRecord,
  type Harness,
  LiveDoc,
  ResetEntry,
} from "@earendil-works/pi-durable";
import { isContextHandoffText } from "@stella/contracts/context-handoff";
import type { JournalCheckpoint, JournalCheckpointFirstKept } from "@stella/contracts/journal-checkpoint";
import { boundedReplay } from "./doc-checkpoint.ts";
import { notifyMessageIds, recordMessageIds, recordMessageIdsInTx } from "./message-ids.ts";

export type JournalMessage = {
  seq: number;
  turnId: string;
  role: "user" | "assistant" | "toolResult";
  hidden: boolean;
  message: Message;
  clientMsgId?: string;
};

type JournalOpenTurn = {
  localTurnId: string;
  leaseToken: string;
  ownerGeneration: string;
  entries: number[];
};

export type MirrorTurn =
  | { s: "beginning"; localTurnId: string }
  | {
      s: "held";
      localTurnId: string;
      leaseToken: string;
      ownerGeneration: string;
      entries: number[];
      holder: string;
    }
  | { s: "ending"; localTurnId: string }
  | { s: "lost"; localTurnId: string; reason: string }
  | { s: "finished"; localTurnId: string };

export type MirrorEvent =
  | { e: "begin" }
  | { e: "begun"; leaseToken: string; ownerGeneration: string; holder: string }
  | { e: "refused"; reason: string }
  | { e: "entry"; entryId: number }
  | { e: "lease_lost"; reason: string }
  | { e: "ending" }
  | { e: "finished" }
  | { e: "finish_failed"; reason: string };

export const mirrorTransition = (
  turn: MirrorTurn | undefined,
  localTurnId: string,
  event: MirrorEvent,
): MirrorTurn | undefined => {
  const s = turn?.s;
  switch (event.e) {
    case "begin":
      return turn ?? { s: "beginning", localTurnId };
    case "begun":
      return s === undefined || s === "beginning" || s === "held"
        ? {
            s: "held",
            localTurnId,
            leaseToken: event.leaseToken,
            ownerGeneration: event.ownerGeneration,
            entries: turn?.s === "held" ? turn.entries : [],
            holder: event.holder,
          }
        : turn;
    case "refused":
    case "lease_lost":
      return s === undefined || s === "beginning" || s === "held"
        ? { s: "lost", localTurnId, reason: event.reason }
        : turn;
    case "entry":
      return turn?.s === "held" && !turn.entries.includes(event.entryId)
        ? { ...turn, entries: [...turn.entries, event.entryId] }
        : turn;
    case "ending":
      return s === "held" ? { s: "ending", localTurnId } : turn;
    case "finished":
      return s === "ending" ? { s: "finished", localTurnId } : turn;
    case "finish_failed":
      return s === "held" || s === "ending"
        ? { s: "lost", localTurnId, reason: event.reason }
        : turn;
  }
};

const SETTLED_TURNS_KEPT = 16;

export const mirrorTurnsOf = (state: Readonly<JournalSyncState>): MirrorTurn[] =>
  state.turns ?? (state.open ? [{ s: "held", ...state.open, holder: "" }] : []);

export const applyMirrorEvents = (
  turns: readonly MirrorTurn[],
  events: ReadonlyArray<readonly [string, MirrorEvent]>,
): MirrorTurn[] => {
  const byId = new Map(turns.map((turn) => [turn.localTurnId, turn]));
  for (const [localTurnId, event] of events) {
    const next = mirrorTransition(byId.get(localTurnId), localTurnId, event);
    if (next) {
      byId.delete(localTurnId);
      byId.set(localTurnId, next);
    }
  }
  const all = [...byId.values()];
  const settled = all.filter((turn) => turn.s === "lost" || turn.s === "finished");
  const drop = new Set<MirrorTurn>(settled.slice(0, Math.max(0, settled.length - SETTLED_TURNS_KEPT)));
  return all.filter((turn) => !drop.has(turn));
};

export type JournalSyncState = {
  syncId?: string;
  importedSeq?: number;
  seededFromSeq?: number;
  publishedCheckpoint?: number;
  adoptedCheckpoint?: number;
  mirrored?: number;
  relayed?: string[];
  turns?: MirrorTurn[];
  /** Before `turns`; read once by `mirrorTurnsOf` and dropped on the next save. */
  open?: JournalOpenTurn;
  epoch?: number;
};

export const JournalSyncDoc = defineDoc<JournalSyncState>({
  kind: "stella.journal-sync",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({}),
  checkpointWhen: boundedReplay,
});

const ENTRY_KIND = { user: "pi.user", assistant: "pi.assistant", toolResult: "pi.tool-result" } as const;

export const JournalContextStartEntry = defineEntry("stella.journal-context-start");

const ALIGN_SCAN_PAGE = 64;

export type JournalStart = {
  contextStartSeq: number;
  checkpoint?: JournalCheckpoint;
};

export type JournalSeed = { fromSeq: number; checkpoint?: JournalCheckpoint };

export const journalImportAfter = async (
  state: Readonly<JournalSyncState> | undefined,
  start: () => JournalStart | Promise<JournalStart>,
): Promise<{ after: number; seed?: JournalSeed }> => {
  if (state?.importedSeq !== undefined) return { after: state.importedSeq };
  const { contextStartSeq, checkpoint } = await start();
  return checkpoint
    ? { after: checkpoint.throughSeq, seed: { fromSeq: checkpoint.throughSeq + 1, checkpoint } }
    : { after: contextStartSeq - 1, seed: { fromSeq: contextStartSeq } };
};

const journalCheckpointOf = (entry: Pick<EntryRecord, "data"> | undefined): number | undefined => {
  const seq = (entry?.data as { journalCheckpoint?: unknown } | undefined)?.journalCheckpoint;
  return typeof seq === "number" ? seq : undefined;
};

const messageText = (message: Message | undefined): string => {
  if (!message || message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
};

export const isSummaryMarker = (entry: Pick<EntryRecord, "kind" | "model">): boolean =>
  entry.kind === CompactionEntry.kind || (entry.kind === ResetEntry.kind && isContextHandoffText(messageText(entry.model?.[0])));

export async function checkpointToPublish(
  harness: Harness,
  root: Conversation,
  ownTurnOf: (
    prompt: EntryRecord,
  ) => JournalCheckpointFirstKept | undefined | Promise<JournalCheckpointFirstKept | undefined>,
  context: Context,
): Promise<{ markerId: EntryId; summary: string; firstKept: JournalCheckpointFirstKept } | undefined> {
  const found = await harness.commit(async (tx) => {
    const doc = await tx.doc(JournalSyncDoc, root.id);
    const marker = await tx.latestHeadMarker(root.id);
    if (
      !marker ||
      !isSummaryMarker(marker) ||
      journalCheckpointOf(marker) !== undefined ||
      journalSeqOf(marker) !== undefined ||
      (doc.publishedCheckpoint ?? 0) >= marker.id
    ) {
      return undefined;
    }
    const summary = messageText(marker.model?.[0]);
    if (!summary) return undefined;
    const kept = await tx.entry(marker.head);
    const keptSeq = journalSeqOf(kept);
    if (keptSeq !== undefined) return { markerId: marker.id, summary, firstKept: { seq: keptSeq } as const };
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanEntries(
        { conversationId: root.id, order: "descending", maxEntryId: marker.head },
        ALIGN_SCAN_PAGE,
        cursor,
      );
      for (const entry of page.items) {
        if (entry.kind !== ENTRY_KIND.user) continue;
        const seq = journalSeqOf(entry);
        return seq === undefined
          ? { markerId: marker.id, summary, prompt: entry }
          : { markerId: marker.id, summary, firstKept: { seq } as const };
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
  }, context);
  if (!found) return undefined;
  if (found.firstKept) return { markerId: found.markerId, summary: found.summary, firstKept: found.firstKept };
  if (!found.prompt) return undefined;
  const firstKept = await ownTurnOf(found.prompt);
  return firstKept ? { markerId: found.markerId, summary: found.summary, firstKept } : undefined;
}

export async function recordEngineCompaction(
  harness: Harness,
  root: Conversation,
  compaction: { id: string; summary: string; engine: string; preservedMessages?: number },
  context: Context,
): Promise<boolean> {
  const messageKinds = new Set<string>(Object.values(ENTRY_KIND));
  const head = await harness.commit(async (tx) => {
    let skip = compaction.preservedMessages ?? 0;
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanEntries({ conversationId: root.id, order: "descending" }, ALIGN_SCAN_PAGE, cursor);
      for (const entry of page.items) {
        if (!messageKinds.has(entry.kind)) continue;
        if (skip > 0) {
          skip -= 1;
          continue;
        }
        if (entry.kind === ENTRY_KIND.user) return entry.id;
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
  }, context);
  if (head === undefined) return false;
  await root.submit(
    {
      type: "write",
      requestId: `engine-compaction:${compaction.id}`,
      entry: {
        kind: CompactionEntry.kind,
        head,
        model: [{ role: "user", content: compaction.summary, timestamp: Date.now() }],
        data: { reason: "threshold", engine: compaction.engine },
      },
    },
    context,
  );
  return true;
}

export async function noteCheckpointPublished(
  harness: Harness,
  root: Conversation,
  markerId: EntryId,
  context: Context,
): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(JournalSyncDoc, root.id);
    doc.publishedCheckpoint = Math.max(doc.publishedCheckpoint ?? 0, markerId);
    return undefined;
  }, context);
}

export async function alignJournalContext(
  harness: Harness,
  root: Conversation,
  contextStartSeq: number,
  context: Context,
): Promise<boolean> {
  return await harness.commit(async (tx) => {
    const doc = await tx.doc(JournalSyncDoc, root.id);
    if (doc.importedSeq === undefined || doc.seededFromSeq !== undefined) return false;
    doc.seededFromSeq = contextStartSeq;
    const marker = await tx.latestHeadMarker(root.id);
    let firstKept: EntryId | undefined;
    let older: EntryId | undefined;
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanEntries({ conversationId: root.id, order: "descending" }, ALIGN_SCAN_PAGE, cursor);
      for (const entry of page.items) {
        const seq = journalSeqOf(entry);
        if (seq !== undefined && seq < contextStartSeq) {
          older = entry.id;
          break;
        }
        if (entry.kind === ENTRY_KIND.user) firstKept = entry.id;
      }
      cursor = page.next;
    } while (older === undefined && cursor !== undefined);
    if (older === undefined || (marker && marker.head > older)) return false;
    await tx.appendEntry(root.id, { kind: JournalContextStartEntry.kind, head: firstKept ?? "self" });
    doc.importedSeq = Math.max(doc.importedSeq, contextStartSeq - 1);
    return true;
  }, context);
}

/**
 * Takes another computer's checkpoint as this context's boundary: its summary, then everything this context holds past
 * the checkpoint, from the first entry beyond it whatever its role. With nothing past it here yet, the boundary is only
 * placed while the chat is idle, in the commit that checks it, so nothing that lands meanwhile falls before it.
 */
export async function adoptJournalCheckpoint(
  harness: Harness,
  root: Conversation,
  checkpoint: JournalCheckpoint,
  context: Context,
): Promise<boolean> {
  const summary = () => ({
    kind: CompactionEntry.kind,
    model: [{ role: "user" as const, content: checkpoint.summary, timestamp: Date.now() }],
    data: { reason: "threshold", journalCheckpoint: checkpoint.throughSeq },
  });
  const plan = await harness.commit(async (tx) => {
    const doc = await tx.doc(JournalSyncDoc, root.id);
    if ((doc.adoptedCheckpoint ?? -1) >= checkpoint.throughSeq) return undefined;
    if ((doc.importedSeq ?? -1) < checkpoint.throughSeq) return undefined;
    const marker = await tx.latestHeadMarker(root.id);
    if (marker && journalCheckpointOf(marker) !== undefined && journalCheckpointOf(marker)! >= checkpoint.throughSeq) {
      return undefined;
    }
    // This context's own boundary, published from here: taking it again would only restart the engine's session.
    if (marker && isSummaryMarker(marker) && messageText(marker.model?.[0]) === checkpoint.summary) {
      doc.adoptedCheckpoint = Math.max(doc.adoptedCheckpoint ?? -1, checkpoint.throughSeq);
      return undefined;
    }
    let head: EntryId | undefined;
    let covered = false;
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanEntries({ conversationId: root.id, order: "descending" }, ALIGN_SCAN_PAGE, cursor);
      for (const entry of page.items) {
        if (marker && entry.id < marker.head) break;
        const seq = journalSeqOf(entry);
        if (seq !== undefined && seq <= checkpoint.throughSeq) {
          covered = true;
          break;
        }
        if (entry.model?.length) head = entry.id;
      }
      if (covered || (marker && page.items.some((entry) => entry.id < marker.head))) break;
      cursor = page.next;
    } while (cursor !== undefined);
    if (!covered) return undefined;
    if (marker && head !== undefined && head <= marker.head) return undefined;
    if (head === undefined) {
      if ((await tx.doc(LiveDoc, root.id)).run) return undefined;
      await tx.appendEntry(root.id, { ...summary(), head: "self" });
      doc.adoptedCheckpoint = Math.max(doc.adoptedCheckpoint ?? -1, checkpoint.throughSeq);
      return { placed: true as const };
    }
    return { head };
  }, context);
  if (!plan) return false;
  if ("placed" in plan) return true;
  const submission = await root.submit(
    { type: "write", requestId: `journal-checkpoint:${checkpoint.throughSeq}`, entry: { ...summary(), head: plan.head } },
    context,
  );
  if ((await submission.status(context)).status !== "done") return true;
  await harness.commit(async (tx) => {
    const doc = await tx.doc(JournalSyncDoc, root.id);
    doc.adoptedCheckpoint = Math.max(doc.adoptedCheckpoint ?? -1, checkpoint.throughSeq);
    return undefined;
  }, context);
  return true;
}

export const journalSeqOf = (entry: Pick<EntryRecord, "data"> | undefined): number | undefined => {
  const seq = (entry?.data as { journalSeq?: unknown } | undefined)?.journalSeq;
  return typeof seq === "number" ? seq : undefined;
};

/** A prompt written here that opens a turn of this computer's own in the chat's journal. */
export const startsJournalTurn = (entry: Pick<EntryRecord, "kind" | "model" | "data">): boolean => {
  const message = entry.model?.[0] as (Message & { source?: string }) | undefined;
  if (!message || entry.kind !== "pi.user" || message.role !== "user" || message.source === "voice") return false;
  return (entry.data as { localOnly?: unknown } | undefined)?.localOnly !== true && journalSeqOf(entry) === undefined;
};

const asWritten = ({ message, hidden, clientMsgId, seq }: JournalMessage): Message => {
  if (message.role !== "user") return message;
  const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  return {
    ...message,
    content: parts.map((part, index) => {
      const marks = {
        ...(part as { stella?: Record<string, unknown> }).stella,
        ...(hidden && part.type === "text" ? { hidden: true } : {}),
        ...(clientMsgId && index === 0 ? { clientMsgId } : {}),
        ...(!hidden && index === 0 ? { seq } : {}),
      };
      return Object.keys(marks).length > 0 ? { ...part, stella: marks } : part;
    }),
  } as Message;
};

const journalEntryDraft = (record: JournalMessage): EntryDraft =>
  record.role === "user" && isContextHandoffText(messageText(record.message))
    ? { kind: ResetEntry.kind, head: "self", model: [asWritten(record)], data: { journalSeq: record.seq } }
    : { kind: ENTRY_KIND[record.role], model: [asWritten(record)], data: { journalSeq: record.seq } };

export async function importJournal(
  harness: Harness,
  root: Conversation,
  messages: readonly JournalMessage[],
  throughSeq: number,
  context: Context,
  seed?: JournalSeed,
  extraMessageIds?: ReadonlyArray<readonly [clientMsgId: string, seq: number]>,
): Promise<number> {
  const initial = await harness.snapshot(JournalSyncDoc, root.id, context);
  const checkpoint = seed?.checkpoint;
  const hasMessageIds = Boolean(extraMessageIds && extraMessageIds.length > 0);
  const initialImported = initial?.importedSeq ?? -1;
  if (
    messages.length === 0 &&
    !hasMessageIds &&
    !(checkpoint && initial?.importedSeq === undefined) &&
    throughSeq <= initialImported
  ) {
    return 0;
  }

  // Fast batched path: when the conversation is idle (no live run and no queued inbox items),
  // append the checkpoint (if any), all new journal entries, message IDs, and the updated
  // importedSeq/mirrored watermarks in a single SQLite transaction instead of one root.submit() per row.
  const batched = await harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, root.id);
    const inbox = await tx.doc(InboxDoc, root.id);
    if (live.run !== undefined || inbox.items.length > 0) {
      return { batched: false as const };
    }
    const doc = await tx.doc(JournalSyncDoc, root.id);
    const reqId = (seq: number) => (doc.epoch ? `journal:${doc.epoch}:${seq}` : `journal:${seq}`);
    const applyCheckpoint = Boolean(checkpoint && doc.importedSeq === undefined);
    const effectiveImported = applyCheckpoint ? checkpoint!.throughSeq : (doc.importedSeq ?? -1);
    const toWrite = messages.filter((record) => record.seq > effectiveImported);

    // Perform ALL table reads before the first table write (pi-durable ReadAfterWrite rule).
    const lastId =
      applyCheckpoint || toWrite.length > 0
        ? ((await tx.scanEntries({ conversationId: root.id, order: "descending" }, 1)).items[0]?.id ?? 0)
        : 0;
    const existing = new Set<number>();
    if (toWrite.length > 0 && (await tx.submissionByRequest(root.id, reqId(toWrite[0]!.seq)))) {
      for (const record of toWrite) {
        if (await tx.submissionByRequest(root.id, reqId(record.seq))) existing.add(record.seq);
      }
    }

    let newestId: number = lastId;
    if (applyCheckpoint && checkpoint && seed) {
      newestId = (
        await tx.appendEntry(root.id, {
          kind: CompactionEntry.kind,
          head: "self",
          model: [{ role: "user", content: checkpoint.summary, timestamp: Date.now() }],
          data: { reason: "threshold", journalCheckpoint: checkpoint.throughSeq },
        })
      ).id;
      doc.seededFromSeq = seed.fromSeq;
      doc.importedSeq = checkpoint.throughSeq;
    }
    let written = 0;
    for (const record of toWrite) {
      if (existing.has(record.seq)) continue;
      newestId = (await tx.appendEntry(root.id, journalEntryDraft(record))).id;
      written += 1;
    }
    // Every entry appended above carries `journalSeq` or `journalCheckpoint`, so `journalMirror`
    // skips them all; advancing `mirrored` here when already caught up avoids re-scanning them.
    if (newestId > lastId && (doc.mirrored ?? 0) >= lastId) {
      doc.mirrored = newestId;
    }
    const recordedIds = hasMessageIds
      ? await recordMessageIdsInTx(tx, root.id, extraMessageIds!)
      : [];
    if (throughSeq > effectiveImported) {
      if (doc.importedSeq === undefined && seed) doc.seededFromSeq = seed.fromSeq;
      doc.importedSeq = Math.max(doc.importedSeq ?? -1, throughSeq);
    }
    return { batched: true as const, written, recordedIds };
  }, context);

  if (batched.batched) {
    if (batched.recordedIds.length > 0) notifyMessageIds(batched.recordedIds);
    return batched.written;
  }

  // Busy path: queue writes via root.submit() so they land cleanly at the next turn boundary.
  let state = initial;
  if (checkpoint && state?.importedSeq === undefined) {
    state = await harness.commit(async (tx) => {
      const doc = await tx.doc(JournalSyncDoc, root.id);
      if (doc.importedSeq === undefined) {
        await tx.appendEntry(root.id, {
          kind: CompactionEntry.kind,
          head: "self",
          model: [{ role: "user", content: checkpoint.summary, timestamp: Date.now() }],
          data: { reason: "threshold", journalCheckpoint: checkpoint.throughSeq },
        });
        doc.seededFromSeq = seed.fromSeq;
        doc.importedSeq = checkpoint.throughSeq;
      }
      return { ...doc };
    }, context);
  }
  const imported = state?.importedSeq ?? -1;
  const requestId = (seq: number) => (state?.epoch ? `journal:${state.epoch}:${seq}` : `journal:${seq}`);
  let written = 0;
  for (const record of messages) {
    if (record.seq <= imported) continue;
    await root.submit(
      {
        type: "write",
        requestId: requestId(record.seq),
        entry: journalEntryDraft(record),
      },
      context,
    );
    written += 1;
  }
  if (hasMessageIds) {
    await recordMessageIds(harness, root.id, extraMessageIds!, context);
  }
  if (throughSeq > imported) {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(JournalSyncDoc, root.id);
      if (doc.importedSeq === undefined && seed) doc.seededFromSeq = seed.fromSeq;
      doc.importedSeq = Math.max(doc.importedSeq ?? -1, throughSeq);
      return undefined;
    }, context);
  }
  return written;
}
