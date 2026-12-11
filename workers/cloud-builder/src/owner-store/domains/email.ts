import {
  EMAIL_PUSH_KIND,
  type EmailCalls,
  type EmailPageState,
  type EmailPushData,
  type EmailRule,
  type EmailRuleKind,
} from "@stella/contracts/backend/email";
import {
  applyEmailPageUpdate,
  describeEmailPage,
  EMAIL_PAGE_SECTIONS,
  readEmailPage,
  type EmailPage,
  type EmailPageItem,
  type EmailPageUpdate,
} from "@stella/contracts/email-page";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import { emailFeatureOnFor } from "@stella/contracts/email-feature";
import { GoogleApiError, gmailFetcher, type Fetcher } from "../../integrations/google.js";
import {
  addressEntries,
  addressesIn,
  parseAddress,
  parseEnvelope,
  gmailCreateReplyDraft,
  gmailTrashDraftRevision,
  gmailFindSent,
  gmailGetDraft,
  gmailHistoryPage,
  gmailListMessageIds,
  gmailProfile,
  gmailReadMail,
  gmailReadThread,
  gmailSearch,
  gmailSendEnvelope,
  gmailSentPeople,
  gmailSetThreadInbox,
  gmailStopWatch,
  gmailWatch,
  GmailPageTokenRejected,
  historyIdAfter,
  sendIdentity,
  type GmailMail,
  type ReplyEnvelope,
  type SendIdentity,
} from "../../integrations/gmail-mail.js";
import {
  DECISION_INPUT_USD_PER_M,
  DecisionRefused,
  WAKE_THRESHOLD,
  checkWake,
  type SorterAccess,
  type WakeInput,
} from "../../integrations/email-sorter.js";
import { sha256Hex } from "../../hash.js";
import { ScheduledTurnError, type ScheduledTurnAdmission } from "../scheduled-turn.js";
import { boolean, empty, json, object } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { InternalDef, JobDef, OwnerContext, OwnerDbReader, OwnerDomain, OwnerViewContext } from "../registry.js";
import { readMainConversationId } from "./conversations.js";
import { livePushTokens, resolveCurrentDeviceId, sendPushTickets } from "./devices.js";
import {
  FAKE_GMAIL_DOMAIN,
  FAKE_GMAIL_MIGRATION,
  addFakeGmailInbox,
  fakeGmailEnabled,
  fakeGmailFetcher,
  fakeGmailInboxes,
  fakeGmailList,
  removeFakeGmailInbox,
} from "./fake-gmail.js";
import {
  forgetStellaGoogleAccountsForTest,
  stellaGmailTokens,
  stellaGoogleAccounts,
  stellaGoogleAvailable,
} from "./google-accounts.js";
import { hasMailWatches, offerMailEvent, ownerZone } from "./schedules.js";
import { ownerModeEnabled } from "../../selfhost/owner-mode.js";

const SYNC_JOB = "email.sync";
const TICK_JOB = "email.tick";
const READ_JOB = "email.read";
const WAKE_JOB = "email.wake";
const GATE_JOB = "email.gate";
const PUSH_JOB = "email.push";
const DRAFTS_JOB = "email.drafts";
/** Not cancelled by turning Email off: it is what stops the watches then. */
const WATCH_JOB = "email.watch";
const RETIRED_JOBS = ["email.summary", "email.summary:now", "email.note", "email.lead", "email.later"];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const TICK_LIVE_MS = 30 * MIN;
const TICK_POLL_MS = 3 * MIN;
const WATCH_RENEW_MS = DAY;
const MAX_PER_SYNC = 25;
const BACKFILL_MAX = 30;
const MAIL_RETENTION_MS = 14 * DAY;
const SNIPPET_CHARS = 320;
const WAKE_DEBOUNCE_MS = 20_000;
const HISTORY_PAGES_PER_RUN = 5;
const RESYNC_PAGES_PER_RUN = 3;
const RESYNC_QUERY = "newer_than:2d (in:inbox OR in:sent)";
const BACKFILL_QUERY = "in:inbox newer_than:1d";
const QUEUE_LEASE_MS = 5 * MIN;
const QUEUE_MAX_ATTEMPTS = 5;
const SYNC_RETRY_MS = MIN;
const GATE_LEASE_MS = 2 * MIN;
const GATE_FRESH_MS = 2 * HOUR;
const GATE_RETRY_MS = [MIN, 4 * MIN, 15 * MIN] as const;
const WAKE_RETRY_MS = [30_000, 2 * MIN, 8 * MIN, 30 * MIN] as const;
const PUSH_RETRY_MS = [30_000, 2 * MIN, 8 * MIN, 30 * MIN] as const;
const DRAFT_DELETE_ATTEMPTS = 3;
const DRAFT_TOMBSTONE_MS = 14 * DAY;
const SEND_LEASE_MS = 2 * MIN;
/** A try handed to Gmail that Gmail still doesn't show after this long is unknown; it is never sent again. */
const SEND_SETTLE_MS = 10 * MIN;
const SEND_KEEP_MS = 30 * DAY;
const QUEUE_PARK_MS = [30 * MIN, 2 * HOUR, 6 * HOUR] as const;
const QUEUE_KEEP_MS = 2 * DAY;
const DRAFT_DELETE_LEASE_MS = 5 * MIN;
const WATCH_LEASE_MS = 2 * MIN;
const GATE_HOLD_KEEP_MS = 2 * DAY;

const READ_HOURS = { free: [9], paid: [8, 13, 18] } as const;
const WAKES_PER_DAY = { free: 2, paid: 6 } as const;
const QUIET_FROM_HOUR = 22;
const QUIET_UNTIL_HOUR = 7;

const INBOX_THREADS_SHOWN = 120;
const BULK_FOLD = 3;
const THREAD_TEXT_CHARS = 14_000;
const MESSAGE_TEXT_CHARS = 5_000;
const SEARCH_PER_ACCOUNT = 15;
const SEARCH_SHOWN = 25;
const RULES_MAX = 60;

const CAPS = {
  free: { perDay: 40, usdPerMonth: 0.01 },
  paid: { perDay: 600, usdPerMonth: 2 },
} as const;
const OWN_KEY_PER_DAY = 600;
const OWN_KEY_RETRY_MS = HOUR;

export const EMAIL_MIGRATION = {
  id: "email.1-init",
  statements: [
    `CREATE TABLE email_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       enabled INTEGER NOT NULL,
       note TEXT NOT NULL DEFAULT '',
       corrections_since_note INTEGER NOT NULL DEFAULT 0,
       last_summary_at INTEGER,
       summary_day TEXT,
       summaries_today INTEGER NOT NULL DEFAULT 0,
       urgent_day TEXT,
       urgent_today INTEGER NOT NULL DEFAULT 0,
       month TEXT,
       month_sorted INTEGER NOT NULL DEFAULT 0,
       month_tokens INTEGER NOT NULL DEFAULT 0,
       month_line_usd REAL NOT NULL DEFAULT 0,
       sort_day TEXT,
       sorted_today INTEGER NOT NULL DEFAULT 0,
       plan TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE email_accounts (
       email TEXT PRIMARY KEY,
       history_id TEXT,
       watch_expires_at INTEGER,
       last_sync_at INTEGER,
       last_error TEXT,
       people_at INTEGER,
       created_at INTEGER NOT NULL
     )`,
    `CREATE TABLE email_items (
       item_id TEXT PRIMARY KEY,
       account TEXT NOT NULL,
       message_id TEXT NOT NULL,
       thread_id TEXT NOT NULL,
       from_name TEXT NOT NULL,
       from_address TEXT NOT NULL,
       subject TEXT NOT NULL,
       excerpt TEXT,
       bucket TEXT NOT NULL,
       first_bucket TEXT NOT NULL,
       urgent_p REAL NOT NULL DEFAULT 0,
       reason TEXT NOT NULL,
       rule_id TEXT,
       sorted_by TEXT NOT NULL,
       tokens INTEGER NOT NULL DEFAULT 0,
       received_at INTEGER NOT NULL,
       sorted_at INTEGER NOT NULL,
       state TEXT NOT NULL,
       line TEXT,
       corrected INTEGER NOT NULL DEFAULT 0,
       card_id TEXT,
       UNIQUE (account, message_id)
     )`,
    "CREATE INDEX email_items_by_state ON email_items (state, sorted_at)",
    `CREATE TABLE email_people (
       address TEXT PRIMARY KEY,
       sent_count INTEGER NOT NULL,
       last_at INTEGER NOT NULL
     )`,
    `CREATE TABLE email_rules (
       rule_id TEXT PRIMARY KEY,
       text TEXT NOT NULL,
       match_text TEXT NOT NULL,
       action TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       fired_count INTEGER NOT NULL DEFAULT 0,
       last_fired_at INTEGER
     )`,
    `CREATE TABLE email_senders (
       address TEXT PRIMARY KEY,
       bucket TEXT NOT NULL,
       corrections INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE email_corrections (
       correction_id INTEGER PRIMARY KEY AUTOINCREMENT,
       from_label TEXT NOT NULL,
       subject TEXT NOT NULL,
       was TEXT NOT NULL,
       now TEXT NOT NULL,
       at INTEGER NOT NULL
     )`,
  ],
};

export const EMAIL_DIGESTS_MIGRATION = {
  id: "email.2-digests",
  statements: [
    `CREATE TABLE email_briefings (
       digest_id TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       rule_text TEXT,
       item_ids TEXT
     )`,
    "CREATE INDEX email_briefings_by_time ON email_briefings (created_at)",
    "ALTER TABLE email_items ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
    "CREATE INDEX email_items_by_card ON email_items (card_id)",
    `INSERT OR IGNORE INTO email_briefings (digest_id, kind, created_at)
     SELECT card_id,
            CASE WHEN COUNT(*) > 1 OR SUM(state = 'summarized') > 0 THEN 'summary'
                 WHEN MAX(rule_id) IS NOT NULL THEN 'rule'
                 ELSE 'urgent' END,
            MAX(sorted_at)
       FROM email_items WHERE card_id IS NOT NULL GROUP BY card_id`,
  ],
};

export const EMAIL_BRIEF_MIGRATION = {
  id: "email.3-brief",
  statements: ["ALTER TABLE email_briefings ADD COLUMN brief TEXT"],
};

export const EMAIL_BRIEFINGS_MIGRATION = {
  id: "email.4-briefings",
  statements: [
    `CREATE TABLE IF NOT EXISTS email_briefings (
       digest_id TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       rule_text TEXT,
       item_ids TEXT,
       brief TEXT
     )`,
    "CREATE INDEX IF NOT EXISTS email_briefings_by_time ON email_briefings (created_at)",
    `INSERT OR IGNORE INTO email_briefings (digest_id, kind, created_at)
     SELECT card_id,
            CASE WHEN COUNT(*) > 1 OR SUM(state = 'summarized') > 0 THEN 'summary'
                 WHEN MAX(rule_id) IS NOT NULL THEN 'rule'
                 ELSE 'urgent' END,
            MAX(sorted_at)
       FROM email_items WHERE card_id IS NOT NULL GROUP BY card_id`,
  ],
};

export const EMAIL_OWN_KEY_MIGRATION = {
  id: "email.6-own-key",
  statements: [
    "ALTER TABLE email_state ADD COLUMN month_own_usd REAL NOT NULL DEFAULT 0",
    "ALTER TABLE email_state ADD COLUMN own_key_refused_at INTEGER",
    "ALTER TABLE email_state ADD COLUMN own_key_error TEXT",
  ],
};

export const EMAIL_TODAY_MIGRATION = {
  id: "email.5-today",
  statements: [
    `CREATE TABLE email_matters (
       matter_id TEXT PRIMARY KEY,
       briefing_id TEXT,
       announced_in TEXT,
       kind TEXT NOT NULL,
       tone TEXT NOT NULL,
       headline TEXT NOT NULL,
       wants TEXT NOT NULL,
       points TEXT,
       item_ids TEXT NOT NULL,
       thread_ids TEXT NOT NULL,
       account TEXT NOT NULL,
       from_name TEXT NOT NULL,
       from_address TEXT NOT NULL,
       subject TEXT NOT NULL,
       thread_id TEXT NOT NULL,
       message_id TEXT NOT NULL,
       received_at INTEGER NOT NULL,
       rule_text TEXT,
       prepared TEXT,
       later_at INTEGER NOT NULL,
       later_why TEXT,
       status TEXT NOT NULL,
       snooze_until INTEGER,
       returned_at INTEGER,
       settled_at INTEGER,
       settled_how TEXT,
       arrived_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE INDEX email_matters_by_status ON email_matters (status, arrived_at)",
    `CREATE TABLE email_log (
       log_id INTEGER PRIMARY KEY AUTOINCREMENT,
       at INTEGER NOT NULL,
       kind TEXT NOT NULL,
       who TEXT,
       subject TEXT,
       count INTEGER,
       until_at INTEGER,
       matter_id TEXT
     )`,
    "CREATE INDEX email_log_by_time ON email_log (at)",
    "ALTER TABLE email_items ADD COLUMN matter_id TEXT",
    "ALTER TABLE email_items ADD COLUMN unsubscribe TEXT",
    "ALTER TABLE email_items ADD COLUMN cleared INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE email_state ADD COLUMN today_lead TEXT",
    "ALTER TABLE email_state ADD COLUMN lead_ids TEXT",
    "ALTER TABLE email_state ADD COLUMN voice TEXT",
    "ALTER TABLE email_state ADD COLUMN last_fold_at INTEGER",
    "ALTER TABLE email_senders ADD COLUMN unsubscribed_at INTEGER",
    "ALTER TABLE email_briefings ADD COLUMN matter_ids TEXT",
  ],
};

export const EMAIL_STELLA_MIGRATION = {
  id: "email.7-stella",
  statements: [
    `CREATE TABLE email_mail (
       mail_id TEXT PRIMARY KEY,
       account TEXT NOT NULL,
       message_id TEXT NOT NULL,
       thread_id TEXT NOT NULL,
       direction TEXT NOT NULL,
       from_name TEXT NOT NULL,
       from_address TEXT NOT NULL,
       to_line TEXT NOT NULL,
       cc_line TEXT NOT NULL,
       subject TEXT NOT NULL,
       snippet TEXT NOT NULL,
       bulk INTEGER NOT NULL DEFAULT 0,
       attachments TEXT,
       received_at INTEGER NOT NULL,
       arrived_at INTEGER NOT NULL,
       urgent_p REAL,
       rule_id TEXT,
       woke INTEGER NOT NULL DEFAULT 0,
       read_at INTEGER,
       UNIQUE (account, message_id)
     )`,
    "CREATE INDEX email_mail_unread ON email_mail (read_at, received_at)",
    `CREATE TABLE email_page (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       json TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    "ALTER TABLE email_state ADD COLUMN next_read_at INTEGER",
    "ALTER TABLE email_state ADD COLUMN wake_day TEXT",
    "ALTER TABLE email_state ADD COLUMN wakes_today INTEGER NOT NULL DEFAULT 0",
  ],
};

export const EMAIL_TOLD_MIGRATION = {
  id: "email.8-told-digest",
  statements: ["ALTER TABLE email_state ADD COLUMN told_digest TEXT"],
};

// The first email digest's tables; its read-only stand-in domain is gone.
export const EMAIL_DROP_OLD_DIGEST_MIGRATION = {
  id: "email.9-drop-old-digest",
  statements: [
    "DROP TABLE IF EXISTS email_digests",
    "DROP TABLE IF EXISTS email_digest_state",
    "DROP TABLE IF EXISTS email_digest_seen",
  ],
};

export const EMAIL_RELIABILITY_MIGRATION = {
  id: "email.10-reliability",
  statements: [
    "ALTER TABLE email_state ADD COLUMN generation INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE email_state ADD COLUMN page_read_at INTEGER",
    "ALTER TABLE email_accounts ADD COLUMN history_page_token TEXT",
    "ALTER TABLE email_accounts ADD COLUMN resync_state TEXT",
    "ALTER TABLE email_accounts ADD COLUMN resync_baseline TEXT",
    "ALTER TABLE email_accounts ADD COLUMN resync_page_token TEXT",
    `CREATE TABLE email_sync_queue (
       account TEXT NOT NULL,
       message_id TEXT NOT NULL,
       source TEXT NOT NULL,
       discovered_at INTEGER NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0,
       lease_until INTEGER,
       PRIMARY KEY (account, message_id)
     )`,
    "CREATE INDEX email_sync_queue_order ON email_sync_queue (account, discovered_at)",
    "ALTER TABLE email_mail ADD COLUMN gate TEXT",
    "ALTER TABLE email_mail ADD COLUMN gate_attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE email_mail ADD COLUMN gate_next_at INTEGER",
    "ALTER TABLE email_mail ADD COLUMN wake_id TEXT",
    "CREATE INDEX email_mail_gate ON email_mail (gate, gate_next_at)",
    `CREATE TABLE email_gate_claims (
       account TEXT NOT NULL,
       message_id TEXT NOT NULL,
       est_tokens INTEGER NOT NULL,
       lease_until INTEGER NOT NULL,
       PRIMARY KEY (account, message_id)
     )`,
    `CREATE TABLE email_wakes (
       wake_id TEXT PRIMARY KEY,
       client_msg_id TEXT NOT NULL,
       rule_ids TEXT NOT NULL,
       wake_day TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0,
       next_at INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE TABLE email_push_outbox (
       push_id TEXT PRIMARY KEY,
       item_id TEXT NOT NULL,
       title TEXT NOT NULL,
       body TEXT NOT NULL,
       accepted TEXT NOT NULL DEFAULT '[]',
       state TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0,
       next_at INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE INDEX email_push_outbox_due ON email_push_outbox (state, next_at)",
    `CREATE TABLE email_draft_cleanup (
       account TEXT NOT NULL,
       draft_id TEXT NOT NULL,
       state TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (account, draft_id)
     )`,
    `CREATE TABLE email_drafts (
       account TEXT NOT NULL,
       draft_id TEXT NOT NULL,
       message_id TEXT NOT NULL,
       body_hash TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (account, draft_id)
     )`,
    `CREATE TABLE email_sends (
       intent_id TEXT PRIMARY KEY,
       account TEXT NOT NULL,
       message_id TEXT NOT NULL,
       draft_id TEXT,
       state TEXT NOT NULL,
       started_at INTEGER NOT NULL,
       finished_at INTEGER,
       sent_id TEXT
     )`,
  ],
};

/**
 * Round 4 follow-up. Replaces the full gate index with one over retry rows only; keeps send envelopes and their own
 * identity, durable gate holds, wake destinations and watch serialization. Upgrade reconciliation: a send left
 * mid-flight before this has no identity to check, so it becomes "unknown" (never retried blindly); a wake retried
 * before this kept no destination, so its mail waits for the next read; every account re-lists its recent mail once.
 */
export const EMAIL_SEND_ENVELOPE_MIGRATION = {
  id: "email.11-send-envelope",
  writerFloor: 1,
  statements: [
    "DROP INDEX IF EXISTS email_mail_gate",
    "CREATE INDEX IF NOT EXISTS email_mail_gate_retry ON email_mail (gate_next_at) WHERE gate = 'retry'",
    "ALTER TABLE email_sync_queue ADD COLUMN next_at INTEGER",
    "ALTER TABLE email_sync_queue ADD COLUMN parked INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE email_drafts ADD COLUMN envelope TEXT",
    "ALTER TABLE email_sends ADD COLUMN envelope TEXT",
    "ALTER TABLE email_sends ADD COLUMN claim TEXT",
    "ALTER TABLE email_sends ADD COLUMN dispatched_at INTEGER",
    "UPDATE email_sends SET state = 'unknown', finished_at = COALESCE(finished_at, started_at) WHERE state = 'sending'",
    `CREATE TABLE email_gate_holds (
       claim_id TEXT PRIMARY KEY,
       account TEXT NOT NULL,
       message_id TEXT NOT NULL,
       est_tokens INTEGER NOT NULL,
       payer TEXT NOT NULL,
       day TEXT NOT NULL,
       month TEXT NOT NULL,
       lease_until INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    "CREATE INDEX email_gate_holds_message ON email_gate_holds (account, message_id)",
    "ALTER TABLE email_wakes ADD COLUMN conversation_id TEXT",
    "ALTER TABLE email_wakes ADD COLUMN target_device_id TEXT",
    "ALTER TABLE email_wakes ADD COLUMN prompt TEXT",
    "ALTER TABLE email_wakes ADD COLUMN title TEXT",
    "ALTER TABLE email_wakes ADD COLUMN uncertain INTEGER NOT NULL DEFAULT 0",
    `UPDATE email_mail SET woke = CASE WHEN woke = 1 THEN 3 ELSE woke END, wake_id = NULL
      WHERE wake_id IN (SELECT wake_id FROM email_wakes WHERE attempts > 0)`,
    "DELETE FROM email_wakes WHERE attempts > 0",
    "ALTER TABLE email_draft_cleanup ADD COLUMN claim TEXT",
    `CREATE TABLE email_watches (
       account TEXT PRIMARY KEY,
       state TEXT NOT NULL,
       generation INTEGER NOT NULL,
       claim TEXT,
       lease_until INTEGER,
       updated_at INTEGER NOT NULL
     )`,
    `UPDATE email_accounts SET resync_state = 'needed', resync_baseline = NULL, resync_page_token = NULL,
       history_page_token = NULL WHERE resync_state IS NULL AND history_id IS NOT NULL`,
  ],
};

/**
 * Stella #64 final review. A send is keyed by what was approved (a saved draft by its id, a direct reply by its
 * envelope), not by the call's wording; older intents of the same draft are found by draft id. Settled intents keep
 * only their identity and thread, and the draft they sent can't be approved again. Older writers key sends by the
 * call's wording, would miss these intents and could send a draft twice, so the writer floor goes up.
 */
export const EMAIL_SEND_APPROVAL_MIGRATION = {
  id: "email.12-send-approval",
  writerFloor: 2,
  statements: [
    "CREATE INDEX IF NOT EXISTS email_sends_draft ON email_sends (account, draft_id)",
    `UPDATE email_sends SET envelope = CASE WHEN json_valid(envelope) THEN json_object(
       'threadId', COALESCE(json_extract(envelope, '$.envelope.threadId'), ''),
       'identity', json_extract(envelope, '$.identity')) END
     WHERE state IN ('sent', 'unknown') AND envelope IS NOT NULL`,
    `UPDATE email_drafts SET envelope = NULL, body_hash = 'spent'
     WHERE EXISTS (SELECT 1 FROM email_sends s WHERE s.account = email_drafts.account AND s.draft_id = email_drafts.draft_id
       AND s.state IN ('sent', 'unknown'))`,
  ],
};

/**
 * Round 4 write fences. Bootstrap is a durable per-generation marker instead of "no page and no mail yet", which
 * deleted a committed queue and reset cursors; owners whose page or mail exists are bootstrapped already. Own-key
 * decisions count against their own daily cap apart from Stella's. A wake marks a try in flight before it dispatches,
 * so a crash after dispatch is reconciled under the same key. A push records which attempt owns it.
 */
export const EMAIL_WRITE_FENCES_MIGRATION = {
  id: "email.13-write-fences",
  writerFloor: 1,
  statements: [
    "ALTER TABLE email_state ADD COLUMN bootstrapped_generation INTEGER",
    `UPDATE email_state SET bootstrapped_generation = generation
      WHERE EXISTS (SELECT 1 FROM email_page WHERE id = 1) OR EXISTS (SELECT 1 FROM email_mail)`,
    "ALTER TABLE email_state ADD COLUMN own_sort_day TEXT",
    "ALTER TABLE email_state ADD COLUMN own_sorted_today INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE email_wakes ADD COLUMN dispatching INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE email_push_outbox ADD COLUMN unknown TEXT NOT NULL DEFAULT '[]'",
  ],
};

/** The tick's retention delete finds only expired mail, and closing a wake finds only its own mail. */
export const EMAIL_SWEEP_INDEXES_MIGRATION = {
  id: "email.14-sweep-indexes",
  statements: [
    "CREATE INDEX IF NOT EXISTS email_mail_received ON email_mail (received_at)",
    "CREATE INDEX IF NOT EXISTS email_mail_wake ON email_mail (wake_id) WHERE wake_id IS NOT NULL",
  ],
};

type StateRow = {
  enabled: number;
  note: string;
  month: string | null;
  month_sorted: number;
  month_tokens: number;
  month_line_usd: number;
  sort_day: string | null;
  sorted_today: number;
  own_sort_day?: string | null;
  own_sorted_today?: number;
  plan: string | null;
  month_own_usd?: number;
  own_key_refused_at?: number | null;
  own_key_error?: string | null;
  next_read_at?: number | null;
  wake_day?: string | null;
  wakes_today?: number;
};

type AccountRow = {
  email: string;
  history_id: string | null;
  watch_expires_at: number | null;
  last_sync_at: number | null;
  last_error: string | null;
  people_at: number | null;
  history_page_token: string | null;
  resync_state: string | null;
  resync_baseline: string | null;
  resync_page_token: string | null;
};

type MailRow = {
  mail_id: string;
  account: string;
  message_id: string;
  thread_id: string;
  direction: "in" | "out";
  from_name: string;
  from_address: string;
  to_line: string;
  cc_line: string;
  subject: string;
  snippet: string;
  bulk: number;
  attachments: string | null;
  received_at: number;
  arrived_at: number;
  urgent_p: number | null;
  rule_id: string | null;
  woke: number;
  read_at: number | null;
  gate: string | null;
  gate_attempts: number;
  gate_next_at: number | null;
  wake_id: string | null;
};

type RuleRow = {
  rule_id: string;
  text: string;
  match_text: string;
  action: string;
  created_at: number;
  fired_count: number;
  last_fired_at: number | null;
};

type LiveAccount = { email: string; get: () => Promise<Fetcher> };

type Reader = { db: OwnerDbReader; env: unknown; now: number };

const stateOf = (db: OwnerDbReader): StateRow | null =>
  db.one<StateRow>(
    `SELECT enabled, note, month, month_sorted, month_tokens, month_line_usd, sort_day, sorted_today, own_sort_day,
            own_sorted_today, plan, month_own_usd, own_key_refused_at, own_key_error, next_read_at, wake_day, wakes_today
       FROM email_state WHERE id = 1`,
  );

const ensureState = (ctx: OwnerContext): void => {
  ctx.db.run("INSERT INTO email_state (id, enabled, updated_at) VALUES (1, 0, ?) ON CONFLICT (id) DO NOTHING", ctx.now);
};

const enabled = (db: OwnerDbReader): boolean => stateOf(db)?.enabled === 1;

/** Turning Email off or on bumps the generation; work admitted under an older one commits nothing. */
class StaleEmailRun extends Error {
  constructor() {
    super("Email was turned off or on again while this ran.");
    this.name = "StaleEmailRun";
  }
}

/** A watch that may want this message couldn't be offered it yet; the message stays queued and is offered again. */
class MailOfferUnsettled extends Error {
  constructor() {
    super("A Gmail watch could not be offered this message yet.");
    this.name = "MailOfferUnsettled";
  }
}

type Fence = { generation: number };

const generationOf = (db: OwnerDbReader): number =>
  db.one<{ generation: number }>("SELECT generation FROM email_state WHERE id = 1")?.generation ?? 0;

const admit = (db: OwnerDbReader): Fence | null => (enabled(db) ? { generation: generationOf(db) } : null);

const holds = (db: OwnerDbReader, fence: Fence): boolean => enabled(db) && generationOf(db) === fence.generation;

const hold = (ctx: { db: OwnerDbReader }, fence: Fence): void => {
  if (!holds(ctx.db, fence)) throw new StaleEmailRun();
};

const quietlyIfStale =
  <A extends unknown[]>(run: (ctx: OwnerContext, ...args: A) => Promise<void>) =>
  async (ctx: OwnerContext, ...args: A): Promise<void> => {
    try {
      await run(ctx, ...args);
    } catch (error) {
      if (!(error instanceof StaleEmailRun)) throw error;
      log("stale_run_dropped", { owner: ctx.ownerId.slice(0, 12) });
    }
  };

const env = (ctx: OwnerContext, name: string): string =>
  String((ctx.env as unknown as Record<string, unknown>)[name] ?? "").trim();

const pushTopic = (ctx: OwnerContext): string => env(ctx, "GMAIL_PUSH_TOPIC");

const gateSwitchedOff = (ctx: OwnerContext): boolean => env(ctx, "EMAIL_SORTING_DISABLED") === "1";

const zoneOf = (ctx: { db: OwnerDbReader }, snapshot?: OwnerSnapshot): string => {
  const zone = ownerZone(ctx.db) ?? snapshot?.timeZone ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
};

const localParts = (at: number, zone: string): { day: string; month: string; hour: number } => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, month: `${parts.year}-${parts.month}`, hour: Number(parts.hour) };
};

