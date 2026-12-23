import { createAuth, sendAccountEmail, testAccountsEnabled } from "./auth.js";
import { EmailOutcomeUnknownError, emailTransports, sendAccountEmailVia, type EmailTransport } from "./config.js";
import { forgetFeedbackSender } from "../owner-store/domains/feedback.js";
import { buildAccountDeletionEmail, type AccountDeletionEmailKind } from "./email-templates.js";
import { ownerGateStub } from "../rpc-release.js";
import { revokeOwnerSessions } from "../session-revocation.js";
import { signOutEverywhere } from "./sign-out-everywhere.js";
import { ownerModeEnabled } from "../selfhost/owner-mode.js";

export const ACCOUNT_DELETION_GRACE_MS = 7 * 24 * 60 * 60_000;
const TEST_ACCOUNT_SUFFIX = "@test.stella.local";
const ROWS_PER_RUN = 50;
const NOTICES_PER_RUN = 50;
const COMPLETION_EMAIL_ATTEMPTS = 48;
const NOTICE_RETRY_MS = 30 * 60_000;
/** Resend keeps an idempotency key for 24 h; a retry after an unknown outcome stays well inside it. */
const NOTICE_IDEMPOTENT_RETRY_MS = 22 * 60 * 60_000;
const SWEEP_LEASE_MS = 20 * 60_000;
/** One account's step may not hold up the rest of the sweep longer than this; it is retried on the next run. */
const ROW_STEP_MS = 60_000;
/** From when it is due. Normal is under 3 hours: up to an hour each for the sweeps that start and finish it, 75 minutes for the last upload link. */
const STUCK_AFTER_MS = 6 * 60 * 60_000;

type DeletionRow = {
  user_id: string;
  request_id: string | null;
  email: string | null;
  status: "pending" | "deleting" | "done";
  requested_at: number;
  due_at: number;
  confirmation_sent_at: number | null;
  started_at: number | null;
  owner_closed_at: number | null;
  attempts: number;
  notice_state?: "owed" | "sending" | "sent" | "abandoned" | null;
  notice_transport?: string | null;
  notice_claimed_at?: number | null;
  notice_unknown_at?: number | null;
  notice_attempts?: number;
};

const log = (level: "info" | "error", event: string, fields: Record<string, unknown> = {}) =>
  (level === "error" ? console.error : console.log)(JSON.stringify({ event, ...fields }));

const messageOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

const d1 = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new Error("D1 is not bound.");
  return env.DB;
};

const dueLabel = (dueAt: number): string =>
  new Date(dueAt).toUTCString().replace(/:\d\d GMT$/, " UTC");

const sendDeletionEmail = (
  env: Cloudflare.Env,
  email: string,
  kind: AccountDeletionEmailKind,
  dueAt: number,
): Promise<void> =>
  sendAccountEmail(
    env,
    email,
    (logo) => buildAccountDeletionEmail(kind, logo, dueLabel(dueAt)),
    `account_deletion_email_${kind}`,
  );

const isSelfHostOwner = async (env: Cloudflare.Env, userId: string): Promise<boolean> => {
  if (!ownerModeEnabled(env)) return false;
  const row = await d1(env)
    .prepare("SELECT 1 AS owner FROM selfhost_server WHERE owner_user_id = ?")
    .bind(userId)
    .first<{ owner: number }>();
  return row !== null;
};

const reply = (status: number, body: Record<string, unknown>) => Response.json(body, { status });

