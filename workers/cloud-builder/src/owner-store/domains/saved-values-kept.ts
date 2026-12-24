import type { SavedValueSeal } from "@stella/contracts/saved-values";
import { SAVED_VALUE_HYBRID_SEAL_ALGORITHM } from "@stella/contracts/saved-values";
import {
  deletionValid,
  memberIsHybrid,
  type SavedValuesMember,
  type SavedValuesRoster,
  type SavedValuesRosterEntry,
} from "@stella/contracts/saved-values-trust";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDbReader } from "../registry.js";
import { rememberLists } from "./saved-values-lists.js";

/**
 * The sealed copies a Start over takes off the list, put aside instead of dropped.
 *
 * Every copy stays sealed to the device it was made for. When that device is let in again under the
 * keys it was listed with, its own copies go back into the records, where an app that knows nothing
 * of this finds them like any other. Nobody else gets anything: a copy goes back only as a seal to
 * its own device, so the device that started over, or a new one, never gains one.
 *
 * What ends or holds back a kept copy:
 * - putting it back doesn't use it up. It goes at its end date, with "Delete data" or "Delete account",
 *   or when a device from the list it was kept from deletes that login;
 * - a deletion or a removal counts against it when it was made on the list as it is now, or signed by
 *   a device that was on the list the copy was kept from;
 * - a later Start over leaves it in place. Past the limits below, the next one has to come from a
 *   device on the oldest list still kept.
 *
 * A copy goes back only while the device that signed it is on the list too (same keys): apps check
 * that signature against the current list and skip a copy it doesn't name. Until then it stays kept.
 */
export const SAVED_VALUES_KEPT_MIGRATION = {
  id: "saved-values.4-kept-copies",
  statements: [
    `CREATE TABLE saved_value_kept_lists (
       list INTEGER PRIMARY KEY,
       kept_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       bytes INTEGER NOT NULL
     )`,
    `CREATE TABLE saved_value_kept_entries (
       list INTEGER NOT NULL,
       seq INTEGER NOT NULL,
       entry TEXT NOT NULL,
       PRIMARY KEY (list, seq)
     )`,
    `CREATE TABLE saved_value_kept_copies (
       device_id TEXT NOT NULL,
       list INTEGER NOT NULL,
       id TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       updated_by TEXT NOT NULL,
       seal TEXT NOT NULL,
       PRIMARY KEY (device_id, list, id)
     )`,
    `CREATE TABLE saved_value_carried (
       id TEXT PRIMARY KEY,
       updated_at INTEGER NOT NULL,
       updated_by TEXT NOT NULL,
       deleted INTEGER NOT NULL
     )`,
  ],
};

export const SAVED_VALUES_KEEP_MS = 180 * 24 * 60 * 60_000;
const MAX_KEPT_LISTS = 50;
const MAX_KEPT_BYTES = 256 * 1024 * 1024;

export const SAVED_VALUES_KEPT_JOB = "savedValues.keptExpire";

type RecordRow = {
  id: string;
  updated_at: number;
  updated_by: string;
  deleted: number;
  sealed: string | null;
  delete_sig: string | null;
  delete_hsig: string | null;
};

const seals = (text: string | null): Record<string, SavedValueSeal> => {
  try {
    return text ? (JSON.parse(text) as Record<string, SavedValueSeal>) : {};
  } catch {
    return {};
  }
};

const parseEntries = (rows: readonly { entry: string }[]): SavedValuesRosterEntry[] =>
  rows.flatMap((row) => {
    try {
      return [JSON.parse(row.entry) as SavedValuesRosterEntry];
    } catch {
      return [];
    }
  });

type Removal = { target: string; by: SavedValuesMember | undefined };
type Folded = { members: Map<string, SavedValuesMember>; removals: Removal[]; entries: SavedValuesRosterEntry[] };

/** Every entry was checked (signatures and order) when it was appended, so this only replays them. */
const fold = (entries: SavedValuesRosterEntry[]): Folded => {
  const members = new Map<string, SavedValuesMember>();
  const removals: Removal[] = [];
  for (const entry of entries) {
    if (entry.op === "remove") {
      removals.push({ target: entry.target, by: members.get(entry.by) });
      members.delete(entry.target);
    } else members.set(entry.device.deviceId, entry.device);
  }
  return { members, removals, entries };
};

const asRoster = (members: ReadonlyMap<string, SavedValuesMember>): SavedValuesRoster => ({
  members: members as SavedValuesRoster["members"],
  removed: new Set(),
  head: { genesis: "", seq: 0, hash: "" },
});

