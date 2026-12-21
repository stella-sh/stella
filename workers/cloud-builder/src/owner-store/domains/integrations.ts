import {
  INTEGRATION_REQUEST_ID_HORIZON_MS,
  X_OAUTH_CALLBACK_PATH,
  type IntegrationCalls,
  type IntegrationRunAlreadyCompleted,
  type XConnection,
} from "@stella/contracts/backend/integrations";
import { CLIENT_CAPABILITY } from "@stella/contracts/backend/client-capabilities";
import type {
  CloudConnectorConnectRequest,
  CloudConnectorConnectState,
} from "@stella/contracts/cloud-connector-connect";
import { sha256Hex } from "../../hash.js";
import { SAFE_ACTION_NAME, SAFE_INTEGRATION_ID } from "../../integrations/catalog.js";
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
import { ownerMigrationAppliedAt } from "../owner-schema.js";
import { signOAuthState } from "../../oauth-state.js";
import { issueOAuthClaim, oauthClaimWaitingSince, redeemOAuthClaim } from "../oauth-claims.js";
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
const RECEIPT_RESULT_RETENTION_MS = 24 * 60 * 60_000;
const PRE_RECEIPT_REPLAY_WINDOW_MS = 24 * 60 * 60_000;
const RECEIPT_RESULT_MAX_CHARS = 256 * 1024;
const RECEIPT_DISPATCH_LEASE_MS = 2 * 60_000;
const RECONCILE_SETTLE_MS = RECEIPT_DISPATCH_LEASE_MS;
const X_REFRESH_SKEW_MS = 60_000;
const EXPIRE_JOB = "connect.expire";
const LIVE_STATES: readonly CloudConnectorConnectState[] = ["pending", "connecting"];
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/u;

export const INTEGRATION_RECEIPT_RESULTS_MIGRATION = {
  id: "integrations.6-receipt-results",
  statements: ["ALTER TABLE integration_call_receipts ADD COLUMN result_json TEXT"],
};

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

const requireGoogleService = (ctx: OwnerContext, id: string): void => {
  if (!isStellaGoogleIntegration(id)) throw new RpcError("NOT_FOUND", "This integration is not available.");
  if (!stellaGoogleAvailable(ctx.env)) throw new RpcError("UNAVAILABLE", "Google isn't set up on this server.");
};

const connectionState = (ctx: OwnerContext, id: string) => {
  requireGoogleService(ctx, id);
  const accounts = stellaGoogleAccounts(ctx.db, id);
  return { connected: accounts.some((account) => account.connected), accounts };
};

const connectLink = async (ctx: OwnerContext, id: string): Promise<{ url: string }> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "integrations.connectLink",
    { count: 20, windowMs: 10 * 60_000 },
    "Too many connection attempts. Wait a moment and try again.",
  );
  requireGoogleService(ctx, id);
  return { url: await stellaGoogleConnectUrl(ctx, { service: id }) };
};