export const requestAccountDeletion = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const session = await createAuth(env)
    .api.getSession({ headers: request.headers })
    .catch(() => null);
  const user = session?.user;
  if (!user?.id) return reply(401, { code: "UNAUTHORIZED", message: "Sign in to delete your account." });
  if (await isSelfHostOwner(env, user.id).catch(() => false)) {
    return reply(403, {
      code: "owner_account",
      message:
        "This is the account that owns this Stella server, so it can't be deleted here. To remove everything, take the server down with the self-host CLI (selfhost.mjs destroy).",
    });
  }

  const now = Date.now();
  const email = typeof user.email === "string" ? user.email : "";
  let grace = ACCOUNT_DELETION_GRACE_MS;
  const testAccount = testAccountsEnabled(env) && email.endsWith(TEST_ACCOUNT_SUFFIX);
  if (testAccount) {
    const body = (await request.clone().json().catch(() => null)) as { graceMs?: unknown } | null;
    if (typeof body?.graceMs === "number" && body.graceMs >= 0) grace = Math.min(body.graceMs, grace);
  }

  const gate = ownerGateStub(env.OWNER_GATES, user.id);
  const requestId = crypto.randomUUID();
  let inserted = false;
  let row: DeletionRow | null = null;
  try {
    const result = await d1(env)
      .prepare(
        `INSERT INTO account_deletions (user_id, request_id, email, status, requested_at, due_at)
         VALUES (?, ?, ?, 'pending', ?, ?) ON CONFLICT (user_id) DO NOTHING`,
      )
      .bind(user.id, requestId, email || null, now, now + grace)
      .run();
    inserted = (result.meta.changes ?? 0) > 0;
    row = await d1(env)
      .prepare("SELECT * FROM account_deletions WHERE user_id = ?")
      .bind(user.id)
      .first<DeletionRow>();
    if (!row || row.status !== "pending") throw new Error(`Deletion request is ${row?.status ?? "missing"}.`);
    await gate.setDeletionHold(true);
    if (testAccount && email.includes("+deletefail")) throw new Error("Simulated failure for a +deletefail test account.");
    await signOutEverywhere(env, user.id);
  } catch (error) {
    log("error", "account_deletion_request_failed", { message: messageOf(error) });
    if (inserted) {
      await gate.setDeletionHold(false).catch(() => undefined);
      await d1(env)
        .prepare("DELETE FROM account_deletions WHERE user_id = ? AND request_id = ?")
        .bind(user.id, requestId)
        .run()
        .catch(() => undefined);
    }
    return reply(503, {
      code: "DELETION_NOT_RECORDED",
      message: "Stella couldn't record your deletion request. Your account was not changed. Try again.",
    });
  }

  log("info", "account_deletion_requested", { dueAt: row.due_at, repeat: !inserted });
  await gate.stopRenewal().catch((error: unknown) =>
    log("error", "account_deletion_stop_renewal_failed", { message: messageOf(error) }),
  );
  if (email && row.confirmation_sent_at === null) {
    try {
      await sendDeletionEmail(env, email, "requested", row.due_at);
      await markConfirmationSent(env, row, Date.now());
    } catch (error) {
      log("error", "account_deletion_confirmation_failed", { message: messageOf(error) });
    }
  }
  return reply(200, {
    success: true,
    message: "Deletion scheduled",
    deleteAfter: new Date(row.due_at).toISOString(),
  });
};

export const cancelAccountDeletion = async (
  env: Cloudflare.Env,
  userId: string,
  request?: Pick<DeletionRow, "request_id" | "requested_at">,
): Promise<boolean> => {
  const row = await d1(env)
    .prepare("SELECT * FROM account_deletions WHERE user_id = ? AND status = 'pending'")
    .bind(userId)
    .first<DeletionRow>();
  if (!row) return false;
  if (request && (row.request_id !== request.request_id || row.requested_at !== request.requested_at)) return false;
  const removed = await d1(env)
    .prepare(
      `DELETE FROM account_deletions
       WHERE user_id = ? AND status = 'pending' AND request_id IS ? AND requested_at = ?`,
    )
    .bind(userId, row.request_id, row.requested_at)
    .run();
  if ((removed.meta.changes ?? 0) === 0) return false;
  try {
    await ownerGateStub(env.OWNER_GATES, userId).setDeletionHold(false);
  } catch (error) {
    await d1(env)
      .prepare(
        `INSERT INTO account_deletions
           (user_id, request_id, email, status, requested_at, due_at, confirmation_sent_at, attempts)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?) ON CONFLICT (user_id) DO NOTHING`,
      )
      .bind(row.user_id, row.request_id, row.email, row.requested_at, row.due_at, row.confirmation_sent_at, row.attempts)
      .run()
      .catch(() => undefined);
    throw error;
  }
  log("info", "account_deletion_canceled", {});
  if (row.email) {
    await sendDeletionEmail(env, row.email, "canceled", row.due_at).catch((error: unknown) =>
      log("error", "account_deletion_cancel_email_failed", { message: messageOf(error) }),
    );
  }
  return true;
};

