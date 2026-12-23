import { deviceKeyNotesMissing, eraseDeviceKeysOfAccount, noteDeviceKeyAccount } from "../../devices/device-key-accounts.js";
import { EXPO_PUSH_ENDPOINT, expoPushEnabled, expoPushHeaders } from "../../push-expo.js";
import type {
  ActivityNotificationKind,
  DeviceCalls,
} from "@stella/contracts/backend/devices";
import { sha256Hex, type PairingHmacKey } from "@stella/contracts/turn-plane/pairing-proof";
import { DEVICE_REQUEST_CLOUD_ASKER, deviceRequesterLabel } from "@stella/contracts/turn-plane/device-requests";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import {
  CLOUD_CAPABILITIES,
  knownExecutionCapabilities,
  PLACEMENT_PROTOCOL,
  type DeviceRemoteExecution,
  type DevicesResponse,
} from "@stella/contracts/turn-plane/placement";
import { deviceDestination, presenceState, type PresenceRow } from "../../owner-gate/presence.js";
import { array, boolean, empty, literal, nullable, number, object, optional, string } from "../args.js";
import { deviceWaitScheduled, moveDeviceWait } from "../device-wait.js";
import { RpcError } from "../errors.js";
import { freeComputerStanding } from "./billing.js";
import { deviceKeyHashOfRegisteredKey, settleFreeComputer } from "./free-computer.js";
import { log } from "../../build-session/shared/keys.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerCaller, OwnerContext, OwnerDbReader, OwnerDomain, OwnerPurgeMode } from "../registry.js";

const MAX_DEVICES = 64;
const MAX_SUCCESSION_HOPS = 8;
const MAX_TOKENS = 25;
const PAIR_SECRET_LENGTH = 48;
const PAIR_SECRET_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const PUSH_QUIET_MS = 60_000;
export const DEVICES_PUSH_DIGEST_JOB = "devices.pushDigest";

export const DEVICES_MIGRATION = {
  id: "devices.1-registry",
  statements: [
    `CREATE TABLE devices (
       device_id TEXT PRIMARY KEY,
       public_key TEXT,
       name TEXT,
       platform TEXT,
       remote_execution_enabled INTEGER NOT NULL,
       capabilities TEXT NOT NULL,
       registered_at INTEGER,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE device_successors (
       previous_device_id TEXT PRIMARY KEY,
       device_id TEXT NOT NULL,
       rotated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE paired_phones (
       desktop_device_id TEXT NOT NULL,
       mobile_device_id TEXT NOT NULL,
       pair_secret_hash TEXT NOT NULL,
       display_name TEXT,
       platform TEXT,
       approved_at INTEGER NOT NULL,
       last_seen_at INTEGER NOT NULL,
       revoked_at INTEGER,
       PRIMARY KEY (desktop_device_id, mobile_device_id)
     )`,
    `CREATE TABLE pairing_codes (
       code TEXT PRIMARY KEY,
       desktop_device_id TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       used_at INTEGER
     )`,
    `CREATE TABLE connect_intents (
       intent_id TEXT PRIMARY KEY,
       desktop_device_id TEXT NOT NULL,
       mobile_device_id TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       acknowledged_at INTEGER,
       UNIQUE (desktop_device_id, mobile_device_id)
     )`,
    `CREATE TABLE bridge_registrations (
       device_id TEXT PRIMARY KEY,
       base_urls TEXT NOT NULL,
       platform TEXT,
       desktop_public_key TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE bridge_sessions (
       session_id TEXT PRIMARY KEY,
       desktop_device_id TEXT NOT NULL,
       mobile_device_id TEXT NOT NULL,
       secret_hash TEXT NOT NULL,
       desktop_challenge TEXT NOT NULL,
       desktop_public_key TEXT NOT NULL,
       mobile_public_key TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       last_seen_at INTEGER NOT NULL
     )`,
    `CREATE TABLE push_tokens (
       token TEXT PRIMARY KEY,
       mobile_device_id TEXT NOT NULL,
       platform TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE tunnels (
       device_id TEXT PRIMARY KEY,
       tunnel_name TEXT NOT NULL,
       hostname TEXT NOT NULL,
       state TEXT NOT NULL,
       lease_expires_at INTEGER,
       tunnel_id TEXT,
       tunnel_token TEXT,
       dns_record_id TEXT,
       created_at INTEGER NOT NULL,
       last_used_at INTEGER NOT NULL
     )`,
  ],
};

export const DEVICES_REMOTE_EXECUTION_MIGRATION = {
  id: "devices.2-remote-execution-consent",
  statements: [
    `ALTER TABLE devices ADD COLUMN remote_execution_state TEXT NOT NULL DEFAULT 'unconfigured'`,
    `ALTER TABLE devices ADD COLUMN remote_execution_asked_at INTEGER`,
    `UPDATE devices SET remote_execution_state = 'enabled' WHERE remote_execution_enabled = 1`,
  ],
};

export const DEVICES_DROP_PHONE_BRIDGE_MIGRATION = {
  id: "devices.3-drop-phone-bridge",
  statements: [
    `DROP TABLE IF EXISTS connect_intents`,
    `DROP TABLE IF EXISTS bridge_registrations`,
    `DROP TABLE IF EXISTS bridge_sessions`,
    `DROP TABLE IF EXISTS tunnels`,
  ],
};

export const DEVICES_PUSH_DIGEST_MIGRATION = {
  id: "devices.4-push-digest",
  statements: [
    `CREATE TABLE push_digest (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       last_sent_at INTEGER NOT NULL,
       last_finish_at INTEGER NOT NULL,
       completed INTEGER NOT NULL,
       failed INTEGER NOT NULL
     )`,
  ],
};

export const DEVICES_PUSH_TOKEN_SESSION_MIGRATION = {
  id: "devices.5-push-token-session",
  statements: [
    `ALTER TABLE push_tokens ADD COLUMN session_id TEXT`,
    `DELETE FROM push_tokens`,
  ],
};

export const DEVICES_DROP_PAIRING_CODES_MIGRATION = {
  id: "devices.6-drop-pairing-codes",
  statements: [
    `DROP TABLE IF EXISTS pairing_codes`,
    `DELETE FROM owner_jobs WHERE kind = 'devices.sweep'`,
  ],
};

export const DEVICES_PUSH_CAPABILITIES_MIGRATION = {
  id: "devices.7-push-capabilities",
  statements: [
    `ALTER TABLE push_tokens ADD COLUMN capabilities TEXT`,
    `ALTER TABLE push_digest ADD COLUMN titles TEXT`,
  ],
};

