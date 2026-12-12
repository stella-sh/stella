import { messageFailure } from "../../social/log-fields.js";
import { billingSubscriber } from "./billing.js";
import { holdStorage, settleStorage } from "./social-storage.js";
import { awarenessName, MESSAGES_AWARENESS_LIMIT, type MessagesAwareness } from "@stella/contracts/messages-awareness";
import {
  SOCIAL_CHANNEL_NAME_PATTERN,
  SOCIAL_INVITE_CODE_PATTERN,
  SOCIAL_LIMITS,
  normalizeSocialChannelName,
  normalizeSocialHandle,
  socialMessagePreviewText,
  type SocialCalls,
  type SocialCommunity,
  type SocialContact,
  type SocialConversation,
  type SocialInbox,
  type SocialMessage,
  type SocialMessagePreview,
  type SocialNotify,
  type SocialStellaNotice,
  type SocialPerson,
  type SocialPresence,
  type SocialProfile,
  type SocialRelation,
  type SocialRequestPolicy,
  type SocialRole,
  type SocialThread,
  type SocialActivity,
} from "@stella/contracts/backend/social";
import { clearBlockedRings } from "./social-rings.js";
import { ANON_TRIAL_SUBJECT_PREFIX } from "@stella/contracts/anon-trial";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { ownerGateStub } from "../../rpc-release.js";
import { websiteUrl } from "../../auth/config.js";
import { RpcError, unwrapRpc } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { withWriteScope } from "../store.js";
import type { OwnerContext, OwnerDb, OwnerDbReader, OwnerViewContext } from "../registry.js";
import { readOwnerState } from "./account.js";
import { presenceActiveHooks, readPresence } from "./presence.js";
import {
  MAIN_CHANNEL,
  conversationIdOf,
  dmHubId,
  hubKindOf,
  newCommunityHubId,
  newGroupHubId,
  parseConversationId,
  base32OfDigest,
  randomBase32,
  SOCIAL_PICTURE_PATH,
  stellaAsked,
  unreadBetween,
  type HubActivity,
  type HubDelivery,
  type HubIdentity,
  type HubMessage,
  type HubPerson,
  type HubRecent,
  type HubResult,
  type HubSummary,
} from "../../social/protocol.js";
import { pictureIdOfUrl } from "../../social/pictures.js";
import { renderSocialPush, type SocialPushPart } from "../../social/push-text.js";

type Calls = SocialCalls;
type Args<K extends keyof Calls> = Calls[K]["args"];
type Result<K extends keyof Calls> = Calls[K]["result"];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ONLINE_MS = 5 * MIN;
const IDLE_MS = 30 * MIN;
const FOCUS_ACTIVE_MS = MIN;
const HUB_FOCUS_MS = 90_000;
const STELLA_ACTIVITY_MS = 10 * MIN;
const PRESENCE_KEEPALIVE_MS = 60 * MIN;
const PRESENCE_DECAY_JOB = "social.presenceDecay";
const PEER_OPS_JOB = "social.peerOps";
const DM_RECHECK_JOB = "social.dmRecheck";
const HUB_OPS_JOB = "social.hubOps";
const PEER_RETRY_MAX = 40;
const HANDLE_HOLD_MS = 30 * DAY;
const DECLINE_COOLOFF_MS = 30 * DAY;

