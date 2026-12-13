// A delta turns files already in a slot into the exact *uncompressed* tar of
// the next release. No attempt to reproduce a particular zlib, tar or zip
// implementation on the client. All headers, links, padding, etc. are literal.
import { createHash } from "node:crypto";
import { constants, zstdCompressSync } from "node:zlib";

const digest = (data) => createHash("sha256").update(data).digest("hex");
const text = (buffer) => buffer.toString().split("\0", 1)[0];

// Only an optimization hint: unrecognized members stay literal, never
// synthesized. Standard GNU/ustar prefix, GNU long names and pax paths.
function* members(tar) {
  let nextName;
  for (let at = 0; at + 512 <= tar.length;) {
    const h = tar.subarray(at, at + 512);
    if (!h[0]) return;
    const size = parseInt(text(h.subarray(124, 136)), 8);
    if (!Number.isSafeInteger(size) || size < 0 || size > tar.length - at - 512) throw new Error("Malformed tar member");
    const offset = at + 512;
    const bytes = tar.subarray(offset, offset + size);
    at = offset + Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(h[156]);
    if (type === "L") nextName = text(bytes);
    else if (type === "x") nextName = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(bytes.toString())?.[1];
    else {
      const prefix = text(h.subarray(257, 263)) === "ustar" ? text(h.subarray(345, 500)) : "";
      const name = nextName ?? (prefix ? prefix + "/" : "") + text(h.subarray(0, 100));
      nextName = undefined;
      if ((type === "0" || type === "\0") && size >= 64 && !/[\\:\0\r\n]/.test(name) && !name.split("/").some((p) => !p || p === "." || p === "..")) {
        yield { name, offset, bytes };
      }
    }
  }
}

// Generated boot and runtime files have different names even when most of
// their contents match. The chosen base is always addressed by its real name.
const stableName = (name) => name.replace(/(\.cache\/(?:ui|host)\/)[^/]+\//, "$1_/").replace(/(runtime-bytecode\/(?:entry|chunks)-)[a-f0-9]+/, "$1_");

// Anchor on equal substrings after insertions/deletions. Keep the same bias
// through small changes: byte differences then cost nearly nothing, including
// relocated pointers and offsets in freshly linked executables and bytecode.
function align(old, next) {
  const spans = [];
  if (old.equals(next)) return [[0, 0, next.length]];
  const hash = (b, i) => Math.imul(b.readInt32LE(i) ^ Math.imul(b.readInt32LE(i + 4), 0x9e3779b1), 0x85ebca77) >>> shift;
  const shift = Math.max(8, 32 - Math.ceil(Math.log2(Math.max(16, old.length / 2))));
  const table = new Uint32Array(2 ** (32 - shift));
  for (let i = 0; i + 8 <= old.length; i += 8) table[hash(old, i)] = i + 1;
  let start = 0,
    bias = 0;
  const finish = (end) => {
    const length = Math.min(end - start, old.length - (start + bias));
    if (length > 0) spans.push([start, start + bias, length]);
  };
  for (let i = 0; i + 16 <= next.length;) {
    const j = i + bias;
    if (j + 8 <= old.length && next.readUInt32LE(i) === old.readUInt32LE(j) && next.readUInt32LE(i + 4) === old.readUInt32LE(j + 4)) {
      i += 8;
      continue;
    }
    const found = table[hash(next, i)] - 1;
    if (found < 0 || found === j) {
      i++;
      continue;
    }
    let n = 0;
    while (n < 24 && next[i + n] === old[found + n] && found + n < old.length) n++;
    if (n < 16) {
      i++;
      continue;
    }
    let back = 0;
    while (back < 8 && i - back > start && found > back && next[i - back - 1] === old[found - back - 1]) back++;
    finish(i - back);
    start = i - back;
    bias = found - i;
    i += n;
  }
  finish(next.length);
  return spans;
}

// V1: repeated [u32le compressed size, zstd(u32le plan length, JSON plan,
// residual bytes)]. Each frame yields <=4 MiB of consecutive tar bytes.
// A row names a base file, then triples of (frame offset, file offset, count).
export function makeDelta(baseTar, targetTar) {
  const base = new Map();
  for (const file of members(baseTar)) base.set(stableName(file.name), file);
  const frames = [];
  const block = 4 * 1024 * 1024;
  let src, spans;
  const files = members(targetTar);
  let file = files.next().value;
  for (let at = 0; at < targetTar.length; at += block) {
    const residual = Buffer.from(targetTar.subarray(at, at + block));
    const rows = [];
    while (file && file.offset < at + block) {
      if (file.offset >= at) {
        src = base.get(stableName(file.name));
        spans = src ? align(src.bytes, file.bytes) : [];
      }
      const row = [];
      for (const [out, from, len] of spans) {
        const offset = file.offset + out - at;
        const skip = Math.max(0, -offset);
        const count = Math.min(len, block - offset) - skip;
        if (count <= 0) continue;
        const dest = offset + skip,
          read = from + skip;
        row.push(dest, read, count);
        for (let i = 0; i < count; i++) residual[dest + i] -= src.bytes[read + i];
      }
      if (row.length) rows.push([src.name, row]);
      if (file.offset + file.bytes.length > at + block) break;
      file = files.next().value;
    }
    const plan = Buffer.from(JSON.stringify(rows));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(plan.length);
    const compressed = zstdCompressSync(Buffer.concat([header, plan, residual]), { params: { [constants.ZSTD_c_compressionLevel]: 10 } });
    header.writeUInt32LE(compressed.length);
    frames.push(header, compressed);
  }
  const patch = Buffer.concat(frames);
  return { patch, descriptor: { sha256: digest(patch), bytes: patch.length, tarSha256: digest(targetTar), tarBytes: targetTar.length } };
}
