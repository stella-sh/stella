import { registerParsePressureListener } from "./relay-body.js";

export const MAX_CONTINUATION_ENTRY_BYTES = 832 * 1024;
export const MAX_ISOLATE_CONTINUATION_BYTES = 8 * 1024 * 1024;
export const CONTINUATION_TTL_MS = 10 * 60_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type StoredContinuation = {
  key: string;
  ownerId: string;
  baseSettingsBytes: Uint8Array;
  itemsBytes: Uint8Array;
  inlinePayloads: ReadonlyMap<string, Uint8Array>;
  byteLength: number;
  expiresAt: number;
};

export type ContinuationSnapshot = {
  baseSettingsBytes: Uint8Array;
  itemsBytes: Uint8Array;
  inlinePayloads: ReadonlyMap<string, Uint8Array>;
};

export type ResponsesContinuationCache = {
  get(ownerId: string, generation: string | number, responseId: string, now: number): ContinuationSnapshot | null;
  setFromEncoded(
    ownerId: string,
    generation: string | number,
    responseId: string,
    baseSettingsBytes: Uint8Array,
    itemsBytes: Uint8Array,
    now: number,
    inlinePayloads?: ReadonlyMap<string, Uint8Array>,
  ): boolean;
  evictOwner(ownerId: string): void;
  evictAll(): void;
  byteLength(): number;
};

// Shared across all OwnerRelayGate instances in the isolate so the 8 MB cap is global per isolate.
const isolateEntries = new Map<string, StoredContinuation>();
let isolateBytes = 0;

const deleteEntry = (key: string): void => {
  const existing = isolateEntries.get(key);
  if (!existing) return;
  isolateEntries.delete(key);
  isolateBytes = Math.max(0, isolateBytes - existing.byteLength);
};

export const evictAllContinuationEntries = (): void => {
  isolateEntries.clear();
  isolateBytes = 0;
};

registerParsePressureListener(evictAllContinuationEntries);

const cacheKey = (ownerId: string, generation: string | number, responseId: string): string =>
  `${ownerId}\n${generation}\n${responseId}`;

const pruneExpired = (now: number): void => {
  for (const [key, entry] of isolateEntries) {
    if (entry.expiresAt <= now) deleteEntry(key);
  }
};

export const createResponsesContinuationCache = (): ResponsesContinuationCache => ({
  get(ownerId, generation, responseId, now) {
    const key = cacheKey(ownerId, generation, responseId);
    const entry = isolateEntries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      deleteEntry(key);
      return null;
    }
    // Refresh LRU order.
    isolateEntries.delete(key);
    isolateEntries.set(key, entry);
    return {
      baseSettingsBytes: entry.baseSettingsBytes,
      itemsBytes: entry.itemsBytes,
      inlinePayloads: entry.inlinePayloads,
    };
  },

  setFromEncoded(ownerId, generation, responseId, baseSettingsBytes, itemsBytes, now, inlinePayloads) {
    const keptPayloads = new Map<string, Uint8Array>();
    let payloadBytes = 0;
    if (inlinePayloads && inlinePayloads.size > 0) {
      for (const [marker, bytes] of inlinePayloads) {
        if (keptPayloads.has(marker)) continue;
        const markerBytes = encoder.encode(marker);
        if (containsBytes(baseSettingsBytes, markerBytes) || containsBytes(itemsBytes, markerBytes)) {
          keptPayloads.set(marker, bytes);
          payloadBytes += bytes.byteLength;
        }
      }
    }
    const byteLength = baseSettingsBytes.byteLength + itemsBytes.byteLength + payloadBytes;
    if (byteLength > MAX_CONTINUATION_ENTRY_BYTES) return false;
    pruneExpired(now);
    const key = cacheKey(ownerId, generation, responseId);
    deleteEntry(key);
    while (isolateBytes + byteLength > MAX_ISOLATE_CONTINUATION_BYTES && isolateEntries.size > 0) {
      const oldestKey = isolateEntries.keys().next().value;
      if (oldestKey === undefined) break;
      deleteEntry(oldestKey);
    }
    if (isolateBytes + byteLength > MAX_ISOLATE_CONTINUATION_BYTES) return false;
    isolateEntries.set(key, {
      key,
      ownerId,
      baseSettingsBytes,
      itemsBytes,
      inlinePayloads: keptPayloads,
      byteLength,
      expiresAt: now + CONTINUATION_TTL_MS,
    });
    isolateBytes += byteLength;
    return true;
  },

  evictOwner(ownerId) {
    for (const [key, entry] of isolateEntries) {
      if (entry.ownerId === ownerId) deleteEntry(key);
    }
  },

  evictAll() {
    evictAllContinuationEntries();
  },

  byteLength() {
    return isolateBytes;
  },
});