export const SOCIAL_MIGRATION = {
  id: "social.1-init",
  statements: [
    `CREATE TABLE social_me (
       id INTEGER PRIMARY KEY CHECK (id = 1), person_id TEXT NOT NULL, handle TEXT NOT NULL, name TEXT NOT NULL,
       bio TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', show_active INTEGER NOT NULL DEFAULT 1,
       picture_url TEXT, request_policy TEXT NOT NULL DEFAULT 'everyone', created_at INTEGER NOT NULL,
       standing TEXT NOT NULL DEFAULT 'ok', account_created_at INTEGER NOT NULL DEFAULT 0,
       presence_sent_at INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE social_contacts (
       person_id TEXT PRIMARY KEY, owner_id TEXT, handle TEXT NOT NULL, name TEXT NOT NULL, avatar_url TEXT,
       relation TEXT NOT NULL DEFAULT 'none', blocked INTEGER NOT NULL DEFAULT 0, nickname TEXT, since INTEGER NOT NULL,
       dm_hub TEXT, active_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT '', show_active INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL)`,
    `CREATE INDEX social_contacts_relation ON social_contacts (relation)`,
    `CREATE TABLE social_inbox (
       conversation_id TEXT PRIMARY KEY, hub_id TEXT NOT NULL, channel_id TEXT NOT NULL, kind TEXT NOT NULL,
       title TEXT NOT NULL DEFAULT '', avatar_url TEXT, peer_id TEXT, community_id TEXT, member_count INTEGER NOT NULL DEFAULT 0,
       last_seq INTEGER NOT NULL DEFAULT 0, last_json TEXT, last_read_seq INTEGER NOT NULL DEFAULT 0,
       unread INTEGER NOT NULL DEFAULT 0, mentioned INTEGER NOT NULL DEFAULT 0, notify TEXT NOT NULL DEFAULT 'all',
       can_send INTEGER NOT NULL DEFAULT 1, sort_at INTEGER NOT NULL DEFAULT 0, private INTEGER NOT NULL DEFAULT 0,
       topic TEXT NOT NULL DEFAULT '', general INTEGER NOT NULL DEFAULT 0, call_json TEXT, created_at INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX social_inbox_hub ON social_inbox (hub_id)`,
    `CREATE TABLE social_communities (
       community_id TEXT PRIMARY KEY, name TEXT NOT NULL, icon_url TEXT, member_count INTEGER NOT NULL DEFAULT 0,
       role TEXT NOT NULL DEFAULT 'member', notify TEXT NOT NULL DEFAULT 'all', joined_at INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE social_messages (
       conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, author_id TEXT, json TEXT NOT NULL,
       PRIMARY KEY (conversation_id, seq))`,
    `CREATE TABLE social_people (
       person_id TEXT PRIMARY KEY, handle TEXT NOT NULL, name TEXT NOT NULL, avatar_url TEXT,
       active_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT '', show_active INTEGER NOT NULL DEFAULT 0,
       teammate INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE social_focus (session_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE TABLE social_activity (
       conversation_id TEXT NOT NULL, person_id TEXT NOT NULL, kind TEXT NOT NULL, until INTEGER NOT NULL,
       PRIMARY KEY (conversation_id, person_id, kind))`,
    `CREATE TABLE social_ops (
       op_id TEXT PRIMARY KEY, target TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  ],
};

export const SOCIAL_DECLINES_MIGRATION = {
  id: "social.3-declines",
  statements: [`ALTER TABLE social_contacts ADD COLUMN declined_at INTEGER NOT NULL DEFAULT 0`],
};

/** `blocks_me` is never shown: it only turns canMessage off and refuses a direct conversation the same way as for a stranger. */
/** Presence is published on change (online ↔ away) with a separate monotone away stamp; teammates are known per team. */
export const SOCIAL_REVIEW_MIGRATION = {
  id: "social.6-review",
  statements: [
    `ALTER TABLE social_me ADD COLUMN presence_state TEXT NOT NULL DEFAULT 'away'`,
    `ALTER TABLE social_me ADD COLUMN away_at INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE social_contacts ADD COLUMN away_at INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE social_people ADD COLUMN away_at INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE social_teammates (person_id TEXT NOT NULL, community_id TEXT NOT NULL, PRIMARY KEY (person_id, community_id))`,
    `CREATE INDEX social_teammates_community ON social_teammates (community_id)`,
  ],
};

/** When the hub's copy of a focus runs out, so heartbeats renew it before it lapses rather than judging by the last heartbeat. */
export const SOCIAL_FOCUS_HUB_UNTIL_MIGRATION = {
  id: "social.9-focus-hub-until",
  statements: [`ALTER TABLE social_focus ADD COLUMN hub_until INTEGER NOT NULL DEFAULT 0`],
};

/** Account-wide Messages notifications, and when friend pushes went out (for their daily cap). */
export const SOCIAL_PUSH_SETTINGS_MIGRATION = {
  id: "social.8-push-settings",
  statements: [
    `ALTER TABLE social_me ADD COLUMN notify TEXT NOT NULL DEFAULT 'all'`,
    `CREATE TABLE social_friend_pushes (at INTEGER NOT NULL)`,
  ],
};

/** Changes to messages below the cached window, kept so a client holding older pages can catch them. */
export const SOCIAL_CHANGED_MIGRATION = {
  id: "social.7-changed",
  statements: [
    `CREATE TABLE social_changed (conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (conversation_id, seq))`,
    `CREATE INDEX social_changed_at ON social_changed (conversation_id, at)`,
  ],
};

export const SOCIAL_STELLA_NOTICE_MIGRATION = {
  id: "social.5-stella-notice",
  statements: [`ALTER TABLE social_inbox ADD COLUMN stella_notice TEXT`],
};

export const SOCIAL_BLOCKS_ME_MIGRATION = {
  id: "social.4-blocks-me",
  statements: [`ALTER TABLE social_contacts ADD COLUMN blocks_me INTEGER NOT NULL DEFAULT 0`],
};

export const SOCIAL_VIEW_TABLES = {
  inbox: ["social_me", "social_inbox", "social_communities", "social_contacts"],
  contacts: ["social_contacts", "social_me"],
  thread: ["social_messages", "social_changed", "social_inbox", "social_people", "social_contacts", "social_activity", "social_me"],
  activity: ["social_activity", "social_people", "social_contacts", "social_me"],
} as const;

export type MeRow = {
  person_id: string;
  handle: string;
  name: string;
  bio: string;
  status: string;
  show_active: number;
  picture_url: string | null;
  request_policy: SocialRequestPolicy;
  created_at: number;
  standing: "ok" | "limited" | "suspended";
  notify: SocialNotify;
  account_created_at: number;
  presence_sent_at: number;
  presence_state: "online" | "away";
  away_at: number;
};

export type ContactRow = {
  person_id: string;
  owner_id: string | null;
  handle: string;
  name: string;
  avatar_url: string | null;
  relation: "friend" | "outgoing" | "incoming" | "none";
  blocked: number;
  nickname: string | null;
  since: number;
  dm_hub: string | null;
  active_at: number;
  away_at: number;
  status: string;
  show_active: number;
  updated_at: number;
  declined_at: number;
  blocks_me: number;
};

export type InboxRow = {
  conversation_id: string;
  hub_id: string;
  channel_id: string;
  kind: "dm" | "group" | "channel";
  title: string;
  avatar_url: string | null;
  peer_id: string | null;
  community_id: string | null;
  member_count: number;
  last_seq: number;
  last_json: string | null;
  last_read_seq: number;
  unread: number;
  mentioned: number;
  notify: SocialNotify;
  can_send: number;
  sort_at: number;
  private: number;
  topic: string;
  general: number;
  call_json: string | null;
  stella_notice: string | null;
  created_at: number;
};

type CommunityRow = {
  community_id: string;
  name: string;
  icon_url: string | null;
  member_count: number;
  role: SocialRole;
  notify: SocialNotify;
  joined_at: number;
};

type PeopleRow = {
  person_id: string;
  handle: string;
  name: string;
  avatar_url: string | null;
  active_at: number;
  away_at: number;
  status: string;
  show_active: number;
  teammate: number;
  updated_at: number;
};

export type StellaMention = {
  conversationId: string;
  seq: number;
  title: string;
  kind: "dm" | "group" | "channel";
  text: string;
  ownerGeneration: string;
  originDeviceId?: string;
};

/** Stella's side registers here; the hook runs on the author's own gate after their own send. */
export const socialStellaHooks: Array<(ctx: OwnerContext, input: StellaMention) => void | Promise<void>> = [];

export type SocialPushInput = {
  conversationId: string;
  seq: number;
  /** English, kept for jobs queued before the parts existed. */
  title: string;
  body: string;
  titlePart?: SocialPushPart;
  bodyPart?: SocialPushPart;
};

const NOTIFY_RANK: Record<SocialNotify, number> = { all: 0, mentions: 1, none: 2 };
const stricterNotify = (a: SocialNotify, b: SocialNotify): SocialNotify => (NOTIFY_RANK[a] >= NOTIFY_RANK[b] ? a : b);

export type SocialFriendPushInput = { event: "request" | "accepted"; personId: string; ownerId: string; name: string; handle: string };

/** Called on the receiving gate when a new request lands or the viewer's request is accepted; the safety module decides whether it pushes. */
export const socialFriendPushHooks: Array<(ctx: OwnerContext, input: SocialFriendPushInput) => void> = [];

const friendPush = (ctx: OwnerContext, event: SocialFriendPushInput["event"], from: { person: SocialPerson; ownerId: string }): void => {
  const input = { event, personId: from.person.id, ownerId: from.ownerId, name: from.person.name, handle: from.person.handle };
  for (const hook of socialFriendPushHooks) hook(ctx, input);
};

/** Phone push is delivered by the safety module; the core only decides that a message deserves one. */
export const socialPushHooks: Array<(ctx: OwnerContext, input: SocialPushInput) => void> = [];

/** Called when the viewer reads a conversation on any device: the safety module takes away the phone's notifications for it. */
export const socialReadHooks: Array<(ctx: OwnerContext, conversationId: string) => void> = [];

const parse = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export const readMe = (db: OwnerDbReader): MeRow | null => db.one<MeRow>("SELECT * FROM social_me WHERE id = 1");

export const requireMe = (ctx: Pick<OwnerContext, "db">): MeRow => {
  const me = readMe(ctx.db);
  if (!me) throw new RpcError("FORBIDDEN", "Messages needs a profile: the user sets it up by opening Messages.", { reason: "social_no_profile" });
  return me;
};

export const requireWriter = (ctx: Pick<OwnerContext, "db">): MeRow => {
  const me = requireMe(ctx);
  if (me.standing === "suspended") throw new RpcError("FORBIDDEN", "This account can read Messages but can't send or change anything right now.", { reason: "social_suspended" });
  return me;
};

export const requireUnlimited = (ctx: Pick<OwnerContext, "db">): MeRow => {
  const me = requireWriter(ctx);
  if (me.standing === "limited") {
    throw new RpcError("FORBIDDEN", "This account can't add new people, start groups or teams, or join teams until a review is done.", { reason: "social_limited" });
  }
  return me;
};

export const pictureUrl = (env: Cloudflare.Env, pictureId: string): string =>
  `${String((env as unknown as Record<string, unknown>).CLOUD_BUILDER_PUBLIC_URL ?? "").replace(/\/+$/u, "")}${SOCIAL_PICTURE_PATH}${pictureId}`;

export const inviteUrl = (env: Cloudflare.Env, code: string): string => `${websiteUrl(env)}/i/${code}`;

export const d1 = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new RpcError("UNAVAILABLE", "Messages isn't available right now.");
  return env.DB;
};

export const hubStub = (env: Cloudflare.Env, hubId: string) => ownerGateStub(env.SOCIAL_HUBS, hubId);

export const hubValue = async <T>(result: Promise<HubResult<T>> | HubResult<T>): Promise<T> => {
  const settled = (await result) as HubResult<T>;
  if (!settled.ok) throw new RpcError(settled.code, settled.message, { reason: settled.reason });
  return settled.value;
};

export const peerCall = async (env: Cloudflare.Env, ownerId: string, name: string, args: unknown): Promise<unknown> =>
  unwrapRpc((await ownerGateStub(env.OWNER_GATES, ownerId).socialInternal(name, args)) as RpcResponse);

const scoped = <T>(db: OwnerDb, conversationId: string, fn: () => T): T =>
  withWriteScope(
    db,
    [
      { table: "social_messages", keys: [`conv:${conversationId}`] },
      { table: "social_changed", keys: [`conv:${conversationId}`] },
    ],
    fn,
  );

const CHANGED_KEPT = 50;

const tierOf = (ctx: Pick<OwnerContext, "db" | "caller" | "now">): number => {
  const level = ctx.caller?.identityLevel ?? readOwnerState(ctx.db).identityLevel;
  const me = readMe(ctx.db);
  const age = me?.account_created_at ? ctx.now - me.account_created_at : 0;
  if (level >= 3) return 4;
  if (level >= 2 || age >= 30 * DAY) return 2;
  return age >= 7 * DAY ? 1.5 : 1;
};

const LIMITS = {
  lookup: { count: 30, windowMs: HOUR, message: "Too many lookups. Try again in a while." },
  friendRequest: { count: 20, windowMs: DAY, message: "That's a lot of friend requests for one day. Try again tomorrow." },
  conversation: { count: 15, windowMs: DAY, message: "You've started a lot of new conversations today. Try again tomorrow." },
  sendBurst: { count: 12, windowMs: 10_000, message: "You're sending messages too fast. Wait a few seconds." },
  send: { count: 40, windowMs: MIN, message: "You're sending messages too fast. Wait a moment." },
  search: { count: 60, windowMs: MIN, message: "Too many searches. Wait a moment." },
  handleCheck: { count: 300, windowMs: HOUR, message: "Too many handle checks. Try again in a while." },
  invite: { count: 20, windowMs: DAY, message: "Too many invites today. Try again tomorrow." },
  report: { count: 10, windowMs: DAY, message: "Too many reports today. Try again tomorrow." },
  attach: { count: 120, windowMs: HOUR, message: "Too many uploads. Wait a moment." },
  typing: { count: 40, windowMs: MIN, message: "Too many typing updates." },
} as const;

export type SocialLimit = keyof typeof LIMITS;

export const limit = (ctx: Pick<OwnerContext, "db" | "caller" | "now">, kind: SocialLimit): void => {
  const spec = LIMITS[kind];
  enforceOwnerRateLimit(ctx.db, ctx.now, `social.${kind}`, { count: Math.round(spec.count * tierOf(ctx)), windowMs: spec.windowMs }, spec.message);
};

/** Strips control and text-direction characters people use to disguise names, then folds whitespace. */
const oneLine = (value: string): string => value.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();
const oneLineOf = (value: string | undefined): string | undefined => (value === undefined ? undefined : oneLine(value));

const RESERVED_HANDLES = new Set(["admin", "administrator", "support", "help", "system", "everyone", "here", "moderator", "official", "root", "security", "staff"]);

const deconfuse = (handle: string): string =>
  handle.replace(/[_.-]/gu, "").replace(/1|!|\|/gu, "l").replace(/0/gu, "o").replace(/5|\$/gu, "s").replace(/3/gu, "e").replace(/4|@/gu, "a").replace(/7/gu, "t");

const LOOKALIKE_PREFIXES = ["the", "real", "official", "ask", "hey", "hi", "its", "im"];
const LOOKALIKE_SUFFIXES = ["ai", "bot", "app", "official", "team", "hq", "support", "help", "assistant", "admin", "staff", "dev", "agent"];
const foldedAlternatives = (words: string[]): string => words.map((word) => word.replace(/[il]/gu, "[il]")).join("|");
const LOOKALIKE_PATTERN = new RegExp(`^(?:${foldedAlternatives(LOOKALIKE_PREFIXES)})?ste+[il]+a+(?:${foldedAlternatives(LOOKALIKE_SUFFIXES)})?$`, "u");

export const handleReserved = (handle: string): boolean => RESERVED_HANDLES.has(handle) || LOOKALIKE_PATTERN.test(deconfuse(handle));

/** activeAt after awayAt means the person said they're online and will say when they step away; the keep-alive bounds a gate that went silent. */
export const presenceOf = (activeAt: number, now: number, awayAt = 0): SocialPresence =>
  activeAt > awayAt
    ? now - activeAt < PRESENCE_KEEPALIVE_MS + ONLINE_MS
      ? "online"
      : "offline"
    : now - activeAt < ONLINE_MS
      ? "online"
      : now - activeAt < IDLE_MS
        ? "idle"
        : "offline";

const contactOf = (db: OwnerDbReader, personId: string): ContactRow | null =>
  db.one<ContactRow>("SELECT * FROM social_contacts WHERE person_id = ?", personId);

export const relationOf = (contact: ContactRow | null, me: MeRow | null, personId: string): SocialRelation => {
  if (me?.person_id === personId) return "self";
  if (!contact) return "none";
  if (contact.blocked) return "blocked";
  return contact.relation;
};

export const blockedIds = (db: OwnerDbReader): Set<string> =>
  new Set(db.all<{ person_id: string }>("SELECT person_id FROM social_contacts WHERE blocked = 1").map((row) => row.person_id));

const personFrom = (
  row: { person_id: string; handle: string; name: string; avatar_url: string | null; active_at: number; away_at?: number; status: string; show_active: number },
  visible: boolean,
  now: number,
): SocialPerson => ({
  id: row.person_id,
  handle: row.handle,
  name: row.name,
  avatarUrl: row.avatar_url,
  ...(visible && row.show_active ? { presence: presenceOf(row.active_at, now, row.away_at ?? 0) } : {}),
  ...(visible && row.status ? { status: row.status } : {}),
});

/** Point reads a view needs per person or team; readInbox loads them for all its rows at once. */
type Lookups = {
  contact: (personId: string) => ContactRow | null;
  people: (personId: string) => PeopleRow | null;
  teammate: (personId: string) => boolean;
  notify: (communityId: string | null) => SocialNotify;
};

const dbLookups = (db: OwnerDbReader): Lookups => ({
  contact: (personId) => contactOf(db, personId),
  people: (personId) => db.one<PeopleRow>("SELECT * FROM social_people WHERE person_id = ?", personId),
  teammate: (personId) => hasTeammate(db, personId),
  notify: (communityId) => communityNotify(db, communityId),
});

const loadedLookups = (db: OwnerDbReader, personIds: Iterable<string>): Lookups => {
  const ids = JSON.stringify([...new Set(personIds)]);
  const contacts = new Map(db.all<ContactRow>("SELECT * FROM social_contacts WHERE person_id IN (SELECT value FROM json_each(?))", ids).map((row) => [row.person_id, row]));
  const people = new Map(db.all<PeopleRow>("SELECT * FROM social_people WHERE person_id IN (SELECT value FROM json_each(?))", ids).map((row) => [row.person_id, row]));
  const teammates = new Set(db.all<{ person_id: string }>("SELECT DISTINCT person_id FROM social_teammates WHERE person_id IN (SELECT value FROM json_each(?))", ids).map((row) => row.person_id));
  const notify = new Map(db.all<{ community_id: string; notify: SocialNotify }>("SELECT community_id, notify FROM social_communities").map((row) => [row.community_id, row.notify]));
  return {
    contact: (personId) => contacts.get(personId) ?? null,
    people: (personId) => people.get(personId) ?? null,
    teammate: (personId) => teammates.has(personId),
    notify: (communityId) => (communityId ? (notify.get(communityId) ?? "all") : "all"),
  };
};

export const personView = (db: OwnerDbReader, personId: string, now: number, lookups: Lookups = dbLookups(db)): SocialPerson | null => {
  const people = lookups.people(personId);
  const contact = lookups.contact(personId);
  const friend = contact?.relation === "friend" && !contact.blocked;
  const teammate = lookups.teammate(personId);
  if (!contact && !people) return null;
  const named = contact && (!people || contact.updated_at >= people.updated_at) ? contact : people!;
  const presence = friend && contact ? contact : (people ?? contact!);
  return personFrom(
    {
      person_id: personId,
      handle: named.handle,
      name: named.name,
      avatar_url: named.avatar_url,
      status: presence.status,
      show_active: presence.show_active,
      active_at: Math.max(contact?.active_at ?? 0, people?.active_at ?? 0),
      away_at: Math.max(contact?.away_at ?? 0, people?.away_at ?? 0),
    },
    friend || teammate,
    now,
  );
};

/** Friend or teammate, and no block either way; a block on their side reads like a stranger. */
const canMessageWith = (db: OwnerDbReader, personId: string, contact: ContactRow | null = contactOf(db, personId)): boolean => {
  if (contact?.blocked) return false;
  return contact?.relation === "friend" || hasTeammate(db, personId);
};

const contactView = (db: OwnerDbReader, row: ContactRow, me: MeRow | null, now: number): SocialContact => {
  const person = personView(db, row.person_id, now) ?? personFrom(row, false, now);
  return {
    ...person,
    relation: relationOf(row, me, row.person_id),
    nickname: row.nickname,
    since: row.since,
    dmConversationId: row.dm_hub,
    canMessage: canMessageWith(db, row.person_id, row),
  };
};

const communityNotify = (db: OwnerDbReader, communityId: string | null): SocialNotify =>
  communityId ? (db.one<{ notify: SocialNotify }>("SELECT notify FROM social_communities WHERE community_id = ?", communityId)?.notify ?? "all") : "all";

export const conversationView = (db: OwnerDbReader, row: InboxRow, me: MeRow | null, now: number, lookups: Lookups = dbLookups(db)): SocialConversation => {
  const peer = row.peer_id ? personView(db, row.peer_id, now, lookups) : null;
  const contact = row.peer_id ? lookups.contact(row.peer_id) : null;
  const stored = parse<SocialMessagePreview | null>(row.last_json, null);
  const last = stored ? { ...stored, authorHandle: stored.authorHandle ?? null } : null;
  const blocked = last?.authorId ? lookups.contact(last.authorId)?.blocked === 1 : false;
  const notify = row.notify === "all" && row.community_id ? lookups.notify(row.community_id) : row.notify;
  const title =
    row.kind === "dm"
      ? (contact?.nickname ?? peer?.name ?? row.title)
      : row.kind === "channel"
        ? row.title
        : row.title || "Group";
  return {
    id: row.conversation_id,
    kind: row.kind,
    title,
    avatarUrl: row.kind === "dm" ? (peer?.avatarUrl ?? null) : row.avatar_url,
    peer,
    communityId: row.community_id,
    memberCount: row.member_count,
    last: blocked ? null : last,
    lastReadSeq: row.last_read_seq,
    unread: row.unread,
    mentioned: row.mentioned === 1,
    notify,
    canSend: row.can_send === 1 && me?.standing !== "suspended" && !(contact?.blocked === 1 && row.kind === "dm"),
    sortAt: row.sort_at,
    joined: true,
    private: row.private === 1,
    topic: row.topic,
    call: parse<{ participants: number; startedAt: number } | null>(row.call_json, null),
  };
};

export const profileView = (me: MeRow, now: number): SocialProfile => ({
  id: me.person_id,
  handle: me.handle,
  name: me.name,
  avatarUrl: me.picture_url,
  ...(me.show_active ? { presence: "online" as SocialPresence } : {}),
  ...(me.status ? { status: me.status } : {}),
  bio: me.bio,
  requestPolicy: me.request_policy,
  showActive: me.show_active === 1,
  createdAt: me.created_at,
  notify: me.notify ?? "all",
  ...(now ? {} : {}),
});

/** Context is a separate projection, not a full inbox filtered by a client. In particular don't load last_json. */
export const readAwareness = ({ db }: Pick<OwnerViewContext, "db">): MessagesAwareness | null => {
  if (!db.one("SELECT 1 AS present FROM social_me WHERE id = 1")) return null;
  const rows = db.all<{ title: string; kind: InboxRow["kind"]; handle: string | null; unread: number; mentioned: number; total: number }>(
    `SELECT CASE WHEN i.kind = 'dm' THEN
              CASE WHEN c.updated_at >= p.updated_at OR p.person_id IS NULL THEN COALESCE(c.name, i.title) ELSE p.name END
            WHEN i.kind = 'channel' THEN t.name || '/#' || i.title ELSE COALESCE(NULLIF(i.title, ''), 'Group') END AS title,
            i.kind, CASE WHEN i.kind = 'dm' THEN
              CASE WHEN c.updated_at >= p.updated_at OR p.person_id IS NULL THEN c.handle ELSE p.handle END END AS handle,
            i.unread, i.mentioned, COUNT(*) OVER () AS total
       FROM social_inbox i
       LEFT JOIN social_contacts c ON c.person_id = i.peer_id
       LEFT JOIN social_people p ON p.person_id = i.peer_id
       LEFT JOIN social_communities t ON t.community_id = i.community_id
      WHERE i.unread > 0 AND (i.kind <> 'channel' OR t.community_id IS NOT NULL)
        AND (i.kind <> 'dm' OR COALESCE(c.blocked, 0) = 0)
        AND (i.mentioned = 1 OR (i.notify = 'all' AND COALESCE(t.notify, 'all') = 'all'))
      ORDER BY i.sort_at DESC LIMIT ?`,
    MESSAGES_AWARENESS_LIMIT,
  );
  const requests = db.all<{ handle: string }>(
    "SELECT handle FROM social_contacts WHERE relation = 'incoming' AND blocked = 0 ORDER BY updated_at DESC LIMIT ?",
    MESSAGES_AWARENESS_LIMIT,
  );
  const more = (rows[0]?.total ?? 0) - rows.length;
  return {
    unread: rows.map((row) => ({
      name: awarenessName(row.title, row.kind, row.handle),
      count: row.unread,
      ...(row.mentioned ? { mentioned: true as const } : {}),
    })),
    requests: requests.map(({ handle }) => `@${handle}`),
    ...(more > 0 ? { more } : {}),
  };
};

export const readInbox = (ctx: Pick<OwnerViewContext, "db" | "now">): SocialInbox => {
  const { db, now } = ctx;
  const me = readMe(db);
  if (!me) {
    return { me: null, standing: "ok", conversations: [], communities: [], incomingRequests: [], outgoingRequests: [], unread: 0 };
  }
  const rows = db.all<InboxRow>("SELECT * FROM social_inbox ORDER BY sort_at DESC");
  const communities = db.all<CommunityRow>("SELECT * FROM social_communities ORDER BY joined_at");
  let unread = 0;
  const count = (conversation: SocialConversation): void => {
    if (conversation.notify === "none") return;
    if (conversation.notify === "mentions") unread += conversation.mentioned ? 1 : 0;
    else unread += conversation.unread;
  };
  const blockedPeers = blockedIds(db);
  const lookups = loadedLookups(
    db,
    rows.flatMap((row) => [row.peer_id ?? "", parse<SocialMessagePreview | null>(row.last_json, null)?.authorId ?? ""]).filter(Boolean),
  );
  const conversations = rows
    .filter(
      (row) =>
        row.kind !== "channel" &&
        (row.kind !== "dm" || (row.peer_id && blockedPeers.has(row.peer_id) ? row.last_json !== null : row.last_seq > 0 || now - row.created_at < 10 * MIN)),
    )
    .map((row) => conversationView(db, row, me, now, lookups));
  conversations.forEach(count);
  const communityViews: SocialCommunity[] = communities.map((community) => {
    const channels = rows
      .filter((row) => row.community_id === community.community_id)
      .sort((a, b) => b.general - a.general || a.title.localeCompare(b.title))
      .map((row) => conversationView(db, row, me, now, lookups));
    channels.forEach(count);
    return {
      id: community.community_id,
      name: community.name,
      iconUrl: community.icon_url,
      memberCount: community.member_count,
      role: community.role,
      notify: community.notify,
      channels,
    };
  });
  const requests = (relation: "incoming" | "outgoing") =>
    db
      .all<ContactRow>("SELECT * FROM social_contacts WHERE relation = ? AND blocked = 0 ORDER BY updated_at DESC", relation)
      .map((row) => contactView(db, row, me, now));
  const incomingRequests = requests("incoming");
  return {
    me: profileView(me, now),
    standing: me.standing,
    conversations,
    communities: communityViews,
    incomingRequests,
    outgoingRequests: requests("outgoing"),
    unread: unread + incomingRequests.length,
  };
};

export const readContacts = (ctx: Pick<OwnerViewContext, "db" | "now">): { friends: SocialContact[]; blocked: SocialContact[] } => {
  const me = readMe(ctx.db);
  const all = ctx.db.all<ContactRow>("SELECT * FROM social_contacts WHERE relation = 'friend' OR blocked = 1 ORDER BY lower(coalesce(nickname, name))");
  return {
    friends: all.filter((row) => row.relation === "friend" && !row.blocked).map((row) => contactView(ctx.db, row, me, ctx.now)),
    blocked: all.filter((row) => row.blocked).map((row) => contactView(ctx.db, row, me, ctx.now)),
  };
};

export const messageView = (message: HubMessage, me: MeRow | null): SocialMessage => ({
  id: message.id,
  seq: message.seq,
  authorId: message.authorId,
  ...(message.via ? { via: message.via } : {}),
  ...(message.clientId && me && message.authorId === me.person_id ? { clientId: message.clientId } : {}),
  text: message.text,
  attachments: message.attachments,
  replyTo: message.replyTo,
  reactions: message.reactions.map((reaction) => ({
    emoji: reaction.emoji,
    ...(reaction.emote ? { emote: reaction.emote } : {}),
    count: reaction.people.length,
    mine: me ? reaction.people.includes(me.person_id) : false,
  })),
  mentionsMe: me ? message.mentions.includes(me.person_id) : false,
  pinned: message.pinned,
  linkPreview: message.linkPreview,
  ...(message.emotes && Object.keys(message.emotes).length ? { emotes: message.emotes } : {}),
  system: message.system,
  createdAt: message.createdAt,
  editedAt: message.editedAt,
  deleted: message.deleted,
});

export const peopleMap = (db: OwnerDbReader, ids: Iterable<string>, now: number): Record<string, SocialPerson> => {
  const map: Record<string, SocialPerson> = {};
  for (const id of ids) {
    const person = personView(db, id, now);
    if (person) map[id] = person;
  }
  return map;
};

const activityIn = (db: OwnerDbReader, conversationId: string, me: MeRow, blocked: Set<string>, now: number): SocialActivity[] =>
  db
    .all<{ person_id: string; kind: string }>(
      "SELECT person_id, kind FROM social_activity WHERE conversation_id = ? AND until > ? ORDER BY person_id",
      conversationId,
      now,
    )
    .filter((entry) => !blocked.has(entry.person_id) && !(entry.kind === "typing" && entry.person_id === me.person_id))
    .map((entry) => ({ personId: entry.person_id, kind: entry.kind === "stella" ? ("stella" as const) : ("typing" as const) }));

export const readActivity = (ctx: Pick<OwnerViewContext, "db" | "now">, conversationId: string): { activity: SocialActivity[]; people: Record<string, SocialPerson> } => {
  const { db, now } = ctx;
  const me = readMe(db);
  if (!me) return { activity: [], people: {} };
  const activity = activityIn(db, conversationId, me, blockedIds(db), now);
  return { activity, people: peopleMap(db, new Set(activity.map((entry) => entry.personId)), now) };
};

export const readThread = (ctx: Pick<OwnerViewContext, "db" | "now">, conversationId: string, options: { activity?: boolean } = {}): SocialThread => {
  const { db, now } = ctx;
  const me = readMe(db);
  const row = db.one<InboxRow>("SELECT * FROM social_inbox WHERE conversation_id = ?", conversationId);
  if (!row || !me) return { conversation: null, messages: [], people: {}, hasOlder: false, activity: [] };
  const blocked = blockedIds(db);
  const cached = db
    .all<{ seq: number; json: string }>("SELECT seq, json FROM social_messages WHERE conversation_id = ? ORDER BY seq", conversationId)
    .map((entry) => parse<HubMessage | null>(entry.json, null))
    .filter((message): message is HubMessage => message !== null);
  const messages = cached.filter((message) => !(message.authorId && blocked.has(message.authorId)));
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.authorId) ids.add(message.authorId);
    if (message.replyTo?.authorId) ids.add(message.replyTo.authorId);
    for (const id of message.mentions) ids.add(id);
    if (message.system) {
      if ("actorId" in message.system) ids.add(message.system.actorId);
      if (message.system.event === "added") for (const id of message.system.targetIds) ids.add(id);
      if (message.system.event === "removed") ids.add(message.system.targetId);
    }
  }
  if (row.peer_id) ids.add(row.peer_id);
  ids.add(me.person_id);
  const activity = options.activity === false ? [] : activityIn(db, conversationId, me, blocked, now);
  for (const entry of activity) ids.add(entry.personId);
  const oldest = cached[0]?.seq ?? row.last_seq + 1;
  const changed = db
    .all<{ json: string }>("SELECT json FROM social_changed WHERE conversation_id = ? AND seq < ? ORDER BY at, seq", conversationId, oldest)
    .map((entry) => parse<HubMessage | null>(entry.json, null))
    .filter((message): message is HubMessage => message !== null && !(message.authorId && blocked.has(message.authorId)));
  for (const message of changed) if (message.authorId) ids.add(message.authorId);
  ids.delete("");
  const people = peopleMap(db, ids, now);
  people[me.person_id] = profileView(me, now);
  return {
    conversation: conversationView(db, row, me, now),
    messages: messages.map((message) => messageView(message, me)),
    people,
    hasOlder: (cached[0]?.seq ?? row.last_seq + 1) > 1,
    activity,
    ...(row.stella_notice === "needs_computer" || row.stella_notice === "failed" || row.stella_notice === "timed_out" ? { stellaNotice: row.stella_notice } : {}),
    ...(changed.length ? { changed: changed.map((message) => messageView(message, me)) } : {}),
  };
};

/** A note only this person sees in a conversation (never sent to the hub); their next Stella reply there clears it. */
export const setStellaNotice = (ctx: Pick<OwnerContext, "db">, conversationId: string, notice: SocialStellaNotice | null): void => {
  ctx.db.run("UPDATE social_inbox SET stella_notice = ? WHERE conversation_id = ?", notice, conversationId);
};
export const socialSelf = (ctx: Pick<OwnerContext, "db" | "ownerId">): HubIdentity | null => {
  const me = readMe(ctx.db);
  return me ? { id: me.person_id, handle: me.handle, name: me.name, avatarUrl: me.picture_url, ownerId: ctx.ownerId } : null;
};

const selfOrThrow = (ctx: Pick<OwnerContext, "db" | "ownerId">): HubIdentity => {
  const self = socialSelf(ctx);
  if (!self) return requireMe(ctx) as never;
  return self;
};

/** Durable, ordered, idempotent work toward another account's gate or a hub, retried by a job until it lands. */
export const queueOp = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">, target: string, name: string, args: unknown): void => {
  ctx.db.run(
    "INSERT INTO social_ops (op_id, target, name, args, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    crypto.randomUUID(),
    target,
    name,
    JSON.stringify(args),
    ctx.now,
    ctx.now,
  );
  ctx.jobs.schedule(PEER_OPS_JOB, ctx.now, {}, { id: PEER_OPS_JOB });
};

/** Tries the other gate now so both sides agree before this call returns; queues behind anything still pending for it. */
export const sendOrQueue = async (ctx: OwnerContext, ownerId: string, name: string, args: unknown): Promise<void> => {
  const pending = ctx.db.one("SELECT 1 AS x FROM social_ops WHERE target = ? LIMIT 1", ownerId) !== null;
  if (!pending) {
    try {
      await peerCall(ctx.env, ownerId, name, args);
      return;
    } catch (error) {
      if (error instanceof RpcError && !error.retryable) return;
    }
  }
  queueOp(ctx, ownerId, name, args);
};

type OpRow = { op_id: string; target: string; name: string; args: string; attempts: number; next_at: number; created_at: number };

const runOp = async (ctx: OwnerContext, op: OpRow): Promise<void> => {
  const args = parse<Record<string, unknown>>(op.args, {});
  if (op.target.startsWith("hub:")) {
    const stub = hubStub(ctx.env, op.target.slice(4)) as unknown as Record<string, (input: unknown) => Promise<HubResult<unknown>>>;
    const method = stub[op.name];
    if (typeof method !== "function") return;
    const result = await method.call(stub, args);
    if (!result.ok && (result.code === "UNAVAILABLE" || result.code === "INTERNAL")) throw new Error(result.message);
    return;
  }
  const response = (await ownerGateStub(ctx.env.OWNER_GATES, op.target).socialInternal(op.name, args)) as RpcResponse;
  if (!response.ok && response.error.retryable) throw new Error(response.error.message);
};

const runOps = async (ctx: OwnerContext): Promise<void> => {
  const due = ctx.db.all<OpRow>("SELECT * FROM social_ops WHERE next_at <= ? ORDER BY created_at LIMIT 50", Date.now());
  const blockedTargets = new Set<string>();
  for (const op of due) {
    if (blockedTargets.has(op.target)) continue;
    try {
      await runOp(ctx, op);
      ctx.db.run("DELETE FROM social_ops WHERE op_id = ?", op.op_id);
    } catch (error) {
      blockedTargets.add(op.target);
      const attempts = op.attempts + 1;
      if (attempts >= PEER_RETRY_MAX) {
        ctx.db.run("DELETE FROM social_ops WHERE op_id = ?", op.op_id);
        console.error(JSON.stringify({ event: "social_op_dropped", name: op.name, attempts }));
      } else {
        ctx.db.run(
          "UPDATE social_ops SET attempts = ?, next_at = ? WHERE op_id = ?",
          attempts,
          Date.now() + Math.min(30 * MIN, 2_000 * 2 ** attempts),
          op.op_id,
        );
      }
      console.error(JSON.stringify({ event: "social_op_failed", name: op.name, ...messageFailure(error) }));
    }
  }
  const next = ctx.db.one<{ at: number | null }>("SELECT MIN(next_at) AS at FROM social_ops")?.at ?? null;
  if (next !== null) ctx.jobs.schedule(PEER_OPS_JOB, Math.max(next, Date.now() + 500), {}, { id: PEER_OPS_JOB });
};

type ProfileRow = {
  person_id: string;
  owner_id: string;
  handle: string;
  name: string;
  bio: string;
  picture_key: string | null;
  request_policy: SocialRequestPolicy;
  created_at: number;
};

export const profileById = async (env: Cloudflare.Env, personId: string): Promise<ProfileRow | null> =>
  await d1(env).prepare("SELECT * FROM social_profiles WHERE person_id = ?").bind(personId).first<ProfileRow>();

const profileByHandle = async (env: Cloudflare.Env, handle: string): Promise<ProfileRow | null> =>
  await d1(env).prepare("SELECT * FROM social_profiles WHERE handle = ?").bind(handle).first<ProfileRow>();

const pictureOf = (env: Cloudflare.Env, profile: ProfileRow): string | null =>
  profile.picture_key ? pictureUrl(env, profile.picture_key) : null;

const handleTaken = async (env: Cloudflare.Env, handle: string, personId: string | null, now: number, ownerId: string | null = null): Promise<boolean> => {
  if (handleReserved(handle)) return true;
  const row = await d1(env)
    .prepare(
      `SELECT (SELECT person_id FROM social_profiles WHERE handle = ?1) AS owner,
              (SELECT person_id FROM social_handle_holds WHERE handle = ?1 AND until > ?2) AS held,
              (SELECT owner_id FROM social_handle_holds WHERE handle = ?1 AND until > ?2) AS held_by`,
    )
    .bind(handle, now)
    .first<{ owner: string | null; held: string | null; held_by: string | null }>();
  const heldForMe = row?.held === personId || (ownerId !== null && row?.held_by === ownerId);
  return Boolean((row?.owner && row.owner !== personId) || (row?.held && !heldForMe));
};

const suggestHandle = async (env: Cloudflare.Env, base: string, now: number): Promise<string | undefined> => {
  const stem = base.replace(/[^a-z0-9_]/gu, "").slice(0, SOCIAL_LIMITS.handleMaxChars - 3) || "friend";
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = `${stem.padEnd(3, "_")}${attempt === 0 ? "" : Math.floor(Math.random() * 900 + 100)}`.slice(0, SOCIAL_LIMITS.handleMaxChars);
    if (/^[a-z0-9_]{3,20}$/u.test(candidate) && !(await handleTaken(env, candidate, null, now))) return candidate;
  }
  return undefined;
};

const accountFacts = async (env: Cloudflare.Env, ownerId: string): Promise<{ anonymous: boolean; createdAt: number }> => {
  if (ownerId.startsWith(ANON_TRIAL_SUBJECT_PREFIX)) return { anonymous: true, createdAt: 0 };
  const row = await d1(env)
    .prepare('SELECT "isAnonymous" AS anon, "createdAt" AS created FROM "user" WHERE "id" = ?')
    .bind(ownerId)
    .first<{ anon: number | null; created: string | number | null }>();
  if (!row) return { anonymous: true, createdAt: 0 };
  const created = typeof row.created === "number" ? row.created : Date.parse(String(row.created ?? ""));
  return { anonymous: row.anon === 1, createdAt: Number.isFinite(created) ? created : 0 };
};

const readStandingFromD1 = async (env: Cloudflare.Env, ownerId: string): Promise<MeRow["standing"]> => {
  const row = await d1(env).prepare("SELECT standing FROM social_moderation WHERE owner_id = ?").bind(ownerId).first<{ standing: string }>();
  return row?.standing === "limited" || row?.standing === "suspended" ? row.standing : "ok";
};

export type SocialHelpers = {
  sealPicture: (ctx: OwnerContext, attachmentId: string, use: "profile" | "group" | "community") => Promise<string>;
};

/** The files module fills this in; until then pictures can't be set. */
export const socialFileHooks: Partial<SocialHelpers> = {};

const sealPictureOrThrow = async (ctx: OwnerContext, attachmentId: string, use: "profile" | "group" | "community"): Promise<string> => {
  if (!socialFileHooks.sealPicture) throw new RpcError("UNAVAILABLE", "Pictures aren't available yet.");
  return await socialFileHooks.sealPicture(ctx, attachmentId, use);
};

const myHubIds = (db: OwnerDbReader): string[] =>
  [
    ...new Set([
      ...db.all<{ hub_id: string }>("SELECT DISTINCT hub_id FROM social_inbox").map((row) => row.hub_id),
      ...db.all<{ community_id: string }>("SELECT community_id FROM social_communities").map((row) => row.community_id),
    ]),
  ];

const fanOutProfile = (ctx: OwnerContext, me: MeRow): void => {
  const person: SocialPerson = { id: me.person_id, handle: me.handle, name: me.name, avatarUrl: me.picture_url };
  for (const hubId of myHubIds(ctx.db)) queueOp(ctx, `hub:${hubId}`, "updateProfile", { person });
  for (const friend of ctx.db.all<{ owner_id: string }>("SELECT owner_id FROM social_contacts WHERE owner_id IS NOT NULL AND relation <> 'none' AND blocked = 0")) {
    queueOp(ctx, friend.owner_id, "social.peerProfile", { person: { ...person, status: me.status, showActive: me.show_active === 1 } });
  }
};

export const setProfile = async (ctx: OwnerContext, args: Args<"social.setProfile">): Promise<Result<"social.setProfile">> => {
  let me = readMe(ctx.db);
  const now = ctx.now;
  if (me?.standing === "suspended") requireWriter(ctx);
  const handle = args.handle !== undefined ? normalizeSocialHandle(args.handle) : undefined;
  if (handle !== undefined && !/^[a-z0-9_]{3,20}$/u.test(handle)) {
    throw new RpcError("BAD_REQUEST", "A handle is 3–20 letters, numbers or underscores.");
  }
  const name = oneLineOf(args.name);
  if (name !== undefined && (name.length === 0 || name.length > SOCIAL_LIMITS.nameMaxChars)) {
    throw new RpcError("BAD_REQUEST", `A name is 1–${SOCIAL_LIMITS.nameMaxChars} characters.`);
  }
  const bio = args.bio?.replace(/[\u202a-\u202e\u2066-\u2069]/gu, "").trim();
  if (bio !== undefined && bio.length > SOCIAL_LIMITS.bioMaxChars) throw new RpcError("BAD_REQUEST", `A bio is at most ${SOCIAL_LIMITS.bioMaxChars} characters.`);
  const status = oneLineOf(args.status);
  if (status !== undefined && status.length > SOCIAL_LIMITS.statusMaxChars) throw new RpcError("BAD_REQUEST", `A status is at most ${SOCIAL_LIMITS.statusMaxChars} characters.`);
  if (!me) {
    if (!ctx.caller && !ctx.ownerId) throw new RpcError("UNAUTHENTICATED", "Sign in to use Messages.");
    if (!handle || !name) throw new RpcError("BAD_REQUEST", "Pick a handle and a name to start using Messages.");
    const facts = await accountFacts(ctx.env, ctx.ownerId);
    if (facts.anonymous) throw new RpcError("FORBIDDEN", "Messages needs a Stella account. Sign in first.", { reason: "needs_account" });
    limit(ctx, "lookup");
    if (await handleTaken(ctx.env, handle, null, now, ctx.ownerId)) throw new RpcError("CONFLICT", `@${handle} is taken.`, { reason: "handle_taken" });
    const existing = await d1(ctx.env).prepare("SELECT * FROM social_profiles WHERE owner_id = ?").bind(ctx.ownerId).first<ProfileRow>();
    const personId = existing?.person_id ?? `p_${randomBase32(26)}`;
    try {
      await d1(ctx.env)
        .prepare(
          `INSERT INTO social_profiles (person_id, owner_id, handle, name, bio, request_policy, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (owner_id) DO UPDATE SET handle = excluded.handle, name = excluded.name, bio = excluded.bio, updated_at = excluded.updated_at`,
        )
        .bind(personId, ctx.ownerId, handle, name, bio ?? "", args.requestPolicy ?? "everyone", existing?.created_at ?? now, now)
        .run();
    } catch {
      throw new RpcError("CONFLICT", `@${handle} is taken.`, { reason: "handle_taken" });
    }
    const standing = await readStandingFromD1(ctx.env, ctx.ownerId);
    ctx.db.run(
      `INSERT INTO social_me (id, person_id, handle, name, bio, status, show_active, request_policy, created_at, standing, account_created_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      personId,
      handle,
      name,
      bio ?? "",
      status ?? "",
      args.showActive === false ? 0 : 1,
      args.requestPolicy ?? "everyone",
      existing?.created_at ?? now,
      standing,
      facts.createdAt,
    );
    me = readMe(ctx.db)!;
    if (args.avatarAttachmentId) {
      const url = await sealPictureOrThrow(ctx, args.avatarAttachmentId, "profile");
      ctx.db.run("UPDATE social_me SET picture_url = ? WHERE id = 1", url);
      await d1(ctx.env).prepare("UPDATE social_profiles SET picture_key = ? WHERE person_id = ?").bind(url.split("/").at(-1)!, personId).run();
      me = readMe(ctx.db)!;
    }
    return profileView(me, now);
  }
  if (handle !== undefined && handle !== me.handle) {
    limit(ctx, "lookup");
    if (await handleTaken(ctx.env, handle, me.person_id, now, ctx.ownerId)) throw new RpcError("CONFLICT", `@${handle} is taken.`, { reason: "handle_taken" });
  }
  let pictureKey: string | null | undefined;
  let picture: string | null | undefined;
  if (args.avatarAttachmentId === null) {
    pictureKey = null;
    picture = null;
  } else if (args.avatarAttachmentId !== undefined) {
    picture = await sealPictureOrThrow(ctx, args.avatarAttachmentId, "profile");
    pictureKey = picture.split("/").at(-1)!;
  }
  try {
    await d1(ctx.env)
      .prepare(
        `UPDATE social_profiles SET handle = coalesce(?, handle), name = coalesce(?, name), bio = coalesce(?, bio),
           request_policy = coalesce(?, request_policy), picture_key = CASE WHEN ? THEN ? ELSE picture_key END, updated_at = ?
         WHERE person_id = ?`,
      )
      .bind(handle ?? null, name ?? null, bio ?? null, args.requestPolicy ?? null, pictureKey !== undefined ? 1 : 0, pictureKey ?? null, now, me.person_id)
      .run();
  } catch {
    throw new RpcError("CONFLICT", `@${handle} is taken.`, { reason: "handle_taken" });
  }
  if (handle !== undefined && handle !== me.handle) {
    await d1(ctx.env)
      .prepare("INSERT OR REPLACE INTO social_handle_holds (handle, person_id, until, owner_id) VALUES (?, ?, ?, ?)")
      .bind(me.handle, me.person_id, now + HANDLE_HOLD_MS, ctx.ownerId)
      .run();
  }
  ctx.db.run(
    `UPDATE social_me SET handle = coalesce(?, handle), name = coalesce(?, name), bio = coalesce(?, bio), status = coalesce(?, status),
       show_active = coalesce(?, show_active), request_policy = coalesce(?, request_policy),
       picture_url = CASE WHEN ? THEN ? ELSE picture_url END WHERE id = 1`,
    handle ?? null,
    name ?? null,
    bio ?? null,
    status ?? null,
    args.showActive === undefined ? null : args.showActive ? 1 : 0,
    args.requestPolicy ?? null,
    picture !== undefined ? 1 : 0,
    picture ?? null,
  );
  const updated = readMe(ctx.db)!;
  if (
    updated.handle !== me.handle ||
    updated.name !== me.name ||
    updated.picture_url !== me.picture_url ||
    updated.status !== me.status ||
    updated.show_active !== me.show_active
  ) {
    fanOutProfile(ctx, updated);
    if (updated.status !== me.status || updated.show_active !== me.show_active) publishPresence(ctx, true);
  }
  return profileView(updated, now);
};

export const handleAvailable = async (ctx: OwnerContext, args: Args<"social.handleAvailable">): Promise<Result<"social.handleAvailable">> => {
  const me = readMe(ctx.db);
  limit(ctx, me ? "lookup" : "handleCheck");
  const handle = normalizeSocialHandle(args.handle);
  if (!/^[a-z0-9_]{3,20}$/u.test(handle)) {
    const suggestion = await suggestHandle(ctx.env, handle.replace(/[^a-z0-9_]/gu, "_"), ctx.now);
    return { available: false, ...(suggestion ? { suggestion } : {}) };
  }
  if (!(await handleTaken(ctx.env, handle, me?.person_id ?? null, ctx.now, ctx.ownerId))) return { available: true };
  const suggestion = await suggestHandle(ctx.env, handle, ctx.now);
  return { available: false, ...(suggestion ? { suggestion } : {}) };
};

const rememberPerson = (ctx: Pick<OwnerContext, "db" | "now">, person: SocialPerson, ownerId: string | null): void => {
  ctx.db.run(
    `INSERT INTO social_contacts (person_id, owner_id, handle, name, avatar_url, since, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (person_id) DO UPDATE SET owner_id = coalesce(excluded.owner_id, owner_id), handle = excluded.handle,
       name = excluded.name, avatar_url = excluded.avatar_url, updated_at = excluded.updated_at`,
    person.id,
    ownerId,
    person.handle,
    person.name,
    person.avatarUrl,
    ctx.now,
    ctx.now,
  );
};

const setRelation = (ctx: Pick<OwnerContext, "db" | "now">, personId: string, relation: ContactRow["relation"]): void => {
  ctx.db.run(
    "UPDATE social_contacts SET relation = ?, since = CASE WHEN relation = ? THEN since ELSE ? END, updated_at = ? WHERE person_id = ?",
    relation,
    relation,
    ctx.now,
    ctx.now,
    personId,
  );
};

const personOfProfile = (env: Cloudflare.Env, profile: ProfileRow): SocialPerson => ({
  id: profile.person_id,
  handle: profile.handle,
  name: profile.name,
  avatarUrl: pictureOf(env, profile),
});

export const lookup = async (ctx: OwnerContext, args: Args<"social.lookup">): Promise<Result<"social.lookup">> => {
  const me = requireMe(ctx);
  const handle = normalizeSocialHandle(args.handle);
  if (!ctx.db.one("SELECT 1 AS x FROM social_contacts WHERE handle = ?", handle)) limit(ctx, "lookup");
  if (!/^[a-z0-9_]{3,20}$/u.test(handle)) return null;
  const profile = await profileByHandle(ctx.env, handle);
  if (!profile) return null;
  const contact = contactOf(ctx.db, profile.person_id);
  const person = personOfProfile(ctx.env, profile);
  return {
    ...(contact ? (personView(ctx.db, profile.person_id, ctx.now) ?? person) : person),
    relation: relationOf(contact, me, profile.person_id),
    nickname: contact?.nickname ?? null,
    since: contact?.since ?? 0,
    dmConversationId: contact?.dm_hub ?? null,
    canMessage:
      profile.person_id !== me.person_id &&
      !contact?.blocked &&
      (contact?.relation === "friend" || (await teammateConfirmed(ctx, profile.person_id))),
  };
};

const resolvePerson = async (ctx: OwnerContext, personId: string): Promise<{ person: SocialPerson; ownerId: string }> => {
  const contact = contactOf(ctx.db, personId);
  if (contact?.owner_id) {
    return { person: { id: contact.person_id, handle: contact.handle, name: contact.name, avatarUrl: contact.avatar_url }, ownerId: contact.owner_id };
  }
  const profile = await profileById(ctx.env, personId);
  if (!profile) throw new RpcError("NOT_FOUND", "That person isn't on Messages.");
  return { person: personOfProfile(ctx.env, profile), ownerId: profile.owner_id };
};

const peerSelf = (ctx: Pick<OwnerContext, "db" | "ownerId">, me: MeRow) => ({
  person: { id: me.person_id, handle: me.handle, name: me.name, avatarUrl: me.picture_url },
  ownerId: ctx.ownerId,
});

const becomeFriends = (ctx: OwnerContext, personId: string): void => {
  setRelation(ctx, personId, "friend");
  const contact = contactOf(ctx.db, personId);
  const me = readMe(ctx.db);
  if (contact?.dm_hub && me) queueOp(ctx, `hub:${contact.dm_hub}`, "setOpen", { open: true, personId: me.person_id });
  if (me && contact?.owner_id) {
    const stamp = presenceStamp(ctx, me);
    const person = { id: me.person_id, handle: me.handle, name: me.name, avatarUrl: me.picture_url, status: me.status, showActive: stamp.showActive, activeAt: stamp.activeAt, awayAt: stamp.awayAt };
    queueOp(ctx, contact.owner_id, "social.peerProfile", { person });
  }
};

export const requestFriend = async (ctx: OwnerContext, args: Args<"social.requestFriend">): Promise<Result<"social.requestFriend">> => {
  const me = requireUnlimited(ctx);
  if (args.personId === me.person_id) throw new RpcError("BAD_REQUEST", "That's you.");
  const existing = contactOf(ctx.db, args.personId);
  if (existing?.blocked) throw new RpcError("CONFLICT", "You blocked this person. Unblock them first.");
  if (existing?.relation === "friend") return { relation: "friend" };
  if (existing?.relation === "incoming") return await respondFriend(ctx, { personId: args.personId, accept: true });
  const friends = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_contacts WHERE relation = 'friend'")?.n ?? 0;
  if (friends >= SOCIAL_LIMITS.friendsMax) throw new RpcError("CONFLICT", `You can have at most ${SOCIAL_LIMITS.friendsMax} friends.`);
  const pending = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_contacts WHERE relation = 'outgoing'")?.n ?? 0;
  if (existing?.relation !== "outgoing" && pending >= SOCIAL_LIMITS.pendingRequestsMax) throw new RpcError("CONFLICT", "You have too many requests waiting. Cancel some first.");
  limit(ctx, "friendRequest");
  const target = await resolvePerson(ctx, args.personId);
  const answer = (await peerCall(ctx.env, target.ownerId, "social.peerRequest", { from: peerSelf(ctx, me), hubs: myHubIds(ctx.db) }).catch(
    () => ({ state: "queued" }),
  )) as { state: "incoming" | "friend" | "refused" | "queued" };
  if (answer.state === "refused") throw new RpcError("FORBIDDEN", `@${target.person.handle} isn't taking friend requests right now.`);
  rememberPerson(ctx, target.person, target.ownerId);
  if (answer.state === "friend") {
    becomeFriends(ctx, args.personId);
    return { relation: "friend" };
  }
  setRelation(ctx, args.personId, "outgoing");
  if (answer.state === "queued") queueOp(ctx, target.ownerId, "social.peerRequest", { from: peerSelf(ctx, me), hubs: myHubIds(ctx.db) });
  return { relation: "outgoing" };
};

export const respondFriend = async (ctx: OwnerContext, args: Args<"social.respondFriend">): Promise<Result<"social.respondFriend">> => {
  const me = requireWriter(ctx);
  const contact = contactOf(ctx.db, args.personId);
  if (!contact || contact.relation !== "incoming" || contact.blocked) {
    return { relation: relationOf(contact, me, args.personId) };
  }
  if (args.accept) {
    if (me.standing === "limited") requireUnlimited(ctx);
    if (contact.owner_id) await sendOrQueue(ctx, contact.owner_id, "social.peerAccepted", { from: peerSelf(ctx, me) });
    becomeFriends(ctx, args.personId);
    return { relation: "friend" };
  }
  setRelation(ctx, args.personId, "none");
  ctx.db.run("UPDATE social_contacts SET declined_at = ? WHERE person_id = ?", ctx.now, args.personId);
  if (contact.owner_id) await sendOrQueue(ctx, contact.owner_id, "social.peerDropped", { personId: me.person_id });
  return { relation: "none" };
};

/** Closes this person's side of the direct conversation now, so the other side's next send is refused; queued if the hub is unreachable. */
const closeDm = async (ctx: OwnerContext, me: MeRow, contact: ContactRow): Promise<void> => {
  if (!contact.dm_hub) return;
  const input = { open: false, personId: me.person_id };
  const result = await hubStub(ctx.env, contact.dm_hub).setOpen(input).catch(() => null);
  if (!result || !result.ok) queueOp(ctx, `hub:${contact.dm_hub}`, "setOpen", input);
};

const dropRelation = async (ctx: OwnerContext, me: MeRow, contact: ContactRow, options: { block?: boolean } = {}): Promise<void> => {
  setRelation(ctx, contact.person_id, "none");
  if (contact.owner_id) {
    await sendOrQueue(ctx, contact.owner_id, "social.peerDropped", { personId: me.person_id, ...(options.block ? { blocked: true, person: peerSelf(ctx, me).person } : {}) });
  }
  if (contact.dm_hub && !(await teammateConfirmed(ctx, contact.person_id))) await closeDm(ctx, me, contact);
};

/** The blocked person sees nothing change: the conversation stays open on their side and what they send is kept from us by the hub. */
const hideDm = async (ctx: OwnerContext, me: MeRow, contact: ContactRow, on: boolean): Promise<void> => {
  // The direct conversation's hub is fixed by the two people, so a block reaches it even when this
  // account hasn't seen the conversation yet (the other person opened it) or before it exists at all.
  const hubId = contact.dm_hub ?? (await dmHubId(me.person_id, contact.person_id));
  const input = { hubId, personId: me.person_id, on };
  const result = await hubStub(ctx.env, hubId).hide(input).catch(() => null);
  if (!result || !result.ok) queueOp(ctx, `hub:${hubId}`, "hide", input);
};

export const cancelFriendRequest = async (ctx: OwnerContext, args: Args<"social.cancelFriendRequest">): Promise<Result<"social.cancelFriendRequest">> => {
  const me = requireMe(ctx);
  const contact = contactOf(ctx.db, args.personId);
  if (contact?.relation === "outgoing") await dropRelation(ctx, me, contact);
  return { ok: true };
};

export const removeFriend = async (ctx: OwnerContext, args: Args<"social.removeFriend">): Promise<Result<"social.removeFriend">> => {
  const me = requireMe(ctx);
  const contact = contactOf(ctx.db, args.personId);
  if (contact?.relation === "friend") await dropRelation(ctx, me, contact);
  return { ok: true };
};

export const setNickname = (ctx: OwnerContext, args: Args<"social.setNickname">): Result<"social.setNickname"> => {
  requireMe(ctx);
  const nickname = oneLineOf(args.nickname ?? undefined) || null;
  if (nickname && nickname.length > SOCIAL_LIMITS.nicknameMaxChars) throw new RpcError("BAD_REQUEST", `A nickname is at most ${SOCIAL_LIMITS.nicknameMaxChars} characters.`);
  if (!contactOf(ctx.db, args.personId)) throw new RpcError("NOT_FOUND", "You can only nickname people you know.");
  ctx.db.run("UPDATE social_contacts SET nickname = ?, updated_at = ? WHERE person_id = ?", nickname, ctx.now, args.personId);
  return { ok: true };
};

export const block = async (ctx: OwnerContext, args: Args<"social.block">): Promise<Result<"social.block">> => {
  const me = requireMe(ctx);
  if (args.personId === me.person_id) throw new RpcError("BAD_REQUEST", "That's you.");
  let contact = contactOf(ctx.db, args.personId);
  if (!contact) {
    const target = await resolvePerson(ctx, args.personId);
    rememberPerson(ctx, target.person, target.ownerId);
    contact = contactOf(ctx.db, args.personId)!;
  }
  ctx.db.run("UPDATE social_contacts SET blocked = 1, updated_at = ? WHERE person_id = ?", ctx.now, args.personId);
  clearBlockedRings(ctx, args.personId);
  await hideDm(ctx, me, contact, true);
  if (contact.relation !== "none") await dropRelation(ctx, me, contact, { block: true });
  else {
    if (contact.owner_id) await sendOrQueue(ctx, contact.owner_id, "social.peerDropped", { personId: me.person_id, blocked: true, person: peerSelf(ctx, me).person });
    if (contact.dm_hub && !(await teammateConfirmed(ctx, contact.person_id))) await closeDm(ctx, me, contact);
  }
  return { ok: true };
};

export const unblock = async (ctx: OwnerContext, args: Args<"social.unblock">): Promise<Result<"social.unblock">> => {
  const me = requireMe(ctx);
  const contact = contactOf(ctx.db, args.personId);
  if (!contact?.blocked) return { ok: true };
  ctx.db.run("UPDATE social_contacts SET blocked = 0, updated_at = ? WHERE person_id = ?", ctx.now, args.personId);
  if (contact.owner_id) await sendOrQueue(ctx, contact.owner_id, "social.peerDropped", { personId: me.person_id, blocked: false });
  await hideDm(ctx, me, contact, false);
  if (contact.dm_hub && (await teammateConfirmed(ctx, args.personId))) queueOp(ctx, `hub:${contact.dm_hub}`, "setOpen", { open: true, personId: me.person_id });
  return { ok: true };
};

const sharesHub = async (ctx: OwnerContext, theirHubs: string[], personId: string): Promise<boolean> => {
  const mine = new Set(myHubIds(ctx.db));
  const common = theirHubs.filter((hubId) => mine.has(hubId) && hubKindOf(hubId) !== "dm").slice(0, 50);
  for (const hubId of common) {
    if (await hubStub(ctx.env, hubId).hasMember({ personId }).catch(() => false)) return true;
  }
  return false;
};

const peerRequest = async (ctx: OwnerContext, raw: unknown): Promise<{ state: "incoming" | "friend" | "refused" }> => {
  const input = raw as { from: { person: SocialPerson; ownerId: string }; hubs: string[] };
  const me = readMe(ctx.db);
  if (!me || readOwnerState(ctx.db).purge) return { state: "incoming" };
  const contact = contactOf(ctx.db, input.from.person.id);
  if (contact?.blocked) return { state: "incoming" };
  if (contact?.relation === "friend") return { state: "friend" };
  rememberPerson(ctx, input.from.person, input.from.ownerId);
  if (contact?.relation === "outgoing") {
    becomeFriends(ctx, input.from.person.id);
    return { state: "friend" };
  }
  if (contact?.relation === "incoming") return { state: "incoming" };
  if (contact && ctx.now - contact.declined_at < DECLINE_COOLOFF_MS) return { state: "incoming" };
  if (me.request_policy === "nobody") {
    setRelation(ctx, input.from.person.id, "none");
    return { state: "refused" };
  }
  if (me.request_policy === "shared" && !(await sharesHub(ctx, input.hubs ?? [], input.from.person.id))) {
    return { state: "refused" };
  }
  const pending = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_contacts WHERE relation = 'incoming'")?.n ?? 0;
  if (pending >= SOCIAL_LIMITS.pendingRequestsMax) return { state: "incoming" };
  setRelation(ctx, input.from.person.id, "incoming");
  friendPush(ctx, "request", input.from);
  return { state: "incoming" };
};

const peerAccepted = (ctx: OwnerContext, raw: unknown): null => {
  const input = raw as { from: { person: SocialPerson; ownerId: string } };
  const contact = contactOf(ctx.db, input.from.person.id);
  if (!contact || contact.blocked || contact.relation !== "outgoing") return null;
  rememberPerson(ctx, input.from.person, input.from.ownerId);
  becomeFriends(ctx, input.from.person.id);
  friendPush(ctx, "accepted", input.from);
  return null;
};

const peerDropped = (ctx: OwnerContext, raw: unknown): null => {
  const input = raw as { personId: string; blocked?: boolean; person?: SocialPerson };
  if (input.blocked !== undefined) ctx.db.run("UPDATE social_contacts SET blocks_me = ? WHERE person_id = ?", input.blocked ? 1 : 0, input.personId);
  if (input.blocked && !contactOf(ctx.db, input.personId)) {
    const known = ctx.db.one<{ handle: string; name: string; avatar_url: string | null }>("SELECT handle, name, avatar_url FROM social_people WHERE person_id = ?", input.personId);
    const person = known ?? (input.person ? { handle: input.person.handle, name: input.person.name, avatar_url: input.person.avatarUrl } : null);
    if (person) {
      ctx.db.run(
        `INSERT OR IGNORE INTO social_contacts (person_id, owner_id, handle, name, avatar_url, relation, since, updated_at, blocks_me)
         VALUES (?, NULL, ?, ?, ?, 'none', 0, ?, 1)`,
        input.personId,
        person.handle,
        person.name,
        person.avatar_url,
        ctx.now,
      );
    }
  }
  const contact = contactOf(ctx.db, input.personId);
  if (!contact || contact.relation === "none") return null;
  setRelation(ctx, input.personId, "none");
  return null;
};

const peerProfile = (ctx: OwnerContext, raw: unknown): null => {
  const input = raw as { person: SocialPerson & { status?: string; showActive?: boolean; activeAt?: number; awayAt?: number } };
  const contact = contactOf(ctx.db, input.person.id);
  if (!contact) return null;
  ctx.db.run(
    `UPDATE social_contacts SET handle = ?, name = ?, avatar_url = ?, status = coalesce(?, status), show_active = coalesce(?, show_active),
       active_at = MAX(active_at, ?), away_at = MAX(away_at, ?), updated_at = ? WHERE person_id = ?`,
    input.person.handle,
    input.person.name,
    input.person.avatarUrl,
    input.person.status ?? null,
    input.person.showActive === undefined ? null : input.person.showActive ? 1 : 0,
    input.person.activeAt ?? 0,
    input.person.awayAt ?? 0,
    ctx.now,
    input.person.id,
  );
  return null;
};

const peerForget = (ctx: OwnerContext, raw: unknown): null => {
  const input = raw as { personId: string };
  ctx.db.run("UPDATE social_contacts SET relation = 'none', owner_id = NULL, updated_at = ? WHERE person_id = ? AND blocked = 0", ctx.now, input.personId);
  ctx.db.run("DELETE FROM social_contacts WHERE person_id = ? AND blocked = 0 AND nickname IS NULL", input.personId);
  return null;
};

type PresenceStamp = { personId: string; activeAt: number; awayAt: number; status: string; showActive: boolean };

const presenceStamp = (ctx: Pick<OwnerContext, "db">, me: MeRow): PresenceStamp => {
  const showActive = me.show_active === 1;
  return { personId: me.person_id, activeAt: showActive ? me.presence_sent_at : 0, awayAt: showActive ? me.away_at : 0, status: me.status, showActive };
};

/** Direct conversations carry no presence: friends get it gate to gate, teammates through their team. */
const presenceToHub = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">, me: MeRow, hubId: string): void => {
  if (hubKindOf(hubId) === "dm") return;
  queueOp(ctx, `hub:${hubId}`, "presence", presenceStamp(ctx, me));
};

