import { sha256Hex } from "./hash.js";

export const TURN_STATE_SCHEMA_VERSION = 1 as const;
export const TURN_STATE_OBJECT_FORMAT = "squashfs-zstd-v1" as const;
export const TURN_STATE_CHUNKED_OBJECT_FORMAT = "chunked-v1" as const;
export type TurnStateObjectFormat =
  | typeof TURN_STATE_OBJECT_FORMAT
  | typeof TURN_STATE_CHUNKED_OBJECT_FORMAT;
export const TURN_STATE_OBJECT_PREFIX = "stella-checkpoints/v1" as const;
export const TURN_STATE_MAX_ARCHIVE_BYTES =
  5 * 1024 * 1024 * 1024 - 5 * 1024 * 1024;
export const TURN_STATE_MAX_REFERENCED_KEYS = 16;
export const TURN_STATE_CHECKPOINT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const TURN_STATE_PREPARED_OPERATION_MAX_AGE_MS = 24 * 60 * 60_000;
export const TURN_STATE_ACTIVE_PIN_TTL_MS = 30 * 60_000;
const MAX_CANDIDATES = 8;
const MAX_ACTIVE_PINS = 16;

export const WORLD_REGISTRY_SEGMENT = "world";

export type TurnStateObjectKind = "native";

export type TurnStateArchive = {
  schemaVersion: typeof TURN_STATE_SCHEMA_VERSION;
  kind: TurnStateObjectKind;
  format: TurnStateObjectFormat;
  key: string;
  sizeBytes: number;
  sha256: string;
  etag: string;
  complete: true;
  referencedKeys?: string[];
  treeDigest?: string;
};

export type TurnStateNativeCheckpoint = {
  engine: "anthropic";
  sessionId: string;
  cursor: string;
  tree: {
    algorithm: "sha256";
    digest: string;
    entries: number;
    bytes: number;
  };
  mac: string;
};

export type TurnStateIdentity = {
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  turnId: string;
  attemptGeneration: number;
};

export type TurnStateCandidate = {
  schemaVersion: typeof TURN_STATE_SCHEMA_VERSION;
  operationId: string;
  requestFingerprint: string;
  historyCursor: string;
  workspace?: { historyCursor: string; manifestId: string };
  native?: TurnStateArchive;
  nativeCheckpoint?: TurnStateNativeCheckpoint;
  receipt: string;
  createdAt: number;
};

export type TurnStateWorkspaceHead = {
  historyCursor: string;
  manifestId: string;
};

type ObjectRecord = {
  schemaVersion: typeof TURN_STATE_SCHEMA_VERSION;
  ownerHash: string;
  ownerGeneration: string;
  workspaceHash: string;
  threadHash: string;
  operationId: string;
  kind: TurnStateObjectKind;
  key: string;
  state: "reserved" | "uploaded" | "referenced" | "retiring";
  descriptor?: TurnStateArchive;
};

type OperationRecord = {
  schemaVersion: typeof TURN_STATE_SCHEMA_VERSION;
  identity: TurnStateIdentity;
  ownerHash: string;
  workspaceHash: string;
  threadHash: string;
  operationId: string;
  requestFingerprint: string;
  historyCursor: string;
  manifestId?: string;
  nativeOnly?: true;
  nativeCheckpoint?: TurnStateNativeCheckpoint;
  objectKeys: { native?: string };
  baseReferencedKeys?: string[];
  state: "prepared" | "committed";
  receipt?: string;
  publicationReceipt?: string;
  createdAt: number;
};

export type TurnStateActivePin = {
  turnId: string;
  leaseId?: string;
  pinnedAt: number;
};

type ThreadRecord = {
  schemaVersion: typeof TURN_STATE_SCHEMA_VERSION;
  ownerHash: string;
  ownerGeneration: string;
  workspaceHash: string;
  threadHash: string;
  threadId: string;
  committed?: TurnStateCandidate;
  candidates: TurnStateCandidate[];
  activePins?: TurnStateActivePin[];
};

type WorkspaceRecord = {
  schemaVersion: typeof TURN_STATE_SCHEMA_VERSION;
  ownerHash: string;
  ownerGeneration: string;
  workspaceHash: string;
  head?: TurnStateWorkspaceHead;
};

type RetirementRecord = {
  schemaVersion: typeof TURN_STATE_SCHEMA_VERSION;
  ownerHash: string;
  ownerGeneration: string;
  workspaceHash: string;
  threadHash: string;
  operationId: string;
  objectKeys: string[];
  createdAt: number;
};

export type StrongTurnStateStorage = {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: {
    prefix?: string;
    startAfter?: string;
    limit?: number;
  }): Promise<Map<string, T>>;
  transaction<T>(
    closure: (transaction: StrongTurnStateStorage) => Promise<T>,
  ): Promise<T>;
};

const exactText = (value: unknown, max = 512): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/u.test(value);

const validIdentity = (identity: TurnStateIdentity): boolean =>
  exactText(identity.ownerId) &&
  exactText(identity.ownerGeneration) &&
  exactText(identity.threadId) &&
  exactText(identity.turnId) &&
  Number.isSafeInteger(identity.attemptGeneration) &&
  identity.attemptGeneration > 0;

const objectRecordKey = (key: string): string => `turn-state:v1:object:${key}`;
const operationRecordKey = (operationId: string): string =>
  `turn-state:v1:operation:${operationId}`;
const threadRecordKey = (workspaceHash: string, threadHash: string): string =>
  `turn-state:v1:thread:${workspaceHash}:${threadHash}`;
const workspaceRecordKey = (workspaceHash: string): string =>
  `turn-state:v1:workspace:${workspaceHash}`;
const retirementRecordKey = (operationId: string): string =>
  `turn-state:v1:retirement:${operationId}`;
const ownerMarkerKey = "turn-state:v1:owner";

const sameJson = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const listAll = async <T>(
  storage: StrongTurnStateStorage,
  prefix: string,
): Promise<Map<string, T>> => {
  const output = new Map<string, T>();
  let startAfter: string | undefined;
  for (;;) {
    const page = await storage.list<T>({
      prefix,
      ...(startAfter ? { startAfter } : {}),
      limit: 128,
    });
    for (const [key, value] of page) output.set(key, value);
    if (page.size < 128) return output;
    startAfter = [...page.keys()].at(-1);
    if (!startAfter) return output;
  }
};

const derivedIdentity = async (identity: TurnStateIdentity) => {
  if (!validIdentity(identity))
    throw new Error("Turn state identity is invalid.");
  const [ownerHash, workspaceHash, threadHash, turnHash] = await Promise.all([
    sha256Hex(identity.ownerId),
    sha256Hex(WORLD_REGISTRY_SEGMENT),
    sha256Hex(identity.threadId),
    sha256Hex(identity.turnId),
  ]);
  return { ownerHash, workspaceHash, threadHash, turnHash };
};

