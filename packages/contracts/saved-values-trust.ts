import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import {
  XWING_PUBLIC_KEY_BYTES,
  hybridClassicalPublicKey,
  hybridPublicKey,
  hybridSign,
  hybridSignatureSizes,
  hybridVerify,
} from "./pq-hybrid.js";
import type { SavedValueDevice } from "./saved-values.js";

/**
 * Devices sign with Ed25519 and, once they publish a hybrid key, also with ed25519+mldsa44
 * (pq-hybrid.ts) whose Ed25519 half is the same key as signKey. A hybrid signature ("hsig") rides
 * inside what the Ed25519 signature covers, so older devices still verify the Ed25519 one:
 *   roster entry: hsig signs ROSTER_CONTEXT + stableJson(body without hsig and sig), label ROSTER_LABEL;
 *                 sig signs ROSTER_CONTEXT + stableJson(body with hsig).
 *   record:       hsig signs the payload, label RECORD_LABEL; sig signs RECORD_CONTEXT + payload.
 *   deletion:     hsig signs DELETE_CONTEXT + stableJson({ id, updatedAt }), label DELETE_LABEL.
 * Once a device's entry on the list carries hybridSignKey and hybridSealKey, everything it signs
 * needs a valid hsig and the list may never list it without them again.
 */

export const SAVED_VALUES_TRUST_VERSION = 1 as const;
export const SAVED_VALUES_JOIN_TTL_MS = 15 * 60_000;
export const SAVED_VALUES_QUIET_MS = 14 * 24 * 60 * 60_000;
export const SAVED_VALUES_MAX_ROSTER_ENTRIES = 500;

const ROSTER_CONTEXT = "stella-saved-values-roster\n";
const RECORD_CONTEXT = "stella-saved-value-record\n";
const DELETE_CONTEXT = "stella-saved-value-delete\n";
const CODE_CONTEXT = "stella-saved-values-code\n";
const ROSTER_LABEL = "stella-saved-values-roster";
const RECORD_LABEL = "stella-saved-value-record";
const DELETE_LABEL = "stella-saved-value-delete";

export const SAVED_VALUES_HYBRID_SIGNATURE = "ed25519+mldsa44" as const;
const HYBRID_SIZES = hybridSignatureSizes(SAVED_VALUES_HYBRID_SIGNATURE);
const ED25519_PUBLIC_KEY_BYTES = 32;

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export const toBase64Url = (bytes: Uint8Array): string => {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    out += B64[a >> 2]! + B64[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) out += B64[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) out += B64[c & 63]!;
  }
  return out;
};

export const fromBase64Url = (value: string): Uint8Array => {
  const clean = value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const digit = B64.indexOf(char);
    if (digit < 0) throw new Error("Not base64.");
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 255);
    }
  }
  return new Uint8Array(out);
};

export const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry === undefined ? null : entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
};

export const sha256Hex = (value: string | Uint8Array): string =>
  bytesToHex(sha256(typeof value === "string" ? utf8(value) : value));

export type SavedValuesSigningKey = Readonly<{
  secretKey: Uint8Array;
  publicKey: string;
  hybrid?: Readonly<{ secretKey: Uint8Array; publicKey: string }>;
}>;

export const SAVED_VALUES_HYBRID_SEED_BYTES = 32;

export const newHybridSigningSeed = (): Uint8Array => randomBytes(SAVED_VALUES_HYBRID_SEED_BYTES);

export const signingKeyFromSecret = (secretKey: Uint8Array, hybridSeed?: Uint8Array | null): SavedValuesSigningKey => {
  const publicKey = toBase64Url(ed25519.getPublicKey(secretKey));
  if (!hybridSeed) return { secretKey, publicKey };
  if (hybridSeed.length !== SAVED_VALUES_HYBRID_SEED_BYTES) throw new Error("A hybrid signing seed is 32 bytes.");
  const hybridSecret = new Uint8Array(HYBRID_SIZES.secretKey);
  hybridSecret.set(secretKey, 0);
  hybridSecret.set(hybridSeed, secretKey.length);
  return {
    secretKey,
    publicKey,
    hybrid: {
      secretKey: hybridSecret,
      publicKey: toBase64Url(hybridPublicKey(SAVED_VALUES_HYBRID_SIGNATURE, hybridSecret)),
    },
  };
};

