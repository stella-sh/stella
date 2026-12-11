import {
  integrationSupportsMultipleAccounts,
  type IntegrationAccount,
} from "@stella/contracts/backend/integrations";
import {
  composioExecute,
  composioPrincipalFor,
  createComposioSession,
  deleteComposioAccount,
  deleteComposioSession,
  listComposioAccounts,
  purgeComposioConnection,
  type ComposioAccount,
  type ComposioConfig,
} from "../../integrations/composio.js";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDbReader } from "../registry.js";

export const INTEGRATION_ACCOUNTS_MIGRATION = {
  id: "integrations.2-accounts",
  statements: [
    `CREATE TABLE integration_accounts (
       integration_id TEXT NOT NULL,
       account_id TEXT NOT NULL,
       toolkit TEXT NOT NULL,
       session_id TEXT NOT NULL,
       email TEXT,
       is_primary INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (integration_id, account_id)
     )`,
    `INSERT INTO integration_accounts (integration_id, account_id, toolkit, session_id, is_primary, created_at)
       SELECT integration_id, '', toolkit, session_id, 1, created_at FROM integration_connections
        WHERE integration_id = 'gmail' OR (integration_id LIKE 'google%' AND integration_id <> 'googleads')`,
    "ALTER TABLE integration_connections ADD COLUMN multi_account INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE connect_requests ADD COLUMN add_account INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE connect_requests ADD COLUMN baseline_accounts INTEGER NOT NULL DEFAULT 0",
  ],
};

