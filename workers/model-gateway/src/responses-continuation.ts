import { registerParsePressureListener } from "./relay-body.js";

export const MAX_CONTINUATION_ENTRY_BYTES = 832 * 1024;
export const MAX_ISOLATE_CONTINUATION_BYTES = 8 * 1024 * 1024;
export const MAX_INFLIGHT_CONTINUATION_IMAGE_BYTES = 8 * 1024 * 1024;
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

export type InflightImageCapture = {
  recordSlice(marker: string, bytes: Uint8Array): void;
  beginStream(marker: string, expectedBytes: number): boolean;
  commitStream(marker: string, bytes: Uint8Array): void;
  abortStream(marker: string): void;
  takeComplete(): Map<string, Uint8Array> | null;
  release(): void;
};

// Shared across all OwnerRelayGate instances in the isolate so both the 8 MiB stored cap and
// the 8 MiB in-flight image cap are global per isolate.
const isolateEntries = new Map<string, StoredContinuation>();
let isolateBytes = 0;

let pinnedInflightImageBytes = 0;
let capturedInflightImageBytes = 0;
const activeCaptures = new Set<() => void>();

export const inflightContinuationImageBytes = (): {
  pinnedBytes: number;
  capturedBytes: number;
  totalBytes: number;
} => ({
  pinnedBytes: pinnedInflightImageBytes,
  capturedBytes: capturedInflightImageBytes,
  totalBytes: pinnedInflightImageBytes + capturedInflightImageBytes,
});

const dropAllCapturedInflightImages = (): void => {
  for (const drop of [...activeCaptures]) {
    try {
      drop();
    } catch {
      // Best-effort drop under pressure.
    }
  }
};

export const acquirePinnedInflightImageBytes = (bytes: number): (() => void) | null => {
  if (bytes <= 0) return () => undefined;
  if (bytes > MAX_INFLIGHT_CONTINUATION_IMAGE_BYTES) return null;
  if (pinnedInflightImageBytes + capturedInflightImageBytes + bytes > MAX_INFLIGHT_CONTINUATION_IMAGE_BYTES) {
    dropAllCapturedInflightImages();
  }
  if (pinnedInflightImageBytes + capturedInflightImageBytes + bytes > MAX_INFLIGHT_CONTINUATION_IMAGE_BYTES) {
    return null;
  }
  pinnedInflightImageBytes += bytes;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pinnedInflightImageBytes = Math.max(0, pinnedInflightImageBytes - bytes);
  };
};

export const createInflightImageCapture = (
  expectedItems: ReadonlyArray<readonly [string, number]>,
): InflightImageCapture => {
  const expectedLengths = new Map<string, number>();
  let dropped = false;
  for (const [marker, byteLength] of expectedItems) {
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
      dropped = true;
      break;
    }
    expectedLengths.set(marker, byteLength);
  }
  if (expectedLengths.size === 0) dropped = true;

  const captured = new Map<string, Uint8Array>();
  const reservedStreams = new Map<string, number>();
  let heldBytes = 0;

  const drop = (): void => {
    if (dropped && heldBytes === 0) return;
    dropped = true;
    activeCaptures.delete(drop);
    captured.clear();
    reservedStreams.clear();
    if (heldBytes > 0) {
      capturedInflightImageBytes = Math.max(0, capturedInflightImageBytes - heldBytes);
      heldBytes = 0;
    }
  };

  if (!dropped) activeCaptures.add(drop);

  const reserve = (bytes: number): boolean => {
    if (dropped || bytes <= 0) return false;
    if (pinnedInflightImageBytes + capturedInflightImageBytes + bytes > MAX_INFLIGHT_CONTINUATION_IMAGE_BYTES) {
      drop();
      return false;
    }
    capturedInflightImageBytes += bytes;
    heldBytes += bytes;
    return true;
  };

  return {
    recordSlice(marker, bytes) {
      if (dropped) return;
      const expected = expectedLengths.get(marker);
      if (expected === undefined || bytes.byteLength !== expected) return;
      if (captured.has(marker) || reservedStreams.has(marker)) return;
      if (!reserve(expected)) return;
      captured.set(marker, bytes);
    },

    beginStream(marker, expectedBytes) {
      if (dropped) return false;
      const expected = expectedLengths.get(marker);
      if (expected === undefined || expected !== expectedBytes) return false;
      if (captured.has(marker) || reservedStreams.has(marker)) return false;
      if (!reserve(expected)) return false;
      reservedStreams.set(marker, expected);
      return true;
    },

    commitStream(marker, bytes) {
      const reserved = reservedStreams.get(marker);
      if (reserved === undefined) return;
      reservedStreams.delete(marker);
      if (dropped || bytes.byteLength !== reserved) {
        capturedInflightImageBytes = Math.max(0, capturedInflightImageBytes - reserved);
        heldBytes = Math.max(0, heldBytes - reserved);
        if (!dropped) drop();
        return;
      }
      captured.set(marker, bytes);
    },

    abortStream(marker) {
      const reserved = reservedStreams.get(marker);
      if (reserved === undefined) return;
      reservedStreams.delete(marker);
      capturedInflightImageBytes = Math.max(0, capturedInflightImageBytes - reserved);
      heldBytes = Math.max(0, heldBytes - reserved);
    },

    takeComplete() {
      if (dropped || expectedLengths.size === 0) return null;
      for (const [marker, expected] of expectedLengths) {
        const bytes = captured.get(marker);
        if (!bytes || bytes.byteLength !== expected) return null;
      }
      return new Map(captured);
    },

    release() {
      drop();
    },
  };
};

const deleteEntry = (key: string): void => {
  const existing = isolateEntries.get(key);
  if (!existing) return;
  isolateEntries.delete(key);
  isolateBytes = Math.max(0, isolateBytes - existing.byteLength);
};

export const evictAllContinuationEntries = (): void => {
  isolateEntries.clear();
  isolateBytes = 0;
  dropAllCapturedInflightImages();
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