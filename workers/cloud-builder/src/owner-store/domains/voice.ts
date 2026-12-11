import { inlineViewsAsText } from "@stella/contracts/inline-views";
import { isPaidBillingPlan, PLAN_CATALOG } from "@stella/contracts/billing-plans";
import {
  DICTATION_TARIFF,
  MAPS_TARIFF,
  REALTIME_VOICE_TARIFF,
  TARIFF_VERSION,
  TTS_TARIFF,
  usdToMicroCents,
  type CostEntry,
  type CostOutcome,
  type CostPlatform,
} from "@stella/contracts/billing-tariffs";
import { Deferred, Effect } from "effect";
import {
  GPT_LIVE_MODEL,
  VOICE_HISTORY_MAX_CHARS,
  VOICE_HISTORY_MAX_MESSAGES,
  VOICE_INSTRUCTIONS_MAX_CHARS,
  voiceTtsPlaylistPath,
  type VoiceHistoryMessage,
  type VoiceLease,
  type VoiceLeaseEvent,
  type VoiceSession,
} from "@stella/contracts/backend/voice";
import { DEFAULT_GPT_LIVE_VOICE } from "@stella/contracts/realtime-voice-catalog";
import { log } from "../../build-session/shared/keys.js";
import { estimateTtsUsage, resolveTtsVoice, TTS_MODEL, ttsProvider } from "../../voice/tts.js";
import { HLS_MANIFEST_FILE, synthesizeHls, type HlsManifest } from "../../voice/hls.js";
import { mintTtsTicket, ttsObjectKey, ttsOwnerPrefix } from "../../voice/ticket.js";
import { array, empty, literal, number, object, optional, string, type Parser } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDomain, OwnerPurgeMode } from "../registry.js";
import { billingAccess, billingPlan, receiptCharged, releaseSpend, reserveSpend, settleSpend } from "./billing.js";
import { cancelSpendExpiry, expireSpendAt, spendExpiryJobs } from "./spend-expiry.js";
import { costEnding, costEndingArgs, type CostEnding } from "../../billing/cost-ending.js";

const VOICE_SESSION_RATE = { count: 10, windowMs: 60_000 };
const LEASE_TTL_MS = 10_000;
const SESSION_MAX_MS = 5 * 60_000;
const IDLE_REAP_MS = 2 * 60_000;
const CLOSED_LEASE_RETENTION_MS = 24 * 60 * 60_000;
/** GPT-Live bills per second of session time, and a new WebRTC session bills 15 seconds up front. */
const ENVELOPE_MICRO_CENTS_PER_SECOND = Math.round(usdToMicroCents(REALTIME_VOICE_TARIFF.gptLiveUsdPerMinute) / 60);
const SESSION_CHARGE_CAP = (SESSION_MAX_MS / 1_000) * ENVELOPE_MICRO_CENTS_PER_SECOND;
const MIN_BILLED_SECONDS = REALTIME_VOICE_TARIFF.minimumBilledSeconds;
/** The least a session may be admitted with: the provider's up-front 15 seconds. */
const SESSION_MIN_CHARGE = MIN_BILLED_SECONDS * ENVELOPE_MICRO_CENTS_PER_SECOND;
const VOICE_RESERVATION_MS = SESSION_MAX_MS + 2 * IDLE_REAP_MS + 30 * 60_000;
/** How long a confirming client has, from call creation, to report the call connected (its own setup gives up after 25 s). */
const CONNECT_CONFIRM_WINDOW_MS = 30_000;
/**
 * Calls that never confirmed a connection and are Stella's cost, per owner per
 * hour. Past that, an unconfirmed call bills from creation like an older
 * client's, so withholding the confirmation can't make talking free.
 */
const FREE_UNCONFIRMED_PER_HOUR = 3;
const CALL_ATTEMPT_ID = /^[A-Za-z0-9-]{16,64}$/u;
const voiceSpendId = (leaseId: string) => `voice:${leaseId}`;

const OPENAI_LIVE_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
// Workers open an outbound WebSocket with fetch() and an Upgrade header on an
// https:// URL; fetch() refuses a wss:// URL outright ("Fetch API cannot load").
const liveAttachUrl = (sessionId: string): string =>
  `https://api.openai.com/v1/live/sessions/${encodeURIComponent(sessionId)}/attach`;

const TTS_RATE = { count: 20, windowMs: 60_000 };
const TTS_MAX_INPUT_CHARS = 8_000;

const TTS_TICKET_TTL_MS = 15 * 60_000;

const MUSE_DICTATION_MODEL = "muse-voice-transcribe-1.0";
const DICTATION_RATE = { count: 30, windowMs: 60_000 };
const MUSE_STT_USD_PER_SECOND = DICTATION_TARIFF.museUsdPerHour / 3_600;
const MUSE_MAX_SESSION_SECONDS = 60 * 60;
const MUSE_HOLD_SECONDS = 3 * 60;
const MUSE_RESERVATION_MS = (MUSE_MAX_SESSION_SECONDS + 15 * 60) * 1_000;
const PCM_BYTES_PER_SECOND = 16_000 * 2;
const DICTATION_SESSION_ID = /^muse_[0-9a-f-]{36}$/u;

export const VOICE_REAP_JOB = "voice.reap";
export const TTS_SYNTHESIZE_JOB = "tts.synthesize";
const ttsJobId = (id: string) => `tts:${id}`;

export const VOICE_MIGRATION = {
  id: "voice.1-init",
  statements: [
    `CREATE TABLE voice_leases (
       lease_id TEXT PRIMARY KEY,
       model TEXT NOT NULL,
       voice TEXT NOT NULL,
       session_config TEXT NOT NULL,
       status TEXT NOT NULL,
       call_id TEXT,
       call_started_at INTEGER,
       charged INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL,
       last_seen_at INTEGER NOT NULL,
       closed_at INTEGER,
       close_reason TEXT,
       hangup_pending INTEGER NOT NULL DEFAULT 0
     )`,
    `CREATE INDEX voice_leases_status ON voice_leases (status, last_seen_at)`,
    `CREATE TABLE tts_streams (
       id TEXT PRIMARY KEY,
       status TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE TABLE tts_daily (
       day TEXT PRIMARY KEY,
       chars INTEGER NOT NULL
     )`,
  ],
};

export const DICTATION_SESSIONS_MIGRATION = {
  id: "voice.2-dictation-sessions",
  statements: [
    `CREATE TABLE dictation_sessions (
       session_id TEXT PRIMARY KEY,
       allowed_bytes INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     )`,
  ],
};

export const VOICE_CALL_ATTEMPT_MIGRATION = {
  id: "voice.3-call-attempt",
  statements: ["ALTER TABLE voice_leases ADD COLUMN call_attempt TEXT"],
};

/**
 * `max_ms`: how long this session may run, set when it opens from what the
 * owner's allowance could hold (at most SESSION_MAX_MS). A paid account near
 * its limit gets a shorter session instead of a refusal. Null (leases
 * from before this column) means SESSION_MAX_MS.
 */
export const VOICE_LEASE_LIMIT_MIGRATION = {
  id: "voice.4-lease-limit",
  statements: ["ALTER TABLE voice_leases ADD COLUMN max_ms INTEGER"],
};

/**
 * `call_created_at`: when the provider call was bound to the lease.
 * `call_confirm`: null for a client that never confirms its connection (older
 * apps, and leases from before this column), whose call bills from creation;
 * otherwise `pending` until the client confirms the attempt connected, then
 * `confirmed`, or how an unconfirmed call was settled (`unconfirmed`, Stella's
 * cost; `unconfirmed_billed`, past the free allowance of failed connections).
 */
export const VOICE_CALL_CONFIRM_MIGRATION = {
  id: "voice.5-call-confirm",
  statements: [
    "ALTER TABLE voice_leases ADD COLUMN call_created_at INTEGER",
    "ALTER TABLE voice_leases ADD COLUMN call_confirm TEXT",
  ],
};

/** `platform`: which kind of app opened the call (desktop, phone, web), for its usage record. */
export const VOICE_LEASE_PLATFORM_MIGRATION = {
  id: "voice.6-lease-platform",
  statements: ["ALTER TABLE voice_leases ADD COLUMN platform TEXT"],
};

