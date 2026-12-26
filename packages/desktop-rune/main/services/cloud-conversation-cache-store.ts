import { dropCompactCopy } from "@stella/node-shared/storage/compact-copy.js";
import { oweEraseRewrite } from "@stella/node-shared/storage/erase-rewrite.js";
import { desktopTransaction } from "@stella/node-shared/storage/desktop-transaction.js";
import { Buffer } from "node:buffer";
import {
  MAX_CLOUD_CONVERSATION_CACHE_CONVERSATIONS,
  MAX_CLOUD_CONVERSATION_CACHE_RECORD_BYTES,
  MAX_CLOUD_CONVERSATION_CACHE_RECORDS,
  MAX_CLOUD_CONVERSATION_CACHE_TOTAL_BYTES,
  type CloudConversationCacheAuthority,
  type CloudConversationCacheLifecycleAuthority,
  type CloudConversationCachePurgeResult,
  type CloudConversationCacheReplaceInput,
  type CloudConversationCacheReplaceResult,
  type CloudConversationCacheSerializedSnapshot,
  type CloudConversationCacheSnapshot,
  type CloudConversationCacheVersion,
} from "@stella/contracts/cloud-conversation-cache";
import type { CachedStatements, SqliteConnection } from "@stella/node-shared/storage/shared";

const AUTHORITY_FIELD_BYTES = 512;
const TITLE_BYTES = 4 * 1024;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 50_000;

const SECRET_BEARING_JSON_FIELDS = new Set([
  "accesstoken",
  "apikey",
  "authorization",
  "authtoken",
  "bearertoken",
  "clientsecret",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "encryptionkey",
  "idtoken",
  "jwt",
  "passphrase",
  "password",
  "privatekey",
  "providertoken",
  "proxyauthorization",
  "refreshtoken",
  "secret",
  "sessionid",
  "sessiontoken",
  "setcookie",
  "signingkey",
  "token",
]);

const SAFE_ASCII_JSON_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "seq",
  "turnId",
  "createdAtMs",
  "role",
  "hidden",
  "clientMsgId",
  "payload",
  "content",
  "type",
  "text",
  "id",
  "name",
  "arguments",
  "toolCallId",
  "toolName",
  "details",
  "timestamp",
  "followedByToolCall",
  "phase",
  "lane",
  "source",
  "notice",
  "wallClockMs",
  "safeguard",
  "card",
  "files",
  "path",
  "sizeBytes",
  "contentType",
  "stored",
  "ok",
  "bytes",
  "threadId",
  "description",
  "prompt",
  "meta",
  "turn",
  "conv",
  "isError",
  "originalKind",
  "usage",
  "event",
  "eventId",
  "agentId",
  "agentType",
  "title",
  "slug",
  "status",
  "result",
  "error",
  "shownIn",
  "shownCalls",
]);

const isSecretBearingJsonField = (key: string): boolean => {
  if (SAFE_ASCII_JSON_KEYS.has(key)) return false;
  const len = key.length;
  if (len === 0) return false;
  let ascii = true;
  let clean = true;
  for (let i = 0; i < len; i += 1) {
    const code = key.charCodeAt(i);
    if (code >= 128) {
      ascii = false;
      break;
    }
    if (!((code >= 97 && code <= 122) || (code >= 48 && code <= 57))) {
      clean = false;
    }
  }
  if (ascii) {
    if (clean) return SECRET_BEARING_JSON_FIELDS.has(key);
    let normalized = "";
    for (let i = 0; i < len; i += 1) {
      const code = key.charCodeAt(i);
      if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
        normalized += key[i]!;
      } else if (code >= 65 && code <= 90) {
        normalized += String.fromCharCode(code + 32);
      }
    }
    return SECRET_BEARING_JSON_FIELDS.has(normalized);
  }
  return SECRET_BEARING_JSON_FIELDS.has(
    key
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, ""),
  );
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const VERSION_KEYS: ReadonlySet<string> = new Set([
  "epoch",
  "headSeq",
  "floorSeq",
  "revision",
]);
const LIFECYCLE_AUTHORITY_KEYS: ReadonlySet<string> = new Set([
  "accountScope",
  "ownerGeneration",
]);
const ACCOUNT_SCOPE_KEYS: ReadonlySet<string> = new Set(["accountScope"]);
const AUTHORITY_KEYS: ReadonlySet<string> = new Set([
  "accountScope",
  "ownerGeneration",
  "conversationId",
]);
const MESSAGE_RECORD_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "seq",
  "turnId",
  "createdAtMs",
  "role",
  "hidden",
  "clientMsgId",
  "payload",
]);
const TURN_RECORD_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "seq",
  "turnId",
  "createdAtMs",
  "phase",
  "lane",
  "source",
  "notice",
  "wallClockMs",
  "safeguard",
]);
const CARD_RECORD_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "seq",
  "turnId",
  "createdAtMs",
  "card",
]);
const SKIPPED_RECORD_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "seq",
  "turnId",
  "createdAtMs",
  "originalKind",
]);
const REPLACE_INPUT_KEYS: ReadonlySet<string> = new Set([
  "accountScope",
  "ownerGeneration",
  "conversationId",
  "expected",
  "epoch",
  "headSeq",
  "floorSeq",
  "title",
  "records",
  "retainedRange",
]);
const RETAINED_RANGE_KEYS: ReadonlySet<string> = new Set(["fromSeq", "toSeq"]);
const META_ROW_KEYS: ReadonlySet<string> = new Set([
  "account_scope",
  "owner_generation",
  "conversation_id",
  "epoch",
  "head_seq",
  "floor_seq",
  "revision",
  "title",
  "cached_at_ms",
  "record_count",
]);