const PREV_ID_NEEDLE = encoder.encode('"previous_response_id"');
const CONVERSATION_NEEDLE = encoder.encode('"conversation"');

const containsBytes = (haystack: Uint8Array, needle: Uint8Array): boolean => {
  const limit = haystack.byteLength - needle.byteLength;
  if (limit < 0) return false;
  outer: for (let i = 0; i <= limit; i++) {
    if (haystack[i] !== needle[0]) continue;
    for (let j = 1; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
};

/** Zero-parse fast scan for Hop-1 continuation fields in raw UTF-8 request bytes. */
export const rawBytesMayHaveContinuation = (bytes: Uint8Array): boolean =>
  containsBytes(bytes, PREV_ID_NEEDLE) || containsBytes(bytes, CONVERSATION_NEEDLE);

/** Encodes base settings (all fields except input, stream, previous_response_id, conversation) + input items as raw UTF-8 buffers. */
export const encodeContinuationRequestBase = (
  requestJson: Record<string, unknown>,
): { baseSettingsBytes: Uint8Array; inputBytes: Uint8Array } | null => {
  if (!Array.isArray(requestJson.input)) return null;
  const baseSettings: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(requestJson)) {
    if (k === "input" || k === "stream" || k === "previous_response_id" || k === "conversation") continue;
    baseSettings[k] = v;
  }
  const baseSettingsBytes = encoder.encode(JSON.stringify(baseSettings));
  const inputBytes = encoder.encode(JSON.stringify(requestJson.input));
  if (baseSettingsBytes.byteLength + inputBytes.byteLength > MAX_CONTINUATION_ENTRY_BYTES) return null;
  return { baseSettingsBytes, inputBytes };
};

/** Appends replay items to an encoded JSON array of prior input items without retaining parsed objects. */
export const appendEncodedInputItems = (
  priorInputBytes: Uint8Array,
  replayItems: readonly Record<string, unknown>[],
): Uint8Array | null => {
  if (replayItems.length === 0) return priorInputBytes;
  const prior = JSON.parse(decoder.decode(priorInputBytes)) as unknown;
  if (!Array.isArray(prior)) return null;
  const combined = encoder.encode(JSON.stringify([...prior, ...replayItems]));
  if (combined.byteLength > MAX_CONTINUATION_ENTRY_BYTES) return null;
  return combined;
};

/** Expands a Hop-1 delta payload against a cached continuation snapshot into a full Responses request body. */
export const expandContinuationDelta = (
  snapshot: ContinuationSnapshot,
  deltaJson: Record<string, unknown>,
): Uint8Array => {
  const baseSettings = JSON.parse(decoder.decode(snapshot.baseSettingsBytes)) as Record<string, unknown>;
  const priorItems = JSON.parse(decoder.decode(snapshot.itemsBytes)) as unknown[];
  const deltaInput = Array.isArray(deltaJson.input) ? deltaJson.input : [];
  const expanded: Record<string, unknown> = {
    ...baseSettings,
    ...(typeof deltaJson.model === "string" && deltaJson.model ? { model: deltaJson.model } : {}),
    ...(deltaJson.stream !== undefined ? { stream: deltaJson.stream } : {}),
    ...(deltaJson.max_output_tokens !== undefined ? { max_output_tokens: deltaJson.max_output_tokens } : {}),
    input: [...priorItems, ...deltaInput],
  };
  delete expanded.previous_response_id;
  delete expanded.conversation;
  return encoder.encode(JSON.stringify(expanded));
};