const signedInSince = async (env: Cloudflare.Env, row: DeletionRow): Promise<boolean> => {
  const found = await d1(env)
    .prepare('SELECT 1 AS found FROM "session" WHERE "userId" = ? AND "createdAt" > ? LIMIT 1')
    .bind(row.user_id, new Date(row.requested_at).toISOString())
    .first<{ found: number }>();
  return found !== null;
};

const SAME_REQUEST = "user_id = ? AND request_id IS ? AND requested_at = ?";
const sameRequest = (row: DeletionRow) => [row.user_id, row.request_id, row.requested_at] as const;

const markConfirmationSent = (env: Cloudflare.Env, row: DeletionRow, at: number) =>
  d1(env)
    .prepare(`UPDATE account_deletions SET confirmation_sent_at = ? WHERE ${SAME_REQUEST}`)
    .bind(at, ...sameRequest(row))
    .run();

const recordFailure = (env: Cloudflare.Env, row: DeletionRow, error: unknown) =>
  d1(env)
    .prepare(`UPDATE account_deletions SET attempts = attempts + 1, last_error = ? WHERE ${SAME_REQUEST}`)
    .bind(messageOf(error), ...sameRequest(row))
    .run();

const advancePending = async (env: Cloudflare.Env, row: DeletionRow, now: number): Promise<void> => {
  if (await signedInSince(env, row)) {
    await cancelAccountDeletion(env, row.user_id, row);
    return;
  }
  if (row.email && row.confirmation_sent_at === null && row.due_at > now) {
    try {
      await sendDeletionEmail(env, row.email, "requested", row.due_at);
      await markConfirmationSent(env, row, now);
    } catch (error) {
      log("error", "account_deletion_confirmation_failed", { message: messageOf(error) });
    }
  }
  if (row.due_at > now) {
    await ownerGateStub(env.OWNER_GATES, row.user_id).stopRenewal();
    return;
  }
  const started = await d1(env)
    .prepare(
      `UPDATE account_deletions SET status = 'deleting', started_at = ?
       WHERE ${SAME_REQUEST} AND status = 'pending' AND due_at <= ?
         AND NOT EXISTS (SELECT 1 FROM session WHERE userId = account_deletions.user_id AND createdAt > ?)`,
    )
    .bind(now, ...sameRequest(row), now, new Date(row.requested_at).toISOString())
    .run();
  if ((started.meta.changes ?? 0) === 0) return;
  log("info", "account_deletion_started", { requestedAt: row.requested_at });
  await advanceDeleting(env, { ...row, status: "deleting", started_at: now }, now);
};

