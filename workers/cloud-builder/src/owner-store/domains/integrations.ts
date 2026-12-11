import type {
  GoogleProviderState,
  IntegrationAccount,
  IntegrationCalls,
  IntegrationConnection,
  XConnection,
} from "@stella/contracts/backend/integrations";
import {
  INTEGRATION_REQUEST_ID_HORIZON_MS,
  X_OAUTH_CALLBACK_PATH,
  isGoogleIntegration,
  type IntegrationRunAlreadyCompleted,
} from "@stella/contracts/backend/integrations";
import { CLIENT_CAPABILITY } from "@stella/contracts/backend/client-capabilities";
import type {
  CloudConnectorConnectRequest,
  CloudConnectorConnectState,
} from "@stella/contracts/cloud-connector-connect";
import { sha256Hex } from "../../hash.js";
import {
  SAFE_ACTION_NAME,
  SAFE_INTEGRATION_ID,
  loadExecutableIntegration,
  loadIntegrationAction,
  type ExecutableIntegration,
} from "../../integrations/catalog.js";
import {
  composioConfig,
  composioConnectLink,
  composioDefinitelyRejected,
  composioExecute,
  composioToolkitConnected,
  createComposioSession,
  deleteComposioSession,
  listComposioAccounts,
  purgeComposioConnection,
  type ComposioConfig,
} from "../../integrations/composio.js";
import {
  INTEGRATION_ACCOUNTS_MIGRATION,
  INTEGRATION_ACCOUNT_PREFERENCE_MIGRATION,
  defaultIntegrationAccount,
  ensureLinkSession,
  integrationAccounts,
  isMultiAccountIntegration,
  principalOf,
  purgeIntegrationAccountSessions,
  removeIntegrationAccount,
  resolveIntegrationAccount,
  setPrimaryIntegrationAccount,
  syncIntegrationAccounts,
  unavailablePrimaryError,
  type IntegrationRef,
} from "./integration-accounts.js";
import {
  X_API_BASE_URL,
  X_OAUTH_SCOPES,
  X_OAUTH_STATE_TTL_MS,
  X_STATE_KIND,
  buildXAuthorizationUrl,
  generateCodeVerifier,
  parseXScope,
  requestXToken,
  xClient,
  type XTokenResponse,
} from "../../integrations/x.js";
import {
  GOOGLE_SERVICES,
  GoogleApiError,
  googleAction,
  googleActionReconcilable,
  isStellaGoogleIntegration,
  proxyFetcher,
  reconcileGoogleAction,
  runGoogleAction,
  type Fetcher,
  type Reconciled,
} from "../../integrations/google.js";
import {
  GOOGLE_ACCOUNTS_MIGRATION,
  GOOGLE_GRANT_GUARD_MIGRATION,
  GOOGLE_GRANT_ID_MIGRATION,
  GoogleRpcError,
  completeStellaGoogleOAuth,
  finishStellaGoogleConnect,
  googleRpcError,
  hasStellaGoogleAccounts,
  purgeStellaGoogleAccounts,
  removeStellaGoogleAccount,
  resolveStellaGoogleEmail,
  setPrimaryStellaGoogleAccount,
  stellaGoogleAccounts,
  stellaGoogleAvailable,
  stellaGoogleConnectUrl,
  withStellaGoogleFetcher,
} from "./google-accounts.js";
import { clientHas, clientUpgradeRequired } from "../writer-floor.js";
import { signOAuthState } from "../../oauth-state.js";
import { issueOAuthClaim, redeemOAuthClaim } from "../oauth-claims.js";
import {
  boolean,
  empty,
  json,
  literal,
  number,
  object,
  optional,
  string,
  type Parser,
} from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain } from "../registry.js";

const CONNECT_REQUEST_TTL_MS = 5 * 60_000;
const MAX_PENDING_REQUESTS = 8;
/** How long a receipt keeps the full result; after that it stays as a compact spent/uncertain record. */
const RECEIPT_RESULT_RETENTION_MS = 24 * 60 * 60_000;
/** Pre-receipt servers kept Composio receipts this long and none for Stella's Google route. */
const PRE_RECEIPT_REPLAY_WINDOW_MS = 24 * 60 * 60_000;
const RECEIPT_RESULT_MAX_CHARS = 256 * 1024;
const RECEIPT_DISPATCH_LEASE_MS = 2 * 60_000;
/** An unknown outcome is checked with the provider only once its try has had time to show up there. */
const RECONCILE_SETTLE_MS = RECEIPT_DISPATCH_LEASE_MS;
const X_REFRESH_SKEW_MS = 60_000;
const PURGE_BATCH = 4;
const EXPIRE_JOB = "connect.expire";
const LIVE_STATES: readonly CloudConnectorConnectState[] = ["pending", "connecting"];
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/u;

export const INTEGRATION_RECEIPT_RESULTS_MIGRATION = {
  id: "integrations.6-receipt-results",
  statements: ["ALTER TABLE integration_call_receipts ADD COLUMN result_json TEXT"],
};

/** Receipts become compact tombstones pinned to the account they went to, with checkpoints for multi-step actions. */
export const INTEGRATION_RECEIPT_TOMBSTONES_MIGRATION = {
  id: "integrations.8-receipt-tombstones",
  writerFloor: 1,
  statements: [
    "ALTER TABLE integration_call_receipts ADD COLUMN target TEXT",
    "ALTER TABLE integration_call_receipts ADD COLUMN steps_json TEXT",
    "CREATE INDEX integration_call_receipts_by_updated ON integration_call_receipts (updated_at)",
    `CREATE INDEX integration_call_receipts_with_payload ON integration_call_receipts (updated_at)
       WHERE result_json IS NOT NULL OR steps_json IS NOT NULL`,
  ],
};

/**
 * Single-account integrations run through a session locked to the connected account a receipt is pinned to.
 * Receipts written before targets were pinned, or pinned without an account, can't prove where a retry would
 * go, so they are marked unproven and refused instead of sent to whichever account is linked now.
 */
export const INTEGRATION_ACCOUNT_PINS_MIGRATION = {
  id: "integrations.10-account-pins",
  writerFloor: 1,
  statements: [
    `CREATE TABLE integration_pinned_sessions (
       integration_id TEXT NOT NULL,
       account_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (integration_id, account_id)
     )`,
    `UPDATE integration_call_receipts SET target = '{"p":"unproven"}'
      WHERE state <> 'succeeded' AND (target IS NULL OR target = '{"p":"composio"}')`,
  ],
};

/**
 * A receipt says when its next change-making request has provably not left yet; a retry of a try that stopped there
 * runs again, while one that may have reached the provider is settled only by finding its effect. Receipts written
 * before this (or by older writers) leave it unset, which counts as possibly sent.
 */
export const INTEGRATION_RECEIPT_UNDISPATCHED_MIGRATION = {
  id: "integrations.11-receipt-undispatched",
  statements: ["ALTER TABLE integration_call_receipts ADD COLUMN undispatched INTEGER"],
};