/**
 * Presence leaves this gate when it changes (online, or stepped away) and once per keep-alive while online, never per heartbeat.
 * Idle turning into offline needs no message: readers age an away stamp themselves.
 */
export const publishPresence = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">, force = false): void => {
  const me = readMe(ctx.db);
  if (!me) return;
  const activeAt = readPresence(ctx.db)?.activeAt ?? 0;
  const online = ctx.now - activeAt < ONLINE_MS;
  const due = online ? me.presence_state !== "online" || activeAt - me.presence_sent_at >= PRESENCE_KEEPALIVE_MS : me.presence_state === "online";
  if (!force && !due) return;
  const awayAt = online ? me.away_at : Math.max(ctx.now, me.away_at, activeAt + 1);
  ctx.db.run("UPDATE social_me SET presence_sent_at = ?, presence_state = ?, away_at = ? WHERE id = 1", activeAt, online ? "online" : "away", awayAt);
  if (online) ctx.jobs.schedule(PRESENCE_DECAY_JOB, activeAt + ONLINE_MS, {}, { id: `${PRESENCE_DECAY_JOB}:${activeAt}` });
  const sent = readMe(ctx.db)!;
  const stamp = presenceStamp(ctx, sent);
  for (const hubId of myHubIds(ctx.db)) {
    if (hubKindOf(hubId) !== "dm") queueOp(ctx, `hub:${hubId}`, "presence", stamp);
  }
  const person = { id: me.person_id, handle: me.handle, name: me.name, avatarUrl: me.picture_url, status: me.status, showActive: stamp.showActive, activeAt: stamp.activeAt, awayAt: stamp.awayAt };
  for (const friend of ctx.db.all<{ owner_id: string }>("SELECT owner_id FROM social_contacts WHERE relation = 'friend' AND blocked = 0 AND owner_id IS NOT NULL LIMIT 200")) {
    queueOp(ctx, friend.owner_id, "social.peerProfile", { person });
  }
};