/** The mailbox the user wants default actions to use lives apart from its connections, which come and go as Composio reconnects. */
export const INTEGRATION_ACCOUNT_PREFERENCE_MIGRATION = {
  id: "integrations.5-account-preference",
  statements: [
    `CREATE TABLE integration_account_preferences (
       integration_id TEXT PRIMARY KEY,
       account_id TEXT NOT NULL,
       email TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `INSERT OR IGNORE INTO integration_account_preferences (integration_id, account_id, email, updated_at)
       SELECT integration_id, account_id, LOWER(email), created_at FROM integration_accounts
        WHERE is_primary = 1 ORDER BY created_at, account_id`,
    "ALTER TABLE integration_accounts ADD COLUMN active INTEGER NOT NULL DEFAULT 1",
  ],
};

export type IntegrationRef = { id: string; toolkit: string };

type AccountRow = {
  account_id: string;
  toolkit: string;
  session_id: string;
  email: string | null;
  is_primary: number;
  active: number;
  created_at: number;
};

export type ResolvedIntegrationAccount = {
  accountId: string;
  sessionId: string;
  email?: string;
  label: string;
  primary: boolean;
};

const SYNC_TTL_MS = 30_000;
const LEGACY_ACCOUNT_ID = "";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

const IDENTITY_PROBES: Record<string, { action: string; input: Record<string, unknown> }> = {
  gmail: { action: "GMAIL_GET_PROFILE", input: { user_id: "me" } },
  googlecalendar: { action: "GOOGLECALENDAR_GET_CALENDAR", input: { calendar_id: "primary" } },
  googledrive: { action: "GOOGLEDRIVE_GET_ABOUT", input: { fields: "user" } },
};

export const isMultiAccountIntegration = (id: string): boolean => integrationSupportsMultipleAccounts(id);

export const principalOf = async (ctx: OwnerContext): Promise<string> => {
  const row = ctx.db.one<{ composio_user_id: string }>(
    "SELECT composio_user_id FROM integration_principal WHERE id = 1",
  );
  if (row) return row.composio_user_id;
  const userId = await composioPrincipalFor(ctx.ownerId);
  ctx.db.run(
    "INSERT OR IGNORE INTO integration_principal (id, composio_user_id, created_at) VALUES (1, ?, ?)",
    userId,
    ctx.now,
  );
  return userId;
};

const linkSessionOf = (db: OwnerDbReader, integrationId: string) =>
  db.one<{ session_id: string; toolkit: string; multi_account: number }>(
    "SELECT session_id, toolkit, multi_account FROM integration_connections WHERE integration_id = ?",
    integrationId,
  );

const sessionInUse = (db: OwnerDbReader, sessionId: string): boolean =>
  Boolean(
    db.one("SELECT 1 AS used FROM integration_accounts WHERE session_id = ?", sessionId) ??
      db.one("SELECT 1 AS used FROM integration_connections WHERE session_id = ?", sessionId),
  );

/** Composio adds a second account through a link only from a session created in its multi-account mode. */
export const ensureLinkSession = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
): Promise<string> => {
  const multi = isMultiAccountIntegration(integration.id);
  const usable = (row: ReturnType<typeof linkSessionOf>) => row && (!multi || row.multi_account === 1);
  const existing = linkSessionOf(ctx.db, integration.id);
  if (existing && usable(existing)) return existing.session_id;
  const sessionId = await createComposioSession(
    config,
    await principalOf(ctx),
    integration.toolkit,
    multi ? { multiAccount: true } : {},
  );
  const raced = linkSessionOf(ctx.db, integration.id);
  if (raced && usable(raced)) {
    await deleteComposioSession(config, sessionId).catch(() => undefined);
    return raced.session_id;
  }
  if (raced) {
    ctx.db.run(
      "UPDATE integration_connections SET session_id = ?, multi_account = 1 WHERE integration_id = ?",
      sessionId,
      integration.id,
    );
    if (!sessionInUse(ctx.db, raced.session_id)) {
      await deleteComposioSession(config, raced.session_id).catch(() => undefined);
    }
    return sessionId;
  }
  ctx.db.run(
    `INSERT INTO integration_connections (integration_id, toolkit, session_id, created_at, multi_account)
     VALUES (?, ?, ?, ?, ?)`,
    integration.id,
    integration.toolkit,
    sessionId,
    ctx.now,
    multi ? 1 : 0,
  );
  return sessionId;
};

const accountRowsOf = (db: OwnerDbReader, integrationId: string): AccountRow[] =>
  db.all<AccountRow>(
    `SELECT account_id, toolkit, session_id, email, is_primary, active, created_at
       FROM integration_accounts WHERE integration_id = ? ORDER BY created_at, account_id`,
    integrationId,
  );

const isUsable = (row: AccountRow): boolean => row.account_id === LEGACY_ACCOUNT_ID || row.active === 1;

const identityOf = (row: AccountRow): string | null => row.email?.toLowerCase() ?? null;

type Preference = { account_id: string; email: string | null };

const preferenceOf = (db: OwnerDbReader, integrationId: string): Preference | null =>
  db.one<Preference>(
    "SELECT account_id, email FROM integration_account_preferences WHERE integration_id = ?",
    integrationId,
  );

const writePreference = (ctx: OwnerContext, integrationId: string, accountId: string, email: string | null): void => {
  ctx.db.run(
    `INSERT INTO integration_account_preferences (integration_id, account_id, email, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(integration_id) DO UPDATE SET
       account_id = excluded.account_id, email = excluded.email, updated_at = excluded.updated_at`,
    integrationId,
    accountId,
    email?.toLowerCase() ?? null,
    Date.now(),
  );
};

const forgetPreference = (ctx: OwnerContext, integrationId: string): void => {
  ctx.db.run("DELETE FROM integration_account_preferences WHERE integration_id = ?", integrationId);
};

type DefaultAccount =
  | { kind: "none" }
  | { kind: "account"; row: AccountRow; index: number }
  | { kind: "unavailable"; label: string; email: string | null; row?: AccountRow };

/** Replacements for the preferred mailbox: other usable connections signed in as that same identity. */
const replacementsOf = (rows: AccountRow[], preference: Preference): AccountRow[] =>
  preference.email
    ? rows.filter(
        (row) => row.account_id !== preference.account_id && isUsable(row) && identityOf(row) === preference.email,
      )
    : [];

/**
 * Default actions go to the mailbox the user prefers. When that mailbox isn't usable right now, nothing
 * stands in for it: another account would silently act as the wrong person.
 */
const defaultAccountOf = (db: OwnerDbReader, integrationId: string): DefaultAccount => {
  const rows = accountRowsOf(db, integrationId);
  if (rows.length === 0) return { kind: "none" };
  const preference = preferenceOf(db, integrationId);
  if (!preference) {
    const index = rows.findIndex(isUsable);
    return index >= 0 ? { kind: "account", row: rows[index]!, index } : { kind: "none" };
  }
  const index = rows.findIndex((row) => row.account_id === preference.account_id);
  const preferred = index >= 0 ? rows[index] : undefined;
  if (preferred && isUsable(preferred)) return { kind: "account", row: preferred, index };
  const replacement = replacementsOf(rows, preference).at(-1);
  if (replacement) return { kind: "account", row: replacement, index: rows.indexOf(replacement) };
  const email = preference.email ?? (preferred ? identityOf(preferred) : null);
  return {
    kind: "unavailable",
    label: email ?? (preferred ? labelOf(preferred, index) : ""),
    email,
    ...(preferred ? { row: preferred } : {}),
  };
};

/**
 * Keeps the preference on the user's mailbox as its connection changes: it learns the mailbox's address once known,
 * moves to the one usable reconnection of that mailbox, and starts on the first usable account when none was chosen.
 * A fallback never becomes the preference.
 */
const settlePreference = (ctx: OwnerContext, integrationId: string): void => {
  const rows = accountRowsOf(ctx.db, integrationId);
  const preference = preferenceOf(ctx.db, integrationId);
  if (!preference) {
    const first = rows.find(isUsable);
    if (first) writePreference(ctx, integrationId, first.account_id, identityOf(first));
  } else {
    const preferred = rows.find((row) => row.account_id === preference.account_id);
    const email = preference.email ?? (preferred ? identityOf(preferred) : null);
    if (email !== preference.email) writePreference(ctx, integrationId, preference.account_id, email);
    if (!preferred || !isUsable(preferred)) {
      const replacements = replacementsOf(rows, { account_id: preference.account_id, email });
      if (replacements.length === 1) writePreference(ctx, integrationId, replacements[0]!.account_id, email);
    }
  }
  mirrorPrimaryFlag(ctx, integrationId);
};

/** `is_primary` mirrors the preference so an older Worker rolled back onto this store keeps the same default. */
const mirrorPrimaryFlag = (ctx: OwnerContext, integrationId: string): void => {
  const current = defaultAccountOf(ctx.db, integrationId);
  const primaryId =
    current.kind === "account" ? current.row.account_id : current.kind === "unavailable" ? current.row?.account_id : undefined;
  ctx.db.run(
    "UPDATE integration_accounts SET is_primary = CASE WHEN account_id = ? THEN 1 ELSE 0 END WHERE integration_id = ?",
    primaryId ?? null,
    integrationId,
  );
};

const findEmail = (value: unknown, depth = 0): string | undefined => {
  if (depth > 5 || !value || typeof value !== "object") return undefined;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string" && /email|^id$/iu.test(key) && EMAIL_PATTERN.test(entry.trim())) {
      return entry.trim().toLowerCase();
    }
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    const found = findEmail(entry, depth + 1);
    if (found) return found;
  }
  return undefined;
};

const probeIdentity = async (
  config: ComposioConfig,
  sessionId: string,
  toolkit: string,
): Promise<string | undefined> => {
  const probe = IDENTITY_PROBES[toolkit.toLowerCase()];
  if (!probe) return undefined;
  try {
    return findEmail(await composioExecute(config, sessionId, probe));
  } catch {
    return undefined;
  }
};

const pinnedSession = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  accountId: string,
): Promise<string> =>
  await createComposioSession(config, await principalOf(ctx), integration.toolkit, {
    connectedAccountId: accountId,
  });

const lastSync = new Map<string, number>();
const inflightSync = new Map<string, Promise<ReadonlySet<string>>>();

const syncKey = (ctx: OwnerContext, integrationId: string) => `${ctx.ownerId}\0${integrationId}`;

const usableAccountIds = (db: OwnerDbReader, integrationId: string): ReadonlySet<string> =>
  new Set(accountRowsOf(db, integrationId).filter(isUsable).map((row) => row.account_id));

const reconcile = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
): Promise<ReadonlySet<string>> => {
  if (!linkSessionOf(ctx.db, integration.id) && accountRowsOf(ctx.db, integration.id).length === 0) {
    return new Set();
  }
  const remote: ComposioAccount[] = await listComposioAccounts(config, integration.toolkit, await principalOf(ctx));
  const remoteById = new Map(remote.map((account) => [account.id, account]));
  const active = remote.filter((account) => account.status === "ACTIVE");
  const known = new Set(accountRowsOf(ctx.db, integration.id).map((row) => row.account_id));

  if (known.has(LEGACY_ACCOUNT_ID)) {
    const candidate = active.find((account) => !known.has(account.id));
    if (candidate) {
      const legacySession = accountRowsOf(ctx.db, integration.id).find(
        (row) => row.account_id === LEGACY_ACCOUNT_ID,
      )?.session_id;
      const sessionId = await pinnedSession(ctx, config, integration, candidate.id);
      ctx.db.run(
        `UPDATE integration_accounts SET account_id = ?, session_id = ?, email = COALESCE(email, ?)
          WHERE integration_id = ? AND account_id = ?`,
        candidate.id,
        sessionId,
        candidate.identity ?? null,
        integration.id,
        LEGACY_ACCOUNT_ID,
      );
      ctx.db.run(
        "UPDATE integration_account_preferences SET account_id = ? WHERE integration_id = ? AND account_id = ?",
        candidate.id,
        integration.id,
        LEGACY_ACCOUNT_ID,
      );
      known.delete(LEGACY_ACCOUNT_ID);
      known.add(candidate.id);
      if (legacySession && !sessionInUse(ctx.db, legacySession)) {
        await deleteComposioSession(config, legacySession).catch(() => undefined);
      }
    }
  }

  for (const account of active) {
    if (known.has(account.id)) continue;
    const sessionId = await pinnedSession(ctx, config, integration, account.id);
    ctx.db.run(
      `INSERT OR IGNORE INTO integration_accounts
         (integration_id, account_id, toolkit, session_id, email, is_primary, active, created_at)
       VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
      integration.id,
      account.id,
      integration.toolkit,
      sessionId,
      account.identity ?? null,
      Date.now(),
    );
    const stored = ctx.db.one<{ session_id: string }>(
      "SELECT session_id FROM integration_accounts WHERE integration_id = ? AND account_id = ?",
      integration.id,
      account.id,
    );
    if (stored?.session_id !== sessionId) {
      await deleteComposioSession(config, sessionId).catch(() => undefined);
    }
    known.add(account.id);
  }

  for (const row of accountRowsOf(ctx.db, integration.id)) {
    if (row.account_id === LEGACY_ACCOUNT_ID) continue;
    const listed = remoteById.get(row.account_id);
    if (listed) {
      const usable = listed.status === "ACTIVE" ? 1 : 0;
      if (row.active !== usable || (!row.email && listed.identity)) {
        ctx.db.run(
          "UPDATE integration_accounts SET active = ?, email = COALESCE(email, ?) WHERE integration_id = ? AND account_id = ?",
          usable,
          listed.identity ?? null,
          integration.id,
          row.account_id,
        );
      }
      continue;
    }
    ctx.db.run(
      "DELETE FROM integration_accounts WHERE integration_id = ? AND account_id = ?",
      integration.id,
      row.account_id,
    );
    if (!sessionInUse(ctx.db, row.session_id)) {
      await deleteComposioSession(config, row.session_id).catch(() => undefined);
    }
  }

  for (const row of accountRowsOf(ctx.db, integration.id)) {
    if (row.email || row.active !== 1 || row.account_id === LEGACY_ACCOUNT_ID) continue;
    const email = await probeIdentity(config, row.session_id, integration.toolkit);
    if (email) {
      ctx.db.run(
        "UPDATE integration_accounts SET email = ? WHERE integration_id = ? AND account_id = ?",
        email,
        integration.id,
        row.account_id,
      );
    }
  }
  settlePreference(ctx, integration.id);
  return usableAccountIds(ctx.db, integration.id);
};