export const INTEGRATIONS_MIGRATION = {
  id: "integrations.1-init",
  statements: [
    `CREATE TABLE integration_principal (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       composio_user_id TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE TABLE integration_connections (
       integration_id TEXT PRIMARY KEY,
       toolkit TEXT NOT NULL,
       session_id TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE TABLE integration_call_receipts (
       request_id TEXT PRIMARY KEY,
       fingerprint TEXT NOT NULL,
       state TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE connect_requests (
       request_id TEXT PRIMARY KEY,
       conversation_id TEXT NOT NULL,
       turn_id TEXT NOT NULL,
       integration_id TEXT NOT NULL,
       name TEXT NOT NULL,
       description TEXT,
       icon_url TEXT,
       category TEXT,
       reason TEXT,
       state TEXT NOT NULL,
       revision INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       decision_request_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE INDEX connect_requests_by_turn ON connect_requests (turn_id, integration_id)",
    "CREATE INDEX connect_requests_by_state ON connect_requests (state, created_at)",
    `CREATE TABLE x_tokens (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       x_user_id TEXT NOT NULL,
       username TEXT NOT NULL,
       name TEXT,
       access_token TEXT NOT NULL,
       refresh_token TEXT,
       scopes TEXT NOT NULL,
       access_token_expires_at INTEGER,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE oauth_nonces (
       nonce TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       data TEXT,
       expires_at INTEGER NOT NULL
     )`,
  ],
};

type ConnectRow = {
  request_id: string;
  conversation_id: string;
  turn_id: string;
  integration_id: string;
  name: string;
  description: string | null;
  icon_url: string | null;
  category: string | null;
  reason: string | null;
  state: string;
  revision: number;
  expires_at: number;
  created_at: number;
  updated_at: number;
  add_account: number;
  baseline_accounts: number;
};

type XTokenRow = {
  x_user_id: string;
  username: string;
  name: string | null;
  access_token: string;
  refresh_token: string | null;
  scopes: string;
  access_token_expires_at: number | null;
  updated_at: number;
};

const requireComposio = (env: Cloudflare.Env): ComposioConfig => {
  const config = composioConfig(env);
  if (!config) throw new RpcError("UNAVAILABLE", "Integrations are not configured on this server.");
  return config;
};

const requireIntegration = async (
  env: Cloudflare.Env,
  id: string,
): Promise<ExecutableIntegration> => {
  const integration = await loadExecutableIntegration(env, id);
  if (!integration) throw new RpcError("NOT_FOUND", "This integration is not available.");
  return integration;
};

const connectionOf = (db: OwnerDbReader, integrationId: string) =>
  db.one<{ session_id: string; toolkit: string }>(
    "SELECT session_id, toolkit FROM integration_connections WHERE integration_id = ?",
    integrationId,
  );

const integrationRef = (db: OwnerDbReader, integrationId: string): IntegrationRef | null => {
  const connection = connectionOf(db, integrationId);
  return connection ? { id: integrationId, toolkit: connection.toolkit } : null;
};

const composioConnectionState = async (
  ctx: OwnerContext,
  integrationId: string,
  options: { force?: boolean } = {},
): Promise<{ connected: boolean; accounts?: IntegrationAccount[] }> => {
  const connection = connectionOf(ctx.db, integrationId);
  const config = composioConfig(ctx.env);
  if (!connection || !config) return { connected: false };
  try {
    if (isMultiAccountIntegration(integrationId)) {
      const active = await syncIntegrationAccounts(
        ctx,
        config,
        { id: integrationId, toolkit: connection.toolkit },
        options,
      );
      const accounts = integrationAccounts(ctx.db, integrationId, active);
      return { connected: accounts.some((account) => account.connected), accounts };
    }
    return { connected: await composioToolkitConnected(config, connection.session_id, connection.toolkit) };
  } catch (error) {
    console.error(JSON.stringify({
      event: "integration_status_failed",
      integrationId,
      message: error instanceof Error ? error.message : String(error),
    }));
    return { connected: false };
  }
};

const GOOGLE_PROVIDER_KEY = "google_provider";

const googleProviderOf = (db: OwnerDbReader): GoogleProviderState["provider"] =>
  db.one<{ value: string }>("SELECT value FROM integration_settings WHERE key = ?", GOOGLE_PROVIDER_KEY)?.value ===
  "composio"
    ? "composio"
    : "stella";

const connectsWithStellaGoogle = (ctx: OwnerContext, integrationId: string): boolean =>
  isStellaGoogleIntegration(integrationId) &&
  stellaGoogleAvailable(ctx.env) &&
  googleProviderOf(ctx.db) === "stella";

const usesStellaGoogle = async (ctx: OwnerContext, integrationId: string): Promise<boolean> => {
  if (!isStellaGoogleIntegration(integrationId) || !stellaGoogleAvailable(ctx.env)) return false;
  if (stellaGoogleAccounts(ctx.db, integrationId).length > 0) return true;
  if (googleProviderOf(ctx.db) === "composio") return false;
  if (!connectionOf(ctx.db, integrationId)) return true;
  return !(await composioConnectionState(ctx, integrationId)).connected;
};

const googlePrimaryKey = (integrationId: string) => `google_primary:${integrationId}`;

const googlePrimaryChoice = (db: OwnerDbReader, integrationId: string): "stella" | "composio" | null => {
  const value = db.one<{ value: string }>(
    "SELECT value FROM integration_settings WHERE key = ?",
    googlePrimaryKey(integrationId),
  )?.value;
  return value === "stella" || value === "composio" ? value : null;
};

const setGooglePrimaryChoice = (ctx: OwnerContext, integrationId: string, value: "stella" | "composio") =>
  ctx.db.run(
    `INSERT INTO integration_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    googlePrimaryKey(integrationId),
    value,
    ctx.now,
  );

type StellaRoutePrimary =
  | { kind: "stella"; email?: string }
  | { kind: "composio"; id: string; ref: string }
  | { kind: "unavailable"; label: string }
  | null;

const composioRef = (account: IntegrationAccount): string => account.email ?? account.label;

const stellaRouteAccounts = async (
  ctx: OwnerContext,
  integrationId: string,
  options: { force?: boolean } = {},
): Promise<{ accounts: IntegrationAccount[]; composio: IntegrationAccount[]; primary: StellaRoutePrimary }> => {
  const stella = stellaGoogleAccounts(ctx.db, integrationId);
  const stellaEmails = new Set(stella.map((account) => (account.email ?? account.id).toLowerCase()));
  const all = connectionOf(ctx.db, integrationId)
    ? ((await composioConnectionState(ctx, integrationId, options)).accounts ?? []).filter(
        (account) => account.connected,
      )
    : [];
  const composio = all.filter((account) => !(account.email && stellaEmails.has(account.email.toLowerCase())));
  const composioDefault = connectionOf(ctx.db, integrationId)
    ? defaultIntegrationAccount(ctx.db, integrationId)
    : ({ kind: "none" } as const);
  const composioPrimary =
    composioDefault.kind === "account" ? all.find((account) => account.id === composioDefault.id) : undefined;
  const preferredEmail = composioDefault.kind === "none" ? undefined : composioDefault.email;
  const choice = googlePrimaryChoice(ctx.db, integrationId);
  let primary: StellaRoutePrimary = null;
  if (choice !== "stella" && composioPrimary && composio.includes(composioPrimary)) {
    primary = { kind: "composio", id: composioPrimary.id, ref: composioRef(composioPrimary) };
  } else if (choice !== "stella" && preferredEmail && stellaEmails.has(preferredEmail)) {
    primary = { kind: "stella", email: preferredEmail };
  } else if (choice !== "stella" && composioDefault.kind !== "none" && (stella.length > 0 || composio.length > 0)) {
    primary = { kind: "unavailable", label: composioDefault.label };
  } else if (stella.length > 0) {
    primary = { kind: "stella" };
  } else if (composio[0]) {
    primary = { kind: "composio", id: composio[0].id, ref: composioRef(composio[0]) };
  }
  const isPrimaryStella = (account: IntegrationAccount) =>
    primary?.kind === "stella" &&
    (primary.email ? (account.email ?? account.id).toLowerCase() === primary.email : account.primary);
  return {
    accounts: [
      ...stella.map((account) => ({ ...account, primary: isPrimaryStella(account) })),
      ...composio.map((account) => ({
        ...account,
        primary: primary?.kind === "composio" && account.id === primary.id,
      })),
    ],
    composio,
    primary,
  };
};

const resolveStellaRouteAccount = async (
  ctx: OwnerContext,
  integrationId: string,
  requested?: string,
): Promise<{ kind: "stella"; email?: string } | { kind: "composio"; ref: string }> => {
  const state = await stellaRouteAccounts(ctx, integrationId);
  const wanted = requested?.trim().toLowerCase();
  if (!wanted) {
    if (!state.primary) throw new RpcError("CONFLICT", "Connect this integration before using it.", { reason: "not_connected" });
    if (state.primary.kind === "unavailable") {
      throw unavailablePrimaryError(
        state.primary.label,
        state.accounts.map((account) => account.email ?? account.label),
      );
    }
    return state.primary.kind === "composio" ? { kind: "composio", ref: state.primary.ref } : state.primary;
  }
  const stella = stellaGoogleAccounts(ctx.db, integrationId).find(
    (account) => (account.email ?? account.id).toLowerCase() === wanted,
  );
  if (stella) return { kind: "stella", email: wanted };
  const composio = state.composio.find(
    (account) =>
      account.id.toLowerCase() === wanted ||
      account.email?.toLowerCase() === wanted ||
      account.label.toLowerCase() === wanted,
  );
  if (composio) return { kind: "composio", ref: composioRef(composio) };
  throw new RpcError(
    "BAD_REQUEST",
    `${requested} isn't connected. Connected: ${state.accounts.map((account) => account.email ?? account.label).join(", ")}.`,
  );
};

const connectionState = async (
  ctx: OwnerContext,
  integrationId: string,
  options: { force?: boolean } = {},
): Promise<{ connected: boolean; accounts?: IntegrationAccount[] }> => {
  if (await usesStellaGoogle(ctx, integrationId)) {
    const { accounts } = await stellaRouteAccounts(ctx, integrationId, options);
    return { connected: accounts.some((account) => account.connected), accounts };
  }
  return await composioConnectionState(ctx, integrationId, options);
};

const googleRoutes = async (ctx: OwnerContext): Promise<Record<string, "stella" | "composio">> => {
  const routes: Record<string, "stella" | "composio"> = {};
  for (const service of GOOGLE_SERVICES) {
    routes[service.id] =
      (await usesStellaGoogle(ctx, service.id)) ||
      (connectsWithStellaGoogle(ctx, service.id) && !connectionOf(ctx.db, service.id))
        ? "stella"
        : "composio";
  }
  return routes;
};

const linkAlias = (): string => `stella-${crypto.randomUUID().slice(0, 8)}`;

const createConnectLink = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
): Promise<string> => {
  const sessionId = await ensureLinkSession(ctx, config, integration);
  return await composioConnectLink(
    config,
    sessionId,
    integration.toolkit,
    isMultiAccountIntegration(integration.id) ? linkAlias() : undefined,
  );
};

const connectLink = async (ctx: OwnerContext, id: string): Promise<{ url: string }> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "integrations.connectLink",
    { count: 20, windowMs: 10 * 60_000 },
    "Too many connection attempts. Wait a moment and try again.",
  );
  if (connectsWithStellaGoogle(ctx, id)) return { url: await stellaGoogleConnectUrl(ctx) };
  const integration = await requireIntegration(ctx.env, id);
  const config = requireComposio(ctx.env);
  try {
    return { url: await createConnectLink(ctx, config, integration) };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    console.error(JSON.stringify({
      event: "integration_connect_link_failed",
      integrationId: integration.id,
      message: error instanceof Error ? error.message : String(error),
    }));
    throw new RpcError("UNAVAILABLE", "Could not create the connection link.");
  }
};