/** Runs at the moment the person would stop counting as online; activity since then moves it along instead. */
const presenceDecay = (ctx: OwnerContext): void => {
  const me = readMe(ctx.db);
  if (!me || me.presence_state !== "online") return;
  const activeAt = readPresence(ctx.db)?.activeAt ?? 0;
  if (ctx.now - activeAt < ONLINE_MS) {
    ctx.jobs.schedule(PRESENCE_DECAY_JOB, activeAt + ONLINE_MS, {}, { id: `${PRESENCE_DECAY_JOB}:${activeAt}` });
    if (activeAt - me.presence_sent_at >= PRESENCE_KEEPALIVE_MS) publishPresence(ctx);
    return;
  }
  publishPresence(ctx);
};

presenceActiveHooks.push((ctx) => publishPresence(ctx));

export const socialPeerInternals = {
  "social.peerRequest": peerRequest,
  "social.peerAccepted": peerAccepted,
  "social.peerDropped": peerDropped,
  "social.peerProfile": peerProfile,
  "social.peerForget": peerForget,
  "social.peerIsFriend": (ctx: OwnerContext, raw: unknown): { friend: boolean } => {
    const contact = contactOf(ctx.db, (raw as { personId: string }).personId);
    return { friend: contact?.relation === "friend" && !contact.blocked };
  },
};

/** After leaving a team, direct conversations with people who were only teammates stop accepting sends. */
const recheckDms = async (ctx: OwnerContext): Promise<void> => {
  const rows = ctx.db.all<{ conversation_id: string; peer_id: string }>(
    `SELECT i.conversation_id, i.peer_id FROM social_inbox i LEFT JOIN social_contacts c ON c.person_id = i.peer_id
     WHERE i.kind = 'dm' AND i.can_send = 1 AND i.peer_id IS NOT NULL AND (c.relation IS NULL OR c.relation <> 'friend') LIMIT 200`,
  );
  for (const row of rows) {
    if (await teammateConfirmed(ctx, row.peer_id)) continue;
    ctx.db.run("UPDATE social_inbox SET can_send = 0 WHERE conversation_id = ?", row.conversation_id);
    ctx.db.run("UPDATE social_people SET teammate = 0 WHERE person_id = ?", row.peer_id);
  }
};

export const socialOpsJob = {
  [PEER_OPS_JOB]: { run: runOps, maxAttempts: 1_000 },
  [DM_RECHECK_JOB]: { run: recheckDms, maxAttempts: 5 },
  [PRESENCE_DECAY_JOB]: { run: presenceDecay, maxAttempts: 3 },
};
export const SOCIAL_HUB_OPS_JOB = HUB_OPS_JOB;
export const conversationRef = (db: OwnerDbReader, conversationId: string): { hubId: string; channelId: string; row: InboxRow | null } => {
  const parsed = parseConversationId(conversationId);
  if (!parsed) throw new RpcError("NOT_FOUND", "That conversation doesn't exist.");
  return { ...parsed, row: db.one<InboxRow>("SELECT * FROM social_inbox WHERE conversation_id = ?", conversationId) };
};

const knownConversation = (db: OwnerDbReader, conversationId: string): { hubId: string; channelId: string; row: InboxRow } => {
  const ref = conversationRef(db, conversationId);
  if (!ref.row) throw new RpcError("NOT_FOUND", "That conversation isn't in your Messages.");
  return { ...ref, row: ref.row };
};

/** A conversation the delivery hasn't brought yet (just added, just created elsewhere) is fetched from its hub once. */
const knownOrFetched = async (ctx: OwnerContext, conversationId: string): Promise<{ hubId: string; channelId: string; row: InboxRow }> => {
  const ref = conversationRef(ctx.db, conversationId);
  if (ref.row) return { ...ref, row: ref.row };
  const me = readMe(ctx.db);
  if (!me || !parseConversationId(conversationId)) throw new RpcError("NOT_FOUND", "That conversation isn't in your Messages.");
  const summary = await hubStub(ctx.env, ref.hubId).summary({ personId: me.person_id }).catch(() => null);
  if (summary?.ok && summary.value.me?.state === "active") adoptSummary(ctx, me, summary.value);
  return knownConversation(ctx.db, conversationId);
};

const trimCache = (db: OwnerDb, conversationId: string): void => {
  db.run(
    `DELETE FROM social_messages WHERE conversation_id = ?1 AND seq <= (
       SELECT seq FROM social_messages WHERE conversation_id = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)`,
    conversationId,
    SOCIAL_LIMITS.liveWindowMessages,
  );
};

const storeMessages = (db: OwnerDb, conversationId: string, messages: HubMessage[], replace = false): void => {
  if (messages.length === 0 && !replace) return;
  scoped(db, conversationId, () => {
    if (replace) {
      const newest = messages.reduce((max, message) => Math.max(max, message.seq), 0);
      if (messages.length) db.run("DELETE FROM social_messages WHERE conversation_id = ? AND seq <= ?", conversationId, newest);
      else db.run("DELETE FROM social_messages WHERE conversation_id = ?", conversationId);
    }
    const floor = db.one<{ seq: number }>(
      "SELECT seq FROM social_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?",
      conversationId,
      SOCIAL_LIMITS.liveWindowMessages - 1,
    )?.seq;
    for (const message of messages) {
      if (floor !== undefined && message.seq < floor) {
        db.run("UPDATE social_messages SET json = ?, author_id = ? WHERE conversation_id = ? AND seq = ?", JSON.stringify(message), message.authorId, conversationId, message.seq);
        db.run(
          "INSERT INTO social_changed (conversation_id, seq, json, at) VALUES (?, ?, ?, ?) ON CONFLICT (conversation_id, seq) DO UPDATE SET json = excluded.json, at = excluded.at",
          conversationId,
          message.seq,
          JSON.stringify(message),
          Date.now(),
        );
        db.run(
          "DELETE FROM social_changed WHERE conversation_id = ? AND seq NOT IN (SELECT seq FROM social_changed WHERE conversation_id = ? ORDER BY at DESC LIMIT ?)",
          conversationId,
          conversationId,
          CHANGED_KEPT,
        );
        continue;
      }
      db.run(
        `INSERT INTO social_messages (conversation_id, seq, author_id, json) VALUES (?, ?, ?, ?)
         ON CONFLICT (conversation_id, seq) DO UPDATE SET json = excluded.json, author_id = excluded.author_id`,
        conversationId,
        message.seq,
        message.authorId,
        JSON.stringify(message),
      );
    }
    trimCache(db, conversationId);
  });
};

