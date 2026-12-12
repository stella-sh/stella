import type { SocialIncomingCall } from "@stella/contracts/backend/social-calls";
import { callAddresses } from "../../social/calls/mobile.js";
import { callPushConfigured, sendCallPush } from "../../social/calls/push.js";
import type { OwnerContext } from "../registry.js";

const JOB = "social.phoneRing";
type Pending = { conversationId: string; callId: string; until: number; end: boolean };

const readRing = (ctx: OwnerContext, conversationId: string) => {
  const row = ctx.db.one<{ ring_json: string }>("SELECT ring_json FROM social_call_rings WHERE conversation_id = ?", conversationId);
  return row ? JSON.parse(row.ring_json) as SocialIncomingCall : null;
};

const schedule = (ctx: OwnerContext, { conversationId, callId, until }: SocialIncomingCall, end: boolean) => {
  if (!callPushConfigured(ctx.env)) return;
  // A cancel supersedes an unsent ring. The job stamp protects a replacement job
  // when a cancel arrives while a provider request is already in flight.
  ctx.jobs.schedule(JOB, Date.now(), { conversationId, callId, until, end } satisfies Pending, { id: `${JOB}:${callId}` });
};

// Every device (including the one that answered) stops ringing. The phone ignores a
// cancel for an already accepted call. A late answer or decline cannot stop a newer call.
export const clearRing = (ctx: OwnerContext, conversationId: string, callId?: string) => {
  const ring = readRing(ctx, conversationId);
  if (!ring || (callId && ring.callId !== callId)) return;
  ctx.db.run("DELETE FROM social_call_rings WHERE conversation_id = ?", conversationId);
  schedule(ctx, ring, true);
};

export const clearBlockedRings = (ctx: OwnerContext, personId: string) => {
  for (const row of ctx.db.all<{ ring_json: string }>("SELECT ring_json FROM social_call_rings WHERE until > ?", Date.now())) {
    const ring = JSON.parse(row.ring_json) as SocialIncomingCall;
    if (ring.from.id === personId) clearRing(ctx, ring.conversationId, ring.callId);
  }
};

export const storeRing = (ctx: OwnerContext, ring: SocialIncomingCall) => {
  const old = readRing(ctx, ring.conversationId);
  if (old && old.callId !== ring.callId) clearRing(ctx, old.conversationId, old.callId);
  ctx.db.run(
    `INSERT INTO social_call_rings (conversation_id, call_id, ring_json, until) VALUES (?, ?, ?, ?)
     ON CONFLICT (conversation_id) DO UPDATE SET call_id = excluded.call_id, ring_json = excluded.ring_json, until = excluded.until`,
    ring.conversationId, ring.callId, JSON.stringify(ring), ring.until,
  );
  // A hub snapshot also arrives on every mute, track and membership change.
  if (old?.callId !== ring.callId) schedule(ctx, ring, false);
};

type CheckRing = (ctx: OwnerContext, ring: SocialIncomingCall) => Promise<boolean>;

const deliver = async (ctx: OwnerContext, raw: unknown, checkRing: CheckRing) => {
  const { conversationId, callId, until, end } = raw as Pending;
  if (!callPushConfigured(ctx.env)) return;
  const ring = readRing(ctx, conversationId);
  const current = () => {
    if (end) return Date.now() < until + 60_000;
    return !!ring && ring.callId === callId && until > Date.now() &&
      !!ctx.db.one("SELECT 1 FROM social_call_rings WHERE conversation_id = ? AND call_id = ?", conversationId, callId) &&
      !ctx.db.one("SELECT 1 FROM social_contacts WHERE person_id = ? AND blocked = 1", ring.from.id);
  };
  if (!current()) return;
  const addresses = await callAddresses(ctx);
  if (!addresses.length) return;
  // Only the hub knows whether a member has left or the call has ended while the job waited.
  if (!end && (!ring || !await checkRing(ctx, ring))) return;
  const title = !end && ring ? (ring.kind === "group" && ring.title !== ring.from.name ? `${ring.from.name} · ${ring.title}` : ring.from.name) : "";
  const outcomes = await Promise.all(addresses.map(async (entry) => {
    if (!entry) return "disabled";
    const outcome = await sendCallPush(ctx.env, entry.address, entry.test, {
      kind: end ? "social-ring-end" : "social-ring", callId, conversationId, title, until: String(until),
    }, async () => await entry.registered() && current());
    if (outcome === "unregistered") await entry.prune();
    return outcome;
  }));
  if (outcomes.length) console.log(JSON.stringify({ event: "social_call_push", end, outcomes }));
};

// A provider timeout may mean delivery. Do not retry and wake PushKit twice.
export const phoneRingJobs = (check: CheckRing) => ({
  [JOB]: { run: (ctx: OwnerContext, raw: unknown) => deliver(ctx, raw, check), maxAttempts: 1 },
});
