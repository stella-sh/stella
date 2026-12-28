import { isGatewayError } from "../errors.js";
import { DurableObject } from "cloudflare:workers";
import { handleRequest, type VerifiedRelayContext } from "../router.js";
import { defaultDeps } from "../request-util.js";
import {
  getGatewayConfig,
  type GatewayConfigStorage,
} from "../config-cache.js";
import { billingControl, billingGatewayConfig } from "../billing-control.js";
import {
  DEFAULT_ENFORCEMENT_TTL_SECONDS,
  enforcementAdmissionForRecord,
  normalizeStoredOwnerEnforcement,
  type OwnerEnforcementAdmission,
  type StoredOwnerEnforcement,
} from "../owner-enforcement.js";
import {
  SHARED_GATEWAY_CONFIG_KEY,
  sharedGatewayConfigStore,
} from "../shared-config.js";
import {
  GATEWAY_OWNER_RELAY_LIMITS,
  GATEWAY_REFUSED_MINTS_PER_HOUR,
  GATEWAY_TEST_ACCOUNT_MINTS_PER_HOUR,
  GATEWAY_THROTTLED_LIMIT_SHARE,
  limitsAudienceFor,
} from "@stella/contracts/gateway/api";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";

import {
  bucketSweepAt,
  LEDGER_SWEEP_BUCKET_MS,
  LedgerStore,
  RESERVATION_LEASE_MS,
  type LedgerReserveArgs,
  type LedgerReserveResult,
  type LedgerSettleArgs,
  type LedgerSettleResult,
} from "../ledger-store.js";
import { flushUsageOutbox } from "../usage-outbox.js";
import {
  ledgerFollowupId,
  RelayFollowups,
  storableLedgerFollowup,
  TIER_RESERVE_LEASE_MS,
  tierFollowupId,
  type LedgerFollowup,
  type RelayFollowup,
} from "./relay-followups.js";
import type { TierBudgetReserveResult } from "./tier-budget.js";
import type { RegionLimits, RequestSummary } from "../managed-lane.js";
import type { EdgeFetch } from "../edge-upstream.js";
import { withContentBlock, type ContentBlockLog, type ContentBlocks } from "../content-block.js";
import type {
  GatewayCapabilityCloseRequest,
  GatewayCapabilityCloseResult,
} from "@stella/contracts/gateway/capability";
import {
  managedCancellationKey,
  type ManagedCancellationIdentity,
} from "../managed-cancellation.js";
import type { EffortTrail } from "../stable-prefix.js";
import { relayBodyFromBytes, relayBodyFromCaller, RelayInput, type RelayBody } from "../relay-body.js";
import { createResponsesContinuationCache } from "../responses-continuation.js";

const MINUTE_MS = 60_000;
const ADMISSION_BUCKET_MS = 5_000;
const HOUR_MS = 60 * MINUTE_MS;
const OWNER_ENFORCEMENT_INITIALIZATION_VERSION = 2;

export type OwnerAdmissionRefusal = {
  refused: "concurrency_limit" | "rate_limited";
  resetAt: number;
};

export type GateAdmission =
  | { ok: true; duplicate?: boolean }
  | ({ ok: false } & OwnerAdmissionRefusal);

export type OwnerReservation =
  | Exclude<LedgerReserveResult, { kind: "reserved" }>
  | ({ kind: "refused" } & OwnerAdmissionRefusal)
  | Extract<LedgerReserveResult, { kind: "reserved" }>;

type RelayAdmissionCheck =
  | { kind: "free" }
  | { kind: "held" }
  | ({ kind: "refused" } & OwnerAdmissionRefusal);

export type MintAdmission =
  | { ok: true; admissionId: number }
  | { ok: false; refused: "rate_limited" | "refused_attempts"; resetAt: number };

type CountRow = { count: number };
type OldestRow = { oldest: number | null };
type InFlightRow = { started_at: number };
type AudienceRow = { audience: string };

