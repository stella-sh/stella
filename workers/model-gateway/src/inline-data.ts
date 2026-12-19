/**
 * Inline base64 data URLs (`"data:<mime>;base64,<payload>"`) found in a raw JSON body without parsing
 * it: each span is a whole JSON string value whose payload holds only base64 characters, so its bytes
 * are exactly the string's characters. Anything else (escaped characters, a data URL inside longer
 * text, a payload below `minPayloadBytes`) is not a span and stays where it is.
 */
export type InlineDataSpan = {
  /** Offset of the payload's first byte (just after `;base64,`). */
  start: number;
  /** Offset just past the payload's last byte (the closing quote). */
  end: number;
  mime: string;
};

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const DATA = ascii("data:");
const BASE64_MARK = ascii(";base64,");
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const SEMICOLON = 0x3b;
const MAX_MIME = 100;
const MIME = /^[a-z]+\/[a-z0-9.+-]+$/u;
const BASE64 = new Uint8Array(256);
for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=") BASE64[c.charCodeAt(0)] = 1;

const startsWith = (bytes: Uint8Array, at: number, prefix: Uint8Array): boolean => {
  if (at + prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[at + i] !== prefix[i]) return false;
  return true;
};

const isBase64Run = (bytes: Uint8Array, start: number, end: number): boolean => {
  for (let i = start; i < end; i++) if (BASE64[bytes[i]!] !== 1) return false;
  return true;
};

export const findInlineDataSpans = (
  body: ArrayBuffer | Uint8Array,
  minPayloadBytes: number,
): InlineDataSpan[] => {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  const spans: InlineDataSpan[] = [];
  let quote = bytes.indexOf(QUOTE);
  while (quote >= 0) {
    const next = quote + 1;
    // An escaped quote (an odd run of backslashes before it) sits inside a string, so it starts no value.
    let slashes = 0;
    while (quote - slashes - 1 >= 0 && bytes[quote - slashes - 1] === BACKSLASH) slashes++;
    if (slashes % 2 === 1 || !startsWith(bytes, next, DATA)) {
      quote = bytes.indexOf(QUOTE, next);
      continue;
    }
    const mimeStart = next + DATA.length;
    const semicolon = bytes.subarray(mimeStart, mimeStart + MAX_MIME).indexOf(SEMICOLON);
    const mime = semicolon < 0 ? "" : String.fromCharCode(...bytes.subarray(mimeStart, mimeStart + semicolon)).toLowerCase();
    const mark = mimeStart + semicolon;
    const end = bytes.indexOf(QUOTE, next);
    if (end < 0) break;
    const start = mark + BASE64_MARK.length;
    if (
      MIME.test(mime) &&
      startsWith(bytes, mark, BASE64_MARK) &&
      start <= end &&
      end - start >= minPayloadBytes &&
      isBase64Run(bytes, start, end)
    ) {
      spans.push({ start, end, mime });
    }
    // The string's closing quote: an escaped one inside it is found again here and skipped above.
    quote = bytes.indexOf(QUOTE, end + 1);
  }
  return spans;
};
/**
 * The receiving Worker lifts large inline data out of a relayed body before the owner gate sees it: each
 * payload becomes a marker, the gate parses and shapes only the text, and the bytes are streamed into
 * each outgoing request from the Worker that holds them (Dec 2026: the gate's memory was 10-13x the body
 * per host tried, nearly all of it screenshots, up to 297 MB for one 23.5 MB call).
 *
 * A marker is this prefix and the first 32 hex digits of the payload's SHA-256, so the same image is the
 * same marker in every call (the gate's cache and effort keys stay stable from call to call). Nothing else
 * can pass for one: a body that already holds the prefix anywhere is not lifted, and then the gate inlines
 * nothing by marker either. The prefix is base64 characters only, so a marker reads as base64 wherever
 * the payload would have been.
 */
export const INLINE_DATA_MARKER_PREFIX = "StellaInlineData";
const MARKER_DIGITS = 32;
const MARKER_LENGTH = INLINE_DATA_MARKER_PREFIX.length + MARKER_DIGITS;
const PREFIX_BYTES = ascii(INLINE_DATA_MARKER_PREFIX);

/** Payloads smaller than this stay in the body: a marker and a stream round trip cost more than they save. */
export const LIFT_MIN_PAYLOAD_BYTES = 16 * 1024;

const hex = (digest: ArrayBuffer): string =>
  Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * Whether any string (or key) of a parsed body holds the marker prefix. Checked on the parsed text, so a
 * prefix written with JSON escapes (\u0053tella…, any letter) counts the same as one written plainly.
 */
