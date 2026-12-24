/// <reference path="../../js/natives.d.ts" />
// This phone as one of the account's devices that hold saved logins (packages/mobile's
// lib/saved-values-device): its id, its sealing key (X25519) and signing key (Ed25519), and what
// it last trusted of the account's device list. All of it stays in this phone's Keychain, per
// server, and never leaves it.

import { x25519 } from "@noble/curves/ed25519.js";
import { SAVED_VALUE_PUBLIC_KEY_BYTES } from "@stella/contracts/saved-values";
import { xwingPublicKey } from "@stella/contracts/pq-hybrid";
import {
  fromBase64Url,
  signingKeyFromSecret,
  toBase64Url,
  type SavedValuesMember,
  type SavedValuesRosterPin,
  type SavedValuesSigningKey,
} from "@stella/contracts/saved-values-trust";
import { serverNow } from "@stella/contracts/server-clock";
import { secureKeyFor } from "../../js/servers";

const DEVICE_ID_ITEM = "stella.phone.deviceId.v1";
const SEAL_KEY_ITEM = "stella.savedValues.deviceKey.v1";
const SIGN_KEY_ITEM = "stella.savedValues.signKey.v1";
const TRUST_ITEM = "stella.savedValues.trust.v1";
const HYBRID_SEAL_ITEM = "stella.savedValues.hybridSealKey.v1";
const HYBRID_SIGN_ITEM = "stella.savedValues.hybridSignSeed.v1";
const SECRET_BYTES = SAVED_VALUE_PUBLIC_KEY_BYTES;
const MAX_NAME_CHARS = 120;

/** Every Keychain item this file keeps, for a server the phone forgets. */
export const SAVED_VALUES_ITEMS = [DEVICE_ID_ITEM, SEAL_KEY_ITEM, SIGN_KEY_ITEM, HYBRID_SEAL_ITEM, HYBRID_SIGN_ITEM, TRUST_ITEM];

const secureGet = (item: string): string | null => __native.secureGet?.(secureKeyFor(item)) ?? null;
const secureSet = (item: string, value: string) => {
  if (!__native.secureSet?.(secureKeyFor(item), value)) throw new Error("This phone couldn't keep its key.");
};
const secureRemove = (item: string) => __native.secureRemove?.(secureKeyFor(item));

export const randomBytes = (count: number): Uint8Array => crypto.getRandomValues(new Uint8Array(count));

/** This phone's id among the account's devices, made once per server. */
export const phoneDeviceId = (): string => {
  const held = secureGet(DEVICE_ID_ITEM)?.trim();
  if (held) return held;
  const made = crypto.randomUUID();
  secureSet(DEVICE_ID_ITEM, made);
  return made;
};

export type SavedValuesDeviceKeys = Readonly<{
  deviceId: string;
  secretKey: Uint8Array;
  publicKey: string;
  hybridSecretKey: Uint8Array;
  hybridPublicKey: string;
  signing: SavedValuesSigningKey;
}>;

let deviceKeys: Promise<SavedValuesDeviceKeys> | null = null;

const readSecret = (item: string): Uint8Array | null => {
  const stored = secureGet(item);
  if (!stored) return null;
  try {
    const bytes = fromBase64Url(stored);
    return bytes.byteLength === SECRET_BYTES ? bytes : null;
  } catch {
    return null;
  }
};

const readOrMakeSecret = (item: string): Uint8Array => {
  const held = readSecret(item);
  if (held) return held;
  const made = randomBytes(SECRET_BYTES);
  secureSet(item, toBase64Url(made));
  return made;
};

export const loadDeviceKeys = (): Promise<SavedValuesDeviceKeys> => {
  deviceKeys ??= (async () => {
    const deviceId = phoneDeviceId();
    const secretKey = readOrMakeSecret(SEAL_KEY_ITEM);
    const signing = signingKeyFromSecret(readOrMakeSecret(SIGN_KEY_ITEM), readOrMakeSecret(HYBRID_SIGN_ITEM));
    const hybridSecretKey = readOrMakeSecret(HYBRID_SEAL_ITEM);
    return {
      deviceId,
      secretKey,
      publicKey: toBase64Url(x25519.getPublicKey(secretKey)),
      hybridSecretKey,
      hybridPublicKey: toBase64Url(xwingPublicKey(hybridSecretKey)),
      signing,
    };
  })().catch((error: unknown) => {
    deviceKeys = null;
    throw error;
  });
  return deviceKeys;
};

export const phoneName = (): string => {
  const env = __native.env;
  return (env.deviceName?.trim() || env.model?.trim() || "iPhone").slice(0, MAX_NAME_CHARS);
};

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

/** What proves an earlier list is the real one, should something sealed on it come back. */
export type SavedValuesEarlierList = SavedValuesRosterPin & Readonly<{ until: number }>;

export type SavedValuesTrust = Readonly<{
  ownerId: string;
  pin: SavedValuesRosterPin | null;
  listed: boolean;
  stopped: SavedValuesStopped | null;
  /** The lists this phone went by before the current one, as it last saw them. */
  earlier: readonly SavedValuesEarlierList[];
  /** First entries this phone sent to start a list, until the server shows one or refuses it. */
  founded: readonly string[];
}>;

const EARLIER_LIST_KEEP_MS = 180 * 24 * 60 * 60_000;
const MAX_EARLIER_LISTS = 10;
export const MAX_FOUNDED = 10;

const isPin = (value: unknown): value is SavedValuesRosterPin => {
  const pin = value as Partial<SavedValuesRosterPin> | null;
  return !!pin && typeof pin.genesis === "string" && typeof pin.seq === "number" && typeof pin.hash === "string";
};

const earlierListsIn = (value: unknown): SavedValuesEarlierList[] => {
  const now = serverNow();
  return Array.isArray(value) ? value.filter((list) => isPin(list) && (list as Partial<SavedValuesEarlierList>).until! > now) : [];
};

/** The earlier lists once `next` takes the place of the pin `trust` has. */
export const earlierListsAfter = (trust: SavedValuesTrust, next: SavedValuesRosterPin | null): SavedValuesEarlierList[] => {
  const last = trust.pin;
  const others = earlierListsIn(trust.earlier).filter((list) => list.genesis !== next?.genesis && list.genesis !== last?.genesis);
  if (last && last.genesis !== next?.genesis) others.push({ ...last, until: serverNow() + EARLIER_LIST_KEEP_MS });
  return others.slice(-MAX_EARLIER_LISTS);
};

const foundedIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((hash) => typeof hash === "string").slice(-MAX_FOUNDED) : [];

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
  const value = readTrusts(secureGet(TRUST_ITEM))[ownerId];
  return {
    ownerId,
    pin: isPin(value?.pin) ? value.pin : null,
    listed: value?.listed === true,
    stopped: value?.stopped === "declined" || value?.stopped === "removed" ? value.stopped : null,
    earlier: earlierListsIn(value?.earlier),
    founded: foundedIn(value?.founded),
  };
};

export const saveTrust = async (trust: SavedValuesTrust): Promise<void> => {
  const accounts = readTrusts(secureGet(TRUST_ITEM));
  accounts[trust.ownerId] = trust;
  await secureSet(TRUST_ITEM, JSON.stringify({ v: 2, accounts }));
};

/** This phone leaves the saved logins: new keys next time (its id stays, as in the RN app). */
export const forgetDevice = async (): Promise<void> => {
  deviceKeys = null;
  for (const item of [SEAL_KEY_ITEM, SIGN_KEY_ITEM, HYBRID_SEAL_ITEM, HYBRID_SIGN_ITEM, TRUST_ITEM]) secureRemove(item);
};
