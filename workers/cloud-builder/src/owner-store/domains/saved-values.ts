import {
  SAVED_VALUES_FENCE_CAPABILITY,
  SAVED_VALUES_HYBRID_CAPABILITY,
  SAVED_VALUES_KEPT_CAPABILITY,
  SAVED_VALUES_STALE_RECIPIENTS,
  type SavedValueCalls,
  type SavedValuesState,
} from "@stella/contracts/backend/saved-values";
import {
  SAVED_VALUES_MAX_DEVICES,
  SAVED_VALUES_MAX_RECORDS,
  SAVED_VALUE_DEVICE_KINDS,
  SAVED_VALUE_HYBRID_SEAL_ALGORITHM,
  SAVED_VALUE_MAX_ENVELOPE_BYTES,
  SAVED_VALUE_SEAL_ALGORITHM,
  type SavedValueDevice,
  type SavedValueHead,
  type SavedValueRecord,
  type SavedValueReleaseRequest,
  type SavedValueReleaseResult,
  type SavedValueSeal,
} from "@stella/contracts/saved-values";
import {
  SAVED_VALUES_JOIN_TTL_MS,
  SAVED_VALUES_MAX_ROSTER_ENTRIES,
  checkRoster,
  deletionValid,
  joinCommit,
  memberIsHybrid,
  memberKeysValid,
  rosterEntryHash,
  savedValueSealBasis,
  type SavedValuesJoin,
  type SavedValuesMember,
  type SavedValuesRosterEntry,
} from "@stella/contracts/saved-values-trust";
import { Effect } from "effect";
import { array, json, literal, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import {
  SAVED_VALUES_KEPT_JOB,
  SAVED_VALUES_KEPT_MIGRATION,
  eraseKeptCopiesOf,
  expireKept,
  keepCopies,
  listedNow,
  purgeKept,
  returnKeptCopies,
} from "./saved-values-kept.js";
import {
  currentListId,
  forgetKeyHistory,
  forgetPresses,
  noteListStarted,
  pointToListedDevice,
  refuseEarlierList,
  rememberLists,
} from "./saved-values-lists.js";

export const SAVED_VALUES_MIGRATION = {
  id: "saved-values.1-init",
  statements: [
    `CREATE TABLE saved_value_devices (
       device_id TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       public_key TEXT NOT NULL,
       name TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE saved_value_records (
       id TEXT PRIMARY KEY,
       updated_at INTEGER NOT NULL,
       updated_by TEXT NOT NULL,
       deleted INTEGER NOT NULL DEFAULT 0,
       recipients TEXT NOT NULL,
       sealed TEXT,
       delete_sig TEXT
     )`,
    `CREATE TABLE saved_value_roster (
       seq INTEGER PRIMARY KEY,
       entry TEXT NOT NULL
     )`,
    `CREATE TABLE saved_value_joins (
       join_id TEXT PRIMARY KEY,
       data TEXT NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
  ],
};

export const SAVED_VALUES_HYBRID_MIGRATION = {
  id: "saved-values.2-hybrid",
  statements: [
    "ALTER TABLE saved_value_devices ADD COLUMN hybrid_public_key TEXT",
    "ALTER TABLE saved_value_records ADD COLUMN delete_hsig TEXT",
  ],
};

/**
 * Every key each device id was ever listed under, kept across a list reset (only a purge clears
 * it), so a write that can't say which key it sealed to is never let through to an id whose key
 * changed. Started from the entries and device cards held when this was added; a key known only
 * to entries a reset removed before then can't be recovered.
 */
export const SAVED_VALUES_KEY_HISTORY_MIGRATION = {
  id: "saved-values.3-key-history",
  statements: [
    `CREATE TABLE saved_value_key_history (
       device_id TEXT NOT NULL,
       kind TEXT NOT NULL,
       key TEXT NOT NULL,
       PRIMARY KEY (device_id, kind, key)
     )`,
    `INSERT OR IGNORE INTO saved_value_key_history (device_id, kind, key)
       SELECT json_extract(entry, '$.device.deviceId'), 'classical', json_extract(entry, '$.device.sealKey')
       FROM saved_value_roster
       WHERE json_valid(entry) AND json_extract(entry, '$.op') IN ('found', 'add')
         AND json_extract(entry, '$.device.deviceId') IS NOT NULL AND json_extract(entry, '$.device.sealKey') IS NOT NULL`,
    `INSERT OR IGNORE INTO saved_value_key_history (device_id, kind, key)
       SELECT json_extract(entry, '$.device.deviceId'), 'hybrid', json_extract(entry, '$.device.hybridSealKey')
       FROM saved_value_roster
       WHERE json_valid(entry) AND json_extract(entry, '$.op') IN ('found', 'add')
         AND json_extract(entry, '$.device.deviceId') IS NOT NULL AND json_extract(entry, '$.device.hybridSealKey') IS NOT NULL`,
    `INSERT OR IGNORE INTO saved_value_key_history (device_id, kind, key)
       SELECT device_id, 'classical', public_key FROM saved_value_devices`,
    `INSERT OR IGNORE INTO saved_value_key_history (device_id, kind, key)
       SELECT device_id, 'hybrid', hybrid_public_key FROM saved_value_devices WHERE hybrid_public_key IS NOT NULL`,
  ],
};

const ID = string({ min: 1, max: 128 });
const XWING_PUBLIC_KEY_CHARS = 1622;
const XWING_ENCAPSULATION_CHARS = 1494;
const HYBRID_SIGNATURE_CHARS = 3312;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_SEAL_CHARS = Math.ceil((SAVED_VALUE_MAX_ENVELOPE_BYTES + 64) * 4 / 3) + 256;
const RELEASE_TIMEOUT_NOTE = "No computer answered in time.";

type DeviceRow = {
  device_id: string;
  kind: string;
  public_key: string;
  hybrid_public_key: string | null;
  name: string | null;
  updated_at: number;
};

type RecordRow = {
  id: string;
  updated_at: number;
  updated_by: string;
  deleted: number;
  recipients: string;
  sealed: string | null;
  delete_sig: string | null;
  delete_hsig: string | null;
};

const deviceOf = (row: DeviceRow): SavedValueDevice => ({
  deviceId: row.device_id,
  kind: row.kind as SavedValueDevice["kind"],
  publicKey: row.public_key,
  ...(row.hybrid_public_key ? { hybridPublicKey: row.hybrid_public_key } : {}),
  ...(row.name ? { name: row.name } : {}),
  updatedAt: row.updated_at,
});

const recipientsOf = (text: string): string[] => {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
};

const headOf = (row: RecordRow): SavedValueHead => ({
  id: row.id,
  updatedAt: row.updated_at,
  updatedBy: row.updated_by,
  ...(row.deleted ? { deleted: true as const } : {}),
  ...(row.deleted && row.delete_sig ? { deleteSig: row.delete_sig } : {}),
  ...(row.deleted && row.delete_hsig ? { deleteHsig: row.delete_hsig } : {}),
  recipients: recipientsOf(row.recipients),
});

const readRoster = (db: OwnerDbReader): SavedValuesRosterEntry[] =>
  db
    .all<{ seq: number; entry: string }>("SELECT seq, entry FROM saved_value_roster ORDER BY seq")
    .flatMap((row) => {
      try {
        return [JSON.parse(row.entry) as SavedValuesRosterEntry];
      } catch {
        return [];
      }
    });

/**
 * Who is on the list now, with the keys each one is listed under, folded from the stored entries.
 * Every entry was checked (signatures and order) when it was appended, so this only replays them.
 * `classicalReplaced` / `hybridReplaced`: the key history holds more than one key of that kind
 * for the id (listed again under a new key, before or after a reset). A device's first hybrid key,
 * added beside an unchanged X25519 key, replaces nothing.
 */
type ListedKeys = {
  deviceId: string;
  sealKey: string;
  hybridSealKey?: string;
  hybridSignKey?: string;
  classicalReplaced: boolean;
  hybridReplaced: boolean;
};

const readListedKeys = (db: OwnerDbReader): Map<string, ListedKeys> | null => {
  const rows = db.all<{ entry: string }>("SELECT entry FROM saved_value_roster ORDER BY seq");
  if (rows.length === 0) return null;
  const members = new Map<string, SavedValuesMember>();
  for (const row of rows) {
    let entry: SavedValuesRosterEntry;
    try {
      entry = JSON.parse(row.entry) as SavedValuesRosterEntry;
    } catch {
      continue;
    }
    if (entry.op === "remove") members.delete(entry.target);
    else if (entry.device && typeof entry.device.deviceId === "string" && typeof entry.device.sealKey === "string") {
      members.set(entry.device.deviceId, entry.device);
    }
  }
  const keyCounts = new Map<string, number>();
  for (const row of db.all<{ device_id: string; kind: string; n: number }>(
    "SELECT device_id, kind, COUNT(*) AS n FROM saved_value_key_history GROUP BY device_id, kind",
  )) {
    keyCounts.set(`${row.kind}\u0000${row.device_id}`, row.n);
  }
  const listed = new Map<string, ListedKeys>();
  for (const device of members.values()) {
    const hybrid = memberIsHybrid(device);
    listed.set(device.deviceId, {
      deviceId: device.deviceId,
      sealKey: device.sealKey,
      ...(hybrid ? { hybridSealKey: device.hybridSealKey, hybridSignKey: device.hybridSignKey } : {}),
      classicalReplaced: (keyCounts.get(`classical\u0000${device.deviceId}`) ?? 0) > 1,
      hybridReplaced: (keyCounts.get(`hybrid\u0000${device.deviceId}`) ?? 0) > 1,
    });
  }
  return listed;
};

const staleRecipients = (message: string) =>
  new RpcError("CONFLICT", message, { retryable: true, reason: SAVED_VALUES_STALE_RECIPIENTS });

/**
 * Holds a write's seals to the devices on the list now. A write with `basis` must have been sealed
 * for exactly the keys the list and the device cards hold now; otherwise it is turned away
 * (retryable) and the client seals it again from the current list. A write without one (an older
 * client) keeps only the seals that can only be right: to a device on the list whose card holds the
 * key it is listed under, and never to a device whose key of that kind has ever been replaced under
 * the same id, since nothing in such a write says which of its keys it was sealed to. Those devices
 * get the value from a client that sends a basis.
 */
const fenceSealed = (
  ctx: OwnerContext,
  args: SavedValueCalls["savedValues.put"]["args"],
  sealed: Record<string, SavedValueSeal>,
): Record<string, SavedValueSeal> => {
  const listed = readListedKeys(ctx.db);
  if (!listed) {
    if (args.basis !== undefined) throw staleRecipients("Your devices' list changed. Seal it again.");
    return sealed;
  }
  // A write from a device no longer on the list couldn't be checked by the devices that are, so
  // no part of it is kept.
  if (!listed.has(args.updatedBy)) throw staleRecipients("This device isn't on your devices' list now.");
  const cardOf = (deviceId: string) =>
    ctx.db.one<{ public_key: string; hybrid_public_key: string | null }>(
      "SELECT public_key, hybrid_public_key FROM saved_value_devices WHERE device_id = ?",
      deviceId,
    );
  const holds = (deviceId: string, seal: SavedValueSeal, member: ListedKeys): boolean => {
    const hybridSeal = seal.algorithm === SAVED_VALUE_HYBRID_SEAL_ALGORITHM;
    if (hybridSeal && !member.hybridSealKey) return false;
    // The writer too: a delayed write from an installation whose key has since been replaced on
    // its card must not put back a seal to the old key.
    const card = cardOf(deviceId);
    if (!card || card.public_key !== member.sealKey) return false;
    return !hybridSeal || card.hybrid_public_key === member.hybridSealKey;
  };
  if (args.basis !== undefined) {
    const members: ListedKeys[] = [];
    for (const [deviceId, seal] of Object.entries(sealed)) {
      const member = listed.get(deviceId);
      const wantHybrid = !!member && memberIsHybrid(member);
      if (
        !member ||
        (seal.algorithm === SAVED_VALUE_HYBRID_SEAL_ALGORITHM) !== wantHybrid ||
        !holds(deviceId, seal, member)
      ) {
        throw staleRecipients("Your devices changed. Seal it again.");
      }
      members.push(member);
    }
    if (savedValueSealBasis(members) !== args.basis) {
      throw staleRecipients("Your devices' keys changed. Seal it again.");
    }
    return sealed;
  }
  const kept: Record<string, SavedValueSeal> = {};
  for (const [deviceId, seal] of Object.entries(sealed)) {
    const member = listed.get(deviceId);
    if (!member || !holds(deviceId, seal, member)) continue;
    const ambiguous =
      seal.algorithm === SAVED_VALUE_HYBRID_SEAL_ALGORITHM ? member.hybridReplaced : member.classicalReplaced;
    if (ambiguous) continue;
    kept[deviceId] = seal;
  }
  if (Object.keys(kept).length === 0) throw staleRecipients("Your devices changed. Seal it again.");
  return kept;
};

const DECIDED_JOIN_VISIBLE_MS = 5 * 60_000;
const MAX_OPEN_JOINS = 8;

const readJoins = (db: OwnerDbReader, nowOf: () => number): SavedValuesJoin[] => {
  const rows = db.all<{ data: string; expires_at: number }>(
    "SELECT data, expires_at FROM saved_value_joins ORDER BY join_id",
  );
  if (rows.length === 0) return [];
  const now = nowOf();
  return rows.flatMap((row) => {
    try {
      const join = JSON.parse(row.data) as SavedValuesJoin;
      return row.expires_at > now ? [join] : [];
    } catch {
      return [];
    }
  });
};

const readState = (db: OwnerDbReader, nowOf: () => number): SavedValuesState => {
  const records = db
    .all<RecordRow>(
      "SELECT id, updated_at, updated_by, deleted, recipients, NULL AS sealed, delete_sig, delete_hsig FROM saved_value_records ORDER BY id",
    )
    .map(headOf);
  db.memory?.set(RECORD_COUNT_CACHE_KEY, records.length);
  return {
    hybrid: SAVED_VALUES_HYBRID_CAPABILITY,
    fence: SAVED_VALUES_FENCE_CAPABILITY,
    kept: SAVED_VALUES_KEPT_CAPABILITY,
    roster: readRoster(db),
    joins: readJoins(db, nowOf),
    devices: db
      .all<DeviceRow>("SELECT * FROM saved_value_devices ORDER BY device_id")
      .map(deviceOf),
    records,
  };
};

const isSeal = (value: unknown): value is SavedValueSeal => {
  if (!value || typeof value !== "object") return false;
  const seal = value as Record<string, unknown>;
  if (seal.algorithm === SAVED_VALUE_HYBRID_SEAL_ALGORITHM) {
    return (
      typeof seal.encapsulation === "string" &&
      BASE64URL.test(seal.encapsulation) &&
      seal.encapsulation.length === XWING_ENCAPSULATION_CHARS &&
      typeof seal.iv === "string" &&
      BASE64URL.test(seal.iv) &&
      seal.iv.length <= 32 &&
      typeof seal.ciphertext === "string" &&
      BASE64URL.test(seal.ciphertext) &&
      seal.ciphertext.length <= MAX_SEAL_CHARS &&
      Object.keys(seal).length === 4
    );
  }
  return (
    seal.algorithm === SAVED_VALUE_SEAL_ALGORITHM &&
    typeof seal.clientPublicKey === "string" &&
    BASE64URL.test(seal.clientPublicKey) &&
    seal.clientPublicKey.length <= 64 &&
    typeof seal.iv === "string" &&
    BASE64URL.test(seal.iv) &&
    seal.iv.length <= 32 &&
    typeof seal.ciphertext === "string" &&
    BASE64URL.test(seal.ciphertext) &&
    seal.ciphertext.length <= MAX_SEAL_CHARS &&
    Object.keys(seal).length === 4
  );
};

const parseSealed = (value: unknown): Record<string, SavedValueSeal> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RpcError("BAD_REQUEST", "sealed must map recipient ids to seals.");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > SAVED_VALUES_MAX_DEVICES) {
    throw new RpcError("BAD_REQUEST", `sealed needs between 1 and ${SAVED_VALUES_MAX_DEVICES} recipients.`);
  }
  for (const [recipient, seal] of entries) {
    if (!recipient || recipient.length > 128 || !isSeal(seal)) {
      throw new RpcError("BAD_REQUEST", "sealed holds a malformed seal.");
    }
  }
  return value as Record<string, SavedValueSeal>;
};

const dropSealsFor = (ctx: OwnerContext, deviceId: string, only: "all" | "hybrid" | "classical") => {
  const rows = ctx.db.all<RecordRow>(
    "SELECT * FROM saved_value_records WHERE deleted = 0 AND recipients LIKE ?",
    `%${JSON.stringify(deviceId)}%`,
  );
  for (const row of rows) {
    let sealed: Record<string, SavedValueSeal> = {};
    try {
      sealed = row.sealed ? (JSON.parse(row.sealed) as Record<string, SavedValueSeal>) : {};
    } catch {
      sealed = {};
    }
    const held = sealed[deviceId];
    if (only === "hybrid" && held && held.algorithm !== SAVED_VALUE_HYBRID_SEAL_ALGORITHM) continue;
    if (only === "classical" && held && held.algorithm === SAVED_VALUE_HYBRID_SEAL_ALGORITHM) continue;
    delete sealed[deviceId];
    const recipients = (JSON.parse(row.recipients) as string[]).filter((id) => id !== deviceId);
    ctx.db.run(
      "UPDATE saved_value_records SET recipients = ?, sealed = ? WHERE id = ?",
      JSON.stringify(recipients),
      JSON.stringify(sealed),
      row.id,
    );
  }
};

/**
 * After the list starts over with one device, stored records keep only that device's seals, and
 * only those its card says were made to the keys the new list names (a seal of a kind whose key
 * changed is dropped). Every other device is off the list until it is added again, when a device
 * that can open the record seals it to it afresh, or its own kept copy goes back (saved-values-kept.ts,
 * which put them aside before this). Copies already handed out aren't taken back.
 */
const keepSealsOnlyFor = (ctx: OwnerContext, device: SavedValuesMember) => {
  const card = ctx.db.one<{ public_key: string; hybrid_public_key: string | null }>(
    "SELECT public_key, hybrid_public_key FROM saved_value_devices WHERE device_id = ?",
    device.deviceId,
  );
  const classicalHolds = card?.public_key === device.sealKey;
  const hybridHolds = memberIsHybrid(device) && classicalHolds && card?.hybrid_public_key === device.hybridSealKey;
  const rows = ctx.db.all<RecordRow>("SELECT * FROM saved_value_records WHERE deleted = 0");
  for (const row of rows) {
    let sealed: Record<string, SavedValueSeal> = {};
    try {
      sealed = row.sealed ? (JSON.parse(row.sealed) as Record<string, SavedValueSeal>) : {};
    } catch {
      sealed = {};
    }
    const own = sealed[device.deviceId];
    const keep =
      own && (own.algorithm === SAVED_VALUE_HYBRID_SEAL_ALGORITHM ? hybridHolds : classicalHolds)
        ? { [device.deviceId]: own }
        : {};
    const recipients = Object.keys(keep);
    if (recipients.length === recipientsOf(row.recipients).length && Object.keys(sealed).length === recipients.length) continue;
    ctx.db.run(
      "UPDATE saved_value_records SET recipients = ?, sealed = ? WHERE id = ?",
      JSON.stringify(recipients),
      JSON.stringify(keep),
      row.id,
    );
  }
};

const log = (event: string, data: Record<string, unknown>): void => console.log(JSON.stringify({ event, ...data }));

const atomically = <T>(ctx: OwnerContext, fn: () => T): T => (ctx.db.transaction ? ctx.db.transaction(fn) : fn());

/** On its own: the change to the list or card stands even if this can't be done now, and the copies stay kept. */
const giveBack = (ctx: OwnerContext) => {
  try {
    const returned = atomically(ctx, () => returnKeptCopies(ctx));
    if (returned > 0) log("saved_values_copies_returned", { copies: returned });
  } catch (error) {
    log("saved_values_copies_return_failed", { message: error instanceof Error ? error.message : String(error) });
  }
};

const putDevice = (
  ctx: OwnerContext,
  args: SavedValueCalls["savedValues.putDevice"]["args"],
): SavedValueDevice => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "savedValues.putDevice", { count: 30, windowMs: 60 * 60_000 },
    "Too many device key changes. Please wait a moment.");
  if (!BASE64URL.test(args.publicKey) || args.publicKey.length !== 43) {
    throw new RpcError("BAD_REQUEST", "publicKey must be a raw X25519 key, base64url.");
  }
  const hybridPublicKey = args.hybridPublicKey ?? null;
  if (hybridPublicKey !== null && (!BASE64URL.test(hybridPublicKey) || hybridPublicKey.length !== XWING_PUBLIC_KEY_CHARS)) {
    throw new RpcError("BAD_REQUEST", "hybridPublicKey must be a raw X-Wing key, base64url.");
  }
  const known = ctx.db.one<{ public_key: string; hybrid_public_key: string | null }>(
    "SELECT public_key, hybrid_public_key FROM saved_value_devices WHERE device_id = ?",
    args.deviceId,
  );
  if (known?.hybrid_public_key && hybridPublicKey === null) {
    throw new RpcError("FORBIDDEN", "This device has a post-quantum key, so it can't go back to one without it.");
  }
  // Each kind of seal goes with its own key: a new X25519 key drops the X25519 seals, a new X-Wing
  // key the X-Wing ones, and a seal to a key that didn't change stays.
  if (known && known.public_key !== args.publicKey) dropSealsFor(ctx, args.deviceId, "classical");
  if (known?.hybrid_public_key && known.hybrid_public_key !== hybridPublicKey) dropSealsFor(ctx, args.deviceId, "hybrid");
  const existing = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM saved_value_devices WHERE device_id != ?", args.deviceId);
  if ((existing?.n ?? 0) >= SAVED_VALUES_MAX_DEVICES) {
    ctx.db.run(
      "DELETE FROM saved_value_devices WHERE device_id = (SELECT device_id FROM saved_value_devices ORDER BY updated_at LIMIT 1)",
    );
  }
  const name = args.name?.slice(0, 120) ?? null;
  ctx.db.run(
    `INSERT INTO saved_value_devices (device_id, kind, public_key, hybrid_public_key, name, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (device_id) DO UPDATE SET kind = excluded.kind, public_key = excluded.public_key,
       hybrid_public_key = excluded.hybrid_public_key, name = excluded.name, updated_at = excluded.updated_at`,
    args.deviceId,
    args.kind,
    args.publicKey,
    hybridPublicKey,
    name,
    ctx.now,
  );
  if (known?.public_key !== args.publicKey || (known.hybrid_public_key ?? null) !== hybridPublicKey) giveBack(ctx);
  return {
    deviceId: args.deviceId,
    kind: args.kind,
    publicKey: args.publicKey,
    ...(hybridPublicKey ? { hybridPublicKey } : {}),
    ...(name ? { name } : {}),
    updatedAt: ctx.now,
  };
};

const RECORD_COUNT_CACHE_KEY = "savedValues.recordCount";

const readRecordCount = (db: OwnerContext["db"]): number => {
  const cached = db.memory?.get(RECORD_COUNT_CACHE_KEY);
  if (typeof cached === "number") return cached;
  const count = db.one<{ n: number }>("SELECT COUNT(*) AS n FROM saved_value_records")?.n ?? 0;
  db.memory?.set(RECORD_COUNT_CACHE_KEY, count);
  return count;
};

const putRecord = (
  ctx: OwnerContext,
  args: SavedValueCalls["savedValues.put"]["args"],
): SavedValueCalls["savedValues.put"]["result"] => {
  if (args.deleted) {
    const listed = checkRoster(readRoster(ctx.db));
    if (
      !listed.ok ||
      !deletionValid({
        id: args.id,
        updatedAt: args.updatedAt,
        by: args.updatedBy,
        sig: args.deleteSig,
        hsig: args.deleteHsig,
        roster: listed.roster,
      })
    ) {
      throw new RpcError("FORBIDDEN", "A deletion must be signed by a device on the list.");
    }
  }
  if (args.deleted && args.basis !== undefined) throw new RpcError("BAD_REQUEST", "A deletion carries no seals.");
  const sealed = args.deleted ? null : fenceSealed(ctx, args, parseSealed(args.sealed));
  const recipients = sealed ? Object.keys(sealed).sort() : [];
  const current = ctx.db.one<RecordRow>(
    "SELECT id, updated_at, updated_by, deleted, recipients, NULL AS sealed, delete_sig, delete_hsig FROM saved_value_records WHERE id = ?",
    args.id,
  );
  if (current) {
    const held = headOf(current);
    const newer = args.updatedAt > current.updated_at;
    const widened =
      args.updatedAt === current.updated_at &&
      !current.deleted &&
      !args.deleted &&
      held.recipients.every((id) => recipients.includes(id)) &&
      recipients.length > held.recipients.length;
    if (!newer && !widened) return { accepted: false, head: held };
  }
  // Only a write counts: an older client re-offering a record it can't widen (a seal to a device
  // whose key changed is dropped above) gets "not newer" every pass and must not use up the limit.
  enforceOwnerRateLimit(ctx.db, ctx.now, "savedValues.put", { count: 600, windowMs: 60 * 60_000 },
    "Too many saved value changes. Please wait a moment.");
  if (!current) {
    if (readRecordCount(ctx.db) >= SAVED_VALUES_MAX_RECORDS) {
      throw new RpcError("CONFLICT", `At most ${SAVED_VALUES_MAX_RECORDS} saved values sync.`, { retryable: false });
    }
  }
  const deleteSig = args.deleted ? args.deleteSig ?? null : null;
  const deleteHsig = args.deleted ? args.deleteHsig ?? null : null;
  // A deletion and the kept copies it erases go together, or not at all.
  atomically(ctx, () => {
    ctx.db.run(
      `INSERT INTO saved_value_records (id, updated_at, updated_by, deleted, recipients, sealed, delete_sig, delete_hsig)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at, updated_by = excluded.updated_by,
         deleted = excluded.deleted, recipients = excluded.recipients, sealed = excluded.sealed,
         delete_sig = excluded.delete_sig, delete_hsig = excluded.delete_hsig`,
      args.id,
      args.updatedAt,
      args.updatedBy,
      args.deleted ? 1 : 0,
      JSON.stringify(recipients),
      sealed ? JSON.stringify(sealed) : null,
      deleteSig,
      deleteHsig,
    );
    if (args.deleted) {
      eraseKeptCopiesOf(ctx, { id: args.id, updatedAt: args.updatedAt, by: args.updatedBy, sig: args.deleteSig, hsig: args.deleteHsig });
    }
  });
  if (!current && ctx.db.memory) {
    const cached = ctx.db.memory.get(RECORD_COUNT_CACHE_KEY);
    if (typeof cached === "number") ctx.db.memory.set(RECORD_COUNT_CACHE_KEY, cached + 1);
  }
  return {
    accepted: true,
    head: {
      id: args.id,
      updatedAt: args.updatedAt,
      updatedBy: args.updatedBy,
      ...(args.deleted ? { deleted: true as const } : {}),
      ...(args.deleted && deleteSig ? { deleteSig } : {}),
      ...(args.deleted && deleteHsig ? { deleteHsig } : {}),
      recipients,
    },
  };
};

// Indexed PK point lookups read 1 row per id (avoiding SQLite's ephemeral IN-list B-tree doubling rowsRead);
// deduplicate repeated ids in JS.
const getRecords = (ctx: OwnerContext, ids: readonly string[]): SavedValueRecord[] => {
  if (ids.length === 0) return [];
  const cache = new Map<string, SavedValueRecord | null>();
  return ids.flatMap((id) => {
    let record = cache.get(id);
    if (record === undefined) {
      const row = ctx.db.one<RecordRow>("SELECT * FROM saved_value_records WHERE id = ?", id);
      if (!row) {
        cache.set(id, null);
        return [];
      }
      let sealed: Record<string, SavedValueSeal> | undefined;
      try {
        sealed = row.sealed ? (JSON.parse(row.sealed) as Record<string, SavedValueSeal>) : undefined;
      } catch {
        sealed = undefined;
      }
      record = { ...headOf(row), ...(sealed ? { sealed } : {}) };
      cache.set(id, record);
    }
    return record ? [record] : [];
  });
};

const parseEntry = (value: unknown): SavedValuesRosterEntry => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RpcError("BAD_REQUEST", "entry must be a list entry.");
  }
  return value as SavedValuesRosterEntry;
};

const writeEntry = (ctx: OwnerContext, entry: SavedValuesRosterEntry) => {
  ctx.db.run("INSERT INTO saved_value_roster (seq, entry) VALUES (?, ?)", entry.seq, JSON.stringify(entry));
  if (entry.op === "found" || entry.op === "add") {
    const remember = (kind: "classical" | "hybrid", key: string) =>
      ctx.db.run(
        "INSERT OR IGNORE INTO saved_value_key_history (device_id, kind, key) VALUES (?, ?, ?)",
        entry.device.deviceId,
        kind,
        key,
      );
    remember("classical", entry.device.sealKey);
    if (memberIsHybrid(entry.device)) remember("hybrid", entry.device.hybridSealKey);
  }
};

/**
 * After an entry: a removed device loses every seal; a device listed under a key of some kind other
 * than the one it was listed under before, or than its card holds, loses its seals of that kind
 * (whatever wrote them, they weren't made to the key the list names now).
 */
const afterEntry = (ctx: OwnerContext, entry: SavedValuesRosterEntry, before: ListedKeys | undefined) => {
  if (entry.op === "remove") {
    dropSealsFor(ctx, entry.target, "all");
    ctx.db.run("DELETE FROM saved_value_devices WHERE device_id = ?", entry.target);
  } else if (entry.op === "add") {
    const device = entry.device;
    const card = ctx.db.one<{ public_key: string; hybrid_public_key: string | null }>(
      "SELECT public_key, hybrid_public_key FROM saved_value_devices WHERE device_id = ?",
      device.deviceId,
    );
    const hybridKey = memberIsHybrid(device) ? device.hybridSealKey : undefined;
    if ((before && before.sealKey !== device.sealKey) || (card && card.public_key !== device.sealKey)) {
      dropSealsFor(ctx, device.deviceId, "classical");
    }
    if (
      (before?.hybridSealKey && before.hybridSealKey !== hybridKey) ||
      (card?.hybrid_public_key && card.hybrid_public_key !== hybridKey)
    ) {
      dropSealsFor(ctx, device.deviceId, "hybrid");
    }
  }
};

const rosterAppend = (ctx: OwnerContext, raw: unknown): { seq: number } => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "savedValues.roster", { count: 60, windowMs: 60 * 60_000 },
    "Too many changes to your devices. Please wait a moment.");
  const entry = parseEntry(raw);
  if (entry.op === "found") {
    const id = rosterEntryHash(entry);
    if (id === currentListId(ctx.db)) return { seq: 0 };
    refuseEarlierList(ctx, id);
  }
  const entries = readRoster(ctx.db);
  if (entries.length >= SAVED_VALUES_MAX_ROSTER_ENTRIES) {
    throw new RpcError("CONFLICT", "Your devices' list is full.", { retryable: false });
  }
  if (entry.seq !== entries.length) {
    throw new RpcError("CONFLICT", "The list changed; read it again.", { retryable: true });
  }
  const checked = checkRoster([...entries, entry]);
  if (!checked.ok) {
    throw new RpcError("BAD_REQUEST", `That entry doesn't fit the list (${checked.detail ?? checked.reason}).`);
  }
  const before =
    entry.op === "add" ? readListedKeys(ctx.db)?.get(entry.device.deviceId) : undefined;
  atomically(ctx, () => {
    // A first list where there is none, yet copies are kept: "Delete data" ran on a server that
    // didn't know them. They were meant to go with the rest. A list that is replaced goes through
    // rosterReset and keeps them.
    if (entry.op === "found") purgeKept(ctx);
    writeEntry(ctx, entry);
    afterEntry(ctx, entry, before);
  });
  if (entry.op === "add") giveBack(ctx);
  return { seq: entry.seq };
};

const rosterReset = (ctx: OwnerContext, raw: unknown): { seq: number } => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "savedValues.startOver", { count: 60, windowMs: 60 * 60_000 },
    "Too many changes to your devices. Please wait a moment.");
  const entry = parseEntry(raw);
  if (entry.op !== "found" || !checkRoster([entry]).ok) {
    throw new RpcError("BAD_REQUEST", "A new list starts with one device, signed by itself.");
  }
  const id = rosterEntryHash(entry);
  // The list this entry started is the one in use: it arrived before, and may have grown since.
  if (id === currentListId(ctx.db)) return { seq: 0 };
  refuseEarlierList(ctx, id);
  pointToListedDevice(ctx, entry, listedNow(ctx.db));
  enforceOwnerRateLimit(ctx.db, ctx.now, "savedValues.rosterReset", { count: 5, windowMs: 24 * 60 * 60_000 },
    "Your devices' list was started over too often today.");
  // All of it or none: the old list goes only once its copies are put aside.
  const kept = atomically(ctx, () => {
    rememberLists(ctx);
    const copies = keepCopies(ctx, entry.device);
    ctx.db.run("DELETE FROM saved_value_roster");
    ctx.db.run("DELETE FROM saved_value_joins");
    writeEntry(ctx, entry);
    keepSealsOnlyFor(ctx, entry.device);
    noteListStarted(ctx);
    return copies;
  });
  log("saved_values_started_over", { kept });
  giveBack(ctx);
  return { seq: 0 };
};