export const holdsMarkerPrefix = (value: unknown): boolean => {
  if (typeof value === "string") return value.includes(INLINE_DATA_MARKER_PREFIX);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (const item of value) if (holdsMarkerPrefix(item)) return true;
    return false;
  }
  for (const key in value as Record<string, unknown>) {
    if (key.includes(INLINE_DATA_MARKER_PREFIX) || holdsMarkerPrefix((value as Record<string, unknown>)[key])) return true;
  }
  return false;
};

export const containsMarkerPrefix = (bytes: Uint8Array): boolean => {
  const first = PREFIX_BYTES[0]!;
  let at = bytes.indexOf(first);
  while (at >= 0) {
    if (startsWith(bytes, at, PREFIX_BYTES)) return true;
    at = bytes.indexOf(first, at + 1);
  }
  return false;
};

export type LiftedBody = {
  /** Byte length of the body with each lifted payload replaced by its marker. */
  textBytes: number;
  /**
   * That body, built anew from the original at each read (the gate reads it once per shaping), so the
   * Worker holds nothing for the call beyond the original body it holds anyway.
   */
  text(): Uint8Array;
  /** Each distinct marker with its payload's byte length. */
  items: Array<[marker: string, byteLength: number]>;
  /** The payload of a marker, read from the original body in small chunks. */
  open(marker: string): ReadableStream<Uint8Array> | null;
};

export const liftInlineData = async (body: Uint8Array): Promise<LiftedBody | null> => {
  if (containsMarkerPrefix(body)) return null;
  const spans = findInlineDataSpans(body, LIFT_MIN_PAYLOAD_BYTES);
  if (spans.length === 0) return null;
  const markers = await Promise.all(
    spans.map(async (span) =>
      INLINE_DATA_MARKER_PREFIX +
      hex(await crypto.subtle.digest("SHA-256", body.subarray(span.start, span.end))).slice(0, MARKER_DIGITS),
    ),
  );
  const byMarker = new Map<string, InlineDataSpan>();
  let lifted = 0;
  spans.forEach((span, index) => {
    lifted += span.end - span.start - MARKER_LENGTH;
    byMarker.set(markers[index]!, span);
  });
  const markerBytes = markers.map(ascii);
  const textBytes = body.byteLength - lifted;
  const text = (): Uint8Array => {
    const out = new Uint8Array(textBytes);
    let read = 0;
    let written = 0;
    spans.forEach((span, index) => {
      out.set(body.subarray(read, span.start), written);
      written += span.start - read;
      out.set(markerBytes[index]!, written);
      written += MARKER_LENGTH;
      read = span.end;
    });
    out.set(body.subarray(read), written);
    return out;
  };
  return {
    textBytes,
    text,
    items: [...byMarker].map(([marker, span]) => [marker, span.end - span.start]),
    open: (marker) => {
      const span = byMarker.get(marker);
      return span ? chunked(body, span.start, span.end) : null;
    },
  };
};

const CHUNK_BYTES = 64 * 1024;

/** Copies of small slices, so the stream never detaches or pins more than a chunk of the source. */
const chunked = (bytes: Uint8Array, start: number, end: number): ReadableStream<Uint8Array> => {
  let at = start;
  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (at >= end) {
        controller.close();
        return;
      }
      const next = Math.min(end, at + CHUNK_BYTES);
      controller.enqueue(bytes.slice(at, next));
      at = next;
    },
  });
};

const textChunks = (text: string): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (at >= text.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(text.slice(at, at + CHUNK_BYTES)));
      at += CHUNK_BYTES;
    },
  });
};

/** What the gate is told about a body's lifted data. */
export type InlineDataSource = {
  /** True when the received body held no marker prefix, so every marker in a shaped body is one of ours. */
  markerFree: boolean;
  items: ReadonlyArray<readonly [string, number]>;
  read?: (marker: string) => Promise<ReadableStream<Uint8Array>>;
};

type Item = { byteLength: number; open: () => Promise<ReadableStream<Uint8Array>> };

/**
 * One call's inline data on the gate: the Worker's lifted payloads and the stored images the gate loads
 * itself, each streamed into an outgoing body in place of its marker and never put in the parsed tree or
 * a shaped string.
 */
export class InlineDataTable {
  private readonly items = new Map<string, Item>();
  private readonly allowed: boolean;
  private ownCheck: (() => Promise<boolean>) | undefined;
  private ownAllowed: Promise<boolean> | undefined;

