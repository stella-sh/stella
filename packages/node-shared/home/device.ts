import { promises as fs } from "fs";
import path from "path";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
} from "crypto";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  deleteProtectedValue,
} from "../shared/protected-storage.js";
import { earlierKeyringIdentity, protectDeviceValue, readDeviceValue, sealedWithOwnKey } from "./device-storage.js";
import {
  createPrivateFileExclusive,
  ensurePrivateDir,
  writePrivateFile,
} from "../shared/private-fs.js";
import {
  HYBRID_DPOP_ALGORITHM_OF,
  signHybridDeviceInput,
} from "@stella/contracts/gateway/dpop";
import { hybridPublicKey } from "@stella/contracts/pq-hybrid";
import { getFileLogger } from "../observability/file-logger.js";
import { sleep } from "../shared/effect-timers.js";

type DeviceRecord = {
  deviceId: string;
  publicKey?: string;
  privateKeyProtected?: string;
  pqKey?: "mldsa44";
  supersededDeviceId?: string;
};

export type DeviceIdentity = {
  deviceId: string;
  publicKey: string;
  privateKey: string;
  pqSeed?: string;
  supersededDeviceId?: string;
};

export type DeviceHybridSigner = {
  alg: "ed25519+mldsa44";
  publicKey: Uint8Array;
  sign(input: string): Promise<string>;
};

export type DeviceSigner = {
  alg: "ed25519";
  rawPublicKey: Uint8Array;
  sign(input: string): Promise<string>;
  hybrid?: DeviceHybridSigner;
};

export type DeviceInputSignature =
  | { alg: "ed25519"; rawPublicKey: number[]; signature: string }
  | { alg: "ed25519+mldsa44"; rawPublicKey: number[]; publicKey: string; signature: string };

export const signDeviceInputWith = async (
  signer: DeviceSigner,
  input: string,
  options?: { hybrid?: boolean },
): Promise<DeviceInputSignature> => {
  const rawPublicKey = Array.from(signer.rawPublicKey);
  if (options?.hybrid === true && signer.hybrid) {
    return {
      alg: signer.hybrid.alg,
      rawPublicKey,
      publicKey: Buffer.from(signer.hybrid.publicKey).toString("base64url"),
      signature: await signer.hybrid.sign(input),
    };
  }
  return { alg: signer.alg, rawPublicKey, signature: await signer.sign(input) };
};

type DevicePqRecord = {
  deviceId: string;
  alg: "mldsa44";
  seedProtected: string;
};

const DEVICE_FILE = "device.json";
const DEVICE_PRIVATE_KEY_SCOPE = "device-private-key";
const DEVICE_PQ_SEED_SCOPE = "device-pq-seed";
const DEVICE_PQ_SEED_BYTES = 32;
const DEVICE_PQ_READ_ATTEMPTS = 5;
const DEVICE_PQ_READ_RETRY_MS = 40;
const deviceSignerCache = new Map<string, DeviceSigner>();

type DeviceIdentityRegenerationReason =
  | "no-record"
  | "malformed-record"
  | "incomplete-record"
  | "undecryptable-private-key";

const logDeviceIdentityRegeneration = (
  reason: DeviceIdentityRegenerationReason,
  supersededDeviceId: string | undefined,
) => {
  if (reason === "no-record" && !supersededDeviceId) {
    return;
  }
  const logger = getFileLogger();
  if (logger) {
    logger.warn("device-identity.regenerated", {
      reason,
      ...(supersededDeviceId ? { supersededDeviceId } : {}),
    });
    return;
  }
  console.warn(
    `[device-identity] Minting a new device id; the stored identity could not be reused: ${reason}.` +
      (supersededDeviceId ? ` Superseding ${supersededDeviceId}.` : ""),
  );
};

