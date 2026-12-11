import { N } from "./natives";
import type { HashAlgorithm, P256SignatureFormat } from "../native";

type Bytes = Uint8Array;
const u8 = (b: ArrayBuffer): Bytes => new Uint8Array(b);

function abytes(value: unknown, length?: number, title = ""): Bytes {
  const ok = value instanceof Uint8Array || (ArrayBuffer.isView(value) && value.constructor.name === "Uint8Array");
  const len = (value as { length?: number } | null)?.length;
  if (!ok || (length !== undefined && len !== length)) {
    const prefix = title && `"${title}" `;
    const of = length !== undefined ? ` of length ${length}` : "";
    const got = ok ? `length=${len}` : `type=${typeof value}`;
    throw new (ok ? RangeError : TypeError)(`${prefix}expected Uint8Array${of}, got ${got}`);
  }
  return value as Bytes;
}

export const isBytes = (a: unknown): a is Bytes => a instanceof Uint8Array || (ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array");

export function randomBytes(bytesLength = 32): Bytes {
  if (typeof bytesLength !== "number") throw new TypeError('"bytesLength" expected number, got ' + typeof bytesLength);
  if (!Number.isSafeInteger(bytesLength) || bytesLength < 0) throw new RangeError('"bytesLength" expected integer >= 0, got ' + bytesLength);
  if (bytesLength > 65536) throw new RangeError('"bytesLength" expected <= 65536, got ' + bytesLength);
  const out = new Uint8Array(bytesLength);
  N.crypto.fillRandom(out);
  return out;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export function bytesToHex(bytes: Bytes): string {
  abytes(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += HEX[bytes[i]!];
  return hex;
}

export function hexToBytes(hex: string): Bytes {
  if (typeof hex !== "string") throw new TypeError("hex string expected, got " + typeof hex);
  if (hex.length % 2) throw new RangeError("Uint8Array.fromHex requires a string of even length");
  if (!/^[0-9a-fA-F]*$/.test(hex)) throw new RangeError('Uint8Array.prototype.fromHex requires a string containing only "0123456789abcdefABCDEF"');
  const fromHex = (Uint8Array as unknown as { fromHex?: (h: string) => Bytes }).fromHex;
  if (fromHex) return fromHex(hex);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export const utf8ToBytes = (str: string): Bytes => {
  if (typeof str !== "string") throw new Error("string expected");
  return new Uint8Array(new TextEncoder().encode(str));
};
export const bytesToUtf8 = (bytes: Bytes): string => new TextDecoder().decode(bytes);

export function concatBytes(...arrays: Bytes[]): Bytes {
  let sum = 0;
  for (const a of arrays) sum += abytes(a).length;
  const out = new Uint8Array(sum);
  for (let i = 0, pad = 0; i < arrays.length; i++) {
    out.set(arrays[i]!, pad);
    pad += arrays[i]!.length;
  }
  return out;
}

type Hasher = { update(buf: Bytes): Hasher; digest(): Bytes; digestInto(out: Bytes): void; clone(): Hasher; destroy(): void; outputLen: number; blockLen: number };
export type NativeHash = ((msg: Bytes) => Bytes) & { outputLen: number; blockLen: number; create(): Hasher };
const hashAlgorithms = new WeakMap<object, HashAlgorithm>();

function nativeHash(alg: HashAlgorithm, outputLen: number, blockLen: number): NativeHash {
  const create = (parts: Bytes[] = []): Hasher => {
    let finished = false;
    const h: Hasher = {
      outputLen,
      blockLen,
      update(buf) {
        if (finished) throw new Error("hash was destroyed");
        parts.push(abytes(buf).slice());
        return h;
      },
      digest() {
        const out = new Uint8Array(outputLen);
        h.digestInto(out);
        return out;
      },
      digestInto(out) {
        if (finished) throw new Error("hash was destroyed");
        finished = true;
        out.set(u8(N.crypto.hash(alg, concatBytes(...parts))));
        parts.length = 0;
      },
      clone: () => create(parts.slice()),
      destroy() {
        finished = true;
        parts.length = 0;
      },
    };
    return h;
  };
  const fn = Object.assign((msg: Bytes) => u8(N.crypto.hash(alg, abytes(msg))), { outputLen, blockLen, create: () => create() });
  hashAlgorithms.set(fn, alg);
  return fn;
}

export const sha256 = nativeHash("sha256", 32, 64);
export const sha384 = nativeHash("sha384", 48, 128);
export const sha512 = nativeHash("sha512", 64, 128);

function algorithmOf(hash: unknown): HashAlgorithm {
  const alg = typeof hash === "function" ? hashAlgorithms.get(hash) : undefined;
  if (!alg) throw new Error("hkdf: only the engine's sha256, sha384 and sha512 are available");
  return alg;
}

const hmac = (alg: HashAlgorithm, key: Bytes, ...data: Bytes[]): Bytes => {
  const h = N.crypto.hmacCreate(alg, key);
  for (const d of data) N.crypto.hashUpdate(h, d);
  return u8(N.crypto.hashDigest(h));
};

const checkLength = (length: number) => {
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError('"length" expected integer >= 0, got ' + length);
};

export function hkdf(hash: NativeHash, ikm: Bytes, salt: Bytes | undefined, info: Bytes | undefined, length: number): Bytes {
  const alg = algorithmOf(hash);
  checkLength(length);
  if (length > 255 * hash.outputLen) throw new Error("Length must be <= 255*HashLen");
  return u8(N.crypto.hkdf(alg, abytes(ikm, undefined, "ikm"), salt === undefined ? new Uint8Array(0) : abytes(salt, undefined, "salt"), info === undefined ? new Uint8Array(0) : abytes(info, undefined, "info"), length));
}

export function extract(hash: NativeHash, ikm: Bytes, salt?: Bytes): Bytes {
  return hmac(algorithmOf(hash), salt === undefined ? new Uint8Array(hash.outputLen) : abytes(salt), abytes(ikm));
}

export function expand(hash: NativeHash, prk: Bytes, info: Bytes = new Uint8Array(0), length = 32): Bytes {
  const alg = algorithmOf(hash);
  checkLength(length);
  if (abytes(prk).length < hash.outputLen) throw new Error('"prk" must be at least HashLen octets');
  if (length > 255 * hash.outputLen) throw new Error("Length must be <= 255*HashLen");
  const out = new Uint8Array(length);
  let prev: Bytes = new Uint8Array(0);
  for (let i = 0, at = 0; at < length; i++) {
    prev = hmac(alg, abytes(prk), prev, abytes(info), Uint8Array.of(i + 1));
    out.set(prev.subarray(0, length - at), at);
    at += prev.length;
  }
  return out;
}

export const gcm = Object.assign(
  (key: Bytes, nonce: Bytes, AAD?: Bytes) => {
    abytes(key, undefined, "key");
    if (![16, 24, 32].includes(key.length)) throw new Error('"aes key" expected Uint8Array of length 16/24/32, got length=' + key.length);
    abytes(nonce, undefined, "nonce");
    if (nonce.length < 8) throw new Error("aes/gcm: invalid nonce length");
    const algorithm = `aes-${key.length * 8}-gcm`;
    const aad = AAD === undefined ? null : abytes(AAD, undefined, "AAD");
    let used = false;
    const once = () => {
      if (used) throw new Error("cannot encrypt() twice with same key + nonce");
      used = true;
    };
    return {
      encrypt(plaintext: Bytes): Bytes {
        once();
        const { data, tag } = N.crypto.cipher(algorithm, true, key, nonce, abytes(plaintext, undefined, "plaintext"), aad, null, false);
        const out = new Uint8Array(data.byteLength + 16);
        out.set(u8(data));
        out.set(u8(tag!), data.byteLength);
        return out;
      },
      decrypt(ciphertext: Bytes): Bytes {
        abytes(ciphertext, undefined, "ciphertext");
        if (ciphertext.length < 16) throw new Error('"ciphertext" expected length >= tagLength=16');
        try {
          return u8(N.crypto.cipher(algorithm, false, key, nonce, ciphertext.subarray(0, ciphertext.length - 16), aad, ciphertext.subarray(ciphertext.length - 16), false).data);
        } catch {
          throw new Error("aes-gcm: invalid tag");
        }
      },
    };
  },
  { blockSize: 16, nonceLength: 12, tagLength: 16, varSizeNonce: true, withAAD: true },
);

const INTROSPECTION = new Set(["then", "toJSON", "constructor", "prototype", "toString", "valueOf", "inspect", "nodeType", "$typeof", "asymmetricMatch", "@@__IMMUTABLE_ITERABLE__@@", "@@__IMMUTABLE_RECORD__@@"]);

/** Reading a member the engine doesn't provide throws instead of yielding undefined (the build bundles real noble for unknown imported names; members of these objects can't be seen there). */
function strict<T extends object>(value: T, label: string): T {
  return new Proxy(value, {
    get(target, key, receiver) {
      if (typeof key === "symbol" || key in target || INTROSPECTION.has(key)) return Reflect.get(target, key, receiver);
      throw new Error(`${label}.${String(key)} is not provided by the engine's native @noble (packages/hermes-host/src/lib/noble.ts)`);
    },
  });
}

const noContext = (options: { context?: Bytes }): undefined => {
  if (options.context !== undefined) throw new Error("Contexts/pre-hash are not supported");
  return undefined;
};

const randomSeed = (seed: Bytes | undefined, length: number) => (seed === undefined ? randomBytes(length) : abytes(seed, length, "seed"));

const zip215 = (value: unknown = true): boolean => {
  if (typeof value !== "boolean") throw new TypeError('"zip215" expected boolean, got type=' + typeof value);
  return value;
};

export const ed25519 = Object.freeze({
  lengths: Object.freeze({ secretKey: 32, publicKey: 32, signature: 64, seed: 32 }),
  getPublicKey: (secretKey: Bytes): Bytes => u8(N.crypto.ed25519Public(abytes(secretKey, 32, "secretKey"))),
  sign: (message: Bytes, secretKey: Bytes, options: { context?: Bytes } = {}): Bytes => {
    noContext(options);
    return u8(N.crypto.ed25519Sign(abytes(secretKey, 32, "secretKey"), abytes(message, undefined, "message")));
  },
  verify: (signature: Bytes, message: Bytes, publicKey: Bytes, options: { zip215?: boolean; context?: Bytes } = {}): boolean =>
    noContext(options) ?? N.crypto.ed25519Verify(abytes(signature, 64, "signature"), abytes(message, undefined, "message"), abytes(publicKey, 32, "publicKey"), zip215(options.zip215)),
  keygen(seed?: Bytes) {
    const secretKey = randomSeed(seed, 32);
    return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
  },
  utils: strict(Object.freeze({ randomSecretKey: (seed?: Bytes) => randomSeed(seed, 32) }), "ed25519.utils"),
});

export const x25519 = Object.freeze({
  lengths: Object.freeze({ secretKey: 32, publicKey: 32, seed: 32 }),
  GuBytes: Uint8Array.of(9, ...new Uint8Array(31)),
  getPublicKey: (secretKey: Bytes): Bytes => u8(N.crypto.x25519(abytes(secretKey, 32, "scalar"), null)),
  getSharedSecret: (secretKey: Bytes, publicKey: Bytes): Bytes => u8(N.crypto.x25519(abytes(secretKey, 32, "scalar"), abytes(publicKey, 32, "u"))),
  scalarMult: (scalar: Bytes, u: Bytes): Bytes => u8(N.crypto.x25519(abytes(scalar, 32, "scalar"), abytes(u, 32, "u"))),
  scalarMultBase: (scalar: Bytes): Bytes => u8(N.crypto.x25519(abytes(scalar, 32, "scalar"), null)),
  keygen(seed?: Bytes) {
    const secretKey = randomSeed(seed, 32);
    return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
  },
  utils: strict(Object.freeze({ randomSecretKey: (seed?: Bytes) => randomSeed(seed, 32) }), "x25519.utils"),
});

type SigOpts = { prehash?: boolean; lowS?: boolean; format?: string; extraEntropy?: boolean | Bytes };
const sigFormat = (opts: SigOpts): P256SignatureFormat => {
  const format = opts.format ?? "compact";
  if (format !== "compact" && format !== "der" && format !== "recovered") throw new Error('Signature format must be "compact", "recovered", or "der"');
  return format;
};

const P256_ORDER = hexToBytes("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
function p256Scalar(secretKey: unknown, zeroError: Error): Bytes {
  const key = abytes(secretKey);
  if (key.length !== 32) throw new Error("Field.fromBytes: expected 32 bytes, got " + key.length);
  let zero = true;
  let below = false;
  for (let i = 0; i < 32; i++) {
    if (key[i] !== 0) zero = false;
    if (!below && key[i] !== P256_ORDER[i]) {
      if (key[i]! > P256_ORDER[i]!) break;
      below = true;
    }
  }
  if (!below) throw new Error("invalid field element: outside of range 0..ORDER");
  if (zero) throw zeroError;
  return key;
}

export const p256 = Object.freeze({
  lengths: Object.freeze({ secretKey: 32, publicKey: 33, publicKeyUncompressed: 65, publicKeyHasPrefix: true, signature: 64, seed: 48 }),
  getPublicKey: (secretKey: Bytes, isCompressed = true): Bytes => u8(N.crypto.p256Public(p256Scalar(secretKey, new RangeError("invalid scalar: out of range")), isCompressed)),
  sign(message: Bytes, secretKey: Bytes, opts: SigOpts = {}): Bytes {
    const format = sigFormat(opts);
    const entropy = opts.extraEntropy == null || opts.extraEntropy === false ? null : opts.extraEntropy === true ? randomBytes(32) : abytes(opts.extraEntropy, undefined, "extraEntropy");
    return u8(N.crypto.p256Sign(p256Scalar(secretKey, new Error("invalid private key")), abytes(message, undefined, "message"), opts.prehash ?? true, opts.lowS ?? true, entropy, format));
  },
  verify(signature: Bytes, message: Bytes, publicKey: Bytes, opts: SigOpts = {}): boolean {
    const format = sigFormat(opts);
    return N.crypto.p256Verify(abytes(signature, format === "der" ? undefined : format === "recovered" ? 65 : 64), abytes(message, undefined, "message"), abytes(publicKey, undefined, "publicKey"), opts.prehash ?? true, opts.lowS ?? true, format);
  },
  keygen(seed?: Bytes) {
    const secretKey = p256.utils.randomSecretKey(seed);
    return { secretKey, publicKey: p256.getPublicKey(secretKey) };
  },
  utils: strict(Object.freeze({
    randomSecretKey(seed?: Bytes): Bytes {
      if (seed !== undefined) throw new Error("p256: the engine draws secret keys itself");
      for (;;) {
        const key = randomBytes(32);
        try {
          N.crypto.p256Public(key, true);
          return key;
        } catch {}
      }
    },
  }), "p256.utils"),
});

function mlDsa(level: 44 | 65, lengths: { secretKey: number; publicKey: number; signature: number }, securityLevel: number) {
  const context = (ctx: unknown) => {
    if (ctx === undefined) return null;
    if (abytes(ctx, undefined, "context").length > 255) throw new RangeError("context should be 255 bytes or less");
    return ctx as Bytes;
  };
  return Object.freeze({
    info: Object.freeze({ type: "ml-dsa" }),
    securityLevel,
    lengths: Object.freeze({ secretKey: lengths.secretKey, publicKey: lengths.publicKey, seed: 32, signature: lengths.signature, signRand: 32 }),
    keygen(seed?: Bytes) {
      const { publicKey, secretKey } = N.crypto.mldsaKeygen(level, seed === undefined ? null : abytes(seed, 32, "seed"));
      return { publicKey: u8(publicKey), secretKey: u8(secretKey) };
    },
    sign(msg: Bytes, secretKey: Bytes, opts: { context?: Bytes; extraEntropy?: Bytes | false } = {}): Bytes {
      const rnd = opts.extraEntropy === false ? new Uint8Array(32) : opts.extraEntropy === undefined ? null : abytes(opts.extraEntropy, 32, "extraEntropy");
      return u8(N.crypto.mldsaSign(level, abytes(secretKey, lengths.secretKey, "secretKey"), abytes(msg, undefined, "message"), context(opts.context), rnd));
    },
    verify(sig: Bytes, msg: Bytes, publicKey: Bytes, opts: { context?: Bytes } = {}): boolean {
      return N.crypto.mldsaVerify(level, abytes(publicKey, lengths.publicKey, "publicKey"), abytes(msg, undefined, "message"), abytes(sig, undefined, "signature"), context(opts.context));
    },
  });
}

export const ml_dsa44 = mlDsa(44, { secretKey: 2560, publicKey: 1312, signature: 2420 }, 128);
export const ml_dsa65 = mlDsa(65, { secretKey: 4032, publicKey: 1952, signature: 3309 }, 192);

export const ml_kem768_x25519 = Object.freeze({
  info: Object.freeze({ type: "hybrid-kem" }),
  lengths: Object.freeze({ seed: 32, publicKey: 1216, secretKey: 32, msg: 32, msgRand: 64, cipherText: 1120 }),
  keygen(seed?: Bytes) {
    const { publicKey, secretKey } = N.crypto.xwingKeygen(seed === undefined ? null : abytes(seed, 32, "seed"));
    return { secretKey: u8(secretKey), publicKey: u8(publicKey) };
  },
  getPublicKey: (secretKey: Bytes): Bytes => u8(N.crypto.xwingKeygen(abytes(secretKey, 32, "secretKey")).publicKey),
  encapsulate(publicKey: Bytes, msg?: Bytes) {
    const { cipherText, sharedSecret } = N.crypto.xwingEncapsulate(abytes(publicKey, 1216, "publicKey"), msg === undefined ? null : abytes(msg, 64, "msg"));
    return { cipherText: u8(cipherText), sharedSecret: u8(sharedSecret) };
  },
  decapsulate: (cipherText: Bytes, secretKey: Bytes): Bytes => u8(N.crypto.xwingDecapsulate(abytes(secretKey, 32, "secretKey"), abytes(cipherText, 1120, "cipherText"))),
});

const esm = <T extends Record<string, object>>(ns: T) => Object.freeze({ __esModule: true, ...Object.fromEntries(Object.entries(ns).map(([k, v]) => [k, typeof v === "object" ? strict(v, k) : v])) }) as unknown as T;

/** `@noble/*` entry points the engine provides natively; their names match `NATIVE_MODULES` in engine/transpile/src/resolve.rs. */
export const nobleModules: Record<string, object> = {
  "@noble/hashes/utils.js": esm({ isBytes, abytes, randomBytes, bytesToHex, hexToBytes, utf8ToBytes, bytesToUtf8, concatBytes }),
  "@noble/hashes/sha2.js": esm({ sha256, sha384, sha512 }),
  "@noble/hashes/hkdf.js": esm({ hkdf, extract, expand }),
  "@noble/ciphers/aes.js": esm({ gcm }),
  "@noble/curves/ed25519.js": esm({ ed25519, x25519 }),
  "@noble/curves/nist.js": esm({ p256 }),
  "@noble/post-quantum/ml-dsa.js": esm({ ml_dsa44, ml_dsa65 }),
  "@noble/post-quantum/hybrid.js": esm({ ml_kem768_x25519 }),
};