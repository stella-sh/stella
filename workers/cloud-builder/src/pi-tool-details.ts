import type { JsonValue } from "@earendil-works/chord/json";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";

export const PI_CHUNKS_DDL = `CREATE TABLE IF NOT EXISTS stella_pi_chunks (
  id TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, part)
) WITHOUT ROWID`;
const PART = 256 * 1024;
const TTL = 60 * 60_000;
const UTF8 = new TextEncoder();

// The journal, desktop, agent log and archived history consume these fields,
// not just the text seen by the model. Retain the display projection within
// the existing 1 MiB journal/log budget, never the arbitrary rest of a reply.
const DISPLAY_KEYS = new Set(["shownCalls", "maps", "map", "shownArgs", "filePath", "drivePath"]);
const DISPLAY_BYTES = 1024 * 1024;

// The attached executor serializes arbitrary JSON metadata immediately before its
// pictures. Check the syntax without JSON.parse on a potentially 48 MiB string.
// Values come from JSON.stringify, so only finite, short number literals occur.
function validateDetails(display: Record<string, JsonValue>) {
  let field = "";
  let key = "";
  let remaining = DISPLAY_BYTES;
  let start = -1;
  const capture = (piece: string, done: boolean) => {
    if (key && DISPLAY_KEYS.has(key)) {
      if (field.length + piece.length <= remaining) field += piece;
      else key = "";
      if (done && key) {
        const size = UTF8.encode(field).length;
        if (size <= remaining) {
          display[key] = JSON.parse(field);
          remaining -= size;
        }
      }
    }
    if (done) {
      key = field = "";
      start = -1;
    }
  };
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const stack: string[] = [];
  let want = "value";
  let quoted = false;
  let escaped = false;
  let hex = 0;
  let literal = "";
  const invalid = (): never => { throw new Error("Invalid JSON in attached tool details."); };
  const endValue = () => { want = stack.length ? "comma" : "end"; };
  return (bytes?: Uint8Array) => {
    const text = decoder.decode(bytes, { stream: !!bytes });
    for (let at = 0; at < text.length; at++) {
      const c = text[at]!;
      // The wire uses JSON.stringify, so the ASCII display keys appear
      // verbatim. Only capture top-level properties, even across chunks.
      if (stack.length === 1 && stack[0] === "}") {
        if (quoted && want === "key" && (c !== '"' || escaped) && key.length < 32) key += c;
        if (!quoted && want === "colon" && c === ":") start = at + 1;
        if (!quoted && start !== -1 && (c === "," || c === "}")) capture(text.slice(start, at), true);
      }
      if (quoted) {
        if (hex) {
          if (!/[a-fA-F0-9]/.test(c)) invalid();
          hex--;
        } else if (escaped) {
          if (c === "u") hex = 4;
          else if (!'"\\/bfnrt'.includes(c)) invalid();
          escaped = false;
        } else if (c === "\\") escaped = true;
        else if (c === '"') {
          quoted = false;
          if (want === "key") want = "colon";
          else endValue();
        } else if (c < " ") invalid();
        continue;
      }
      if (literal) {
        if (/[\w+.-]/.test(c)) {
          if (literal.length > 64) invalid();
          literal += c;
          continue;
        }
        JSON.parse(literal);
        literal = "";
        endValue();
      }
      if (" \t\r\n".includes(c)) continue;
      if (c === "]" || c === "}") {
        if ((want !== "comma" && want !== "first") || stack.pop() !== c) invalid();
        endValue();
        continue;
      }
      if (want === "comma" || want === "first") {
        if ((want === "comma") !== (c === ",")) invalid();
        want = stack.at(-1) === "}" ? "key" : "value";
        if (c === ",") continue;
      }
      if (want === "colon") {
        if (c !== ":") invalid();
        want = "value";
      } else if (c === '"' && (want === "value" || want === "key")) quoted = true;
      else if (want !== "value") invalid();
      else if (c === "[" || c === "{") {
        if (stack.length >= 512) invalid();
        stack.push(c === "[" ? "]" : "}");
        want = "first";
      } else if (/[\dntf-]/.test(c)) literal = c;
      else invalid();
    }
    if (start !== -1) {
      capture(text.slice(start), false);
      start = 0;
    }
    if (!bytes) {
      if (literal) { JSON.parse(literal); endValue(); }
      if (quoted || stack.length || want !== "end") invalid();
    }
  };
}