const zonedTime = (local: string, zone: string): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/u.exec(local.trim());
  if (!match) return null;
  const wall = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]));
  if (!Number.isFinite(wall)) return null;
  const offsetAt = (at: number): number => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(at)
        .map((part) => [part.type, part.value]),
    );
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute)) - Math.floor(at / MIN) * MIN;
  };
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
};

const clock = (at: number, zone: string, withDay: boolean): string => {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
      ...(withDay ? { weekday: "short", month: "short", day: "numeric" } : {}),
    }).format(at);
  } catch {
    return new Date(at).toISOString().slice(0, 16).replace("T", " ");
  }
};

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").slice(0, 300);

const log = (event: string, fields: Record<string, unknown> = {}): void => {
  console.log(JSON.stringify({ event: `email_${event}`, ...fields }));
};

const liveAccounts = async (ctx: OwnerContext): Promise<LiveAccount[]> => {
  const fake = fakeGmailInboxes(ctx);
  if (fake.length > 0) return fake.map((email) => ({ email, get: async () => fakeGmailFetcher(ctx.db, email, () => ctx.now) }));
  if (!stellaGoogleAvailable(ctx.env)) return [];
  const tokens = await stellaGmailTokens(ctx);
  return tokens.map((account) => ({
    email: account.email.toLowerCase(),
    get: async () => gmailFetcher(await account.accessToken()),
  }));
};

const composioGmailOnly = (db: OwnerDbReader): boolean =>
  Boolean(db.one("SELECT 1 AS present FROM integration_connections WHERE integration_id = 'gmail'"));

const planOf = (ctx: { db: OwnerDbReader }, snapshot?: OwnerSnapshot): "free" | "paid" =>
  (snapshot?.plan ?? stateOf(ctx.db)?.plan ?? "free") === "free" ? "free" : "paid";

const ownKeyRow = (db: OwnerDbReader): { status: string; updated_at: number } | null => {
  try {
    return db.one<{ status: string; updated_at: number }>(
      "SELECT status, updated_at FROM provider_credentials WHERE provider = 'openrouter'",
    );
  } catch {
    return null;
  }
};

const payerOf = (ctx: Reader): "stella" | "own_key" | "server" => {
  if (ownerModeEnabled(ctx.env)) return "server";
  const key = ownKeyRow(ctx.db);
  if (key?.status !== "ok") return "stella";
  const refusedAt = stateOf(ctx.db)?.own_key_refused_at ?? null;
  return refusedAt !== null && refusedAt >= key.updated_at && ctx.now - refusedAt < OWN_KEY_RETRY_MS ? "stella" : "own_key";
};

type Payer = "stella" | "own_key" | "server";

/** Which budget a decision is charged to: Stella's caps, or the owner's own key's daily count. */
const payerClass = (payer: Payer): "stella" | "own" => (payer === "stella" ? "stella" : "own");

/**
 * Decisions already under way hold their share of the caps, in their own payer's budget and periods (today's count,
 * this month's tokens), until they settle or their lease lapses; the decision being admitted counts too, so the cap
 * is never crossed by its own cost. Each payer's settled count is its own.
 */
const gateCapped = (ctx: Reader, plan: "free" | "paid", zone: string, at: number, prospectiveTokens: number): boolean => {
  const state = stateOf(ctx.db);
  const { month, day } = localParts(ctx.now, zone);
  const sameMonth = state?.month === month;
  const own = payerClass(payerOf(ctx)) === "own";
  const held = ctx.db.one<{ count: number; tokens: number }>(
    `SELECT COALESCE(SUM(CASE WHEN day = ? THEN 1 ELSE 0 END), 0) AS count,
            COALESCE(SUM(CASE WHEN month = ? THEN est_tokens ELSE 0 END), 0) AS tokens
       FROM email_gate_holds WHERE lease_until > ? AND (payer = 'stella') = ?`,
    day,
    month,
    at,
    own ? 0 : 1,
  ) ?? { count: 0, tokens: 0 };
  const costUsd = own
    ? 0
    : (((sameMonth ? state.month_tokens : 0) + held.tokens + prospectiveTokens) / 1_000_000) * DECISION_INPUT_USD_PER_M +
      (sameMonth ? state.month_line_usd : 0);
  const caps = own ? { perDay: OWN_KEY_PER_DAY, usdPerMonth: Number.POSITIVE_INFINITY } : CAPS[plan];
  const settledToday = own
    ? (state?.own_sort_day === day ? (state.own_sorted_today ?? 0) : 0)
    : (state?.sort_day === day ? state.sorted_today : 0);
  const today = settledToday + held.count + 1;
  return costUsd > caps.usdPerMonth || today > caps.perDay;
};

const ownKeyRefused = (ctx: OwnerContext, message: string): void => {
  ctx.db.run(
    "UPDATE email_state SET own_key_refused_at = ?, own_key_error = ?, updated_at = ? WHERE id = 1",
    ctx.now,
    message.slice(0, 300),
    ctx.now,
  );
  log("own_key_refused", { owner: ctx.ownerId.slice(0, 12), message: message.slice(0, 200) });
};

type GateHold = { claim_id: string; payer: Payer; day: string; month: string };

/** Charges one settled decision to the payer and period it was admitted under. */
const recordGate = (ctx: OwnerContext, hold: GateHold, inputTokens: number): void => {
  const { month, day } = hold;
  const own = payerClass(hold.payer) === "own";
  const tokens = own ? 0 : inputTokens;
  const ownUsd = own ? (inputTokens / 1_000_000) * DECISION_INPUT_USD_PER_M : 0;
  ctx.db.run(
    `UPDATE email_state SET
       month_sorted = CASE WHEN month = ? THEN month_sorted + 1 ELSE 1 END,
       month_tokens = CASE WHEN month = ? THEN month_tokens + ? ELSE ? END,
       month_line_usd = CASE WHEN month = ? THEN month_line_usd ELSE 0 END,
       month_own_usd = CASE WHEN month = ? THEN month_own_usd + ? ELSE ? END,
       month = ?,
       updated_at = ?
     WHERE id = 1 AND (month IS NULL OR month <= ?)`,
    month,
    month,
    tokens,
    tokens,
    month,
    month,
    ownUsd,
    ownUsd,
    month,
    ctx.now,
    month,
  );
  if (own) {
    ctx.db.run(
      `UPDATE email_state SET own_sorted_today = CASE WHEN own_sort_day = ? THEN own_sorted_today + 1 ELSE 1 END,
         own_sort_day = ?, updated_at = ?
        WHERE id = 1 AND (own_sort_day IS NULL OR own_sort_day <= ?)`,
      day,
      day,
      ctx.now,
      day,
    );
    return;
  }
  ctx.db.run(
    `UPDATE email_state SET sorted_today = CASE WHEN sort_day = ? THEN sorted_today + 1 ELSE 1 END, sort_day = ?, updated_at = ?
      WHERE id = 1 AND (sort_day IS NULL OR sort_day <= ?)`,
    day,
    day,
    ctx.now,
    day,
  );
};

/** Settles a hold by its own id, once: an older run can't settle, or charge for, a newer claim on the same message. */
const settleGateHold = (ctx: OwnerContext, hold: GateHold, inputTokens: number | null): void => {
  if (!ctx.db.one("SELECT 1 AS held FROM email_gate_holds WHERE claim_id = ?", hold.claim_id)) return;
  ctx.db.run("DELETE FROM email_gate_holds WHERE claim_id = ?", hold.claim_id);
  if (inputTokens !== null) recordGate(ctx, hold, inputTokens);
};

const accessOf = (ctx: OwnerContext, snapshot: OwnerSnapshot): SorterAccess => ({
  env: ctx.env,
  ownerId: ctx.ownerId,
  ownerGeneration: snapshot.ownerGeneration,
  execution: snapshot.execution,
  audience: snapshot.allowance.audience,
  budgetMicroCents: snapshot.allowance.budgetMicroCents,
  ...(payerOf(ctx) === "own_key"
    ? { ownKey: "openrouter" as const, onOwnKeyRefused: (message: string) => ownKeyRefused(ctx, message) }
    : {}),
});

const rulesOf = (db: OwnerDbReader): RuleRow[] =>
  db.all<RuleRow>(
    "SELECT rule_id, text, match_text, action, created_at, fired_count, last_fired_at FROM email_rules ORDER BY created_at",
  );

const kindOf = (action: string): EmailRuleKind => (action === "act" ? "act" : action === "ignore" ? "ignore" : "wake");

const toRule = (row: RuleRow): EmailRule => ({
  ruleId: row.rule_id,
  text: row.text,
  when: row.match_text,
  kind: kindOf(row.action),
  createdAt: row.created_at,
  firedCount: row.fired_count,
  ...(row.last_fired_at !== null ? { lastFiredAt: row.last_fired_at } : {}),
});

const ruleId = (): string => `r${crypto.randomUUID().replace(/-/gu, "").slice(0, 10)}`;

const rulesText = (db: OwnerDbReader): string => {
  const rules = rulesOf(db).map(toRule);
  const note = stateOf(db)?.note?.trim() ?? "";
  return [
    note ? `What matters to the user, in their words: ${note}` : "",
    rules.length > 0
      ? `The user's email rules:\n${rules.map((rule) => `- ${rule.ruleId} (${rule.kind}): "${rule.text}" — about: ${rule.when}`).join("\n")}`
      : "The user has no email rules yet.",
  ]
    .filter(Boolean)
    .join("\n");
};

const wroteTo = (db: OwnerDbReader, address: string): number =>
  db.one<{ sent_count: number }>("SELECT sent_count FROM email_people WHERE address = ?", address)?.sent_count ?? 0;

const notePeople = (ctx: OwnerContext, mail: GmailMail): void => {
  for (const address of [...addressesIn(mail.to), ...addressesIn(mail.cc)]) {
    ctx.db.run(
      `INSERT INTO email_people (address, sent_count, last_at) VALUES (?, 1, ?)
       ON CONFLICT (address) DO UPDATE SET sent_count = sent_count + 1, last_at = excluded.last_at`,
      address,
      mail.receivedAt,
    );
  }
};

type GateOutcome =
  | { state: "done"; urgentP: number; ruleId?: string }
  | { state: "off" | "skipped" | "capped" | "denied" | "retry" | "busy" };

const estimatedTokens = (input: WakeInput): number =>
  Math.ceil(
    (input.note.length + input.from.length + input.to.length + input.cc.length + input.subject.length + Math.min(input.text.length, 1_200)) / 4 +
      input.rules.reduce((sum, rule) => sum + rule.when.length / 4 + 8, 0),
  ) + 400;

/**
 * Claims the decision for this message and its share of the caps before calling out; one decision per message at a
 * time. The hold keeps its id, payer and budget period across Email off/on, and only that hold's own settlement
 * charges for it.
 */