const hasOnlyKeys = (
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean => {
  for (const key in value) {
    if (!allowed.has(key) && Object.hasOwn(value, key)) return false;
  }
  return true;
};

const boundedString = (
  value: unknown,
  name: string,
  maxBytes = AUTHORITY_FIELD_BYTES,
  allowEmpty = false,
): string => {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new TypeError(`${name} must be a string without NUL bytes.`);
  }
  const len = value.length;
  if (len === 0) {
    if (!allowEmpty) {
      throw new TypeError(`${name} must be a non-empty canonical string.`);
    }
    return value;
  }
  const firstCode = value.charCodeAt(0);
  const lastCode = value.charCodeAt(len - 1);
  if (
    firstCode <= 32 ||
    firstCode >= 127 ||
    lastCode <= 32 ||
    lastCode >= 127
  ) {
    if (value.trim() !== value) {
      throw new TypeError(`${name} must be a non-empty canonical string.`);
    }
  }
  if (len > maxBytes || (len * 3 > maxBytes && Buffer.byteLength(value, "utf8") > maxBytes)) {
    throw new RangeError(`${name} is too large.`);
  }
  return value;
};

const safeInteger = (value: unknown, name: string, minimum: number): number => {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new TypeError(`${name} must be a safe integer >= ${minimum}.`);
  }
  return value as number;
};

const assertWindowBounds = (
  headSeq: number,
  floorSeq: number,
  name: string,
): void => {
  if (
    (headSeq === -1 && floorSeq !== 0) ||
    (headSeq >= 0 && floorSeq > headSeq)
  ) {
    throw new TypeError(`${name} has inconsistent head/floor bounds.`);
  }
};

const parseVersion = (
  value: unknown,
  name = "version",
): CloudConversationCacheVersion => {
  if (!isObject(value) || !hasOnlyKeys(value, VERSION_KEYS)) {
    throw new TypeError(`${name} has an invalid shape.`);
  }
  const headSeq = safeInteger(value.headSeq, `${name}.headSeq`, -1);
  const floorSeq = safeInteger(value.floorSeq, `${name}.floorSeq`, 0);
  assertWindowBounds(headSeq, floorSeq, name);
  return {
    epoch: safeInteger(value.epoch, `${name}.epoch`, 0),
    headSeq,
    floorSeq,
    revision: safeInteger(value.revision, `${name}.revision`, 1),
  };
};

