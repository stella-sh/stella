// Calls on the account's own gate: the owner calls a desktop uses to start, join and leave a call
// (each forwarded to the conversation's hub, which holds the call and proxies the SFU), the
// hub's pushes of call state (internal `social.hubCall`), and the two live views built from them.
// A ring from someone this account blocked is never stored, so it never shows.

import type { Parser } from "@stella/owner-store/args";
import type { SocialCall, SocialCallSignal, SocialCallSignalResult, SocialCallsState, SocialIncomingCall } from "@stella/contracts/backend/social-calls";
import { boolean, empty, json, literal, nullable, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDomain } from "../registry.js";
import { parseConversationId } from "../../social/protocol.js";
import { clearRing, phoneRingJobs, storeRing } from "./social-rings.js";
import { callsConfigured } from "../../social/calls/hub-calls.js";
import type { HubCallInput, HubCallPush } from "../../social/calls/hub-calls.js";
import { billingSubscriber } from "./billing.js";
import { blockedIds, hubStub, hubValue, readMe, requireWriter, socialSelf } from "./social-core.js";

const conversation = () => string({ min: 26, max: 40 });
const device = () => string({ min: 6, max: 40, pattern: /^[A-Za-z0-9_-]+$/u });
const callId = () => string({ min: 10, max: 40 });
const track = () => optional(nullable(string({ max: 120 })));

export const SOCIAL_CALLS_MIGRATION = {
  id: "social-calls.1-init",
  statements: [
    `CREATE TABLE social_calls (conversation_id TEXT PRIMARY KEY, call_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE social_call_rings (conversation_id TEXT PRIMARY KEY, call_id TEXT NOT NULL, ring_json TEXT NOT NULL, until INTEGER NOT NULL)`,
    `CREATE TABLE social_call_mine (id INTEGER PRIMARY KEY CHECK (id = 1), conversation_id TEXT NOT NULL, call_id TEXT NOT NULL,
       device_id TEXT NOT NULL, joined_at INTEGER NOT NULL)`,
  ],
};

// Hub pushes can arrive out of order; each carries the hub's rev, and an older one never overwrites a
// newer state (an ended call is kept as a "null" row so a late snapshot can't bring it back).
export const SOCIAL_CALLS_REV_MIGRATION = {
  id: "social-calls.2-rev",
  statements: [`ALTER TABLE social_calls ADD COLUMN rev INTEGER NOT NULL DEFAULT 0`],
};

const TABLES = ["social_calls", "social_call_rings", "social_call_mine"] as const;

type MineRow = { conversation_id: string; call_id: string; device_id: string; joined_at: number };

const target = (conversationId: string) => {
  const parsed = parseConversationId(conversationId);
  if (!parsed) throw new RpcError("NOT_FOUND", "That conversation doesn't exist.");
  return parsed;
};

const askHub = async <T>(ctx: OwnerContext, conversationId: string, input: HubCallInput): Promise<T> => {
  const { hubId } = target(conversationId);
  return (await hubValue(hubStub(ctx.env, hubId).call(input))) as T;
};

const me = (ctx: OwnerContext) => {
  const self = socialSelf(ctx);
  if (!self) return requireWriter(ctx) as never;
  return self;
};

const mine = (ctx: Pick<OwnerContext, "db">): MineRow | null => ctx.db.one<MineRow>("SELECT * FROM social_call_mine WHERE id = 1");

/** Stores the hub's state of a call; false when a newer one is already here (nothing changes). */
const storeCall = (ctx: OwnerContext, conversationId: string, call: SocialCall | null, rev: number): boolean => {
  const held = ctx.db.one<{ rev: number }>("SELECT rev FROM social_calls WHERE conversation_id = ?", conversationId);
  if (held && held.rev > rev) return false;
  ctx.db.run(
    `INSERT INTO social_calls (conversation_id, call_json, updated_at, rev) VALUES (?, ?, ?, ?)
     ON CONFLICT (conversation_id) DO UPDATE SET call_json = excluded.call_json, updated_at = excluded.updated_at, rev = excluded.rev`,
    conversationId,
    JSON.stringify(call),
    ctx.now,
    rev,
  );
  // Ended calls older than a day have nothing left to order against.
  ctx.db.run("DELETE FROM social_calls WHERE call_json = 'null' AND updated_at < ?", ctx.now - 86_400_000);
  const own = mine(ctx);
  const self = readMe(ctx.db);
  if (own && own.conversation_id === conversationId && self) {
    const still = call?.callId === own.call_id && call.participants.some((p) => p.personId === self.person_id && p.deviceId === own.device_id);
    if (!still) ctx.db.run("DELETE FROM social_call_mine WHERE id = 1");
  }
  return true;
};