const gateOne = async (
  ctx: OwnerContext,
  snapshot: OwnerSnapshot,
  zone: string,
  account: string,
  mail: GmailMail,
): Promise<GateOutcome> => {
  if (gateSwitchedOff(ctx)) return { state: "off" };
  const claimedAt = Date.now();
  ctx.db.run("DELETE FROM email_gate_holds WHERE lease_until <= ?", claimedAt - GATE_HOLD_KEEP_MS);
  if (
    ctx.db.one(
      "SELECT 1 AS held FROM email_gate_holds WHERE account = ? AND message_id = ? AND lease_until > ?",
      account,
      mail.id,
      claimedAt,
    )
  ) {
    return { state: "busy" };
  }
  const wakeRules = rulesOf(ctx.db).filter((rule) => kindOf(rule.action) !== "ignore");
  const input: WakeInput = {
    note: stateOf(ctx.db)?.note ?? "",
    account,
    from: mail.from,
    to: mail.to,
    cc: mail.cc,
    subject: mail.subject,
    receivedAt: mail.receivedAt,
    text: mail.text,
    bulk: mail.bulk,
    wroteToSender: wroteTo(ctx.db, mail.fromAddress),
    rules: wakeRules.map((rule) => ({ ruleId: rule.rule_id, when: rule.match_text })),
  };
  const estimate = estimatedTokens(input);
  if (gateCapped(ctx, planOf(ctx, snapshot), zone, claimedAt, estimate)) return { state: "capped" };
  const { day, month } = localParts(ctx.now, zone);
  const hold: GateHold = { claim_id: crypto.randomUUID(), payer: payerOf(ctx), day, month };
  ctx.db.run(
    `INSERT INTO email_gate_holds (claim_id, account, message_id, est_tokens, payer, day, month, lease_until, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    hold.claim_id,
    account,
    mail.id,
    estimate,
    hold.payer,
    day,
    month,
    claimedAt + GATE_LEASE_MS,
    claimedAt,
  );
  let inputTokens: number | null = null;
  try {
    const verdict = await checkWake(accessOf(ctx, snapshot), input);
    inputTokens = verdict.inputTokens;
    return { state: "done", urgentP: verdict.urgentP, ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}) };
  } catch (error) {
    if (error instanceof DecisionRefused) return { state: "denied" };
    log("gate_failed", { message: errorText(error) });
    return { state: "retry" };
  } finally {
    settleGateHold(ctx, hold, inputTokens);
  }
};

const wantsWake = (gate: GateOutcome): gate is { state: "done"; urgentP: number; ruleId?: string } =>
  gate.state === "done" && (gate.ruleId !== undefined || gate.urgentP >= WAKE_THRESHOLD);

type TurnOutcome =
  | { kind: "started" }
  | { kind: "retry"; admission: ScheduledTurnAdmission }
  | { kind: "refused"; admission: ScheduledTurnAdmission };

/** Where a Stella turn starts: the main conversation, on the computer that reports to it when it can show Email. */
type TurnDestination = { conversationId: string; targetDeviceId: string | null };

const resolveDestination = async (ctx: OwnerContext): Promise<TurnDestination | null> => {
  const conversationId = readMainConversationId(ctx.db);
  if (!conversationId) return null;
  const snapshot = await ctx.host.snapshot();
  const target = await ctx.host
    .agentReportTarget({ conversationId, ownerGeneration: snapshot.ownerGeneration })
    .catch(() => null);
  const deviceId = target?.kind === "device" ? resolveCurrentDeviceId(ctx.db, target.deviceId) : undefined;
  const targetDeviceId = snapshot.devices?.find((device) => device.deviceId === deviceId)?.capabilities?.includes("email-page")
    ? (deviceId ?? null)
    : null;
  return { conversationId, targetDeviceId };
};

/** With a destination, every try of one clientMsgId goes to the same place, so its admission receipt can answer a replay. */
const startStellaTurn = async (
  ctx: OwnerContext,
  input: { clientMsgId: string; prompt: string; title: string; destination?: TurnDestination },
): Promise<TurnOutcome> => {
  try {
    const destination = input.destination ?? (await resolveDestination(ctx));
    if (!destination) return { kind: "refused", admission: "never" };
    const snapshot = await ctx.host.snapshot();
    await ctx.host.startScheduledTurn({
      ownerGeneration: snapshot.ownerGeneration,
      conversationId: destination.conversationId,
      clientMsgId: input.clientMsgId,
      prompt: input.prompt,
      title: input.title,
      ...(destination.targetDeviceId ? { targetDeviceId: destination.targetDeviceId } : {}),
    });
    return { kind: "started" };
  } catch (error) {
    log("turn_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
    if (error instanceof ScheduledTurnError) {
      return error.retryable ? { kind: "retry", admission: error.admission } : { kind: "refused", admission: error.admission };
    }
    return { kind: "retry", admission: "unknown" };
  }
};

const unreadRows = (db: OwnerDbReader): MailRow[] =>
  db.all<MailRow>("SELECT * FROM email_mail WHERE read_at IS NULL ORDER BY received_at ASC");

const unreadIncoming = (db: OwnerDbReader): number =>
  db.one<{ count: number }>("SELECT COUNT(*) AS count FROM email_mail WHERE read_at IS NULL AND direction = 'in'")?.count ?? 0;

const accountsLine = (db: OwnerDbReader): string =>
  db.all<{ email: string }>("SELECT email FROM email_accounts ORDER BY created_at").map((row) => row.email).join(", ");

const nextReadAt = (now: number, zone: string, plan: "free" | "paid"): number => {
  const hours = READ_HOURS[plan];
  for (let offset = 0; offset <= 2; offset += 1) {
    const day = localParts(now + offset * DAY, zone).day;
    for (const hour of hours) {
      const at = zonedTime(`${day} ${String(hour).padStart(2, "0")}:00`, zone);
      if (at !== null && at > now + MIN) return at;
    }
  }
  return now + DAY;
};

const scheduleRead = (ctx: OwnerContext, plan: "free" | "paid", zone: string): void => {
  const at = nextReadAt(ctx.now, zone, plan);
  ctx.db.run("UPDATE email_state SET next_read_at = ?, updated_at = ? WHERE id = 1", at, ctx.now);
  ctx.jobs.schedule(READ_JOB, at, {}, { id: READ_JOB });
};

const runRead = async (ctx: OwnerContext): Promise<void> => {
  const fence = admit(ctx.db);
  if (!fence) return;
  const snapshot = await ctx.host.snapshot();
  hold(ctx, fence);
  const zone = zoneOf(ctx, snapshot);
  const plan = planOf(ctx, snapshot);
  try {
    await runSync(ctx, {}).catch((error: unknown) => {
      if (error instanceof StaleEmailRun) throw error;
      log("sync_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
    });
    hold(ctx, fence);
    const count = unreadIncoming(ctx.db);
    if (count > 0) {
      await startStellaTurn(ctx, {
        clientMsgId: `email-read:${ctx.now}`,
        title: "Email",
        prompt: `Scheduled email read (${clock(ctx.now, zone, false)}): ${count} new email${count === 1 ? "" : "s"} since your last read, in ${accountsLine(ctx.db)}. Read them with the email tool's inbox and bring the Email page up to date.`,
      });
      log("read_started", { owner: ctx.ownerId.slice(0, 12), count });
    }
  } finally {
    if (holds(ctx.db, fence)) scheduleRead(ctx, plan, zone);
  }
};

type WakeRow = {
  wake_id: string;
  client_msg_id: string;
  rule_ids: string;
  wake_day: string;
  attempts: number;
  next_at: number;
  created_at: number;
  conversation_id: string | null;
  target_device_id: string | null;
  prompt: string | null;
  title: string | null;
  uncertain: number;
  dispatching: number;
};

const idList = (json: string): string[] => {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
};

/**
 * Id lists go in as one bound JSON array, `column IN ${ID_LIST_SQL}`: Durable Object SQLite refuses statements with
 * more than 100 bound values ("too many SQL variables"), and an unread backlog, a held wake or a long thread can carry
 * any number of ids. Batches keep each array far under the 2 MiB value cap, whatever the backlog.
 */
const ID_LIST_SQL = "(SELECT value FROM json_each(?))";
const ID_LIST_BATCH = 5_000;
const eachIdBatch = (ids: readonly string[], run: (batch: string) => void): void => {
  for (let index = 0; index < ids.length; index += ID_LIST_BATCH) run(JSON.stringify(ids.slice(index, index + ID_LIST_BATCH)));
};

/** Quiet hours and the daily cap hold the mail for the next read; otherwise one wake slot is reserved for the batch. */
const openWake = (ctx: OwnerContext, plan: "free" | "paid", zone: string): WakeRow | null => {
  const rows = ctx.db.all<MailRow>(
    "SELECT * FROM email_mail WHERE woke = 1 AND read_at IS NULL AND wake_id IS NULL ORDER BY received_at ASC",
  );
  if (rows.length === 0) return null;
  const ids = rows.map((row) => row.mail_id);
  const rules = new Map(rulesOf(ctx.db).map((rule) => [rule.rule_id, rule] as const));
  const ruleIds = [...new Set(rows.flatMap((row) => (row.rule_id && rules.has(row.rule_id) ? [row.rule_id] : [])))];
  const { day, hour } = localParts(ctx.now, zone);
  const state = stateOf(ctx.db);
  const today = state?.wake_day === day ? (state.wakes_today ?? 0) : 0;
  const quiet = ruleIds.length === 0 && (hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR);
  if (quiet || today >= WAKES_PER_DAY[plan]) {
    eachIdBatch(ids, (batch) => ctx.db.run(`UPDATE email_mail SET woke = 3 WHERE woke = 1 AND mail_id IN ${ID_LIST_SQL}`, batch));
    log("wake_held", { owner: ctx.ownerId.slice(0, 12), count: rows.length });
    return null;
  }
  ctx.db.run("UPDATE email_state SET wakes_today = ?, wake_day = ?, updated_at = ? WHERE id = 1", today + 1, day, ctx.now);
  const wakeId = `w${crypto.randomUUID().replace(/-/gu, "").slice(0, 20)}`;
  const batch: WakeRow = {
    wake_id: wakeId,
    client_msg_id: `email-wake:${wakeId}`,
    rule_ids: JSON.stringify(ruleIds),
    wake_day: day,
    attempts: 0,
    next_at: ctx.now,
    created_at: ctx.now,
    conversation_id: null,
    target_device_id: null,
    prompt: null,
    title: null,
    uncertain: 0,
    dispatching: 0,
  };
  ctx.db.run(
    "INSERT INTO email_wakes (wake_id, client_msg_id, rule_ids, wake_day, attempts, next_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
    batch.wake_id,
    batch.client_msg_id,
    batch.rule_ids,
    batch.wake_day,
    batch.next_at,
    batch.created_at,
  );
  eachIdBatch(ids, (batch) => ctx.db.run(`UPDATE email_mail SET wake_id = ? WHERE mail_id IN ${ID_LIST_SQL}`, wakeId, batch));
  return batch;
};

const closeWake = (ctx: OwnerContext, batch: WakeRow, refund: boolean): void => {
  ctx.db.run("UPDATE email_mail SET woke = 3, wake_id = NULL WHERE wake_id = ? AND woke = 1", batch.wake_id);
  ctx.db.run("UPDATE email_mail SET wake_id = NULL WHERE wake_id = ?", batch.wake_id);
  if (refund) {
    ctx.db.run(
      "UPDATE email_state SET wakes_today = MAX(0, wakes_today - 1), updated_at = ? WHERE id = 1 AND wake_day = ?",
      ctx.now,
      batch.wake_day,
    );
  }
  ctx.db.run("DELETE FROM email_wakes WHERE wake_id = ?", batch.wake_id);
};

const scheduleWakeIfWaiting = (ctx: OwnerContext, at: number): void => {
  if (ctx.db.one("SELECT 1 AS waiting FROM email_mail WHERE woke = 1 AND read_at IS NULL AND wake_id IS NULL LIMIT 1")) {
    ctx.jobs.schedule(WAKE_JOB, at, {}, { id: WAKE_JOB });
  }
};

const runWake = async (ctx: OwnerContext): Promise<void> => {
  const fence = admit(ctx.db);
  if (!fence) return;
  const snapshot = await ctx.host.snapshot();
  hold(ctx, fence);
  const zone = zoneOf(ctx, snapshot);
  let batch = ctx.db.one<WakeRow>("SELECT * FROM email_wakes ORDER BY created_at ASC LIMIT 1");
  if (batch && batch.next_at > Date.now()) {
    ctx.jobs.schedule(WAKE_JOB, batch.next_at, {}, { id: WAKE_JOB });
    return;
  }
  batch ??= openWake(ctx, planOf(ctx, snapshot), zone);
  if (!batch) return;
  const rows = ctx.db.all<MailRow>("SELECT * FROM email_mail WHERE wake_id = ? AND read_at IS NULL ORDER BY received_at ASC", batch.wake_id);
  if (rows.length === 0) {
    closeWake(ctx, batch, batch.uncertain === 0);
    scheduleWakeIfWaiting(ctx, ctx.now + WAKE_DEBOUNCE_MS);
    return;
  }
  const rules = new Map(rulesOf(ctx.db).map((rule) => [rule.rule_id, rule] as const));
  const matched = idList(batch.rule_ids).flatMap((id) => (rules.get(id) ? [rules.get(id)!] : []));
  if (batch.prompt === null || batch.conversation_id === null) {
    // The first try under a key fixes its prompt and destination; every replay of that key repeats them exactly.
    const about = rows
      .slice(0, 5)
      .map((row) => `${row.from_name || row.from_address}, "${row.subject}" (${row.account})`)
      .join("; ");
    const ruleLines = [...new Set(matched.map((rule) => rule.action === "act" ? `Their instruction: "${rule.text}"` : `They asked to hear about it at once ("${rule.text}"): if it matches, mark its page item urgent so it reaches their phone.`))];
    const prompt = [
      `Email that may not wait: ${rows.length === 1 ? "an email" : `${rows.length} emails`} just arrived that ${matched.length > 0 ? "match the user's email rules" : "the gate thinks shouldn't wait for your next read"}: ${about}.`,
      ...ruleLines,
      "Read the new mail with the email tool's inbox and decide.",
    ].join("\n");
    const destination = await resolveDestination(ctx).catch(() => undefined);
    hold(ctx, fence);
    const fresh = ctx.db.one<WakeRow>("SELECT * FROM email_wakes WHERE wake_id = ?", batch.wake_id);
    if (!fresh) return;
    if (destination === null) {
      closeWake(ctx, fresh, true);
      log("wake_given_up", { owner: ctx.ownerId.slice(0, 12), count: rows.length, attempts: fresh.attempts });
      return;
    }
    if (destination === undefined) {
      const nextAt = Date.now() + (WAKE_RETRY_MS[0] ?? MIN);
      ctx.db.run("UPDATE email_wakes SET next_at = ? WHERE wake_id = ?", nextAt, fresh.wake_id);
      ctx.jobs.schedule(WAKE_JOB, nextAt, {}, { id: WAKE_JOB });
      return;
    }
    ctx.db.run(
      `UPDATE email_wakes SET conversation_id = ?, target_device_id = ?, prompt = ?, title = 'Email'
        WHERE wake_id = ? AND client_msg_id = ? AND prompt IS NULL`,
      destination.conversationId,
      destination.targetDeviceId,
      prompt,
      fresh.wake_id,
      fresh.client_msg_id,
    );
    batch = ctx.db.one<WakeRow>("SELECT * FROM email_wakes WHERE wake_id = ?", batch.wake_id);
    if (!batch?.prompt || !batch.conversation_id) return;
  }
  // A try is marked in flight before it dispatches: one interrupted before its answer was saved counts as unanswered,
  // so the next try reconciles under the same key instead of proving nothing ran and rotating it.
  const unanswered = batch.uncertain === 1 || batch.dispatching === 1;
  ctx.db.run(
    "UPDATE email_wakes SET dispatching = 1, uncertain = ? WHERE wake_id = ? AND client_msg_id = ?",
    unanswered ? 1 : 0,
    batch.wake_id,
    batch.client_msg_id,
  );
  const outcome = await startStellaTurn(ctx, {
    clientMsgId: batch.client_msg_id,
    title: batch.title ?? "Email",
    prompt: batch.prompt,
    destination: { conversationId: batch.conversation_id, targetDeviceId: batch.target_device_id },
  });
  hold(ctx, fence);
  const current = ctx.db.one<WakeRow>("SELECT * FROM email_wakes WHERE wake_id = ?", batch.wake_id);
  if (!current || current.client_msg_id !== batch.client_msg_id) return;
  if (outcome.kind === "started") {
    ctx.db.run("UPDATE email_mail SET woke = 2, wake_id = NULL WHERE wake_id = ?", batch.wake_id);
    for (const rule of matched) {
      ctx.db.run("UPDATE email_rules SET fired_count = fired_count + 1, last_fired_at = ? WHERE rule_id = ?", ctx.now, rule.rule_id);
    }
    ctx.db.run("DELETE FROM email_wakes WHERE wake_id = ?", batch.wake_id);
    scheduleWakeIfWaiting(ctx, ctx.now + WAKE_DEBOUNCE_MS);
    log("woke", { owner: ctx.ownerId.slice(0, 12), count: rows.length, attempts: current.attempts + 1 });
    return;
  }
  // A key is replaced only once it is proven not to have started anything; an unanswered try keeps the key and its
  // destination, so the cloud's admission receipt (or the dispatch for that key) settles it on the next try.
  const uncertain = current.uncertain === 1 || outcome.admission === "unknown";
  const rotate = outcome.admission === "never" || (current.uncertain === 0 && (outcome.admission === "refused" || outcome.admission === "ended"));
  const delay = WAKE_RETRY_MS[current.attempts];
  const mayHaveRun = current.uncertain === 1 && outcome.admission === "ended";
  if (outcome.kind === "refused" || delay === undefined || mayHaveRun) {
    closeWake(ctx, current, !uncertain);
    scheduleWakeIfWaiting(ctx, ctx.now + WAKE_DEBOUNCE_MS);
    log("wake_given_up", { owner: ctx.ownerId.slice(0, 12), count: rows.length, attempts: current.attempts + 1, uncertain });
    return;
  }
  const attempts = current.attempts + 1;
  const nextAt = Date.now() + delay;
  if (rotate) {
    ctx.db.run(
      `UPDATE email_wakes SET attempts = ?, next_at = ?, client_msg_id = ?, conversation_id = NULL, target_device_id = NULL,
         prompt = NULL, title = NULL, uncertain = 0, dispatching = 0 WHERE wake_id = ? AND client_msg_id = ?`,
      attempts,
      nextAt,
      `email-wake:${current.wake_id}:${attempts}`,
      current.wake_id,
      current.client_msg_id,
    );
  } else {
    ctx.db.run(
      "UPDATE email_wakes SET attempts = ?, next_at = ?, uncertain = ?, dispatching = 0 WHERE wake_id = ? AND client_msg_id = ?",
      attempts,
      nextAt,
      uncertain ? 1 : 0,
      current.wake_id,
      current.client_msg_id,
    );
  }
  ctx.jobs.schedule(WAKE_JOB, nextAt, {}, { id: WAKE_JOB });
  log("wake_retry", { owner: ctx.ownerId.slice(0, 12), attempts, rotate });
};

const isIncoming = (labels: string[]): boolean =>
  labels.includes("INBOX") && !labels.some((label) => label === "SENT" || label === "DRAFT" || label === "SPAM" || label === "TRASH");

const snippetOf = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !/^\s*>/u.test(line))
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, SNIPPET_CHARS);

const insertMail = (ctx: OwnerContext, account: string, mail: GmailMail, direction: "in" | "out", gate: GateOutcome | null): void => {
  const verdict = gate?.state === "done" ? gate : null;
  const retry = direction === "in" && gate?.state === "retry";
  ctx.db.run(
    `INSERT INTO email_mail (mail_id, account, message_id, thread_id, direction, from_name, from_address, to_line, cc_line, subject,
       snippet, bulk, attachments, received_at, arrived_at, urgent_p, rule_id, woke, gate, gate_attempts, gate_next_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account, message_id) DO NOTHING`,
    `m-${crypto.randomUUID()}`,
    account,
    mail.id,
    mail.threadId,
    direction,
    mail.fromName.slice(0, 200),
    mail.fromAddress.slice(0, 320),
    mail.to.slice(0, 600),
    mail.cc.slice(0, 600),
    mail.subject.slice(0, 300),
    snippetOf(mail.text),
    mail.bulk ? 1 : 0,
    mail.attachments.length > 0 ? JSON.stringify(mail.attachments.map((entry) => entry.filename).filter(Boolean).slice(0, 8)) : null,
    mail.receivedAt,
    ctx.now,
    verdict?.urgentP ?? null,
    verdict?.ruleId ?? null,
    direction === "in" && gate && wantsWake(gate) ? 1 : 0,
    direction === "in" ? (gate?.state ?? null) : null,
    retry ? 1 : 0,
    retry ? Date.now() + GATE_RETRY_MS[0] : null,
  );
};

const scheduleGateRetry = (ctx: OwnerContext): void => {
  const next = ctx.db.one<{ at: number | null }>("SELECT MIN(gate_next_at) AS at FROM email_mail WHERE gate = 'retry'")?.at;
  if (next) ctx.jobs.schedule(GATE_JOB, next, {}, { id: GATE_JOB });
};

type QueueSource = "history" | "resync" | "backfill";

const mailKnown = (db: OwnerDbReader, account: string, messageId: string): boolean =>
  Boolean(db.one("SELECT 1 AS present FROM email_mail WHERE account = ? AND message_id = ?", account, messageId));

/**
 * `later`: another run holds this message's decision; the queue keeps it. Throws `MailOfferUnsettled` while a
 * watch couldn't be offered the message, except on `lastTry`, when the message goes on to the inbox regardless.
 */
