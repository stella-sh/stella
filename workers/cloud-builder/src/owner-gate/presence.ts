import { isOpenCodeModelId } from "@stella/contracts/opencode-cli";
import { antigravityReportedOf } from "@stella/contracts/engine-model-catalog";
import { topTierPlansOf } from "@stella/contracts/always-on-status";
import { machineLoadOf } from "@stella/contracts/machine-load";
import {
  DEVICE_PRESENCE_PROOF_PREFIX,
  DEVICE_PRESENCE_RECONNECT_GRACE_MS,
  DEVICE_PRESENCE_RESTART_GRACE_MS,
  type DeviceAvailability,
  type DeviceDestination,
  EXECUTION_CAPABILITIES,
  knownExecutionCapabilities,
  type ExecutionCapability,
} from "@stella/contracts/turn-plane/placement";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import type { DevicePresenceState } from "../dispatch-policy.js";
import { isRecord } from "./support.js";
import {
  DEVICE_PROOF_MAX_PUBLIC_KEY_CHARS,
  DEVICE_PROOF_MAX_SIGNATURE_CHARS,
  deviceKeyHash,
  devicePqKeyHash,
  expectedRawPublicKeyLength,
  verifyDeviceSignature,
} from "@stella/contracts/gateway/dpop";
import { admitDeviceKey } from "../devices/device-key-pins.js";

/** `getWebSockets()` and `deserializeAttachment()` are all that survive a hibernation eviction. */
export type PresenceAttachment = {
  v: 1;
  deviceId: string;
  authExpiresAtMs: number;
  sessionId?: string;
  issuedAtMs?: number;
  connectionId: string;
  nonce: string;
  presenceSessionId?: string;
  availability?: DeviceAvailability;
  phase: "challenged" | "begun" | "connected";
  lastSeenAtMs: number;
  closedAtMs?: number;
  restartingAtMs?: number;
};

export const presenceTag = (deviceId: string): string => `device:${deviceId}`;

export const devicePresenceProofMessage = (args: {
  connectionId: string;
  nonce: string;
}): string =>
  `${DEVICE_PRESENCE_PROOF_PREFIX}\0${args.connectionId}\0${args.nonce}`;

const decodeBase64 = (value: string): Uint8Array | null => {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

const exactBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;

const ED25519_SPKI_PREFIX = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

const registeredEd25519Key = (spki: string): Uint8Array | null => {
  const der = decodeBase64(spki);
  if (!der || der.byteLength !== 44) return null;
  if (ED25519_SPKI_PREFIX.some((byte, index) => der[index] !== byte)) return null;
  return der.subarray(12);
};

/**
 * Verifies a registered computer's proof (presence, device requests): classical Ed25519 against
 * the registered SPKI key, or hybrid whose classical half is that key. The device's pin decides:
 * once it proved with a hybrid key, only hybrid proofs with that key pass.
 */
export const verifyRegisteredDeviceProof = async (args: {
  db: D1Database | undefined;
  registeredPublicKey: string;
  message: string;
  signature: string;
  alg?: string;
  publicKey?: string;
  now: number;
}): Promise<boolean> => {
  const registered = registeredEd25519Key(args.registeredPublicKey);
  if (!registered) return false;
  const hash = await deviceKeyHash(registered);
  if (args.alg === undefined && args.publicKey === undefined) {
    if (!(await verifyDevicePresenceProof(args))) return false;
    return (await admitDeviceKey(args.db, { deviceKeyHash: hash }, args.now)).ok;
  }
  if (
    args.alg !== "ed25519+mldsa44" ||
    typeof args.publicKey !== "string" ||
    args.publicKey.length > DEVICE_PROOF_MAX_PUBLIC_KEY_CHARS ||
    args.signature.length > DEVICE_PROOF_MAX_SIGNATURE_CHARS
  ) {
    return false;
  }
  const hybridKey = decodeBase64(args.publicKey);
  if (
    !hybridKey ||
    hybridKey.byteLength !== expectedRawPublicKeyLength(args.alg) ||
    registered.some((byte, index) => hybridKey[index] !== byte)
  ) {
    return false;
  }
  const valid = await verifyDeviceSignature({
    alg: args.alg,
    rawPublicKey: hybridKey,
    signature: args.signature,
    input: args.message,
  });
  if (!valid) return false;
  const admission = await admitDeviceKey(
    args.db,
    {
      deviceKeyHash: hash,
      hybrid: { alg: args.alg, publicKey: args.publicKey, pqKeyHash: devicePqKeyHash(hybridKey) },
    },
    args.now,
  );
  return admission.ok;
};

const verifyDevicePresenceProof = async (args: {
  registeredPublicKey: string;
  message: string;
  signature: string;
}): Promise<boolean> => {
  const publicKeyBytes = decodeBase64(args.registeredPublicKey);
  const signatureBytes = decodeBase64(args.signature);
  if (
    !publicKeyBytes ||
    !signatureBytes ||
    publicKeyBytes.byteLength > 256 ||
    signatureBytes.byteLength !== 64
  ) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      exactBuffer(publicKeyBytes),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      exactBuffer(signatureBytes),
      new TextEncoder().encode(args.message),
    );
  } catch {
    return false;
  }
};

export const withReleasedClientSelectability = (
  availability: DeviceAvailability,
) => {
  const selectable = availability.ready ? 1 : 0;
  return { ...availability, chatSlots: selectable, agentSlots: selectable };
};

const antigravityModelsField = (
  reported: unknown,
): Pick<DeviceAvailability, "antigravityModels"> => {
  const antigravityModels = antigravityReportedOf(reported);
  return antigravityModels.length > 0 ? { antigravityModels } : {};
};