const storePeople = (db: OwnerDb, people: HubPerson[], teammate: boolean, now: number): void => {
  for (const person of people) {
    db.run(
      `INSERT INTO social_people (person_id, handle, name, avatar_url, active_at, status, show_active, teammate, updated_at, away_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET handle = excluded.handle, name = excluded.name, avatar_url = excluded.avatar_url,
         active_at = CASE WHEN excluded.show_active = 1 THEN MAX(social_people.active_at, excluded.active_at) ELSE 0 END,
         away_at = MAX(social_people.away_at, excluded.away_at),
         status = excluded.status, show_active = excluded.show_active,
         teammate = MAX(social_people.teammate, excluded.teammate), updated_at = excluded.updated_at`,
      person.id,
      person.handle,
      person.name,
      person.avatarUrl,
      person.activeAt ?? 0,
      person.status ?? "",
      person.showActive === false ? 0 : person.activeAt !== undefined ? 1 : 0,
      teammate ? 1 : 0,
      now,
      person.awayAt ?? 0,
    );
  }
};

const focusedHere = (db: OwnerDbReader, conversationId: string, now: number): boolean =>
  db.one("SELECT 1 AS x FROM social_focus WHERE conversation_id = ? AND at > ?", conversationId, now - FOCUS_ACTIVE_MS) !== null;

type ApplyResult = { pushes: SocialPushInput[] };

const upsertConversation = (
  ctx: Pick<OwnerContext, "db" | "now">,
  me: MeRow,
  summary: HubSummary,
  channel: HubSummary["channels"][number],
  delivered: HubMessage[],
  people: Map<string, SocialPerson>,
): SocialPushInput | null => {
  const { db, now } = ctx;
  const kind = summary.kind === "community" ? "channel" : summary.kind;
  const conversationId = conversationIdOf(summary.hubId, channel.id);
  const prev = db.one<InboxRow>("SELECT * FROM social_inbox WHERE conversation_id = ?", conversationId);
  const peerId = summary.kind === "dm" ? (summary.peerIds.find((id) => id !== me.person_id) ?? null) : null;
  const contact = peerId ? contactOf(db, peerId) : null;
  const active = summary.me?.state === "active" && !summary.deleted;
  const canSend =
    active &&
    summary.open &&
    (summary.kind !== "dm" || (contact !== null && !contact.blocked && (contact.relation === "friend" || hasTeammate(db, peerId!))));
  const blocked = blockedIds(db);
  const prevSeq = prev?.last_seq ?? 0;
  const readSeq = prev?.last_read_seq ?? 0;
  const fresh = delivered.filter((message) => message.seq > prevSeq && message.channelId === channel.id);
  const others = fresh.filter((message) => message.authorId && message.authorId !== me.person_id && !blocked.has(message.authorId) && !message.system);
  const fullChannel = kind !== "channel" || delivered.some((message) => message.channelId === channel.id);
  const ownNewest = fresh.filter((message) => message.authorId === me.person_id).at(-1)?.seq ?? 0;
  let unread = prev?.unread ?? 0;
  if (channel.lastSeq > prevSeq) unread += fullChannel ? others.length : unreadBetween(Math.max(prevSeq, readSeq), channel.lastSeq, channel.recent, me.person_id, blocked);
  let lastRead = Math.max(readSeq, ownNewest);
  if (ownNewest >= channel.lastSeq) unread = 0;
  if (lastRead >= channel.lastSeq) unread = 0;
  const mentioned = (prev?.mentioned ?? 0) === 1 || others.some((message) => message.mentions.includes(me.person_id));
  if (!prev && kind === "channel") lastRead = Math.max(lastRead, channel.lastSeq), (unread = 0);
  const title = summary.kind === "community" ? channel.name : summary.kind === "dm" ? (people.get(peerId ?? "")?.name ?? prev?.title ?? "") : summary.title;
  const callJson = "call" in channel ? JSON.stringify((channel as { call?: unknown }).call ?? null) : (prev?.call_json ?? null);
  const lastJson = channel.last ? JSON.stringify(channel.last) : null;
  const unchanged =
    prev !== null &&
    prev.title === title &&
    prev.avatar_url === summary.pictureUrl &&
    prev.peer_id === peerId &&
    prev.member_count === summary.memberCount &&
    prev.last_seq >= channel.lastSeq &&
    prev.last_json === lastJson &&
    prev.last_read_seq === lastRead &&
    prev.unread === unread &&
    prev.mentioned === (mentioned ? 1 : 0) &&
    prev.can_send === (canSend ? 1 : 0) &&
    prev.sort_at >= channel.lastAt &&
    prev.private === (channel.private ? 1 : 0) &&
    prev.topic === (channel.topic ?? "") &&
    prev.general === (channel.general ? 1 : 0) &&
    prev.call_json === callJson;
  if (!unchanged) db.run(
    `INSERT INTO social_inbox (conversation_id, hub_id, channel_id, kind, title, avatar_url, peer_id, community_id, member_count,
       last_seq, last_json, last_read_seq, unread, mentioned, can_send, sort_at, private, topic, general, call_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (conversation_id) DO UPDATE SET title = excluded.title, avatar_url = excluded.avatar_url, peer_id = excluded.peer_id,
       member_count = excluded.member_count, last_seq = MAX(social_inbox.last_seq, excluded.last_seq), last_json = excluded.last_json,
       last_read_seq = excluded.last_read_seq, unread = excluded.unread, mentioned = excluded.mentioned, can_send = excluded.can_send,
       sort_at = MAX(social_inbox.sort_at, excluded.sort_at), private = excluded.private, topic = excluded.topic, general = excluded.general,
       call_json = excluded.call_json`,
    conversationId,
    summary.hubId,
    channel.id,
    kind,
    title,
    summary.pictureUrl,
    peerId,
    summary.kind === "community" ? summary.hubId : null,
    summary.memberCount,
    channel.lastSeq,
    lastJson,
    lastRead,
    unread,
    mentioned ? 1 : 0,
    canSend ? 1 : 0,
    channel.lastAt,
    channel.private ? 1 : 0,
    channel.topic ?? "",
    channel.general ? 1 : 0,
    callJson,
    now,
  );
  if (peerId && summary.kind === "dm" && contact && contact.dm_hub !== summary.hubId) db.run("UPDATE social_contacts SET dm_hub = ? WHERE person_id = ?", summary.hubId, peerId);
  // A call here that nobody answered, placed by someone else (not blocked): it pushes "Missed call" like a message would.
  const missed =
    kind === "channel"
      ? undefined
      : fresh
          .filter((message) => {
            const event = message.system;
            return event?.event === "call_ended" && event.durationMs === 0 && !!event.startedBy && event.startedBy !== me.person_id && !blocked.has(event.startedBy);
          })
          .at(-1);
  const newestMessage = others.at(-1);
  const newest = missed && (!newestMessage || missed.seq > newestMessage.seq) ? missed : newestMessage;
  if (!newest || !prev || focusedHere(db, conversationId, now)) return null;
  const own = prev.notify === "all" && prev.community_id ? communityNotify(db, prev.community_id) : prev.notify;
  const notify = stricterNotify(own, me.notify ?? "all");
  const mentionsMe = others.some((message) => message.mentions.includes(me.person_id));
  // "All messages" means every message (a Team channel's follows its Team); "Only @mentions" a mention, or a missed call.
  if (notify === "none" || (notify === "mentions" && !mentionsMe && newest !== missed)) return null;
  const pushedAuthor = newest === missed && missed.system?.event === "call_ended" ? (missed.system.startedBy ?? "") : (newest.authorId ?? "");
  const name = people.get(pushedAuthor)?.name;
  const author: SocialPushPart = name ? { text: name } : { key: "someone", args: {} };
  const authorText = renderSocialPush(author);
  const titlePart: SocialPushPart =
    kind === "dm"
      ? author
      : kind === "group"
        ? title
          ? { key: "groupTitle", args: { name: authorText, group: title } }
          : { key: "groupUntitled", args: { name: authorText } }
        : { key: "channelTitle", args: { name: authorText, team: summary.title, channel: channel.name } };
  const files = newest.attachments;
  const bodyPart: SocialPushPart = newest === missed
    ? { key: "missedCall", args: {} }
    : newest.text
    ? { text: newest.text.replace(/\s+/gu, " ").slice(0, 180) }
    : files.length > 1
      ? { key: "attachments", args: { count: String(files.length) } }
      : files.length === 1
        ? files[0]!.contentType.startsWith("image/")
          ? { key: "photo", args: {} }
          : files[0]!.name
            ? { text: files[0]!.name.slice(0, 180) }
            : { key: "attachment", args: {} }
        : { key: "newMessage", args: {} };
  return { conversationId, seq: newest.seq, title: renderSocialPush(titlePart), body: renderSocialPush(bodyPart), titlePart, bodyPart };
};

/** Teammates as this gate last saw them: filled from member pages, joins and the hubs' answers; cleared on leaves, kicks and deletions. */
const hasTeammate = (db: OwnerDbReader, personId: string): boolean =>
  db.one("SELECT 1 AS x FROM social_teammates WHERE person_id = ? LIMIT 1", personId) !== null;

const noteTeammates = (db: OwnerDb, communityId: string, personIds: string[]): void => {
  for (const personId of personIds) db.run("INSERT OR IGNORE INTO social_teammates (person_id, community_id) VALUES (?, ?)", personId, communityId);
};

const dropTeammates = (db: OwnerDb, communityId: string, personIds?: string[]): void => {
  if (!personIds) db.run("DELETE FROM social_teammates WHERE community_id = ?", communityId);
  else for (const personId of personIds) db.run("DELETE FROM social_teammates WHERE person_id = ? AND community_id = ?", personId, communityId);
};

export const applySummary = (
  ctx: Pick<OwnerContext, "db" | "now" | "jobs">,
  me: MeRow,
  summary: HubSummary,
  messages: HubMessage[],
  people: HubPerson[],
  options: { replaceChannel?: string } = {},
): ApplyResult => {
  const { db, now } = ctx;
  const community = summary.kind === "community";
  storePeople(db, people, community, now);
  const peopleById = new Map<string, SocialPerson>(people.map((person) => [person.id, person]));
  const gone = summary.deleted || !summary.me || (community && summary.me.state !== "active");
  if (community) {
    if (gone) {
      for (const row of db.all<{ conversation_id: string }>("SELECT conversation_id FROM social_inbox WHERE hub_id = ?", summary.hubId)) {
        scoped(db, row.conversation_id, () => {
          db.run("DELETE FROM social_messages WHERE conversation_id = ?", row.conversation_id);
          db.run("DELETE FROM social_changed WHERE conversation_id = ?", row.conversation_id);
        });
      }
      db.run("DELETE FROM social_inbox WHERE hub_id = ?", summary.hubId);
      db.run("DELETE FROM social_communities WHERE community_id = ?", summary.hubId);
      dropTeammates(db, summary.hubId);
      ctx.jobs.schedule(DM_RECHECK_JOB, now, {}, { id: DM_RECHECK_JOB });
      return { pushes: [] };
    }
    for (const message of messages) {
      const event = message.system;
      if (!event) continue;
      if (event.event === "joined" || event.event === "created") noteTeammates(db, summary.hubId, [event.actorId].filter((id) => id !== me.person_id));
      else if (event.event === "added") noteTeammates(db, summary.hubId, event.targetIds.filter((id) => id !== me.person_id));
      else if (event.event === "left") dropTeammates(db, summary.hubId, [event.actorId]);
      else if (event.event === "removed") dropTeammates(db, summary.hubId, [event.targetId]);
    }
    db.run(
      `INSERT INTO social_communities (community_id, name, icon_url, member_count, role, joined_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (community_id) DO UPDATE SET name = excluded.name, icon_url = excluded.icon_url,
         member_count = excluded.member_count, role = excluded.role`,
      summary.hubId,
      summary.title,
      summary.pictureUrl,
      summary.memberCount,
      summary.me!.role,
      summary.me!.joinedAt,
    );
    const keep = new Set(summary.channels.map((channel) => conversationIdOf(summary.hubId, channel.id)));
    for (const row of db.all<{ conversation_id: string }>("SELECT conversation_id FROM social_inbox WHERE hub_id = ?", summary.hubId)) {
      if (keep.has(row.conversation_id)) continue;
      scoped(db, row.conversation_id, () => {
          db.run("DELETE FROM social_messages WHERE conversation_id = ?", row.conversation_id);
          db.run("DELETE FROM social_changed WHERE conversation_id = ?", row.conversation_id);
        });
      db.run("DELETE FROM social_inbox WHERE conversation_id = ?", row.conversation_id);
    }
  }
  if (!db.one("SELECT 1 AS x FROM social_inbox WHERE hub_id = ? LIMIT 1", summary.hubId) && !gone) presenceToHub(ctx, me, summary.hubId);
  const pushes: SocialPushInput[] = [];
  for (const channel of summary.channels) {
    const conversationId = conversationIdOf(summary.hubId, channel.id);
    const own = messages.filter((message) => message.channelId === channel.id);
    const push = upsertConversation(ctx, me, summary, channel, own, peopleById);
    if (push) pushes.push(push);
    storeMessages(db, conversationId, own, options.replaceChannel === channel.id);
    for (const message of own) {
      if (!message.authorId) continue;
      db.run(
        "DELETE FROM social_activity WHERE conversation_id = ? AND person_id = ? AND (kind = 'typing' OR ? = 'stella')",
        conversationId,
        message.authorId,
        message.via ?? "",
      );
    }
  }
  return { pushes };
};

export const hubDeliver = (ctx: OwnerContext, raw: unknown): { gone?: boolean; ack: number } => {
  const delivery = raw as HubDelivery;
  const me = readMe(ctx.db);
  const state = readOwnerState(ctx.db);
  if (!me || me.person_id !== delivery.personId || state.closed || state.purge?.mode === "delete") return { gone: true, ack: delivery.rev };
  const { pushes } = applySummary(ctx, me, delivery.summary, delivery.messages, delivery.people);
  for (const push of pushes) {
    if (push.bodyPart && "key" in push.bodyPart && push.bodyPart.key === "missedCall" && !billingSubscriber(ctx)) continue;
    for (const hook of socialPushHooks) hook(ctx, push);
  }
  return { ack: delivery.rev };
};

/** A channel's newest seq and preview for a member who doesn't have it open: moves the unread count and the list row, nothing else. */
export const hubHead = (ctx: OwnerContext, raw: unknown): { pull?: boolean } | null => {
  const input = raw as { hubId: string; channelId: string; personId: string; lastSeq: number; lastAt: number; last: SocialMessagePreview | null; recent?: HubRecent };
  const me = readMe(ctx.db);
  if (!me || me.person_id !== input.personId) return { pull: true };
  const conversationId = conversationIdOf(input.hubId, input.channelId);
  const row = ctx.db.one<{ last_seq: number; last_read_seq: number; unread: number; last_json: string | null; notify: SocialNotify; community_id: string | null; title: string }>(
    "SELECT last_seq, last_read_seq, unread, last_json, notify, community_id, title FROM social_inbox WHERE conversation_id = ?",
    conversationId,
  );
  if (!row) return { pull: true };
  const lastJson = input.last ? JSON.stringify(input.last) : null;
  if (input.lastSeq < row.last_seq || (input.lastSeq === row.last_seq && lastJson === row.last_json)) return null;
  const unread = row.unread + unreadBetween(Math.max(row.last_seq, row.last_read_seq), input.lastSeq, input.recent, me.person_id, blockedIds(ctx.db));
  ctx.db.run(
    "UPDATE social_inbox SET last_seq = ?, last_json = ?, unread = ?, sort_at = MAX(sort_at, ?) WHERE conversation_id = ?",
    input.lastSeq,
    lastJson,
    unread,
    input.lastAt,
    conversationId,
  );
  const push = headPush(ctx, me, conversationId, row, input.lastSeq, input.last);
  if (push) for (const hook of socialPushHooks) hook(ctx, push);
  return null;
};

/**
 * A channel the viewer doesn't have open only gets its head (newest message's preview); where the channel (or its Team) is
 * set to "All messages", that newest message pushes. Mentions come with the message itself (upsertConversation).
 */
const headPush = (
  ctx: OwnerContext,
  me: MeRow,
  conversationId: string,
  row: { last_seq: number; last_read_seq: number; notify: SocialNotify; community_id: string | null; title: string },
  lastSeq: number,
  last: SocialMessagePreview | null,
): SocialPushInput | null => {
  if (!last || last.system || !last.authorId || last.authorId === me.person_id || last.seq !== lastSeq) return null;
  if (lastSeq <= Math.max(row.last_seq, row.last_read_seq)) return null;
  if (blockedIds(ctx.db).has(last.authorId) || focusedHere(ctx.db, conversationId, ctx.now)) return null;
  const own = row.notify === "all" && row.community_id ? communityNotify(ctx.db, row.community_id) : row.notify;
  if (stricterNotify(own, me.notify ?? "all") !== "all") return null;
  const team = row.community_id ? (ctx.db.one<{ name: string }>("SELECT name FROM social_communities WHERE community_id = ?", row.community_id)?.name ?? "") : "";
  const author: SocialPushPart = last.authorName ? { text: last.authorName } : { key: "someone", args: {} };
  const titlePart: SocialPushPart = { key: "channelTitle", args: { name: renderSocialPush(author), team, channel: row.title } };
  const files = last.attachments;
  const bodyPart: SocialPushPart = files
    ? files.count > 1
      ? { key: "attachments", args: { count: String(files.count) } }
      : files.image
        ? { key: "photo", args: {} }
        : files.name
          ? { text: files.name.slice(0, 180) }
          : { key: "attachment", args: {} }
    : last.text
      ? { text: last.text.replace(/\s+/gu, " ").slice(0, 180) }
      : { key: "newMessage", args: {} };
  return { conversationId, seq: lastSeq, title: renderSocialPush(titlePart), body: renderSocialPush(bodyPart), titlePart, bodyPart };
};

export const hubActivity = (ctx: OwnerContext, raw: unknown): null => {
  const input = raw as { hubId: string; channelId: string; personId: string; activity: HubActivity[] };
  const me = readMe(ctx.db);
  if (!me || me.person_id !== input.personId) return null;
  const conversationId = conversationIdOf(input.hubId, input.channelId);
  ctx.db.run("DELETE FROM social_activity WHERE conversation_id = ?", conversationId);
  const blocked = blockedIds(ctx.db);
  for (const entry of input.activity) {
    if (blocked.has(entry.personId)) continue;
    ctx.db.run(
      "INSERT OR REPLACE INTO social_activity (conversation_id, person_id, kind, until) VALUES (?, ?, ?, ?)",
      conversationId,
      entry.personId,
      entry.kind,
      entry.until,
    );
  }
  return null;
};

const loadWindow = async (ctx: OwnerContext, me: MeRow, hubId: string, channelId: string, focusUntil?: number): Promise<void> => {
  const read = await hubValue(
    hubStub(ctx.env, hubId).read({
      personId: me.person_id,
      channelId,
      limit: SOCIAL_LIMITS.liveWindowMessages,
      ...(focusUntil !== undefined ? { focusUntil } : {}),
    }),
  );
  applySummary(ctx, me, read.summary, read.messages, read.people, { replaceChannel: channelId });
  hubActivity(ctx, { hubId, channelId, personId: me.person_id, activity: read.activity });
};

const adoptSummary = (ctx: OwnerContext, me: MeRow, summary: HubSummary): void => {
  applySummary(ctx, me, summary, [], []);
};

const peerIdentity = async (ctx: OwnerContext, personId: string): Promise<HubIdentity> => {
  const target = await resolvePerson(ctx, personId);
  return { ...target.person, ownerId: target.ownerId };
};

const askTeams = async (ctx: OwnerContext, personId: string, communityIds: string[]): Promise<boolean> => {
  const answers = await Promise.all(communityIds.map((id) => hubStub(ctx.env, id).hasMember({ personId }).catch(() => null)));
  communityIds.forEach((id, index) => {
    if (answers[index] === true) noteTeammates(ctx.db, id, [personId]);
    else if (answers[index] === false) dropTeammates(ctx.db, id, [personId]);
  });
  return answers.some((answer) => answer === true);
};