const tryIO = <A>(f: () => Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({ try: f, catch: (error) => error });

export const getDeviceRecordPath = (statePath: string) =>
  path.join(statePath, DEVICE_FILE);

const devicePqRecordPath = (statePath: string, deviceId: string) =>
  path.join(statePath, `device-pq.${deviceId}.json`);

const hybridDeviceSigner = (
  privateKey: ReturnType<typeof createPrivateKey>,
  pqSeed: string,
): DeviceHybridSigner => {
  const jwk = privateKey.export({ format: "jwk" });
  const seed = Buffer.from(pqSeed, "base64");
  if (typeof jwk.d !== "string" || seed.byteLength !== DEVICE_PQ_SEED_BYTES) {
    throw new Error("Stored Stella device post-quantum key is malformed.");
  }
  const alg = HYBRID_DPOP_ALGORITHM_OF.ed25519 as "ed25519+mldsa44";
  const secretKey = new Uint8Array(DEVICE_PQ_SEED_BYTES * 2);
  secretKey.set(Buffer.from(jwk.d, "base64url"), 0);
  secretKey.set(seed, DEVICE_PQ_SEED_BYTES);
  const publicKey = hybridPublicKey(alg, secretKey);
  return {
    alg,
    publicKey,
    sign: async (input) => signHybridDeviceInput({ alg, secretKey, publicKey, input }),
  };
};

export const deviceSignerForIdentity = (
  identity: DeviceIdentity,
): DeviceSigner => {
  const cached = deviceSignerCache.get(identity.deviceId);
  if (cached) return cached;

  const publicKey = createPublicKey({
    key: Buffer.from(identity.publicKey, "base64"),
    format: "der",
    type: "spki",
  });
  const publicJwk = publicKey.export({ format: "jwk" });
  if (
    publicJwk.kty !== "OKP" ||
    publicJwk.crv !== "Ed25519" ||
    typeof publicJwk.x !== "string"
  ) {
    throw new Error("Stored Stella device key is not Ed25519.");
  }
  const rawPublicKey = new Uint8Array(
    Buffer.from(publicJwk.x, "base64url"),
  );
  if (rawPublicKey.byteLength !== 32) {
    throw new Error("Stored Stella device public key is malformed.");
  }
  const privateKey = createPrivateKey({
    key: Buffer.from(identity.privateKey, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const signer: DeviceSigner = {
    alg: "ed25519",
    rawPublicKey,
    sign: async (input) =>
      signBytes(null, Buffer.from(input, "utf8"), privateKey).toString(
        "base64url",
      ),
    ...(identity.pqSeed
      ? { hybrid: hybridDeviceSigner(privateKey, identity.pqSeed) }
      : {}),
  };
  deviceSignerCache.set(identity.deviceId, signer);
  return signer;
};

const generateDeviceKeyPair = (): Pick<
  DeviceIdentity,
  "publicKey" | "privateKey"
> => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
    privateKey: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64"),
  };
};

// Without a keyring, Stella's own key seals a computer's first identity, or replaces one it already sealed.
const mayUseOwnKey = (statePath: string, reason: DeviceIdentityRegenerationReason, previous?: string) => async () =>
  previous ? sealedWithOwnKey(previous) : reason === "no-record" && !(await earlierKeyringIdentity(statePath));

const toStoredDeviceRecord = async (identity: DeviceIdentity, withoutKeyring: () => Promise<boolean>): Promise<DeviceRecord> => ({
  deviceId: identity.deviceId,
  publicKey: identity.publicKey,
  privateKeyProtected: await protectDeviceValue(
    DEVICE_PRIVATE_KEY_SCOPE,
    identity.privateKey,
    withoutKeyring,
  ),
  ...(identity.supersededDeviceId
    ? { supersededDeviceId: identity.supersededDeviceId }
    : {}),
});

const createAndStoreDeviceIdentityEffect = (
  recordPath: string,
  reason: DeviceIdentityRegenerationReason,
  previousPrivateKeyProtected?: string,
  supersededDeviceId?: string,
): Effect.Effect<DeviceIdentity, unknown> =>
  Effect.gen(function* () {
    const payload = yield* Effect.sync(
      (): DeviceIdentity => ({
        deviceId: crypto.randomUUID(),
        ...generateDeviceKeyPair(),
        ...(supersededDeviceId ? { supersededDeviceId } : {}),
      }),
    );
    const record = yield* tryIO(() => toStoredDeviceRecord(payload, mayUseOwnKey(path.dirname(recordPath), reason, previousPrivateKeyProtected)));
    yield* tryIO(() => ensurePrivateDir(path.dirname(recordPath)));
    yield* tryIO(() =>
      writePrivateFile(recordPath, JSON.stringify(record, null, 2)),
    );
    if (
      previousPrivateKeyProtected &&
      previousPrivateKeyProtected !== record.privateKeyProtected
    ) {
      yield* Effect.sync(() =>
        deleteProtectedValue(
          DEVICE_PRIVATE_KEY_SCOPE,
          previousPrivateKeyProtected,
        ),
      );
    }
    return payload;
  });

const readPersistedDeviceRecord = (
  recordPath: string,
): Effect.Effect<
  { parsed: DeviceRecord | undefined; reason: DeviceIdentityRegenerationReason },
  unknown
> =>
  tryIO(async () => {
    let raw: string;
    try {
      raw = await fs.readFile(recordPath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return { parsed: undefined, reason: "no-record" as const };
      }
      throw error;
    }
    try {
      return { parsed: JSON.parse(raw) as DeviceRecord, reason: "no-record" as const };
    } catch {
      const deviceId = /"deviceId"\s*:\s*"([0-9a-fA-F-]{36})"/u.exec(raw)?.[1];
      return {
        parsed: deviceId ? ({ deviceId } as DeviceRecord) : undefined,
        reason: "malformed-record" as const,
      };
    }
  });

type DevicePqSeedRead =
  | { kind: "seed"; seed: string }
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "lost" };

const readDevicePqSeed = async (
  recordPath: string,
  deviceId: string,
): Promise<DevicePqSeedRead> => {
  let raw: string;
  try {
    raw = await fs.readFile(recordPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { kind: "absent" };
    }
    throw error;
  }
  let record: Partial<DevicePqRecord>;
  try {
    record = JSON.parse(raw) as Partial<DevicePqRecord>;
  } catch {
    return { kind: "malformed" };
  }
  if (
    record.deviceId !== deviceId ||
    record.alg !== "mldsa44" ||
    typeof record.seedProtected !== "string"
  ) {
    return { kind: "malformed" };
  }
  const seed = await readDeviceValue(DEVICE_PQ_SEED_SCOPE, record.seedProtected);
  if (seed.ok) return { kind: "seed", seed: seed.value };
  if (seed.reason === "unavailable") {
    throw new Error("OS protected storage is unavailable; keeping this device's identity until it is.");
  }
  return { kind: "lost" };
};

const newDevicePqRecord = async (statePath: string, deviceId: string): Promise<DevicePqRecord> => ({
  deviceId,
  alg: "mldsa44",
  seedProtected: await protectDeviceValue(
    DEVICE_PQ_SEED_SCOPE,
    Buffer.from(crypto.getRandomValues(new Uint8Array(DEVICE_PQ_SEED_BYTES))).toString("base64"),
    async () => sealedWithOwnKey((await Effect.runPromise(readPersistedDeviceRecord(getDeviceRecordPath(statePath)))).parsed?.privateKeyProtected),
  ),
});

const markDevicePqEnrolled = async (statePath: string, deviceId: string) => {
  const recordPath = getDeviceRecordPath(statePath);
  const record = JSON.parse(await fs.readFile(recordPath, "utf-8")) as DeviceRecord;
  if (record.deviceId !== deviceId || record.pqKey === "mldsa44") return;
  await writePrivateFile(recordPath, JSON.stringify({ ...record, pqKey: "mldsa44" }, null, 2));
};

const getOrCreateDevicePqSeed = async (
  statePath: string,
  deviceId: string,
  enrolled: boolean,
): Promise<{ seed: string } | { lost: true }> => {
  const recordPath = devicePqRecordPath(statePath, deviceId);
  for (let attempt = 0; ; attempt += 1) {
    const read = await readDevicePqSeed(recordPath, deviceId);
    if (read.kind === "seed") {
      if (!enrolled) await markDevicePqEnrolled(statePath, deviceId);
      return { seed: read.seed };
    }
    if (read.kind === "lost" || (read.kind === "absent" && enrolled)) return { lost: true };
    if (read.kind === "malformed") {
      if (attempt >= DEVICE_PQ_READ_ATTEMPTS) return { lost: true };
      await sleep(DEVICE_PQ_READ_RETRY_MS);
      continue;
    }
    const record = await newDevicePqRecord(statePath, deviceId);
    if (!(await createPrivateFileExclusive(recordPath, JSON.stringify(record, null, 2)))) {
      deleteProtectedValue(DEVICE_PQ_SEED_SCOPE, record.seedProtected);
      continue;
    }
    const seed = await readDeviceValue(DEVICE_PQ_SEED_SCOPE, record.seedProtected);
    if (!seed.ok) throw new Error("A new Stella device post-quantum key could not be read back.");
    await markDevicePqEnrolled(statePath, deviceId);
    return { seed: seed.value };
  }
};

const discardDevicePqSeed = async (statePath: string, deviceId: string) => {
  const recordPath = devicePqRecordPath(statePath, deviceId);
  try {
    const record = JSON.parse(await fs.readFile(recordPath, "utf-8")) as Partial<DevicePqRecord>;
    if (typeof record.seedProtected === "string") {
      deleteProtectedValue(DEVICE_PQ_SEED_SCOPE, record.seedProtected);
    }
  } catch {}
  await fs.rm(recordPath, { force: true }).catch(() => undefined);
};

const withDevicePqSeed = (
  statePath: string,
  identity: DeviceIdentity,
  enrolled: boolean,
): Effect.Effect<DeviceIdentity | null, unknown> =>
  tryIO(async () => {
    const pq = await getOrCreateDevicePqSeed(statePath, identity.deviceId, enrolled);
    return "lost" in pq ? null : { ...identity, pqSeed: pq.seed };
  });

export const getOrCreateDeviceIdentityEffect = (
  statePath: string,
): Effect.Effect<DeviceIdentity, unknown> =>
  Effect.gen(function* () {
    const recordPath = getDeviceRecordPath(statePath);
    const { parsed, reason: readReason } =
      yield* readPersistedDeviceRecord(recordPath);
    const previousPrivateKeyProtected = parsed?.privateKeyProtected;
    const supersededDeviceId = parsed?.deviceId ? parsed.deviceId : undefined;
    let reason = readReason;
    let existing: DeviceIdentity | null = null;
    if (parsed?.deviceId && parsed.publicKey && parsed.privateKeyProtected) {
      const privateKey = yield* tryIO(() => readDeviceValue(DEVICE_PRIVATE_KEY_SCOPE, parsed.privateKeyProtected!));
      if (privateKey.ok) {
        existing = {
          deviceId: parsed.deviceId,
          publicKey: parsed.publicKey,
          privateKey: privateKey.value,
          ...(parsed.supersededDeviceId
            ? { supersededDeviceId: parsed.supersededDeviceId }
            : {}),
        };
      } else if (privateKey.reason === "unavailable") {
        return yield* Effect.fail(
          new Error("OS protected storage is unavailable; keeping this device's identity until it is."),
        );
      } else {
        reason = "undecryptable-private-key";
      }
    } else if (parsed && reason !== "malformed-record") {
      reason = "incomplete-record";
    }
    if (existing) {
      const complete = yield* withDevicePqSeed(statePath, existing, parsed?.pqKey === "mldsa44");
      if (complete) return complete;
      reason = "undecryptable-private-key";
    }
    yield* Effect.sync(() =>
      logDeviceIdentityRegeneration(reason, supersededDeviceId),
    );
    const created = yield* createAndStoreDeviceIdentityEffect(
      recordPath,
      reason,
      previousPrivateKeyProtected,
      supersededDeviceId,
    );
    if (supersededDeviceId) {
      yield* tryIO(() => discardDevicePqSeed(statePath, supersededDeviceId));
    }
    const complete = yield* withDevicePqSeed(statePath, created, false);
    if (!complete) {
      return yield* Effect.fail(new Error("A new Stella device post-quantum key could not be read back."));
    }
    return complete;
  });

export const getOrCreateDeviceIdentity = async (
  statePath: string,
): Promise<DeviceIdentity> => {
  const exit = await Effect.runPromiseExit(getOrCreateDeviceIdentityEffect(statePath));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
};

export const resetDeviceIdentityEffect = (
  statePath: string,
  options: { preservePairings?: boolean } = {},
): Effect.Effect<DeviceIdentity, unknown> =>
  Effect.gen(function* () {
    const recordPath = getDeviceRecordPath(statePath);
    const { parsed, reason } = yield* readPersistedDeviceRecord(recordPath).pipe(
      Effect.catch(() => Effect.succeed({ parsed: undefined, reason: "malformed-record" as const })),
    );
    const supersededDeviceId =
      options.preservePairings && parsed?.deviceId ? parsed.deviceId : undefined;
    const identity = yield* createAndStoreDeviceIdentityEffect(
      recordPath,
      reason,
      parsed?.privateKeyProtected,
      supersededDeviceId,
    );
    const previousDeviceId = parsed?.deviceId;
    if (previousDeviceId) {
      deviceSignerCache.delete(previousDeviceId);
      yield* tryIO(() => discardDevicePqSeed(statePath, previousDeviceId));
    }
    const complete = yield* withDevicePqSeed(statePath, identity, false);
    if (!complete) {
      return yield* Effect.fail(new Error("A new Stella device post-quantum key could not be read back."));
    }
    return complete;
  });

/** Removes this computer's identity: its record, every post-quantum key file and the signers kept in memory. */
export const forgetDeviceIdentity = async (statePath: string): Promise<void> => {
  const names = await fs.readdir(statePath).catch(() => []);
  const files = names.filter((name) => name === DEVICE_FILE || /^device-pq\..+\.json$/u.test(name));
  await Promise.allSettled(files.map((name) => fs.rm(path.join(statePath, name), { force: true })));
  deviceSignerCache.clear();
};

export const clearSupersededDeviceId = async (
  statePath: string,
): Promise<void> => {
  const recordPath = getDeviceRecordPath(statePath);
  try {
    const raw = await fs.readFile(recordPath, "utf-8");
    const parsed = JSON.parse(raw) as DeviceRecord;
    if (!parsed.supersededDeviceId) {
      return;
    }
    const { supersededDeviceId: _dropped, ...rest } = parsed;
    await writePrivateFile(recordPath, JSON.stringify(rest, null, 2));
  } catch {}
};