const listConnections = (ctx: OwnerContext): IntegrationCalls["integrations.connections"]["result"] => {
  if (!stellaGoogleAvailable(ctx.env) || !hasStellaGoogleAccounts(ctx.db)) return { connections: [] };
  return {
    connections: GOOGLE_SERVICES.map(({ id }) => ({ id, multiAccount: true, ...connectionState(ctx, id) }))
      .filter(({ accounts }) => accounts.length > 0)
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
};

// Historical migrations remain byte-for-byte stable for existing owner ledgers.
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

const NATIVE_GOOGLE_MIGRATION = {
  id: "integrations.12-native-google",
  statements: [
    // Never switch an implicit send to a different mailbox. Preserve only the
    // preferred address, not external account identifiers or session data.
    `CREATE TABLE google_service_defaults (integration_id TEXT PRIMARY KEY, email TEXT)`,
    `INSERT INTO google_service_defaults (integration_id, email)
       SELECT c.integration_id, lower(coalesce(p.email, a.email))
       FROM integration_connections c
       LEFT JOIN integration_account_preferences p ON p.integration_id = c.integration_id
       LEFT JOIN integration_accounts a ON a.integration_id = c.integration_id AND a.account_id = coalesce(
         p.account_id, (SELECT account_id FROM integration_accounts WHERE integration_id = c.integration_id
                          AND (active = 1 OR account_id = '') ORDER BY created_at, account_id LIMIT 1))
       WHERE c.integration_id IN ('gmail','googlecalendar','googledocs','googledrive','googlesheets','googletasks')
         AND (p.account_id IS NOT NULL OR a.account_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM integration_settings WHERE key = 'google_primary:' || c.integration_id AND value = 'stella')
         AND EXISTS (SELECT 1 FROM google_accounts)`,
    // A former Gmail-only connection needs the Email reconnect prompt, not a stored credential.
    `INSERT OR IGNORE INTO google_service_defaults (integration_id, email)
       SELECT 'gmail', NULL FROM integration_connections WHERE integration_id = 'gmail'
         AND NOT EXISTS (SELECT 1 FROM google_accounts WHERE instr(scopes, '"https://www.googleapis.com/auth/gmail.modify"') > 0)`,
    // Keep request-id tombstones so a retry can never dispatch an old action through a new account.
    `UPDATE integration_call_receipts SET target = '{"p":"unproven"}', steps_json = NULL, result_json = NULL
       WHERE target IS NOT NULL AND target NOT LIKE '{"p":"stella",%'`,
    // Old cards can point to external sign-in pages, even for Google services.
    "UPDATE connect_requests SET icon_url = NULL WHERE icon_url IS NOT NULL",
    `UPDATE connect_requests SET state = 'canceled', revision = revision + 1
       WHERE state IN ('pending','connecting')`,
    // Empty the old tables without contracting the schema: the preceding
    // server must still be able to open these stores during a rollback.
    "DELETE FROM integration_pinned_sessions",
    "DELETE FROM integration_account_preferences",
    "DELETE FROM integration_accounts",
    "DELETE FROM integration_connections",
    "DELETE FROM integration_settings",
    "DELETE FROM integration_principal",
  ],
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

type GoogleTarget = { p: "stella"; email: string };
type Target = GoogleTarget | { p: "unproven" };

const decodeTarget = (raw: string | null): Target | null => {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value.p === "stella" && typeof value.email === "string" && value.email.trim()) {
      return { p: "stella", email: value.email };
    }
  } catch {}
  return { p: "unproven" };
};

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
  mutationInFlight: boolean;
  unresumable: boolean;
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

const guardPreReceiptReplay = (ctx: OwnerContext, args: IntegrationCalls["integrations.run"]["args"]): void => {
  if (!isStellaGoogleIntegration(args.id)) return;
  const action = googleAction(args.id, args.action);
  if (!action || action.annotations?.readOnlyHint === true) return;
  if (clientHas(ctx.client, CLIENT_CAPABILITY.freshConnectorRequestId)) return;
  const cutover = ownerMigrationAppliedAt(ctx.db, INTEGRATION_RECEIPT_RESULTS_MIGRATION.id);
  if (cutover === undefined || ctx.now - cutover >= PRE_RECEIPT_REPLAY_WINDOW_MS) return;
  throw clientUpgradeRequired("run Google actions that change things");
};

type Claim =
  | { kind: "claimed"; run: Run; reconcileSince: number | null }
  | { kind: "replay"; result: unknown };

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
    pinned?.p === "stella" &&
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

const pinTarget = (ctx: OwnerContext, run: Run, target: GoogleTarget): GoogleTarget => {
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
    "Stella can't verify the original account, so it didn't send this request again. Check the original result before making a new request.",
    { reason: "target_unavailable" },
  );

const targetGone = (label: string): RpcError =>
  new RpcError(
    "CONFLICT",
    `This request first went to ${label}, which isn't connected the same way any more, so it wasn't sent anywhere else. Reconnect it, or send a new request.`,
    { reason: "target_unavailable" },
  );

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

const definitelyNotRun = (error: unknown, run: Run): boolean => {
  if (run.unresumable) return false;
  if (!run.mutationInFlight) return true;
  const status =
    error instanceof GoogleRpcError ? error.googleStatus : error instanceof GoogleApiError ? error.status : null;
  return status !== null && status >= 400 && status < 500 && status !== 408;
};