const validateNativeCheckpoint = (
  checkpoint: TurnStateNativeCheckpoint | undefined,
  historyCursor: string,
): void => {
  if (!checkpoint) return;
  if (
    checkpoint.engine !== "anthropic" ||
    !exactText(checkpoint.sessionId) ||
    checkpoint.cursor !== historyCursor ||
    checkpoint.tree.algorithm !== "sha256" ||
    !/^[0-9a-f]{64}$/u.test(checkpoint.tree.digest) ||
    !Number.isSafeInteger(checkpoint.tree.entries) ||
    checkpoint.tree.entries <= 0 ||
    !Number.isSafeInteger(checkpoint.tree.bytes) ||
    checkpoint.tree.bytes < 0 ||
    !/^[0-9a-f]{64}$/u.test(checkpoint.mac)
  ) {
    throw new Error("Native turn state checkpoint is invalid.");
  }
};

export type PreparedTurnStateOperation = {
  operationId: string;
  ownerHash: string;
  workspaceHash: string;
  threadHash: string;
  manifestId?: string;
  objectKeys: { native?: string };
  baseArchive?: TurnStateArchive;
  replayed: boolean;
};

export const prepareTurnStateOperation = async (
  storage: StrongTurnStateStorage,
  args: {
    identity: TurnStateIdentity;
    requestFingerprint: string;
    historyCursor: string;
    manifestId?: string;
    nativeOnly?: true;
    nativeCheckpoint?: TurnStateNativeCheckpoint;
    createdAt: number;
  },
): Promise<PreparedTurnStateOperation> => {
  if (
    !/^[0-9a-f]{64}$/u.test(args.requestFingerprint) ||
    !exactText(args.historyCursor, 1_024) ||
    (args.nativeOnly
      ? args.manifestId !== undefined
      : !/^[0-9a-f]{64}$/u.test(args.manifestId ?? "")) ||
    !Number.isSafeInteger(args.createdAt) ||
    args.createdAt < 0
  ) {
    throw new Error("Turn state preparation is invalid.");
  }
  validateNativeCheckpoint(args.nativeCheckpoint, args.historyCursor);
  const hashes = await derivedIdentity(args.identity);
  const operationId = await sha256Hex(
    JSON.stringify([
      TURN_STATE_SCHEMA_VERSION,
      args.identity.ownerGeneration,
      args.identity.threadId,
      args.identity.turnId,
      args.identity.attemptGeneration,
      args.requestFingerprint,
      args.historyCursor,
      args.manifestId ?? null,
    ]),
  );
  const base = `${TURN_STATE_OBJECT_PREFIX}/${hashes.ownerHash}/${hashes.workspaceHash}/${hashes.threadHash}/${hashes.turnHash}/${args.identity.attemptGeneration}-${operationId}`;
  const objectKeys = args.nativeCheckpoint
    ? { native: `${base}/native.sqsh` }
    : {};
  const operation: OperationRecord = {
    schemaVersion: TURN_STATE_SCHEMA_VERSION,
    identity: args.identity,
    ...hashes,
    operationId,
    requestFingerprint: args.requestFingerprint,
    historyCursor: args.historyCursor,
    ...(args.manifestId !== undefined ? { manifestId: args.manifestId } : {}),
    ...(args.nativeOnly ? { nativeOnly: true as const } : {}),
    ...(args.nativeCheckpoint
      ? { nativeCheckpoint: args.nativeCheckpoint }
      : {}),
    objectKeys,
    state: "prepared",
    createdAt: args.createdAt,
  };
  const preparedTx = await storage.transaction(async (tx) => {
    const marker = await tx.get<{ ownerHash?: string }>(ownerMarkerKey);
    if (marker && marker.ownerHash !== hashes.ownerHash) {
      throw new Error("Turn state owner registry mismatch.");
    }
    const thread = await tx.get<ThreadRecord>(
      threadRecordKey(hashes.workspaceHash, hashes.threadHash),
    );
    const baseArchive =
      args.nativeCheckpoint &&
      thread?.committed?.native?.format === TURN_STATE_CHUNKED_OBJECT_FORMAT
        ? thread.committed.native
        : undefined;
    const baseReferencedKeys = baseArchive
      ? [baseArchive.key, ...(baseArchive.referencedKeys ?? [])]
      : undefined;
    const key = operationRecordKey(operationId);
    const existing = await tx.get<OperationRecord>(key);
    if (existing) {
      const { baseReferencedKeys: _existingBase, ...existingWithoutBase } =
        existing;
      if (
        !sameJson(existingWithoutBase, operation) &&
        existing.state !== "committed"
      ) {
        throw new Error(
          "Turn state operation conflicts with its durable replay.",
        );
      }
      if (
        existing.requestFingerprint !== args.requestFingerprint ||
        existing.historyCursor !== args.historyCursor ||
        existing.manifestId !== args.manifestId ||
        existing.nativeOnly !== args.nativeOnly ||
        !sameJson(existing.identity, args.identity) ||
        !sameJson(existing.nativeCheckpoint, args.nativeCheckpoint) ||
        !sameJson(existing.objectKeys, objectKeys)
      ) {
        throw new Error(
          "Turn state operation conflicts with its durable replay.",
        );
      }
      return { replayed: true, baseArchive };
    }
    const workspaceState = await tx.get<WorkspaceRecord>(
      workspaceRecordKey(hashes.workspaceHash),
    );
    if (
      workspaceState &&
      (workspaceState.ownerHash !== hashes.ownerHash ||
        workspaceState.ownerGeneration !== args.identity.ownerGeneration)
    ) {
      throw new Error("Turn state workspace owner generation is stale.");
    }
    await tx.put(ownerMarkerKey, {
      schemaVersion: TURN_STATE_SCHEMA_VERSION,
      ownerHash: hashes.ownerHash,
    });
    if (!workspaceState) {
      await tx.put(workspaceRecordKey(hashes.workspaceHash), {
        schemaVersion: TURN_STATE_SCHEMA_VERSION,
        ownerHash: hashes.ownerHash,
        ownerGeneration: args.identity.ownerGeneration,
        workspaceHash: hashes.workspaceHash,
      } satisfies WorkspaceRecord);
    }
    await tx.put(key, {
      ...operation,
      ...(baseReferencedKeys ? { baseReferencedKeys } : {}),
    } satisfies OperationRecord);
    for (const kind of ["native"] as const) {
      const objectKey = objectKeys[kind];
      if (!objectKey) continue;
      const record: ObjectRecord = {
        schemaVersion: TURN_STATE_SCHEMA_VERSION,
        ownerHash: hashes.ownerHash,
        ownerGeneration: args.identity.ownerGeneration,
        workspaceHash: hashes.workspaceHash,
        threadHash: hashes.threadHash,
        operationId,
        kind,
        key: objectKey,
        state: "reserved",
      };
      await tx.put(objectRecordKey(objectKey), record);
    }
    return { replayed: false, baseArchive };
  });
  return {
    operationId,
    ownerHash: hashes.ownerHash,
    workspaceHash: hashes.workspaceHash,
    threadHash: hashes.threadHash,
    ...(args.manifestId !== undefined ? { manifestId: args.manifestId } : {}),
    objectKeys,
    ...(preparedTx.baseArchive ? { baseArchive: preparedTx.baseArchive } : {}),
    replayed: preparedTx.replayed,
  };
};