export const syncIntegrationAccounts = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  options: { force?: boolean } = {},
): Promise<ReadonlySet<string>> => {
  const key = syncKey(ctx, integration.id);
  const syncedAt = lastSync.get(key);
  if (!options.force && syncedAt !== undefined && Date.now() - syncedAt < SYNC_TTL_MS) {
    return usableAccountIds(ctx.db, integration.id);
  }
  let run = inflightSync.get(key);
  if (!run) {
    run = reconcile(ctx, config, integration)
      .then((active) => {
        lastSync.set(key, Date.now());
        return active;
      })
      .finally(() => inflightSync.delete(key));
    inflightSync.set(key, run);
  }
  return await run;
};

export const forgetIntegrationAccountSync = (ctx: OwnerContext, integrationId: string): void => {
  lastSync.delete(syncKey(ctx, integrationId));
};

const labelOf = (row: AccountRow, index: number): string =>
  row.email ?? (index === 0 ? "Connected account" : `Account ${index + 1}`);

export const integrationAccounts = (
  db: OwnerDbReader,
  integrationId: string,
  active: ReadonlySet<string>,
): IntegrationAccount[] => {
  const current = defaultAccountOf(db, integrationId);
  const primaryId =
    current.kind === "account" ? current.row.account_id : current.kind === "unavailable" ? current.row?.account_id : undefined;
  return accountRowsOf(db, integrationId).map((row, index) => ({
    id: row.account_id || "primary",
    ...(row.email ? { email: row.email } : {}),
    label: labelOf(row, index),
    primary: row.account_id === primaryId,
    connected: active.has(row.account_id),
  }));
};