export const DEVICES_BRAIN_HOME_MIGRATION = {
  id: "devices.8-brain-home",
  statements: [`ALTER TABLE devices ADD COLUMN brain_home INTEGER NOT NULL DEFAULT 0`],
};

export const DEVICES_SELECTED_AT_MIGRATION = {
  id: "devices.10-selected-at",
  statements: [`ALTER TABLE devices ADD COLUMN selected_at INTEGER`],
};

export const DEVICES_SIGN_IN_ALERTS_MIGRATION = {
  id: "devices.9-sign-in-alerts",
  statements: [
    `CREATE TABLE sign_in_alerts (
       device_id TEXT NOT NULL,
       provider TEXT NOT NULL,
       sent_at INTEGER NOT NULL,
       PRIMARY KEY (device_id, provider)
     )`,
  ],
};

/** Devices this account is noted for in D1 (devices/device-key-accounts.ts). */
export const DEVICES_KEYS_NOTED_MIGRATION = {
  id: "devices.11-keys-noted",
  statements: ["CREATE TABLE device_keys_noted (device_key_hash TEXT PRIMARY KEY) WITHOUT ROWID"],
};

type DeviceRow = {
  device_id: string;
  public_key: string | null;
  name: string | null;
  platform: string | null;
  brain_home?: number;
  selected_at?: number | null;
  remote_execution_enabled: number;
  remote_execution_state: string;
  remote_execution_asked_at: number | null;
  capabilities: string;
  registered_at: number | null;
  updated_at: number;
};

type PairedPhoneRow = {
  desktop_device_id: string;
  mobile_device_id: string;
  pair_secret_hash: string;
  display_name: string | null;
  platform: string | null;
  approved_at: number;
  last_seen_at: number;
  revoked_at: number | null;
};

const randomFrom = (alphabet: string, length: number): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join("");
};

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const optionalText = (value: unknown, max: number): string | undefined => text(value, max) || undefined;

export const resolveCurrentDeviceId = (db: OwnerDbReader, deviceId: string): string => {
  let current = deviceId;
  const seen = new Set([current]);
  for (let hop = 0; hop < MAX_SUCCESSION_HOPS; hop++) {
    const next = db.one<{ device_id: string }>(
      "SELECT device_id FROM device_successors WHERE previous_device_id = ?",
      current,
    )?.device_id;
    if (!next || seen.has(next)) return current;
    seen.add(next);
    current = next;
  }
  return current;
};

const requireAccountCaller = (caller: OwnerCaller | null): OwnerCaller => {
  if (!caller) {
    throw new RpcError("FORBIDDEN", "Sign in with an account to use this.");
  }
  return caller;
};

const identity = async (
  ctx: OwnerContext,
  args: DeviceCalls["devices.identity"]["args"],
): Promise<DeviceCalls["devices.identity"]["result"]> => {
  const snapshot = await ctx.host.snapshot();
  const requested = args.deviceId?.trim();
  const builderOrigin = ctx.env.CLOUD_BUILDER_PUBLIC_URL?.trim().replace(/\/+$/, "");
  return {
    ownerId: ctx.ownerId,
    ownerGeneration: snapshot.ownerGeneration,
    ...(requested ? { deviceId: resolveCurrentDeviceId(ctx.db, requested) } : {}),
    ...(builderOrigin ? { builderOrigin } : {}),
  };
};

const DEVICE_KEY_NOTE_JOB = "devices.noteKey";
const DEVICE_KEY_NOTE_WITHOUT_TABLE_MS = 6 * 60 * 60_000;

const noteDeviceKeyLater = (ctx: OwnerContext, deviceKeyHash: string, at: number): void => {
  ctx.jobs.schedule(DEVICE_KEY_NOTE_JOB, at, { deviceKeyHash }, { id: `devkey:${deviceKeyHash}` });
};

const logNoteFailed = (error: unknown): void =>
  log("error", "device_key_note_failed", { message: (error instanceof Error ? error.message : String(error)).slice(0, 200) });

/**
 * This account uses the device. Noted once per device and account, as a job: it is retried until it is in, so no account
 * goes unnoted. Signing in never waits on it or fails with it.
 */
export const noteDeviceKey = (ctx: OwnerContext, deviceKeyHash: string): void => {
  try {
    if (
      !ctx.env.DB ||
      ctx.db.one("SELECT 1 AS found FROM device_keys_noted WHERE device_key_hash = ?", deviceKeyHash) ||
      ctx.db.one("SELECT 1 AS found FROM owner_jobs WHERE id = ?", `devkey:${deviceKeyHash}`)
    ) {
      return;
    }
    noteDeviceKeyLater(ctx, deviceKeyHash, ctx.now);
  } catch (error) {
    logNoteFailed(error);
  }
};

export const noteRegisteredDeviceKey = async (ctx: OwnerContext, devicePublicKey: string): Promise<void> => {
  try {
    const hash = await deviceKeyHashOfRegisteredKey(devicePublicKey);
    if (hash) noteDeviceKey(ctx, hash);
  } catch (error) {
    logNoteFailed(error);
  }
};

const runDeviceKeyNote = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { deviceKeyHash } = payload as { deviceKeyHash: string };
  if (!ctx.env.DB) return;
  try {
    await noteDeviceKeyAccount(ctx.env.DB, ctx.ownerId, deviceKeyHash, ctx.now);
  } catch (error) {
    if (!deviceKeyNotesMissing(error)) throw error;
    noteDeviceKeyLater(ctx, deviceKeyHash, ctx.now + DEVICE_KEY_NOTE_WITHOUT_TABLE_MS);
    return;
  }
  ctx.db.run("INSERT OR IGNORE INTO device_keys_noted (device_key_hash) VALUES (?)", deviceKeyHash);
};
const purgeDevices = async (ctx: OwnerContext, mode: OwnerPurgeMode): Promise<{ pending: boolean }> => {
  // "Delete data" leaves the person signed in on their devices.
  if (mode !== "delete" || !ctx.env.DB) return { pending: false };
  const keys = ctx.db.all<{ public_key: string }>("SELECT public_key FROM devices WHERE public_key IS NOT NULL");
  const hashes = await Promise.all(keys.map(({ public_key }) => deviceKeyHashOfRegisteredKey(public_key)));
  await eraseDeviceKeysOfAccount(ctx.env.DB, ctx.ownerId, hashes.filter((hash) => hash !== undefined));
  return { pending: false };
};