// Part zero and the last part are supplied by the Pi commit. Until then the
// parts belong only to this staging row. No transaction spans a network read.
export async function stagePiDetails(db: SqliteDatabase, source: ReadableStream<Uint8Array>): Promise<JsonValue> {
  const id = crypto.randomUUID();
  const display: Record<string, JsonValue> = {};
  const validate = validateDetails(display);
  const block = new Uint8Array(PART);
  let filled = 0;
  let parts = 0;
  let bytes = 0;
  let staged = false;
  const save = async () => {
    if (!staged) {
      await db.transaction(async (tx) => {
        await tx.exec(PI_CHUNKS_DDL);
        await tx.exec(`CREATE TABLE IF NOT EXISTS stella_pi_pending (id TEXT PRIMARY KEY, created INTEGER NOT NULL) WITHOUT ROWID`);
        await tx.exec(`CREATE TRIGGER IF NOT EXISTS stella_pi_pending_drop AFTER DELETE ON stella_pi_pending
          WHEN NOT EXISTS (SELECT 1 FROM stella_pi_chunks WHERE id = OLD.id AND part = 0)
          BEGIN DELETE FROM stella_pi_chunks WHERE id = OLD.id; END`);
        await tx.run("DELETE FROM stella_pi_pending WHERE created < ?", Date.now() - TTL);
        await tx.run("INSERT INTO stella_pi_pending (id, created) VALUES (?, ?)", id, Date.now());
      });
      staged = true;
    }
    await db.run("INSERT INTO stella_pi_chunks (id, part, data) VALUES (?, ?, ?)", id, ++parts, block.subarray(0, filled));
    filled = 0;
  };
  const reader = source.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      for (let offset = 0; offset < chunk.length;) {
        const piece = chunk.subarray(offset, offset + PART - filled);
        validate(piece);
        block.set(piece, filled);
        bytes += piece.length;
        filled += piece.length;
        offset += piece.length;
        if (filled === PART) await save();
      }
    }
    validate();
    if (!staged) return JSON.parse(new TextDecoder().decode(block.subarray(0, filled))) as JsonValue;
    if (filled) await save();
    console.info(JSON.stringify({ event: "pi_detail_referenced", bytes, parts }));
    return { $stellaPiDetails: id, bytes, ...display };
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    if (staged) await db.run("DELETE FROM stella_pi_pending WHERE id = ?", id);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

// In-process tools already have JSON details. Avoid building one more copy
// of a large result just to measure it, or slicing through a surrogate pair.
function* jsonParts(value: JsonValue): Generator<string> {
  if (typeof value === "string" && value.length > 16_384) {
    yield '"';
    for (let at = 0; at < value.length;) {
      let end = Math.min(at + 16_384, value.length);
      if (end < value.length && (value.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
      yield JSON.stringify(value.slice(at, end)).slice(1, -1);
      at = end;
    }
    yield '"';
  } else if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i++) {
      if (i) yield ",";
      yield* jsonParts(value[i] ?? null);
    }
    yield "]";
  } else if (value && typeof value === "object") {
    yield "{";
    let first = true;
    for (const key in value) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
      if (!first) yield ",";
      first = false;
      yield* jsonParts(key);
      yield ":";
      yield* jsonParts(value[key]!);
    }
    yield "}";
  } else yield JSON.stringify(value);
}

export async function projectPiDetails(db: SqliteDatabase, details: JsonValue): Promise<JsonValue> {
  // The attached response parser may already have projected this result.
  // Do not let a literal tool output that resembles a reference skip staging.
  if (details && typeof details === "object" && "$stellaPiDetails" in details &&
      typeof details.$stellaPiDetails === "string" && details.$stellaPiDetails.length === 36 &&
      await db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stella_pi_pending'") &&
      await db.get("SELECT 1 FROM stella_pi_pending WHERE id = ?", details.$stellaPiDetails)) return details;
  let budget = PART / 6;
  const count = (value: JsonValue): void => {
    budget -= typeof value === "string" ? value.length + 3 : 12;
    if (value && typeof value === "object") {
      for (const key in value) {
        if (budget < 0) return;
        budget -= key.length + 4;
        count((value as Record<string, JsonValue>)[key]!);
      }
    }
  };
  count(details);
  if (budget >= 0) return details;
  const fragments = jsonParts(details);
  return stagePiDetails(db, new ReadableStream({
    pull(controller) {
      let piece = "";
      while (piece.length < 32_768) {
        const next = fragments.next();
        if (next.done) {
          if (piece) controller.enqueue(UTF8.encode(piece));
          controller.close();
          return;
        }
        piece += next.value;
      }
      controller.enqueue(UTF8.encode(piece));
    },
  }));
}