/**
 * Teammates come from the cached set: the teams it names for the person are asked first (usually one), the rest only when
 * those say no. `trustCache` skips even that for a send, where the direct conversation's hub has the final word.
 */
const teammateConfirmed = async (ctx: OwnerContext, personId: string, options: { trustCache?: boolean } = {}): Promise<boolean> => {
  const cached = ctx.db.all<{ community_id: string }>(
    "SELECT t.community_id FROM social_teammates t JOIN social_communities c ON c.community_id = t.community_id WHERE t.person_id = ?",
    personId,
  ).map((row) => row.community_id);
  if (cached.length && options.trustCache) return true;
  if (cached.length && (await askTeams(ctx, personId, cached))) return true;
  const others = ctx.db
    .all<{ community_id: string }>("SELECT community_id FROM social_communities")
    .map((row) => row.community_id)
    .filter((id) => !cached.includes(id))
    .slice(0, SOCIAL_LIMITS.communitiesPerPersonMax);
  return others.length > 0 && (await askTeams(ctx, personId, others));
};

/** A request we sent may already be accepted while their acceptance is still on its way here; their gate is authoritative. */
const acceptedMeanwhile = async (ctx: OwnerContext, contact: ContactRow | null): Promise<boolean> => {
  const me = readMe(ctx.db);
  if (!me || contact?.relation !== "outgoing" || !contact.owner_id) return false;
  const answer = (await peerCall(ctx.env, contact.owner_id, "social.peerIsFriend", { personId: me.person_id }).catch(() => null)) as { friend: boolean } | null;
  if (!answer?.friend) return false;
  becomeFriends(ctx, contact.person_id);
  return true;
};

const reachable = async (ctx: OwnerContext, personId: string): Promise<void> => {
  const contact = contactOf(ctx.db, personId);
  if (contact?.blocked) throw new RpcError("FORBIDDEN", "You blocked this person. Unblock them first.");
  if (contact?.relation === "friend") return;
  if (await teammateConfirmed(ctx, personId)) return;
  if (await acceptedMeanwhile(ctx, contact)) return;
  throw new RpcError("FORBIDDEN", "You can only message friends and people on your teams.");
};

type AddKind = "dm" | "group" | "community" | "channel";

const peerAllows = async (ctx: OwnerContext, me: MeRow, target: HubIdentity, kind: AddKind = "dm"): Promise<boolean> => {
  const answer = (await peerCall(ctx.env, target.ownerId, "social.peerCanAdd", { personId: me.person_id, kind }).catch(() => ({ ok: true }))) as { ok: boolean };
  return answer.ok;
};

/** Being added to a group, team or channel also needs good standing and room under the person's own team cap. */
const peerCanAdd = async (ctx: OwnerContext, raw: unknown): Promise<{ ok: boolean }> => {
  const input = raw as { personId: string; kind?: AddKind };
  const me = readMe(ctx.db);
  if (!me) return { ok: false };
  if (contactOf(ctx.db, input.personId)?.blocked) {
    if (input.kind !== undefined && input.kind !== "dm") return { ok: false };
    // Someone we blocked opens a direct conversation: it opens as usual for them, already hidden from us.
    const hubId = await dmHubId(me.person_id, input.personId);
    return { ok: (await hubStub(ctx.env, hubId).hide({ hubId, personId: me.person_id, on: true }).catch(() => null))?.ok === true };
  }
  if (input.kind === undefined || input.kind === "dm") return { ok: true };
  if (me.standing !== "ok") return { ok: false };
  if (input.kind === "community") {
    const teams = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_communities")?.n ?? 0;
    if (teams >= SOCIAL_LIMITS.communitiesPerPersonMax) return { ok: false };
  }
  return { ok: true };
};

type AddOutcome = { added: HubIdentity[]; notAdded: string[] };

/**
 * Splits people into those who can be added and those who can't, for one reason the adder never learns:
 * they blocked the adder, aren't in good standing, were deleted, or are at their own cap. People the adder
 * can't reach at all (not a friend or teammate) are refused outright, since the adder already knows that.
 */
const addableOf = async (ctx: OwnerContext, me: MeRow, ids: string[], kind: Exclude<AddKind, "dm">, reach: boolean): Promise<AddOutcome> => {
  const outcome: AddOutcome = { added: [], notAdded: [] };
  for (const id of [...new Set(ids)].filter((each) => each !== me.person_id)) {
    const blocksMe = contactOf(ctx.db, id)?.blocks_me === 1;
    if (reach && !blocksMe) await reachable(ctx, id);
    const identity = await peerIdentity(ctx, id).catch(() => null);
    const allowed = identity ? await peerAllows(ctx, me, identity, kind) : false;
    if (identity && allowed && !blocksMe) outcome.added.push(identity);
    else outcome.notAdded.push(id);
  }
  return outcome;
};

export const openDm = async (ctx: OwnerContext, args: Args<"social.openDm">): Promise<Result<"social.openDm">> => {
  const me = requireWriter(ctx);
  if (args.personId === me.person_id) throw new RpcError("BAD_REQUEST", "That's you.");
  const hubId = await dmHubId(me.person_id, args.personId);
  const known = ctx.db.one("SELECT 1 AS x FROM social_inbox WHERE conversation_id = ?", hubId) !== null;
  await reachable(ctx, args.personId);
  const target = await peerIdentity(ctx, args.personId);
  if (!known) {
    limit(ctx, "conversation");
    if (!(await peerAllows(ctx, me, target))) throw new RpcError("FORBIDDEN", "You can only message friends and people on your teams.");
  }
  rememberPerson(ctx, target, target.ownerId);
  const summary = await hubValue(hubStub(ctx.env, hubId).init({ hubId, creator: selfOrThrow(ctx), members: [target] }));
  storePeople(ctx.db, [target], false, ctx.now);
  adoptSummary(ctx, me, summary);
  return { conversationId: hubId };
};

export const createGroup = async (ctx: OwnerContext, args: Args<"social.createGroup">): Promise<Result<"social.createGroup">> => {
  const me = requireUnlimited(ctx);
  const title = oneLineOf(args.title) ?? "";
  if (title.length > SOCIAL_LIMITS.titleMaxChars) throw new RpcError("BAD_REQUEST", `A title is at most ${SOCIAL_LIMITS.titleMaxChars} characters.`);
  if (args.memberIds.length + 1 > SOCIAL_LIMITS.groupMaxMembers) throw new RpcError("BAD_REQUEST", `A group can have at most ${SOCIAL_LIMITS.groupMaxMembers} people.`);
  if (args.memberIds.every((id) => id === me.person_id)) throw new RpcError("BAD_REQUEST", "Add at least one person.");
  const hubId = args.clientId ? `g${await createdId(ctx, "group", args.clientId, 25)}` : newGroupHubId();
  if (!ctx.db.one("SELECT 1 AS x FROM social_inbox WHERE hub_id = ?", hubId)) limit(ctx, "conversation");
  const { added, notAdded } = await addableOf(ctx, me, args.memberIds, "group", true);
  const summary = await hubValue(hubStub(ctx.env, hubId).init({ hubId, creator: selfOrThrow(ctx), members: added, title }));
  storePeople(ctx.db, added, false, ctx.now);
  adoptSummary(ctx, me, summary);
  return { conversationId: hubId, notAdded };
};

export const updateGroup = async (ctx: OwnerContext, args: Args<"social.updateGroup">): Promise<Result<"social.updateGroup">> => {
  const me = requireWriter(ctx);
  const { hubId } = await knownOrFetched(ctx, args.conversationId);
  if (hubKindOf(hubId) !== "group") throw new RpcError("BAD_REQUEST", "Only groups can be renamed here.");
  const title = oneLineOf(args.title);
  if (title !== undefined && title.length > SOCIAL_LIMITS.titleMaxChars) throw new RpcError("BAD_REQUEST", `A title is at most ${SOCIAL_LIMITS.titleMaxChars} characters.`);
  const picture = args.avatarAttachmentId === undefined ? undefined : args.avatarAttachmentId === null ? null : await sealPictureOrThrow(ctx, args.avatarAttachmentId, "group");
  await hubValue(hubStub(ctx.env, hubId).update({ personId: me.person_id, ...(title !== undefined ? { title } : {}), ...(picture !== undefined ? { pictureUrl: picture } : {}) }));
  return { ok: true };
};

export const addMembers = async (ctx: OwnerContext, args: Args<"social.addMembers">): Promise<Result<"social.addMembers">> => {
  const me = requireUnlimited(ctx);
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  if (hubKindOf(hubId) === "community") {
    const { added, notAdded } = await addableOf(ctx, me, args.memberIds, "channel", false);
    if (added.length) await hubValue(hubStub(ctx.env, hubId).addChannelMembers({ personId: me.person_id, channelId, targetIds: added.map((each) => each.id) }));
    return { ok: true, notAdded };
  }
  if (hubKindOf(hubId) !== "group") throw new RpcError("BAD_REQUEST", "People can only be added to groups.");
  const { added, notAdded } = await addableOf(ctx, me, args.memberIds, "group", true);
  if (added.length) await hubValue(hubStub(ctx.env, hubId).addMembers({ personId: me.person_id, members: added }));
  return { ok: true, notAdded };
};

export const removeMember = async (ctx: OwnerContext, args: Args<"social.removeMember">): Promise<Result<"social.removeMember">> => {
  const me = requireWriter(ctx);
  const { hubId } = await knownOrFetched(ctx, args.conversationId);
  await hubValue(hubStub(ctx.env, hubId).removeMember({ personId: me.person_id, targetId: args.personId, ban: false }));
  return { ok: true };
};

export const leave = async (ctx: OwnerContext, args: Args<"social.leave">): Promise<Result<"social.leave">> => {
  const me = requireMe(ctx);
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  if (hubKindOf(hubId) === "community") {
    await hubValue(hubStub(ctx.env, hubId).leaveChannel({ personId: me.person_id, channelId }));
    ctx.db.run("DELETE FROM social_inbox WHERE conversation_id = ?", args.conversationId);
    scoped(ctx.db, args.conversationId, () => {
      ctx.db.run("DELETE FROM social_messages WHERE conversation_id = ?", args.conversationId);
      ctx.db.run("DELETE FROM social_changed WHERE conversation_id = ?", args.conversationId);
    });
    return { ok: true };
  }
  await hubValue(hubStub(ctx.env, hubId).leave({ personId: me.person_id }));
  // DMs can be closed without leaving, so an ordinary can_send change isn't a leave signal.
  ctx.db.run("DELETE FROM messages_stella_asks WHERE conversation_id = ?", args.conversationId);
  ctx.db.run("DELETE FROM messages_stella WHERE conversation_id = ?", args.conversationId);
  ctx.db.run("UPDATE social_inbox SET can_send = 0 WHERE conversation_id = ?", args.conversationId);
  return { ok: true };
};

export const setNotify = (ctx: OwnerContext, args: Args<"social.setNotify">): Result<"social.setNotify"> => {
  requireMe(ctx);
  if (args.communityId) {
    if (!ctx.db.one("SELECT 1 AS x FROM social_communities WHERE community_id = ?", args.communityId)) throw new RpcError("NOT_FOUND", "You aren't on that team.");
    ctx.db.run("UPDATE social_communities SET notify = ? WHERE community_id = ?", args.notify, args.communityId);
  } else if (args.conversationId) {
    if (!ctx.db.one("SELECT 1 AS x FROM social_inbox WHERE conversation_id = ?", args.conversationId)) throw new RpcError("NOT_FOUND", "That conversation isn't in your list.");
    ctx.db.run("UPDATE social_inbox SET notify = ? WHERE conversation_id = ?", args.notify, args.conversationId);
  } else {
    ctx.db.run("UPDATE social_me SET notify = ? WHERE id = 1", args.notify);
  }
  return { ok: true };
};

export const markRead = async (ctx: OwnerContext, args: Args<"social.markRead">): Promise<Result<"social.markRead">> => {
  requireMe(ctx);
  const { row } = await knownOrFetched(ctx, args.conversationId);
  const seq = Math.min(args.seq, row.last_seq);
  ctx.db.run(
    `UPDATE social_inbox SET last_read_seq = MAX(last_read_seq, ?), mentioned = CASE WHEN ? >= last_seq THEN 0 ELSE mentioned END,
       unread = CASE WHEN ? >= last_seq THEN 0 ELSE MAX(0, last_seq - MAX(last_read_seq, ?)) END
     WHERE conversation_id = ?`,
    seq,
    seq,
    seq,
    seq,
    args.conversationId,
  );
  for (const hook of socialReadHooks) hook(ctx, args.conversationId);
  return { ok: true };
};

export const focus = async (ctx: OwnerContext, args: Args<"social.focus">): Promise<Result<"social.focus">> => {
  const me = requireMe(ctx);
  const session = ctx.caller?.sessionId || "stella";
  const previous = ctx.db.one<{ conversation_id: string; at: number; hub_until: number }>("SELECT conversation_id, at, hub_until FROM social_focus WHERE session_id = ?", session);
  if (args.conversationId === null) {
    ctx.db.run("DELETE FROM social_focus WHERE session_id = ?", session);
    // Another of the person's devices may still have it open; the hub holds one focus per person.
    const stillOpen = previous && ctx.db.one("SELECT 1 AS x FROM social_focus WHERE conversation_id = ? AND at > ?", previous.conversation_id, ctx.now - HUB_FOCUS_MS);
    if (previous && !stillOpen) {
      const ref = parseConversationId(previous.conversation_id);
      if (ref) await hubStub(ctx.env, ref.hubId).focus({ personId: me.person_id, channelId: null, until: 0, clearsUntil: ctx.now + HUB_FOCUS_MS }).catch(() => undefined);
    }
    return { ok: true };
  }
  const { hubId, channelId, row } = await knownOrFetched(ctx, args.conversationId);
  const renewing = previous?.conversation_id === args.conversationId && previous.hub_until - ctx.now > HUB_FOCUS_MS - 30_000;
  const focusUntil = renewing ? undefined : ctx.now + HUB_FOCUS_MS;
  ctx.db.run(
    `INSERT INTO social_focus (session_id, conversation_id, at, hub_until) VALUES (?, ?, ?, ?)
     ON CONFLICT (session_id) DO UPDATE SET conversation_id = excluded.conversation_id, at = excluded.at, hub_until = excluded.hub_until`,
    session,
    args.conversationId,
    ctx.now,
    focusUntil ?? previous?.hub_until ?? 0,
  );
  ctx.db.run("DELETE FROM social_focus WHERE at < ?", ctx.now - DAY);
  const newest = ctx.db.one<{ seq: number }>("SELECT MAX(seq) AS seq FROM social_messages WHERE conversation_id = ?", args.conversationId)?.seq ?? 0;
  const visibleLast = parse<SocialMessagePreview | null>(row.last_json, null)?.seq ?? row.last_seq;
  const reload = previous?.conversation_id !== args.conversationId || newest < Math.min(row.last_seq, visibleLast);
  // One round trip: the read carries the focus when both are needed.
  if (reload) await loadWindow(ctx, me, hubId, channelId, focusUntil);
  else if (focusUntil !== undefined) await hubValue(hubStub(ctx.env, hubId).focus({ personId: me.person_id, channelId, until: focusUntil }));
  return { ok: true };
};

export const typing = async (ctx: OwnerContext, args: Args<"social.typing">): Promise<Result<"social.typing">> => {
  const me = requireWriter(ctx);
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  limit(ctx, "typing");
  await hubValue(hubStub(ctx.env, hubId).activity({ personId: me.person_id, channelId, kind: "typing", until: ctx.now + SOCIAL_LIMITS.typingTtlMs }));
  return { ok: true };
};

export const setStellaActivity = async (ctx: OwnerContext, conversationId: string, on: boolean): Promise<void> => {
  const me = readMe(ctx.db);
  const ref = parseConversationId(conversationId);
  if (!me || !ref) return;
  await hubValue(
    hubStub(ctx.env, ref.hubId).activity({ personId: me.person_id, channelId: ref.channelId, kind: "stella", until: on ? Date.now() + STELLA_ACTIVITY_MS : 0 }),
  );
};

export const members = async (ctx: OwnerContext, args: Args<"social.members">): Promise<Result<"social.members">> => {
  const me = requireMe(ctx);
  let hubId: string;
  let channelId: string | undefined;
  if (args.communityId) {
    hubId = args.communityId;
  } else if (args.conversationId) {
    const ref = await knownOrFetched(ctx, args.conversationId);
    hubId = ref.hubId;
    channelId = hubKindOf(hubId) === "community" ? ref.channelId : undefined;
  } else {
    throw new RpcError("BAD_REQUEST", "Pass a conversation or a team.");
  }
  const page = await hubValue(
    hubStub(ctx.env, hubId).members({ personId: me.person_id, ...(channelId ? { channelId } : {}), ...(args.cursor ? { cursor: args.cursor } : {}), limit: args.limit ?? 50 }),
  );
  const community = hubKindOf(hubId) === "community";
  storePeople(ctx.db, page.members, community, ctx.now);
  if (community) noteTeammates(ctx.db, hubId, page.members.map((member) => member.id).filter((id) => id !== me.person_id));
  return {
    members: page.members.map((member) => {
      const contact = contactOf(ctx.db, member.id);
      const visible = community || (contact?.relation === "friend" && !contact.blocked);
      const person = personFrom(
        { person_id: member.id, handle: member.handle, name: member.name, avatar_url: member.avatarUrl, active_at: member.activeAt ?? 0, status: member.status ?? "", show_active: member.activeAt !== undefined ? 1 : 0 },
        visible,
        ctx.now,
      );
      return {
        ...person,
        role: member.role,
        joinedAt: member.joinedAt,
        relation: relationOf(contact, me, member.id),
        canMessage: member.id !== me.person_id && canMessageWith(ctx.db, member.id, contact),
      };
    }),
    cursor: page.cursor,
  };
};

export type SealedAttachment = import("@stella/contracts/backend/social").SocialAttachment & { key: string };

export type SocialSendHooks = {
  seal: (ctx: OwnerContext, input: { hubId: string; attachmentIds: string[]; drivePaths: string[]; clientId: string }) => Promise<SealedAttachment[]>;
  afterSend: (ctx: OwnerContext, input: { hubId: string; channelId: string; seq: number; text: string }) => void;
};

export type SocialToolGuard = (
  ctx: OwnerContext,
  input: { task: string; action: string; conversationId: string | null; drivePaths?: string[]; attachmentIds?: readonly string[] },
) => string | null | Promise<string | null>;

/** Filled in by modules that limit what a task may do (a mention task stays in its own conversation). A returned string refuses the action. */
export const socialToolGuards: SocialToolGuard[] = [];

export const socialToolRefusal = async (
  ctx: OwnerContext,
  task: string | undefined,
  action: string,
  conversationId: string | null,
  files?: { drivePaths: string[]; attachmentIds: readonly string[] },
): Promise<string | null> => {
  if (!task) return null;
  for (const guard of socialToolGuards) {
    const refusal = await guard(ctx, {
      task,
      action,
      conversationId,
      ...(files?.drivePaths.length ? { drivePaths: files.drivePaths } : {}),
      ...(files?.attachmentIds.length ? { attachmentIds: files.attachmentIds } : {}),
    });
    if (refusal) return refusal;
  }
  return null;
};

/** Filled in by the files module (attachments, link previews). */
export const socialSendHooks: Partial<SocialSendHooks> = {};

/** Filled in by the emotes module: `:name:` in a text resolved to pictures (the sender's emotes, then the Team's). */
export const socialEmoteHooks: {
  resolve?: (ctx: OwnerContext, input: { text: string; communityId: string | null }) => Promise<Record<string, string>>;
} = {};

const emotesFor = async (ctx: OwnerContext, hubId: string, text: string): Promise<Record<string, string>> =>
  (await socialEmoteHooks.resolve?.(ctx, { text, communityId: hubKindOf(hubId) === "community" ? hubId : null })) ?? {};

const STELLA_TURN_COOLDOWN_MS = 20_000;