const settleRegisteredComputer = async (ctx: OwnerContext, devicePublicKey: string): Promise<void> => {
  try {
    const hash = await deviceKeyHashOfRegisteredKey(devicePublicKey);
    if (!hash) return;
    noteDeviceKey(ctx, hash);
    await settleFreeComputer(ctx, {
      deviceKeyHash: hash,
      standing: freeComputerStanding(ctx),
      final: false,
      source: "register",
    });
  } catch (error) {
    log("error", "free_computer_settle_failed", {
      ownerId: ctx.ownerId,
      source: "register",
      message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    });
  }
};

const register = async (
  ctx: OwnerContext,
  args: DeviceCalls["devices.register"]["args"],
): Promise<DeviceCalls["devices.register"]["result"]> => {
  const snapshot = await ctx.host.snapshot();
  const capabilities = JSON.stringify(knownExecutionCapabilities(args.capabilities ?? []).sort());
  const existing = ctx.db.one<DeviceRow>("SELECT * FROM devices WHERE device_id = ?", args.deviceId);
  if (!existing) {
    const count = ctx.db.one<{ count: number }>("SELECT COUNT(*) AS count FROM devices")?.count ?? 0;
    if (count >= MAX_DEVICES) {
      throw new RpcError("RATE_LIMITED", "This account has registered too many devices.");
    }
    ctx.db.run(
      `INSERT INTO devices (device_id, public_key, name, platform, remote_execution_enabled,
         remote_execution_state, capabilities, registered_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 'unconfigured', ?, ?, ?)`,
      args.deviceId,
      args.devicePublicKey,
      args.deviceName ?? null,
      args.platform ?? null,
      capabilities,
      ctx.now,
      ctx.now,
    );
    await settleRegisteredComputer(ctx, args.devicePublicKey);
    return {
      deviceId: args.deviceId,
      ownerGeneration: snapshot.ownerGeneration,
      remoteExecutionEnabled: false,
      remoteExecution: "unconfigured",
    };
  }
  if (existing.public_key && existing.public_key !== args.devicePublicKey) {
    throw new RpcError("CONFLICT", "This device id is registered to a different device key.");
  }
  ctx.db.run(
    `UPDATE devices SET public_key = ?, name = COALESCE(?, name), platform = COALESCE(?, platform),
       capabilities = ?, registered_at = ?, updated_at = ? WHERE device_id = ?`,
    args.devicePublicKey,
    args.deviceName ?? null,
    args.platform ?? null,
    capabilities,
    ctx.now,
    ctx.now,
    args.deviceId,
  );
  await settleRegisteredComputer(ctx, args.devicePublicKey);
  return {
    deviceId: args.deviceId,
    ownerGeneration: snapshot.ownerGeneration,
    remoteExecutionEnabled: remoteExecutionOf(existing) === "enabled",
    remoteExecution: remoteExecutionOf(existing),
  };
};

const remoteExecutionOf = (row: Pick<DeviceRow, "remote_execution_state">): DeviceRemoteExecution => {
  const state = row.remote_execution_state;
  return state === "asking" || state === "enabled" || state === "declined" ? state : "unconfigured";
};

const writeRemoteExecution = (
  ctx: OwnerContext,
  deviceId: string,
  state: DeviceRemoteExecution,
  askedAt: number | null,
): void => {
  ctx.db.run(
    `UPDATE devices SET remote_execution_state = ?, remote_execution_enabled = ?,
       remote_execution_asked_at = ?, updated_at = ? WHERE device_id = ?`,
    state,
    state === "enabled" ? 1 : 0,
    askedAt,
    ctx.now,
    deviceId,
  );
};

const requireDevice = (ctx: OwnerContext, deviceId: string): DeviceRow => {
  const row = ctx.db.one<DeviceRow>(
    "SELECT * FROM devices WHERE device_id = ?",
    resolveCurrentDeviceId(ctx.db, deviceId),
  );
  if (!row) throw new RpcError("NOT_FOUND", "That device is not signed in to this account.");
  return row;
};

const answerRemoteExecution = (
  ctx: OwnerContext,
  args: DeviceCalls["devices.setRemoteExecution"]["args"],
): DeviceCalls["devices.setRemoteExecution"]["result"] => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "devices.setRemoteExecution", { count: 60, windowMs: 60_000 }, "Too many device permission changes. Please wait a minute and try again.");
  const row = requireDevice(ctx, args.deviceId);
  const before = remoteExecutionOf(row);
  const after: DeviceRemoteExecution = args.enabled ? "enabled" : "declined";
  if (before === after) {
    return { deviceId: row.device_id, remoteExecution: before, changed: false };
  }
  writeRemoteExecution(ctx, row.device_id, after, null);
  return { deviceId: row.device_id, remoteExecution: after, changed: true };
};

const setRemoteExecution = (
  ctx: OwnerContext,
  args: DeviceCalls["devices.setRemoteExecution"]["args"],
): DeviceCalls["devices.setRemoteExecution"]["result"] => {
  if (!args.enabled) return answerRemoteExecution(ctx, args);
  enforceOwnerRateLimit(ctx.db, ctx.now, "devices.setRemoteExecution", { count: 60, windowMs: 60_000 }, "Too many device permission changes. Please wait a minute and try again.");
  const row = requireDevice(ctx, args.deviceId);
  const before = remoteExecutionOf(row);
  if (before === "enabled") {
    return { deviceId: row.device_id, remoteExecution: before, changed: false };
  }
  writeRemoteExecution(ctx, row.device_id, "asking", ctx.now);
  ctx.host.askDeviceConsent({ deviceId: row.device_id, requestedAt: ctx.now });
  return { deviceId: row.device_id, remoteExecution: "asking", changed: before !== "asking" };
};

const setBrainHome = (
  ctx: OwnerContext,
  args: DeviceCalls["devices.setBrainHome"]["args"],
): DeviceCalls["devices.setBrainHome"]["result"] => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "devices.setBrainHome", { count: 60, windowMs: 60_000 }, "Too many changes to where Stella runs. Please wait a minute and try again.");
  const deviceId = args.deviceId === null ? null : requireDevice(ctx, args.deviceId).device_id;
  ctx.db.run(
    "UPDATE devices SET brain_home = CASE WHEN device_id = ? THEN 1 ELSE 0 END, selected_at = CASE WHEN device_id = ? THEN ? ELSE COALESCE(selected_at, 1) END, updated_at = ? WHERE brain_home = 1 OR device_id = ?",
    deviceId,
    deviceId,
    ctx.now,
    ctx.now,
    deviceId,
  );
  return { deviceId };
};