const loadJoin = (ctx: OwnerContext, joinId: string): SavedValuesJoin => {
  const row = ctx.db.one<{ data: string; expires_at: number }>(
    "SELECT data, expires_at FROM saved_value_joins WHERE join_id = ?",
    joinId,
  );
  if (!row || row.expires_at <= ctx.now) throw new RpcError("NOT_FOUND", "That request to join has ended.");
  return JSON.parse(row.data) as SavedValuesJoin;
};

const saveJoin = (ctx: OwnerContext, join: SavedValuesJoin, expiresAt = join.expiresAt) => {
  ctx.db.run(
    `INSERT INTO saved_value_joins (join_id, data, expires_at) VALUES (?, ?, ?)
     ON CONFLICT (join_id) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`,
    join.joinId,
    JSON.stringify(join),
    expiresAt,
  );
  return join;
};

const NONCE = /^[A-Za-z0-9_-]{43}$/;

const joinStart = (
  ctx: OwnerContext,
  args: { joinId: string; device: unknown; commit: string },
): SavedValuesJoin => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "savedValues.join", { count: 30, windowMs: 60 * 60_000 },
    "Too many requests to add a device. Please wait a moment.");
  ctx.db.run("DELETE FROM saved_value_joins WHERE expires_at <= ?", ctx.now);
  const device = args.device as SavedValuesMember;
  if (
    !device ||
    typeof device.deviceId !== "string" ||
    (device.kind !== "computer" && device.kind !== "phone") ||
    typeof device.name !== "string" ||
    !BASE64URL.test(device.signKey ?? "") ||
    !BASE64URL.test(device.sealKey ?? "") ||
    !memberKeysValid(device) ||
    !/^[0-9a-f]{64}$/.test(args.commit)
  ) {
    throw new RpcError("BAD_REQUEST", "A request to join needs the device's keys and a commitment.");
  }
  const liveJoins = readJoins(ctx.db, () => ctx.now);
  let openCount = 0;
  for (const join of liveJoins) {
    if (join.device.deviceId === device.deviceId) {
      ctx.db.run("DELETE FROM saved_value_joins WHERE join_id = ?", join.joinId);
    } else if (join.state === "open") {
      openCount += 1;
    }
  }
  if (openCount >= MAX_OPEN_JOINS) {
    throw new RpcError("RATE_LIMITED", "Too many devices are waiting to be added.");
  }
  return saveJoin(ctx, {
    joinId: args.joinId,
    device: {
      deviceId: device.deviceId,
      kind: device.kind,
      name: device.name.slice(0, 120),
      signKey: device.signKey,
      sealKey: device.sealKey,
      ...(device.hybridSignKey && device.hybridSealKey
        ? { hybridSignKey: device.hybridSignKey, hybridSealKey: device.hybridSealKey }
        : {}),
    },
    commit: args.commit,
    createdAt: ctx.now,
    expiresAt: ctx.now + SAVED_VALUES_JOIN_TTL_MS,
    state: "open",
  });
};

