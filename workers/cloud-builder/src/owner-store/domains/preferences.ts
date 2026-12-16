import {
  PREFERENCE_LOCALES,
  PREFERRED_BROWSERS,
  type PreferenceCalls,
  type PreferenceLocale,
  type Preferences,
  type PreferredBrowser,
  type SupportAccessEntry,
  type UsageCountsChoice,
} from "@stella/contracts/backend/preferences";
import {
  BACKGROUND_UPKEEP_PREFERENCE_KEY,
  backgroundUpkeepChoiceOf,
} from "@stella/contracts/upkeep";
import { ALWAYS_ON_PREFERENCE_KEY, ALWAYS_ON_GATE_TEXT } from "@stella/contracts/always-on";
import { boolean, empty, literal, object, optional } from "../args.js";
import { alwaysOnActive, alwaysOnChoice, alwaysOnStatus } from "./always-on-eligibility.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";

const LOCALE_KEY = "locale";
const PREFERRED_BROWSER_KEY = "preferred_browser";
const TELEMETRY_ENABLED_KEY = "telemetry_enabled";
const USAGE_COUNTS_KEY = "usage_counts";
const EMOTES_ENABLED_KEY = "emotes_enabled";
const SUPPORT_UNTIL_KEY = "support_access_until";
const SUPPORT_LOG_KEY = "support_access_log";
const ACCOUNT_FAILOVER_KEY = "account_failover";
/**
 * Emotes rollout gate (personal-only testing, DMCA-1087934): only accounts whose owner id
 * appears in the EMOTES_ALLOWLIST worker var may turn Emotes on; "*" allows any signed-in
 * account (dev/preview only). Unset/empty allows nobody. The stored preference is inert for
 * everyone else: reads report it off and writes are ignored.
 */
const emotesAvailableFor = (env: Cloudflare.Env, ownerId: string): boolean => {
  const allowlist = env.EMOTES_ALLOWLIST;
  if (typeof allowlist !== "string" || allowlist.trim() === "") return false;
  const ids = allowlist.split(",").map((id) => id.trim()).filter(Boolean);
  return ids.includes("*") || ids.includes(ownerId);
};

export const backgroundUpkeepTurnedOnHooks: ((ctx: OwnerContext) => void)[] = [];
export const alwaysOnTurnedOnHooks: ((ctx: OwnerContext) => void)[] = [];
export const alwaysOnTurnedOffHooks: ((ctx: OwnerContext) => void)[] = [];
export const usageCountsTurnedOffHooks: ((ctx: OwnerContext) => void)[] = [];

export const accountBackgroundUpkeep = (db: OwnerDbReader, stored: string | null | undefined) => {
  const choice = backgroundUpkeepChoiceOf(stored);
  if (choice) return choice;
  try {
    const ran = db.one<{ ran_at: number | null }>("SELECT ran_at FROM memory_upkeep WHERE id = 1")?.ran_at;
    return typeof ran === "number" ? "on" : null;
  } catch {
    return null;
  }
};

const SUPPORT_GRANT_MS = 24 * 60 * 60 * 1000;
const SUPPORT_LOG_MAX = 50;

export const PREFERENCES_MIGRATION = {
  id: "preferences.1-init",
  statements: [
    `CREATE TABLE preferences (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

const isLocale = (value: string | null | undefined): value is PreferenceLocale =>
  typeof value === "string" && (PREFERENCE_LOCALES as readonly string[]).includes(value);

const usageCountsOf = (value: string | null | undefined): UsageCountsChoice | null =>
  value === "on" || value === "off" ? value : null;

const isBrowser = (value: string | null | undefined): value is PreferredBrowser =>
  typeof value === "string" && (PREFERRED_BROWSERS as readonly string[]).includes(value);

const readPreferences = (db: OwnerDbReader, emotesAvailable = false): Preferences => {
  const values = new Map(
    db
      .all<{ key: string; value: string }>("SELECT key, value FROM preferences")
      .map((row) => [row.key, row.value]),
  );
  const locale = values.get(LOCALE_KEY);
  const browser = values.get(PREFERRED_BROWSER_KEY);
  const untilRaw = Number(values.get(SUPPORT_UNTIL_KEY) ?? "");
  let supportAccessLog: SupportAccessEntry[] = [];
  try {
    const parsed = JSON.parse(values.get(SUPPORT_LOG_KEY) ?? "[]") as unknown;
    if (Array.isArray(parsed)) {
      supportAccessLog = parsed.filter(
        (entry): entry is SupportAccessEntry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { at?: unknown }).at === "number" &&
          ["granted", "revoked", "accessed"].includes(
            String((entry as { action?: unknown }).action),
          ),
      );
    }
  } catch {
    supportAccessLog = [];
  }
  return {
    locale: isLocale(locale) ? locale : null,
    preferredBrowser: isBrowser(browser) ? browser : null,
    telemetryEnabled: values.get(TELEMETRY_ENABLED_KEY) !== "0",
    telemetrySet: values.has(TELEMETRY_ENABLED_KEY),
    emotesEnabled: emotesAvailable && values.get(EMOTES_ENABLED_KEY) === "1",
    emotesAvailable,
    supportAccessUntil:
      Number.isSafeInteger(untilRaw) && untilRaw > Date.now() ? untilRaw : null,
    supportAccessLog,
    backgroundUpkeep: accountBackgroundUpkeep(db, values.get(BACKGROUND_UPKEEP_PREFERENCE_KEY)),
    alwaysOn: alwaysOnChoice(db),
    usageCounts: usageCountsOf(values.get(USAGE_COUNTS_KEY)),
  };
};

const writePreference = (
  ctx: OwnerContext,
  key: string,
  value: string,
): void => {
  ctx.db.run(
    `INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    ctx.now,
  );
};