/**
 * One dictated recording can reach Stella twice: as the live stream and as the app's backup transcription of the
 * same audio (sent when the stream is slow to finish or ends without a final). The app names the recording with
 * an id it makes when the mic opens and sends with both. `transport` is `stream:<session>` or `backup:<session>`,
 * at most one of each per recording; each adds what it would charge, and the person pays once, at the larger
 * total. Rows are kept a day.
 */
export const DICTATION_RECORDINGS_MIGRATION = {
  id: "voice.7-dictation-recordings",
  statements: [
    `CREATE TABLE dictation_recordings (
       recording_id TEXT NOT NULL,
       transport TEXT NOT NULL,
       cost INTEGER NOT NULL,
       at INTEGER NOT NULL,
       PRIMARY KEY (recording_id, transport)
     )`,
    "CREATE INDEX dictation_recordings_at ON dictation_recordings(at)",
  ],
};

type LeaseRow = {
  lease_id: string;
  model: string;
  voice: string;
  session_config: string;
  status: string;
  call_id: string | null;
  call_started_at: number | null;
  charged: number;
  created_at: number;
  last_seen_at: number;
  closed_at: number | null;
  close_reason: string | null;
  hangup_pending: number;
  /** The one create-call attempt allowed to bind a provider call to this lease. */
  call_attempt: string | null;
  max_ms: number | null;
  call_created_at: number | null;
  call_confirm: "pending" | "confirmed" | "unconfirmed" | "unconfirmed_billed" | null;
  platform: CostPlatform | null;
};

const leaseMaxMs = (lease: Pick<LeaseRow, "max_ms">): number =>
  Math.min(SESSION_MAX_MS, lease.max_ms ?? SESSION_MAX_MS);
const leaseDeadline = (lease: Pick<LeaseRow, "created_at" | "max_ms">): number => lease.created_at + leaseMaxMs(lease);
/** Why a session ended at its deadline: its own allowance-bounded length, or the usual cap. */
/** Who closed a live voice lease, from its close reason. */
const voiceEnding = (reason: string): CostEnding => {
  const code = reason.replace(/[^a-z0-9_]/g, "_").slice(0, 48) || "unknown";
  if (reason.startsWith("openai_")) return { endedBy: "provider", reason: code };
  switch (reason) {
    case "ended":
      return { endedBy: "user", reason: "hung_up" };
    case "superseded":
      return { endedBy: "user", reason: "new_call" };
    case "allowance_reached":
      return { endedBy: "limit", reason: code };
    case "idle":
    case "session_expired":
      return { endedBy: "stella", reason: code };
    default:
      // lost, expired, lease_expired, connect_unconfirmed: the app's connection went away or never came up.
      return { endedBy: "client", reason: code };
  }
};

const deadlineReason = (lease: Pick<LeaseRow, "max_ms">): string =>
  leaseMaxMs(lease) < SESSION_MAX_MS ? "allowance_reached" : "session_expired";

const secret = (env: Cloudflare.Env, name: string): string | null => {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

const readLease = (ctx: OwnerContext, leaseId: string): LeaseRow | null =>
  ctx.db.one<LeaseRow>("SELECT * FROM voice_leases WHERE lease_id = ?", leaseId);

/** GPT-Live takes one text part per message (`input_text`, `output_text` for the assistant) and caps the list at 128 messages and 8,192 tokens. */
const buildSessionInput = (history: VoiceHistoryMessage[]): unknown[] => {
  const kept: VoiceHistoryMessage[] = [];
  let chars = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index]!;
    // A reply's inline views go in as their names: their source would crowd out the history and could be read aloud.
    const text = (entry.role === "assistant" ? inlineViewsAsText(entry.text) : entry.text).trim();
    if (!text) continue;
    if (kept.length >= VOICE_HISTORY_MAX_MESSAGES || chars + text.length > VOICE_HISTORY_MAX_CHARS) break;
    chars += text.length;
    kept.push({ role: entry.role, text });
  }
  kept.reverse();
  return kept.map((entry) => ({
    type: "message",
    role: entry.role,
    content: [{ type: entry.role === "assistant" ? "output_text" : "input_text", text: entry.text }],
  }));
};

const closeLiveSession = async (env: Cloudflare.Env, sessionId: string): Promise<boolean> => {
  const apiKey = secret(env, "OPENAI_API_KEY");
  if (!apiKey) return false;
  let socket: WebSocket | null = null;
  try {
    const response = await fetch(liveAttachUrl(sessionId), {
      headers: { authorization: `Bearer ${apiKey}`, upgrade: "websocket" },
    });
    socket = response.webSocket;
    if (!socket) {
      await response.body?.cancel().catch(() => undefined);
      // A session that already ended can't be attached to: it is gone.
      const gone = response.status === 404 || response.status === 410;
      if (!gone) log("error", "voice_hangup_refused", { status: response.status });
      return gone;
    }
    socket.accept();
    const outcome = Deferred.makeUnsafe<boolean>();
    const settle = (value: boolean) => {
      Deferred.doneUnsafe(outcome, Effect.succeed(value));
    };
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        if ((JSON.parse(event.data) as { type?: unknown }).type === "session.closed") settle(true);
      } catch {
      }
    });
    socket.addEventListener("close", () => settle(true));
    socket.addEventListener("error", () => settle(false));
    const closed = Effect.runPromise(
      Deferred.await(outcome).pipe(
        Effect.timeoutOrElse({ duration: 10_000, orElse: () => Effect.succeed(false) }),
      ),
    );
    socket.send(JSON.stringify({ type: "session.close", event_id: `close_${sessionId}` }));
    return await closed;
  } catch (error) {
    log("error", "voice_hangup_failed", { message: error instanceof Error ? error.message : String(error) });
    return false;
  } finally {
    try {
      socket?.close();
    } catch {
    }
  }
};

const scheduleReap = (ctx: OwnerContext, at: number): void => {
  ctx.jobs.schedule(VOICE_REAP_JOB, at, null, { id: VOICE_REAP_JOB });
};

/** A provider call is billable from the moment it was delivered to the customer, never before. */
const deliveredCall = (lease: LeaseRow): boolean => lease.call_started_at !== null && lease.call_id !== null;

const voiceEnvelope = (lease: LeaseRow, until: number): number => {
  if (!deliveredCall(lease)) return 0;
  const seconds = Math.max(MIN_BILLED_SECONDS, Math.ceil(Math.max(0, until - lease.call_started_at!) / 1_000));
  // Never past what the session was admitted with (its max_ms was sized to the hold).
  const cap = Math.min(SESSION_CHARGE_CAP, Math.floor(leaseMaxMs(lease) / 1_000) * ENVELOPE_MICRO_CENTS_PER_SECOND);
  return Math.min(cap, seconds * ENVELOPE_MICRO_CENTS_PER_SECOND);
};

const chargeLease = (
  ctx: OwnerContext,
  lease: LeaseRow,
  input: { until: number; receipt: "final"; outcome: CostOutcome; ending?: CostEnding; release: boolean },
): number => {
  const residual = Math.max(0, voiceEnvelope(lease, input.until) - lease.charged);
  const id = `${voiceSpendId(lease.lease_id)}:${input.receipt}`;
  const { charged } = settleSpend(
    { ...ctx, now: Date.now() },
    {
      receiptId: id,
      chargeMicroCents: residual,
      reservationId: voiceSpendId(lease.lease_id),
      release: input.release,
      ...(deliveredCall(lease)
        ? {
            cost: {
              id,
              category: "voice",
              provider: "openai",
              sku: lease.model,
              quantity: { seconds: Math.max(0, Math.ceil((input.until - lease.call_started_at!) / 1_000)) },
              providerCostMicroCents: residual,
              basis: "estimated",
              outcome: input.outcome,
              ...costEnding({ ...input.ending, ...(lease.platform ? { platform: lease.platform } : {}) }),
              requestId: lease.lease_id,
              tariffVersion: TARIFF_VERSION,
            } satisfies CostEntry,
          }
        : {}),
    },
  );
  if (charged && residual > 0) {
    ctx.db.run("UPDATE voice_leases SET charged = charged + ? WHERE lease_id = ?", residual, lease.lease_id);
  }
  return charged ? residual : 0;
};