const join = async (ctx: OwnerContext, args: { conversationId: string; deviceId: string; muted?: boolean; ring?: boolean; expectedCallId?: string; resume?: boolean }) => {
  requireWriter(ctx);
  if (!billingSubscriber(ctx)) throw new RpcError("FORBIDDEN", "Calls come with a Stella plan.", { reason: "calls_subscription_required" });
  const identity = me(ctx);
  const { channelId } = target(args.conversationId);
  const own = mine(ctx);
  const { rev, ...result } = await askHub<{ call: SocialCall; rev: number; sessionId: string; iceServers: Array<{ urls: string[]; username?: string; credential?: string }> }>(
    ctx,
    args.conversationId,
    { op: "join", identity, channelId, deviceId: args.deviceId, muted: args.muted === true, ring: args.ring !== false && !args.expectedCallId && args.resume !== true, expectedCallId: args.expectedCallId, ...(args.resume ? { resume: true } : {}) },
  );
  storeCall(ctx, args.conversationId, result.call, rev);
  ctx.db.run(
    `INSERT INTO social_call_mine (id, conversation_id, call_id, device_id, joined_at) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET conversation_id = excluded.conversation_id, call_id = excluded.call_id,
       device_id = excluded.device_id, joined_at = excluded.joined_at`,
    args.conversationId,
    result.call.callId,
    args.deviceId,
    ctx.now,
  );
  clearRing(ctx, args.conversationId, result.call.callId);
  // A stale Join must not evict a call on another device. Retire the old place only
  // after admission; leaveCall checks the conversation before clearing the new one.
  if (own && own.conversation_id !== args.conversationId) {
    await leaveCall(ctx, { conversationId: own.conversation_id, callId: own.call_id, deviceId: own.device_id }).catch(() => undefined);
  }
  return result;
};

const leaveCall = async (ctx: OwnerContext, args: { conversationId: string; callId: string; deviceId: string }) => {
  const identity = me(ctx);
  const { channelId } = target(args.conversationId);
  const own = mine(ctx);
  if (own && own.conversation_id === args.conversationId && own.device_id === args.deviceId) ctx.db.run("DELETE FROM social_call_mine WHERE id = 1");
  await askHub(ctx, args.conversationId, { op: "leave", personId: identity.id, channelId, callId: args.callId, deviceId: args.deviceId });
  return { ok: true as const };
};

const hubCall = (ctx: OwnerContext, raw: unknown): null => {
  const input = raw as HubCallPush;
  const self = readMe(ctx.db);
  if (!self || self.person_id !== input.personId) return null;
  if (!storeCall(ctx, input.conversationId, input.call, input.rev)) return null;
  const ring: SocialIncomingCall | null = input.ring && billingSubscriber(ctx) ? input.ring : null;
  // Rung by someone this account blocked: decline on its behalf, so the call doesn't list them as ringing.
  const blocked = ring && blockedIds(ctx.db).has(ring.from.id);
  if (ring && blocked) {
    const { channelId } = target(input.conversationId);
    void askHub(ctx, input.conversationId, { op: "decline", personId: input.personId, channelId, callId: ring.callId }).catch(() => undefined);
  }
  if (ring && ring.until > ctx.now && !blocked && callsConfigured(ctx.env) && mine(ctx)?.conversation_id !== input.conversationId) {
    storeRing(ctx, ring);
  } else clearRing(ctx, input.conversationId);
  return null;
};

const readCalls = (ctx: { db: OwnerContext["db"] | import("../registry.js").OwnerViewContext["db"]; now: number }): SocialCallsState => {
  const own = ctx.db.one<MineRow>("SELECT * FROM social_call_mine WHERE id = 1");
  const blocked = blockedIds(ctx.db);
  const incoming = ctx.db
    .all<{ ring_json: string }>("SELECT ring_json FROM social_call_rings WHERE until > ? ORDER BY until", ctx.now)
    .map((row) => JSON.parse(row.ring_json) as SocialIncomingCall)
    .filter((ring) => !blocked.has(ring.from.id));
  return {
    mine: own ? { conversationId: own.conversation_id, callId: own.call_id, deviceId: own.device_id, joinedAt: own.joined_at } : null,
    incoming,
  };
};