const signText = (key: SavedValuesSigningKey, text: string): string =>
  toBase64Url(ed25519.sign(utf8(text), key.secretKey));

const hybridSignText = (key: SavedValuesSigningKey, label: string, text: string): string | undefined =>
  key.hybrid
    ? toBase64Url(hybridSign(SAVED_VALUES_HYBRID_SIGNATURE, key.hybrid.secretKey, label, utf8(text)))
    : undefined;

const verifyText = (publicKey: string, text: string, signature: string): boolean => {
  try {
    return ed25519.verify(fromBase64Url(signature), utf8(text), fromBase64Url(publicKey));
  } catch {
    return false;
  }
};

const hybridVerifyText = (publicKey: string, label: string, text: string, signature: unknown): boolean => {
  if (typeof signature !== "string") return false;
  try {
    return hybridVerify(
      SAVED_VALUES_HYBRID_SIGNATURE,
      fromBase64Url(publicKey),
      label,
      utf8(text),
      fromBase64Url(signature),
    );
  } catch {
    return false;
  }
};

const decodedLength = (value: unknown): number => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return -1;
  try {
    return fromBase64Url(value).length;
  } catch {
    return -1;
  }
};

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

/** Both hybrid keys, well formed, with hybridSignKey's Ed25519 half equal to signKey; or neither. */
export const memberKeysValid = (device: Partial<SavedValuesMember>): boolean => {
  const { hybridSignKey, hybridSealKey } = device;
  if (hybridSignKey === undefined && hybridSealKey === undefined) return true;
  if (
    decodedLength(hybridSignKey) !== HYBRID_SIZES.publicKey ||
    decodedLength(hybridSealKey) !== XWING_PUBLIC_KEY_BYTES ||
    decodedLength(device.signKey) !== ED25519_PUBLIC_KEY_BYTES
  ) {
    return false;
  }
  return sameBytes(
    hybridClassicalPublicKey(SAVED_VALUES_HYBRID_SIGNATURE, fromBase64Url(hybridSignKey!)),
    fromBase64Url(device.signKey!),
  );
};

export const memberIsHybrid = (
  device: Pick<SavedValuesMember, "hybridSignKey" | "hybridSealKey">,
): device is SavedValuesMember & { hybridSignKey: string; hybridSealKey: string } =>
  typeof device.hybridSignKey === "string" && typeof device.hybridSealKey === "string";

export type SavedValuesDeviceKind = "computer" | "phone";

export type SavedValuesMember = Readonly<{
  deviceId: string;
  kind: SavedValuesDeviceKind;
  name: string;
  signKey: string;
  sealKey: string;
  hybridSignKey?: string;
  hybridSealKey?: string;
}>;

type EntryCommon = {
  v: typeof SAVED_VALUES_TRUST_VERSION;
  seq: number;
  prev: string;
  at: number;
  by: string;
  hsig?: string;
};

export type SavedValuesRosterEntryBody =
  | (EntryCommon & { op: "found"; device: SavedValuesMember })
  | (EntryCommon & { op: "add"; device: SavedValuesMember })
  | (EntryCommon & { op: "remove"; target: string });

export type SavedValuesRosterEntry = SavedValuesRosterEntryBody & Readonly<{ sig: string }>;

const entryText = (body: SavedValuesRosterEntryBody): string => ROSTER_CONTEXT + stableJson(body);

export const rosterEntryHash = (entry: SavedValuesRosterEntry): string => sha256Hex(stableJson(entry));

