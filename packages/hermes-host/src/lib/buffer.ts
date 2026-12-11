import { fromUtf8, utf8 } from "./natives";

type Encoding = "utf8" | "utf-8" | "hex" | "base64" | "base64url" | "latin1" | "binary" | "ascii" | "utf16le" | "ucs2" | "ucs-2" | "utf-16le";
const norm = (e?: string): string => {
  const x = (e ?? "utf8").toLowerCase();
  return x === "utf-8" ? "utf8" : x === "binary" ? "latin1" : x === "ucs2" || x === "ucs-2" || x === "utf-16le" ? "utf16le" : x;
};
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) B64INDEX[B64.charCodeAt(i)] = i;
B64INDEX["-".charCodeAt(0)] = 62; B64INDEX["_".charCodeAt(0)] = 63;

function decodeBase64(s: string): Uint8Array {
  const out = new Uint8Array(Math.floor((s.length * 3) / 4) + 3);
  let n = 0, acc = 0, bits = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const v = c < 128 ? B64INDEX[c]! : -1;
    if (v < 0) { if (c === 61) break; continue; }
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out[n++] = (acc >> bits) & 255; }
  }
  return out.subarray(0, n);
}
function encodeBase64(b: Uint8Array, url: boolean): string {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i]! << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + (i + 1 < b.length ? B64[(n >> 6) & 63]! : "=") + (i + 2 < b.length ? B64[n & 63]! : "=");
  }
  return url ? s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : s;
}
function bytesOf(s: string, enc?: string): Uint8Array {
  switch (norm(enc)) {
    case "utf8": return utf8(s);
    case "hex": { const n = s.length >> 1; const o = new Uint8Array(n); for (let i = 0; i < n; i++) { const v = parseInt(s.substr(i * 2, 2), 16); if (Number.isNaN(v)) return o.subarray(0, i); o[i] = v; } return o; }
    case "base64": case "base64url": return decodeBase64(s);
    case "latin1": case "ascii": { const o = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s.charCodeAt(i) & 255; return o; }
    case "utf16le": { const o = new Uint8Array(s.length * 2); for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); o[i * 2] = c & 255; o[i * 2 + 1] = c >> 8; } return o; }
    default: throw new TypeError(`Unknown encoding: ${enc}`);
  }
}
function stringOf(b: Uint8Array, enc?: string): string {
  switch (norm(enc)) {
    case "utf8": return fromUtf8(b);
    case "hex": { let s = ""; for (let i = 0; i < b.length; i++) s += (b[i]! < 16 ? "0" : "") + b[i]!.toString(16); return s; }
    case "base64": return encodeBase64(b, false);
    case "base64url": return encodeBase64(b, true);
    case "latin1": { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192) as unknown as number[]); return s; }
    case "ascii": { let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]! & 127); return s; }
    case "utf16le": { let s = ""; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i]! | (b[i + 1]! << 8)); return s; }
    default: throw new TypeError(`Unknown encoding: ${enc}`);
  }
}

