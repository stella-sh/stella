import { supportsClaudeFastMode } from "@stella/contracts/claude-usage-limit";
import { resolveCloudSpawnExecution } from "../../cloud-spawn-model.js";
import {
  isLegacyCloudExecution,
  type AgentModelReasoningEffort,
  type CloudExecutionSelection,
  type LegacyCloudExecutionSelection,
} from "@stella/contracts/agent-engine";
import { isAccountProviderId, isComputerOnlyProviderId } from "@stella/contracts/backend/providers";
import { CLAUDE_PROFILE_FRESH_MS, isClaudeBestModel, isClaudeFableModel, type ClaudeLoginPlan } from "@stella/contracts/claude-plan";
import { chatGptPlanTypeOfIdToken, chatGptTierOfModels } from "@stella/contracts/always-on";
import { CHATGPT_REPLACED_MODELS } from "@stella/contracts/engine-model-catalog";
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_LEVELS,
  normalizeReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";
import { isRetiredStellaModel, STELLA_DEFAULT_MODEL } from "@stella/contracts/stella-api";
import { CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE } from "@stella/contracts/backend/billing";
import { cloudSandboxAccess } from "./billing.js";
import {
  CHATGPT_CODE_REFUSED_CODE,
  CHATGPT_SIWC,
  CHATGPT_UNUSABLE_REFRESH_CODES,
  ChatGptError,
  chatGptAuthorizeUrl,
  chatGptLoopbackRedirectUri,
  createChatGptHostId,
  hasChatGptPlanUsage,
  isChatGptHostId,
  isIssuedChatGptClientId,
  parseChatGptCallback,
  type ChatGptCallback,
  type ChatGptRegistration,
  type ChatGptTokenSet,
} from "@stella/contracts/chatgpt-siwc";
import {
  chatGptDiscovery,
  completeChatGptSignIn,
  createChatGptPendingSignIn,
  listChatGptModels,
  refreshChatGptTokens,
  revokeChatGptRefreshToken,
} from "@stella/contracts/chatgpt-siwc-flows";
import {
  CHATGPT_CODE_REFUSED_REASON,
  ENGINE_PROVIDERS,
  type ChatGptSharedRegistration,
  type ClaudeLoginPlace,
  type ClaudeOverview,
  type ClaudePlaceStatus,
  type EngineCalls,
  type EngineConnection,
  type EngineProvider,
  type EngineSettings,
} from "@stella/contracts/backend/engines";
import type {
  EngineAccessResponse,
  EngineAccessResult,
} from "@stella/contracts/gateway/usage";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import {
  cancelClaudeCloudLogin,
  claudeCloudAccountKey,
  fetchClaudeCloudProfile,
  fetchClaudeCloudUsage,
  finishClaudeCloudLogin,
  type ClaudeCloudProfile,
  newClaudeCloudLoginId,
  signOutClaudeCloudAccount,
  startClaudeCloudLogin,
} from "../../claude-cloud-login.js";
import {
  CLAUDE_CLOUD_LOGIN_FILES_MIGRATION,
  claudeCloudAccessToken,
  claudeCloudLoginHealth,
  claudeCloudLoginsDebug,
  purgeClaudeCloudLogins,
  serveClaudeCloudLogin,
  claudeCloudTokenExpiry,
  storeClaudeCloudSignIn,
  takeClaudeCloudSignOut,
} from "./claude-cloud-logins.js";
import { currentPlanReadings, planAccountKey, samePlanReading, type PlanReading, type SyncedPlanReading } from "@stella/contracts/plan-usage";
import { TEST_CLAUDE_EMAIL } from "../../test-claude.js";
import { parseCloudModelSwitch, type CloudClaudeAccountRef } from "@stella/contracts/cloud-native-state";
import { array, boolean, empty, literal, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { ownerKekFor, ownerKeks, type OwnerKekTag } from "../../secret-rotation.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { accountFailoverGranted } from "./preferences.js";
import type { OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain, OwnerJobs } from "../registry.js";
import { DEFAULT_CLOUD_ANTHROPIC_EXECUTION, DEFAULT_CLOUD_CODEX_EXECUTION } from "../../cloud-spawn-model.js";

export const ENGINES_MIGRATION = {
  id: "engines.1-init",
  statements: [
    `CREATE TABLE engine_credentials (
       provider TEXT PRIMARY KEY,
       payload TEXT NOT NULL,
       label TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE engine_connects (
       connect_id TEXT PRIMARY KEY,
       provider TEXT NOT NULL,
       verifier TEXT NOT NULL,
       state TEXT NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
    `CREATE TABLE engine_settings (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       execution TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

export const ENGINE_ACCOUNTS_MIGRATION = {
  id: "engines.2-accounts",
  statements: [
    `CREATE TABLE engine_accounts (
       account_id TEXT PRIMARY KEY,
       provider TEXT NOT NULL,
       payload TEXT NOT NULL,
       label TEXT NOT NULL,
       identity TEXT,
       email TEXT,
       plan TEXT,
       limited_until INTEGER,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX engine_accounts_by_provider ON engine_accounts (provider, created_at)`,
    `CREATE TABLE engine_provider_settings (
       provider TEXT PRIMARY KEY,
       active_account_id TEXT,
       auto_switch INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL
     )`,
    `INSERT INTO engine_accounts (account_id, provider, payload, label, created_at, updated_at)
       SELECT lower(hex(randomblob(16))), provider, payload, label, created_at, updated_at
       FROM engine_credentials`,
    `INSERT INTO engine_provider_settings (provider, active_account_id, auto_switch, updated_at)
       SELECT provider, account_id, 0, updated_at FROM engine_accounts`,
    `DROP TABLE engine_credentials`,
  ],
};

export const ENGINE_DEVICE_REFRESH_MIGRATION = {
  id: "engines.3-device-refresh",
  statements: [
    `ALTER TABLE engine_accounts ADD COLUMN expires_at INTEGER`,
    `ALTER TABLE engine_accounts ADD COLUMN refresh_at INTEGER`,
    `CREATE TABLE engine_refresh_leases (
       account_id TEXT PRIMARY KEY,
       lease_id TEXT NOT NULL,
       payload TEXT NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
    `DELETE FROM engine_connects WHERE provider = 'anthropic'`,
  ],
};

export const ENGINE_CHATGPT_SIWC_MIGRATION = {
  id: "engines.4-chatgpt-siwc",
  statements: [
    `DELETE FROM engine_refresh_leases
       WHERE account_id IN (SELECT account_id FROM engine_accounts WHERE provider <> 'anthropic')`,
    `DELETE FROM engine_accounts WHERE provider <> 'anthropic'`,
    `DELETE FROM engine_provider_settings WHERE provider <> 'anthropic'`,
    `ALTER TABLE engine_accounts ADD COLUMN status TEXT`,
    `ALTER TABLE engine_accounts ADD COLUMN name TEXT`,
    `ALTER TABLE engine_accounts ADD COLUMN plan_usage INTEGER`,
    `ALTER TABLE engine_provider_settings ADD COLUMN host_id TEXT`,
    `DROP TABLE engine_connects`,
    `CREATE TABLE engine_connects (
       connect_id TEXT PRIMARY KEY,
       provider TEXT NOT NULL,
       account_id TEXT,
       client_id TEXT,
       state TEXT NOT NULL,
       nonce TEXT NOT NULL,
       verifier TEXT NOT NULL,
       redirect_uri TEXT NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
  ],
};

export const ENGINE_CLI_LOGINS_MIGRATION = {
  id: "engines.5-cli-logins",
  statements: [
    `DROP TABLE engine_refresh_leases`,
    `DELETE FROM engine_accounts WHERE provider = 'anthropic'`,
    `UPDATE engine_provider_settings SET active_account_id = NULL WHERE provider = 'anthropic'`,
    `ALTER TABLE engine_accounts DROP COLUMN expires_at`,
    `ALTER TABLE engine_accounts DROP COLUMN refresh_at`,
    `ALTER TABLE engine_accounts DROP COLUMN limited_until`,
    `ALTER TABLE engine_provider_settings DROP COLUMN auto_switch`,
    `CREATE TABLE engine_claude_places (
       account_id TEXT NOT NULL,
       place TEXT NOT NULL,
       device_name TEXT,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (account_id, place)
     )`,
    `CREATE TABLE engine_claude_logins (
       login_id TEXT PRIMARY KEY,
       expires_at INTEGER NOT NULL
     )`,
    `CREATE TABLE engine_chatgpt_registrations (
       client_id TEXT PRIMARY KEY,
       email TEXT,
       name TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `INSERT OR IGNORE INTO engine_chatgpt_registrations (client_id, email, name, updated_at)
       SELECT identity, email, name, updated_at FROM engine_accounts
       WHERE provider = 'chatgpt' AND identity IS NOT NULL`,
  ],
};

/**
 * Connects used to save a "Sign in again" ChatGPT account before exchanging the code, and kept it when ChatGPT
 * refused the code. Such a row never connected: no plan_usage (every finished connect sets it), email or name.
 * Keep its registration (startConnect `clientId` signs in to it) and drop the row.
 */
export const ENGINE_CHATGPT_CONNECT_PLACEHOLDERS_MIGRATION = {
  id: "engines.15-chatgpt-connect-placeholders",
  statements: [
    `INSERT OR IGNORE INTO engine_chatgpt_registrations (client_id, email, name, updated_at)
       SELECT identity, NULL, NULL, updated_at FROM engine_accounts
       WHERE provider = 'chatgpt' AND status = 'reauth_required' AND plan_usage IS NULL
         AND email IS NULL AND name IS NULL AND identity IS NOT NULL`,
    `DELETE FROM engine_accounts
       WHERE provider = 'chatgpt' AND status = 'reauth_required' AND plan_usage IS NULL
         AND email IS NULL AND name IS NULL`,
  ],
};

export const ENGINE_CLAUDE_PROFILE_MIGRATION = {
  id: "engines.14-claude-profile",
  statements: [
    "ALTER TABLE engine_accounts ADD COLUMN seat_tier TEXT",
    "ALTER TABLE engine_accounts ADD COLUMN profile_at INTEGER",
    "ALTER TABLE engine_accounts ADD COLUMN profile_tried_at INTEGER",
  ],
};

export const ENGINE_PROVIDER_SELECTION_MIGRATION = {
  id: "engines.6-provider-selection",
  statements: [`ALTER TABLE engine_settings ADD COLUMN legacy_execution TEXT`],
};

export const ENGINE_CLAUDE_PER_PLACE_MIGRATION = {
  id: "engines.7-claude-per-place",
  statements: [
    `CREATE TABLE engine_claude_choices (
       place TEXT PRIMARY KEY,
       account_id TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `ALTER TABLE engine_claude_places ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0`,
    `INSERT INTO engine_claude_choices (place, account_id, updated_at)
       SELECT p.place, s.active_account_id, s.updated_at
       FROM engine_provider_settings s
       JOIN engine_claude_places p ON p.account_id = s.active_account_id
       WHERE s.provider = 'anthropic'`,
    `DELETE FROM engine_provider_settings WHERE provider = 'anthropic'`,
  ],
};

export const ENGINE_CLAUDE_ONE_CHOICE_MIGRATION = {
  id: "engines.8-claude-one-choice",
  statements: [
    `INSERT INTO engine_claude_choices (place, account_id, updated_at)
       SELECT '*', account_id, updated_at FROM engine_claude_choices
       ORDER BY updated_at DESC LIMIT 1`,
    `DELETE FROM engine_claude_choices WHERE place <> '*'`,
    `CREATE TABLE engine_claude_devices (
       place TEXT PRIMARY KEY,
       device_name TEXT,
       cli_installed INTEGER,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

export const ENGINE_CLAUDE_LOGIN_END_MIGRATION = {
  id: "engines.9-claude-login-end",
  statements: [
    "ALTER TABLE engine_claude_places ADD COLUMN login_ends_at INTEGER",
    "ALTER TABLE engine_claude_places ADD COLUMN login_ended INTEGER NOT NULL DEFAULT 0",
  ],
};

export const ENGINE_PLAN_PICKS_MIGRATION = {
  id: "engines.10-plan-picks",
  statements: [
    `CREATE TABLE engine_plan_picks (
       provider TEXT PRIMARY KEY,
       execution TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    ...["legacy_execution", "execution"].map(
      (column) => `INSERT OR REPLACE INTO engine_plan_picks (provider, execution, updated_at)
       SELECT json_extract(${column}, '$.engine'), ${column}, updated_at
       FROM engine_settings
       WHERE json_valid(${column})
         AND json_extract(${column}, '$.engine') IN ('anthropic', 'chatgpt')`,
    ),
  ],
};

export const ENGINE_CHATGPT_GPT_6_2_MIGRATION = {
  id: "engines.11-chatgpt-gpt-6.2",
  statements: Object.entries(CHATGPT_REPLACED_MODELS).flatMap(([from, to]) =>
    [
      ["engine_settings", "execution"],
      ["engine_settings", "legacy_execution"],
      ["engine_plan_picks", "execution"],
    ].map(
      ([table, column]) => `UPDATE ${table} SET ${column} = json_set(${column}, '$.model', '${to}')
       WHERE json_valid(${column})
         AND json_extract(${column}, '$.engine') = 'chatgpt'
         AND json_extract(${column}, '$.model') = '${from}'`,
    ),
  ),
};

const CONNECT_TTL_MS = 15 * 60_000;
const MAX_ACCOUNTS_PER_PROVIDER = 10;

const PROVIDER_LABELS: Record<EngineProvider, string> = {
  anthropic: "Claude (Pro/Max subscription)",
  chatgpt: "ChatGPT",
};

export const DEFAULT_EXECUTION: LegacyCloudExecutionSelection = {
  engine: "stella",
  provider: "stella",
  model: "stella/default",
  reasoningEffort: DEFAULT_REASONING_EFFORT,
};

type StoredEnginePayload = {
  access: string;
  refresh: string;
  expires: number;
  clientId?: string;
  subject?: string;
  scopes?: string[];
  earliestRefreshAt?: number;
};

const base64ToBytes = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0)) as Uint8Array<ArrayBuffer>;

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const keyCache = new Map<string, Promise<CryptoKey>>();

const importedKey = (raw: string): Promise<CryptoKey> => {
  let key = keyCache.get(raw);
  if (!key) {
    key = crypto.subtle.importKey("raw", base64ToBytes(raw), { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
    keyCache.set(raw, key);
  }
  return key;
};

const currentCredentialKey = (env: Cloudflare.Env): { tag: OwnerKekTag; key: Promise<CryptoKey> } => {
  const keks = ownerKeks(env);
  const raw = keks ? ownerKekFor(keks, keks.current) : undefined;
  if (!keks || !raw) {
    throw new RpcError("UNAVAILABLE", "Engine connections aren't configured yet.", {
      retryable: false,
    });
  }
  return { tag: keks.current, key: importedKey(raw) };
};

const credentialKeyFor = (env: Cloudflare.Env, tag: string): Promise<CryptoKey> => {
  const keks = ownerKeks(env);
  const raw = keks ? ownerKekFor(keks, tag) : undefined;
  if (!raw) {
    throw new RpcError("UNAVAILABLE", "Engine connections aren't configured yet.", {
      retryable: false,
    });
  }
  return importedKey(raw);
};

const isCurrentKeyVersion = (env: Cloudflare.Env, encrypted: string): boolean => {
  const keks = ownerKeks(env);
  return !keks || encrypted.startsWith(`${keks.current}.`);
};

const additionalData = (ownerId: string, provider: EngineProvider) =>
  new TextEncoder().encode(`${ownerId}:${provider}`);

const encryptPayload = async (
  ctx: OwnerContext,
  provider: EngineProvider,
  payload: StoredEnginePayload,
): Promise<string> => {
  const current = currentCredentialKey(ctx.env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: additionalData(ctx.ownerId, provider) },
      await current.key,
      new TextEncoder().encode(JSON.stringify(payload)),
    ),
  );
  return `${current.tag}.${bytesToBase64(iv)}.${bytesToBase64(ciphertext)}`;
};

const decryptPayload = async (
  ctx: OwnerContext,
  provider: EngineProvider,
  encrypted: string,
): Promise<StoredEnginePayload> => {
  const [version, iv, ciphertext] = encrypted.split(".");
  if ((version !== "v1" && version !== "v2") || !iv || !ciphertext) {
    throw new Error("Unreadable engine credential.");
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(iv), additionalData: additionalData(ctx.ownerId, provider) },
    await credentialKeyFor(ctx.env, version),
    base64ToBytes(ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as StoredEnginePayload;
};

const EXECUTION_ENGINES = ["stella", "anthropic", "chatgpt"] as const;
const PROVIDER_MODEL_ID = /^[A-Za-z0-9~][A-Za-z0-9._:/@~+-]{0,191}$/;
const REASONING_EFFORTS = ["none", ...REASONING_EFFORT_LEVELS, "default", "auto", "minimal"] as const;

const normalizeExecutionEffort = (
  effort: (typeof REASONING_EFFORTS)[number],
): AgentModelReasoningEffort =>
  effort === "none" ? "none" : normalizeReasoningEffortLevel(effort);

const MANAGED_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/;
const ENGINE_NATIVE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/;
const ANTHROPIC_NATIVE_MODEL_ID =
  /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,191}|[A-Za-z0-9][A-Za-z0-9._-]{0,187}\[1m\])$/;

const parseExecutionShape = object({
  fastMode: optional(boolean()),
  engine: literal(...EXECUTION_ENGINES),
  provider: literal(...EXECUTION_ENGINES),
  model: string({ max: 256 }),
  reasoningEffort: literal(...REASONING_EFFORTS),
});

const parseProviderExecutionShape = object({
  engine: literal("provider"),
  provider: string({ min: 1, max: 64 }),
  model: string({ max: 256 }),
  reasoningEffort: literal(...REASONING_EFFORTS),
});

const parseExecution = (value: unknown, path?: string): CloudExecutionSelection => {
  if (
    value &&
    typeof value === "object" &&
    (value as { engine?: unknown }).engine === "provider"
  ) {
    const input = parseProviderExecutionShape(value, path);
    if (!isAccountProviderId(input.provider) && !isComputerOnlyProviderId(input.provider)) {
      throw new RpcError("BAD_REQUEST", "Stella doesn't know that model provider.");
    }
    const model = input.model.trim();
    if (!PROVIDER_MODEL_ID.test(model)) {
      throw new RpcError("BAD_REQUEST", "Cloud execution model must be a model id of 1–192 safe characters.");
    }
    return { ...input, model, reasoningEffort: normalizeExecutionEffort(input.reasoningEffort) };
  }
  const input = parseExecutionShape(value, path);
  if (input.engine === "stella" || (input.engine === "anthropic" && !supportsClaudeFastMode(input.model)) || !input.fastMode) {
    delete input.fastMode;
  }
  if (input.engine !== input.provider) {
    throw new RpcError("BAD_REQUEST", "Cloud execution engine and provider must identify the same route.");
  }
  const model = input.model.trim();
  if ((input.engine === "stella") !== model.startsWith("stella/")) {
    throw new RpcError(
      "BAD_REQUEST",
      input.engine === "stella"
        ? 'The managed cloud engine requires a canonical "stella/..." model id.'
        : "Connected cloud engines require an engine-native model id.",
    );
  }
  const pattern =
    input.engine === "stella"
      ? MANAGED_MODEL_ID
      : input.engine === "anthropic"
        ? ANTHROPIC_NATIVE_MODEL_ID
        : ENGINE_NATIVE_MODEL_ID;
  if (!pattern.test(model)) {
    throw new RpcError("BAD_REQUEST", "Cloud execution model must be a canonical model id of 1–192 safe characters.");
  }
  return {
    ...input,
    model: isRetiredStellaModel(model) ? STELLA_DEFAULT_MODEL : model,
    reasoningEffort: normalizeExecutionEffort(input.reasoningEffort),
  } as CloudExecutionSelection;
};

type SettingsRow = { execution: string; legacy_execution: string | null; updated_at: number };
type AccountRow = {
  account_id: string;
  provider: string;
  payload: string;
  label: string;
  identity: string | null;
  email: string | null;
  plan: string | null;
  status: string | null;
  name: string | null;
  plan_usage: number | null;
  created_at: number;
  updated_at: number;
  /** ChatGPT only: requests skip this account until then (`noteChatGptLimit`). Read by the lists, not single rows. */
  limited_until?: number | null;
  /** Read only by `accountMetasOf`. */
  seat_tier?: string | null;
};
type ProviderSettingsRow = {
  provider: string;
  active_account_id: string | null;
};
type ConnectRow = {
  provider: string;
  account_id: string | null;
  client_id: string | null;
  state: string;
  nonce: string;
  verifier: string;
  redirect_uri: string;
  expires_at: number;
};

type Selection = {
  selection: CloudExecutionSelection;
  execution: LegacyCloudExecutionSelection;
  selectedAt: number | null;
  selectionUnreadable?: true;
};

const parseStored = (raw: string | null): CloudExecutionSelection | null => {
  if (!raw) return null;
  try {
    return parseExecution(JSON.parse(raw));
  } catch {
    return null;
  }
};

const readSelection = (db: OwnerDbReader): Selection => {
  const row = db.one<SettingsRow>(
    "SELECT execution, legacy_execution, updated_at FROM engine_settings WHERE id = 1",
  );
  if (!row) return { selection: DEFAULT_EXECUTION, execution: DEFAULT_EXECUTION, selectedAt: null };
  const stored = parseStored(row.execution);
  const selection = stored ?? DEFAULT_EXECUTION;
  const legacy = parseStored(row.legacy_execution);
  const execution = isLegacyCloudExecution(selection)
    ? selection
    : legacy && isLegacyCloudExecution(legacy)
      ? legacy
      : DEFAULT_EXECUTION;
  return { selection, execution, selectedAt: row.updated_at, ...(stored ? {} : { selectionUnreadable: true as const }) };
};

const ACCOUNT_COLUMNS =
  "account_id, provider, payload, label, identity, email, plan, status, name, plan_usage, created_at, updated_at";

const accountsOf = (db: OwnerDbReader, provider: EngineProvider): AccountRow[] =>
  db.all<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}, limited_until FROM engine_accounts WHERE provider = ? ORDER BY created_at, rowid`,
    provider,
  );

const providerSettings = (db: OwnerDbReader, provider: EngineProvider): ProviderSettingsRow | null =>
  db.one<ProviderSettingsRow>(
    "SELECT provider, active_account_id FROM engine_provider_settings WHERE provider = ?",
    provider,
  );

const isServable = (row: AccountRow): boolean => row.status === null && row.plan_usage !== 0;

/** The chosen account. With `failover` (`accountFailoverGranted`), another one with room while the chosen one's plan is out. */
const activeAccountOf = (
  accounts: readonly AccountRow[],
  settings: ProviderSettingsRow | null,
  failover: boolean,
): AccountRow | undefined => {
  const servable = accounts.filter(isServable);
  const chosen = servable.find((row) => row.account_id === settings?.active_account_id) ?? servable[0];
  const now = Date.now();
  const hasRoom = (row: AccountRow) => (row.limited_until ?? 0) <= now;
  return !chosen || !failover || hasRoom(chosen) ? chosen : (servable.find(hasRoom) ?? chosen);
};

const ACCOUNT_META_COLUMNS =
  "account_id, provider, '' AS payload, label, identity, email, plan, status, name, plan_usage, limited_until, created_at, updated_at, seat_tier";

const accountMetasOf = (db: OwnerDbReader, provider: EngineProvider): AccountRow[] =>
  db.all<AccountRow>(
    `SELECT ${ACCOUNT_META_COLUMNS} FROM engine_accounts WHERE provider = ? ORDER BY created_at, rowid`,
    provider,
  );

const readConnections = (db: OwnerDbReader): EngineConnection[] => {
  const claudeActive = claudeActiveByPlace(db);
  const allPlaces = db.all<PlaceRow>(
    `SELECT ${PLACE_COLUMNS} FROM engine_claude_places ORDER BY account_id, place`,
  );
  const placesByAccount = new Map<string, PlaceRow[]>();
  for (const row of allPlaces) {
    let list = placesByAccount.get(row.account_id);
    if (!list) {
      list = [];
      placesByAccount.set(row.account_id, list);
    }
    list.push(row);
  }
  return ENGINE_PROVIDERS.flatMap((provider) => {
    const accounts = accountMetasOf(db, provider);
    const activeId =
      provider === "anthropic"
        ? claudeActive.get(CLOUD_PLACE)
        : activeAccountOf(accounts, providerSettings(db, provider), accountFailoverGranted(db))?.account_id;
    return accounts.map((row): EngineConnection => ({
      provider,
      accountId: row.account_id,
      label: row.label,
      ...(row.email ? { email: row.email } : {}),
      ...(row.plan ? { plan: row.plan } : {}),
      ...(provider === "anthropic" && row.seat_tier ? { seatTier: row.seat_tier } : {}),
      ...(row.name ? { name: row.name } : {}),
      ...(row.status === "signed_out" || row.status === "reauth_required"
        ? { status: row.status }
        : {}),
      ...(provider === "chatgpt"
        ? {
            planUsage: row.plan_usage !== 0,
            ...(row.identity ? { clientId: row.identity } : {}),
          }
        : { places: formatPlaces(placesByAccount.get(row.account_id) ?? [], row.account_id, claudeActive) }),
      active: row.account_id === activeId,
      updatedAt: row.updated_at,
    }));
  });
};

const MAX_PLAN_READINGS = 40;

const PLAN_READING_COLUMNS =
  "provider, account, period, percent_left AS left, reset_at AS resetAt, sampled_at AS sampledAt, device_id AS deviceId";

const readPlanReadings = (db: OwnerDbReader): SyncedPlanReading[] =>
  db
    .all<PlanReading & { deviceId: string | null }>(
      `SELECT ${PLAN_READING_COLUMNS} FROM engine_plan_readings WHERE reset_at > ? ORDER BY sampled_at DESC`,
      Date.now(),
    )
    .map(({ deviceId, ...reading }) => ({ ...reading, ...(deviceId ? { deviceId } : {}) }));

const notePlanReadings = (ctx: OwnerContext, value: unknown, deviceId: string | null): void => {
  for (const reading of currentPlanReadings(value, ctx.now)) {
    const sampledAt = Math.min(reading.sampledAt, ctx.now);
    const known = ctx.db.one<PlanReading>(
      `SELECT ${PLAN_READING_COLUMNS} FROM engine_plan_readings WHERE provider = ? AND account = ?`,
      reading.provider,
      reading.account,
    );
    if (known && (sampledAt <= known.sampledAt || samePlanReading(known, reading))) continue;
    ctx.db.run(
      `INSERT OR REPLACE INTO engine_plan_readings
         (provider, account, period, percent_left, reset_at, sampled_at, device_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      reading.provider,
      reading.account,
      reading.period,
      reading.left,
      reading.resetAt,
      sampledAt,
      deviceId,
    );
    if (known) continue;
    ctx.db.run("DELETE FROM engine_plan_readings WHERE reset_at <= ?", ctx.now);
    ctx.db.run(
      `DELETE FROM engine_plan_readings WHERE rowid NOT IN (
         SELECT rowid FROM engine_plan_readings ORDER BY sampled_at DESC LIMIT ?)`,
      MAX_PLAN_READINGS,
    );
  }
  watchClaudeLimits(ctx);
};

const reportPlanReadings = (
  ctx: OwnerContext,
  args: EngineCalls["engines.reportPlanReadings"]["args"],
): null => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.reportPlanReadings",
    { count: 60, windowMs: 10 * 60_000 },
    "Too many plan readings. Please wait a moment.",
  );
  notePlanReadings(ctx, args.readings, args.deviceId);
  return null;
};