export const signRosterEntry = (
  body: SavedValuesRosterEntryBody,
  key: SavedValuesSigningKey,
): SavedValuesRosterEntry => {
  const { hsig: _unused, ...bare } = body;
  const hsig = hybridSignText(key, ROSTER_LABEL, entryText(bare as SavedValuesRosterEntryBody));
  const signed = (hsig ? { ...bare, hsig } : bare) as SavedValuesRosterEntryBody;
  return { ...signed, sig: signText(key, entryText(signed)) };
};

export type SavedValuesRosterPin = Readonly<{ genesis: string; seq: number; hash: string }>;

export type SavedValuesRosterMember = SavedValuesMember &
  Readonly<{ addedAt: number; addedBy: string }>;

export type SavedValuesRoster = Readonly<{
  members: ReadonlyMap<string, SavedValuesRosterMember>;
  removed: ReadonlySet<string>;
  head: SavedValuesRosterPin;
}>;

export type SavedValuesRosterCheck =
  | Readonly<{ ok: true; roster: SavedValuesRoster }>
  | Readonly<{
      ok: false;
      reason: "empty" | "reset" | "rollback" | "fork" | "invalid";
      detail?: string;
    }>;

const isMember = (value: unknown): value is SavedValuesMember => {
  const device = value as Partial<SavedValuesMember> | null;
  return (
    !!device &&
    typeof device.deviceId === "string" &&
    device.deviceId.length > 0 &&
    device.deviceId.length <= 256 &&
    (device.kind === "computer" || device.kind === "phone") &&
    typeof device.name === "string" &&
    device.name.length <= 120 &&
    typeof device.signKey === "string" &&
    device.signKey.length === 43 &&
    typeof device.sealKey === "string" &&
    device.sealKey.length === 43 &&
    memberKeysValid(device)
  );
};

export const checkRoster = (
  entries: readonly SavedValuesRosterEntry[],
  pin?: SavedValuesRosterPin | null,
): SavedValuesRosterCheck => {
  if (entries.length === 0) return pin ? { ok: false, reason: "reset" } : { ok: false, reason: "empty" };
  const sorted = [...entries].sort((left, right) => left.seq - right.seq);
  const invalid = (detail: string): SavedValuesRosterCheck => ({ ok: false, reason: "invalid", detail });
  const members = new Map<string, SavedValuesRosterMember>();
  const removed = new Set<string>();
  const wentHybrid = new Set<string>();
  let previous = "";
  let genesis = "";
  for (let index = 0; index < sorted.length; index += 1) {
    const entry = sorted[index]!;
    const { sig, ...body } = entry;
    if (entry.v !== SAVED_VALUES_TRUST_VERSION || entry.seq !== index || entry.prev !== previous) {
      return invalid(`entry ${index} is out of order`);
    }
    if (typeof sig !== "string" || typeof entry.by !== "string" || typeof entry.at !== "number") {
      return invalid(`entry ${index} is malformed`);
    }
    const text = entryText(body as SavedValuesRosterEntryBody);
    const { hsig, ...bare } = body as SavedValuesRosterEntryBody;
    const hybridText = entryText(bare as SavedValuesRosterEntryBody);
    const hybridHolds = (signer: SavedValuesMember | undefined) =>
      !signer || !memberIsHybrid(signer) || hybridVerifyText(signer.hybridSignKey, ROSTER_LABEL, hybridText, hsig);
    if (entry.op === "found") {
      if (index !== 0 || !isMember(entry.device) || entry.by !== entry.device.deviceId) {
        return invalid("the founding entry is malformed");
      }
      if (!verifyText(entry.device.signKey, text, sig) || !hybridHolds(entry.device)) {
        return invalid("the founding entry's signature is wrong");
      }
      members.set(entry.device.deviceId, { ...entry.device, addedAt: entry.at, addedBy: entry.by });
      if (memberIsHybrid(entry.device)) wentHybrid.add(entry.device.deviceId);
    } else if (index === 0) {
      return invalid("the list doesn't start with a founding entry");
    } else if (entry.op === "add") {
      if (!isMember(entry.device)) return invalid(`entry ${index} names no device`);
      const device = entry.device;
      const signer = members.get(entry.by);
      const vouching = signer && !memberIsHybrid(signer) && entry.by === device.deviceId ? device : signer;
      if (!signer || !verifyText(signer.signKey, text, sig) || !hybridHolds(vouching)) {
        return invalid(`entry ${index} isn't signed by a device on the list`);
      }
      if (wentHybrid.has(device.deviceId) && !memberIsHybrid(device)) {
        return invalid(`entry ${index} lists a post-quantum device without its post-quantum keys`);
      }
      if (wentHybrid.has(device.deviceId) && !memberIsHybrid(signer)) {
        return invalid(`entry ${index} changes a post-quantum device without a post-quantum signature`);
      }
      members.set(device.deviceId, { ...device, addedAt: entry.at, addedBy: entry.by });
      removed.delete(device.deviceId);
      if (memberIsHybrid(device)) wentHybrid.add(device.deviceId);
    } else if (entry.op === "remove") {
      const signer = members.get(entry.by);
      if (!signer || !verifyText(signer.signKey, text, sig) || !hybridHolds(signer) || typeof entry.target !== "string") {
        return invalid(`entry ${index} isn't signed by a device on the list`);
      }
      if (members.delete(entry.target)) removed.add(entry.target);
    } else {
      return invalid(`entry ${index} has an unknown kind`);
    }
    previous = rosterEntryHash(entry);
    if (index === 0) genesis = previous;
  }
  const last = sorted[sorted.length - 1]!;
  const head: SavedValuesRosterPin = { genesis, seq: last.seq, hash: previous };
  if (pin) {
    if (pin.genesis !== genesis) return { ok: false, reason: "reset" };
    if (pin.seq > head.seq) return { ok: false, reason: "rollback" };
    const atPin = sorted[pin.seq];
    if (!atPin || rosterEntryHash(atPin) !== pin.hash) return { ok: false, reason: "fork" };
  }
  return { ok: true, roster: { members, removed, head } };
};

