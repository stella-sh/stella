// packages/mobile's lib/saved-values on the phone: the saved logins this account keeps sealed to
// each of its devices, opened here with this phone's own key, and the state of this phone among them.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gcm } from "@noble/ciphers/aes.js";
import { bytesToUtf8, utf8ToBytes } from "@noble/ciphers/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { SAVED_VALUES_STALE_RECIPIENTS, type SavedValuesState } from "@stella/contracts/backend/saved-values";
import {
  SAVED_VALUES_DEVICE_REFRESH_MS,
  SAVED_VALUES_FORMAT_VERSION,
  SAVED_VALUE_IV_BYTES,
  SAVED_VALUE_KEY_BYTES,
  SAVED_VALUE_MAX_ENVELOPE_BYTES,
  SAVED_VALUE_MAX_PAYLOAD_BYTES,
  SAVED_VALUE_PUBLIC_KEY_BYTES,
  SAVED_VALUE_SEAL_ALGORITHM,
  matchSavedFields,
  parseSavedValuePayload,
  savedValueSealAad,
  savedValueSealSalt,
  type SavedValueField,
  type SavedValuePayload,
  type SavedValueRecord,
  type SavedValueSeal,
  type SavedValueSealBinding,
} from "@stella/contracts/saved-values";
import {
  USER_ASK_CLOUD_ORIGIN_DEVICE_ID,
  USER_ASK_SECRET_HANDLE_PREFIX,
  normalizeSavedValuePart,
  savedServiceMatch,
  savedValueLabel,
  userAskFieldIsRememberable,
  type UserAsk,
  type UserAskField,
  type UserAskSecureInputDetail,
} from "@stella/contracts/user-ask";
import { openSavedValueWith, sealSavedValueFor } from "@stella/contracts/saved-values-seal";
import {
  addToRoster,
  deletionValid,
  openEnvelope,
  rosterLacksHybridKeys,
  type SavedValuesMember,
  removeFromRoster,
  savedValueRecipients,
  signedEnvelope,
  type SavedValuesRoster,
} from "@stella/contracts/saved-values-trust";
import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import { AccountChangedError, backendClient } from "@/platform/backend/backend-client";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { fromBase64Url as base64UrlToBytes, toBase64Url as bytesToBase64Url } from "@stella/contracts/saved-values-trust";
import {
  forgetDevice,
  phoneName,
  selfMember,
  signingFor,
  type SavedValuesDeviceKeys,
  phoneDeviceId,
  randomBytes,
} from "./device";
import {
  noteSavedValuesState,
  removeFromSavedValues,
  resetSavedValuesTrust,
  savedValuesAccount,
  savedValuesMembership,
  savedValuesState,
  savedValuesVersion,
  subscribeSavedValues,
  type SavedValuesAccount,
} from "./trust";
import { useAppVisible } from "./visible";

const PUBLISH_RETRY_MS = 10 * 60_000;
const WITHDRAW_BUDGET_MS = 4_000;
const GET_BATCH = 100;
const HEAL_DELAY_MS = 6_000;
const RESEAL_ATTEMPTS = 4;
const RESEAL_RETRY_MS = 1_000;
const ARRIVED_WAIT_MS = 2_000;
const ARRIVED_LOOK_MS = 200;

const openSeal = (
  seal: SavedValueSeal,
  keys: SavedValuesDeviceKeys,
  binding: Omit<SavedValueSealBinding, "algorithm">,
): string | null =>
  openSavedValueWith(seal, { privateKey: keys.secretKey, hybridSecretKey: keys.hybridSecretKey }, binding);

const sealedRecords = new Map<string, SavedValueRecord>();

export const useSavedValuesVersion = (): string =>
  useSyncExternalStore(subscribeSavedValues, savedValuesVersion);

let publishing: { account: SavedValuesAccount; done: Promise<unknown> } | null = null;
let lastPublishAttemptAt = 0;