const readSettings = (db: OwnerDbReader): EngineSettings => {
  const claude = readClaudeOverview(db);
  return {
    ...readSelection(db),
    connections: readConnections(db),
    chatGptRegistrations: readRegistrations(db),
    ...(claude ? { claude } : {}),
    planReadings: readPlanReadings(db),
  };
};

const connectedEnginesOf = (db: OwnerDbReader): NonNullable<OwnerSnapshot["connectedEngines"]> => {
  const claudeInCloud = claudeActiveByPlace(db).has(CLOUD_PLACE);
  return ENGINE_PROVIDERS.filter((provider) =>
    provider === "anthropic"
      ? claudeInCloud
      : Boolean(
          db.one(
            `SELECT 1 AS present FROM engine_accounts
             WHERE provider = ? AND status IS NULL AND (plan_usage IS NULL OR plan_usage <> 0) LIMIT 1`,
            provider,
          ),
        ),
  );
};

const connectedProvidersOf = (db: OwnerDbReader): string[] =>
  db
    .all<{ provider: string }>("SELECT provider FROM provider_credentials WHERE status = 'ok' ORDER BY provider")
    .map((row) => row.provider);

const cloudClaudeLoginEnded = (db: OwnerDbReader): boolean => {
  const accountId = claudeActiveByPlace(db).get(CLOUD_PLACE);
  if (!accountId) return false;
  return (
    db.one<{ login_ended: number }>(
      "SELECT login_ended FROM engine_claude_places WHERE account_id = ? AND place = ?",
      accountId,
      CLOUD_PLACE,
    )?.login_ended === 1
  );
};

