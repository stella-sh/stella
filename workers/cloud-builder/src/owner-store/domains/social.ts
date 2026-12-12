import {
  SOCIAL_CLIENT_ID_PATTERN,
  SOCIAL_LIMITS,
  SOCIAL_PERSON_ID_PATTERN,
  SOCIAL_REPORT_REASONS,
  type SocialCalls,
  type SocialSearchHit,
} from "@stella/contracts/backend/social";
import { array, boolean, empty, json, literal, nullable, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDomain } from "../registry.js";
import { adoptStorage, SOCIAL_STORAGE_MIGRATION, socialStorageJobs } from "./social-storage.js";
import { hubKindOf, parseConversationId, type HubStorage } from "../../social/protocol.js";
import { callsConfigured } from "../../social/calls/hub-calls.js";
import * as core from "./social-core.js";
import { billingSubscriber } from "./billing.js";
import { attach, attachDriveFile, attachmentUrl, purgeSocialFiles, SOCIAL_FILES_MIGRATION, SOCIAL_SENT_BYTES_MIGRATION, socialFilesJobs } from "./social-files.js";
import { report, setStanding, SOCIAL_PUSHED_MIGRATION, socialSafetyJobs } from "./social-safety.js";
import { socialTool } from "./social-tool.js";

type Args<K extends keyof SocialCalls> = SocialCalls[K]["args"];
type Result<K extends keyof SocialCalls> = SocialCalls[K]["result"];

const person = () => string({ pattern: SOCIAL_PERSON_ID_PATTERN, max: 40 });
const conversation = () => string({ min: 26, max: 40 });
const hub = () => string({ min: 26, max: 26 });
const seq = () => number({ int: true, min: 1 });
const notify = () => literal("all", "mentions", "none");
const free = (max: number) => string({ max });

/** A Team (`communityId`) or a group (`groupId`, its conversation id): exactly one. */
const inviteTarget = <T extends Record<string, (value: unknown, path?: string) => unknown>>(fields: T) => {
  const parse = object({ ...fields, communityId: optional(hub()), groupId: optional(hub()) });
  return (value: unknown, path?: string) => {
    const parsed = parse(value, path) as { communityId?: string; groupId?: string };
    if ((parsed.communityId === undefined) === (parsed.groupId === undefined)) throw new RpcError("BAD_REQUEST", "Name a team (communityId) or a group (groupId).");
    return parsed as never;
  };
};

const toolArgs = (value: unknown, path?: string): Record<string, unknown> => {
  const parsed = json({ maxBytes: 64 * 1024 })(value, path);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RpcError("BAD_REQUEST", "Messages tool arguments must be an object.");
  return parsed as Record<string, unknown>;
};

const pins = async (ctx: OwnerContext, args: Args<"social.pins">): Promise<Result<"social.pins">> => {
  const me = core.requireMe(ctx);
  const { hubId, channelId } = core.conversationRef(ctx.db, args.conversationId);
  const result = await core.hubValue(core.hubStub(ctx.env, hubId).pins({ personId: me.person_id, channelId }));
  const blocked = core.blockedIds(ctx.db);
  return {
    messages: result.messages.filter((message) => !(message.authorId && blocked.has(message.authorId))).map((message) => core.messageView(message, me)),
    people: Object.fromEntries(result.people.map((entry) => [entry.id, core.personView(ctx.db, entry.id, ctx.now) ?? entry])),
  };
};

const pin = async (ctx: OwnerContext, args: Args<"social.pin">): Promise<Result<"social.pin">> => {
  const me = core.requireWriter(ctx);
  const { hubId, channelId } = core.conversationRef(ctx.db, args.conversationId);
  await core.hubValue(core.hubStub(ctx.env, hubId).pin({ personId: me.person_id, channelId, seq: args.seq, on: args.on }));
  return { ok: true };
};

const SEARCH_FANOUT = 40;