const requestRemoteExecution = (
  ctx: OwnerContext,
  args: DeviceCalls["devices.requestRemoteExecution"]["args"],
): DeviceCalls["devices.requestRemoteExecution"]["result"] => {
  const row = requireDevice(ctx, args.deviceId);
  const before = remoteExecutionOf(row);
  if (before === "enabled") {
    return { deviceId: row.device_id, remoteExecution: before };
  }
  writeRemoteExecution(ctx, row.device_id, "asking", ctx.now);
  return { deviceId: row.device_id, remoteExecution: "asking" };
};

const adoptSuccession = (
  ctx: OwnerContext,
  args: DeviceCalls["devices.adoptSuccession"]["args"],
): DeviceCalls["devices.adoptSuccession"]["result"] => {
  if (args.previousDeviceId === args.deviceId) {
    throw new RpcError("BAD_REQUEST", "previousDeviceId and deviceId must differ.");
  }
  enforceOwnerRateLimit(ctx.db, ctx.now, "devices.succession", { count: 10, windowMs: 60_000 }, "Too many device identity rotations. Please wait and try again.");
  const existing = ctx.db.one<{ device_id: string }>(
    "SELECT device_id FROM device_successors WHERE previous_device_id = ?",
    args.previousDeviceId,
  );
  if (existing && existing.device_id !== args.deviceId) {
    throw new RpcError("CONFLICT", "This device id has already been succeeded.");
  }
  const successor = ctx.db.one<DeviceRow>(
    "SELECT * FROM devices WHERE device_id = ? AND public_key IS NOT NULL",
    args.deviceId,
  );
  if (!successor) {
    throw new RpcError("UNAVAILABLE", "This device hasn't registered yet; claim its predecessor once it has.", {
      retryable: true,
      reason: "successor_unregistered",
    });
  }
  const phones = ctx.db.all<{ mobile_device_id: string }>(
    "SELECT mobile_device_id FROM paired_phones WHERE desktop_device_id = ?",
    args.previousDeviceId,
  );
  let migratedPairings = 0;
  for (const phone of phones) {
    const already = ctx.db.one(
      "SELECT 1 AS present FROM paired_phones WHERE desktop_device_id = ? AND mobile_device_id = ?",
      args.deviceId,
      phone.mobile_device_id,
    );
    if (already) {
      ctx.db.run(
        "DELETE FROM paired_phones WHERE desktop_device_id = ? AND mobile_device_id = ?",
        args.previousDeviceId,
        phone.mobile_device_id,
      );
      continue;
    }
    ctx.db.run(
      "UPDATE paired_phones SET desktop_device_id = ? WHERE desktop_device_id = ? AND mobile_device_id = ?",
      args.deviceId,
      args.previousDeviceId,
      phone.mobile_device_id,
    );
    migratedPairings += 1;
  }
  const retired = ctx.db.one<DeviceRow>(
    "SELECT * FROM devices WHERE device_id = ?",
    args.previousDeviceId,
  );
  const inherited = retired ? remoteExecutionOf(retired) : "unconfigured";
  const migratedRemoteExecution = inherited !== "unconfigured" && remoteExecutionOf(successor) === "unconfigured";
  if (migratedRemoteExecution && inherited === "declined") {
    writeRemoteExecution(ctx, args.deviceId, "declined", null);
  } else if (migratedRemoteExecution) {
    writeRemoteExecution(ctx, args.deviceId, "asking", ctx.now);
    ctx.host.askDeviceConsent({ deviceId: args.deviceId, requestedAt: ctx.now });
  }
  if (retired?.brain_home === 1) {
    ctx.db.run("UPDATE devices SET brain_home = CASE WHEN device_id = ? THEN 1 ELSE 0 END", args.deviceId);
  }
  if (retired?.selected_at) {
    ctx.db.run("UPDATE devices SET selected_at = MAX(COALESCE(selected_at, 0), ?) WHERE device_id = ?", retired.selected_at, args.deviceId);
  }
  if (deviceWaitScheduled(ctx.db, args.previousDeviceId)) moveDeviceWait(ctx, args.previousDeviceId, args.deviceId);
  if (!existing) {
    ctx.db.run(
      "INSERT INTO device_successors (previous_device_id, device_id, rotated_at) VALUES (?, ?, ?)",
      args.previousDeviceId,
      args.deviceId,
      ctx.now,
    );
  }
  return {
    ok: true,
    migratedPairings,
    migratedRemoteExecution,
  };
};

const deviceRegistrationFromRow = (row: DeviceRow): NonNullable<OwnerSnapshot["devices"]>[number] => {
  const capabilities = knownExecutionCapabilities(JSON.parse(row.capabilities) as string[]);
  const remoteExecution = remoteExecutionOf(row);
  return {
    deviceId: row.device_id,
    publicKey: row.public_key!,
    remoteExecutionEnabled: remoteExecution === "enabled",
    remoteExecution,
    ...(row.remote_execution_asked_at
      ? { remoteExecutionAskedAt: row.remote_execution_asked_at }
      : {}),
    ...(row.brain_home === 1 ? { brainHome: true as const } : {}),
    ...(row.selected_at ? { selectedAt: row.selected_at } : {}),
    ...(row.name?.trim() ? { label: row.name.trim() } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
  };
};

export const readDeviceRegistration = (
  db: OwnerDbReader,
  deviceId: string,
): NonNullable<OwnerSnapshot["devices"]>[number] | null => {
  const row = db.one<DeviceRow>(
    "SELECT * FROM devices WHERE device_id = ? AND public_key IS NOT NULL",
    deviceId,
  );
  return row ? deviceRegistrationFromRow(row) : null;
};

export const snapshotDevices = (
  db: OwnerDbReader,
): Pick<OwnerSnapshot, "devices" | "pairedDevices"> => ({
  devices: db
    .all<DeviceRow>("SELECT * FROM devices WHERE public_key IS NOT NULL ORDER BY device_id")
    .map(deviceRegistrationFromRow),
  pairedDevices: db
    .all<PairedPhoneRow>("SELECT * FROM paired_phones WHERE revoked_at IS NULL")
    .map((row) => ({
      mobileDeviceId: row.mobile_device_id,
      desktopDeviceId: row.desktop_device_id,
      pairingKey: row.pair_secret_hash as PairingHmacKey,
    })),
});

const devicesList = (db: OwnerDbReader, now: number): DevicesResponse => {
  const presence = new Map(
    db
      .all<PresenceRow>(
        `SELECT * FROM device_presence`,
      )
      .map((row) => [row.device_id, presenceState(row)] as const),
  );
  return {
    protocol: PLACEMENT_PROTOCOL,
    devices: (snapshotDevices(db).devices ?? []).map((device) => {
      const destination = deviceDestination(device, presence.get(device.deviceId), now);
      if (!destination.online || destination.reconnecting) return destination;
      const { lastSeenAt: _lastSeenAt, ...rest } = destination;
      return rest;
    }),
    cloud: { capabilities: [...CLOUD_CAPABILITIES] },
  };
};

const grantPhoneAccess = async (
  ctx: OwnerContext,
  input: {
    desktopDeviceId: string;
    mobileDeviceId: string;
    displayName?: string;
    platform?: string;
  },
) => {
  const pairSecret = randomFrom(PAIR_SECRET_ALPHABET, PAIR_SECRET_LENGTH);
  const pairSecretHash = await sha256Hex(pairSecret);
  ctx.db.run(
    `INSERT INTO paired_phones (desktop_device_id, mobile_device_id, pair_secret_hash, display_name, platform, approved_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (desktop_device_id, mobile_device_id) DO UPDATE SET
       pair_secret_hash = excluded.pair_secret_hash,
       display_name = COALESCE(excluded.display_name, paired_phones.display_name),
       platform = COALESCE(excluded.platform, paired_phones.platform),
       last_seen_at = excluded.last_seen_at,
       revoked_at = NULL`,
    input.desktopDeviceId,
    input.mobileDeviceId,
    pairSecretHash,
    input.displayName ?? null,
    input.platform ?? null,
    ctx.now,
    ctx.now,
  );
  return { desktopDeviceId: input.desktopDeviceId, approvedAt: ctx.now, pairSecret };
};

const attachPhone = async (
  ctx: OwnerContext,
  input: {
    desktopDeviceId: string;
    mobileDeviceId: string;
    displayName?: string;
    platform?: string;
  },
) => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "phone.attach", { count: 30, windowMs: 60_000 }, "Too many connection attempts. Please wait a minute and try again.");
  const desktopDeviceId = resolveCurrentDeviceId(ctx.db, input.desktopDeviceId);
  const desktop = ctx.db.one<{ device_id: string }>(
    "SELECT device_id FROM devices WHERE device_id = ? AND public_key IS NOT NULL",
    desktopDeviceId,
  );
  if (!desktop) {
    throw new RpcError("NOT_FOUND", "That computer is not signed in to this account.");
  }
  return await grantPhoneAccess(ctx, { ...input, desktopDeviceId });
};

