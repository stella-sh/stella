import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { ml_kem768_x25519 } from "./vendor/noble-post-quantum/hybrid.js";
import { ml_dsa44, ml_dsa65 } from "./vendor/noble-post-quantum/ml-dsa.js";
import { randomBytes } from "@noble/hashes/utils.js";

/**
 * Hybrid post-quantum primitives. Every signature pairs a classical scheme with ML-DSA (FIPS 204)
 * and is valid only when both halves verify; every key agreement is X-Wing
 * (draft-connolly-cfrg-xwing-kem: X25519 + ML-KEM-768, FIPS 203).
 *
 * Signed bytes (both halves sign exactly these, ML-DSA with an empty context):
 *   "stella-hybrid-sig-v1" 0x00 <alg> 0x00 <label> 0x00 <message>
 * The prefix keeps a half from being lifted into any classical-only Stella format.
 *
 * Encodings (all raw concatenations, fixed lengths per algorithm):
 *   secret key = classical secret (32) || ML-DSA seed (32)
 *   public key = classical public || ML-DSA public
 *   signature  = classical signature || ML-DSA signature
 * Ed25519 public 32, signature 64. P-256 public 65 (uncompressed SEC1), signature 64 (r||s, low-S).
 * ML-DSA-44 public 1312, signature 2420. ML-DSA-65 public 1952, signature 3309.
 */

export type HybridSignatureAlgorithm = "ed25519+mldsa65" | "ed25519+mldsa44" | "p256+mldsa44" | "p256+mldsa65";

export const HYBRID_SIGNATURE_ALGORITHMS: readonly HybridSignatureAlgorithm[] = [
  "ed25519+mldsa65",
  "ed25519+mldsa44",
  "p256+mldsa44",
  "p256+mldsa65",
];

export const isHybridSignatureAlgorithm = (value: unknown): value is HybridSignatureAlgorithm =>
  typeof value === "string" && (HYBRID_SIGNATURE_ALGORITHMS as readonly string[]).includes(value);

type Classical = Readonly<{
  publicKeyBytes: number;
  signatureBytes: number;
  publicKey: (secret: Uint8Array) => Uint8Array;
  sign: (message: Uint8Array, secret: Uint8Array) => Uint8Array;
  verify: (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array) => boolean;
}>;

const ED25519: Classical = {
  publicKeyBytes: 32,
  signatureBytes: 64,
  publicKey: (secret) => ed25519.getPublicKey(secret),
  sign: (message, secret) => ed25519.sign(message, secret),
  verify: (signature, message, publicKey) => ed25519.verify(signature, message, publicKey, { zip215: false }),
};

const P256: Classical = {
  publicKeyBytes: 65,
  signatureBytes: 64,
  publicKey: (secret) => p256.getPublicKey(secret, false),
  sign: (message, secret) => p256.sign(message, secret, { prehash: true, lowS: true, format: "compact" }),
  verify: (signature, message, publicKey) =>
    p256.verify(signature, message, publicKey, { prehash: true, lowS: true, format: "compact" }),
};

type Pq = typeof ml_dsa44;

const parts = (alg: HybridSignatureAlgorithm): Readonly<{ classical: Classical; pq: Pq }> => {
  switch (alg) {
    case "ed25519+mldsa65":
      return { classical: ED25519, pq: ml_dsa65 };
    case "ed25519+mldsa44":
      return { classical: ED25519, pq: ml_dsa44 };
    case "p256+mldsa44":
      return { classical: P256, pq: ml_dsa44 };
    case "p256+mldsa65":
      return { classical: P256, pq: ml_dsa65 };
  }
};

const SECRET_HALF_BYTES = 32;
const encoder = new TextEncoder();
const PREFIX = encoder.encode("stella-hybrid-sig-v1");

export const hybridSignatureSizes = (
  alg: HybridSignatureAlgorithm,
): Readonly<{ secretKey: number; publicKey: number; signature: number }> => {
  const { classical, pq } = parts(alg);
  return {
    secretKey: SECRET_HALF_BYTES * 2,
    publicKey: classical.publicKeyBytes + pq.lengths.publicKey!,
    signature: classical.signatureBytes + pq.lengths.signature!,
  };
};

export const hybridSignedBytes = (alg: HybridSignatureAlgorithm, label: string, message: Uint8Array): Uint8Array => {
  if (!label || label.includes("\0")) throw new Error("A hybrid signature label must be non-empty and have no NUL.");
  const algBytes = encoder.encode(alg);
  const labelBytes = encoder.encode(label);
  const out = new Uint8Array(PREFIX.length + 1 + algBytes.length + 1 + labelBytes.length + 1 + message.length);
  let at = 0;
  for (const piece of [PREFIX, [0], algBytes, [0], labelBytes, [0], message] as const) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
};