/** One Stella start per conversation per cooldown, so a burst of messages can't start a pile of turns. */
const stellaCooledDown = (ctx: OwnerContext, conversationId: string): boolean => {
  try {
    enforceOwnerRateLimit(ctx.db, ctx.now, `social.stellaTurn:${conversationId}`, { count: 1, windowMs: STELLA_TURN_COOLDOWN_MS }, "Stella was just asked here.");
    return true;
  } catch (error) {
    if (error instanceof RpcError) return false;
    throw error;
  }
};

export const send = async (
  ctx: OwnerContext,
  args: Args<"social.send"> & { drivePaths?: string[]; via?: "stella" },
): Promise<Result<"social.send">> => {
  const me = requireWriter(ctx);
  const { hubId, channelId, row } = await knownOrFetched(ctx, args.conversationId);
  if (!row.can_send) throw new RpcError("FORBIDDEN", "You can't send messages here anymore.");
  if (row.kind === "dm" && row.peer_id) {
    const contact = contactOf(ctx.db, row.peer_id);
    if (contact?.blocked) throw new RpcError("FORBIDDEN", "You blocked this person. Unblock them to send messages.");
    if (contact?.relation !== "friend" && !(await teammateConfirmed(ctx, row.peer_id, { trustCache: true }))) {
      ctx.db.run("UPDATE social_inbox SET can_send = 0 WHERE conversation_id = ?", args.conversationId);
      ctx.db.run("UPDATE social_people SET teammate = 0 WHERE person_id = ?", row.peer_id);
      throw new RpcError("FORBIDDEN", "You can only message friends and people on your teams.");
    }
  }
  const text = args.text;
  if (text.length > SOCIAL_LIMITS.messageMaxChars) throw new RpcError("BAD_REQUEST", `Messages are limited to ${SOCIAL_LIMITS.messageMaxChars} characters.`);
  const attachmentIds = args.attachmentIds ?? [];
  const drivePaths = args.drivePaths ?? [];
  if (attachmentIds.length + drivePaths.length > SOCIAL_LIMITS.attachmentsPerMessage) {
    throw new RpcError("BAD_REQUEST", `A message can carry at most ${SOCIAL_LIMITS.attachmentsPerMessage} files.`);
  }
  if (!text.trim() && attachmentIds.length + drivePaths.length === 0) throw new RpcError("BAD_REQUEST", "A message needs text or a file.");
  limit(ctx, "sendBurst");
  limit(ctx, "send");
  let attachments: SealedAttachment[] = [];
  if (attachmentIds.length + drivePaths.length > 0) {
    if (!socialSendHooks.seal) throw new RpcError("UNAVAILABLE", "Files can't be sent yet.");
    attachments = await socialSendHooks.seal(ctx, { hubId, attachmentIds, drivePaths, clientId: args.clientId });
  }
  const emotes = await emotesFor(ctx, hubId, text);
  const asked = args.via === "stella" || socialStellaHooks.length === 0 ? null : stellaAsked(text);
  const hub = hubStub(ctx.env, hubId);
  let hold: string | null = null;
  if (attachments.length) {
    try {
      hold = holdStorage(ctx, hubId, attachments.reduce((sum, file) => sum + file.bytes, 0));
    } catch (error) {
      if (error instanceof RpcError && error.reason === "social_drive_full") {
        const ack = await hubValue(hub.postReceipt({ personId: me.person_id, channelId, clientId: args.clientId }));
        if (ack) return ack;
      }
      throw error;
    }
  }
  const receipt = await hub.post({
    author: selfOrThrow(ctx),
    ...(Object.keys(emotes).length ? { emotes } : {}),
    channelId,
    clientId: args.clientId,
    text,
    attachments,
    ...(args.replyToSeq !== undefined ? { replyToSeq: args.replyToSeq } : {}),
    ...(args.via ? { via: args.via } : {}),
    ...(asked === "word" ? { askStellaNamed: true } : {}),
  });
  if (hold && (receipt.ok ? receipt.value.storage : receipt.code !== "INTERNAL")) {
    settleStorage(ctx, hold, receipt.ok ? receipt.value.storage : undefined);
  }
  const posted = await hubValue(receipt);
  const message = posted.message;
  const conversationId = args.conversationId;
  storeMessages(ctx.db, conversationId, [message]);
  ctx.db.run(
    `UPDATE social_inbox SET last_seq = MAX(last_seq, ?), last_read_seq = MAX(last_read_seq, ?), unread = 0, mentioned = 0,
       sort_at = MAX(sort_at, ?), last_json = ? WHERE conversation_id = ?`,
    message.seq,
    message.seq,
    message.createdAt,
    JSON.stringify({
      seq: message.seq,
      at: message.createdAt,
      authorId: me.person_id,
      authorName: me.name,
      authorHandle: me.handle,
      text: socialMessagePreviewText({ text, attachments: message.attachments, deleted: false }),
      ...(!text.trim() && message.attachments.length
        ? { attachments: { count: message.attachments.length, image: message.attachments[0]!.contentType.startsWith("image/"), name: message.attachments[0]!.name } }
        : {}),
      ...(Object.keys(message.emotes ?? {}).length ? { emotes: message.emotes } : {}),
    } satisfies SocialMessagePreview),
    conversationId,
  );
  if (!posted.repeated) {
    socialSendHooks.afterSend?.(ctx, { hubId, channelId, seq: message.seq, text });
    if (args.via === "stella") {
      ctx.db.run("DELETE FROM social_activity WHERE conversation_id = ? AND person_id = ? AND kind = 'stella'", conversationId, me.person_id);
      ctx.db.run("UPDATE social_inbox SET stella_notice = NULL WHERE conversation_id = ? AND stella_notice IS NOT NULL", conversationId);
    } else if (asked && !(asked === "word" && posted.stellaNamed !== false) && stellaCooledDown(ctx, conversationId)) {
      console.log(JSON.stringify({ event: "social_stella_asked", conversationId, seq: message.seq, asked }));
      const ownerGeneration = readOwnerState(ctx.db).generation;
      const originDeviceId = args.deviceId?.trim();
      const mention: StellaMention = {
        conversationId,
        seq: message.seq,
        title: conversationView(ctx.db, row, me, ctx.now).title,
        kind: row.kind,
        text,
        ownerGeneration,
        ...(originDeviceId ? { originDeviceId } : {}),
      };
      for (const hook of socialStellaHooks) {
        try {
          await hook(ctx, mention);
        } catch (error) {
          console.error(JSON.stringify({ event: "social_stella_hook_failed", ...messageFailure(error) }));
        }
      }
    }
  }
  return { id: message.id, seq: message.seq, createdAt: message.createdAt };
};

export const editMessage = async (ctx: OwnerContext, args: Args<"social.edit">): Promise<Result<"social.edit">> => {
  const me = requireWriter(ctx);
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  const emotes = await emotesFor(ctx, hubId, args.text);
  await hubValue(hubStub(ctx.env, hubId).edit({ personId: me.person_id, channelId, seq: args.seq, text: args.text, emotes }));
  return { ok: true };
};

export const deleteMessage = async (ctx: OwnerContext, args: Args<"social.delete">, moderator = false): Promise<Result<"social.delete">> => {
  const me = moderator ? requireWriter(ctx) : requireMe(ctx);
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  await hubValue(hubStub(ctx.env, hubId).remove({ personId: me.person_id, channelId, seq: args.seq, moderator }));
  return { ok: true };
};

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const isReaction = (emoji: string): boolean => {
  if (/^:[a-z0-9_]{2,32}:$/u.test(emoji) || /^emote:[a-z2-7]{26}$/u.test(emoji)) return true;
  if (emoji.length > 32 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(emoji)) return false;
  return [...GRAPHEMES.segment(emoji)].length === 1;
};

export const react = async (ctx: OwnerContext, args: Args<"social.react">): Promise<Result<"social.react">> => {
  const me = requireWriter(ctx);
  if (!isReaction(args.emoji)) throw new RpcError("BAD_REQUEST", "That isn't a reaction.");
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  // `:name:` is the reactor's own emote (theirs, then this Team's), keyed by its picture so a same-named emote of
  // someone else's is a different chip; joining or leaving a chip sends the chip's key.
  const name = args.on ? /^:([a-z0-9_]{2,32}):$/u.exec(args.emoji)?.[1] : undefined;
  const url = name ? (await emotesFor(ctx, hubId, args.emoji))[name] : undefined;
  const pictureId = url ? pictureIdOfUrl(url) : null;
  if (name && !pictureId) throw new RpcError("BAD_REQUEST", "That emote isn't available here.");
  const emote = name && url && pictureId ? { key: `emote:${pictureId}`, name, url } : undefined;
  await hubValue(hubStub(ctx.env, hubId).react({ personId: me.person_id, channelId, seq: args.seq, emoji: args.emoji, on: args.on, ...(emote ? { emote } : {}) }));
  return { ok: true };
};

export const history = async (ctx: OwnerContext, args: Args<"social.history">): Promise<Result<"social.history">> => {
  const me = requireMe(ctx);
  const { hubId, channelId } = conversationRef(ctx.db, args.conversationId);
  const read = await hubValue(
    hubStub(ctx.env, hubId).read({
      personId: me.person_id,
      channelId,
      ...(args.beforeSeq !== undefined ? { beforeSeq: args.beforeSeq } : {}),
      ...(args.afterSeq !== undefined ? { afterSeq: args.afterSeq } : {}),
      ...(args.aroundSeq !== undefined ? { aroundSeq: args.aroundSeq } : {}),
      limit: args.limit ?? 50,
    }),
  );
  const community = hubKindOf(hubId) === "community";
  storePeople(ctx.db, read.people, community, ctx.now);
  const blocked = blockedIds(ctx.db);
  const visible = read.messages.filter((message) => !(message.authorId && blocked.has(message.authorId)));
  return {
    messages: visible.map((message) => messageView(message, me)),
    people: peopleMap(ctx.db, read.people.map((person) => person.id), ctx.now),
    hasOlder: read.hasOlder,
    hasNewer: read.hasNewer,
  };
};
const channelName = (value: string): string => {
  const name = normalizeSocialChannelName(value);
  if (!SOCIAL_CHANNEL_NAME_PATTERN.test(name)) {
    throw new RpcError("BAD_REQUEST", "A channel name is 1–32 letters or numbers, with - or _ between words, starting with a letter or number.");
  }
  return name;
};

const teamName = (value: string): string => {
  const name = oneLine(value);
  if (!name || name.length > SOCIAL_LIMITS.titleMaxChars) throw new RpcError("BAD_REQUEST", `A team name is 1–${SOCIAL_LIMITS.titleMaxChars} characters.`);
  return name;
};

const topicOf = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const topic = oneLine(value);
  if (topic.length > SOCIAL_LIMITS.channelTopicMaxChars) throw new RpcError("BAD_REQUEST", `A topic is at most ${SOCIAL_LIMITS.channelTopicMaxChars} characters.`);
  return topic;
};

const refreshHub = async (ctx: OwnerContext, me: MeRow, hubId: string): Promise<void> => {
  adoptSummary(ctx, me, await hubValue(hubStub(ctx.env, hubId).summary({ personId: me.person_id })));
};

/** The id a creating call with this clientId always gets, so a retry finds what the first attempt made. */
const createdId = async (ctx: OwnerContext, what: string, clientId: string, length: number): Promise<string> =>
  await base32OfDigest(`social-create:${what}:${ctx.ownerId}:${clientId}`, length);

export const createCommunity = async (ctx: OwnerContext, args: Args<"social.createCommunity">): Promise<Result<"social.createCommunity">> => {
  const me = requireUnlimited(ctx);
  const name = teamName(args.name);
  const count = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_communities")?.n ?? 0;
  if (count >= SOCIAL_LIMITS.communitiesPerPersonMax) throw new RpcError("CONFLICT", `You can be on at most ${SOCIAL_LIMITS.communitiesPerPersonMax} teams.`);
  const hubId = args.clientId ? `c${await createdId(ctx, "community", args.clientId, 25)}` : newCommunityHubId();
  if (!ctx.db.one("SELECT 1 AS x FROM social_communities WHERE community_id = ?", hubId)) limit(ctx, "conversation");
  const summary = await hubValue(hubStub(ctx.env, hubId).init({ hubId, creator: selfOrThrow(ctx), members: [], title: name, generalName: "general" }));
  adoptSummary(ctx, me, summary);
  const general = summary.channels.find((channel) => channel.general) ?? summary.channels[0]!;
  return { communityId: hubId, conversationId: conversationIdOf(hubId, general.id) };
};

const communityOf = (db: OwnerDbReader, communityId: string): CommunityRow => {
  const row = db.one<CommunityRow>("SELECT * FROM social_communities WHERE community_id = ?", communityId);
  if (!row) throw new RpcError("NOT_FOUND", "You're not on that team.");
  return row;
};

export const updateCommunity = async (ctx: OwnerContext, args: Args<"social.updateCommunity">): Promise<Result<"social.updateCommunity">> => {
  const me = requireWriter(ctx);
  communityOf(ctx.db, args.communityId);
  const picture = args.iconAttachmentId === undefined ? undefined : args.iconAttachmentId === null ? null : await sealPictureOrThrow(ctx, args.iconAttachmentId, "community");
  await hubValue(
    hubStub(ctx.env, args.communityId).update({
      personId: me.person_id,
      ...(args.name !== undefined ? { title: teamName(args.name) } : {}),
      ...(picture !== undefined ? { pictureUrl: picture } : {}),
    }),
  );
  return { ok: true };
};

export const deleteCommunity = async (ctx: OwnerContext, args: Args<"social.deleteCommunity">): Promise<Result<"social.deleteCommunity">> => {
  const me = requireWriter(ctx);
  communityOf(ctx.db, args.communityId);
  await hubValue(hubStub(ctx.env, args.communityId).destroy({ personId: me.person_id }));
  await d1(ctx.env).prepare("UPDATE social_invites SET revoked_at = ? WHERE target = ? AND revoked_at IS NULL").bind(ctx.now, args.communityId).run();
  return { ok: true };
};

export const leaveCommunity = async (ctx: OwnerContext, args: Args<"social.leaveCommunity">): Promise<Result<"social.leaveCommunity">> => {
  const me = requireMe(ctx);
  await hubValue(hubStub(ctx.env, args.communityId).leave({ personId: me.person_id }));
  await refreshHub(ctx, me, args.communityId).catch(() => {
    ctx.db.run("DELETE FROM social_inbox WHERE hub_id = ?", args.communityId);
    ctx.db.run("DELETE FROM social_communities WHERE community_id = ?", args.communityId);
    dropTeammates(ctx.db, args.communityId);
  });
  return { ok: true };
};

export const addCommunityMembers = async (ctx: OwnerContext, args: Args<"social.addCommunityMembers">): Promise<Result<"social.addCommunityMembers">> => {
  const me = requireUnlimited(ctx);
  const community = communityOf(ctx.db, args.communityId);
  if (community.role === "member") throw new RpcError("FORBIDDEN", "Only owners and admins can add people to a team.");
  limit(ctx, "invite");
  const ids = [...new Set(args.memberIds)].filter((id) => id !== me.person_id);
  for (const id of ids) {
    const contact = contactOf(ctx.db, id);
    if (contact?.blocked || contact?.relation !== "friend") throw new RpcError("FORBIDDEN", "You can add friends directly; send everyone else an invite link.");
  }
  const { added, notAdded } = await addableOf(ctx, me, ids, "community", false);
  for (const identity of added) {
    const joined = await hubStub(ctx.env, args.communityId).join({ member: identity, byPersonId: me.person_id });
    if (!joined.ok) notAdded.push(identity.id);
  }
  return { ok: true, notAdded };
};

export const createChannel = async (ctx: OwnerContext, args: Args<"social.createChannel">): Promise<Result<"social.createChannel">> => {
  const me = requireWriter(ctx);
  communityOf(ctx.db, args.communityId);
  const created = await hubValue(
    hubStub(ctx.env, args.communityId).createChannel({
      personId: me.person_id,
      name: channelName(args.name),
      topic: topicOf(args.topic) ?? "",
      private: args.private === true,
      ...(args.clientId ? { channelId: await createdId(ctx, `channel:${args.communityId}`, args.clientId, 10) } : {}),
    }),
  );
  await refreshHub(ctx, me, args.communityId);
  return { conversationId: conversationIdOf(args.communityId, created.channelId) };
};

export const updateChannel = async (ctx: OwnerContext, args: Args<"social.updateChannel">): Promise<Result<"social.updateChannel">> => {
  const me = requireWriter(ctx);
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  const topic = topicOf(args.topic);
  await hubValue(
    hubStub(ctx.env, hubId).updateChannel({
      personId: me.person_id,
      channelId,
      ...(args.name !== undefined ? { name: channelName(args.name) } : {}),
      ...(topic !== undefined ? { topic } : {}),
    }),
  );
  return { ok: true };
};

export const deleteChannel = async (ctx: OwnerContext, args: Args<"social.deleteChannel">): Promise<Result<"social.deleteChannel">> => {
  const me = requireWriter(ctx);
  const { hubId, channelId } = await knownOrFetched(ctx, args.conversationId);
  await hubValue(hubStub(ctx.env, hubId).deleteChannel({ personId: me.person_id, channelId }));
  await refreshHub(ctx, me, hubId);
  return { ok: true };
};

export const browseChannels = async (ctx: OwnerContext, args: Args<"social.browseChannels">): Promise<Result<"social.browseChannels">> => {
  const me = requireMe(ctx);
  const community = communityOf(ctx.db, args.communityId);
  const channels = await hubValue(hubStub(ctx.env, args.communityId).browseChannels({ personId: me.person_id }));
  return {
    channels: channels.map((channel) => {
      const conversationId = conversationIdOf(args.communityId, channel.id);
      const row = ctx.db.one<InboxRow>("SELECT * FROM social_inbox WHERE conversation_id = ?", conversationId);
      if (row) return conversationView(ctx.db, row, me, ctx.now);
      return {
        id: conversationId,
        kind: "channel" as const,
        title: channel.name,
        avatarUrl: null,
        peer: null,
        communityId: args.communityId,
        memberCount: community.member_count,
        last: channel.last,
        lastReadSeq: 0,
        unread: 0,
        mentioned: false,
        notify: community.notify,
        canSend: false,
        sortAt: channel.lastAt,
        joined: false,
        private: channel.private,
        topic: channel.topic,
        call: null,
      };
    }),
  };
};

export const joinChannel = async (ctx: OwnerContext, args: Args<"social.joinChannel">): Promise<Result<"social.joinChannel">> => {
  const me = requireWriter(ctx);
  const ref = conversationRef(ctx.db, args.conversationId);
  communityOf(ctx.db, ref.hubId);
  adoptSummary(ctx, me, await hubValue(hubStub(ctx.env, ref.hubId).joinChannel({ personId: me.person_id, channelId: ref.channelId })));
  return { ok: true };
};

export const setRole = async (ctx: OwnerContext, args: Args<"social.setRole">): Promise<Result<"social.setRole">> => {
  const me = requireWriter(ctx);
  await hubValue(hubStub(ctx.env, args.communityId).setRole({ personId: me.person_id, targetId: args.personId, role: args.role }));
  return { ok: true };
};

export const kick = async (ctx: OwnerContext, args: Args<"social.kick">): Promise<Result<"social.kick">> => {
  const me = requireWriter(ctx);
  await hubValue(hubStub(ctx.env, args.communityId).removeMember({ personId: me.person_id, targetId: args.personId, ban: args.ban === true }));
  return { ok: true };
};

export const unban = async (ctx: OwnerContext, args: Args<"social.unban">): Promise<Result<"social.unban">> => {
  const me = requireWriter(ctx);
  await hubValue(hubStub(ctx.env, args.communityId).unban({ personId: me.person_id, targetId: args.personId }));
  return { ok: true };
};

export const bans = async (ctx: OwnerContext, args: Args<"social.bans">): Promise<Result<"social.bans">> => {
  const me = requireMe(ctx);
  const list = await hubValue(hubStub(ctx.env, args.communityId).bans({ personId: me.person_id }));
  const people = await Promise.all(
    list.bans.map(async (ban) => {
      if (ban.person) return { id: ban.person.id, handle: ban.person.handle, name: ban.person.name, avatarUrl: ban.person.avatarUrl, bannedAt: ban.at };
      const profile = await profileById(ctx.env, ban.id);
      return profile ? { ...personOfProfile(ctx.env, profile), bannedAt: ban.at } : null;
    }),
  );
  return { people: people.filter((person) => person !== null) };
};