const search = async (ctx: OwnerContext, args: Args<"social.search">): Promise<Result<"social.search">> => {
  const me = core.requireMe(ctx);
  core.limit(ctx, "search");
  const query = args.query.trim();
  if (!query) return { hits: [], people: {}, nextBeforeAt: null };
  const limit = Math.max(1, Math.min(args.limit ?? 20, SOCIAL_LIMITS.searchPageMax));
  const scopes: Array<{ hubId: string; channelId?: string }> = [];
  if (args.conversationId) {
    const ref = core.conversationRef(ctx.db, args.conversationId);
    scopes.push({ hubId: ref.hubId, channelId: ref.channelId });
  } else if (args.communityId) {
    scopes.push({ hubId: args.communityId });
  } else {
    const hubs = ctx.db.all<{ hub_id: string }>("SELECT hub_id, MAX(sort_at) AS at FROM social_inbox GROUP BY hub_id ORDER BY at DESC LIMIT ?", SEARCH_FANOUT);
    scopes.push(...hubs.map((row) => ({ hubId: row.hub_id })));
  }
  const results = await Promise.all(
    scopes.map(async (scope) => {
      const found = await core
        .hubStub(ctx.env, scope.hubId)
        .search({
          personId: me.person_id,
          query,
          ...(scope.channelId ? { channelId: scope.channelId } : {}),
          ...(args.fromPersonId ? { fromPersonId: args.fromPersonId } : {}),
          ...(args.beforeAt !== undefined ? { beforeAt: args.beforeAt } : {}),
          limit,
        })
        .catch(() => null);
      return found && found.ok ? { scope, value: found.value } : null;
    }),
  );
  const blocked = core.blockedIds(ctx.db);
  const hits: Array<SocialSearchHit & { at: number }> = [];
  const peopleIds = new Set<string>();
  for (const result of results) {
    if (!result) continue;
    for (const message of result.value.hits) {
      if (message.authorId && blocked.has(message.authorId)) continue;
      const conversationId = hubKindOf(result.scope.hubId) === "community" ? `${result.scope.hubId}:${message.channelId}` : result.scope.hubId;
      const row = ctx.db.one<core.InboxRow>("SELECT * FROM social_inbox WHERE conversation_id = ?", conversationId);
      const title = row
        ? core.conversationView(ctx.db, row, me, ctx.now).title
        : hubKindOf(result.scope.hubId) === "community"
          ? `${result.value.title}/#${result.value.channels[message.channelId] ?? ""}`
          : result.value.title;
      hits.push({ conversationId, conversationTitle: title, message: core.messageView(message, me), at: message.createdAt });
      if (message.authorId) peopleIds.add(message.authorId);
    }
    for (const entry of result.value.people) {
      if (!ctx.db.one("SELECT 1 AS x FROM social_people WHERE person_id = ?", entry.id)) {
        ctx.db.run(
          "INSERT OR IGNORE INTO social_people (person_id, handle, name, avatar_url, updated_at) VALUES (?, ?, ?, ?, ?)",
          entry.id,
          entry.handle,
          entry.name,
          entry.avatarUrl,
          ctx.now,
        );
      }
    }
  }
  hits.sort((a, b) => b.at - a.at);
  const page = hits.slice(0, limit);
  return {
    hits: page.map(({ at: _at, ...hit }) => hit),
    people: core.peopleMap(ctx.db, peopleIds, ctx.now),
    nextBeforeAt: hits.length > limit || page.length === limit ? (page.at(-1)?.at ?? null) : null,
  };
};

const removeMessage = (ctx: OwnerContext, args: Args<"social.removeMessage">) => core.deleteMessage(ctx, args, true);

const stellaActivity = async (ctx: OwnerContext, raw: unknown): Promise<null> => {
  const input = raw as { conversationId?: unknown; on?: unknown };
  if (typeof input.conversationId !== "string" || !parseConversationId(input.conversationId)) throw new RpcError("BAD_REQUEST", "conversationId is required.");
  await core.setStellaActivity(ctx, input.conversationId, input.on === true);
  return null;
};