const publishDevice = async (account = savedValuesAccount()): Promise<void> => {
  const membership = await savedValuesMembership();
  if (!account || !membership) return;
  const { keys, state } = membership;
  const mine = state.devices.find((device) => device.deviceId === keys.deviceId);
  const current =
    mine !== undefined &&
    mine.kind === "phone" &&
    mine.publicKey === keys.publicKey &&
    mine.hybridPublicKey === selfMember(keys).hybridSealKey &&
    serverNow() - mine.updatedAt < SAVED_VALUES_DEVICE_REFRESH_MS;
  if (current) return;
  if (publishing?.account.current()) {
    await publishing.done;
    return;
  }
  if (mine && steadyNow() - lastPublishAttemptAt < PUBLISH_RETRY_MS) return;
  lastPublishAttemptAt = steadyNow();
  const done = account
    .call("savedValues.putDevice", {
      deviceId: keys.deviceId,
      kind: "phone",
      publicKey: keys.publicKey,
      ...(selfMember(keys).hybridSealKey ? { hybridPublicKey: selfMember(keys).hybridSealKey } : {}),
      name: phoneName(),
    })
    .finally(() => {
      if (publishing?.done === done) publishing = null;
    });
  publishing = { account, done };
  await done;
};

/** The cloud took a save but holds no copy of it this phone could open. */
class NotKeptHere extends Error {}

/** The cloud turned a write away because the devices it was sealed for have changed since. */
export const isStaleRecipients = (error: unknown): boolean => {
  if (error instanceof NotKeptHere) return true;
  const { code, reason } = (error ?? {}) as { code?: unknown; reason?: unknown };
  return code === "CONFLICT" && reason === SAVED_VALUES_STALE_RECIPIENTS;
};

/**
 * Runs `write` again when the devices changed under it. Each run opens and seals from the list this
 * phone has checked by then, and does nothing once the phone isn't on it any more. This phone's card
 * goes up first: without it (just let in, or just started over) the cloud keeps no seal for this phone.
 * It all belongs to `account`: once that one is gone nothing more is opened, sealed or sent.
 */
const resealing = async <T>(account: SavedValuesAccount, write: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    await publishDevice(account).catch(() => undefined);
    if (!account.current()) throw new AccountChangedError();
    try {
      return await write();
    } catch (error) {
      if (!isStaleRecipients(error) || attempt >= RESEAL_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, RESEAL_RETRY_MS * 2 ** (attempt - 1)));
    }
  }
};

const NO_ARGS = {} as const;