const appendSupportLog = (ctx: OwnerContext, entry: SupportAccessEntry): void => {
  const log = [...readPreferences(ctx.db).supportAccessLog, entry].slice(
    -SUPPORT_LOG_MAX,
  );
  writePreference(ctx, SUPPORT_LOG_KEY, JSON.stringify(log));
};

const setSupportAccess = (ctx: OwnerContext, grant: boolean): Preferences => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    grant ? "support.grant" : "support.revoke",
    { count: 10, windowMs: 60_000 },
    "Too many support access changes. Please wait a moment.",
  );
  writePreference(
    ctx,
    SUPPORT_UNTIL_KEY,
    grant ? String(ctx.now + SUPPORT_GRANT_MS) : "0",
  );
  appendSupportLog(ctx, {
    at: ctx.now,
    action: grant ? "granted" : "revoked",
  });
  return readPreferences(ctx.db, emotesAvailableFor(ctx.env, ctx.ownerId));
};

const readPreferenceValue = (db: OwnerDbReader, key: string): string | undefined =>
  db.one<{ value: string }>("SELECT value FROM preferences WHERE key = ?", key)?.value;

/**
 * Whether cloud work may move to another connected Claude or ChatGPT account at a plan's usage limit. Off for every account, and not part
 * of `Preferences`: no client reads or sets it. Only `POST /api/admin/owners/account-failover` grants it.
 */
export const accountFailoverGranted = (db: OwnerDbReader): boolean => readPreferenceValue(db, ACCOUNT_FAILOVER_KEY) === "on";