const parseAuthoritativeOwnerEnforcement = (
  value: unknown,
): StoredOwnerEnforcement | null | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const updatedAt = Reflect.get(value, "updatedAt");
  const enforcement = Reflect.get(value, "enforcement");
  if (
    (updatedAt !== null &&
      (typeof updatedAt !== "number" || !Number.isFinite(updatedAt))) ||
    !enforcement ||
    typeof enforcement !== "object" ||
    Array.isArray(enforcement)
  )
    return undefined;
  const status = Reflect.get(enforcement, "status");
  const until = Reflect.get(enforcement, "until");
  const reason = Reflect.get(enforcement, "reason");
  if (
    (until !== undefined &&
      (typeof until !== "number" || !Number.isFinite(until))) ||
    (reason !== undefined && typeof reason !== "string")
  )
    return undefined;
  if (updatedAt === null) {
    return status === "ok" ? null : undefined;
  }
  return (
    normalizeStoredOwnerEnforcement({
      status,
      ...(typeof until === "number" ? { until } : {}),
      updatedAt,
      expiresAt:
        typeof until === "number"
          ? until
          : updatedAt + DEFAULT_ENFORCEMENT_TTL_SECONDS * 1_000,
    }) ?? undefined
  );
};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS in_flight (
    request_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    attempt TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS relay_admission_buckets (
    bucket INTEGER PRIMARY KEY,
    count INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS relay_admissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admitted_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS relay_admissions_at
    ON relay_admissions(admitted_at)`,
  `CREATE TABLE IF NOT EXISTS mint_admissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admitted_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mint_admissions_at
    ON mint_admissions(admitted_at)`,
  `CREATE TABLE IF NOT EXISTS mint_refusals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    refused_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mint_refusals_at
    ON mint_refusals(refused_at)`,
  `CREATE TABLE IF NOT EXISTS mint_audience (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    audience TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS managed_cancellations (
    identity TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS managed_cancellations_expiry
    ON managed_cancellations(expires_at)`,
  `CREATE TABLE IF NOT EXISTS owner_enforcement_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    status TEXT NOT NULL,
    until_at INTEGER,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS owner_enforcement_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    initialized INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS smart_conversations (
    key TEXT PRIMARY KEY,
    last_seen INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS smart_conversations_seen
    ON smart_conversations(last_seen)`,
  `CREATE TABLE IF NOT EXISTS effort_trails (
    key TEXT PRIMARY KEY,
    trail TEXT NOT NULL,
    last_seen INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS effort_trails_seen
    ON effort_trails(last_seen)`,
  `CREATE TABLE IF NOT EXISTS cached_inputs (
    key TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL,
    estimated_tokens INTEGER NOT NULL,
    seen_at INTEGER NOT NULL
  )`,
  `DROP INDEX IF EXISTS cached_inputs_seen`,
  `CREATE TABLE IF NOT EXISTS input_ratios (
    host TEXT NOT NULL,
    model TEXT NOT NULL,
    ratio REAL NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (host, model)
  )`,
];

const SMART_CONVERSATION_TTL_MS = 24 * HOUR_MS;
const SMART_CONVERSATION_TOUCH_MS = HOUR_MS;
const SMART_CONVERSATIONS_MAX = 2_000;

/** OpenAI drops every cached prompt within 24 hours, so a trail untouched for longer protects nothing. */
const EFFORT_TRAIL_TTL_MS = 24 * HOUR_MS;
const EFFORT_TRAIL_TOUCH_MS = HOUR_MS;

/**
 * A chat's latest reported input is kept as long as any host keeps a prompt cached (an hour); how long each
 * host really does is the lane's call (managed-lane.ts). The ratio of hosts' token counts to our estimate is
 * kept a day. Rows past these go at the object's next alarm, so an account that stops calling (deleted, say)
 * keeps none of them.
 */
const CACHED_INPUT_KEEP_MS = HOUR_MS;
const CACHED_INPUTS_MAX = 512;
const INPUT_RATIO_KEEP_MS = 24 * HOUR_MS;
/** Weight of the newest call in a host and model's running ratio of reported input to our estimate. */
const INPUT_RATIO_WEIGHT = 0.5;
const CONVERSATION_SWEEP_BUCKET_MS = 5 * MINUTE_MS;

export type AbortedInputBasis = {
  /** The chat's latest call on this host and model within the hour, as its host reported it. */
  previous: { inputTokens: number; cachedInputTokens: number; estimatedInputTokens: number; ageMs: number } | null;
  /** Recent calls on this host and model: the host's input count over our estimate. */
  inputRatio: number | null;
};

export type ConversationModel = "plan" | "lighter";

const ownerLedgerJti = (generation: string, jti: string): string =>
  JSON.stringify([generation, jti]);

const ownerAdmissionId = (
  generation: string,
  jti: string,
  requestId: string,
): string => JSON.stringify([generation, jti, requestId]);

const scaledLimit = (limit: number, throttled: boolean): number =>
  throttled
    ? Math.max(1, Math.floor(limit * GATEWAY_THROTTLED_LIMIT_SHARE))
    : limit;

const TEST_UPSTREAMS_KEY = "test_upstreams";
const REGION_LIMITS_KEY = "region_limits";
const CONTENT_BLOCKS_KEY = "content_blocks";
const TEST_UPSTREAMS_MAX_TTL_MS = HOUR_MS;

type TierLease = {
  audience: string;
  leaseHoldId: string;
  minute: number;
  reservedMicroCents: number;
  spentMicroCents: number;
  inFlightMicroCents: number;
  expiresAtMs: number;
  hourlyCeiling: number;
  dailyCeiling: number;
};

export class OwnerRelayGate extends DurableObject<Env> {
  private readonly ledger: LedgerStore;
  private readonly followups: RelayFollowups;
  private readonly instanceId = crypto.randomUUID();
  private readonly continuation = createResponsesContinuationCache();
  private readonly managedControllers = new Map<
    string,
    { controller: AbortController; references: number }
  >();
  private readonly managedInFlight = new Map<
    string,
    { startedAt: number; attempt: string | null }
  >();
  private lastAdmissionPruneAt = 0;
  private lastExternalInFlightPruneAt = 0;
  private readonly cachedInputs = new Map<
    string,
    {
      host: string;
      model: string;
      inputTokens: number;
      cachedTokens: number;
      estimatedTokens: number;
      seenAt: number;
    }
  >();
  private readonly inputRatios = new Map<
    string,
    { ratio: number; seenAt: number }
  >();
  private readonly smartConversations = new Map<string, number>();
  private readonly effortTrails = new Map<
    string,
    { trailJson: string; lastSeen: number }
  >();
  private enforcementInitialization?: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ledger = new LedgerStore(ctx.storage);
    this.followups = new RelayFollowups(ctx.storage);
    void ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
      const inFlightColumns = this.ctx.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('in_flight')")
        .toArray();
      if (!inFlightColumns.some((column) => column.name === "attempt")) {
        this.ctx.storage.sql.exec("ALTER TABLE in_flight ADD COLUMN attempt TEXT");
      }
      if (!inFlightColumns.some((column) => column.name === "instance")) {
        this.ctx.storage.sql.exec("ALTER TABLE in_flight ADD COLUMN instance TEXT");
      }
      // Clean up any stale instance-scoped managed calls left by an earlier instance; keep external
      // (instance IS NULL) calls durable across restarts.
      this.ctx.storage.sql.exec("DELETE FROM in_flight WHERE instance IS NOT NULL");
      // Migrate any in-window legacy relay_admissions into durable 5s buckets.
      const cutoff = Date.now() - MINUTE_MS;
      this.ctx.storage.sql.exec(
        `INSERT INTO relay_admission_buckets (bucket, count)
           SELECT CAST(admitted_at / ? AS INTEGER), COUNT(*)
             FROM relay_admissions
            WHERE admitted_at > ?
            GROUP BY CAST(admitted_at / ? AS INTEGER)
         ON CONFLICT(bucket) DO UPDATE SET count = relay_admission_buckets.count + excluded.count`,
        ADMISSION_BUCKET_MS,
        cutoff,
        ADMISSION_BUCKET_MS,
      );
      this.ctx.storage.sql.exec("DELETE FROM relay_admissions");
    });
  }

  override fetch(request: Request): Promise<Response> {
    return this.dispatchRelayRequest(request);
  }

  /**
   * Internal Worker-only DO RPC carrying claims & DPoP already verified at the Edge,
   * eliminating duplicate ML-DSA-44 + Ed25519 verifications inside the single-threaded DO.
   */
  relayVerified(input: {
    url: string;
    method: string;
    headers: Array<[string, string]>;
    body: ArrayBuffer | null;
    verified: VerifiedRelayContext;
  }): Promise<Response> {
    const request = new Request(input.url, {
      method: input.method,
      headers: input.headers,
      ...(input.body !== null ? { body: input.body } : {}),
    });
    return this.dispatchRelayRequest(request, input.verified, relayBodyFromBytes(input.body));
  }

  /**
   * As relayVerified, with the body left in the calling Worker: the gate reads it back each time it
   * parses it (relay-body.ts), so a call holds no copy of a large conversation while it waits on a host.
   */
  relayVerifiedBody(input: {
    url: string;
    method: string;
    headers: Array<[string, string]>;
    bodyBytes: number;
    readBody: () => Promise<ArrayBuffer>;
    /** A small body (up to INLINE_BODY_MAX_BYTES) sent along, so it is never read back. */
    body?: ArrayBuffer | null;
    /** The body's summary, made by the calling Worker; without it the gate makes it. */
    summary?: RequestSummary;
    verified: VerifiedRelayContext;
    /** The calling Worker's trace id, logged with this call's timing line. */
    routeTraceId?: string;
    /** The caller's country as the calling Worker saw it (region lines and the Worker retry). */
    callerCountry?: string;
    /** The calling Worker's data centre (region lines and the Worker retry). */
    callerColo?: string;
    /** Sends a provider request from the calling Worker (edge-upstream.ts). */
    edgeFetch?: EdgeFetch;
    /** Whether the account is held from Meta models, as the calling Worker's settings say (meta-hold.ts). */
    metaHeld?: boolean;
    /** The received body held no inline data marker prefix (inline-data.ts). */
    markerFree?: boolean;
    /**
     * The body with its large inline data lifted out (inline-data.ts): used in place of readBody/body,
     * with each payload streamed from the calling Worker by `readData` when a request is sent.
     */
    lifted?: {
      bodyBytes: number;
      readBody: () => Promise<ArrayBuffer | Uint8Array>;
      body?: ArrayBuffer | Uint8Array;
      items: Array<[string, number]>;
      readData: (marker: string) => Promise<ReadableStream<Uint8Array>>;
      /** A slice of a payload (inline-data.ts), from a Worker that offers it. */
      readDataSlice?: (marker: string, start: number, end: number) => Promise<Uint8Array>;
    };
  }): Promise<Response> {
    const request = new Request(input.url, {
      method: input.method,
      headers: input.headers,
    });
    const lifted = input.lifted;
    const readBody = lifted ? lifted.readBody : input.readBody;
    const readData = lifted?.readData;
    const readDataSlice = lifted?.readDataSlice;
    const source = new RelayInput();
    const inlineData = {
      onReadError: () => source.lost(),
      markerFree: input.markerFree === true,
      items: lifted?.items ?? [],
      ...(readData ? { read: (marker: string) => source.read(() => readData(marker)) } : {}),
      ...(readData && readDataSlice
        ? { readSlice: (marker: string, start: number, end: number) => source.read(() => readDataSlice(marker, start, end)) }
        : {}),
    };
    // Not a closure over `input`: that would hold an inline body for the whole call.
    const body = relayBodyFromCaller(
      lifted ? lifted.bodyBytes : input.bodyBytes,
      () => source.read(readBody),
      lifted ? lifted.body : input.body,
    );
    const outerReadBody = input.readBody;
    // The Worker's callbacks are released as soon as the call ends, never left for collection.
    return this.dispatchRelayRequest(
      request,
      input.verified,
      { ...body, inlineData, input: source },
      input.summary,
      input.routeTraceId,
      typeof input.callerCountry === "string" && /^[A-Z0-9]{2}$/u.test(input.callerCountry) ? input.callerCountry : undefined,
      typeof input.callerColo === "string" && /^[A-Z]{3}$/u.test(input.callerColo) ? input.callerColo : undefined,
      input.edgeFetch,
      typeof input.metaHeld === "boolean" ? input.metaHeld : undefined,
    ).finally(() => {
      body.forget();
      for (const stub of [outerReadBody, readBody, readData, readDataSlice, input.edgeFetch]) disposeRpcStub(stub);
    });
  }

  private dispatchRelayRequest(
    request: Request,
    preverified?: VerifiedRelayContext,
    body?: RelayBody,
    summary?: RequestSummary,
    routeTraceId?: string,
    callerCountry?: string,
    callerColo?: string,
    edgeFetch?: EdgeFetch,
    metaHeld?: boolean,
  ): Promise<Response> {
    return handleRequest(
      request,
      this.env,
      this.ctx,
      {
        ...defaultDeps(this.ctx),
        beforeProviderDispatch: () => this.ctx.storage.sync(),
      },
      {
        matchesOwner: (ownerId) =>
          this.env.OWNER_RELAY_GATE.idFromName(ownerId).toString() ===
          this.ctx.id.toString(),
        accounting: this,
        instanceId: this.instanceId,
        configStorage: this.configStorage,
        continuation: this.continuation,
        ...(this.env.STELLA_TEST_ACCOUNTS === "1"
          ? {
              testReset: () => {
                this.continuation.evictAll();
                this.ctx.abort("test reset");
              },
            }
          : {}),
        ...(preverified ? { preverified } : {}),
        ...(body ? { body } : {}),
        ...(summary ? { summary } : {}),
        ...(routeTraceId ? { routeTraceId } : {}),
        ...(callerCountry ? { callerCountry } : {}),
        ...(callerColo ? { callerColo } : {}),
        ...(edgeFetch ? { edgeFetch } : {}),
        ...(metaHeld !== undefined ? { metaHeld } : {}),
        ownerEnforcement: (ownerId, now) =>
          this.admitOwnerEnforcement(ownerId, now),
        regionLimits: this.regionLimits,
        contentBlocks: this.contentBlocks,
        cancellation: {
          begin: (identity) => this.beginManagedRequest(identity),
          release: (key) => this.releaseManagedRequest(key),
        },
      },
    );
  }

  /** Hosts this owner's calls can't reach from where this gate runs (see RegionLimits). */
  private readonly regionLimits: RegionLimits = {
    limited: (now) => {
      const stored = this.ctx.storage.kv.get<Record<string, number>>(REGION_LIMITS_KEY) ?? {};
      return new Map(Object.entries(stored).filter(([, until]) => until > now));
    },
    note: (hosts, until) => {
      const now = Date.now();
      const stored = this.ctx.storage.kv.get<Record<string, number>>(REGION_LIMITS_KEY) ?? {};
      const kept = Object.fromEntries(Object.entries(stored).filter(([, at]) => at > now));
      for (const host of hosts) kept[host] = until;
      this.ctx.storage.kv.put(REGION_LIMITS_KEY, kept);
    },
  };

  /** This owner's calls a provider blocked for their content, counted for the log line (content-block.ts). */
  private readonly contentBlocks: ContentBlocks = {
    note: (block) => {
      const { log, counted } = withContentBlock(this.ctx.storage.kv.get<ContentBlockLog>(CONTENT_BLOCKS_KEY) ?? [], block);
      this.ctx.storage.kv.put(CONTENT_BLOCKS_KEY, log);
      return counted;
    },
  };

  async setTestUpstreams(args: { value: string; ttlMs: number }): Promise<{ expiresAt: number | null }> {
    if (this.env.STELLA_TEST_ACCOUNTS !== "1") throw new Error("Test upstream switches are off on this gateway.");
    const value = typeof args?.value === "string" ? args.value.trim() : "";
    if (!value) {
      this.ctx.storage.kv.delete(TEST_UPSTREAMS_KEY);
      return { expiresAt: null };
    }
    if (value.length > 512) throw new Error("The test upstream switches are too long.");
    const ttlMs = Number.isFinite(args.ttlMs) ? Math.min(Math.max(args.ttlMs, 1_000), TEST_UPSTREAMS_MAX_TTL_MS) : 10 * 60_000;
    const expiresAt = Date.now() + ttlMs;
    this.ctx.storage.kv.put(TEST_UPSTREAMS_KEY, { value, expiresAt });
    return { expiresAt };
  }

  async testUpstreams(): Promise<string | null> {
    if (this.env.STELLA_TEST_ACCOUNTS !== "1") return null;
    const stored = this.ctx.storage.kv.get<{ value: string; expiresAt: number }>(TEST_UPSTREAMS_KEY);
    if (!stored) return null;
    if (stored.expiresAt <= Date.now()) {
      this.ctx.storage.kv.delete(TEST_UPSTREAMS_KEY);
      return null;
    }
    return stored.value;
  }

  private get configStorage(): GatewayConfigStorage {
    return {
      source: this.env.STELLA_BACKEND_URL,
      read: () => this.ctx.storage.kv.get(SHARED_GATEWAY_CONFIG_KEY),
      write: (record) =>
        this.ctx.storage.kv.put(SHARED_GATEWAY_CONFIG_KEY, record),
    };
  }

  private enforcementRecord(): StoredOwnerEnforcement | null {
    const row = this.ctx.storage.sql
      .exec<{
        status: string;
        until_at: number | null;
        updated_at: number;
        expires_at: number;
      }>(
        "SELECT status, until_at, updated_at, expires_at FROM owner_enforcement_state WHERE singleton = 1",
      )
      .toArray()[0];
    if (!row) return null;
    return normalizeStoredOwnerEnforcement({
      status: row.status,
      ...(row.until_at === null ? {} : { until: row.until_at }),
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    });
  }

  private applyOwnerEnforcementSync(
    record: StoredOwnerEnforcement,
    current: StoredOwnerEnforcement | null,
  ): StoredOwnerEnforcement {
    if (!current || record.updatedAt > current.updatedAt) {
      const normalized = {
        ...record,
        expiresAt:
          record.expiresAt ??
          record.until ??
          record.updatedAt + DEFAULT_ENFORCEMENT_TTL_SECONDS * 1_000,
      };
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO owner_enforcement_state
          (singleton, status, until_at, updated_at, expires_at) VALUES (1, ?, ?, ?, ?)`,
        normalized.status,
        normalized.until ?? null,
        normalized.updatedAt,
        normalized.expiresAt,
      );
      return normalized;
    }
    return current;
  }

  async applyOwnerEnforcement(
    input: StoredOwnerEnforcement,
  ): Promise<StoredOwnerEnforcement> {
    const record = normalizeStoredOwnerEnforcement(input);
    if (!record || typeof record.expiresAt !== "number") {
      throw new Error("Owner enforcement update is invalid.");
    }
    const current = this.enforcementRecord();
    const applied = this.applyOwnerEnforcementSync(record, current);
    if (!current || record.updatedAt >= current.updatedAt) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO owner_enforcement_meta(singleton, initialized) VALUES (1, ?)",
        OWNER_ENFORCEMENT_INITIALIZATION_VERSION,
      );
    }
    return applied;
  }

  private async initializeOwnerEnforcement(ownerId: string): Promise<void> {
    const initialized = this.ctx.storage.sql
      .exec<{
        initialized: number;
      }>("SELECT initialized FROM owner_enforcement_meta WHERE singleton = 1")
      .toArray()[0];
    if (
      initialized?.initialized !== undefined &&
      initialized.initialized >= OWNER_ENFORCEMENT_INITIALIZATION_VERSION
    )
      return;
    // Workers KV is eventually consistent.
    let state: unknown;
    try {
      state = await billingControl(this.env).ownerEnforcement(ownerId);
    } catch {
      throw new Error("Owner enforcement bootstrap unavailable.");
    }
    const authoritative = parseAuthoritativeOwnerEnforcement(state);
    if (authoritative === undefined) {
      throw new Error("Owner enforcement bootstrap response is invalid.");
    }
    if (authoritative) {
      this.applyOwnerEnforcementSync(authoritative, this.enforcementRecord());
    }
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO owner_enforcement_meta(singleton, initialized) VALUES (1, ?)",
      OWNER_ENFORCEMENT_INITIALIZATION_VERSION,
    );
  }

  async admitOwnerEnforcement(
    ownerId: string,
    now: number,
  ): Promise<OwnerEnforcementAdmission> {
    if (
      this.env.OWNER_RELAY_GATE.idFromName(ownerId).toString() !==
      this.ctx.id.toString()
    ) {
      throw new Error("Owner enforcement identity does not match.");
    }
    this.enforcementInitialization ??= this.initializeOwnerEnforcement(
      ownerId,
    ).catch((error) => {
      this.enforcementInitialization = undefined;
      throw error;
    });
    await this.enforcementInitialization;
    return enforcementAdmissionForRecord(this.enforcementRecord(), now);
  }

  async prepare(ownerId: string, traceId?: string): Promise<void> {
    const startedAt = performance.now();
    const invokedAt = Date.now();
    const durations: {
      pricingMs?: number;
      enforcementMs?: number;
      configAgeMs?: number;
    } = {};
    console.info(
      JSON.stringify({
        event: "gateway_owner_preparation_timing",
        traceId,
        executorInstanceId: this.instanceId,
        invokedAt,
        status: "started",
      }),
    );
    try {
      if (
        this.env.OWNER_RELAY_GATE.idFromName(ownerId).toString() !==
        this.ctx.id.toString()
      ) {
        throw new Error("Owner preparation identity does not match.");
      }
      await Promise.all([
        (async () => {
          const pricingStartedAt = performance.now();
          try {
            const config = await getGatewayConfig(
              billingGatewayConfig(this.env),
              (work) => this.ctx.waitUntil(work),
              Date.now,
              this.configStorage,
              sharedGatewayConfigStore(this.env),
            );
            durations.configAgeMs = Math.max(0, Date.now() - config.fetchedAt);
          } finally {
            durations.pricingMs = performance.now() - pricingStartedAt;
          }
        })(),
        (async () => {
          const enforcementStartedAt = performance.now();
          try {
            await this.admitOwnerEnforcement(ownerId, Date.now());
          } finally {
            durations.enforcementMs = performance.now() - enforcementStartedAt;
          }
        })(),
      ]);
      console.info(
        JSON.stringify({
          event: "gateway_owner_preparation_timing",
          traceId,
          executorInstanceId: this.instanceId,
          invokedAt,
          status: "completed",
          totalMs: performance.now() - startedAt,
          ...durations,
        }),
      );
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "gateway_owner_preparation_timing",
          traceId,
          executorInstanceId: this.instanceId,
          invokedAt,
          status: "failed",
          totalMs: performance.now() - startedAt,
          code: isGatewayError(error) ? error.code : "internal",
          ...durations,
        }),
      );
      throw error;
    }
  }

  async admitRelay(args: {
    audience: ManagedModelAudience;
    requestId: string;
    throttled: boolean;
    uncapped?: boolean;
  }): Promise<GateAdmission> {
    const now = Date.now();
    const check = this.checkRelayAdmission(args, now);
    if (check.kind === "refused") {
      return { ok: false, refused: check.refused, resetAt: check.resetAt };
    }
    if (check.kind === "held") return { ok: true, duplicate: true };
    this.holdRelay(args.requestId, now, null, null);
    return { ok: true };
  }

  private checkRelayAdmission(
    args: {
      audience: ManagedModelAudience;
      requestId: string;
      throttled: boolean;
      uncapped?: boolean;
    },
    now: number,
  ): RelayAdmissionCheck {
    const leaseCutoff = now - RESERVATION_LEASE_MS;
    for (const [id, entry] of this.managedInFlight) {
      if (entry.startedAt <= leaseCutoff) this.managedInFlight.delete(id);
    }
    if (now - this.lastExternalInFlightPruneAt >= MINUTE_MS) {
      this.ctx.storage.sql.exec(
        "DELETE FROM in_flight WHERE started_at <= ?",
        leaseCutoff,
      );
      this.lastExternalInFlightPruneAt = now;
    }

    const minBucket = Math.floor((now - MINUTE_MS) / ADMISSION_BUCKET_MS);
    if (now - this.lastAdmissionPruneAt >= MINUTE_MS) {
      this.ctx.storage.sql.exec(
        "DELETE FROM relay_admission_buckets WHERE bucket <= ?",
        minBucket,
      );
      this.lastAdmissionPruneAt = now;
    }

    if (this.managedInFlight.has(args.requestId)) return { kind: "held" };
    const existingExternal = this.ctx.storage.sql
      .exec<InFlightRow>(
        "SELECT started_at FROM in_flight WHERE request_id = ? AND started_at > ?",
        args.requestId,
        leaseCutoff,
      )
      .toArray()[0];
    if (existingExternal) return { kind: "held" };

    if (args.uncapped && !args.throttled) return { kind: "free" };

    const policy = GATEWAY_OWNER_RELAY_LIMITS[limitsAudienceFor(args.audience)];
    const inFlightLimit = scaledLimit(policy.inFlight, args.throttled);
    const externalRow = this.ctx.storage.sql
      .exec<{ count: number; oldest: number | null }>(
        "SELECT COUNT(*) AS count, MIN(started_at) AS oldest FROM in_flight WHERE started_at > ?",
        leaseCutoff,
      )
      .one();
    const totalInFlight = this.managedInFlight.size + externalRow.count;
    if (totalInFlight >= inFlightLimit) {
      let oldest = externalRow.oldest ?? now;
      for (const entry of this.managedInFlight.values()) {
        if (entry.startedAt < oldest) oldest = entry.startedAt;
      }
      return {
        kind: "refused",
        refused: "concurrency_limit",
        resetAt: oldest + RESERVATION_LEASE_MS,
      };
    }

    const minuteLimit = scaledLimit(policy.perMinute, args.throttled);
    const bucketRows = this.ctx.storage.sql
      .exec<{ bucket: number; count: number }>(
        "SELECT bucket, count FROM relay_admission_buckets WHERE bucket > ? ORDER BY bucket ASC",
        minBucket,
      )
      .toArray();
    let minuteAdmissions = 0;
    for (const row of bucketRows) minuteAdmissions += row.count;
    if (minuteAdmissions >= minuteLimit) {
      const oldestBucket = bucketRows[0]?.bucket;
      return {
        kind: "refused",
        refused: "rate_limited",
        resetAt:
          oldestBucket !== undefined
            ? (oldestBucket + 1) * ADMISSION_BUCKET_MS + MINUTE_MS
            : now + MINUTE_MS,
      };
    }
    return { kind: "free" };
  }

  private holdRelay(
    requestId: string,
    now: number,
    attempt: string | null,
    instance: string | null,
  ): void {
    // Managed calls run inside this DO instance (instance !== null) and die with it on restart,
    // so they are safe to track in memory. External calls (BYOK/ChatGPT, instance === null) run
    // in the receiving Worker and must stay durable in SQLite across DO eviction/restart.
    if (instance !== null) {
      this.managedInFlight.set(requestId, { startedAt: now, attempt });
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO in_flight (request_id, started_at, attempt, instance) VALUES (?, ?, ?, NULL)
       ON CONFLICT(request_id) DO UPDATE SET started_at = excluded.started_at, attempt = excluded.attempt,
         instance = NULL`,
      requestId,
      now,
      attempt,
    );
  }

  async admitAndReserve(args: {
    audience: ManagedModelAudience;
    requestId: string;
    throttled: boolean;
    uncapped?: boolean;
    generation: string;
    reservation: LedgerReserveArgs;
  }): Promise<OwnerReservation> {
    const admissionId = ownerAdmissionId(
      args.generation,
      args.reservation.jti,
      args.requestId,
    );
    const now = Date.now();
    const result = this.ctx.storage.transactionSync((): OwnerReservation => {
      const check = this.checkRelayAdmission(
        { ...args, requestId: admissionId },
        now,
      );
      if (check.kind === "refused") return check;
      if (check.kind === "free") {
        const bucket = Math.floor(now / ADMISSION_BUCKET_MS);
        this.ctx.storage.sql.exec(
          `INSERT INTO relay_admission_buckets (bucket, count) VALUES (?, 1)
           ON CONFLICT(bucket) DO UPDATE SET count = relay_admission_buckets.count + 1`,
          bucket,
        );
      }
      const reservation = this.ledger.reserveSync({
        ...args.reservation,
        requestId: args.requestId,
        jti: ownerLedgerJti(args.generation, args.reservation.jti),
      });
      if (reservation.kind === "reserved") {
        this.holdRelay(admissionId, now, reservation.attempt, args.reservation.instance ?? null);
      }
      return reservation;
    });
    await this.ledger.armAlarm();
    return result;
  }

  async closeCapability(
    args: GatewayCapabilityCloseRequest & { generation: string },
  ): Promise<GatewayCapabilityCloseResult> {
    const closed = this.ledger.closeSync({
      jti: ownerLedgerJti(args.generation, args.jti),
      budgetMicroCents: args.budgetMicroCents,
      expiresAt: args.expiresAt,
    });
    await this.ledger.armAlarm();
    return closed;
  }

  async settleCapability(
    args: LedgerSettleArgs & { generation: string; jti: string },
  ): Promise<LedgerSettleResult> {
    const settled = this.ctx.storage.transactionSync(() => {
      const settled = this.ledger.settleSync({
        ...args,
        jti: ownerLedgerJti(args.generation, args.jti),
      });
      const id = ownerAdmissionId(args.generation, args.jti, args.requestId);
      const held = this.managedInFlight.get(id);
      if (held && held.attempt === args.attempt) {
        this.managedInFlight.delete(id);
      } else {
        this.ctx.storage.sql.exec(
          "DELETE FROM in_flight WHERE request_id = ? AND attempt = ?",
          id,
          args.attempt,
        );
      }
      return settled;
    });
    if (args.usage) await this.ledger.armAlarm();
    return settled;
  }

  /** The lease new requests draw from, per audience. */
  private readonly tierLeases = new Map<string, TierLease>();
  /**
   * Every lease not yet settled, by its hold id: a lease replaced while requests still run on it stays
   * here until the last of them finishes, so their spend is settled against it rather than lost.
   */
  private readonly tierLeasesById = new Map<string, TierLease>();
  private readonly localTierHolds = new Map<
    string,
    {
      audience: string;
      leaseHoldId: string;
      estimateMicroCents: number;
    }
  >();

  private tierBudget(audience: string): ReturnType<Env["TIER_BUDGET"]["get"]> {
    return this.env.TIER_BUDGET.get(this.env.TIER_BUDGET.idFromName(audience));
  }

  private quantumFor(args: {
    estimateMicroCents: number;
    hourlyCeiling: number;
    dailyCeiling: number;
  }): number {
    const est = Math.max(0, Math.round(args.estimateMicroCents));
    if (est <= 0) return 0;
    let cap = est * 5;
    if (args.hourlyCeiling > 0) {
      cap = Math.min(cap, Math.floor(args.hourlyCeiling * 0.05));
    }
    if (args.dailyCeiling > 0) {
      cap = Math.min(cap, Math.floor(args.dailyCeiling * 0.05));
    }
    return Math.max(est, cap);
  }

  private async settleTierLease(lease: TierLease): Promise<void> {
    if (this.tierLeases.get(lease.audience)?.leaseHoldId === lease.leaseHoldId) {
      this.tierLeases.delete(lease.audience);
    }
    this.tierLeasesById.delete(lease.leaseHoldId);
    await this.finishTierHoldDirect({
      audience: lease.audience,
      holdId: lease.leaseHoldId,
      actualMicroCents: lease.spentMicroCents,
    });
  }

  private async flushExpiredTierLeases(now: number): Promise<void> {
    for (const lease of [...this.tierLeasesById.values()]) {
      if (lease.expiresAtMs > now) continue;
      if (lease.inFlightMicroCents <= 0) {
        await this.settleTierLease(lease);
        continue;
      }
      // Requests still run on it: keep the durable fallback (charge everything it could have spent)
      // out of their way, so it only fires if this object loses the lease from memory.
      this.followups.put(
        tierFollowupId(lease.leaseHoldId),
        {
          kind: "tier_settle",
          audience: lease.audience,
          holdId: lease.leaseHoldId,
          actualMicroCents: Math.max(
            lease.reservedMicroCents,
            lease.spentMicroCents + lease.inFlightMicroCents,
          ),
        },
        now + TIER_RESERVE_LEASE_MS,
        now,
      );
    }
  }

  private async reserveTierHoldDirect(args: {
    audience: string;
    holdId: string;
    estimateMicroCents: number;
    hourlyCeiling: number;
    dailyCeiling: number;
    now: number;
    leaseTtlMs?: number;
  }): Promise<TierBudgetReserveResult> {
    const id = tierFollowupId(args.holdId);
    const now = Date.now();
    this.followups.put(
      id,
      { kind: "tier_cancel", audience: args.audience, holdId: args.holdId },
      now + (args.leaseTtlMs ?? TIER_RESERVE_LEASE_MS),
      now,
    );
    await this.armFollowupAlarm();
    let result: TierBudgetReserveResult;
    try {
      result = await this.tierBudget(args.audience).reserve({
        holdId: args.holdId,
        estimateMicroCents: args.estimateMicroCents,
        hourlyCeiling: args.hourlyCeiling,
        dailyCeiling: args.dailyCeiling,
        now: args.now,
      });
    } catch (error) {
      await this.finishTierHoldDirect({ audience: args.audience, holdId: args.holdId, actualMicroCents: null });
      throw error;
    }
    if (result.ok) {
      // A lease's spend lives in memory until it settles. If the object loses it (eviction, deploy),
      // the fallback charges the whole quantum instead of releasing it, so the breaker never undercounts.
      this.followups.put(
        id,
        args.leaseTtlMs !== undefined
          ? {
              kind: "tier_settle",
              audience: args.audience,
              holdId: args.holdId,
              actualMicroCents: Math.max(0, Math.round(args.estimateMicroCents)),
            }
          : { kind: "tier_held", audience: args.audience, holdId: args.holdId },
        args.leaseTtlMs !== undefined ? now + args.leaseTtlMs : null,
        now,
      );
    } else if (this.followups.get(id)?.kind === "tier_cancel") {
      this.followups.done(id);
    }
    return result;
  }

  async reserveTierHold(args: {
    audience: string;
    holdId: string;
    estimateMicroCents: number;
    hourlyCeiling: number;
    dailyCeiling: number;
    now: number;
  }): Promise<TierBudgetReserveResult> {
    const now = args.now;
    const est = Math.max(0, Math.round(args.estimateMicroCents));
    const existing = this.tierLeases.get(args.audience);
    if (
      existing &&
      now < existing.expiresAtMs &&
      existing.hourlyCeiling === args.hourlyCeiling &&
      existing.dailyCeiling === args.dailyCeiling &&
      existing.reservedMicroCents - existing.spentMicroCents - existing.inFlightMicroCents >= est
    ) {
      existing.inFlightMicroCents += est;
      this.localTierHolds.set(args.holdId, {
        audience: args.audience,
        leaseHoldId: existing.leaseHoldId,
        estimateMicroCents: est,
      });
      return { ok: true, minute: existing.minute };
    }

    if (existing && existing.inFlightMicroCents <= 0) {
      this.ctx.waitUntil(this.settleTierLease(existing).catch(() => undefined));
      this.tierLeases.delete(args.audience);
    }

    const quantum = this.quantumFor(args);
    if (quantum > est) {
      const leaseHoldId = `q:${crypto.randomUUID()}`;
      const leaseWindowMs = 60_000;
      const result = await this.reserveTierHoldDirect({
        audience: args.audience,
        holdId: leaseHoldId,
        estimateMicroCents: quantum,
        hourlyCeiling: args.hourlyCeiling,
        dailyCeiling: args.dailyCeiling,
        now,
        leaseTtlMs: leaseWindowMs,
      });
      if (result.ok) {
        const lease: TierLease = {
          audience: args.audience,
          leaseHoldId,
          minute: result.minute,
          reservedMicroCents: quantum,
          spentMicroCents: 0,
          inFlightMicroCents: est,
          expiresAtMs: now + leaseWindowMs,
          hourlyCeiling: args.hourlyCeiling,
          dailyCeiling: args.dailyCeiling,
        };
        this.tierLeases.set(args.audience, lease);
        this.tierLeasesById.set(leaseHoldId, lease);
        this.localTierHolds.set(args.holdId, {
          audience: args.audience,
          leaseHoldId,
          estimateMicroCents: est,
        });
        return result;
      }
      // Quantum exceeded tight global headroom: fall through to exact 1x request reservation.
    }

    return await this.reserveTierHoldDirect(args);
  }

  private async finishTierHoldDirect(args: {
    audience: string;
    holdId: string;
    actualMicroCents: number | null;
  }): Promise<void> {
    const id = tierFollowupId(args.holdId);
    const now = Date.now();
    this.followups.put(
      id,
      args.actualMicroCents === null
        ? { kind: "tier_cancel", audience: args.audience, holdId: args.holdId }
        : {
            kind: "tier_settle",
            audience: args.audience,
            holdId: args.holdId,
            actualMicroCents: args.actualMicroCents,
          },
      now,
      now,
    );
    const work = this.followups.get(id);
    if (work && (await this.runFollowup(work))) this.followups.done(id);
    await this.armFollowupAlarm();
  }

  async finishTierHold(args: {
    audience: string;
    holdId: string;
    actualMicroCents: number | null;
  }): Promise<void> {
    const local = this.localTierHolds.get(args.holdId);
    if (local) {
      this.localTierHolds.delete(args.holdId);
      const lease = this.tierLeasesById.get(local.leaseHoldId);
      if (!lease) {
        // A lease only settles once nothing runs on it, so this hold's lease can't be gone.
        console.error(`[model-gateway] tier lease missing for hold audience=${local.audience}`);
        return;
      }
      lease.inFlightMicroCents = Math.max(0, lease.inFlightMicroCents - local.estimateMicroCents);
      const actual = args.actualMicroCents === null ? 0 : Math.max(0, Math.round(args.actualMicroCents));
      lease.spentMicroCents += actual;
      // Settle once nothing runs on it and it is no longer drawn from: replaced, overspent or expired.
      if (
        lease.inFlightMicroCents <= 0 &&
        (this.tierLeases.get(lease.audience) !== lease ||
          lease.spentMicroCents > lease.reservedMicroCents ||
          Date.now() >= lease.expiresAtMs)
      ) {
        await this.settleTierLease(lease);
      }
      return;
    }
    await this.finishTierHoldDirect(args);
  }

  async queueLedgerSettlement(work: LedgerFollowup): Promise<void> {
    const storable = storableLedgerFollowup(work);
    const now = Date.now();
    this.followups.put(ledgerFollowupId(storable), storable, now + 5_000, now);
    if (storable.resultDropped) {
      console.error(
        `[model-gateway] ledger repair stored without its replay copy request=${work.requestId} attempt=${work.attempt}`,
      );
    }
    await this.armFollowupAlarm();
  }

  private async runFollowup(work: RelayFollowup): Promise<boolean> {
    const now = Date.now();
    try {
      switch (work.kind) {
        case "tier_held":
          return false;
        case "tier_cancel":
          await this.tierBudget(work.audience).cancel({ holdId: work.holdId, now });
          return true;
        case "tier_settle":
          await this.tierBudget(work.audience).settle({
            holdId: work.holdId,
            actualMicroCents: work.actualMicroCents,
            now,
          });
          return true;
        case "ledger_settle": {
          const settled =
            work.scope === "owner"
              ? await this.settleCapability({
                  ...work.settlement,
                  requestId: work.requestId,
                  attempt: work.attempt,
                  jti: work.jti,
                  generation: work.generation,
                })
              : await this.env.CAPABILITY_LEDGER.get(
                  this.env.CAPABILITY_LEDGER.idFromName(work.jti),
                ).settle({ ...work.settlement, requestId: work.requestId, attempt: work.attempt });
          console.warn(
            `[model-gateway] ledger repair request=${work.requestId} attempt=${work.attempt} ok=${settled.ok ? 1 : 0} duplicate=${settled.duplicate ? 1 : 0} cached=${settled.cached ? 1 : 0}${work.resultDropped ? " result_dropped=1" : ""}`,
          );
          return true;
        }
      }
    } catch (error) {
      console.warn(
        `[model-gateway] relay followup ${work.kind} failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
      return false;
    }
  }

  private async runDueFollowups(): Promise<void> {
    const now = Date.now();
    this.followups.expireParked(now);
    for (const entry of this.followups.due(now, 50)) {
      if (await this.runFollowup(entry.work)) {
        this.followups.done(entry.id);
      } else if (this.followups.defer(entry, now)) {
        console.error(
          JSON.stringify({ event: "gateway_relay_followup_dropped", kind: entry.work.kind, id: entry.id, tries: entry.tries + 1 }),
        );
      }
    }
  }

  private static readonly FOLLOWUP_ALARM_MIN_DELAY_MS = 5_000;

  private nextFollowupAlarmAt(now: number): number | null {
    const next = this.followups.nextAt(now);
    return next === null
      ? null
      : Math.max(now + OwnerRelayGate.FOLLOWUP_ALARM_MIN_DELAY_MS, next);
  }

  private nextCancellationAlarmAt(now: number): number | null {
    const next = this.ctx.storage.sql
      .exec<{
        at: number | null;
      }>("SELECT MIN(expires_at) AS at FROM managed_cancellations")
      .one().at;
    return next === null ? null : bucketSweepAt(next, now, LEDGER_SWEEP_BUCKET_MS);
  }

  private nextAlarmAt(now = Date.now()): number | null {
    const candidates = [
      this.ledger.nextAlarmAt(now),
      this.nextFollowupAlarmAt(now),
      this.nextCancellationAlarmAt(now),
      this.nextConversationSweepAt(now),
    ].filter((at): at is number => at !== null);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  private async armAlarmAt(at: number | null): Promise<void> {
    if (at === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  private async armFollowupAlarm(): Promise<void> {
    await this.armAlarmAt(this.nextFollowupAlarmAt(Date.now()));
  }

  private async armCancellationAlarm(): Promise<void> {
    await this.armAlarmAt(this.nextCancellationAlarmAt(Date.now()));
  }

  private async rearmAfterAlarm(): Promise<void> {
    const next = this.nextAlarmAt();
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.ledger.expireSync();
    this.sweepConversationRows(now);
    this.ctx.storage.sql.exec(
      "DELETE FROM managed_cancellations WHERE expires_at <= ?",
      now,
    );
    try {
      await this.flushExpiredTierLeases(now);
      await this.runDueFollowups();
      await flushUsageOutbox(this.ledger, billingControl(this.env));
    } finally {
      await this.rearmAfterAlarm();
    }
  }

  /** At most this many desktop cancels per owner per minute, and this many waiting for calls that haven't arrived. */
  private static readonly SESSION_CANCELS_PER_MINUTE = 120;
  private static readonly SESSION_TOMBSTONES_MAX = 256;
  private sessionCancelWindow = { startedAt: 0, count: 0 };

  async cancelManagedRequest(
    identity: ManagedCancellationIdentity,
  ): Promise<{ canceled: boolean; limited?: true }> {
    if (
      this.env.OWNER_RELAY_GATE.idFromName(identity.ownerId).toString() !==
      this.ctx.id.toString()
    ) {
      return { canceled: false };
    }
    const now = Date.now();
    if (identity.expiresAt <= now) return { canceled: false };
    const key = managedCancellationKey(identity);
    if (identity.kind === "session") {
      const window = this.sessionCancelWindow;
      if (now - window.startedAt >= 60_000) this.sessionCancelWindow = { startedAt: now, count: 0 };
      if (++this.sessionCancelWindow.count > OwnerRelayGate.SESSION_CANCELS_PER_MINUTE) {
        return { canceled: false, limited: true };
      }
      // A live call stops at once; its lane charges what it used and settles once, as for any abort.
      const active = this.managedControllers.get(key);
      if (active) {
        active.controller.abort("managed_request_canceled");
        return { canceled: true };
      }
      // A call that already ran keeps its charge and its stored result, so a retry still collects it.
      const known = this.ctx.storage.sql
        .exec("SELECT 1 FROM results WHERE request_id = ? LIMIT 1", identity.requestId)
        .toArray().length > 0;
      if (known) return { canceled: false };
      // Not arrived yet: refuse that one request id when it comes, until the tombstone expires by itself.
      this.ctx.storage.sql.exec("DELETE FROM managed_cancellations WHERE expires_at <= ?", now);
      const waiting = this.ctx.storage.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM managed_cancellations WHERE identity LIKE '["session",%'`,
        )
        .one().count;
      if (waiting >= OwnerRelayGate.SESSION_TOMBSTONES_MAX) return { canceled: false, limited: true };
      this.ctx.storage.sql.exec(
        `INSERT INTO managed_cancellations (identity, expires_at) VALUES (?, ?)
         ON CONFLICT(identity) DO NOTHING`,
        key,
        identity.expiresAt,
      );
      await this.armCancellationAlarm();
      return { canceled: true };
    }
    this.ctx.storage.sql.exec(
      "DELETE FROM managed_cancellations WHERE expires_at <= ?",
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO managed_cancellations (identity, expires_at) VALUES (?, ?)
       ON CONFLICT(identity) DO UPDATE SET expires_at = MIN(expires_at, excluded.expires_at)`,
      key,
      identity.expiresAt,
    );
    this.managedControllers
      .get(key)
      ?.controller.abort("managed_request_canceled");
    await this.armCancellationAlarm();
    return { canceled: true };
  }
  beginManagedRequest(
    identity: ManagedCancellationIdentity,
  ):
    | { canceled: true }
    | { canceled: false; key: string; signal: AbortSignal } {
    const key = managedCancellationKey(identity);
    const tombstone = this.ctx.storage.sql
      .exec<{
        expires_at: number;
      }>(
        "SELECT expires_at FROM managed_cancellations WHERE identity = ? AND expires_at > ?",
        key,
        Date.now(),
      )
      .toArray()[0];
    if (tombstone) return { canceled: true };
    const active = this.managedControllers.get(key);
    if (active) {
      active.references += 1;
      return { canceled: false, key, signal: active.controller.signal };
    }
    const controller = new AbortController();
    this.managedControllers.set(key, { controller, references: 1 });
    return { canceled: false, key, signal: controller.signal };
  }

  releaseManagedRequest(key: string): void {
    const active = this.managedControllers.get(key);
    if (!active) return;
    active.references -= 1;
    if (active.references === 0) this.managedControllers.delete(key);
  }

  async conversationModel(args: {
    key: string;
    lighterUntil?: number;
    now: number;
  }): Promise<ConversationModel> {
    const sql = this.ctx.storage.sql;
    const near = args.lighterUntil !== undefined && args.lighterUntil > args.now;
    const cutoff = args.now - SMART_CONVERSATION_TTL_MS;
    let lastSeen = this.smartConversations.get(args.key);
    if (lastSeen === undefined) {
      const row = sql
        .exec<{ last_seen: number }>(
          "SELECT last_seen FROM smart_conversations WHERE key = ? AND last_seen > ?",
          args.key,
          cutoff,
        )
        .toArray()[0];
      lastSeen = row?.last_seen;
      if (lastSeen !== undefined) this.smartConversations.set(args.key, lastSeen);
    }
    const known = lastSeen !== undefined && lastSeen > cutoff;
    if (near && !known) return "lighter";
    if (!known || args.now - lastSeen! >= SMART_CONVERSATION_TOUCH_MS) {
      sql.exec(
        `INSERT INTO smart_conversations (key, last_seen) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET last_seen = excluded.last_seen`,
        args.key,
        args.now,
      );
      this.smartConversations.set(args.key, args.now);
      if (this.smartConversations.size > SMART_CONVERSATIONS_MAX) {
        this.smartConversations.clear();
      }
      if (!known) {
        await this.armAlarmAt(this.nextConversationSweepAt(args.now));
      }
    }
    return "plan";
  }

  async effortTrail(args: { key: string; now: number }): Promise<EffortTrail | null> {
    const cutoff = args.now - EFFORT_TRAIL_TTL_MS;
    const cached = this.effortTrails.get(args.key);
    if (cached && cached.lastSeen > cutoff) {
      if (args.now - cached.lastSeen > EFFORT_TRAIL_TOUCH_MS) {
        this.ctx.storage.sql.exec("UPDATE effort_trails SET last_seen = ? WHERE key = ?", args.now, args.key);
        cached.lastSeen = args.now;
      }
      return JSON.parse(cached.trailJson) as EffortTrail;
    }
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{ trail: string; last_seen: number }>(
        "SELECT trail, last_seen FROM effort_trails WHERE key = ? AND last_seen > ?",
        args.key,
        cutoff,
      )
      .toArray()[0];
    if (!row) return null;
    let lastSeen = row.last_seen;
    if (args.now - lastSeen > EFFORT_TRAIL_TOUCH_MS) {
      sql.exec("UPDATE effort_trails SET last_seen = ? WHERE key = ?", args.now, args.key);
      lastSeen = args.now;
    }
    if (this.effortTrails.size >= CACHED_INPUTS_MAX) this.effortTrails.clear();
    this.effortTrails.set(args.key, { trailJson: row.trail, lastSeen });
    return JSON.parse(row.trail) as EffortTrail;
  }

  async keepEffortTrail(args: { key: string; trail: EffortTrail; now: number }): Promise<void> {
    const trailJson = JSON.stringify(args.trail);
    const cached = this.effortTrails.get(args.key);
    if (cached && cached.trailJson === trailJson && args.now - cached.lastSeen < EFFORT_TRAIL_TOUCH_MS) {
      return;
    }
    const sql = this.ctx.storage.sql;
    sql.exec(
      `INSERT INTO effort_trails (key, trail, last_seen) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET trail = excluded.trail, last_seen = excluded.last_seen`,
      args.key,
      trailJson,
      args.now,
    );
    if (this.effortTrails.size >= CACHED_INPUTS_MAX) this.effortTrails.clear();
    this.effortTrails.set(args.key, { trailJson, lastSeen: args.now });
    if (!cached) await this.armAlarmAt(this.nextConversationSweepAt(args.now));
  }

  /** What an aborted call's input is estimated from (managed-lane.ts decides how much of it to credit). */
  async abortedInputBasis(args: {
    key: string | null;
    host: string;
    model: string;
    now: number;
  }): Promise<AbortedInputBasis> {
    const sql = this.ctx.storage.sql;
    let row = args.key === null ? undefined : this.cachedInputs.get(args.key);
    if (args.key !== null && row === undefined) {
      const stored = sql
        .exec<{
          host: string;
          model: string;
          input_tokens: number;
          cached_tokens: number;
          estimated_tokens: number;
          seen_at: number;
        }>(
          "SELECT host, model, input_tokens, cached_tokens, estimated_tokens, seen_at FROM cached_inputs WHERE key = ? AND seen_at > ?",
          args.key,
          args.now - CACHED_INPUT_KEEP_MS,
        )
        .toArray()[0];
      if (stored) {
        row = {
          host: stored.host,
          model: stored.model,
          inputTokens: stored.input_tokens,
          cachedTokens: stored.cached_tokens,
          estimatedTokens: stored.estimated_tokens,
          seenAt: stored.seen_at,
        };
        if (this.cachedInputs.size >= CACHED_INPUTS_MAX) {
          const oldestKey = this.cachedInputs.keys().next().value;
          if (oldestKey !== undefined) this.cachedInputs.delete(oldestKey);
        }
        this.cachedInputs.set(args.key, row);
      }
    }
    if (row && row.seenAt <= args.now - CACHED_INPUT_KEEP_MS) {
      if (args.key !== null) this.cachedInputs.delete(args.key);
      row = undefined;
    }

    const ratioKey = `${args.host}\0${args.model}`;
    let ratioEntry = this.inputRatios.get(ratioKey);
    if (ratioEntry === undefined) {
      const stored = sql
        .exec<{ ratio: number; seen_at: number }>(
          "SELECT ratio, seen_at FROM input_ratios WHERE host = ? AND model = ? AND seen_at > ?",
          args.host,
          args.model,
          args.now - INPUT_RATIO_KEEP_MS,
        )
        .toArray()[0];
      if (stored) {
        ratioEntry = { ratio: stored.ratio, seenAt: stored.seen_at };
        this.inputRatios.set(ratioKey, ratioEntry);
      }
    }
    const ratio =
      ratioEntry && ratioEntry.seenAt > args.now - INPUT_RATIO_KEEP_MS && Number.isFinite(ratioEntry.ratio)
        ? ratioEntry.ratio
        : null;
    return {
      previous:
        row && row.host === args.host && row.model === args.model
          ? {
              inputTokens: row.inputTokens,
              cachedInputTokens: row.cachedTokens,
              estimatedInputTokens: row.estimatedTokens,
              ageMs: Math.max(0, args.now - row.seenAt),
            }
          : null,
      inputRatio: ratio,
    };
  }

  /**
   * Keeps what a host reported for a call: per chat its input and cached tokens with our estimate, and per
   * host and model the running ratio of its input count to our estimate. Numbers only.
   */
  async keepCachedInput(args: {
    key: string | null;
    host: string;
    model: string;
    inputTokens: number;
    cachedInputTokens: number;
    estimatedInputTokens: number;
    now: number;
  }): Promise<void> {
    const count = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
    const sql = this.ctx.storage.sql;
    const input = count(args.inputTokens);
    const cached = count(args.cachedInputTokens);
    const estimated = count(args.estimatedInputTokens);
    if (args.key !== null) {
      sql.exec(
        `INSERT INTO cached_inputs (key, host, model, input_tokens, cached_tokens, estimated_tokens, seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET host = excluded.host, model = excluded.model,
           input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens,
           estimated_tokens = excluded.estimated_tokens, seen_at = excluded.seen_at`,
        args.key,
        args.host,
        args.model,
        input,
        cached,
        estimated,
        args.now,
      );
      this.cachedInputs.delete(args.key);
      this.cachedInputs.set(args.key, {
        host: args.host,
        model: args.model,
        inputTokens: input,
        cachedTokens: cached,
        estimatedTokens: estimated,
        seenAt: args.now,
      });
      if (this.cachedInputs.size > CACHED_INPUTS_MAX) {
        const oldestKey = this.cachedInputs.keys().next().value;
        if (oldestKey !== undefined) this.cachedInputs.delete(oldestKey);
      }
    }
    if (estimated > 0 && input > 0) {
      const sample = input / estimated;
      const ratioKey = `${args.host}\0${args.model}`;
      sql.exec(
        `INSERT INTO input_ratios (host, model, ratio, seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(host, model) DO UPDATE SET
           ratio = CASE WHEN input_ratios.seen_at > ? THEN input_ratios.ratio * ? + excluded.ratio * ? ELSE excluded.ratio END,
           seen_at = excluded.seen_at`,
        args.host,
        args.model,
        sample,
        args.now,
        args.now - INPUT_RATIO_KEEP_MS,
        1 - INPUT_RATIO_WEIGHT,
        INPUT_RATIO_WEIGHT,
      );
      const prev = this.inputRatios.get(ratioKey);
      const ratio =
        prev && prev.seenAt > args.now - INPUT_RATIO_KEEP_MS
          ? prev.ratio * (1 - INPUT_RATIO_WEIGHT) + sample * INPUT_RATIO_WEIGHT
          : sample;
      this.inputRatios.set(ratioKey, { ratio, seenAt: args.now });
    }
    await this.armAlarmAt(this.nextConversationSweepAt(args.now));
  }

  /** Drops per-chat rows past their lifetimes: cached inputs, effort trails, smart chats, input ratios. */
  private sweepConversationRows(now: number): void {
    const sql = this.ctx.storage.sql;
    for (const [k, v] of this.cachedInputs) {
      if (v.seenAt <= now - CACHED_INPUT_KEEP_MS) this.cachedInputs.delete(k);
    }
    for (const [k, v] of this.inputRatios) {
      if (v.seenAt <= now - INPUT_RATIO_KEEP_MS) this.inputRatios.delete(k);
    }
    for (const [k, v] of this.effortTrails) {
      if (v.lastSeen <= now - EFFORT_TRAIL_TTL_MS) this.effortTrails.delete(k);
    }
    for (const [k, v] of this.smartConversations) {
      if (v <= now - SMART_CONVERSATION_TTL_MS) this.smartConversations.delete(k);
    }
    sql.exec("DELETE FROM cached_inputs WHERE seen_at <= ?", now - CACHED_INPUT_KEEP_MS);
    sql.exec(
      `DELETE FROM cached_inputs WHERE key IN (
         SELECT key FROM cached_inputs ORDER BY seen_at DESC LIMIT -1 OFFSET ?
       )`,
      CACHED_INPUTS_MAX,
    );
    sql.exec("DELETE FROM input_ratios WHERE seen_at <= ?", now - INPUT_RATIO_KEEP_MS);
    sql.exec("DELETE FROM effort_trails WHERE last_seen <= ?", now - EFFORT_TRAIL_TTL_MS);
    sql.exec("DELETE FROM smart_conversations WHERE last_seen <= ?", now - SMART_CONVERSATION_TTL_MS);
    sql.exec(
      `DELETE FROM smart_conversations WHERE key IN (
         SELECT key FROM smart_conversations ORDER BY last_seen DESC LIMIT -1 OFFSET ?
       )`,
      SMART_CONVERSATIONS_MAX,
    );
  }

  private nextConversationSweepAt(now: number): number | null {
    const sql = this.ctx.storage.sql;
    const oldest = (query: string): number | null => sql.exec<{ at: number | null }>(query).one().at;
    const due = [
      [oldest("SELECT MIN(seen_at) AS at FROM cached_inputs"), CACHED_INPUT_KEEP_MS],
      [oldest("SELECT MIN(seen_at) AS at FROM input_ratios"), INPUT_RATIO_KEEP_MS],
      [oldest("SELECT MIN(last_seen) AS at FROM effort_trails"), EFFORT_TRAIL_TTL_MS],
      [oldest("SELECT MIN(last_seen) AS at FROM smart_conversations"), SMART_CONVERSATION_TTL_MS],
    ]
      .filter((entry): entry is [number, number] => entry[0] !== null)
      .map(([seen, lifetime]) => seen + lifetime);
    return due.length > 0 ? bucketSweepAt(Math.min(...due), now, CONVERSATION_SWEEP_BUCKET_MS) : null;
  }

  async releaseRelay(requestId: string): Promise<void> {
    if (this.managedInFlight.delete(requestId)) return;
    this.ctx.storage.sql.exec(
      "DELETE FROM in_flight WHERE request_id = ?",
      requestId,
    );
  }

  async admitMint(args: {
    audience: ManagedModelAudience;
    throttled: boolean;
    testAccount?: boolean;
  }): Promise<MintAdmission> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "DELETE FROM mint_admissions WHERE admitted_at <= ?",
      now - HOUR_MS,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM mint_refusals WHERE refused_at <= ?",
      now - HOUR_MS,
    );
    const refusals = this.ctx.storage.sql
      .exec<CountRow>("SELECT COUNT(*) AS count FROM mint_refusals")
      .one().count;
    if (refusals >= GATEWAY_REFUSED_MINTS_PER_HOUR.owner) {
      const oldest = this.ctx.storage.sql
        .exec<OldestRow>("SELECT MIN(refused_at) AS oldest FROM mint_refusals")
        .one().oldest;
      return {
        ok: false,
        refused: "refused_attempts",
        resetAt: (oldest ?? now) + HOUR_MS,
      };
    }
    const issued = this.ctx.storage.sql
      .exec<AudienceRow>("SELECT audience FROM mint_audience WHERE singleton = 1")
      .toArray()[0]?.audience;
    const policy = GATEWAY_OWNER_RELAY_LIMITS[limitsAudienceFor(issued ?? args.audience)];
    const limit = args.testAccount
      ? GATEWAY_TEST_ACCOUNT_MINTS_PER_HOUR
      : scaledLimit(policy.mintsPerHour, args.throttled);
    const admissions = this.ctx.storage.sql
      .exec<CountRow>("SELECT COUNT(*) AS count FROM mint_admissions")
      .one().count;
    if (admissions >= limit) {
      const oldest = this.ctx.storage.sql
        .exec<OldestRow>(
          "SELECT MIN(admitted_at) AS oldest FROM mint_admissions",
        )
        .one().oldest;
      return {
        ok: false,
        refused: "rate_limited",
        resetAt: (oldest ?? now) + HOUR_MS,
      };
    }
    const admissionId = this.ctx.storage.sql
      .exec<{ id: number }>(
        "INSERT INTO mint_admissions (admitted_at) VALUES (?) RETURNING id",
        now,
      )
      .one().id;
    return { ok: true, admissionId };
  }

  /** `unavailable`: the exchange failed on our side, so it neither counts as a mint nor as a refused attempt. */
  async settleMint(args: { admissionId: number; issuedAudience?: string; unavailable?: boolean }): Promise<void> {
    if (args.issuedAudience === undefined && args.unavailable) {
      this.ctx.storage.sql.exec("DELETE FROM mint_admissions WHERE id = ?", args.admissionId);
      return;
    }
    if (args.issuedAudience === undefined) {
      this.ctx.storage.sql.exec("DELETE FROM mint_admissions WHERE id = ?", args.admissionId);
      this.ctx.storage.sql.exec("INSERT INTO mint_refusals (refused_at) VALUES (?)", Date.now());
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO mint_audience (singleton, audience, updated_at) VALUES (1, ?, ?)
       ON CONFLICT (singleton) DO UPDATE SET audience = excluded.audience, updated_at = excluded.updated_at`,
      args.issuedAudience,
      Date.now(),
    );
  }

}

/** Releases a stub received over RPC (a no-op for anything else, or one already released). */
const disposeRpcStub = (stub: unknown): void => {
  const symbol = (Symbol as { dispose?: symbol }).dispose;
  if (!symbol || !stub || (typeof stub !== "object" && typeof stub !== "function")) return;
  const dispose = (stub as unknown as Record<symbol, unknown>)[symbol];
  if (typeof dispose !== "function") return;
  try {
    dispose.call(stub);
  } catch {
    // Already released.
  }
};