const validArchive = (archive: TurnStateArchive): boolean => {
  if (
    archive.schemaVersion !== TURN_STATE_SCHEMA_VERSION ||
    archive.kind !== "native" ||
    (archive.format !== TURN_STATE_OBJECT_FORMAT &&
      archive.format !== TURN_STATE_CHUNKED_OBJECT_FORMAT) ||
    !archive.key.startsWith(`${TURN_STATE_OBJECT_PREFIX}/`) ||
    !Number.isSafeInteger(archive.sizeBytes) ||
    archive.sizeBytes < 0 ||
    archive.sizeBytes > TURN_STATE_MAX_ARCHIVE_BYTES ||
    !/^[0-9a-f]{64}$/u.test(archive.sha256) ||
    !exactText(archive.etag, 512) ||
    archive.complete !== true
  ) {
    return false;
  }
  if (archive.format === TURN_STATE_OBJECT_FORMAT) {
    return (
      archive.referencedKeys === undefined && archive.treeDigest === undefined
    );
  }
  if (
    archive.treeDigest !== undefined &&
    !/^[0-9a-f]{64}$/u.test(archive.treeDigest)
  ) {
    return false;
  }
  if (archive.referencedKeys !== undefined) {
    if (
      !Array.isArray(archive.referencedKeys) ||
      archive.referencedKeys.length > TURN_STATE_MAX_REFERENCED_KEYS
    ) {
      return false;
    }
    const seen = new Set<string>();
    for (const refKey of archive.referencedKeys) {
      if (
        !exactText(refKey, 1_024) ||
        !refKey.startsWith(`${TURN_STATE_OBJECT_PREFIX}/`) ||
        refKey === archive.key ||
        seen.has(refKey)
      ) {
        return false;
      }
      seen.add(refKey);
    }
  }
  return true;
};

export const markTurnStateObjectUploaded = async (
  storage: StrongTurnStateStorage,
  args: { operationId: string; archive: TurnStateArchive },
): Promise<{ replayed: boolean }> => {
  if (
    !/^[0-9a-f]{64}$/u.test(args.operationId) ||
    !validArchive(args.archive)
  ) {
    throw new Error("Turn state archive descriptor is invalid.");
  }
  return await storage.transaction(async (tx) => {
    const operation = await tx.get<OperationRecord>(
      operationRecordKey(args.operationId),
    );
    const expectedKey = operation?.objectKeys[args.archive.kind];
    if (!operation || expectedKey !== args.archive.key) {
      throw new Error("Turn state archive was not pre-registered.");
    }
    const key = objectRecordKey(args.archive.key);
    const existing = await tx.get<ObjectRecord>(key);
    if (!existing || existing.operationId !== args.operationId) {
      throw new Error("Turn state archive reservation is missing.");
    }
    if (existing.descriptor) {
      if (!sameJson(existing.descriptor, args.archive)) {
        throw new Error(
          "Turn state archive replay conflicts with durable bytes.",
        );
      }
      return { replayed: true };
    }
    if (args.archive.referencedKeys?.length) {
      const threadPrefix = `${TURN_STATE_OBJECT_PREFIX}/${operation.ownerHash}/${operation.workspaceHash}/${operation.threadHash}/`;
      for (const refKey of args.archive.referencedKeys) {
        if (!refKey.startsWith(threadPrefix)) {
          throw new Error(
            "Turn state archive referenced key escaped its thread scope.",
          );
        }
        const refRecord = await tx.get<ObjectRecord>(objectRecordKey(refKey));
        if (
          !refRecord ||
          refRecord.ownerHash !== operation.ownerHash ||
          refRecord.ownerGeneration !== operation.identity.ownerGeneration ||
          refRecord.workspaceHash !== operation.workspaceHash ||
          refRecord.threadHash !== operation.threadHash ||
          refRecord.state !== "referenced"
        ) {
          throw new Error(
            "Turn state archive references an unreferenced or retiring object.",
          );
        }
      }
    }
    await tx.put(key, {
      ...existing,
      state: "uploaded",
      descriptor: args.archive,
    } satisfies ObjectRecord);
    return { replayed: false };
  });
};