const lastPickOn = (db: OwnerDbReader, provider: EngineProvider): CloudExecutionSelection | null => {
  const row = db.one<{ execution: string }>(
    "SELECT execution FROM engine_plan_picks WHERE provider = ?",
    provider,
  );
  const pick = parseStored(row?.execution ?? null);
  return pick?.engine === provider ? pick : null;
};

const connectedPlanDefault = (
  db: OwnerDbReader,
  connectedEngines: NonNullable<OwnerSnapshot["connectedEngines"]>,
  claudeRuns: boolean,
): CloudExecutionSelection =>
  claudeRuns && connectedEngines.includes("anthropic")
    ? (lastPickOn(db, "anthropic") ?? DEFAULT_CLOUD_ANTHROPIC_EXECUTION)
    : connectedEngines.includes("chatgpt")
      ? (lastPickOn(db, "chatgpt") ?? DEFAULT_CLOUD_CODEX_EXECUTION)
      : DEFAULT_EXECUTION;

export const snapshotEngines = (
  db: OwnerDbReader,
  options: { cloudSandbox: boolean; ownerMode?: boolean; managedModels?: boolean },
): Pick<OwnerSnapshot, "execution" | "picked" | "connectedEngines" | "connectedProviders" | "cloudClaudeLoginEnded"> => {
  const connectedEngines = connectedEnginesOf(db);
  const connectedProviders = connectedProvidersOf(db);
  const loginEnded = cloudClaudeLoginEnded(db);
  const { selection } = readSelection(db);
  const runnable =
    selection.engine === "stella" ||
    (selection.engine === "provider"
      ? connectedProviders.includes(selection.provider)
      : connectedEngines.includes(selection.engine));
  const prefersOwnPlan =
    options.ownerMode === true &&
    selection.engine === "stella" &&
    (selection.model === DEFAULT_EXECUTION.model || options.managedModels === false);
  const standsIn = !runnable || prefersOwnPlan;
  return {
    execution: standsIn ? connectedPlanDefault(db, connectedEngines, options.cloudSandbox && !loginEnded) : selection,
    ...(standsIn ? { picked: selection } : {}),
    connectedEngines,
    connectedProviders,
    ...(loginEnded ? { cloudClaudeLoginEnded: true as const } : {}),
  };
};

const writeSelection = (ctx: OwnerContext, execution: CloudExecutionSelection): void => {
  const legacy = isLegacyCloudExecution(execution) ? JSON.stringify(execution) : null;
  ctx.db.run(
    `INSERT INTO engine_settings (id, execution, legacy_execution, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET execution = excluded.execution,
       legacy_execution = COALESCE(excluded.legacy_execution, legacy_execution),
       updated_at = excluded.updated_at`,
    JSON.stringify(execution),
    legacy,
    ctx.now,
  );
  if (execution.engine === "anthropic" || execution.engine === "chatgpt") {
    ctx.db.run(
      `INSERT INTO engine_plan_picks (provider, execution, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (provider) DO UPDATE SET execution = excluded.execution, updated_at = excluded.updated_at`,
      execution.engine,
      JSON.stringify(execution),
      ctx.now,
    );
  }
};

const writeActiveAccount = (
  ctx: OwnerContext,
  provider: EngineProvider,
  accountId: string | null,
): void => {
  ctx.db.run(
    `INSERT INTO engine_provider_settings (provider, active_account_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT (provider) DO UPDATE SET active_account_id = excluded.active_account_id,
       updated_at = excluded.updated_at`,
    provider,
    accountId,
    Date.now(),
  );
};

const badRequest = (message: string) => new RpcError("BAD_REQUEST", message);

type AccountIdentity = { identity?: string; email?: string; plan?: string; name?: string };

const text = (value: unknown, max = 320): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