const listConnections = async (
  ctx: OwnerContext,
): Promise<IntegrationCalls["integrations.connections"]["result"]> => {
  const ids = new Set(
    ctx.db
      .all<{ integration_id: string }>("SELECT integration_id FROM integration_connections ORDER BY integration_id")
      .map((row) => row.integration_id),
  );
  if (stellaGoogleAvailable(ctx.env) && hasStellaGoogleAccounts(ctx.db)) {
    for (const service of GOOGLE_SERVICES) {
      if (stellaGoogleAccounts(ctx.db, service.id).length > 0) ids.add(service.id);
    }
  }
  const rows = [...ids].sort().map((integration_id) => ({ integration_id }));
  return {
    connections: await Promise.all(
      rows.map(async (row): Promise<IntegrationConnection> => {
        const state = await connectionState(ctx, row.integration_id);
        return {
          id: row.integration_id,
          connected: state.connected,
          ...(isMultiAccountIntegration(row.integration_id)
            ? { multiAccount: true, accounts: state.accounts ?? [] }
            : {}),
        };
      }),
    ),
  };
};

export const INTEGRATION_SETTINGS_MIGRATION = {
  id: "integrations.3-settings",
  statements: [
    `CREATE TABLE integration_settings (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

const googleProviderState = async (ctx: OwnerContext): Promise<GoogleProviderState> => {
  const row = ctx.db.one<{ value: string }>(
    "SELECT value FROM integration_settings WHERE key = ?",
    GOOGLE_PROVIDER_KEY,
  );
  const googleIds = ctx.db
    .all<{ integration_id: string }>("SELECT integration_id FROM integration_connections ORDER BY integration_id")
    .map((entry) => entry.integration_id)
    .filter(isGoogleIntegration);
  const states = await Promise.all(
    googleIds.map(async (id) => ({ id, connected: (await composioConnectionState(ctx, id)).connected })),
  );
  return {
    provider: row?.value === "composio" ? "composio" : "stella",
    composioConnected: states.filter((entry) => entry.connected).map((entry) => entry.id),
  };
};

const setGoogleProvider = async (
  ctx: OwnerContext,
  provider: GoogleProviderState["provider"],
): Promise<GoogleProviderState> => {
  ctx.db.run(
    `INSERT INTO integration_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    GOOGLE_PROVIDER_KEY,
    provider,
    ctx.now,
  );
  return await googleProviderState(ctx);
};

type ReceiptRow = {
  fingerprint: string;
  state: string;
  result_json: string | null;
  created_at: number;
  updated_at: number;
  target: string | null;
  steps_json: string | null;
  undispatched: number | null;
};

/**
 * Where a request goes, fixed by its first try: a retry never follows a default account or provider that
 * changed in between. `ref` is how the account is looked up again; `account` is what it must still be.
 */
type Target =
  | { p: "stella"; email: string }
  | { p: "composio-google"; account: string; ref: string }
  | { p: "composio"; account?: string; ref?: string }
  | { p: "unproven" };

const decodeTarget = (raw: string | null): Target | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value.p === "stella" && typeof value.email === "string") return { p: "stella", email: value.email };
    if (value.p === "composio-google" && typeof value.account === "string" && typeof value.ref === "string") {
      return { p: "composio-google", account: value.account, ref: value.ref };
    }
    if (value.p === "unproven" || (value.p === "composio" && typeof value.account !== "string")) return { p: "unproven" };
    if (value.p === "composio") {
      return {
        p: "composio",
        ...(typeof value.account === "string" ? { account: value.account } : {}),
        ...(typeof value.ref === "string" ? { ref: value.ref } : {}),
      };
    }
  } catch {}
  return null;
};

/** A provider request that changed something, kept so a resumed try replays it instead of repeating it. */
type Step = { k: string; r?: unknown; big?: true };

const decodeSteps = (raw: string | null): Step[] => {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? (value as Step[]) : [];
  } catch {
    return [];
  }
};

type Run = {
  requestId: string;
  marker: string;
  pinned: Target | null;
  steps: Step[];
  /** A request that changes something left and hasn't come back: its outcome is the provider's to tell. */
  mutationInFlight: boolean;
  /** An earlier try's checkpoints don't match what this one does: what happened can't be told apart. */
  unresumable: boolean;
  /** Another try took this request over while this one waited: it neither sends nor settles anything. */
  superseded: boolean;
};

const alreadyCompleted = (): IntegrationRunAlreadyCompleted => ({
  status: "already_completed",
  resultAvailable: false,
  message: "This request already completed earlier. Its full result is no longer kept, so it wasn't run again.",
});

const outcomeUnknown = (retryAfterMs?: number): RpcError =>
  new RpcError(
    "CONFLICT",
    retryAfterMs !== undefined
      ? "An earlier try of this integration request may have gone through. Stella checks before sending it again; try again in a minute."
      : "An earlier try of this integration request may have gone through, so it isn't run again. Check its effect before trying again with a new request.",
    {
      reason: "outcome_unknown",
      ...(retryAfterMs !== undefined ? { retryable: true, retryAfterMs } : {}),
    },
  );

/**
 * Receipts outlive their results: a full result is kept for a day, then the row stays as a compact
 * spent/uncertain record until the request id's horizon, so an old key can't act twice.
 */
const pruneReceipts = (db: OwnerDb, now: number): void => {
  db.run("DELETE FROM integration_call_receipts WHERE updated_at < ?", now - INTEGRATION_REQUEST_ID_HORIZON_MS);
  db.run(
    `UPDATE integration_call_receipts SET result_json = NULL, steps_json = NULL
     WHERE (result_json IS NOT NULL OR steps_json IS NOT NULL) AND state = 'succeeded' AND updated_at < ?`,
    now - RECEIPT_RESULT_RETENTION_MS,
  );
};

const settleReceipt = (db: OwnerDb, requestId: string, state: "succeeded" | "failed" | "unknown", now: number, result?: unknown): void => {
  let resultJson: string | null = null;
  if (state === "succeeded") {
    const encoded = JSON.stringify(result ?? null);
    resultJson = encoded.length <= RECEIPT_RESULT_MAX_CHARS ? encoded : null;
  }
  db.run(
    `UPDATE integration_call_receipts SET state = ?, result_json = ?, updated_at = ?,
       steps_json = CASE WHEN ? = 'succeeded' THEN NULL ELSE steps_json END
     WHERE request_id = ? AND state = 'dispatching'`,
    state,
    resultJson,
    now,
    state,
    requestId,
  );
};

/**
 * Before receipts, Stella's own Google route kept none, so a key first sent to an older server can't be told
 * from a new one. For a day after this owner's cutover (the old receipts' horizon) a change-making Google
 * request is accepted only from a client that minted its id for this request; older clients are asked to update.
 */
const guardPreReceiptReplay = (ctx: OwnerContext, args: IntegrationCalls["integrations.run"]["args"]): void => {
  if (!isStellaGoogleIntegration(args.id)) return;
  const action = googleAction(args.id, args.action);
  if (!action || action.annotations?.readOnlyHint === true) return;
  if (clientHas(ctx.client, CLIENT_CAPABILITY.freshConnectorRequestId)) return;
  const cutover = ctx.db.one<{ applied_at: number }>(
    "SELECT applied_at FROM _owner_migrations WHERE id = ?",
    INTEGRATION_RECEIPT_RESULTS_MIGRATION.id,
  )?.applied_at;
  if (cutover === undefined || ctx.now - cutover >= PRE_RECEIPT_REPLAY_WINDOW_MS) return;
  throw clientUpgradeRequired("run Google actions that change things");
};

type Claim =
  | { kind: "claimed"; run: Run; reconcileSince: number | null }
  | { kind: "replay"; result: unknown };

/**
 * One effect per request id, whichever provider serves it: a repeat gets the recorded result (or "already
 * completed" once that is no longer kept), a request still running is refused, and a try that may have reached
 * the provider is settled only by finding its effect there: it is never sent again, because a missing copy proves
 * nothing. A definite rejection, or a try that stopped before its request left, resumes from its checkpoints.
 */
