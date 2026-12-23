import { memoryErasedAt } from "./memory-erased.js";
import type {
  CloudSkillHead,
} from "@stella/contracts/cloud-home-sync";
import type {
  HomeCalls,
  MemoryImportDisposition,
  MemoryLifecycleState,
  MemoryPreference,
  MemoryWipeStage,
  MemoryWipeStatus,
  SkillMirrorDeletion,
} from "@stella/contracts/backend/home";
import type {
  MemoryPolicy,
  MemoryPolicyChange,
} from "@stella/contracts/turn-plane/memory-policy";
import {
  MEMORY_SYNC_MAX_BYTES,
  isSyncedMemoryPath,
  type MemoryFileInfo,
} from "@stella/node-shared/memory/memory-client.js";
import {
  MAIN_MEMORY_RELATIVE_PATH,
  RULES_MEMORY_RELATIVE_PATH,
} from "@stella/node-shared/memory/memory-layout.js";
import { sha256BytesHex, sha256Hex } from "../../hash.js";
import {
  MemorySyncFileError,
  createWorldMemoryFile,
  createWorldMemorySync,
  ownerMemoryWorld,
  wipeWorldMemory,
} from "../../world-memory.js";
import {
  array,
  boolean,
  empty,
  literal,
  nullable,
  number,
  object,
  optional,
  string,
} from "../args.js";
import { RpcError } from "../errors.js";
import { readOwnerState } from "../owner-state.js";
import {
  MEMORY_UPKEEP_JOB,
  MEMORY_UPKEEP_MIGRATION,
  MEMORY_UPKEEP_PENDING_MIGRATION,
  MEMORY_UPKEEP_TABLES,
  noteMemoryActivity,
  runMemoryUpkeepCheck,
} from "./memory-upkeep.js";
import {
  ensureMemoryLayout,
  legacyMainWrite,
  MEMORY_LAYOUT_MIGRATION,
  MEMORY_LAYOUT_TABLES,
  memoryLayoutDone,
} from "./memory-layout.js";
import { MEMORY_MERGE_THREAD_PREFIX } from "@stella/contracts/memory-merge-traces";
import { agentThreadsWithPrefix, purgeAgentThreadTraces } from "../memory-merge-traces.js";
import type {
  InternalDef,
  OwnerContext,
  OwnerDb,
  OwnerDbReader,
  OwnerDomain,
} from "../registry.js";

const WRITE_INTENT_TTL_MS = 15 * 60_000;
const INTENT_SWEEP_GRACE_MS = 5 * 60_000;
const MAX_SKILLS = 50;
const SKILL_MAX_FILES = 256;
const SKILL_MAX_FILE_BYTES = 5 * 1024 * 1024;
const SKILL_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const WIPE_RETRY_MAX_MS = 15 * 60_000;
const INITIAL_MEMORY_EPOCH = "initial";

const SHA256 = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const WIPE_JOB = "home.memoryWipe";
const INTENT_SWEEP_JOB = "home.intentSweep";
const INTENT_SWEEP_JOB_ID = "home.intentSweep";
const wipeJobId = (operationId: string) => `${WIPE_JOB}:${operationId}`;
/** Clears what memory-merge agents left in conversations after a wipe; one at a time, under its kind as its id. */
const MERGE_TRACES_JOB = "home.memoryMergeTraces";

export const HOME_MIGRATION = {
  id: "home.1-init",
  statements: [
    `CREATE TABLE home_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       owner_generation TEXT NOT NULL,
       memory_enabled INTEGER NOT NULL,
       policy_revision INTEGER NOT NULL,
       policy_request_id TEXT,
       policy_request_revision INTEGER,
       policy_request_enabled INTEGER,
       policy_updated_at INTEGER NOT NULL,
       memory_epoch TEXT NOT NULL,
       memory_state TEXT NOT NULL,
       import_disposition TEXT NOT NULL,
       last_wiped_epoch TEXT,
       reimport_request_id TEXT,
       content_revision INTEGER NOT NULL
     )`,
    `CREATE TABLE memory_wipe (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       operation_id TEXT NOT NULL,
       request_id TEXT NOT NULL,
       owner_generation TEXT NOT NULL,
       target_epoch TEXT NOT NULL,
       next_epoch TEXT NOT NULL,
       stage TEXT NOT NULL,
       attempts INTEGER NOT NULL,
       next_retry_at INTEGER NOT NULL,
       last_error_code TEXT,
       objects_deleted INTEGER NOT NULL,
       rows_deleted INTEGER NOT NULL,
       completed_at INTEGER,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE skills (
       skill_id TEXT PRIMARY KEY,
       slug TEXT NOT NULL UNIQUE,
       name TEXT NOT NULL,
       description TEXT NOT NULL,
       source TEXT NOT NULL,
       availability TEXT NOT NULL,
       version_id TEXT,
       revision INTEGER NOT NULL,
       deleted_at INTEGER,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE skill_versions (
       version_id TEXT PRIMARY KEY,
       skill_id TEXT NOT NULL,
       owner_generation TEXT NOT NULL,
       revision INTEGER NOT NULL,
       base_version_id TEXT,
       manifest_r2_key TEXT NOT NULL,
       manifest_sha256 TEXT NOT NULL,
       tree_sha256 TEXT NOT NULL,
       file_count INTEGER NOT NULL,
       total_size_bytes INTEGER NOT NULL,
       source TEXT NOT NULL,
       idempotency_key TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE INDEX skill_versions_manifest ON skill_versions (manifest_r2_key)`,
    `CREATE TABLE skill_files (
       version_id TEXT NOT NULL,
       path TEXT NOT NULL,
       skill_id TEXT NOT NULL,
       r2_key TEXT NOT NULL,
       sha256 TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (version_id, path)
     )`,
    `CREATE INDEX skill_files_key ON skill_files (r2_key)`,
    `CREATE TABLE skill_write_intents (
       intent_id TEXT PRIMARY KEY,
       idempotency_key TEXT NOT NULL UNIQUE,
       owner_generation TEXT NOT NULL,
       skill_id TEXT NOT NULL,
       slug TEXT NOT NULL,
       name TEXT NOT NULL,
       description TEXT NOT NULL,
       source TEXT NOT NULL,
       availability TEXT NOT NULL,
       base_revision INTEGER NOT NULL,
       base_version_id TEXT,
       version_id TEXT NOT NULL,
       next_revision INTEGER NOT NULL,
       manifest_r2_key TEXT NOT NULL,
       manifest_sha256 TEXT NOT NULL,
       tree_sha256 TEXT NOT NULL,
       file_count INTEGER NOT NULL,
       total_size_bytes INTEGER NOT NULL,
       files_json TEXT NOT NULL,
       status TEXT NOT NULL,
       conflict_revision INTEGER,
       conflict_version_id TEXT,
       expires_at INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX skill_write_intents_open ON skill_write_intents (status, expires_at)`,
  ],
};

export const HOME_CONNECTOR_SKILL_SWEEP_MIGRATION = {
  id: "home.2-connector-skill-sweep",
  statements: [
    `CREATE TABLE connector_skill_sweep (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       swept_through INTEGER NOT NULL
     )`,
  ],
};

const GENERATED_CONNECTOR_SKILL_MARKERS = [
  "<!-- stella-connect-native-skill -->",
  "<!-- stella-connect-mcp-skill -->",
];

const HOME_TABLES = [
  "connector_skill_sweep",
  "home_state",
  "memory_wipe",
  "skills",
  "skill_versions",
  "skill_files",
  "skill_write_intents",
  ...MEMORY_UPKEEP_TABLES,
  ...MEMORY_LAYOUT_TABLES,
] as const;

const conflict = (reason: string, message: string) =>
  new RpcError("CONFLICT", message, { reason, retryable: false });

const badRequest = (message: string) => new RpcError("BAD_REQUEST", message);

const wipeActive = () =>
  conflict("CLOUD_MEMORY_WIPE_ACTIVE", "Cloud memory is being permanently erased for this account.");

const epochStale = () =>
  conflict("CLOUD_MEMORY_EPOCH_STALE", "This memory operation started before cloud memory was erased.");