const ACTIVITY_COPY: Record<ActivityNotificationKind, { title: string; body: string }> = {
  started: { title: "Stella is working", body: "Stella started on your desktop." },
  completed: { title: "Stella finished", body: "Stella finished on your desktop." },
  failed: { title: "Stella needs attention", body: "Stella could not finish on your desktop." },
};

const MAX_ACTIVITY_TITLE = 120;
const MAX_DIGEST_TITLES = 12;

type ActivityTitle = { kind: "completed" | "failed"; title: string };

const cleanActivityTitle = (value: string | undefined): string => {
  const trimmed = (value ?? "").trim().replace(/\s+/g, " ");
  return trimmed.length <= MAX_ACTIVITY_TITLE
    ? trimmed
    : `${trimmed.slice(0, MAX_ACTIVITY_TITLE - 1).trimEnd()}…`;
};

const activityCopy = (
  kind: ActivityNotificationKind,
  title: string,
): { title: string; body: string } => {
  if (!title) return ACTIVITY_COPY[kind];
  if (kind === "started") {
    return { title: `Started: ${title}`, body: "Stella is working on this on your computer." };
  }
  if (kind === "completed") {
    return { title: `Done: ${title}`, body: "Open Stella to see the result." };
  }
  return { title: `Couldn't finish: ${title}`, body: "Open Stella to see what happened." };
};

const listTitles = (titles: readonly string[]): string => {
  if (titles.length <= 1) return titles[0] ?? "";
  if (titles.length === 2) return `${titles[0]} and ${titles[1]}`;
  if (titles.length === 3) return `${titles[0]}, ${titles[1]} and ${titles[2]}`;
  return `${titles[0]}, ${titles[1]} and ${titles.length - 2} more`;
};

export const PUSH_TOKEN_CAPABILITY_LIMIT = 16;

const registerPushToken = (
  ctx: OwnerContext,
  input: {
    token: string;
    mobileDeviceId: string;
    sessionId: string;
    platform?: string;
    capabilities?: readonly string[];
  },
) => {
  ctx.db.run(
    `INSERT INTO push_tokens (token, mobile_device_id, session_id, platform, capabilities, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (token) DO UPDATE SET mobile_device_id = excluded.mobile_device_id,
       session_id = excluded.session_id,
       platform = COALESCE(excluded.platform, push_tokens.platform),
       capabilities = excluded.capabilities, updated_at = excluded.updated_at`,
    input.token,
    input.mobileDeviceId,
    input.sessionId,
    input.platform ?? null,
    input.capabilities && input.capabilities.length > 0
      ? JSON.stringify(input.capabilities)
      : null,
    ctx.now,
  );
  ctx.db.run(
    "DELETE FROM push_tokens WHERE (mobile_device_id = ? OR session_id = ?) AND token != ?",
    input.mobileDeviceId,
    input.sessionId,
    input.token,
  );
  ctx.db.run(
    "DELETE FROM push_tokens WHERE token NOT IN (SELECT token FROM push_tokens WHERE session_id IS NOT NULL ORDER BY updated_at DESC LIMIT ?)",
    MAX_TOKENS,
  );
};

const forgetSessionPushTokens = (ctx: OwnerContext, sessionId: string): void => {
  ctx.db.run("DELETE FROM push_tokens WHERE session_id = ?", sessionId);
};

const forgetAllPushTokens = (ctx: OwnerContext): void => {
  ctx.db.run("DELETE FROM push_tokens");
};

export type LivePushToken = {
  token: string;
  platform: string | null;
  capabilities: readonly string[];
};

const parseCapabilities = (raw: string | null): readonly string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
};

export const livePushTokens = (ctx: OwnerContext): LivePushToken[] =>
  ctx.db
    .all<{ token: string; platform: string | null; capabilities: string | null }>(
      "SELECT token, platform, capabilities FROM push_tokens WHERE session_id IS NOT NULL ORDER BY updated_at DESC LIMIT ?",
      MAX_TOKENS,
    )
    .map((row) => ({
      token: row.token,
      platform: row.platform,
      capabilities: parseCapabilities(row.capabilities),
    }));

type PushDigest = {
  last_sent_at: number;
  last_finish_at: number;
  completed: number;
  failed: number;
  titles: readonly ActivityTitle[];
};