export type IntegrationDefault =
  | { kind: "none" }
  | { kind: "account"; id: string; label: string; email?: string }
  | { kind: "unavailable"; label: string; email?: string };

/** The account unqualified actions use, after a sync; `unavailable` means the preferred mailbox can't be used now. */
export const defaultIntegrationAccount = (db: OwnerDbReader, integrationId: string): IntegrationDefault => {
  const current = defaultAccountOf(db, integrationId);
  if (current.kind === "account") {
    return {
      kind: "account",
      id: current.row.account_id || "primary",
      label: labelOf(current.row, current.index),
      ...(current.row.email ? { email: current.row.email.toLowerCase() } : {}),
    };
  }
  if (current.kind === "unavailable") {
    return { kind: "unavailable", label: current.label, ...(current.email ? { email: current.email } : {}) };
  }
  return current;
};

export const unavailablePrimaryError = (label: string, connected: string[]): RpcError => {
  const subject = label ? `The primary account, ${label},` : "The primary account";
  return connected.length > 0
    ? new RpcError(
        "CONFLICT",
        `${subject} needs reconnecting. Reconnect it, or name one of the connected accounts: ${connected.join(", ")}.`,
        { reason: "account_unavailable" },
      )
    : new RpcError("CONFLICT", `${subject} needs reconnecting. Reconnect it in Stella.`, { reason: "not_connected" });
};