export const commitTurnStateOperation = async (
  storage: StrongTurnStateStorage,
  args: { operationId: string },
): Promise<{
  candidate: TurnStateCandidate;
  workspaceHead?: TurnStateWorkspaceHead;
  replayed: boolean;
}> => {
  if (!/^[0-9a-f]{64}$/u.test(args.operationId)) {
    throw new Error("Turn state operation id is invalid.");
  }
  return await storage.transaction(async (tx) => {
    const operationKey = operationRecordKey(args.operationId);
    const operation = await tx.get<OperationRecord>(operationKey);
    if (!operation) throw new Error("Turn state operation is missing.");
    const threadKey = threadRecordKey(
      operation.workspaceHash,
      operation.threadHash,
    );
    const thread =
      (await tx.get<ThreadRecord>(threadKey)) ??
      ({
        schemaVersion: TURN_STATE_SCHEMA_VERSION,
        ownerHash: operation.ownerHash,
        ownerGeneration: operation.identity.ownerGeneration,
        workspaceHash: operation.workspaceHash,
        threadHash: operation.threadHash,
        threadId: operation.identity.threadId,
        candidates: [],
      } satisfies ThreadRecord);
    if (
      thread.ownerHash !== operation.ownerHash ||
      thread.ownerGeneration !== operation.identity.ownerGeneration ||
      thread.threadId !== operation.identity.threadId
    ) {
      throw new Error("Turn state thread owner generation is stale.");
    }
    const workspaceState = await tx.get<WorkspaceRecord>(
      workspaceRecordKey(operation.workspaceHash),
    );
    if (
      !workspaceState ||
      workspaceState.ownerHash !== operation.ownerHash ||
      workspaceState.ownerGeneration !== operation.identity.ownerGeneration
    ) {
      throw new Error("Turn state workspace owner generation is stale.");
    }
    const existing = [
      ...(thread.committed ? [thread.committed] : []),
      ...thread.candidates,
    ].find((candidate) => candidate.operationId === args.operationId);
    const workspaceHead: TurnStateWorkspaceHead | undefined =
      operation.manifestId !== undefined
        ? {
            historyCursor: operation.historyCursor,
            manifestId: operation.manifestId,
          }
        : undefined;
    if (operation.state === "committed") {
      if (!existing || existing.receipt !== operation.receipt) {
        throw new Error("Turn state committed receipt is inconsistent.");
      }
      return {
        candidate: existing,
        ...(workspaceHead ? { workspaceHead } : {}),
        replayed: true,
      };
    }
    const nativeRecord = operation.objectKeys.native
      ? await tx.get<ObjectRecord>(objectRecordKey(operation.objectKeys.native))
      : undefined;
    if (
      operation.objectKeys.native &&
      (nativeRecord?.state !== "uploaded" || !nativeRecord.descriptor)
    ) {
      throw new Error("Turn state operation has incomplete archive uploads.");
    }
    if (
      thread.candidates.some(
        (candidate) => candidate.historyCursor === operation.historyCursor,
      )
    ) {
      throw new Error(
        "Turn state history cursor already has another candidate.",
      );
    }
    if (thread.candidates.length >= MAX_CANDIDATES) {
      throw new Error("Turn state candidate capacity is exhausted.");
    }
    const receipt = await sha256Hex(
      JSON.stringify([
        TURN_STATE_SCHEMA_VERSION,
        operation.operationId,
        operation.requestFingerprint,
        operation.historyCursor,
        operation.manifestId ?? null,
        nativeRecord?.descriptor ?? null,
        operation.nativeCheckpoint ?? null,
      ]),
    );
    const candidate: TurnStateCandidate = {
      schemaVersion: TURN_STATE_SCHEMA_VERSION,
      operationId: operation.operationId,
      requestFingerprint: operation.requestFingerprint,
      historyCursor: operation.historyCursor,
      ...(workspaceHead ? { workspace: workspaceHead } : {}),
      ...(nativeRecord?.descriptor ? { native: nativeRecord.descriptor } : {}),
      ...(operation.nativeCheckpoint
        ? { nativeCheckpoint: operation.nativeCheckpoint }
        : {}),
      receipt,
      createdAt: operation.createdAt,
    };
    const updatedThread: ThreadRecord = {
      ...thread,
      candidates: [...thread.candidates, candidate],
    };
    await tx.put(threadKey, updatedThread);
    for (const record of [nativeRecord]) {
      if (!record) continue;
      await tx.put(objectRecordKey(record.key), {
        ...record,
        state: "referenced",
      } satisfies ObjectRecord);
    }
    await tx.put(operationKey, {
      ...operation,
      state: "committed",
      receipt,
    } satisfies OperationRecord);
    if (operation.baseReferencedKeys?.length) {
      const liveKeys = await collectThreadLiveKeys(
        tx,
        updatedThread,
        operation.ownerHash,
        operation.identity.ownerGeneration,
        operation.workspaceHash,
        operation.threadHash,
        operation.operationId,
      );
      await retireUnreferencedKeys(
        tx,
        operation.baseReferencedKeys,
        liveKeys,
        operation.ownerHash,
        operation.identity.ownerGeneration,
        operation.workspaceHash,
        operation.threadHash,
        operation.createdAt,
      );
    }
    return {
      candidate,
      ...(workspaceHead ? { workspaceHead } : {}),
      replayed: false,
    };
  });
};

const retireOperationObjects = async (
  tx: StrongTurnStateStorage,
  operationId: string,
  objectKeys: string[],
  ownerHash: string,
  ownerGeneration: string,
  workspaceHash: string,
  threadHash: string,
  now: number,
): Promise<void> => {
  if (objectKeys.length === 0) return;
  const key = retirementRecordKey(operationId);
  const existing = await tx.get<RetirementRecord>(key);
  if (
    existing &&
    (existing.ownerHash !== ownerHash ||
      existing.ownerGeneration !== ownerGeneration ||
      existing.workspaceHash !== workspaceHash ||
      existing.operationId !== operationId)
  ) {
    throw new Error("Turn state retirement identity conflicts.");
  }
  const mergedKeys = [
    ...new Set([...(existing?.objectKeys ?? []), ...objectKeys]),
  ];
  await tx.put(key, {
    schemaVersion: TURN_STATE_SCHEMA_VERSION,
    ownerHash,
    ownerGeneration,
    workspaceHash,
    threadHash: existing?.threadHash ?? threadHash,
    operationId,
    objectKeys: mergedKeys,
    createdAt: existing?.createdAt ?? now,
  } satisfies RetirementRecord);
  for (const objectKey of objectKeys) {
    const record = await tx.get<ObjectRecord>(objectRecordKey(objectKey));
    if (record) {
      await tx.put(objectRecordKey(objectKey), {
        ...record,
        state: "retiring",
      } satisfies ObjectRecord);
    }
  }
};

const archiveKeysOf = (archive: TurnStateArchive | undefined): string[] =>
  archive ? [archive.key, ...(archive.referencedKeys ?? [])] : [];

const collectThreadPreparedKeys = async (
  tx: StrongTurnStateStorage,
  ownerHash: string,
  ownerGeneration: string,
  workspaceHash: string,
  threadHash: string,
  excludeOperationId?: string,
): Promise<Set<string>> => {
  const keys = new Set<string>();
  const ops = await listAll<OperationRecord>(tx, "turn-state:v1:operation:");
  for (const op of ops.values()) {
    if (
      op.state !== "prepared" ||
      op.operationId === excludeOperationId ||
      op.ownerHash !== ownerHash ||
      op.identity.ownerGeneration !== ownerGeneration ||
      op.workspaceHash !== workspaceHash ||
      op.threadHash !== threadHash
    ) {
      continue;
    }
    if (op.objectKeys.native) keys.add(op.objectKeys.native);
    for (const refKey of op.baseReferencedKeys ?? []) keys.add(refKey);
  }
  return keys;
};

const collectThreadLiveKeys = async (
  tx: StrongTurnStateStorage,
  thread: ThreadRecord | undefined,
  ownerHash: string,
  ownerGeneration: string,
  workspaceHash: string,
  threadHash: string,
  excludeOperationId?: string,
): Promise<Set<string>> => {
  const liveKeys = await collectThreadPreparedKeys(
    tx,
    ownerHash,
    ownerGeneration,
    workspaceHash,
    threadHash,
    excludeOperationId,
  );
  if (thread) {
    for (const candidate of [
      ...(thread.committed ? [thread.committed] : []),
      ...thread.candidates,
    ]) {
      for (const key of archiveKeysOf(candidate.native)) liveKeys.add(key);
    }
  }
  return liveKeys;
};

const retireUnreferencedKeys = async (
  tx: StrongTurnStateStorage,
  candidateKeys: readonly string[],
  liveKeys: ReadonlySet<string>,
  ownerHash: string,
  ownerGeneration: string,
  workspaceHash: string,
  threadHash: string,
  now: number,
): Promise<void> => {
  const keysByOperation = new Map<string, Set<string>>();
  for (const objectKey of candidateKeys) {
    if (liveKeys.has(objectKey)) continue;
    const record = await tx.get<ObjectRecord>(objectRecordKey(objectKey));
    if (!record || record.state === "retiring") continue;
    let bucket = keysByOperation.get(record.operationId);
    if (!bucket) {
      bucket = new Set<string>();
      keysByOperation.set(record.operationId, bucket);
    }
    bucket.add(objectKey);
  }
  for (const [operationId, objectKeys] of keysByOperation) {
    await retireOperationObjects(
      tx,
      operationId,
      [...objectKeys].sort(),
      ownerHash,
      ownerGeneration,
      workspaceHash,
      threadHash,
      now,
    );
  }
};