/** A provider call created for a lease that never received it: its up-front minimum is Stella's cost, not the customer's. */
const settleUndeliveredCall = (ctx: OwnerContext, lease: LeaseRow): void => {
  const id = `${voiceSpendId(lease.lease_id)}:undelivered`;
  settleSpend(
    { ...ctx, now: Date.now() },
    {
      receiptId: id,
      chargeMicroCents: 0,
      reservationId: voiceSpendId(lease.lease_id),
      release: true,
      cost: {
        id,
        category: "voice",
        provider: "openai",
        sku: lease.model,
        quantity: { seconds: MIN_BILLED_SECONDS },
        providerCostMicroCents: MIN_BILLED_SECONDS * ENVELOPE_MICRO_CENTS_PER_SECOND,
        basis: "estimated",
        outcome: "aborted",
        requestId: lease.lease_id,
        tariffVersion: TARIFF_VERSION,
      } satisfies CostEntry,
    },
  );
};

/**
 * A confirming client's call that closes before it confirmed a connection is
 * Stella's cost, up to FREE_UNCONFIRMED_PER_HOUR; past that it bills from the
 * call's creation. Returns the lease as it now bills.
 */
const settleUnconfirmedCall = (ctx: OwnerContext, lease: LeaseRow): LeaseRow => {
  if (lease.call_id === null || lease.call_confirm !== "pending") return lease;
  const now = Date.now();
  const recent =
    ctx.db.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM voice_leases WHERE call_confirm = 'unconfirmed' AND closed_at > ?",
      now - 60 * 60_000,
    )?.n ?? 0;
  const billed = recent >= FREE_UNCONFIRMED_PER_HOUR;
  const callStartedAt = billed ? (lease.call_created_at ?? now) : null;
  const callConfirm = billed ? "unconfirmed_billed" : "unconfirmed";
  ctx.db.run(
    "UPDATE voice_leases SET call_confirm = ?, call_started_at = ? WHERE lease_id = ? AND call_confirm = 'pending'",
    callConfirm,
    callStartedAt,
    lease.lease_id,
  );
  log("info", "voice_call_unconfirmed", { leaseId: lease.lease_id, billed, recent });
  return { ...lease, call_confirm: callConfirm, call_started_at: callStartedAt };
};

/**
 * Closes an open lease and settles what its delivered call owes. Its hold stays
 * until the provider call is gone unless `releaseHold`. Returns the provider
 * call still to hang up.
 */
const closeLeaseNow = (
  ctx: OwnerContext,
  leaseRow: LeaseRow,
  reason: string,
  closedAt: number,
  releaseHold = !leaseRow.call_id,
): string | null => {
  const lease = settleUnconfirmedCall(ctx, leaseRow);
  ctx.db.run(
    "UPDATE voice_leases SET status = 'closed', closed_at = ?, close_reason = ?, hangup_pending = ? WHERE lease_id = ? AND status = 'open'",
    Date.now(),
    reason,
    lease.call_id ? 1 : 0,
    lease.lease_id,
  );
  const outcome: CostOutcome = reason.startsWith("openai_") ? "failed" : reason === "ended" ? "succeeded" : "aborted";
  const residual = chargeLease(ctx, lease, {
    until: closedAt,
    receipt: "final",
    outcome,
    ending: voiceEnding(reason),
    release: releaseHold,
  });
  log("info", "voice_lease_closed", {
    leaseId: lease.lease_id,
    reason,
    chargedMicroCents: lease.charged + residual,
    hadCall: lease.call_id !== null,
    delivered: deliveredCall(lease),
  });
  return lease.call_id;
};

/**
 * Settles a closed lease once its provider call is confirmed gone (or given up
 * on). The customer's call was billed when the lease closed; any time the
 * provider call outlived that close is Stella's to absorb, never the customer's.
 */
const settleHangup = (ctx: OwnerContext, lease: LeaseRow, confirmedAt: number | null): void => {
  if (!deliveredCall(lease)) {
    settleUndeliveredCall(ctx, lease);
    return;
  }
  releaseSpend(ctx, voiceSpendId(lease.lease_id));
  if (confirmedAt !== null && lease.closed_at !== null) {
    log("info", "voice_hangup_late", {
      leaseId: lease.lease_id,
      secondsPastClose: Math.round((confirmedAt - lease.closed_at) / 1_000),
    });
  }
};

/** Hangs up a closed lease's provider call. One that isn't confirmed stays owed and the reaper retries it. */
const hangUp = async (ctx: OwnerContext, leaseId: string, callId: string): Promise<void> => {
  if (!(await closeLiveSession(ctx.env, callId))) {
    scheduleReap(ctx, Date.now() + 30_000);
    return;
  }
  const lease = readLease(ctx, leaseId);
  if (lease?.call_id !== callId || lease.hangup_pending !== 1) return;
  ctx.db.run("UPDATE voice_leases SET hangup_pending = 0 WHERE lease_id = ? AND call_id = ?", leaseId, callId);
  log("info", "voice_hangup_confirmed", { leaseId });
  settleHangup(ctx, lease, null);
};

const closeLease = async (ctx: OwnerContext, leaseId: string, reason: string, closedAt: number): Promise<void> => {
  const lease = readLease(ctx, leaseId);
  if (lease?.status !== "open") return;
  const callId = closeLeaseNow(ctx, lease, reason, closedAt);
  if (callId) await hangUp(ctx, lease.lease_id, callId);
};

const closedLease = (reason: string | null): VoiceLease => ({ directive: "closed", leaseExpiresAt: null, reason });

