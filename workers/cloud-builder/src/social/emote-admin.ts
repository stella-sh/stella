import { deletePictures, PICTURE_ID_PATTERN } from "./pictures.js";
import { SOCIAL_PICTURE_PATH } from "./protocol.js";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

/**
 * POST {pictureId, reportId?}: a moderator's decision on an emote. The picture is deleted (so it stops drawing in every
 * message, reaction, picker and Team), struck from every Team, and can't be added again; a given report is marked reviewed.
 */
export const removeEmotePicture = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as { pictureId?: unknown; reportId?: unknown } | null;
  const pictureId = typeof body?.pictureId === "string" ? body.pictureId : "";
  if (!PICTURE_ID_PATTERN.test(pictureId)) return json({ error: 'Expected {"pictureId": "…"}.' }, 400);
  if (!env.DB) return json({ error: "No database." }, 503);
  const now = Date.now();
  const statements = [
    env.DB.prepare("UPDATE social_emote_pictures SET removed_at = ? WHERE picture_id = ? AND removed_at IS NULL").bind(now, pictureId),
    env.DB.prepare("DELETE FROM social_team_emotes WHERE picture_id = ?").bind(pictureId),
    env.DB.prepare("UPDATE social_reports SET status = 'reviewed', reviewed_at = ? WHERE target_kind = 'emote' AND status = 'open' AND snapshot LIKE ?").bind(now, `%${pictureId}%`),
  ];
  const [marked, teams, reports] = await env.DB.batch(statements);
  await deletePictures(env, [pictureId]);
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const base = String((env as unknown as Record<string, unknown>).CLOUD_BUILDER_PUBLIC_URL ?? "").replace(/\/+$/u, "");
  if (cache && base) await cache.delete(new Request(`${base}${SOCIAL_PICTURE_PATH}${pictureId}`)).catch(() => false);
  console.log(JSON.stringify({ event: "social_emote_removed", known: (marked?.meta.changes ?? 0) > 0 }));
  return json({ pictureId, removed: true, teams: teams?.meta.changes ?? 0, reportsClosed: reports?.meta.changes ?? 0 });
};