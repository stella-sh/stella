import { Buffer } from "node:buffer";
import { GatewayError } from "./errors.js";
import { sha256Hex, stableJson } from "./protocol.js";

export const PROFILE_ENVELOPE_SCHEMA_VERSION = 1;
export const PROFILE_KEY_VERSION = "v1";
export const MAX_STORAGE_STATE_BYTES = 8 * 1024 * 1024;
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const MAX_CACHED_KEYS = 4;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const HEX_LUT = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

const ownedBuffer = (bytes: Uint8Array): ArrayBuffer => {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
  }
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

export type ProfileAad = Readonly<{
  schemaVersion: 1;
  keyVersion: "v1";
  ownerDigest: string;
  profileDigest: string;
  profileEpoch: number;
  snapshotRevision: number;
}>;

export type EncryptedProfileEnvelope = Readonly<{
  schemaVersion: 1;
  keyVersion: "v1";
  aadSha256: string;
  wrapIv: string;
  wrappedDek: string;
  contentIv: string;
  ciphertext: string;
}>;

const toBase64Url = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64url",
  );

const fromBase64Url = (value: string, maximum: number): Uint8Array => {
  if (
    !/^[A-Za-z0-9_-]+$/u.test(value) ||
    value.length > maximum * 2 ||
    value.length % 4 === 1
  ) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength > maximum) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
};

const importAesKey = (bytes: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey(
    "raw",
    ownedBuffer(bytes),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );

const kekCache = new Map<string, Promise<CryptoKey>>();
const macKeyCache = new Map<string, Promise<CryptoKey>>();

const cachedKek = (kekV1: string): Promise<CryptoKey> => {
  const existing = kekCache.get(kekV1);
  if (existing) return existing;
  const imported = importAesKey(decodeKekV1(kekV1)).catch((error) => {
    kekCache.delete(kekV1);
    throw error;
  });
  if (kekCache.size >= MAX_CACHED_KEYS) {
    kekCache.delete(kekCache.keys().next().value!);
  }
  kekCache.set(kekV1, imported);
  return imported;
};

const cachedMacKey = (kekV1: string): Promise<CryptoKey> => {
  const existing = macKeyCache.get(kekV1);
  if (existing) return existing;
  const imported = crypto.subtle
    .importKey(
      "raw",
      ownedBuffer(decodeKekV1(kekV1)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    .catch((error) => {
      macKeyCache.delete(kekV1);
      throw error;
    });
  if (macKeyCache.size >= MAX_CACHED_KEYS) {
    macKeyCache.delete(macKeyCache.keys().next().value!);
  }
  macKeyCache.set(kekV1, imported);
  return imported;
};

export const snapshotContentMac = async (args: {
  storageState: unknown;
  ownerDigest: string;
  profileDigest: string;
  profileEpoch: number;
  kekV1: string;
}): Promise<{ mac: string; canonicalJson: string }> => {
  const canonicalJson = stableJson(args.storageState);
  const key = await cachedMacKey(args.kekV1);
  const payload = TEXT_ENCODER.encode(
    `stella-browser-snapshot-mac-v1\u0000${args.ownerDigest}\u0000${args.profileDigest}\u0000${args.profileEpoch}\u0000${canonicalJson}`,
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, ownedBuffer(payload)),
  );
  let mac = "";
  for (let index = 0; index < sig.length; index += 1) {
    mac += HEX_LUT[sig[index]!]!;
  }
  return { mac, canonicalJson };
};

export const decodeKekV1 = (encoded: string): Uint8Array => {
  const text = encoded.trim();
  const bytes = /^[0-9a-f]{64}$/iu.test(text)
    ? Buffer.from(text, "hex")
    : /^[\w+/-]{43}=?$/u.test(text)
      ? Buffer.from(text, "base64")
      : undefined;
  if (bytes?.byteLength === AES_KEY_BYTES) return new Uint8Array(bytes);
  console.error(JSON.stringify({ service: "browser-gateway", event: "profile_key_invalid" }));
  throw new GatewayError("internal_error", 500);
};

const randomBytes = (
  length: number,
  entropy?: (bytes: Uint8Array) => Uint8Array,
): Uint8Array => {
  const bytes = entropy
    ? entropy(new Uint8Array(length))
    : crypto.getRandomValues(new Uint8Array(length));
  if (bytes.byteLength !== length) {
    throw new GatewayError("internal_error", 500);
  }
  return bytes;
};

const assertAad = (aad: ProfileAad): void => {
  if (
    aad.schemaVersion !== 1 ||
    aad.keyVersion !== PROFILE_KEY_VERSION ||
    !/^[a-f0-9]{64}$/u.test(aad.ownerDigest) ||
    !/^[a-f0-9]{64}$/u.test(aad.profileDigest) ||
    !Number.isSafeInteger(aad.profileEpoch) ||
    aad.profileEpoch < 1 ||
    !Number.isSafeInteger(aad.snapshotRevision) ||
    aad.snapshotRevision < 1
  ) {
    throw new GatewayError("internal_error", 500);
  }
};

export const storageStateBytes = (storageState: unknown): number =>
  TEXT_ENCODER.encode(stableJson(storageState)).byteLength;

export const encryptStorageState = async (args: {
  storageState: unknown;
  canonicalJson?: string;
  aad: ProfileAad;
  kekV1: string;
  entropy?: (bytes: Uint8Array) => Uint8Array;
}): Promise<{ bytes: Uint8Array; objectSha256: string }> => {
  assertAad(args.aad);
  const plaintext = TEXT_ENCODER.encode(
    args.canonicalJson ?? stableJson(args.storageState),
  );
  if (
    plaintext.byteLength < 2 ||
    plaintext.byteLength > MAX_STORAGE_STATE_BYTES
  ) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  const aadBytes = TEXT_ENCODER.encode(stableJson(args.aad));
  const kek = await cachedKek(args.kekV1);
  const dekBytes = randomBytes(AES_KEY_BYTES, args.entropy);
  const dek = await importAesKey(dekBytes);
  const wrapIv = randomBytes(GCM_IV_BYTES, args.entropy);
  const contentIv = randomBytes(GCM_IV_BYTES, args.entropy);

  const [wrappedDek, ciphertext, aadSha256] = await Promise.all([
    crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: ownedBuffer(wrapIv),
        additionalData: ownedBuffer(aadBytes),
      },
      kek,
      ownedBuffer(dekBytes),
    ),
    crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: ownedBuffer(contentIv),
        additionalData: ownedBuffer(aadBytes),
      },
      dek,
      ownedBuffer(plaintext),
    ),
    sha256Hex(aadBytes),
  ]);

  const envelope: EncryptedProfileEnvelope = {
    schemaVersion: PROFILE_ENVELOPE_SCHEMA_VERSION,
    keyVersion: PROFILE_KEY_VERSION,
    aadSha256,
    wrapIv: toBase64Url(wrapIv),
    wrappedDek: toBase64Url(new Uint8Array(wrappedDek)),
    contentIv: toBase64Url(contentIv),
    ciphertext: toBase64Url(new Uint8Array(ciphertext)),
  };
  const bytes = TEXT_ENCODER.encode(stableJson(envelope));
  return { bytes, objectSha256: await sha256Hex(bytes) };
};