// @ts-expect-error Node's Buffer.from(value, encoding) shadows Uint8Array.from(arrayLike, mapfn).
export class Buffer extends Uint8Array {
  static readonly poolSize = 8192;
  static from(value: unknown, encodingOrOffset?: string | number, length?: number): Buffer {
    if (typeof value === "string") { const b = bytesOf(value, encodingOrOffset as string); return new Buffer(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength); }
    if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)) {
      const off = Number(encodingOrOffset ?? 0);
      return new Buffer(value as ArrayBuffer, off, length ?? (value as ArrayBuffer).byteLength - off);
    }
    if (ArrayBuffer.isView(value)) { const v = value as ArrayBufferView; const out = Buffer.allocUnsafe(v.byteLength); out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)); return out; }
    if (value && typeof value === "object" && (value as { type?: string }).type === "Buffer" && Array.isArray((value as { data?: unknown }).data)) return Buffer.from((value as { data: number[] }).data);
    if (Array.isArray(value) || (value && typeof (value as ArrayLike<number>).length === "number")) { const arr = value as ArrayLike<number>; const out = Buffer.allocUnsafe(arr.length); for (let i = 0; i < arr.length; i++) out[i] = arr[i]! & 255; return out; }
    throw new TypeError("The first argument must be of type string, Buffer, ArrayBuffer, Array, or Array-like Object.");
  }
  static alloc(size: number, fill?: string | number | Uint8Array, encoding?: string) { const b = new Buffer(size); if (fill !== undefined && fill !== 0) b.fill(fill, 0, size, encoding); return b; }
  static allocUnsafe(size: number) { return new Buffer(size); }
  static allocUnsafeSlow(size: number) { return new Buffer(size); }
  static isBuffer(v: unknown): v is Buffer { return v instanceof Buffer; }
  static isEncoding(e: string) { try { bytesOf("", e); return true; } catch { return false; } }
  static byteLength(v: string | ArrayBufferView | ArrayBuffer, enc?: string) { return typeof v === "string" ? bytesOf(v, enc).length : v.byteLength; }
  static concat(list: readonly Uint8Array[], total?: number) {
    const size = total ?? list.reduce((n, b) => n + b.length, 0);
    const out = Buffer.allocUnsafe(size);
    let at = 0;
    for (const b of list) { if (at >= size) break; const take = Math.min(b.length, size - at); out.set(take === b.length ? b : b.subarray(0, take), at); at += take; }
    if (at < size) out.fill(0, at);
    return out;
  }
  static compare(a: Uint8Array, b: Uint8Array) { return compareBytes(a, b); }
  toString(encoding?: string, start = 0, end = this.length) { return stringOf(start === 0 && end >= this.length ? this : this.subarray(start, end), encoding); }
  toJSON() { return { type: "Buffer", data: Array.from(this) }; }
  equals(other: Uint8Array) { return compareBytes(this, other) === 0; }
  compare(other: Uint8Array) { return compareBytes(this, other); }
  write(s: string, offset: number | string = 0, length?: number | string, encoding?: string) {
    if (typeof offset === "string") { encoding = offset; offset = 0; length = undefined; }
    // Node's write(string, offset, encoding): the encoding in the length position (the tray's .ico → PNG chunk types).
    if (typeof length === "string") { encoding = length; length = undefined; }
    const b = bytesOf(s, encoding);
    const n = Math.min(b.length, length ?? this.length - offset, this.length - offset);
    this.set(b.subarray(0, n), offset);
    return n;
  }
  copy(target: Uint8Array, targetStart = 0, start = 0, end = this.length) {
    const n = Math.max(0, Math.min(end - start, target.length - targetStart));
    target.set(this.subarray(start, start + n), targetStart);
    return n;
  }
  override slice(start?: number, end?: number): Buffer { return this.subarray(start, end); }
  override subarray(start?: number, end?: number): Buffer { const v = super.subarray(start, end); return new Buffer(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength); }
  override fill(value: string | number | Uint8Array, start = 0, end = this.length, encoding?: string): this {
    if (typeof value === "number") return super.fill(value & 255, start, end) as this;
    const b = typeof value === "string" ? bytesOf(value, encoding) : value;
    if (!b.length) return super.fill(0, start, end) as this;
    for (let i = start; i < end; i++) this[i] = b[(i - start) % b.length]!;
    return this;
  }
  override indexOf(value: string | number | Uint8Array, from = 0, encoding?: string): number {
    if (typeof value === "number") return super.indexOf(value & 255, from);
    const needle = typeof value === "string" ? bytesOf(value, encoding) : value;
    if (!needle.length) return from;
    outer: for (let i = Math.max(0, from); i <= this.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (this[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }
  override includes(value: string | number | Uint8Array, from = 0, encoding?: string) { return this.indexOf(value, from, encoding) !== -1; }
  private dv() { return new DataView(this.buffer, this.byteOffset, this.byteLength); }
  readUInt8(o = 0) { return this.dv().getUint8(o); }
  readInt8(o = 0) { return this.dv().getInt8(o); }
  readUInt16LE(o = 0) { return this.dv().getUint16(o, true); }
  readUInt16BE(o = 0) { return this.dv().getUint16(o, false); }
  readInt16LE(o = 0) { return this.dv().getInt16(o, true); }
  readInt16BE(o = 0) { return this.dv().getInt16(o, false); }
  readUInt32LE(o = 0) { return this.dv().getUint32(o, true); }
  readUInt32BE(o = 0) { return this.dv().getUint32(o, false); }
  readInt32LE(o = 0) { return this.dv().getInt32(o, true); }
  readInt32BE(o = 0) { return this.dv().getInt32(o, false); }
  readBigUInt64LE(o = 0) { return this.dv().getBigUint64(o, true); }
  readBigUInt64BE(o = 0) { return this.dv().getBigUint64(o, false); }
  readBigInt64LE(o = 0) { return this.dv().getBigInt64(o, true); }
  readFloatLE(o = 0) { return this.dv().getFloat32(o, true); }
  readDoubleLE(o = 0) { return this.dv().getFloat64(o, true); }
  readDoubleBE(o = 0) { return this.dv().getFloat64(o, false); }
  writeUInt8(v: number, o = 0) { this.dv().setUint8(o, v); return o + 1; }
  writeInt8(v: number, o = 0) { this.dv().setInt8(o, v); return o + 1; }
  writeUInt16LE(v: number, o = 0) { this.dv().setUint16(o, v, true); return o + 2; }
  writeUInt16BE(v: number, o = 0) { this.dv().setUint16(o, v, false); return o + 2; }
  writeInt16LE(v: number, o = 0) { this.dv().setInt16(o, v, true); return o + 2; }
  writeUInt32LE(v: number, o = 0) { this.dv().setUint32(o, v, true); return o + 4; }
  writeUInt32BE(v: number, o = 0) { this.dv().setUint32(o, v, false); return o + 4; }
  writeInt32LE(v: number, o = 0) { this.dv().setInt32(o, v, true); return o + 4; }
  writeInt32BE(v: number, o = 0) { this.dv().setInt32(o, v, false); return o + 4; }
  writeBigUInt64LE(v: bigint, o = 0) { this.dv().setBigUint64(o, v, true); return o + 8; }
  writeBigUInt64BE(v: bigint, o = 0) { this.dv().setBigUint64(o, v, false); return o + 8; }
  writeFloatLE(v: number, o = 0) { this.dv().setFloat32(o, v, true); return o + 4; }
  writeDoubleLE(v: number, o = 0) { this.dv().setFloat64(o, v, true); return o + 8; }
  writeDoubleBE(v: number, o = 0) { this.dv().setFloat64(o, v, false); return o + 8; }
  get parent() { return this.buffer; }
}
for (const name of ["readUInt8", "readUInt16LE", "readUInt16BE", "readUInt32LE", "readUInt32BE", "writeUInt8", "writeUInt16LE", "writeUInt16BE", "writeUInt32LE", "writeUInt32BE", "readBigUInt64LE", "readBigUInt64BE", "writeBigUInt64LE", "writeBigUInt64BE"] as const) {
  (Buffer.prototype as unknown as Record<string, unknown>)[name.replace("UInt", "Uint")] = Buffer.prototype[name];
}
function compareBytes(a: Uint8Array, b: Uint8Array) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
export const kMaxLength = 2 ** 32 - 1;
export const constants = { MAX_LENGTH: kMaxLength, MAX_STRING_LENGTH: 2 ** 28 };
export const atob = globalThis.atob, btoa = globalThis.btoa;
export const isUtf8 = (b: Uint8Array) => { try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; } };
export default { Buffer, kMaxLength, constants, atob, btoa, isUtf8 };