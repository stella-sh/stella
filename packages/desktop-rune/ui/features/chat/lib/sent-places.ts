import type { MessageRecord } from "@stella/contracts/local-chat";
import { uiState } from "@/platform/ui-state";

/**
 * Where a message was sent when it goes out some time after Send: a dictation sent before its
 * transcript is in. Its bubble shows at Send, below what was there; the message itself is sent,
 * and recorded, only once the transcript is in, so a reply that landed in between is recorded
 * before it. That reply showed below the bubble, though, and stays there: the newest chat record
 * at Send is kept for the message, as a message sent while Stella was busy keeps its own
 * (`keepRepliesBelowQueuedRows`), through the bubble, the send and the recorded message alike.
 */

const KEY_PREFIX = "stella.sentPlaces:";
/** Only the latest few are kept per chat: older ones sit above every reply that could pass them. */
const KEPT_PER_CHAT = 40;

/**
 * The newest record of the chat on screen at Send, and the newest entry of its computer's runtime
 * when a computer runs it (a reply shows from the runtime a moment before it is recorded).
 */
export type SentPlace = { sequence?: number; entry?: number };

const placeNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const sentPlaceOf = (value: unknown): SentPlace | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const sequence = placeNumber((value as SentPlace).sequence);
  const entry = placeNumber((value as SentPlace).entry);
  if (sequence === undefined && entry === undefined) return undefined;
  return { ...(sequence !== undefined ? { sequence } : {}), ...(entry !== undefined ? { entry } : {}) };
};

// Read from the shared ui state each time, never cached: another window of this app may have kept
// a place for the same chat since.
const read = (conversationId: string): Map<string, SentPlace> => {
  const places = new Map<string, SentPlace>();
  try {
    const stored: unknown = JSON.parse(uiState.getItem(KEY_PREFIX + conversationId) ?? "{}");
    for (const [id, value] of Object.entries(stored as Record<string, unknown>)) {
      const place = sentPlaceOf(value);
      if (place) places.set(id, place);
    }
  } catch {}
  return places;
};

const write = (conversationId: string, places: Map<string, SentPlace>): void => {
  while (places.size > KEPT_PER_CHAT) places.delete(places.keys().next().value!);
  uiState.setItem(KEY_PREFIX + conversationId, JSON.stringify(Object.fromEntries(places)));
};

export const sentPlaces = {
  /** `messageId` was sent at `sent`. */
  keep(conversationId: string, messageId: string, sent: SentPlace): void {
    const place = sentPlaceOf(sent);
    if (!place) return;
    const places = read(conversationId);
    places.delete(messageId);
    places.set(messageId, place);
    write(conversationId, places);
  },

  /**
   * The message sent as `clientId` is recorded as `recordedId` (the cloud's dispatch id): its place
   * goes with it, for when the chat is opened again and shows it under that id.
   */
  recordedAs(conversationId: string | null, clientId: string, recordedId: string): void {
    if (!conversationId || clientId === recordedId) return;
    const places = read(conversationId);
    const place = places.get(clientId);
    if (!place || places.has(recordedId)) return;
    places.set(recordedId, place);
    write(conversationId, places);
  },

  of(conversationId: string | null): ReadonlyMap<string, SentPlace> | undefined {
    if (!conversationId) return undefined;
    const places = read(conversationId);
    return places.size > 0 ? places : undefined;
  },
};

/**
 * The message with the place it was sent at, when one was kept for it: that place wins over the
 * one it was given when it went out, which is later.
 */
export const withSentPlace = (
  message: MessageRecord,
  places: ReadonlyMap<string, SentPlace> | undefined,
): MessageRecord => {
  if (!places || message.type !== "user_message") return message;
  const origin = message.payload?.originUserMessageId;
  const place = places.get(message._id) ?? (typeof origin === "string" ? places.get(origin) : undefined);
  if (!place) return message;
  const { sentAfterEntry, sentAfterSequence, ...payload } = message.payload ?? {};
  if (sentAfterEntry === place.entry && sentAfterSequence === place.sequence) return message;
  return {
    ...message,
    payload: {
      ...payload,
      ...(place.sequence !== undefined ? { sentAfterSequence: place.sequence } : {}),
      ...(place.entry !== undefined ? { sentAfterEntry: place.entry } : {}),
    },
  };
};
