import { GATEWAY_MAX_REQUEST_BODY_BYTES } from "@stella/contracts/gateway/api";
import { GatewayError } from "./errors.js";
import {
  markImages,
  piecesStream,
  slotChunks,
  type Options,
  type Source,
} from "./native-upload.js";

/**
 * The native ChatGPT lane's request body, rewritten on its way through instead of read whole.
 *
 * The gateway serves many simultaneous model requests in one 128 MiB isolate, and an agent's request carries its whole
 * conversation (often 2 to 4 MB). Reading, decoding and parsing it whole kept several copies per request for as long as
 * the reply streamed. Here bytes pass straight through. What the lane checks (model, reasoning effort, store, stream,
 * unsupported fields, input roles, tool types) is gathered as it goes into a small `facts` object shaped like the
 * request, and the closing brace is held back until those checks pass, so the upstream never receives a complete
 * request the gateway would have refused. What is held at a time: one value up to SMALL_VALUE_BYTES (to recognize image
 * references and the fields above) and the current read chunk.
 *
 * Changes made on the way, as the parsed path made them: the top-level `model` becomes the upstream model,
 * `agentType` is dropped, and stored or referenced images are read and inlined.
 */
const SMALL_VALUE_BYTES = 16 * 1024;
// Far beyond a tool schema. Bound both lookahead scans and retained facts, independently
// of the byte limit (a wide list of tiny items otherwise needs millions of JS objects).
const MAX_DEPTH = 128;
const MAX_MEMBERS = 65_536;
/** Members of large objects that are kept in `facts`, by depth: request fields, then those of input items and tools. */
const TRACKED_LISTS = new Set(["input", "tools"]);

type Piece = Uint8Array | { text: string } | { slot: Source };
type Frame = {
  kind: "object" | "array";
  /** Where facts for this container go: the request skeleton, a list in it, or a summary of one item. */
  facts: Record<string, unknown> | unknown[] | undefined;
  /** Depth 1 is the request object. */
  depth: number;
  expect: "key" | "colon" | "value" | "after";
  key: string;
  first: boolean;
  members: number;
};

const B = {
  quote: 34,
  backslash: 92,
  open: 123,
  close: 125,
  openList: 91,
  closeList: 93,
  colon: 58,
  comma: 44,
} as const;
const isSpace = (byte: number) =>
  byte === 32 || byte === 9 || byte === 10 || byte === 13;
const invalid = () =>
  new GatewayError(400, "bad_request", "The request body must be valid JSON.");
const notObject = () =>
  new GatewayError(
    400,
    "bad_request",
    "The request body must be a JSON object.",
  );

export type StreamedNativeBody = {
  /** The rewritten body for fetch. Errors (and so cancels the upload) if the request breaks a check. */
  body: ReadableStream<Uint8Array>;
  /** Set once the body was refused; the lane answers with it. */
  failure(): GatewayError | undefined;
};