const nextBody = (roster: SavedValuesRoster | null, by: string, at: number) => ({
  v: SAVED_VALUES_TRUST_VERSION,
  seq: roster ? roster.head.seq + 1 : 0,
  prev: roster ? roster.head.hash : "",
  at,
  by,
});

export const foundRoster = (args: {
  self: SavedValuesMember;
  key: SavedValuesSigningKey;
  at: number;
}): SavedValuesRosterEntry =>
  signRosterEntry({ ...nextBody(null, args.self.deviceId, args.at), op: "found", device: args.self }, args.key);

export const addToRoster = (args: {
  roster: SavedValuesRoster;
  device: SavedValuesMember;
  by: string;
  key: SavedValuesSigningKey;
  at: number;
}): SavedValuesRosterEntry =>
  signRosterEntry({ ...nextBody(args.roster, args.by, args.at), op: "add", device: args.device }, args.key);

export const removeFromRoster = (args: {
  roster: SavedValuesRoster;
  target: string;
  by: string;
  key: SavedValuesSigningKey;
  at: number;
}): SavedValuesRosterEntry =>
  signRosterEntry({ ...nextBody(args.roster, args.by, args.at), op: "remove", target: args.target }, args.key);

export const onRoster = (roster: SavedValuesRoster, device: SavedValuesMember): boolean => {
  const member = roster.members.get(device.deviceId);
  if (!member || member.signKey !== device.signKey || member.sealKey !== device.sealKey) return false;
  return (
    !memberIsHybrid(member) ||
    (member.hybridSignKey === device.hybridSignKey && member.hybridSealKey === device.hybridSealKey)
  );
};

/** On the list, but still without the hybrid keys this device now has: it should add them. */
export const rosterLacksHybridKeys = (roster: SavedValuesRoster, device: SavedValuesMember): boolean => {
  const member = roster.members.get(device.deviceId);
  return !!member && memberIsHybrid(device) && !memberIsHybrid(member);
};