const retireThreadCandidates = async (
  tx: StrongTurnStateStorage,
  candidates: TurnStateCandidate[],
  liveKeys: ReadonlySet<string>,
  ownerHash: string,
  ownerGeneration: string,
  workspaceHash: string,
  threadHash: string,
  now: number,
): Promise<void> => {
  const keysByOperation = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    for (const objectKey of archiveKeysOf(candidate.native)) {
      if (liveKeys.has(objectKey)) continue;
      const record = await tx.get<ObjectRecord>(objectRecordKey(objectKey));
      if (record && record.state === "retiring") continue;
      const owningOpId = record?.operationId ?? candidate.operationId;
      let bucket = keysByOperation.get(owningOpId);
      if (!bucket) {
        bucket = new Set<string>();
        keysByOperation.set(owningOpId, bucket);
      }
      bucket.add(objectKey);
    }
  }
  for (const [operationId, objectKeys] of keysByOperation) {
    await retireOperationObjects(
      tx,
      operationId,
      [...objectKeys].sort(),
      ownerHash,
      ownerGeneration,
      workspaceHash,
      threadHash,
      now,
    );
  }
};

const upsertActivePin = (
  pins: TurnStateActivePin[] | undefined,
  pin: TurnStateActivePin,
): TurnStateActivePin[] => {
  const cutoff = pin.pinnedAt - TURN_STATE_ACTIVE_PIN_TTL_MS;
  const kept = (pins ?? []).filter(
    (entry) => entry.turnId !== pin.turnId && entry.pinnedAt > cutoff,
  );
  kept.push(pin);
  return kept.length > MAX_ACTIVE_PINS ? kept.slice(-MAX_ACTIVE_PINS) : kept;
};

const threadHasActivePin = (
  pins: TurnStateActivePin[] | undefined,
  now: number,
  activeTurnIds: ReadonlySet<string> | undefined,
  activeLeaseIds: ReadonlySet<string> | undefined,
): boolean => {
  if (!pins || pins.length === 0) return false;
  if (activeTurnIds !== undefined || activeLeaseIds !== undefined) {
    return pins.some(
      (pin) =>
        Boolean(activeTurnIds?.has(pin.turnId)) ||
        Boolean(pin.leaseId && activeLeaseIds?.has(pin.leaseId)),
    );
  }
  return pins.some((pin) => now - pin.pinnedAt < TURN_STATE_ACTIVE_PIN_TTL_MS);
};

export type PublishedTurnStateWorkspace = {
  workspaceHead?: TurnStateWorkspaceHead;
  publicationReceipt: string;
  replayed: boolean;
};

export const publishTurnStateWorkspace = async (
  storage: StrongTurnStateStorage,
  args: {
    identity: Pick<
      TurnStateIdentity,
      "ownerId" | "ownerGeneration" | "threadId"
    >;
    canonicalHistoryCursor: string;
    operationId: string;
  },
): Promise<PublishedTurnStateWorkspace> => {
  if (
    !exactText(args.canonicalHistoryCursor, 1_024) ||
    !/^[0-9a-f]{64}$/u.test(args.operationId)
  ) {
    throw new Error("Turn state workspace publication is invalid.");
  }
  const hashes = await derivedIdentity({
    ...args.identity,
    turnId: "publish-workspace",
    attemptGeneration: 1,
  });
  return await storage.transaction(async (tx) => {
    const workspaceKey = workspaceRecordKey(hashes.workspaceHash);
    const threadKey = threadRecordKey(hashes.workspaceHash, hashes.threadHash);
    const [workspaceState, thread, operation] = await Promise.all([
      tx.get<WorkspaceRecord>(workspaceKey),
      tx.get<ThreadRecord>(threadKey),
      tx.get<OperationRecord>(operationRecordKey(args.operationId)),
    ]);
    if (
      !workspaceState ||
      workspaceState.ownerHash !== hashes.ownerHash ||
      workspaceState.ownerGeneration !== args.identity.ownerGeneration
    ) {
      throw new Error("Turn state workspace owner mismatch.");
    }
    if (
      !thread ||
      thread.ownerHash !== hashes.ownerHash ||
      thread.ownerGeneration !== args.identity.ownerGeneration ||
      thread.threadId !== args.identity.threadId
    ) {
      throw new Error("Turn state workspace origin thread is missing.");
    }
    if (
      !operation ||
      operation.state !== "committed" ||
      operation.ownerHash !== hashes.ownerHash ||
      operation.identity.ownerGeneration !== args.identity.ownerGeneration ||
      operation.threadHash !== hashes.threadHash ||
      operation.historyCursor !== args.canonicalHistoryCursor
    ) {
      throw new Error("Turn state workspace operation is missing.");
    }
    const matchingThreadState = [
      ...(thread.committed ? [thread.committed] : []),
      ...thread.candidates,
    ].some(
      (candidate) =>
        candidate.operationId === args.operationId &&
        candidate.historyCursor === args.canonicalHistoryCursor,
    );
    if (!matchingThreadState) {
      throw new Error("Turn state workspace transcript authority is missing.");
    }
    const publicationReceipt =
      operation.publicationReceipt ??
      (await sha256Hex(
        JSON.stringify([
          TURN_STATE_SCHEMA_VERSION,
          hashes.ownerHash,
          args.identity.ownerGeneration,
          hashes.workspaceHash,
          hashes.threadHash,
          args.operationId,
          args.canonicalHistoryCursor,
          "workspace-published",
        ]),
      ));
    const workspaceHead: TurnStateWorkspaceHead | undefined =
      operation.nativeOnly || operation.manifestId === undefined
        ? undefined
        : {
            historyCursor: operation.historyCursor,
            manifestId: operation.manifestId,
          };
    if (operation.publicationReceipt) {
      return {
        ...(workspaceHead ? { workspaceHead } : {}),
        publicationReceipt,
        replayed: true,
      };
    }
    if (workspaceHead) {
      await tx.put(workspaceKey, {
        ...workspaceState,
        head: workspaceHead,
      } satisfies WorkspaceRecord);
    }
    await tx.put(operationRecordKey(args.operationId), {
      ...operation,
      publicationReceipt,
    } satisfies OperationRecord);
    return {
      ...(workspaceHead ? { workspaceHead } : {}),
      publicationReceipt,
      replayed: false,
    };
  });
};

export type ResolvedTurnState = {
  registryPresent: boolean;
  workspace?: TurnStateWorkspaceHead;
  workspacePublication?: {
    operationId: string;
    publishable: boolean;
  };
  threadRegistryPresent: boolean;
  restore?: TurnStateCandidate;
  confirmationRequired: boolean;
};