const processMessage = async (
  ctx: OwnerContext,
  fence: Fence,
  snapshot: OwnerSnapshot,
  zone: string,
  account: string,
  get: Fetcher,
  messageId: string,
  source: QueueSource,
  lastTry: boolean,
): Promise<"done" | "later"> => {
  if (mailKnown(ctx.db, account, messageId)) return "done";
  const mail = await gmailReadMail(get, messageId);
  hold(ctx, fence);
  if (!mail || mail.receivedAt < ctx.now - 2 * DAY || mailKnown(ctx.db, account, messageId)) return "done";
  if (mail.labelIds.includes("SENT")) {
    notePeople(ctx, mail);
    insertMail(ctx, account, mail, "out", null);
    return "done";
  }
  if (!isIncoming(mail.labelIds) || mail.fromAddress === account) return "done";
  const gated = source === "history" || (source === "resync" && Date.now() - mail.receivedAt < GATE_FRESH_MS);
  if (gated && hasMailWatches(ctx.db)) {
    // Watches set off by new mail get it here, before any model reads it. A message offered twice is one event.
    const at = Math.floor(mail.receivedAt / 1000);
    const settled = await offerMailEvent(
      ctx,
      {
        account,
        messageId: mail.id,
        threadId: mail.threadId,
        from: mail.from,
        fromName: mail.fromName,
        fromAddress: mail.fromAddress,
        to: mail.to,
        cc: mail.cc,
        subject: mail.subject,
        text: mail.text.slice(0, 20_000),
        labels: mail.labelIds,
        attachments: mail.attachments.map((attachment) => attachment.filename),
      },
      async (query) => {
        try {
          return (await gmailListMessageIds(get, `(${query}) after:${at - 120} before:${at + 120}`)).ids.includes(mail.id);
        } catch (error) {
          // Gmail refused the search itself, which no retry changes.
          if (error instanceof GoogleApiError && error.status === 400) return false;
          throw error;
        }
      },
    );
    hold(ctx, fence);
    if (!settled) {
      if (!lastTry) throw new MailOfferUnsettled();
      log("watch_offer_abandoned", { owner: ctx.ownerId.slice(0, 12) });
    }
  }
  const gate: GateOutcome = gated ? await gateOne(ctx, snapshot, zone, account, mail) : { state: "skipped" };
  hold(ctx, fence);
  if (gate.state === "busy") return "later";
  insertMail(ctx, account, mail, "in", gate);
  if (wantsWake(gate)) ctx.jobs.schedule(WAKE_JOB, ctx.now + WAKE_DEBOUNCE_MS, {}, { id: WAKE_JOB });
  if (gate.state === "retry") scheduleGateRetry(ctx);
  return "done";
};

const accountRow = (db: OwnerDbReader, email: string): AccountRow | null =>
  db.one<AccountRow>("SELECT * FROM email_accounts WHERE email = ?", email);

const markSynced = (ctx: OwnerContext, email: string, error: string | null): void => {
  ctx.db.run("UPDATE email_accounts SET last_sync_at = ?, last_error = ? WHERE email = ?", ctx.now, error, email);
};

const enqueue = (ctx: OwnerContext, account: string, ids: readonly string[], source: QueueSource): void => {
  const at = Date.now();
  ids.forEach((id, index) => {
    if (mailKnown(ctx.db, account, id)) return;
    ctx.db.run(
      `INSERT INTO email_sync_queue (account, message_id, source, discovered_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (account, message_id) DO NOTHING`,
      account,
      id,
      source,
      at + index,
    );
  });
};

/**
 * Every queued message leaves the queue once it is stored or deliberately skipped, so each continuation moves forward.
 * A message that keeps failing is never dropped while it can still matter: it backs off, then is parked and retried
 * on a slow schedule until it is older than anything sync would keep.
 */
