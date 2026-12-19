import { deviceKeyHash } from "@stella/contracts/gateway/dpop";
import { TEST_ACCOUNT_EMAIL_SUFFIX, testAccountsEnabled } from "../../auth/config.js";
import { log } from "../../build-session/shared/keys.js";
import { ownerModeEnabled } from "../../selfhost/owner-mode.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain, OwnerPurgeMode } from "../registry.js";
import { patientD1 } from "../../patient-d1.js";

export type FreeComputerState = "granted" | "withheld" | "exempt";
type ComputerKeyKind = "device" | "machine";

export type FreeComputerStanding = {
  eligible: boolean;
};

export const FREE_COMPUTER_MIGRATION = {
  id: "free-computer.1-init",
  statements: [
    `CREATE TABLE free_computer (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       state TEXT NOT NULL,
       via TEXT NOT NULL,
       decided_at INTEGER NOT NULL
     )`,
    `CREATE TABLE free_computer_keys (
       key_hash TEXT PRIMARY KEY,
       seen_at INTEGER NOT NULL
     )`,
  ],
};

export const FREE_COMPUTER_LEGACY_MIGRATION = {
  id: "free-computer.2-legacy",
  statements: [
    `CREATE TABLE free_computer_legacy (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       used INTEGER NOT NULL
     )`,
    `INSERT INTO free_computer_legacy (id, used)
       SELECT 1, MAX(0, total_used - MAX(0, credit_consumed)) FROM billing_account WHERE id = 1`,
  ],
};

const TEST_OPT_IN = "+freecomputer";

type StateRow = { state: string; via: string; decided_at: number };

export const readFreeComputer = (
  db: OwnerDbReader,
): { state: FreeComputerState; via: string; decidedAt: number } | null => {
  const row = db.one<StateRow>("SELECT state, via, decided_at FROM free_computer WHERE id = 1");
  if (!row || (row.state !== "granted" && row.state !== "withheld" && row.state !== "exempt")) return null;
  return { state: row.state, via: row.via, decidedAt: row.decided_at };
};

export const freeAllowanceWithheld = (db: OwnerDbReader): boolean => readFreeComputer(db)?.state === "withheld";

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

type ComputerKey = { kind: ComputerKeyKind; hash: string };

const computerKeys = async (input: { deviceKeyHash?: string; machine?: string }): Promise<ComputerKey[]> => {
  const keys: ComputerKey[] = [];
  if (input.machine) keys.push({ kind: "machine", hash: `m:${await sha256Hex(`stella-free-computer:${input.machine}`)}` });
  if (input.deviceKeyHash) keys.push({ kind: "device", hash: `d:${input.deviceKeyHash}` });
  return keys;
};

const decide = (
  ctx: OwnerContext,
  state: FreeComputerState,
  via: string,
  source: string,
  replace = false,
): FreeComputerState => {
  ctx.db.run(
    `INSERT INTO free_computer (id, state, via, decided_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO ${replace ? "UPDATE SET state = excluded.state, via = excluded.via, decided_at = excluded.decided_at" : "NOTHING"}`,
    state,
    via,
    ctx.now,
  );
  const decided = readFreeComputer(ctx.db)?.state ?? state;
  log("info", "free_computer_decided", { ownerId: ctx.ownerId, state: decided, via, source });
  return decided;
};

const legacySpend = (db: OwnerDbReader): number =>
  db.one<{ used: number }>("SELECT used FROM free_computer_legacy WHERE id = 1")?.used ?? 0;

const settling = new Map<string, Promise<unknown>>();

const serialFor = <T>(ownerId: string, run: () => Promise<T>): Promise<T> => {
  const before = settling.get(ownerId) ?? Promise.resolve();
  const next = before.catch(() => undefined).then(run);
  settling.set(ownerId, next);
  void next
    .catch(() => undefined)
    .finally(() => {
      if (settling.get(ownerId) === next) settling.delete(ownerId);
    });
  return next;
};

const remember = (ctx: OwnerContext, keys: ComputerKey[]): void => {
  for (const key of keys) {
    ctx.db.run(
      "INSERT INTO free_computer_keys (key_hash, seen_at) VALUES (?, ?) ON CONFLICT(key_hash) DO NOTHING",
      key.hash,
      ctx.now,
    );
  }
};

const unseen = (ctx: OwnerContext, keys: ComputerKey[]): ComputerKey[] =>
  keys.filter((key) => !ctx.db.one("SELECT 1 AS seen FROM free_computer_keys WHERE key_hash = ?", key.hash));

// sql-binds: at most two computer keys (a machine key and a device key)
const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(", ");

const heldByOther = async (database: D1Database, ownerId: string, keys: ComputerKey[]): Promise<ComputerKey | null> => {
  const rows = await database
    // sql-binds: at most two computer keys (a machine key and a device key)
    .prepare(`SELECT key_hash FROM free_computers WHERE key_hash IN (${placeholders(keys.length)}) AND owner_id <> ?`)
    .bind(...keys.map((key) => key.hash), ownerId)
    .all<{ key_hash: string }>();
  const held = new Set((rows.results ?? []).map((row) => row.key_hash));
  return keys.find((key) => held.has(key.hash)) ?? null;
};

const claim = async (database: D1Database, ownerId: string, keys: ComputerKey[], now: number): Promise<void> => {
  await database.batch(
    keys.map((key) =>
      database
        .prepare("INSERT INTO free_computers (key_hash, owner_id, claimed_at) VALUES (?, ?, ?) ON CONFLICT(key_hash) DO NOTHING")
        .bind(key.hash, ownerId, now),
    ),
  );
};

