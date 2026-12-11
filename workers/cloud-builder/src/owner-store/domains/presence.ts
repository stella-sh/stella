// Where the user last used Stella across their devices (`@stella/contracts/backend/presence`): one
// row, moved by any device the user opens, foregrounds or uses Stella on. Coming back after being
// away, to background work Stella held silently while they were gone, wakes Stella once with what
// arrived; nothing here starts a turn while the user is away, and coming back to nothing held wakes
// nothing.
import {
  PRESENCE_AWAY_MS,
  PRESENCE_LABEL_MAX,
  PRESENCE_NOTE_THREAD,
  PRESENCE_SURFACES,
  awayHeldCount,
  presenceReturnText,
  type AwayArrivals,
  type PresenceCalls,
  type UserPresence,
} from "@stella/contracts/backend/presence";
import { empty, literal, object, string } from "../args.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { queueStellaNote } from "./agent-reports.js";
import { readMainConversationId } from "./conversations.js";

export const PRESENCE_MIGRATION = {
  id: "presence.1-init",
  statements: [
    `CREATE TABLE user_presence (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       active_at INTEGER NOT NULL,
       surface TEXT NOT NULL,
       label TEXT NOT NULL
     )`,
  ],
};

export const PRESENCE_RETURN_JOB = "presence.returned";

/** Every device of the account together: opening and using Stella says so at most every 2 minutes each. */
const ACTIVE_RATE = { count: 240, windowMs: 60 * 60_000 };

type ReturnPayload = { since: number; returnedAt: number; label: string };

export const readPresence = (db: OwnerDbReader): UserPresence | null => {
  const row = db.one<{ active_at: number; surface: string; label: string }>(
    "SELECT active_at, surface, label FROM user_presence WHERE id = 1",
  );
  return row ? { activeAt: row.active_at, surface: row.surface as UserPresence["surface"], label: row.label } : null;
};

/**
 * The user is here at `at` on this device. Back after being away, the first word of it (a device
 * opening, or a message sent from an app that doesn't say so itself) checks once for what was held
 * meanwhile; the row then says they're here, so a second device opening right after isn't a return.
 */
const markActive = (ctx: Pick<OwnerContext, "db" | "jobs">, at: number, surface: UserPresence["surface"], label: string): void => {
  const before = readPresence(ctx.db);
  ctx.db.run(
    `INSERT INTO user_presence (id, active_at, surface, label) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET active_at = MAX(user_presence.active_at, excluded.active_at),
       surface = excluded.surface, label = excluded.label`,
    at,
    surface,
    label,
  );
  if (before && at - before.activeAt >= PRESENCE_AWAY_MS) {
    ctx.jobs.schedule(
      PRESENCE_RETURN_JOB,
      at,
      { since: before.activeAt, returnedAt: at, label } satisfies ReturnPayload,
      { id: `presence-return:${before.activeAt}` },
    );
  }
};

const active = (ctx: OwnerContext, args: PresenceCalls["presence.active"]["args"]): PresenceCalls["presence.active"]["result"] => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "presence.active", ACTIVE_RATE, "Too many presence updates. Please wait a moment.");
  markActive(ctx, ctx.now, args.surface, args.label.trim().slice(0, PRESENCE_LABEL_MAX) || args.surface);
  return { activeAt: ctx.now };
};

const SURFACE_OF_SOURCE: Readonly<Record<string, UserPresence["surface"]>> = {
  mobile: "phone",
  web: "web",
  desktop: "desktop",
  placement: "desktop",
};

/**
 * A message the user sent is them using Stella, even from an app that doesn't say so itself (one from
 * before presence, or one whose ping hasn't landed yet): it moves the time like a ping, and keeps the
 * device's name when the surface is the one already on record.
 */
export const noteUserTurn = (
  ctx: Pick<OwnerContext, "db" | "jobs">,
  event: { turnKind: string; lane: string; source?: string; hidden?: boolean; createdAt: number },
): void => {
  if (event.turnKind !== "chat" || event.lane !== "chat" || event.hidden) return;
  const surface = event.source ? SURFACE_OF_SOURCE[event.source] : undefined;
  if (!surface) return;
  const current = readPresence(ctx.db);
  if (current && current.activeAt >= event.createdAt) return;
  const label = current?.surface === surface ? current.label : surface === "desktop" ? "a computer" : surface;
  markActive(ctx, event.createdAt, surface, label);
};

/** What reached Stella's conversation between `since` and `until` without the user there. */
const arrivalsBetween = (db: OwnerDbReader, conversationId: string, since: number, until: number): Omit<AwayArrivals, "background" | "posted"> => {
  const byKind = db.all<{ kind: string; count: number }>(
    `SELECT kind, COUNT(*) AS count FROM agent_report_outbox
      WHERE requester_kind = 'conversation' AND requester_id = ? AND created_at > ? AND created_at <= ?
        AND thread_id <> ?
      GROUP BY kind`,
    conversationId,
    since,
    until,
    PRESENCE_NOTE_THREAD,
  );
  const scheduled =
    db.one<{ count: number }>(
      `SELECT COUNT(*) AS count FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id
        WHERE s.conversation_id = ? AND s.route = 'orchestrator' AND s.kind <> 'reminder' AND s.target_thread_id IS NULL
          AND r.handed = 1 AND r.created_at > ? AND r.created_at <= ?`,
      conversationId,
      since,
      until,
    )?.count ?? 0;
  return {
    reports: byKind.find((row) => row.kind === "report")?.count ?? 0,
    messages: byKind.find((row) => row.kind === "note")?.count ?? 0,
    scheduled,
  };
};

const returned = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const payload = (raw ?? {}) as Partial<ReturnPayload>;
  if (typeof payload.since !== "number" || typeof payload.returnedAt !== "number") return;
  const conversationId = readMainConversationId(ctx.db);
  if (!conversationId) return;
  const counts = arrivalsBetween(ctx.db, conversationId, payload.since, payload.returnedAt);
  const snapshot = await ctx.host.snapshot();
  if (!snapshot.writable) return;
  // Asked of the conversation itself: work kept on a computer reaches Stella without passing here.
  const turns = await ctx.host.conversationBackgroundTurns({
    conversationId,
    ownerGeneration: snapshot.ownerGeneration,
    since: payload.since,
    until: payload.returnedAt,
  });
  const arrivals: AwayArrivals = { ...counts, ...turns };
  if (awayHeldCount(arrivals) === 0) return;
  queueStellaNote(ctx, {
    noteId: `presence-return:${payload.since}`,
    conversationId,
    ownerGeneration: snapshot.ownerGeneration,
    fromThreadId: PRESENCE_NOTE_THREAD,
    text: presenceReturnText({
      label: payload.label || "another device",
      awayMs: payload.returnedAt - payload.since,
      arrivals,
    }),
  });
};

export const presenceDomain = {
  name: "presence",
  migrations: [PRESENCE_MIGRATION],
  calls: {
    "presence.active": {
      scope: "owner",
      parse: object({
        surface: literal(...PRESENCE_SURFACES),
        label: string({ max: 200 }),
      }),
      handler: active,
    },
  },
  views: {
    "presence.get": {
      parse: empty(),
      tables: ["user_presence"],
      read: (ctx) => readPresence(ctx.db),
    },
  },
  internal: {
    "presence.get": (ctx) => readPresence(ctx.db),
  },
  jobs: {
    [PRESENCE_RETURN_JOB]: { run: returned, maxAttempts: 6 },
  },
  purge: (ctx) => {
    ctx.db.run("DELETE FROM user_presence");
    return { pending: false };
  },
} satisfies OwnerDomain;
