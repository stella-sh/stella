export type ChatRowPlace = {
  id: string;
  ownerId?: string;
  sequence?: number;
  afterSequence?: number;
  beforeId?: string;
};

export const placeUnrecordedRows = <T>(
  recorded: readonly T[],
  unrecorded: readonly T[],
  placeOf: (row: T) => ChatRowPlace,
): T[] => {
  const out = recorded.map((row) => ({ row, place: placeOf(row) }));
  for (const row of unrecorded) {
    const place = placeOf(row);
    const at = insertionIndex(out, place);
    out.splice(at, 0, { row, place });
  }
  return out.map((entry) => entry.row);
};

const insertionIndex = (rows: readonly { place: ChatRowPlace }[], place: ChatRowPlace): number => {
  if (place.ownerId !== undefined) {
    const owner = rows.findLastIndex(
      (row) => row.place.id === place.ownerId || row.place.ownerId === place.ownerId,
    );
    if (owner >= 0) return owner + 1;
  }
  const firstReply = rows.findIndex((row) => row.place.ownerId === place.id);
  if (firstReply >= 0) return firstReply;
  if (place.beforeId !== undefined) {
    const before = rows.findIndex((row) => row.place.id === place.beforeId);
    if (before >= 0) return before;
  }
  if (place.afterSequence !== undefined) {
    const later = rows.findIndex(
      (row) =>
        row.place.ownerId === undefined &&
        row.place.sequence !== undefined &&
        row.place.sequence > place.afterSequence!,
    );
    if (later >= 0) return later;
  }
  return rows.length;
};

export class ChatRowAnchors {
  private readonly anchors = new Map<string, string | null>();

  insert<T>(rows: readonly T[], extras: readonly T[], idOf: (row: T) => string): T[] {
    const out = [...rows];
    for (const extra of extras) {
      const id = idOf(extra);
      const anchor = this.anchors.get(id);
      let at = anchor === null ? 0 : out.findIndex((row) => idOf(row) === anchor) + 1;
      if (anchor === undefined || (anchor !== null && at === 0)) {
        const newest = out.at(-1);
        this.anchors.set(id, newest === undefined ? null : idOf(newest));
        at = out.length;
      }
      while (at < out.length && this.anchors.get(idOf(out[at]!)) === anchor && anchor !== undefined) at += 1;
      out.splice(at, 0, extra);
    }
    return out;
  }
}

/**
 * Where a message the user sent while Stella was busy was sent, as Stella numbers the chat: after a
 * runtime entry (a computer's runtime marks it), after a record of the chat (the cloud marks it,
 * and a message still sending keeps the newest record it was sent after), or both (a message that
 * went out some time after Send keeps both from Send).
 */
export type QueuedPlace = { entry: number; sequence?: number } | { entry?: number; sequence: number };

export type QueuedRowView =
  /** Stella's reply, by the runtime entry and the chat record it finished as (either may be unknown). */
  | { kind: "reply"; entry?: number; sequence?: number }
  /** A message the user sees; without a place it was sent while Stella was idle. */
  | { kind: "message"; sentAfter?: QueuedPlace }
  | { kind: "other" };

/**
 * By the chat's records when both have one: they number every computer's replies alike, where a
 * runtime entry is only comparable within the computer that wrote it. A reply this computer's
 * runtime shows before it is recorded has only its entry, compared with this runtime's own.
 */
const finishedAfter = (reply: { entry?: number; sequence?: number }, place: QueuedPlace): boolean => {
  if (place.sequence !== undefined && reply.sequence !== undefined) return reply.sequence > place.sequence;
  return place.entry !== undefined && reply.entry !== undefined && reply.entry > place.entry;
};

/**
 * A message the user sends while Stella is still answering shows at once, below what is there; the
 * record has it after the answer the model finished meanwhile. That answer stays below it, as it
 * appeared, and below every later message sent before it finished. A message sent while Stella was
 * idle carries no place and nothing moves past it.
 */
export const keepRepliesBelowQueuedRows = <T>(rows: readonly T[], viewOf: (row: T) => QueuedRowView): T[] => {
  const views = rows.map(viewOf);
  const placedAfter = new Map<number, T[]>();
  const moved = new Set<number>();
  for (const [index, view] of views.entries()) {
    if (view.kind !== "reply" || (view.entry === undefined && view.sequence === undefined)) continue;
    let target = -1;
    for (let next = index + 1; next < rows.length; next += 1) {
      const later = views[next]!;
      if (later.kind !== "message") continue;
      if (later.sentAfter === undefined || !finishedAfter(view, later.sentAfter)) break;
      target = next;
    }
    if (target < 0) continue;
    moved.add(index);
    const after = placedAfter.get(target);
    if (after) after.push(rows[index]!);
    else placedAfter.set(target, [rows[index]!]);
  }
  if (moved.size === 0) return rows as T[];
  const out: T[] = [];
  for (const [index, row] of rows.entries()) {
    if (!moved.has(index)) out.push(row);
    const after = placedAfter.get(index);
    if (after) out.push(...after);
  }
  return out;
};