const advanceDeleting = async (env: Cloudflare.Env, row: DeletionRow, now: number): Promise<void> => {
  const gate = ownerGateStub(env.OWNER_GATES, row.user_id);
  if (row.owner_closed_at === null) {
    // Before the rows go: a D1 replica can still hold them, and only the gate can refuse what it finds there.
    await revokeOwnerSessions(env, row.user_id, { minIatMs: Date.now(), sessionIds: [] });
    const db = d1(env);
    const { eraseDeliveredAccount } = await import("./account-delivery.js");
    if (await eraseDeliveredAccount(env, db, row.user_id) === "waiting") {
      log("info", "account_deletion_waiting_erasure");
      if (now - row.due_at > STUCK_AFTER_MS) {
        log("error", "account_deletion_stuck", { dueAt: row.due_at, startedAt: row.started_at, closed: false });
      }
      return;
    }
    const ours = `EXISTS (SELECT 1 FROM account_deletions WHERE ${SAME_REQUEST} AND status = 'deleting' AND owner_closed_at IS NULL)`;
    const anchor = db
      .prepare(`UPDATE account_deletions SET started_at = started_at WHERE ${SAME_REQUEST} AND status = 'deleting' AND owner_closed_at IS NULL`)
      .bind(...sameRequest(row));
    const [held] = await db.batch([
      anchor,
      db.prepare(`DELETE FROM "session" WHERE "userId" = ? AND ${ours}`).bind(row.user_id, ...sameRequest(row)),
      db.prepare(`DELETE FROM account_deliveries WHERE user_id = ? AND ${ours}`).bind(row.user_id, ...sameRequest(row)),
      db.prepare(`DELETE FROM "user" WHERE "id" = ? AND ${ours}`).bind(row.user_id, ...sameRequest(row)),
    ]);
    if ((held?.meta.changes ?? 0) === 0) return;
    await gate.closeOwner();
    const [closed] = await db.batch([
      anchor,
      db.prepare(`DELETE FROM github_installations WHERE owner_id = ? AND ${ours}`).bind(row.user_id, ...sameRequest(row)),
      db.prepare(`DELETE FROM slack_github_connects WHERE owner_id = ? AND ${ours}`).bind(row.user_id, ...sameRequest(row)),
      db.prepare(`DELETE FROM device_pairings WHERE owner_user_id = ? AND ${ours}`).bind(row.user_id, ...sameRequest(row)),
      forgetFeedbackSender(db, row.user_id, { when: ours, params: sameRequest(row) }),
      db
        .prepare(`UPDATE account_deletions SET owner_closed_at = ? WHERE ${SAME_REQUEST} AND status = 'deleting'`)
        .bind(now, ...sameRequest(row)),
    ]);
    if ((closed?.meta.changes ?? 0) === 0) return;
  }
  const status = await gate.deletionStatus();
  if (!status.closed || status.purging) {
    if (now - row.due_at > STUCK_AFTER_MS) {
      log("error", "account_deletion_stuck", { dueAt: row.due_at, startedAt: row.started_at, closed: status.closed });
    }
    return;
  }
  const finished = await d1(env)
    .prepare(
      `UPDATE account_deletions SET status = 'done', completed_at = ?, last_error = NULL,
         notice_state = CASE WHEN email IS NULL THEN NULL ELSE 'owed' END, notice_due_at = ?
       WHERE ${SAME_REQUEST} AND status = 'deleting'`,
    )
    .bind(Date.now(), now, ...sameRequest(row))
    .run();
  if ((finished.meta.changes ?? 0) === 0) return;
  log("info", "account_deletion_completed", { requestedAt: row.requested_at, startedAt: row.started_at });
  const owed = await d1(env)
    .prepare(`SELECT * FROM account_deletions WHERE ${SAME_REQUEST} AND notice_state = 'owed'`)
    .bind(...sameRequest(row))
    .first<DeletionRow>();
  if (owed) await deliverCompletionNotice(env, owed, now);
};

const noticeKey = async (row: DeletionRow, kind: AccountDeletionEmailKind): Promise<string> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`account-deletion\n${row.user_id}\n${row.requested_at}\n${kind}`),
  );
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `stella-account-deletion-${kind}-${hex.slice(0, 40)}`;
};

const closeNotice = (env: Cloudflare.Env, row: DeletionRow, state: "sent" | "abandoned", error?: string) =>
  d1(env)
    .prepare(
      `UPDATE account_deletions SET notice_state = ?, email = NULL, notice_due_at = NULL, last_error = ?
       WHERE ${SAME_REQUEST} AND notice_state IN ('owed', 'sending')`,
    )
    .bind(state, error ?? null, ...sameRequest(row))
    .run();

/**
 * Delivers the completion notice at most once. A send whose outcome is unknown (the worker
 * stopped mid-send, or the provider timed out) is retried only through Resend with the same
 * idempotency key while Resend still remembers it; on Cloudflare's binding, which has no key,
 * or past that window, the notice is abandoned rather than risk a second copy.
 */