const reconcilePinned = async (
  ctx: OwnerContext,
  args: IntegrationCalls["integrations.run"]["args"],
  run: Run,
  sinceMs: number,
): Promise<Reconciled> => {
  const target = run.pinned;
  if (target?.p !== "stella") return null;
  return await withStellaGoogleFetcher(ctx, args.id, target.email, (get) =>
    reconcileGoogleAction(get, args.id, args.action, run.marker, sinceMs),
  );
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
  requireGoogleService(ctx, args.id);
  if (!googleAction(args.id, args.action)) throw new RpcError("BAD_REQUEST", "Integration action is not allowed.");
  const target = pinned ?? pinTarget(ctx, run, {
    p: "stella",
    email: resolveStellaGoogleEmail(ctx, args.id, args.account),
  });
  if (pinned && !stellaGoogleAccounts(ctx.db, args.id).some((account) => account.email === target.email)) {
    throw targetGone(target.email);
  }
  return await withStellaGoogleFetcher(ctx, args.id, target.email, (get) =>
    runGoogleAction(checkpointed(ctx, run, get), args.id, args.action, args.input, { marker: run.marker }),
  );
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
  requireGoogleService(ctx, integrationId);
  const addAccount = args.addAccount === true;
  const baseline = addAccount ? stellaGoogleAccounts(ctx.db, integrationId).filter((account) => account.connected).length : 0;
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
): Promise<(CloudConnectorConnectRequest & { signedInAt?: number }) | null> => {
  const { requestId } = parseRequestId(raw);
  const row = connectRow(ctx.db, requestId);
  if (!row) return null;
  const current = toRequest(row, ctx.now);
  if (current.state === "expired" && row.state !== "expired") {
    return settleConnect(ctx, requestId, "expired", LIVE_STATES);
  }
  // A card still pending settles too when the service got connected another way (Settings, a link).
  if (LIVE_STATES.includes(current.state)) {
    const state = connectionState(ctx, row.integration_id);
    const done =
      row.add_account === 1
        ? state.accounts.filter((account) => account.connected).length > row.baseline_accounts
        : state.connected;
    if (done) return settleConnect(ctx, requestId, "connected", LIVE_STATES);
  }
  // Google sign-in for this card finished (a connect code was issued after the user tapped Connect, which is
  // when the card became "connecting") and nothing has redeemed it yet. Only the time is told.
  if (current.state === "connecting") {
    const signedInAt = oauthClaimWaitingSince(ctx.db, "google", row.updated_at, ctx.now);
    if (signedInAt !== null) return { ...current, signedInAt };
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
    requireGoogleService(ctx, current.integrationId);
    url = await stellaGoogleConnectUrl(ctx, { service: current.integrationId });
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
  if (!row) throw new RpcError("FORBIDDEN", "X is not connected.");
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

  await purgeStellaGoogleAccounts(ctx);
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

const parseXFinishConnect = object({ connectCode: string({ min: 1, max: 64 }) });

const parseXRequest = object({
  method: optional(string({ max: 10 })),
  path: string({ min: 1, max: 2_048 }),
  query: optional(jsonObject(64 * 1024)),
  body: optional(json({ maxBytes: 512 * 1024 })),
});

const parseAccountChange = object({
  id: integrationId(),
  account: string({ min: 1, max: 320 }),
});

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
    NATIVE_GOOGLE_MIGRATION,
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
      handler: (ctx, args) => connectionState(ctx, args.id),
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
    "integrations.setPrimaryAccount": {
      scope: "owner",
      parse: parseAccountChange,
      handler: (ctx, args) => {
        requireGoogleService(ctx, args.id);
        return { accounts: setPrimaryStellaGoogleAccount(ctx, args.id, args.account) };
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
        requireGoogleService(ctx, args.id);
        return { accounts: await removeStellaGoogleAccount(ctx, args.id, args.account) };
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
      parse: parseXFinishConnect,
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
      parse: parseXRequest,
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
    "x.connectUrl": (ctx) => xConnectUrl(ctx),
    "x.finishConnect": (ctx, raw) => xFinishConnect(ctx, parseXFinishConnect(raw)),
    "x.connections": (ctx) => xConnections(ctx.db),
    "x.request": (ctx, raw) => xRequest(ctx, parseXRequest(raw)),
    "google.completeOAuth": completeStellaGoogleOAuth,
    "integrations.finishConnect": (ctx, raw) =>
      finishStellaGoogleConnect(ctx, object({ connectCode: string({ min: 1, max: 64 }) })(raw).connectCode),
    "slack.installClaim": (ctx, raw) => ({
      code: issueOAuthClaim(ctx, "slack_install", parseSlackInstallClaim(raw)),
    }),
  },
  purge: purgeIntegrations,
} satisfies OwnerDomain;