const memoryClosed = (error: unknown): boolean =>
  error instanceof RpcError &&
  (error.reason === "CLOUD_MEMORY_WIPE_ACTIVE" || error.reason === "CLOUD_MEMORY_EPOCH_STALE");

const generationStale = () =>
  conflict("owner_generation_stale", "This request is from before your cloud data was reset.");

const sha256Arg = (value: string): string => {
  const digest = value.trim().toLowerCase();
  if (!SHA256.test(digest)) throw badRequest("Expected a lowercase SHA-256 digest.");
  return digest;
};

const idempotencyArg = (value: string): string => {
  const key = value.trim();
  if (!IDEMPOTENCY_KEY.test(key)) throw badRequest("Invalid cloud-home idempotency key.");
  return key;
};

const opaqueArg = (value: string, label: string): string => {
  const id = value.trim();
  if (!OPAQUE_ID.test(id)) throw badRequest(`Invalid ${label}.`);
  return id;
};

const revisionArg = number({ int: true, min: 0 });

const SKILL_SOURCES = [
  "bundled",
  "desktop_sync",
  "mobile_sync",
  "cloud_created",
  "owner_migration",
] as const;
type SkillSource = (typeof SKILL_SOURCES)[number];

const SKILL_AVAILABILITY = ["orchestrator", "general", "both"] as const;
type SkillAvailability = (typeof SKILL_AVAILABILITY)[number];

const safeRelativePath = (value: string, label: string): string => {
  const path = value.normalize("NFC").trim();
  if (
    !path ||
    path.length > 240 ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(path) ||
    path
      .split("/")
      .some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith(".") || segment.length > 96)
  ) {
    throw badRequest(`Invalid ${label}.`);
  }
  return path;
};

const normalizeLabel = (value: string, label: string, maxChars: number): string => {
  const normalized = value.normalize("NFC").replace(/\s+/gu, " ").trim();
  if (!normalized || normalized.length > maxChars) {
    throw badRequest(`${label} must be 1-${maxChars} characters.`);
  }
  return normalized;
};

const normalizeSlug = (value: string): string => {
  const slug = value.normalize("NFC").trim().toLowerCase();
  if (!SKILL_SLUG.test(slug)) {
    throw badRequest("Skill ids must be lowercase letters, numbers, and hyphens.");
  }
  return slug;
};

const generationPrefix = async (ownerId: string, ownerGeneration: string): Promise<string> => {
  const [ownerHash, generationHash] = await Promise.all([sha256Hex(ownerId), sha256Hex(ownerGeneration)]);
  return `agent-home/${ownerHash}/generations/${generationHash}/`;
};

const skillIdOf = async (ownerId: string, slug: string) =>
  `skill-${(await sha256Hex(`${ownerId}\0${slug}`)).slice(0, 40)}`;

const skillVersionId = async (ownerId: string, skillId: string, idempotencyKey: string, treeSha256: string) =>
  `skillver-${(await sha256Hex(`${ownerId}\0${skillId}\0${idempotencyKey}\0${treeSha256}`)).slice(0, 40)}`;

type StateRow = {
  owner_generation: string;
  memory_enabled: number;
  policy_revision: number;
  policy_request_id: string | null;
  policy_request_revision: number | null;
  policy_request_enabled: number | null;
  policy_updated_at: number;
  memory_epoch: string;
  memory_state: string;
  import_disposition: string;
  last_wiped_epoch: string | null;
  reimport_request_id: string | null;
  content_revision: number;
};

const DEFAULT_STATE: StateRow = {
  owner_generation: "",
  memory_enabled: 1,
  policy_revision: 0,
  policy_request_id: null,
  policy_request_revision: null,
  policy_request_enabled: null,
  policy_updated_at: 0,
  memory_epoch: INITIAL_MEMORY_EPOCH,
  memory_state: "open",
  import_disposition: "automatic_allowed",
  last_wiped_epoch: null,
  reimport_request_id: null,
  content_revision: 0,
};

const STATE_COLUMNS = Object.keys(DEFAULT_STATE) as Array<keyof StateRow>;

const stateRow = (db: OwnerDbReader): StateRow | null =>
  db.one<StateRow>(`SELECT ${STATE_COLUMNS.join(", ")} FROM home_state WHERE id = 1`);

const readState = (db: OwnerDbReader): StateRow => stateRow(db) ?? DEFAULT_STATE;

const writeState = (db: OwnerDb, ownerGeneration: string, patch: Partial<StateRow>): StateRow => {
  const next: StateRow = { ...readState(db), ...patch, owner_generation: ownerGeneration };
  // sql-binds: one value per home_state column
  db.run(
    `INSERT INTO home_state (id, ${STATE_COLUMNS.join(", ")})
       VALUES (1, ${STATE_COLUMNS.map(() => "?").join(", ")})
     ON CONFLICT (id) DO UPDATE SET ${STATE_COLUMNS.map((column) => `${column} = excluded.${column}`).join(", ")}`,
    ...STATE_COLUMNS.map((column) => next[column]),
  );
  return next;
};

const bumpContent = (db: OwnerDb, ownerGeneration: string): number =>
  writeState(db, ownerGeneration, { content_revision: readState(db).content_revision + 1 }).content_revision;

const announce = async (ctx: OwnerContext, ownerGeneration: string, revision: number): Promise<void> => {
  await ctx.host.homeChanged(ownerGeneration, revision);
};

const assertMemoryOpen = (db: OwnerDbReader, expectedEpoch?: string): StateRow => {
  const state = readState(db);
  if (state.memory_state === "wiping") throw wipeActive();
  if (expectedEpoch !== undefined && opaqueArg(expectedEpoch, "memory epoch") !== state.memory_epoch) {
    throw epochStale();
  }
  return state;
};

export const readMemoryPolicy = (db: OwnerDbReader, ownerGeneration: string): MemoryPolicy => {
  const state = readState(db);
  if (state.memory_state === "wiping") {
    throw new RpcError("UNAVAILABLE", "Cloud memory is being erased.", { reason: "CLOUD_MEMORY_WIPE_ACTIVE" });
  }
  return {
    ownerGeneration,
    memoryEpoch: state.memory_epoch,
    memoryEnabled: state.memory_enabled === 1,
    revision: state.policy_revision,
    updatedAt: state.policy_updated_at,
  };
};

type WipeRow = {
  operation_id: string;
  request_id: string;
  owner_generation: string;
  target_epoch: string;
  next_epoch: string;
  stage: string;
  attempts: number;
  next_retry_at: number;
  last_error_code: string | null;
  objects_deleted: number;
  rows_deleted: number;
  completed_at: number | null;
  updated_at: number;
};

const readWipe = (db: OwnerDbReader): WipeRow | null => db.one<WipeRow>("SELECT * FROM memory_wipe WHERE id = 1");

const wipeStatus = (
  db: OwnerDbReader,
  subject: string,
  callerGeneration = "",
): MemoryWipeStatus => {
  const state = readState(db);
  const wipe = readWipe(db);
  return {
    subject,
    ownerGeneration: state.owner_generation || callerGeneration,
    state: state.memory_state as MemoryLifecycleState,
    memoryEpoch: state.memory_epoch,
    importDisposition: state.import_disposition as MemoryImportDisposition,
    ...(state.last_wiped_epoch ? { lastWipedEpoch: state.last_wiped_epoch } : {}),
    job: wipe
      ? {
          operationId: wipe.operation_id,
          stage: wipe.stage as MemoryWipeStage,
          attempts: wipe.attempts,
          nextRetryAt: wipe.next_retry_at,
          ...(wipe.last_error_code ? { lastErrorCode: wipe.last_error_code } : {}),
          objectsDeleted: wipe.objects_deleted,
          rowsDeleted: wipe.rows_deleted,
          ...(wipe.completed_at !== null ? { completedAt: wipe.completed_at } : {}),
          updatedAt: wipe.updated_at,
        }
      : null,
  };
};

const preference = (db: OwnerDbReader, subject: string): MemoryPreference => {
  const state = readState(db);
  return {
    subject,
    ownerGeneration: state.owner_generation,
    memoryEpoch: state.memory_epoch,
    memoryEnabled: state.memory_enabled === 1,
    revision: state.policy_revision,
    updatedAt: state.policy_updated_at,
    state: state.memory_state as MemoryLifecycleState,
    importDisposition: state.import_disposition as MemoryImportDisposition,
    ...(state.last_wiped_epoch ? { lastWipedEpoch: state.last_wiped_epoch } : {}),
  };
};