const drainQueue = async (
  ctx: OwnerContext,
  fence: Fence,
  snapshot: OwnerSnapshot,
  zone: string,
  account: string,
  get: Fetcher,
): Promise<boolean> => {
  for (let index = 0; index < MAX_PER_SYNC; index += 1) {
    const now = Date.now();
    const next = ctx.db.one<{ message_id: string; source: QueueSource; attempts: number; parked: number }>(
      `SELECT message_id, source, attempts, parked FROM email_sync_queue
        WHERE account = ? AND (lease_until IS NULL OR lease_until <= ?) AND (next_at IS NULL OR next_at <= ?)
        ORDER BY discovered_at ASC, message_id ASC LIMIT 1`,
      account,
      now,
      now,
    );
    if (!next) break;
    hold(ctx, fence);
    ctx.db.run(
      "UPDATE email_sync_queue SET lease_until = ? WHERE account = ? AND message_id = ?",
      now + QUEUE_LEASE_MS,
      account,
      next.message_id,
    );
    let outcome: "done" | "later";
    try {
      outcome = await processMessage(
        ctx,
        fence,
        snapshot,
        zone,
        account,
        get,
        next.message_id,
        next.source,
        next.attempts + 1 >= QUEUE_MAX_ATTEMPTS,
      );
    } catch (error) {
      if (error instanceof StaleEmailRun) throw error;
      hold(ctx, fence);
      const attempts = next.attempts + 1;
      if (error instanceof MailOfferUnsettled) {
        // Not a sync failure: this message waits its backoff while the rest of the queue moves on.
        ctx.db.run(
          "UPDATE email_sync_queue SET attempts = ?, lease_until = NULL, next_at = ? WHERE account = ? AND message_id = ?",
          attempts,
          Date.now() + SYNC_RETRY_MS * 2 ** (attempts - 1),
          account,
          next.message_id,
        );
        log("watch_offer_retry", { owner: ctx.ownerId.slice(0, 12), attempts });
        scheduleQueueRetry(ctx, account);
        continue;
      }
      const parked = attempts >= QUEUE_MAX_ATTEMPTS;
      const delay = parked
        ? QUEUE_PARK_MS[Math.min(attempts - QUEUE_MAX_ATTEMPTS, QUEUE_PARK_MS.length - 1)]!
        : SYNC_RETRY_MS * 2 ** (attempts - 1);
      ctx.db.run(
        `UPDATE email_sync_queue SET attempts = ?, lease_until = NULL, next_at = ?, parked = ?
          WHERE account = ? AND message_id = ?`,
        attempts,
        Date.now() + delay,
        parked ? 1 : 0,
        account,
        next.message_id,
      );
      if (parked && !next.parked) log("queue_parked", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
      scheduleQueueRetry(ctx, account);
      throw error;
    }
    if (outcome === "later") {
      ctx.db.run("UPDATE email_sync_queue SET lease_until = NULL WHERE account = ? AND message_id = ?", account, next.message_id);
      return true;
    }
    ctx.db.run("DELETE FROM email_sync_queue WHERE account = ? AND message_id = ?", account, next.message_id);
  }
  return dueQueued(ctx.db, account, Date.now());
};

const dueQueued = (db: OwnerDbReader, account: string, now: number): boolean =>
  Boolean(
    db.one(
      "SELECT 1 AS present FROM email_sync_queue WHERE account = ? AND (next_at IS NULL OR next_at <= ?) LIMIT 1",
      account,
      now,
    ),
  );

/** Arms the account's sync for its earliest waiting message, so parked work keeps a durable job. */
const scheduleQueueRetry = (ctx: OwnerContext, account: string): void => {
  const at = ctx.db.one<{ at: number | null }>(
    "SELECT MIN(COALESCE(next_at, 0)) AS at FROM email_sync_queue WHERE account = ?",
    account,
  )?.at;
  if (at === null || at === undefined) return;
  ctx.jobs.schedule(SYNC_JOB, Math.max(at, Date.now() + SYNC_RETRY_MS), { account }, { id: `${SYNC_JOB}:${account}` });
};

const setCursor = (ctx: OwnerContext, email: string, historyId: string, pageToken: string | null): void => {
  ctx.db.run("UPDATE email_accounts SET history_id = ?, history_page_token = ? WHERE email = ?", historyId, pageToken, email);
};

/**
 * Reads history a page at a time: each page's messages are queued before the cursor moves past its last record,
 * and the mailbox head is adopted only from the last page.
 */
const historyStep = async (ctx: OwnerContext, fence: Fence, email: string, get: Fetcher): Promise<boolean> => {
  for (let page = 0; page < HISTORY_PAGES_PER_RUN; page += 1) {
    const row = accountRow(ctx.db, email);
    if (!row?.history_id || row.resync_state) return Boolean(row?.resync_state);
    let answer: Awaited<ReturnType<typeof gmailHistoryPage>>;
    try {
      answer = await gmailHistoryPage(get, row.history_id, row.history_page_token ?? undefined);
    } catch (error) {
      if (!(error instanceof GmailPageTokenRejected)) throw error;
      hold(ctx, fence);
      ctx.db.run(
        "UPDATE email_accounts SET history_page_token = NULL WHERE email = ? AND history_id = ? AND history_page_token = ?",
        email,
        row.history_id,
        row.history_page_token,
      );
      continue;
    }
    hold(ctx, fence);
    if (answer.expired) {
      ctx.db.run(
        `UPDATE email_accounts SET resync_state = 'needed', resync_baseline = NULL, resync_page_token = NULL,
           history_page_token = NULL WHERE email = ? AND history_id = ?`,
        email,
        row.history_id,
      );
      log("history_expired", { owner: ctx.ownerId.slice(0, 12) });
      return true;
    }
    enqueue(ctx, email, answer.candidates, "history");
    const now = accountRow(ctx.db, email);
    if (!now || now.history_id !== row.history_id || now.history_page_token !== row.history_page_token) continue;
    if (answer.nextPageToken) {
      if (answer.lastRecordId && historyIdAfter(answer.lastRecordId, row.history_id)) setCursor(ctx, email, answer.lastRecordId, null);
      else setCursor(ctx, email, row.history_id, answer.nextPageToken);
      continue;
    }
    let head = row.history_id;
    for (const candidate of [answer.lastRecordId, answer.historyId]) {
      if (candidate && historyIdAfter(candidate, head)) head = candidate;
    }
    setCursor(ctx, email, head, null);
    return false;
  }
  return true;
};

/**
 * Gmail no longer has history from the cursor: take a new baseline first, list everything in scope since the
 * window, then read history from the baseline so nothing that arrived meanwhile is missed.
 */
const resyncStep = async (ctx: OwnerContext, fence: Fence, email: string, get: Fetcher): Promise<boolean> => {
  if (!accountRow(ctx.db, email)?.resync_baseline) {
    const profile = await gmailProfile(get);
    hold(ctx, fence);
    if (!profile.historyId) throw new Error("Gmail sent no history id.");
    ctx.db.run(
      `UPDATE email_accounts SET resync_state = 'listing', resync_baseline = ?, resync_page_token = NULL
        WHERE email = ? AND resync_state IS NOT NULL AND resync_baseline IS NULL`,
      profile.historyId,
      email,
    );
  }
  for (let page = 0; page < RESYNC_PAGES_PER_RUN; page += 1) {
    const row = accountRow(ctx.db, email);
    if (!row?.resync_state || !row.resync_baseline) return false;
    let list: Awaited<ReturnType<typeof gmailListMessageIds>>;
    try {
      list = await gmailListMessageIds(get, RESYNC_QUERY, row.resync_page_token ?? undefined);
    } catch (error) {
      if (!(error instanceof GmailPageTokenRejected)) throw error;
      hold(ctx, fence);
      ctx.db.run("UPDATE email_accounts SET resync_page_token = NULL WHERE email = ?", email);
      continue;
    }
    hold(ctx, fence);
    const now = accountRow(ctx.db, email);
    if (!now?.resync_state || now.resync_baseline !== row.resync_baseline || now.resync_page_token !== row.resync_page_token) continue;
    enqueue(ctx, email, list.ids, "resync");
    if (list.nextPageToken) {
      ctx.db.run("UPDATE email_accounts SET resync_page_token = ? WHERE email = ?", list.nextPageToken, email);
      continue;
    }
    ctx.db.run(
      `UPDATE email_accounts SET history_id = resync_baseline, history_page_token = NULL,
         resync_state = NULL, resync_baseline = NULL, resync_page_token = NULL WHERE email = ?`,
      email,
    );
    log("history_resynced", { owner: ctx.ownerId.slice(0, 12) });
    return true;
  }
  return true;
};

const syncAccount = async (
  ctx: OwnerContext,
  fence: Fence,
  snapshot: OwnerSnapshot,
  zone: string,
  account: LiveAccount,
): Promise<boolean> => {
  if (!accountRow(ctx.db, account.email)) return false;
  const get = await account.get();
  hold(ctx, fence);
  const row = accountRow(ctx.db, account.email);
  if (!row) return false;
  let more = false;
  if (row.resync_state) more = await resyncStep(ctx, fence, account.email, get);
  else if (!row.history_id) {
    const profile = await gmailProfile(get);
    hold(ctx, fence);
    ctx.db.run("UPDATE email_accounts SET history_id = COALESCE(history_id, ?) WHERE email = ?", profile.historyId, account.email);
  } else more = await historyStep(ctx, fence, account.email, get);
  const waiting = await drainQueue(ctx, fence, snapshot, zone, account.email, get);
  hold(ctx, fence);
  markSynced(ctx, account.email, null);
  return more || waiting;
};

const runSync = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const fence = admit(ctx.db);
  if (!fence) return;
  const target = payload && typeof payload === "object" ? String((payload as Record<string, unknown>).account ?? "") : "";
  const snapshot = await ctx.host.snapshot();
  hold(ctx, fence);
  ctx.db.run("UPDATE email_state SET plan = ? WHERE id = 1", snapshot.plan);
  const zone = zoneOf(ctx, snapshot);
  const accounts = (await liveAccounts(ctx)).filter((account) => !target || account.email === target);
  hold(ctx, fence);
  for (const account of accounts) {
    try {
      const more = await syncAccount(ctx, fence, snapshot, zone, account);
      if (more) ctx.jobs.schedule(SYNC_JOB, Date.now() + 2_000, { account: account.email }, { id: `${SYNC_JOB}:${account.email}` });
      else scheduleQueueRetry(ctx, account.email);
    } catch (error) {
      if (error instanceof StaleEmailRun) throw error;
      hold(ctx, fence);
      log("sync_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
      markSynced(ctx, account.email, errorText(error));
      const row = accountRow(ctx.db, account.email);
      if (row && (row.resync_state || row.history_page_token)) {
        ctx.jobs.schedule(SYNC_JOB, Date.now() + SYNC_RETRY_MS, { account: account.email }, { id: `${SYNC_JOB}:${account.email}` });
      } else if (row) scheduleQueueRetry(ctx, account.email);
    }
  }
};

const gateRetryRows = (db: OwnerDbReader, now: number): MailRow[] =>
  db.all<MailRow>(
    "SELECT * FROM email_mail WHERE gate = 'retry' AND gate_next_at <= ? ORDER BY gate_next_at ASC LIMIT 10",
    now,
  );

/** Retries decisions that failed for a passing reason, while the message is still fresh enough to matter. */
const runGateRetry = async (ctx: OwnerContext): Promise<void> => {
  const fence = admit(ctx.db);
  if (!fence) return;
  ctx.db.run(
    "UPDATE email_mail SET gate = 'failed', gate_next_at = NULL WHERE gate = 'retry' AND received_at < ?",
    Date.now() - GATE_FRESH_MS,
  );
  const due = gateRetryRows(ctx.db, Date.now());
  if (due.length === 0) {
    scheduleGateRetry(ctx);
    return;
  }
  const snapshot = await ctx.host.snapshot();
  hold(ctx, fence);
  const zone = zoneOf(ctx, snapshot);
  const accounts = await liveAccounts(ctx);
  hold(ctx, fence);
  for (const row of due) {
    const account = accounts.find((entry) => entry.email === row.account);
    let gate: GateOutcome = { state: "retry" };
    try {
      const mail = account ? await gmailReadMail(await account.get(), row.message_id) : null;
      hold(ctx, fence);
      gate = mail ? await gateOne(ctx, snapshot, zone, row.account, mail) : { state: "skipped" };
    } catch (error) {
      if (error instanceof StaleEmailRun) throw error;
      log("gate_retry_failed", { message: errorText(error) });
    }
    hold(ctx, fence);
    if (gate.state === "busy") continue;
    if (gate.state === "retry") {
      const delay = GATE_RETRY_MS[row.gate_attempts];
      ctx.db.run(
        "UPDATE email_mail SET gate = ?, gate_attempts = gate_attempts + 1, gate_next_at = ? WHERE mail_id = ? AND gate = 'retry'",
        delay === undefined ? "failed" : "retry",
        delay === undefined ? null : Date.now() + delay,
        row.mail_id,
      );
      continue;
    }
    const verdict = gate.state === "done" ? gate : null;
    ctx.db.run(
      `UPDATE email_mail SET gate = ?, gate_next_at = NULL, urgent_p = ?, rule_id = ?,
         woke = CASE WHEN read_at IS NULL AND ? = 1 THEN 1 ELSE woke END
       WHERE mail_id = ? AND gate = 'retry'`,
      gate.state,
      verdict?.urgentP ?? null,
      verdict?.ruleId ?? null,
      wantsWake(gate) ? 1 : 0,
      row.mail_id,
    );
    if (wantsWake(gate)) ctx.jobs.schedule(WAKE_JOB, ctx.now + WAKE_DEBOUNCE_MS, {}, { id: WAKE_JOB });
  }
  scheduleGateRetry(ctx);
};

const indexWatch = async (ctx: OwnerContext, address: string, on: boolean): Promise<void> => {
  const db = ctx.env.DB;
  if (!db) return;
  if (on) {
    await db
      .prepare("INSERT INTO gmail_watch (address, owner_id, updated_at) VALUES (?, ?, ?) ON CONFLICT (address, owner_id) DO UPDATE SET updated_at = excluded.updated_at")
      .bind(address, ctx.ownerId, ctx.now)
      .run();
  } else {
    await db.prepare("DELETE FROM gmail_watch WHERE address = ? AND owner_id = ?").bind(address, ctx.ownerId).run();
  }
};

/** Gmail's stop ends push for the whole inbox, so another owner watching the same address keeps it. */
const watchedElsewhere = async (ctx: OwnerContext, address: string): Promise<boolean> => {
  const row = await ctx.env.DB?.prepare("SELECT 1 AS present FROM gmail_watch WHERE address = ? AND owner_id != ? LIMIT 1")
    .bind(address, ctx.ownerId)
    .first<{ present: number }>()
    .catch(() => null);
  return Boolean(row);
};

type WatchRow = { account: string; state: string; generation: number; claim: string | null; lease_until: number | null };

const watchRow = (db: OwnerDbReader, account: string): WatchRow | null =>
  db.one<WatchRow>("SELECT account, state, generation, claim, lease_until FROM email_watches WHERE account = ?", account);

const watchWanted = (ctx: OwnerContext, account: string): boolean =>
  enabled(ctx.db) && Boolean(pushTopic(ctx)) && !account.endsWith(`@${FAKE_GMAIL_DOMAIN}`) && accountRow(ctx.db, account) !== null;

type WatchOutcome = "done" | "busy" | "stale" | { failed: unknown };

/**
 * One provider watch or stop per account at a time, under a lease and stamped with the Email generation it serves.
 * An operation that ends after Email was turned off or on again, or after its lease was taken over, commits nothing
 * and re-arms reconciliation, so an old stop can't silently cancel a newer watch, nor an old watch outlive a stop.
 */
const syncWatch = async (ctx: OwnerContext, account: LiveAccount): Promise<WatchOutcome> => {
  const get = await account.get();
  const now = Date.now();
  const generation = generationOf(ctx.db);
  const on = watchWanted(ctx, account.email);
  const row = watchRow(ctx.db, account.email);
  if (row?.claim && (row.lease_until ?? 0) > now) {
    ctx.jobs.schedule(WATCH_JOB, row.lease_until ?? now + WATCH_LEASE_MS, {}, { id: WATCH_JOB });
    return "busy";
  }
  if (on) {
    const expires = accountRow(ctx.db, account.email)?.watch_expires_at ?? null;
    if (row?.state === "on" && row.generation === generation && expires && expires - ctx.now >= 7 * DAY - WATCH_RENEW_MS) return "done";
  } else if (row?.state === "off") return "done";
  const claim = crypto.randomUUID();
  ctx.db.run(
    `INSERT INTO email_watches (account, state, generation, claim, lease_until, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (account) DO UPDATE SET state = excluded.state, generation = excluded.generation, claim = excluded.claim,
       lease_until = excluded.lease_until, updated_at = excluded.updated_at`,
    account.email,
    on ? "starting" : "stopping",
    generation,
    claim,
    now + WATCH_LEASE_MS,
    now,
  );
  // If this run dies mid-operation, the job finds the lapsed lease and reconciles.
  ctx.jobs.schedule(WATCH_JOB, now + WATCH_LEASE_MS, {}, { id: WATCH_JOB });
  const current = (): boolean => {
    const latest = watchRow(ctx.db, account.email);
    return latest?.claim === claim && latest.state === (on ? "starting" : "stopping") && generationOf(ctx.db) === generation && watchWanted(ctx, account.email) === on;
  };
  const abandon = (): "stale" => {
    ctx.db.run("UPDATE email_watches SET state = 'unknown', updated_at = ? WHERE account = ?", Date.now(), account.email);
    ctx.db.run("UPDATE email_watches SET claim = NULL, lease_until = NULL WHERE account = ? AND claim = ?", account.email, claim);
    ctx.jobs.schedule(WATCH_JOB, Date.now(), {}, { id: WATCH_JOB });
    return "stale";
  };
  try {
    if (on) {
      const watch = await gmailWatch(get, pushTopic(ctx));
      if (!current()) return abandon();
      ctx.db.run(
        "UPDATE email_accounts SET watch_expires_at = ?, history_id = COALESCE(history_id, ?) WHERE email = ?",
        watch.expiration || ctx.now + 7 * DAY,
        watch.historyId,
        account.email,
      );
      await indexWatch(ctx, account.email, true);
    } else {
      await indexWatch(ctx, account.email, false);
      const elsewhere = await watchedElsewhere(ctx, account.email);
      if (!current()) return abandon();
      if (!elsewhere) await gmailStopWatch(get);
    }
  } catch (error) {
    if (!current()) return abandon();
    ctx.db.run(
      "UPDATE email_watches SET state = 'unknown', claim = NULL, lease_until = NULL, updated_at = ? WHERE account = ? AND claim = ?",
      Date.now(),
      account.email,
      claim,
    );
    return { failed: error };
  }
  if (!current()) return abandon();
  ctx.db.run(
    "UPDATE email_watches SET state = ?, claim = NULL, lease_until = NULL, updated_at = ? WHERE account = ? AND claim = ?",
    on ? "on" : "off",
    Date.now(),
    account.email,
    claim,
  );
  return "done";
};

/** Brings every account's Gmail watch to what Email's current state wants; runs whether Email is on or off. */
const runWatches = async (ctx: OwnerContext): Promise<void> => {
  const accounts = await liveAccounts(ctx).catch(() => [] as LiveAccount[]);
  for (const account of accounts) {
    const outcome = await syncWatch(ctx, account).catch((error: unknown) => ({ failed: error }));
    if (typeof outcome === "object") log("watch_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(outcome.failed) });
  }
};

const forgetAccount = (ctx: OwnerContext, email: string): void => {
  ctx.db.run("DELETE FROM email_accounts WHERE email = ?", email);
  ctx.db.run("DELETE FROM email_sync_queue WHERE account = ?", email);
};

const reconcileAccounts = async (ctx: OwnerContext, fence: Fence, options: { backfill: boolean }): Promise<LiveAccount[]> => {
  const live = await liveAccounts(ctx);
  hold(ctx, fence);
  const known = ctx.db.all<AccountRow>("SELECT * FROM email_accounts");
  for (const row of known) {
    if (live.some((account) => account.email === row.email)) continue;
    hold(ctx, fence);
    forgetAccount(ctx, row.email);
    await indexWatch(ctx, row.email, false).catch(() => undefined);
  }
  hold(ctx, fence);
  for (const account of live) {
    const row = known.find((entry) => entry.email === account.email);
    // A join that didn't finish (no sent-people pass yet) runs again; every step of it is idempotent.
    if (!row || row.people_at === null) {
      hold(ctx, fence);
      ctx.db.run("INSERT INTO email_accounts (email, created_at) VALUES (?, ?) ON CONFLICT (email) DO NOTHING", account.email, ctx.now);
      try {
        const get = await account.get();
        const profile = await gmailProfile(get);
        hold(ctx, fence);
        ctx.db.run("UPDATE email_accounts SET history_id = COALESCE(history_id, ?) WHERE email = ?", profile.historyId, account.email);
        markSynced(ctx, account.email, null);
        if (options.backfill) {
          const recent = await gmailListMessageIds(get, BACKFILL_QUERY);
          hold(ctx, fence);
          enqueue(ctx, account.email, recent.ids.slice(0, BACKFILL_MAX), "backfill");
        }
        const people = await gmailSentPeople(get);
        hold(ctx, fence);
        for (const [address, entry] of people) {
          ctx.db.run(
            `INSERT INTO email_people (address, sent_count, last_at) VALUES (?, ?, ?)
             ON CONFLICT (address) DO UPDATE SET sent_count = MAX(sent_count, excluded.sent_count), last_at = MAX(last_at, excluded.last_at)`,
            address,
            entry.count,
            entry.lastAt,
          );
        }
        ctx.db.run("UPDATE email_accounts SET people_at = ? WHERE email = ?", ctx.now, account.email);
      } catch (error) {
        if (error instanceof StaleEmailRun) throw error;
        hold(ctx, fence);
        log("join_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
        markSynced(ctx, account.email, errorText(error));
      }
    }
    hold(ctx, fence);
    if (!watchWanted(ctx, account.email)) continue;
    const outcome = await syncWatch(ctx, account).catch((error: unknown) => ({ failed: error }));
    hold(ctx, fence);
    if (typeof outcome === "object") {
      log("watch_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(outcome.failed) });
      markSynced(ctx, account.email, `Live updates are off: ${errorText(outcome.failed)}`);
    }
  }
  return live;
};

const scheduleTick = (ctx: OwnerContext, delay?: number): void => {
  const live = ctx.db.one("SELECT 1 AS live FROM email_accounts WHERE watch_expires_at > ?", ctx.now);
  ctx.jobs.schedule(TICK_JOB, ctx.now + (delay ?? (live ? TICK_LIVE_MS : TICK_POLL_MS)), {}, { id: TICK_JOB });
};

const pageNeverWritten = (db: OwnerDbReader): boolean => !db.one("SELECT 1 AS present FROM email_page WHERE id = 1");

/** Whether this generation's first tick has finished: written with the first page, never inferred from empty tables. */
const bootstrapped = (db: OwnerDbReader, fence: Fence): boolean =>
  db.one<{ generation: number | null }>("SELECT bootstrapped_generation AS generation FROM email_state WHERE id = 1")
    ?.generation === fence.generation;

/**
 * Every tick re-arms the durable work whose own job may have been lost to an interruption or an exhausted job budget:
 * parked or waiting sync messages, gate retries, pending pushes and draft deletions. Parked messages too old for
 * sync to keep are let go here, logged.
 */
const sweepDurableWork = (ctx: OwnerContext): void => {
  const expired = ctx.db.one<{ count: number }>(
    "SELECT COUNT(*) AS count FROM email_sync_queue WHERE parked = 1 AND discovered_at < ?",
    ctx.now - QUEUE_KEEP_MS,
  )?.count ?? 0;
  if (expired > 0) {
    ctx.db.run("DELETE FROM email_sync_queue WHERE parked = 1 AND discovered_at < ?", ctx.now - QUEUE_KEEP_MS);
    log("queue_expired", { owner: ctx.ownerId.slice(0, 12), count: expired });
  }
  for (const { account } of ctx.db.all<{ account: string }>("SELECT DISTINCT account FROM email_sync_queue")) {
    if (accountRow(ctx.db, account)) scheduleQueueRetry(ctx, account);
  }
  scheduleGateRetry(ctx);
  const push = ctx.db.one<{ at: number | null }>("SELECT MIN(next_at) AS at FROM email_push_outbox WHERE state = 'pending'")?.at;
  if (push) ctx.jobs.schedule(PUSH_JOB, Math.max(push, Date.now() + 1_000), {}, { id: PUSH_JOB });
  pruneSends(ctx);
  scheduleDraftCleanup(ctx, Date.now() + 1_000);
};

const runTick = async (ctx: OwnerContext): Promise<void> => {
  const fence = admit(ctx.db);
  if (!fence) return;
  try {
    for (const job of RETIRED_JOBS) ctx.jobs.cancel(job);
    const first = !bootstrapped(ctx.db, fence);
    await reconcileAccounts(ctx, fence, { backfill: first });
    hold(ctx, fence);
    ctx.db.run("DELETE FROM email_mail WHERE received_at < ?", ctx.now - MAIL_RETENTION_MS);
    ctx.db.run("DELETE FROM email_draft_cleanup WHERE state IN ('deleted', 'kept') AND updated_at < ?", ctx.now - DRAFT_TOMBSTONE_MS);
    ctx.db.run("DELETE FROM email_push_outbox WHERE state != 'pending' AND updated_at < ?", ctx.now - DAY);
    sweepDurableWork(ctx);
    await runSync(ctx, {});
    hold(ctx, fence);
    const state = stateOf(ctx.db);
    if (first) {
      writePage(ctx, readPage(ctx.db, ctx.now));
      ctx.db.run("UPDATE email_state SET bootstrapped_generation = ?, updated_at = ? WHERE id = 1", fence.generation, ctx.now);
      ctx.jobs.schedule(READ_JOB, ctx.now + 2_000, {}, { id: READ_JOB });
    } else if (!state?.next_read_at || state.next_read_at < ctx.now - HOUR) {
      const snapshot = await ctx.host.snapshot();
      hold(ctx, fence);
      scheduleRead(ctx, planOf(ctx, snapshot), zoneOf(ctx, snapshot));
    }
  } finally {
    if (holds(ctx.db, fence)) scheduleTick(ctx);
  }
};

const readPage = (db: OwnerDbReader, now: number): EmailPage => {
  const page = readEmailPage(db.one<{ json: string }>("SELECT json FROM email_page WHERE id = 1")?.json, now);
  const readAt = Math.max(
    page.readAt ?? 0,
    db.one<{ page_read_at: number | null }>("SELECT page_read_at FROM email_state WHERE id = 1")?.page_read_at ?? 0,
  );
  return readAt > 0 ? { ...page, readAt } : page;
};

const writePage = (ctx: OwnerContext, page: EmailPage): void => {
  ctx.db.run(
    `INSERT INTO email_page (id, json, updated_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
    JSON.stringify(page),
    ctx.now,
  );
};

/** Only ever moves forward, stamped when the read commits, apart from the page's items. */
const markPageRead = (ctx: OwnerContext, at: number): void => {
  ctx.db.run(
    "UPDATE email_state SET page_read_at = MAX(COALESCE(page_read_at, 0), ?), updated_at = ? WHERE id = 1",
    at,
    ctx.now,
  );
};

type PushRow = {
  push_id: string;
  item_id: string;
  title: string;
  body: string;
  accepted: string;
  unknown: string;
  state: string;
  attempts: number;
  next_at: number;
};

/**
 * `accepted`: the push service holds a ticket for at least one phone (not proof the phone showed it); `unknown`: a
 * send got no answer, so it may have reached a phone, and none holds a ticket.
 */
type PushState = "pending" | "accepted" | "unknown" | "no_phone" | "failed" | "canceled" | "disabled";

/**
 * Recorded with the page change that made the item urgent, and armed in the same synchronous step, so an
 * interruption before the first send still leaves a job that delivers it.
 */
const queueUrgentPush = (ctx: OwnerContext, item: EmailPageItem): string => {
  const pushId = `${item.id}:${ctx.now}`;
  ctx.jobs.schedule(PUSH_JOB, ctx.now + PUSH_RETRY_MS[0], {}, { id: PUSH_JOB });
  ctx.db.run(
    `INSERT INTO email_push_outbox (push_id, item_id, title, body, state, next_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?) ON CONFLICT (push_id) DO NOTHING`,
    pushId,
    item.id,
    item.title,
    item.gist.slice(0, 300),
    ctx.now,
    ctx.now,
    ctx.now,
  );
  return pushId;
};

const mergeIds = (...lists: readonly (readonly string[])[]): string[] => [...new Set(lists.flat())];

/**
 * Settles what attempt `attempt` learned. Tokens a ticket was issued for are merged into the row whatever happened
 * meanwhile; the state, schedule and the tokens left unanswered change only while this attempt still owns the row,
 * so a late answer can't overwrite a newer attempt's.
 */
const settlePush = (
  ctx: OwnerContext,
  pushId: string,
  attempt: number,
  outcome: { state: PushState; accepted: readonly string[]; unknown: readonly string[]; nextAt: number },
): PushState | null => {
  const current = ctx.db.one<PushRow>("SELECT * FROM email_push_outbox WHERE push_id = ?", pushId);
  if (!current) return null;
  const accepted = mergeIds(idList(current.accepted), outcome.accepted);
  if (current.attempts !== attempt || current.state !== "pending") {
    ctx.db.run("UPDATE email_push_outbox SET accepted = ?, updated_at = ? WHERE push_id = ?", JSON.stringify(accepted), Date.now(), pushId);
    return null;
  }
  const unknown = outcome.unknown.filter((token) => !accepted.includes(token));
  const state = outcome.state === "unknown" && unknown.length === 0 ? (accepted.length > 0 ? "accepted" : "failed") : outcome.state;
  ctx.db.run(
    "UPDATE email_push_outbox SET state = ?, accepted = ?, unknown = ?, next_at = ?, updated_at = ? WHERE push_id = ? AND attempts = ?",
    state,
    JSON.stringify(accepted),
    JSON.stringify(unknown),
    outcome.nextAt,
    Date.now(),
    pushId,
    attempt,
  );
  return state;
};

const deliverPush = async (ctx: OwnerContext, pushId: string): Promise<PushState> => {
  const row = ctx.db.one<PushRow>("SELECT * FROM email_push_outbox WHERE push_id = ?", pushId);
  if (!row) return "canceled";
  if (row.state !== "pending") return row.state as PushState;
  if (row.next_at > Date.now()) return "pending";
  const accepted = idList(row.accepted);
  const unanswered = idList(row.unknown);
  const item = readPage(ctx.db, ctx.now).items.find((entry) => entry.id === row.item_id);
  if (!item?.urgent) {
    return settlePush(ctx, pushId, row.attempts, { state: "canceled", accepted: [], unknown: unanswered, nextAt: row.next_at }) ?? "canceled";
  }
  const tokens = livePushTokens(ctx).filter((token) => !accepted.includes(token.token));
  if (tokens.length === 0) {
    const state: PushState = accepted.length > 0 ? "accepted" : unanswered.length > 0 ? "unknown" : "no_phone";
    return settlePush(ctx, pushId, row.attempts, { state, accepted: [], unknown: unanswered, nextAt: row.next_at }) ?? state;
  }
  const conversationId = readMainConversationId(ctx.db);
  const data: EmailPushData = { kind: EMAIL_PUSH_KIND, itemId: row.item_id, ...(conversationId ? { conversationId } : {}) };
  const collapse = `email:${row.item_id}`.slice(0, 64);
  const attempt = row.attempts + 1;
  const leaseUntil = Date.now() + (PUSH_RETRY_MS[row.attempts] ?? 30 * MIN);
  ctx.db.run(
    "UPDATE email_push_outbox SET attempts = ?, next_at = ?, updated_at = ? WHERE push_id = ? AND attempts = ? AND state = 'pending'",
    attempt,
    leaseUntil,
    Date.now(),
    pushId,
    row.attempts,
  );
  ctx.jobs.schedule(PUSH_JOB, leaseUntil, {}, { id: PUSH_JOB });
  const sent = await sendPushTickets(
    ctx,
    tokens,
    tokens.map((token) => ({
      to: token.token,
      title: row.title,
      body: row.body,
      data,
      sound: "default",
      priority: "high",
      ...(token.platform === "android"
        ? { tag: collapse }
        : { threadId: "stella-email", collapseId: collapse, interruptionLevel: "time-sensitive" }),
    })),
  );
  const outcomes = sent.outcomes;
  const ticketed = tokens.filter((_token, index) => outcomes[index] === "accepted").map((token) => token.token);
  const lost = sent.replyLost
    ? tokens.filter((_token, index) => outcomes[index] !== "accepted").map((token) => token.token)
    : [];
  const unknown = mergeIds(unanswered.filter((token) => !ticketed.includes(token)), lost);
  if (outcomes.includes("misconfigured")) log("push_misconfigured", { owner: ctx.ownerId.slice(0, 12) });
  // A batch the service answered without readable tickets was taken: sending it again would only repeat it.
  const taken = sent.replyLost === true && sent.delivered;
  const retrying = !taken && outcomes.some((outcome) => outcome === "failed" || outcome === "misconfigured");
  const delay = PUSH_RETRY_MS[row.attempts];
  const anyTicket = accepted.length + ticketed.length > 0;
  const state: PushState = outcomes.every((outcome) => outcome === "disabled")
    ? "disabled"
    : retrying && delay !== undefined
      ? "pending"
      : anyTicket
        ? "accepted"
        : unknown.length > 0
          ? "unknown"
          : "failed";
  const nextAt = Date.now() + (delay ?? 0);
  const settled = settlePush(ctx, pushId, attempt, { state, accepted: ticketed, unknown, nextAt });
  if (settled === null) return "pending";
  if (settled === "pending") ctx.jobs.schedule(PUSH_JOB, nextAt, {}, { id: PUSH_JOB });
  if (settled === "failed") log("push_failed", { owner: ctx.ownerId.slice(0, 12), attempts: attempt });
  return settled;
};

const runPushRetry = async (ctx: OwnerContext): Promise<void> => {
  const fence = admit(ctx.db);
  if (!fence) return;
  const due = ctx.db.all<{ push_id: string }>(
    "SELECT push_id FROM email_push_outbox WHERE state = 'pending' AND next_at <= ? ORDER BY next_at ASC LIMIT 20",
    Date.now(),
  );
  for (const row of due) {
    if (!holds(ctx.db, fence)) return;
    await deliverPush(ctx, row.push_id).catch((error: unknown) => log("push_failed", { message: errorText(error) }));
  }
  const next = ctx.db.one<{ at: number | null }>("SELECT MIN(next_at) AS at FROM email_push_outbox WHERE state = 'pending'")?.at;
  if (next && holds(ctx.db, fence)) ctx.jobs.schedule(PUSH_JOB, Math.max(next, Date.now() + 1_000), {}, { id: PUSH_JOB });
};

const pageState = (ctx: Reader): EmailPageState => {
  const state = stateOf(ctx.db);
  const on = state?.enabled === 1;
  const accounts = ctx.db.all<{ email: string }>("SELECT email FROM email_accounts ORDER BY created_at").map((row) => row.email);
  const fake = fakeGmailInboxes(ctx);
  const google = fake.length > 0 ? [] : stellaGoogleAccounts(ctx.db, "gmail");
  const gmailConnected =
    fake.length > 0 ? fake : google.filter((account) => account.connected).map((account) => account.email ?? account.label);
  return {
    enabled: on,
    accounts,
    page: readPage(ctx.db, ctx.now),
    unread: on ? unreadIncoming(ctx.db) : 0,
    ...(on && state?.next_read_at ? { nextReadAt: state.next_read_at } : {}),
    gmailConnected,
    needsReconnect: gmailConnected.length === 0 && (google.length > 0 || composioGmailOnly(ctx.db)),
    rules: rulesOf(ctx.db).map(toRule),
  };
};

type ToolArgs = Record<string, unknown>;

const text = (args: ToolArgs, key: string, max: number): string =>
  typeof args[key] === "string" ? (args[key] as string).trim().slice(0, max) : "";

const accountFor = async (ctx: OwnerContext, wanted: string): Promise<LiveAccount> => {
  const accounts = await liveAccounts(ctx);
  const account = wanted ? accounts.find((entry) => entry.email === wanted.toLowerCase()) : accounts.length === 1 ? accounts[0] : undefined;
  if (account) return account;
  throw new RpcError(
    "NOT_FOUND",
    accounts.length === 0
      ? "No Gmail is connected through Stella."
      : wanted
        ? `${wanted} isn't connected through Stella; connected: ${accounts.map((entry) => entry.email).join(", ")}.`
        : `Say which account: ${accounts.map((entry) => entry.email).join(", ")}.`,
  );
};

const googleFailure = (error: unknown): never => {
  if (error instanceof GoogleApiError) {
    throw new RpcError(
      error.status === 404 ? "NOT_FOUND" : "UNAVAILABLE",
      error.status === 404 ? "That email isn't in this account anymore." : error.message,
    );
  }
  throw error;
};

const attachmentsOf = (row: MailRow): string[] => {
  try {
    return row.attachments ? (JSON.parse(row.attachments) as string[]) : [];
  } catch {
    return [];
  }
};

const toYou = (row: MailRow): string => {
  if (addressesIn(row.to_line).includes(row.account)) return "to you";
  if (addressesIn(row.cc_line).includes(row.account)) return "cc you";
  return "not addressed to you";
};

const inbox = (ctx: OwnerContext, zone: string, full = false): string => {
  const rows = unreadRows(ctx.db);
  const incoming = rows.filter((row) => row.direction === "in");
  const sent = rows.filter((row) => row.direction === "out");
  const rules = new Map(rulesOf(ctx.db).map((rule) => [rule.rule_id, rule] as const));
  const multi = new Set(rows.map((row) => row.account)).size > 1 || ctx.db.all("SELECT email FROM email_accounts").length > 1;
  const page = readPage(ctx.db, ctx.now);
  const since = page.readAt;
  const lines: string[] = [];
  lines.push(
    incoming.length === 0 && sent.length === 0
      ? `No new mail since ${since ? clock(since, zone, true) : "Email was turned on"}.`
      : `${incoming.length} new email${incoming.length === 1 ? "" : "s"}${since ? ` since ${clock(since, zone, true)}` : ""} (times are the user's, ${zone}).`,
  );

  const bySender = new Map<string, MailRow[]>();
  for (const row of incoming) {
    const key = `${row.account}\u0000${row.from_address}`;
    bySender.set(key, [...(bySender.get(key) ?? []), row]);
  }
  const blocks: { at: number; text: string; ids: string[] }[] = [];
  const folded = new Set<string>();
  for (const group of bySender.values()) {
    const bulk = group.filter((row) => row.bulk === 1);
    if (bulk.length >= BULK_FOLD) {
      const latest = bulk[bulk.length - 1]!;
      const subjects = [...new Set(bulk.map((row) => row.subject))].reverse().slice(0, 4).map((subject) => `"${subject}"`);
      blocks.push({
        at: latest.received_at,
        text: `- ${latest.from_name || latest.from_address} <${latest.from_address}> ×${bulk.length} (mailing list${multi ? `, ${latest.account}` : ""}) — ${subjects.join(", ")}; latest ${clock(latest.received_at, zone, false)}, thread ${latest.thread_id}`,
        ids: bulk.map((row) => row.mail_id),
      });
      for (const row of bulk) folded.add(row.mail_id);
    }
  }
  // Threads are built from the mail in arrival order, across senders, so each thread's last row is its newest.
  const threadRows = new Map<string, MailRow[]>();
  for (const row of incoming) {
    if (folded.has(row.mail_id)) continue;
    const key = `${row.account}\u0000${row.thread_id}`;
    threadRows.set(key, [...(threadRows.get(key) ?? []), row]);
  }
  for (const thread of threadRows.values()) {
    const latest = thread[thread.length - 1]!;
    const flags = [
      toYou(latest),
      latest.bulk === 1 ? "mailing list" : "",
      wroteTo(ctx.db, latest.from_address) > 0 ? "a person they write to" : "",
      latest.woke ? "flagged as not able to wait" : "",
      latest.rule_id && rules.get(latest.rule_id) ? `matches rule ${latest.rule_id}` : "",
    ].filter(Boolean);
    const files = attachmentsOf(latest);
    blocks.push({
      at: latest.received_at,
      text: [
        `- ${clock(latest.received_at, zone, true)} · ${latest.from_name ? `${latest.from_name} <${latest.from_address}>` : latest.from_address} · "${latest.subject}"${thread.length > 1 ? ` (${thread.length} new in thread)` : ""} · ${flags.join(", ")}`,
        `  account ${latest.account} · thread ${latest.thread_id} · message ${latest.message_id}`,
        `  ${latest.snippet ? `"${latest.snippet}"` : "(no text)"}${files.length ? ` · attachments: ${files.join(", ")}` : ""}`,
      ].join("\n"),
      ids: thread.map((row) => row.mail_id),
    });
  }
  blocks.sort((a, b) => b.at - a.at);
  const shown = blocks.slice(0, INBOX_THREADS_SHOWN);
  if (shown.length > 0) lines.push("", ...shown.map((block) => block.text));
  if (blocks.length > shown.length) lines.push(`(${blocks.length - shown.length} more older threads not listed; search finds them.)`);
  const sentShown = sent.slice(-30);
  if (sent.length > 0) {
    lines.push("", "The user sent:");
    for (const row of [...sentShown].reverse()) {
      lines.push(`- ${clock(row.received_at, zone, true)} to ${row.to_line.slice(0, 160)} · "${row.subject}" · account ${row.account} · thread ${row.thread_id}`);
    }
  }
  const standing = pageAndRules(ctx.db, page);
  if (full || standing.digest !== toldDigest(ctx.db)) {
    lines.push("", standing.text);
    tellDigest(ctx, standing.digest);
  } else {
    lines.push("", `The Email page and the user's email rules are as at your last read (${pageCounts(page)}); email \`page\` with nothing to change shows them.`);
  }
  const readAt = Date.now();
  // Only what this answer showed is acknowledged; anything left out stays unread for the next inbox.
  const ids = [...shown.flatMap((block) => block.ids), ...sentShown.map((row) => row.mail_id)];
  eachIdBatch(ids, (batch) => ctx.db.run(`UPDATE email_mail SET read_at = ? WHERE read_at IS NULL AND mail_id IN ${ID_LIST_SQL}`, readAt, batch));
  if (pageNeverWritten(ctx.db)) writePage(ctx, page);
  markPageRead(ctx, readAt);
  return lines.join("\n");
};

const pageAndRules = (db: OwnerDbReader, page: EmailPage): { text: string; digest: string } => {
  const text = `${rulesText(db)}\n\n${describeEmailPage(page)}`;
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) hash = ((hash ^ BigInt(text.charCodeAt(index))) * 0x100000001b3n) & 0xffffffffffffffffn;
  return { text, digest: `${text.length}:${hash.toString(16)}` };
};

const toldDigest = (db: OwnerDbReader): string | null =>
  db.one<{ told_digest: string | null }>("SELECT told_digest FROM email_state WHERE id = 1")?.told_digest ?? null;

const tellDigest = (ctx: OwnerContext, digest: string): void => {
  ctx.db.run("UPDATE email_state SET told_digest = ? WHERE id = 1", digest);
};

const pageCounts = (page: EmailPage): string =>
  EMAIL_PAGE_SECTIONS.map((section) => `${page.items.filter((item) => item.section === section).length} ${section}`).join(", ") +
  `, ${page.ignored.count} ignored`;

const readThreadText = async (ctx: OwnerContext, zone: string, args: ToolArgs): Promise<string> => {
  const thread = text(args, "thread", 128);
  if (!thread) throw new RpcError("BAD_REQUEST", "read needs a thread (and its account).");
  const account = await accountFor(ctx, text(args, "account", 320));
  const messages = await gmailReadThread(await account.get(), thread).catch(googleFailure);
  if (!messages || messages.length === 0) throw new RpcError("NOT_FOUND", "That thread isn't in this account anymore.");
  const shown = messages.map((message) => message.id).filter(Boolean);
  const readAt = Date.now();
  eachIdBatch(shown, (batch) =>
    ctx.db.run(
      `UPDATE email_mail SET read_at = ? WHERE account = ? AND read_at IS NULL AND message_id IN ${ID_LIST_SQL}`,
      readAt,
      account.email,
      batch,
    ),
  );
  let budget = THREAD_TEXT_CHARS;
  const parts: string[] = [];
  for (const message of [...messages].reverse()) {
    const body = message.text.slice(0, Math.min(MESSAGE_TEXT_CHARS, Math.max(0, budget)));
    budget -= body.length;
    parts.unshift(
      [
        `${message.draft ? "[draft] " : ""}From ${message.fromName ? `${message.fromName} <${message.fromAddress}>` : message.fromAddress} · ${clock(message.receivedAt, zone, true)} · message ${message.id}`,
        `To: ${message.to}${message.cc ? ` · Cc: ${message.cc}` : ""}`,
        ...(message.attachments.length ? [`Attachments: ${message.attachments.join(", ")}`] : []),
        body || "(earlier text left out)",
      ].join("\n"),
    );
  }
  return [`"${messages[0]!.subject}" · account ${account.email} · thread ${thread}`, "", parts.join("\n\n---\n\n")].join("\n");
};

const searchText = async (ctx: OwnerContext, zone: string, args: ToolArgs): Promise<string> => {
  const query = text(args, "query", 300);
  if (!query) throw new RpcError("BAD_REQUEST", "search needs a query (Gmail search syntax).");
  enforceOwnerRateLimit(ctx.db, ctx.now, "email.search", { count: 60, windowMs: HOUR }, "Too many searches. Try again later.");
  const accounts = await liveAccounts(ctx);
  if (accounts.length === 0) throw new RpcError("NOT_FOUND", "No Gmail is connected through Stella.");
  const wanted = text(args, "account", 320).toLowerCase();
  const found = (
    await Promise.all(
      accounts
        .filter((account) => !wanted || account.email === wanted)
        .map(async (account) => {
          try {
            return (await gmailSearch(await account.get(), query, SEARCH_PER_ACCOUNT)).map((mail) => ({ ...mail, account: account.email }));
          } catch (error) {
            log("search_failed", { message: errorText(error) });
            return [];
          }
        }),
    )
  )
    .flat()
    .sort((a, b) => b.receivedAt - a.receivedAt)
    .slice(0, SEARCH_SHOWN);
  if (found.length === 0) return `Nothing matches ${JSON.stringify(query)}.`;
  return [
    `${found.length} match${found.length === 1 ? "" : "es"} for ${JSON.stringify(query)}, newest first:`,
    ...found.map(
      (mail) =>
        `- ${clock(mail.receivedAt, zone, true)} · ${mail.fromName || mail.fromAddress} · "${mail.subject}"${mail.labelIds.includes("UNREAD") ? " · unread" : ""}${mail.labelIds.includes("INBOX") ? "" : " · archived"}\n  account ${mail.account} · thread ${mail.threadId} · message ${mail.id}\n  "${mail.snippet}"`,
    ),
  ].join("\n");
};

const header = (headers: unknown, name: string): string => {
  if (!Array.isArray(headers)) return "";
  const found = headers.find(
    (entry) => entry && typeof entry === "object" && String((entry as Record<string, unknown>).name).toLowerCase() === name.toLowerCase(),
  ) as Record<string, unknown> | undefined;
  return typeof found?.value === "string" ? found.value : "";
};

const sameText = (text: string): string => text.replace(/\r/gu, "").replace(/\s+/gu, " ").trim();

type ReplyTarget = {
  sender: string;
  others: string[];
  subject: string;
  threadId: string;
  /** The answered message's own RFC Message-ID and References, for threading. */
  rfcId: string;
  references: string;
};

const replyTarget = async (get: Fetcher, account: string, messageId: string, all: boolean): Promise<ReplyTarget> => {
  const original = (await get(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=metadata&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References`,
  )) as Record<string, unknown>;
  const headers = original.payload && typeof original.payload === "object" ? (original.payload as Record<string, unknown>).headers : undefined;
  const sender = header(headers, "Reply-To") || header(headers, "From");
  const others = all
    ? [...new Set([...addressesIn(header(headers, "To")), ...addressesIn(header(headers, "Cc"))])].filter(
        (address) => address !== account && address !== parseAddress(sender).address,
      )
    : [];
  return {
    sender,
    others,
    subject: header(headers, "Subject"),
    threadId: typeof original.threadId === "string" ? original.threadId : "",
    rfcId: header(headers, "Message-ID").trim(),
    references: header(headers, "References").trim(),
  };
};

const envelopeFor = (target: ReplyTarget, body: string, messageId: string): ReplyEnvelope => {
  if (!target.sender.trim()) throw new RpcError("NOT_FOUND", "That email has no sender to answer.");
  return {
    v: 1,
    threadId: target.threadId,
    replyTo: messageId,
    to: addressEntries(target.sender).length > 0 ? addressEntries(target.sender) : [target.sender.trim()],
    cc: target.others,
    subject: /^re:/iu.test(target.subject.trim()) ? target.subject.trim() : `Re: ${target.subject.trim()}`,
    body,
    inReplyTo: target.rfcId,
    references: target.rfcId ? (target.references ? `${target.references} ${target.rfcId}` : target.rfcId) : target.references,
  };
};

const recipientsOf = (envelope: ReplyEnvelope): string => [...envelope.to, ...envelope.cc].join(", ");

const replyArgs = (args: ToolArgs, mode: "send" | "draft"): { messageId: string; body: string } => {
  const messageId = text(args, "message", 128);
  const body = typeof args.body === "string" ? args.body.trim().slice(0, 20_000) : "";
  if (!messageId || !body) throw new RpcError("BAD_REQUEST", `${mode} needs the message it answers and a body.`);
  return { messageId, body };
};

/** The draft's envelope is recorded with its revision (Gmail's message id), which changes whenever it is edited. */
const draftReply = async (ctx: OwnerContext, args: ToolArgs): Promise<string> => {
  const { messageId, body } = replyArgs(args, "draft");
  enforceOwnerRateLimit(ctx.db, ctx.now, "email.mail.reply", { count: 30, windowMs: HOUR }, "Too many emails sent. Try again later.");
  const account = await accountFor(ctx, text(args, "account", 320));
  const get = await account.get();
  try {
    const envelope = envelopeFor(await replyTarget(get, account.email, messageId, args.all === true), body, messageId);
    const created = await gmailCreateReplyDraft(get, envelope);
    if (!created.draftId || !created.messageId) throw new RpcError("UNAVAILABLE", "Gmail saved the draft without telling Stella its id.");
    ctx.db.run(
      `INSERT INTO email_drafts (account, draft_id, message_id, body_hash, envelope, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (account, draft_id) DO UPDATE SET message_id = excluded.message_id, body_hash = excluded.body_hash,
         envelope = excluded.envelope`,
      account.email,
      created.draftId,
      created.messageId,
      await sha256Hex(sameText(body)),
      JSON.stringify(envelope),
      ctx.now,
    );
    log("drafted", { owner: ctx.ownerId.slice(0, 12) });
    return `Saved a draft in ${account.email} to ${recipientsOf(envelope)}, in the thread (draft ${created.draftId}).`;
  } catch (error) {
    if (error instanceof RpcError) throw error;
    return googleFailure(error);
  }
};

type SendRow = {
  intent_id: string;
  account: string;
  message_id: string;
  draft_id: string | null;
  state: string;
  started_at: number;
  finished_at: number | null;
  sent_id: string | null;
  envelope: string | null;
  claim: string | null;
  dispatched_at: number | null;
};

/** The stored plan of one send intent: the approved envelope and the identity every try of it carries. */
type SendPlan = { envelope: ReplyEnvelope; identity: SendIdentity };

/** What a settled intent keeps: enough to find its send in Gmail later, none of its text or addresses. */
type SendTrace = { threadId: string; identity: SendIdentity };

/** `email_drafts.body_hash` of a draft whose send settled: it is never approved again. */
const SPENT_DRAFT = "spent";

/** Rewrites a stored plan (or an older trace) as its trace. */
const TRACE_SQL = `CASE WHEN json_valid(envelope) THEN json_object(
    'threadId', COALESCE(json_extract(envelope, '$.envelope.threadId'), json_extract(envelope, '$.threadId'), ''),
    'identity', json_extract(envelope, '$.identity')) END`;

const sendRow = (db: OwnerDbReader, intentId: string): SendRow | null =>
  db.one<SendRow>("SELECT * FROM email_sends WHERE intent_id = ?", intentId);

const parsePlan = (value: string | null): SendPlan | null => {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as { envelope?: unknown; identity?: Partial<SendIdentity> };
    const envelope = parseEnvelope(JSON.stringify(parsed.envelope ?? null));
    const identity = parsed.identity;
    if (!envelope || typeof identity?.messageId !== "string" || typeof identity.sendKey !== "string") return null;
    return { envelope, identity: { messageId: identity.messageId, sendKey: identity.sendKey } };
  } catch {
    return null;
  }
};

const parseTrace = (value: string | null): SendTrace | null => {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as { threadId?: unknown; envelope?: { threadId?: unknown }; identity?: Partial<SendIdentity> };
    const identity = parsed.identity;
    if (typeof identity?.messageId !== "string" || typeof identity.sendKey !== "string") return null;
    const threadId =
      typeof parsed.threadId === "string" ? parsed.threadId : typeof parsed.envelope?.threadId === "string" ? parsed.envelope.threadId : "";
    return { threadId, identity: { messageId: identity.messageId, sendKey: identity.sendKey } };
  } catch {
    return null;
  }
};

const UNKNOWN_SEND =
  "Not sent again: an earlier try of this reply was handed to Gmail and Gmail can't confirm whether it went out (a missing Sent copy doesn't prove it didn't). Check the thread with the user; to send it anyway, draft it again and send that new draft.";

const busySend = (): never => {
  throw new RpcError("CONFLICT", "This reply is being sent right now; it is not sent twice. Check the thread in a minute.");
};

const alreadySent = (row: SendRow, account: string): string =>
  `Already sent from ${account} (${new Date(row.finished_at ?? row.started_at).toISOString()}); not sent again.`;

/** A settled send keeps only its trace, and the draft it sent can't be approved again. */
const trimSettled = (ctx: OwnerContext, intentId: string): void => {
  ctx.db.run(`UPDATE email_sends SET envelope = ${TRACE_SQL} WHERE intent_id = ? AND state IN ('sent', 'unknown')`, intentId);
  ctx.db.run(
    `UPDATE email_drafts SET envelope = NULL, body_hash = ?
      WHERE EXISTS (SELECT 1 FROM email_sends s WHERE s.intent_id = ? AND s.state IN ('sent', 'unknown')
        AND s.account = email_drafts.account AND s.draft_id = email_drafts.draft_id)`,
    SPENT_DRAFT,
    intentId,
  );
};

const settleSend = (ctx: OwnerContext, intentId: string, claim: string, state: "sent" | "unknown", sentId = ""): void => {
  ctx.db.run(
    "UPDATE email_sends SET state = ?, finished_at = ?, sent_id = ?, claim = NULL WHERE intent_id = ? AND claim = ?",
    state,
    Date.now(),
    sentId || null,
    intentId,
    claim,
  );
  trimSettled(ctx, intentId);
};

/** Gives the lease back while keeping the intent and its identity, so the next try reconciles at once. */
const pauseSend = (ctx: OwnerContext, intentId: string, claim: string): void => {
  ctx.db.run("UPDATE email_sends SET started_at = 0, claim = NULL WHERE intent_id = ? AND claim = ? AND state = 'sending'", intentId, claim);
};

const releaseSend = (ctx: OwnerContext, intentId: string, claim: string): void => {
  ctx.db.run("DELETE FROM email_sends WHERE intent_id = ? AND claim = ? AND state = 'sending'", intentId, claim);
};

/** Gmail refused the request itself, so it wasn't accepted for delivery. A timeout, a 5xx or a lost answer may have been. */
const definitelyRejected = (error: unknown): boolean =>
  error instanceof GoogleApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;

const leased = (row: SendRow, now: number): boolean => row.state === "sending" && row.claim !== null && now - row.started_at < SEND_LEASE_MS;

type Prior = { answer: string } | { resume: SendRow } | null;

/**
 * What earlier intents of the same approval settle. Sent is final; a try that may have reached Gmail is looked for
 * again and otherwise stays unknown; a lone intent that is not running is resumed; several open intents of one
 * approval (left by servers that keyed sends by the call's wording) can't be told apart and become unknown.
 */
const priorSend = async (ctx: OwnerContext, get: Fetcher, account: string, rows: SendRow[]): Promise<Prior> => {
  if (rows.length === 0) return null;
  const sent = rows.find((row) => row.state === "sent");
  if (sent) return { answer: alreadySent(sent, account) };
  const now = Date.now();
  if (rows.some((row) => leased(row, now))) busySend();
  const open = rows.filter((row) => row.state === "sending");
  for (const row of open) {
    if (row.dispatched_at !== null) continue;
    ctx.db.run("DELETE FROM email_sends WHERE intent_id = ? AND state = 'sending' AND dispatched_at IS NULL AND claim IS ? AND started_at = ?", row.intent_id, row.claim, row.started_at);
  }
  const left = rows.filter((row) => row.state !== "sending" || row.dispatched_at !== null);
  if (left.length === 0) return null;
  if (left.length === 1 && left[0]!.state === "sending" && parsePlan(left[0]!.envelope)) return { resume: left[0]! };
  for (const row of left) {
    if (row.state !== "sending") continue;
    ctx.db.run(
      "UPDATE email_sends SET state = 'unknown', finished_at = ?, claim = NULL WHERE intent_id = ? AND state = 'sending' AND claim IS ? AND started_at = ?",
      now,
      row.intent_id,
      row.claim,
      row.started_at,
    );
    trimSettled(ctx, row.intent_id);
  }
  for (const row of left) {
    const trace = parseTrace(row.envelope);
    if (!trace) continue;
    let found: string | null = null;
    try {
      found = await gmailFindSent(get, trace.threadId, trace.identity);
    } catch (error) {
      log("send_recheck_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
    }
    if (!found) continue;
    ctx.db.run(
      "UPDATE email_sends SET state = 'sent', sent_id = ?, finished_at = ?, claim = NULL WHERE intent_id = ? AND state IN ('unknown', 'sending')",
      found,
      Date.now(),
      row.intent_id,
    );
    trimSettled(ctx, row.intent_id);
    return { answer: `Already sent from ${account}; the earlier try went through, so it was not sent again.` };
  }
  return { answer: UNKNOWN_SEND };
};

type Approval = { envelope: ReplyEnvelope } | { refusal: string };

/**
 * A named draft counts only when it is still the exact revision Stella saved with its envelope. A draft saved before
 * envelopes were recorded counts only when its revision, text and Stella's own record of it all still agree and Gmail
 * shows it answering the named message in that message's thread; otherwise it needs approving again.
 */
const approvedDraft = async (
  ctx: OwnerContext,
  get: Fetcher,
  account: string,
  input: { messageId: string; body: string; bodyHash: string; draftId: string },
): Promise<Approval> => {
  const made = ctx.db.one<{ message_id: string; body_hash: string; envelope: string | null }>(
    "SELECT message_id, body_hash, envelope FROM email_drafts WHERE account = ? AND draft_id = ?",
    account,
    input.draftId,
  );
  if (made?.body_hash === SPENT_DRAFT) {
    return { refusal: `Nothing was sent: draft ${input.draftId} was already sent by Stella, or may have been. Check the thread with the user.` };
  }
  const draft = await gmailGetDraft(get, input.draftId);
  if (!draft) {
    return {
      refusal: `Nothing was sent: draft ${input.draftId} isn't in ${account} anymore (sent or deleted in Gmail). Check the thread, and draft the reply again if it still needs one.`,
    };
  }
  const changed = (): Approval => ({
    refusal: [
      `Nothing was sent: Gmail draft ${input.draftId} no longer matches the reply the user approved (it was changed in Gmail, or the text differs). It stays in Gmail as it is. It now reads:`,
      sameText(draft.text).slice(0, 2_000) || "(empty)",
      "Ask the user which version to send.",
    ].join("\n"),
  });
  if (!made) {
    return {
      refusal: `Nothing was sent: draft ${input.draftId} wasn't saved by Stella with the reply the user approved, so it isn't sent from here. Draft the reply again and send that draft once the user approves it, or the user sends it from Gmail.`,
    };
  }
  const saved = parseEnvelope(made.envelope);
  if (saved) {
    if (saved.replyTo !== input.messageId) {
      return { refusal: `Nothing was sent: draft ${input.draftId} answers message ${saved.replyTo}, not ${input.messageId}.` };
    }
    if (sameText(saved.body) !== sameText(input.body) || draft.messageId !== made.message_id) return changed();
    return { envelope: saved };
  }
  if (made.message_id !== draft.messageId || made.body_hash !== input.bodyHash || sameText(draft.text) !== sameText(input.body)) return changed();
  const to = addressEntries(draft.to);
  if (to.length === 0) return changed();
  const target = await replyTarget(get, account, input.messageId, false);
  if (!target.rfcId || draft.threadId !== target.threadId || draft.inReplyTo.trim() !== target.rfcId) {
    return {
      refusal: `Nothing was sent: draft ${input.draftId} was saved before Stella recorded which email a draft answers, and Gmail doesn't show it answering message ${input.messageId}. Draft the reply again and send that draft once the user approves it.`,
    };
  }
  return {
    envelope: {
      v: 1,
      threadId: draft.threadId,
      replyTo: input.messageId,
      to,
      cc: addressEntries(draft.cc),
      subject: draft.subject.trim(),
      body: input.body,
      inReplyTo: target.rfcId,
      references: draft.references.trim(),
    },
  };
};

/**
 * One send per approval. A saved draft is approved once, by its id, whatever else the call says; a reply sent
 * directly is approved by its exact envelope. The intent stores the envelope and the send's own Message-ID before
 * Gmail is called, and the claim is checked right before dispatch. A try handed to Gmail is never repeated: it is
 * settled by finding that identity in Gmail and otherwise stays unknown, unless Gmail refused the request itself.
 * Editable drafts are left as they are.
 */
const sendReply = async (ctx: OwnerContext, args: ToolArgs): Promise<string> => {
  const { messageId, body } = replyArgs(args, "send");
  enforceOwnerRateLimit(ctx.db, ctx.now, "email.mail.reply", { count: 30, windowMs: HOUR }, "Too many emails sent. Try again later.");
  const account = await accountFor(ctx, text(args, "account", 320));
  const draftId = text(args, "draft", 128);
  const bodyHash = await sha256Hex(sameText(body));
  const get = await account.get();

  let direct: ReplyEnvelope | null = null;
  let intentId: string;
  let priors: () => SendRow[];
  if (draftId) {
    intentId = await sha256Hex(JSON.stringify(["draft", account.email, draftId]));
    priors = () => ctx.db.all<SendRow>("SELECT * FROM email_sends WHERE account = ? AND draft_id = ?", account.email, draftId);
  } else {
    try {
      direct = envelopeFor(await replyTarget(get, account.email, messageId, args.all === true), body, messageId);
    } catch (error) {
      if (error instanceof RpcError) throw error;
      return googleFailure(error);
    }
    intentId = await sha256Hex(JSON.stringify(["reply", account.email, direct]));
    const worded = await Promise.all([true, false].map((all) => sha256Hex(JSON.stringify([account.email, messageId, "", bodyHash, all]))));
    priors = () => ctx.db.all<SendRow>("SELECT * FROM email_sends WHERE intent_id IN (?, ?, ?)", intentId, ...worded);
  }

  const prior = await priorSend(ctx, get, account.email, priors());
  if (prior && "answer" in prior) return prior.answer;

  let plan: SendPlan;
  let claim = crypto.randomUUID();
  let handedOver: number | null = null;
  if (prior) {
    const row = prior.resume;
    ctx.db.run(
      "UPDATE email_sends SET claim = ?, started_at = ? WHERE intent_id = ? AND state = 'sending' AND claim IS ? AND started_at = ?",
      claim,
      Date.now(),
      row.intent_id,
      row.claim,
      row.started_at,
    );
    if (sendRow(ctx.db, row.intent_id)?.claim !== claim) busySend();
    intentId = row.intent_id;
    plan = parsePlan(row.envelope)!;
    handedOver = row.dispatched_at;
  } else {
    let envelope: ReplyEnvelope;
    if (direct) {
      envelope = direct;
    } else {
      let approval: Approval;
      try {
        approval = await approvedDraft(ctx, get, account.email, { messageId, body, bodyHash, draftId });
      } catch (error) {
        if (error instanceof RpcError) throw error;
        return googleFailure(error);
      }
      if ("refusal" in approval) return approval.refusal;
      envelope = approval.envelope;
    }
    const raced = priors();
    if (raced.length > 0) {
      const settled = await priorSend(ctx, get, account.email, raced);
      if (settled && "answer" in settled) return settled.answer;
      busySend();
    }
    plan = { envelope, identity: sendIdentity() };
    ctx.db.run(
      `INSERT INTO email_sends (intent_id, account, message_id, draft_id, state, started_at, envelope, claim)
       VALUES (?, ?, ?, ?, 'sending', ?, ?, ?)`,
      intentId,
      account.email,
      messageId,
      draftId || null,
      Date.now(),
      JSON.stringify(plan),
      claim,
    );
  }
  const recipients = recipientsOf(plan.envelope);
  const keptDraft = draftId
    ? ` Gmail still lists draft ${draftId}; Stella removes it once the Email page lets go of it, unless it was edited in Gmail.`
    : "";

  if (handedOver !== null) {
    let found: string | null;
    try {
      found = await gmailFindSent(get, plan.envelope.threadId, plan.identity);
    } catch (error) {
      pauseSend(ctx, intentId, claim);
      log("send_reconcile_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
      throw new RpcError("UNAVAILABLE", "Gmail couldn't be checked for the earlier try of this reply; nothing was sent again. Try again shortly.");
    }
    if (found) {
      settleSend(ctx, intentId, claim, "sent", found);
      return `Already sent from ${account.email} to ${recipients}; the earlier try went through, so it was not sent again.${keptDraft}`;
    }
    if (Date.now() - handedOver < SEND_SETTLE_MS) {
      pauseSend(ctx, intentId, claim);
      throw new RpcError(
        "UNAVAILABLE",
        "An earlier try of this reply was handed to Gmail moments ago and Gmail doesn't show it yet; nothing was sent again. Try again in a few minutes.",
      );
    }
    settleSend(ctx, intentId, claim, "unknown");
    log("send_unknown", { owner: ctx.ownerId.slice(0, 12) });
    return UNKNOWN_SEND;
  }

  // The fence: nothing awaits between this check, the dispatch stamp and the call to Gmail.
  const current = sendRow(ctx.db, intentId);
  if (current?.state !== "sending" || current.claim !== claim || current.dispatched_at !== null) busySend();
  ctx.db.run("UPDATE email_sends SET dispatched_at = ? WHERE intent_id = ? AND claim = ?", Date.now(), intentId, claim);
  let sentId: string;
  try {
    sentId = (await gmailSendEnvelope(get, plan.envelope, plan.identity)).id;
  } catch (error) {
    if (definitelyRejected(error)) {
      releaseSend(ctx, intentId, claim);
      return googleFailure(error);
    }
    pauseSend(ctx, intentId, claim);
    log("send_uncertain", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
    throw new RpcError(
      "UNAVAILABLE",
      "Gmail didn't confirm the send, so it may or may not have gone out. Sending the same reply again checks Gmail for this exact reply first and never sends it twice.",
    );
  }
  settleSend(ctx, intentId, claim, "sent", sentId);
  log("sent", { owner: ctx.ownerId.slice(0, 12) });
  return `Sent from ${account.email} to ${recipients}, in the thread.${keptDraft}`;
};

/**
 * A draft send ages out with Stella's record of the draft, so neither can approve it again. A direct reply has no
 * such record: its settled intent, already only an identity and thread, stays as the tombstone that refuses the same
 * reply later. A try handed to Gmail that nobody came back for becomes unknown. Unsent drafts' envelopes age out.
 */
const pruneSends = (ctx: OwnerContext): void => {
  const now = Date.now();
  const stale = ctx.db.all<{ intent_id: string }>(
    `SELECT intent_id FROM email_sends WHERE state = 'sending' AND dispatched_at IS NOT NULL AND dispatched_at < ?
      AND (claim IS NULL OR started_at < ?)`,
    now - SEND_SETTLE_MS,
    now - SEND_LEASE_MS,
  );
  for (const { intent_id } of stale) {
    ctx.db.run("UPDATE email_sends SET state = 'unknown', finished_at = ?, claim = NULL WHERE intent_id = ? AND state = 'sending'", now, intent_id);
    trimSettled(ctx, intent_id);
  }
  ctx.db.run(
    "DELETE FROM email_sends WHERE state = 'sending' AND dispatched_at IS NULL AND (claim IS NULL OR started_at < ?)",
    now - SEND_LEASE_MS,
  );
  const old = now - SEND_KEEP_MS;
  ctx.db.run(
    `DELETE FROM email_drafts WHERE EXISTS (SELECT 1 FROM email_sends s WHERE s.account = email_drafts.account
       AND s.draft_id = email_drafts.draft_id AND s.state IN ('sent', 'unknown') AND COALESCE(s.finished_at, s.started_at) < ?)`,
    old,
  );
  ctx.db.run(
    "DELETE FROM email_sends WHERE draft_id IS NOT NULL AND state IN ('sent', 'unknown') AND COALESCE(finished_at, started_at) < ?",
    old,
  );
  ctx.db.run(
    `DELETE FROM email_drafts WHERE created_at < ?
       AND NOT EXISTS (SELECT 1 FROM email_sends s WHERE s.account = email_drafts.account AND s.draft_id = email_drafts.draft_id)
       AND NOT EXISTS (SELECT 1 FROM email_draft_cleanup c WHERE c.account = email_drafts.account
         AND c.draft_id = email_drafts.draft_id AND c.state IN ('pending', 'deleting'))`,
    old,
  );
};

const archive = async (ctx: OwnerContext, args: ToolArgs): Promise<string> => {
  const threads = Array.isArray(args.threads) ? args.threads.slice(0, 100) : [];
  if (threads.length === 0) throw new RpcError("BAD_REQUEST", "archive needs threads: [{ account, thread }].");
  enforceOwnerRateLimit(ctx.db, ctx.now, "email.archive", { count: 200, windowMs: HOUR }, "Too many changes. Try again later.");
  const back = args.undo === true;
  const accounts = await liveAccounts(ctx);
  let done = 0;
  const failed: string[] = [];
  for (const entry of threads) {
    const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const thread = typeof record.thread === "string" ? record.thread.trim() : "";
    const accountEmail = typeof record.account === "string" ? record.account.trim().toLowerCase() : "";
    const account = accounts.find((candidate) => candidate.email === accountEmail) ?? (accounts.length === 1 ? accounts[0] : undefined);
    if (!thread || !account) {
      failed.push(thread || "(missing thread)");
      continue;
    }
    try {
      await gmailSetThreadInbox(await account.get(), thread, back);
      done += 1;
    } catch (error) {
      failed.push(`${thread} (${errorText(error)})`);
    }
  }
  return `${back ? "Put back in the inbox" : "Archived"}: ${done} thread${done === 1 ? "" : "s"}.${failed.length ? ` Not done: ${failed.join(", ")}.` : ""}`;
};

type DraftRef = { draftId: string; accounts: string[] | null };

const draftRefs = (page: EmailPage): DraftRef[] =>
  page.items.flatMap((item) => {
    if (!item.draftId) return [];
    const accounts = [...new Set((item.threads ?? []).map((thread) => thread.account))];
    return [{ draftId: item.draftId, accounts: accounts.length > 0 ? accounts : null }];
  });

const sharesAccount = (a: string[] | null, b: string[] | null): boolean =>
  a === null || b === null || a.some((account) => b.includes(account));

const referenced = (page: EmailPage, account: string, draftId: string): boolean =>
  draftRefs(page).some((ref) => ref.draftId === draftId && sharesAccount(ref.accounts, [account]));

/**
 * A draft that is being deleted, was deleted, or was kept because it changed in Gmail can't come back onto the page;
 * one still only queued for deletion is kept instead. Deletion records survive Email off/on, so a reattached draft
 * is always checked against any deletion still outstanding.
 */
const reattachDrafts = (ctx: OwnerContext, before: EmailPage, update: EmailPageUpdate): string[] => {
  const problems: string[] = [];
  for (const raw of update.items ?? []) {
    const record = raw as Record<string, unknown>;
    const draftId = typeof record.draftId === "string" ? record.draftId.trim() : "";
    if (!draftId) continue;
    const prior = before.items.find((item) => item.id === record.id);
    const threads = Array.isArray(record.threads) ? record.threads : (prior?.threads ?? []);
    const accounts = [
      ...new Set(
        threads.flatMap((thread) =>
          thread && typeof thread === "object" && typeof (thread as Record<string, unknown>).account === "string"
            ? [String((thread as Record<string, unknown>).account).trim().toLowerCase()]
            : [],
        ),
      ),
    ];
    const rows = ctx.db
      .all<{ account: string; state: string }>("SELECT account, state FROM email_draft_cleanup WHERE draft_id = ?", draftId)
      .filter((row) => accounts.length === 0 || accounts.includes(row.account));
    const blocking = rows.find((row) => row.state === "deleting" || row.state === "deleted");
    if (blocking) {
      record.draftId = null;
      record.draft = null;
      problems.push(
        blocking.state === "deleting"
          ? `Draft ${draftId} is being deleted from Gmail right now, so item ${String(record.id)} doesn't offer it; draft the reply again if it still needs one.`
          : `Draft ${draftId} was already deleted from Gmail, so item ${String(record.id)} no longer offers it; draft the reply again if it still needs one.`,
      );
      continue;
    }
    for (const row of rows) {
      ctx.db.run(
        "DELETE FROM email_draft_cleanup WHERE account = ? AND draft_id = ? AND state IN ('pending', 'kept')",
        row.account,
        draftId,
      );
    }
  }
  return problems;
};

/** Drafts the page stopped pointing to, by account and draft id; a draft still referenced by any item stays. */
const queueDraftCleanup = (ctx: OwnerContext, before: EmailPage, after: EmailPage, live: readonly string[]): void => {
  for (const ref of draftRefs(before)) {
    for (const account of ref.accounts ?? live) {
      if (referenced(after, account, ref.draftId)) continue;
      ctx.db.run(
        `INSERT INTO email_draft_cleanup (account, draft_id, state, updated_at) VALUES (?, ?, 'pending', ?)
         ON CONFLICT (account, draft_id) DO NOTHING`,
        account,
        ref.draftId,
        ctx.now,
      );
    }
  }
};

type CleanupRow = { account: string; draft_id: string; state: string; attempts: number; claim: string | null; updated_at: number };

/**
 * Removes only a draft Stella saved, and only the exact revision Stella recorded: it is moved to Trash by that
 * revision's message id, so a draft edited in Gmail at any point, even after it was checked, is kept, as is one Stella
 * has no record of. Each removal is claimed, and only its own claim settles.
 */
const runDraftCleanup = async (ctx: OwnerContext): Promise<void> => {
  const fence = admit(ctx.db);
  if (!fence) return;
  // A deletion whose run died is still owned by its record: it stays "deleting" (so nothing reattaches the draft)
  // until a later run has checked Gmail and settled it.
  const abandoned = Date.now() - DRAFT_DELETE_LEASE_MS;
  const pending = ctx.db.all<CleanupRow>(
    `SELECT account, draft_id, state, attempts, claim, updated_at FROM email_draft_cleanup
      WHERE state = 'pending' OR (state = 'deleting' AND updated_at < ?) ORDER BY updated_at ASC LIMIT 20`,
    abandoned,
  );
  if (pending.length === 0) return;
  const live = await liveAccounts(ctx).catch(() => [] as LiveAccount[]);
  for (const row of pending) {
    if (!holds(ctx.db, fence)) return;
    const now = ctx.db.one<{ state: string; updated_at: number }>(
      "SELECT state, updated_at FROM email_draft_cleanup WHERE account = ? AND draft_id = ?",
      row.account,
      row.draft_id,
    );
    const resuming = now?.state === "deleting" && now.updated_at < abandoned;
    if (now?.state !== "pending" && !resuming) continue;
    const account = live.find((entry) => entry.email === row.account);
    if (!resuming && (!account || referenced(readPage(ctx.db, ctx.now), row.account, row.draft_id))) {
      ctx.db.run("DELETE FROM email_draft_cleanup WHERE account = ? AND draft_id = ? AND state = 'pending'", row.account, row.draft_id);
      continue;
    }
    if (!account) continue;
    const claim = crypto.randomUUID();
    ctx.db.run(
      `UPDATE email_draft_cleanup SET state = 'deleting', claim = ?, updated_at = ?
        WHERE account = ? AND draft_id = ? AND state = ? AND updated_at = ?`,
      claim,
      Date.now(),
      row.account,
      row.draft_id,
      now.state,
      now.updated_at,
    );
    const ours = (): boolean =>
      ctx.db.one<{ claim: string | null }>("SELECT claim FROM email_draft_cleanup WHERE account = ? AND draft_id = ?", row.account, row.draft_id)
        ?.claim === claim;
    if (!ours()) continue;
    const settle = (state: "deleted" | "kept" | "pending", failed: boolean): void => {
      ctx.db.run(
        `UPDATE email_draft_cleanup SET state = ?, claim = NULL, attempts = attempts + ?, updated_at = ?
          WHERE account = ? AND draft_id = ? AND claim = ?`,
        state,
        failed ? 1 : 0,
        Date.now(),
        row.account,
        row.draft_id,
        claim,
      );
    };
    try {
      const get = await account.get();
      const made = ctx.db.one<{ message_id: string }>(
        "SELECT message_id FROM email_drafts WHERE account = ? AND draft_id = ?",
        row.account,
        row.draft_id,
      );
      const draft = await gmailGetDraft(get, row.draft_id);
      if (!draft) {
        settle("deleted", false);
        continue;
      }
      if (!made || made.message_id !== draft.messageId) {
        settle("kept", false);
        log("draft_kept", { owner: ctx.ownerId.slice(0, 12), reason: made ? "edited" : "unrecorded" });
        continue;
      }
      if (!ours()) continue;
      let trashed: boolean;
      try {
        trashed = (await gmailTrashDraftRevision(get, made.message_id)).trashed;
      } catch (error) {
        if (!(error instanceof GoogleApiError && error.status === 404)) throw error;
        trashed = false;
      }
      if (!trashed) {
        settle("kept", false);
        log("draft_kept", { owner: ctx.ownerId.slice(0, 12), reason: "revision_gone" });
        continue;
      }
      ctx.db.run("DELETE FROM email_drafts WHERE account = ? AND draft_id = ? AND message_id = ?", row.account, row.draft_id, made.message_id);
      settle("deleted", false);
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 404) {
        settle("deleted", false);
        continue;
      }
      log("draft_delete_failed", { message: errorText(error) });
      settle(row.attempts + 1 >= DRAFT_DELETE_ATTEMPTS ? "kept" : "pending", true);
    }
  }
  if (holds(ctx.db, fence)) scheduleDraftCleanup(ctx, Date.now() + 5 * MIN);
};

const scheduleDraftCleanup = (ctx: OwnerContext, at: number): void => {
  if (ctx.db.one("SELECT 1 AS waiting FROM email_draft_cleanup WHERE state IN ('pending', 'deleting') LIMIT 1")) {
    ctx.jobs.schedule(DRAFTS_JOB, at, {}, { id: DRAFTS_JOB });
  }
};

const pushLine = (states: PushState[]): string => {
  if (states.length === 0) return "";
  const count = (state: PushState) => states.filter((entry) => entry === state).length;
  const parts = [
    count("accepted") ? `${count("accepted")} urgent handed to their phone's notification service` : "",
    count("unknown") ? `${count("unknown")} urgent may have reached their phone (the notification service didn't answer)` : "",
    count("pending") ? `${count("pending")} urgent not delivered to their phone yet (retrying)` : "",
    count("no_phone") ? `${count("no_phone")} urgent not sent: no phone has notifications on` : "",
    count("failed") ? `${count("failed")} urgent couldn't be sent to their phone` : "",
    count("disabled") ? `${count("disabled")} urgent not sent: phone notifications aren't set up on this server` : "",
  ].filter(Boolean);
  return parts.length ? ` ${parts.join("; ")}.` : "";
};

const updatePage = async (ctx: OwnerContext, fence: Fence, args: ToolArgs): Promise<string> => {
  if (!Array.isArray(args.items) && !Array.isArray(args.remove) && !(args.ignored && typeof args.ignored === "object")) {
    const standing = pageAndRules(ctx.db, readPage(ctx.db, ctx.now));
    tellDigest(ctx, standing.digest);
    return standing.text;
  }
  const live = (await liveAccounts(ctx).catch(() => [] as LiveAccount[])).map((account) => account.email);
  hold(ctx, fence);
  const update: EmailPageUpdate = {
    ...(Array.isArray(args.items) ? { items: (args.items as EmailPageUpdate["items"])!.map((item) => ({ ...item })) } : {}),
    ...(Array.isArray(args.remove) ? { remove: (args.remove as unknown[]).filter((id): id is string => typeof id === "string") } : {}),
    ...(args.ignored && typeof args.ignored === "object" ? { ignored: args.ignored as EmailPageUpdate["ignored"] } : {}),
  };
  const before = readPage(ctx.db, ctx.now);
  const draftProblems = reattachDrafts(ctx, before, update);
  const { page, problems, newlyUrgent } = applyEmailPageUpdate(before, update, ctx.now);
  for (const item of page.items) {
    const times = (item.threads ?? []).map(
      (thread) =>
        ctx.db.one<{ at: number | null }>(
          "SELECT MAX(received_at) AS at FROM email_mail WHERE account = ? AND thread_id = ? AND direction = 'in'",
          thread.account,
          thread.thread,
        )?.at ?? 0,
    );
    const newest = Math.max(0, ...times);
    if (newest > 0) item.mailAt = newest;
  }
  writePage(ctx, page);
  const pushes = newlyUrgent.map((item) => queueUrgentPush(ctx, item));
  queueDraftCleanup(ctx, before, page, live);
  tellDigest(ctx, pageAndRules(ctx.db, page).digest);
  await runDraftCleanup(ctx);
  const states: PushState[] = [];
  for (const pushId of pushes) {
    states.push(
      await deliverPush(ctx, pushId).catch((error: unknown) => {
        log("push_failed", { message: errorText(error) });
        ctx.jobs.schedule(PUSH_JOB, Date.now() + PUSH_RETRY_MS[0], {}, { id: PUSH_JOB });
        return "pending" as const;
      }),
    );
  }
  const needs = page.items.filter((item) => item.section === "needs_you").length;
  return [`Updated the Email page: ${needs} need${needs === 1 ? "s" : ""} the user.${pushLine(states)}`, ...draftProblems, ...problems].join("\n");
};

const ruleAction = (ctx: OwnerContext, args: ToolArgs): string => {
  ensureState(ctx);
  const op = text(args, "op", 16) || "list";
  if (op === "add") {
    const words = text(args, "text", 500);
    const when = text(args, "when", 400);
    const kind = text(args, "kind", 16);
    if (!words || !when || !["wake", "act", "ignore"].includes(kind)) {
      throw new RpcError("BAD_REQUEST", "Adding a rule needs text (their words), when (which emails) and kind (wake, act or ignore).");
    }
    if ((ctx.db.one<{ count: number }>("SELECT COUNT(*) AS count FROM email_rules")?.count ?? 0) >= RULES_MAX) {
      throw new RpcError("CONFLICT", `There are already ${RULES_MAX} email rules; remove one first.`);
    }
    const id = ruleId();
    ctx.db.run(
      "INSERT INTO email_rules (rule_id, text, match_text, action, created_at) VALUES (?, ?, ?, ?, ?)",
      id,
      words,
      when,
      kind,
      ctx.now,
    );
    return `Saved rule ${id}.\n${rulesText(ctx.db)}`;
  }
  if (op === "remove") {
    const id = text(args, "rule", 64);
    ctx.db.run("DELETE FROM email_rules WHERE rule_id = ?", id);
    return `Removed rule ${id}.\n${rulesText(ctx.db)}`;
  }
  if (op === "note") {
    const note = text(args, "note", 800).replace(/\s+/gu, " ");
    ctx.db.run("UPDATE email_state SET note = ?, updated_at = ? WHERE id = 1", note, ctx.now);
    return rulesText(ctx.db);
  }
  return rulesText(ctx.db);
};

const emailTool = async (ctx: OwnerContext, raw: unknown): Promise<{ text: string }> => {
  const args = (raw && typeof raw === "object" ? raw : {}) as ToolArgs;
  const action = text(args, "action", 32);
  const snapshot = await ctx.host.snapshot();
  const zone = zoneOf(ctx, snapshot);
  if (action === "rules") return { text: ruleAction(ctx, args) };
  if (action === "search") return { text: await searchText(ctx, zone, args) };
  if (action === "read") return { text: await readThreadText(ctx, zone, args) };
  if (action === "draft") return { text: await draftReply(ctx, args) };
  if (action === "send") return { text: await sendReply(ctx, args) };
  if (action === "archive") return { text: await archive(ctx, args) };
  const fence = admit(ctx.db);
  if (!fence) {
    throw new RpcError(
      "CONFLICT",
      "Email isn't on. The user turns it on from the Email tab (it needs Gmail connected through Stella); search, read, draft and send work without it.",
    );
  }
  try {
    if (action === "inbox") {
      await runSync(ctx, {}).catch((error: unknown) => {
        if (error instanceof StaleEmailRun) throw error;
        log("sync_failed", { owner: ctx.ownerId.slice(0, 12), message: errorText(error) });
      });
      hold(ctx, fence);
      return { text: inbox(ctx, zone, args.full === true) };
    }
    if (action === "page") return { text: await updatePage(ctx, fence, args) };
  } catch (error) {
    if (error instanceof StaleEmailRun) throw new RpcError("CONFLICT", "Email was turned off while this ran, so nothing changed.");
    throw error;
  }
  if (action === "off") {
    await setEnabled(ctx, { enabled: false });
    return { text: "Email is off: Stella no longer reads the mail on her own, and the page is cleared." };
  }
  throw new RpcError("BAD_REQUEST", "action must be inbox, read, search, draft, send, archive, page, rules or off.");
};

const OWN_JOBS = [TICK_JOB, READ_JOB, WAKE_JOB, GATE_JOB, PUSH_JOB, DRAFTS_JOB, ...RETIRED_JOBS];

/** Tables that hold only what Email reads and keeps while it is on. */
const PROJECTION_TABLES = [
  "email_mail",
  "email_page",
  "email_accounts",
  "email_people",
  "email_items",
  "email_matters",
  "email_log",
  "email_sync_queue",
  "email_wakes",
  "email_push_outbox",
];

const setEnabled = async (ctx: OwnerContext, args: { enabled: boolean }): Promise<EmailPageState> => {
  ensureState(ctx);
  const snapshot = await ctx.host.snapshot();
  ctx.db.run("UPDATE email_state SET plan = ? WHERE id = 1", snapshot.plan);
  if (!args.enabled) {
    const accountJobs = ctx.db.all<{ email: string }>("SELECT email FROM email_accounts").map((row) => `${SYNC_JOB}:${row.email}`);
    ctx.db.run(
      "UPDATE email_state SET enabled = 0, generation = generation + 1, next_read_at = NULL, page_read_at = NULL, updated_at = ? WHERE id = 1",
      ctx.now,
    );
    for (const job of [...OWN_JOBS, ...accountJobs]) ctx.jobs.cancel(job);
    for (const table of PROJECTION_TABLES) ctx.db.run(`DELETE FROM ${table}`);
    ctx.jobs.schedule(WATCH_JOB, ctx.now, {}, { id: WATCH_JOB });
    await runWatches(ctx).catch((error: unknown) => log("watch_failed", { message: errorText(error) }));
    return pageState(ctx);
  }
  const live = await liveAccounts(ctx);
  if (live.length === 0) throw new RpcError("CONFLICT", "Connect Gmail through Stella first.");
  if (enabled(ctx.db)) return pageState(ctx);
  ctx.db.run("UPDATE email_state SET enabled = 1, generation = generation + 1, updated_at = ? WHERE id = 1", ctx.now);
  scheduleTick(ctx, 0);
  return pageState(ctx);
};

const changed = async (ctx: OwnerContext, payload: unknown): Promise<{ ok: true }> => {
  if (!enabled(ctx.db)) return { ok: true };
  const account = payload && typeof payload === "object" ? String((payload as Record<string, unknown>).account ?? "").toLowerCase() : "";
  if (!account || !ctx.db.one("SELECT 1 AS present FROM email_accounts WHERE email = ?", account)) return { ok: true };
  ctx.jobs.schedule(SYNC_JOB, ctx.now, { account }, { id: `${SYNC_JOB}:${account}` });
  return { ok: true };
};

const connectedAccounts = (db: OwnerDbReader): string[] =>
  enabled(db) ? db.all<{ email: string }>("SELECT email FROM email_accounts ORDER BY created_at").map((row) => row.email) : [];

const runningEmailDomain = {
  name: "email",
  migrations: [
    EMAIL_MIGRATION,
    EMAIL_DIGESTS_MIGRATION,
    EMAIL_BRIEF_MIGRATION,
    EMAIL_BRIEFINGS_MIGRATION,
    EMAIL_TODAY_MIGRATION,
    EMAIL_OWN_KEY_MIGRATION,
    EMAIL_STELLA_MIGRATION,
    EMAIL_TOLD_MIGRATION,
    FAKE_GMAIL_MIGRATION,
    EMAIL_DROP_OLD_DIGEST_MIGRATION,
    EMAIL_RELIABILITY_MIGRATION,
    EMAIL_SEND_ENVELOPE_MIGRATION,
    EMAIL_SEND_APPROVAL_MIGRATION,
    EMAIL_WRITE_FENCES_MIGRATION,
    EMAIL_SWEEP_INDEXES_MIGRATION,
  ],
  calls: {
    "email.setEnabled": {
      scope: "owner",
      parse: object({ enabled: boolean() }),
      handler: setEnabled,
    },
    "email.tool": {
      scope: "owner",
      parse: (value: unknown, path?: string) => {
        const parsed = json({ maxBytes: 64 * 1024 })(value, path);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RpcError("BAD_REQUEST", "Email tool arguments must be an object.");
        return parsed as Record<string, unknown>;
      },
      handler: emailTool,
    },
  },
  views: {
    "email.page": {
      parse: empty(),
      read: (ctx) => pageState(ctx),
    },
    "email.accounts": {
      parse: empty(),
      read: (ctx) => ({ accounts: connectedAccounts(ctx.db) }),
    },
  },
  internal: {
    "email.changed": changed,
    "email.tool": emailTool,
    "email.connected": (ctx: OwnerContext) => ({ accounts: connectedAccounts(ctx.db) }),
    "email.testImport": async (ctx: OwnerContext, raw: unknown) => {
      const args = (raw && typeof raw === "object" ? raw : {}) as ToolArgs;
      const message = typeof args.raw === "string" ? args.raw : "";
      if (!message) throw new RpcError("BAD_REQUEST", "testImport needs raw.");
      const fake = fakeGmailInboxes(ctx);
      const wanted = text(args, "account", 320).toLowerCase() || (fake.length === 1 ? fake[0]! : "");
      if (!fake.includes(wanted)) {
        throw new RpcError("CONFLICT", `Test mail goes only into a fake inbox (fakeInbox first); fake inboxes: ${fake.join(", ") || "none"}.`);
      }
      const bytes = new TextEncoder().encode(message.replace(/\r?\n/gu, "\r\n"));
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const encoded = btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
      const result = (await fakeGmailFetcher(ctx.db, wanted, () => ctx.now)(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/import",
        { method: "POST", body: { raw: encoded, labelIds: ["INBOX", "UNREAD"] } },
      )) as { id?: string; threadId?: string };
      if (enabled(ctx.db)) ctx.jobs.schedule(SYNC_JOB, ctx.now, { account: wanted }, { id: `${SYNC_JOB}:${wanted}` });
      return { id: result.id ?? null, threadId: result.threadId ?? null, account: wanted };
    },
    "email.testFakeInbox": (ctx: OwnerContext, raw: unknown) => {
      if (!fakeGmailEnabled(ctx.env)) throw new RpcError("FORBIDDEN", "Fake inboxes exist only where test accounts are on.");
      const args = (raw && typeof raw === "object" ? raw : {}) as ToolArgs;
      const email = text(args, "email", 120).toLowerCase();
      if (!new RegExp(`^[a-z0-9._-]+@${FAKE_GMAIL_DOMAIN.replace(/\./gu, "\\.")}$`, "u").test(email)) {
        throw new RpcError("BAD_REQUEST", `A fake inbox is <name>@${FAKE_GMAIL_DOMAIN}.`);
      }
      if (args.forgetGoogle === true) forgetStellaGoogleAccountsForTest(ctx.db);
      if (args.remove === true) removeFakeGmailInbox(ctx.db, email);
      else addFakeGmailInbox(ctx.db, email, ctx.now);
      if (enabled(ctx.db)) scheduleTick(ctx, 0);
      return { inboxes: fakeGmailInboxes(ctx), googleAccounts: stellaGoogleAccounts(ctx.db, "gmail").length };
    },
    "email.testFakeList": (ctx: OwnerContext, raw: unknown) => {
      const args = (raw && typeof raw === "object" ? raw : {}) as ToolArgs;
      const email = text(args, "email", 120).toLowerCase();
      if (!fakeGmailInboxes(ctx).includes(email)) throw new RpcError("NOT_FOUND", `${email} isn't a fake inbox here.`);
      return { messages: fakeGmailList(ctx.db, email) };
    },
    "email.readNow": async (ctx: OwnerContext) => {
      if (!enabled(ctx.db)) return { started: false };
      ctx.jobs.schedule(READ_JOB, ctx.now, {}, { id: READ_JOB });
      return { started: true };
    },
  },
  jobs: {
    [SYNC_JOB]: { run: quietlyIfStale((ctx, payload: unknown) => runSync(ctx, payload)), maxAttempts: 3 },
    [TICK_JOB]: { run: quietlyIfStale((ctx) => runTick(ctx)), maxAttempts: 2 },
    [READ_JOB]: { run: quietlyIfStale((ctx) => runRead(ctx)), maxAttempts: 2 },
    [WAKE_JOB]: { run: quietlyIfStale((ctx) => runWake(ctx)), maxAttempts: 2 },
    [GATE_JOB]: { run: quietlyIfStale((ctx) => runGateRetry(ctx)), maxAttempts: 2 },
    [PUSH_JOB]: { run: quietlyIfStale((ctx) => runPushRetry(ctx)), maxAttempts: 2 },
    [DRAFTS_JOB]: { run: quietlyIfStale((ctx) => runDraftCleanup(ctx)), maxAttempts: 2 },
    [WATCH_JOB]: { run: (ctx) => runWatches(ctx), maxAttempts: 3 },
  },
  purge: async (ctx) => {
    for (const job of [...OWN_JOBS, WATCH_JOB]) ctx.jobs.cancel(job);
    const addresses = ctx.db.all<{ email: string }>("SELECT email FROM email_accounts");
    for (const { email } of addresses) await indexWatch(ctx, email, false).catch(() => undefined);
    for (const table of [
      ...PROJECTION_TABLES,
      "email_drafts",
      "email_sends",
      "email_draft_cleanup",
      "email_gate_claims",
      "email_gate_holds",
      "email_watches",
      "email_briefings",
      "email_rules",
      "email_senders",
      "email_corrections",
      "email_state",
      "email_fake_messages",
      "email_fake_inboxes",
    ]) {
      ctx.db.run(`DELETE FROM ${table}`);
    }
    return { pending: false };
  },
} satisfies OwnerDomain;

const unavailable = (): never => {
  throw new RpcError("NOT_FOUND", "Email isn't available.");
};

type LooseCall = { handler: (ctx: OwnerContext, args: unknown) => unknown };
type LooseView = { parse: unknown; read: (ctx: OwnerViewContext, args: unknown) => unknown };

const gateEmailDomain = (domain: typeof runningEmailDomain): OwnerDomain => {
  const on = (value: unknown): boolean => emailFeatureOnFor(value);
  const calls: Record<string, LooseCall> = {};
  for (const [name, def] of Object.entries(domain.calls as unknown as Record<string, LooseCall>)) {
    calls[name] = { ...def, handler: (ctx, args) => (on(ctx.env) ? def.handler(ctx, args) : unavailable()) };
  }
  const views: Record<string, LooseView> = {
    "email.available": { parse: empty(), read: (ctx) => ({ available: on(ctx.env) }) },
    "email.accounts": { parse: empty(), read: (ctx) => (on(ctx.env) ? domain.views["email.accounts"].read(ctx) : { accounts: [] }) },
  };
  for (const [name, def] of Object.entries(domain.views as unknown as Record<string, LooseView>)) {
    if (views[name]) continue;
    views[name] = { ...def, read: (ctx, args) => (on(ctx.env) ? def.read(ctx, args) : unavailable()) };
  }
  const internal: Record<string, InternalDef> = {};
  for (const [name, run] of Object.entries(domain.internal as Record<string, InternalDef>)) {
    internal[name] = (ctx, args) =>
      on(ctx.env) ? run(ctx, args) : name === "email.changed" ? { ok: true } : name === "email.connected" ? { accounts: [] } : unavailable();
  }
  const jobs: Record<string, JobDef> = {};
  for (const [name, def] of Object.entries(domain.jobs as Record<string, JobDef>)) {
    jobs[name] = { ...def, run: (ctx, payload) => (on(ctx.env) ? def.run(ctx, payload) : undefined) };
  }
  return { ...domain, calls, views, internal, jobs } as unknown as OwnerDomain;
};

export const emailDomain = gateEmailDomain(runningEmailDomain);

export type { EmailCalls };
