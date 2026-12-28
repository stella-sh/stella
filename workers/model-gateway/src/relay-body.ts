import { GatewayError } from "./errors.js";
import type { InlineDataSource } from "./inline-data.js";
import { parseJsonObjectBytes, readBodyBytes } from "./request-util.js";

// One per relay, shared by body and attachment callbacks. Catch at the read
// boundary: fetch() can surface a failed upload as a generic network error,
// and a provider disconnect can have exactly the same text as a lost input.
export class RelayInput {
  failure?: GatewayError;

  check(): void {
    if (this.failure) throw this.failure;
  }

  lost(): GatewayError {
    return this.failure ??= new GatewayError(503, "internal", "The gateway lost the request body. Please retry.", {
      retryable: true,
    });
  }

  async read<T>(receive: () => Promise<T>): Promise<T> {
    this.check();
    try {
      return await receive();
    } catch {
      throw this.lost();
    }
  }
}

/**
 * A relay request's body, read when it is parsed rather than held for the whole call.
 *
 * A 200K-token conversation is a 1 MB body that parses and shapes into 7 MB (14 MB with three
 * hosts hedged). The owner gate used to hold all of it for the whole provider wait, and every
 * Durable Object on a machine shares one isolate's 128 MB, so 4 to 9 such calls at once reset the
 * isolate: calls in flight failed and their settlements were lost (Dec 2026). Now the body is
 * parsed only while it is read or shaped for one host and is let go right after; the gate reads it
 * again from the Worker that received it when a hedge or fallback needs it.
 */
export type RelayBody = {
  readonly input?: RelayInput;
  /** Byte length when it is known before reading. */
  readonly byteLength: number | null;
  read(): Promise<Uint8Array>;
  /**
   * Lets go of the bytes kept from the first read. Until then reads reuse them, so the summary and the
   * first host's shaping cost one read between them; later reads (hedges, fallbacks, retries) read anew.
   */
  forget(): void;
  /** Data lifted out of the body by the Worker that received it, streamed into each outgoing request (inline-data.ts). */
  readonly inlineData?: InlineDataSource;
};

/** Bodies up to this size ride along with the call instead of being read back: no round trip at all. */
export const INLINE_BODY_MAX_BYTES = 256 * 1024;

/** A body read from the request itself (a relay run by the Worker that received it): read once and kept. */
export const relayBodyFromRequest = (request: Request): RelayBody => {
  let bytes: Promise<Uint8Array> | undefined;
  const declared = Number(request.headers.get("content-length"));
  return {
    byteLength: Number.isFinite(declared) && declared > 0 ? declared : null,
    read: () => (bytes ??= readBodyBytes(request)),
    // The Worker that received the request holds it anyway.
    forget: () => undefined,
  };
};

const asBytes = (bytes: ArrayBuffer | Uint8Array): Uint8Array =>
  bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

/**
 * A body the owner gate reads back from the Worker that received it. A small body comes along with
 * the call (`inline`). For a body up to that size, the bytes of the first read are kept for the next
 * parse (the summary's read serves the first host's shaping) only while the parse budget has room for them, counted in it,
 * and are let go at `forget` or as soon as a parse has to wait for room; every later read goes back
 * to the Worker.
 */
export const relayBodyFromCaller = (
  byteLength: number,
  read: () => Promise<ArrayBuffer | Uint8Array>,
  inline?: ArrayBuffer | Uint8Array | null,
): RelayBody => {
  let kept: Promise<Uint8Array> | undefined;
  let keptRoom: (() => void) | null = null;
  let forgotten = false;
  const keep = (bytes: Promise<Uint8Array>): void => {
    // A large body is read anew for each parse: keeping it speeds a burst of large calls past what
    // the isolate's collector keeps up with (128 parallel 1 MB calls reset the isolate when kept).
    if (forgotten || kept || byteLength > INLINE_BODY_MAX_BYTES) return;
    keptRoom = tryKeepBodyBytes(byteLength);
    if (keptRoom) kept = bytes;
  };
  if (inline) keep(Promise.resolve(asBytes(inline)));
  // Kept or not, an inline body is never read back when it can be read from here.
  let unkept: Promise<Uint8Array> | undefined = kept ? undefined : inline ? Promise.resolve(asBytes(inline)) : undefined;
  return {
    byteLength,
    read: () => {
      if (kept) return kept;
      if (unkept) {
        const once = unkept;
        unkept = undefined;
        return once;
      }
      const fresh = read().then(asBytes);
      keep(fresh);
      return fresh;
    },
    forget: () => {
      forgotten = true;
      kept = undefined;
      unkept = undefined;
      keptRoom?.();
      keptRoom = null;
    },
  };
};