const parseDigestTitles = (raw: string | null | undefined): ActivityTitle[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is ActivityTitle =>
        !!entry &&
        typeof entry === "object" &&
        ((entry as ActivityTitle).kind === "completed" || (entry as ActivityTitle).kind === "failed") &&
        typeof (entry as ActivityTitle).title === "string",
    );
  } catch {
    return [];
  }
};

const readDigest = (ctx: OwnerContext): PushDigest => {
  const row = ctx.db.one<Omit<PushDigest, "titles"> & { titles: string | null }>(
    "SELECT last_sent_at, last_finish_at, completed, failed, titles FROM push_digest WHERE id = 1",
  );
  if (!row) return { last_sent_at: 0, last_finish_at: 0, completed: 0, failed: 0, titles: [] };
  return { ...row, titles: parseDigestTitles(row.titles) };
};

const writeDigest = (ctx: OwnerContext, digest: PushDigest): void => {
  ctx.db.run(
    `INSERT INTO push_digest (id, last_sent_at, last_finish_at, completed, failed, titles) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET last_sent_at = excluded.last_sent_at, last_finish_at = excluded.last_finish_at,
       completed = excluded.completed, failed = excluded.failed, titles = excluded.titles`,
    digest.last_sent_at,
    digest.last_finish_at,
    digest.completed,
    digest.failed,
    digest.titles.length > 0 ? JSON.stringify(digest.titles.slice(-MAX_DIGEST_TITLES)) : null,
  );
};

const taskCount = (count: number): string => `${count} ${count === 1 ? "task" : "tasks"}`;

export const digestCopy = ({ completed, failed, titles }: Pick<PushDigest, "completed" | "failed" | "titles">): { title: string; body: string } => {
  const done = titles.filter((entry) => entry.kind === "completed").map((entry) => entry.title);
  const stuck = titles.filter((entry) => entry.kind === "failed").map((entry) => entry.title);
  if (completed + failed === 1) {
    const kind = failed ? "failed" : "completed";
    return activityCopy(kind, (kind === "failed" ? stuck : done)[0] ?? "");
  }
  const named = [
    done.length === completed && done.length > 0 ? `Done: ${listTitles(done)}.` : "",
    stuck.length === failed && stuck.length > 0 ? `Couldn't finish: ${listTitles(stuck)}.` : "",
  ].filter(Boolean);
  if (failed === 0) {
    return {
      title: `Stella finished ${taskCount(completed)}`,
      body: named.length > 0 ? named.join(" ") : `${taskCount(completed)} finished. Open Stella to see the results.`,
    };
  }
  return {
    title: "Stella needs attention",
    body: named.length === (completed > 0 ? 2 : 1)
      ? named.join(" ")
      : completed === 0
        ? `${taskCount(failed)} could not finish.`
        : `${taskCount(completed)} finished, ${failed} could not finish.`,
  };
};

const activityCollapseId = (taskId: string | undefined): string =>
  taskId ? `agent_activity:${taskId}`.slice(0, 64) : "agent_activity";

const notifyActivity = async (
  ctx: OwnerContext,
  args: DeviceCalls["phone.notifyActivity"]["args"],
): Promise<null> => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "phone.notifyActivity", { count: 30, windowMs: 60_000 }, "Slow down a moment and try again.");
  const { kind } = args;
  const title = cleanActivityTitle(args.title);
  const collapseId = activityCollapseId(args.taskId);
  const digest = readDigest(ctx);
  if (kind === "started") {
    if (ctx.now - digest.last_sent_at < PUSH_QUIET_MS) return null;
    writeDigest(ctx, { ...digest, last_sent_at: ctx.now });
    return sendPush(ctx, activityCopy("started", title), collapseId);
  }
  if (digest.completed + digest.failed === 0 && ctx.now - digest.last_finish_at >= PUSH_QUIET_MS) {
    writeDigest(ctx, { ...digest, last_sent_at: ctx.now, last_finish_at: ctx.now, titles: [] });
    return sendPush(ctx, activityCopy(kind, title), collapseId);
  }
  writeDigest(ctx, {
    ...digest,
    completed: digest.completed + (kind === "completed" ? 1 : 0),
    failed: digest.failed + (kind === "failed" ? 1 : 0),
    titles: title ? [...digest.titles, { kind, title }] : digest.titles,
  });
  ctx.jobs.schedule(DEVICES_PUSH_DIGEST_JOB, digest.last_finish_at + PUSH_QUIET_MS, null, { id: DEVICES_PUSH_DIGEST_JOB });
  return null;
};

const flushDigest = async (ctx: OwnerContext): Promise<void> => {
  const digest = readDigest(ctx);
  if (digest.completed + digest.failed === 0) return;
  writeDigest(ctx, { last_sent_at: ctx.now, last_finish_at: ctx.now, completed: 0, failed: 0, titles: [] });
  await sendPush(ctx, digestCopy(digest), "agent_activity:digest");
};

const SIGN_IN_ALERT_HOLD_MS = 12 * 60 * 60_000;
const SIGN_IN_PROVIDER_NAMES = { claude: "Claude", chatgpt: "ChatGPT" } as const;

export const signInAlertCopy = (args: {
  provider: keyof typeof SIGN_IN_PROVIDER_NAMES;
  computer: string;
  tasks: number;
  reply: boolean;
}): { title: string; body: string } => {
  const provider = SIGN_IN_PROVIDER_NAMES[args.provider];
  const what =
    args.tasks > 0
      ? `${taskCount(args.tasks)} ${args.tasks === 1 ? "is" : "are"} waiting${args.reply ? ", and so is Stella's reply" : ""}`
      : args.reply
        ? "Stella's reply is waiting"
        : "Work there is waiting";
  return {
    title: `Sign in to ${provider} on ${args.computer}`,
    body: `${what}. It carries on by itself once you sign in to ${provider} there.`,
  };
};

