import type { IntegrationAccount } from "@stella/contracts/backend/integrations";
import { GOOGLE_OAUTH_CALLBACK_PATH } from "@stella/contracts/backend/integrations";
import {
  GOOGLE_OAUTH_SCOPES,
  GOOGLE_OAUTH_STATE_TTL_MS,
  GOOGLE_SERVICES,
  GOOGLE_STATE_KIND,
  GoogleApiError,
  buildGoogleAuthorizationUrl,
  gmailFetcher,
  googleClient,
  googleServiceOf,
  parseGoogleScope,
  readGoogleIdentity,
  requestGoogleToken,
  revokeGoogleToken,
  type Fetcher,
} from "../../integrations/google.js";
import { signOAuthState } from "../../oauth-state.js";
import { object, optional, string } from "../args.js";
import { issueOAuthClaim, redeemOAuthClaim } from "../oauth-claims.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDb, OwnerDbReader } from "../registry.js";

export const GOOGLE_ACCOUNTS_MIGRATION = {
  id: "integrations.4-google-accounts",
  statements: [
    `CREATE TABLE google_accounts (
       email TEXT PRIMARY KEY,
       google_user_id TEXT,
       access_token TEXT NOT NULL,
       refresh_token TEXT,
       scopes TEXT NOT NULL,
       access_token_expires_at INTEGER,
       is_primary INTEGER NOT NULL DEFAULT 0,
       needs_reconnect INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

export const GOOGLE_GRANT_ID_MIGRATION = {
  id: "integrations.7-google-grant-id",
  statements: [
    "ALTER TABLE google_accounts ADD COLUMN grant_id TEXT",
    "UPDATE google_accounts SET grant_id = lower(hex(randomblob(16))) WHERE grant_id IS NULL",
  ],
};

export const GOOGLE_GRANT_GUARD_MIGRATION = {
  id: "integrations.9-google-grant-guard",
  writerFloor: 1,
  statements: [
    "ALTER TABLE google_accounts ADD COLUMN grant_writes INTEGER NOT NULL DEFAULT 0",
    `CREATE TRIGGER google_accounts_grant_guard
       BEFORE UPDATE OF access_token, refresh_token, scopes, access_token_expires_at, needs_reconnect, google_user_id, grant_id
       ON google_accounts
       WHEN NEW.grant_writes IS OLD.grant_writes
     BEGIN
       SELECT RAISE(ABORT, 'google_accounts: a writer without grant ids may not change a Google grant');
     END`,
    `CREATE TRIGGER google_accounts_grant_on_insert
       AFTER INSERT ON google_accounts
       WHEN NEW.grant_id IS NULL
     BEGIN
       UPDATE google_accounts SET grant_id = lower(hex(randomblob(16))), grant_writes = grant_writes + 1
       WHERE email = NEW.email;
     END`,
  ],
};

type GoogleAccountRow = {
  email: string;
  grant_id: string | null;
  google_user_id: string | null;
  access_token: string;
  refresh_token: string | null;
  scopes: string;
  access_token_expires_at: number | null;
  is_primary: number;
  needs_reconnect: number;
  created_at: number;
  updated_at: number;
};

const REFRESH_SKEW_MS = 60_000;
const NOT_CONNECTED = "Google isn't connected. Connect it, then try again.";

const scopesOf = (row: GoogleAccountRow): string[] => {
  try {
    const parsed = JSON.parse(row.scopes) as unknown;
    return Array.isArray(parsed) ? parsed.filter((scope): scope is string => typeof scope === "string") : [];
  } catch {
    return [];
  }
};

const grants = (row: GoogleAccountRow, integrationId: string): boolean => {
  const service = googleServiceOf(integrationId);
  return Boolean(service && scopesOf(row).includes(service.scope));
};

const rowsOf = (db: OwnerDbReader): GoogleAccountRow[] =>
  db.all<GoogleAccountRow>("SELECT * FROM google_accounts ORDER BY is_primary DESC, created_at ASC");

export const hasStellaGoogleAccounts = (db: OwnerDbReader): boolean =>
  Boolean(db.one("SELECT 1 AS found FROM google_accounts LIMIT 1"));

// An existing service-specific primary takes precedence over the shared
// Google primary. Never silently substitute another account if it is absent.
const serviceDefault = (db: OwnerDbReader, integrationId: string) =>
  db.one<{ email: string | null }>("SELECT email FROM google_service_defaults WHERE integration_id = ?", integrationId);

export const gmailNeedsReconnect = (db: OwnerDbReader): boolean => Boolean(serviceDefault(db, "gmail"));

export const stellaGoogleAccounts = (db: OwnerDbReader, integrationId: string): IntegrationAccount[] => {
  const preferred = serviceDefault(db, integrationId);
  return rowsOf(db)
    .filter((row) => grants(row, integrationId))
    .map((row) => ({
      id: row.email,
      email: row.email,
      label: row.email,
      primary: preferred ? preferred.email === row.email : row.is_primary === 1,
      connected: row.needs_reconnect === 0,
    }));
};

const redirectUriOf = (env: Cloudflare.Env): string => {
  const base = env.CLOUD_BUILDER_PUBLIC_URL?.replace(/\/+$/u, "");
  if (!base) throw new RpcError("UNAVAILABLE", "Google isn't set up on this server.");
  return `${base}${GOOGLE_OAUTH_CALLBACK_PATH}`;
};

const requireClient = (env: Cloudflare.Env) => {
  const client = googleClient(env);
  if (!client) throw new RpcError("UNAVAILABLE", "Google isn't set up on this server.");
  return { client, redirectUri: redirectUriOf(env) };
};

let reportedUnavailable = false;

export const stellaGoogleAvailable = (env: Cloudflare.Env): boolean => {
  const available = Boolean(googleClient(env) && env.CLOUD_BUILDER_PUBLIC_URL);
  if (!available && !reportedUnavailable) {
    reportedUnavailable = true;
    const raw = (env as unknown as Record<string, unknown>).GOOGLE_CLOUD_OAUTH_CLIENT_JSON;
    console.warn(JSON.stringify({
      event: "google_cloud_client_unavailable",
      clientJsonType: typeof raw,
      clientJsonLength: typeof raw === "string" ? raw.length : 0,
      clientParsed: Boolean(googleClient(env)),
      publicUrl: Boolean(env.CLOUD_BUILDER_PUBLIC_URL),
    }));
  }
  return available;
};

export const stellaGoogleConnectUrl = async (
  ctx: OwnerContext,
  options: { loginHint?: string; service?: string } = {},
): Promise<string> => {
  const { client, redirectUri } = requireClient(ctx.env);
  const nonce = crypto.randomUUID();
  const expiresAt = ctx.now + GOOGLE_OAUTH_STATE_TTL_MS;
  ctx.db.run("DELETE FROM oauth_nonces WHERE expires_at <= ?", ctx.now);
  ctx.db.run(
    "INSERT INTO oauth_nonces (nonce, kind, data, expires_at) VALUES (?, ?, ?, ?)",
    nonce,
    GOOGLE_STATE_KIND,
    // The service this sign-in is for: its callback connects nothing unless that service was ticked.
    options.service && googleServiceOf(options.service) ? JSON.stringify({ service: options.service }) : null,
    expiresAt,
  );
  const state = await signOAuthState(ctx.env, { ownerId: ctx.ownerId, kind: GOOGLE_STATE_KIND, nonce, exp: expiresAt });
  return buildGoogleAuthorizationUrl({
    clientId: client.clientId,
    redirectUri,
    state,
    ...(options.loginHint ? { loginHint: options.loginHint } : {}),
  });
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

const expiresAtOf = (expiresIn: unknown, issuedAt: number): number | null =>
  typeof expiresIn === "number" && Number.isFinite(expiresIn) ? issuedAt + Math.floor(expiresIn) * 1000 : null;

const parseComplete = object({
  nonce: string({ min: 1, max: 128 }),
  code: optional(string({ max: 2_048 })),
  error: optional(string({ max: 512 })),
});

/** Services a grant's scopes cover, by id (`gmail`, `googlecalendar`). */
export const googleServicesOf = (scopes: readonly string[]): string[] =>
  GOOGLE_SERVICES.filter((service) => scopes.includes(service.scope)).map((service) => service.id);

const requestedServiceOf = (data: string | null): string | undefined => {
  try {
    const service = (JSON.parse(data ?? "null") as { service?: unknown } | null)?.service;
    return typeof service === "string" && googleServiceOf(service) ? service : undefined;
  } catch {
    return undefined;
  }
};

export type StellaGoogleOAuthOutcome =
  /** `connected`: already attached, because Google's address is this Stella account's own. The code still works. */
  | { email: string; connectCode: string; services: string[]; connected: boolean }
  /** Nothing connected: the asked service (or, for a sign-in that asked none, every service) wasn't ticked. */
  | { email: string; missing: { service?: string; name?: string }; retryUrl: string };

/**
 * Whether the Google account that approved is this Stella account's own, by verified address on both
 * sides. A connect link can be forwarded, so whoever approves may not be who started it; the same
 * verified address means the same person, and nothing has to prove which device approved. The two are
 * compared exactly; any difference at all leaves it to the connect code.
 */
const isOwnGoogleAddress = async (
  ctx: OwnerContext,
  verifiedAddress: string | null,
): Promise<boolean> => {
  if (!verifiedAddress) return false;
  try {
    const user = await ctx.env.DB?.prepare('SELECT "email", "emailVerified", "isAnonymous" FROM "user" WHERE "id" = ?')
      .bind(ctx.ownerId)
      .first<{ email: string | null; emailVerified: number | null; isAnonymous: number | null }>();
    return Boolean(user && user.emailVerified === 1 && !user.isAnonymous && user.email === verifiedAddress);
  } catch {
    // Unknown is not a match: the connect code finishes it instead.
    return false;
  }
};

export const completeStellaGoogleOAuth = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<StellaGoogleOAuthOutcome> => {
  const args = parseComplete(raw);
  const nonce = ctx.db.one<{ expires_at: number; data: string | null }>(
    "SELECT expires_at, data FROM oauth_nonces WHERE nonce = ? AND kind = ?",
    args.nonce,
    GOOGLE_STATE_KIND,
  );
  ctx.db.run("DELETE FROM oauth_nonces WHERE nonce = ?", args.nonce);
  if (!nonce || nonce.expires_at <= ctx.now) {
    throw new RpcError("CONFLICT", "This link expired. Start connecting Google again from Stella.");
  }
  if (args.error) throw new RpcError("BAD_REQUEST", "Google sign-in was cancelled.");
  if (!args.code) throw new RpcError("BAD_REQUEST", "Google didn't send a sign-in code. Try again.");
  const { client, redirectUri } = requireClient(ctx.env);
  const token = await requestGoogleToken(client, {
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: redirectUri,
  });
  const accessToken = text(token.body.access_token);
  if (!token.ok || !accessToken) {
    console.error(JSON.stringify({ event: "google_token_exchange_failed", status: token.status, error: text(token.body.error) }));
    throw new RpcError("BAD_REQUEST", "Google sign-in didn't finish. Try again.");
  }
  const identity = await readGoogleIdentity(accessToken);
  if (!identity) throw new RpcError("BAD_REQUEST", "Couldn't read which Google account this is. Try again.");
  const granted = parseGoogleScope(token.body.scope);
  // Google always lists what was granted; an empty list is treated as nothing granted, never as everything.
  const scopes = granted;
  const requested = requestedServiceOf(nonce.data);
  const services = googleServicesOf(scopes);
  const missing = requested ? !services.includes(requested) : services.length === 0;
  const own = !missing && (await isOwnGoogleAddress(ctx, identity.verifiedAddress));
  // Service names only: never the account, its tokens or anything from a chat.
  console.log(JSON.stringify({
    event: "google_signin_services",
    requested: requested ?? null,
    granted: services,
    outcome: missing ? (requested ? "requested_not_granted" : "none_granted") : own ? "connected" : "claim_issued",
  }));
  if (missing) {
    // Google's token is not kept, and nothing is revoked: the account's earlier grant must stay as it is.
    return {
      email: identity.email,
      missing: requested ? { service: requested, name: googleServiceOf(requested)!.name } : {},
      retryUrl: await stellaGoogleConnectUrl(ctx, { loginHint: identity.email, ...(requested ? { service: requested } : {}) }),
    };
  }
  const grant: GoogleGrant = {
    email: identity.email,
    googleUserId: identity.googleUserId,
    accessToken,
    refreshToken: text(token.body.refresh_token),
    scopes,
    accessTokenExpiresAt: expiresAtOf(token.body.expires_in, Date.now()),
  };
  // An app that never picks up the code (the phone app's first launch) finds the account connected.
  if (own) storeGoogleGrant(ctx, grant);
  return { email: identity.email, connectCode: issueOAuthClaim(ctx, "google", grant), services, connected: own };
};

type GoogleGrant = {
  email: string;
  googleUserId: string | null;
  accessToken: string;
  refreshToken: string | null;
  scopes: string[];
  accessTokenExpiresAt: number | null;
};

export const finishStellaGoogleConnect = (
  ctx: OwnerContext,
  connectCode: string,
): { email: string; services: string[] } => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "integrations.finishConnect",
    { count: 20, windowMs: 10 * 60_000 },
    "Too many connect attempts. Wait a few minutes and try again.",
  );
  const claim = redeemOAuthClaim(ctx, "google", connectCode);
  const email = text(claim?.email);
  const accessToken = text(claim?.accessToken);
  if (!claim || !email || !accessToken) {
    throw new RpcError(
      "CONFLICT",
      "That code has expired, was already used, or was made for a different Stella account. Start connecting Google again from this account.",
    );
  }
  const scopes = Array.isArray(claim.scopes)
    ? claim.scopes.filter((scope): scope is string => typeof scope === "string")
    : [...GOOGLE_OAUTH_SCOPES];
  return storeGoogleGrant(ctx, {
    email,
    googleUserId: text(claim.googleUserId),
    accessToken,
    refreshToken: text(claim.refreshToken),
    scopes,
    accessTokenExpiresAt: typeof claim.accessTokenExpiresAt === "number" ? claim.accessTokenExpiresAt : null,
  });
};

const storeGoogleGrant = (ctx: OwnerContext, grant: GoogleGrant): { email: string; services: string[] } => {
  const { email, scopes } = grant;
  const now = Date.now();
  // A working account keeps everything if its owner signs in again with fewer boxes ticked:
  // its stored grant still holds those services, so it is left as it is.
  const existing = currentRow(ctx.db, email);
  if (existing && existing.needs_reconnect === 0 && scopesOf(existing).some((scope) => !scopes.includes(scope))) {
    return { email, services: googleServicesOf(scopesOf(existing)) };
  }
  const first = !hasStellaGoogleAccounts(ctx.db);
  const firstGmail = scopes.includes(googleServiceOf("gmail")!.scope) && stellaGoogleAccounts(ctx.db, "gmail").length === 0;
  ctx.db.run(
    `INSERT INTO google_accounts (email, google_user_id, access_token, refresh_token, scopes,
       access_token_expires_at, is_primary, needs_reconnect, created_at, updated_at, grant_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET google_user_id = excluded.google_user_id,
       access_token = excluded.access_token,
       refresh_token = COALESCE(excluded.refresh_token, google_accounts.refresh_token),
       scopes = excluded.scopes, access_token_expires_at = excluded.access_token_expires_at,
       needs_reconnect = 0, updated_at = excluded.updated_at, grant_id = excluded.grant_id,
       grant_writes = google_accounts.grant_writes + 1`,
    email,
    grant.googleUserId,
    grant.accessToken,
    grant.refreshToken,
    JSON.stringify(scopes),
    grant.accessTokenExpiresAt,
    first ? 1 : 0,
    now,
    now,
    crypto.randomUUID(),
  );
  if (firstGmail) ctx.db.run("DELETE FROM google_service_defaults WHERE integration_id = 'gmail' AND email IS NULL");
  return { email, services: googleServicesOf(scopes) };
};

const refreshing = new Map<string, Promise<string>>();

const markNeedsReconnect = (ctx: OwnerContext, row: GoogleAccountRow) => {
  ctx.db.run(
    "UPDATE google_accounts SET needs_reconnect = 1, grant_writes = grant_writes + 1, updated_at = ? WHERE email = ? AND grant_id IS ?",
    Date.now(),
    row.email,
    row.grant_id,
  );
};

const currentRow = (db: OwnerDbReader, email: string): GoogleAccountRow | null =>
  db.one<GoogleAccountRow>("SELECT * FROM google_accounts WHERE email = ?", email);

const relinked = (ctx: OwnerContext, row: GoogleAccountRow): GoogleAccountRow | null => {
  const current = currentRow(ctx.db, row.email);
  return current && current.grant_id !== row.grant_id && current.needs_reconnect === 0 ? current : null;
};

const freshAccess = (row: GoogleAccountRow): string | null =>
  row.access_token_expires_at === null || row.access_token_expires_at > Date.now() + REFRESH_SKEW_MS
    ? row.access_token
    : null;

const refreshAccess = async (ctx: OwnerContext, row: GoogleAccountRow): Promise<string> => {
  const client = googleClient(ctx.env);
  const expired = `${row.email} needs reconnecting to Google. Reconnect it in Stella.`;
  if (!client || !row.refresh_token) {
    markNeedsReconnect(ctx, row);
    throw new RpcError("CONFLICT", expired, { reason: "not_connected" });
  }
  const token = await requestGoogleToken(client, { grant_type: "refresh_token", refresh_token: row.refresh_token });
  const accessToken = text(token.body.access_token);
  if (!token.ok || !accessToken) {
    const newer = relinked(ctx, row);
    if (newer) return await accessTokenOf(ctx, newer);
    if (text(token.body.error) === "invalid_grant") markNeedsReconnect(ctx, row);
    console.error(JSON.stringify({ event: "google_token_refresh_failed", status: token.status, error: text(token.body.error) }));
    throw new RpcError("CONFLICT", expired, { reason: "not_connected" });
  }
  const now = Date.now();
  const scopes = parseGoogleScope(token.body.scope);
  ctx.db.run(
    `UPDATE google_accounts SET access_token = ?, refresh_token = COALESCE(?, refresh_token),
       scopes = COALESCE(?, scopes), access_token_expires_at = ?, needs_reconnect = 0, updated_at = ?,
       grant_writes = grant_writes + 1
     WHERE email = ? AND grant_id IS ?`,
    accessToken,
    text(token.body.refresh_token),
    scopes.length > 0 ? JSON.stringify(scopes) : null,
    expiresAtOf(token.body.expires_in, now),
    now,
    row.email,
    row.grant_id,
  );
  const current = currentRow(ctx.db, row.email);
  if (current && current.grant_id === row.grant_id) return accessToken;
  const newer = relinked(ctx, row);
  if (newer) return await accessTokenOf(ctx, newer);
  throw new RpcError("CONFLICT", NOT_CONNECTED, { reason: "not_connected" });
};

const accessTokenOf = async (ctx: OwnerContext, row: GoogleAccountRow, rejected?: string): Promise<string> => {
  const current = currentRow(ctx.db, row.email);
  if (!current) throw new RpcError("CONFLICT", NOT_CONNECTED, { reason: "not_connected" });
  if (current.needs_reconnect === 1) {
    throw new RpcError("CONFLICT", `${current.email} needs reconnecting to Google. Reconnect it in Stella.`, {
      reason: "not_connected",
    });
  }
  const fresh = rejected !== undefined && rejected === current.access_token ? null : freshAccess(current);
  if (fresh) return fresh;
  const key = `${ctx.ownerId}\0${current.email}\0${current.grant_id ?? ""}`;
  let run = refreshing.get(key);
  if (!run) {
    run = refreshAccess(ctx, current).finally(() => refreshing.delete(key));
    refreshing.set(key, run);
  }
  return await run;
};

const resolveRow = (ctx: OwnerContext, integrationId: string, account?: string): GoogleAccountRow => {
  const rows = rowsOf(ctx.db).filter((row) => grants(row, integrationId));
  if (rows.length === 0) {
    const message = integrationId === "gmail" && gmailNeedsReconnect(ctx.db)
      ? "Reconnect Gmail in Stella's Email tab, then try again."
      : NOT_CONNECTED;
    throw new RpcError("CONFLICT", message, { reason: "not_connected" });
  }
  if (!account?.trim()) {
    const preferred = serviceDefault(ctx.db, integrationId);
    if (!preferred) return rows.find((row) => row.is_primary === 1) ?? rows[0]!;
    const match = rows.find((row) => row.email === preferred.email);
    if (match) return match;
    throw new RpcError(
      "CONFLICT",
      "The primary account needs reconnecting. Reconnect it, choose a new primary or specify an account.",
      { reason: "account_unavailable" },
    );
  }
  const wanted = account.trim().toLowerCase();
  const found = rows.find((row) => row.email === wanted);
  if (!found) {
    throw new RpcError(
      "BAD_REQUEST",
      `${account} isn't connected. Connected: ${rows.map((row) => row.email).join(", ")}.`,
    );
  }
  return found;
};