const openCodeModelsField = (reported: unknown): Pick<DeviceAvailability, "openCodeModels"> => {
  if (!Array.isArray(reported)) return {};
  const openCodeModels = [...new Set(reported.filter(isOpenCodeModelId))].slice(0, 4096);
  return openCodeModels.length ? { openCodeModels } : {};
};

const topTierPlansField = (reported: unknown): Pick<DeviceAvailability, "topTierPlans"> => {
  const topTierPlans = topTierPlansOf(reported);
  return topTierPlans.length > 0 ? { topTierPlans } : {};
};

const machineField = (reported: unknown): Pick<DeviceAvailability, "machine"> => {
  const machine = machineLoadOf(reported);
  return machine ? { machine } : {};
};

const parsedJson = (text: string | null | undefined): unknown => {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const parseAvailability = (
  value: unknown,
): DeviceAvailability | null => {
  if (!isRecord(value)) return null;
  if (typeof value.ready !== "boolean") return null;
  if (!Array.isArray(value.capabilities) || value.capabilities.length > EXECUTION_CAPABILITIES.length) {
    return null;
  }
  return {
    ready: value.ready,
    capabilities: knownExecutionCapabilities(value.capabilities),
    ...antigravityModelsField(value.antigravityModels),
    ...openCodeModelsField(value.openCodeModels),
    ...topTierPlansField(value.topTierPlans),
    ...machineField(value.machine),
  };
};

export type PresenceRow = {
  device_id: string;
  presence_session_id: string;
  connection_id: string;
  connected: number;
  ready: number;
  capabilities: string;
  antigravity_models?: string | null;
  opencode_models?: string | null;
  top_tier_plans?: string | null;
  machine_load?: string | null;
  protocol_version: number;
  last_seen_at: number;
  updated_at?: number;
  restarting_until?: number | null;
};

export const presenceState = (row: PresenceRow): DevicePresenceState => ({
  deviceId: row.device_id,
  presenceSessionId: row.presence_session_id,
  connectionId: row.connection_id,
  connected: row.connected === 1,
  ready: row.ready === 1,
  capabilities: JSON.parse(row.capabilities) as ExecutionCapability[],
  ...antigravityModelsField(
    row.antigravity_models ? JSON.parse(row.antigravity_models) : undefined,
  ),
  ...topTierPlansField(row.top_tier_plans ? JSON.parse(row.top_tier_plans) : undefined),
  ...openCodeModelsField(parsedJson(row.opencode_models)),
  ...machineField(parsedJson(row.machine_load)),
  protocolVersion: row.protocol_version,
  lastSeenAt: row.last_seen_at,
  ...(row.connected !== 1 && typeof row.updated_at === "number"
    ? { droppedAt: row.updated_at }
    : {}),
  ...(row.connected !== 1 && typeof row.restarting_until === "number"
    ? { restartingUntil: Math.min(row.restarting_until, (row.updated_at ?? 0) + DEVICE_PRESENCE_RESTART_GRACE_MS) }
    : {}),
});

export const presenceGraceEndsAt = (
  presence: Pick<DevicePresenceState, "connected" | "droppedAt" | "restartingUntil"> | undefined,
): number | undefined => {
  if (!presence || presence.connected || presence.droppedAt === undefined) return undefined;
  return Math.max(presence.droppedAt + DEVICE_PRESENCE_RECONNECT_GRACE_MS, presence.restartingUntil ?? 0);
};

export const presenceUpdating = (
  presence: Pick<DevicePresenceState, "connected" | "droppedAt" | "restartingUntil"> | undefined,
  now: number,
): boolean =>
  presenceStanding(presence, now) === "reconnecting" &&
  presence?.restartingUntil !== undefined &&
  presence.restartingUntil > now;

export type PresenceStanding = "online" | "reconnecting" | "offline";

export const presenceStanding = (
  presence: Pick<DevicePresenceState, "connected" | "droppedAt" | "restartingUntil"> | undefined,
  now: number,
): PresenceStanding => {
  if (!presence) return "offline";
  if (presence.connected) return "online";
  const endsAt = presenceGraceEndsAt(presence);
  return endsAt !== undefined && endsAt > now ? "reconnecting" : "offline";
};

export const deviceDestination = (
  device: NonNullable<OwnerSnapshot["devices"]>[number],
  presence: DevicePresenceState | undefined,
  now: number,
): DeviceDestination => {
  const standing = presenceStanding(presence, now);
  const online = standing !== "offline";
  const connected = standing === "online";
  const remoteExecution = device.remoteExecution;
  return {
    deviceId: device.deviceId,
    ...(device.label ? { label: device.label } : {}),
    remoteExecutionEnabled: remoteExecution === "enabled",
    remoteExecution,
    ...(device.remoteExecutionAskedAt
      ? { remoteExecutionAskedAt: device.remoteExecutionAskedAt }
      : {}),
    ...(device.brainHome ? { brainHome: true as const } : {}),
    ...(device.selectedAt ? { selectedAt: device.selectedAt } : {}),
    online,
    ...(standing === "reconnecting" ? { reconnecting: true as const } : {}),
    ...(standing === "reconnecting" && presenceUpdating(presence, now) ? { updating: true as const } : {}),
    ...(presence
      ? {
          ...(connected ? { presenceConnectionId: presence.connectionId } : {}),
          availability: withReleasedClientSelectability({
            ready: connected && presence.ready,
            capabilities: presence.capabilities,
            ...antigravityModelsField(presence.antigravityModels),
            ...openCodeModelsField(presence.openCodeModels),
            ...topTierPlansField(presence.topTierPlans),
            ...(connected ? machineField(presence.machine) : {}),
          }),
          lastSeenAt: presence.lastSeenAt,
        }
      : {}),
  };
};