export const socialDomain = {
  name: "social",
  migrations: [core.SOCIAL_MIGRATION, SOCIAL_FILES_MIGRATION, core.SOCIAL_DECLINES_MIGRATION, core.SOCIAL_BLOCKS_ME_MIGRATION, core.SOCIAL_STELLA_NOTICE_MIGRATION, core.SOCIAL_REVIEW_MIGRATION, core.SOCIAL_CHANGED_MIGRATION, core.SOCIAL_PUSH_SETTINGS_MIGRATION, core.SOCIAL_FOCUS_HUB_UNTIL_MIGRATION, SOCIAL_SENT_BYTES_MIGRATION, SOCIAL_PUSHED_MIGRATION, SOCIAL_STORAGE_MIGRATION],
  calls: {
    "social.setProfile": {
      scope: "owner",
      parse: object({
        handle: optional(free(64)),
        name: optional(free(200)),
        bio: optional(free(1_000)),
        status: optional(free(400)),
        showActive: optional(boolean()),
        requestPolicy: optional(literal("everyone", "shared", "nobody")),
        avatarAttachmentId: optional(nullable(free(80))),
      }),
      handler: core.setProfile,
    },
    "social.handleAvailable": { scope: "owner", parse: object({ handle: free(64) }), handler: core.handleAvailable },
    "social.lookup": { scope: "owner", parse: object({ handle: free(64) }), handler: core.lookup },
    "social.requestFriend": { scope: "owner", parse: object({ personId: person() }), handler: core.requestFriend },
    "social.respondFriend": { scope: "owner", parse: object({ personId: person(), accept: boolean() }), handler: core.respondFriend },
    "social.cancelFriendRequest": { scope: "owner", parse: object({ personId: person() }), handler: core.cancelFriendRequest },
    "social.removeFriend": { scope: "owner", parse: object({ personId: person() }), handler: core.removeFriend },
    "social.setNickname": { scope: "owner", parse: object({ personId: person(), nickname: nullable(free(200)) }), handler: core.setNickname },
    "social.block": { scope: "owner", parse: object({ personId: person() }), handler: core.block },
    "social.unblock": { scope: "owner", parse: object({ personId: person() }), handler: core.unblock },
    "social.friendInvite": {
      scope: "owner",
      parse: object({ rotate: optional(boolean()), maxUses: optional(number({ int: true, min: 1, max: 10_000 })), expiresInMs: optional(number({ int: true, min: 1 })) }),
      handler: core.friendInvite,
    },
    "social.revokeFriendInvite": { scope: "owner", parse: empty(), handler: core.revokeFriendInvite },
    "social.openDm": { scope: "owner", parse: object({ personId: person() }), handler: core.openDm },
    "social.createGroup": {
      scope: "owner",
      parse: object({ clientId: optional(string({ pattern: SOCIAL_CLIENT_ID_PATTERN, max: 80 })), title: optional(free(400)), memberIds: array(person(), { max: SOCIAL_LIMITS.groupMaxMembers }) }),
      handler: core.createGroup,
    },
    "social.updateGroup": {
      scope: "owner",
      parse: object({ conversationId: conversation(), title: optional(free(400)), avatarAttachmentId: optional(nullable(free(80))) }),
      handler: core.updateGroup,
    },
    "social.addMembers": {
      scope: "owner",
      parse: object({ conversationId: conversation(), memberIds: array(person(), { max: SOCIAL_LIMITS.groupMaxMembers }) }),
      handler: core.addMembers,
    },
    "social.removeMember": { scope: "owner", parse: object({ conversationId: conversation(), personId: person() }), handler: core.removeMember },
    "social.leave": { scope: "owner", parse: object({ conversationId: conversation() }), handler: core.leave },
    "social.setNotify": {
      scope: "owner",
      parse: object({ conversationId: optional(conversation()), communityId: optional(hub()), notify: notify() }),
      handler: core.setNotify,
    },
    "social.typing": { scope: "owner", parse: object({ conversationId: conversation() }), handler: core.typing },
    "social.markRead": { scope: "owner", parse: object({ conversationId: conversation(), seq: number({ int: true, min: 0 }) }), handler: core.markRead },
    "social.focus": { scope: "owner", parse: object({ conversationId: nullable(conversation()) }), handler: core.focus },
    "social.members": {
      scope: "owner",
      parse: object({
        conversationId: optional(conversation()),
        communityId: optional(hub()),
        cursor: optional(free(200)),
        limit: optional(number({ int: true, min: 1, max: SOCIAL_LIMITS.membersPageMax })),
      }),
      handler: core.members,
    },
    "social.send": {
      scope: "owner",
      parse: object({
        conversationId: conversation(),
        clientId: string({ pattern: SOCIAL_CLIENT_ID_PATTERN, max: 80 }),
        text: free(SOCIAL_LIMITS.messageMaxChars),
        attachmentIds: optional(array(free(80), { max: SOCIAL_LIMITS.attachmentsPerMessage })),
        replyToSeq: optional(seq()),
        deviceId: optional(free(128)),
      }),
      handler: core.send,
    },
    "social.edit": { scope: "owner", parse: object({ conversationId: conversation(), seq: seq(), text: free(SOCIAL_LIMITS.messageMaxChars) }), handler: core.editMessage },
    "social.delete": { scope: "owner", parse: object({ conversationId: conversation(), seq: seq() }), handler: (ctx, args) => core.deleteMessage(ctx, args) },
    "social.react": {
      scope: "owner",
      parse: object({ conversationId: conversation(), seq: seq(), emoji: free(40), on: boolean() }),
      handler: core.react,
    },
    "social.history": {
      scope: "owner",
      parse: object({
        conversationId: conversation(),
        beforeSeq: optional(number({ int: true, min: 0 })),
        afterSeq: optional(number({ int: true, min: 0 })),
        aroundSeq: optional(seq()),
        limit: optional(number({ int: true, min: 1, max: SOCIAL_LIMITS.historyPageMax })),
      }),
      handler: core.history,
    },
    "social.pin": { scope: "owner", parse: object({ conversationId: conversation(), seq: seq(), on: boolean() }), handler: pin },
    "social.pins": { scope: "owner", parse: object({ conversationId: conversation() }), handler: pins },
    "social.search": {
      scope: "owner",
      parse: object({
        query: free(200),
        conversationId: optional(conversation()),
        communityId: optional(hub()),
        fromPersonId: optional(person()),
        beforeAt: optional(number({ int: true, min: 0 })),
        limit: optional(number({ int: true, min: 1, max: SOCIAL_LIMITS.searchPageMax })),
      }),
      handler: search,
    },
    "social.attach": {
      scope: "owner",
      parse: object({
        conversationId: optional(conversation()),
        name: free(255),
        contentType: free(255),
        bytes: number({ int: true, min: 0, max: SOCIAL_LIMITS.attachmentMaxBytes }),
        draftBytes: optional(number({ int: true, min: 0 })),
        width: optional(number({ int: true, min: 0, max: 100_000 })),
        height: optional(number({ int: true, min: 0, max: 100_000 })),
        task: optional(free(200)),
      }),
      handler: attach,
    },
    "social.attachDriveFile": { scope: "owner", parse: object({ conversationId: conversation(), path: free(1_024) }), handler: attachDriveFile },
    "social.attachmentUrl": {
      scope: "owner",
      parse: object({ conversationId: conversation(), attachmentId: free(80), variant: optional(literal("thumb")) }),
      handler: attachmentUrl,
    },
    "social.createCommunity": { scope: "owner", parse: object({ clientId: optional(string({ pattern: SOCIAL_CLIENT_ID_PATTERN, max: 80 })), name: free(400) }), handler: core.createCommunity },
    "social.updateCommunity": {
      scope: "owner",
      parse: object({ communityId: hub(), name: optional(free(400)), iconAttachmentId: optional(nullable(free(80))) }),
      handler: core.updateCommunity,
    },
    "social.deleteCommunity": { scope: "owner", parse: object({ communityId: hub() }), handler: core.deleteCommunity },
    "social.leaveCommunity": { scope: "owner", parse: object({ communityId: hub() }), handler: core.leaveCommunity },
    "social.addCommunityMembers": {
      scope: "owner",
      parse: object({ communityId: hub(), memberIds: array(person(), { max: 100 }) }),
      handler: core.addCommunityMembers,
    },
    "social.createChannel": {
      scope: "owner",
      parse: object({ clientId: optional(string({ pattern: SOCIAL_CLIENT_ID_PATTERN, max: 80 })), communityId: hub(), name: free(64), topic: optional(free(1_000)), private: optional(boolean()) }),
      handler: core.createChannel,
    },
    "social.updateChannel": {
      scope: "owner",
      parse: object({ conversationId: conversation(), name: optional(free(64)), topic: optional(free(1_000)) }),
      handler: core.updateChannel,
    },
    "social.deleteChannel": { scope: "owner", parse: object({ conversationId: conversation() }), handler: core.deleteChannel },
    "social.browseChannels": { scope: "owner", parse: object({ communityId: hub() }), handler: core.browseChannels },
    "social.joinChannel": { scope: "owner", parse: object({ conversationId: conversation() }), handler: core.joinChannel },
    "social.setRole": { scope: "owner", parse: object({ communityId: hub(), personId: person(), role: literal("admin", "member") }), handler: core.setRole },
    "social.kick": { scope: "owner", parse: object({ communityId: hub(), personId: person(), ban: optional(boolean()) }), handler: core.kick },
    "social.unban": { scope: "owner", parse: object({ communityId: hub(), personId: person() }), handler: core.unban },
    "social.bans": { scope: "owner", parse: object({ communityId: hub() }), handler: core.bans },
    "social.removeMessage": { scope: "owner", parse: object({ conversationId: conversation(), seq: seq() }), handler: removeMessage },
    "social.createInvite": {
      scope: "owner",
      parse: inviteTarget({
        clientId: optional(string({ pattern: SOCIAL_CLIENT_ID_PATTERN, max: 80 })),
        maxUses: optional(number({ int: true, min: 1, max: 10_000 })),
        expiresInMs: optional(number({ int: true, min: 1 })),
      }),
      handler: core.createInvite,
    },
    "social.invites": { scope: "owner", parse: inviteTarget({}), handler: core.listInvites },
    "social.revokeInvite": { scope: "owner", parse: inviteTarget({ code: free(64) }), handler: core.revokeInvite },
    "social.previewInvite": { scope: "owner", parse: object({ code: free(300) }), handler: core.previewInvite },
    "social.acceptInvite": { scope: "owner", parse: object({ code: free(300) }), handler: core.acceptInvite },
    "social.report": {
      scope: "owner",
      parse: object({
        target: (value: unknown, path?: string) => {
          const record = (value ?? {}) as { kind?: unknown };
          if (record.kind === "message") return object({ kind: literal("message"), conversationId: conversation(), seq: seq() })(value, path);
          if (record.kind === "person") return object({ kind: literal("person"), personId: person() })(value, path);
          if (record.kind === "emote") return object({ kind: literal("emote"), pictureId: string({ pattern: /^[a-z2-7]{26}$/u, max: 26 }), conversationId: optional(conversation()) })(value, path);
          return object({ kind: literal("community"), communityId: hub() })(value, path);
        },
        reason: literal(...SOCIAL_REPORT_REASONS),
        note: optional(free(SOCIAL_LIMITS.reportNoteMaxChars)),
        block: optional(boolean()),
      }),
      handler: report,
    },
    "social.tool": { scope: "owner", parse: toolArgs, handler: socialTool },
  },
  views: {
    "social.awareness": { parse: empty(), tables: [...core.SOCIAL_VIEW_TABLES.inbox, "social_people"], read: core.readAwareness },
    "social.inbox": { parse: empty(), tables: [...core.SOCIAL_VIEW_TABLES.inbox, "billing_account"], clock: true, read: (ctx) => ({ ...core.readInbox(ctx), callsAvailable: callsConfigured(ctx.env), subscriber: billingSubscriber(ctx) }) },
    "social.contacts": { parse: empty(), tables: core.SOCIAL_VIEW_TABLES.contacts, clock: true, read: (ctx) => core.readContacts(ctx) },
    "social.thread": {
      parse: object({ conversationId: conversation(), activity: optional(boolean()) }),
      tables: core.SOCIAL_VIEW_TABLES.thread,
      clock: true,
      scopes: (args) => [
        { table: "social_messages", key: `conv:${args.conversationId}` },
        { table: "social_changed", key: `conv:${args.conversationId}` },
      ],
      read: (ctx, args) => core.readThread(ctx, args.conversationId, args.activity === false ? { activity: false } : {}),
    },
    "social.activity": {
      parse: object({ conversationId: conversation() }),
      tables: core.SOCIAL_VIEW_TABLES.activity,
      clock: true,
      read: (ctx, args) => core.readActivity(ctx, args.conversationId),
    },
  },
  jobs: { ...core.socialOpsJob, ...socialFilesJobs, ...socialStorageJobs, ...socialSafetyJobs },
  internal: {
    "social.hubStorage": (ctx, raw) => adoptStorage(ctx, raw as HubStorage),
    "social.hubDeliver": core.hubDeliver,
    "social.hubActivity": core.hubActivity,
    "social.hubHead": core.hubHead,
    ...core.socialPeerInternals,
    ...core.socialPeerInternals2,
    "social.tool": socialTool,
    "social.attach": (ctx, raw) => attach(ctx, raw as Args<"social.attach">),
    "social.awareness": core.readAwareness,
    "social.stellaActivity": stellaActivity,
    "social.setStanding": setStanding,
  },
  purge: async (ctx) => {
    await purgeSocialFiles(ctx);
    return await core.purgeSocial(ctx);
  },
} satisfies OwnerDomain;