/**
 * What a write's seals were made for: each recipient with the one key its seal used (the hybrid
 * seal key when it is listed with hybrid keys, else its X25519 key). The cloud recomputes this from
 * the list and device cards it holds when the write lands and turns it away if they differ, so a
 * write sealed from an older view of the list (a device removed, or listed again under the same id
 * with new keys) is sealed again from the current one instead of reaching the old keys.
 */
export const savedValueSealBasis = (
  recipients: readonly Pick<SavedValuesMember, "deviceId" | "sealKey" | "hybridSealKey" | "hybridSignKey">[],
): string =>
  sha256Hex(
    stableJson(
      [...recipients]
        .sort((left, right) => (left.deviceId < right.deviceId ? -1 : left.deviceId > right.deviceId ? 1 : 0))
        .map((member) =>
          memberIsHybrid(member)
            ? [member.deviceId, "hybrid", member.hybridSealKey]
            : [member.deviceId, "classical", member.sealKey],
        ),
    ),
  );

export const savedValueRecipients = (args: {
  roster: SavedValuesRoster;
  devices: readonly SavedValueDevice[];
  selfId: string;
  now: number;
}): SavedValuesRosterMember[] => {
  const seen = new Map(args.devices.map((device) => [device.deviceId, device]));
  return [...args.roster.members.values()]
    .filter((member) => {
      if (member.deviceId === args.selfId) return true;
      const card = seen.get(member.deviceId);
      return (
        !!card &&
        card.publicKey === member.sealKey &&
        (!memberIsHybrid(member) || card.hybridPublicKey === member.hybridSealKey) &&
        args.now - card.updatedAt < SAVED_VALUES_QUIET_MS
      );
    })
    .sort((left, right) => left.deviceId.localeCompare(right.deviceId));
};

/**
 * A device asking to join. The cloud relays it; the devices check it.
 *
 * 1. The new device posts its keys and a commitment to a random number.
 * 2. Every device on the list offers it. The one where the user taps Allow
 *    adds its own random number and where it stands on the list (its pin);
 *    the first such answer is the only one, so the others stop offering.
 * 3. The new device reveals its number.
 * 4. Both screens show the code made from all of that. The user says it
 *    matches on the device that answered, which adds the new one, signed, and
 *    on the new device, which then takes only a list that extends that pin.
 *
 * Each side computes the code only from what it sent itself plus the first
 * answer it saw, never from what the cloud shows later. The cloud would have
 * to fix its own request before seeing the listed device's number, and the
 * number it shows the new device before seeing the new device's, so its own
 * request (or its own list) matches the code on the other screen only by
 * chance: 1 in a million.
 */
export type SavedValuesJoin = Readonly<{
  joinId: string;
  device: SavedValuesMember;
  commit: string;
  createdAt: number;
  expiresAt: number;
  answeredBy?: string;
  answeredByName?: string;
  listedNonce?: string;
  pin?: SavedValuesRosterPin;
  joinerNonce?: string;
  state: "open" | "allowed" | "declined";
  decidedBy?: string;
}>;

export const joinCommit = (joinerNonce: string): string => sha256Hex(CODE_CONTEXT + joinerNonce);

export const joinCode = (
  join: Pick<SavedValuesJoin, "joinId" | "device" | "commit" | "listedNonce" | "joinerNonce" | "pin">,
): string | null => {
  if (!join.listedNonce || !join.joinerNonce || !join.pin || joinCommit(join.joinerNonce) !== join.commit) return null;
  const digest = sha256(
    utf8(
      CODE_CONTEXT +
        stableJson({
          joinId: join.joinId,
          device: join.device,
          listedNonce: join.listedNonce,
          joinerNonce: join.joinerNonce,
          pin: { genesis: join.pin.genesis, seq: join.pin.seq, hash: join.pin.hash },
        }),
    ),
  );
  const number = ((digest[0]! << 24) >>> 0) + (digest[1]! << 16) + (digest[2]! << 8) + digest[3]!;
  return String(number % 1_000_000).padStart(6, "0");
};

export const formatJoinCode = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

