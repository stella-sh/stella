import { Gunzip, strFromU8 } from "../vendor/fflate/fflate.js";
import { base64ToBytes } from "./picked-files";
import { VIEW_LIMITS } from "./protocol";

const PACKED = /^\/\/ @stella\/rune 1\r?\n\/\/ @rune\/game gzip\r?\n/u;
const HEADER = "// @stella/rune 1\n// @rune/game\n";

/** A single gzip member, not an archive or a URL. Keep the ordinary sync limit on the
 * transport, and stop inflating at the existing local source limit. Never execute, import
 * or eval in the host: the result passes the same compiler as a hand-written game. */
export function unpackGame(source: string): string {
  const match = PACKED.exec(source);
  if (!match) return source;
  const encoded = source.slice(match[0].length).trim();
  const invalid = () => new Error("Invalid Rune game bundle. Pass one gzip-compressed JS module as base64.");
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) throw invalid();
  const bytes = base64ToBytes(encoded);
  if (bytes.length < 18) throw invalid();
  const end = new DataView(bytes.buffer, bytes.byteOffset + bytes.byteLength - 8, 8);
  const size = end.getUint32(4, true);
  const tooBig = () => new Error("The unpacked Rune game exceeds 1 MiB. Use a pinned desktop bundle.");
  if (size > VIEW_LIMITS.maxSourceBytes - HEADER.length) throw tooBig();
  const out = new Uint8Array(size);
  let length = 0;
  const stream = new Gunzip((chunk) => {
    if (length + chunk.length > out.length) throw tooBig();
    out.set(chunk, length);
    length += chunk.length;
  });
  stream.onmember = () => { throw invalid(); };
  // Small input slices bound the temporary output too, even with a forged gzip length.
  for (let i = 0; i < bytes.length; i += 1024) stream.push(bytes.subarray(i, i + 1024), i + 1024 >= bytes.length);
  if (length !== size || crc32(out) !== end.getUint32(0, true)) throw invalid();
  return HEADER + strFromU8(out);
}

// fflate's streaming reader leaves verification of the gzip footer to the caller.
function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
  }
  return ~crc >>> 0;
}