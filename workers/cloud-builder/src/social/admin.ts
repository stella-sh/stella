import { messageFailure } from "./log-fields.js";
import { fail, json } from "../http/response.js";
import { ownerGateStub } from "../rpc-release.js";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { parseSnapshot, standingOf, type ReportRow, type SocialStanding } from "../owner-store/domains/social-safety.js";
import { HUB_ID_PATTERN, hubKindOf, type HubResult } from "./protocol.js";

const LIST_DEFAULT = 50;
const LIST_MAX = 200;
const DAY = 24 * 60 * 60_000;
const REVIEWED_RETENTION_MS = 180 * DAY;
const PRUNE_BATCH = 500;
const STATUSES = new Set(["open", "reviewed", "dismissed"]);

type ModerationRow = { owner_id: string; standing: string; reason: string; updated_at: number; updated_by: string; reviewed_at: number | null };

const database = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new Error("D1 is not bound.");
  return env.DB;
};

const readBody = async (request: Request): Promise<Record<string, unknown> | null> => {
  const body = (await request.json().catch(() => null)) as unknown;
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
};

const text = (value: unknown, max = 512): string | null => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed && trimmed.length <= max ? trimmed : null;
};

const reportSummary = (row: ReportRow & { target_handle?: string | null; standing?: string | null }) => ({
  id: row.id,
  createdAt: row.created_at,
  status: row.status,
  reason: row.reason,
  note: row.note,
  target: {
    kind: row.target_kind,
    personId: row.target_person,
    handle: row.target_handle ?? null,
    ownerId: row.target_owner,
    conversationId: row.conversation_id,
    seq: row.seq,
    communityId: row.community_id,
    standing: row.target_owner ? standingOf(row.standing) : null,
  },
  reporter: { personId: row.reporter_person, ownerId: row.reporter_owner, countsTowardLimit: row.counts === 1 },
  reviewedAt: row.reviewed_at,
  emailed: row.notified_at !== null,
});

/** GET ?status=open|reviewed|dismissed|all (default open), ownerId= (reports about one account), communityId=, before= (createdAt cursor), limit=. */
export const listReports = async (url: URL, env: Cloudflare.Env): Promise<Response> => {
  const status = url.searchParams.get("status") ?? "open";
  if (status !== "all" && !STATUSES.has(status)) return fail(400, "status must be open, reviewed, dismissed or all.");
  const limit = Math.min(LIST_MAX, Math.max(1, Number(url.searchParams.get("limit") ?? LIST_DEFAULT) || LIST_DEFAULT));
  const before = Number(url.searchParams.get("before") ?? "");
  const ownerId = text(url.searchParams.get("ownerId"));
  const communityId = text(url.searchParams.get("communityId"), 40);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (status !== "all") where.push("r.status = ?"), binds.push(status);
  if (ownerId) where.push("r.target_owner = ?"), binds.push(ownerId);
  if (communityId) where.push("r.community_id = ?"), binds.push(communityId);
  if (Number.isFinite(before) && before > 0) where.push("r.created_at < ?"), binds.push(before);
  const { results } = await database(env)
    .prepare(
      `SELECT r.*, p.handle AS target_handle, m.standing AS standing FROM social_reports r
         LEFT JOIN social_profiles p ON p.person_id = r.target_person
         LEFT JOIN social_moderation m ON m.owner_id = r.target_owner
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY r.created_at DESC LIMIT ?`,
    )
    .bind(...binds, limit + 1)
    .all<ReportRow & { target_handle: string | null; standing: string | null }>();
  const page = results.slice(0, limit);
  return json({ reports: page.map(reportSummary), nextBefore: results.length > limit ? (page.at(-1)?.created_at ?? null) : null });
};

