import {
  GATEWAY_NETWORK_POLICY,
  type GatewayErrorCode,
  type IdentityLevel,
  type NetworkClass,
} from "@stella/contracts/gateway/api";
import {
  OWNER_ENFORCEMENT_STATUSES,
  type BillingControlResult,
  type OwnerEnforcementState,
  type SessionAdmissionResponse,
  type SessionCapabilityRequest,
  type GatewayOwnerEnforcementRequest,
  type GatewayUsageEvent,
  type OwnerEnforcement,
  type OwnerEnforcementStatus,
} from "@stella/contracts/gateway/usage";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import { ownerModeEnabled } from "../../selfhost/owner-mode.js";
import { dollarsToMicroCents } from "@stella/model-catalog/pricing";
import { waitUntil } from "cloudflare:workers";
import { log } from "../../build-session/shared/keys.js";
import { readFreshPrimaryOrReplica, type D1Reader } from "../../d1-replica.js";
import { retryIdempotentD1 } from "../../patient-d1.js";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain, OwnerPurgeMode } from "../registry.js";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const RISK_WINDOWS = { "1h": HOUR_MS, "24h": DAY_MS } as const;
type RiskWindow = keyof typeof RISK_WINDOWS;
const DISTINCT_VALUE_LIMIT = 32;
const RISK_ENFORCEMENT_MS = DAY_MS;

const SYBIL_DEVICE_WINDOW_MS = 30 * DAY_MS;
const SYBIL_DEVICE_CHALLENGE_COUNT = 2;
const SYBIL_HOSTING_CHALLENGE_COUNT = 5;
export const SYBIL_SIGHTING_RETENTION_MS = SYBIL_DEVICE_WINDOW_MS;

export const OWNER_RISK_RETENTION_MS = 2 * DAY_MS;

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const ABUSE_PUSH_JOB = "abuse.pushEnforcement";
export const ABUSE_EXPIRE_JOB = "abuse.expire";
export const ABUSE_RISK_JOB = "abuse.recordRisk";