const deliverCompletionNotice = async (env: Cloudflare.Env, row: DeletionRow, now: number): Promise<void> => {
  if (!row.email) {
    await closeNotice(env, row, "abandoned", "No address kept for the notice.");
    return;
  }
  let unknownAt = row.notice_unknown_at ?? null;
  let transport = row.notice_transport as EmailTransport | null;
  if (row.notice_state === "sending") {
    unknownAt ??= row.notice_claimed_at ?? now;
  }
  if (unknownAt !== null) {
    if (transport !== "resend" || now - unknownAt >= NOTICE_IDEMPOTENT_RETRY_MS) {
      log("error", "account_deletion_completion_email_unknown", { transport, unknownAt });
      await closeNotice(env, row, "abandoned", "The notice may already have been sent.");
      return;
    }
  } else {
    transport = emailTransports(env)[0] ?? null;
    if (!transport && !testAccountsEnabled(env)) {
      await recordNoticeFailure(env, row, now, null, new Error("Email is not set up on this Stella."));
      return;
    }
    transport ??= "cloudflare";
  }
  const claimed = await d1(env)
    .prepare(
      `UPDATE account_deletions SET notice_state = 'sending', notice_transport = ?, notice_claimed_at = ?,
         notice_unknown_at = ?
       WHERE ${SAME_REQUEST} AND notice_state = ? AND notice_claimed_at IS ?`,
    )
    .bind(transport, now, unknownAt, ...sameRequest(row), row.notice_state ?? null, row.notice_claimed_at ?? null)
    .run();
  if ((claimed.meta.changes ?? 0) === 0) return;
  try {
    await sendAccountEmailVia(
      env,
      row.email,
      (logo) => buildAccountDeletionEmail("completed", logo, dueLabel(row.due_at)),
      "account_deletion_email_completed",
      transport,
      await noticeKey(row, "completed"),
    );
  } catch (error) {
    const unknown = error instanceof EmailOutcomeUnknownError ? (unknownAt ?? now) : unknownAt;
    await recordNoticeFailure(env, { ...row, notice_state: "sending", notice_transport: transport }, now, unknown, error);
    return;
  }
  await closeNotice(env, row, "sent");
};

const recordNoticeFailure = async (
  env: Cloudflare.Env,
  row: DeletionRow,
  now: number,
  unknownAt: number | null,
  error: unknown,
): Promise<void> => {
  const attempts = (row.notice_attempts ?? 0) + 1;
  if (attempts >= COMPLETION_EMAIL_ATTEMPTS) {
    log("error", "account_deletion_completion_email_abandoned", { message: messageOf(error) });
    await closeNotice(env, row, "abandoned", messageOf(error));
    return;
  }
  log("error", "account_deletion_completion_email_failed", { message: messageOf(error), unknown: unknownAt !== null });
  await d1(env)
    .prepare(
      `UPDATE account_deletions SET notice_state = 'owed', notice_attempts = ?, notice_due_at = ?,
         notice_unknown_at = ?, notice_claimed_at = NULL, last_error = ?
       WHERE ${SAME_REQUEST} AND notice_state IN ('owed', 'sending')`,
    )
    .bind(attempts, now + NOTICE_RETRY_MS, unknownAt, messageOf(error), ...sameRequest(row))
    .run();
};

type SweepCursor = { dueAt: number; userId: string } | null;

const claimSweep = async (env: Cloudflare.Env, owner: string): Promise<{ cursor: SweepCursor } | null> => {
  const db = d1(env);
  const clock = Date.now();
  await db.prepare("INSERT INTO account_deletion_sweep (id) VALUES (1) ON CONFLICT (id) DO NOTHING").run();
  const row = await db
    .prepare(
      `UPDATE account_deletion_sweep SET lease_owner = ?, lease_until = ?
       WHERE id = 1 AND (lease_until IS NULL OR lease_until <= ?)
       RETURNING cursor_due_at, cursor_user_id`,
    )
    .bind(owner, clock + SWEEP_LEASE_MS, clock)
    .first<{ cursor_due_at: number | null; cursor_user_id: string | null }>();
  if (!row) return null;
  return {
    cursor:
      row.cursor_due_at !== null && row.cursor_user_id !== null
        ? { dueAt: row.cursor_due_at, userId: row.cursor_user_id }
        : null,
  };
};