const pqKeys = (pq: Pq, secret: Uint8Array) => pq.keygen(secret.subarray(SECRET_HALF_BYTES, SECRET_HALF_BYTES * 2));

const validClassicalSecret = (classical: Classical, secret: Uint8Array): boolean => {
  try {
    classical.publicKey(secret);
    return true;
  } catch {
    return false;
  }
};

export const generateHybridSigningKey = (
  alg: HybridSignatureAlgorithm,
): Readonly<{ secretKey: Uint8Array; publicKey: Uint8Array }> => {
  const { classical } = parts(alg);
  for (;;) {
    const secretKey = randomBytes(SECRET_HALF_BYTES * 2);
    if (validClassicalSecret(classical, secretKey.subarray(0, SECRET_HALF_BYTES))) {
      return { secretKey, publicKey: hybridPublicKey(alg, secretKey) };
    }
  }
};

export const hybridPublicKey = (alg: HybridSignatureAlgorithm, secretKey: Uint8Array): Uint8Array => {
  const { classical, pq } = parts(alg);
  if (secretKey.length !== SECRET_HALF_BYTES * 2) throw new Error(`A ${alg} secret key is 64 bytes.`);
  return concat(classical.publicKey(secretKey.subarray(0, SECRET_HALF_BYTES)), pqKeys(pq, secretKey).publicKey);
};

export const hybridSign = (
  alg: HybridSignatureAlgorithm,
  secretKey: Uint8Array,
  label: string,
  message: Uint8Array,
): Uint8Array => {
  const { classical, pq } = parts(alg);
  if (secretKey.length !== SECRET_HALF_BYTES * 2) throw new Error(`A ${alg} secret key is 64 bytes.`);
  const signed = hybridSignedBytes(alg, label, message);
  return concat(
    classical.sign(signed, secretKey.subarray(0, SECRET_HALF_BYTES)),
    pq.sign(signed, pqKeys(pq, secretKey).secretKey),
  );
};

export const hybridVerify = (
  alg: HybridSignatureAlgorithm,
  publicKey: Uint8Array,
  label: string,
  message: Uint8Array,
  signature: Uint8Array,
): boolean => {
  const { classical, pq } = parts(alg);
  const sizes = hybridSignatureSizes(alg);
  if (publicKey.length !== sizes.publicKey || signature.length !== sizes.signature) return false;
  try {
    const signed = hybridSignedBytes(alg, label, message);
    const classicalOk = classical.verify(
      signature.subarray(0, classical.signatureBytes),
      signed,
      publicKey.subarray(0, classical.publicKeyBytes),
    );
    const pqOk = pq.verify(
      signature.subarray(classical.signatureBytes),
      signed,
      publicKey.subarray(classical.publicKeyBytes),
    );
    return classicalOk && pqOk;
  } catch {
    return false;
  }
};

/** The classical half of a hybrid public key (for callers that also keep a classical-only identity). */
export const hybridClassicalPublicKey = (alg: HybridSignatureAlgorithm, publicKey: Uint8Array): Uint8Array =>
  publicKey.subarray(0, parts(alg).classical.publicKeyBytes);

export const XWING_ALGORITHM = "xwing-mlkem768-x25519" as const;
export const XWING_SECRET_KEY_BYTES = 32;
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;
export const XWING_SHARED_SECRET_BYTES = 32;

export const generateXWingKey = (): Readonly<{ secretKey: Uint8Array; publicKey: Uint8Array }> => {
  const secretKey = randomBytes(XWING_SECRET_KEY_BYTES);
  return { secretKey, publicKey: xwingPublicKey(secretKey) };
};

export const xwingPublicKey = (secretKey: Uint8Array): Uint8Array => {
  if (secretKey.length !== XWING_SECRET_KEY_BYTES) throw new Error("An X-Wing secret key is 32 bytes.");
  return ml_kem768_x25519.keygen(secretKey).publicKey;
};

export const xwingEncapsulate = (publicKey: Uint8Array): Readonly<{ cipherText: Uint8Array; sharedSecret: Uint8Array }> => {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) throw new Error("An X-Wing public key is 1216 bytes.");
  return ml_kem768_x25519.encapsulate(publicKey);
};

export const xwingDecapsulate = (cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array => {
  if (cipherText.length !== XWING_CIPHERTEXT_BYTES) throw new Error("An X-Wing ciphertext is 1120 bytes.");
  if (secretKey.length !== XWING_SECRET_KEY_BYTES) throw new Error("An X-Wing secret key is 32 bytes.");
  return ml_kem768_x25519.decapsulate(cipherText, secretKey);
};

const concat = (...arrays: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(arrays.reduce((sum, array) => sum + array.length, 0));
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
};