const startWipe = (
  ctx: OwnerContext,
  ownerGeneration: string,
  input: { requestId: string; expectedMemoryEpoch: string },
): void => {
  const requestId = idempotencyArg(input.requestId);
  const expectedEpoch = opaqueArg(input.expectedMemoryEpoch, "memory epoch");
  const state = readState(ctx.db);
  const existing = readWipe(ctx.db);
  if (existing?.request_id === requestId) {
    if (existing.target_epoch !== expectedEpoch) {
      throw conflict("CLOUD_HOME_IDEMPOTENCY_CONFLICT", "That memory wipe request names a different memory epoch.");
    }
    return;
  }
  if (state.memory_state === "wiping") throw wipeActive();
  if (state.memory_epoch !== expectedEpoch) throw epochStale();
  const operationId = `memorywipe-${crypto.randomUUID()}`;
  writeState(ctx.db, ownerGeneration, { memory_state: "wiping" });
  ctx.db.run(
    `INSERT INTO memory_wipe
       (id, operation_id, request_id, owner_generation, target_epoch, next_epoch, stage,
        attempts, next_retry_at, last_error_code, objects_deleted, rows_deleted, completed_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, 'sweeping', 0, ?, NULL, 0, 0, NULL, ?)
     ON CONFLICT (id) DO UPDATE SET
       operation_id = excluded.operation_id, request_id = excluded.request_id,
       owner_generation = excluded.owner_generation, target_epoch = excluded.target_epoch,
       next_epoch = excluded.next_epoch, stage = 'sweeping', attempts = 0,
       next_retry_at = excluded.next_retry_at, last_error_code = NULL,
       objects_deleted = 0, rows_deleted = 0, completed_at = NULL, updated_at = excluded.updated_at`,
    operationId,
    requestId,
    ownerGeneration,
    state.memory_epoch,
    crypto.randomUUID(),
    ctx.now,
    ctx.now,
  );
  ctx.jobs.schedule(WIPE_JOB, ctx.now, { operationId }, { id: wipeJobId(operationId) });
};

const parseWipePayload = object({ operationId: string({ max: 128 }) });

const currentWipe = (db: OwnerDbReader, operationId: string): WipeRow | null => {
  const wipe = readWipe(db);
  const state = readState(db);
  return wipe && wipe.operation_id === operationId && wipe.stage !== "completed" && state.memory_state === "wiping"
    ? wipe
    : null;
};

const finishWipe = (ctx: OwnerContext, wipe: WipeRow, filesDeleted: number): number => {
  writeState(ctx.db, wipe.owner_generation, {
    memory_epoch: wipe.next_epoch,
    memory_state: "open",
    import_disposition: "explicit_required",
    last_wiped_epoch: wipe.target_epoch,
    reimport_request_id: null,
  });
  ctx.db.run(
    `UPDATE memory_wipe SET stage = 'completed', objects_deleted = objects_deleted + ?, last_error_code = NULL,
       next_retry_at = ?, completed_at = ?, updated_at = ? WHERE id = 1`,
    filesDeleted,
    ctx.now,
    ctx.now,
    ctx.now,
  );
  return bumpContent(ctx.db, wipe.owner_generation);
};

const runMemoryWipe = async (ctx: OwnerContext, rawPayload: unknown): Promise<void> => {
  const payload = parseWipePayload(rawPayload);
  if (!currentWipe(ctx.db, payload.operationId)) return;
  let deleted = 0;
  let failure: string | null = null;
  try {
    await eraseLegacyMemory(ctx);
    deleted = await wipeWorldMemory(await ownerMemoryWorld(ctx.env.WORLDS, ctx.ownerId));
  } catch {
    failure = "MEMORY_WIPE_STORAGE_FAILURE";
  }
  const now = Date.now();
  const current = currentWipe(ctx.db, payload.operationId);
  if (!current) return;
  if (failure) {
    const attempts = current.attempts + 1;
    const delay = Math.min(WIPE_RETRY_MAX_MS, 1_000 * 2 ** Math.min(attempts, 10));
    ctx.db.run(
      `UPDATE memory_wipe SET attempts = ?, next_retry_at = ?, last_error_code = ?, updated_at = ? WHERE id = 1`,
      attempts,
      now + delay,
      failure,
      now,
    );
    ctx.jobs.schedule(WIPE_JOB, now + delay, payload, { id: wipeJobId(payload.operationId) });
    return;
  }
  // The memory itself is gone. What memory-merge agents left in conversations comes off next, as its own job that
  // can take as long as a long history needs; it covers the merge threads that ran up to this wipe, not later ones.
  const threadIds = agentThreadsWithPrefix(ctx, MEMORY_MERGE_THREAD_PREFIX);
  if (threadIds.length > 0) {
    ctx.jobs.schedule(MERGE_TRACES_JOB, now, { threadIds, cleanedConversations: [] }, { id: MERGE_TRACES_JOB });
  }
  const revision = finishWipe({ ...ctx, now }, current, deleted);
  await announce(ctx, current.owner_generation, revision);
};

const parseMergeTracesPayload = object({
  threadIds: array(string({ min: 1, max: 256 }), { max: 50_000 }),
  cleanedConversations: array(string({ min: 1, max: 256 }), { max: 50_000 }),
  // Absent in jobs queued before sessions were erased here: they start the session erase fresh.
  sessionErase: optional(
    object({
      cursor: nullable(string({ min: 1, max: 256 })),
      retry: array(string({ min: 1, max: 256 }), { max: 512 }),
      retryAt: optional(number({ min: 0 })),
      fixedDone: boolean(),
    }),
  ),
});

const runMergeTracesPurge = async (ctx: OwnerContext, rawPayload: unknown): Promise<void> => {
  const payload = parseMergeTracesPayload(rawPayload);
  const result = await purgeAgentThreadTraces(
    ctx,
    MEMORY_MERGE_THREAD_PREFIX,
    payload.threadIds,
    payload.cleanedConversations,
    payload.sessionErase ?? undefined,
  );
  if (!result.done) {
    // Carry on at once after progress; when only refusing sessions are left, ask them again a little later.
    ctx.jobs.schedule(
      MERGE_TRACES_JOB,
      Date.now() + (result.progressed ? 0 : 30_000),
      { threadIds: payload.threadIds, cleanedConversations: result.cleanedConversations, sessionErase: result.sessionErase },
      { id: MERGE_TRACES_JOB },
    );
  }
};
export const applyMemoryPolicyChange = async (
  ctx: OwnerContext,
  change: MemoryPolicyChange,
): Promise<void> => {
  const ownerGeneration = change.expectedOwnerGeneration;
  if (change.kind === "wipe") {
    startWipe(ctx, ownerGeneration, change);
    return;
  }
  const requestId = idempotencyArg(change.requestId);
  const state = readState(ctx.db);
  if (state.policy_request_id === requestId) {
    if (
      state.policy_request_revision !== change.expectedRevision ||
      state.policy_request_enabled !== (change.memoryEnabled ? 1 : 0)
    ) {
      throw conflict("CLOUD_HOME_IDEMPOTENCY_CONFLICT", "That memory preference request names different input.");
    }
    return;
  }
  if (state.policy_revision !== change.expectedRevision) {
    throw conflict("CLOUD_HOME_REVISION_CONFLICT", "Cloud memory preference changed before this request.");
  }
  writeState(ctx.db, ownerGeneration, {
    memory_enabled: change.memoryEnabled ? 1 : 0,
    policy_revision: state.policy_revision + 1,
    policy_request_id: requestId,
    policy_request_revision: change.expectedRevision,
    policy_request_enabled: change.memoryEnabled ? 1 : 0,
    policy_updated_at: ctx.now,
  });
  await announce(ctx, ownerGeneration, bumpContent(ctx.db, ownerGeneration));
};

const requestGeneration = async (ctx: OwnerContext, expected: string): Promise<string> => {
  const { ownerGeneration } = await ctx.host.snapshot();
  if (expected === ownerGeneration || expected === readState(ctx.db).owner_generation) return ownerGeneration;
  throw generationStale();
};