export const resolveStellaGoogleEmail = (ctx: OwnerContext, integrationId: string, account?: string): string =>
  resolveRow(ctx, integrationId, account).email;

export const withStellaGoogleFetcher = async <T>(
  ctx: OwnerContext,
  integrationId: string,
  account: string | undefined,
  use: (get: Fetcher) => Promise<T>,
): Promise<T> => {
  const row = resolveRow(ctx, integrationId, account);
  if (row.needs_reconnect === 1) {
    throw new RpcError("CONFLICT", `${row.email} needs reconnecting to Google. Reconnect it in Stella.`, {
      reason: "not_connected",
    });
  }
  let used: string | undefined;
  const attempt = async (rejected?: string) => {
    used = await accessTokenOf(ctx, row, rejected);
    return await use(gmailFetcher(used));
  };
  try {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 401 && used !== undefined) return await attempt(used);
      throw error;
    }
  } catch (error) {
    throw googleRpcError(error);
  }
};

export class GoogleRpcError extends RpcError {
  readonly googleStatus: number;
  constructor(error: GoogleApiError) {
    super(
      error.status === 404 ? "NOT_FOUND" : error.status === 429 ? "RATE_LIMITED" : "BAD_REQUEST",
      `Google: ${error.message}`,
      { retryable: error.status === 429 || error.status >= 500 },
    );
    this.googleStatus = error.status;
  }
}

