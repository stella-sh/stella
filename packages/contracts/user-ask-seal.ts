import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fromBase64Url, toBase64Url } from "./saved-values-trust.js";
import {
  USER_ASK_SEAL_ALGORITHM,
  USER_ASK_SEAL_IV_BYTES,
  USER_ASK_SEAL_MAX_PLAINTEXT_BYTES,
  USER_ASK_SEAL_PUBLIC_KEY_BYTES,
  USER_ASK_SEAL_TAG_BYTES,
  userAskSealKdfInputs,
  type UserAskRecipientKey,
  type UserAskSealedValue,
} from "./user-ask.js";

/**
 * Answers to secure questions, encrypted for the one place that asked: X25519 with a fresh key per
 * value, HKDF-SHA256 over the ask's binding, AES-256-GCM with the binding as AAD (user-ask.ts has
 * the binding). The phone, the web and desktop UI seal; desktop main and the cloud executor hold
 * the recipient key and open. Every side runs this one module.
 */

/** A recipient key and the private half that opens what is sealed to it; never leaves memory. */
export type UserAskRecipientSecret = Readonly<{
  privateKey: Uint8Array;
  recipientKey: UserAskRecipientKey;
}>;

/** Where the random bytes come from: Web Crypto by default; the phone passes its own. */
export type RandomBytes = (length: number) => Uint8Array;

const webRandomBytes: RandomBytes = (length) => globalThis.crypto.getRandomValues(new Uint8Array(length));

const sha256Hex = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));

const malformed = () => new Error("Sealed answer is malformed.");

const decode = (value: unknown, maximumBytes: number): Uint8Array => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw malformed();
  const bytes = fromBase64Url(value);
  if (bytes.length === 0 || bytes.length > maximumBytes) throw malformed();
  return bytes;
};

const sealKey = (sharedSecret: Uint8Array, binding: { askId: string; keyId: string; fieldId: string }) => {
  const { aad, salt, info, keyLengthBytes } = userAskSealKdfInputs({ binding, sha256Hex });
  return { aad, key: hkdf(sha256, sharedSecret, salt, info, keyLengthBytes) };
};

export const createUserAskRecipientKey = (randomBytes: RandomBytes = webRandomBytes): UserAskRecipientSecret => {
  const privateKey = randomBytes(USER_ASK_SEAL_PUBLIC_KEY_BYTES);
  return {
    privateKey,
    recipientKey: {
      algorithm: USER_ASK_SEAL_ALGORITHM,
      keyId: globalThis.crypto.randomUUID(),
      publicKey: toBase64Url(x25519.getPublicKey(privateKey)),
    },
  };
};

export const canSealUserAskValue = (
  recipientKey: UserAskRecipientKey | null | undefined,
): recipientKey is UserAskRecipientKey => {
  if (
    !recipientKey ||
    recipientKey.algorithm !== USER_ASK_SEAL_ALGORITHM ||
    typeof recipientKey.keyId !== "string" ||
    !recipientKey.keyId
  ) {
    return false;
  }
  try {
    return decode(recipientKey.publicKey, USER_ASK_SEAL_PUBLIC_KEY_BYTES).length === USER_ASK_SEAL_PUBLIC_KEY_BYTES;
  } catch {
    return false;
  }
};

export const sealUserAskValue = (args: {
  askId: string;
  fieldId: string;
  value: string;
  recipientKey: UserAskRecipientKey | null | undefined;
  randomBytes?: RandomBytes;
}): UserAskSealedValue => {
  const { recipientKey } = args;
  if (!canSealUserAskValue(recipientKey)) {
    throw new Error("This ask has no key to encrypt that value for.");
  }
  const plaintext = new TextEncoder().encode(String(args.value));
  if (plaintext.length === 0 || plaintext.length > USER_ASK_SEAL_MAX_PLAINTEXT_BYTES) {
    throw new Error("That value is too large to send.");
  }
  const randomBytes = args.randomBytes ?? webRandomBytes;
  const ephemeral = randomBytes(USER_ASK_SEAL_PUBLIC_KEY_BYTES);
  const { aad, key } = sealKey(
    x25519.getSharedSecret(ephemeral, decode(recipientKey.publicKey, USER_ASK_SEAL_PUBLIC_KEY_BYTES)),
    { askId: args.askId, keyId: recipientKey.keyId, fieldId: args.fieldId },
  );
  const iv = randomBytes(USER_ASK_SEAL_IV_BYTES);
  return {
    algorithm: USER_ASK_SEAL_ALGORITHM,
    keyId: recipientKey.keyId,
    clientPublicKey: toBase64Url(x25519.getPublicKey(ephemeral)),
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(gcm(key, iv, aad).encrypt(plaintext)),
  };
};

export const openUserAskSealedValue = (args: {
  sealed: UserAskSealedValue;
  privateKey: Uint8Array | null | undefined;
  recipientKey: UserAskRecipientKey | null | undefined;
  askId: string;
  fieldId: string;
}): string => {
  const { sealed, privateKey, recipientKey } = args;
  if (!privateKey || !recipientKey) {
    throw new Error("This ask cannot accept a sealed answer.");
  }
  if (!sealed || sealed.algorithm !== USER_ASK_SEAL_ALGORITHM || sealed.keyId !== recipientKey.keyId) {
    throw new Error("Sealed answer does not match this ask.");
  }
  const clientPublicKey = decode(sealed.clientPublicKey, USER_ASK_SEAL_PUBLIC_KEY_BYTES);
  const iv = decode(sealed.iv, USER_ASK_SEAL_IV_BYTES);
  const payload = decode(sealed.ciphertext, USER_ASK_SEAL_MAX_PLAINTEXT_BYTES + USER_ASK_SEAL_TAG_BYTES);
  if (
    clientPublicKey.length !== USER_ASK_SEAL_PUBLIC_KEY_BYTES ||
    iv.length !== USER_ASK_SEAL_IV_BYTES ||
    payload.length <= USER_ASK_SEAL_TAG_BYTES
  ) {
    throw malformed();
  }
  let plaintext: Uint8Array;
  try {
    const { aad, key } = sealKey(x25519.getSharedSecret(privateKey, clientPublicKey), {
      askId: args.askId,
      keyId: recipientKey.keyId,
      fieldId: args.fieldId,
    });
    plaintext = gcm(key, iv, aad).decrypt(payload);
  } catch {
    throw new Error("Sealed answer could not be opened.");
  }
  if (plaintext.length === 0 || plaintext.length > USER_ASK_SEAL_MAX_PLAINTEXT_BYTES) {
    throw malformed();
  }
  // A byte-order mark leading the value is the value's own. Made here, not at load: the phone only seals.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(plaintext);
};