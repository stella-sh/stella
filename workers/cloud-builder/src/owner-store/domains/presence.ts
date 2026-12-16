import { clearSignedInClients, noteSignedInClient } from "./linked-file-copies.js";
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
import { agentReportReceipt } from "@stella/contracts/backend/agent-reports";
import { CLIENT_MSG_ID_PATTERN } from "@stella/contracts/turn-plane/turn-start";
import { empty, literal, object, optional, string } from "../args.js";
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

const ACTIVE_RATE = { count: 240, windowMs: 60 * 60_000 };

const RETURN_SETTLE_POLL_MS = 15_000;

const RETURN_SETTLE_MAX_MS = 15 * 60_000;

const RETURN_AWAITED_MAX = 500;

type ReturnPayload = { since: number; returnedAt: number; label: string };

export const readPresence = (db: OwnerDbReader): UserPresence | null => {
  const row = db.one<{ active_at: number; surface: string; label: string }>(
    "SELECT active_at, surface, label FROM user_presence WHERE id = 1",
  );
  return row ? { activeAt: row.active_at, surface: row.surface as UserPresence["surface"], label: row.label } : null;
};

/** Run after the user is seen active (Always-on moves a long, quiet Reflection choice in once they're back). */
export const presenceActiveHooks: Array<(ctx: Pick<OwnerContext, "db" | "jobs" | "now">) => void> = [];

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
  for (const hook of presenceActiveHooks) hook({ db: ctx.db, jobs: ctx.jobs, now: at });
};

const active = (ctx: OwnerContext, args: PresenceCalls["presence.active"]["args"] & { installId?: string }): PresenceCalls["presence.active"]["result"] => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "presence.active", ACTIVE_RATE, "Too many presence updates. Please wait a moment.");
  noteSignedInClient(ctx, ctx.caller?.sessionId, args.surface, args.installId);
  markActive(ctx, ctx.now, args.surface, args.label.trim().slice(0, PRESENCE_LABEL_MAX) || args.surface);
  return { activeAt: ctx.now };
};

const SURFACE_OF_SOURCE: Readonly<Record<string, UserPresence["surface"]>> = {
  mobile: "phone",
  web: "web",
  desktop: "desktop",
  placement: "desktop",
};

type TurnStart = { turnKind: string; lane: string; source?: string; hidden?: boolean; createdAt: number };

/** Where a turn the user started by sending a chat message came from; undefined for any other turn. */
export const userTurnSurface = (event: TurnStart): UserPresence["surface"] | undefined =>
  event.turnKind === "chat" && event.lane === "chat" && !event.hidden && event.source
    ? SURFACE_OF_SOURCE[event.source]
    : undefined;

export const noteUserTurn = (ctx: Pick<OwnerContext, "db" | "jobs">, event: TurnStart): void => {
  const surface = userTurnSurface(event);
  if (!surface) return;
  const current = readPresence(ctx.db);
  if (current && current.activeAt >= event.createdAt) return;
  const label = current?.surface === surface ? current.label : surface === "desktop" ? "a computer" : surface;
  markActive(ctx, event.createdAt, surface, label);
};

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

const arrivalsOpen = (db: OwnerDbReader, conversationId: string, since: number, until: number): boolean =>
  db.one<{ found: number }>(
    `SELECT 1 AS found FROM agent_report_outbox
      WHERE requester_kind = 'conversation' AND requester_id = ? AND created_at > ? AND created_at <= ?
        AND thread_id <> ? AND state IN ('pending', 'offered')
      LIMIT 1`,
    conversationId,
    since,
    until,
    PRESENCE_NOTE_THREAD,
  ) !== null;

const deliveredInputIds = (db: OwnerDbReader, conversationId: string, since: number, until: number): string[] =>
  db
    .all<{ report_id: string; kind: string; delivered_via: string | null }>(
      `SELECT report_id, kind, delivered_via FROM agent_report_outbox
        WHERE requester_kind = 'conversation' AND requester_id = ? AND created_at > ? AND created_at <= ?
          AND thread_id <> ? AND state = 'delivered'
        ORDER BY created_at DESC LIMIT ?`,
      conversationId,
      since,
      until,
      PRESENCE_NOTE_THREAD,
      RETURN_AWAITED_MAX,
    )
    .flatMap((row) => {
      const id =
        row.kind === "note"
          ? row.report_id
          : row.delivered_via === "cloud"
            ? agentReportReceipt(row.report_id)
            : row.delivered_via?.startsWith("device:")
              ? `agent-report:${row.report_id}`
              : undefined;
      return id && CLIENT_MSG_ID_PATTERN.test(id) ? [id] : [];
    });

const returned = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const payload = (raw ?? {}) as Partial<ReturnPayload>;
  if (typeof payload.since !== "number" || typeof payload.returnedAt !== "number") return;
  const conversationId = readMainConversationId(ctx.db);
  if (!conversationId) return;
  const span = { since: payload.since, returnedAt: payload.returnedAt, label: payload.label ?? "" } satisfies ReturnPayload;
  const settling = ctx.now < span.returnedAt + RETURN_SETTLE_MAX_MS;
  const later = (at: number) =>
    ctx.jobs.schedule(PRESENCE_RETURN_JOB, Math.max(at, ctx.now + RETURN_SETTLE_POLL_MS), span, {
      id: `presence-return:${span.since}`,
    });
  const counts = arrivalsBetween(ctx.db, conversationId, span.since, span.returnedAt);
  if (settling && arrivalsOpen(ctx.db, conversationId, span.since, span.returnedAt)) {
    later(ctx.now);
    return;
  }
  const snapshot = await ctx.host.snapshot();
  if (!snapshot.writable) return;
  const turns = await ctx.host.conversationBackgroundTurns({
    conversationId,
    ownerGeneration: snapshot.ownerGeneration,
    since: span.since,
    until: span.returnedAt,
    clientMsgIds: deliveredInputIds(ctx.db, conversationId, span.since, span.returnedAt),
  });
  if (settling && turns.running > 0) {
    later(ctx.now);
    return;
  }
  const arrivals: AwayArrivals = { ...counts, ...turns };
  if (awayHeldCount(arrivals) === 0) return;
  queueStellaNote(ctx, {
    noteId: `presence-return:${span.since}`,
    conversationId,
    ownerGeneration: snapshot.ownerGeneration,
    fromThreadId: PRESENCE_NOTE_THREAD,
    text: presenceReturnText({
      label: span.label || "another device",
      awayMs: span.returnedAt - span.since,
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
        installId: optional(string({ min: 1, max: 256 })),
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
    clearSignedInClients(ctx);
    ctx.db.run("DELETE FROM user_presence");
    return { pending: false };
  },
} satisfies OwnerDomain;
