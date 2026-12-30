import type { Context } from "@earendil-works/chord/context";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { isImageRef, MISSING_IMAGE_NOTE, originalImageRef } from "@stella/contracts/conversation-image-ref";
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
  type Tx,
} from "@earendil-works/pi-durable";
import { messageAsWritten } from "@stella/contracts/inline-views";
import { isContextHandoffText } from "@stella/contracts/context-handoff";
import { isErasedMessage } from "@stella/contracts/erased-message";
import { isStandInSummary, standInSummary, standInThrough } from "@stella/contracts/erased-summary";
import { REACTION_ENTRY_KIND, reactionOfReply, type ReactionEntryData } from "@stella/contracts/reply-refs";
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
  relayFailed?: string[];
  turns?: MirrorTurn[];
  open?: JournalOpenTurn;
  epoch?: number;
  /** The last erase this store was cleaned for, when the cloud made it and when it was cleaned here. */
  cleaned?: { epoch: number; at: number; here: number; skew?: number };
  scrub?: JournalScrub;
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
  /** Nothing is stored for this conversation. The server says the same to every account until the first message binds it to one. */
  empty?: true;
  checkpoint?: JournalCheckpoint;
};

/** Raised when an erase looks for more in the stored files than it did, so that each is looked through again. */
export const SCRUB_PASS = 2;

/** How far that erase is out of the stored files as well: `store` is when the chat's own file was done, `copies` the saved ones that are. */
export type JournalScrub = { epoch: number; pass?: number; store?: number; copies?: string[]; done?: boolean; failures?: number; retryAt?: number };

/** A turn in the journal: where its first message is, and its last one so far. */
export type JournalTurnSpan = { turnId: string; seq: number; end: number };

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

/** Whether a context starts where a catch-up was cut, with a placeholder or the notes written for it. */
export const startsCatchUp = (entry: Pick<EntryRecord, "data"> | undefined): boolean =>
  (entry?.data as { catchUp?: unknown } | undefined)?.catchUp === true;

const messageText = (message: Message | undefined): string => {
  if (!message || message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
};

export const isSummaryMarker = (entry: Pick<EntryRecord, "kind" | "model">): boolean =>
  entry.kind === CompactionEntry.kind || (entry.kind === ResetEntry.kind && isContextHandoffText(messageText(entry.model?.[0])));

/** Where a summary's kept part begins, as the cloud counts it: an own one that starts inside a turn counts from that turn's message. */
const keptFrom = async (tx: Tx, marker: EntryRecord & { head: EntryId }): Promise<{ entry: EntryRecord; seq?: number } | undefined> => {
  const placed = (entry: EntryRecord) => {
    const seq = journalSeqOf(entry);
    return { entry, ...(seq !== undefined ? { seq } : {}) };
  };
  const kept = await tx.entry(marker.head);
  if (kept && journalSeqOf(kept) !== undefined) return placed(kept);
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId: marker.conversationId, order: "descending", maxEntryId: marker.head },
      ALIGN_SCAN_PAGE,
      cursor,
    );
    const user = page.items.find((entry) => entry.kind === ENTRY_KIND.user);
    if (user) return placed(user);
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
};

export async function checkpointToPublish(
  harness: Harness,
  root: Conversation,
  ownTurnOf: (
    prompt: EntryRecord,
  ) => JournalCheckpointFirstKept | undefined | Promise<JournalCheckpointFirstKept | undefined>,
  context: Context,
): Promise<{ markerId: EntryId; summary: string; firstKept: JournalCheckpointFirstKept; catchUp: boolean } | undefined> {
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
    const catchUp = startsCatchUp(marker);
    const kept = await keptFrom(tx, marker);
    if (!kept) return undefined;
    return kept.seq === undefined
      ? { markerId: marker.id, summary, catchUp, prompt: kept.entry }
      : { markerId: marker.id, summary, catchUp, firstKept: { seq: kept.seq } as const };
  }, context);
  if (!found) return undefined;
  const { markerId, summary, catchUp } = found;
  if (found.firstKept) return { markerId, summary, catchUp, firstKept: found.firstKept };
  if (!found.prompt) return undefined;
  const firstKept = await ownTurnOf(found.prompt);
  return firstKept ? { markerId, summary, catchUp, firstKept } : undefined;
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

