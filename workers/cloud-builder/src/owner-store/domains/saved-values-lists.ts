import type { SavedValuesMember, SavedValuesRosterEntry } from "@stella/contracts/saved-values-trust";
import { rosterEntryHash } from "@stella/contracts/saved-values-trust";
import { SAVED_VALUES_STILL_ELSEWHERE } from "@stella/contracts/backend/saved-values";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDbReader } from "../registry.js";

/**
 * A devices' list is used once. What names a list is the hash of its first entry, and that of every
 * list replaced here stays in the key history table under a kind of its own, without a device id.
 * "Delete data" keeps these hashes: they say nothing about anyone, and a list it removed is over too.
 */
const LIST_KIND = "list";

const firstEntryHash = (row: { entry: string } | null | undefined): string | null => {
  if (!row) return null;
  try {
    return rosterEntryHash(JSON.parse(row.entry) as SavedValuesRosterEntry);
  } catch {
    return null;
  }
};

export const currentListId = (db: OwnerDbReader): string | null =>
  firstEntryHash(db.one<{ entry: string }>("SELECT entry FROM saved_value_roster WHERE seq = 0"));

/** Notes the current list and every kept one as used. Before any of them is dropped or replaced. */
export const rememberLists = (ctx: OwnerContext): void => {
  const ids = [
    currentListId(ctx.db),
    ...ctx.db
      .all<{ entry: string }>("SELECT entry FROM saved_value_kept_entries WHERE seq = 0")
      .map(firstEntryHash),
  ];
  for (const id of ids) {
    if (!id) continue;
    ctx.db.run("INSERT OR IGNORE INTO saved_value_key_history (device_id, kind, key) VALUES ('', ?, ?)", LIST_KIND, id);
  }
};

export const forgetKeyHistory = (ctx: OwnerContext): void => {
  ctx.db.run("DELETE FROM saved_value_key_history WHERE kind != ?", LIST_KIND);
};

/** Turns away a first entry that already started an earlier list of this account. */
export const refuseEarlierList = (ctx: OwnerContext, id: string): void => {
  const used =
    ctx.db.one("SELECT key FROM saved_value_key_history WHERE device_id = '' AND kind = ? AND key = ?", LIST_KIND, id) ??
    ctx.db
      .all<{ entry: string }>("SELECT entry FROM saved_value_kept_entries WHERE seq = 0")
      .find((row) => firstEntryHash(row) === id);
  if (used) {
    throw new RpcError("CONFLICT", "Your devices' list was replaced. Ask again to be added to the new one.", { retryable: false });
  }
};

const PRESS_SCOPE = "savedValues.startOver:";
const STARTED_SCOPE = "savedValues.listStarted";
const JUST_STARTED_MS = 2 * 60_000;
const PRESS_AGAIN_MS = 10 * 60_000;
const MAX_PRESSES = 200;
const SEEN_LATELY_MS = 2 * 24 * 60 * 60_000;
const MAX_NAME_CHARS = 40;

/** Phones in use show the message as it is unless it holds one of these, which they take for another failure. */
const TAKEN_FOR_ANOTHER_FAILURE =
  /usage|429|too many|unauthorized|401|session|network|fetch|failed to connect|endpoint|unexpected|json|must be|exceeds/i;