const isExemptTestAccount = async (env: Cloudflare.Env, database: D1Database, ownerId: string): Promise<boolean> => {
  if (!testAccountsEnabled(env)) return false;
  const row = await database
    .prepare('SELECT "email" FROM "user" WHERE "id" = ?')
    .bind(ownerId)
    .first<{ email: string | null }>();
  const email = row?.email?.trim().toLowerCase() ?? "";
  return email.endsWith(TEST_ACCOUNT_EMAIL_SUFFIX) && !email.includes(TEST_OPT_IN);
};

export const settleFreeComputer = (
  ctx: OwnerContext,
  input: {
    deviceKeyHash?: string;
    machine?: string;
    standing: FreeComputerStanding;
    final: boolean;
    source: "session" | "register";
  },
): Promise<FreeComputerState | null> => serialFor(ctx.ownerId, () => settle(ctx, input));

const settle = async (
  ctx: OwnerContext,
  input: {
    deviceKeyHash?: string;
    machine?: string;
    standing: FreeComputerStanding;
    final: boolean;
    source: "session" | "register";
  },
): Promise<FreeComputerState | null> => {
  const current = readFreeComputer(ctx.db)?.state ?? null;
  if (current === "exempt") return current;
  if (!ctx.env.DB || ownerModeEnabled(ctx.env)) return current;
  // A free person's first session on a new computer claims it here, so it waits out a D1 pause instead of failing.
  const database = patientD1(ctx.env.DB);
  const all = await computerKeys(input);
  const keys = unseen(ctx, all);
  if (keys.length === 0) return current;

  if (current === "withheld") {
    if (!input.final || !input.standing.eligible) return current;
    try {
      if (await heldByOther(database, ctx.ownerId, all)) {
        remember(ctx, keys);
        return current;
      }
      await claim(database, ctx.ownerId, keys, ctx.now);
      if (await heldByOther(database, ctx.ownerId, all)) {
        await database
          // sql-binds: at most two computer keys (a machine key and a device key)
          .prepare(`DELETE FROM free_computers WHERE key_hash IN (${placeholders(keys.length)}) AND owner_id = ?`)
          .bind(...keys.map((key) => key.hash), ctx.ownerId)
          .run();
        return current;
      }
      remember(ctx, keys);
      return decide(ctx, "granted", `own-computer:${all.map((key) => key.kind).join("+")}`, input.source, true);
    } catch (error) {
      log("error", "free_computer_recheck_failed", {
        ownerId: ctx.ownerId,
        message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      });
      return current;
    }
  }

  if (current === "granted") {
    if (!input.final) return current;
    try {
      const mine = await database
        // sql-binds: at most two computer keys (a machine key and a device key)
        .prepare(`SELECT 1 AS mine FROM free_computers WHERE key_hash IN (${placeholders(all.length)}) AND owner_id = ? LIMIT 1`)
        .bind(...all.map((key) => key.hash), ctx.ownerId)
        .first();
      if (mine) {
        await claim(database, ctx.ownerId, keys, ctx.now);
        remember(ctx, keys);
      }
    } catch (error) {
      log("error", "free_computer_alias_failed", {
        ownerId: ctx.ownerId,
        message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      });
    }
    return current;
  }

  if (!input.standing.eligible) return null;
  if (await isExemptTestAccount(ctx.env, database, ctx.ownerId)) {
    return decide(ctx, "exempt", "test_account", input.source);
  }
  const started = legacySpend(ctx.db) > 0;
  if (!started) {
    const taken = await heldByOther(database, ctx.ownerId, all);
    if (taken) return decide(ctx, "withheld", taken.kind, input.source);
  }
  if (!input.final) return null;
  await claim(database, ctx.ownerId, keys, ctx.now);
  if (started) {
    remember(ctx, keys);
    return decide(ctx, "granted", "started", input.source);
  }
  const lost = await heldByOther(database, ctx.ownerId, all);
  if (lost) {
    await database
      // sql-binds: at most two computer keys (a machine key and a device key)
      .prepare(`DELETE FROM free_computers WHERE key_hash IN (${placeholders(keys.length)}) AND owner_id = ?`)
      .bind(...keys.map((key) => key.hash), ctx.ownerId)
      .run();
    return decide(ctx, "withheld", lost.kind, input.source);
  }
  remember(ctx, keys);
  return decide(ctx, "granted", keys.map((key) => key.kind).join("+"), input.source);
};

const ED25519_SPKI_PREFIX = "302a300506032b6570032100";

export const deviceKeyHashOfRegisteredKey = async (devicePublicKey: string): Promise<string | undefined> => {
  let der: Uint8Array;
  try {
    der = Uint8Array.from(atob(devicePublicKey), (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
  if (der.byteLength !== 44) return undefined;
  const prefix = Array.from(der.subarray(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (prefix !== ED25519_SPKI_PREFIX) return undefined;
  return await deviceKeyHash(der.subarray(12));
};

export const grantFreeComputer = (ctx: OwnerContext, actor: string): Promise<FreeComputerState> =>
  serialFor(ctx.ownerId, () => Promise.resolve(decide(ctx, "granted", `admin:${actor}`, "admin", true)));

const purgeFreeComputer = async (ctx: OwnerContext, mode: OwnerPurgeMode): Promise<{ pending: boolean }> => {
  if (mode !== "delete") return { pending: false };
  await ctx.env.DB?.prepare("UPDATE free_computers SET owner_id = 'deleted' WHERE owner_id = ?").bind(ctx.ownerId).run();
  ctx.db.run("DELETE FROM free_computer_keys");
  return { pending: false };
};

export const freeComputerDomain = {
  name: "freeComputer",
  migrations: [FREE_COMPUTER_MIGRATION, FREE_COMPUTER_LEGACY_MIGRATION],
  purge: purgeFreeComputer,
} satisfies OwnerDomain;