const claimReceipt = (
  ctx: OwnerContext,
  args: IntegrationCalls["integrations.run"]["args"],
  fingerprint: string,
  marker: string,
): Claim => {
  pruneReceipts(ctx.db, ctx.now);
  const requestId = args.requestId;
  const row = ctx.db.one<ReceiptRow>(
    `SELECT fingerprint, state, result_json, created_at, updated_at, target, steps_json, undispatched
     FROM integration_call_receipts WHERE request_id = ?`,
    requestId,
  );
  const runOf = (from: ReceiptRow | null): Run => ({
    requestId,
    marker,
    pinned: decodeTarget(from?.target ?? null),
    steps: decodeSteps(from?.steps_json ?? null),
    mutationInFlight: false,
    unresumable: false,
    superseded: false,
  });
  if (!row) {
    guardPreReceiptReplay(ctx, args);
    ctx.db.run(
      `INSERT INTO integration_call_receipts (request_id, fingerprint, state, created_at, updated_at, undispatched)
       VALUES (?, ?, 'dispatching', ?, ?, 1)`,
      requestId,
      fingerprint,
      ctx.now,
      ctx.now,
    );
    return { kind: "claimed", run: runOf(null), reconcileSince: null };
  }
  if (row.fingerprint !== fingerprint) {
    throw new RpcError("CONFLICT", "This integration request id was already used for a different request.", { reason: "request_reused" });
  }
  if (row.state === "succeeded") {
    return { kind: "replay", result: row.result_json !== null ? (JSON.parse(row.result_json) as unknown) : alreadyCompleted() };
  }
  if (row.state === "failed") {
    ctx.db.run(
      "UPDATE integration_call_receipts SET state = 'dispatching', result_json = NULL, updated_at = ?, undispatched = 1 WHERE request_id = ? AND state = 'failed'",
      ctx.now,
      requestId,
    );
    return { kind: "claimed", run: runOf(row), reconcileSince: null };
  }
  if (row.state === "dispatching" && ctx.now - row.updated_at < RECEIPT_DISPATCH_LEASE_MS) {
    throw new RpcError("CONFLICT", "This integration request is still running.", { reason: "request_in_flight" });
  }
  if (row.state === "dispatching" && row.undispatched === 1) {
    ctx.db.run(
      "UPDATE integration_call_receipts SET updated_at = ? WHERE request_id = ? AND state = 'dispatching' AND undispatched = 1",
      ctx.now,
      requestId,
    );
    return { kind: "claimed", run: runOf(row), reconcileSince: null };
  }
  const pinned = decodeTarget(row.target);
  const reconcilable =
    (pinned?.p === "stella" || pinned?.p === "composio-google") &&
    decodeSteps(row.steps_json).length === 0 &&
    googleActionReconcilable(args.id, args.action);
  if (!reconcilable) {
    if (row.state === "dispatching") {
      ctx.db.run("UPDATE integration_call_receipts SET state = 'unknown', updated_at = ? WHERE request_id = ?", ctx.now, requestId);
    }
    throw outcomeUnknown();
  }
  const settling = RECONCILE_SETTLE_MS - (ctx.now - row.updated_at);
  if (settling > 0) throw outcomeUnknown(settling);
  ctx.db.run(
    "UPDATE integration_call_receipts SET state = 'dispatching', updated_at = ? WHERE request_id = ? AND state IN ('unknown', 'dispatching')",
    ctx.now,
    requestId,
  );
  return { kind: "claimed", run: runOf(row), reconcileSince: row.created_at };
};

const pinTarget = (ctx: OwnerContext, run: Run, target: Target): Target => {
  ctx.db.run(
    "UPDATE integration_call_receipts SET target = ?, updated_at = ? WHERE request_id = ? AND state = 'dispatching'",
    JSON.stringify(target),
    Date.now(),
    run.requestId,
  );
  run.pinned = target;
  return target;
};

const targetUnproven = (): RpcError =>
  new RpcError(
    "CONFLICT",
    "An earlier version of Stella started this request without recording which account it went to, so it wasn't sent again. Send it as a new request.",
    { reason: "target_unavailable" },
  );

const targetGone = (label: string): RpcError =>
  new RpcError(
    "CONFLICT",
    `This request first went to ${label}, which isn't connected the same way any more, so it wasn't sent anywhere else. Reconnect it, or send a new request.`,
    { reason: "target_unavailable" },
  );

/**
 * Marks the next change-making request as possibly sent, in the same step as it leaves. Only the try whose
 * checkpoints match the receipt and whose request has provably not left yet may send it.
 */
const leaveUndispatched = (ctx: OwnerContext, run: Run): void => {
  const row = ctx.db.one<{ state: string; steps_json: string | null; undispatched: number | null }>(
    "SELECT state, steps_json, undispatched FROM integration_call_receipts WHERE request_id = ?",
    run.requestId,
  );
  if (row?.state !== "dispatching" || row.undispatched !== 1 || decodeSteps(row.steps_json).length !== run.steps.length) {
    run.superseded = true;
    throw new RpcError("CONFLICT", "This integration request is still running.", { reason: "request_in_flight" });
  }
  ctx.db.run(
    "UPDATE integration_call_receipts SET undispatched = 0, updated_at = ? WHERE request_id = ? AND state = 'dispatching'",
    Date.now(),
    run.requestId,
  );
  run.mutationInFlight = true;
};

/**
 * Records each change-making provider request as it completes and replays recorded ones in order, so a
 * retry of a multi-step action (create a document, then fill it) continues instead of repeating step one.
 */
const checkpointed = (ctx: OwnerContext, run: Run, get: Fetcher): Fetcher => {
  let position = 0;
  return async (url, init = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "GET" || method === "HEAD") return await get(url, init);
    const index = position++;
    const key = (await sha256Hex(`${method} ${url}`)).slice(0, 32);
    const done = run.steps[index];
    if (done) {
      if (done.k !== key || done.big) {
        run.unresumable = true;
        throw outcomeUnknown();
      }
      return done.r;
    }
    leaveUndispatched(ctx, run);
    const result = await get(url, init);
    run.mutationInFlight = false;
    const encoded = JSON.stringify(result ?? null);
    run.steps.push(encoded.length <= RECEIPT_RESULT_MAX_CHARS ? { k: key, r: JSON.parse(encoded) as unknown } : { k: key, big: true });
    ctx.db.run(
      "UPDATE integration_call_receipts SET steps_json = ?, updated_at = ?, undispatched = 1 WHERE request_id = ? AND state = 'dispatching'",
      JSON.stringify(run.steps),
      Date.now(),
      run.requestId,
    );
    return result;
  };
};

/** Whether the provider definitely did not carry out the request now failing. A 408, a 5xx or a lost answer may have. */
const definitelyNotRun = (error: unknown, run: Run): boolean => {
  if (run.unresumable) return false;
  if (!run.mutationInFlight) return true;
  const status =
    error instanceof GoogleRpcError ? error.googleStatus : error instanceof GoogleApiError ? error.status : null;
  if (status !== null) return status >= 400 && status < 500 && status !== 408;
  return composioDefinitelyRejected(error);
};

const withComposioGoogleFetcher = async <T>(
  ctx: OwnerContext,
  integrationId: string,
  target: { account: string; ref: string },
  use: (get: Fetcher) => Promise<T>,
): Promise<T> => {
  const connection = connectionOf(ctx.db, integrationId);
  if (!connection) throw new RpcError("CONFLICT", "Connect this integration before using it.", { reason: "not_connected" });
  const config = requireComposio(ctx.env);
  const account = await resolveIntegrationAccount(ctx, config, { id: integrationId, toolkit: connection.toolkit }, target.ref);
  if (account.accountId !== target.account) throw targetGone(target.ref);
  const get = proxyFetcher(connection.toolkit, (request) =>
    composioExecute(config, account.sessionId, { proxy: request }),
  );
  try {
    return await use(get);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    const mapped = googleRpcError(error);
    if (mapped !== error) throw mapped;
    console.error(JSON.stringify({
      event: "integration_google_proxy_failed",
      integrationId,
      message: error instanceof Error ? error.message : String(error),
    }));
    throw new RpcError("UNAVAILABLE", "Could not run the integration action.", { retryable: false });
  }
};

const pinnedSessionOf = (db: OwnerDbReader, integrationId: string, accountId: string): string | null =>
  db.one<{ session_id: string }>(
    "SELECT session_id FROM integration_pinned_sessions WHERE integration_id = ? AND account_id = ?",
    integrationId,
    accountId,
  )?.session_id ?? null;

const accountSession = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  accountId: string,
): Promise<string> => {
  const known = pinnedSessionOf(ctx.db, integration.id, accountId);
  if (known) return known;
  const sessionId = await createComposioSession(config, await principalOf(ctx), integration.toolkit, {
    connectedAccountId: accountId,
  });
  if (connectionOf(ctx.db, integration.id)) {
    ctx.db.run(
      `INSERT OR IGNORE INTO integration_pinned_sessions (integration_id, account_id, session_id, created_at)
       VALUES (?, ?, ?, ?)`,
      integration.id,
      accountId,
      sessionId,
      Date.now(),
    );
  }
  const stored = pinnedSessionOf(ctx.db, integration.id, accountId);
  if (stored !== sessionId) await deleteComposioSession(config, sessionId).catch(() => undefined);
  if (!stored) throw new RpcError("CONFLICT", "This integration is no longer connected.", { reason: "not_connected" });
  return stored;
};

/**
 * A single-account integration's link session acts as whichever account was connected last, so a retry after a
 * relink would act as someone else. Each request is pinned to the connected account it first resolves to and
 * runs through a session locked to that account; once that account is gone, the retry is refused.
 */
const singleAccountSession = async (
  ctx: OwnerContext,
  config: ComposioConfig,
  integration: IntegrationRef,
  run: Run,
  pinned: Extract<Target, { p: "composio" }> | null,
): Promise<string> => {
  const accounts = await listComposioAccounts(config, integration.toolkit, await principalOf(ctx));
  const listed = new Set(accounts.map((account) => account.id));
  for (const stale of ctx.db.all<{ account_id: string; session_id: string }>(
    "SELECT account_id, session_id FROM integration_pinned_sessions WHERE integration_id = ?",
    integration.id,
  )) {
    if (listed.has(stale.account_id)) continue;
    ctx.db.run(
      "DELETE FROM integration_pinned_sessions WHERE integration_id = ? AND account_id = ?",
      integration.id,
      stale.account_id,
    );
    await deleteComposioSession(config, stale.session_id).catch(() => undefined);
  }
  const active = accounts.filter((account) => account.status === "ACTIVE");
  if (pinned) {
    if (pinned.account === undefined || !active.some((account) => account.id === pinned.account)) {
      throw targetGone(pinned.ref ?? `the ${integration.id} account it was meant for`);
    }
    return await accountSession(ctx, config, integration, pinned.account);
  }
  const latest = active.at(-1);
  if (!latest) throw new RpcError("CONFLICT", "This integration is no longer connected.", { reason: "not_connected" });
  pinTarget(ctx, run, { p: "composio", account: latest.id, ...(latest.identity ? { ref: latest.identity } : {}) });
  return await accountSession(ctx, config, integration, latest.id);
};

