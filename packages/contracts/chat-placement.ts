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

export type QueuedPlace = { entry: number; sequence?: number } | { entry?: number; sequence: number };

export type QueuedRowView =
  | { kind: "reply"; entry?: number; sequence?: number }
  | { kind: "message"; sentAfter?: QueuedPlace }
  | { kind: "other" };

const finishedAfter = (reply: { entry?: number; sequence?: number }, place: QueuedPlace): boolean => {
  if (place.sequence !== undefined && reply.sequence !== undefined) return reply.sequence > place.sequence;
  return place.entry !== undefined && reply.entry !== undefined && reply.entry > place.entry;
};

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
