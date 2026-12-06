import { Buffer } from "./buffer";
import { N, collector, view } from "./natives";
import type { HashAlgorithm, KeyHandle } from "../native";

const ALG: Record<string, HashAlgorithm> = { md5: "md5", sha1: "sha1", "sha-1": "sha1", sha256: "sha256", "sha-256": "sha256", sha384: "sha384", "sha-384": "sha384", sha512: "sha512", "sha-512": "sha512", blake3: "blake3" };
const alg = (name: string): HashAlgorithm => { const a = ALG[name.toLowerCase()]; if (!a) throw new Error(`Digest method not supported: ${name}`); return a; };
type In = string | ArrayBufferView | ArrayBuffer;
const input = (d: In, enc?: string) => (typeof d === "string" ? (enc && enc !== "utf8" ? Buffer.from(d, enc) : d) : view(d as ArrayBufferView));
const out = (b: ArrayBuffer, enc?: string) => (enc ? Buffer.from(b).toString(enc) : Buffer.from(b));

const hashes = collector((h) => N.crypto.hashDigest(h));
const keys = collector((h) => N.crypto.keyFree(h));
class Hash {
  constructor(private handle: number) { hashes.track(this, handle); }
  update(data: In, enc?: string) { N.crypto.hashUpdate(this.handle, input(data, enc)); return this; }
  digest(enc?: string): any { hashes.untrack(this); return out(N.crypto.hashDigest(this.handle), enc); }
  copy() { return new Hash(N.crypto.hashCopy(this.handle)); }
}
export const createHash = (algorithm: string) => new Hash(N.crypto.hashCreate(alg(algorithm)));
export const createHmac = (algorithm: string, key: In | KeyObject) => new Hash(N.crypto.hmacCreate(alg(algorithm), key instanceof KeyObject ? N.crypto.keyExport(key.handle, "raw") as ArrayBuffer : input(key)));
export const hash = (algorithm: string, data: In, enc = "hex") => out(N.crypto.hash(alg(algorithm), input(data)), enc);
export const randomBytes = (n: number, cb?: (e: Error | null, b: Buffer) => void): any => {
  const b = Buffer.allocUnsafe(n); N.crypto.fillRandom(b);
  if (cb) { queueMicrotask(() => cb(null, b)); return undefined; }
  return b;
};
export const randomFillSync = <T extends ArrayBufferView>(target: T) => { N.crypto.fillRandom(view(target)); return target; };
export const getRandomValues = randomFillSync;
export function randomUUID(): string {
  const b = new Uint8Array(16); N.crypto.fillRandom(b);
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Buffer.from(b.buffer).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export function randomInt(min: number, max?: number): number {
  if (max === undefined) { max = min; min = 0; }
  const range = max - min;
  if (!(range > 0) || !Number.isSafeInteger(min) || !Number.isSafeInteger(max)) throw Object.assign(new RangeError(`The value of "max" is out of range. It must be greater than the value of "min" (${min}). Received ${max}`), { code: "ERR_OUT_OF_RANGE" });
  const b = new Uint32Array(2);
  for (;;) { N.crypto.fillRandom(new Uint8Array(b.buffer)); const v = b[0]! * 2 ** 21 + (b[1]! >>> 11); const limit = 2 ** 53 - (2 ** 53 % range); if (v < limit) return min + (v % range); }
}
export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView) {
  const x = view(a), y = view(b);
  if (x.length !== y.length) throw new RangeError("Input buffers must have the same byte length");
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i]! ^ y[i]!;
  return d === 0;
}
export const pbkdf2Sync = (password: In, salt: In, iterations: number, keylen: number, digest: string) => Buffer.from(N.crypto.pbkdf2(input(password), input(salt), iterations, keylen, alg(digest)));
export const pbkdf2 = (password: In, salt: In, iterations: number, keylen: number, digest: string, cb: (e: Error | null, k?: Buffer) => void) =>
  void N.crypto.pbkdf2Async(input(password), input(salt), iterations, keylen, alg(digest)).then((k) => cb(null, Buffer.from(k)), (e) => cb(e));

class Cipher {
  private chunks: Uint8Array[] = [];
  private aad: Uint8Array | null = null;
  private tag: Uint8Array | null = null;
  private padding = true;
  private resultTag: ArrayBuffer | null = null;
  constructor(private readonly algorithm: string, private readonly encrypt: boolean, private readonly key: Uint8Array, private readonly iv: Uint8Array) {}
  update(data: In, inEnc?: string, outEnc?: string): any { this.chunks.push(Buffer.from(input(data, inEnc) as Uint8Array)); return outEnc ? "" : Buffer.alloc(0); }
  final(outEnc?: string): any {
    const r = N.crypto.cipher(this.algorithm, this.encrypt, this.key, this.iv, Buffer.concat(this.chunks), this.aad, this.tag, this.padding);
    this.resultTag = r.tag;
    return out(r.data, outEnc);
  }
  setAAD(aad: ArrayBufferView) { this.aad = view(aad); return this; }
  setAuthTag(tag: ArrayBufferView) { this.tag = view(tag); return this; }
  getAuthTag() { return Buffer.from(this.resultTag ?? new ArrayBuffer(0)); }
  setAutoPadding(on = true) { this.padding = on; return this; }
}
const keyBytes = (k: In | KeyObject) => (k instanceof KeyObject ? new Uint8Array(N.crypto.keyExport(k.handle, "raw") as ArrayBuffer) : view(typeof k === "string" ? Buffer.from(k) : (k as ArrayBufferView)));
export const createCipheriv = (algorithm: string, key: In | KeyObject, iv: In) => new Cipher(algorithm.toLowerCase(), true, keyBytes(key), keyBytes(iv as In));
export const createDecipheriv = (algorithm: string, key: In | KeyObject, iv: In) => new Cipher(algorithm.toLowerCase(), false, keyBytes(key), keyBytes(iv as In));