const purgePinnedSessions = async (ctx: OwnerContext, config: ComposioConfig, integrationId: string): Promise<void> => {
  for (const row of ctx.db.all<{ session_id: string }>(
    "SELECT session_id FROM integration_pinned_sessions WHERE integration_id = ?",
    integrationId,
  )) {
    await deleteComposioSession(config, row.session_id).catch(() => undefined);
  }
  ctx.db.run("DELETE FROM integration_pinned_sessions WHERE integration_id = ?", integrationId);
};

const resolveGoogleTarget = async (
  ctx: OwnerContext,
  args: IntegrationCalls["integrations.run"]["args"],
): Promise<Target> => {
  const route = await resolveStellaRouteAccount(ctx, args.id, args.account);
  if (route.kind === "stella") return { p: "stella", email: resolveStellaGoogleEmail(ctx, args.id, route.email) };
  const connection = connectionOf(ctx.db, args.id);
  if (!connection) throw new RpcError("CONFLICT", "Connect this integration before using it.", { reason: "not_connected" });
  const account = await resolveIntegrationAccount(
    ctx,
    requireComposio(ctx.env),
    { id: args.id, toolkit: connection.toolkit },
    route.ref,
  );
  return { p: "composio-google", account: account.accountId, ref: account.email ?? route.ref };
};

/** Asks the provider whether an earlier try of this request took effect, through the account it was pinned to. */
const reconcilePinned = async (
  ctx: OwnerContext,
  args: IntegrationCalls["integrations.run"]["args"],
  run: Run,
  sinceMs: number,
): Promise<Reconciled> => {
  const target = run.pinned;
  if (target?.p !== "stella" && target?.p !== "composio-google") return null;
  const reconcile = (get: Fetcher) => reconcileGoogleAction(get, args.id, args.action, run.marker, sinceMs);
  return target.p === "stella"
    ? await withStellaGoogleFetcher(ctx, args.id, target.email, reconcile)
    : await withComposioGoogleFetcher(ctx, args.id, target, reconcile);
};

const runAction = async (
  ctx: OwnerContext,
  args: IntegrationCalls["integrations.run"]["args"],
): Promise<unknown> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "integrations.run",
    { count: 60, windowMs: 60_000 },
    "Too many integration requests. Wait a moment and try again.",
  );
  const fingerprint = await sha256Hex(
    JSON.stringify({
      owner: ctx.ownerId,
      id: args.id,
      action: args.action,
      account: args.account?.trim().toLowerCase() ?? null,
      input: args.input,
    }),
  );
  const marker = `stella-${(await sha256Hex(`${ctx.ownerId}\u0000${args.requestId}`)).slice(0, 32)}`;
  const claim = claimReceipt(ctx, args, fingerprint, marker);
  if (claim.kind === "replay") return claim.result;
  const { run } = claim;
  if (claim.reconcileSince !== null) {
    let settled: Reconciled;
    try {
      settled = await reconcilePinned(ctx, args, run, claim.reconcileSince);
    } catch (error) {
      console.error(JSON.stringify({
        event: "integration_reconcile_failed",
        integrationId: args.id,
        requestId: args.requestId,
        message: error instanceof Error ? error.message : String(error),
      }));
      settled = null;
    }
    if (settled === null) {
      settleReceipt(ctx.db, args.requestId, "unknown", Date.now());
      throw outcomeUnknown();
    }
    settleReceipt(ctx.db, args.requestId, "succeeded", Date.now(), settled.result);
    return settled.result;
  }
  let result: unknown;
  try {
    result = await dispatchAction(ctx, args, run);
  } catch (error) {
    if (run.superseded) throw new RpcError("CONFLICT", "This integration request is still running.", { reason: "request_in_flight" });
    const state = definitelyNotRun(error, run) ? "failed" : "unknown";
    settleReceipt(ctx.db, args.requestId, state, Date.now());
    if (state === "failed" && run.steps.length > 0) {
      throw new RpcError(
        error instanceof RpcError ? error.code : "UNAVAILABLE",
        `Part of this action already happened before it failed (${error instanceof Error ? error.message : "provider error"}). Trying again with the same request id continues from where it stopped.`,
        { reason: "partially_completed", retryable: true },
      );
    }
    if (error instanceof RpcError) throw error;
    console.error(JSON.stringify({
      event: "integration_run_failed",
      integrationId: args.id,
      requestId: args.requestId,
      message: error instanceof Error ? error.message : String(error),
    }));
    throw new RpcError("UNAVAILABLE", "Could not run the integration action.", { retryable: false });
  }
  settleReceipt(ctx.db, args.requestId, "succeeded", Date.now(), result);
  return result;
};

const dispatchAction = async (
  ctx: OwnerContext,
  args: IntegrationCalls["integrations.run"]["args"],
  run: Run,
): Promise<unknown> => {
  const pinned = run.pinned;
  if (pinned?.p === "unproven") throw targetUnproven();
  if (pinned?.p === "stella" || pinned?.p === "composio-google" || (!pinned && (await usesStellaGoogle(ctx, args.id)))) {
    if (!googleAction(args.id, args.action)) throw new RpcError("BAD_REQUEST", "Integration action is not allowed.");
    const target = pinned ?? pinTarget(ctx, run, await resolveGoogleTarget(ctx, args));
    const execute = async (get: Fetcher) =>
      await runGoogleAction(checkpointed(ctx, run, get), args.id, args.action, args.input, { marker: run.marker });
    if (target.p === "stella") {
      if (!stellaGoogleAccounts(ctx.db, args.id).some((account) => (account.email ?? account.id).toLowerCase() === target.email)) {
        throw targetGone(target.email);
      }
      return await withStellaGoogleFetcher(ctx, args.id, target.email, execute);
    }
    if (target.p === "composio-google") return await withComposioGoogleFetcher(ctx, args.id, target, execute);
    throw targetGone(args.id);
  }
  const resolved = await loadIntegrationAction(ctx.env, args.id, args.action);
  if (!resolved) throw new RpcError("BAD_REQUEST", "Integration action is not allowed.");
  const { integration, action } = resolved;
  const connection = connectionOf(ctx.db, integration.id);
  if (!connection) {
    throw new RpcError("CONFLICT", "Connect this integration before using it.", { reason: "not_connected" });
  }
  const config = requireComposio(ctx.env);
  let sessionId = connection.session_id;
  if (isMultiAccountIntegration(integration.id)) {
    const account = await resolveIntegrationAccount(
      ctx,
      config,
      { id: integration.id, toolkit: connection.toolkit },
      pinned?.ref ?? args.account,
    );
    if (pinned?.account !== undefined && account.accountId !== pinned.account) throw targetGone(pinned.ref ?? integration.id);
    if (!pinned) pinTarget(ctx, run, { p: "composio", account: account.accountId, ref: account.email ?? account.label });
    sessionId = account.sessionId;
  } else if (args.account) {
    throw new RpcError("BAD_REQUEST", "This integration connects a single account; omit `account`.");
  } else {
    sessionId = await singleAccountSession(ctx, config, { id: integration.id, toolkit: connection.toolkit }, run, pinned);
  }
  const googleAds =
    integration.toolkit.toLowerCase() === "googleads"
      ? await import("../../integrations/google-ads.js")
      : null;
  let proxy: Record<string, unknown> | null = null;
  if (googleAds) {
    try {
      proxy = googleAds.buildGoogleAdsMutationProxyRequest(integration.toolkit, action.name, args.input);
    } catch {
      throw new RpcError("BAD_REQUEST", "Invalid Google Ads mutation input.");
    }
  }
  if (!(await composioToolkitConnected(config, sessionId, connection.toolkit))) {
    throw new RpcError("CONFLICT", "This integration is no longer connected.", { reason: "not_connected" });
  }
  leaveUndispatched(ctx, run);
  const payload = await composioExecute(
    config,
    sessionId,
    proxy ? { proxy } : { action: action.name, input: args.input },
  );
  return proxy && googleAds ? googleAds.normalizeGoogleAdsProxyResponse(payload) : payload;
};