export type SavedValueEnvelope = Readonly<{
  v: 2;
  by: string;
  sig: string;
  hsig?: string;
  payload: string;
}>;

// App proofs never fall back to a classical signature. Bind them to this account,
// the paired list's founding entry and the signing computer, not to a mutable head.
const APP_CHANGE_LABEL = "stella-app-change-v1";
const appChangeText = (scope: string, genesis: string, by: string, digest: string) =>
  stableJson({ scope, genesis, by, digest });

export const signPairedAppChange = (
  key: SavedValuesSigningKey, scope: string, genesis: string, by: string, digest: string,
): string | null => {
  if (!/^[a-f0-9]{128}$/.test(digest)) return null;
  const sig = hybridSignText(key, APP_CHANGE_LABEL, appChangeText(scope, genesis, by, digest));
  return sig ? `v1.${sha256Hex(by)}.${sig}` : null;
};

export const verifyPairedAppChange = (
  roster: SavedValuesRoster, scope: string, receiver: string, digest: string, proof: string,
): boolean => {
  if (!/^[a-f0-9]{128}$/.test(digest) || proof.length > 4096) return false;
  const match = /^v1\.([a-f0-9]{64})\.([A-Za-z0-9_-]+)$/.exec(proof);
  if (!match) return false;
  const sig = match[2]!;
  if (toBase64Url(fromBase64Url(sig)) !== sig) return false;
  const signer = [...roster.members.values()].find((member) => sha256Hex(member.deviceId) === match[1]);
  return !!signer && signer.deviceId !== receiver && signer.kind === "computer" && memberIsHybrid(signer) &&
    hybridVerifyText(signer.hybridSignKey, APP_CHANGE_LABEL,
      appChangeText(scope, roster.head.genesis, signer.deviceId, digest), sig);
};

export const signedEnvelope = (args: { payload: string; by: string; key: SavedValuesSigningKey }): string => {
  const hsig = hybridSignText(args.key, RECORD_LABEL, args.payload);
  return JSON.stringify({
    v: 2,
    by: args.by,
    sig: signText(args.key, RECORD_CONTEXT + args.payload),
    ...(hsig ? { hsig } : {}),
    payload: args.payload,
  });
};

export const openEnvelope = (text: string, roster: SavedValuesRoster): string | null => {
  try {
    const envelope = JSON.parse(text) as Partial<SavedValueEnvelope>;
    if (envelope?.v !== 2 || typeof envelope.by !== "string" || typeof envelope.sig !== "string" || typeof envelope.payload !== "string") {
      return null;
    }
    const signer = roster.members.get(envelope.by);
    if (!signer || !verifyText(signer.signKey, RECORD_CONTEXT + envelope.payload, envelope.sig)) return null;
    if (memberIsHybrid(signer) && !hybridVerifyText(signer.hybridSignKey, RECORD_LABEL, envelope.payload, envelope.hsig)) {
      return null;
    }
    return envelope.payload;
  } catch {
    return null;
  }
};

const deleteText = (args: { id: string; updatedAt: number }) =>
  DELETE_CONTEXT + stableJson({ id: args.id, updatedAt: args.updatedAt });

export const signDeletion = (args: {
  id: string;
  updatedAt: number;
  key: SavedValuesSigningKey;
}): Readonly<{ deleteSig: string; deleteHsig?: string }> => {
  const deleteHsig = hybridSignText(args.key, DELETE_LABEL, deleteText(args));
  return { deleteSig: signText(args.key, deleteText(args)), ...(deleteHsig ? { deleteHsig } : {}) };
};

export const deletionValid = (args: {
  id: string;
  updatedAt: number;
  by: string;
  sig: string | undefined;
  hsig: string | undefined;
  roster: SavedValuesRoster;
}): boolean => {
  const signer = args.roster.members.get(args.by);
  if (!signer || !args.sig || !verifyText(signer.signKey, deleteText(args), args.sig)) return false;
  return !memberIsHybrid(signer) || hybridVerifyText(signer.hybridSignKey, DELETE_LABEL, deleteText(args), args.hsig);
};