const writeAccount = (
  ctx: OwnerContext,
  provider: EngineProvider,
  stored: { payload: string; planUsage?: boolean },
  identity: AccountIdentity,
): string => {
  const now = Date.now();
  const planUsage = stored.planUsage === undefined ? null : stored.planUsage ? 1 : 0;
  const makeActive = planUsage !== 0;
  const existing = identity.identity
    ? ctx.db.one<{ account_id: string }>(
        "SELECT account_id FROM engine_accounts WHERE provider = ? AND identity = ?",
        provider,
        identity.identity,
      )
    : null;
  if (existing) {
    ctx.db.run(
      `UPDATE engine_accounts SET payload = ?, status = NULL, plan_usage = ?,
         email = COALESCE(?, email), plan = COALESCE(?, plan), name = COALESCE(?, name),
         updated_at = ? WHERE account_id = ?`,
      stored.payload,
      planUsage,
      identity.email ?? null,
      identity.plan ?? null,
      identity.name ?? null,
      now,
      existing.account_id,
    );
    if (makeActive) writeActiveAccount(ctx, provider, existing.account_id);
    return existing.account_id;
  }
  if (accountsOf(ctx.db, provider).length >= MAX_ACCOUNTS_PER_PROVIDER) {
    throw badRequest(
      `You can connect up to ${MAX_ACCOUNTS_PER_PROVIDER} accounts per provider. Remove one first.`,
    );
  }
  const accountId = crypto.randomUUID().replaceAll("-", "");
  ctx.db.run(
    `INSERT INTO engine_accounts (${ACCOUNT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    accountId,
    provider,
    stored.payload,
    PROVIDER_LABELS[provider],
    identity.identity ?? null,
    identity.email ?? null,
    identity.plan ?? null,
    null,
    identity.name ?? null,
    planUsage,
    now,
    now,
  );
  if (makeActive) writeActiveAccount(ctx, provider, accountId);
  return accountId;
};

const CLOUD_PLACE = "cloud";
const EVERY_PLACE = "*";
const devicePlace = (deviceId: string) => `device:${deviceId}`;

const claudeIdentity = (email: string): string => email.trim().toLowerCase();

const ensureClaudeAccount = (
  ctx: OwnerContext,
  login: { email: string; plan?: string; reportedByDevice?: true },
): string => {
  const identity = claudeIdentity(login.email);
  const existing = ctx.db.one<{ account_id: string }>(
    "SELECT account_id FROM engine_accounts WHERE provider = 'anthropic' AND identity = ?",
    identity,
  );
  const now = Date.now();
  if (existing) {
    if (login.plan) {
      ctx.db.run(
        `UPDATE engine_accounts SET plan = ?, updated_at = ? WHERE account_id = ? AND COALESCE(plan, '') <> ?
         AND (? = 0 OR NOT EXISTS (SELECT 1 FROM engine_claude_places WHERE account_id = engine_accounts.account_id AND place = 'cloud'))`,
        login.plan,
        now,
        existing.account_id,
        login.plan,
        login.reportedByDevice ? 1 : 0,
      );
    }
    return existing.account_id;
  }
  if (accountsOf(ctx.db, "anthropic").length >= MAX_ACCOUNTS_PER_PROVIDER) {
    throw badRequest(
      `You can connect up to ${MAX_ACCOUNTS_PER_PROVIDER} Claude accounts. Remove one first.`,
    );
  }
  const accountId = crypto.randomUUID().replaceAll("-", "");
  ctx.db.run(
    `INSERT INTO engine_accounts (${ACCOUNT_COLUMNS}) VALUES (?, 'anthropic', '', ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
    accountId,
    PROVIDER_LABELS.anthropic,
    identity,
    login.email.trim(),
    login.plan ?? null,
    now,
    now,
  );
  return accountId;
};

type PlaceRow = {
  account_id: string;
  place: string;
  device_name: string | null;
  is_default: number;
  updated_at: number;
  login_ends_at: number | null;
  login_ended: number;
};

const PLACE_COLUMNS = "account_id, place, device_name, is_default, updated_at, login_ends_at, login_ended";

const loginEndOf = (row: { login_ends_at: number | null; login_ended: number }) => ({
  ...(row.login_ends_at !== null ? { loginEndsAt: row.login_ends_at } : {}),
  ...(row.login_ended === 1 ? { loginEnded: true } : {}),
});

const noteClaudeCloudLogins = async (ctx: OwnerContext): Promise<void> => {
  const health = claudeCloudLoginHealth(ctx.db);
  if (health.size === 0) return;
  const rows = ctx.db.all<{ account_id: string; email: string | null }>(
    `SELECT a.account_id AS account_id, a.email AS email
       FROM engine_claude_places p JOIN engine_accounts a ON a.account_id = p.account_id
       WHERE p.place = ? AND a.provider = 'anthropic'`,
    CLOUD_PLACE,
  );
  for (const row of rows) {
    if (!row.email) continue;
    const login = health.get(await claudeCloudAccountKey(row.email));
    if (!login) continue;
    ctx.db.run(
      `UPDATE engine_claude_places SET login_ends_at = ?, login_ended = ?
         WHERE account_id = ? AND place = ?`,
      login.endsAt,
      login.ended ? 1 : 0,
      row.account_id,
      CLOUD_PLACE,
    );
  }
};

// Anthropic can change a login's seat tier at any time, so the profile is read again once a day.

const CLAUDE_PROFILE_JOB = "engines.claudeCloudProfile";
const CLAUDE_PROFILE_RETRY_MS = 10 * 60_000;

type ProfileRow = {
  account_id: string;
  email: string | null;
  profile_at: number | null;
  profile_tried_at: number | null;
};

const cloudProfileRows = (db: OwnerDbReader): ProfileRow[] =>
  db.all<ProfileRow>(
    `SELECT a.account_id AS account_id, a.email AS email, a.profile_at AS profile_at,
       a.profile_tried_at AS profile_tried_at
       FROM engine_claude_places p JOIN engine_accounts a ON a.account_id = p.account_id
       WHERE p.place = ? AND a.provider = 'anthropic'`,
    CLOUD_PLACE,
  );

const profileDue = (row: ProfileRow, now: number): boolean =>
  (row.profile_at === null || row.profile_at + CLAUDE_PROFILE_FRESH_MS <= now) &&
  (row.profile_tried_at === null || row.profile_tried_at + CLAUDE_PROFILE_RETRY_MS <= now);

const writeClaudeProfile = (ctx: OwnerContext, accountId: string, profile: ClaudeCloudProfile): void => {
  const now = Date.now();
  ctx.db.run(
    `UPDATE engine_accounts SET plan = COALESCE(?, plan), seat_tier = ?, profile_at = ?, profile_tried_at = ?,
       updated_at = ? WHERE account_id = ?`,
    profile.plan ?? null,
    profile.seatTier,
    now,
    now,
    now,
    accountId,
  );
};

// A job and several turns may need the same account. Join before checking the retry stamp:
// it may be the in-flight first read, not a failed read. A new sign-in invalidates it.
const profileReadKey = (id: string) => `claude-profile-read:${id}`;
const readClaudeCloudProfile = (ctx: OwnerContext, row: ProfileRow): Promise<void> => {
  const slot = profileReadKey(row.account_id);
  const memory = ctx.db.memory;
  const pending = memory?.get(slot) as Promise<void> | undefined;
  if (pending) return pending;
  if (!row.email || !profileDue(row, Date.now())) return Promise.resolve();
  const email = row.email;
  ctx.db.run("UPDATE engine_accounts SET profile_tried_at = ? WHERE account_id = ?", Date.now(), row.account_id);
  const read: Promise<void> = Promise.resolve().then(async () => {
    const key = await claudeCloudAccountKey(email);
    const token = await claudeCloudAccessToken(ctx, key);
    if (!token) return;
    const result = await fetchClaudeCloudProfile(token);
    if (result.ok && (!memory || memory.get(slot) === read)) writeClaudeProfile(ctx, row.account_id, result.profile);
    if (!result.ok) console.warn("[cloud-claude] Profile unavailable", { status: result.status });
  }).catch(() => {
    console.warn("[cloud-claude] Profile refresh unavailable");
  }).finally(() => {
    if (memory?.get(slot) === read) memory.delete(slot);
  });
  memory?.set(slot, read);
  return read;
};

const readDueClaudeCloudProfiles = async (ctx: OwnerContext): Promise<void> => {
  for (const candidate of cloudProfileRows(ctx.db)) {
    // Earlier reads yielded: a concurrent turn may already have checked or removed this login.
    const row = cloudProfileRows(ctx.db).find((entry) => entry.account_id === candidate.account_id);
    if (row) await readClaudeCloudProfile(ctx, row);
  }
};

const scheduleClaudeCloudProfiles = (ctx: OwnerContext): void => {
  const now = Date.now();
  if (!cloudProfileRows(ctx.db).some((row) => profileDue(row, now))) return;
  ctx.jobs.schedule(CLAUDE_PROFILE_JOB, now, null, { id: CLAUDE_PROFILE_JOB });
};

const chosenClaudeAccount = (db: OwnerDbReader): string | null =>
  db.one<{ account_id: string }>(
    `SELECT c.account_id AS account_id FROM engine_claude_choices c
       JOIN engine_accounts a ON a.account_id = c.account_id
       WHERE c.place = ? AND a.provider = 'anthropic'`,
    EVERY_PLACE,
  )?.account_id ?? null;

type HeldLogin = {
  account_id: string;
  place: string;
  is_default: number;
  limited_until: number | null;
  personal: number;
  login_ended: number;
  login_ends_at: number | null;
};

const heldClaudeLogins = (db: OwnerDbReader): Map<string, HeldLogin[]> => {
  const held = db.all<HeldLogin>(
    `SELECT p.account_id AS account_id, p.place AS place, p.is_default AS is_default,
       p.limited_until, p.login_ended, p.login_ends_at,
       (a.plan IN ('pro', 'max') AND a.status IS NULL AND COALESCE(a.plan_usage, 1) <> 0 AND a.email IS NOT NULL) AS personal
     FROM engine_claude_places p JOIN engine_accounts a ON a.account_id = p.account_id
     WHERE a.provider = 'anthropic' ORDER BY a.created_at, a.rowid`,
  );
  const byPlace = new Map<string, HeldLogin[]>();
  for (const row of held) byPlace.set(row.place, [...(byPlace.get(row.place) ?? []), row]);
  return byPlace;
};

const livePersonalLogin = (row: HeldLogin, now: number) =>
  row.personal === 1 && !row.login_ended && (row.login_ends_at === null || row.login_ends_at > now);

/** Null: the work waits for its own login's reset. Moving to another login needs `accountFailoverGranted`. */
export const noteCloudClaudeLimit = (
  db: OwnerDb,
  jobs: OwnerJobs,
  message: string,
  until: number,
  now: number,
): { retry: true } | { retry: false; until: number } | null => {
  if (!accountFailoverGranted(db)) return null;
  // The executor names the login that actually ran. A concurrent turn may already have moved the pool.
  const email = /^Claude usage limit reached for ([^\s]+@[^\s]+)\.(?:\s|$)/u.exec(message)?.[1];
  if (!email) return null;
  const account = db.one<{ account_id: string }>(
    "SELECT account_id FROM engine_accounts WHERE provider = 'anthropic' AND email = ? COLLATE NOCASE",
    email,
  );
  if (!account) return null;
  db.run(
    `UPDATE engine_claude_places SET limited_until = MAX(COALESCE(limited_until, 0), ?)
       WHERE place = ? AND account_id = ?`,
    Math.min(now + 8 * 24 * 60 * 60_000, until), CLOUD_PLACE, account.account_id,
  );
  if (!db.one("SELECT 1 FROM owner_jobs WHERE id = ?", CLAUDE_LIMIT_JOB)) {
    jobs.schedule(CLAUDE_LIMIT_JOB, now + CLAUDE_LIMIT_CHECK_MS, null, { id: CLAUDE_LIMIT_JOB });
  }
  const rows = heldClaudeLogins(db).get(CLOUD_PLACE) ?? [];
  if (!rows.some((row) => row.account_id === account.account_id && row.personal)) return null;
  const earliest = firstClaudeRoom(db, rows, now);
  if (earliest === null) return null;
  return earliest <= now ? { retry: true } : { retry: false, until: earliest };
};

/** When the first login the cloud may move between has room (past or 0: now). Null: the login in use is not one of them. */
const firstClaudeRoom = (db: OwnerDbReader, rows: readonly HeldLogin[], now: number): number | null => {
  const active = resolveClaudePlace(rows, chosenClaudeAccount(db), true);
  const live = rows.filter((row) => livePersonalLogin(row, now));
  if (!live.some((row) => row.account_id === active?.accountId)) return null;
  return Math.min(...live.map((row) => row.limited_until ?? 0));
};

/** While every login the cloud may move between is at its limit: when the first one resets. */
export const cloudClaudeFullUntil = (db: OwnerDbReader, now: number): number | null => {
  if (!accountFailoverGranted(db)) return null;
  const earliest = firstClaudeRoom(db, heldClaudeLogins(db).get(CLOUD_PLACE) ?? [], now);
  return earliest !== null && earliest > now ? earliest : null;
};

/**
 * A limit can be lifted before its date (Anthropic resets some weeks early, and keeps the date). While one is noted the
 * account's own usage is read again now and then, and soon after a computer reports room on it. Only Anthropic's answer
 * lifts the limit, so an old reading never does. A login nobody uses can't be asked once its token has run out: then a
 * computer's reading decides, if it is newer than that token. The limit was noted by a turn the token still served.
 */
const CLAUDE_LIMIT_JOB = "engines.claudeCloudLimit";
const CLAUDE_LIMIT_CHECK_MS = 30 * 60_000;
const CLAUDE_LIMIT_CHECK_GAP_MS = 5 * 60_000;
const CLAUDE_ROOM_PERCENT = 10;
/** A five-hour limit is gone by itself before a week's reading could say anything about it. */
const CLAUDE_SHORT_LIMIT_MS = 5 * 60 * 60_000;

type LimitedLogin = { account_id: string; email: string; limited_until: number };

const limitedClaudeLogins = (db: OwnerDbReader, now: number): LimitedLogin[] =>
  db.all<LimitedLogin>(
    `SELECT p.account_id, a.email, p.limited_until
       FROM engine_claude_places p JOIN engine_accounts a ON a.account_id = p.account_id
      WHERE p.place = ? AND p.limited_until > ? AND p.login_ended = 0 AND a.provider = 'anthropic' AND a.email IS NOT NULL`,
    CLOUD_PLACE,
    now,
  );

const roomReading = (db: OwnerDbReader, login: LimitedLogin): PlanReading | null =>
  db.one<PlanReading>(
    `SELECT ${PLAN_READING_COLUMNS} FROM engine_plan_readings
      WHERE provider = 'claude' AND account = ? AND period = 'week' AND percent_left >= ? AND sampled_at < ?`,
    planAccountKey("claude", login.email) ?? "",
    CLAUDE_ROOM_PERCENT,
    login.limited_until - CLAUDE_SHORT_LIMIT_MS,
  );

const watchClaudeLimits = (ctx: OwnerContext): void => {
  const limited = limitedClaudeLogins(ctx.db, ctx.now);
  if (limited.length === 0) return;
  const next = ctx.db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id = ?", CLAUDE_LIMIT_JOB)?.run_at;
  const checkedAt = (next ?? 0) - CLAUDE_LIMIT_CHECK_MS;
  const due =
    next === undefined ||
    (next > ctx.now &&
      checkedAt + CLAUDE_LIMIT_CHECK_GAP_MS <= ctx.now &&
      limited.some((login) => (roomReading(ctx.db, login)?.sampledAt ?? 0) > checkedAt));
  if (due) ctx.jobs.schedule(CLAUDE_LIMIT_JOB, ctx.now, null, { id: CLAUDE_LIMIT_JOB });
};

const checkClaudeLimits = async (ctx: OwnerContext): Promise<void> => {
  for (const login of limitedClaudeLogins(ctx.db, ctx.now)) {
    const key = await claudeCloudAccountKey(login.email);
    const token = await claudeCloudAccessToken(ctx, key);
    let room: boolean;
    if (token) {
      const usage = await fetchClaudeCloudUsage(token);
      if (!usage.ok) console.warn("[cloud-claude] Usage unavailable", { status: usage.status });
      room = usage.ok && usage.mostUsed <= 100 - CLAUDE_ROOM_PERCENT;
    } else {
      const expiredAt = claudeCloudTokenExpiry(ctx.db, key);
      room = expiredAt !== null && (roomReading(ctx.db, login)?.sampledAt ?? 0) > expiredAt;
    }
    if (!room) continue;
    ctx.db.run(
      "UPDATE engine_claude_places SET limited_until = NULL WHERE account_id = ? AND place = ? AND limited_until = ?",
      login.account_id,
      CLOUD_PLACE,
      login.limited_until,
    );
    console.info(JSON.stringify({ event: "claude_cloud_limit_lifted", accountId: login.account_id, until: login.limited_until, by: token ? "usage" : "reading" }));
  }
  const now = Date.now();
  if (limitedClaudeLogins(ctx.db, now).length === 0) return;
  ctx.jobs.schedule(CLAUDE_LIMIT_JOB, now + CLAUDE_LIMIT_CHECK_MS, null, { id: CLAUDE_LIMIT_JOB });
};
const resolveClaudePlace = (
  rows: readonly HeldLogin[],
  chosen: string | null,
  failover: boolean,
): { accountId: string; reason: "selected" | "own_login" | "other_login" } | null => {
  const preferred = rows.find((row) => row.account_id === chosen) ?? rows.find((row) => row.is_default === 1) ?? rows[0];
  const now = Date.now();
  if (failover && preferred?.place === CLOUD_PLACE && preferred.personal && (preferred.limited_until ?? 0) > now) {
    const spare = rows.find((row) => livePersonalLogin(row, now) && (row.limited_until ?? 0) <= now);
    if (spare) return { accountId: spare.account_id, reason: "other_login" };
  }
  if (!preferred) return null;
  return {
    accountId: preferred.account_id,
    reason: preferred.account_id === chosen ? "selected" : preferred.is_default === 1 ? "own_login" : "other_login",
  };
};

/** The plan of the Claude login the cloud runs, unless that login has ended. */
export const cloudClaudeLoginPlan = (db: OwnerDbReader): ClaudeLoginPlan | null => {
  const accountId = claudeActiveByPlace(db).get(CLOUD_PLACE);
  if (!accountId) return null;
  const row = db.one<{ plan: string | null; seat_tier: string | null; login_ended: number }>(
    `SELECT a.plan AS plan, a.seat_tier AS seat_tier, p.login_ended AS login_ended
       FROM engine_accounts a JOIN engine_claude_places p ON p.account_id = a.account_id AND p.place = ?
       WHERE a.account_id = ?`,
    CLOUD_PLACE,
    accountId,
  );
  return row && row.login_ended !== 1 ? { plan: row.plan, seatTier: row.seat_tier } : null;
};

/**
 * The plan of the cloud's active ChatGPT connection: `chatgpt_plan_type` from its latest id token, else "paid" or
 * "free" as its model list last showed (`noteChatGptModelsTier`).
 */
export const cloudChatGptPlanType = (db: OwnerDbReader): string | null =>
  activeAccountOf(accountsOf(db, "chatgpt"), providerSettings(db, "chatgpt"), accountFailoverGranted(db))?.plan ?? null;

const claudeActiveByPlace = (db: OwnerDbReader): Map<string, string> => {
  const chosen = chosenClaudeAccount(db);
  const failover = accountFailoverGranted(db);
  const active = new Map<string, string>();
  for (const [place, rows] of heldClaudeLogins(db)) {
    const pick = resolveClaudePlace(rows, chosen, failover);
    if (pick) active.set(place, pick.accountId);
  }
  return active;
};

type ClaudeDeviceRow = {
  place: string;
  device_name: string | null;
  cli_installed: number | null;
  updated_at: number;
};

const readClaudeOverview = (db: OwnerDbReader): ClaudeOverview => {
  const chosen = chosenClaudeAccount(db);
  const held = heldClaudeLogins(db);
  const failover = accountFailoverGranted(db);
  const emails = new Map(
    db
      .all<{ account_id: string; email: string | null }>(
        "SELECT account_id, email FROM engine_accounts WHERE provider = 'anthropic'",
      )
      .map((row) => [row.account_id, row.email ?? undefined] as const),
  );
  const devices = new Map<string, { name?: string; cliInstalled?: boolean; updatedAt: number }>();
  for (const row of db.all<ClaudeDeviceRow>(
    "SELECT place, device_name, cli_installed, updated_at FROM engine_claude_devices",
  )) {
    devices.set(row.place, {
      ...(row.device_name ? { name: row.device_name } : {}),
      ...(row.cli_installed === null ? {} : { cliInstalled: row.cli_installed === 1 }),
      updatedAt: row.updated_at,
    });
  }
  for (const row of db.all<{ place: string; device_name: string | null; updated_at: number }>(
    "SELECT place, device_name, MAX(updated_at) AS updated_at FROM engine_claude_places WHERE place <> ? GROUP BY place",
    CLOUD_PLACE,
  )) {
    if (devices.has(row.place)) continue;
    devices.set(row.place, {
      ...(row.device_name ? { name: row.device_name } : {}),
      updatedAt: row.updated_at,
    });
  }
  const account = (accountId: string) => {
    const email = emails.get(accountId);
    return { accountId, ...(email ? { email } : {}) };
  };
  const statusOf = (place: string): Pick<ClaudePlaceStatus, "inUse" | "missingChosen" | "ownLogin"> => {
    const rows = held.get(place) ?? [];
    const pick = resolveClaudePlace(rows, chosen, failover);
    const own = rows.find((row) => row.is_default === 1);
    return {
      inUse: pick ? { ...account(pick.accountId), reason: pick.reason } : null,
      ...(own ? { ownLogin: account(own.account_id) } : {}),
      missingChosen: Boolean(chosen && !rows.some((row) => row.account_id === chosen)),
    };
  };
  const cloudStatus = statusOf(CLOUD_PLACE);
  const cloudUpdatedAt =
    db.one<{ updated_at: number | null }>(
      "SELECT MAX(updated_at) AS updated_at FROM engine_claude_places WHERE place = ?",
      CLOUD_PLACE,
    )?.updated_at ?? 0;
  const places: ClaudePlaceStatus[] = [
    {
      kind: "cloud",
      inUse: cloudStatus.inUse,
      missingChosen: cloudStatus.missingChosen,
      updatedAt: cloudUpdatedAt,
    },
    ...[...devices]
      .map(([place, device]): ClaudePlaceStatus => ({
        kind: "device",
        deviceId: place.slice("device:".length),
        ...(device.name ? { deviceName: device.name } : {}),
        ...(device.cliInstalled === undefined ? {} : { cliInstalled: device.cliInstalled }),
        ...statusOf(place),
        updatedAt: device.updatedAt,
      }))
      .sort((a, b) => (a.deviceName ?? "").localeCompare(b.deviceName ?? "")),
  ];
  return { chosenAccountId: chosen, places };
};

const formatPlaces = (
  rows: readonly PlaceRow[],
  accountId: string,
  active: ReadonlyMap<string, string>,
): ClaudeLoginPlace[] =>
  rows.map((row): ClaudeLoginPlace =>
    row.place === CLOUD_PLACE
      ? {
          kind: "cloud",
          active: active.get(row.place) === accountId,
          ...loginEndOf(row),
          updatedAt: row.updated_at,
        }
      : {
          kind: "device",
          deviceId: row.place.slice("device:".length),
          ...(row.device_name ? { deviceName: row.device_name } : {}),
          ...(row.is_default ? { isDefault: true } : {}),
          active: active.get(row.place) === accountId,
          updatedAt: row.updated_at,
        },
  );

const reportClaudeLogins = (
  ctx: OwnerContext,
  args: EngineCalls["engines.reportClaudeLogins"]["args"],
): null => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.reportClaudeLogins",
    { count: 60, windowMs: 10 * 60_000 },
    "Too many sign-in reports. Please wait a moment.",
  );
  const place = devicePlace(args.deviceId);
  const deviceName = text(args.deviceName, 120) ?? null;
  const cliInstalled = args.cliInstalled === undefined ? null : args.cliInstalled ? 1 : 0;
  const device = ctx.db.one<ClaudeDeviceRow>(
    "SELECT place, device_name, cli_installed, updated_at FROM engine_claude_devices WHERE place = ?",
    place,
  );
  if (!device || device.device_name !== deviceName || device.cli_installed !== cliInstalled) {
    ctx.db.run(
      `INSERT INTO engine_claude_devices (place, device_name, cli_installed, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (place) DO UPDATE SET device_name = excluded.device_name,
         cli_installed = excluded.cli_installed, updated_at = excluded.updated_at`,
      place,
      deviceName,
      cliInstalled,
      ctx.now,
    );
  }
  const seen = new Set<string>();
  for (const login of args.logins) {
    const email = text(login.email);
    if (!email || seen.has(claudeIdentity(email))) continue;
    seen.add(claudeIdentity(email));
    const accountId = ensureClaudeAccount(ctx, {
      email,
      reportedByDevice: true,
      ...(text(login.plan, 40) ? { plan: text(login.plan, 40)! } : {}),
    });
    const isDefault = login.isDefault === true ? 1 : 0;
    const current = ctx.db.one<PlaceRow>(
      `SELECT ${PLACE_COLUMNS} FROM engine_claude_places WHERE account_id = ? AND place = ?`,
      accountId,
      place,
    );
    if (!current || current.device_name !== deviceName || current.is_default !== isDefault) {
      ctx.db.run(
        `INSERT INTO engine_claude_places (account_id, place, device_name, is_default, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (account_id, place) DO UPDATE SET device_name = excluded.device_name,
           is_default = excluded.is_default, updated_at = excluded.updated_at`,
        accountId,
        place,
        deviceName,
        isDefault,
        ctx.now,
      );
    }
  }
  for (const row of ctx.db.all<{ account_id: string; identity: string | null }>(
    `SELECT p.account_id AS account_id, a.identity AS identity FROM engine_claude_places p
       JOIN engine_accounts a ON a.account_id = p.account_id WHERE p.place = ?`,
    place,
  )) {
    if (!row.identity || !seen.has(row.identity)) {
      ctx.db.run(
        "DELETE FROM engine_claude_places WHERE account_id = ? AND place = ?",
        row.account_id,
        place,
      );
    }
  }
  scheduleClaudeCloudProfiles(ctx);
  return null;
};