const notifySignIn = async (
  ctx: OwnerContext,
  args: DeviceCalls["phone.notifySignIn"]["args"],
): Promise<DeviceCalls["phone.notifySignIn"]["result"]> => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "phone.notifySignIn", { count: 20, windowMs: 60_000 }, "Slow down a moment and try again.");
  if (args.state === "cleared") {
    ctx.db.run("DELETE FROM sign_in_alerts WHERE device_id = ? AND provider = ?", args.deviceId, args.provider);
    return { sent: false };
  }
  const earlier = ctx.db.one<{ sent_at: number }>(
    "SELECT sent_at FROM sign_in_alerts WHERE device_id = ? AND provider = ?",
    args.deviceId,
    args.provider,
  );
  if (earlier && ctx.now - earlier.sent_at < SIGN_IN_ALERT_HOLD_MS) return { sent: false };
  const named = ctx.db.one<{ name: string | null }>("SELECT name FROM devices WHERE device_id = ?", args.deviceId);
  const computer = named?.name?.trim() || args.computer.trim() || "your computer";
  ctx.db.run(
    `INSERT INTO sign_in_alerts (device_id, provider, sent_at) VALUES (?, ?, ?)
     ON CONFLICT (device_id, provider) DO UPDATE SET sent_at = excluded.sent_at`,
    args.deviceId,
    args.provider,
    ctx.now,
  );
  const tokens = livePushTokens(ctx);
  if (tokens.length === 0) return { sent: false };
  const copy = signInAlertCopy({ provider: args.provider, computer, tasks: args.tasks, reply: args.reply });
  const collapseId = `sign_in:${args.provider}:${args.deviceId}`.slice(0, 64);
  const sent = await sendPushMessages(
    ctx,
    tokens,
    tokens.map(({ token }) => ({
      to: token,
      title: copy.title,
      body: copy.body,
      sound: "default",
      priority: "high",
      data: { kind: "agent_activity" },
      categoryId: "agent_activity",
      threadId: "sign_in",
      collapseId,
      tag: collapseId,
    })),
  );
  console.info(`[devices] sign-in alert ${JSON.stringify({ ...copy, provider: args.provider, deviceId: args.deviceId, tasks: args.tasks, reply: args.reply, tokens: tokens.length, sent })}`);
  return { sent };
};

/**
 * Per message: `accepted` once Expo took it (not proof the phone showed it), `failed` when it may succeed later,
 * `rejected` or `unregistered` when it never will for that device, `misconfigured` when the push service's own
 * credentials were refused (every device is affected, none is at fault), `disabled` when this server sends no push.
 */
export type PushOutcome = "accepted" | "failed" | "rejected" | "unregistered" | "misconfigured" | "disabled";

const PERMANENT_TICKET_ERRORS = new Set(["MessageTooBig", "InvalidProviderToken"]);