/** Listed now under the keys it had then. Post-quantum keys may have been added since, never changed. */
const sameKeys = (then: SavedValuesMember | undefined, now: SavedValuesMember | undefined): boolean =>
  !!then &&
  !!now &&
  then.signKey === now.signKey &&
  then.sealKey === now.sealKey &&
  (!memberIsHybrid(then) ||
    (memberIsHybrid(now) && then.hybridSignKey === now.hybridSignKey && then.hybridSealKey === now.hybridSealKey));

const sealFits = (seal: SavedValueSeal, member: SavedValuesMember): boolean =>
  seal.algorithm !== SAVED_VALUE_HYBRID_SEAL_ALGORITHM || memberIsHybrid(member);

/** Who is on the list now. */
export const listedNow = (db: OwnerDbReader): ReadonlyMap<string, SavedValuesMember> => fold(currentEntries(db)).members;

const currentEntries = (db: OwnerDbReader): SavedValuesRosterEntry[] =>
  parseEntries(db.all<{ entry: string }>("SELECT entry FROM saved_value_roster ORDER BY seq"));

const keptLists = (ctx: OwnerContext): number[] =>
  ctx.db
    .all<{ list: number }>("SELECT list FROM saved_value_kept_lists WHERE expires_at > ? ORDER BY list", ctx.now)
    .map((row) => row.list);

const keptEntries = (db: OwnerDbReader, list: number): SavedValuesRosterEntry[] =>
  parseEntries(db.all<{ entry: string }>("SELECT entry FROM saved_value_kept_entries WHERE list = ? ORDER BY seq", list));

export const expireKept = (ctx: OwnerContext): void => {
  rememberLists(ctx);
  for (const { list } of ctx.db.all<{ list: number }>(
    "SELECT list FROM saved_value_kept_lists WHERE expires_at <= ?",
    ctx.now,
  )) {
    ctx.db.run("DELETE FROM saved_value_kept_copies WHERE list = ?", list);
    ctx.db.run("DELETE FROM saved_value_kept_entries WHERE list = ?", list);
    ctx.db.run("DELETE FROM saved_value_kept_lists WHERE list = ?", list);
  }
  const next = ctx.db.one<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM saved_value_kept_lists")?.at;
  if (next) ctx.jobs.schedule(SAVED_VALUES_KEPT_JOB, next, {}, { id: SAVED_VALUES_KEPT_JOB });
};

export const purgeKept = (ctx: OwnerContext): void => {
  rememberLists(ctx);
  ctx.db.run("DELETE FROM saved_value_kept_copies");
  ctx.db.run("DELETE FROM saved_value_kept_entries");
  ctx.db.run("DELETE FROM saved_value_kept_lists");
  ctx.db.run("DELETE FROM saved_value_carried");
  ctx.jobs.cancel(SAVED_VALUES_KEPT_JOB);
};

