import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  XWING_SECRET_KEY_BYTES,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingPublicKey,
} from "./pq-hybrid.js";
import { fromBase64Url, toBase64Url } from "./saved-values-trust.js";
import {
  USER_ASK_HYBRID_SEAL_ALGORITHM,
  USER_ASK_SEAL_ALGORITHM,
  USER_ASK_SEAL_IV_BYTES,
  USER_ASK_SEAL_MAX_PLAINTEXT_BYTES,
  USER_ASK_SEAL_PUBLIC_KEY_BYTES,
  USER_ASK_SEAL_TAG_BYTES,
  userAskSealKdfInputs,
  type UserAskRecipientKey,
  type UserAskSealAlgorithm,
  type UserAskSealedValue,
} from "./user-ask.js";

/**
 * Answers to secure questions, encrypted for the one place that asked, with a fresh key per value,
 * HKDF-SHA256 over the ask's binding and AES-256-GCM with the binding as AAD (user-ask.ts has the
 * binding; its `algorithm` is the seal's own algorithm id, so a seal opens only as what it was made).
 *
 *   xwing-mlkem768-x25519-hkdf-sha256-aes-256-gcm-v1: X-Wing (X25519 + ML-KEM-768) to the ask's
 *     hybridPublicKey; `encapsulation` is the 1120-byte X-Wing ciphertext.
 *   x25519-hkdf-sha256-aes-256-gcm-v1: X25519 to the ask's publicKey; `clientPublicKey` is the
 *     sender's ephemeral key. Only for asks that offer no hybrid key.
 *
 * A sealer that has once seen a hybrid key from a device on a server refuses to seal for that device
 * there without one again. The pin catches a key that lost its hybrid half on the way (an old relay or
 * client); it is not an authentication of the ask: the relay names the asking device and hands over its
 * keys. Asks from the cloud executor are not pinned. The phone, the web and desktop seal; desktop main
 * and the cloud executor hold the recipient key and open. Every side runs this one module.
 */

export type UserAskRecipientSecret = Readonly<{
  privateKey: Uint8Array;
  hybridSecretKey?: Uint8Array;
  recipientKey: UserAskRecipientKey;
}>;

export type RandomBytes = (length: number) => Uint8Array;

/** `has` throws when the pins can't be read; `add` returns only once the pin is durably stored. */
export type UserAskHybridPeers = Readonly<{
  has: (peer: string) => boolean;
  add: (peer: string) => void;
}>;

export type HybridPinPurpose = "user-ask" | "browser-transfer";

export const hybridPinKey = (args: { server: string; peer: string; purpose: HybridPinPurpose }): string =>
  `stella.pq.seen.v1.${bytesToHex(sha256(new TextEncoder().encode(`${args.server}\u0000${args.purpose}\u0000${args.peer}`))).slice(0, 40)}`;

export const hybridPinServer = (backendUrl: string): string => {
  try {
    return new URL(backendUrl).origin;
  } catch {
    return backendUrl;
  }
};

export class UserAskSealDowngradeError extends Error {
  constructor() {
    super("This ask came without a post-quantum key from a device that has sent one before, so the value was not sent.");
  }
}

const webRandomBytes: RandomBytes = (length) => globalThis.crypto.getRandomValues(new Uint8Array(length));

const sha256Hex = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));

const malformed = () => new Error("Sealed answer is malformed.");

const decode = (value: unknown, maximumBytes: number): Uint8Array => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw malformed();
  const bytes = fromBase64Url(value);
  if (bytes.length === 0 || bytes.length > maximumBytes) throw malformed();
  return bytes;
};

const decodeExact = (value: unknown, bytes: number): Uint8Array | null => {
  try {
    const decoded = decode(value, bytes);
    return decoded.length === bytes ? decoded : null;
  } catch {
    return null;
  }
};

const sealKey = (
  sharedSecret: Uint8Array,
  binding: { askId: string; keyId: string; fieldId: string; algorithm: UserAskSealAlgorithm },
) => {
  const { aad, salt, info, keyLengthBytes } = userAskSealKdfInputs({ binding, sha256Hex });
  return { aad, key: hkdf(sha256, sharedSecret, salt, info, keyLengthBytes) };
};

export const createUserAskRecipientKey = (randomBytes: RandomBytes = webRandomBytes): UserAskRecipientSecret => {
  const privateKey = randomBytes(USER_ASK_SEAL_PUBLIC_KEY_BYTES);
  const hybridSecretKey = randomBytes(XWING_SECRET_KEY_BYTES);
  return {
    privateKey,
    hybridSecretKey,
    recipientKey: {
      algorithm: USER_ASK_SEAL_ALGORITHM,
      keyId: globalThis.crypto.randomUUID(),
      publicKey: toBase64Url(x25519.getPublicKey(privateKey)),
      hybridPublicKey: toBase64Url(xwingPublicKey(hybridSecretKey)),
    },
  };
};