const startClaudeCloud = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.startClaudeCloudLogin"]["args"],
): Promise<EngineCalls["engines.startClaudeCloudLogin"]["result"]> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.startClaudeCloudLogin",
    { count: 20, windowMs: 10 * 60_000 },
    "Too many sign-in attempts. Try again in a few minutes.",
  );
  if (!cloudSandboxAccess(ctx).enabled) {
    throw new RpcError("FORBIDDEN", CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE, {
      reason: "subscription_required",
    });
  }
  const loginId = newClaudeCloudLoginId();
  const email = text(args.email);
  const started = await startClaudeCloudLogin(ctx.env, ctx.ownerId, loginId, email);
  if (!started.ok) throw new RpcError("UNAVAILABLE", started.error, { retryable: true });
  ctx.db.run("DELETE FROM engine_claude_logins WHERE expires_at <= ?", ctx.now);
  ctx.db.run(
    "INSERT INTO engine_claude_logins (login_id, expires_at) VALUES (?, ?)",
    loginId,
    ctx.now + CONNECT_TTL_MS,
  );
  return { loginId, authorizeUrl: started.authorizeUrl };
};

const finishClaudeCloud = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.finishClaudeCloudLogin"]["args"],
): Promise<EngineCalls["engines.finishClaudeCloudLogin"]["result"]> => {
  const pending = ctx.db.one<{ login_id: string; expires_at: number }>(
    "SELECT login_id, expires_at FROM engine_claude_logins WHERE login_id = ?",
    args.loginId,
  );
  if (!pending || pending.expires_at <= ctx.now) {
    throw badRequest("This sign-in expired. Start signing in to Claude again.");
  }
  ctx.db.run("DELETE FROM engine_claude_logins WHERE login_id = ?", args.loginId);
  const finished = await finishClaudeCloudLogin(ctx.env, ctx.ownerId, args.loginId, args.code.trim());
  if (!finished.ok) throw badRequest(finished.error);
  await storeClaudeCloudSignIn(ctx, finished.key, finished.credentials);
  const accountId = ensureClaudeAccount(ctx, {
    email: finished.email,
    ...(finished.plan ? { plan: finished.plan } : {}),
  });
  ctx.db.memory?.delete(profileReadKey(accountId));
  if (!finished.profile) ctx.db.run("UPDATE engine_accounts SET plan = ?, seat_tier = NULL, profile_at = NULL, profile_tried_at = NULL WHERE account_id = ?", finished.plan ?? null, accountId);
  if (finished.profile) writeClaudeProfile(ctx, accountId, finished.profile);
  ctx.db.run(
    `INSERT INTO engine_claude_places (account_id, place, device_name, updated_at) VALUES (?, ?, NULL, ?)
     ON CONFLICT (account_id, place) DO UPDATE SET updated_at = excluded.updated_at`,
    accountId,
    CLOUD_PLACE,
    Date.now(),
  );
  ctx.db.run(
    "UPDATE engine_claude_places SET login_ends_at = NULL, login_ended = 0, limited_until = NULL WHERE account_id = ? AND place = ?",
    accountId,
    CLOUD_PLACE,
  );
  await noteClaudeCloudLogins(ctx);
  scheduleClaudeCloudProfiles(ctx);
  return { accountId, email: finished.email };
};

export const ensureTestClaudeCloudAccount = (ctx: OwnerContext): void => {
  const known = ctx.db.one<{ account_id: string }>(
    "SELECT account_id FROM engine_accounts WHERE provider = 'anthropic' AND identity = ?",
    claudeIdentity(TEST_CLAUDE_EMAIL),
  );
  if (known) return;
  if (accountsOf(ctx.db, "anthropic").length >= MAX_ACCOUNTS_PER_PROVIDER) return;
  const accountId = ensureClaudeAccount(ctx, { email: TEST_CLAUDE_EMAIL, plan: "test" });
  ctx.db.run(
    `INSERT INTO engine_claude_places (account_id, place, device_name, updated_at) VALUES (?, ?, NULL, ?)
     ON CONFLICT (account_id, place) DO UPDATE SET updated_at = excluded.updated_at`,
    accountId,
    CLOUD_PLACE,
    ctx.now,
  );
};

const cancelClaudeCloud = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.cancelClaudeCloudLogin"]["args"],
): Promise<null> => {
  const pending = ctx.db.one<{ login_id: string }>(
    "SELECT login_id FROM engine_claude_logins WHERE login_id = ?",
    args.loginId,
  );
  if (!pending) return null;
  ctx.db.run("DELETE FROM engine_claude_logins WHERE login_id = ?", args.loginId);
  await cancelClaudeCloudLogin(ctx.env, ctx.ownerId, args.loginId).catch(() => undefined);
  return null;
};

const claudeAccount = (db: OwnerDbReader, accountId: string): AccountRow | null =>
  db.one<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM engine_accounts WHERE provider = 'anthropic' AND account_id = ?`,
    accountId,
  );

const signOutClaudeCloudRow = async (ctx: OwnerContext, row: AccountRow): Promise<void> => {
  ctx.db.memory?.delete(profileReadKey(row.account_id));
  if (row.email) {
    const credentials = await takeClaudeCloudSignOut(ctx, await claudeCloudAccountKey(row.email));
    if (credentials) {
      await signOutClaudeCloudAccount(ctx.env, ctx.ownerId, credentials).catch(() => undefined);
    }
  }
  ctx.db.run(
    "DELETE FROM engine_claude_places WHERE account_id = ? AND place = ?",
    row.account_id,
    CLOUD_PLACE,
  );
};

const signOutClaudeCloud = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.signOutClaudeCloud"]["args"],
): Promise<null> => {
  const row = claudeAccount(ctx.db, args.accountId);
  if (!row) throw new RpcError("NOT_FOUND", "That account isn't connected anymore.");
  await signOutClaudeCloudRow(ctx, row);
  return null;
};

export const claudeCloudAccount = async (
  ctx: OwnerContext,
  model?: string,
): Promise<CloudClaudeAccountRef | { missing: true; email?: string }> => {
  const accountId = claudeActiveByPlace(ctx.db).get(CLOUD_PLACE);
  const active = accountId ? claudeAccount(ctx.db, accountId) : null;
  if (!active?.email) return { missing: true };
  const profile = cloudProfileRows(ctx.db).find((row) => row.account_id === active.account_id);
  // Opus, Sonnet, Haiku and spare prewarming never need the provider profile on the turn's critical path.
  if (profile && model && (isClaudeFableModel(model) || isClaudeBestModel(model) || model === "default")) {
    await readClaudeCloudProfile(ctx, profile);
  } else scheduleClaudeCloudProfiles(ctx);
  watchClaudeLimits(ctx);
  const known = ctx.db.one<{ plan: string | null; seat_tier: string | null; profile_at: number | null }>(
    "SELECT plan, seat_tier, profile_at FROM engine_accounts WHERE account_id = ?",
    active.account_id,
  );
  const key = await claudeCloudAccountKey(active.email);
  const switches = ctx.db.all<{ choice_json: string }>("SELECT choice_json FROM claude_model_switches WHERE account_key = ? AND until > ?", key, ctx.now)
    .flatMap((row) => parseCloudModelSwitch(JSON.parse(row.choice_json)) ?? []);
  return {
    key,
    ...(switches.length ? { switches } : {}),
    email: active.email,
    ...(known?.plan ? { plan: known.plan } : {}),
    ...(known?.profile_at ? { profileAt: known.profile_at } : {}),
    ...(known?.seat_tier ? { seatTier: known.seat_tier } : {}),
  };
};

const shareRegistration = (
  ctx: OwnerContext,
  registration: { clientId: string; email?: string; name?: string },
): void => {
  ctx.db.run(
    `INSERT INTO engine_chatgpt_registrations (client_id, email, name, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (client_id) DO UPDATE SET email = COALESCE(excluded.email, email),
       name = COALESCE(excluded.name, name), updated_at = excluded.updated_at`,
    registration.clientId,
    registration.email ?? null,
    registration.name ?? null,
    Date.now(),
  );
};

const shareChatGptRegistration = (
  ctx: OwnerContext,
  args: EngineCalls["engines.shareChatGptRegistration"]["args"],
): null => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.shareChatGptRegistration",
    { count: 30, windowMs: 10 * 60_000 },
    "Too many ChatGPT registrations. Please wait a moment.",
  );
  if (!isIssuedChatGptClientId(args.clientId)) throw badRequest("That isn't a ChatGPT client id.");
  const email = text(args.email);
  const name = text(args.name, 200);
  shareRegistration(ctx, {
    clientId: args.clientId,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
  });
  return null;
};

/**
 * Registrations someone signed in with. One ChatGPT issued but never signed in on (it refused the code) has no
 * identity to offer as "Continue as"; it stays known only so startConnect `clientId` can sign in to it again.
 */
const readRegistrations = (db: OwnerDbReader): ChatGptSharedRegistration[] =>
  db
    .all<{ client_id: string; email: string | null; name: string | null; updated_at: number }>(
      `SELECT client_id, email, name, updated_at FROM engine_chatgpt_registrations
       WHERE email IS NOT NULL OR name IS NOT NULL ORDER BY updated_at DESC`,
    )
    .map((row) => ({
      clientId: row.client_id,
      ...(row.email ? { email: row.email } : {}),
      ...(row.name ? { name: row.name } : {}),
      updatedAt: row.updated_at,
    }));

const cloudHostId = (ctx: OwnerContext): string => {
  const row = ctx.db.one<{ host_id: string | null }>(
    "SELECT host_id FROM engine_provider_settings WHERE provider = 'chatgpt'",
  );
  if (isChatGptHostId(row?.host_id)) return row.host_id;
  const hostId = createChatGptHostId();
  ctx.db.run(
    `INSERT INTO engine_provider_settings (provider, active_account_id, host_id, updated_at)
     VALUES ('chatgpt', NULL, ?, ?)
     ON CONFLICT (provider) DO UPDATE SET host_id = excluded.host_id`,
    hostId,
    ctx.now,
  );
  return hostId;
};

const chatGptAccount = (db: OwnerDbReader, accountId: string): AccountRow | null =>
  db.one<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM engine_accounts WHERE provider = 'chatgpt' AND account_id = ?`,
    accountId,
  );