/** Before the list is replaced: puts aside what each device on it holds, and notes which records belong to it. */
export const keepCopies = (ctx: OwnerContext, founder: SavedValuesMember): number => {
  expireKept(ctx);
  const old = fold(currentEntries(ctx.db));
  const records = ctx.db.all<{ id: string; updated_at: number; updated_by: string; deleted: number }>(
    "SELECT id, updated_at, updated_by, deleted FROM saved_value_records ORDER BY id",
  );
  const lists = keptLists(ctx);
  const keepUntil = ctx.now + SAVED_VALUES_KEEP_MS;
  const list = (ctx.db.one<{ n: number | null }>("SELECT MAX(list) AS n FROM saved_value_kept_lists")?.n ?? 0) + 1;
  let bytes = 0;
  let copies = 0;
  const still = new Set<number>();
  const version = (deviceId: string, id: string, updatedAt: number) => JSON.stringify([deviceId, id, updatedAt]);
  const already = new Map<string, number[]>();
  for (const copy of ctx.db.all<{ device_id: string; list: number; id: string; updated_at: number }>(
    "SELECT device_id, list, id, updated_at FROM saved_value_kept_copies",
  )) {
    const key = version(copy.device_id, copy.id, copy.updated_at);
    already.set(key, [...(already.get(key) ?? []), copy.list]);
  }
  for (const { id, updated_at: updatedAt, updated_by: updatedBy, deleted } of records) {
    if (deleted) continue;
    const sealed = seals(ctx.db.one<{ sealed: string | null }>("SELECT sealed FROM saved_value_records WHERE id = ?", id)?.sealed ?? null);
    for (const [deviceId, seal] of Object.entries(sealed)) {
      const member = old.members.get(deviceId);
      if (!member || !sealFits(seal, member)) continue;
      const text = JSON.stringify(seal);
      const held = already.get(version(deviceId, id, updatedAt))?.find(
        (from) =>
          ctx.db.one<{ seal: string }>(
            "SELECT seal FROM saved_value_kept_copies WHERE device_id = ? AND list = ? AND id = ?",
            deviceId,
            from,
            id,
          )?.seal === text,
      );
      if (held !== undefined) {
        still.add(held);
        continue;
      }
      ctx.db.run(
        "INSERT INTO saved_value_kept_copies (device_id, list, id, updated_at, updated_by, seal) VALUES (?, ?, ?, ?, ?, ?)",
        deviceId,
        list,
        id,
        updatedAt,
        updatedBy,
        text,
      );
      bytes += text.length + 256;
      copies += 1;
    }
  }
  // The list itself is kept with its copies, and also with none while older copies are: it may hold
  // a removal or a deletion that counts against them.
  if (copies > 0 || (lists.length > 0 && old.entries.length > 0)) {
    for (const entry of old.entries) {
      const text = JSON.stringify(entry);
      ctx.db.run("INSERT INTO saved_value_kept_entries (list, seq, entry) VALUES (?, ?, ?)", list, entry.seq, text);
      bytes += text.length + 64;
    }
    const first = lists[0];
    const later = first === undefined
      ? 0
      : ctx.db.one<{ n: number | null }>("SELECT SUM(bytes) AS n FROM saved_value_kept_lists WHERE list > ?", first)?.n ?? 0;
    if (first !== undefined && (lists.length >= MAX_KEPT_LISTS || later + bytes > MAX_KEPT_BYTES)) {
      if (!sameKeys(fold(keptEntries(ctx.db, first)).members.get(founder.deviceId), founder)) {
        throw new RpcError(
          "CONFLICT",
          "Your saved logins were started over too many times. Start over on a device that had them before, or allow this one from there.",
          { retryable: false },
        );
      }
      ctx.db.run("DELETE FROM saved_value_kept_copies WHERE list = ?", list);
      ctx.db.run("DELETE FROM saved_value_kept_entries WHERE list = ?", list);
      copies = 0;
    } else {
      ctx.db.run(
        "INSERT INTO saved_value_kept_lists (list, kept_at, expires_at, bytes) VALUES (?, ?, ?, ?)",
        list,
        ctx.now,
        keepUntil,
        bytes,
      );
    }
  }
  // Copies that were in use on this list until now start their time again.
  for (const held of still) {
    ctx.db.run("UPDATE saved_value_kept_lists SET expires_at = ? WHERE list = ?", keepUntil, held);
  }
  ctx.db.run("DELETE FROM saved_value_carried");
  ctx.db.run("INSERT INTO saved_value_carried (id, updated_at, updated_by, deleted) SELECT id, updated_at, updated_by, deleted FROM saved_value_records");
  expireKept(ctx);
  return copies;
};

/**
 * A login was deleted: its kept copies go at once from every kept list the signer was on, checked
 * against the keys it had there. Any other kept copy stays for its end date, and so does one newer
 * than the deletion.
 */
export const eraseKeptCopiesOf = (
  ctx: OwnerContext,
  deletion: { id: string; updatedAt: number; by: string; sig: string | undefined; hsig: string | undefined },
): number => {
  let erased = 0;
  for (const list of keptLists(ctx)) {
    const { members } = fold(keptEntries(ctx.db, list));
    if (!deletionValid({ ...deletion, roster: asRoster(members) })) continue;
    let bytes = 0;
    for (const deviceId of members.keys()) {
      const copy = ctx.db.one<{ size: number }>(
        "SELECT LENGTH(seal) AS size FROM saved_value_kept_copies WHERE device_id = ? AND list = ? AND id = ? AND updated_at <= ?",
        deviceId,
        list,
        deletion.id,
        deletion.updatedAt,
      );
      if (!copy) continue;
      ctx.db.run("DELETE FROM saved_value_kept_copies WHERE device_id = ? AND list = ? AND id = ?", deviceId, list, deletion.id);
      bytes += copy.size + 256;
      erased += 1;
    }
    if (bytes > 0) ctx.db.run("UPDATE saved_value_kept_lists SET bytes = MAX(0, bytes - ?) WHERE list = ?", bytes, list);
  }
  return erased;
};

type Candidate = { list: number; deviceId: string; updatedAt: number; updatedBy: string };

