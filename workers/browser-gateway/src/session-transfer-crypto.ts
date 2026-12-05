import {
  XWING_CIPHERTEXT_BYTES,
  XWING_SECRET_KEY_BYTES,
  generateXWingKey,
  xwingDecapsulate,
} from "@stella/contracts/pq-hybrid";
import { GatewayError } from "./errors.js";
import { sha256Hex, stableJson } from "./protocol.js";

/**
 * A phone's site session, encrypted for the one capability that asked for it. HKDF-SHA256
 * (salt = UTF-8 of the AAD's SHA-256 hex, info = AAD) then AES-256-GCM with the AAD:
 *   xwing-mlkem768-x25519-hkdf-sha256-aes-256-gcm-v1: X-Wing to the capability's hybridPublicKey;
 *     `encapsulation` is the 1120-byte ciphertext and the AAD also binds the algorithm id.
 *   x25519-hkdf-sha256-aes-256-gcm-v1: X25519 to the capability's publicKey (older phones).
 */
export const SESSION_TRANSFER_ALGORITHM =
  "x25519-hkdf-sha256-aes-256-gcm-v1" as const;
export const SESSION_TRANSFER_HYBRID_ALGORITHM =
  "xwing-mlkem768-x25519-hkdf-sha256-aes-256-gcm-v1" as const;
export const MAX_SESSION_TRANSFER_PLAINTEXT_BYTES = 32 * 1024;
const X25519_PUBLIC_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;

export type SessionTransferBinding = Readonly<{
  capabilityId: string;
  interactionId: string;
  interactionRevision: number;
  displayOrigin: string;
}>;

export type EncryptedSessionTransfer =
  | Readonly<{
      schemaVersion: 1;
      algorithm: typeof SESSION_TRANSFER_ALGORITHM;
      capabilityId: string;
      clientPublicKey: string;
      iv: string;
      ciphertext: string;
    }>
  | Readonly<{
      schemaVersion: 1;
      algorithm: typeof SESSION_TRANSFER_HYBRID_ALGORITHM;
      capabilityId: string;
      encapsulation: string;
      iv: string;
      ciphertext: string;
    }>;

const ownedBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

export const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/gu, "");
};