const setPreferences = (
  ctx: OwnerContext,
  args: PreferenceCalls["preferences.set"]["args"],
): Preferences => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "preferences.set",
    { count: 60, windowMs: 60_000 },
    "Too many settings changes. Please wait a moment.",
  );
  const emotesAvailable = emotesAvailableFor(ctx.env, ctx.ownerId);
  const current = readPreferences(ctx.db, emotesAvailable);
  const write = (key: string, value: string) =>
    ctx.db.run(
      `INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      ctx.now,
    );
  let changed = false;
  let locale = current.locale;
  let preferredBrowser = current.preferredBrowser;
  let telemetryEnabled = current.telemetryEnabled;
  let telemetrySet = current.telemetrySet;
  let emotesEnabled = current.emotesEnabled;
  let backgroundUpkeep = current.backgroundUpkeep ?? null;
  let alwaysOn = current.alwaysOn ?? null;
  let usageCounts = current.usageCounts ?? null;
  if (args.alwaysOn === "on" && current.alwaysOn !== "on" && !alwaysOnStatus(ctx.db, ctx.now).eligible) {
    throw new RpcError("FORBIDDEN", ALWAYS_ON_GATE_TEXT, { reason: "always_on_not_eligible", retryable: false });
  }
  if (args.locale !== undefined && args.locale !== current.locale) {
    write(LOCALE_KEY, args.locale);
    locale = args.locale;
    changed = true;
  }
  if (args.preferredBrowser !== undefined && args.preferredBrowser !== current.preferredBrowser) {
    write(PREFERRED_BROWSER_KEY, args.preferredBrowser);
    preferredBrowser = args.preferredBrowser;
    changed = true;
  }
  if (args.telemetryEnabled !== undefined && (!current.telemetrySet || args.telemetryEnabled !== current.telemetryEnabled)) {
    write(TELEMETRY_ENABLED_KEY, args.telemetryEnabled ? "1" : "0");
    telemetryEnabled = args.telemetryEnabled;
    telemetrySet = true;
    changed = true;
  }
  if (
    args.usageCounts !== undefined &&
    args.usageCounts !== usageCounts &&
    !(args.usageCountsIfUnset === true && usageCounts !== null)
  ) {
    write(USAGE_COUNTS_KEY, args.usageCounts);
    usageCounts = args.usageCounts;
    changed = true;
  }
  if (telemetryEnabled !== current.telemetryEnabled || usageCounts !== current.usageCounts) {
    if (!telemetryEnabled || usageCounts === "off") for (const hook of usageCountsTurnedOffHooks) hook(ctx);
  }
  if (args.emotesEnabled !== undefined && emotesAvailable && args.emotesEnabled !== current.emotesEnabled) {
    write(EMOTES_ENABLED_KEY, args.emotesEnabled ? "1" : "0");
    emotesEnabled = args.emotesEnabled;
    changed = true;
  }
  const upkeepDecided = current.backgroundUpkeep === "on" || current.backgroundUpkeep === "off";
  if (
    args.backgroundUpkeep !== undefined &&
    args.backgroundUpkeep !== current.backgroundUpkeep &&
    !(args.backgroundUpkeepIfUndecided === true && upkeepDecided)
  ) {
    write(BACKGROUND_UPKEEP_PREFERENCE_KEY, args.backgroundUpkeep);
    backgroundUpkeep = args.backgroundUpkeep;
    changed = true;
    if (args.backgroundUpkeep === "on") for (const hook of backgroundUpkeepTurnedOnHooks) hook(ctx);
  }
  if (args.alwaysOn !== undefined && args.alwaysOn !== current.alwaysOn) {
    write(ALWAYS_ON_PREFERENCE_KEY, args.alwaysOn);
    alwaysOn = args.alwaysOn;
    changed = true;
    for (const hook of args.alwaysOn === "on" ? alwaysOnTurnedOnHooks : alwaysOnTurnedOffHooks) hook(ctx);
  }
  if (!changed) return current;
  return {
    ...current,
    locale,
    preferredBrowser,
    telemetryEnabled,
    telemetrySet,
    emotesEnabled,
    backgroundUpkeep,
    alwaysOn,
    usageCounts,
  };
};

// The counts switch lives on each computer. An account is counted only once an app whose owner allows counting has said
// "on" here, so one used only on phones or the web, which show no such switch, never is.
export const mayCountUsage = (db: OwnerDbReader): boolean =>
  readPreferenceValue(db, TELEMETRY_ENABLED_KEY) !== "0" &&
  usageCountsOf(readPreferenceValue(db, USAGE_COUNTS_KEY)) === "on";

export const preferencesDomain = {
  name: "preferences",
  migrations: [PREFERENCES_MIGRATION],
  views: {
    "preferences.get": {
      parse: empty(),
      tables: ["preferences"],
      read: (ctx) => readPreferences(ctx.db, emotesAvailableFor(ctx.env, ctx.ownerId)),
    },
    "alwaysOn.status": {
      parse: empty(),
      read: (ctx) => alwaysOnStatus(ctx.db, ctx.now),
    },
  },
  calls: {
    "preferences.set": {
      scope: "owner",
      parse: object({
        locale: optional(literal(...PREFERENCE_LOCALES)),
        preferredBrowser: optional(literal(...PREFERRED_BROWSERS)),
        telemetryEnabled: optional(boolean()),
        emotesEnabled: optional(boolean()),
        backgroundUpkeep: optional(literal("on", "off")),
        backgroundUpkeepIfUndecided: optional(boolean()),
        alwaysOn: optional(literal("on", "off")),
        usageCounts: optional(literal("on", "off")),
        usageCountsIfUnset: optional(boolean()),
      }),
      handler: (ctx: OwnerContext, args: PreferenceCalls["preferences.set"]["args"]) =>
        setPreferences(ctx, args),
    },
    "support.grant": {
      scope: "owner",
      parse: empty(),
      handler: (ctx: OwnerContext) => setSupportAccess(ctx, true),
    },
    "support.revoke": {
      scope: "owner",
      parse: empty(),
      handler: (ctx: OwnerContext) => setSupportAccess(ctx, false),
    },
  },
  internal: {
    "preferences.setAccountFailover": (ctx, raw) => {
      const on = (raw as { on?: unknown } | null)?.on === true;
      if (on) writePreference(ctx, ACCOUNT_FAILOVER_KEY, "on");
      else ctx.db.run("DELETE FROM preferences WHERE key = ?", ACCOUNT_FAILOVER_KEY);
      return { on };
    },
    "alwaysOn.active": (ctx) => alwaysOnActive(ctx.db, ctx.now),
    "preferences.telemetryEnabled": (ctx) => readPreferenceValue(ctx.db, TELEMETRY_ENABLED_KEY) !== "0",
    "preferences.emotesEnabled": (ctx) =>
      emotesAvailableFor(ctx.env, ctx.ownerId) && readPreferenceValue(ctx.db, EMOTES_ENABLED_KEY) === "1",
    "support.recordAccess": (ctx, args) => {
      const tool =
        typeof (args as { tool?: unknown } | null)?.tool === "string"
          ? ((args as { tool: string }).tool.slice(0, 64) || "unknown")
          : "unknown";
      const preferences = readPreferences(ctx.db, emotesAvailableFor(ctx.env, ctx.ownerId));
      if (!preferences.supportAccessUntil) {
        throw new RpcError(
          "FORBIDDEN",
          "The owner has not granted support access.",
          { reason: "support_access_not_granted", retryable: false },
        );
      }
      appendSupportLog(ctx, { at: ctx.now, action: "accessed", tool });
      return { until: preferences.supportAccessUntil };
    },
  },
  purge: (ctx) => {
    ctx.db.run("DELETE FROM preferences");
    return { pending: false };
  },
} satisfies OwnerDomain;