export const googleRpcError = (error: unknown): unknown =>
  error instanceof GoogleApiError ? new GoogleRpcError(error) : error;

export const stellaGmailTokens = async (
  ctx: OwnerContext,
): Promise<{ email: string; primary: boolean; accessToken: () => Promise<string> }[]> =>
  rowsOf(ctx.db)
    .filter((row) => grants(row, "gmail") && row.needs_reconnect === 0)
    .map((row) => ({
      email: row.email,
      primary: row.is_primary === 1,
      accessToken: () => accessTokenOf(ctx, row),
    }));

export const setPrimaryStellaGoogleAccount = (ctx: OwnerContext, integrationId: string, account: string): IntegrationAccount[] => {
  const row = resolveRow(ctx, integrationId, account);
  ctx.db.run("UPDATE google_accounts SET is_primary = CASE WHEN email = ? THEN 1 ELSE 0 END", row.email);
  ctx.db.run("DELETE FROM google_service_defaults WHERE integration_id = ?", integrationId);
  return stellaGoogleAccounts(ctx.db, integrationId);
};

export const removeStellaGoogleAccount = async (
  ctx: OwnerContext,
  integrationId: string,
  account: string,
): Promise<IntegrationAccount[]> => {
  const row = resolveRow(ctx, integrationId, account);
  ctx.db.run("DELETE FROM google_accounts WHERE email = ?", row.email);
  ctx.db.run("DELETE FROM google_service_defaults WHERE email = ?", row.email);
  if (row.is_primary === 1) {
    ctx.db.run(
      "UPDATE google_accounts SET is_primary = 1 WHERE email = (SELECT email FROM google_accounts ORDER BY created_at ASC LIMIT 1)",
    );
  }
  await revokeGoogleToken(row.refresh_token ?? row.access_token);
  return stellaGoogleAccounts(ctx.db, integrationId);
};

/** Dev and production can share one Google app, so revoking a test account's grant can end the same person's production grant. */
export const forgetStellaGoogleAccountsForTest = (db: OwnerDb): void => {
  db.run("DELETE FROM google_accounts");
};

export const purgeStellaGoogleAccounts = async (ctx: OwnerContext): Promise<void> => {
  for (const row of rowsOf(ctx.db)) {
    await revokeGoogleToken(row.refresh_token ?? row.access_token);
  }
  ctx.db.run("DELETE FROM google_service_defaults");
  ctx.db.run("DELETE FROM google_accounts");
};