export const resolveTurnState = async (
  storage: StrongTurnStateStorage,
  args: {
    identity: Pick<
      TurnStateIdentity,
      "ownerId" | "ownerGeneration" | "threadId"
    >;
    canonicalHistoryCursor: string;
    requireNative: boolean;
    activePin?: {
      turnId: string;
      leaseId?: string;
      now: number;
    };
  },
): Promise<ResolvedTurnState> => {
  if (!exactText(args.canonicalHistoryCursor, 1_024)) {
    throw new Error("Canonical turn state cursor is invalid.");
  }
  if (
    args.activePin &&
    (!exactText(args.activePin.turnId) ||
      (args.activePin.leaseId !== undefined &&
        !exactText(args.activePin.leaseId)) ||
      !Number.isSafeInteger(args.activePin.now) ||
      args.activePin.now < 0)
  ) {
    throw new Error("Turn state active pin is invalid.");
  }
  const hashes = await derivedIdentity({
    ...args.identity,
    ownerGeneration: args.identity.ownerGeneration,
    turnId: "resolve",
    attemptGeneration: 1,
  });
  return await storage.transaction(async (tx) => {
    const threadKey = threadRecordKey(hashes.workspaceHash, hashes.threadHash);
    const [workspaceState, thread] = await Promise.all([
      tx.get<WorkspaceRecord>(workspaceRecordKey(hashes.workspaceHash)),
      tx.get<ThreadRecord>(threadKey),
    ]);
    if (
      workspaceState &&
      (workspaceState.ownerHash !== hashes.ownerHash ||
        workspaceState.ownerGeneration !== args.identity.ownerGeneration)
    ) {
      throw new Error("Turn state workspace owner mismatch.");
    }
    if (
      thread &&
      (thread.ownerHash !== hashes.ownerHash ||
        thread.ownerGeneration !== args.identity.ownerGeneration ||
        thread.threadId !== args.identity.threadId)
    ) {
      throw new Error("Turn state thread owner mismatch.");
    }
    const workspace = workspaceState?.head;
    const matchingCommitted =
      thread?.committed?.historyCursor === args.canonicalHistoryCursor
        ? thread.committed
        : undefined;
    const matchingCandidate = thread?.candidates.find(
      (candidate) => candidate.historyCursor === args.canonicalHistoryCursor,
    );
    const matchingOperation = matchingCandidate
      ? await tx.get<OperationRecord>(
          operationRecordKey(matchingCandidate.operationId),
        )
      : undefined;
    const workspacePublication =
      matchingCandidate &&
      matchingOperation?.state === "committed" &&
      !matchingOperation.publicationReceipt
        ? {
            operationId: matchingCandidate.operationId,
            publishable: true,
          }
        : undefined;
    const restore = matchingCommitted ?? matchingCandidate;
    if (
      restore &&
      args.requireNative &&
      args.canonicalHistoryCursor !== "v1:empty"
    ) {
      if (!restore?.native || !restore.nativeCheckpoint) {
        throw new Error("Canonical native turn state is missing.");
      }
    }
    if (thread && args.activePin) {
      await tx.put(threadKey, {
        ...thread,
        activePins: upsertActivePin(thread.activePins, {
          turnId: args.activePin.turnId,
          ...(args.activePin.leaseId ? { leaseId: args.activePin.leaseId } : {}),
          pinnedAt: args.activePin.now,
        }),
      } satisfies ThreadRecord);
    }
    return {
      registryPresent: Boolean(workspaceState || thread),
      ...(workspace ? { workspace } : {}),
      ...(workspacePublication ? { workspacePublication } : {}),
      threadRegistryPresent: Boolean(thread),
      ...(restore ? { restore } : {}),
      confirmationRequired: Boolean(
        matchingCandidate && restore === matchingCandidate,
      ),
    };
  });
};

export type ConfirmedTurnStateRestore = {
  thread?: {
    restore: TurnStateCandidate;
    promoted: boolean;
    replayed: boolean;
  };
  confirmationReceipt: string;
};

export const confirmTurnStateRestore = async (
  storage: StrongTurnStateStorage,
  args: {
    identity: Pick<
      TurnStateIdentity,
      "ownerId" | "ownerGeneration" | "threadId"
    >;
    canonicalHistoryCursor: string;
    threadOperationId?: string;
    now: number;
    activePin?: {
      turnId: string;
      leaseId?: string;
    };
  },
): Promise<ConfirmedTurnStateRestore> => {
  if (
    !exactText(args.canonicalHistoryCursor, 1_024) ||
    !args.threadOperationId ||
    (args.threadOperationId !== undefined &&
      !/^[0-9a-f]{64}$/u.test(args.threadOperationId)) ||
    !Number.isSafeInteger(args.now) ||
    args.now < 0
  ) {
    throw new Error("Turn state restore confirmation is invalid.");
  }
  const hashes = await derivedIdentity({
    ...args.identity,
    turnId: "confirm-restore",
    attemptGeneration: 1,
  });
  return await storage.transaction(async (tx) => {
    const threadKey = threadRecordKey(hashes.workspaceHash, hashes.threadHash);
    const thread = await tx.get<ThreadRecord>(threadKey);
    if (
      thread &&
      (thread.ownerHash !== hashes.ownerHash ||
        thread.ownerGeneration !== args.identity.ownerGeneration ||
        thread.threadId !== args.identity.threadId)
    ) {
      throw new Error("Turn state thread owner mismatch.");
    }
    const exactThreadCandidate = (
      candidate: TurnStateCandidate | undefined,
    ): candidate is TurnStateCandidate =>
      Boolean(
        candidate &&
        candidate.operationId === args.threadOperationId &&
        candidate.historyCursor === args.canonicalHistoryCursor,
      );
    const confirmationReceipt = await sha256Hex(
      JSON.stringify([
        TURN_STATE_SCHEMA_VERSION,
        hashes.ownerHash,
        args.identity.ownerGeneration,
        hashes.workspaceHash,
        hashes.threadHash,
        args.threadOperationId ?? null,
        args.canonicalHistoryCursor,
        "restore-confirmed",
      ]),
    );
    let threadConfirmation: ConfirmedTurnStateRestore["thread"];
    if (args.threadOperationId) {
      if (!thread) throw new Error("Turn state restore thread is missing.");
      const nextActivePins = args.activePin
        ? upsertActivePin(thread.activePins, {
            turnId: args.activePin.turnId,
            ...(args.activePin.leaseId
              ? { leaseId: args.activePin.leaseId }
              : {}),
            pinnedAt: args.now,
          })
        : thread.activePins;
      if (exactThreadCandidate(thread.committed)) {
        if (args.activePin) {
          await tx.put(threadKey, {
            ...thread,
            ...(nextActivePins ? { activePins: nextActivePins } : {}),
          } satisfies ThreadRecord);
        }
        threadConfirmation = {
          restore: thread.committed!,
          promoted: false,
          replayed: true,
        };
      } else {
        const restore = thread.candidates.find(exactThreadCandidate);
        if (!restore) {
          throw new Error("Turn state restore candidate is no longer current.");
        }
        const retired = [
          ...(thread.committed ? [thread.committed] : []),
          ...thread.candidates.filter(
            (candidate) => candidate.operationId !== restore.operationId,
          ),
        ];
        const liveKeys = await collectThreadPreparedKeys(
          tx,
          thread.ownerHash,
          thread.ownerGeneration,
          thread.workspaceHash,
          thread.threadHash,
        );
        for (const key of archiveKeysOf(restore.native)) liveKeys.add(key);
        await retireThreadCandidates(
          tx,
          retired,
          liveKeys,
          thread.ownerHash,
          thread.ownerGeneration,
          thread.workspaceHash,
          thread.threadHash,
          args.now,
        );
        await tx.put(threadKey, {
          ...thread,
          committed: restore,
          candidates: [],
          ...(nextActivePins ? { activePins: nextActivePins } : {}),
        } satisfies ThreadRecord);
        threadConfirmation = {
          restore,
          promoted: true,
          replayed: false,
        };
      }
    }
    return {
      ...(threadConfirmation ? { thread: threadConfirmation } : {}),
      confirmationReceipt,
    };
  });
};