type InviteKind = "friend" | "community" | "group";

type InviteRow = {
  code: string;
  kind: InviteKind;
  target: string;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  max_uses: number | null;
  uses: number;
  revoked_at: number | null;
};

type InviteLookupRow = InviteRow & {
  from_person: string | null;
  from_handle: string | null;
  from_name: string | null;
  from_picture: string | null;
  from_standing: string | null;
};

/** The maker of a link as people see them: name, handle and picture only. */
type InviteFrom = Pick<ProfileRow, "person_id" | "handle" | "name" | "picture_key">;

export type ResolvedInvite =
  | { row: InviteRow; kind: "friend"; from: InviteFrom }
  | { row: InviteRow; kind: "community" | "group"; from: InviteFrom; summary: HubSummary };

const INVITE_CODE_LENGTH = 16;
const INVITE_GONE = "That invite link isn't available anymore.";
const inviteGone = (): RpcError => new RpcError("NOT_FOUND", INVITE_GONE);

const inviteView = (env: Cloudflare.Env, row: InviteRow) => ({
  code: row.code,
  url: inviteUrl(env, row.code),
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  maxUses: row.max_uses,
  uses: row.uses,
});

export const inviteCodeOf = (value: string): string | null => {
  const code = value.trim().toLowerCase().replace(/[?#].*$/u, "").replace(/\/+$/u, "").split("/").at(-1) ?? "";
  return SOCIAL_INVITE_CODE_PATTERN.test(code) ? code : null;
};

/**
 * One query for every way a code can be unusable (unknown, turned off, expired, used up, its maker gone,
 * limited or suspended), so none of them answers differently or in a different time from the others.
 */
const loadInvite = async (env: Cloudflare.Env, code: string, now: number): Promise<{ row: InviteRow; from: InviteFrom } | null> => {
  const row = await d1(env)
    .prepare(
      `SELECT i.*, p.person_id AS from_person, p.handle AS from_handle, p.name AS from_name, p.picture_key AS from_picture, m.standing AS from_standing
       FROM social_invites i LEFT JOIN social_profiles p ON p.person_id = i.created_by LEFT JOIN social_moderation m ON m.owner_id = p.owner_id
       WHERE i.code = ?`,
    )
    .bind(code)
    .first<InviteLookupRow>();
  if (
    !row ||
    row.revoked_at !== null ||
    (row.expires_at !== null && row.expires_at <= now) ||
    (row.max_uses !== null && row.uses >= row.max_uses) ||
    !row.from_person ||
    row.from_standing === "limited" ||
    row.from_standing === "suspended"
  ) {
    return null;
  }
  const { from_person, from_handle, from_name, from_picture, from_standing: _standing, ...invite } = row;
  return { row: invite, from: { person_id: from_person, handle: from_handle ?? "", name: from_name ?? "", picture_key: from_picture } };
};

/** A link works only while its maker may still make it: a Team's admin or owner, a group's owner. */
export const resolveInvite = async (env: Cloudflare.Env, code: string, now: number): Promise<ResolvedInvite | null> => {
  const normalized = inviteCodeOf(code);
  if (!normalized) return null;
  const loaded = await loadInvite(env, normalized, now);
  if (!loaded) return null;
  if (loaded.row.kind === "friend") return { row: loaded.row, kind: "friend", from: loaded.from };
  const kind = loaded.row.kind;
  const summary = await hubValue(hubStub(env, loaded.row.target).summary({ personId: loaded.row.created_by })).catch((error: unknown) => {
    if (error instanceof RpcError && (error.code === "NOT_FOUND" || error.code === "FORBIDDEN")) return null;
    throw error;
  });
  if (!summary || summary.deleted || summary.me?.state !== "active") return null;
  const role = summary.me.role;
  if (kind === "community" ? role !== "admin" && role !== "owner" : role !== "owner") return null;
  return { row: loaded.row, kind, from: loaded.from, summary };
};

export const invitePerson = (env: Cloudflare.Env, from: InviteFrom): SocialPerson => ({
  id: from.person_id,
  handle: from.handle,
  name: from.name,
  avatarUrl: from.picture_key ? pictureUrl(env, from.picture_key) : null,
});

const inviteSecret = (env: Cloudflare.Env): string => {
  const values = env as unknown as Record<string, unknown>;
  const secret = [values.BETTER_AUTH_SECRET_V2, values.BETTER_AUTH_SECRET].find((value) => typeof value === "string" && value.trim());
  if (typeof secret !== "string") throw new RpcError("UNAVAILABLE", "Invite links aren't available right now.");
  return secret.trim();
};

/** A repeat of the same create (same clientId) gets the same code; nobody without the server's key can work it out. */
const replayedInviteCode = async (ctx: OwnerContext, target: string, clientId: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(inviteSecret(ctx.env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`social-invite:${ctx.ownerId}:${target}:${clientId}`)));
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return Array.from(mac.slice(0, INVITE_CODE_LENGTH), (byte) => alphabet[byte & 31]).join("");
};

const insertInvite = async (
  ctx: OwnerContext,
  kind: InviteKind,
  target: string,
  me: MeRow,
  maxUses: number | null,
  expiresAt: number | null,
  code: string = randomBase32(INVITE_CODE_LENGTH),
): Promise<InviteRow> => {
  const row: InviteRow = { code, kind, target, created_by: me.person_id, created_at: ctx.now, expires_at: expiresAt, max_uses: maxUses, uses: 0, revoked_at: null };
  await d1(ctx.env)
    .prepare("INSERT INTO social_invites (code, kind, target, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(row.code, kind, target, me.person_id, ctx.now, expiresAt, maxUses)
    .run();
  return row;
};

const inviteLimits = (ctx: OwnerContext, args: { maxUses?: number; expiresInMs?: number }) => ({
  maxUses: args.maxUses !== undefined ? Math.max(1, Math.min(10_000, Math.floor(args.maxUses))) : null,
  expiresAt: args.expiresInMs !== undefined ? ctx.now + Math.max(5 * MIN, Math.min(365 * DAY, args.expiresInMs)) : null,
});

const liveRows = (rows: InviteRow[], now: number): InviteRow[] =>
  rows.filter((row) => row.revoked_at === null && (row.expires_at === null || row.expires_at > now) && (row.max_uses === null || row.uses < row.max_uses));

export const friendInvite = async (ctx: OwnerContext, args: Args<"social.friendInvite">): Promise<Result<"social.friendInvite">> => {
  const me = requireUnlimited(ctx);
  const fresh = args.rotate === true || args.maxUses !== undefined || args.expiresInMs !== undefined;
  if (!fresh) {
    const rows = await d1(ctx.env)
      .prepare("SELECT * FROM social_invites WHERE kind = 'friend' AND target = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 5")
      .bind(me.person_id)
      .all<InviteRow>();
    const current = liveRows(rows.results ?? [], ctx.now)[0];
    if (current) return inviteView(ctx.env, current);
  }
  limit(ctx, "invite");
  await d1(ctx.env).prepare("UPDATE social_invites SET revoked_at = ? WHERE kind = 'friend' AND target = ? AND revoked_at IS NULL").bind(ctx.now, me.person_id).run();
  const { maxUses, expiresAt } = inviteLimits(ctx, args);
  return inviteView(ctx.env, await insertInvite(ctx, "friend", me.person_id, me, maxUses, expiresAt));
};

export const revokeFriendInvite = async (ctx: OwnerContext): Promise<Result<"social.revokeFriendInvite">> => {
  const me = requireWriter(ctx);
  await d1(ctx.env).prepare("UPDATE social_invites SET revoked_at = ? WHERE kind = 'friend' AND target = ? AND revoked_at IS NULL").bind(ctx.now, me.person_id).run();
  return { ok: true };
};

/** Invite authority comes from the hub, not the gate's cached role, which can lag a demotion or kick. */
const requireTeamAdmin = async (ctx: OwnerContext, communityId: string, personId: string, message: string): Promise<void> => {
  const standing = await hubValue(hubStub(ctx.env, communityId).standing({ personId }));
  if (standing.state !== "active" || (standing.role !== "admin" && standing.role !== "owner")) throw new RpcError("FORBIDDEN", message);
};

type InviteTargetArgs = { communityId?: string; groupId?: string };

/** The Team or group a link call is about, after checking the caller may manage its links. */
const manageableTarget = async (ctx: OwnerContext, args: InviteTargetArgs, me: MeRow, verb: "make" | "see" | "revoke"): Promise<{ kind: "community" | "group"; hubId: string }> => {
  if (args.communityId !== undefined) {
    const message = `Only owners and admins can ${verb} invite links.`;
    if (communityOf(ctx.db, args.communityId).role === "member") throw new RpcError("FORBIDDEN", message);
    await requireTeamAdmin(ctx, args.communityId, me.person_id, message);
    return { kind: "community", hubId: args.communityId };
  }
  const groupId = args.groupId ?? "";
  if (hubKindOf(groupId) !== "group") throw new RpcError("BAD_REQUEST", "Invite links are for groups and teams.");
  const standing = await hubValue(hubStub(ctx.env, groupId).standing({ personId: me.person_id }));
  if (standing.state !== "active" || standing.role !== "owner") throw new RpcError("FORBIDDEN", `Only the group's owner can ${verb} invite links.`);
  return { kind: "group", hubId: groupId };
};

export const createInvite = async (ctx: OwnerContext, args: Args<"social.createInvite">): Promise<Result<"social.createInvite">> => {
  const me = requireUnlimited(ctx);
  const target = await manageableTarget(ctx, args, me, "make");
  const code = args.clientId ? await replayedInviteCode(ctx, target.hubId, args.clientId) : undefined;
  const replay = async (): Promise<InviteRow | null> => {
    if (!code) return null;
    const made = await d1(ctx.env).prepare("SELECT * FROM social_invites WHERE code = ?").bind(code).first<InviteRow>();
    if (made && (made.target !== target.hubId || made.created_by !== me.person_id)) throw new RpcError("CONFLICT", "That clientId was already used.");
    return made;
  };
  const made = await replay();
  if (made) return inviteView(ctx.env, made);
  limit(ctx, "invite");
  const { maxUses, expiresAt } = inviteLimits(ctx, args);
  try {
    return inviteView(ctx.env, await insertInvite(ctx, target.kind, target.hubId, me, maxUses, expiresAt, code));
  } catch (error) {
    const raced = await replay();
    if (raced) return inviteView(ctx.env, raced);
    throw error;
  }
};

export const listInvites = async (ctx: OwnerContext, args: Args<"social.invites">): Promise<Result<"social.invites">> => {
  const me = requireMe(ctx);
  const target = await manageableTarget(ctx, args, me, "see");
  const rows = await d1(ctx.env)
    .prepare("SELECT * FROM social_invites WHERE kind = ? AND target = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 100")
    .bind(target.kind, target.hubId)
    .all<InviteRow>();
  return { invites: liveRows(rows.results ?? [], ctx.now).map((row) => inviteView(ctx.env, row)) };
};

export const revokeInvite = async (ctx: OwnerContext, args: Args<"social.revokeInvite">): Promise<Result<"social.revokeInvite">> => {
  const me = requireWriter(ctx);
  const target = await manageableTarget(ctx, args, me, "revoke");
  await d1(ctx.env).prepare("UPDATE social_invites SET revoked_at = ? WHERE code = ? AND kind = ? AND target = ? AND revoked_at IS NULL").bind(ctx.now, args.code, target.kind, target.hubId).run();
  return { ok: true };
};

/** What a signed-in person may see of a link: nothing at all when its maker is someone they blocked. */
const inviteFor = async (ctx: OwnerContext, code: string): Promise<ResolvedInvite> => {
  const invite = await resolveInvite(ctx.env, code, ctx.now);
  if (!invite || contactOf(ctx.db, invite.row.created_by)?.blocked) throw inviteGone();
  return invite;
};

const inviteTargetView = (invite: Extract<ResolvedInvite, { kind: "community" | "group" }>, summary: HubSummary = invite.summary) => ({
  id: invite.row.target,
  iconUrl: summary.pictureUrl,
  memberCount: summary.memberCount,
});

export const previewInvite = async (ctx: OwnerContext, args: Args<"social.previewInvite">): Promise<Result<"social.previewInvite">> => {
  const me = requireMe(ctx);
  limit(ctx, "lookup");
  const invite = await inviteFor(ctx, args.code);
  const from = invitePerson(ctx.env, invite.from);
  if (invite.kind === "friend") return { kind: "friend", person: from, relation: relationOf(contactOf(ctx.db, invite.row.target), me, invite.row.target) };
  if (invite.kind === "community") {
    const joined = ctx.db.one("SELECT 1 AS x FROM social_communities WHERE community_id = ?", invite.row.target) !== null;
    return { kind: "community", community: { ...inviteTargetView(invite), name: invite.summary.title }, joined, from };
  }
  const joined = ctx.db.one("SELECT 1 AS x FROM social_inbox WHERE hub_id = ? AND can_send = 1", invite.row.target) !== null;
  return { kind: "group", group: { ...inviteTargetView(invite), title: invite.summary.title }, joined, from };
};

/** Takes one use of a link that still has one; false when it was used up or turned off in between. */
const claimInviteUse = async (env: Cloudflare.Env, code: string): Promise<boolean> => {
  const claim = await d1(env)
    .prepare("UPDATE social_invites SET uses = uses + 1 WHERE code = ? AND revoked_at IS NULL AND (max_uses IS NULL OR uses < max_uses)")
    .bind(code)
    .run();
  return (claim.meta.changes ?? 0) > 0;
};

export const acceptInvite = async (ctx: OwnerContext, args: Args<"social.acceptInvite">): Promise<Result<"social.acceptInvite">> => {
  const me = requireUnlimited(ctx);
  limit(ctx, "lookup");
  const invite = await inviteFor(ctx, args.code);
  const from = invitePerson(ctx.env, invite.from);
  if (invite.kind === "friend") {
    if (invite.row.target === me.person_id) throw new RpcError("BAD_REQUEST", "That's your own invite link.");
    const target = await resolvePerson(ctx, invite.row.target);
    const contact = contactOf(ctx.db, invite.row.target);
    const wasFriend = contact?.relation === "friend";
    if (!wasFriend && !(await claimInviteUse(ctx.env, invite.row.code))) throw inviteGone();
    rememberPerson(ctx, target.person, target.ownerId);
    const answer = (await peerCall(ctx.env, target.ownerId, "social.peerInviteAccepted", { from: peerSelf(ctx, me) }).catch(() => null)) as { friend: boolean } | null;
    if (answer?.friend) becomeFriends(ctx, invite.row.target);
    else setRelation(ctx, invite.row.target, "outgoing");
    const relation = relationOf(contactOf(ctx.db, invite.row.target), me, invite.row.target);
    if (relation !== "friend") return { kind: "friend", person: target.person, relation };
    const dm = await openDm(ctx, { personId: invite.row.target }).catch(() => null);
    return { kind: "friend", person: target.person, relation, ...(dm ? { conversationId: dm.conversationId } : {}) };
  }
  const hubId = invite.row.target;
  const hub = hubStub(ctx.env, hubId);
  const standing = await hubValue(hub.standing({ personId: me.person_id }));
  let claimed = false;
  if (standing.state !== "active") {
    if (standing.banned) throw new RpcError("FORBIDDEN", invite.kind === "group" ? "You can't join this group." : "You can't join this team.");
    if (standing.full) throw new RpcError("CONFLICT", invite.kind === "group" ? "This group is full." : "This team is full.");
    if (invite.kind === "community") {
      const count = ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_communities WHERE community_id <> ?", hubId)?.n ?? 0;
      if (count >= SOCIAL_LIMITS.communitiesPerPersonMax) throw new RpcError("CONFLICT", `You can be on at most ${SOCIAL_LIMITS.communitiesPerPersonMax} teams.`);
    }
    if (!(await claimInviteUse(ctx.env, invite.row.code))) throw inviteGone();
    claimed = true;
  }
  const refund = async (): Promise<void> => {
    if (claimed) await d1(ctx.env).prepare("UPDATE social_invites SET uses = uses - 1 WHERE code = ? AND uses > 0").bind(invite.row.code).run();
  };
  const joined = await hub.join({ member: selfOrThrow(ctx) }).catch(async (error: unknown) => {
    await refund();
    throw error;
  });
  if (!joined.ok) {
    await refund();
    throw new RpcError(joined.code, joined.message);
  }
  const summary = joined.value;
  adoptSummary(ctx, me, summary);
  if (invite.kind === "group") {
    return { kind: "group", group: { ...inviteTargetView(invite, summary), title: summary.title }, joined: true, from, conversationId: hubId };
  }
  const general = summary.channels.find((channel) => channel.general) ?? summary.channels[0];
  return {
    kind: "community",
    community: { ...inviteTargetView(invite, summary), name: summary.title },
    joined: true,
    from,
    ...(general ? { conversationId: conversationIdOf(hubId, general.id) } : {}),
  };
};
const peerInviteAccepted = (ctx: OwnerContext, raw: unknown): { friend: boolean } => {
  const input = raw as { from: { person: SocialPerson; ownerId: string } };
  const me = readMe(ctx.db);
  const contact = contactOf(ctx.db, input.from.person.id);
  if (!me || contact?.blocked) return { friend: false };
  const wasFriend = contact?.relation === "friend";
  rememberPerson(ctx, input.from.person, input.from.ownerId);
  becomeFriends(ctx, input.from.person.id);
  // The link's owner hears that someone took it, as when a request they sent is accepted.
  if (!wasFriend) friendPush(ctx, "accepted", input.from);
  return { friend: true };
};

export const socialPeerInternals2 = {
  "social.peerCanAdd": peerCanAdd,
  "social.peerInviteAccepted": peerInviteAccepted,
};

/** Each account leaves every hub; its messages stay as a deleted account's, its friends forget it, its handle is held. */
export const purgeSocial = async (ctx: OwnerContext): Promise<{ pending: boolean }> => {
  const me = readMe(ctx.db);
  if (me) {
    await d1(ctx.env).batch([
      d1(ctx.env).prepare("INSERT OR REPLACE INTO social_handle_holds (handle, person_id, until, owner_id) VALUES (?, ?, ?, ?)").bind(me.handle, me.person_id, Date.now() + HANDLE_HOLD_MS, ctx.ownerId),
      d1(ctx.env).prepare("DELETE FROM social_profiles WHERE person_id = ?").bind(me.person_id),
      d1(ctx.env).prepare("UPDATE social_invites SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL").bind(Date.now(), me.person_id),
    ]);
    const hubs = new Set([...myHubIds(ctx.db), ...ctx.db.all<{ hub_id: string }>("SELECT hub_id FROM social_storage WHERE bytes > 0 OR version = -1 UNION SELECT hub_id FROM social_storage_holds").map((row) => row.hub_id)]);
    const failed: string[] = [];
    await Promise.all(
      [...hubs].map(async (hubId) => {
        const result = await hubStub(ctx.env, hubId).forget({ personId: me.person_id }).catch(() => null);
        if (!result || (!result.ok && (result.code === "UNAVAILABLE" || result.code === "INTERNAL"))) failed.push(hubId);
      }),
    );
    if (failed.length) return { pending: true };
    for (const contact of ctx.db.all<{ owner_id: string }>("SELECT owner_id FROM social_contacts WHERE owner_id IS NOT NULL AND relation <> 'none'")) {
      await peerCall(ctx.env, contact.owner_id, "social.peerForget", { personId: me.person_id }).catch(() => undefined);
    }
  }
  for (const table of ["social_storage", "social_storage_holds", "social_me", "social_contacts", "social_inbox", "social_communities", "social_messages", "social_people", "social_focus", "social_activity", "social_ops",
    "social_changed", "social_teammates", "social_friend_pushes", "social_pushed", "social_sent_bytes"]) {
    ctx.db.run(`DELETE FROM ${table}`);
  }
  return { pending: false };
};