const callerSubject = (ctx: { caller: { ownerId: string } | null; ownerId: string }) =>
  ctx.caller?.ownerId ?? ctx.ownerId;

const generationArg = string({ min: 1, max: 512 });

const memoryOff = () =>
  conflict("CLOUD_MEMORY_OFF", "Memory is off for this account.");

const reimportRequired = () =>
  conflict(
    "CLOUD_MEMORY_REIMPORT_REQUIRED",
    "Cloud memory was erased. Memory a computer kept from before goes up only after you allow it.",
  );

const assertSyncOpen = (db: OwnerDbReader, expectedEpoch?: string): StateRow => {
  const state = assertMemoryOpen(db, expectedEpoch);
  if (state.memory_enabled !== 1) throw memoryOff();
  return state;
};

const memorySync = (ctx: OwnerContext, expectedEpoch?: string) =>
  createWorldMemorySync(
    () => ownerMemoryWorld(ctx.env.WORLDS, ctx.ownerId),
    async () => assertSyncOpen(ctx.db, expectedEpoch).memory_epoch,
  );

const layoutAccess = (ctx: OwnerContext, epoch: string) => ({
  world: () => ownerMemoryWorld(ctx.env.WORLDS, ctx.ownerId),
  epoch,
  fence: async () => assertSyncOpen(ctx.db, epoch).memory_epoch,
});

const memoryLayout = async (ctx: OwnerContext): Promise<2 | undefined> => {
  const state = readState(ctx.db);
  if (state.memory_state !== "open" || state.memory_enabled !== 1) return undefined;
  try {
    return await ensureMemoryLayout(ctx, layoutAccess(ctx, state.memory_epoch));
  } catch (error) {
    if (memoryClosed(error)) return undefined;
    console.error(JSON.stringify({
      event: "memory_layout.failed",
      ownerId: ctx.ownerId,
      message: error instanceof Error ? error.message : String(error),
    }));
    return undefined;
  }
};

export const memoryIsOpen = (db: OwnerDbReader): boolean => {
  const state = readState(db);
  return state.memory_state === "open" && state.memory_enabled === 1;
};

export const upkeepMemoryFiles = async (ctx: OwnerContext): Promise<MemoryFileInfo[] | null> => {
  const state = readState(ctx.db);
  if (state.memory_state !== "open" || state.memory_enabled !== 1) return null;
  return await memorySync(ctx).list().catch(() => null);
};

const fileRefusal = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof MemorySyncFileError) {
      throw new RpcError("BAD_REQUEST", error.message, {
        reason: "CLOUD_MEMORY_FILE_REFUSED",
        retryable: false,
      });
    }
    throw error;
  }
};

const LEGACY_MEMORY_TABLES = ["memory_docs", "memory_doc_versions", "memory_write_intents"] as const;
const LEGACY_DISPLAY_PREFIX = "~/.stella/";

type LegacyDocRow = { display_path: string; memory_epoch: string; r2_key: string; sha256: string };

const LEGACY_IMPORT_TABLE = "memory_legacy_import";