  /**
   * `ownCheck` answers for a body the Worker didn't check (no Worker summary): whether its own parsed
   * text is free of the marker prefix, for the images this gate loads itself.
   */
  constructor(source?: InlineDataSource, ownCheck?: () => Promise<boolean>) {
    this.allowed = source?.markerFree === true;
    this.ownCheck = ownCheck;
    const read = source?.read;
    if (!this.allowed || !read) return;
    for (const [marker, byteLength] of source.items) {
      this.items.set(marker, { byteLength, open: () => read(marker) });
    }
  }

  /**
   * Stores loaded base64 text (an image the gate inlines) under a marker for `key` (its URL or reference),
   * or returns null when markers can't be used for this call and the text goes inline as before.
   */
  async add(key: string, base64: string): Promise<string | null> {
    if (!this.allowed) {
      const check = this.ownCheck;
      if (!check) return null;
      this.ownAllowed ??= check().catch(() => false);
      if (!(await this.ownAllowed)) return null;
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${key}\n${base64.length}`));
    const marker = INLINE_DATA_MARKER_PREFIX + hex(digest).slice(0, MARKER_DIGITS);
    this.items.set(marker, { byteLength: base64.length, open: async () => textChunks(base64) });
    return marker;
  }

  /**
   * The outgoing body for a shaped string: unchanged when it holds no marker, else a fixed-length stream
   * (so it goes out with a Content-Length, as the string would) of the text with each marker's bytes in
   * its place. Anything else that reads like a marker is left as it is.
   */
  body(shaped: string): ReadableStream<Uint8Array> | string {
    if (this.items.size === 0 || !shaped.includes(INLINE_DATA_MARKER_PREFIX)) return shaped;
    let found = false;
    for (let at = shaped.indexOf(INLINE_DATA_MARKER_PREFIX); at >= 0 && !found; at = shaped.indexOf(INLINE_DATA_MARKER_PREFIX, at + 1)) {
      found = this.items.has(shaped.slice(at, at + MARKER_LENGTH));
    }
    if (!found) return shaped;
    const encoder = new TextEncoder();
    const pieces: Array<Uint8Array | Item> = [];
    let length = 0;
    let read = 0;
    for (let at = shaped.indexOf(INLINE_DATA_MARKER_PREFIX); at >= 0; at = shaped.indexOf(INLINE_DATA_MARKER_PREFIX, at + 1)) {
      const item = this.items.get(shaped.slice(at, at + MARKER_LENGTH));
      // Text that only looks like a marker (not one this call made) goes out exactly as written.
      if (!item) continue;
      const text = encoder.encode(shaped.slice(read, at));
      pieces.push(text, item);
      length += text.byteLength + item.byteLength;
      read = at + MARKER_LENGTH;
    }
    const tail = encoder.encode(shaped.slice(read));
    pieces.push(tail);
    length += tail.byteLength;
    const { readable, writable } = new FixedLengthStream(length);
    void pump(pieces, writable).catch(() => undefined);
    return readable;
  }
}

/** A stream returned over RPC carries a disposer: call it as soon as the stream is done with, never leave it to collection. */
const DISPOSE: symbol | undefined = (Symbol as { dispose?: symbol }).dispose;
const disposeRpcResult = (value: unknown): void => {
  if (!DISPOSE || !value || typeof value !== "object") return;
  const dispose = (value as Record<symbol, unknown>)[DISPOSE];
  if (typeof dispose === "function") {
    try {
      dispose.call(value);
    } catch {
      // Already disposed or gone with the call.
    }
  }
};

const pump = async (pieces: Array<Uint8Array | Item>, writable: WritableStream<Uint8Array>): Promise<void> => {
  const writer = writable.getWriter();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    for (const piece of pieces) {
      if (piece instanceof Uint8Array) {
        if (piece.byteLength > 0) await writer.write(piece);
        continue;
      }
      const source = await piece.open();
      try {
        reader = source.getReader();
        let sent = 0;
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          sent += next.value.byteLength;
          await writer.write(next.value);
        }
        reader = undefined;
        if (sent !== piece.byteLength) throw new Error("Inline data ended at the wrong length.");
      } finally {
        if (reader) await reader.cancel().catch(() => undefined);
        reader = undefined;
        disposeRpcResult(source);
      }
    }
    await writer.close();
  } catch (error) {
    // The provider's request ends (fetch aborted, a hedge lost, the caller gone): stop reading the source too.
    await reader?.cancel(error).catch(() => undefined);
    await writer.abort(error).catch(() => undefined);
  }
};