/** Letters, digits and the few marks device names have; nothing that breaks a line or turns the text around. */
const plainName = (name: string): string => {
  const plain = name
    .normalize("NFC")
    .replace(/(?:[^\p{L}\p{M}\p{N}'’()&+_.-]|(?<!\p{N})\.|\.(?!\p{N}))+/gu, " ")
    .trim();
  const chars = [...plain];
  return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS - 1).join("").trim()}…` : plain;
};

const stillOn = (other: SavedValuesMember, here: SavedValuesMember): string => {
  const noun = (kind: SavedValuesMember["kind"]) => (kind === "phone" ? "phone" : "computer");
  const sentence = (name: string) =>
    `Your logins are still on ${name}. Allow this ${noun(here.kind)} there to keep them. To start over anyway, press again.`;
  const name = plainName(other.name);
  const named = sentence(name);
  return /[\p{L}\p{N}]/u.test(name) && !TAKEN_FOR_ANOTHER_FAILURE.test(named)
    ? named
    : sentence(`your ${other.kind === here.kind ? "other " : ""}${noun(other.kind)}`);
};

/**
 * Start over on a device that isn't on the list, while another one that is was seen lately and can
 * let it in: the first press says so, and the next one within ten minutes goes through. The press is
 * noted beside the rate limits, by device and list, so it outlives a restart and doesn't count for a
 * list another device started in the meantime: of two at the same moment, the second is told.
 */
export const pointToListedDevice = (
  ctx: OwnerContext,
  entry: SavedValuesRosterEntry & { op: "found" },
  members: ReadonlyMap<string, SavedValuesMember>,
): void => {
  const here = entry.device;
  if (members.has(here.deviceId)) return;
  const cards = new Map(
    ctx.db
      .all<{ device_id: string; public_key: string; updated_at: number }>(
        "SELECT device_id, public_key, updated_at FROM saved_value_devices",
      )
      .map((card) => [card.device_id, card]),
  );
  // Its card is still under a key it no longer has: it lost its keys, and an app that says so has made
  // new ones by now and doesn't offer Start over a second time.
  const own = cards.get(here.deviceId);
  if (own && own.public_key !== here.sealKey) return;
  const started = ctx.db.one<{ window_start: number }>(
    "SELECT window_start FROM owner_rate_limits WHERE scope = ?",
    STARTED_SCOPE,
  )?.window_start;
  // A list just started may not have its first device's card yet.
  const justStarted = started !== undefined && ctx.now - started < JUST_STARTED_MS;
  const seen = (device: SavedValuesMember) => {
    const card = cards.get(device.deviceId);
    if (!card) return justStarted && members.size === 1 ? started : 0;
    // Under other keys it is an installation that lost those it was listed with: it can't let anyone in.
    return card.public_key === device.sealKey ? card.updated_at : 0;
  };
  // A computer of the same name is most likely this one before it was set up again.
  const other = [...members.values()]
    .filter(
      (device) =>
        ctx.now - seen(device) < SEEN_LATELY_MS &&
        !(device.kind === "computer" && here.kind === "computer" && device.name === here.name),
    )
    .sort((left, right) => seen(right) - seen(left))[0];
  if (!other) return;

  ctx.db.run(
    "DELETE FROM owner_rate_limits WHERE substr(scope, 1, ?) = ? AND window_start <= ?",
    PRESS_SCOPE.length,
    PRESS_SCOPE,
    ctx.now - PRESS_AGAIN_MS,
  );
  const presses = ctx.db.all<{ scope: string }>(
    "SELECT scope FROM owner_rate_limits WHERE substr(scope, 1, ?) = ?",
    PRESS_SCOPE.length,
    PRESS_SCOPE,
  );
  // The same entry again is the same press sent twice, not a second one.
  const from = `:${(currentListId(ctx.db) ?? "").slice(0, 16)}:${here.deviceId}`;
  const press = `${PRESS_SCOPE}${rosterEntryHash(entry).slice(0, 16)}${from}`;
  const again = presses.some(({ scope }) => scope !== press && scope.slice(PRESS_SCOPE.length + 16) === from);
  if (again || presses.length >= MAX_PRESSES) return;
  ctx.db.run("INSERT OR IGNORE INTO owner_rate_limits (scope, window_start, count) VALUES (?, ?, 1)", press, ctx.now);
  throw new RpcError("CONFLICT", stillOn(other, here), { retryable: false, reason: SAVED_VALUES_STILL_ELSEWHERE });
};

export const noteListStarted = (ctx: OwnerContext): void => {
  ctx.db.run(
    `INSERT INTO owner_rate_limits (scope, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT (scope) DO UPDATE SET window_start = excluded.window_start`,
    STARTED_SCOPE,
    ctx.now,
  );
};

export const forgetPresses = (ctx: OwnerContext): void => {
  ctx.db.run(
    "DELETE FROM owner_rate_limits WHERE substr(scope, 1, ?) = ? OR scope = ?",
    PRESS_SCOPE.length,
    PRESS_SCOPE,
    STARTED_SCOPE,
  );
};