const tableExists = (db: OwnerDbReader, name: string): boolean => {
  const key = `table-exists:${name}`;
  const cached = db.memory?.get(key);
  if (typeof cached === "boolean") return cached;
  const present =
    db.one("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== null;
  db.memory?.set(key, present);
  return present;
};

const hasLegacyMemory = (db: OwnerDbReader): boolean => tableExists(db, "memory_docs");

const legacyImportDone = (db: OwnerDbReader): boolean =>
  tableExists(db, LEGACY_IMPORT_TABLE) &&
  db.one(`SELECT 1 AS done FROM ${LEGACY_IMPORT_TABLE} WHERE id = 1`) !== null;

const markLegacyImportDone = (db: OwnerDb, now: number, imported: number): void => {
  db.run(
    `CREATE TABLE IF NOT EXISTS ${LEGACY_IMPORT_TABLE} (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       imported INTEGER NOT NULL,
       completed_at INTEGER NOT NULL
     )`,
  );
  db.memory?.set(`table-exists:${LEGACY_IMPORT_TABLE}`, true);
  db.run(
    `INSERT INTO ${LEGACY_IMPORT_TABLE} (id, imported, completed_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    imported,
    now,
  );
};

const eraseLegacyMemory = async (ctx: OwnerContext): Promise<void> => {
  if (!hasLegacyMemory(ctx.db)) return;
  const keys = [
    ...new Set(
      LEGACY_MEMORY_TABLES.flatMap((table) =>
        ctx.db.all<{ r2_key: string }>(`SELECT r2_key FROM ${table}`).map((row) => row.r2_key),
      ),
    ),
  ];
  if (keys.length > 0) {
    const bucket = ctx.env.AGENT_HOME;
    if (!bucket) throw new Error("Cloud home storage is unavailable.");
    for (let index = 0; index < keys.length; index += 1_000) {
      await bucket.delete(keys.slice(index, index + 1_000));
    }
  }
  for (const table of LEGACY_MEMORY_TABLES) {
    ctx.db.run(`DROP TABLE IF EXISTS ${table}`);
    ctx.db.memory?.set(`table-exists:${table}`, false);
  }
};

const legacyWorldPath = (displayPath: string): string | null => {
  if (!displayPath.startsWith(LEGACY_DISPLAY_PREFIX)) return null;
  const path = displayPath.slice(LEGACY_DISPLAY_PREFIX.length);
  return isSyncedMemoryPath(path) ? path : null;
};

const importLegacyMemory = async (ctx: OwnerContext): Promise<number> => {
  if (!hasLegacyMemory(ctx.db) || legacyImportDone(ctx.db)) return 0;
  const state = readState(ctx.db);
  if (state.memory_state === "wiping") return 0;
  const rows = ctx.db.all<LegacyDocRow>("SELECT display_path, memory_epoch, r2_key, sha256 FROM memory_docs");
  const bucket = ctx.env.AGENT_HOME;
  if (rows.length > 0 && !bucket) throw new Error("Cloud home storage is unavailable.");
  const world = () => ownerMemoryWorld(ctx.env.WORLDS, ctx.ownerId);
  const fence = async () => assertMemoryOpen(ctx.db, state.memory_epoch).memory_epoch;
  let written = 0;
  for (const row of rows) {
    const path = legacyWorldPath(row.display_path);
    if (!path || row.memory_epoch !== state.memory_epoch || !bucket) continue;
    const object = await bucket.get(row.r2_key);
    if (!object) continue;
    const bytes = new Uint8Array(await object.arrayBuffer());
    if ((await sha256BytesHex(bytes)) !== row.sha256) continue;
    try {
      if (await createWorldMemoryFile(world, fence, path, bytes)) written += 1;
    } catch (error) {
      if (memoryClosed(error)) return 0;
      throw error;
    }
  }
  const after = readState(ctx.db);
  if (after.memory_state === "wiping" || after.memory_epoch !== state.memory_epoch) return 0;
  markLegacyImportDone(ctx.db, Date.now(), written);
  return written;
};

const syncPathArg = string({ min: 1, max: 240 });
const syncEpochArg = string({ min: 1, max: 128 });
const syncShaArg = string({ pattern: SHA256 });

type SkillFile = { path: string; r2Key: string; sha256: string; sizeBytes: number; contentType: string };

type SkillRow = {
  skill_id: string;
  slug: string;
  name: string;
  description: string;
  source: string;
  availability: string;
  version_id: string | null;
  revision: number;
  deleted_at: number | null;
  updated_at: number;
};

type SkillVersionRow = {
  version_id: string;
  skill_id: string;
  owner_generation: string;
  manifest_r2_key: string;
  manifest_sha256: string;
  tree_sha256: string;
  file_count: number;
  total_size_bytes: number;
};

type SkillIntentRow = {
  intent_id: string;
  idempotency_key: string;
  owner_generation: string;
  skill_id: string;
  slug: string;
  name: string;
  description: string;
  source: string;
  availability: string;
  base_revision: number;
  base_version_id: string | null;
  version_id: string;
  next_revision: number;
  manifest_r2_key: string;
  manifest_sha256: string;
  tree_sha256: string;
  file_count: number;
  total_size_bytes: number;
  files_json: string;
  status: string;
  conflict_revision: number | null;
  conflict_version_id: string | null;
  expires_at: number;
};

const liveSkill = (db: OwnerDbReader, skillId: string): { row: SkillRow | null; live: SkillRow | null } => {
  const row = db.one<SkillRow>("SELECT * FROM skills WHERE skill_id = ?", skillId);
  return { row, live: row && row.deleted_at === null ? row : null };
};

const skillIntent = (db: OwnerDbReader, column: "intent_id" | "idempotency_key", value: string) =>
  db.one<SkillIntentRow>(`SELECT * FROM skill_write_intents WHERE ${column} = ?`, value);

const skillReceipt = (row: SkillIntentRow) => ({
  intentId: row.intent_id,
  status: row.status,
  ownerGeneration: row.owner_generation,
  skillId: row.skill_id,
  slug: row.slug,
  name: row.name,
  description: row.description,
  source: row.source,
  availability: row.availability,
  baseRevision: row.base_revision,
  ...(row.base_version_id ? { baseVersionId: row.base_version_id } : {}),
  versionId: row.version_id,
  nextRevision: row.next_revision,
  manifestR2Key: row.manifest_r2_key,
  manifestSha256: row.manifest_sha256,
  treeSha256: row.tree_sha256,
  fileCount: row.file_count,
  totalSizeBytes: row.total_size_bytes,
  files: JSON.parse(row.files_json) as SkillFile[],
  expiresAt: row.expires_at,
  ...(row.conflict_revision !== null ? { conflictRevision: row.conflict_revision } : {}),
  ...(row.conflict_version_id ? { conflictVersionId: row.conflict_version_id } : {}),
});

const skillBeginArgs = object({
  ownerGeneration: generationArg,
  slug: string({ max: 63 }),
  name: string({ max: 1_000 }),
  description: string({ max: 4_000 }),
  source: literal(...SKILL_SOURCES),
  availability: literal(...SKILL_AVAILABILITY),
  expectedRevision: revisionArg,
  manifestSha256: string({ max: 64 }),
  treeSha256: string({ max: 64 }),
  files: array(
    object({
      path: string({ max: 240 }),
      sha256: string({ max: 64 }),
      sizeBytes: number({ int: true, min: 0 }),
      contentType: string({ max: 240 }),
    }),
    { max: SKILL_MAX_FILES },
  ),
  idempotencyKey: string({ max: 128 }),
});

const beginSkillWrite = async (ctx: OwnerContext, raw: unknown) => {
  const args = skillBeginArgs(raw);
  const slug = normalizeSlug(args.slug);
  const name = normalizeLabel(args.name, "Skill name", 120);
  const description = normalizeLabel(args.description, "Skill description", 1_000);
  const manifestSha256 = sha256Arg(args.manifestSha256);
  const treeSha256 = sha256Arg(args.treeSha256);
  const idempotencyKey = idempotencyArg(args.idempotencyKey);
  if (args.files.length === 0) throw badRequest(`A skill needs 1-${SKILL_MAX_FILES} regular files.`);
  const seen = new Set<string>();
  const inputs = args.files.map((file) => {
    const path = safeRelativePath(file.path, "skill file path");
    if (seen.has(path)) throw badRequest(`Duplicate skill file path: ${path}`);
    seen.add(path);
    if (file.sizeBytes > SKILL_MAX_FILE_BYTES) {
      throw badRequest(`Skill file ${path} exceeds the per-file size limit.`);
    }
    const contentType = file.contentType.trim();
    if (!contentType || contentType.length > 120) {
      throw badRequest(`Skill file ${path} has an invalid content type.`);
    }
    return { path, sha256: sha256Arg(file.sha256), sizeBytes: file.sizeBytes, contentType };
  });
  inputs.sort((a, b) => a.path.localeCompare(b.path));
  if (!seen.has("SKILL.md")) throw badRequest("Every skill package must include SKILL.md.");
  const totalSizeBytes = inputs.reduce((total, file) => total + file.sizeBytes, 0);
  if (totalSizeBytes > SKILL_MAX_TOTAL_BYTES) throw badRequest("Skill package exceeds the total size limit.");
  const calculatedTree = await sha256Hex(
    inputs.map((file) => `${file.path}\0${file.sha256}\0${file.sizeBytes}\0${file.contentType}\n`).join(""),
  );
  if (calculatedTree !== treeSha256) throw badRequest("Skill tree digest does not match its file manifest.");
  const skillId = await skillIdOf(ctx.ownerId, slug);
  const versionId = await skillVersionId(ctx.ownerId, skillId, idempotencyKey, treeSha256);
  const genPrefix = await generationPrefix(ctx.ownerId, args.ownerGeneration);
  const versionRoot = `${genPrefix}skills/${skillId}/${versionId}/`;

  const replay = skillIntent(ctx.db, "idempotency_key", idempotencyKey);
  if (replay) {
    const replayFiles = JSON.parse(replay.files_json) as SkillFile[];
    if (
      replay.slug !== slug ||
      replay.name !== name ||
      replay.description !== description ||
      replay.source !== args.source ||
      replay.availability !== args.availability ||
      replay.base_revision !== args.expectedRevision ||
      replay.manifest_sha256 !== manifestSha256 ||
      replay.tree_sha256 !== treeSha256 ||
      replayFiles.length !== inputs.length ||
      replayFiles.some(
        (file, index) =>
          file.path !== inputs[index]!.path ||
          file.sha256 !== inputs[index]!.sha256 ||
          file.sizeBytes !== inputs[index]!.sizeBytes ||
          file.contentType !== inputs[index]!.contentType,
      )
    ) {
      throw conflict("CLOUD_SKILL_IDEMPOTENCY_CONFLICT", "That skill idempotency key names a different package.");
    }
    return skillReceipt(replay);
  }
  const { live } = liveSkill(ctx.db, skillId);
  const currentRevision = live?.revision ?? 0;
  if (currentRevision !== args.expectedRevision) {
    throw conflict("CLOUD_SKILL_REVISION_CONFLICT", "The cloud skill changed before this upload began.");
  }
  if (!live) {
    const count = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM skills WHERE deleted_at IS NULL")?.n ?? 0;
    if (count >= MAX_SKILLS) throw badRequest(`Cloud Skills supports at most ${MAX_SKILLS} installed skills.`);
  }
  const reusableKeys = new Map<string, string>();
  if (live?.version_id) {
    const liveVersion = skillVersion(ctx.db, live.version_id);
    if (liveVersion?.owner_generation === args.ownerGeneration) {
      const priorFiles = ctx.db.all<{ r2_key: string; sha256: string; size_bytes: number; content_type: string }>(
        "SELECT r2_key, sha256, size_bytes, content_type FROM skill_files WHERE version_id = ?",
        live.version_id,
      );
      for (const prior of priorFiles) {
        if (prior.r2_key.startsWith(genPrefix)) {
          reusableKeys.set(`${prior.sha256}\0${prior.size_bytes}\0${prior.content_type}`, prior.r2_key);
        }
      }
    }
  }
  const files: SkillFile[] = inputs.map((file) => ({
    path: file.path,
    r2Key:
      reusableKeys.get(`${file.sha256}\0${file.sizeBytes}\0${file.contentType}`) ??
      `${versionRoot}files/${file.path}`,
    sha256: file.sha256,
    sizeBytes: file.sizeBytes,
    contentType: file.contentType,
  }));
  const intentId = `skillintent-${crypto.randomUUID()}`;
  ctx.db.run(
    `INSERT INTO skill_write_intents
       (intent_id, idempotency_key, owner_generation, skill_id, slug, name, description, source,
        availability, base_revision, base_version_id, version_id, next_revision, manifest_r2_key,
        manifest_sha256, tree_sha256, file_count, total_size_bytes, files_json, status,
        conflict_revision, conflict_version_id, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', NULL, NULL, ?, ?, ?)`,
    intentId,
    idempotencyKey,
    args.ownerGeneration,
    skillId,
    slug,
    name,
    description,
    args.source,
    args.availability,
    currentRevision,
    live?.version_id ?? null,
    versionId,
    currentRevision + 1,
    `${versionRoot}manifest.json`,
    manifestSha256,
    treeSha256,
    files.length,
    totalSizeBytes,
    JSON.stringify(files),
    ctx.now + WRITE_INTENT_TTL_MS,
    ctx.now,
    ctx.now,
  );
  scheduleIntentSweep(ctx);
  return skillReceipt(skillIntent(ctx.db, "intent_id", intentId)!);
};

const skillCommitArgs = object({
  ownerGeneration: generationArg,
  intentId: string({ max: 128 }),
  versionId: string({ max: 128 }),
  manifestR2Key: string({ max: 1_024 }),
  manifestSha256: string({ max: 64 }),
  treeSha256: string({ max: 64 }),
});

const setSkillIntentStatus = (
  ctx: OwnerContext,
  intent: SkillIntentRow,
  status: string,
  conflictWith?: { revision: number; versionId: string | null },
): SkillIntentRow => {
  ctx.db.run(
    `UPDATE skill_write_intents SET status = ?, conflict_revision = ?, conflict_version_id = ?, updated_at = ?
     WHERE intent_id = ?`,
    status,
    conflictWith?.revision ?? null,
    conflictWith?.versionId ?? null,
    ctx.now,
    intent.intent_id,
  );
  return skillIntent(ctx.db, "intent_id", intent.intent_id)!;
};

const commitSkillWrite = async (ctx: OwnerContext, raw: unknown) => {
  const args = skillCommitArgs(raw);
  const intent = skillIntent(ctx.db, "intent_id", opaqueArg(args.intentId, "skill intent id"));
  if (!intent) throw new RpcError("NOT_FOUND", "Skill write intent not found.");
  if (
    intent.owner_generation !== args.ownerGeneration ||
    intent.version_id !== args.versionId ||
    intent.manifest_r2_key !== args.manifestR2Key ||
    intent.manifest_sha256 !== sha256Arg(args.manifestSha256) ||
    intent.tree_sha256 !== sha256Arg(args.treeSha256)
  ) {
    throw badRequest("Skill write receipt does not match its intent.");
  }
  if (intent.status === "conflict") return skillReceipt(intent);
  const { live } = liveSkill(ctx.db, intent.skill_id);
  if (intent.status === "committed") {
    if (live) return skillReceipt(intent);
  } else {
    if (intent.status !== "prepared") {
      throw conflict("CLOUD_HOME_INTENT_INACTIVE", "Skill write intent is no longer active.");
    }
    if (intent.expires_at < ctx.now) return skillReceipt(setSkillIntentStatus(ctx, intent, "aborted"));
    if ((live?.revision ?? 0) !== intent.base_revision || (live?.version_id ?? null) !== intent.base_version_id) {
      return skillReceipt(
        setSkillIntentStatus(ctx, intent, "conflict", {
          revision: live?.revision ?? 0,
          versionId: live?.version_id ?? null,
        }),
      );
    }
  }
  const existing = ctx.db.one<SkillVersionRow>("SELECT * FROM skill_versions WHERE version_id = ?", intent.version_id);
  if (existing) {
    if (existing.manifest_r2_key !== intent.manifest_r2_key || existing.tree_sha256 !== intent.tree_sha256) {
      throw new Error("Skill version id collision.");
    }
  } else {
    ctx.db.run(
      `INSERT INTO skill_versions
         (version_id, skill_id, owner_generation, revision, base_version_id, manifest_r2_key,
          manifest_sha256, tree_sha256, file_count, total_size_bytes, source, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      intent.version_id,
      intent.skill_id,
      intent.owner_generation,
      intent.next_revision,
      intent.base_version_id,
      intent.manifest_r2_key,
      intent.manifest_sha256,
      intent.tree_sha256,
      intent.file_count,
      intent.total_size_bytes,
      intent.source,
      intent.idempotency_key,
      ctx.now,
    );
    for (const file of JSON.parse(intent.files_json) as SkillFile[]) {
      ctx.db.run(
        `INSERT INTO skill_files (version_id, path, skill_id, r2_key, sha256, size_bytes, content_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        intent.version_id,
        file.path,
        intent.skill_id,
        file.r2Key,
        file.sha256,
        file.sizeBytes,
        file.contentType,
        ctx.now,
      );
    }
  }
  ctx.db.run(
    `INSERT INTO skills
       (skill_id, slug, name, description, source, availability, version_id, revision, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
     ON CONFLICT (skill_id) DO UPDATE SET
       slug = excluded.slug, name = excluded.name, description = excluded.description,
       source = excluded.source, availability = excluded.availability, version_id = excluded.version_id,
       revision = excluded.revision, deleted_at = NULL, updated_at = excluded.updated_at`,
    intent.skill_id,
    intent.slug,
    intent.name,
    intent.description,
    intent.source,
    intent.availability,
    intent.version_id,
    intent.next_revision,
    ctx.now,
    ctx.now,
  );
  const committed = setSkillIntentStatus(ctx, intent, "committed");
  await announce(ctx, args.ownerGeneration, bumpContent(ctx.db, args.ownerGeneration));
  return skillReceipt(committed);
};

const skillVersion = (db: OwnerDbReader, versionId: string | null): SkillVersionRow | null =>
  versionId ? db.one<SkillVersionRow>("SELECT * FROM skill_versions WHERE version_id = ?", versionId) : null;

type SkillWithVersionRow = SkillRow & {
  owner_generation: string | null;
  manifest_sha256: string | null;
  tree_sha256: string | null;
  file_count: number | null;
  total_size_bytes: number | null;
};

const skillCatalog = (db: OwnerDbReader, agentType: "orchestrator" | "general") => {
  const rows = db.all<SkillWithVersionRow>(
    `SELECT s.*, v.owner_generation, v.manifest_sha256, v.tree_sha256, v.file_count, v.total_size_bytes
       FROM skills s
       JOIN skill_versions v ON v.version_id = s.version_id
      WHERE s.deleted_at IS NULL
        AND (s.availability = 'both' OR s.availability = ?)
      ORDER BY s.updated_at DESC
      LIMIT ?`,
    agentType,
    MAX_SKILLS,
  );
  if (rows.length === 0) return [];
  const versionIds = rows.map((row) => row.version_id!);
  // sql-binds: at most MAX_SKILLS (50) versions, the LIMIT of the query above
  const placeholders = versionIds.map(() => "?").join(", ");
  const allFiles = db.all<{
    version_id: string;
    path: string;
    r2_key: string;
    sha256: string;
    size_bytes: number;
    content_type: string;
  }>(
    `SELECT version_id, path, r2_key, sha256, size_bytes, content_type
       FROM skill_files
      WHERE version_id IN (${placeholders})
      ORDER BY version_id, path`,
    ...versionIds,
  );
  const filesByVersion = new Map<
    string,
    Array<{ path: string; r2Key: string; sha256: string; sizeBytes: number; contentType: string }>
  >();
  for (const file of allFiles) {
    let list = filesByVersion.get(file.version_id);
    if (!list) {
      list = [];
      filesByVersion.set(file.version_id, list);
    }
    list.push({
      path: file.path,
      r2Key: file.r2_key,
      sha256: file.sha256,
      sizeBytes: file.size_bytes,
      contentType: file.content_type,
    });
  }
  return rows.map((skill) => ({
    skillId: skill.skill_id,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    source: skill.source,
    availability: skill.availability,
    revision: skill.revision,
    versionId: skill.version_id!,
    manifestSha256: skill.manifest_sha256!,
    treeSha256: skill.tree_sha256!,
    fileCount: skill.file_count!,
    totalSizeBytes: skill.total_size_bytes!,
    files: filesByVersion.get(skill.version_id!) ?? [],
    updatedAt: skill.updated_at,
  }));
};

const skillHeads = (db: OwnerDbReader): CloudSkillHead[] => {
  const rows = db.all<SkillWithVersionRow>(
    `SELECT s.*, v.owner_generation, v.manifest_sha256, v.tree_sha256, v.file_count, v.total_size_bytes
       FROM skills s
       LEFT JOIN skill_versions v ON v.version_id = s.version_id
      WHERE s.deleted_at IS NULL
      ORDER BY s.updated_at DESC
      LIMIT ?`,
    MAX_SKILLS,
  );
  let fallbackGeneration: string | undefined;
  return rows.map((skill) => {
    const ownerGeneration =
      skill.owner_generation ?? (fallbackGeneration ??= readState(db).owner_generation);
    return {
      skillId: skill.skill_id,
      ownerGeneration,
      slug: skill.slug,
      name: skill.name,
      description: skill.description,
      source: skill.source as SkillSource,
      availability: skill.availability as SkillAvailability,
      revision: skill.revision,
      ...(skill.version_id ? { versionId: skill.version_id } : {}),
      ...(skill.manifest_sha256 !== null
        ? {
            manifestSha256: skill.manifest_sha256,
            treeSha256: skill.tree_sha256!,
            fileCount: skill.file_count!,
            totalSizeBytes: skill.total_size_bytes!,
          }
        : {}),
      updatedAt: skill.updated_at,
    };
  });
};

const deleteMirroredSkill = async (
  ctx: OwnerContext,
  args: HomeCalls["skills.deleteMirrored"]["args"],
): Promise<SkillMirrorDeletion> => {
  if (!args.clientScope.trim()) throw badRequest("Cloud Home client scope was invalid.");
  if (args.expectedRevision < 1) throw badRequest("expectedRevision must be a published revision.");
  const skillId = await skillIdOf(ctx.ownerId, normalizeSlug(args.slug));
  const { ownerGeneration } = await ctx.host.snapshot();
  const { row, live } = liveSkill(ctx.db, skillId);
  if (!live) return { skillId, status: "deleted", revision: row?.revision ?? 0 };
  if (live.revision !== args.expectedRevision) return { skillId, status: "conflict", revision: live.revision };
  ctx.db.run("UPDATE skills SET deleted_at = ?, updated_at = ? WHERE skill_id = ?", ctx.now, ctx.now, skillId);
  await announce(ctx, ownerGeneration, bumpContent(ctx.db, ownerGeneration));
  return { skillId, status: "deleted", revision: live.revision };
};

const sweepGeneratedConnectorSkills = async (ctx: OwnerContext): Promise<void> => {
  const bucket = ctx.env.AGENT_HOME;
  if (!bucket) return;
  const sweptThrough =
    ctx.db.one<{ swept_through: number }>("SELECT swept_through FROM connector_skill_sweep WHERE id = 1")
      ?.swept_through ?? -1;
  const candidates = ctx.db.all<{ skill_id: string; version_id: string; updated_at: number }>(
    "SELECT skill_id, version_id, updated_at FROM skills WHERE deleted_at IS NULL AND version_id IS NOT NULL AND updated_at > ?",
    sweptThrough,
  );
  let through = sweptThrough;
  const generated: string[] = [];
  for (const skill of candidates) {
    const file = ctx.db.one<{ r2_key: string; size_bytes: number }>(
      "SELECT r2_key, size_bytes FROM skill_files WHERE version_id = ? AND path = 'SKILL.md'",
      skill.version_id,
    );
    if (file && file.size_bytes <= SKILL_MAX_FILE_BYTES) {
      const object = await bucket.get(file.r2_key);
      if (!object) continue;
      const text = await object.text();
      if (GENERATED_CONNECTOR_SKILL_MARKERS.some((marker) => text.includes(marker))) {
        generated.push(skill.skill_id);
      }
    }
    through = Math.max(through, skill.updated_at);
  }
  if (generated.length > 0) {
    const { ownerGeneration } = await ctx.host.snapshot();
    for (const skillId of generated) {
      ctx.db.run(
        "UPDATE skills SET deleted_at = ?, updated_at = ? WHERE skill_id = ? AND deleted_at IS NULL",
        ctx.now,
        ctx.now,
        skillId,
      );
    }
    await announce(ctx, ownerGeneration, bumpContent(ctx.db, ownerGeneration));
    through = Math.max(through, ctx.now);
  }
  if (through !== sweptThrough) {
    ctx.db.run(
      "INSERT INTO connector_skill_sweep (id, swept_through) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET swept_through = excluded.swept_through",
      through,
    );
  }
};

const scheduleIntentSweep = (ctx: OwnerContext): void => {
  const next = ctx.db.one<{ at: number | null }>(
    "SELECT MIN(expires_at) AS at FROM skill_write_intents WHERE status != 'committed'",
  )?.at;
  if (typeof next === "number") {
    ctx.jobs.schedule(INTENT_SWEEP_JOB, next + INTENT_SWEEP_GRACE_MS, {}, { id: INTENT_SWEEP_JOB_ID });
  }
};

const runIntentSweep = async (ctx: OwnerContext): Promise<void> => {
  const cutoff = ctx.now - INTENT_SWEEP_GRACE_MS;
  const skills = ctx.db.all<{ intent_id: string; manifest_r2_key: string; files_json: string }>(
    "SELECT intent_id, manifest_r2_key, files_json FROM skill_write_intents WHERE status != 'committed' AND expires_at <= ? LIMIT 20",
    cutoff,
  );
  const keys = new Set<string>();
  for (const intent of skills) {
    if (!ctx.db.one("SELECT 1 AS used FROM skill_versions WHERE manifest_r2_key = ?", intent.manifest_r2_key)) {
      keys.add(intent.manifest_r2_key);
    }
    for (const file of JSON.parse(intent.files_json) as SkillFile[]) {
      if (!ctx.db.one("SELECT 1 AS used FROM skill_files WHERE r2_key = ?", file.r2Key)) keys.add(file.r2Key);
    }
  }
  if (keys.size > 0) {
    const bucket = ctx.env.AGENT_HOME;
    if (!bucket) throw new Error("Cloud home storage is unavailable.");
    const list = [...keys];
    for (let index = 0; index < list.length; index += 1_000) {
      await bucket.delete(list.slice(index, index + 1_000));
    }
  }
  for (const intent of skills) ctx.db.run("DELETE FROM skill_write_intents WHERE intent_id = ?", intent.intent_id);
  const next = ctx.db.one<{ at: number | null }>(
    "SELECT MIN(expires_at) AS at FROM skill_write_intents WHERE status != 'committed'",
  )?.at;
  if (typeof next === "number") {
    ctx.jobs.schedule(
      INTENT_SWEEP_JOB,
      Math.max(next + INTENT_SWEEP_GRACE_MS, Date.now() + 1),
      {},
      { id: INTENT_SWEEP_JOB_ID },
    );
  }
};

const generationOnly = object({ ownerGeneration: generationArg });

const internal: Record<string, InternalDef> = {
  "memory.context": (ctx, raw) => {
    const args = generationOnly(raw);
    assertMemoryOpen(ctx.db);
    const erasedAt = memoryErasedAt(ctx.db);
    return {
      ...readMemoryPolicy(ctx.db, args.ownerGeneration),
      ...(erasedAt !== undefined ? { erasedAt } : {}),
      legacyMemoryPending:
        (hasLegacyMemory(ctx.db) && !legacyImportDone(ctx.db)) ||
        !memoryLayoutDone(ctx.db, readState(ctx.db).memory_epoch),
    };
  },
  "memory.legacyImport": async (ctx, raw) => {
    generationOnly(raw);
    const imported = await importLegacyMemory(ctx);
    await memoryLayout(ctx);
    return { imported };
  },
  "skills.catalog": async (ctx, raw) => {
    const args = object({ ownerGeneration: generationArg, agentType: literal("orchestrator", "general") })(raw);
    await sweepGeneratedConnectorSkills(ctx).catch((error: unknown) => {
      console.error(JSON.stringify({
        event: "connector_skill_sweep_failed",
        message: error instanceof Error ? error.message : String(error),
      }));
    });
    return skillCatalog(ctx.db, args.agentType);
  },
  "skills.begin": beginSkillWrite,
  "skills.commit": commitSkillWrite,
};

const epochRequest = object({
  requestId: string({ min: 1, max: 128 }),
  expectedOwnerGeneration: string({ max: 512 }),
  expectedMemoryEpoch: string({ min: 1, max: 128 }),
});

export const homeDomain = {
  name: "home",
  migrations: [
    HOME_MIGRATION,
    HOME_CONNECTOR_SKILL_SWEEP_MIGRATION,
    MEMORY_UPKEEP_MIGRATION,
    MEMORY_UPKEEP_PENDING_MIGRATION,
    MEMORY_LAYOUT_MIGRATION,
  ],
  calls: {
    "memory.setEnabled": {
      scope: "owner",
      parse: object({
        requestId: string({ min: 1, max: 128 }),
        memoryEnabled: boolean(),
        expectedRevision: revisionArg,
        expectedOwnerGeneration: string({ max: 512 }),
      }),
      handler: async (ctx: OwnerContext, args: HomeCalls["memory.setEnabled"]["args"]) => {
        const ownerGeneration = await requestGeneration(ctx, args.expectedOwnerGeneration);
        await ctx.host.changeMemoryPolicy({
          kind: "preference",
          ownerId: ctx.ownerId,
          expectedOwnerGeneration: ownerGeneration,
          requestId: args.requestId,
          expectedRevision: args.expectedRevision,
          memoryEnabled: args.memoryEnabled,
        });
        return preference(ctx.db, callerSubject(ctx));
      },
    },
    "memory.startWipe": {
      scope: "owner",
      parse: epochRequest,
      handler: async (ctx: OwnerContext, args: HomeCalls["memory.startWipe"]["args"]) => {
        const ownerGeneration = await requestGeneration(ctx, args.expectedOwnerGeneration);
        await ctx.host.changeMemoryPolicy({
          kind: "wipe",
          ownerId: ctx.ownerId,
          expectedOwnerGeneration: ownerGeneration,
          requestId: args.requestId,
          expectedMemoryEpoch: args.expectedMemoryEpoch,
        });
        return wipeStatus(ctx.db, callerSubject(ctx));
      },
    },
    "memory.authorizeReimport": {
      scope: "owner",
      parse: epochRequest,
      handler: async (ctx: OwnerContext, args: HomeCalls["memory.authorizeReimport"]["args"]) => {
        const ownerGeneration = await requestGeneration(ctx, args.expectedOwnerGeneration);
        const requestId = idempotencyArg(args.requestId);
        const state = assertMemoryOpen(ctx.db, args.expectedMemoryEpoch);
        if (state.import_disposition === "automatic_allowed") {
          throw conflict(
            "CLOUD_MEMORY_REIMPORT_NOT_REQUIRED",
            "This memory epoch does not require a reimport confirmation.",
          );
        }
        if (state.import_disposition === "explicit_required") {
          writeState(ctx.db, ownerGeneration, {
            import_disposition: "explicit_allowed",
            reimport_request_id: requestId,
          });
        }
        return wipeStatus(ctx.db, callerSubject(ctx));
      },
    },
    "memory.files.list": {
      scope: "owner",
      parse: empty(),
      handler: async (ctx: OwnerContext) => {
        assertSyncOpen(ctx.db);
        await importLegacyMemory(ctx);
        const layout = await memoryLayout(ctx);
        const before = assertSyncOpen(ctx.db);
        const files = await fileRefusal(() => memorySync(ctx).list());
        const state = assertSyncOpen(ctx.db, before.memory_epoch);
        return {
          memoryEpoch: state.memory_epoch,
          importDisposition: state.import_disposition as MemoryImportDisposition,
          files,
          ...(layout ? { memoryLayout: layout } : {}),
        };
      },
    },
    "memory.files.read": {
      scope: "owner",
      parse: object({ path: syncPathArg, expectedMemoryEpoch: syncEpochArg }),
      handler: async (ctx: OwnerContext, args: HomeCalls["memory.files.read"]["args"]) => {
        assertSyncOpen(ctx.db, args.expectedMemoryEpoch);
        return await fileRefusal(() => memorySync(ctx).read(args.path));
      },
    },
    "memory.files.write": {
      scope: "owner",
      parse: object({
        path: syncPathArg,
        expectedMemoryEpoch: syncEpochArg,
        content: string({ max: MEMORY_SYNC_MAX_BYTES }),
        expectSha: nullable(syncShaArg),
        importing: boolean(),
        clientLayout: optional(literal(2)),
      }),
      handler: async (ctx: OwnerContext, args: HomeCalls["memory.files.write"]["args"]) => {
        const state = assertSyncOpen(ctx.db, args.expectedMemoryEpoch);
        if (args.importing && state.import_disposition === "explicit_required") {
          throw reimportRequired();
        }
        const content =
          args.path === MAIN_MEMORY_RELATIVE_PATH && args.clientLayout !== 2
            ? await legacyMainWrite(ctx, layoutAccess(ctx, state.memory_epoch), args.content)
            : args.content;
        const written = await fileRefusal(() =>
          memorySync(ctx, args.expectedMemoryEpoch).write(args.path, content, args.expectSha),
        );
        if (args.path === MAIN_MEMORY_RELATIVE_PATH || args.path === RULES_MEMORY_RELATIVE_PATH) await memoryLayout(ctx);
        noteMemoryActivity(ctx);
        return written;
      },
    },
    "memory.files.delete": {
      scope: "owner",
      parse: object({
        path: syncPathArg,
        expectedMemoryEpoch: syncEpochArg,
        expectSha: syncShaArg,
        clientLayout: optional(literal(2)),
      }),
      handler: async (ctx: OwnerContext, args: HomeCalls["memory.files.delete"]["args"]) => {
        assertSyncOpen(ctx.db, args.expectedMemoryEpoch);
        const removed = await fileRefusal(() =>
          memorySync(ctx, args.expectedMemoryEpoch).remove(args.path, args.expectSha),
        );
        if (args.path === MAIN_MEMORY_RELATIVE_PATH || args.path === RULES_MEMORY_RELATIVE_PATH) await memoryLayout(ctx);
        noteMemoryActivity(ctx);
        return removed;
      },
    },
    "skills.deleteMirrored": {
      scope: "owner",
      parse: object({
        clientScope: string({ min: 1, max: 512 }),
        slug: string({ min: 1, max: 63 }),
        expectedRevision: revisionArg,
      }),
      handler: (ctx: OwnerContext, args: HomeCalls["skills.deleteMirrored"]["args"]) =>
        deleteMirroredSkill(ctx, args),
    },
  },
  views: {
    "memory.preference": {
      parse: empty(),
      read: (ctx) => preference(ctx.db, callerSubject(ctx)),
    },
    "memory.wipeStatus": {
      parse: empty(),
      read: (ctx) => wipeStatus(ctx.db, callerSubject(ctx)),
    },
    "skills.heads": {
      parse: object({ clientScope: string({ min: 1, max: 512 }) }),
      read: (ctx) => skillHeads(ctx.db),
    },
  },
  jobs: {
    [WIPE_JOB]: { run: runMemoryWipe, maxAttempts: 50 },
    [MERGE_TRACES_JOB]: { run: runMergeTracesPurge, maxAttempts: 50 },
    [INTENT_SWEEP_JOB]: { run: (ctx) => runIntentSweep(ctx), maxAttempts: 50 },
    [MEMORY_UPKEEP_JOB]: { run: async (ctx) => await runMemoryUpkeepCheck(ctx, await upkeepMemoryFiles(ctx)), maxAttempts: 3 },
  },
  internal,
  purge: (ctx, mode) => {
    const before = readState(ctx.db);
    const wipe = readWipe(ctx.db);
    if (wipe) ctx.jobs.cancel(wipeJobId(wipe.operation_id));
    ctx.jobs.cancel(INTENT_SWEEP_JOB_ID);
    ctx.jobs.cancel(MERGE_TRACES_JOB);
    for (const table of HOME_TABLES) ctx.db.run(`DELETE FROM ${table}`);
    for (const table of [...LEGACY_MEMORY_TABLES, LEGACY_IMPORT_TABLE]) ctx.db.run(`DROP TABLE IF EXISTS ${table}`);
    if (mode === "reset") {
      // The state a memory erase leaves: a computer that still has the old memory files keeps them and asks before
      // sending them up. The reset's own generation is the new epoch, so every pass of one reset writes the same one.
      const { generation } = readOwnerState(ctx.db);
      writeState(ctx.db, generation, {
        memory_epoch: generation,
        import_disposition: "explicit_required",
        last_wiped_epoch: before.memory_epoch === generation ? before.last_wiped_epoch : before.memory_epoch,
      });
    }
    return { pending: false };
  },
} satisfies OwnerDomain;
