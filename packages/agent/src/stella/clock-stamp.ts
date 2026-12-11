import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Conversation, Cursor, EntryId } from "@earendil-works/pi-durable";
import { formatDateTimeReminder, wrapSystemReminder } from "@stella/contracts/message-timestamp";

/** A message that starts Stella's turn carries the date and time when none did in this long. */
export const CLOCK_STAMP_GAP_MS = 5 * 60_000;

const INITIAL_PAGE = 8;
const PAGE = 50;
// `<current-time>` is the cloud's earlier form, still in older conversations.
const STAMP_RE = /Current date and time: |<current-time>/;

const carriesStamp = (message: Message): boolean =>
  message.role === "user" &&
  (typeof message.content === "string"
    ? STAMP_RE.test(message.content)
    : message.content.some((part) => part.type === "text" && STAMP_RE.test(part.text)));

type ClockStampTail = {
  latestEntryId: number;
  floorId: number;
  lastStampEntryId: number;
  lastStampAt: number;
  checkedAt: number;
};

const tailByConversation = new WeakMap<Conversation, ClockStampTail>();

/** The hidden date-and-time line for a message `root` takes in at `now`, or undefined when one went in less than five minutes ago. */
export async function clockStamp(
  root: Conversation,
  now: number,
  timezone: string | undefined,
  context: Context,
): Promise<string | undefined> {
  const cached = tailByConversation.get(root);
  if (cached && now >= cached.checkedAt - 60_000) {
    let cursor: Cursor | undefined;
    do {
      const page = await root.entries(
        { minEntryId: (cached.latestEntryId + 1) as EntryId, order: "ascending" },
        PAGE,
        cursor,
        context,
      );
      for (const entry of page.items) {
        if (entry.id > cached.latestEntryId) cached.latestEntryId = entry.id;
        if (entry.head !== undefined) cached.floorId = Math.max(cached.floorId, entry.head);
        for (const message of entry.model ?? []) {
          if (carriesStamp(message) && entry.id >= cached.floorId) {
            cached.lastStampEntryId = entry.id;
            cached.lastStampAt = message.timestamp;
          }
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    cached.checkedAt = now;
    if (
      cached.lastStampEntryId > 0 &&
      cached.lastStampEntryId >= cached.floorId &&
      now - cached.lastStampAt < CLOCK_STAMP_GAP_MS
    ) {
      return undefined;
    }
    return wrapSystemReminder(formatDateTimeReminder(now, timezone));
  }

  let latestEntryId = 0;
  let floor = 0;
  let lastStampEntryId = 0;
  let lastStampAt = 0;
  let cursor: Cursor | undefined;
  let first = true;
  scan: do {
    const page = await root.entries({}, first ? INITIAL_PAGE : PAGE, cursor, context);
    first = false;
    for (const entry of page.items) {
      if (entry.id > latestEntryId) latestEntryId = entry.id;
      if (entry.id < floor) break scan;
      if (entry.head !== undefined) floor = Math.max(floor, entry.head);
      for (const message of entry.model ?? []) {
        if (now - message.timestamp >= CLOCK_STAMP_GAP_MS) break scan;
        if (carriesStamp(message)) {
          lastStampEntryId = entry.id;
          lastStampAt = message.timestamp;
          break scan;
        }
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);

  tailByConversation.set(root, {
    latestEntryId,
    floorId: floor,
    lastStampEntryId,
    lastStampAt,
    checkedAt: now,
  });

  if (lastStampEntryId > 0) return undefined;
  return wrapSystemReminder(formatDateTimeReminder(now, timezone));
}