export async function adoptJournalCheckpoint(
  harness: Harness,
  root: Conversation,
  checkpoint: JournalCheckpoint,
  context: Context,
  /** The turn right after `throughSeq` in the journal: this store doesn't know where its own messages are there. */
  turnAfter?: (throughSeq: number) => Promise<JournalTurnSpan | undefined>,
): Promise<boolean> {
  const summary = (content = checkpoint.summary) => ({
    kind: CompactionEntry.kind,
    model: [{ role: "user" as const, content, timestamp: Date.now() }],
    data: { reason: "threshold", ...(content === checkpoint.summary ? { journalCheckpoint: checkpoint.throughSeq } : {}) },
  });
  // Notes for the place a stand-in holds take it: what the stand-in covers and what they cover is the same.
  const filled = isStandInSummary(checkpoint.summary)
    ? undefined
    : await (async () => {
        const standing = await harness.commit(async (tx) => {
          const marker = await tx.latestHeadMarker(root.id);
          if (!marker || !isSummaryMarker(marker) || !isStandInSummary(messageText(marker.model?.[0]))) return undefined;
          return { marker, kept: await keptFrom(tx, marker) };
        }, context);
        if (!standing) return undefined;
        const { marker, kept } = standing;
        const at = journalCheckpointOf(marker) ?? standInThrough(messageText(marker.model?.[0]));
        if (at !== undefined) {
          return Number(at) === checkpoint.throughSeq
            ? { id: marker.id, head: marker.head === marker.id ? ("self" as const) : marker.head, content: checkpoint.summary }
            : undefined;
        }
        const turn = kept && (await turnAfter?.(checkpoint.throughSeq));
        if (!turn || (kept.seq !== undefined ? kept.seq !== turn.seq : !turn.turnId.endsWith(`:${kept.entry.id}`))) return undefined;
        // This one starts inside that turn, the notes stop before it, and a context never starts earlier than it did.
        const content = marker.head === kept.entry.id ? checkpoint.summary : standInSummary(checkpoint.summary, turn.end);
        return { id: marker.id, head: marker.head === marker.id ? ("self" as const) : marker.head, content };
      })();
  const plan = await harness.commit(async (tx) => {
    const doc = await tx.doc(JournalSyncDoc, root.id);
    if (filled) {
      if ((await tx.latestHeadMarker(root.id))?.id !== filled.id) return undefined;
      return { head: filled.head, content: filled.content };
    }
    if ((doc.adoptedCheckpoint ?? -1) >= checkpoint.throughSeq) return undefined;
    if ((doc.importedSeq ?? -1) < checkpoint.throughSeq) return undefined;
    const marker = await tx.latestHeadMarker(root.id);
    if (marker && journalCheckpointOf(marker) !== undefined && journalCheckpointOf(marker)! >= checkpoint.throughSeq) {
      return undefined;
    }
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
    {
      type: "write",
      requestId: `journal-checkpoint:${checkpoint.throughSeq}${filled ? `:${filled.id}` : ""}`,
      entry: { ...summary("content" in plan ? plan.content : undefined), head: plan.head },
    },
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

const journalEntryDraft = (record: JournalMessage): EntryDraft => {
  const reaction = reactionOfReply(record.message);
  if (reaction) {
    const data: ReactionEntryData = { ...reaction, at: record.message.timestamp, journalSeq: record.seq };
    return { kind: REACTION_ENTRY_KIND, data };
  }
  const data = {
    journalSeq: record.seq,
    ...(record.role === "assistant" && record.turnId.startsWith("desktop:") ? { mirroredDesktop: true } : {}),
  };
  return record.role === "user" && isContextHandoffText(messageText(record.message))
    ? { kind: ResetEntry.kind, head: "self", model: [asWritten(record)], data }
    : { kind: ENTRY_KIND[record.role], model: [asWritten(record)], data };
};

/**
 * The bytes behind a stored-image reference the cloud left in its turns. "missing" when they are gone; "unsupported"
 * when the cloud does not answer image reads yet (the reference then stays, and the model gateway still resolves it for
 * Stella's own models). Throws when the read failed and is worth retrying.
 */
export type StoredImageReader = (ref: string) => Promise<{ mimeType: string; data: string } | "missing" | "unsupported">;

const IMAGE_READS_AT_ONCE = 4;

/** The stored image a part stands for: its own reference, or the full one a smaller picture names. */
const storedRefOf = (part: { type: string; data?: unknown }): string | undefined =>
  part.type !== "image" ? undefined : isImageRef(part.data) ? part.data : originalImageRef(part);

const holdsImageRef = (record: JournalMessage): boolean =>
  (record.role === "user" || record.role === "toolResult") &&
  Array.isArray(record.message.content) &&
  (record.message.content as Array<{ type: string; data?: unknown }>).some((part) => storedRefOf(part) !== undefined);

/**
 * Turns the cloud ran keep their images as stored-image references, which only Stella's storage can read; a model
 * this computer calls directly (an own key, a ChatGPT plan, a local model) rejects them, and every later request of
 * the chat with it. So the bytes come in with the turns: each reference is read once and replaced before the turn is
 * written here. A reference whose bytes are gone becomes a note. A smaller picture of a large message becomes its
 * stored one, and stays as it is when that is gone.
 */
export const withImageBytes = async (
  messages: readonly JournalMessage[],
  read: StoredImageReader | undefined,
): Promise<readonly JournalMessage[]> => {
  if (!read || !messages.some(holdsImageRef)) return messages;
  const refs = new Set<string>();
  for (const record of messages) {
    if (!holdsImageRef(record)) continue;
    for (const part of record.message.content as Array<{ type: string; data?: unknown }>) {
      const ref = storedRefOf(part);
      if (ref) refs.add(ref);
    }
  }
  const pending = [...refs];
  const found = new Map<string, Awaited<ReturnType<StoredImageReader>>>();
  const worker = async (): Promise<void> => {
    for (let ref = pending.shift(); ref !== undefined; ref = pending.shift()) found.set(ref, await read(ref));
  };
  await Promise.all(Array.from({ length: Math.min(IMAGE_READS_AT_ONCE, pending.length) }, worker));
  return messages.map((record) => {
    if (!holdsImageRef(record)) return record;
    const content = (record.message.content as Array<TextContent | ImageContent>).map((part) => {
      const ref = storedRefOf(part);
      if (part.type !== "image" || !ref) return part;
      const image = found.get(ref);
      if (image === "missing" && isImageRef(part.data)) return { type: "text" as const, text: MISSING_IMAGE_NOTE };
      if (!image || image === "missing" || image === "unsupported") return part;
      return { ...part, mimeType: image.mimeType, data: image.data };
    });
    return { ...record, message: { ...record.message, content } as Message };
  });
};

const ERASED_OMITTED_ENTRY_KIND = "stella.erased-omitted";

/**
 * Takes erased messages that an earlier import brought in out of the model's context; `importJournal` leaves them out
 * now. Nothing stored changes: one entry that omits them is added, and only to a chat that has any.
 */
export async function omitErasedMessages(root: Conversation, context: Context): Promise<number> {
  const view = await root.context(context);
  const targets = view.entries
    .filter((entry, index) => journalSeqOf(entry) !== undefined && view.contributions[index]?.some(isErasedMessage))
    .map((entry) => entry.id);
  if (targets.length === 0) return 0;
  await root.submit(
    {
      type: "write",
      requestId: `erased-omitted:${targets[0]}:${targets.at(-1)}:${targets.length}`,
      entry: { kind: ERASED_OMITTED_ENTRY_KIND, edits: targets.map((target) => ({ target, action: "omit" as const })) },
    },
    context,
  );
  return targets.length;
}

/**
 * Writes the journal's messages this store doesn't have yet. Erased ones stay out: the erase also takes away the
 * submission that shows a turn ran here, so its emptied messages come back as if another computer had written them.
 */
export async function importJournal(
  harness: Harness,
  root: Conversation,
  journalMessages: readonly JournalMessage[],
  throughSeq: number,
  context: Context,
  seed?: JournalSeed,
  extraMessageIds?: ReadonlyArray<readonly [clientMsgId: string, seq: number]>,
): Promise<number> {
  // Stella reads her earlier replies the way she writes them, not the form they sync in.
  const messages = journalMessages.filter((record) => !isErasedMessage(record.message)).map((record) => ({ ...record, message: messageAsWritten(record.message) }));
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