const parseEnvelope = (bytes: Uint8Array): EncryptedProfileEnvelope => {
  if (bytes.byteLength < 64 || bytes.byteLength > MAX_STORAGE_STATE_BYTES * 2) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  let value: unknown;
  try {
    value = JSON.parse(TEXT_DECODER.decode(bytes));
  } catch {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  const envelope = value as Record<string, unknown>;
  const keys = [
    "schemaVersion",
    "keyVersion",
    "aadSha256",
    "wrapIv",
    "wrappedDek",
    "contentIv",
    "ciphertext",
  ];
  if (
    Object.keys(envelope).length !== keys.length ||
    keys.some((key) => !(key in envelope)) ||
    envelope.schemaVersion !== 1 ||
    envelope.keyVersion !== PROFILE_KEY_VERSION ||
    typeof envelope.aadSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(envelope.aadSha256) ||
    typeof envelope.wrapIv !== "string" ||
    typeof envelope.wrappedDek !== "string" ||
    typeof envelope.contentIv !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  return envelope as EncryptedProfileEnvelope;
};

export const decryptStorageState = async (args: {
  bytes: Uint8Array;
  aad: ProfileAad;
  kekV1: string;
  expectedObjectSha256?: string;
}): Promise<unknown> => {
  assertAad(args.aad);
  if (
    args.expectedObjectSha256 &&
    (await sha256Hex(args.bytes)) !== args.expectedObjectSha256
  ) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  const envelope = parseEnvelope(args.bytes);
  const aadBytes = TEXT_ENCODER.encode(stableJson(args.aad));
  if ((await sha256Hex(aadBytes)) !== envelope.aadSha256) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  const wrapIv = fromBase64Url(envelope.wrapIv, GCM_IV_BYTES);
  const contentIv = fromBase64Url(envelope.contentIv, GCM_IV_BYTES);
  if (
    wrapIv.byteLength !== GCM_IV_BYTES ||
    contentIv.byteLength !== GCM_IV_BYTES
  ) {
    throw new GatewayError("snapshot_unavailable", 409);
  }
  try {
    const kek = await cachedKek(args.kekV1);
    const dekBytes = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: ownedBuffer(wrapIv),
        additionalData: ownedBuffer(aadBytes),
      },
      kek,
      ownedBuffer(fromBase64Url(envelope.wrappedDek, AES_KEY_BYTES + 32)),
    );
    if (dekBytes.byteLength !== AES_KEY_BYTES) {
      throw new Error("invalid wrapped key");
    }
    const dek = await importAesKey(new Uint8Array(dekBytes));
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: ownedBuffer(contentIv),
          additionalData: ownedBuffer(aadBytes),
        },
        dek,
        ownedBuffer(
          fromBase64Url(envelope.ciphertext, MAX_STORAGE_STATE_BYTES + 32),
        ),
      ),
    );
    return JSON.parse(TEXT_DECODER.decode(plaintext));
  } catch {
    throw new GatewayError("snapshot_unavailable", 409);
  }
};
