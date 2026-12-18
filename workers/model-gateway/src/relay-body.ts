import { GatewayError } from "./errors.js";
import { parseJsonObjectBytes, readBodyBytes } from "./request-util.js";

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
  /** Byte length when it is known before reading. */
  readonly byteLength: number | null;
  read(): Promise<Uint8Array>;
  /**
   * Lets go of the bytes kept from the first read. Until then reads reuse them, so the summary and the
   * first host's shaping cost one read between them; later reads (hedges, fallbacks, retries) read anew.
   */
  forget(): void;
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
 * the call (`inline`); either way the first bytes are kept until `forget`, then every read goes back
 * to the Worker.
 */
export const relayBodyFromCaller = (
  byteLength: number,
  read: () => Promise<ArrayBuffer | Uint8Array>,
  inline?: ArrayBuffer | Uint8Array | null,
): RelayBody => {
  let kept: Promise<Uint8Array> | undefined = inline ? Promise.resolve(asBytes(inline)) : undefined;
  let forgotten = false;
  return {
    byteLength,
    read: () => {
      if (kept) return kept;
      const fresh = read().then(asBytes);
      if (!forgotten) kept = fresh;
      return fresh;
    },
    forget: () => {
      forgotten = true;
      kept = undefined;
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

/** Room to parse and shape a body of `byteLength` bytes; call `release` once the parsed copy and shaped string are let go. */
export const leaseParseBudget = (byteLength: number, signal?: AbortSignal): Promise<ParseLease> => {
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
  const lease = await leaseParseBudget(byteLength, signal);
  try {
    return { json: parseJsonObjectBytes(await body.read()), lease };
  } catch (error) {
    lease.release();
    throw error;
  }
};