import { messageFailure } from "./log-fields.js";
import { Effect } from "effect";
import { SOCIAL_INVITE_CODE_PATTERN, type SocialPublicInvite } from "@stella/contracts/backend/social";
import { invitePerson, resolveInvite } from "../owner-store/domains/social-core.js";
import { RpcError } from "../owner-store/errors.js";
import { rateKeyForIp } from "../http/client-ip.js";

/**
 * Lookups per network (an IPv4 address or an IPv6 /64) and overall. Misses (any unusable code) have their own,
 * tighter budget, so a network that guesses runs out long before a team opening one link from an office does.
 */
const LIMITS = {
  network: { windowMs: 10 * 60_000, max: 60 },
  networkMisses: { windowMs: 60 * 60_000, max: 30 },
  all: { windowMs: 60_000, max: 3_000 },
  allMisses: { windowMs: 60_000, max: 600 },
} as const;

/** Every answer takes at least this long, so the unusable states (all one query) can't be told apart by time. */
const ANSWER_FLOOR_MS = 300;
const KEEP_MS = 2 * 24 * 60 * 60_000;

type Bucket = keyof typeof LIMITS;

const json = (status: number, body: SocialPublicInvite, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      "referrer-policy": "no-referrer",
      ...extra,
    },
  });

const secretOf = (env: Cloudflare.Env): string => {
  const values = env as unknown as Record<string, unknown>;
  const secret = [values.BETTER_AUTH_SECRET_V2, values.BETTER_AUTH_SECRET].find((value) => typeof value === "string" && value.trim());
  return typeof secret === "string" ? secret.trim() : "stella-social-invite";
};

const networkKey = async (env: Cloudflare.Env, network: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secretOf(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`social-invite-network:${network}`)));
  return Array.from(mac.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * The visitor's network. A request from the internet always carries Cloudflare's own `cf-connecting-ip`, which a
 * caller can't set; only a request without it (stella.sh's server calling through its service binding) may name
 * the visitor in `x-stella-visitor-ip`.
 */
const visitorNetwork = (request: Request): { network: string; via: "edge" | "site" | "none" } => {
  const edge = request.headers.get("cf-connecting-ip")?.trim();
  if (edge) return { network: rateKeyForIp(edge), via: "edge" };
  const site = request.headers.get("x-stella-visitor-ip")?.trim();
  if (site && site.length <= 64 && /^[0-9a-f:.]+$/iu.test(site)) return { network: rateKeyForIp(site), via: "site" };
  return { network: "unknown", via: "none" };
};

const count = (db: D1Database, key: string, bucket: Bucket, now: number) => {
  const windowStart = now - (now % LIMITS[bucket].windowMs);
  return db
    .prepare(
      `INSERT INTO social_invite_lookups (key, window_start, n) VALUES (?1, ?2, 1)
       ON CONFLICT(key) DO UPDATE SET n = CASE WHEN window_start = ?2 THEN n + 1 ELSE 1 END, window_start = ?2
       RETURNING n`,
    )
    .bind(`${bucket}:${key}`, windowStart);
};

const peek = (db: D1Database, key: string, bucket: Bucket, now: number) => {
  const windowStart = now - (now % LIMITS[bucket].windowMs);
  return db.prepare("SELECT n FROM social_invite_lookups WHERE key = ?1 AND window_start = ?2").bind(`${bucket}:${key}`, windowStart);
};

const retryAfter = (bucket: Bucket, now: number): number => Math.max(1, Math.ceil((LIMITS[bucket].windowMs - (now % LIMITS[bucket].windowMs)) / 1000));

const answerOf = async (env: Cloudflare.Env, code: string, now: number): Promise<SocialPublicInvite> => {
  const invite = await resolveInvite(env, code, now);
  if (!invite) return { status: "invalid" };
  const person = invitePerson(env, invite.from);
  const from = { name: person.name, handle: person.handle, pictureUrl: person.avatarUrl };
  if (invite.kind === "friend") return { status: "ok", kind: "friend", from };
  const target = { memberCount: invite.summary.memberCount, pictureUrl: invite.summary.pictureUrl };
  if (invite.kind === "group") return { status: "ok", kind: "group", from, group: { title: invite.summary.title, ...target } };
  return { status: "ok", kind: "team", from, team: { name: invite.summary.title, ...target } };
};

/** `GET /api/social/invite/:code`: what stella.sh/i/<code> shows to anyone, signed in or not. */
export const publicInviteResponse = async (request: Request, env: Cloudflare.Env, rawCode: string, waitUntil: (promise: Promise<unknown>) => void): Promise<Response> => {
  const started = Date.now();
  const db = env.DB;
  const settle = async (response: Response): Promise<Response> => {
    const wait = ANSWER_FLOOR_MS - (Date.now() - started);
    if (wait > 0) await Effect.runPromise(Effect.sleep(wait));
    return response;
  };
  if (!db) return settle(json(503, { status: "busy", retryAfterSec: 30 }, { "retry-after": "30" }));
  const now = Date.now();
  const { network, via } = visitorNetwork(request);
  const key = await networkKey(env, network);
  const [networkCount, allCount, networkMisses, allMisses] = await db.batch<{ n: number }>([
    count(db, key, "network", now),
    count(db, "all", "all", now),
    peek(db, key, "networkMisses", now),
    peek(db, "all", "allMisses", now),
  ]);
  const over = (
    [
      ["network", networkCount],
      ["all", allCount],
      ["networkMisses", networkMisses],
      ["allMisses", allMisses],
    ] as const
  ).find(([bucket, result]) => (result.results?.[0]?.n ?? 0) > LIMITS[bucket].max || (bucket.endsWith("Misses") && (result.results?.[0]?.n ?? 0) >= LIMITS[bucket].max));
  if (Math.random() < 0.01) waitUntil(db.prepare("DELETE FROM social_invite_lookups WHERE window_start < ?").bind(now - KEEP_MS).run().catch(() => undefined));
  if (over) {
    const seconds = retryAfter(over[0], now);
    console.log(JSON.stringify({ event: "social_invite_lookup", status: "busy", bucket: over[0], via }));
    return settle(json(429, { status: "busy", retryAfterSec: seconds }, { "retry-after": String(seconds) }));
  }
  const code = rawCode.trim().toLowerCase();
  let answer: SocialPublicInvite;
  try {
    answer = SOCIAL_INVITE_CODE_PATTERN.test(code) ? await answerOf(env, code, now) : { status: "invalid" };
  } catch (error) {
    if (!(error instanceof RpcError)) console.error(JSON.stringify({ event: "social_invite_lookup_failed", ...messageFailure(error) }));
    return settle(json(503, { status: "busy", retryAfterSec: 5 }, { "retry-after": "5" }));
  }
  if (answer.status === "invalid") await db.batch([count(db, key, "networkMisses", now), count(db, "all", "allMisses", now)]);
  console.log(JSON.stringify({ event: "social_invite_lookup", status: answer.status, via }));
  return settle(json(200, answer));
};