const toRequest = (row: ConnectRow, now: number): CloudConnectorConnectRequest => ({
  schemaVersion: 1,
  requestId: row.request_id,
  conversationId: row.conversation_id,
  turnId: row.turn_id,
  integrationId: row.integration_id,
  name: row.name,
  ...(row.description ? { description: row.description } : {}),
  ...(row.icon_url ? { iconUrl: row.icon_url } : {}),
  ...(row.category ? { category: row.category } : {}),
  ...(row.reason ? { reason: row.reason } : {}),
  ...(row.add_account === 1 ? { addAccount: true } : {}),
  state:
    LIVE_STATES.includes(row.state as CloudConnectorConnectState) && row.expires_at <= now
      ? "expired"
      : (row.state as CloudConnectorConnectState),
  revision: row.revision,
  expiresAt: row.expires_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const connectRow = (db: OwnerDbReader, requestId: string) =>
  db.one<ConnectRow>("SELECT * FROM connect_requests WHERE request_id = ?", requestId);

const settleConnect = (
  ctx: OwnerContext,
  requestId: string,
  state: CloudConnectorConnectState,
  from: readonly CloudConnectorConnectState[],
  decisionRequestId?: string,
): CloudConnectorConnectRequest | null => {
  const row = connectRow(ctx.db, requestId);
  if (!row) return null;
  const current = toRequest(row, ctx.now);
  const fromState = state === "expired" ? (row.state as CloudConnectorConnectState) : current.state;
  if (!from.includes(fromState)) return current;
  ctx.db.run(
    `UPDATE connect_requests SET state = ?, revision = revision + 1, updated_at = ?,
       decision_request_id = COALESCE(?, decision_request_id)
     WHERE request_id = ?`,
    state,
    ctx.now,
    decisionRequestId ?? null,
    requestId,
  );
  if (!LIVE_STATES.includes(state)) ctx.jobs.cancel(`${EXPIRE_JOB}:${requestId}`);
  return toRequest(connectRow(ctx.db, requestId)!, ctx.now);
};

const trimmed = (max: number): Parser<string | undefined> => (value, path) => {
  if (value === undefined || value === null) return undefined;
  const text = string({ max: max * 4 })(value, path).trim();
  return text ? text.slice(0, max) : undefined;
};

const parseConnectCreate = object({
  conversationId: string({ min: 1, max: 200 }),
  turnId: string({ min: 1, max: 200 }),
  integrationId: string({ min: 1, max: 128 }),
  name: string({ min: 1, max: 480 }),
  description: trimmed(500),
  iconUrl: trimmed(1_000),
  category: trimmed(80),
  reason: trimmed(300),
  addAccount: optional(boolean()),
});

const createConnectRequest = async (ctx: OwnerContext, raw: unknown): Promise<CloudConnectorConnectRequest> => {
  const args = parseConnectCreate(raw);
  const integrationId = args.integrationId.trim().toLowerCase();
  const addAccount = args.addAccount === true && isMultiAccountIntegration(integrationId);
  const baseline = !addAccount
    ? 0
    : connectsWithStellaGoogle(ctx, integrationId)
      ? stellaGoogleAccounts(ctx.db, integrationId).filter((account) => account.connected).length
      : ((await connectionState(ctx, integrationId, { force: true })).accounts ?? []).filter(
          (account) => account.connected,
        ).length;
  const live = ctx.db
    .all<ConnectRow>(
      "SELECT * FROM connect_requests WHERE turn_id = ? AND integration_id = ? ORDER BY created_at DESC LIMIT 4",
      args.turnId,
      integrationId,
    )
    .map((row) => toRequest(row, ctx.now))
    .find((request) => LIVE_STATES.includes(request.state));
  if (live) return live;
  const requestId = `cc-${crypto.randomUUID()}`;
  const expiresAt = ctx.now + CONNECT_REQUEST_TTL_MS;
  ctx.db.run(
    `INSERT INTO connect_requests (request_id, conversation_id, turn_id, integration_id, name,
       description, icon_url, category, reason, state, revision, expires_at, created_at, updated_at,
       add_account, baseline_accounts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?)`,
    requestId,
    args.conversationId,
    args.turnId,
    integrationId,
    args.name.trim().slice(0, 120),
    args.description ?? null,
    args.iconUrl ?? null,
    args.category ?? null,
    args.reason ?? null,
    expiresAt,
    ctx.now,
    ctx.now,
    addAccount ? 1 : 0,
    baseline,
  );
  ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { requestId }, { id: `${EXPIRE_JOB}:${requestId}` });
  return toRequest(connectRow(ctx.db, requestId)!, ctx.now);
};

const parseRequestId = object({ requestId: string({ min: 1, max: 128 }) });

const pollConnectRequest = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<CloudConnectorConnectRequest | null> => {
  const { requestId } = parseRequestId(raw);
  const row = connectRow(ctx.db, requestId);
  if (!row) return null;
  const current = toRequest(row, ctx.now);
  if (current.state === "expired" && row.state !== "expired") {
    return settleConnect(ctx, requestId, "expired", LIVE_STATES);
  }
  // The OAuth hop ends on Composio's hosted page with no callback to us, so
  // each poll of a `connecting` card asks Composio whether it finished.
  if (current.state === "connecting") {
    const state = await connectionState(ctx, row.integration_id, { force: true });
    const done =
      row.add_account === 1
        ? (state.accounts ?? []).filter((account) => account.connected).length > row.baseline_accounts
        : state.connected;
    if (done) return settleConnect(ctx, requestId, "connected", ["connecting"]);
  }
  return current;
};

const decideConnectRequest = async (
  ctx: OwnerContext,
  args: IntegrationCalls["connect.decide"]["args"],
): Promise<IntegrationCalls["connect.decide"]["result"]> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "connect.decide",
    { count: 30, windowMs: 10 * 60_000 },
    "Too many connect decisions. Wait a moment and try again.",
  );
  const row = connectRow(ctx.db, args.requestId);
  if (!row) throw new RpcError("NOT_FOUND", "Connect request not found.");
  const current = toRequest(row, ctx.now);
  if (current.revision !== args.expectedRevision || !LIVE_STATES.includes(current.state)) {
    throw new RpcError("CONFLICT", "This connect request changed. Refresh it and try again.");
  }
  if (args.decision === "decline") {
    return {
      request: settleConnect(ctx, args.requestId, "declined", LIVE_STATES, args.decisionRequestId) ?? current,
    };
  }
  let url: string;
  try {
    if (connectsWithStellaGoogle(ctx, current.integrationId)) {
      url = await stellaGoogleConnectUrl(ctx);
    } else {
      const integration = await loadExecutableIntegration(ctx.env, current.integrationId);
      if (!integration) throw new RpcError("NOT_FOUND", "This integration cannot be connected here.");
      url = await createConnectLink(ctx, requireComposio(ctx.env), integration);
    }
  } catch (error) {
    if (error instanceof RpcError) throw error;
    console.error(JSON.stringify({
      event: "connect_decide_link_failed",
      integrationId: current.integrationId,
      message: error instanceof Error ? error.message : String(error),
    }));
    throw new RpcError("UNAVAILABLE", "Could not create the connection link.");
  }
  const request =
    settleConnect({ ...ctx, now: Date.now() }, args.requestId, "connecting", LIVE_STATES, args.decisionRequestId) ??
    current;
  return { request, url };
};

const pendingConnectRequests = (db: OwnerDbReader, now: number): CloudConnectorConnectRequest[] =>
  db
    .all<ConnectRow>(
      `SELECT * FROM connect_requests WHERE state IN ('pending', 'connecting') AND expires_at > ?
        ORDER BY created_at DESC LIMIT ?`,
      now,
      MAX_PENDING_REQUESTS,
    )
    .map((row) => toRequest(row, now));

const requireXClient = (env: Cloudflare.Env) => {
  const client = xClient(env);
  if (!client || !env.CLOUD_BUILDER_PUBLIC_URL) {
    throw new RpcError("UNAVAILABLE", "X is not configured on this server.");
  }
  return { client, redirectUri: `${env.CLOUD_BUILDER_PUBLIC_URL.replace(/\/+$/u, "")}${X_OAUTH_CALLBACK_PATH}` };
};

const xConnectUrl = async (ctx: OwnerContext): Promise<{ url: string; expiresAt: number }> => {
  const { client, redirectUri } = requireXClient(ctx.env);
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "x.connectUrl",
    { count: 10, windowMs: 10 * 60_000 },
    "Too many X connect requests. Please wait before trying again.",
  );
  const nonce = crypto.randomUUID();
  const codeVerifier = generateCodeVerifier();
  const expiresAt = ctx.now + X_OAUTH_STATE_TTL_MS;
  ctx.db.run("DELETE FROM oauth_nonces WHERE expires_at <= ?", ctx.now);
  ctx.db.run(
    "INSERT INTO oauth_nonces (nonce, kind, data, expires_at) VALUES (?, ?, ?, ?)",
    nonce,
    X_STATE_KIND,
    JSON.stringify({ codeVerifier }),
    expiresAt,
  );
  const state = await signOAuthState(ctx.env, {
    ownerId: ctx.ownerId,
    kind: X_STATE_KIND,
    nonce,
    exp: expiresAt,
  });
  return {
    url: await buildXAuthorizationUrl({ clientId: client.clientId, redirectUri, state, codeVerifier }),
    expiresAt,
  };
};

const readTokenString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const expiresAtOf = (body: XTokenResponse, issuedAt: number): number | null =>
  typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
    ? issuedAt + Math.floor(body.expires_in) * 1000
    : null;

const parseCompleteOAuth = object({
  nonce: string({ min: 1, max: 128 }),
  code: optional(string({ max: 2_048 })),
  error: optional(string({ max: 512 })),
});