const advanceCursor = async (env: Cloudflare.Env, owner: string, row: DeletionRow): Promise<boolean> => {
  const moved = await d1(env)
    .prepare(
      `UPDATE account_deletion_sweep SET cursor_due_at = ?, cursor_user_id = ?, lease_until = ?
       WHERE id = 1 AND lease_owner = ?`,
    )
    .bind(row.due_at, row.user_id, Date.now() + SWEEP_LEASE_MS, owner)
    .run();
  return (moved.meta.changes ?? 0) > 0;
};

const releaseSweep = (env: Cloudflare.Env, owner: string) =>
  d1(env)
    .prepare("UPDATE account_deletion_sweep SET lease_owner = NULL, lease_until = NULL WHERE id = 1 AND lease_owner = ?")
    .bind(owner)
    .run();

const OPEN_ROWS = "SELECT * FROM account_deletions WHERE status IN ('pending', 'deleting')";

const nextPage = async (env: Cloudflare.Env, cursor: SweepCursor): Promise<DeletionRow[]> => {
  if (!cursor) {
    const { results } = await d1(env)
      .prepare(`${OPEN_ROWS} ORDER BY due_at, user_id LIMIT ?`)
      .bind(ROWS_PER_RUN)
      .all<DeletionRow>();
    return results;
  }
  const { results: after } = await d1(env)
    .prepare(`${OPEN_ROWS} AND (due_at > ? OR (due_at = ? AND user_id > ?)) ORDER BY due_at, user_id LIMIT ?`)
    .bind(cursor.dueAt, cursor.dueAt, cursor.userId, ROWS_PER_RUN)
    .all<DeletionRow>();
  if (after.length >= ROWS_PER_RUN) return after;
  const { results: wrapped } = await d1(env)
    .prepare(`${OPEN_ROWS} AND (due_at < ? OR (due_at = ? AND user_id <= ?)) ORDER BY due_at, user_id LIMIT ?`)
    .bind(cursor.dueAt, cursor.dueAt, cursor.userId, ROWS_PER_RUN - after.length)
    .all<DeletionRow>();
  return [...after, ...wrapped];
};

/** Waits for one account's step until the deadline; past it the step may still finish on its own, but the sweep moves on. */
const withDeadline = async (step: Promise<void>, ms: number): Promise<void> => {
  const late = scheduler.wait(ms).then(() => "late" as const);
  if ((await Promise.race([step.then(() => "done" as const), late])) === "late") {
    throw new Error(`The deletion step took longer than ${ms / 1000} s; it is retried on the next run.`);
  }
};

export const runAccountDeletions = async (env: Cloudflare.Env, now = Date.now()): Promise<boolean> => {
  const owner = crypto.randomUUID();
  const claimed = await claimSweep(env, owner);
  if (!claimed) {
    log("info", "account_deletion_sweep_busy", {});
    return false;
  }
  try {
    for (const row of await nextPage(env, claimed.cursor)) {
      if (!(await advanceCursor(env, owner, row))) return false;
      try {
        const step = row.status === "pending" ? advancePending(env, row, now) : advanceDeleting(env, row, now);
        step.catch(() => undefined);
        await withDeadline(step, ROW_STEP_MS);
      } catch (error) {
        log("error", "account_deletion_step_failed", { status: row.status, message: messageOf(error) });
        await recordFailure(env, row, error).catch(() => undefined);
      }
    }
    const { results: notices } = await d1(env)
      .prepare(
        `SELECT * FROM account_deletions WHERE notice_state IN ('owed', 'sending') AND notice_due_at <= ?
         ORDER BY notice_due_at LIMIT ?`,
      )
      .bind(now, NOTICES_PER_RUN)
      .all<DeletionRow>();
    for (const row of notices) {
      try {
        await deliverCompletionNotice(env, row, now);
      } catch (error) {
        log("error", "account_deletion_notice_step_failed", { message: messageOf(error) });
      }
    }
    return true;
  } finally {
    await releaseSweep(env, owner).catch(() => undefined);
  }
};