const listedDevice = (ctx: OwnerContext, deviceId: string) => {
  const checked = checkRoster(readRoster(ctx.db));
  const member = checked.ok ? checked.roster.members.get(deviceId) : undefined;
  if (!member) throw new RpcError("FORBIDDEN", "Only a device on the list can do that.");
  return member;
};

const joinAnswer = (
  ctx: OwnerContext,
  args: { joinId: string; by: string; listedNonce: string; pin: { genesis: string; seq: number; hash: string } },
): SavedValuesJoin => {
  const join = loadJoin(ctx, args.joinId);
  const member = listedDevice(ctx, args.by);
  if (!NONCE.test(args.listedNonce)) throw new RpcError("BAD_REQUEST", "listedNonce must be 32 random bytes.");
  if (join.state !== "open" || join.listedNonce) return join;
  return saveJoin(ctx, {
    ...join,
    expiresAt: ctx.now + SAVED_VALUES_JOIN_TTL_MS,
    answeredBy: args.by,
    answeredByName: member.name,
    listedNonce: args.listedNonce,
    pin: { genesis: args.pin.genesis, seq: args.pin.seq, hash: args.pin.hash },
  });
};

const joinReveal = (ctx: OwnerContext, args: { joinId: string; joinerNonce: string }): SavedValuesJoin => {
  const join = loadJoin(ctx, args.joinId);
  if (!join.listedNonce) throw new RpcError("CONFLICT", "No device on the list has answered yet.", { retryable: true });
  if (join.joinerNonce) return join;
  if (!NONCE.test(args.joinerNonce) || joinCommit(args.joinerNonce) !== join.commit) {
    throw new RpcError("BAD_REQUEST", "That number doesn't match the request.");
  }
  return saveJoin(ctx, { ...join, joinerNonce: args.joinerNonce });
};