export const socialCallsDomain = {
  name: "social-calls",
  migrations: [SOCIAL_CALLS_MIGRATION, SOCIAL_CALLS_REV_MIGRATION],
  calls: {
    "social.callJoin": {
      scope: "owner",
      parse: object({ conversationId: conversation(), deviceId: device(), muted: optional(boolean()), ring: optional(boolean()), expectedCallId: optional(callId()), resume: optional(boolean()) }),
      handler: join,
    },
    "social.callSignal": {
      scope: "owner",
      maxBodyBytes: 160 * 1024,
      parse: object({ conversationId: conversation(), callId: callId(), deviceId: device(), signal: json({ maxBytes: 150 * 1024 }) as Parser<SocialCallSignal>, leg: optional(literal("main", "screen")), sessionId: optional(string({ min: 16, max: 128 })) }),
      handler: async (ctx, args) => {
        const identity = me(ctx);
        const { channelId } = target(args.conversationId);
        return await askHub<SocialCallSignalResult>(ctx, args.conversationId, {
          op: "signal",
          personId: identity.id,
          channelId,
          callId: args.callId,
          deviceId: args.deviceId,
          signal: args.signal,
          ...(args.leg ? { leg: args.leg } : {}),
          ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        });
      },
    },
    "social.callUpdate": {
      scope: "owner",
      parse: object({
        conversationId: conversation(),
        callId: callId(),
        deviceId: device(),
        muted: optional(boolean()),
        deafened: optional(boolean()),
        tracks: optional(object({ mic: track(), camera: track(), screen: track(), screenAudio: track() })),
        recording: optional(boolean()),
      }),
      handler: async (ctx, args) => {
        const identity = me(ctx);
        const { channelId } = target(args.conversationId);
        const tracks = args.tracks
          ? Object.fromEntries(Object.entries(args.tracks).filter(([, value]) => value !== undefined))
          : undefined;
        const result = await askHub<{ inCall: boolean }>(ctx, args.conversationId, {
          op: "update",
          personId: identity.id,
          channelId,
          callId: args.callId,
          deviceId: args.deviceId,
          ...(args.muted === undefined ? {} : { muted: args.muted }),
          ...(args.deafened === undefined ? {} : { deafened: args.deafened }),
          ...(tracks ? { tracks } : {}),
          ...(args.recording === undefined ? {} : { recording: args.recording }),
        });
        if (!result.inCall) {
          const own = mine(ctx);
          if (own && own.conversation_id === args.conversationId && own.device_id === args.deviceId) ctx.db.run("DELETE FROM social_call_mine WHERE id = 1");
        }
        return result;
      },
    },
    "social.callScreen": {
      scope: "owner",
      parse: object({ conversationId: conversation(), callId: callId(), deviceId: device(), open: boolean() }),
      handler: async (ctx, args) => {
        const identity = me(ctx);
        const { channelId } = target(args.conversationId);
        return await askHub<{ sessionId: string | null; iceServers: Array<{ urls: string[]; username?: string; credential?: string }> }>(ctx, args.conversationId, {
          op: "screen",
          personId: identity.id,
          channelId,
          callId: args.callId,
          deviceId: args.deviceId,
          open: args.open,
        });
      },
    },
    "social.callLeave": {
      scope: "owner",
      parse: object({ conversationId: conversation(), callId: callId(), deviceId: device() }),
      handler: leaveCall,
    },
    "social.callDecline": {
      scope: "owner",
      parse: object({ conversationId: conversation(), callId: callId() }),
      handler: async (ctx, args) => {
        const identity = me(ctx);
        const { channelId } = target(args.conversationId);
        await askHub(ctx, args.conversationId, { op: "decline", personId: identity.id, channelId, callId: args.callId });
        clearRing(ctx, args.conversationId, args.callId);
        return { ok: true as const };
      },
    },
  },
  views: {
    "social.call": {
      parse: object({ conversationId: conversation() }),
      tables: ["social_calls"],
      read: (ctx, args) => {
        const row = ctx.db.one<{ call_json: string }>("SELECT call_json FROM social_calls WHERE conversation_id = ?", args.conversationId);
        return row ? (JSON.parse(row.call_json) as SocialCall) : null;
      },
    },
    "social.calls": { parse: empty(), tables: [...TABLES, "social_contacts", "billing_account"], clock: true, read: (ctx) => {
      const calls = readCalls(ctx);
      return calls.incoming.length && !billingSubscriber(ctx) ? { ...calls, incoming: [] } : calls;
    } },
  },
  jobs: phoneRingJobs(async (ctx, ring) => {
    const self = readMe(ctx.db);
    if (!self || !billingSubscriber(ctx)) return false;
    const { channelId } = target(ring.conversationId);
    const call = await askHub<SocialCall | null>(ctx, ring.conversationId, { op: "state", personId: self.person_id, channelId }).catch(() => null);
    return call?.callId === ring.callId && call.ringing.includes(self.person_id);
  }),
  internal: { "social.hubCall": hubCall, "social.canRing": (ctx, args) => readMe(ctx.db)?.person_id === (args as { personId: string }).personId && billingSubscriber(ctx) },
  purge: (ctx) => {
    for (const table of TABLES) ctx.db.run(`DELETE FROM ${table}`);
    return { pending: false };
  },
} satisfies OwnerDomain;

