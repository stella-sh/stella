import { createHash } from "node:crypto";
import type { PresenceSurface } from "@stella/contracts/backend/presence";
import type { OwnerContext } from "../registry.js";
import { readSessionRevocations } from "./account.js";

type Session = { id: string; expiresAt: string; createdAt: string };
type SessionBatch = { until: number; rows: Promise<Session[]> };
type Participation = { session: string; surface: PresenceSurface; installation?: string };
const CACHE_KEY = "drive:linked-file-sessions";
const PARTICIPANTS = "presence:linked-file-clients";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const participants = (ctx: OwnerContext) => ctx.storage.kv.get<Participation[]>(PARTICIPANTS) ?? [];

// A browser that only approves a native sign-in has a session too, but never
// opens chat. Remember actual clients even while asleep; count them only while
// their corresponding Better Auth sessions are still valid. Keep this index
// owner-local, bounded and independent of names, IP addresses and user agents.
export function noteSignedInClient(ctx: OwnerContext, sessionId: string | undefined, surface: PresenceSurface, installId?: string) {
  if (!sessionId || ctx.crew) return;
  const session = digest(sessionId);
  const installation = installId?.trim() ? digest(installId) : undefined;
  const clients = participants(ctx);
  const previous = clients.find(client => client.session === session);
  if (previous && (!installation || previous.installation === installation)) return;
  ctx.storage.kv.put(PARTICIPANTS, [
    { session, surface, installation }, ...clients.filter(client => client.session !== session).slice(0, 255),
  ]);
  ctx.db.memory?.delete(CACHE_KEY);
}

export function clearSignedInClients(ctx: OwnerContext) {
  ctx.storage.kv.delete(PARTICIPANTS);
  ctx.db.memory?.delete(CACHE_KEY);
}

export function multipleSignedInClients(ctx: OwnerContext, rows: Session[]): boolean {
  const { sessionIds, minIatMs } = readSessionRevocations(ctx.db);
  const now = Date.now();
  const active = new Set(rows.filter(row => Date.parse(row.expiresAt) > now && Date.parse(row.createdAt) >= minIatMs &&
    !sessionIds.includes(row.id)).map(row => digest(row.id)));
  const surfaces = new Set<PresenceSurface>();
  const installations = new Set<string>();
  for (const client of participants(ctx)) {
    if (!active.has(client.session)) continue;
    // Older clients have no stable ID in presence.active. They can establish
    // a second surface, never a second installation on the same surface.
    surfaces.add(client.surface);
    if (client.installation) installations.add(client.installation);
    if (surfaces.size > 1 || installations.size > 1) return true;
  }
  return false;
}

// Old publishers prepare each linked file (and each folder child) separately.
// Coalesce their D1 reads in this OwnerGate only. Recheck expiry and the local
// sign-out fence on every use, including after a concurrent session revocation.
export async function allowLinkedFileCopies(ctx: OwnerContext): Promise<boolean> {
  if (ctx.drive) return ctx.drive.linkedFileCopiesAllowed === true;
  if (ctx.crew || !ctx.env.DB || participants(ctx).length < 2) return false;
  const now = Date.now();
  let batch = ctx.db.memory?.get(CACHE_KEY) as SessionBatch | undefined;
  if (!batch || batch.until <= now) {
    const rows = ctx.env.DB.prepare(
      `SELECT s.id, s.expiresAt, s.createdAt FROM session s
       JOIN user u ON u.id = s.userId
       WHERE s.userId = ? AND u.isAnonymous = 0 AND s.expiresAt > ?`,
    ).bind(ctx.ownerId, new Date(now).toISOString()).all<Session>()
      .then(result => result.results).catch(() => []);
    batch = { until: now + 10_000, rows };
    ctx.db.memory?.set(CACHE_KEY, batch);
  }
  return multipleSignedInClients(ctx, await batch.rows);
}