/** After the list or a device's card changed: each device on it that has kept copies gets its own back. */
export const returnKeptCopies = (ctx: OwnerContext): number => {
  const lists = keptLists(ctx);
  if (lists.length === 0) return 0;
  const now = fold(currentEntries(ctx.db));
  const kept = lists.map((list) => ({ list, ...fold(keptEntries(ctx.db, list)) }));
  const removedSince = (index: number, deviceId: string): boolean =>
    now.removals.some((removal) => removal.target === deviceId) ||
    kept.slice(index + 1).some((later) =>
      later.removals.some(
        (removal) =>
          removal.target === deviceId &&
          !!removal.by &&
          (sameKeys(kept[index]!.members.get(removal.by.deviceId), removal.by) ||
            sameKeys(removal.by, now.members.get(removal.by.deviceId))),
      ),
    );
  const cardHolds = (member: SavedValuesMember): boolean => {
    const card = ctx.db.one<{ public_key: string; hybrid_public_key: string | null }>(
      "SELECT public_key, hybrid_public_key FROM saved_value_devices WHERE device_id = ?",
      member.deviceId,
    );
    return card?.public_key === member.sealKey && (!memberIsHybrid(member) || card.hybrid_public_key === member.hybridSealKey);
  };

  const byRecord = new Map<string, Candidate[]>();
  kept.forEach((from, index) => {
    for (const member of from.members.values()) {
      const listed = now.members.get(member.deviceId);
      if (!listed || !sameKeys(member, listed) || !cardHolds(listed) || removedSince(index, member.deviceId)) continue;
      for (const copy of ctx.db.all<{ id: string; updated_at: number; updated_by: string }>(
        "SELECT id, updated_at, updated_by FROM saved_value_kept_copies WHERE device_id = ? AND list = ?",
        member.deviceId,
        from.list,
      )) {
        if (!sameKeys(from.members.get(copy.updated_by), now.members.get(copy.updated_by))) continue;
        const candidates = byRecord.get(copy.id) ?? [];
        candidates.push({ list: from.list, deviceId: member.deviceId, updatedAt: copy.updated_at, updatedBy: copy.updated_by });
        byRecord.set(copy.id, candidates);
      }
    }
  });

  const onNow = asRoster(now.members);
  let returned = 0;
  for (const [id, all] of byRecord) {
    const row = ctx.db.one<RecordRow>("SELECT * FROM saved_value_records WHERE id = ?", id);
    if (!row) continue;
    // Written on an earlier list and untouched since: on this one it stands only as far as a device
    // that is here can vouch for it.
    const carried =
      !!ctx.db.one(
        "SELECT id FROM saved_value_carried WHERE id = ? AND updated_at = ? AND updated_by = ? AND deleted = ?",
        id,
        row.updated_at,
        row.updated_by,
        row.deleted,
      );
    const held = seals(row.sealed);
    const deletedFor = (candidate: Candidate): boolean => {
      if (!row.deleted || row.updated_at < candidate.updatedAt) return false;
      if (!carried) return true;
      const deletion = {
        id,
        updatedAt: row.updated_at,
        by: row.updated_by,
        sig: row.delete_sig ?? undefined,
        hsig: row.delete_hsig ?? undefined,
      };
      const from = kept.find((entry) => entry.list === candidate.list)!;
      return deletionValid({ ...deletion, roster: onNow }) || deletionValid({ ...deletion, roster: asRoster(from.members) });
    };
    const stands = !row.deleted && (!carried || (Object.keys(held).length > 0 && now.members.has(row.updated_by)));
    const usable = all.filter((candidate) => !deletedFor(candidate) && !(stands && row.updated_at > candidate.updatedAt));
    if (usable.length === 0) continue;
    const newest = usable.reduce((best, candidate) => (candidate.updatedAt > best.updatedAt ? candidate : best));
    const same = !row.deleted && row.updated_at === newest.updatedAt && row.updated_by === newest.updatedBy;
    if (stands && !same && row.updated_at === newest.updatedAt) continue;
    const sealed: Record<string, SavedValueSeal> = same ? { ...held } : {};
    let added = 0;
    for (const candidate of usable) {
      if (candidate.updatedAt !== newest.updatedAt || candidate.updatedBy !== newest.updatedBy) continue;
      if (sealed[candidate.deviceId]) continue;
      const seal = ctx.db.one<{ seal: string }>(
        "SELECT seal FROM saved_value_kept_copies WHERE device_id = ? AND list = ? AND id = ?",
        candidate.deviceId,
        candidate.list,
        id,
      )?.seal;
      if (!seal) continue;
      sealed[candidate.deviceId] = JSON.parse(seal) as SavedValueSeal;
      added += 1;
    }
    if (added === 0) continue;
    const recipients = JSON.stringify(Object.keys(sealed).sort());
    ctx.db.run(
      `UPDATE saved_value_records SET updated_at = ?, updated_by = ?, deleted = 0, recipients = ?, sealed = ?,
         delete_sig = NULL, delete_hsig = NULL WHERE id = ?`,
      newest.updatedAt,
      newest.updatedBy,
      recipients,
      JSON.stringify(sealed),
      id,
    );
    ctx.db.run("DELETE FROM saved_value_carried WHERE id = ?", id);
    returned += added;
  }
  return returned;
};