/** GET ?id=: the report with its snapshot, the reported account's standing and how many others reported it. */
export const readReport = async (url: URL, env: Cloudflare.Env): Promise<Response> => {
  const id = text(url.searchParams.get("id"), 64);
  if (!id) return fail(400, "Missing id.");
  const db = database(env);
  const row = await db
    .prepare(
      `SELECT r.*, p.handle AS target_handle, m.standing AS standing FROM social_reports r
         LEFT JOIN social_profiles p ON p.person_id = r.target_person
         LEFT JOIN social_moderation m ON m.owner_id = r.target_owner WHERE r.id = ?`,
    )
    .bind(id)
    .first<ReportRow & { target_handle: string | null; standing: string | null }>();
  if (!row) return fail(404, "No such report.");
  const [moderation, totals] = await Promise.all([
    row.target_owner ? db.prepare("SELECT * FROM social_moderation WHERE owner_id = ?").bind(row.target_owner).first<ModerationRow>() : null,
    row.target_owner
      ? db
          .prepare(
            `SELECT COUNT(*) AS reports, COUNT(DISTINCT reporter_owner) AS reporters,
                    COUNT(DISTINCT CASE WHEN created_at > ?2 THEN reporter_owner END) AS reporters_day,
                    COUNT(DISTINCT CASE WHEN created_at > ?2 AND counts = 1 THEN reporter_owner END) AS counting_day,
                    SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open
               FROM social_reports WHERE target_owner = ?1 AND target_kind <> 'community'`,
          )
          .bind(row.target_owner, Date.now() - DAY)
          .first<{ reports: number; reporters: number; reporters_day: number; counting_day: number; open: number }>()
      : null,
  ]);
  return json({
    ...reportSummary(row),
    snapshot: parseSnapshot(row.snapshot),
    moderation: moderation
      ? { standing: standingOf(moderation.standing), reason: moderation.reason, updatedAt: moderation.updated_at, updatedBy: moderation.updated_by, reviewedAt: moderation.reviewed_at }
      : null,
    aboutThisAccount: totals
      ? {
          reports: totals.reports,
          reporters: totals.reporters,
          reportersLastDay: totals.reporters_day,
          countingReportersLastDay: totals.counting_day,
          open: totals.open ?? 0,
        }
      : null,
  });
};

/** POST {id}: closes a report without acting on anyone. */
export const dismissReport = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const body = await readBody(request);
  const id = text(body?.id, 64);
  if (!id) return fail(400, "Expected {\"id\": \"<report id>\"}.");
  const result = await database(env)
    .prepare("UPDATE social_reports SET status = 'dismissed', reviewed_at = ? WHERE id = ? AND status = 'open'")
    .bind(Date.now(), id)
    .run();
  if ((result.meta.changes ?? 0) === 0) return fail(404, "No open report with that id.");
  return json({ id, status: "dismissed" });
};

const pushStanding = async (env: Cloudflare.Env, ownerId: string): Promise<{ pushed: boolean; detail?: string }> => {
  try {
    const response = (await ownerGateStub(env.OWNER_GATES, ownerId).socialInternal("social.setStanding", {})) as RpcResponse;
    return response.ok ? { pushed: true } : { pushed: false, detail: messageFailure(response.error).code };
  } catch (error) {
    return { pushed: false, detail: messageFailure(error).code };
  }
};

/**
 * POST {ownerId | personId | reportId, standing: ok|limited|suspended, reason?}: the review decision. It marks the account
 * reviewed (only later reports count toward an automatic limit), closes its open reports and tells its gate.
 */
export const setStandingRoute = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const body = await readBody(request);
  if (!body) return fail(400, "Expected a JSON body.");
  const standing = body.standing;
  if (standing !== "ok" && standing !== "limited" && standing !== "suspended") return fail(400, "standing must be ok, limited or suspended.");
  const db = database(env);
  let ownerId = text(body.ownerId);
  const personId = text(body.personId, 40);
  const reportId = text(body.reportId, 64);
  if (!ownerId && personId) {
    ownerId = (await db.prepare("SELECT owner_id FROM social_profiles WHERE person_id = ?").bind(personId).first<{ owner_id: string }>())?.owner_id ?? null;
  }
  if (!ownerId && reportId) {
    ownerId = (await db.prepare("SELECT target_owner FROM social_reports WHERE id = ?").bind(reportId).first<{ target_owner: string | null }>())?.target_owner ?? null;
  }
  if (!ownerId) return fail(404, "Give ownerId, personId or reportId of an account.");
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
  const now = Date.now();
  const [, closed] = await db.batch([
    db
      .prepare(
        `INSERT INTO social_moderation (owner_id, standing, reason, updated_at, updated_by, reviewed_at) VALUES (?, ?, ?, ?, 'admin', ?)
         ON CONFLICT (owner_id) DO UPDATE SET standing = excluded.standing, reason = excluded.reason, updated_at = excluded.updated_at,
           updated_by = 'admin', reviewed_at = excluded.reviewed_at`,
      )
      .bind(ownerId, standing, reason, now, now),
    db.prepare("UPDATE social_reports SET status = 'reviewed', reviewed_at = ? WHERE target_owner = ? AND status = 'open' AND target_kind <> 'community'").bind(now, ownerId),
  ]);
  const push = await pushStanding(env, ownerId);
  console.log(JSON.stringify({ event: "social_standing_set", standing, pushed: push.pushed }));
  return json({ ownerId, standing: standing as SocialStanding, reviewedAt: now, reportsClosed: closed?.meta.changes ?? 0, ...push });
};