export const useSavedValuesSync = (): void => {
  const owner = useAuthSessionState().user?.id ?? null;
  const view = useBackendView("savedValues.state", owner ? NO_ARGS : "skip");
  const value = view.value;
  const version = useSavedValuesVersion();
  const visible = useAppVisible();
  useEffect(() => {
    if (!owner || !value) return;
    void noteSavedValuesState(owner, value)
      .then(upgradeToHybrid)
      .then(() => publishDevice())
      .catch(() => undefined);
  }, [owner, value]);
  useEffect(() => {
    if (!owner || !visible) return;
    void publishDevice().catch(() => undefined);
    const timer = setTimeout(
      () => void sealForNewDevices().catch(() => undefined),
      HEAL_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [owner, value, version, visible]);
  useEffect(() => () => sealedRecords.clear(), [owner]);
};

const withdraw = async (): Promise<void> => {
  const membership = await savedValuesMembership();
  if (membership) {
    const { keys, roster } = membership;
    await backendClient
      .call("savedValues.rosterAppend", {
        entry: removeFromRoster({
          roster,
          target: keys.deviceId,
          by: keys.deviceId,
          key: signingFor(keys),
          at: serverNow(),
        }),
      })
      .catch(() => undefined);
  }
  await backendClient.call("savedValues.removeDevice", {
    deviceId: phoneDeviceId(),
  });
};

export const withdrawSavedValuesDevice = async (): Promise<void> => {
  try {
    await Promise.race([
      withdraw(),
      new Promise((resolve) => setTimeout(resolve, WITHDRAW_BUDGET_MS)),
    ]);
  } catch {}
  resetSavedValuesTrust();
  await forgetDevice();
  lastPublishAttemptAt = 0;
  sealedRecords.clear();
};

type OpenedRecord = {
  payload: SavedValuePayload;
  updatedAt: number;
  envelope: string;
  signedBy: string;
};

const signerOf = (envelope: string): string => {
  const by = (JSON.parse(envelope) as { by?: unknown }).by;
  return typeof by === "string" ? by : "";
};

const envelopePayload = (envelope: string): string =>
  (JSON.parse(envelope) as { payload: string }).payload;

const verified = new WeakMap<SavedValueRecord, string>();

const breathe = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const openRecord = (
  record: SavedValueRecord,
  keys: SavedValuesDeviceKeys,
  roster: SavedValuesRoster,
): OpenedRecord | null => {
  const seal = record.sealed?.[keys.deviceId];
  const envelope = seal
    ? openSeal(seal, keys, {
        recordId: record.id,
        recipientId: keys.deviceId,
        updatedAt: record.updatedAt,
      })
    : null;
  const signed =
    envelope === null
      ? null
      : verified.get(record) === roster.head.hash
        ? envelopePayload(envelope)
        : openEnvelope(envelope, roster);
  const payload = signed === null ? null : parseSavedValuePayload(signed);
  if (
    envelope === null ||
    !payload ||
    payload.id !== record.id ||
    payload.updatedAt !== record.updatedAt
  ) {
    return null;
  }
  verified.set(record, roster.head.hash);
  return {
    payload,
    updatedAt: record.updatedAt,
    envelope,
    signedBy: signerOf(envelope),
  };
};

type OpenedRecords = {
  keys: SavedValuesDeviceKeys;
  roster: SavedValuesRoster;
  state: SavedValuesState;
  records: OpenedRecord[];
};

const openAll = async (): Promise<OpenedRecords | null> => {
  const membership = await savedValuesMembership();
  if (!membership) {
    sealedRecords.clear();
    return null;
  }
  const { keys, roster, state } = membership;
  const deleted = new Set(
    state.records
      .filter(
        (head) =>
          head.deleted &&
          deletionValid({
            id: head.id,
            updatedAt: head.updatedAt,
            by: head.updatedBy,
            sig: head.deleteSig,
            hsig: head.deleteHsig,
            roster,
          }),
      )
      .map((head) => head.id),
  );
  const heads = state.records.filter(
    (head) => !head.deleted && head.recipients.includes(keys.deviceId),
  );
  const stale = heads
    .filter((head) => sealedRecords.get(head.id)?.updatedAt !== head.updatedAt)
    .map((head) => head.id);
  for (let start = 0; start < stale.length; start += GET_BATCH) {
    const { records } = await backendClient.call("savedValues.get", {
      ids: stale.slice(start, start + GET_BATCH),
    });
    for (const record of records) {
      await breathe();
      if (!record.deleted && openRecord(record, keys, roster)) {
        sealedRecords.set(record.id, record);
      }
    }
  }
  const records: OpenedRecord[] = [];
  for (const [id, record] of [...sealedRecords]) {
    await breathe();
    const opened = deleted.has(id) ? null : openRecord(record, keys, roster);
    if (opened) records.push(opened);
    else sealedRecords.delete(id);
  }
  return { keys, roster, state, records };
};

const sealEnvelope = (
  envelope: string,
  record: { id: string; updatedAt: number },
  recipients: readonly SavedValuesMember[],
): Record<string, SavedValueSeal> => {
  const sealed: Record<string, SavedValueSeal> = {};
  for (const recipient of recipients) {
    try {
      sealed[recipient.deviceId] = sealSavedValueFor(envelope, recipient, {
        recordId: record.id,
        recipientId: recipient.deviceId,
        updatedAt: record.updatedAt,
      });
    } catch {
      continue;
    }
  }
  return sealed;
};

const putRecord = async (args: {
  account: SavedValuesAccount;
  payload: SavedValuePayload;
  keys: SavedValuesDeviceKeys;
  roster: SavedValuesRoster;
  state: SavedValuesState;
  except?: string;
}): Promise<boolean> => {
  const { account, payload, keys, roster, state } = args;
  const envelope = signedEnvelope({
    payload: JSON.stringify(payload),
    by: keys.deviceId,
    key: signingFor(keys),
  });
  if (
    utf8ToBytes(JSON.stringify(payload)).byteLength > SAVED_VALUE_MAX_PAYLOAD_BYTES ||
    utf8ToBytes(envelope).byteLength > SAVED_VALUE_MAX_ENVELOPE_BYTES
  ) {
    return false;
  }
  const recipients = savedValueRecipients({
    roster,
    devices: state.devices,
    selfId: keys.deviceId,
    now: serverNow(),
  }).filter((member) => member.deviceId !== args.except);
  const result = await account.call("savedValues.put", {
    id: payload.id,
    updatedAt: payload.updatedAt,
    updatedBy: keys.deviceId,
    sealed: sealEnvelope(envelope, payload, recipients),
  });
  if (result.accepted && !result.head.recipients.includes(keys.deviceId)) throw new NotKeptHere("Your devices changed. Try again.");
  return result.accepted;
};

let upgrading = false;

const upgradeToHybrid = async (): Promise<void> => {
  if (upgrading) return;
  const account = savedValuesAccount();
  const membership = await savedValuesMembership();
  if (!account || !membership) return;
  const listed = membership.roster.members.get(membership.keys.deviceId);
  const me = { ...selfMember(membership.keys), name: listed?.name ?? phoneName() };
  if (!listed || !me.hybridSignKey || !me.hybridSealKey || !rosterLacksHybridKeys(membership.roster, me)) return;
  upgrading = true;
  try {
    const opened = await openAll();
    if (!opened) return;
    const members = new Map(opened.roster.members);
    members.set(me.deviceId, { ...listed, hybridSignKey: me.hybridSignKey, hybridSealKey: me.hybridSealKey });
    const asHybrid = { ...opened.roster, members };
    for (const record of opened.records) {
      if (record.signedBy !== opened.keys.deviceId || openEnvelope(record.envelope, asHybrid) !== null) continue;
      const accepted = await putRecord({
        account,
        payload: { ...record.payload, updatedAt: record.updatedAt + 1 },
        keys: opened.keys,
        roster: opened.roster,
        state: opened.state,
      });
      if (!accepted) return;
    }
    await account.call("savedValues.rosterAppend", {
      entry: addToRoster({ roster: opened.roster, device: me, by: me.deviceId, key: signingFor(opened.keys), at: serverNow() }),
    });
  } finally {
    upgrading = false;
  }
};

let healing = false;

const sealForNewDevices = async (): Promise<void> => {
  const account = savedValuesAccount();
  if (healing || !account) return;
  healing = true;
  try {
    await resealing(account, () => sealForLackingDevices(account));
  } finally {
    healing = false;
  }
};

const sealForLackingDevices = async (account: SavedValuesAccount): Promise<void> => {
  const membership = await savedValuesMembership();
  if (!membership) return;
  const { keys, roster, state } = membership;
  const wanted = savedValueRecipients({
    roster,
    devices: state.devices,
    selfId: keys.deviceId,
    now: serverNow(),
  });
  const lacking = new Map(
    state.records
      .filter(
        (head) => !head.deleted && head.recipients.includes(keys.deviceId),
      )
      .map(
        (head) =>
          [
            head.id,
            wanted.filter((member) => !head.recipients.includes(member.deviceId)),
          ] as const,
      )
      .filter(([, members]) => members.length > 0),
  );
  if (lacking.size === 0) return;
  for (const id of lacking.keys()) sealedRecords.delete(id);
  const opened = await openAll();
  for (const record of opened?.records ?? []) {
    const members = lacking.get(record.payload.id);
    const held = sealedRecords.get(record.payload.id);
    if (!members || !held || held.updatedAt !== record.updatedAt) continue;
    await account.call("savedValues.put", {
      id: record.payload.id,
      updatedAt: record.updatedAt,
      updatedBy: held.updatedBy,
      sealed: {
        ...held.sealed,
        ...sealEnvelope(record.envelope, record.payload, members),
      },
    });
    sealedRecords.delete(record.payload.id);
  }
};

export const removeSavedValuesDevice = async (
  deviceId: string,
): Promise<void> => {
  const account = savedValuesAccount();
  if (!account) throw new NotKeptHere("Your saved logins can't be changed now. Try again.");
  await resealing(account, () => takeOverSavedBy(deviceId, account));
  await removeFromSavedValues(deviceId, account);
};

/** Signs what `deviceId` saved again as this phone, so the logins outlast that device's place on the list. */
const takeOverSavedBy = async (deviceId: string, account: SavedValuesAccount): Promise<void> => {
  const opened = await openAll();
  if (!opened) return;
  for (const record of opened.records) {
    if (record.signedBy !== deviceId) continue;
    const held = opened.state.records.find((head) => head.id === record.payload.id);
    await putRecord({
      account,
      payload: { ...record.payload, updatedAt: Math.max(record.updatedAt, held?.updatedAt ?? 0) + 1 },
      keys: opened.keys,
      roster: opened.roster,
      state: opened.state,
      except: deviceId,
    });
  }
};

const ACCOUNT_FIELD_PATTERN =
  /^(user(name)?|e-?mail|login|account|handle|user ?id)$/i;

const sameAccount = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

const usableAccount = (service: string, account: string | undefined): string => {
  const value = normalizeSavedValuePart(account ?? "");
  if (
    !value ||
    /\[redacted[^\]]*\]/i.test(value) ||
    (service && sameAccount(value, service))
  ) {
    return "";
  }
  return value;
};

const accountFromAnswer = (
  typed: readonly { field: UserAskField; value: string }[],
): string => {
  for (const { field, value } of typed) {
    if (field.sensitive || !value.trim()) continue;
    if (
      ACCOUNT_FIELD_PATTERN.test(field.id.replace(/_/g, " ")) ||
      ACCOUNT_FIELD_PATTERN.test(field.label.trim())
    ) {
      return normalizeSavedValuePart(value);
    }
  }
  return "";
};

const candidatesFor = (
  records: readonly OpenedRecord[],
  service: string,
  account: string,
  allowClose: boolean,
): OpenedRecord[] => {
  const rank = (record: OpenedRecord) => {
    const match = savedServiceMatch(record.payload.service, service);
    return match === "exact" ? 0 : match === "close" && allowClose ? 1 : -1;
  };
  return records
    .filter(
      (record) =>
        rank(record) >= 0 &&
        (!account ||
          sameAccount(
            usableAccount(record.payload.service, record.payload.account),
            account,
          )),
    )
    .sort(
      (left, right) => rank(left) - rank(right) || right.updatedAt - left.updatedAt,
    );
};

export type SavedLogin = Readonly<{
  choice: symbol;
  label: string;
  fills: Readonly<Record<string, string>>;
  /** Whether the account it was found in is still the one here. */
  current: () => boolean;
}>;

const answerableFrom = (
  payload: SavedValuePayload,
  fields: readonly UserAskField[],
): Record<string, string> | null => {
  const paired = matchSavedFields(payload.fields, fields);
  const fills: Record<string, string> = {};
  for (const field of fields) {
    const saved = paired.get(field.id);
    const value = saved ? payload.values[saved.id] : undefined;
    if (value) {
      fills[field.id] = value;
      continue;
    }
    if (!field.optional && userAskFieldIsRememberable(field)) return null;
  }
  return Object.keys(fills).length > 0 ? fills : null;
};

export const findSavedLogin = async (ask: UserAsk): Promise<SavedLogin | null> => {
  const detail = ask.detail;
  if (detail.kind !== "secure_input" || !detail.save || detail.save.replacing) {
    return null;
  }
  const service = normalizeSavedValuePart(detail.save.service);
  const owner = savedValuesAccount();
  if (!service || !owner) return null;
  const opened = await openAll();
  if (!opened || !owner.current()) return null;
  const account = usableAccount(service, detail.save.account);
  for (const record of candidatesFor(opened.records, service, account, true)) {
    const fills = answerableFrom(record.payload, detail.fields);
    if (fills) return { choice: Symbol(), label: record.payload.label, fills, current: owner.current };
  }
  return null;
};

export const rememberedByPhone = (ask: UserAsk): boolean =>
  ask.originDeviceId === USER_ASK_CLOUD_ORIGIN_DEVICE_ID;

const newHandle = () => `${USER_ASK_SECRET_HANDLE_PREFIX}${crypto.randomUUID()}`;

const existingRecordFor = (
  matches: readonly OpenedRecord[],
  account: string,
): OpenedRecord | null => {
  const same = matches.find((record) =>
    sameAccount(usableAccount(record.payload.service, record.payload.account), account),
  );
  if (same) return same;
  const only = matches.length === 1 ? matches[0] : undefined;
  if (only && (!account || !usableAccount(only.payload.service, only.payload.account))) {
    return only;
  }
  return null;
};

/** A save whose answer got lost did go through if the account's records show it. */
const arrived = async (payload: SavedValuePayload): Promise<boolean> => {
  for (let waited = 0; ; waited += ARRIVED_LOOK_MS) {
    const head = savedValuesState()?.records.find((record) => record.id === payload.id);
    if (head && !head.deleted && head.updatedAt === payload.updatedAt) return head.recipients.includes(phoneDeviceId());
    if (waited >= ARRIVED_WAIT_MS) return false;
    await new Promise((resolve) => setTimeout(resolve, ARRIVED_LOOK_MS));
  }
};

/** What became of values to remember: kept, not kept, or none among them that would be kept. */
export type Remembered = { kind: "saved"; label: string } | { kind: "refused" } | { kind: "nothing" };

type Typed = {
  /** The id a new record gets, so saving the same thing again never makes a second one. */
  recordId?: string;
  detail: UserAskSecureInputDetail;
  typed: readonly { field: UserAskField; value: string }[];
};

/** Keeps typed values in `account`, the one they were typed in. */
export const rememberOnDevices = async (args: Typed, account = savedValuesAccount()): Promise<Remembered> => {
  if (!args.detail.save || !keptOf(args.typed).some(({ field }) => field.sensitive)) return { kind: "nothing" };
  if (!account) throw new NotKeptHere("Your saved logins can't be changed now. Try again.");
  const recordId = args.recordId ?? crypto.randomUUID();
  return await resealing(account, () => rememberTyped({ ...args, recordId }, account));
};

const keptOf = (typed: Typed["typed"]) => typed.filter(({ field }) => userAskFieldIsRememberable(field));

const rememberTyped = async (args: Typed, owner: SavedValuesAccount): Promise<Remembered> => {
  const { detail } = args;
  const keep = keptOf(args.typed);
  if (!detail.save) return { kind: "nothing" };
  const service =
    normalizeSavedValuePart(detail.save.service) ||
    normalizeSavedValuePart(detail.purpose);
  const account =
    usableAccount(service, detail.save.account) ||
    usableAccount(service, accountFromAnswer(args.typed));
  const opened = await openAll();
  if (!opened) return { kind: "refused" };
  const { keys, roster, state, records } = opened;
  const existing = existingRecordFor(
    candidatesFor(records, service, "", false),
    account,
  );
  const previous = existing?.payload ?? null;
  const fields: SavedValueField[] = previous
    ? previous.fields.map((field) => ({ ...field }))
    : [];
  const values: Record<string, string> = {};
  for (const field of fields) {
    const value = previous?.values[field.id];
    if (value !== undefined) values[field.id] = value;
  }
  const paired = matchSavedFields(
    fields,
    keep.map(({ field }) => field),
  );
  for (const { field, value } of keep) {
    const current = paired.get(field.id) ?? null;
    let id = current?.id ?? field.id;
    if (!current) {
      while (fields.some((other) => other.id === id)) {
        id = `${id}_${fields.length + 1}`;
      }
    }
    const stored: SavedValueField = {
      id,
      label: field.label,
      type: field.type,
      sensitive: field.sensitive,
      ...(field.sensitive ? { handle: current?.handle ?? newHandle() } : {}),
    };
    if (current) fields[fields.indexOf(current)] = stored;
    else fields.push(stored);
    values[stored.id] = value;
  }
  const now = serverNow();
  const updatedAt = Math.max(now, (existing?.updatedAt ?? 0) + 1);
  const label =
    savedValueLabel(service, account) || fields[0]?.label || "Saved value";
  const payload: SavedValuePayload = {
    v: SAVED_VALUES_FORMAT_VERSION,
    id: previous?.id ?? args.recordId ?? crypto.randomUUID(),
    service,
    account,
    label,
    fields,
    values,
    createdAt: previous?.createdAt ?? now,
    updatedAt,
    ...(previous?.policy ? { policy: previous.policy } : {}),
  };
  const accepted = await putRecord({ account: owner, payload, keys, roster, state }).catch(async (error: unknown) => {
    if (isStaleRecipients(error) || !(await arrived(payload)) || !owner.current()) throw error;
    return true;
  });
  return accepted ? { kind: "saved", label } : { kind: "refused" };
};

export type SavedLoginLookup = Readonly<{
  status: "checking" | "found" | "none";
  login: SavedLogin | null;
}>;

const NO_SAVED_LOGIN: SavedLoginLookup = { status: "none", login: null };
const CHECKING_SAVED_LOGIN: SavedLoginLookup = { status: "checking", login: null };

export const useSavedLogin = (ask: UserAsk, enabled: boolean): SavedLoginLookup => {
  const version = useSavedValuesVersion();
  const [lookup, setLookup] = useState<SavedLoginLookup>(
    enabled ? CHECKING_SAVED_LOGIN : NO_SAVED_LOGIN,
  );
  // A network fetch may stall. This grace period belongs to the card (keyed by ask and
  // revision), not the query: a refresh must not restart the clock or hide typed fields.
  useEffect(() => {
    if (lookup.status !== "checking") return;
    const timer = setTimeout(() => {
      setLookup((old) => old.status === "checking" ? NO_SAVED_LOGIN : old);
    }, 1_500);
    return () => clearTimeout(timer);
  }, [lookup.status]);
  const askRef = useRef(ask);
  askRef.current = ask;
  useEffect(() => {
    if (!enabled) {
      setLookup(NO_SAVED_LOGIN);
      return;
    }
    let cancelled = false;
    findSavedLogin(askRef.current)
      .then((login) => {
        if (cancelled) return;
        setLookup((old) => {
          if (!login) return NO_SAVED_LOGIN;
          const prev = old.login;
          if (prev?.current() && prev.label === login.label &&
              Object.keys(prev.fills).length === Object.keys(login.fills).length &&
              Object.entries(prev.fills).every(([id, value]) => login.fills[id] === value)) return old;
          return { status: "found", login };
        });
      })
      .catch(() => {
        if (!cancelled) setLookup(NO_SAVED_LOGIN);
      });
    return () => {
      cancelled = true;
    };
  }, [ask.askId, ask.revision, enabled, version]);
  return lookup;
};