export const ABUSE_MIGRATION = {
  id: "abuse.1-init",
  statements: [
    `CREATE TABLE abuse_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       status TEXT NOT NULL,
       until_at INTEGER,
       reason TEXT NOT NULL,
       actor TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE risk_signals (
       span TEXT PRIMARY KEY,
       bucket INTEGER NOT NULL,
       requests INTEGER NOT NULL,
       charged INTEGER NOT NULL,
       mints INTEGER NOT NULL,
       hosting_requests INTEGER NOT NULL,
       failed_requests INTEGER NOT NULL,
       sybil_flags INTEGER NOT NULL,
       ip_hashes TEXT NOT NULL,
       conversation_ids TEXT NOT NULL,
       score INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE risk_score (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       score INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

type StateRow = {
  status: string;
  until_at: number | null;
  reason: string;
  actor: string;
  updated_at: number;
};

const readStateRow = (db: OwnerDbReader): StateRow | null =>
  db.one<StateRow>("SELECT status, until_at, reason, actor, updated_at FROM abuse_state WHERE id = 1");

const isStatus = (value: unknown): value is OwnerEnforcementStatus =>
  typeof value === "string" && (OWNER_ENFORCEMENT_STATUSES as readonly string[]).includes(value);

export const readEnforcement = (ctx: { db: OwnerDbReader; now: number }): OwnerEnforcementState => {
  const row = readStateRow(ctx.db);
  if (!row) return { enforcement: { status: "ok" }, updatedAt: null };
  if (!isStatus(row.status) || row.status === "ok" || (row.until_at !== null && row.until_at <= ctx.now)) {
    return { enforcement: { status: "ok" }, updatedAt: row.updated_at };
  }
  return {
    enforcement: {
      status: row.status,
      ...(row.until_at !== null ? { until: row.until_at } : {}),
      ...(row.reason.trim() ? { reason: row.reason } : {}),
    },
    updatedAt: row.updated_at,
  };
};

export const enforcementForSnapshot = (ctx: { db: OwnerDbReader; now: number }): OwnerEnforcement | undefined => {
  const { enforcement } = readEnforcement(ctx);
  return enforcement.status === "ok" ? undefined : enforcement;
};

export type SetEnforcementInput = {
  status: OwnerEnforcementStatus;
  until?: number;
  reason: string;
  actor: string;
};

export const setEnforcement = (ctx: OwnerContext, input: SetEnforcementInput): OwnerEnforcementState => {
  const reason = input.reason.trim();
  const actor = input.actor.trim();
  if (!isStatus(input.status) || !reason || !actor) {
    throw new RpcError("BAD_REQUEST", "status, reason and actor are required.");
  }
  if (input.until !== undefined && !Number.isFinite(input.until)) {
    throw new RpcError("BAD_REQUEST", "until must be a finite timestamp.");
  }
  const previous = readStateRow(ctx.db);
  const updatedAt = Math.max(ctx.now, (previous?.updated_at ?? 0) + 1);
  const until = input.status !== "ok" ? (input.until ?? null) : null;
  ctx.db.run(
    `INSERT INTO abuse_state (id, status, until_at, reason, actor, updated_at) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, until_at = excluded.until_at,
       reason = excluded.reason, actor = excluded.actor, updated_at = excluded.updated_at`,
    input.status,
    until,
    reason,
    actor,
    updatedAt,
  );
  log("info", "owner_enforcement_set", {
    ownerId: ctx.ownerId,
    from: previous?.status ?? "ok",
    to: input.status,
    actor,
    ...(until !== null ? { until } : {}),
  });
  ctx.jobs.schedule(ABUSE_PUSH_JOB, ctx.now, null, { id: ABUSE_PUSH_JOB });
  ctx.jobs.schedule(ABUSE_RISK_JOB, ctx.now, null, { id: ABUSE_RISK_JOB });
  if (until !== null) ctx.jobs.schedule(ABUSE_EXPIRE_JOB, until, null, { id: ABUSE_EXPIRE_JOB });
  else ctx.jobs.cancel(ABUSE_EXPIRE_JOB);
  return readEnforcement(ctx);
};

type GatewayEnforcementControl = {
  applyOwnerEnforcement(request: GatewayOwnerEnforcementRequest): Promise<void>;
};

const pushEnforcement = async (ctx: OwnerContext): Promise<void> => {
  const state = readEnforcement(ctx);
  if (state.updatedAt === null) return;
  const control = ctx.env.MODEL_GATEWAY_CONTROL as unknown as GatewayEnforcementControl | undefined;
  if (!control) throw new Error("MODEL_GATEWAY_CONTROL is not bound.");
  await control.applyOwnerEnforcement({
    ownerId: ctx.ownerId,
    enforcement: state.enforcement,
    updatedAt: state.updatedAt,
  });
  log("info", "owner_enforcement_pushed", {
    ownerId: ctx.ownerId,
    status: state.enforcement.status,
    updatedAt: state.updatedAt,
  });
};

const expireEnforcement = (ctx: OwnerContext): void => {
  const row = readStateRow(ctx.db);
  if (!row || row.status === "ok" || row.until_at === null) return;
  if (row.until_at > ctx.now) {
    ctx.jobs.schedule(ABUSE_EXPIRE_JOB, row.until_at, null, { id: ABUSE_EXPIRE_JOB });
    return;
  }
  setEnforcement(ctx, { status: "ok", reason: row.reason || "expired", actor: "system:expiry" });
};

type RiskDelta = {
  requests?: number;
  chargedMicroCents?: number;
  mints?: number;
  hostingRequests?: number;
  failedRequests?: number;
  sybilFlags?: number;
  ipHashes?: string[];
  conversationIds?: string[];
};

type RiskRow = {
  span: string;
  bucket: number;
  requests: number;
  charged: number;
  mints: number;
  hosting_requests: number;
  failed_requests: number;
  sybil_flags: number;
  ip_hashes: string;
  conversation_ids: string;
  score: number;
  updated_at: number;
};

const parseList = (raw: string): string[] => {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
};

const addDistinct = (values: string[], candidates: string[] | undefined): string[] => {
  const next = [...values];
  for (const candidate of candidates ?? []) {
    const value = candidate.trim();
    if (!value || next.includes(value) || next.length >= DISTINCT_VALUE_LIMIT) continue;
    next.push(value);
  }
  return next;
};

const count = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

const RISK_REQUESTS_PER_HOUR = 6_000;
const RISK_MINTS_PER_HOUR = 60;

const riskScore = (
  row: {
    requests: number;
    charged: number;
    mints: number;
    hostingRequests: number;
    distinctIps: number;
    failedRequests: number;
    sybilFlags: number;
  },
  window: RiskWindow,
): number => {
  const hours = window === "1h" ? 1 : 24;
  const hostingShare = row.requests > 0 ? row.hostingRequests / row.requests : 0;
  const failedShare = row.requests > 0 ? row.failedRequests / row.requests : 0;
  let score = 0;
  if (row.requests / hours > RISK_REQUESTS_PER_HOUR) score += 30;
  if (row.charged / hours > dollarsToMicroCents(2)) score += 30;
  if (row.mints / hours > RISK_MINTS_PER_HOUR) score += 20;
  if (hostingShare > 0.5) score += 20;
  if (window === "24h" && row.distinctIps > 5) score += 20;
  if (failedShare > 0.5) score += 10;
  score += Math.min(40, row.sybilFlags * 20);
  return Math.round(score);
};

const RISK_FLUSH_INTERVAL_MS = 60_000;

type RiskMemoryEntry = {
  bucket: number;
  requests: number;
  charged: number;
  mints: number;
  hostingRequests: number;
  failedRequests: number;
  sybilFlags: number;
  ipHashes: string[];
  conversationIds: string[];
  score: number;
  persistedAt: number;
};

export const recordRiskSignals = (ctx: OwnerContext, delta: RiskDelta, identityLevel: IdentityLevel): void => {
  let score = 0;
  for (const window of Object.keys(RISK_WINDOWS) as RiskWindow[]) {
    const bucket = Math.floor(ctx.now / RISK_WINDOWS[window]);
    const cacheKey = `risk-signal:${window}`;
    let cached = ctx.db.memory?.get(cacheKey) as RiskMemoryEntry | undefined;
    if (!cached || cached.bucket !== bucket) {
      const existing = ctx.db.one<RiskRow>("SELECT * FROM risk_signals WHERE span = ?", window);
      const current = existing && existing.bucket === bucket ? existing : null;
      cached = {
        bucket,
        requests: current?.requests ?? 0,
        charged: current?.charged ?? 0,
        mints: current?.mints ?? 0,
        hostingRequests: current?.hosting_requests ?? 0,
        failedRequests: current?.failed_requests ?? 0,
        sybilFlags: current?.sybil_flags ?? 0,
        ipHashes: current ? parseList(current.ip_hashes) : [],
        conversationIds: current ? parseList(current.conversation_ids) : [],
        score: current?.score ?? 0,
        persistedAt: current ? current.updated_at : 0,
      };
    }
    const prevScore = cached.score;
    const ipHashes = addDistinct(cached.ipHashes, delta.ipHashes);
    const conversationIds = addDistinct(cached.conversationIds, delta.conversationIds);
    const next: RiskMemoryEntry = {
      bucket,
      requests: cached.requests + count(delta.requests),
      charged: cached.charged + count(delta.chargedMicroCents),
      mints: cached.mints + count(delta.mints),
      hostingRequests: cached.hostingRequests + count(delta.hostingRequests),
      failedRequests: cached.failedRequests + count(delta.failedRequests),
      sybilFlags: cached.sybilFlags + count(delta.sybilFlags),
      ipHashes,
      conversationIds,
      score: 0,
      persistedAt: cached.persistedAt,
    };
    const windowScore = riskScore({ ...next, distinctIps: ipHashes.length }, window);
    next.score = windowScore;
    score = Math.max(score, windowScore);
    const mustPersist =
      !ctx.db.memory ||
      next.persistedAt === 0 ||
      ctx.now - next.persistedAt >= RISK_FLUSH_INTERVAL_MS ||
      windowScore !== prevScore ||
      count(delta.sybilFlags) > 0 ||
      windowScore >= 60;
    if (mustPersist) {
      ctx.db.run(
        `INSERT INTO risk_signals (span, bucket, requests, charged, mints, hosting_requests,
           failed_requests, sybil_flags, ip_hashes, conversation_ids, score, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (span) DO UPDATE SET
           bucket = excluded.bucket,
           requests = excluded.requests,
           charged = excluded.charged,
           mints = excluded.mints,
           hosting_requests = excluded.hosting_requests,
           failed_requests = excluded.failed_requests,
           sybil_flags = excluded.sybil_flags,
           ip_hashes = excluded.ip_hashes,
           conversation_ids = excluded.conversation_ids,
           score = excluded.score,
           updated_at = excluded.updated_at`,
        window,
        bucket,
        next.requests,
        next.charged,
        next.mints,
        next.hostingRequests,
        next.failedRequests,
        next.sybilFlags,
        JSON.stringify(ipHashes),
        JSON.stringify(conversationIds),
        windowScore,
        ctx.now,
      );
      next.persistedAt = ctx.now;
    }
    ctx.db.memory?.set(cacheKey, next);
  }
  const previousKey = "risk-score:value";
  let previous = ctx.db.memory?.get(previousKey) as number | undefined;
  if (previous === undefined) {
    previous = ctx.db.one<{ score: number }>("SELECT score FROM risk_score WHERE id = 1")?.score ?? 0;
    ctx.db.memory?.set(previousKey, previous);
  }
  if (previous !== score) {
    ctx.db.run(
      `INSERT INTO risk_score (id, score, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at`,
      score,
      ctx.now,
    );
    ctx.db.memory?.set(previousKey, score);
    ctx.jobs.schedule(ABUSE_RISK_JOB, ctx.now, null, { id: ABUSE_RISK_JOB });
  }
  const status = score >= 80 ? "throttled" : score >= 60 ? "challenged" : null;
  if (!status || identityLevel >= 3 || ownerModeEnabled(ctx.env)) return;
  const current = readEnforcement(ctx).enforcement.status;
  if (current === "suspended" || current === "throttled" || (current === "challenged" && status === "challenged")) {
    return;
  }
  setEnforcement(ctx, {
    status,
    until: ctx.now + RISK_ENFORCEMENT_MS,
    reason: `automated risk score ${score}`,
    actor: "risk",
  });
};

export const recordGatewayUsageRisk = (
  ctx: OwnerContext,
  events: GatewayUsageEvent[],
  identityLevel: IdentityLevel,
): void => {
  if (events.length === 0) return;
  const delta: Required<RiskDelta> = {
    requests: 0,
    chargedMicroCents: 0,
    mints: 0,
    hostingRequests: 0,
    failedRequests: 0,
    sybilFlags: 0,
    ipHashes: [],
    conversationIds: [],
  };
  for (const event of events) {
    delta.requests += 1;
    delta.chargedMicroCents += count(event.chargedMicroCents);
    if (event.networkClass === "hosting") delta.hostingRequests += 1;
    if (event.outcome === "failed") delta.failedRequests += 1;
    if (event.conversationId) delta.conversationIds.push(event.conversationId);
  }
  recordRiskSignals(ctx, delta, identityLevel);
};

const recordOwnerRisk = async (ctx: OwnerContext): Promise<void> => {
  const database = ctx.env.DB;
  if (!database) throw new Error("The DB binding is missing.");
  const score = ctx.db.one<{ score: number }>("SELECT score FROM risk_score WHERE id = 1")?.score ?? 0;
  await database
    .prepare(
      `INSERT INTO owner_risk (owner_id, score, status, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET score = excluded.score, status = excluded.status,
         updated_at = excluded.updated_at`,
    )
    .bind(ctx.ownerId, score, readEnforcement(ctx).enforcement.status, ctx.now)
    .run();
};

export const abuseState = (ctx: { db: OwnerDbReader; now: number }) => ({
  ...readEnforcement(ctx),
  score: ctx.db.one<{ score: number }>("SELECT score FROM risk_score WHERE id = 1")?.score ?? 0,
  riskSignals: ctx.db.all<RiskRow>("SELECT * FROM risk_signals").map((row) => ({
    window: row.span,
    requests: row.requests,
    chargedMicroCents: row.charged,
    mints: row.mints,
    hostingRequests: row.hosting_requests,
    distinctIps: parseList(row.ip_hashes).length,
    distinctConversations: parseList(row.conversation_ids).length,
    failedRequests: row.failed_requests,
    sybilFlags: row.sybil_flags,
    score: row.score,
    updatedAt: row.updated_at,
  })),
});

type SybilPressure =
  | { action: "ok" }
  | { action: "challenge"; reason: "device_key" | "hosting_network" };

type SybilKind = "device" | "hosting_ip";

/**
 * A replica's counts can miss sightings newer than its copy, which at worst skips one challenge; a copy this fresh
 * answers for the primary.
 */
const SYBIL_REPLICA_MAX_LAG_MS = 15 * 60_000;

/** Counts only, so a fresh read replica answers when the primary is stuck; it can miss a sighting or two from its lag. */
const evaluateSybilPressure = async (
  database: D1Database,
  readers: Cloudflare.Env["D1_REPLICA_READERS"] | undefined,
  input: {
    ownerId: string;
    deviceKeyHash: string;
    ipHash?: string;
    networkClass?: NetworkClass;
    identityLevel: IdentityLevel;
    now: number;
  },
): Promise<SybilPressure> => {
  if (input.identityLevel >= 2) return { action: "ok" };
  const query = (db: D1Reader, kind: SybilKind, key: string, windowMs: number, limit: number) =>
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM sybil_sightings
           WHERE kind = ? AND key_hash = ? AND owner_id <> ? AND last_seen_at >= ? LIMIT ?)`,
      )
      .bind(kind, key, input.ownerId, input.now - windowMs, limit);
  const checks: Array<{ check: "device" | "hosting"; statement: (db: D1Reader) => D1PreparedStatement }> = [];
  checks.push({
    check: "device",
    statement: (db) => query(db, "device", input.deviceKeyHash, SYBIL_DEVICE_WINDOW_MS, SYBIL_DEVICE_CHALLENGE_COUNT),
  });
  if (input.networkClass === "hosting" && input.ipHash) {
    const ipHash = input.ipHash;
    checks.push({
      check: "hosting",
      statement: (db) => query(db, "hosting_ip", ipHash, DAY_MS, SYBIL_HOSTING_CHALLENGE_COUNT),
    });
  }
  const statements = (db: D1Reader) => checks.map((entry) => entry.statement(db));
  const primary = retryIdempotentD1(async () => await database.batch<{ n: number }>(statements(database)));
  const results: D1Result<{ n: number }>[] = readers
    ? await readFreshPrimaryOrReplica(
        "sybil-pressure",
        { DB: database, D1_REPLICA_READERS: readers },
        SYBIL_REPLICA_MAX_LAG_MS,
        primary,
        statements,
        (replica) => replica as D1Result<{ n: number }>[],
      )
    : await primary;
  const owners = new Map(
    checks.map((entry, index) => [entry.check, Number(results[index]?.results[0]?.n ?? 0) + 1]),
  );
  if ((owners.get("device") ?? 0) >= SYBIL_DEVICE_CHALLENGE_COUNT) return { action: "challenge", reason: "device_key" };
  if ((owners.get("hosting") ?? 0) >= SYBIL_HOSTING_CHALLENGE_COUNT) {
    return { action: "challenge", reason: "hosting_network" };
  }
  return { action: "ok" };
};

const recordSightings = async (
  database: D1Database,
  input: { ownerId: string; deviceKeyHash: string; ipHash?: string; networkClass?: NetworkClass; identityLevel: IdentityLevel; now: number },
): Promise<void> => {
  if (input.identityLevel >= 2) return;
  const upsert = (kind: SybilKind, key: string) =>
    database
      .prepare(
        `INSERT INTO sybil_sightings (kind, key_hash, owner_id, last_seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(kind, key_hash, owner_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      )
      .bind(kind, key, input.ownerId, input.now);
  const statements = [upsert("device", input.deviceKeyHash)];
  if (input.networkClass === "hosting" && input.ipHash) statements.push(upsert("hosting_ip", input.ipHash));
  await database.batch(statements);
};

/** Nobody waits on a sighting, so it outlasts a long D1 pause. */
const SIGHTING_GIVE_UP_AFTER_MS = 60_000;

let loggedTurnstileOff = false;

const turnstileSecret = (env: Cloudflare.Env): string | undefined => {
  const values = env as unknown as Record<string, unknown>;
  const raw = values.TURNSTILE_SECRET_KEY;
  const stepUp = values.STELLA_TURNSTILE_STEP_UP;
  if (typeof stepUp !== "string" || stepUp.trim() !== "1") return undefined;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
};

const verifyTurnstile = async (secret: string, token: string | undefined): Promise<boolean> => {
  const response = token?.trim();
  if (!response) return false;
  try {
    const result = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret, response }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!result.ok) return false;
    const body = (await result.json()) as { success?: unknown };
    return body.success === true;
  } catch {
    return false;
  }
};

const refuse = (
  code: GatewayErrorCode | null,
  status: number,
): Extract<BillingControlResult<never>, { ok: false }> => ({
  ok: false,
  status,
  code,
  retryable: false,
});

const inClass = (classes: readonly NetworkClass[], networkClass: NetworkClass | undefined) =>
  networkClass !== undefined && classes.includes(networkClass);

export type SessionAdmissionInput = SessionCapabilityRequest & {
  paying: boolean;
  snapshot: OwnerSnapshot;
};

export const admitSession = async (
  ctx: OwnerContext,
  input: SessionAdmissionInput,
): Promise<BillingControlResult<SessionAdmissionResponse>> => {
  const { snapshot } = input;
  const enforcement = readEnforcement(ctx).enforcement;
  if (enforcement.status === "suspended") return refuse("owner_suspended", 403);
  if (snapshot.resetting) {
    return { ok: false, status: 503, code: "account_resetting", retryable: true };
  }
  if (!snapshot.writable) return refuse(null, 404);
  const identityLevel: IdentityLevel = input.paying
    ? 3
    : (Math.min(2, Math.max(1, snapshot.identityLevel)) as IdentityLevel);
  if (ownerModeEnabled(ctx.env)) {
    return { ok: true, body: { ownerGeneration: snapshot.ownerGeneration, identityLevel: 3 } };
  }
  const database = ctx.env.DB;
  if (!database) {
    log("error", "abuse_admission_unavailable", { message: "The DB binding is missing." });
    return { ok: false, status: null, code: null, retryable: true };
  }
  const now = ctx.now;
  const sighting = {
    ownerId: ctx.ownerId,
    deviceKeyHash: input.deviceKeyHash,
    ...(input.ipHash ? { ipHash: input.ipHash } : {}),
    ...(input.networkClass ? { networkClass: input.networkClass } : {}),
    identityLevel,
    now,
  };
  const sybil = await evaluateSybilPressure(database, ctx.env.D1_REPLICA_READERS, sighting);
  const secret = turnstileSecret(ctx.env);
  if (!secret && !loggedTurnstileOff) {
    loggedTurnstileOff = true;
    log("info", "turnstile_disabled", { message: "TURNSTILE_SECRET_KEY or STELLA_TURNSTILE_STEP_UP unset; challenges are skipped." });
  }
  const challengeRequired =
    enforcement.status === "challenged" ||
    (identityLevel < 3 && inClass(GATEWAY_NETWORK_POLICY.freeChallenged, input.networkClass)) ||
    sybil.action === "challenge";
  if (secret && challengeRequired && !(await verifyTurnstile(secret, input.turnstileToken))) {
    if (sybil.action !== "ok") recordRiskSignals(ctx, { sybilFlags: 1 }, identityLevel);
    log("info", "abuse_admission_refused", {
      ownerId: ctx.ownerId,
      code: "challenge_required",
      ...(sybil.action !== "ok" ? { reason: sybil.reason } : {}),
    });
    return refuse("challenge_required", 403);
  }
  // An upsert of when it was last seen, so it can be retried and can't count twice; the mint doesn't wait on it.
  waitUntil(
    retryIdempotentD1(() => recordSightings(database, sighting), SIGHTING_GIVE_UP_AFTER_MS).catch((error: unknown) =>
      log("info", "sybil_sighting_failed", { message: error instanceof Error ? error.message : String(error) }),
    ),
  );
  recordRiskSignals(ctx, { mints: 1, sybilFlags: sybil.action !== "ok" ? 1 : 0 }, identityLevel);
  log("info", "abuse_admission", {
    ownerId: ctx.ownerId,
    identityLevel,
    sybil: sybil.action === "ok" ? "ok" : sybil.reason,
  });
  return { ok: true, body: { ownerGeneration: snapshot.ownerGeneration, identityLevel } };
};

export const sweepAbuseTables = async (env: Cloudflare.Env, now = Date.now()): Promise<void> => {
  const database = env.DB;
  if (!database) throw new Error("The DB binding is missing.");
  await database.batch([
    database.prepare("DELETE FROM sybil_sightings WHERE last_seen_at < ?").bind(now - SYBIL_SIGHTING_RETENTION_MS),
    database
      .prepare("DELETE FROM owner_risk WHERE status = 'ok' AND updated_at < ?")
      .bind(now - OWNER_RISK_RETENTION_MS),
  ]);
};

const purgeAbuse = async (ctx: OwnerContext, mode: OwnerPurgeMode): Promise<{ pending: boolean }> => {
  if (mode !== "delete") return { pending: false };
  ctx.jobs.cancel(ABUSE_PUSH_JOB);
  ctx.jobs.cancel(ABUSE_EXPIRE_JOB);
  ctx.jobs.cancel(ABUSE_RISK_JOB);
  ctx.db.run("DELETE FROM abuse_state");
  ctx.db.run("DELETE FROM risk_signals");
  ctx.db.run("DELETE FROM risk_score");
  await ctx.env.DB?.prepare("DELETE FROM owner_risk WHERE owner_id = ?").bind(ctx.ownerId).run();
  return { pending: false };
};

export const abuseDomain = {
  name: "abuse",
  migrations: [ABUSE_MIGRATION],
  jobs: {
    [ABUSE_PUSH_JOB]: { run: pushEnforcement, maxAttempts: 50 },
    [ABUSE_EXPIRE_JOB]: { run: expireEnforcement },
    [ABUSE_RISK_JOB]: { run: recordOwnerRisk },
  },
  purge: purgeAbuse,
} satisfies OwnerDomain;