/** POST {communityId}: deletes a team for everyone (messages and files erased) and turns off its invite links. */
export const removeTeam = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const body = await readBody(request);
  const communityId = text(body?.communityId, 40);
  if (!communityId || !HUB_ID_PATTERN.test(communityId) || hubKindOf(communityId) !== "community") return fail(400, "Expected {\"communityId\": \"c…\"}.");
  const hub = ownerGateStub(env.SOCIAL_HUBS, communityId);
  const info = (await hub.ownerOf()) as HubResult<{ title: string; memberCount: number; deleted: boolean; personId: string | null }>;
  if (!info.ok) return fail(502, info.message, { code: info.code });
  const destroyed = (await hub.destroy({ personId: null })) as HubResult<null>;
  if (!destroyed.ok) return fail(502, destroyed.message, { code: destroyed.code });
  const now = Date.now();
  const db = database(env);
  const [invites, reports] = await db.batch([
    db.prepare("UPDATE social_invites SET revoked_at = ? WHERE kind = 'community' AND target = ? AND revoked_at IS NULL").bind(now, communityId),
    db.prepare("UPDATE social_reports SET status = 'reviewed', reviewed_at = ? WHERE community_id = ? AND target_kind = 'community' AND status = 'open'").bind(now, communityId),
  ]);
  console.log(JSON.stringify({ event: "social_team_removed", members: info.value.memberCount }));
  return json({
    communityId,
    name: info.value.title,
    members: info.value.memberCount,
    alreadyDeleted: info.value.deleted,
    invitesRevoked: invites?.meta.changes ?? 0,
    reportsClosed: reports?.meta.changes ?? 0,
  });
};

/** Account deletion: reports keep the snapshot for review but forget which account filed them; the account's own moderation row goes. */
export const forgetSocialModeration = (db: D1Database, ownerId: string, guard?: { when: string; params: readonly unknown[] }): D1PreparedStatement[] => {
  const extra = guard ? ` AND ${guard.when}` : "";
  const params = guard?.params ?? [];
  return [
    db.prepare(`UPDATE social_reports SET reporter_owner = '' WHERE reporter_owner = ?${extra}`).bind(ownerId, ...params),
    db.prepare(`UPDATE social_reports SET target_owner = NULL WHERE target_owner = ?${extra}`).bind(ownerId, ...params),
    db.prepare(`DELETE FROM social_moderation WHERE owner_id = ?${extra}`).bind(ownerId, ...params),
  ];
};
/** Daily: a report that was dismissed or acted on is deleted, snapshot included, 180 days after its review; open ones stay. */
export const pruneSocialReports = async (env: Cloudflare.Env): Promise<number> => {
  if (!env.DB) return 0;
  const cutoff = Date.now() - REVIEWED_RETENTION_MS;
  let removed = 0;
  for (;;) {
    const result = await env.DB.prepare(
      `DELETE FROM social_reports WHERE id IN (
         SELECT id FROM social_reports WHERE status <> 'open' AND reviewed_at IS NOT NULL AND reviewed_at < ? LIMIT ?)`,
    )
      .bind(cutoff, PRUNE_BATCH)
      .run();
    const changes = result.meta.changes ?? 0;
    removed += changes;
    if (changes < PRUNE_BATCH) break;
  }
  if (removed > 0) console.log(JSON.stringify({ event: "social_reports_pruned", removed }));
  return removed;
};
