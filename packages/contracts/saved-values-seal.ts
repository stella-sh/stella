import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  XWING_SECRET_KEY_BYTES,
  xwingDecapsulate,
  xwingEncapsulate,
} from "./pq-hybrid.js";
import {
  SAVED_VALUE_HYBRID_SEAL_ALGORITHM,
  SAVED_VALUE_IV_BYTES,
  SAVED_VALUE_KEY_BYTES,
  SAVED_VALUE_PUBLIC_KEY_BYTES,
  SAVED_VALUE_SEAL_ALGORITHM,
  savedValueSealAad,
  savedValueSealSalt,
  type SavedValueSeal,
  type SavedValueSealBinding,
} from "./saved-values.js";
import { fromBase64Url, memberIsHybrid, toBase64Url, type SavedValuesMember } from "./saved-values-trust.js";

export type SavedValueOpeningKeys = Readonly<{
  privateKey: Uint8Array;
  hybridSecretKey?: Uint8Array | null;
}>;

const exact = (value: string, bytes: number): Uint8Array => {
  const decoded = fromBase64Url(value);
  if (decoded.length !== bytes) throw new Error("Malformed device key.");
  return decoded;
};

const keyFor = (sharedSecret: Uint8Array, binding: SavedValueSealBinding) => {
  const aad = savedValueSealAad(binding);
  const salt = savedValueSealSalt(bytesToHex(sha256(aad)));
  return { aad, key: hkdf(sha256, sharedSecret, salt, aad, SAVED_VALUE_KEY_BYTES) };
};

export const sealSavedValueFor = (
  plaintext: string,
  recipient: Pick<SavedValuesMember, "sealKey" | "hybridSealKey" | "hybridSignKey">,
  binding: Omit<SavedValueSealBinding, "algorithm">,
): SavedValueSeal => {
  const body = new TextEncoder().encode(plaintext);
  const iv = randomBytes(SAVED_VALUE_IV_BYTES);
  if (memberIsHybrid(recipient)) {
    const { cipherText, sharedSecret } = xwingEncapsulate(exact(recipient.hybridSealKey, XWING_PUBLIC_KEY_BYTES));
    const { aad, key } = keyFor(sharedSecret, { ...binding, algorithm: SAVED_VALUE_HYBRID_SEAL_ALGORITHM });
    return {
      algorithm: SAVED_VALUE_HYBRID_SEAL_ALGORITHM,
      encapsulation: toBase64Url(cipherText),
      iv: toBase64Url(iv),
      ciphertext: toBase64Url(gcm(key, iv, aad).encrypt(body)),
    };
  }
  const ephemeral = randomBytes(SAVED_VALUE_PUBLIC_KEY_BYTES);
  const sharedSecret = x25519.getSharedSecret(ephemeral, exact(recipient.sealKey, SAVED_VALUE_PUBLIC_KEY_BYTES));
  const { aad, key } = keyFor(sharedSecret, { ...binding, algorithm: SAVED_VALUE_SEAL_ALGORITHM });
  return {
    algorithm: SAVED_VALUE_SEAL_ALGORITHM,
    clientPublicKey: toBase64Url(x25519.getPublicKey(ephemeral)),
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(gcm(key, iv, aad).encrypt(body)),
  };
};

export const openSavedValueWith = (
  seal: SavedValueSeal,
  keys: SavedValueOpeningKeys,
  binding: Omit<SavedValueSealBinding, "algorithm">,
): string | null => {
  try {
    let sharedSecret: Uint8Array;
    if (seal.algorithm === SAVED_VALUE_HYBRID_SEAL_ALGORITHM) {
      if (!keys.hybridSecretKey || keys.hybridSecretKey.length !== XWING_SECRET_KEY_BYTES) return null;
      sharedSecret = xwingDecapsulate(exact(seal.encapsulation, XWING_CIPHERTEXT_BYTES), keys.hybridSecretKey);
    } else if (seal.algorithm === SAVED_VALUE_SEAL_ALGORITHM) {
      sharedSecret = x25519.getSharedSecret(keys.privateKey, exact(seal.clientPublicKey, SAVED_VALUE_PUBLIC_KEY_BYTES));
    } else {
      return null;
    }
    const iv = exact(seal.iv, SAVED_VALUE_IV_BYTES);
    const { aad, key } = keyFor(sharedSecret, { ...binding, algorithm: seal.algorithm });
    return new TextDecoder("utf-8", { fatal: true }).decode(gcm(key, iv, aad).decrypt(fromBase64Url(seal.ciphertext)));
  } catch {
    return null;
  }
};