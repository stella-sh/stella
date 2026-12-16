/**
 * A JSON request body written a piece at a time while it is sent. Joined, the pieces
 * are exactly `JSON.stringify(value)`; the whole text never exists at once, so a large
 * request costs its objects and the piece on its way, not one more copy of itself.
 */
export class JsonPieces implements Iterable<string> {
  constructor(readonly value: unknown) {}

  [Symbol.iterator](): Iterator<string> {
    return merged(pieces(this.value, SPLIT_DEPTH));
  }
}

/** A fetch that takes a `JsonPieces` body as it is, instead of one string. */
export const TAKES_JSON_PIECES = Symbol.for("stella.takesJsonPieces");

export const takesJsonPieces = (fetch: unknown): boolean =>
  typeof fetch === "function" && (fetch as { [TAKES_JSON_PIECES]?: unknown })[TAKES_JSON_PIECES] === true;

export const markTakesJsonPieces = <F extends (...args: never[]) => unknown>(fetch: F): F =>
  Object.assign(fetch, { [TAKES_JSON_PIECES]: true });

// Deep enough to split a request's list of messages into one piece per message.
const SPLIT_DEPTH = 2;
// Small pieces go out together.
const PIECE_CHARS = 16 * 1024;

const plain = (value: unknown): value is Record<string, unknown> | unknown[] => {
  if (typeof value !== "object" || value === null) return false;
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return false;
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

function* pieces(value: unknown, depth: number): Generator<string> {
  if (depth === 0 || !plain(value)) {
    const text = JSON.stringify(value);
    yield text === undefined ? "null" : text;
    return;
  }
  if (Array.isArray(value)) {
    yield "[";
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) yield ",";
      const item = value[index];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") yield "null";
      else yield* pieces(item, depth - 1);
    }
    yield "]";
    return;
  }
  yield "{";
  let first = true;
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
    // A value with toJSON can still come out as nothing; JSON.stringify leaves its key out then.
    if (!plain(item) && JSON.stringify(item) === undefined) continue;
    yield `${first ? "" : ","}${JSON.stringify(key)}:`;
    first = false;
    yield* pieces(item, depth - 1);
  }
  yield "}";
}

function* merged(source: Iterator<string>): Generator<string> {
  let held = "";
  for (let next = source.next(); !next.done; next = source.next()) {
    const piece = next.value;
    if (held.length + piece.length < PIECE_CHARS) {
      held += piece;
      continue;
    }
    if (held) yield held;
    held = "";
    if (piece.length >= PIECE_CHARS) yield piece;
    else held = piece;
  }
  if (held) yield held;
}