export class KeyObject {
  constructor(readonly handle: KeyHandle) { keys.track(this, handle); }
  /** Frees the native key now (a key made for one call). */
  dispose() { keys.untrack(this); N.crypto.keyFree(this.handle); }
  get type() { return N.crypto.keyInfo(this.handle).type; }
  get asymmetricKeyType() { return N.crypto.keyInfo(this.handle).asymmetricKeyType ?? undefined; }
  get asymmetricKeyDetails() { const i = N.crypto.keyInfo(this.handle); return { namedCurve: i.namedCurve ?? undefined, modulusLength: i.modulusLength ?? undefined }; }
  get symmetricKeySize() { return N.crypto.keyInfo(this.handle).size; }
  export(options?: { format?: "pem" | "der" | "jwk"; type?: string }): any {
    const format = options?.format ?? "pem";
    const r = N.crypto.keyExport(this.handle, format === "der" ? (this.type === "private" ? "pkcs8" : "spki") : format);
    return format === "jwk" ? JSON.parse(r as string) : typeof r === "string" ? r : Buffer.from(r);
  }
  equals(other: KeyObject) { return Buffer.from(this.export({ format: "der" })).equals(Buffer.from(other.export({ format: "der" }))); }
}
type KeyInput = string | ArrayBufferView | KeyObject | { key: string | ArrayBufferView | object; format?: "pem" | "der" | "jwk"; type?: string; passphrase?: string };
function importKey(k: KeyInput, kind: "public" | "private"): KeyObject {
  if (k instanceof KeyObject) return kind === "public" && k.type === "private" ? new KeyObject(N.crypto.keyPublic(k.handle)) : k;
  const o = typeof k === "string" || ArrayBuffer.isView(k) ? { key: k } : k;
  const format = o.format ?? (typeof o.key === "string" ? "pem" : ArrayBuffer.isView(o.key) ? "der" : "jwk");
  const data = format === "jwk" ? JSON.stringify(o.key) : typeof o.key === "string" ? o.key : view(o.key as ArrayBufferView);
  return new KeyObject(N.crypto.keyImport(format === "der" ? (kind === "private" ? "pkcs8" : "spki") : format, kind, data, null));
}
export const createPublicKey = (k: KeyInput) => importKey(k, "public");
export const createPrivateKey = (k: KeyInput) => importKey(k, "private");
export const createSecretKey = (k: ArrayBufferView | string, enc?: string) => new KeyObject(N.crypto.keyImport("raw", "secret", view(typeof k === "string" ? Buffer.from(k, enc) : k), null));
export function generateKeyPairSync(type: string, options: { namedCurve?: string; modulusLength?: number; publicExponent?: number; publicKeyEncoding?: { format: string; type?: string }; privateKeyEncoding?: { format: string; type?: string } } = {}) {
  const kind = type === "ec" ? `ec-${(options.namedCurve ?? "P-256").toLowerCase().replace("prime256v1", "p-256").replace("-", "")}` : type;
  const [pub, priv] = N.crypto.keyGenerate(kind, options);
  const publicKey = new KeyObject(pub), privateKey = new KeyObject(priv);
  return {
    publicKey: options.publicKeyEncoding ? publicKey.export(options.publicKeyEncoding as { format: "pem" }) : publicKey,
    privateKey: options.privateKeyEncoding ? privateKey.export(options.privateKeyEncoding as { format: "pem" }) : privateKey,
  };
}
const dsa = (k: KeyInput) => (typeof k === "object" && !ArrayBuffer.isView(k) && !(k instanceof KeyObject) && (k as { dsaEncoding?: string }).dsaEncoding === "ieee-p1363" ? "ieee-p1363" : "der");
const usingKey = <T>(key: KeyInput, k: KeyObject, use: (k: KeyObject) => T): T => { try { return use(k); } finally { if (k !== key) k.dispose(); } };
export const sign = (digest: string | null | undefined, data: ArrayBufferView, key: KeyInput) => usingKey(key, importKey(key, "private"), (k) => Buffer.from(N.crypto.sign(digest ? alg(digest) : null, k.handle, view(data), dsa(key))));
export const verify = (digest: string | null | undefined, data: ArrayBufferView, key: KeyInput, signature: ArrayBufferView) => {
  const k = typeof key === "object" && !(key instanceof KeyObject) && !ArrayBuffer.isView(key) && String((key as { key: unknown }).key).includes("PRIVATE") ? importKey(key, "private") : importKey(key, "public");
  return usingKey(key, k, (k) => N.crypto.verify(digest ? alg(digest) : null, k.handle, view(data), view(signature), dsa(key)));
};
export const getHashes = () => Object.keys(ALG);
export const constants = {};
export const webcrypto = globalThis.crypto;
export const subtle = globalThis.crypto?.subtle;
export default { createHash, createHmac, hash, randomBytes, randomFillSync, getRandomValues, randomUUID, randomInt, timingSafeEqual, pbkdf2Sync, pbkdf2, createCipheriv, createDecipheriv, KeyObject, createPublicKey, createPrivateKey, createSecretKey, generateKeyPairSync, sign, verify, getHashes, constants, webcrypto, subtle };