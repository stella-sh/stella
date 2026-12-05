import "./secure-random";
import { x25519 } from "@noble/curves/ed25519.js";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import { SAVED_VALUE_PUBLIC_KEY_BYTES } from "@stella/contracts/saved-values";
import { xwingPublicKey } from "@stella/contracts/pq-hybrid";
import {
  signingKeyFromSecret,
  type SavedValuesMember,
  type SavedValuesRosterPin,
  type SavedValuesSigningKey,
} from "@stella/contracts/saved-values-trust";
import { base64UrlToBytes, bytesToBase64Url } from "./base64url";
import { getOrCreateMobileDeviceId } from "./phone-access";
import * as SecureStore from "./secure-store";

const SEAL_KEY_ITEM = "stella.savedValues.deviceKey.v1";
const SIGN_KEY_ITEM = "stella.savedValues.signKey.v1";
const TRUST_ITEM = "stella.savedValues.trust.v1";
const HYBRID_SEAL_ITEM = "stella.savedValues.hybridSealKey.v1";
const HYBRID_SIGN_ITEM = "stella.savedValues.hybridSignSeed.v1";
const SECRET_BYTES = SAVED_VALUE_PUBLIC_KEY_BYTES;
const MAX_NAME_CHARS = 120;

export type SavedValuesDeviceKeys = Readonly<{
  deviceId: string;
  secretKey: Uint8Array;
  publicKey: string;
  hybridSecretKey: Uint8Array;
  hybridPublicKey: string;
  signing: SavedValuesSigningKey;
}>;

let deviceKeys: Promise<SavedValuesDeviceKeys> | null = null;

const readSecret = async (item: string): Promise<Uint8Array | null> => {
  const stored = await SecureStore.getDeviceOnlyItemAsync(item);
  if (!stored) return null;
  try {
    const bytes = base64UrlToBytes(stored);
    return bytes.byteLength === SECRET_BYTES ? bytes : null;
  } catch {
    return null;
  }
};

const readOrMakeSecret = async (item: string): Promise<Uint8Array> => {
  const held = await readSecret(item);
  if (held) return held;
  const made = Crypto.getRandomBytes(SECRET_BYTES);
  await SecureStore.setDeviceOnlyItemAsync(item, bytesToBase64Url(made));
  return made;
};

export const loadDeviceKeys = (): Promise<SavedValuesDeviceKeys> => {
  deviceKeys ??= (async () => {
    const deviceId = await getOrCreateMobileDeviceId();
    const secretKey = await readOrMakeSecret(SEAL_KEY_ITEM);
    const signing = signingKeyFromSecret(
      await readOrMakeSecret(SIGN_KEY_ITEM),
      await readOrMakeSecret(HYBRID_SIGN_ITEM),
    );
    const hybridSecretKey = await readOrMakeSecret(HYBRID_SEAL_ITEM);
    return {
      deviceId,
      secretKey,
      publicKey: bytesToBase64Url(x25519.getPublicKey(secretKey)),
      hybridSecretKey,
      hybridPublicKey: bytesToBase64Url(xwingPublicKey(hybridSecretKey)),
      signing,
    };
  })().catch((error: unknown) => {
    deviceKeys = null;
    throw error;
  });
  return deviceKeys;
};

export const phoneName = (): string =>
  (Device.deviceName?.trim() || Device.modelName?.trim() || "Phone").slice(
    0,
    MAX_NAME_CHARS,
  );

export const selfMember = (keys: SavedValuesDeviceKeys): SavedValuesMember => ({
  deviceId: keys.deviceId,
  kind: "phone",
  name: phoneName(),
  signKey: keys.signing.publicKey,
  sealKey: keys.publicKey,
  ...(keys.signing.hybrid && hybridBackend
    ? { hybridSignKey: keys.signing.hybrid.publicKey, hybridSealKey: keys.hybridPublicKey }
    : {}),
});

let hybridBackend = false;

export const noteHybridBackend = (on: boolean): void => {
  hybridBackend = on;
};

export const signingFor = (keys: SavedValuesDeviceKeys): SavedValuesSigningKey =>
  hybridBackend || !keys.signing.hybrid
    ? keys.signing
    : { secretKey: keys.signing.secretKey, publicKey: keys.signing.publicKey };

export type SavedValuesStopped = "declined" | "removed";

export type SavedValuesTrust = Readonly<{
  ownerId: string;
  pin: SavedValuesRosterPin | null;
  listed: boolean;
  stopped: SavedValuesStopped | null;
}>;

const isPin = (value: unknown): value is SavedValuesRosterPin => {
  const pin = value as Partial<SavedValuesRosterPin> | null;
  return (
    !!pin &&
    typeof pin.genesis === "string" &&
    typeof pin.seq === "number" &&
    typeof pin.hash === "string"
  );
};

const readTrusts = (stored: string | null): Record<string, Partial<SavedValuesTrust>> => {
  if (!stored) return {};
  try {
    const value = JSON.parse(stored) as
      | { v?: number; accounts?: Record<string, Partial<SavedValuesTrust>>; ownerId?: unknown }
      | null;
    if (value?.v === 2 && value.accounts && typeof value.accounts === "object") return value.accounts;
    if (typeof value?.ownerId === "string") return { [value.ownerId]: value as Partial<SavedValuesTrust> };
  } catch {
    return {};
  }
  return {};
};

export const loadTrust = async (ownerId: string): Promise<SavedValuesTrust> => {
  const value = readTrusts(await SecureStore.getDeviceOnlyItemAsync(TRUST_ITEM))[ownerId];
  return {
    ownerId,
    pin: isPin(value?.pin) ? value.pin : null,
    listed: value?.listed === true,
    stopped: value?.stopped === "declined" || value?.stopped === "removed" ? value.stopped : null,
  };
};

export const saveTrust = async (trust: SavedValuesTrust): Promise<void> => {
  const accounts = readTrusts(await SecureStore.getDeviceOnlyItemAsync(TRUST_ITEM));
  accounts[trust.ownerId] = trust;
  await SecureStore.setDeviceOnlyItemAsync(TRUST_ITEM, JSON.stringify({ v: 2, accounts }));
};

export const forgetDevice = async (): Promise<void> => {
  deviceKeys = null;
  await Promise.all(
    [SEAL_KEY_ITEM, SIGN_KEY_ITEM, HYBRID_SEAL_ITEM, HYBRID_SIGN_ITEM, TRUST_ITEM].map((item) =>
      SecureStore.deleteDeviceOnlyItemAsync(item).catch(() => undefined),
    ),
  );
};