const joinDecide = (
  ctx: OwnerContext,
  args: { joinId: string; by: string; state: "allowed" | "declined" },
): SavedValuesJoin => {
  const join = loadJoin(ctx, args.joinId);
  listedDevice(ctx, args.by);
  if (join.state !== "open" || (join.answeredBy && join.answeredBy !== args.by)) return join;
  return saveJoin(ctx, { ...join, state: args.state, decidedBy: args.by }, ctx.now + DECIDED_JOIN_VISIBLE_MS);
};

const releaseParser = object({
  releaseId: string({ min: 1, max: 128 }),
  service: string({ min: 1, max: 240 }),
  account: optional(string({ max: 240 })),
  purpose: string({ min: 1, max: 2_000 }),
  fields: json({ maxBytes: 16 * 1024 }),
  recipientKey: json({ maxBytes: 4096 }),
  conversationId: optional(string({ max: 512 })),
  threadId: optional(string({ max: 512 })),
  taskName: optional(string({ max: 240 })),
});

const release = async (ctx: OwnerContext, raw: unknown): Promise<SavedValueReleaseResult> => {
  const request = releaseParser(raw, "args") as unknown as SavedValueReleaseRequest;
  const holders = new Set(
    ctx.db
      .all<{ device_id: string }>("SELECT device_id FROM saved_value_devices WHERE kind = 'computer'")
      .map((row) => row.device_id),
  );
  const computers = (await ctx.host.deviceDestinations())
    .filter((device) => device.online && holders.has(device.deviceId))
    .sort((left, right) => Number(right.brainHome === true) - Number(left.brainHome === true) ||
      (right.lastSeenAt ?? 0) - (left.lastSeenAt ?? 0));
  if (computers.length === 0) {
    return { found: false, savedHere: [], reason: holders.size === 0 ? "sync_off" : "no_computer" };
  }
  let missed: SavedValueReleaseResult | null = null;
  for (const computer of computers) {
    const answer = await ctx.host.relayDeviceRequest({
      deviceId: computer.deviceId,
      method: "savedValues.release",
      params: request as unknown as Record<string, unknown>,
    });
    if (!answer.ok) continue;
    const value = answer.value as SavedValueReleaseResult | null;
    if (value && value.found === true) return { ...value, deviceId: computer.deviceId };
    if (value && value.found === false) missed ??= value;
  }
  return missed ?? { found: false, savedHere: [], reason: "no_computer" };
};