const chatGptRpcError = (error: unknown): RpcError => {
  if (error instanceof RpcError) return error;
  if (error instanceof ChatGptError) {
    return error.retryable
      ? new RpcError("UNAVAILABLE", error.message, { retryable: true })
      : badRequest(error.message);
  }
  return new RpcError("UNAVAILABLE", "ChatGPT sign-in is temporarily unavailable. Try again.", {
    retryable: true,
  });
};

const startConnect = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.startConnect"]["args"],
): Promise<EngineCalls["engines.startConnect"]["result"]> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.startConnect",
    { count: 20, windowMs: 10 * 60_000 },
    "Too many connect attempts. Try again in a few minutes.",
  );
  await currentCredentialKey(ctx.env).key;
  let saved: { accountId?: string; clientId: string; loginHint?: string } | undefined;
  if (!args.accountId && args.clientId) {
    const shared = ctx.db.one<{ client_id: string; email: string | null }>(
      "SELECT client_id, email FROM engine_chatgpt_registrations WHERE client_id = ?",
      args.clientId,
    );
    if (!shared || !isIssuedChatGptClientId(shared.client_id)) {
      throw new RpcError("NOT_FOUND", "That ChatGPT registration isn't known here anymore.");
    }
    const existing = ctx.db.one<{ account_id: string }>(
      "SELECT account_id FROM engine_accounts WHERE provider = 'chatgpt' AND identity = ?",
      shared.client_id,
    );
    saved = {
      ...(existing ? { accountId: existing.account_id } : {}),
      clientId: shared.client_id,
      ...(shared.email ? { loginHint: shared.email } : {}),
    };
  }
  if (args.accountId) {
    const row = chatGptAccount(ctx.db, args.accountId);
    if (!row) throw new RpcError("NOT_FOUND", "That ChatGPT account isn't saved anymore.");
    let payload: StoredEnginePayload;
    try {
      payload = await decryptPayload(ctx, "chatgpt", row.payload);
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError("CONFLICT", "This ChatGPT account's registration is unreadable. Remove it and add it again.");
    }
    if (!isIssuedChatGptClientId(payload.clientId)) {
      throw new RpcError("CONFLICT", "This ChatGPT account's registration is incomplete. Remove it and add it again.");
    }
    saved = {
      accountId: row.account_id,
      clientId: payload.clientId,
      ...(row.email ? { loginHint: row.email } : {}),
    };
  }
  let authorizationEndpoint: string;
  try {
    authorizationEndpoint = (await chatGptDiscovery()).authorization_endpoint;
  } catch (error) {
    throw chatGptRpcError(error);
  }
  const pending = await createChatGptPendingSignIn();
  const redirectUri = chatGptLoopbackRedirectUri(
    args.redirectPort ?? CHATGPT_SIWC.defaultLoopbackPort,
  );
  const authorizeUrl = chatGptAuthorizeUrl({
    authorizationEndpoint,
    ...(saved ? { clientId: saved.clientId } : {}),
    hostId: cloudHostId(ctx),
    redirectUri,
    state: pending.state,
    nonce: pending.nonce,
    challenge: pending.challenge,
    ...(saved?.loginHint ? { loginHint: saved.loginHint } : {}),
    ...(args.enablePlanUsage ? { reconsent: true } : {}),
  });
  const connectId = crypto.randomUUID();
  ctx.db.run("DELETE FROM engine_connects WHERE expires_at <= ?", ctx.now);
  ctx.db.run(
    `INSERT INTO engine_connects
       (connect_id, provider, account_id, client_id, state, nonce, verifier, redirect_uri, expires_at)
     VALUES (?, 'chatgpt', ?, ?, ?, ?, ?, ?, ?)`,
    connectId,
    saved?.accountId ?? null,
    saved?.clientId ?? null,
    pending.state,
    pending.nonce,
    pending.verifier,
    redirectUri,
    ctx.now + CONNECT_TTL_MS,
  );
  return {
    connectId,
    authorizeUrl,
    redirectUri,
    ...(saved?.accountId ? { accountId: saved.accountId } : {}),
    ...(saved ? { clientId: saved.clientId } : {}),
  };
};

const reauthPayload = (clientId: string, subject?: string): StoredEnginePayload => ({
  access: "",
  refresh: "",
  expires: 0,
  clientId,
  ...(subject ? { subject } : {}),
});

const finishConnect = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.finishConnect"]["args"],
): Promise<EngineCalls["engines.finishConnect"]["result"]> => {
  const connect = ctx.db.one<ConnectRow>(
    `SELECT provider, account_id, client_id, state, nonce, verifier, redirect_uri, expires_at
     FROM engine_connects WHERE connect_id = ?`,
    args.connectId,
  );
  if (!connect || connect.expires_at <= ctx.now || connect.provider !== "chatgpt") {
    throw badRequest("This sign-in attempt expired. Start signing in to ChatGPT again.");
  }
  let callback: ChatGptCallback;
  try {
    callback = parseChatGptCallback(args.pastedInput, {
      state: connect.state,
      ...(connect.client_id ? { savedClientId: connect.client_id } : {}),
    });
  } catch (error) {
    if (error instanceof ChatGptError && error.code !== "state_mismatch") {
      ctx.db.run("DELETE FROM engine_connects WHERE connect_id = ?", args.connectId);
    }
    throw chatGptRpcError(error);
  }
  ctx.db.run("DELETE FROM engine_connects WHERE connect_id = ?", args.connectId);

  const savedAccountId =
    connect.account_id ??
    ctx.db.one<{ account_id: string }>(
      "SELECT account_id FROM engine_accounts WHERE provider = 'chatgpt' AND identity = ?",
      callback.clientId,
    )?.account_id ??
    null;
  let expectedSubject: string | undefined;
  if (savedAccountId) {
    const row = chatGptAccount(ctx.db, savedAccountId);
    if (!row) throw new RpcError("NOT_FOUND", "That ChatGPT account isn't saved anymore.");
    expectedSubject = await decryptPayload(ctx, "chatgpt", row.payload)
      .then((payload) => payload.subject)
      .catch(() => undefined);
  } else {
    if (accountsOf(ctx.db, "chatgpt").length >= MAX_ACCOUNTS_PER_PROVIDER) {
      throw badRequest(
        `You can connect up to ${MAX_ACCOUNTS_PER_PROVIDER} accounts per provider. Remove one first.`,
      );
    }
    // A new registration: remember it before the exchange, so starting again (startConnect `clientId`) signs in to
    // it rather than registering Stella again. No account is saved until ChatGPT hands over the sign-in.
    shareRegistration(ctx, { clientId: callback.clientId });
  }

  let registration: ChatGptRegistration;
  try {
    registration = await completeChatGptSignIn({
      callback,
      verifier: connect.verifier,
      nonce: connect.nonce,
      redirectUri: connect.redirect_uri,
      ...(expectedSubject ? { expectedSubject } : {}),
    });
  } catch (error) {
    if (error instanceof ChatGptError && error.code === CHATGPT_CODE_REFUSED_CODE) {
      throw new RpcError("BAD_REQUEST", error.message, { reason: CHATGPT_CODE_REFUSED_REASON });
    }
    throw chatGptRpcError(error);
  }
  const payload: StoredEnginePayload = {
    access: registration.tokens.access,
    refresh: registration.tokens.refresh,
    expires: registration.tokens.expiresAt,
    clientId: registration.clientId,
    subject: registration.subject,
    scopes: registration.tokens.scopes,
    ...(registration.tokens.earliestRefreshAt !== undefined
      ? { earliestRefreshAt: registration.tokens.earliestRefreshAt }
      : {}),
  };
  const accountId = writeAccount(
    ctx,
    "chatgpt",
    {
      payload: await encryptPayload(ctx, "chatgpt", payload),
      planUsage: registration.planUsage,
    },
    {
      identity: registration.clientId,
      ...(registration.email ? { email: registration.email } : {}),
      ...(registration.name ? { name: registration.name } : {}),
      ...((plan) => (plan ? { plan } : {}))(chatGptPlanTypeOfIdToken(registration.idToken)),
    },
  );
  shareRegistration(ctx, {
    clientId: registration.clientId,
    ...(registration.email ? { email: registration.email } : {}),
    ...(registration.name ? { name: registration.name } : {}),
  });
  if (!chatGptPlanTypeOfIdToken(registration.idToken)) {
    noteChatGptModelsTier(ctx, await listChatGptModels(registration.tokens.access).catch(() => []));
  }
  return { accountId, planUsage: registration.planUsage };
};

const listModels = async (
  ctx: OwnerContext,
  _args: EngineCalls["engines.listModels"]["args"],
): Promise<EngineCalls["engines.listModels"]["result"]> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.listModels",
    { count: 30, windowMs: 60_000 },
    "Too many model list requests. Please wait a moment.",
  );
  const access = await sharedAccess(ctx);
  if (!access || "needsSignIn" in access) return null;
  try {
    const models = await listChatGptModels(access.accessToken);
    noteChatGptModelsTier(ctx, models);
    return { models };
  } catch (error) {
    throw chatGptRpcError(error);
  }
};

const signOutChatGpt = async (ctx: OwnerContext, row: AccountRow): Promise<boolean> => {
  let payload: StoredEnginePayload | null = null;
  try {
    payload = await decryptPayload(ctx, "chatgpt", row.payload);
  } catch {
    payload = null;
  }
  const revoked =
    payload?.clientId && payload.refresh
      ? await revokeChatGptRefreshToken({ clientId: payload.clientId, refreshToken: payload.refresh })
      : true;
  if (payload?.clientId) {
    const kept = await encryptPayload(ctx, "chatgpt", reauthPayload(payload.clientId, payload.subject));
    ctx.db.run(
      `UPDATE engine_accounts SET payload = ?, status = 'signed_out',
         updated_at = ? WHERE account_id = ? AND payload = ?`,
      kept,
      Date.now(),
      row.account_id,
      row.payload,
    );
  } else {
    ctx.db.run("DELETE FROM engine_accounts WHERE account_id = ?", row.account_id);
  }
  return revoked;
};

const disconnect = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.disconnect"]["args"],
): Promise<EngineCalls["engines.disconnect"]["result"]> => {
  const targets = accountsOf(ctx.db, args.provider).filter(
    (row) => !args.accountId || row.account_id === args.accountId,
  );
  let revoked = true;
  if (args.provider === "chatgpt") {
    for (const row of targets) {
      if (row.status !== "signed_out" && !(await signOutChatGpt(ctx, row))) revoked = false;
      if (args.forget) ctx.db.run("DELETE FROM engine_accounts WHERE account_id = ?", row.account_id);
    }
  } else {
    for (const row of targets) {
      const inCloud = ctx.db.one(
        "SELECT 1 AS present FROM engine_claude_places WHERE account_id = ? AND place = 'cloud'",
        row.account_id,
      );
      if (inCloud) await signOutClaudeCloudRow(ctx, row).catch(() => undefined);
      ctx.db.run("DELETE FROM engine_claude_choices WHERE account_id = ?", row.account_id);
      ctx.db.run("DELETE FROM engine_claude_places WHERE account_id = ?", row.account_id);
      ctx.db.run("DELETE FROM engine_accounts WHERE account_id = ?", row.account_id);
    }
  }
  const remaining = accountsOf(ctx.db, args.provider);
  const servable = remaining.filter(isServable);
  if (args.provider === "chatgpt") {
    const settings = providerSettings(ctx.db, args.provider);
    if (!servable.some((row) => row.account_id === settings?.active_account_id)) {
      writeActiveAccount(ctx, args.provider, servable[0]?.account_id ?? null);
    }
  }
  return args.provider === "chatgpt" ? { revoked } : null;
};