const hybridPublicKeyOf = (recipientKey: UserAskRecipientKey): Uint8Array | null =>
  recipientKey.hybridPublicKey === undefined ? null : decodeExact(recipientKey.hybridPublicKey, XWING_PUBLIC_KEY_BYTES);

export const userAskKeyIsHybrid = (recipientKey: UserAskRecipientKey | null | undefined): boolean =>
  !!recipientKey && hybridPublicKeyOf(recipientKey) !== null;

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
  if (recipientKey.hybridPublicKey !== undefined && hybridPublicKeyOf(recipientKey) === null) return false;
  return decodeExact(recipientKey.publicKey, USER_ASK_SEAL_PUBLIC_KEY_BYTES) !== null;
};

export const sealUserAskValue = (args: {
  askId: string;
  fieldId: string;
  value: string;
  recipientKey: UserAskRecipientKey | null | undefined;
  ratchet?: Readonly<{ peer: string; peers: UserAskHybridPeers }>;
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
  const binding = { askId: args.askId, keyId: recipientKey.keyId, fieldId: args.fieldId };
  const hybridKey = hybridPublicKeyOf(recipientKey);
  if (hybridKey) {
    if (args.ratchet && args.ratchet.peer && !args.ratchet.peers.has(args.ratchet.peer)) {
      args.ratchet.peers.add(args.ratchet.peer);
    }
    const { cipherText, sharedSecret } = xwingEncapsulate(hybridKey);
    const { aad, key } = sealKey(sharedSecret, { ...binding, algorithm: USER_ASK_HYBRID_SEAL_ALGORITHM });
    const iv = randomBytes(USER_ASK_SEAL_IV_BYTES);
    return {
      algorithm: USER_ASK_HYBRID_SEAL_ALGORITHM,
      keyId: recipientKey.keyId,
      encapsulation: toBase64Url(cipherText),
      iv: toBase64Url(iv),
      ciphertext: toBase64Url(gcm(key, iv, aad).encrypt(plaintext)),
    };
  }
  if (args.ratchet && args.ratchet.peers.has(args.ratchet.peer)) {
    throw new UserAskSealDowngradeError();
  }
  const ephemeral = randomBytes(USER_ASK_SEAL_PUBLIC_KEY_BYTES);
  const { aad, key } = sealKey(
    x25519.getSharedSecret(ephemeral, decode(recipientKey.publicKey, USER_ASK_SEAL_PUBLIC_KEY_BYTES)),
    { ...binding, algorithm: USER_ASK_SEAL_ALGORITHM },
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

const sharedSecretFor = (sealed: UserAskSealedValue, secret: UserAskRecipientSecret): Uint8Array => {
  if (sealed.algorithm === USER_ASK_HYBRID_SEAL_ALGORITHM) {
    const encapsulation = decodeExact(sealed.encapsulation, XWING_CIPHERTEXT_BYTES);
    if (!encapsulation || !secret.hybridSecretKey || !userAskKeyIsHybrid(secret.recipientKey)) throw malformed();
    return xwingDecapsulate(encapsulation, secret.hybridSecretKey);
  }
  const clientPublicKey = decodeExact(sealed.clientPublicKey, USER_ASK_SEAL_PUBLIC_KEY_BYTES);
  if (!clientPublicKey) throw malformed();
  return x25519.getSharedSecret(secret.privateKey, clientPublicKey);
};

export const openUserAskSealedValue = (args: {
  sealed: UserAskSealedValue;
  secret: UserAskRecipientSecret | null | undefined;
  askId: string;
  fieldId: string;
}): string => {
  const { sealed, secret } = args;
  if (!secret) {
    throw new Error("This ask cannot accept a sealed answer.");
  }
  if (
    !sealed ||
    (sealed.algorithm !== USER_ASK_SEAL_ALGORITHM && sealed.algorithm !== USER_ASK_HYBRID_SEAL_ALGORITHM) ||
    sealed.keyId !== secret.recipientKey.keyId
  ) {
    throw new Error("Sealed answer does not match this ask.");
  }
  const iv = decode(sealed.iv, USER_ASK_SEAL_IV_BYTES);
  const payload = decode(sealed.ciphertext, USER_ASK_SEAL_MAX_PLAINTEXT_BYTES + USER_ASK_SEAL_TAG_BYTES);
  if (iv.length !== USER_ASK_SEAL_IV_BYTES || payload.length <= USER_ASK_SEAL_TAG_BYTES) {
    throw malformed();
  }
  let plaintext: Uint8Array;
  try {
    const { aad, key } = sealKey(sharedSecretFor(sealed, secret), {
      askId: args.askId,
      keyId: secret.recipientKey.keyId,
      fieldId: args.fieldId,
      algorithm: sealed.algorithm,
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