const openSession = async (
  ctx: OwnerContext,
  args: {
    instructions: string;
    history?: VoiceHistoryMessage[];
    voice?: string;
    model?: string;
  },
): Promise<VoiceSession> => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "voice.session", VOICE_SESSION_RATE, "Too many voice sessions. Try again in a minute.");
  // Live voice is a paid-plan feature (Free doesn't include it). A paid
  // session is sized to the allowance it can hold, below.
  const access = billingAccess(ctx);
  if (!isPaidBillingPlan(access.plan)) {
    throw new RpcError("FORBIDDEN", "Realtime voice needs a paid plan.", { reason: "capability_required" });
  }
  const outOfBudget = (message: string) =>
    new RpcError("FORBIDDEN", access.message || message, {
      reason: "usage_limit_reached",
      ...(access.retryAfterMs > 0 ? { retryAfterMs: access.retryAfterMs } : {}),
    });
  if (!access.allowed) throw outOfBudget("Your Stella usage limit is reached.");
  if (!secret(ctx.env, "OPENAI_API_KEY")) {
    throw new RpcError("UNAVAILABLE", "Voice sessions are not configured yet.", { retryable: false });
  }
  const instructions = args.instructions.trim();
  if (!instructions) throw new RpcError("BAD_REQUEST", "instructions is required.");
  const model = args.model?.trim() || GPT_LIVE_MODEL;
  const voice = args.voice?.trim() || DEFAULT_GPT_LIVE_VOICE;
  const sessionConfig = JSON.stringify({
    model,
    instructions,
    delegation: { type: "client" },
    input: buildSessionInput(args.history ?? []),
    audio: { output: { voice } },
    store: false,
  });

  // One synchronous step supersedes every open lease, stages this lease's hold
  // and inserts it: at most one lease is open, the newest start wins, and a
  // start that can't be afforded rolls back and leaves the running session be.
  // Superseded provider calls are hung up after the step.
  const now = Date.now();
  const leaseId = `voice_${crypto.randomUUID()}`;
  let maxMs = SESSION_MAX_MS;
  const start = (): Array<{ leaseId: string; callId: string }> => {
    const owed: Array<{ leaseId: string; callId: string }> = [];
    for (const open of ctx.db.all<LeaseRow>("SELECT * FROM voice_leases WHERE status = 'open'")) {
      // The superseded lease's hold makes room for this one's.
      const callId = closeLeaseNow(ctx, open, "superseded", now, true);
      if (callId) owed.push({ leaseId: open.lease_id, callId });
    }
    // Hold up to the full five minutes; with less allowance left, hold what
    // is there (at least the provider's 15 billed seconds) and end the session
    // when that is spent, rather than refusing a call the owner can afford.
    const hold = reserveSpend(
      { ...ctx, now },
      {
        id: voiceSpendId(leaseId),
        microCents: SESSION_CHARGE_CAP,
        minimumMicroCents: SESSION_MIN_CHARGE,
        expiresAt: now + VOICE_RESERVATION_MS,
        category: "voice",
      },
    );
    if (!hold.reserved) throw outOfBudget("Realtime voice needs more usage allowance than you have left.");
    maxMs = Math.min(
      SESSION_MAX_MS,
      Math.max(MIN_BILLED_SECONDS, Math.floor(hold.reservedMicroCents / ENVELOPE_MICRO_CENTS_PER_SECOND)) * 1_000,
    );
    ctx.db.run(
      `INSERT INTO voice_leases (lease_id, model, voice, session_config, status, created_at, last_seen_at, max_ms, platform)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      leaseId,
      model,
      voice,
      sessionConfig,
      now,
      now,
      maxMs,
      ctx.client?.platform ?? null,
    );
    return owed;
  };
  const owed = ctx.db.transaction ? ctx.db.transaction(start) : start();
  scheduleReap(ctx, now + IDLE_REAP_MS + 1_000);
  log("info", "voice_session_opened", { leaseId, model, superseded: owed.length, maxMs });
  await Promise.all(owed.map((call) => hangUp(ctx, call.leaseId, call.callId)));
  return { leaseId, model, voice, leaseExpiresAt: now + Math.min(LEASE_TTL_MS, maxMs) };
};

/** A confirming client's call that has had its whole window to connect and never confirmed it. */
const confirmOverdue = (lease: LeaseRow, now: number): boolean =>
  lease.call_confirm === "pending" && (lease.call_created_at ?? now) + CONNECT_CONFIRM_WINDOW_MS <= now;

const leaseEvent = async (
  ctx: OwnerContext,
  args: { leaseId: string; event: VoiceLeaseEvent; attempt?: string },
): Promise<VoiceLease> => {
  const lease = readLease(ctx, args.leaseId);
  if (!lease) return closedLease("unknown_session");
  if (lease.status !== "open") return closedLease(lease.close_reason);
  const deadline = leaseDeadline(lease);
  if (args.event !== "heartbeat" && args.event !== "connected") {
    await closeLease(ctx, lease.lease_id, args.event, Math.min(ctx.now, deadline));
    return closedLease(args.event);
  }
  const renewable = lease.last_seen_at + LEASE_TTL_MS;
  if (ctx.now >= deadline || ctx.now > renewable) {
    const reason = ctx.now >= deadline ? deadlineReason(lease) : "lease_expired";
    await closeLease(ctx, lease.lease_id, reason, Math.min(deadline, renewable));
    return closedLease(reason);
  }
  if (
    args.event === "connected" &&
    lease.call_confirm === "pending" &&
    lease.call_id !== null &&
    args.attempt !== undefined &&
    args.attempt === lease.call_attempt &&
    !confirmOverdue(lease, ctx.now)
  ) {
    // The attempt that created this call reports it connected: the call bills
    // from now, not from its creation.
    ctx.db.run(
      "UPDATE voice_leases SET call_confirm = 'confirmed', call_started_at = ? WHERE lease_id = ? AND call_confirm = 'pending' AND call_attempt = ?",
      ctx.now,
      lease.lease_id,
      args.attempt,
    );
    log("info", "voice_call_confirmed", { leaseId: lease.lease_id, afterMs: ctx.now - (lease.call_created_at ?? ctx.now) });
  } else if (confirmOverdue(lease, ctx.now)) {
    await closeLease(ctx, lease.lease_id, "connect_unconfirmed", ctx.now);
    return closedLease("connect_unconfirmed");
  }
  ctx.db.run("UPDATE voice_leases SET last_seen_at = ? WHERE lease_id = ?", ctx.now, lease.lease_id);
  return { directive: "continue", leaseExpiresAt: Math.min(ctx.now + LEASE_TTL_MS, deadline), reason: null };
};

const createCall = async (ctx: OwnerContext, raw: unknown): Promise<{ sdp: string }> => {
  const args = object({
    leaseId: string({ min: 1, max: 200 }),
    sdp: string({ min: 10, max: 1_000_000 }),
    attempt: optional(string({ max: 100 })),
  })(raw);
  if (args.attempt !== undefined && !CALL_ATTEMPT_ID.test(args.attempt)) {
    throw new RpcError("BAD_REQUEST", "attempt must be 16–64 letters, digits or dashes.");
  }
  const lease = readLease(ctx, args.leaseId);
  if (
    !lease ||
    lease.status !== "open" ||
    lease.call_attempt !== null ||
    lease.call_id !== null ||
    lease.call_started_at !== null
  ) {
    throw new RpcError("CONFLICT", "The realtime voice session is no longer available.");
  }
  const apiKey = secret(ctx.env, "OPENAI_API_KEY");
  if (!apiKey) throw new RpcError("UNAVAILABLE", "Voice sessions are not configured yet.", { retryable: false });
  // Only this attempt may bind a provider call to the lease. A client that
  // names its attempt confirms the connection with it, and billing starts at
  // that confirmation; an older client's call bills from its creation.
  const confirms = args.attempt !== undefined;
  const attempt = args.attempt ?? crypto.randomUUID();
  ctx.db.run(
    "UPDATE voice_leases SET call_attempt = ?, last_seen_at = ? WHERE lease_id = ? AND status = 'open' AND call_attempt IS NULL",
    attempt,
    Date.now(),
    lease.lease_id,
  );
  let response: Response;
  try {
    response = await fetch(OPENAI_LIVE_SESSIONS_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "x-client-request-id": lease.lease_id,
      },
      body: JSON.stringify({
        session: JSON.parse(lease.session_config) as unknown,
        transport: { type: "webrtc", sdp: args.sdp },
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    await closeLease(ctx, lease.lease_id, "openai_session_unreachable", Date.now());
    throw new RpcError("UNAVAILABLE", "Failed to create the live voice session.");
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    log("error", "voice_session_create_failed", { leaseId: lease.lease_id, status: response.status, detail: detail.slice(0, 500) });
    await closeLease(ctx, lease.lease_id, `openai_session_${response.status}`, Date.now());
    throw new RpcError("UNAVAILABLE", "Failed to create the live voice session.", { retryable: response.status >= 500 });
  }
  const created = await readLiveSession(response);
  const current = readLease(ctx, lease.lease_id);
  if (created && current?.status === "open" && current.call_attempt === attempt && current.call_id === null) {
    const createdAt = Date.now();
    ctx.db.run(
      `UPDATE voice_leases SET call_id = ?, call_created_at = ?, call_started_at = ?, call_confirm = ?, last_seen_at = ?
       WHERE lease_id = ? AND call_attempt = ?`,
      created.sessionId,
      createdAt,
      confirms ? null : createdAt,
      confirms ? "pending" : null,
      createdAt,
      lease.lease_id,
      attempt,
    );
    if (confirms) scheduleReap(ctx, createdAt + CONNECT_CONFIRM_WINDOW_MS + 1_000);
    log("info", "voice_session_created", { leaseId: lease.lease_id, confirms });
    return { sdp: created.sdp };
  }
  // No usable call reached the customer: the lease closed (superseded) while
  // the provider was creating it, or the provider's answer was unusable. A
  // created session is owed a hang-up, recorded before trying one so a failed
  // hang-up is retried by the reaper, and never a customer charge.
  if (current?.status === "open") closeLeaseNow(ctx, current, "openai_session_unbound", Date.now());
  if (created) {
    ctx.db.run(
      "UPDATE voice_leases SET call_id = ?, hangup_pending = 1 WHERE lease_id = ? AND call_id IS NULL",
      created.sessionId,
      lease.lease_id,
    );
    await hangUp(ctx, lease.lease_id, created.sessionId);
  }
  throw new RpcError("CONFLICT", "The live voice session is no longer available.");
};

const readLiveSession = async (response: Response): Promise<{ sessionId: string; sdp: string } | null> => {
  const body = (await response.json().catch(() => null)) as {
    session?: { id?: unknown };
    transport?: { sdp?: unknown };
  } | null;
  const sessionId = typeof body?.session?.id === "string" ? body.session.id.trim() : "";
  const sdp = typeof body?.transport?.sdp === "string" ? body.transport.sdp : "";
  if (!sessionId || !sdp || !/^[A-Za-z0-9._:-]{1,200}$/u.test(sessionId)) return null;
  return { sessionId, sdp };
};

const reap = async (ctx: OwnerContext): Promise<void> => {
  const now = Date.now();
  for (const lease of ctx.db.all<LeaseRow>("SELECT * FROM voice_leases WHERE status = 'open'")) {
    const deadline = leaseDeadline(lease);
    if (now - lease.last_seen_at > IDLE_REAP_MS) {
      await closeLease(ctx, lease.lease_id, "idle", Math.min(lease.last_seen_at + LEASE_TTL_MS, deadline));
    } else if (now >= deadline + IDLE_REAP_MS) {
      await closeLease(ctx, lease.lease_id, deadlineReason(lease), deadline);
    } else if (confirmOverdue(lease, now)) {
      await closeLease(ctx, lease.lease_id, "connect_unconfirmed", now);
    }
  }
  for (const lease of ctx.db.all<LeaseRow>("SELECT * FROM voice_leases WHERE hangup_pending = 1 AND call_id IS NOT NULL")) {
    if (await closeLiveSession(ctx.env, lease.call_id!)) {
      ctx.db.run("UPDATE voice_leases SET hangup_pending = 0 WHERE lease_id = ?", lease.lease_id);
      settleHangup(ctx, lease, Date.now());
    } else if (now - (lease.closed_at ?? now) > VOICE_RESERVATION_MS) {
      // Past the reservation window the provider session (at most
      // SESSION_MAX_MS long) is long over: settle once and stop retrying, or
      // the reaper would re-settle and re-dial the provider every minute forever.
      ctx.db.run("UPDATE voice_leases SET hangup_pending = 0 WHERE lease_id = ?", lease.lease_id);
      settleHangup(ctx, lease, Date.now());
      log("info", "voice_hangup_abandoned", { leaseId: lease.lease_id });
    }
  }
  ctx.db.run(
    "DELETE FROM voice_leases WHERE status = 'closed' AND hangup_pending = 0 AND closed_at < ?",
    now - CLOSED_LEASE_RETENTION_MS,
  );
  const oldestOpen = ctx.db.one<{ at: number | null }>(
    "SELECT MIN(last_seen_at) AS at FROM voice_leases WHERE status = 'open'",
  )?.at;
  const pendingHangup = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM voice_leases WHERE hangup_pending = 1")?.n ?? 0;
  const confirmDue = ctx.db.one<{ at: number | null }>(
    "SELECT MIN(call_created_at) AS at FROM voice_leases WHERE status = 'open' AND call_confirm = 'pending'",
  )?.at;
  if (typeof oldestOpen === "number") {
    const idleAt = oldestOpen + IDLE_REAP_MS + 1_000;
    const at = typeof confirmDue === "number" ? Math.min(idleAt, confirmDue + CONNECT_CONFIRM_WINDOW_MS + 1_000) : idleAt;
    scheduleReap(ctx, Math.max(now + 1_000, at));
  } else if (pendingHangup > 0) scheduleReap(ctx, now + 60_000);
};

const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);

type TtsVendor = "openrouter" | "openai";

const ttsVendor = (vendor: string | undefined): TtsVendor => (vendor === "openai" ? "openai" : "openrouter");

const TTS_RESERVATION_MS = 15 * 60_000;
const ttsSpendId = (id: string) => `tts:${id}`;

const ttsCostMicroCents = (vendor: TtsVendor, chars: number): number =>
  vendor === "openai"
    ? usdToMicroCents((chars / 1_000) * TTS_TARIFF.openAiMiniUsdPerThousandChars)
    : usdToMicroCents(estimateTtsUsage(chars, 0).estimatedUsd);

const admitTts = (ctx: OwnerContext, input: { id: string; chars: number; vendor: TtsVendor }): void => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "tts", TTS_RATE, "Too many read-aloud requests. Try again in a minute.");
  const day = utcDay(ctx.now);
  const limit = PLAN_CATALOG[billingPlan(ctx).plan].limits.readAloudCharsPerDay;
  const used = ctx.db.one<{ chars: number }>("SELECT chars FROM tts_daily WHERE day = ?", day)?.chars ?? 0;
  if (used + input.chars > limit) {
    const midnight = Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60_000;
    throw new RpcError("RATE_LIMITED", "You've reached today's read-aloud limit.", {
      reason: "tts_quota",
      retryAfterMs: Math.max(1_000, midnight - ctx.now),
    });
  }
  const hold = reserveSpend(ctx, {
    id: ttsSpendId(input.id),
    microCents: ttsCostMicroCents(input.vendor, input.chars),
    expiresAt: ctx.now + TTS_RESERVATION_MS,
    category: "tts",
  });
  if (!hold.reserved) {
    throw new RpcError("RATE_LIMITED", hold.message || "Your Stella budget is too low to read this aloud.", {
      reason: "usage_limit",
      ...(hold.retryAfterMs > 0 ? { retryAfterMs: hold.retryAfterMs } : {}),
    });
  }
  expireSpendAt(ctx, { id: ttsSpendId(input.id), category: "tts", provider: input.vendor, sku: ttsSku(input.vendor) }, ctx.now + TTS_RESERVATION_MS);
  ctx.db.run(
    `INSERT INTO tts_daily (day, chars) VALUES (?, ?)
     ON CONFLICT (day) DO UPDATE SET chars = chars + excluded.chars`,
    day,
    input.chars,
  );
  ctx.db.run("DELETE FROM tts_daily WHERE day < ?", day);
};

const ttsSku = (vendor: TtsVendor): string => (vendor === "openai" ? "gpt-4o-mini-tts" : TTS_MODEL);

const settleTts = (
  ctx: OwnerContext,
  input: {
    id: string;
    vendor: TtsVendor;
    chars: number;
    audioSeconds: number;
    outcome: CostOutcome;
  } & CostEnding,
): number => {
  const providerCost = input.chars > 0 ? ttsCostMicroCents(input.vendor, input.chars) : 0;
  // A read-aloud that failed on the provider's or Stella's side costs the listener nothing; one they (or their
  // app) stopped is charged for the text already sent.
  const failedOnUs = input.outcome === "failed" || input.endedBy === "provider" || input.endedBy === "stella";
  const charge = input.outcome === "succeeded" || !failedOnUs ? providerCost : 0;
  settleSpend(
    { ...ctx, now: Date.now() },
    {
      receiptId: ttsSpendId(input.id),
      chargeMicroCents: charge,
      reservationId: ttsSpendId(input.id),
      release: true,
      // A read-aloud that failed or was stopped before any audio still counts as an attempt (at zero cost).
      ...(input.chars > 0 || input.outcome !== "succeeded"
        ? {
            cost: {
              id: ttsSpendId(input.id),
              category: "tts",
              provider: input.vendor,
              sku: ttsSku(input.vendor),
              quantity: { chars: input.chars, audioSeconds: Math.round(input.audioSeconds) },
              providerCostMicroCents: providerCost,
              basis: "estimated",
              outcome: input.outcome,
              ...costEnding(input),
              tariffVersion: TARIFF_VERSION,
            } satisfies CostEntry,
          }
        : {}),
    },
  );
  cancelSpendExpiry(ctx, ttsSpendId(input.id));
  return charge;
};

export const ttsText = (text: string): string => text.trim().slice(0, TTS_MAX_INPUT_CHARS);

const prepareTts = async (
  ctx: OwnerContext,
  args: { text: string; voice?: string },
): Promise<{ ticket: string; playlistPath: string; expiresAt: number }> => {
  const text = ttsText(args.text);
  if (!text) throw new RpcError("BAD_REQUEST", "text is required.");
  if (!ctx.env.MEDIA || !ttsProvider(ctx.env)) {
    throw new RpcError("UNAVAILABLE", "Stella read-aloud is not configured yet.", { retryable: false });
  }
  const vendor = ttsProvider(ctx.env)!.provider;
  const ticket = await mintTtsTicket(ctx.ownerId, ctx.now + TTS_TICKET_TTL_MS);
  admitTts(ctx, { id: ticket.id, chars: text.length, vendor });
  await ctx.env.MEDIA.put(
    ttsObjectKey(ticket.ticket, HLS_MANIFEST_FILE),
    JSON.stringify({ segments: [], done: false, error: false } satisfies HlsManifest),
    { httpMetadata: { contentType: "application/json" } },
  );
  ctx.db.run("DELETE FROM tts_streams WHERE created_at < ?", ctx.now - TTS_TICKET_TTL_MS);
  ctx.db.run("INSERT INTO tts_streams (id, status, created_at) VALUES (?, 'synthesizing', ?)", ticket.id, ctx.now);
  ctx.jobs.schedule(
    TTS_SYNTHESIZE_JOB,
    ctx.now,
    { id: ticket.id, ticket: ticket.ticket, text, voice: resolveTtsVoice(args.voice), vendor },
    { id: ttsJobId(ticket.id) },
  );
  return { ticket: ticket.ticket, playlistPath: voiceTtsPlaylistPath(ticket.ticket), expiresAt: ticket.expiresAt };
};

const streamStatus = (ctx: OwnerContext, id: string): string | null =>
  ctx.db.one<{ status: string }>("SELECT status FROM tts_streams WHERE id = ?", id)?.status ?? null;

const synthesize = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const job = payload as { id: string; ticket: string; text: string; voice: string; vendor?: string };
  const vendor = ttsVendor(job.vendor);
  if (streamStatus(ctx, job.id) !== "synthesizing" || !ttsProvider(ctx.env) || !ctx.env.MEDIA) {
    ctx.db.run("UPDATE tts_streams SET status = 'error' WHERE id = ? AND status = 'synthesizing'", job.id);
    settleTts(ctx, {
      id: job.id,
      vendor,
      chars: 0,
      audioSeconds: 0,
      outcome: "cancelled",
      ...(streamStatus(ctx, job.id) === "synthesizing"
        ? { endedBy: "stella", reason: "not_configured" }
        : { endedBy: "user", reason: "listener_stopped" }),
      platform: "phone",
    });
    return;
  }
  const startedAt = Date.now();
  let usage: { sentChars: number; audioSeconds: number } = { sentChars: 0, audioSeconds: 0 };
  let status = "error";
  try {
    const result = await synthesizeHls({
      bucket: ctx.env.MEDIA,
      env: ctx.env,
      ticket: job.ticket,
      text: job.text,
      voice: job.voice,
      canceled: () => streamStatus(ctx, job.id) !== "synthesizing",
    });
    status = result.status;
    usage = { sentChars: result.sentChars, audioSeconds: result.audioSeconds };
    log("info", "tts_usage", {
      transport: "hls",
      status: result.status,
      segments: result.segments,
      queuedMs: startedAt - (ctx.db.one<{ at: number }>("SELECT created_at AS at FROM tts_streams WHERE id = ?", job.id)?.at ?? startedAt),
      firstSegmentMs: result.firstSegmentMs,
      requestChars: job.text.length,
      ...result.usage,
      durationMs: Date.now() - startedAt,
    });
  } finally {
    ctx.db.run("UPDATE tts_streams SET status = ? WHERE id = ? AND status = 'synthesizing'", status, job.id);
    settleTts(ctx, {
      id: job.id,
      vendor,
      chars: usage.sentChars,
      audioSeconds: usage.audioSeconds,
      outcome: status === "done" ? "succeeded" : status === "canceled" ? "cancelled" : "failed",
      ...(status === "done"
        ? { endedBy: "provider", reason: "completed" }
        : status === "canceled"
          ? { endedBy: "user", reason: "listener_stopped" }
          : { endedBy: "provider", reason: "provider_error" }),
      // Only the phone reads aloud through HLS.
      platform: "phone",
    });
  }
};

const museCost = (audioBytes: number): number =>
  usdToMicroCents((audioBytes / PCM_BYTES_PER_SECOND) * MUSE_STT_USD_PER_SECOND);
const museBytesFor = (microCents: number): number =>
  Math.min(
    MUSE_MAX_SESSION_SECONDS * PCM_BYTES_PER_SECOND,
    Math.floor((microCents / usdToMicroCents(MUSE_STT_USD_PER_SECOND)) * PCM_BYTES_PER_SECOND),
  );
const dictationSpendId = (sessionId: string) => `dictation:${sessionId}`;

const RECORDING_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RECORDING_RECEIPT_MS = 24 * 60 * 60_000;
const largestTransport = (ctx: OwnerContext, recordingId: string): number =>
  ctx.db.one<{ cost: number | null }>(
    "SELECT MAX(cost) AS cost FROM dictation_recordings WHERE recording_id = ?",
    recordingId,
  )?.cost ?? 0;

type RecordingTransport = "stream" | "backup";

/**
 * What a transport that transcribed a recording still owes for it, settling under `receiptId`: its charge less what
 * the recording's other transport already paid. A recording (the app's id for one press of the mic) has at most
 * one live stream and one backup transcription; over the two the person pays the larger once. A second stream or a
 * second backup under the same id is a different recording's work and pays in full. A retried settle gets what its
 * receipt was first charged, leaving the recording as it was.
 */
const chargeForRecording = (
  ctx: OwnerContext,
  recordingId: string | undefined,
  kind: RecordingTransport,
  sessionId: string,
  receiptId: string,
  charge: number,
): number => {
  const settled = receiptCharged(ctx, receiptId);
  if (settled !== null) return settled;
  if (!recordingId || charge <= 0) return charge;
  ctx.db.run("DELETE FROM dictation_recordings WHERE at < ?", ctx.now - RECORDING_RECEIPT_MS);
  const transport = `${kind}:${sessionId}`;
  const sameKind = ctx.db.one(
    "SELECT 1 AS taken FROM dictation_recordings WHERE recording_id = ? AND transport LIKE ? AND transport != ?",
    recordingId,
    `${kind}:%`,
    transport,
  );
  if (sameKind) return charge;
  const paid = largestTransport(ctx, recordingId);
  ctx.db.run(
    `INSERT INTO dictation_recordings (recording_id, transport, cost, at) VALUES (?, ?, ?, ?)
       ON CONFLICT (recording_id, transport) DO UPDATE SET cost = cost + excluded.cost, at = excluded.at`,
    recordingId,
    transport,
    charge,
    ctx.now,
  );
  return Math.max(0, largestTransport(ctx, recordingId) - paid);
};

const museExpiry = (sessionId: string) => ({
  id: dictationSpendId(sessionId),
  category: "dictation" as const,
  provider: "meta",
  sku: MUSE_DICTATION_MODEL,
});

const holdMuse = (ctx: OwnerContext, sessionId: string, audioBytes: number) => {
  const maxBytes = MUSE_MAX_SESSION_SECONDS * PCM_BYTES_PER_SECOND;
  const target = Math.min(maxBytes, audioBytes + MUSE_HOLD_SECONDS * PCM_BYTES_PER_SECOND);
  const floor = Math.min(maxBytes, audioBytes + PCM_BYTES_PER_SECOND);
  const created = ctx.db.one<{ created_at: number }>(
    "SELECT created_at FROM dictation_sessions WHERE session_id = ?",
    sessionId,
  )?.created_at ?? ctx.now;
  return reserveSpend(ctx, {
    id: dictationSpendId(sessionId),
    microCents: museCost(target),
    minimumMicroCents: museCost(floor),
    expiresAt: created + MUSE_RESERVATION_MS,
    category: "dictation",
  });
};

const prepareDictation = (ctx: OwnerContext, raw: unknown) => {
  const { sessionId } = object({ sessionId: string({ pattern: DICTATION_SESSION_ID }) })(raw);
  enforceOwnerRateLimit(ctx.db, ctx.now, "dictation", DICTATION_RATE, "Too many dictation sessions. Try again in a minute.");
  const hold = holdMuse(ctx, sessionId, 0);
  if (!hold.reserved) {
    throw new RpcError("FORBIDDEN", hold.message || "Your Stella usage allowance is too low to start dictation.", {
      reason: "usage_limit_reached",
    });
  }
  const allowed = hold.unlimited ? MUSE_MAX_SESSION_SECONDS * PCM_BYTES_PER_SECOND : museBytesFor(hold.reservedMicroCents);
  ctx.db.run(
    "INSERT OR REPLACE INTO dictation_sessions (session_id, allowed_bytes, created_at) VALUES (?, ?, ?)",
    sessionId,
    allowed,
    ctx.now,
  );
  expireSpendAt(ctx, museExpiry(sessionId), ctx.now + MUSE_RESERVATION_MS);
  return {
    sessionId,
    providerDeadlineAt: ctx.now + MUSE_MAX_SESSION_SECONDS * 1_000,
    maxAudioBytes: allowed,
  };
};

const extendDictation = (ctx: OwnerContext, raw: unknown) => {
  const { sessionId, audioBytes } = object({
    sessionId: string({ pattern: DICTATION_SESSION_ID }),
    audioBytes: number({ int: true, min: 0, max: MUSE_MAX_SESSION_SECONDS * PCM_BYTES_PER_SECOND }),
  })(raw);
  const session = ctx.db.one<{ allowed_bytes: number }>(
    "SELECT allowed_bytes FROM dictation_sessions WHERE session_id = ?",
    sessionId,
  );
  if (!session) return { maxAudioBytes: 0 };
  const hold = holdMuse(ctx, sessionId, audioBytes);
  if (!hold.reserved) return { maxAudioBytes: session.allowed_bytes };
  const allowed = hold.unlimited
    ? MUSE_MAX_SESSION_SECONDS * PCM_BYTES_PER_SECOND
    : Math.max(session.allowed_bytes, museBytesFor(hold.reservedMicroCents));
  ctx.db.run("UPDATE dictation_sessions SET allowed_bytes = ? WHERE session_id = ?", allowed, sessionId);
  return { maxAudioBytes: allowed };
};

const settleDictation = (ctx: OwnerContext, raw: unknown) => {
  const { sessionId, recordingId, audioBytes, success, outcome, ...ending } = object({
    sessionId: string({ pattern: DICTATION_SESSION_ID }),
    recordingId: optional(string({ pattern: RECORDING_ID })),
    audioBytes: number({ int: true, min: 0, max: MUSE_MAX_SESSION_SECONDS * PCM_BYTES_PER_SECOND }),
    success: optional(literal(true, false)),
    outcome: optional(literal("succeeded", "failed", "aborted", "cancelled")),
    ...costEndingArgs,
  })(raw);
  const costMicroCents = museCost(audioBytes);
  const finalOutcome = outcome ?? (success === false ? "failed" : "succeeded");
  // A transcript the person cancelled is theirs to pay for; one that failed on the provider's or Stella's side, or
  // that the app dropped because its own batch transcription won, costs them nothing.
  const owed = finalOutcome === "succeeded" || ending.endedBy === "user" || !ending.endedBy ? costMicroCents : 0;
  // A transcript the app also got from its backup transcription is paid for once.
  const id = dictationSpendId(sessionId);
  const charged =
    finalOutcome === "succeeded" ? chargeForRecording(ctx, recordingId, "stream", sessionId, id, owed) : owed;
  settleSpend(ctx, {
    receiptId: id,
    chargeMicroCents: charged,
    reservationId: id,
    release: true,
    // Sessions with no audio are mostly prewarmed sockets nobody used; one that failed on the provider's or
    // Stella's side before any audio is still a failed attempt, recorded at zero cost.
    ...(audioBytes > 0 || (finalOutcome === "failed" && (ending.endedBy === "provider" || ending.endedBy === "stella"))
      ? {
          cost: {
            id,
            category: "dictation",
            provider: "meta",
            sku: MUSE_DICTATION_MODEL,
            quantity: { audioSeconds: Math.round(audioBytes / PCM_BYTES_PER_SECOND) },
            providerCostMicroCents: costMicroCents,
            basis: "estimated",
            outcome: finalOutcome,
            ...costEnding(charged < owed ? { ...ending, reason: "recording_already_charged" } : ending),
            requestId: sessionId,
            tariffVersion: TARIFF_VERSION,
          } satisfies CostEntry,
        }
      : {}),
  });
  ctx.db.run("DELETE FROM dictation_sessions WHERE session_id = ?", sessionId);
  cancelSpendExpiry(ctx, id);
  return { costMicroCents: charged };
};

const DICTATION_CLIP_MAX_BYTES = 15 * 60 * PCM_BYTES_PER_SECOND;
const DICTATION_RESERVATION_MS = 10 * 60_000;
const CLIP_RESERVE_MARGIN = 1.25;
const clipFallbackCost = (audioBytes: number): number =>
  usdToMicroCents((audioBytes / PCM_BYTES_PER_SECOND) * DICTATION_TARIFF.openRouterFallbackUsdPerSecond);

const clipExpiry = (sessionId: string) => ({
  id: dictationSpendId(sessionId),
  category: "dictation" as const,
  provider: "openrouter",
  sku: "transcription",
});

const reserveDictationClip = (ctx: OwnerContext, raw: unknown) => {
  const { sessionId, audioBytes } = object({
    sessionId: string({ pattern: DICTATION_SESSION_ID }),
    audioBytes: number({ int: true, min: 1, max: DICTATION_CLIP_MAX_BYTES }),
  })(raw);
  enforceOwnerRateLimit(ctx.db, ctx.now, "dictation", DICTATION_RATE, "Too many dictation sessions. Try again in a minute.");
  const hold = reserveSpend(ctx, {
    id: dictationSpendId(sessionId),
    microCents: Math.ceil(clipFallbackCost(audioBytes) * CLIP_RESERVE_MARGIN),
    expiresAt: ctx.now + DICTATION_RESERVATION_MS,
    category: "dictation",
  });
  if (!hold.reserved) {
    throw new RpcError("FORBIDDEN", hold.message || "Your Stella usage allowance is too low for this recording.", {
      reason: "usage_limit_reached",
    });
  }
  expireSpendAt(ctx, clipExpiry(sessionId), ctx.now + DICTATION_RESERVATION_MS);
  return { sessionId };
};

const segmentArg = object({
  segment: number({ int: true, min: 0, max: 100 }),
  audioBytes: number({ int: true, min: 0, max: DICTATION_CLIP_MAX_BYTES }),
  costUsd: optional(number({ min: 0, max: 100 })),
  model: optional(string({ max: 200 })),
  outcome: optional(literal("succeeded", "failed", "aborted")),
});

type ClipSegment = ReturnType<typeof segmentArg>;

const chargeClipSegment = (
  ctx: OwnerContext,
  sessionId: string,
  input: ClipSegment,
  recordingId?: string,
): number => {
  const costMicroCents =
    input.costUsd !== undefined ? usdToMicroCents(input.costUsd) : clipFallbackCost(input.audioBytes);
  const id = `${dictationSpendId(sessionId)}:${input.segment}`;
  // A segment that failed, or that the app abandoned because the live transcript won, gave the person nothing:
  // its provider cost is recorded, but they pay only for a transcript they got, and once for a recording the live
  // stream also transcribed.
  const outcome = input.outcome ?? "succeeded";
  const owed = outcome === "succeeded" ? costMicroCents : 0;
  const charged = chargeForRecording(ctx, recordingId, "backup", sessionId, id, owed);
  const ending: CostEnding =
    outcome === "succeeded"
      ? { endedBy: "provider", reason: charged < owed ? "recording_already_charged" : "completed" }
      : outcome === "aborted"
        ? { endedBy: "client", reason: "client_cancelled" }
        : { endedBy: "provider", reason: "provider_error" };
  settleSpend(ctx, {
    receiptId: id,
    chargeMicroCents: charged,
    reservationId: dictationSpendId(sessionId),
    cost: {
      id,
      category: "dictation",
      provider: "openrouter",
      sku: input.model ?? "transcription",
      quantity: { audioSeconds: Math.round(input.audioBytes / PCM_BYTES_PER_SECOND) },
      providerCostMicroCents: costMicroCents,
      basis: input.costUsd !== undefined ? "actual" : "estimated",
      outcome,
      ...costEnding(ending),
      attempt: 1,
      requestId: sessionId,
      tariffVersion: TARIFF_VERSION,
    },
  });
  return charged;
};

const settleDictationSegment = (ctx: OwnerContext, raw: unknown) => {
  const { sessionId, recordingId, ...segment } = object({
    sessionId: string({ pattern: DICTATION_SESSION_ID }),
    recordingId: optional(string({ pattern: RECORDING_ID })),
    segment: number({ int: true, min: 0, max: 100 }),
    audioBytes: number({ int: true, min: 0, max: DICTATION_CLIP_MAX_BYTES }),
    costUsd: optional(number({ min: 0, max: 100 })),
    model: optional(string({ max: 200 })),
    outcome: optional(literal("succeeded", "failed", "aborted")),
  })(raw);
  return { costMicroCents: chargeClipSegment(ctx, sessionId, segment, recordingId) };
};

const finishDictationClip = (ctx: OwnerContext, raw: unknown) => {
  const { sessionId, recordingId, unsettled } = object({
    sessionId: string({ pattern: DICTATION_SESSION_ID }),
    recordingId: optional(string({ pattern: RECORDING_ID })),
    unsettled: optional(array(segmentArg, { max: 100 })),
  })(raw);
  for (const segment of unsettled ?? []) chargeClipSegment(ctx, sessionId, segment, recordingId);
  releaseSpend(ctx, dictationSpendId(sessionId));
  cancelSpendExpiry(ctx, dictationSpendId(sessionId));
  return { ok: true };
};

const MAPS_RATE = { count: 20, windowMs: 60_000 };
const MAPS_RESERVATION_MS = 5 * 60_000;
const mapsSpendId = (requestId: string) => `maps:${requestId}`;
const mapsCost = (places: number, routes: number): number =>
  usdToMicroCents(places * MAPS_TARIFF.placeTextSearchUsd + routes * MAPS_TARIFF.routeUsd);

const admitMaps = (ctx: OwnerContext, raw: unknown) => {
  const { requestId, places, route } = object({
    requestId: string({ min: 8, max: 64 }),
    places: number({ int: true, min: 0, max: MAPS_TARIFF.maxPlacesPerRequest }),
    route: literal(true, false),
  })(raw);
  enforceOwnerRateLimit(ctx.db, ctx.now, "maps", MAPS_RATE, "Too many map lookups. Try again in a minute.");
  const maxCost = mapsCost(places, route ? 1 : 0);
  const hold = reserveSpend(ctx, {
    id: mapsSpendId(requestId),
    microCents: maxCost,
    expiresAt: ctx.now + MAPS_RESERVATION_MS,
    category: "maps",
  });
  if (!hold.reserved) {
    throw new RpcError("FORBIDDEN", hold.message || "Your Stella budget is too low for this map.", {
      reason: "usage_limit_reached",
    });
  }
  expireSpendAt(
    ctx,
    { id: mapsSpendId(requestId), category: "maps", provider: "google", sku: "resolve" },
    ctx.now + MAPS_RESERVATION_MS,
  );
  return { reservedMicroCents: maxCost };
};

const settleMaps = (ctx: OwnerContext, raw: unknown) => {
  const { requestId, placeCalls, routeCalls, outcome } = object({
    requestId: string({ min: 8, max: 64 }),
    placeCalls: number({ int: true, min: 0, max: MAPS_TARIFF.maxPlacesPerRequest }),
    routeCalls: number({ int: true, min: 0, max: 1 }),
    outcome: literal("succeeded", "failed", "aborted"),
  })(raw);
  const id = mapsSpendId(requestId);
  const lines = [
    { sku: "places_text_search", calls: placeCalls, cost: mapsCost(placeCalls, 0) },
    { sku: "directions", calls: routeCalls, cost: mapsCost(0, routeCalls) },
  ].filter((line) => line.calls > 0);
  for (const line of lines) {
    settleSpend(ctx, {
      receiptId: `${id}:${line.sku}`,
      chargeMicroCents: line.cost,
      reservationId: id,
      cost: {
        id: `${id}:${line.sku}`,
        category: "maps",
        provider: "google",
        sku: line.sku,
        quantity: { requests: line.calls },
        providerCostMicroCents: line.cost,
        basis: "estimated",
        outcome,
        requestId,
        tariffVersion: TARIFF_VERSION,
      },
    });
  }
  releaseSpend(ctx, id);
  cancelSpendExpiry(ctx, id);
  return { costMicroCents: mapsCost(placeCalls, routeCalls) };
};

const purgeVoice = async (ctx: OwnerContext, mode: OwnerPurgeMode): Promise<{ pending: boolean }> => {
  const calls = ctx.db.all<{ call_id: string }>(
    "SELECT call_id FROM voice_leases WHERE call_id IS NOT NULL AND (status = 'open' OR hangup_pending = 1)",
  );
  ctx.db.run("DELETE FROM voice_leases");
  for (const { id } of ctx.db.all<{ id: string }>("SELECT id FROM tts_streams")) ctx.jobs.cancel(ttsJobId(id));
  ctx.db.run("DELETE FROM tts_streams");
  if (mode === "delete") ctx.db.run("DELETE FROM tts_daily");
  ctx.db.run("DELETE FROM dictation_sessions");
  ctx.jobs.cancel(VOICE_REAP_JOB);
  await Promise.all(calls.map(({ call_id }) => closeLiveSession(ctx.env, call_id)));
  const bucket = ctx.env.MEDIA;
  if (!bucket) return { pending: false };
  const listed = await bucket.list({ prefix: await ttsOwnerPrefix(ctx.ownerId), limit: 1_000 });
  if (listed.objects.length > 0) await bucket.delete(listed.objects.map((object) => object.key));
  return { pending: listed.truncated };
};

const historyArg: Parser<VoiceHistoryMessage> = object({
  role: literal("developer", "user", "assistant"),
  text: string({ min: 1, max: VOICE_HISTORY_MAX_CHARS }),
});

export const voiceDomain = {
  name: "voice",
  migrations: [
    VOICE_MIGRATION,
    DICTATION_SESSIONS_MIGRATION,
    VOICE_CALL_ATTEMPT_MIGRATION,
    VOICE_LEASE_LIMIT_MIGRATION,
    VOICE_CALL_CONFIRM_MIGRATION,
    VOICE_LEASE_PLATFORM_MIGRATION,
    DICTATION_RECORDINGS_MIGRATION,
  ],
  calls: {
    "voice.session": {
      scope: "owner",
      parse: object({
        instructions: string({ min: 1, max: VOICE_INSTRUCTIONS_MAX_CHARS }),
        history: optional(array(historyArg, { max: VOICE_HISTORY_MAX_MESSAGES })),
        voice: optional(string({ max: 100 })),
        model: optional(string({ max: 100 })),
      }),
      handler: openSession,
    },
    "voice.lease": {
      scope: "owner",
      parse: object({
        leaseId: string({ min: 1, max: 200 }),
        event: literal("heartbeat", "connected", "ended", "expired", "lost"),
        attempt: optional(string({ max: 100 })),
      }),
      handler: leaseEvent,
    },
    "tts.prepare": {
      scope: "owner",
      parse: object({ text: string({ min: 1, max: 100_000 }), voice: optional(string({ max: 100 })) }),
      handler: prepareTts,
    },
    "dictation.realtimeConfig": {
      scope: "global",
      parse: empty(),
      handler: (ctx) => {
        const relayOrigin = ctx.env.CLOUD_BUILDER_PUBLIC_URL?.trim().replace(/\/+$/u, "");
        if (!relayOrigin) throw new RpcError("UNAVAILABLE", "Muse dictation is not configured.", { retryable: false });
        // recordingIds: the relay's start frame takes the app's recording id (older relays refuse it).
        return { relayOrigin, modelId: MUSE_DICTATION_MODEL, recordingIds: true };
      },
    },
  },
  internal: {
    "voice.sdp": createCall,
    "tts.admit": (ctx, raw) => {
      const { chars, vendor } = object({
        chars: number({ int: true, min: 1, max: TTS_MAX_INPUT_CHARS }),
        vendor: optional(literal("fal", "openrouter", "openai")),
      })(raw);
      const id = crypto.randomUUID();
      admitTts(ctx, { id, chars, vendor: ttsVendor(vendor) });
      return { ok: true, id };
    },
    "tts.settle": (ctx, raw) => {
      const { vendor, pcmBytes, ...input } = object({
        id: string({ min: 1, max: 64 }),
        vendor: literal("fal", "openrouter", "openai"),
        chars: number({ int: true, min: 0, max: TTS_MAX_INPUT_CHARS }),
        pcmBytes: number({ int: true, min: 0, max: 1_000_000_000 }),
        outcome: literal("succeeded", "failed", "aborted"),
        ...costEndingArgs,
      })(raw);
      return {
        chargedMicroCents: settleTts(ctx, { ...input, vendor: ttsVendor(vendor), audioSeconds: pcmBytes / 48_000 }),
      };
    },
    "tts.cancel": (ctx, raw) => {
      const { id } = object({ id: string({ min: 1, max: 64 }) })(raw);
      ctx.db.run("UPDATE tts_streams SET status = 'canceled' WHERE id = ? AND status = 'synthesizing'", id);
      return { ok: true };
    },
    "dictation.prepare": prepareDictation,
    "dictation.extend": extendDictation,
    "dictation.settle": settleDictation,
    "dictation.reserveClip": reserveDictationClip,
    "dictation.settleSegment": settleDictationSegment,
    "dictation.releaseClip": finishDictationClip,
    "maps.admit": admitMaps,
    "maps.settle": settleMaps,
  },
  jobs: {
    [VOICE_REAP_JOB]: { run: (ctx: OwnerContext) => reap(ctx) },
    [TTS_SYNTHESIZE_JOB]: { run: synthesize, maxAttempts: 1 },
    ...spendExpiryJobs,
  },
  purge: purgeVoice,
} satisfies OwnerDomain;