const completeXOAuth = async (ctx: OwnerContext, raw: unknown): Promise<{ username: string; connectCode: string }> => {
  const args = parseCompleteOAuth(raw);
  const nonce = ctx.db.one<{ data: string | null; expires_at: number }>(
    "SELECT data, expires_at FROM oauth_nonces WHERE nonce = ? AND kind = ?",
    args.nonce,
    X_STATE_KIND,
  );
  ctx.db.run("DELETE FROM oauth_nonces WHERE nonce = ?", args.nonce);
  if (!nonce || nonce.expires_at <= ctx.now) {
    throw new RpcError("CONFLICT", "Invalid or expired OAuth state. Please start the X connection again.");
  }
  if (args.error) throw new RpcError("BAD_REQUEST", "X authorization was cancelled.");
  if (!args.code) throw new RpcError("BAD_REQUEST", "Missing authorization code.");
  const codeVerifier = readTokenString((JSON.parse(nonce.data ?? "{}") as { codeVerifier?: unknown }).codeVerifier);
  if (!codeVerifier) throw new RpcError("CONFLICT", "Invalid OAuth state. Please start the X connection again.");
  const { client, redirectUri } = requireXClient(ctx.env);
  const token = await requestXToken(client, {
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  const accessToken = readTokenString(token.body.access_token);
  if (!token.ok || !accessToken) {
    console.error(JSON.stringify({
      event: "x_token_exchange_failed",
      status: token.status,
      error: readTokenString(token.body.error),
    }));
    throw new RpcError("BAD_REQUEST", "X token exchange failed. Please retry the connection.");
  }
  const me = await fetch(`${X_API_BASE_URL}/2/users/me`, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  const profile = ((await me.json().catch(() => null)) ?? {}) as { data?: Record<string, unknown> };
  const xUserId = readTokenString(profile.data?.id);
  const username = readTokenString(profile.data?.username);
  if (!me.ok || !xUserId || !username) {
    console.error(JSON.stringify({ event: "x_profile_lookup_failed", status: me.status }));
    throw new RpcError("BAD_REQUEST", "Could not read the connected X account.");
  }
  const scopes = parseXScope(token.body.scope);
  const connectCode = issueOAuthClaim(ctx, "x", {
    xUserId,
    username,
    name: readTokenString(profile.data?.name),
    accessToken,
    refreshToken: readTokenString(token.body.refresh_token),
    scopes: scopes.length > 0 ? scopes : [...X_OAUTH_SCOPES],
    accessTokenExpiresAt: expiresAtOf(token.body, Date.now()),
  });
  return { username, connectCode };
};

const xFinishConnect = (ctx: OwnerContext, args: { connectCode: string }): { username: string } => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "x.finishConnect",
    { count: 20, windowMs: 60 * 60_000 },
    "Too many X connect attempts. Wait a few minutes and try again.",
  );
  const claim = redeemOAuthClaim(ctx, "x", args.connectCode);
  const xUserId = readTokenString(claim?.xUserId);
  const username = readTokenString(claim?.username);
  const accessToken = readTokenString(claim?.accessToken);
  if (!claim || !xUserId || !username || !accessToken) {
    throw new RpcError(
      "CONFLICT",
      "That X connect code has expired, was already used, or belongs to another Stella account. Start the X connection again from this account.",
    );
  }
  const expiresAt = claim.accessTokenExpiresAt;
  ctx.db.run(
    `INSERT INTO x_tokens (id, x_user_id, username, name, access_token, refresh_token, scopes,
       access_token_expires_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET x_user_id = excluded.x_user_id, username = excluded.username,
       name = excluded.name, access_token = excluded.access_token,
       refresh_token = excluded.refresh_token, scopes = excluded.scopes,
       access_token_expires_at = excluded.access_token_expires_at, updated_at = excluded.updated_at`,
    xUserId,
    username,
    readTokenString(claim.name),
    accessToken,
    readTokenString(claim.refreshToken),
    JSON.stringify(claim.scopes),
    typeof expiresAt === "number" ? expiresAt : null,
    ctx.now,
  );
  return { username };
};

const parseSlackInstallClaim = object({
  teamId: string({ min: 1, max: 32 }),
  installer: string({ max: 32 }),
});

const redeemSlackInstallClaim = (
  ctx: OwnerContext,
  args: { code: string },
): { teamId: string; installer: string } | null => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "slack.redeemInstallClaim",
    { count: 20, windowMs: 60 * 60_000 },
    "Too many Slack install attempts. Wait a few minutes and try again.",
  );
  const claim = redeemOAuthClaim(ctx, "slack_install", args.code);
  return claim ? parseSlackInstallClaim(claim) : null;
};

const xConnections = (db: OwnerDbReader): { connections: XConnection[] } => {
  const row = db.one<XTokenRow>("SELECT * FROM x_tokens WHERE id = 1");
  return {
    connections: row
      ? [
          {
            xUserId: row.x_user_id,
            username: row.username,
            ...(row.name ? { name: row.name } : {}),
            scopes: JSON.parse(row.scopes) as string[],
            updatedAt: row.updated_at,
            ...(row.access_token_expires_at !== null
              ? { accessTokenExpiresAt: row.access_token_expires_at }
              : {}),
          },
        ]
      : [],
  };
};

const X_EXPIRED = "X connection expired. Reconnect X in Stella.";
const xRefreshing = new Map<string, Promise<string>>();

const readXTokens = (ctx: OwnerContext): XTokenRow => {
  const row = ctx.db.one<XTokenRow>("SELECT * FROM x_tokens WHERE id = 1");
  if (!row) throw new RpcError("FORBIDDEN", "X is not connected. Run `stella-x-api connect` first.");
  return row;
};

const freshXAccess = (row: XTokenRow): string | null =>
  row.access_token_expires_at === null || row.access_token_expires_at > Date.now() + X_REFRESH_SKEW_MS
    ? row.access_token
    : null;

const xAccessToken = async (ctx: OwnerContext): Promise<string> => {
  const row = readXTokens(ctx);
  const fresh = freshXAccess(row);
  if (fresh) return fresh;
  let run = xRefreshing.get(ctx.ownerId);
  if (!run) {
    run = refreshXAccess(ctx, row).finally(() => xRefreshing.delete(ctx.ownerId));
    xRefreshing.set(ctx.ownerId, run);
  }
  return await run;
};

const refreshXAccess = async (ctx: OwnerContext, row: XTokenRow): Promise<string> => {
  const client = xClient(ctx.env);
  if (!row.refresh_token || !client) throw new RpcError("FORBIDDEN", X_EXPIRED);
  const token = await requestXToken(client, { grant_type: "refresh_token", refresh_token: row.refresh_token });
  const accessToken = readTokenString(token.body.access_token);
  if (!token.ok || !accessToken) {
    const current = readXTokens(ctx);
    const replaced = current.refresh_token !== row.refresh_token ? freshXAccess(current) : null;
    if (replaced) return replaced;
    console.error(JSON.stringify({ event: "x_token_refresh_failed", status: token.status }));
    throw new RpcError("FORBIDDEN", X_EXPIRED);
  }
  const now = Date.now();
  const scopes = parseXScope(token.body.scope);
  ctx.db.run(
    `UPDATE x_tokens SET access_token = ?, refresh_token = COALESCE(?, refresh_token),
       scopes = COALESCE(?, scopes), access_token_expires_at = ?, updated_at = ?
     WHERE id = 1 AND refresh_token = ?`,
    accessToken,
    readTokenString(token.body.refresh_token),
    scopes.length > 0 ? JSON.stringify(scopes) : null,
    expiresAtOf(token.body, now),
    now,
    row.refresh_token,
  );
  const current = readXTokens(ctx);
  return current.access_token === accessToken ? accessToken : (freshXAccess(current) ?? accessToken);
};

const X_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

const xRequest = async (
  ctx: OwnerContext,
  args: IntegrationCalls["x.request"]["args"],
): Promise<{ status: number; payload: unknown }> => {
  const method = (args.method ?? "GET").toUpperCase();
  const rawPath = args.path.trim();
  const path = rawPath.startsWith(`${X_API_BASE_URL}/2/`) ? rawPath.slice(X_API_BASE_URL.length) : rawPath;
  if (!(X_METHODS as readonly string[]).includes(method) || !path.startsWith("/2/")) {
    throw new RpcError("BAD_REQUEST", "Provide method and an X API v2 path such as /2/users/me.");
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "x.request",
    { count: 120, windowMs: 60_000 },
    "Too many X requests. Wait a moment and try again.",
  );
  const accessToken = await xAccessToken(ctx);
  const url = new URL(path, X_API_BASE_URL);
  for (const [key, value] of Object.entries(args.query ?? {})) {
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
  }
  const upstream = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(method === "GET" ? {} : { "content-type": "application/json" }),
    },
    ...(method === "GET" || args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = (upstream.headers.get("content-type") ?? "").includes("application/json")
    ? await upstream.json().catch(() => null)
    : { text: await upstream.text().catch(() => "") };
  return { status: upstream.status, payload };
};

