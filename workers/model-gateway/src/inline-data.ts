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