const fromBase64Url = (value: string, maximum: number): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/u.test(value) || value.length > maximum * 2) {
    throw new GatewayError("verification_failed", 409);
  }
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(value.replace(/-/gu, "+").replace(/_/gu, "/") + padding);
  } catch {
    throw new GatewayError("verification_failed", 409);
  }
  if (binary.length > maximum) {
    throw new GatewayError("verification_failed", 409);
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const transferAad = (
  binding: SessionTransferBinding,
  algorithm: EncryptedSessionTransfer["algorithm"],
): Uint8Array =>
  new TextEncoder().encode(
    stableJson({
      schemaVersion: 1,
      purpose: "stella-cloud-browser-session-transfer",
      ...(algorithm === SESSION_TRANSFER_HYBRID_ALGORITHM ? { algorithm } : {}),
      ...binding,
    }),
  );

const x25519SharedSecret = async (args: {
  privateKeyPkcs8: Uint8Array;
  peerPublicKey: Uint8Array;
}): Promise<ArrayBuffer> => {
  try {
    const [privateKey, publicKey] = await Promise.all([
      crypto.subtle.importKey(
        "pkcs8",
        ownedBuffer(args.privateKeyPkcs8),
        { name: "X25519" },
        false,
        ["deriveBits"],
      ),
      crypto.subtle.importKey(
        "raw",
        ownedBuffer(args.peerPublicKey),
        { name: "X25519" },
        false,
        [],
      ),
    ]);
    return await crypto.subtle.deriveBits(
      { name: "X25519", public: publicKey },
      privateKey,
      256,
    );
  } catch {
    throw new GatewayError("verification_failed", 409);
  }
};

const deriveTransferKey = async (args: {
  sharedSecret: ArrayBuffer;
  aad: Uint8Array;
}): Promise<CryptoKey> => {
  try {
    const { sharedSecret, aad } = args;
    const saltHex = await sha256Hex(aad);
    const hkdfKey = await crypto.subtle.importKey(
      "raw",
      sharedSecret,
      "HKDF",
      false,
      ["deriveKey"],
    );
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: ownedBuffer(new TextEncoder().encode(saltHex)),
        info: ownedBuffer(aad),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
  } catch {
    throw new GatewayError("verification_failed", 409);
  }
};

export const createSessionTransferKeyPair = async (): Promise<{
  publicKey: string;
  privateKeyPkcs8: string;
  hybridPublicKey: string;
  hybridSecretKey: string;
}> => {
  try {
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const [publicKey, privateKey] = await Promise.all([
      crypto.subtle.exportKey("raw", pair.publicKey),
      crypto.subtle.exportKey("pkcs8", pair.privateKey),
    ]);
    const hybrid = generateXWingKey();
    return {
      publicKey: toBase64Url(new Uint8Array(publicKey)),
      privateKeyPkcs8: toBase64Url(new Uint8Array(privateKey)),
      hybridPublicKey: toBase64Url(hybrid.publicKey),
      hybridSecretKey: toBase64Url(hybrid.secretKey),
    };
  } catch {
    throw new GatewayError("internal_error", 500);
  }
};

const transferSharedSecret = async (args: {
  transfer: EncryptedSessionTransfer;
  privateKeyPkcs8: string;
  hybridSecretKey?: string;
}): Promise<ArrayBuffer> => {
  const { transfer } = args;
  if (transfer.algorithm === SESSION_TRANSFER_HYBRID_ALGORITHM) {
    if (args.hybridSecretKey === undefined) {
      throw new GatewayError("verification_failed", 409);
    }
    const encapsulation = fromBase64Url(transfer.encapsulation, XWING_CIPHERTEXT_BYTES);
    const secretKey = fromBase64Url(args.hybridSecretKey, XWING_SECRET_KEY_BYTES);
    if (
      encapsulation.byteLength !== XWING_CIPHERTEXT_BYTES ||
      secretKey.byteLength !== XWING_SECRET_KEY_BYTES
    ) {
      throw new GatewayError("verification_failed", 409);
    }
    try {
      return ownedBuffer(xwingDecapsulate(encapsulation, secretKey));
    } catch {
      throw new GatewayError("verification_failed", 409);
    }
  }
  const clientPublicKey = fromBase64Url(transfer.clientPublicKey, X25519_PUBLIC_KEY_BYTES);
  if (clientPublicKey.byteLength !== X25519_PUBLIC_KEY_BYTES) {
    throw new GatewayError("verification_failed", 409);
  }
  return await x25519SharedSecret({
    privateKeyPkcs8: fromBase64Url(args.privateKeyPkcs8, 96),
    peerPublicKey: clientPublicKey,
  });
};

export const decryptSessionTransfer = async (args: {
  transfer: EncryptedSessionTransfer;
  privateKeyPkcs8: string;
  hybridSecretKey?: string;
  binding: SessionTransferBinding;
}): Promise<unknown> => {
  if (
    args.transfer.schemaVersion !== 1 ||
    (args.transfer.algorithm !== SESSION_TRANSFER_ALGORITHM &&
      args.transfer.algorithm !== SESSION_TRANSFER_HYBRID_ALGORITHM) ||
    args.transfer.capabilityId !== args.binding.capabilityId
  ) {
    throw new GatewayError("verification_failed", 409);
  }
  const iv = fromBase64Url(args.transfer.iv, GCM_IV_BYTES);
  const ciphertext = fromBase64Url(
    args.transfer.ciphertext,
    MAX_SESSION_TRANSFER_PLAINTEXT_BYTES + 32,
  );
  if (iv.byteLength !== GCM_IV_BYTES || ciphertext.byteLength < 18) {
    throw new GatewayError("verification_failed", 409);
  }
  const aad = transferAad(args.binding, args.transfer.algorithm);
  const key = await deriveTransferKey({
    sharedSecret: await transferSharedSecret(args),
    aad,
  });
  try {
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: ownedBuffer(iv),
          additionalData: ownedBuffer(aad),
        },
        key,
        ownedBuffer(ciphertext),
      ),
    );
    if (
      plaintext.byteLength < 2 ||
      plaintext.byteLength > MAX_SESSION_TRANSFER_PLAINTEXT_BYTES
    ) {
      throw new Error("invalid transfer size");
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(plaintext),
    ) as unknown;
  } catch {
    throw new GatewayError("verification_failed", 409);
  }
};