export type TurnStateObjectStore = {
  list(
    prefix: string,
    cursor?: string,
  ): Promise<{
    keys: string[];
    cursor?: string;
    complete: boolean;
  }>;
  delete(key: string): Promise<void>;
  head(key: string): Promise<{ size: number; etag: string } | null>;
};

const retireExpiredTurnState = async (
  storage: StrongTurnStateStorage,
  args: {
    ownerHash: string;
    ownerGeneration: string;
    now: number;
    maxAgeMs: number;
    limit: number;
    activeTurnIds?: ReadonlySet<string>;
    activeLeaseIds?: ReadonlySet<string>;
  },
): Promise<{ pending: boolean }> => {
  const {
    ownerHash,
    ownerGeneration,
    now,
    maxAgeMs,
    limit,
    activeTurnIds,
    activeLeaseIds,
  } = args;
  let remainingBudget = limit;
  let pending = false;

  const preparedCutoff = Math.min(
    maxAgeMs,
    TURN_STATE_PREPARED_OPERATION_MAX_AGE_MS,
  );

  const threads = [
    ...(await listAll<ThreadRecord>(storage, "turn-state:v1:thread:")).entries(),
  ]
    .filter(
      ([, record]) =>
        record.ownerHash === ownerHash &&
        record.ownerGeneration === ownerGeneration,
    )
    .sort(([left], [right]) => left.localeCompare(right));

  for (const [threadKey, record] of threads) {
    const all = [
      ...(record.committed ? [record.committed] : []),
      ...record.candidates,
    ];
    const latestCreatedAt = all.reduce(
      (max, candidate) => Math.max(max, candidate.createdAt),
      0,
    );
    if (all.length > 0 && now - latestCreatedAt < maxAgeMs) continue;
    if (
      threadHasActivePin(record.activePins, now, activeTurnIds, activeLeaseIds)
    ) {
      continue;
    }
    if (remainingBudget <= 0) {
      pending = true;
      break;
    }
    remainingBudget -= 1;
    await storage.transaction(async (tx) => {
      const current = await tx.get<ThreadRecord>(threadKey);
      if (
        !current ||
        current.ownerHash !== ownerHash ||
        current.ownerGeneration !== ownerGeneration
      ) {
        return;
      }
      const currentAll = [
        ...(current.committed ? [current.committed] : []),
        ...current.candidates,
      ];
      const currentLatest = currentAll.reduce(
        (max, candidate) => Math.max(max, candidate.createdAt),
        0,
      );
      if (currentAll.length > 0 && now - currentLatest < maxAgeMs) return;
      if (
        threadHasActivePin(
          current.activePins,
          now,
          activeTurnIds,
          activeLeaseIds,
        )
      ) {
        return;
      }
      // Do not expire a thread while a live or non-expired prepared operation
      // is still in flight on it.
      const ops = await listAll<OperationRecord>(tx, "turn-state:v1:operation:");
      for (const op of ops.values()) {
        if (
          op.state === "prepared" &&
          op.ownerHash === current.ownerHash &&
          op.identity.ownerGeneration === current.ownerGeneration &&
          op.workspaceHash === current.workspaceHash &&
          op.threadHash === current.threadHash &&
          (now - op.createdAt < preparedCutoff ||
            Boolean(activeTurnIds?.has(op.identity.turnId)))
        ) {
          return;
        }
      }
      await retireThreadCandidates(
        tx,
        currentAll,
        new Set<string>(),
        current.ownerHash,
        current.ownerGeneration,
        current.workspaceHash,
        current.threadHash,
        now,
      );
      for (const candidate of currentAll) {
        if (candidate.native) continue;
        const operationKey = operationRecordKey(candidate.operationId);
        const operation = await tx.get<OperationRecord>(operationKey);
        if (operation?.operationId === candidate.operationId) {
          await tx.delete(operationKey);
        }
      }
      await tx.delete(threadKey);
    });
  }

  const operations = [
    ...(
      await listAll<OperationRecord>(storage, "turn-state:v1:operation:")
    ).entries(),
  ]
    .filter(
      ([, record]) =>
        record.ownerHash === ownerHash &&
        record.identity.ownerGeneration === ownerGeneration &&
        record.state === "prepared" &&
        now - record.createdAt >= preparedCutoff &&
        !activeTurnIds?.has(record.identity.turnId),
    )
    .sort(([left], [right]) => left.localeCompare(right));

  for (const [operationKey] of operations) {
    if (remainingBudget <= 0) {
      pending = true;
      break;
    }
    remainingBudget -= 1;
    await storage.transaction(async (tx) => {
      const current = await tx.get<OperationRecord>(operationKey);
      if (
        !current ||
        current.ownerHash !== ownerHash ||
        current.identity.ownerGeneration !== ownerGeneration ||
        current.state !== "prepared" ||
        now - current.createdAt < preparedCutoff ||
        activeTurnIds?.has(current.identity.turnId)
      ) {
        return;
      }
      if (current.objectKeys.native) {
        await retireOperationObjects(
          tx,
          current.operationId,
          [current.objectKeys.native],
          current.ownerHash,
          current.identity.ownerGeneration,
          current.workspaceHash,
          current.threadHash,
          now,
        );
      } else {
        await tx.delete(operationKey);
      }
      if (current.baseReferencedKeys?.length) {
        const thread = await tx.get<ThreadRecord>(
          threadRecordKey(current.workspaceHash, current.threadHash),
        );
        const liveKeys = await collectThreadLiveKeys(
          tx,
          thread,
          current.ownerHash,
          current.identity.ownerGeneration,
          current.workspaceHash,
          current.threadHash,
          current.operationId,
        );
        await retireUnreferencedKeys(
          tx,
          current.baseReferencedKeys,
          liveKeys,
          current.ownerHash,
          current.identity.ownerGeneration,
          current.workspaceHash,
          current.threadHash,
          now,
        );
      }
    });
  }

  return { pending };
};