export const streamNativeBody = (
  source: ReadableStream<Uint8Array> | null,
  args: {
    /** The upstream model for the request's model, or null when it is not one this lane serves (refused at the end). */
    upstreamModel: (requested: string) => string | null;
    /** Checks the gathered request shape once the body has ended; throws a GatewayError to refuse it. */
    check: (facts: Record<string, unknown>) => void;
    images: Options;
    maximumBytes?: number;
  },
): StreamedNativeBody => {
  let failure: GatewayError | undefined;
  const maximumBytes = args.maximumBytes ?? GATEWAY_MAX_REQUEST_BODY_BYTES;
  const nonce = crypto.randomUUID();
  const slotPattern = new RegExp(`"${nonce}:(\\d+)"`, "gu");
  const facts: Record<string, unknown> = {};
  const seenTopLevel = new Set<string>();
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

  let buffer = new Uint8Array(0);
  let pos = 0;
  /** Start of bytes not yet emitted that pass through as they are; -1 while skipping. */
  let rawStart = 0;
  let received = 0;
  let started = false;
  let finished = false;
  const stack: Frame[] = [];
  let emittedMembers = 0;
  let skippingMember = false;
  const out: Piece[] = [];

  const flushRaw = (to: number) => {
    if (rawStart >= 0 && to > rawStart) out.push(buffer.slice(rawStart, to));
    rawStart = to;
  };

  /** End of the JSON value starting at `start`, or -1 when it does not end within the buffer. */
  const valueEnd = (start: number, limit: number): number => {
    const first = buffer[start]!;
    if (first === B.quote) {
      for (let i = start + 1; i < limit; i++) {
        const byte = buffer[i]!;
        if (byte === B.backslash) i++;
        else if (byte === B.quote) return i + 1;
      }
      return -1;
    }
    if (first === B.open || first === B.openList) {
      let depth = 0;
      for (let i = start; i < limit; i++) {
        const byte = buffer[i]!;
        if (byte === B.quote) {
          i++;
          for (; i < limit; i++) {
            const inner = buffer[i]!;
            if (inner === B.backslash) i++;
            else if (inner === B.quote) break;
          }
          if (i >= limit) return -1;
        } else if (byte === B.open || byte === B.openList) {
          // Include the enclosing containers even when this entire value is parsed at once.
          depth++;
          if (stack.length + depth > MAX_DEPTH)
            throw new GatewayError(400, "bad_request", "The request body is nested too deeply.");
        } else if (byte === B.close || byte === B.closeList) {
          depth--;
          if (depth === 0) return i + 1;
        }
      }
      return -1;
    }
    for (let i = start; i < limit; i++) {
      const byte = buffer[i]!;
      if (
        isSpace(byte) ||
        byte === B.comma ||
        byte === B.close ||
        byte === B.closeList
      )
        return i;
    }
    return finished ? limit : -1;
  };

  const parseSmall = (start: number, end: number): unknown => {
    try {
      return JSON.parse(decoder.decode(buffer.subarray(start, end)));
    } catch {
      throw invalid();
    }
  };

  /** Small facts about a value: the value itself for scalars, a summary for objects, and markers for anything else. */
  const summary = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value))
      // Only the top-level input and tool arrays are inspected item by item.
      return depth === 1 ? value.map((item) => summary(item, depth + 1)) : [];
    const record = value as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    for (const [name, inner] of Object.entries(record)) {
      if (inner === null || typeof inner !== "object") kept[name] = inner;
      else if (depth <= 2) kept[name] = summary(inner, depth + 1);
      else kept[name] = {};
    }
    return kept;
  };

  const noteFact = (
    frame: Frame,
    key: string,
    value: unknown,
    large: boolean,
    child?: Record<string, unknown> | unknown[],
  ) => {
    const into = frame.facts;
    if (!into) return;
    const fact = large ? (child ?? {}) : summary(value, frame.depth);
    if (Array.isArray(into)) into.push(fact);
    else into[key] = fact;
  };

  /** Emits a small value, rewritten when it names the model or carries images. */
  const smallValue = (frame: Frame, start: number, end: number) => {
    const key = frame.kind === "object" ? frame.key : String(frame.depth);
    const value = parseSmall(start, end);
    noteFact(frame, frame.key, value, false);
    if (frame.depth === 1 && key === "model") {
      const upstream =
        typeof value === "string" ? args.upstreamModel(value.trim()) : null;
      flushRaw(start);
      out.push({ text: JSON.stringify(upstream ?? "") });
      rawStart = end;
      return;
    }
    if (
      value === null ||
      (typeof value !== "object" && typeof value !== "string")
    )
      return;
    // No JSON strings means no image reference; avoid enumerating every numeric array item.
    if (Array.isArray(value) && !buffer.subarray(start, end).includes(B.quote)) return;
    const sources: Source[] = [];
    const marked = markImages(
      value,
      frame.kind === "object" ? frame.key : String(frame.key),
      facts,
      (source) => `${nonce}:${sources.push(source) - 1}`,
      args.images.backendOrigin,
    );
    if (!sources.length) return;
    flushRaw(start);
    const text = JSON.stringify(marked);
    let offset = 0;
    for (const match of text.matchAll(slotPattern)) {
      out.push({ text: text.slice(offset, match.index) });
      out.push({ slot: sources[Number(match[1])]! });
      offset = match.index! + match[0].length;
    }
    out.push({ text: text.slice(offset) });
    rawStart = end;
  };

  /** Runs over the buffer as far as it can; returns when it needs more bytes. */
  const step = (): boolean => {
    while (pos < buffer.length || finished) {
      if (!started) {
        while (pos < buffer.length && isSpace(buffer[pos]!)) pos++;
        if (pos >= buffer.length) {
          if (finished) throw notObject();
          return false;
        }
        if (buffer[pos] !== B.open)
          throw buffer[pos] === B.openList || buffer[pos] === B.quote
            ? notObject()
            : invalid();
        started = true;
        flushRaw(pos);
        rawStart = pos;
        pos++;
        stack.push({
          kind: "object",
          facts,
          depth: 1,
          expect: "key",
          key: "",
          first: true,
          members: 0,
        });
        continue;
      }
      const frame = stack.at(-1);
      if (!frame) {
        while (pos < buffer.length && isSpace(buffer[pos]!)) pos++;
        if (pos < buffer.length) throw invalid();
        return true;
      }
      while (pos < buffer.length && isSpace(buffer[pos]!)) pos++;
      if (pos >= buffer.length) {
        if (finished) throw invalid();
        return false;
      }
      const byte = buffer[pos]!;
      if (frame.expect === "after") {
        if (byte === B.comma) {
          if (frame.depth === 1) {
            flushRaw(pos);
            rawStart = pos + 1;
          }
          frame.members++;
          if (frame.members >= MAX_MEMBERS)
            throw new GatewayError(400, "bad_request", "A request body container has too many members.");
          pos++;
          frame.expect = frame.kind === "object" ? "key" : "value";
          frame.first = false;
          continue;
        }
        if (byte !== (frame.kind === "object" ? B.close : B.closeList))
          throw invalid();
        if (frame.depth === 1) {
          // Hold the closing brace until the request passes its checks.
          flushRaw(pos);
          stack.pop();
          pos++;
          rawStart = pos;
          continue;
        }
        stack.pop();
        pos++;
        const parent = stack.at(-1)!;
        parent.expect = "after";
        continue;
      }
      if (frame.kind === "object" && frame.expect === "key") {
        if (byte === B.close && frame.first) {
          frame.expect = "after";
          continue;
        }
        if (byte !== B.quote) throw invalid();
        const end = valueEnd(pos, buffer.length);
        if (end < 0) {
          if (finished) throw invalid();
          if (buffer.length - pos > SMALL_VALUE_BYTES)
            throw new GatewayError(
              400,
              "bad_request",
              "The request body has a key that is too long.",
            );
          return false;
        }
        const key = parseSmall(pos, end) as string;
        if (frame.depth === 1) {
          if (seenTopLevel.has(key)) throw invalid();
          seenTopLevel.add(key);
          skippingMember = key === "agentType";
          if (skippingMember) {
            flushRaw(pos);
            rawStart = -1;
          } else {
            flushRaw(pos);
            if (emittedMembers > 0) out.push({ text: "," });
            emittedMembers++;
            rawStart = pos;
          }
        }
        frame.key = key;
        frame.expect = "colon";
        pos = end;
        continue;
      }
      if (frame.kind === "object" && frame.expect === "colon") {
        if (byte !== B.colon) throw invalid();
        pos++;
        frame.expect = "value";
        continue;
      }
      // A value.
      if (frame.kind === "array" && frame.first && byte === B.closeList) {
        frame.expect = "after";
        continue;
      }
      const limit = Math.min(buffer.length, pos + SMALL_VALUE_BYTES + 1);
      const end = valueEnd(pos, limit);
      if (end >= 0) {
        if (!(frame.depth === 1 && skippingMember)) smallValue(frame, pos, end);
        pos = end;
        frame.expect = "after";
        if (frame.depth === 1 && skippingMember) {
          skippingMember = false;
          rawStart = pos;
          // The member's comma is dropped with it: the next member writes its own.
        }
        continue;
      }
      if (limit < pos + SMALL_VALUE_BYTES + 1 && !finished) return false; // Not yet known to be large: read on.
      if (finished && limit >= buffer.length) throw invalid();
      // A large value: strings pass through as they are, containers are walked member by member.
      if (byte === B.quote) {
        // Passed through as it is read; continueString finds its end.
        pos++;
        bigString = true;
        return false;
      }
      if (byte !== B.open && byte !== B.openList) throw invalid();
      const listed =
        frame.depth === 1 &&
        TRACKED_LISTS.has(frame.key) &&
        byte === B.openList;
      const child: Record<string, unknown> | unknown[] =
        byte === B.openList ? [] : {};
      const tracked =
        frame.facts !== undefined &&
        (frame.depth === 1 ||
          (frame.depth === 2 && Array.isArray(frame.facts)) ||
          frame.depth === 2);
      noteFact(
        frame,
        frame.key,
        undefined,
        true,
        listed || (tracked && byte === B.open) ? child : undefined,
      );
      frame.expect = "after";
      stack.push({
        kind: byte === B.open ? "object" : "array",
        facts:
          listed || (tracked && byte === B.open && frame.depth <= 2)
            ? child
            : undefined,
        depth: frame.depth + 1,
        expect: byte === B.open ? "key" : "value",
        key: "",
        first: true,
        members: 0,
      });
      pos++;
    }
    return false;
  };

  // Inside a large string that spans reads: find its end, passing bytes through.
  let bigString = false;
  const continueString = (): boolean => {
    for (let i = pos; i < buffer.length; i++) {
      const byte = buffer[i]!;
      if (byte === B.backslash) {
        if (i + 1 >= buffer.length) {
          pos = i;
          return false;
        }
        i++;
      } else if (byte === B.quote) {
        pos = i + 1;
        bigString = false;
        const frame = stack.at(-1)!;
        frame.expect = "after";
        noteFact(frame, frame.key, undefined, true);
        if (frame.depth === 1 && skippingMember) {
          skippingMember = false;
          rawStart = pos;
        }
        return true;
      }
    }
    pos = buffer.length;
    return false;
  };

  const take = (chunk: Uint8Array | undefined) => {
    if (chunk) {
      received += chunk.byteLength;
      if (received > maximumBytes)
        throw new GatewayError(
          413,
          "body_too_large",
          "The request body is too large.",
        );
      try {
        utf8.decode(chunk, { stream: true });
      } catch {
        throw invalid();
      }
    } else {
      finished = true;
      try {
        utf8.decode();
      } catch {
        throw invalid();
      }
    }
    // Keep only what is not yet emitted or still being read.
    const keepFrom = Math.min(pos, rawStart >= 0 ? rawStart : pos);
    const rest = buffer.subarray(keepFrom);
    const next = new Uint8Array(rest.byteLength + (chunk?.byteLength ?? 0));
    next.set(rest, 0);
    if (chunk) next.set(chunk, rest.byteLength);
    pos -= keepFrom;
    if (rawStart >= 0) rawStart -= keepFrom;
    buffer = next;
    for (;;) {
      if (bigString) {
        if (!continueString()) {
          if (rawStart >= 0) flushRaw(pos);
          if (finished) throw invalid();
          return;
        }
      }
      const done = step();
      if (bigString) continue;
      if (done || stack.length === 0) {
        if (finished && stack.length === 0 && started) {
          try {
            args.check(facts);
          } catch (error) {
            throw error instanceof GatewayError ? error : invalid();
          }
          flushRaw(pos);
          out.push({ text: "}" });
        }
        return;
      }
      if (!finished) {
        if (rawStart >= 0) flushRaw(pos);
        return;
      }
    }
  };

  // Tiny transport fragments must not make us copy and rescan a partial 16 KiB value on
  // every read. Also bound the synchronous work and pending output of a single large read.
  async function* blocks(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const size = 64 * 1024;
    const staging = new Uint8Array(SMALL_VALUE_BYTES);
    let used = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      let at = 0;
      if (used) {
        const n = Math.min(chunk.length, staging.length - used);
        staging.set(chunk.subarray(0, n), used);
        used += n;
        at += n;
        if (used === staging.length) {
          yield staging;
          used = 0;
        }
      }
      while (chunk.length - at >= staging.length) {
        const end = Math.min(at + size, chunk.length);
        yield chunk.subarray(at, end);
        at = end;
      }
      if (at < chunk.length) {
        staging.set(chunk.subarray(at));
        used = chunk.length - at;
      }
    }
    if (used) yield staging.subarray(0, used);
  }

  async function* pieces(): AsyncGenerator<string | Uint8Array> {
    const reader = source?.getReader();
    const input = reader && blocks(reader);
    try {
      for (;;) {
        const next = input
          ? await input.next()
          : { done: true as const, value: undefined };
        try {
          take(next.done ? undefined : next.value);
        } catch (error) {
          failure = error instanceof GatewayError ? error : invalid();
          throw failure;
        }
        for (const piece of out) {
          if (piece instanceof Uint8Array) yield piece;
          else if ("text" in piece) yield piece.text;
          else yield* slotChunks(piece.slot, args.images);
        }
        out.length = 0;
        if (next.done) return;
      }
    } finally {
      if (reader) await reader.cancel().catch(() => undefined);
    }
  }

  return { body: piecesStream(pieces()), failure: () => failure };
};