const setActiveAccount = (
  ctx: OwnerContext,
  args: EngineCalls["engines.setActiveAccount"]["args"],
): null => {
  const account = ctx.db.one<{ account_id: string }>(
    "SELECT account_id FROM engine_accounts WHERE provider = ? AND account_id = ?",
    args.provider,
    args.accountId,
  );
  if (!account) throw new RpcError("NOT_FOUND", "That account isn't connected anymore.");
  if (args.provider === "chatgpt") {
    writeActiveAccount(ctx, args.provider, account.account_id);
    ctx.db.run("UPDATE engine_accounts SET limited_until = NULL WHERE account_id = ?", account.account_id);
    return null;
  }
  writeClaudeChoice(ctx, account.account_id);
  return null;
};

const writeClaudeChoice = (ctx: OwnerContext, accountId: string | null): void => {
  if (!accountId) {
    ctx.db.run("DELETE FROM engine_claude_choices WHERE place = ?", EVERY_PLACE);
    return;
  }
  ctx.db.run(
    `INSERT INTO engine_claude_choices (place, account_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (place) DO UPDATE SET account_id = excluded.account_id, updated_at = excluded.updated_at`,
    EVERY_PLACE,
    accountId,
    ctx.now,
  );
};

const chooseClaudeAccount = (
  ctx: OwnerContext,
  args: EngineCalls["engines.chooseClaudeAccount"]["args"],
): null => {
  if (args.accountId && !claudeAccount(ctx.db, args.accountId)) {
    throw new RpcError("NOT_FOUND", "That account isn't connected anymore.");
  }
  writeClaudeChoice(ctx, args.accountId ?? null);
  return null;
};

const relayClaudeLogin = async (
  ctx: OwnerContext,
  deviceId: string,
  method: "claude.login.start" | "claude.login.finish" | "claude.login.cancel",
  params: Record<string, unknown>,
): Promise<unknown> => {
  const devices = await ctx.host.deviceDestinations().catch(() => []);
  const device = devices.find((candidate) => candidate.deviceId === deviceId);
  const label = device?.label?.trim() || "That computer";
  if (!device) {
    throw new RpcError("NOT_FOUND", "That computer isn't signed in to this Stella account anymore.");
  }
  if (!device.online) {
    throw new RpcError("UNAVAILABLE", `${label} is offline. Open Stella there and try again.`, {
      retryable: true,
      reason: "device_offline",
    });
  }
  if (!device.remoteExecutionEnabled) {
    ctx.host.askDeviceConsent({ deviceId, requestedAt: ctx.now });
    throw new RpcError(
      "FORBIDDEN",
      `${label} isn't accepting work from your other devices. Stella asked there; once it's allowed, try again.`,
      { retryable: true, reason: "device_not_enabled" },
    );
  }
  const answer = await ctx.host.relayDeviceRequest({ deviceId, method, params });
  if (answer.ok) return answer.value;
  if (answer.code === "device_offline") {
    throw new RpcError("UNAVAILABLE", `${label} is offline. Open Stella there and try again.`, {
      retryable: true,
      reason: "device_offline",
    });
  }
  if (answer.code === "bad_request" && /unknown request/iu.test(answer.message)) {
    throw badRequest(`Update Stella on ${label} to sign it in from here.`);
  }
  throw badRequest(answer.message);
};

const startClaudeDeviceLogin = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.startClaudeDeviceLogin"]["args"],
): Promise<EngineCalls["engines.startClaudeDeviceLogin"]["result"]> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.startClaudeDeviceLogin",
    { count: 20, windowMs: 10 * 60_000 },
    "Too many sign-in attempts. Try again in a few minutes.",
  );
  const email = text(args.email);
  const value = (await relayClaudeLogin(ctx, args.deviceId, "claude.login.start", {
    ...(email ? { email } : {}),
  })) as { loginId?: unknown; authorizeUrl?: unknown } | null;
  const loginId = typeof value?.loginId === "string" ? value.loginId : "";
  const authorizeUrl = typeof value?.authorizeUrl === "string" ? value.authorizeUrl : "";
  if (!loginId || !/^https:\/\//u.test(authorizeUrl)) {
    throw new RpcError("UNAVAILABLE", "That computer didn't start the sign-in. Try again.", {
      retryable: true,
    });
  }
  return { loginId, authorizeUrl };
};

const finishClaudeDeviceLogin = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.finishClaudeDeviceLogin"]["args"],
): Promise<EngineCalls["engines.finishClaudeDeviceLogin"]["result"]> => {
  const value = (await relayClaudeLogin(ctx, args.deviceId, "claude.login.finish", {
    loginId: args.loginId,
    code: args.code.trim(),
  })) as { email?: unknown } | null;
  return typeof value?.email === "string" && value.email ? { email: value.email } : {};
};

const cancelClaudeDeviceLogin = async (
  ctx: OwnerContext,
  args: EngineCalls["engines.cancelClaudeDeviceLogin"]["args"],
): Promise<null> => {
  await relayClaudeLogin(ctx, args.deviceId, "claude.login.cancel", {
    loginId: args.loginId,
  }).catch(() => undefined);
  return null;
};

export const selectCloudModel = (ctx: OwnerContext, pick: string): CloudExecutionSelection => {
  const execution = parseExecution(resolveCloudSpawnExecution(pick, readSelection(ctx.db).selection));
  writeSelection(ctx, execution);
  return execution;
};

const limitModelChanges = (ctx: OwnerContext): void =>
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "engines.setExecution",
    { count: 60, windowMs: 60_000 },
    "Too many model changes. Please wait a moment.",
  );

const setExecution = (
  ctx: OwnerContext,
  args: EngineCalls["engines.setExecution"]["args"],
): null => {
  limitModelChanges(ctx);
  writeSelection(ctx, args.execution);
  return null;
};

const setExecutionIfUnpicked = (
  ctx: OwnerContext,
  args: EngineCalls["engines.setExecutionIfUnpicked"]["args"],
): EngineCalls["engines.setExecutionIfUnpicked"]["result"] => {
  limitModelChanges(ctx);
  const picked = ctx.db.one("SELECT 1 AS present FROM engine_settings WHERE id = 1") !== null;
  if (!picked) writeSelection(ctx, args.execution);
  const { selection, selectedAt, selectionUnreadable } = readSelection(ctx.db);
  return { applied: !picked, selection: selectionUnreadable ? null : selection, selectedAt };
};

/**
 * One resolution per owner at a time: a ChatGPT refresh can rotate and
 * invalidate its input token, so concurrent callers share it.
 */
const resolving = new Map<string, Promise<EngineAccessResult>>();

const ACCESS_MIN_VALIDITY_MS = 10 * 60_000;
const ACCESS_EXPIRY_MARGIN_MS = 60_000;

const toAccess = (
  payload: StoredEnginePayload,
  engineAccountId: string,
  alternate: boolean,
): EngineAccessResponse => ({
  accessToken: payload.access,
  engineAccountId,
  expiresAt: payload.expires,
  ...(alternate ? { alternate } : {}),
});

/**
 * ChatGPT rarely says when a plan's limit lifts, and a limit can be reset early. So an account is skipped for at most
 * this long; the next request then tries it again and, if it is still limited, moves on as before.
 */
const CHATGPT_LIMIT_RECHECK_MS = 60 * 60_000;

const noteChatGptLimit = (ctx: OwnerContext, limited: { engineAccountId: string; until?: number }): void => {
  const now = Date.now();
  const recheck = now + CHATGPT_LIMIT_RECHECK_MS;
  const until = limited.until !== undefined && limited.until > now ? Math.min(limited.until, recheck) : recheck;
  ctx.db.run(
    "UPDATE engine_accounts SET limited_until = ? WHERE provider = 'chatgpt' AND account_id = ?",
    until,
    limited.engineAccountId,
  );
  console.info(JSON.stringify({
    event: "chatgpt_cloud_limit_noted",
    engineAccountId: limited.engineAccountId,
    until: new Date(until).toISOString(),
  }));
};

const resolveAccess = async (ctx: OwnerContext): Promise<EngineAccessResult> => {
  const provider = "chatgpt" as const;
  const accounts = accountsOf(ctx.db, provider);
  const settings = providerSettings(ctx.db, provider);
  const failover = accountFailoverGranted(ctx.db);
  const alternate = failover && accounts.filter(isServable).length > 1;
  let row = activeAccountOf(accounts, settings, failover);
  if (!row) {
    const stale = accounts.find((account) => account.status === "reauth_required");
    return stale ? { needsSignIn: true, engineAccountId: stale.account_id } : null;
  }
  let payload: StoredEnginePayload;
  try {
    payload = await decryptPayload(ctx, provider, row.payload);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    return null;
  }
  if (!isCurrentKeyVersion(ctx.env, row.payload)) {
    const encrypted = await encryptPayload(ctx, provider, payload);
    ctx.db.run(
      "UPDATE engine_accounts SET payload = ? WHERE account_id = ? AND payload = ?",
      encrypted,
      row.account_id,
      row.payload,
    );
    row = { ...row, payload: encrypted };
  }
  const now = Date.now();
  const usable = payload.expires > now + ACCESS_EXPIRY_MARGIN_MS;
  const due =
    payload.expires <= now + ACCESS_MIN_VALIDITY_MS &&
    (payload.earliestRefreshAt === undefined || payload.earliestRefreshAt <= now || !usable);
  if (!due && usable) return toAccess(payload, row.account_id, alternate);
  if (!payload.clientId || !payload.refresh || !payload.subject) {
    return { needsSignIn: true, engineAccountId: row.account_id };
  }

  let refreshed: ChatGptTokenSet;
  try {
    refreshed = await refreshChatGptTokens({
      clientId: payload.clientId,
      refreshToken: payload.refresh,
      scopes: payload.scopes ?? [],
      subject: payload.subject,
    });
  } catch (error) {
    const unusable =
      error instanceof ChatGptError &&
      (CHATGPT_UNUSABLE_REFRESH_CODES.has(error.code) ||
        error.code === "invalid_client" ||
        error.code === "account_mismatch");
    if (!unusable) return usable ? toAccess(payload, row.account_id, alternate) : null;
    const kept = await encryptPayload(ctx, provider, reauthPayload(payload.clientId, payload.subject));
    ctx.db.run(
      `UPDATE engine_accounts SET payload = ?, status = 'reauth_required', updated_at = ?
       WHERE account_id = ? AND payload = ?`,
      kept,
      Date.now(),
      row.account_id,
      row.payload,
    );
    return { needsSignIn: true, engineAccountId: row.account_id };
  }
  const next: StoredEnginePayload = {
    access: refreshed.access,
    refresh: refreshed.refresh,
    expires: refreshed.expiresAt,
    clientId: payload.clientId,
    subject: payload.subject,
    scopes: refreshed.scopes,
    ...(refreshed.earliestRefreshAt !== undefined
      ? { earliestRefreshAt: refreshed.earliestRefreshAt }
      : {}),
  };
  const encrypted = await encryptPayload(ctx, provider, next);
  const current = ctx.db.one<{ payload: string }>(
    "SELECT payload FROM engine_accounts WHERE account_id = ?",
    row.account_id,
  );
  if (current?.payload !== row.payload) return null;
  ctx.db.run(
    "UPDATE engine_accounts SET payload = ?, plan_usage = ?, plan = COALESCE(?, plan), updated_at = ? WHERE account_id = ?",
    encrypted,
    hasChatGptPlanUsage(refreshed.scopes) ? 1 : 0,
    chatGptPlanTypeOfIdToken(refreshed.idToken) ?? null,
    Date.now(),
    row.account_id,
  );
  if (!row.plan) noteChatGptModelsTier(ctx, await listChatGptModels(next.access).catch(() => []));
  return toAccess(next, row.account_id, alternate);
};

const sharedAccess = async (ctx: OwnerContext): Promise<EngineAccessResult> => {
  const key = ctx.ownerId;
  const pending = resolving.get(key);
  if (pending) return await pending;
  const run = resolveAccess(ctx).finally(() => resolving.delete(key));
  resolving.set(key, run);
  return await run;
};

const DERIVED_CHATGPT_TIERS: ReadonlySet<string> = new Set(["paid", "free"]);

const noteChatGptModelsTier = (ctx: OwnerContext, listed: readonly { id: string }[]): void => {
  const tier = chatGptTierOfModels(listed);
  const account = activeAccountOf(accountsOf(ctx.db, "chatgpt"), providerSettings(ctx.db, "chatgpt"), accountFailoverGranted(ctx.db));
  if (!tier || !account || (account.plan && !DERIVED_CHATGPT_TIERS.has(account.plan)) || account.plan === tier) return;
  ctx.db.run("UPDATE engine_accounts SET plan = ? WHERE account_id = ?", tier, account.account_id);
};

export const chatGptPlanModels = async (ctx: OwnerContext): Promise<readonly { id: string }[]> => {
  try {
    const access = await sharedAccess(ctx);
    const listed = access && !("needsSignIn" in access) ? await listChatGptModels(access.accessToken) : [];
    noteChatGptModelsTier(ctx, listed);
    return listed;
  } catch {
    return [];
  }
};