const matches = (row: AccountRow, index: number, wanted: string): boolean =>
  row.account_id === wanted ||
  (row.account_id === LEGACY_ACCOUNT_ID && wanted === "primary") ||
  row.email?.toLowerCase() === wanted ||
  labelOf(row, index).toLowerCase() === wanted;

const describeAccounts = (db: OwnerDbReader, integrationId: string): string => {
  const current = defaultAccountOf(db, integrationId);
  return accountRowsOf(db, integrationId)
    .map((row, index) => {
      const notes = [
        ...(current.kind !== "none" && current.row?.account_id === row.account_id ? ["primary"] : []),
        ...(isUsable(row) ? [] : ["needs reconnecting"]),
      ];
      return `${labelOf(row, index)}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
    })
    .join(", ");
};

const connectedLabels = (db: OwnerDbReader, integrationId: string): string[] =>
  accountRowsOf(db, integrationId).flatMap((row, index) => (isUsable(row) ? [labelOf(row, index)] : []));

const toResolved = (row: AccountRow, index: number): ResolvedIntegrationAccount => ({
  accountId: row.account_id,
  sessionId: row.session_id,
  ...(row.email ? { email: row.email } : {}),
  label: labelOf(row, index),
  primary: row.is_primary === 1,
});

type Lookup =
  | { kind: "found"; row: AccountRow; index: number }
  | { kind: "unusable"; label: string }
  | { kind: "unavailable"; label: string }
  | { kind: "missing" }
  | { kind: "none" };

/** Names resolve to a usable connection first, so a stale connection to the same mailbox never shadows a live one. */
const lookup = (db: OwnerDbReader, integrationId: string, requested: string | undefined, usableOnly: boolean): Lookup => {
  const rows = accountRowsOf(db, integrationId);
  if (rows.length === 0) return { kind: "none" };
  const wanted = requested?.trim().toLowerCase();
  if (!wanted) {
    const current = defaultAccountOf(db, integrationId);
    if (current.kind === "account") return { kind: "found", row: current.row, index: current.index };
    if (current.kind === "unavailable") return { kind: "unavailable", label: current.label };
    return { kind: "missing" };
  }
  const candidates = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row, index }) => matches(row, index, wanted));
  const pick = candidates.find(({ row }) => isUsable(row)) ?? (usableOnly ? undefined : candidates[0]);
  if (pick) return { kind: "found", ...pick };
  if (candidates[0]) return { kind: "unusable", label: labelOf(candidates[0].row, candidates[0].index) };
  return { kind: "missing" };
};

const lookupAfterSync = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  requested: string | undefined,
  usableOnly: boolean,
): Promise<{ row: AccountRow; index: number }> => {
  await syncIntegrationAccounts(ctx, config, integration).catch((error: unknown) => {
    console.error(JSON.stringify({
      event: "integration_accounts_sync_failed",
      integrationId: integration.id,
      message: error instanceof Error ? error.message : String(error),
    }));
  });
  let found = lookup(ctx.db, integration.id, requested, usableOnly);
  if (found.kind !== "found" && found.kind !== "none") {
    await syncIntegrationAccounts(ctx, config, integration, { force: true }).catch(() => undefined);
    found = lookup(ctx.db, integration.id, requested, usableOnly);
  }
  switch (found.kind) {
    case "found":
      return found;
    case "none":
      throw new RpcError("CONFLICT", "Connect this integration before using it.", { reason: "not_connected" });
    case "unavailable":
      throw unavailablePrimaryError(found.label, connectedLabels(ctx.db, integration.id));
    case "unusable":
      throw new RpcError(
        "CONFLICT",
        `${found.label} needs reconnecting. Reconnect it in Stella, or name one of: ${describeAccounts(ctx.db, integration.id)}.`,
        { reason: "account_unavailable" },
      );
    case "missing":
      throw new RpcError(
        "BAD_REQUEST",
        `No connected account matches "${requested}". Connected: ${describeAccounts(ctx.db, integration.id)}.`,
      );
  }
};

/** Resolves the connection an action runs through: always one that is signed in right now. */
export const resolveIntegrationAccount = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  requested?: string,
): Promise<ResolvedIntegrationAccount> => {
  const { row, index } = await lookupAfterSync(ctx, config, integration, requested, true);
  return toResolved(row, index);
};

export const setPrimaryIntegrationAccount = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  account: string,
): Promise<IntegrationAccount[]> => {
  const { row } = await lookupAfterSync(ctx, config, integration, account, false);
  writePreference(ctx, integration.id, row.account_id, identityOf(row));
  mirrorPrimaryFlag(ctx, integration.id);
  return integrationAccounts(ctx.db, integration.id, await syncIntegrationAccounts(ctx, config, integration));
};

export const removeIntegrationAccount = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  account: string,
): Promise<IntegrationAccount[]> => {
  const { row: target } = await lookupAfterSync(ctx, config, integration, account, false);
  const remaining = accountRowsOf(ctx.db, integration.id).filter((row) => row.account_id !== target.account_id);
  const link = linkSessionOf(ctx.db, integration.id);
  if (target.account_id === LEGACY_ACCOUNT_ID || remaining.length === 0) {
    await purgeComposioConnection(config, {
      sessionId: link?.session_id ?? null,
      toolkit: integration.toolkit,
      userId: await principalOf(ctx),
    });
    for (const row of accountRowsOf(ctx.db, integration.id)) {
      if (row.session_id !== link?.session_id) {
        await deleteComposioSession(config, row.session_id).catch(() => undefined);
      }
    }
    ctx.db.run("DELETE FROM integration_accounts WHERE integration_id = ?", integration.id);
    ctx.db.run("DELETE FROM integration_connections WHERE integration_id = ?", integration.id);
    forgetPreference(ctx, integration.id);
    forgetIntegrationAccountSync(ctx, integration.id);
    return [];
  }
  await deleteComposioAccount(config, target.account_id);
  if (target.session_id !== link?.session_id) {
    await deleteComposioSession(config, target.session_id).catch(() => undefined);
  }
  ctx.db.run(
    "DELETE FROM integration_accounts WHERE integration_id = ? AND account_id = ?",
    integration.id,
    target.account_id,
  );
  const preference = preferenceOf(ctx.db, integration.id);
  const removedEmail = identityOf(target);
  const removedPreferred =
    preference?.account_id === target.account_id ||
    (removedEmail !== null &&
      preference?.email === removedEmail &&
      !remaining.some((row) => identityOf(row) === removedEmail));
  if (removedPreferred) forgetPreference(ctx, integration.id);
  settlePreference(ctx, integration.id);
  forgetIntegrationAccountSync(ctx, integration.id);
  return integrationAccounts(
    ctx.db,
    integration.id,
    await syncIntegrationAccounts(ctx, config, integration, { force: true }),
  );
};

export const purgeIntegrationAccountSessions = async (
  ctx: OwnerContext,
  config: ComposioConfig | null,
  integrationId: string,
): Promise<void> => {
  const link = linkSessionOf(ctx.db, integrationId);
  for (const row of accountRowsOf(ctx.db, integrationId)) {
    if (config && row.session_id !== link?.session_id) {
      await deleteComposioSession(config, row.session_id).catch(() => undefined);
    }
  }
  ctx.db.run("DELETE FROM integration_accounts WHERE integration_id = ?", integrationId);
  forgetPreference(ctx, integrationId);
  forgetIntegrationAccountSync(ctx, integrationId);
};