export const sendPushTickets = async (
  ctx: OwnerContext,
  tokens: readonly LivePushToken[],
  messages: readonly Record<string, unknown>[],
): Promise<{ delivered: boolean; outcomes: PushOutcome[]; replyLost?: boolean }> => {
  if (messages.length === 0) return { delivered: true, outcomes: [] };
  if (!expoPushEnabled(ctx.env)) return { delivered: true, outcomes: messages.map(() => "disabled") };
  const response = await fetch(EXPO_PUSH_ENDPOINT, {
    method: "POST",
    headers: expoPushHeaders(ctx.env),
    body: JSON.stringify(messages),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  // No reply at all (timeout, reset) leaves it unknown whether Expo took the batch; an HTTP error is a refusal.
  if (!response) return { delivered: false, outcomes: messages.map(() => "failed"), replyLost: true };
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { delivered: false, outcomes: messages.map(() => "failed") };
  }
  const parsed = (await response.json().catch(() => null)) as {
    data?: Array<{ status?: string; details?: { error?: string } }>;
  } | null;
  if (!parsed) return { delivered: true, outcomes: messages.map(() => "failed"), replyLost: true };
  const tickets = parsed?.data ?? [];
  const outcomes = messages.map((_message, index): PushOutcome => {
    const ticket = tickets[index];
    if (ticket?.status === "ok") return "accepted";
    const error = ticket?.details?.error;
    const token = tokens[index]?.token;
    if (ticket?.status === "error" && error === "DeviceNotRegistered") {
      if (token) ctx.db.run("DELETE FROM push_tokens WHERE token = ?", token);
      return "unregistered";
    }
    // A provider-wide credential problem (Expo's APNs/FCM keys) says nothing about this device: keep its registration.
    if (ticket?.status === "error" && (error === "InvalidCredentials" || error === "MismatchSenderId")) return "misconfigured";
    if (ticket?.status === "error" && error && PERMANENT_TICKET_ERRORS.has(error)) return "rejected";
    return "failed";
  });
  return { delivered: true, outcomes };
};

export const sendPushMessages = async (
  ctx: OwnerContext,
  tokens: readonly LivePushToken[],
  messages: readonly Record<string, unknown>[],
): Promise<boolean> => (await sendPushTickets(ctx, tokens, messages)).delivered;

const sendPush = async (
  ctx: OwnerContext,
  copy: { title: string; body: string },
  collapseId: string,
): Promise<null> => {
  const tokens = livePushTokens(ctx);
  if (tokens.length === 0) return null;
  await sendPushMessages(
    ctx,
    tokens,
    tokens.map(({ token }) => ({
      to: token,
      title: copy.title,
      body: copy.body,
      sound: "default",
      data: { kind: "agent_activity" },
      categoryId: "agent_activity",
      threadId: "agent_activity",
      collapseId,
      tag: collapseId,
    })),
  );
  return null;
};

export type MobileRouteInput = {
  route: string;
  caller: OwnerCaller;
  query: Record<string, string>;
  body: Record<string, unknown>;
  headers: Record<string, string>;
};

export type MobileRouteResult = { status: number; body: unknown };

const error = (status: number, message: string): MobileRouteResult => ({ status, body: { error: message } });

export const handleMobileRoute = async (ctx: OwnerContext, input: MobileRouteInput): Promise<MobileRouteResult> => {
  const caller = requireAccountCaller(input.caller);
  const body = input.body;
  switch (input.route) {
    case "POST push-token": {
      const token = text(body.token, 512);
      const mobileDeviceId = text(body.mobileDeviceId, 256) || text(input.headers["x-stella-mobile-device-id"], 256);
      if (!token) return error(400, "Push token required");
      if (!mobileDeviceId) return error(400, "mobileDeviceId required");
      if (!caller.sessionId) return error(403, "Sign in again to receive notifications.");
      enforceOwnerRateLimit(ctx.db, ctx.now, "push.register", { count: 60, windowMs: 60_000 }, "Too many requests.");
      const platform = optionalText(body.platform, 64);
      const capabilities = Array.isArray(body.capabilities)
        ? body.capabilities
            .map((entry) => text(entry, 64))
            .filter(Boolean)
            .slice(0, PUSH_TOKEN_CAPABILITY_LIMIT)
        : [];
      registerPushToken(ctx, {
        token,
        mobileDeviceId,
        sessionId: caller.sessionId,
        ...(platform ? { platform } : {}),
        capabilities,
      });
      return { status: 200, body: { ok: true } };
    }
    case "POST push-token/unregister": {
      const mobileDeviceId = text(body.mobileDeviceId, 256) || text(input.headers["x-stella-mobile-device-id"], 256);
      const token = text(body.token, 512);
      if (!mobileDeviceId && !token && !caller.sessionId) return error(400, "mobileDeviceId required");
      if (mobileDeviceId) ctx.db.run("DELETE FROM push_tokens WHERE mobile_device_id = ?", mobileDeviceId);
      if (token) ctx.db.run("DELETE FROM push_tokens WHERE token = ?", token);
      if (caller.sessionId) forgetSessionPushTokens(ctx, caller.sessionId);
      return { status: 200, body: { ok: true } };
    }
    case "POST pairing/attach": {
      const desktopDeviceId = text(body.desktopDeviceId, 256);
      const mobileDeviceId = text(body.mobileDeviceId, 256) || text(input.headers["x-stella-mobile-device-id"], 256);
      if (!desktopDeviceId || !mobileDeviceId) {
        return error(400, "desktopDeviceId and mobileDeviceId are required");
      }
      if (mobileDeviceId === DEVICE_REQUEST_CLOUD_ASKER || mobileDeviceId.startsWith(deviceRequesterLabel(""))) {
        return error(400, "That phone id is reserved.");
      }
      const displayName = optionalText(body.displayName, 64);
      const platform = optionalText(body.platform, 64);
      try {
        return {
          status: 200,
          body: await attachPhone(ctx, {
            desktopDeviceId,
            mobileDeviceId,
            ...(displayName ? { displayName } : {}),
            ...(platform ? { platform } : {}),
          }),
        };
      } catch (caught) {
        if (caught instanceof RpcError && caught.code !== "RATE_LIMITED") return error(400, caught.message);
        throw caught;
      }
    }
    default:
      return error(404, "Not found");
  }
};

const deviceIdArg = string({ min: 1, max: 256 });

export const devicesDomain = {
  name: "devices",
  purge: purgeDevices,
  migrations: [
    DEVICES_MIGRATION,
    DEVICES_REMOTE_EXECUTION_MIGRATION,
    DEVICES_DROP_PHONE_BRIDGE_MIGRATION,
    DEVICES_PUSH_DIGEST_MIGRATION,
    DEVICES_PUSH_TOKEN_SESSION_MIGRATION,
    DEVICES_DROP_PAIRING_CODES_MIGRATION,
    DEVICES_PUSH_CAPABILITIES_MIGRATION,
    DEVICES_BRAIN_HOME_MIGRATION,
    DEVICES_SIGN_IN_ALERTS_MIGRATION,
    DEVICES_SELECTED_AT_MIGRATION,
    DEVICES_KEYS_NOTED_MIGRATION,
  ],
  calls: {
    "devices.identity": {
      scope: "owner",
      parse: object({ deviceId: optional(string({ max: 256 })) }),
      handler: (ctx: OwnerContext, args: DeviceCalls["devices.identity"]["args"]) => identity(ctx, args),
    },
    "devices.register": {
      scope: "owner",
      parse: object({
        deviceId: deviceIdArg,
        devicePublicKey: string({ min: 1, max: 512 }),
        deviceName: optional(string({ max: 96 })),
        platform: optional(string({ max: 32 })),
        capabilities: optional(array(string({ max: 64 }), { max: 16 })),
      }),
      handler: (ctx: OwnerContext, args: DeviceCalls["devices.register"]["args"]) => register(ctx, args),
    },
    "devices.setRemoteExecution": {
      scope: "owner",
      parse: object({ deviceId: deviceIdArg, enabled: boolean() }),
      handler: (ctx: OwnerContext, args: DeviceCalls["devices.setRemoteExecution"]["args"]) => setRemoteExecution(ctx, args),
    },
    "devices.requestRemoteExecution": {
      scope: "owner",
      parse: object({ deviceId: deviceIdArg }),
      handler: (ctx: OwnerContext, args: DeviceCalls["devices.requestRemoteExecution"]["args"]) => requestRemoteExecution(ctx, args),
    },
    "devices.setBrainHome": {
      scope: "owner",
      parse: object({ deviceId: nullable(deviceIdArg) }),
      handler: (ctx: OwnerContext, args: DeviceCalls["devices.setBrainHome"]["args"]) => setBrainHome(ctx, args),
    },
    "devices.adoptSuccession": {
      scope: "owner",
      parse: object({ previousDeviceId: deviceIdArg, deviceId: deviceIdArg }),
      handler: (ctx: OwnerContext, args: DeviceCalls["devices.adoptSuccession"]["args"]) => adoptSuccession(ctx, args),
    },
    "phone.notifyActivity": {
      scope: "owner",
      parse: object({
        kind: literal("started", "completed", "failed"),
        title: optional(string({ max: 400 })),
        taskId: optional(string({ max: 256 })),
      }),
      handler: (ctx: OwnerContext, args: DeviceCalls["phone.notifyActivity"]["args"]) => notifyActivity(ctx, args),
    },
    "phone.notifySignIn": {
      scope: "owner",
      parse: object({
        deviceId: deviceIdArg,
        provider: literal("claude", "chatgpt"),
        state: literal("held", "cleared"),
        computer: string({ max: 200 }),
        tasks: number({ int: true, min: 0, max: 10_000 }),
        reply: boolean(),
      }),
      handler: (ctx: OwnerContext, args: DeviceCalls["phone.notifySignIn"]["args"]) => notifySignIn(ctx, args),
    },
  },
  internal: {
    "devices.setRemoteExecution": (ctx: OwnerContext, raw: unknown) =>
      answerRemoteExecution(
        ctx,
        object({ deviceId: deviceIdArg, enabled: boolean() })(raw),
      ),
    "devices.requestRemoteExecution": (ctx: OwnerContext, raw: unknown) =>
      requestRemoteExecution(ctx, object({ deviceId: deviceIdArg })(raw)),
    "devices.pushSessionEnded": (ctx: OwnerContext, raw: unknown) => {
      const { sessionId } = object({ sessionId: string({ min: 1, max: 256 }) })(raw);
      forgetSessionPushTokens(ctx, sessionId);
      return null;
    },
    "devices.pushSessionsRevoked": (ctx: OwnerContext, raw: unknown) => {
      empty()(raw);
      forgetAllPushTokens(ctx);
      return null;
    },
  },
  views: {
    "devices.list": {
      parse: empty(),
      read: (ctx) => devicesList(ctx.db, ctx.now),
    },
  },
  jobs: {
    [DEVICES_PUSH_DIGEST_JOB]: { run: (ctx) => flushDigest(ctx), maxAttempts: 3 },
    [DEVICE_KEY_NOTE_JOB]: { run: runDeviceKeyNote, maxAttempts: Number.POSITIVE_INFINITY },
  },
} satisfies OwnerDomain;