const purgeIntegrations = async (
  ctx: OwnerContext,
  mode: "reset" | "delete",
): Promise<{ pending: boolean }> => {
  for (const { request_id } of ctx.db.all<{ request_id: string }>("SELECT request_id FROM connect_requests")) {
    ctx.jobs.cancel(`${EXPIRE_JOB}:${request_id}`);
  }
  ctx.db.run("DELETE FROM connect_requests");
  ctx.db.run("DELETE FROM integration_call_receipts");
  ctx.db.run("DELETE FROM oauth_nonces");
  if (mode === "reset") return { pending: false };

  const rows = ctx.db.all<{ integration_id: string; toolkit: string; session_id: string }>(
    "SELECT integration_id, toolkit, session_id FROM integration_connections LIMIT ?",
    PURGE_BATCH,
  );
  if (rows.length > 0) {
    const config = composioConfig(ctx.env);
    if (!config) {
      console.error(JSON.stringify({ event: "integration_purge_unconfigured" }));
      return { pending: true };
    }
    const userId = await principalOf(ctx);
    for (const row of rows) {
      try {
        await purgeIntegrationAccountSessions(ctx, config, row.integration_id);
        await purgePinnedSessions(ctx, config, row.integration_id);
        await purgeComposioConnection(config, {
          sessionId: row.session_id,
          toolkit: row.toolkit,
          userId,
        });
        ctx.db.run("DELETE FROM integration_connections WHERE integration_id = ?", row.integration_id);
      } catch (error) {
        console.error(JSON.stringify({
          event: "integration_purge_failed",
          integrationId: row.integration_id,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    if (ctx.db.one("SELECT 1 AS left FROM integration_connections LIMIT 1")) return { pending: true };
  }
  await purgeStellaGoogleAccounts(ctx);
  ctx.db.run("DELETE FROM integration_accounts");
  ctx.db.run("DELETE FROM integration_pinned_sessions");
  ctx.db.run("DELETE FROM integration_settings");
  ctx.db.run("DELETE FROM integration_principal");
  ctx.db.run("DELETE FROM x_tokens");
  return { pending: false };
};

const integrationId = (): Parser<string> => (value, path) => {
  const id = string({ min: 1, max: 128 })(value, path).trim().toLowerCase();
  if (!SAFE_INTEGRATION_ID.test(id)) throw new RpcError("BAD_REQUEST", "Integration id is invalid.");
  return id;
};

const jsonObject = (maxBytes: number): Parser<Record<string, unknown>> => (value, path) => {
  const parsed = json({ maxBytes })(value, path);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RpcError("BAD_REQUEST", `${path || "value"} must be an object.`);
  }
  return parsed as Record<string, unknown>;
};

const parseRun = object({
  id: integrationId(),
  action: string({ min: 2, max: 128, pattern: SAFE_ACTION_NAME }),
  input: jsonObject(512 * 1024),
  requestId: string({ min: 8, max: 128, pattern: SAFE_REQUEST_ID }),
  account: optional(string({ min: 1, max: 320 })),
});

const parseAccountChange = object({
  id: integrationId(),
  account: string({ min: 1, max: 320 }),
});

const accountTarget = async (
  ctx: OwnerContext,
  id: string,
): Promise<{ config: ComposioConfig; integration: IntegrationRef }> => {
  if (!isMultiAccountIntegration(id)) {
    throw new RpcError("BAD_REQUEST", "This integration connects a single account.");
  }
  const config = requireComposio(ctx.env);
  const integration = integrationRef(ctx.db, id);
  if (!integration) {
    throw new RpcError("CONFLICT", "Connect this integration before using it.", { reason: "not_connected" });
  }
  return { config, integration };
};

const accountChangeFailed = (error: unknown, event: string, id: string): never => {
  if (error instanceof RpcError) throw error;
  console.error(JSON.stringify({
    event,
    integrationId: id,
    message: error instanceof Error ? error.message : String(error),
  }));
  throw new RpcError("UNAVAILABLE", "Could not update the connected accounts. Try again.");
};

export const integrationsDomain = {
  name: "integrations",
  migrations: [
    INTEGRATIONS_MIGRATION,
    INTEGRATION_ACCOUNTS_MIGRATION,
    INTEGRATION_SETTINGS_MIGRATION,
    GOOGLE_ACCOUNTS_MIGRATION,
    INTEGRATION_ACCOUNT_PREFERENCE_MIGRATION,
    INTEGRATION_RECEIPT_RESULTS_MIGRATION,
    GOOGLE_GRANT_ID_MIGRATION,
    INTEGRATION_RECEIPT_TOMBSTONES_MIGRATION,
    GOOGLE_GRANT_GUARD_MIGRATION,
    INTEGRATION_ACCOUNT_PINS_MIGRATION,
    INTEGRATION_RECEIPT_UNDISPATCHED_MIGRATION,
  ],
  calls: {
    "integrations.connections": {
      scope: "owner",
      parse: empty(),
      handler: listConnections,
    },
    "integrations.status": {
      scope: "owner",
      parse: object({ id: integrationId() }),
      handler: async (ctx, args) => {
        if (!(isStellaGoogleIntegration(args.id) && stellaGoogleAvailable(ctx.env))) {
          await requireIntegration(ctx.env, args.id);
        }
        const state = await connectionState(ctx, args.id, { force: true });
        return state;
      },
    },
    "integrations.connectLink": {
      scope: "owner",
      parse: object({ id: integrationId(), addAccount: optional(boolean()) }),
      handler: (ctx, args) => connectLink(ctx, args.id),
    },
    "integrations.finishConnect": {
      scope: "owner",
      parse: object({ connectCode: string({ min: 1, max: 64 }) }),
      handler: (ctx, args) => finishStellaGoogleConnect(ctx, args.connectCode),
    },
    "integrations.googleProvider": {
      scope: "owner",
      parse: empty(),
      handler: googleProviderState,
    },
    "integrations.setGoogleProvider": {
      scope: "owner",
      parse: object({ provider: literal("stella", "composio") }),
      handler: (ctx, args) => setGoogleProvider(ctx, args.provider),
    },
    "integrations.setPrimaryAccount": {
      scope: "owner",
      parse: parseAccountChange,
      handler: async (ctx, args) => {
        if (await usesStellaGoogle(ctx, args.id)) {
          const target = await resolveStellaRouteAccount(ctx, args.id, args.account);
          if (target.kind === "composio") {
            const { config, integration } = await accountTarget(ctx, args.id);
            await setPrimaryIntegrationAccount(ctx, config, integration, target.ref);
            setGooglePrimaryChoice(ctx, args.id, "composio");
          } else {
            setPrimaryStellaGoogleAccount(ctx, args.id, args.account);
            setGooglePrimaryChoice(ctx, args.id, "stella");
          }
          return { accounts: (await stellaRouteAccounts(ctx, args.id)).accounts };
        }
        const { config, integration } = await accountTarget(ctx, args.id);
        try {
          return { accounts: await setPrimaryIntegrationAccount(ctx, config, integration, args.account) };
        } catch (error) {
          return accountChangeFailed(error, "integration_set_primary_failed", args.id);
        }
      },
    },
    "integrations.removeAccount": {
      scope: "owner",
      parse: parseAccountChange,
      handler: async (ctx, args) => {
        enforceOwnerRateLimit(
          ctx.db,
          ctx.now,
          "integrations.removeAccount",
          { count: 20, windowMs: 10 * 60_000 },
          "Too many account changes. Wait a moment and try again.",
        );
        if (await usesStellaGoogle(ctx, args.id)) {
          const target = await resolveStellaRouteAccount(ctx, args.id, args.account);
          if (target.kind === "composio") {
            const { config, integration } = await accountTarget(ctx, args.id);
            try {
              await removeIntegrationAccount(ctx, config, integration, target.ref);
            } catch (error) {
              return accountChangeFailed(error, "integration_remove_account_failed", args.id);
            }
          } else {
            await removeStellaGoogleAccount(ctx, args.id, args.account);
          }
          if (!(await usesStellaGoogle(ctx, args.id))) {
            return { accounts: (await composioConnectionState(ctx, args.id, { force: true })).accounts ?? [] };
          }
          return { accounts: (await stellaRouteAccounts(ctx, args.id, { force: true })).accounts };
        }
        const { config, integration } = await accountTarget(ctx, args.id);
        try {
          return { accounts: await removeIntegrationAccount(ctx, config, integration, args.account) };
        } catch (error) {
          return accountChangeFailed(error, "integration_remove_account_failed", args.id);
        }
      },
    },
    "integrations.run": {
      scope: "owner",
      parse: parseRun,
      handler: runAction,
    },
    "connect.decide": {
      scope: "owner",
      parse: object({
        requestId: string({ min: 1, max: 128 }),
        expectedRevision: number({ int: true, min: 0 }),
        decisionRequestId: string({ min: 1, max: 128 }),
        decision: literal("connect", "decline"),
      }),
      handler: decideConnectRequest,
    },
    "x.connectUrl": {
      scope: "owner",
      parse: empty(),
      handler: xConnectUrl,
    },
    "x.finishConnect": {
      scope: "owner",
      parse: object({ connectCode: string({ min: 1, max: 64 }) }),
      handler: xFinishConnect,
    },
    "slack.redeemInstallClaim": {
      scope: "owner",
      parse: object({ code: string({ min: 1, max: 64 }) }),
      handler: redeemSlackInstallClaim,
    },
    "x.connections": {
      scope: "owner",
      parse: empty(),
      handler: (ctx) => xConnections(ctx.db),
    },
    "x.request": {
      scope: "owner",
      parse: object({
        method: optional(string({ max: 10 })),
        path: string({ min: 1, max: 2_048 }),
        query: optional(jsonObject(64 * 1024)),
        body: optional(json({ maxBytes: 512 * 1024 })),
      }),
      handler: xRequest,
    },
  },
  views: {
    "connect.pending": {
      parse: empty(),
      read: (ctx) => pendingConnectRequests(ctx.db, ctx.now),
    },
  },
  jobs: {
    [EXPIRE_JOB]: {
      run: (ctx, payload) => {
        const requestId = (payload as { requestId?: unknown } | null)?.requestId;
        if (typeof requestId === "string") settleConnect(ctx, requestId, "expired", LIVE_STATES);
      },
    },
  },
  internal: {
    "connect.request": createConnectRequest,
    "connect.poll": pollConnectRequest,
    "connect.cancel": (ctx, raw) => settleConnect(ctx, parseRequestId(raw).requestId, "canceled", LIVE_STATES),
    "integrations.connections": (ctx) => listConnections(ctx),
    "integrations.run": (ctx, raw) => runAction(ctx, parseRun(raw)),
    "x.completeOAuth": completeXOAuth,
    "google.completeOAuth": completeStellaGoogleOAuth,
    "integrations.finishConnect": (ctx, raw) =>
      finishStellaGoogleConnect(ctx, object({ connectCode: string({ min: 1, max: 64 }) })(raw).connectCode),
    "integrations.googleRoutes": (ctx) => googleRoutes(ctx),
    "slack.installClaim": (ctx, raw) => ({
      code: issueOAuthClaim(ctx, "slack_install", parseSlackInstallClaim(raw)),
    }),
  },
  purge: purgeIntegrations,
} satisfies OwnerDomain;
