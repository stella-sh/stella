import type { MessageRecord } from "@stella/contracts/local-chat";
import { uiState } from "@/platform/ui-state";

const KEY_PREFIX = "stella.sentPlaces:";
const KEPT_PER_CHAT = 40;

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
  keep(conversationId: string, messageId: string, sent: SentPlace): void {
    const place = sentPlaceOf(sent);
    if (!place) return;
    const places = read(conversationId);
    places.delete(messageId);
    places.set(messageId, place);
    write(conversationId, places);
  },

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