export const savedValuesDomain = {
  name: "savedValues",
  migrations: [SAVED_VALUES_MIGRATION, SAVED_VALUES_HYBRID_MIGRATION, SAVED_VALUES_KEY_HISTORY_MIGRATION, SAVED_VALUES_KEPT_MIGRATION],
  views: {
    "savedValues.state": {
      parse: object({}),
      clock: true,
      tables: ["saved_value_roster", "saved_value_joins", "saved_value_devices", "saved_value_records"],
      read: (ctx) => readState(ctx.db, () => ctx.now),
    },
  },
  calls: {
    "savedValues.putDevice": {
      scope: "owner",
      parse: object({
        deviceId: ID,
        kind: literal(...SAVED_VALUE_DEVICE_KINDS),
        publicKey: string({ min: 1, max: 64 }),
        hybridPublicKey: optional(string({ min: XWING_PUBLIC_KEY_CHARS, max: XWING_PUBLIC_KEY_CHARS })),
        name: optional(string({ max: 240 })),
      }),
      handler: putDevice,
    },
    "savedValues.removeDevice": {
      scope: "owner",
      parse: object({ deviceId: ID }),
      handler: (ctx, args) => {
        const held = ctx.db.one("SELECT device_id FROM saved_value_devices WHERE device_id = ?", args.deviceId);
        ctx.db.run("DELETE FROM saved_value_devices WHERE device_id = ?", args.deviceId);
        return { removed: held !== null };
      },
    },
    "savedValues.get": {
      scope: "owner",
      parse: object({ ids: array(ID, { max: 100 }) }),
      handler: (ctx, args) => ({ records: getRecords(ctx, args.ids) }),
    },
    "savedValues.put": {
      scope: "owner",
      maxBodyBytes: (MAX_SEAL_CHARS + 2048) * SAVED_VALUES_MAX_DEVICES + 8192,
      parse: object({
        id: ID,
        updatedAt: number({ int: true, min: 1 }),
        updatedBy: ID,
        deleted: optional(literal(true)),
        deleteSig: optional(string({ max: 128 })),
        deleteHsig: optional(string({ min: HYBRID_SIGNATURE_CHARS, max: HYBRID_SIGNATURE_CHARS })),
        sealed: optional(json({ maxBytes: (MAX_SEAL_CHARS + 2048) * SAVED_VALUES_MAX_DEVICES })),
        basis: optional(string({ min: 64, max: 64 })),
      }) as never,
      handler: putRecord,
    },
    "savedValues.rosterAppend": {
      scope: "owner",
      maxBodyBytes: 16 * 1024,
      parse: object({ entry: json({ maxBytes: 12 * 1024 }) }) as never,
      handler: (ctx, args: { entry: unknown }) => rosterAppend(ctx, args.entry),
    },
    "savedValues.rosterReset": {
      scope: "owner",
      maxBodyBytes: 16 * 1024,
      parse: object({ entry: json({ maxBytes: 12 * 1024 }) }) as never,
      handler: (ctx, args: { entry: unknown }) => rosterReset(ctx, args.entry),
    },
    "savedValues.joinStart": {
      scope: "owner",
      parse: object({ joinId: ID, device: json({ maxBytes: 8192 }), commit: string({ min: 64, max: 64 }) }) as never,
      handler: joinStart as never,
    },
    "savedValues.joinAnswer": {
      scope: "owner",
      parse: object({
        joinId: ID,
        by: ID,
        listedNonce: string({ min: 1, max: 64 }),
        pin: object({
          genesis: string({ min: 64, max: 64 }),
          seq: number({ int: true, min: 0 }),
          hash: string({ min: 64, max: 64 }),
        }),
      }),
      handler: joinAnswer,
    },
    "savedValues.joinReveal": {
      scope: "owner",
      parse: object({ joinId: ID, joinerNonce: string({ min: 1, max: 64 }) }),
      handler: joinReveal,
    },
    "savedValues.joinDecide": {
      scope: "owner",
      parse: object({ joinId: ID, by: ID, state: literal("allowed", "declined") }),
      handler: joinDecide,
    },
    "savedValues.joinCancel": {
      scope: "owner",
      parse: object({ joinId: ID }),
      handler: (ctx, args) => {
        const held = ctx.db.one("SELECT join_id FROM saved_value_joins WHERE join_id = ?", args.joinId);
        ctx.db.run("DELETE FROM saved_value_joins WHERE join_id = ?", args.joinId);
        return { canceled: held !== null };
      },
    },
  },
  jobs: {
    [SAVED_VALUES_KEPT_JOB]: { run: expireKept },
  },
  internal: {
    "savedValues.release": (ctx, args) =>
      Effect.runPromise(
        Effect.tryPromise({ try: () => release(ctx, args), catch: (error) => error }).pipe(
          Effect.timeoutOrElse({
            duration: 45_000,
            orElse: () => Effect.succeed<SavedValueReleaseResult>({ found: false, savedHere: [], reason: "no_computer" }),
          }),
        ),
      ).catch((error) => {
        throw new RpcError("UNAVAILABLE", error instanceof Error ? error.message : RELEASE_TIMEOUT_NOTE, { retryable: true });
      }),
  },
  purge: (ctx) => {
    rememberLists(ctx);
    ctx.db.run("DELETE FROM saved_value_records");
    ctx.db.run("DELETE FROM saved_value_devices");
    ctx.db.run("DELETE FROM saved_value_roster");
    ctx.db.run("DELETE FROM saved_value_joins");
    forgetKeyHistory(ctx);
    forgetPresses(ctx);
    purgeKept(ctx);
    ctx.db.memory?.delete(RECORD_COUNT_CACHE_KEY);
    return { pending: false };
  },
} satisfies OwnerDomain;