const assertParsedJsonSafe = (
  value: unknown,
  name: string,
  state: { nodes: number },
  depth = 0,
): void => {
  state.nodes += 1;
  if (state.nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) {
    throw new RangeError(`${name} is too structurally complex.`);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${name} contains a non-finite number.`);
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertParsedJsonSafe(value[index], name, state, depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (isSecretBearingJsonField(key)) {
      throw new TypeError(`${name} contains a secret-bearing field.`);
    }
    assertParsedJsonSafe(obj[key], name, state, depth + 1);
  }
};

const assertStrictJsonValue = (
  value: unknown,
  name: string,
  ancestors = new Set<object>(),
  state = { nodes: 0 },
  depth = 0,
): void => {
  state.nodes += 1;
  if (state.nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) {
    throw new RangeError(`${name} is too structurally complex.`);
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${name} contains a non-finite number.`);
    }
    return;
  }
  if (typeof value !== "object") {
    throw new TypeError(`${name} contains a non-JSON value.`);
  }
  if (ancestors.has(value)) {
    throw new TypeError(`${name} contains a cycle.`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const len = value.length;
      if (Object.keys(value).length !== len) {
        for (const key of Object.keys(value)) {
          if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) {
            throw new TypeError(`${name} contains a non-JSON array property.`);
          }
        }
        throw new TypeError(`${name} contains a sparse array.`);
      }
      for (let index = 0; index < len; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (!descriptor) {
          throw new TypeError(`${name} contains a sparse array.`);
        }
        if (!("value" in descriptor)) {
          throw new TypeError(`${name} contains an accessor.`);
        }
        assertStrictJsonValue(
          descriptor.value,
          name,
          ancestors,
          state,
          depth + 1,
        );
      }
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${name} contains a non-plain object.`);
    }
    const ownKeys = Reflect.ownKeys(value);
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i]!;
      if (typeof key !== "string") {
        throw new TypeError(`${name} contains a symbol property.`);
      }
      if (isSecretBearingJsonField(key)) {
        throw new TypeError(`${name} contains a secret-bearing field.`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !("value" in descriptor)) {
        throw new TypeError(`${name} contains a non-JSON property.`);
      }
      assertStrictJsonValue(
        descriptor.value,
        name,
        ancestors,
        state,
        depth + 1,
      );
    }
  } finally {
    ancestors.delete(value);
  }
};

export const parseCloudConversationCacheLifecycleAuthority = (
  value: unknown,
): CloudConversationCacheLifecycleAuthority => {
  if (!isObject(value) || !hasOnlyKeys(value, LIFECYCLE_AUTHORITY_KEYS)) {
    throw new TypeError(
      "Cloud conversation cache authority has an invalid shape.",
    );
  }
  return {
    accountScope: boundedString(value.accountScope, "accountScope"),
    ownerGeneration: boundedString(value.ownerGeneration, "ownerGeneration"),
  };
};

export const parseCloudConversationCacheAccountScope = (
  value: unknown,
): string => {
  if (!isObject(value) || !hasOnlyKeys(value, ACCOUNT_SCOPE_KEYS)) {
    throw new TypeError(
      "Cloud conversation cache account has an invalid shape.",
    );
  }
  return boundedString(value.accountScope, "accountScope");
};

export const parseCloudConversationCacheAuthority = (
  value: unknown,
): CloudConversationCacheAuthority => {
  if (!isObject(value) || !hasOnlyKeys(value, AUTHORITY_KEYS)) {
    throw new TypeError("Cloud conversation cache key has an invalid shape.");
  }
  return {
    accountScope: boundedString(value.accountScope, "accountScope"),
    ownerGeneration: boundedString(value.ownerGeneration, "ownerGeneration"),
    conversationId: boundedString(value.conversationId, "conversationId"),
  };
};

const validateJournalRecordShape = (
  value: unknown,
  index: number,
  fromParsedJson: boolean,
): number => {
  if (!isObject(value)) {
    throw new TypeError(`records[${index}] must be an object.`);
  }
  const kind = value.kind;
  if (
    kind !== "message" &&
    kind !== "turn" &&
    kind !== "card" &&
    kind !== "skipped"
  ) {
    throw new TypeError(`records[${index}].kind is invalid.`);
  }
  const allowed =
    kind === "message"
      ? MESSAGE_RECORD_KEYS
      : kind === "turn"
        ? TURN_RECORD_KEYS
        : kind === "card"
          ? CARD_RECORD_KEYS
          : SKIPPED_RECORD_KEYS;
  if (!hasOnlyKeys(value, allowed)) {
    throw new TypeError(`records[${index}] has unexpected fields.`);
  }
  const seq = safeInteger(value.seq, `records[${index}].seq`, 0);
  boundedString(
    value.turnId,
    `records[${index}].turnId`,
    AUTHORITY_FIELD_BYTES,
    kind === "skipped",
  );
  safeInteger(value.createdAtMs, `records[${index}].createdAtMs`, 0);
  if (kind === "message") {
    if (
      value.role !== "user" &&
      value.role !== "assistant" &&
      value.role !== "toolResult"
    ) {
      throw new TypeError(`records[${index}].role is invalid.`);
    }
    if (typeof value.hidden !== "boolean" || !isObject(value.payload)) {
      throw new TypeError(`records[${index}] has an invalid message payload.`);
    }
    if (value.clientMsgId !== undefined) {
      boundedString(value.clientMsgId, `records[${index}].clientMsgId`);
    }
  } else if (kind === "turn") {
    if (
      value.phase !== "started" &&
      value.phase !== "completed" &&
      value.phase !== "failed" &&
      value.phase !== "canceled" &&
      value.phase !== "timeout"
    ) {
      throw new TypeError(`records[${index}].phase is invalid.`);
    }
    for (const key of ["lane", "source", "notice"] as const) {
      if (value[key] !== undefined) {
        boundedString(value[key], `records[${index}].${key}`, 4 * 1024);
      }
    }
    if (
      value.wallClockMs !== undefined &&
      (!Number.isFinite(value.wallClockMs) || (value.wallClockMs as number) < 0)
    ) {
      throw new TypeError(`records[${index}].wallClockMs is invalid.`);
    }
    if (value.safeguard !== undefined && !isObject(value.safeguard)) {
      throw new TypeError(`records[${index}].safeguard is invalid.`);
    }
  } else if (kind === "card") {
    if (!isObject(value.card) || typeof value.card.type !== "string") {
      throw new TypeError(`records[${index}].card is invalid.`);
    }
  } else if (value.originalKind !== undefined) {
    boundedString(value.originalKind, `records[${index}].originalKind`);
  }

  if (fromParsedJson) {
    assertParsedJsonSafe(value, `records[${index}]`, { nodes: 0 });
  } else {
    assertStrictJsonValue(value, `records[${index}]`);
  }
  return seq;
};

const validateJournalRecord = (
  value: unknown,
  index: number,
): { seq: number; json: string; bytes: number } => {
  const seq = validateJournalRecordShape(value, index, false);

  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new TypeError(`records[${index}] is not JSON serializable.`);
  }
  if (!json) {
    throw new TypeError(`records[${index}] is not JSON serializable.`);
  }
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > MAX_CLOUD_CONVERSATION_CACHE_RECORD_BYTES) {
    throw new RangeError(`records[${index}] is too large.`);
  }
  return { seq, json, bytes };
};

export type ParsedCloudConversationCacheReplace =
  CloudConversationCacheReplaceInput & {
    serializedRecords: Array<{ seq: number; json: string; bytes: number }>;
  };

export const parseCloudConversationCacheReplaceInput = (
  value: unknown,
): ParsedCloudConversationCacheReplace => {
  if (!isObject(value) || !hasOnlyKeys(value, REPLACE_INPUT_KEYS)) {
    throw new TypeError(
      "Cloud conversation cache replacement has an invalid shape.",
    );
  }
  const authority = parseCloudConversationCacheAuthority({
    accountScope: value.accountScope,
    ownerGeneration: value.ownerGeneration,
    conversationId: value.conversationId,
  });
  const epoch = safeInteger(value.epoch, "epoch", 0);
  const headSeq = safeInteger(value.headSeq, "headSeq", -1);
  const floorSeq = safeInteger(value.floorSeq, "floorSeq", 0);
  assertWindowBounds(headSeq, floorSeq, "replacement");
  const title = boundedString(value.title, "title", TITLE_BYTES, true);
  if (!Array.isArray(value.records)) {
    throw new TypeError("records must be an array.");
  }
  if (value.records.length > MAX_CLOUD_CONVERSATION_CACHE_RECORDS) {
    throw new RangeError("Cloud conversation cache has too many records.");
  }
  const expected =
    value.expected === null ? null : parseVersion(value.expected, "expected");
  let retainedRange: { fromSeq: number; toSeq: number } | undefined;
  if (value.retainedRange !== undefined) {
    if (
      !isObject(value.retainedRange) ||
      !hasOnlyKeys(value.retainedRange, RETAINED_RANGE_KEYS)
    ) {
      throw new TypeError("Invalid retained cache range.");
    }
    const fromSeq = safeInteger(
      value.retainedRange.fromSeq,
      "retainedRange.fromSeq",
      0,
    );
    const toSeq = safeInteger(
      value.retainedRange.toSeq,
      "retainedRange.toSeq",
      fromSeq,
    );
    if (
      !expected ||
      expected.epoch !== epoch ||
      fromSeq < floorSeq ||
      toSeq > expected.headSeq
    ) {
      throw new TypeError(
        "Retained cache range must belong to the expected epoch/window.",
      );
    }
    retainedRange = { fromSeq, toSeq };
  }
  const retainedCount = retainedRange
    ? retainedRange.toSeq - retainedRange.fromSeq + 1
    : 0;
  if (
    value.records.length + retainedCount >
    MAX_CLOUD_CONVERSATION_CACHE_RECORDS
  ) {
    throw new RangeError("Cloud conversation cache has too many records.");
  }
  const serializedRecords = value.records.map(validateJournalRecord);
  let totalBytes = Buffer.byteLength(title, "utf8");
  const first = Math.min(
    serializedRecords[0]?.seq ?? Infinity,
    retainedRange?.fromSeq ?? Infinity,
  );
  let nextSeq = first;
  for (const record of serializedRecords) {
    if (retainedRange && nextSeq === retainedRange.fromSeq)
      nextSeq = retainedRange.toSeq + 1;
    if (record.seq !== nextSeq)
      throw new TypeError("Cloud conversation cache records must be gapless.");
    nextSeq += 1;
    totalBytes += record.bytes;
  }
  if (retainedRange && nextSeq === retainedRange.fromSeq)
    nextSeq = retainedRange.toSeq + 1;
  if (totalBytes > MAX_CLOUD_CONVERSATION_CACHE_TOTAL_BYTES) {
    throw new RangeError("Cloud conversation cache window is too large.");
  }
  if (serializedRecords.length + retainedCount === 0) {
    if (headSeq !== -1)
      throw new TypeError("A non-empty cloud journal head requires records.");
  } else if (first < floorSeq || nextSeq - 1 !== headSeq) {
    throw new TypeError(
      "Cloud conversation cache records must be a canonical suffix ending at headSeq.",
    );
  }
  return {
    ...authority,
    expected,
    ...(retainedRange ? { retainedRange } : {}),
    epoch,
    headSeq,
    floorSeq,
    title,
    records: value.records,
    serializedRecords,
  };
};

type CacheMetaRow = {
  account_scope: string;
  owner_generation: string;
  conversation_id: string;
  epoch: number;
  head_seq: number;
  floor_seq: number;
  revision: number;
  title: string;
  cached_at_ms: number;
  record_count: number;
};

const parseMetaRow = (
  value: unknown,
  expectedAuthority: CloudConversationCacheAuthority,
): CacheMetaRow => {
  if (!isObject(value) || !hasOnlyKeys(value, META_ROW_KEYS)) {
    throw new TypeError("Stored cloud cache metadata has an invalid shape.");
  }
  const authority = parseCloudConversationCacheAuthority({
    accountScope: value.account_scope,
    ownerGeneration: value.owner_generation,
    conversationId: value.conversation_id,
  });
  if (
    authority.accountScope !== expectedAuthority.accountScope ||
    authority.ownerGeneration !== expectedAuthority.ownerGeneration ||
    authority.conversationId !== expectedAuthority.conversationId
  ) {
    throw new TypeError(
      "Stored cloud cache metadata crossed its authority fence.",
    );
  }
  const epoch = safeInteger(value.epoch, "stored epoch", 0);
  const headSeq = safeInteger(value.head_seq, "stored headSeq", -1);
  const floorSeq = safeInteger(value.floor_seq, "stored floorSeq", 0);
  assertWindowBounds(headSeq, floorSeq, "stored metadata");
  const recordCount = safeInteger(value.record_count, "stored recordCount", 0);
  if (
    recordCount > MAX_CLOUD_CONVERSATION_CACHE_RECORDS ||
    (recordCount === 0) !== (headSeq === -1) ||
    (recordCount > 0 && floorSeq > headSeq)
  ) {
    throw new TypeError(
      "Stored cloud cache metadata is internally inconsistent.",
    );
  }
  return {
    account_scope: authority.accountScope,
    owner_generation: authority.ownerGeneration,
    conversation_id: authority.conversationId,
    epoch,
    head_seq: headSeq,
    floor_seq: floorSeq,
    revision: safeInteger(value.revision, "stored revision", 1),
    title: boundedString(value.title, "stored title", TITLE_BYTES, true),
    cached_at_ms: safeInteger(value.cached_at_ms, "stored cachedAtMs", 0),
    record_count: recordCount,
  };
};

const versionOf = (row: CacheMetaRow): CloudConversationCacheVersion => ({
  epoch: row.epoch,
  headSeq: row.head_seq,
  floorSeq: row.floor_seq,
  revision: row.revision,
});

const versionsEqual = (
  left: CloudConversationCacheVersion | null,
  right: CloudConversationCacheVersion | null,
): boolean =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.epoch === right.epoch &&
    left.headSeq === right.headSeq &&
    left.floorSeq === right.floorSeq &&
    left.revision === right.revision);

const MAX_WORKER_SNAPSHOT_CACHE_ENTRIES = 4;
const MAX_WORKER_SNAPSHOT_CACHE_BYTES = 8 * 1024 * 1024;

type CachedWorkerSnapshot = {
  meta: CacheMetaRow;
  snapshot: CloudConversationCacheSnapshot;
  approxBytes: number;
};

const authorityCacheKey = (authority: CloudConversationCacheAuthority): string =>
  `${authority.accountScope}\u0000${authority.ownerGeneration}\u0000${authority.conversationId}`;

const metaRowsEqual = (left: CacheMetaRow, right: CacheMetaRow): boolean =>
  left.account_scope === right.account_scope &&
  left.owner_generation === right.owner_generation &&
  left.conversation_id === right.conversation_id &&
  left.epoch === right.epoch &&
  left.head_seq === right.head_seq &&
  left.floor_seq === right.floor_seq &&
  left.revision === right.revision &&
  left.title === right.title &&
  left.cached_at_ms === right.cached_at_ms &&
  left.record_count === right.record_count;

export class CloudConversationCacheStore {
  private activeAccountScope: string | null = null;
  private activeOwnerGeneration: string | null = null;

  private readonly cached: CachedStatements;
  private readonly snapshotCache = new Map<string, CachedWorkerSnapshot>();
  private snapshotCacheBytes = 0;

  constructor(private readonly db: SqliteConnection) {
    this.cached = db.statements;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_conversation_cache_meta (
        account_scope TEXT NOT NULL,
        owner_generation TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        head_seq INTEGER NOT NULL,
        floor_seq INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        cached_at_ms INTEGER NOT NULL,
        record_count INTEGER NOT NULL,
        PRIMARY KEY (account_scope, owner_generation, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS cloud_conversation_cache_records (
        account_scope TEXT NOT NULL,
        owner_generation TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        record_bytes INTEGER NOT NULL,
        PRIMARY KEY (account_scope, owner_generation, conversation_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_conversation_cache_recency
        ON cloud_conversation_cache_meta(cached_at_ms DESC);
    `);
  }

  retainAccountScope(value: unknown): CloudConversationCachePurgeResult {
    const accountScope = parseCloudConversationCacheAccountScope(value);
    const purgedConversations = this.withImmediateTransaction(() => {
      const count = this.countMetaWhere("account_scope != ?", [accountScope]);
      this.deleteWhere("account_scope != ?", [accountScope]);
      if (count > 0) dropCompactCopy(this.db);
      return count;
    });
    this.activeAccountScope = accountScope;
    this.activeOwnerGeneration = null;
    this.clearSnapshotCache();
    return { purgedConversations };
  }

  /**
   * Drops every cached conversation (any account) whose records name an agent thread starting with `threadPrefix`; the
   * conversation loads again from the cloud.
   */
  eraseAgentThreadRecords(value: unknown): CloudConversationCachePurgeResult {
    const threadPrefix = (value as { threadPrefix?: unknown } | null)?.threadPrefix;
    if (typeof threadPrefix !== "string" || threadPrefix.length < 4) {
      throw new TypeError("threadPrefix is required.");
    }
    const purgedConversations = this.withImmediateTransaction(() => {
      oweEraseRewrite(this.db);
      const holding = this.cached
        .prepare(
          `SELECT DISTINCT account_scope, owner_generation, conversation_id
             FROM cloud_conversation_cache_records WHERE instr(record_json, ?) > 0`,
        )
        .all(threadPrefix) as Array<Pick<CacheMetaRow, "account_scope" | "owner_generation" | "conversation_id">>;
      for (const row of holding) {
        this.deleteExact({
          accountScope: row.account_scope,
          ownerGeneration: row.owner_generation,
          conversationId: row.conversation_id,
        } as CloudConversationCacheAuthority);
      }
      return holding.length;
    });
    if (purgedConversations > 0) this.clearSnapshotCache();
    return { purgedConversations };
  }

  activateAuthority(value: unknown): CloudConversationCachePurgeResult {
    const authority = parseCloudConversationCacheLifecycleAuthority(value);
    const purgedConversations = this.withImmediateTransaction(() => {
      const predicate = "account_scope != ? OR owner_generation != ?";
      const params = [authority.accountScope, authority.ownerGeneration];
      const count = this.countMetaWhere(predicate, params);
      this.deleteWhere(predicate, params);
      if (count > 0) dropCompactCopy(this.db);
      return count;
    });
    this.activeAccountScope = authority.accountScope;
    this.activeOwnerGeneration = authority.ownerGeneration;
    this.retainSnapshotCacheAuthority(authority);
    return { purgedConversations };
  }

  getActiveAuthority(): CloudConversationCacheLifecycleAuthority | null {
    return this.activeAccountScope && this.activeOwnerGeneration
      ? {
          accountScope: this.activeAccountScope,
          ownerGeneration: this.activeOwnerGeneration,
        }
      : null;
  }

  private clearSnapshotCache(): void {
    this.snapshotCache.clear();
    this.snapshotCacheBytes = 0;
  }

  private deleteSnapshotCacheKey(key: string): void {
    const existing = this.snapshotCache.get(key);
    if (!existing) return;
    this.snapshotCache.delete(key);
    this.snapshotCacheBytes = Math.max(
      0,
      this.snapshotCacheBytes - existing.approxBytes,
    );
  }

  private retainSnapshotCacheAuthority(
    authority: CloudConversationCacheLifecycleAuthority,
  ): void {
    for (const [key, entry] of this.snapshotCache) {
      if (
        entry.meta.account_scope !== authority.accountScope ||
        entry.meta.owner_generation !== authority.ownerGeneration
      ) {
        this.deleteSnapshotCacheKey(key);
      }
    }
  }

  private setSnapshotCache(
    authority: CloudConversationCacheAuthority,
    meta: CacheMetaRow,
    snapshot: CloudConversationCacheSnapshot,
    approxBytes: number,
  ): void {
    const key = authorityCacheKey(authority);
    this.deleteSnapshotCacheKey(key);
    if (approxBytes > MAX_WORKER_SNAPSHOT_CACHE_BYTES) return;
    this.snapshotCache.set(key, { meta, snapshot, approxBytes });
    this.snapshotCacheBytes += approxBytes;
    while (
      this.snapshotCache.size > MAX_WORKER_SNAPSHOT_CACHE_ENTRIES ||
      this.snapshotCacheBytes > MAX_WORKER_SNAPSHOT_CACHE_BYTES
    ) {
      const oldest = this.snapshotCache.keys().next().value as
        | string
        | undefined;
      if (!oldest) break;
      this.deleteSnapshotCacheKey(oldest);
    }
  }

  read(value: unknown): CloudConversationCacheSnapshot | null {
    const authority = parseCloudConversationCacheAuthority(value);
    if (!this.isActive(authority)) return null;
    const key = authorityCacheKey(authority);
    const storedMeta = this.selectMeta(authority);
    if (storedMeta === undefined) {
      this.deleteSnapshotCacheKey(key);
      return null;
    }
    const row = this.decodeStored(authority, () =>
      parseMetaRow(storedMeta, authority),
    );
    if (!row) {
      this.deleteSnapshotCacheKey(key);
      return null;
    }
    const cached = this.snapshotCache.get(key);
    if (cached && metaRowsEqual(cached.meta, row)) {
      this.snapshotCache.delete(key);
      this.snapshotCache.set(key, cached);
      return {
        ...cached.snapshot,
        records: cached.snapshot.records.slice(),
      };
    }
    this.deleteSnapshotCacheKey(key);
    const recordRows = this.cached
      .prepare(
        `SELECT seq, record_json, record_bytes
         FROM cloud_conversation_cache_records
         WHERE account_scope = ?
           AND owner_generation = ?
           AND conversation_id = ?
           AND epoch = ?
         ORDER BY seq ASC`,
      )
      .all(
        authority.accountScope,
        authority.ownerGeneration,
        authority.conversationId,
        row.epoch,
      ) as Array<{
      seq?: unknown;
      record_json?: unknown;
      record_bytes?: unknown;
    }>;
    return this.decodeStored(authority, () => {
      if (recordRows.length !== row.record_count) {
        throw new TypeError(
          "Stored cloud cache record count does not match metadata.",
        );
      }
      let totalBytes = Buffer.byteLength(row.title, "utf8");
      const records = new Array<unknown>(recordRows.length);
      let prevSeq = -1;
      for (let index = 0; index < recordRows.length; index += 1) {
        const record = recordRows[index]!;
        if (typeof record.record_json !== "string") {
          throw new TypeError(`Stored record ${index} is not text.`);
        }
        const storedSeq = safeInteger(
          record.seq,
          `stored record ${index} seq`,
          0,
        );
        const storedBytes = safeInteger(
          record.record_bytes,
          `stored record ${index} bytes`,
          0,
        );
        if (storedBytes > MAX_CLOUD_CONVERSATION_CACHE_RECORD_BYTES) {
          throw new RangeError(`records[${index}] is too large.`);
        }
        if (Buffer.byteLength(record.record_json, "utf8") !== storedBytes) {
          throw new TypeError(`Stored record ${index} byte count is invalid.`);
        }
        if (index === 0) {
          if (storedSeq < row.floor_seq) {
            throw new TypeError(
              "Cloud conversation cache records must be a canonical suffix ending at headSeq.",
            );
          }
        } else if (storedSeq !== prevSeq + 1) {
          throw new TypeError("Cloud conversation cache records must be gapless.");
        }
        prevSeq = storedSeq;
        totalBytes += storedBytes;
        if (totalBytes > MAX_CLOUD_CONVERSATION_CACHE_TOTAL_BYTES) {
          throw new RangeError("Cloud conversation cache window is too large.");
        }
        const decoded = JSON.parse(record.record_json) as unknown;
        if (!isObject(decoded) || decoded.seq !== storedSeq) {
          throw new TypeError(`Stored record ${index} sequence is invalid.`);
        }
        validateJournalRecordShape(decoded, index, true);
        records[index] = decoded;
      }
      if (records.length === 0) {
        if (row.head_seq !== -1) {
          throw new TypeError("A non-empty cloud journal head requires records.");
        }
      } else if (prevSeq !== row.head_seq) {
        throw new TypeError(
          "Cloud conversation cache records must be a canonical suffix ending at headSeq.",
        );
      }
      const snapshot: CloudConversationCacheSnapshot = {
        ...authority,
        ...versionOf(row),
        title: row.title,
        cachedAtMs: row.cached_at_ms,
        records,
      };
      this.setSnapshotCache(authority, row, snapshot, totalBytes);
      return {
        ...snapshot,
        records: snapshot.records.slice(),
      };
    });
  }

  readSerialized(
    value: unknown,
    requireActive = true,
  ): CloudConversationCacheSerializedSnapshot | null {
    const authority = parseCloudConversationCacheAuthority(value);
    if (requireActive && !this.isActive(authority)) return null;
    const decode = <T>(work: () => T): T | null => {
      if (requireActive) return this.decodeStored(authority, work);
      try {
        return work();
      } catch {
        return null;
      }
    };
    const storedMeta = this.selectMeta(authority);
    if (storedMeta === undefined) return null;
    const row = decode(() => parseMetaRow(storedMeta, authority));
    if (!row) return null;
    const recordRows = this.cached
      .prepare(
        `SELECT seq, record_json, record_bytes
         FROM cloud_conversation_cache_records
         WHERE account_scope = ?
           AND owner_generation = ?
           AND conversation_id = ?
           AND epoch = ?
         ORDER BY seq ASC`,
      )
      .all(
        authority.accountScope,
        authority.ownerGeneration,
        authority.conversationId,
        row.epoch,
      ) as Array<{
      seq?: unknown;
      record_json?: unknown;
      record_bytes?: unknown;
    }>;
    return decode(() => {
      if (recordRows.length !== row.record_count) {
        throw new TypeError(
          "Stored cloud cache record count does not match metadata.",
        );
      }
      let totalBytes = Buffer.byteLength(row.title, "utf8");
      const parts = new Array<string>(recordRows.length);
      let prevSeq = -1;
      for (let index = 0; index < recordRows.length; index += 1) {
        const record = recordRows[index]!;
        const raw = record.record_json;
        if (typeof raw !== "string" || raw.length < 2 || raw.charCodeAt(0) !== 0x7b || raw.charCodeAt(raw.length - 1) !== 0x7d) {
          throw new TypeError(`Stored record ${index} is not valid JSON object text.`);
        }
        const storedSeq = safeInteger(
          record.seq,
          `stored record ${index} seq`,
          0,
        );
        const storedBytes = safeInteger(
          record.record_bytes,
          `stored record ${index} bytes`,
          0,
        );
        if (storedBytes > MAX_CLOUD_CONVERSATION_CACHE_RECORD_BYTES) {
          throw new RangeError(`records[${index}] is too large.`);
        }
        if (index === 0) {
          if (storedSeq < row.floor_seq) {
            throw new TypeError(
              "Cloud conversation cache records must be a canonical suffix ending at headSeq.",
            );
          }
        } else if (storedSeq !== prevSeq + 1) {
          throw new TypeError("Cloud conversation cache records must be gapless.");
        }
        prevSeq = storedSeq;
        totalBytes += storedBytes;
        if (totalBytes > MAX_CLOUD_CONVERSATION_CACHE_TOTAL_BYTES) {
          throw new RangeError("Cloud conversation cache window is too large.");
        }
        // Records in cloud_conversation_cache_records are strictly validated by validateJournalRecord()
        // inside replace()'s IMMEDIATE transaction before insert; avoid redundant JSON.parse + deep AST walk
        // when framing serialized JSON straight to IPC.
        parts[index] = raw;
      }
      if (parts.length === 0) {
        if (row.head_seq !== -1) {
          throw new TypeError("A non-empty cloud journal head requires records.");
        }
      } else if (prevSeq !== row.head_seq) {
        throw new TypeError(
          "Cloud conversation cache records must be a canonical suffix ending at headSeq.",
        );
      }
      return {
        ...authority,
        ...versionOf(row),
        title: row.title,
        cachedAtMs: row.cached_at_ms,
        recordCount: parts.length,
        recordsJson: `[${parts.join(",")}]`,
      };
    });
  }

  readTailSerialized(
    value: unknown,
    maxRecords = 240,
    requireActive = true,
  ): (CloudConversationCacheSerializedSnapshot & { truncated: boolean }) | null {
    const authority = parseCloudConversationCacheAuthority(value);
    if (requireActive && !this.isActive(authority)) return null;
    const decode = <T>(work: () => T): T | null => {
      if (requireActive) return this.decodeStored(authority, work);
      try {
        return work();
      } catch {
        return null;
      }
    };
    const storedMeta = this.selectMeta(authority);
    if (storedMeta === undefined) return null;
    const row = decode(() => parseMetaRow(storedMeta, authority));
    if (!row) return null;
    const limit = Math.max(1, Math.floor(maxRecords));
    if (row.record_count <= limit) {
      const full = this.readSerialized(value, requireActive);
      return full ? { ...full, truncated: false } : null;
    }
    const recordRows = this.cached
      .prepare(
        `SELECT seq, record_json, record_bytes
         FROM cloud_conversation_cache_records
         WHERE account_scope = ?
           AND owner_generation = ?
           AND conversation_id = ?
           AND epoch = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(
        authority.accountScope,
        authority.ownerGeneration,
        authority.conversationId,
        row.epoch,
        limit,
      ) as Array<{
      seq?: unknown;
      record_json?: unknown;
      record_bytes?: unknown;
    }>;
    return decode(() => {
      if (recordRows.length === 0) {
        throw new TypeError("Stored cloud cache tail is unexpectedly empty.");
      }
      let totalBytes = Buffer.byteLength(row.title, "utf8");
      const count = recordRows.length;
      const parts = new Array<string>(count);
      let prevSeq = -1;
      for (let i = count - 1, out = 0; i >= 0; i -= 1, out += 1) {
        const record = recordRows[i]!;
        const raw = record.record_json;
        if (typeof raw !== "string" || raw.length < 2 || raw.charCodeAt(0) !== 0x7b || raw.charCodeAt(raw.length - 1) !== 0x7d) {
          throw new TypeError(`Stored tail record ${out} is not valid JSON object text.`);
        }
        const storedSeq = safeInteger(record.seq, `stored tail record ${out} seq`, 0);
        const storedBytes = safeInteger(record.record_bytes, `stored tail record ${out} bytes`, 0);
        if (storedBytes > MAX_CLOUD_CONVERSATION_CACHE_RECORD_BYTES) {
          throw new RangeError(`tail records[${out}] is too large.`);
        }
        if (out > 0 && storedSeq !== prevSeq + 1) {
          throw new TypeError("Cloud conversation cache tail records must be gapless.");
        }
        prevSeq = storedSeq;
        totalBytes += storedBytes;
        if (totalBytes > MAX_CLOUD_CONVERSATION_CACHE_TOTAL_BYTES) {
          throw new RangeError("Cloud conversation cache tail window is too large.");
        }
        parts[out] = raw;
      }
      if (prevSeq !== row.head_seq) {
        throw new TypeError("Cloud conversation cache tail must end at headSeq.");
      }
      return {
        ...authority,
        ...versionOf(row),
        title: row.title,
        cachedAtMs: row.cached_at_ms,
        recordCount: count,
        recordsJson: `[${parts.join(",")}]`,
        truncated: count < row.record_count,
      };
    });
  }
  private decodeStored<T>(
    authority: CloudConversationCacheAuthority,
    decode: () => T,
  ): T | null {
    try {
      return decode();
    } catch {
      this.withImmediateTransaction(() => this.deleteExact(authority));
      return null;
    }
  }

  replace(value: unknown): CloudConversationCacheReplaceResult {
    const input = parseCloudConversationCacheReplaceInput(value);
    if (!this.isActive(input)) return { status: "inactive", current: null };
    return this.withImmediateTransaction(() => {
      const storedMeta = this.selectMeta(input);
      let currentRow: CacheMetaRow | null = null;
      if (storedMeta !== undefined) {
        try {
          currentRow = parseMetaRow(storedMeta, input);
        } catch {
          this.deleteExact(input);
        }
      }
      const current = currentRow ? versionOf(currentRow) : null;
      if (!versionsEqual(current, input.expected)) {
        return { status: "conflict", current } as const;
      }
      if (
        current &&
        current.epoch === input.epoch &&
        (input.headSeq < current.headSeq || input.floorSeq < current.floorSeq)
      ) {
        return { status: "conflict", current } as const;
      }

      // A new epoch: messages were taken out of the chat.
      if (current && current.epoch !== input.epoch) dropCompactCopy(this.db);
      const revision = (current?.revision ?? 0) + 1;
      let retainedCount = 0;
      if (input.retainedRange) {
        const { fromSeq, toSeq } = input.retainedRange;
        const retained = this.cached
          .prepare(
            `SELECT COUNT(*) AS count, COALESCE(SUM(record_bytes), 0) AS bytes,
            MIN(record_bytes) AS minBytes, MAX(record_bytes) AS maxBytes
          FROM cloud_conversation_cache_records
          WHERE account_scope = ? AND owner_generation = ? AND conversation_id = ?
            AND epoch = ? AND seq BETWEEN ? AND ?`,
          )
          .get(
            input.accountScope,
            input.ownerGeneration,
            input.conversationId,
            input.epoch,
            fromSeq,
            toSeq,
          ) as {
          count: number;
          bytes: number;
          minBytes: number;
          maxBytes: number;
        };
        retainedCount = toSeq - fromSeq + 1;
        if (
          retained.count !== retainedCount ||
          retained.minBytes < 0 ||
          retained.maxBytes > MAX_CLOUD_CONVERSATION_CACHE_RECORD_BYTES
        ) {
          this.deleteExact(input);
          return { status: "conflict", current: null } as const;
        }
        const totalBytes =
          retained.bytes +
          Buffer.byteLength(input.title, "utf8") +
          input.serializedRecords.reduce(
            (sum, record) => sum + record.bytes,
            0,
          );
        if (
          !Number.isSafeInteger(totalBytes) ||
          totalBytes > MAX_CLOUD_CONVERSATION_CACHE_TOTAL_BYTES
        ) {
          throw new RangeError("Cloud conversation cache window is too large.");
        }
        this.cached
          .prepare(
            `DELETE FROM cloud_conversation_cache_records
          WHERE account_scope = ? AND owner_generation = ? AND conversation_id = ?
            AND seq < ?`,
          )
          .run(
            input.accountScope,
            input.ownerGeneration,
            input.conversationId,
            fromSeq,
          );
        this.cached
          .prepare(
            `DELETE FROM cloud_conversation_cache_records
          WHERE account_scope = ? AND owner_generation = ? AND conversation_id = ?
            AND seq > ?`,
          )
          .run(
            input.accountScope,
            input.ownerGeneration,
            input.conversationId,
            toSeq,
          );
      } else {
        this.deleteExact(input);
      }
      const insert = this.cached.prepare(
        `INSERT INTO cloud_conversation_cache_records (
           account_scope, owner_generation, conversation_id, epoch,
           seq, record_json, record_bytes
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const record of input.serializedRecords) {
        insert.run(
          input.accountScope,
          input.ownerGeneration,
          input.conversationId,
          input.epoch,
          record.seq,
          record.json,
          record.bytes,
        );
      }
      this.cached
        .prepare(
          `INSERT INTO cloud_conversation_cache_meta (
             account_scope, owner_generation, conversation_id, epoch,
             head_seq, floor_seq, revision, title, cached_at_ms, record_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_scope, owner_generation, conversation_id) DO UPDATE SET
             epoch = excluded.epoch, head_seq = excluded.head_seq, floor_seq = excluded.floor_seq,
             revision = excluded.revision, title = excluded.title, cached_at_ms = excluded.cached_at_ms,
             record_count = excluded.record_count`,
        )
        .run(
          input.accountScope,
          input.ownerGeneration,
          input.conversationId,
          input.epoch,
          input.headSeq,
          input.floorSeq,
          revision,
          input.title,
          Date.now(),
          input.serializedRecords.length + retainedCount,
        );
      this.deleteSnapshotCacheKey(authorityCacheKey(input));
      this.pruneLeastRecent();
      return {
        status: "applied",
        version: {
          epoch: input.epoch,
          headSeq: input.headSeq,
          floorSeq: input.floorSeq,
          revision,
        },
      } as const;
    });
  }

  purgeConversation(value: unknown): CloudConversationCachePurgeResult {
    const authority = parseCloudConversationCacheAuthority(value);
    if (!this.isActive(authority)) return { purgedConversations: 0 };
    const purgedConversations = this.withImmediateTransaction(() => {
      const present = this.countMetaWhere(
        "account_scope = ? AND owner_generation = ? AND conversation_id = ?",
        [
          authority.accountScope,
          authority.ownerGeneration,
          authority.conversationId,
        ],
      );
      this.deleteExact(authority);
      if (present > 0) dropCompactCopy(this.db);
      return present;
    });
    return { purgedConversations };
  }

  private isActive(
    authority: CloudConversationCacheLifecycleAuthority,
  ): boolean {
    return (
      authority.accountScope === this.activeAccountScope &&
      authority.ownerGeneration === this.activeOwnerGeneration
    );
  }

  private selectMeta(authority: CloudConversationCacheAuthority): unknown {
    return this.cached
      .prepare(
        `SELECT account_scope, owner_generation, conversation_id, epoch,
                head_seq, floor_seq, revision, title, cached_at_ms, record_count
         FROM cloud_conversation_cache_meta
         WHERE account_scope = ?
           AND owner_generation = ?
           AND conversation_id = ?`,
      )
      .get(
        authority.accountScope,
        authority.ownerGeneration,
        authority.conversationId,
      );
  }

  private deleteExact(authority: CloudConversationCacheAuthority): void {
    this.deleteSnapshotCacheKey(authorityCacheKey(authority));
    const params = [
      authority.accountScope,
      authority.ownerGeneration,
      authority.conversationId,
    ];
    this.cached
      .prepare(
        `DELETE FROM cloud_conversation_cache_records
         WHERE account_scope = ? AND owner_generation = ? AND conversation_id = ?`,
      )
      .run(...params);
    this.cached
      .prepare(
        `DELETE FROM cloud_conversation_cache_meta
         WHERE account_scope = ? AND owner_generation = ? AND conversation_id = ?`,
      )
      .run(...params);
  }

  private countMetaWhere(predicate: string, params: unknown[]): number {
    const row = this.cached
      .prepare(
        `SELECT COUNT(*) AS count FROM cloud_conversation_cache_meta WHERE ${predicate}`,
      )
      .get(...params) as { count?: unknown } | undefined;
    return typeof row?.count === "number" ? row.count : 0;
  }

  private deleteWhere(predicate: string, params: unknown[]): void {
    this.cached
      .prepare(
        `DELETE FROM cloud_conversation_cache_records WHERE ${predicate}`,
      )
      .run(...params);
    this.cached
      .prepare(`DELETE FROM cloud_conversation_cache_meta WHERE ${predicate}`)
      .run(...params);
  }

  private pruneLeastRecent(): void {
    const stale = this.cached
      .prepare(
        `SELECT account_scope, owner_generation, conversation_id
         FROM cloud_conversation_cache_meta
         ORDER BY cached_at_ms DESC, conversation_id DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(MAX_CLOUD_CONVERSATION_CACHE_CONVERSATIONS) as Array<
      Pick<
        CacheMetaRow,
        "account_scope" | "owner_generation" | "conversation_id"
      >
    >;
    for (const row of stale) {
      this.deleteExact({
        accountScope: row.account_scope,
        ownerGeneration: row.owner_generation,
        conversationId: row.conversation_id,
      });
    }
  }

  private withImmediateTransaction<T>(work: () => T): T {
    return desktopTransaction(this.db, work);
  }
}