export const drainTurnStateRetirements = async (
  storage: StrongTurnStateStorage,
  objectStore: TurnStateObjectStore,
  args: {
    ownerId: string;
    ownerGeneration: string;
    limit?: number;
    now?: number;
    maxAgeMs?: number;
    activeTurnIds?: ReadonlySet<string>;
    activeLeaseIds?: ReadonlySet<string>;
  },
): Promise<{ pending: boolean; deleted: number; completed: number }> => {
  if (!exactText(args.ownerId) || !exactText(args.ownerGeneration)) {
    throw new Error("Turn state retirement identity is invalid.");
  }
  const limit = args.limit ?? 32;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 128) {
    throw new Error("Turn state retirement limit is invalid.");
  }
  const now = args.now ?? Date.now();
  const maxAgeMs = args.maxAgeMs ?? TURN_STATE_CHECKPOINT_MAX_AGE_MS;
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(maxAgeMs) ||
    maxAgeMs <= 0
  ) {
    throw new Error("Turn state retirement expiry window is invalid.");
  }
  const ownerHash = await sha256Hex(args.ownerId);
  const expired = await retireExpiredTurnState(storage, {
    ownerHash,
    ownerGeneration: args.ownerGeneration,
    now,
    maxAgeMs,
    limit,
    ...(args.activeTurnIds ? { activeTurnIds: args.activeTurnIds } : {}),
    ...(args.activeLeaseIds ? { activeLeaseIds: args.activeLeaseIds } : {}),
  });
  const prefix = `${TURN_STATE_OBJECT_PREFIX}/${ownerHash}/`;
  const retirements = [
    ...(
      await listAll<RetirementRecord>(storage, "turn-state:v1:retirement:")
    ).entries(),
  ]
    .filter(
      ([, record]) =>
        record.ownerHash === ownerHash &&
        record.ownerGeneration === args.ownerGeneration,
    )
    .sort(([left], [right]) => left.localeCompare(right));
  let pending = expired.pending || retirements.length > limit;
  let deleted = 0;
  let completed = 0;
  for (const [retirementKey, retirement] of retirements.slice(0, limit)) {
    let empty = true;
    for (const objectKey of retirement.objectKeys) {
      if (!objectKey.startsWith(prefix)) {
        empty = false;
        pending = true;
        continue;
      }
      try {
        await objectStore.delete(objectKey);
        if (await objectStore.head(objectKey)) {
          empty = false;
          pending = true;
        } else {
          deleted += 1;
        }
      } catch {
        empty = false;
        pending = true;
      }
    }
    if (!empty) continue;
    const cleared = await storage.transaction(async (tx) => {
      const current = await tx.get<RetirementRecord>(retirementKey);
      if (!current || !sameJson(current, retirement)) return false;
      for (const objectKey of current.objectKeys) {
        const object = await tx.get<ObjectRecord>(objectRecordKey(objectKey));
        if (
          object &&
          (object.operationId !== current.operationId ||
            object.state !== "retiring")
        ) {
          throw new Error("Turn state retirement object was re-referenced.");
        }
        if (object) await tx.delete(objectRecordKey(objectKey));
      }
      const operationKey = operationRecordKey(current.operationId);
      const operation = await tx.get<OperationRecord>(operationKey);
      if (operation?.operationId === current.operationId) {
        await tx.delete(operationKey);
      }
      await tx.delete(retirementKey);
      return true;
    });
    if (cleared) completed += 1;
  }
  const remaining = [
    ...(
      await listAll<RetirementRecord>(storage, "turn-state:v1:retirement:")
    ).values(),
  ].some(
    (record) =>
      record.ownerHash === ownerHash &&
      record.ownerGeneration === args.ownerGeneration,
  );
  return { pending: pending || remaining, deleted, completed };
};

const registryScopeMatches = (
  record: { ownerHash?: string },
  ownerHash: string,
): boolean => record.ownerHash === ownerHash;

export const purgeTurnState = async (
  storage: StrongTurnStateStorage,
  objectStore: TurnStateObjectStore,
  args: {
    ownerId: string;
    ownerPurgeFence: "blocked";
  },
): Promise<{
  pending: boolean;
  deleted: number;
  receipt?: string;
  prefix: string;
}> => {
  if (args.ownerPurgeFence !== "blocked" || !exactText(args.ownerId)) {
    throw new Error("Turn state purge requires the blocked owner fence.");
  }
  const ownerHash = await sha256Hex(args.ownerId);
  const prefix = `${TURN_STATE_OBJECT_PREFIX}/${ownerHash}/`;
  const registryObjects = await listAll<ObjectRecord>(
    storage,
    "turn-state:v1:object:",
  );
  const expected = new Set(
    [...registryObjects.values()]
      .filter((record) => registryScopeMatches(record, ownerHash))
      .map((record) => record.key),
  );
  let cursor: string | undefined;
  for (;;) {
    const page = await objectStore.list(prefix, cursor);
    for (const key of page.keys) {
      if (!key.startsWith(prefix)) {
        throw new Error("Turn state object store escaped its purge prefix.");
      }
      expected.add(key);
    }
    if (page.complete) break;
    if (!page.cursor || page.cursor === cursor) {
      throw new Error("Turn state object listing did not advance.");
    }
    cursor = page.cursor;
  }
  let deleted = 0;
  let pending = false;
  for (const key of [...expected].sort()) {
    const recordKey = objectRecordKey(key);
    const record = await storage.get<ObjectRecord>(recordKey);
    if (record && registryScopeMatches(record, ownerHash)) {
      await storage.put(recordKey, { ...record, state: "retiring" });
    }
    try {
      await objectStore.delete(key);
      if (await objectStore.head(key)) {
        pending = true;
        continue;
      }
      deleted += 1;
      if (record && registryScopeMatches(record, ownerHash)) {
        await storage.delete(recordKey);
      }
    } catch {
      pending = true;
    }
  }
  cursor = undefined;
  for (;;) {
    const page = await objectStore.list(prefix, cursor);
    if (page.keys.length > 0) pending = true;
    if (page.complete) break;
    if (!page.cursor || page.cursor === cursor) {
      pending = true;
      break;
    }
    cursor = page.cursor;
  }
  const remaining = [
    ...(await listAll<ObjectRecord>(storage, "turn-state:v1:object:")).values(),
  ].some((record) => registryScopeMatches(record, ownerHash));
  if (remaining) pending = true;
  if (pending) return { pending: true, deleted, prefix };

  for (const [key, value] of await listAll<Record<string, unknown>>(
    storage,
    "turn-state:v1:",
  )) {
    if (key === ownerMarkerKey) continue;
    if (registryScopeMatches(value, ownerHash)) await storage.delete(key);
  }
  await storage.delete(ownerMarkerKey);
  return {
    pending: false,
    deleted,
    prefix,
    receipt: await sha256Hex(
      JSON.stringify([TURN_STATE_SCHEMA_VERSION, ownerHash, prefix, "empty"]),
    ),
  };
};