/** A body that arrived whole (an older Worker): held for the call, as before. */
export const relayBodyFromBytes = (bytes: ArrayBuffer | Uint8Array | null): RelayBody => {
  const view = bytes === null ? new Uint8Array(0) : bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return { byteLength: view.byteLength, read: async () => view, forget: () => undefined };
};

/**
 * Memory a parse and one shaping take per body byte: the parsed tree, the shaped JSON string
 * (two bytes a character once one character is outside Latin-1) and the bytes handed to fetch.
 * Measured 7.3 MB for a 1.05 MB body.
 */
export const PARSED_BYTES_PER_BODY_BYTE = 8;

/**
 * Parses and shapings at once, per isolate, counted in their memory. Shared by every owner gate
 * in the isolate: one account's burst of large calls waits its turn here (each parse and shaping
 * takes milliseconds) instead of resetting the isolate. Small bodies are never held up in practice:
 * 32 MB is 40 parallel shapings of a 100 KB body. A body larger than the whole budget runs alone.
 */
const PARSE_BUDGET_BYTES = 32 * 1024 * 1024;

type Waiter = { cost: number; start: () => void };
let parseBytesInUse = 0;
const parseWaiters: Waiter[] = [];
const parsePressureListeners = new Set<() => void>();

/** Registers a best-effort memory-pressure callback invoked whenever parse leases queue up. */
export const registerParsePressureListener = (listener: () => void): (() => void) => {
  parsePressureListeners.add(listener);
  return () => {
    parsePressureListeners.delete(listener);
  };
};

const startWaiters = (): void => {
  while (parseWaiters.length > 0) {
    const next = parseWaiters[0]!;
    if (parseBytesInUse > 0 && parseBytesInUse + next.cost > PARSE_BUDGET_BYTES) return;
    parseWaiters.shift();
    parseBytesInUse += next.cost;
    next.start();
  }
};

export type ParseLease = { waitedMs: number; release(): void };

/**
 * Room in the parse budget for a body's raw bytes kept between two parses, taken only when it is free
 * right away (never ahead of a waiting parse); returns how to give it back, or null to not keep them.
 */
export const tryKeepBodyBytes = (byteLength: number): (() => void) | null => {
  const cost = Math.max(1, byteLength);
  if (parseWaiters.length > 0 || parseBytesInUse + cost > PARSE_BUDGET_BYTES) return null;
  parseBytesInUse += cost;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    parseBytesInUse -= cost;
    startWaiters();
  };
};

/** Room to parse and shape a body of `byteLength` bytes; call `release` once the parsed copy and shaped string are let go. */
export const leaseParseBudget = (
  byteLength: number,
  signal?: AbortSignal,
  /** Called once when the lease has to wait: what the caller can let go of meanwhile. */
  onWait?: () => void,
): Promise<ParseLease> => {
  const cost = Math.min(PARSE_BUDGET_BYTES, Math.max(1, byteLength) * PARSED_BYTES_PER_BODY_BYTE);
  const queuedAt = Date.now();
  let released = false;
  const lease = (): ParseLease => ({
    waitedMs: Date.now() - queuedAt,
    release: () => {
      if (released) return;
      released = true;
      parseBytesInUse -= cost;
      startWaiters();
    },
  });
  if (parseWaiters.length === 0 && (parseBytesInUse === 0 || parseBytesInUse + cost <= PARSE_BUDGET_BYTES)) {
    parseBytesInUse += cost;
    return Promise.resolve(lease());
  }
  return new Promise<ParseLease>((resolve, reject) => {
    const onAbort = (): void => {
      const index = parseWaiters.indexOf(waiter);
      if (index !== -1) parseWaiters.splice(index, 1);
      reject(new GatewayError(499, "canceled", "The model request was canceled."));
    };
    const waiter: Waiter = {
      cost,
      start: () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(lease());
      },
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    parseWaiters.push(waiter);
    for (const listener of parsePressureListeners) {
      try {
        listener();
      } catch {
        // Best-effort eviction under pressure.
      }
    }
    onWait?.();
  });
};

export const parseBudgetState = (): { inUseBytes: number; waiting: number } => ({
  inUseBytes: parseBytesInUse,
  waiting: parseWaiters.length,
});

/** Leases room, reads and parses the body; the caller drops the tree and releases the lease. */
export const parseRelayBody = async (
  body: RelayBody,
  signal?: AbortSignal,
): Promise<{ json: Record<string, unknown>; lease: ParseLease }> => {
  const byteLength = body.byteLength ?? (await body.read()).byteLength;
  // Bytes kept from an earlier read give way to a parse that has to wait (the waiter is queued
  // first, so their room goes to the parses already waiting).
  const lease = await leaseParseBudget(byteLength, signal, () => body.forget());
  try {
    return { json: parseJsonObjectBytes(await body.read()), lease };
  } catch (error) {
    lease.release();
    throw error;
  }
};