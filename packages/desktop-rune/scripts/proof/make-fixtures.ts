#!/usr/bin/env bun
// Writes the image fixtures the proof workload decodes: 12 × 512² and 10 × 1024² RGB PNGs (gradient + noise, so
// every file differs and decoding is real work).   bun make-fixtures.ts [<dir>]
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

const dir = path.resolve(process.argv[2] ?? path.join(import.meta.dir, "fixtures"));
mkdirSync(dir, { recursive: true });
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Uint8Array) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, "latin1"); Buffer.from(data).copy(out, 8); out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
const png = (file: string, w: number, h: number, seed: number) => {
  let s = seed >>> 0; const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s >>> 24; };
  const a = rnd(), b = rnd(), c = rnd();
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0, o = 0; y < h; y++) { raw[o++] = 0; for (let x = 0; x < w; x++) { const n = rnd() & 31; raw[o++] = (a + ((x * 255 / w) | 0) + n) & 255; raw[o++] = (b + ((y * 255 / h) | 0) + n) & 255; raw[o++] = (c + (x ^ y) + n) & 255; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", new Uint8Array())]));
};
for (let i = 1; i <= 12; i++) png(path.join(dir, `blob-${String(i).padStart(2, "0")}.png`), 512, 512, 100 + i);
for (let i = 1; i <= 10; i++) png(path.join(dir, `preview-${String(i).padStart(2, "0")}.png`), 1024, 1024, 200 + i);
console.log(`fixtures in ${dir}`);