const engineAccess = async (ctx: OwnerContext, raw: unknown): Promise<EngineAccessResult> => {
  const { limited } = object({
    provider: literal("chatgpt"),
    limited: optional(object({ engineAccountId: string({ min: 1, max: 64 }), until: optional(number({ int: true })) })),
  })(raw);
  if (limited && accountFailoverGranted(ctx.db)) {
    noteChatGptLimit(ctx, limited);
    // A lookup begun before the limit was noted can still answer with the limited account.
    await resolving.get(ctx.ownerId)?.catch(() => undefined);
  }
  return await sharedAccess(ctx);
};

export const enginesDomain = {
  name: "engines",
  migrations: [
    ENGINES_MIGRATION,
    ENGINE_ACCOUNTS_MIGRATION,
    ENGINE_DEVICE_REFRESH_MIGRATION,
    ENGINE_CHATGPT_SIWC_MIGRATION,
    ENGINE_CLI_LOGINS_MIGRATION,
    ENGINE_PROVIDER_SELECTION_MIGRATION,
    ENGINE_CLAUDE_PER_PLACE_MIGRATION,
    ENGINE_CLAUDE_ONE_CHOICE_MIGRATION,
    ENGINE_CLAUDE_LOGIN_END_MIGRATION,
    ENGINE_PLAN_PICKS_MIGRATION,
    ENGINE_CHATGPT_GPT_6_2_MIGRATION,
    CLAUDE_CLOUD_LOGIN_FILES_MIGRATION,
    ENGINE_CLAUDE_PROFILE_MIGRATION,
    ENGINE_CHATGPT_CONNECT_PLACEHOLDERS_MIGRATION,
    {
      id: "engines.16-claude-cloud-limit",
      statements: ["ALTER TABLE engine_claude_places ADD COLUMN limited_until INTEGER"],
    },
    {
      id: "engines.17-chatgpt-cloud-limit",
      statements: ["ALTER TABLE engine_accounts ADD COLUMN limited_until INTEGER"],
    },
    {
      id: "engines.18-plan-readings",
      statements: [
        `CREATE TABLE engine_plan_readings (
           provider TEXT NOT NULL,
           account TEXT NOT NULL,
           period TEXT NOT NULL,
           percent_left REAL NOT NULL,
           reset_at INTEGER NOT NULL,
           sampled_at INTEGER NOT NULL,
           device_id TEXT,
           PRIMARY KEY (provider, account)
         )`,
      ],
    },
  ],
  views: {
    "engines.get": {
      parse: empty(),
      tables: [
        "engine_settings",
        "engine_accounts",
        "engine_provider_settings",
        "engine_claude_places",
        "engine_claude_choices",
        "engine_claude_devices",
        "engine_claude_logins",
        "engine_chatgpt_registrations",
        "engine_plan_picks",
        "engine_plan_readings",
      ],
      read: (ctx) => readSettings(ctx.db),
    },
  },
  calls: {
    "engines.cancelConnect": {
      scope: "owner",
      parse: object({ connectId: string({ min: 1, max: 64 }) }),
      handler: (ctx, { connectId }) => {
        ctx.db.run("DELETE FROM engine_connects WHERE connect_id = ?", connectId);
        return null;
      },
    },
    "engines.startConnect": {
      scope: "owner",
      parse: object({
        provider: literal("chatgpt"),
        redirectPort: optional(number({ int: true, min: 1024, max: 65_535 })),
        accountId: optional(string({ min: 1, max: 64 })),
        clientId: optional(string({ min: 1, max: 256 })),
        enablePlanUsage: optional(boolean()),
      }),
      handler: startConnect,
    },
    "engines.finishConnect": {
      scope: "owner",
      parse: object({
        connectId: string({ min: 1, max: 64 }),
        pastedInput: string({ min: 1, max: 8_192 }),
      }),
      handler: finishConnect,
    },
    "engines.shareChatGptRegistration": {
      scope: "owner",
      parse: object({
        clientId: string({ min: 1, max: 256 }),
        email: optional(string({ max: 512 })),
        name: optional(string({ max: 512 })),
      }),
      handler: shareChatGptRegistration,
    },
    "engines.reportClaudeLogins": {
      scope: "owner",
      parse: object({
        deviceId: string({ min: 1, max: 128 }),
        deviceName: optional(string({ max: 256 })),
        logins: array(
          object({
            email: string({ min: 3, max: 320 }),
            plan: optional(string({ max: 64 })),
            isDefault: optional(boolean()),
          }),
          { max: 20 },
        ),
        cliInstalled: optional(boolean()),
      }),
      handler: reportClaudeLogins,
    },
    "engines.reportPlanReadings": {
      scope: "owner",
      parse: object({
        deviceId: string({ min: 1, max: 128 }),
        readings: array(
          object({
            provider: literal("claude", "gemini", "chatgpt"),
            account: string({ min: 24, max: 24 }),
            period: literal("week", "5h", "day", "session"),
            left: number({ min: 0, max: 100 }),
            resetAt: number({ min: 0 }),
            sampledAt: number({ min: 0 }),
          }),
          { max: 20 },
        ),
      }),
      handler: reportPlanReadings,
    },
    "engines.chooseClaudeAccount": {
      scope: "owner",
      parse: object({ accountId: optional(string({ min: 1, max: 64 })) }),
      handler: chooseClaudeAccount,
    },
    "engines.startClaudeDeviceLogin": {
      scope: "owner",
      parse: object({
        deviceId: string({ min: 1, max: 128 }),
        email: optional(string({ max: 320 })),
      }),
      handler: startClaudeDeviceLogin,
    },
    "engines.finishClaudeDeviceLogin": {
      scope: "owner",
      parse: object({
        deviceId: string({ min: 1, max: 128 }),
        loginId: string({ min: 1, max: 64 }),
        code: string({ min: 1, max: 2_048 }),
      }),
      handler: finishClaudeDeviceLogin,
    },
    "engines.cancelClaudeDeviceLogin": {
      scope: "owner",
      parse: object({
        deviceId: string({ min: 1, max: 128 }),
        loginId: string({ min: 1, max: 64 }),
      }),
      handler: cancelClaudeDeviceLogin,
    },
    "engines.startClaudeCloudLogin": {
      scope: "owner",
      parse: object({ email: optional(string({ max: 320 })) }),
      handler: startClaudeCloud,
    },
    "engines.finishClaudeCloudLogin": {
      scope: "owner",
      parse: object({
        loginId: string({ min: 1, max: 64 }),
        code: string({ min: 1, max: 2_048 }),
      }),
      handler: finishClaudeCloud,
    },
    "engines.cancelClaudeCloudLogin": {
      scope: "owner",
      parse: object({ loginId: string({ min: 1, max: 64 }) }),
      handler: cancelClaudeCloud,
    },
    "engines.signOutClaudeCloud": {
      scope: "owner",
      parse: object({ accountId: string({ min: 1, max: 64 }) }),
      handler: signOutClaudeCloud,
    },
    "engines.disconnect": {
      scope: "owner",
      parse: object({
        provider: literal(...ENGINE_PROVIDERS),
        accountId: optional(string({ min: 1, max: 64 })),
        forget: optional(boolean()),
      }),
      handler: disconnect,
    },
    "engines.setActiveAccount": {
      scope: "owner",
      parse: object({
        provider: literal(...ENGINE_PROVIDERS),
        accountId: string({ min: 1, max: 64 }),
        deviceId: optional(string({ min: 1, max: 128 })),
      }),
      handler: setActiveAccount,
    },
    "engines.setExecution": {
      scope: "owner",
      parse: object({ execution: parseExecution }),
      handler: setExecution,
    },
    "engines.setExecutionIfUnpicked": {
      scope: "owner",
      parse: object({ execution: parseExecution }),
      handler: setExecutionIfUnpicked,
    },
    "engines.listModels": {
      scope: "owner",
      parse: object({ provider: literal("chatgpt") }),
      handler: listModels,
    },
  },
  credentials: {
    chatgpt: engineAccess,
    claude: async (ctx, raw) => {
      const answer = await serveClaudeCloudLogin(ctx, raw);
      const renewed = (raw as { action?: unknown }).action === "commit";
      if (renewed || (!answer.ok && answer.reason === "ended")) await noteClaudeCloudLogins(ctx);
      if (renewed && answer.ok) scheduleClaudeCloudProfiles(ctx);
      // The preclaimed account may have had a spent access token. Its container has now renewed
      // the login, or picked up another container's renewal. Return the profile with that copy
      // before an unresolved Team/Enterprise seat can start a Fable turn.
      const { key, includeProfile } = raw as { key: string; includeProfile?: unknown };
      if (answer.ok && "file" in answer && (answer.expiresAt ?? 0) > Date.now() + 60_000 &&
        includeProfile === true) {
        for (const row of cloudProfileRows(ctx.db)) {
          if (!row.email || await claudeCloudAccountKey(row.email) !== key) continue;
          const renewedAt = ctx.db.one<{ renewed_at: number | null }>("SELECT renewed_at FROM engine_claude_cloud_files WHERE key = ?", key)?.renewed_at;
          // One new token is one new chance after a failed read, not one request per turn.
          if (renewedAt && renewedAt > (row.profile_tried_at ?? 0)) row.profile_tried_at = null;
          await readClaudeCloudProfile(ctx, row);
          const known = ctx.db.one<{ plan: string | null; seat_tier: string | null; profile_at: number | null }>(
            "SELECT plan, seat_tier, profile_at FROM engine_accounts WHERE account_id = ?", row.account_id,
          );
          if (known?.profile_at) return { ...answer, profile: { profileAt: known.profile_at, ...(known.plan ? { plan: known.plan } : {}), ...(known.seat_tier ? { seatTier: known.seat_tier } : {}) } };
          break;
        }
      }
      return answer;
    },
  },
  jobs: {
    [CLAUDE_LIMIT_JOB]: { run: (ctx) => checkClaudeLimits(ctx) },
    [CLAUDE_PROFILE_JOB]: { run: (ctx) => readDueClaudeCloudProfiles(ctx), maxAttempts: 1 },
  },
  internal: {
    "engines.accountFailover": (ctx) => ({
      on: accountFailoverGranted(ctx.db),
      cloudClaudeLogins: (heldClaudeLogins(ctx.db).get(CLOUD_PLACE) ?? []).filter((row) => !row.login_ended).length,
    }),
    "engines.claudeCloudAccount": (ctx, raw) => {
      const model = (raw as { model?: unknown } | undefined)?.model;
      return claudeCloudAccount(ctx, typeof model === "string" ? model : undefined);
    },
    "engines.notePlanReading": (ctx, raw) => {
      notePlanReadings(ctx, [raw], null);
      return null;
    },
    "engines.claudeCloudLoginsDebug": async (ctx, raw) => {
      const args = (raw && typeof raw === "object" ? raw : {}) as {
        action?: unknown;
        email?: unknown;
        plan?: unknown;
        seatTier?: unknown;
      };
      if (args.action === "profiles") {
        await readDueClaudeCloudProfiles(ctx);
        const accounts = ctx.db.all(
          `SELECT a.email AS email, a.plan AS plan, a.seat_tier AS seatTier, a.profile_at AS profileAt,
             a.profile_tried_at AS profileTriedAt
             FROM engine_claude_places p JOIN engine_accounts a ON a.account_id = p.account_id
             WHERE p.place = ? AND a.provider = 'anthropic' ORDER BY a.created_at`,
          CLOUD_PLACE,
        );
        return { accounts, turnAccount: await claudeCloudAccount(ctx) };
      }
      if (args.action !== "plant") return await claudeCloudLoginsDebug(ctx, raw);
      const email = typeof args.email === "string" ? args.email.trim().toLowerCase() : "";
      if (!email.endsWith("@test.stella.local") || email === TEST_CLAUDE_EMAIL) {
        throw badRequest("Only a @test.stella.local stand-in can be planted.");
      }
      const field = (value: unknown) => (typeof value === "string" && /^[a-z0-9_]{1,64}$/u.test(value) ? value : undefined);
      const plan = field(args.plan);
      const seatTier = field(args.seatTier);
      const accountId = ensureClaudeAccount(ctx, { email, plan: plan ?? "test" });
      if (seatTier || plan) writeClaudeProfile(ctx, accountId, { ...(plan ? { plan } : {}), seatTier: seatTier ?? null });
      ctx.db.run(
        `INSERT INTO engine_claude_places (account_id, place, device_name, updated_at) VALUES (?, ?, NULL, ?)
         ON CONFLICT (account_id, place) DO UPDATE SET updated_at = excluded.updated_at`,
        accountId,
        CLOUD_PLACE,
        Date.now(),
      );
      const standIn = "stella-test-stand-in";
      await storeClaudeCloudSignIn(
        ctx,
        await claudeCloudAccountKey(email),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: standIn,
            refreshToken: standIn,
            expiresAt: Date.now() + 8 * 3_600_000,
            scopes: ["user:inference"],
          },
        }),
      );
      return { accountId, key: await claudeCloudAccountKey(email) };
    },
  },
  purge: async (ctx) => {
    await purgeClaudeCloudLogins(ctx);
    ctx.db.run("DELETE FROM engine_accounts");
    ctx.db.run("DELETE FROM engine_claude_places");
    ctx.db.run("DELETE FROM engine_claude_choices");
    ctx.db.run("DELETE FROM engine_claude_logins");
    ctx.db.run("DELETE FROM engine_claude_devices");
    ctx.db.run("DELETE FROM engine_chatgpt_registrations");
    ctx.db.run("DELETE FROM engine_provider_settings");
    ctx.db.run("DELETE FROM engine_connects");
    ctx.db.run("DELETE FROM engine_settings");
    ctx.db.run("DELETE FROM engine_plan_picks");
    ctx.db.run("DELETE FROM engine_plan_readings");
    return { pending: false };
  },
} satisfies OwnerDomain;
