import { N } from "./natives";
import type { HashAlgorithm } from "../native";

type Bytes = Uint8Array;
const u8 = (b: ArrayBuffer): Bytes => new Uint8Array(b);

function abytes(value: unknown, length?: number, title = ""): Bytes {
  const ok = value instanceof Uint8Array || (ArrayBuffer.isView(value) && value.constructor.name === "Uint8Array");
  const len = (value as { length?: number } | null)?.length;
  if (!ok || (length !== undefined && len !== length)) {
    const prefix = title && `"${title}" `;
    const of = length !== undefined ? ` of length ${length}` : "";
    const got = ok ? `length=${len}` : `type=${typeof value}`;
    throw new Error(`${prefix}expected Uint8Array${of}, got ${got}`);
  }
  return value as Bytes;
}

export const isBytes = (a: unknown): a is Bytes => a instanceof Uint8Array || (ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array");

export function randomBytes(bytesLength = 32): Bytes {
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
  const fromHex = (Uint8Array as unknown as { fromHex?: (h: string) => Bytes }).fromHex;
  if (fromHex) {
    try {
      return fromHex(hex);
    } catch (error) {
      if (error instanceof SyntaxError) throw new RangeError(error.message);
      throw error;
    }
  }
  if (hex.length % 2) throw new RangeError("hex string expected, got unpadded hex of length " + hex.length);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const pair = hex.slice(i * 2, i * 2 + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(pair)) throw new RangeError('hex string expected, got non-hex character "' + pair + '" at index ' + i * 2);
    out[i] = parseInt(pair, 16);
  }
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

export function equalBytes(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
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
        if (finished) throw new Error("Hash#digest() has already been called");
        parts.push(abytes(buf).slice());
        return h;
      },
      digest() {
        const out = new Uint8Array(outputLen);
        h.digestInto(out);
        return out;
      },
      digestInto(out) {
        if (finished) throw new Error("Hash#digest() has already been called");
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
  const fn = Object.assign((msg: Bytes) => u8(N.crypto.hash(alg, abytes(msg, undefined, "message"))), { outputLen, blockLen, create: () => create() });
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

export function hkdf(hash: NativeHash, ikm: Bytes, salt: Bytes | undefined, info: Bytes | undefined, length: number): Bytes {
  const alg = algorithmOf(hash);
  if (length > 255 * hash.outputLen) throw new Error("Length must be <= 255*HashLen");
  return u8(N.crypto.hkdf(alg, abytes(ikm, undefined, "ikm"), salt === undefined ? new Uint8Array(0) : abytes(salt, undefined, "salt"), info === undefined ? new Uint8Array(0) : abytes(info, undefined, "info"), length));
}

export function extract(hash: NativeHash, ikm: Bytes, salt?: Bytes): Bytes {
  return hmac(algorithmOf(hash), salt === undefined ? new Uint8Array(hash.outputLen) : abytes(salt), abytes(ikm));
}

export function expand(hash: NativeHash, prk: Bytes, info: Bytes = new Uint8Array(0), length = 32): Bytes {
  const alg = algorithmOf(hash);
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
    if (key.length === 24) throw new Error("aes/gcm: 192-bit keys are not available in the engine");
    abytes(nonce, undefined, "nonce");
    if (nonce.length !== 12) throw new Error("aes/gcm: the engine takes 12-byte nonces only");
    const algorithm = key.length === 16 ? "aes-128-gcm" : "aes-256-gcm";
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
  { blockSize: 16, nonceLength: 12, tagLength: 16, varSizeNonce: true },
);

const randomSeed = (seed: Bytes | undefined, length: number) => (seed === undefined ? randomBytes(length) : abytes(seed, length, "seed"));

export const ed25519 = Object.freeze({
  lengths: Object.freeze({ secretKey: 32, publicKey: 32, signature: 64, seed: 32 }),
  getPublicKey: (secretKey: Bytes): Bytes => u8(N.crypto.ed25519Public(abytes(secretKey, 32, "secretKey"))),
  sign: (message: Bytes, secretKey: Bytes): Bytes => u8(N.crypto.ed25519Sign(abytes(secretKey, 32, "secretKey"), abytes(message, undefined, "message"))),
  verify: (signature: Bytes, message: Bytes, publicKey: Bytes, options: { zip215?: boolean } = {}): boolean =>
    N.crypto.ed25519Verify(abytes(signature, 64, "signature"), abytes(message, undefined, "message"), abytes(publicKey, 32, "publicKey"), options.zip215 ?? true),
  keygen(seed?: Bytes) {
    const secretKey = randomSeed(seed, 32);
    return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
  },
  utils: Object.freeze({ randomSecretKey: (seed?: Bytes) => randomSeed(seed, 32) }),
});

export const x25519 = Object.freeze({
  lengths: Object.freeze({ secretKey: 32, publicKey: 32, seed: 32 }),
  GuBytes: Uint8Array.of(9, ...new Uint8Array(31)),
  getPublicKey: (secretKey: Bytes): Bytes => u8(N.crypto.x25519(abytes(secretKey, 32, "secretKey"), null)),
  getSharedSecret: (secretKey: Bytes, publicKey: Bytes): Bytes => u8(N.crypto.x25519(abytes(secretKey, 32, "secretKey"), abytes(publicKey, 32, "publicKey"))),
  scalarMult: (scalar: Bytes, u: Bytes): Bytes => u8(N.crypto.x25519(abytes(scalar, 32, "scalar"), abytes(u, 32, "u"))),
  scalarMultBase: (scalar: Bytes): Bytes => u8(N.crypto.x25519(abytes(scalar, 32, "scalar"), null)),
  keygen(seed?: Bytes) {
    const secretKey = randomSeed(seed, 32);
    return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
  },
  utils: Object.freeze({ randomSecretKey: (seed?: Bytes) => randomSeed(seed, 32) }),
});

type SigOpts = { prehash?: boolean; lowS?: boolean; format?: string; extraEntropy?: unknown };
const compactOnly = (opts: SigOpts) => {
  if (opts.format !== undefined && opts.format !== "compact") throw new Error(`p256: the engine signs and verifies the "compact" format only`);
};

export const p256 = Object.freeze({
  lengths: Object.freeze({ secretKey: 32, publicKey: 33, publicKeyUncompressed: 65, publicKeyHasPrefix: true, signature: 64, seed: 48 }),
  getPublicKey: (secretKey: Bytes, isCompressed = true): Bytes => u8(N.crypto.p256Public(abytes(secretKey, 32, "secretKey"), isCompressed)),
  sign(message: Bytes, secretKey: Bytes, opts: SigOpts = {}): Bytes {
    compactOnly(opts);
    if (opts.lowS === false) throw new Error("p256: the engine signs with lowS only");
    if (opts.extraEntropy !== undefined && opts.extraEntropy !== false) throw new Error("p256: the engine signs deterministically (RFC 6979) only");
    return u8(N.crypto.p256Sign(abytes(secretKey, 32, "secretKey"), abytes(message, undefined, "message"), opts.prehash ?? true));
  },
  verify(signature: Bytes, message: Bytes, publicKey: Bytes, opts: SigOpts = {}): boolean {
    compactOnly(opts);
    abytes(signature, undefined, "signature");
    if (signature.length !== 64) throw new Error('"compact" signature expected 64 bytes, got ' + signature.length);
    return N.crypto.p256Verify(signature, abytes(message, undefined, "message"), abytes(publicKey, undefined, "publicKey"), opts.prehash ?? true, opts.lowS ?? true);
  },
  keygen(seed?: Bytes) {
    const secretKey = p256.utils.randomSecretKey(seed);
    return { secretKey, publicKey: p256.getPublicKey(secretKey) };
  },
  utils: Object.freeze({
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
  }),
});

function mlDsa(level: 44 | 65, lengths: { secretKey: number; publicKey: number; signature: number }, securityLevel: number) {
  const context = (ctx: unknown) => (ctx === undefined ? null : abytes(ctx, undefined, "context"));
  return Object.freeze({
    info: Object.freeze({ type: "ml-dsa" }),
    securityLevel,
    lengths: Object.freeze({ ...lengths, seed: 32, signRand: 32 }),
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
  lengths: Object.freeze({ seed: 32, msg: 64, secretKey: 32, publicKey: 1216, cipherText: 1120 }),
  keygen(seed?: Bytes) {
    const { publicKey, secretKey } = N.crypto.xwingKeygen(seed === undefined ? null : abytes(seed, 32, "seed"));
    return { publicKey: u8(publicKey), secretKey: u8(secretKey) };
  },
  getPublicKey: (secretKey: Bytes): Bytes => u8(N.crypto.xwingKeygen(abytes(secretKey, 32, "secretKey")).publicKey),
  encapsulate(publicKey: Bytes, msg?: Bytes) {
    if (msg !== undefined) throw new Error("ml_kem768_x25519: the engine draws the encapsulation randomness itself");
    const { cipherText, sharedSecret } = N.crypto.xwingEncapsulate(abytes(publicKey, 1216, "publicKey"));
    return { cipherText: u8(cipherText), sharedSecret: u8(sharedSecret) };
  },
  decapsulate: (cipherText: Bytes, secretKey: Bytes): Bytes => u8(N.crypto.xwingDecapsulate(abytes(secretKey, 32, "secretKey"), abytes(cipherText, 1120, "cipherText"))),
});

const esm = <T extends object>(ns: T) => Object.freeze({ __esModule: true, ...ns });

/** `@noble/*` entry points the engine provides natively; the oxc pipeline leaves Stella's imports of them external for engine VMs. */
export const nobleModules: Record<string, object> = {
  "@noble/hashes/utils.js": esm({ isBytes, abytes, randomBytes, bytesToHex, hexToBytes, utf8ToBytes, bytesToUtf8, concatBytes, equalBytes }),
  "@noble/hashes/sha2.js": esm({ sha256, sha384, sha512 }),
  "@noble/hashes/hkdf.js": esm({ hkdf, extract, expand }),
  "@noble/ciphers/aes.js": esm({ gcm }),
  "@noble/curves/ed25519.js": esm({ ed25519, x25519 }),
  "@noble/curves/nist.js": esm({ p256 }),
  "@noble/post-quantum/ml-dsa.js": esm({ ml_dsa44, ml_dsa65 }),
  "@noble/post-quantum/hybrid.js": esm({ ml_kem768_x25519 }),
};