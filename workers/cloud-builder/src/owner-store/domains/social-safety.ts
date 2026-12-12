import {
  SOCIAL_LIMITS,
  SOCIAL_FRIEND_PUSH_KIND,
  SOCIAL_PUSH_KIND,
  type SocialCalls,
  type SocialFriendPushData,
  type SocialPushData,
  type SocialReportTarget,
} from "@stella/contracts/backend/social";
import { sendEmail, TEST_ACCOUNT_EMAIL_SUFFIX, testAccountsEnabled } from "../../auth/config.js";
import { HUB_ID_PATTERN, MAIN_CHANNEL, hubKindOf, type HubMessage } from "../../social/protocol.js";
import { renderSocialPush, socialPushL10n } from "../../social/push-text.js";
import { RpcError } from "../errors.js";
import type { JobDef, OwnerContext } from "../registry.js";
import { readOwnerState } from "./account.js";
import { livePushTokens, sendPushTickets } from "./devices.js";
import { feedbackInbox } from "./feedback.js";
import { emoteMaker } from "./social-emotes.js";
import { pictureUrl } from "./social-core.js";
import { block, conversationRef, d1, hubStub, hubValue, limit, peerCall, profileById, readInbox, requireMe, socialFriendPushHooks, socialPushHooks, socialReadHooks, type MeRow, type SocialFriendPushInput, type SocialPushInput } from "./social-core.js";

type Args<K extends keyof SocialCalls> = SocialCalls[K]["args"];
type Result<K extends keyof SocialCalls> = SocialCalls[K]["result"];

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const AUTO_LIMIT_REPORTERS = 5;
const ESTABLISHED_ACCOUNT_MS = 7 * DAY;
const ESTABLISHED_IDENTITY_LEVEL = 2;
const TEST_NEW_REPORTER = "+newreporter";
const PUSH_STALE_MS = 10 * MIN;
const PUSH_FOCUS_MS = MIN;
const PUSH_RETRY_MS = [5_000, 30_000, 2 * MIN] as const;
const REPORT_MAIL_JOB = "social.reportMail";
const STANDING_JOB = "social.standingSync";
const PUSH_JOB = "social.push";
const FRIEND_PUSH_JOB = "social.friendPush";
const READ_PUSH_JOB = "social.readPush";
/** A read waits this long so a burst of reads (scrolling, several devices) sends one silent push. */
const READ_PUSH_DELAY_MS = 3_000;
/** Kind of the silent push that takes a read conversation's notifications off a phone and sets its badge. */
export const SOCIAL_READ_PUSH_KIND = "social-read";

/** Conversations whose message pushed to the phones and hasn't been read since: a read sends the silent push only for these. */
export const SOCIAL_PUSHED_MIGRATION = {
  id: "social.11-pushed",
  statements: ["CREATE TABLE social_pushed (conversation_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL)"],
};
const FRIEND_PUSHES_PER_DAY = 5;

export type SocialStanding = "ok" | "limited" | "suspended";

export const standingOf = (value: unknown): SocialStanding => (value === "limited" || value === "suspended" ? value : "ok");

export type ReportSnapshotMessage = {
  seq: number;
  at: number;
  authorId: string | null;
  text: string;
  attachments: Array<{ name: string; contentType: string; bytes: number }>;
  via?: "stella";
  edited: boolean;
  deleted: boolean;
  system: string | null;
  reported: boolean;
  emotes?: Record<string, string>;
};

/** What the server itself saw that ties the reported person to the reporter; only reports with evidence can limit someone. */
export type ReportEvidence = "authored_message" | "direct_messages" | "friend_request";

export type ReportSnapshot = {
  evidence?: ReportEvidence | null;
  conversation?: { kind: "dm" | "group" | "channel"; title: string };
  person?: { id: string; handle: string; name: string; bio: string };
  community?: { id: string; name: string; memberCount: number; ownerId: string | null };
  emote?: { pictureId: string; url: string };
  messages: ReportSnapshotMessage[];
  handles: Record<string, string>;
};

export type ReportRow = {
  id: string;
  reporter_person: string;
  reporter_owner: string;
  target_kind: SocialReportTarget["kind"];
  target_person: string | null;
  target_owner: string | null;
  conversation_id: string | null;
  seq: number | null;
  community_id: string | null;
  reason: string;
  note: string;
  snapshot: string;
  status: string;
  created_at: number;
  reviewed_at: number | null;
  notified_at: number | null;
  notify_attempts: number;
  counts: number;
};

type Resolved = {
  evidence: ReportEvidence | null;
  targetPerson: string | null;
  targetOwner: string | null;
  conversationId: string | null;
  seq: number | null;
  communityId: string | null;
  snapshot: ReportSnapshot;
};

const snapshotMessages = (messages: HubMessage[], reportedSeq: number | null): ReportSnapshotMessage[] =>
  messages.map((message) => ({
    seq: message.seq,
    at: message.createdAt,
    authorId: message.authorId ?? (message.system && "actorId" in message.system ? message.system.actorId : null),
    text: message.text,
    attachments: message.attachments.map((file) => ({ name: file.name, contentType: file.contentType, bytes: file.bytes })),
    ...(message.via ? { via: message.via } : {}),
    edited: message.editedAt !== null,
    deleted: message.deleted,
    system: message.system ? message.system.event : null,
    reported: message.seq === reportedSeq,
    ...(message.emotes && Object.keys(message.emotes).length ? { emotes: message.emotes } : {}),
  }));

const handlesOf = (people: Array<{ id: string; handle: string }>, extra: Array<{ id: string; handle: string }> = []): Record<string, string> =>
  Object.fromEntries([...people, ...extra].map((person) => [person.id, person.handle]));

const conversationKind = (hubId: string): "dm" | "group" | "channel" => {
  const kind = hubKindOf(hubId);
  return kind === "community" ? "channel" : kind;
};

const NO_SUCH_MESSAGE = "That message doesn't exist.";

/** A message the reporter can't read is answered exactly like one that doesn't exist, so reports can't probe private channels. */
const resolveMessage = async (ctx: OwnerContext, me: MeRow, target: Extract<SocialReportTarget, { kind: "message" }>): Promise<Resolved> => {
  const ref = (() => {
    try {
      return conversationRef(ctx.db, target.conversationId);
    } catch {
      return null;
    }
  })();
  if (!ref?.row) throw new RpcError("NOT_FOUND", NO_SUCH_MESSAGE);
  const found = await hubStub(ctx.env, ref.hubId)
    .snapshot({ personId: me.person_id, channelId: ref.channelId, seq: target.seq })
    .catch(() => null);
  if (!found || !found.ok) throw new RpcError("NOT_FOUND", NO_SUCH_MESSAGE);
  const snap = found.value;
  if (!snap.authorId) throw new RpcError("BAD_REQUEST", "That message can't be reported.");
  if (snap.authorId === me.person_id) throw new RpcError("BAD_REQUEST", "That's your own message.");
  const kind = conversationKind(ref.hubId);
  const title = kind === "channel" ? `${snap.title}/#${ref.row?.title ?? ""}` : kind === "group" ? snap.title : "";
  return {
    evidence: "authored_message",
    targetPerson: snap.authorId,
    targetOwner: snap.authorOwnerId,
    conversationId: target.conversationId,
    seq: target.seq,
    communityId: kind === "channel" ? ref.hubId : null,
    snapshot: {
      conversation: { kind, title },
      messages: snapshotMessages(snap.messages, target.seq),
      handles: handlesOf(snap.people, [{ id: me.person_id, handle: me.handle }]),
    },
  };
};

const resolvePerson = async (ctx: OwnerContext, me: MeRow, personId: string): Promise<Resolved> => {
  if (personId === me.person_id) throw new RpcError("BAD_REQUEST", "That's you.");
  const profile = await profileById(ctx.env, personId);
  if (!profile) throw new RpcError("NOT_FOUND", "That person isn't on Messages.");
  const contact = ctx.db.one<{ dm_hub: string | null; relation: string }>("SELECT dm_hub, relation FROM social_contacts WHERE person_id = ?", personId);
  const resolved: Resolved = {
    evidence: contact?.relation === "incoming" ? "friend_request" : null,
    targetPerson: personId,
    targetOwner: profile.owner_id,
    conversationId: null,
    seq: null,
    communityId: null,
    snapshot: {
      person: { id: personId, handle: profile.handle, name: profile.name, bio: profile.bio },
      messages: [],
      handles: handlesOf([{ id: personId, handle: profile.handle }, { id: me.person_id, handle: me.handle }]),
    },
  };
  const dm = contact?.dm_hub ?? null;
  const newest = dm
    ? ctx.db.one<{ seq: number }>("SELECT seq FROM social_messages WHERE conversation_id = ? AND author_id = ? ORDER BY seq DESC LIMIT 1", dm, personId)
    : null;
  if (dm && newest) {
    const snap = await hubStub(ctx.env, dm)
      .snapshot({ personId: me.person_id, channelId: MAIN_CHANNEL, seq: newest.seq })
      .catch(() => null);
    if (snap?.ok) {
      resolved.conversationId = dm;
      resolved.snapshot.conversation = { kind: "dm", title: "" };
      resolved.snapshot.messages = snapshotMessages(snap.value.messages, null);
      resolved.snapshot.handles = { ...handlesOf(snap.value.people), ...resolved.snapshot.handles };
      if (snap.value.messages.some((message) => message.authorId === personId && !message.system && !message.deleted)) resolved.evidence = "direct_messages";
    }
  }
  return resolved;
};

const resolveCommunity = async (ctx: OwnerContext, me: MeRow, communityId: string): Promise<Resolved> => {
  if (!HUB_ID_PATTERN.test(communityId) || hubKindOf(communityId) !== "community") throw new RpcError("NOT_FOUND", "That team doesn't exist.");
  const info = await hubValue(hubStub(ctx.env, communityId).ownerOf());
  if (info.deleted || (!info.ownerId && info.memberCount === 0)) throw new RpcError("NOT_FOUND", "That team doesn't exist.");
  const owner = info.personId ? await profileById(ctx.env, info.personId) : null;
  return {
    evidence: null,
    targetPerson: null,
    targetOwner: info.ownerId,
    conversationId: null,
    seq: null,
    communityId,
    snapshot: {
      community: { id: communityId, name: info.title, memberCount: info.memberCount, ownerId: info.personId },
      messages: [],
      handles: handlesOf(owner ? [{ id: owner.person_id, handle: owner.handle }] : [], [{ id: me.person_id, handle: me.handle }]),
    },
  };
};

const resolveEmote = async (ctx: OwnerContext, me: MeRow, target: Extract<SocialReportTarget, { kind: "emote" }>): Promise<Resolved> => {
  const maker = await emoteMaker(ctx.env, target.pictureId);
  if (!maker) throw new RpcError("NOT_FOUND", "That emote isn't available anymore.");
  if (maker.personId === me.person_id) throw new RpcError("BAD_REQUEST", "That's your own emote.");
  const handle = await d1(ctx.env).prepare("SELECT handle FROM social_profiles WHERE person_id = ?").bind(maker.personId).first<{ handle: string }>();
  const ref = target.conversationId ? conversationRef(ctx.db, target.conversationId) : null;
  return {
    evidence: null,
    targetPerson: maker.personId,
    targetOwner: maker.ownerId,
    conversationId: target.conversationId ?? null,
    seq: null,
    communityId: ref && hubKindOf(ref.hubId) === "community" ? ref.hubId : null,
    snapshot: {
      emote: { pictureId: target.pictureId, url: pictureUrl(ctx.env, target.pictureId) },
      messages: [],
      handles: { [me.person_id]: me.handle, ...(handle ? { [maker.personId]: handle.handle } : {}) },
    },
  };
};

const resolveTarget = (ctx: OwnerContext, me: MeRow, target: SocialReportTarget): Promise<Resolved> =>
  target.kind === "message"
    ? resolveMessage(ctx, me, target)
    : target.kind === "person"
      ? resolvePerson(ctx, me, target.personId)
      : target.kind === "emote"
        ? resolveEmote(ctx, me, target)
        : resolveCommunity(ctx, me, target.communityId);

const testAccountEmail = async (env: Cloudflare.Env, ownerId: string): Promise<string | null> => {
  if (!testAccountsEnabled(env)) return null;
  const row = await d1(env).prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(ownerId).first<{ email: string | null }>();
  const email = row?.email?.trim().toLowerCase() ?? "";
  return email.endsWith(TEST_ACCOUNT_EMAIL_SUFFIX) ? email : null;
};

/** A test account's report is logged instead of mailed, so test runs never reach the real feedback inbox. */
const fromTestAccount = async (env: Cloudflare.Env, ownerId: string): Promise<boolean> => (await testAccountEmail(env, ownerId)) !== null;

/**
 * Only an account at least a week old or verified past email counts toward the automatic limit, so a handful of fresh
 * sign-ups can't limit someone. Test accounts count as established unless their email carries `+newreporter`.
 */
const countsTowardLimit = async (ctx: OwnerContext, me: MeRow): Promise<boolean> => {
  const level = ctx.caller?.identityLevel ?? readOwnerState(ctx.db).identityLevel;
  if (level >= ESTABLISHED_IDENTITY_LEVEL) return true;
  if (me.account_created_at > 0 && ctx.now - me.account_created_at >= ESTABLISHED_ACCOUNT_MS) return true;
  const email = await testAccountEmail(ctx.env, ctx.ownerId);
  return email !== null && !email.includes(TEST_NEW_REPORTER);
};

/**
 * Reports about a person from this many different accounts in a day limit them until a review. Only reports that count
 * (an established reporter with server-seen contact) are counted, and at least one of them must be about a message.
 */
const autoLimit = async (ctx: OwnerContext, targetOwner: string): Promise<void> => {
  const db = d1(ctx.env);
  const moderation = await db
    .prepare("SELECT standing, reviewed_at FROM social_moderation WHERE owner_id = ?")
    .bind(targetOwner)
    .first<{ standing: string; reviewed_at: number | null }>();
  if (moderation && standingOf(moderation.standing) !== "ok") return;
  const since = Math.max(ctx.now - DAY, moderation?.reviewed_at ?? 0);
  const count = await db
    .prepare(
      `SELECT COUNT(DISTINCT reporter_owner) AS n, MAX(CASE WHEN target_kind = 'message' THEN 1 ELSE 0 END) AS messages
         FROM social_reports WHERE target_owner = ? AND target_kind IN ('message', 'person') AND counts = 1 AND created_at > ?`,
    )
    .bind(targetOwner, since)
    .first<{ n: number; messages: number | null }>();
  if ((count?.n ?? 0) < AUTO_LIMIT_REPORTERS || !count?.messages) return;
  await db
    .prepare(
      `INSERT INTO social_moderation (owner_id, standing, reason, updated_at, updated_by) VALUES (?, 'limited', ?, ?, 'auto')
       ON CONFLICT (owner_id) DO UPDATE SET standing = 'limited', reason = excluded.reason, updated_at = excluded.updated_at, updated_by = 'auto'
       WHERE social_moderation.standing = 'ok'`,
    )
    .bind(targetOwner, `${count?.n ?? 0} people reported this account within a day`, ctx.now)
    .run();
  console.log(JSON.stringify({ event: "social_auto_limited", reporters: count?.n ?? 0 }));
  ctx.jobs.schedule(STANDING_JOB, ctx.now, { ownerId: targetOwner }, { id: `${STANDING_JOB}:${targetOwner}` });
};

export const report = async (ctx: OwnerContext, args: Args<"social.report">): Promise<Result<"social.report">> => {
  const me = requireMe(ctx);
  limit(ctx, "report");
  const note = (args.note ?? "").trim().slice(0, SOCIAL_LIMITS.reportNoteMaxChars);
  const resolved = await resolveTarget(ctx, me, args.target);
  const db = d1(ctx.env);
  const repeat = await db
    .prepare(
      `SELECT id FROM social_reports WHERE reporter_owner = ? AND target_kind = ? AND created_at > ?
         AND COALESCE(target_person, '') = ? AND COALESCE(conversation_id, '') = ? AND COALESCE(seq, 0) = ? AND COALESCE(community_id, '') = ?
       LIMIT 1`,
    )
    .bind(
      ctx.ownerId,
      args.target.kind,
      ctx.now - DAY,
      resolved.targetPerson ?? "",
      resolved.conversationId ?? "",
      resolved.seq ?? 0,
      resolved.communityId ?? "",
    )
    .first<{ id: string }>();
  if (!repeat) {
    const id = crypto.randomUUID();
    const counts = resolved.evidence !== null && (await countsTowardLimit(ctx, me));
    await db
      .prepare(
        `INSERT INTO social_reports (id, reporter_person, reporter_owner, target_kind, target_person, target_owner, conversation_id, seq,
           community_id, reason, note, snapshot, status, created_at, counts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .bind(
        id,
        me.person_id,
        ctx.ownerId,
        args.target.kind,
        resolved.targetPerson,
        resolved.targetOwner,
        resolved.conversationId,
        resolved.seq,
        resolved.communityId,
        args.reason,
        note,
        JSON.stringify({ ...resolved.snapshot, evidence: resolved.evidence }),
        ctx.now,
        counts ? 1 : 0,
      )
      .run();
    ctx.jobs.schedule(REPORT_MAIL_JOB, ctx.now, { reportId: id }, { id: `${REPORT_MAIL_JOB}:${id}` });
    if (counts && resolved.targetOwner && args.target.kind !== "community") await autoLimit(ctx, resolved.targetOwner);
  }
  if (args.block && resolved.targetPerson && resolved.targetPerson !== me.person_id) await block(ctx, { personId: resolved.targetPerson });
  return { ok: true };
};

/** The account's standing always comes from D1, so a late or repeated push can never undo a newer decision. */
export const setStanding = async (ctx: OwnerContext, _raw: unknown): Promise<{ standing: SocialStanding }> => {
  const row = await d1(ctx.env).prepare("SELECT standing FROM social_moderation WHERE owner_id = ?").bind(ctx.ownerId).first<{ standing: string }>();
  const standing = standingOf(row?.standing);
  ctx.db.run("UPDATE social_me SET standing = ? WHERE id = 1 AND standing <> ?", standing, standing);
  return { standing };
};

const syncStanding = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const ownerId = (payload as { ownerId?: unknown }).ownerId;
  if (typeof ownerId !== "string" || !ownerId) return;
  await peerCall(ctx.env, ownerId, "social.setStanding", {});
};

const escapeHtml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const isProduction = (env: Cloudflare.Env): boolean => (env as unknown as Record<string, unknown>).TELEMETRY_ENVIRONMENT === "production";

export const parseSnapshot = (text: string): ReportSnapshot => {
  try {
    const value = JSON.parse(text) as Partial<ReportSnapshot>;
    return { ...value, messages: Array.isArray(value.messages) ? value.messages : [], handles: value.handles ?? {} };
  } catch {
    return { messages: [], handles: {} };
  }
};

const who = (snapshot: ReportSnapshot, personId: string | null): string =>
  personId ? `@${snapshot.handles[personId] ?? "unknown"} (${personId})` : "a deleted account";

const stamp = (at: number): string => new Date(at).toISOString().replace("T", " ").slice(0, 16);

const messageLine = (snapshot: ReportSnapshot, message: ReportSnapshotMessage): string => {
  const author = message.authorId ? `@${snapshot.handles[message.authorId] ?? message.authorId}` : message.system ? "" : "(deleted account)";
  const body = message.system
    ? `[${message.system}]`
    : message.deleted
      ? "[deleted]"
      : [message.text, ...message.attachments.map((file) => `[file: ${file.name}, ${file.contentType}, ${file.bytes} bytes]`)].filter(Boolean).join(" ");
  const marks = [message.via === "stella" ? "via Stella" : "", message.edited ? "edited" : ""].filter(Boolean).join(", ");
  return `${message.reported ? "►" : " "} #${message.seq} ${stamp(message.at)} ${author}${marks ? ` (${marks})` : ""}${author ? ":" : ""} ${body}`;
};

export const reportSubject = (snapshot: ReportSnapshot, row: Pick<ReportRow, "target_kind" | "target_person" | "reason">): string => {
  const target =
    row.target_kind === "community"
      ? `team "${snapshot.community?.name ?? ""}"`
      : `${row.target_kind === "message" ? "message by" : row.target_kind === "emote" ? "emote by" : "person"} @${row.target_person ? (snapshot.handles[row.target_person] ?? "unknown") : "unknown"}`;
  return `${row.reason}: ${target}`;
};

const buildReportMail = (env: Cloudflare.Env, row: ReportRow, reporters: { all: number; counting: number }) => {
  const snapshot = parseSnapshot(row.snapshot);
  const where = snapshot.conversation
    ? snapshot.conversation.kind === "dm"
      ? "a direct conversation"
      : snapshot.conversation.kind === "group"
        ? `the group "${snapshot.conversation.title}"`
        : `the team channel ${snapshot.conversation.title}`
    : null;
  const facts: Array<[string, string]> = [
    ["Reason", row.reason],
    ...(row.note ? ([["Note", row.note]] as Array<[string, string]>) : []),
    [
      "Reported",
      row.target_kind === "community"
        ? `team "${snapshot.community?.name ?? ""}" (${row.community_id}), ${snapshot.community?.memberCount ?? 0} members, owner ${who(snapshot, snapshot.community?.ownerId ?? null)}`
        : row.target_kind === "message"
          ? `a message by ${who(snapshot, row.target_person)} in ${where ?? "a conversation"}`
          : row.target_kind === "emote"
            ? `an emote made by ${who(snapshot, row.target_person)}: ${snapshot.emote?.url ?? ""}`
            : `the person ${who(snapshot, row.target_person)}`,
    ],
    ...(snapshot.person
      ? ([
          ["Their name", snapshot.person.name],
          ["Their bio", snapshot.person.bio || "(none)"],
        ] as Array<[string, string]>)
      : []),
    ["Reported by", who(snapshot, row.reporter_person)],
    ["Counts toward the automatic limit", row.counts === 1 ? `yes (${snapshot.evidence ?? "contact"})` : snapshot.evidence ? "no: a new email-only account" : "no: no contact the server saw"],
    ...(row.target_kind !== "community" ? ([["People reporting this account, last day", `${reporters.all} (${reporters.counting} counting toward the limit of ${AUTO_LIMIT_REPORTERS})`]] as Array<[string, string]>) : []),
    ["Sent", new Date(row.created_at).toUTCString()],
    ["Report id", row.id],
  ];
  const transcript = snapshot.messages.map((message) => messageLine(snapshot, message));
  const review = `Review: GET /api/admin/social/report?id=${row.id} · decide: POST /api/admin/social/standing or /api/admin/social/report/dismiss${
    row.target_kind === "community" ? " or /api/admin/social/team/remove" : row.target_kind === "emote" ? " or /api/admin/social/emote/remove (the picture stops drawing everywhere)" : ""
  } (DEPLOY.md, "Messages reports").`;
  const text = [
    ...facts.map(([label, value]) => `${label}: ${value}`),
    ...(transcript.length ? ["", `Messages${transcript.some((line) => line.startsWith("►")) ? " (► is the reported one)" : ""}:`, ...transcript] : []),
    "",
    review,
  ].join("\n");
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#111">
<table style="border-collapse:collapse">${facts
    .map(([label, value]) => `<tr><td style="padding:2px 12px 2px 0;vertical-align:top;color:#555">${escapeHtml(label)}</td><td style="padding:2px 0;white-space:pre-wrap">${escapeHtml(value)}</td></tr>`)
    .join("")}</table>
${transcript.length ? `<pre style="font-size:13px;background:#f6f6f6;padding:12px;white-space:pre-wrap">${escapeHtml(transcript.join("\n"))}</pre>` : ""}
<p style="font-size:13px;color:#555">${escapeHtml(review)}</p>
</div>`;
  return { subject: `${isProduction(env) ? "" : "[dev] "}Messages report: ${reportSubject(snapshot, row)}`, text, html };
};


const sendReportMail = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const reportId = (payload as { reportId?: unknown }).reportId;
  if (typeof reportId !== "string") return;
  const to = feedbackInbox(ctx.env);
  if (!to) return;
  const db = d1(ctx.env);
  const row = await db.prepare("SELECT * FROM social_reports WHERE id = ?").bind(reportId).first<ReportRow>();
  if (!row || row.notified_at !== null) return;
  const counted = row.target_owner
    ? await db
        .prepare(
          `SELECT COUNT(DISTINCT reporter_owner) AS n, COUNT(DISTINCT CASE WHEN counts = 1 THEN reporter_owner END) AS counting
             FROM social_reports WHERE target_owner = ? AND target_kind IN ('message', 'person') AND created_at > ?`,
        )
        .bind(row.target_owner, row.created_at - DAY)
        .first<{ n: number; counting: number }>()
    : null;
  const reporters = { all: counted?.n ?? 1, counting: counted?.counting ?? row.counts };
  const mail = buildReportMail(ctx.env, row, reporters);
  if (await fromTestAccount(ctx.env, row.reporter_owner)) {
    await db.prepare("UPDATE social_reports SET notified_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
    console.log(JSON.stringify({ event: "social_report_emailed", id: row.id, provider: "test_account_log", subject: mail.subject, text: mail.text }));
    return;
  }
  try {
    const provider = await sendEmail(ctx.env, { to, ...mail });
    await db.prepare("UPDATE social_reports SET notified_at = ?, notify_attempts = notify_attempts + 1 WHERE id = ?").bind(Date.now(), row.id).run();
    console.log(JSON.stringify({ event: "social_report_emailed", id: row.id, provider }));
  } catch (error) {
    await db.prepare("UPDATE social_reports SET notify_attempts = notify_attempts + 1 WHERE id = ?").bind(row.id).run().catch(() => undefined);
    console.error(JSON.stringify({ event: "social_report_email_failed", id: row.id, message: error instanceof Error ? error.message : String(error) }));
    throw error;
  }
};

type PushPayload = SocialPushInput & { at: number; sent?: string[]; attempt?: number };

const queuePush = (ctx: OwnerContext, input: SocialPushInput): void => {
  const payload: PushPayload = { ...input, at: ctx.now };
  ctx.jobs.schedule(PUSH_JOB, ctx.now, payload, { id: `${PUSH_JOB}:${input.conversationId}` });
};

const deliverPush = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const push = raw as PushPayload;
  if (typeof push.conversationId !== "string" || typeof push.seq !== "number") return;
  const now = Date.now();
  if (now - push.at > PUSH_STALE_MS) return;
  const row = ctx.db.one<{ last_read_seq: number; notify: string }>("SELECT last_read_seq, notify FROM social_inbox WHERE conversation_id = ?", push.conversationId);
  if (!row || row.last_read_seq >= push.seq || row.notify === "none") return;
  if (ctx.db.one("SELECT 1 AS x FROM social_focus WHERE conversation_id = ? AND at > ?", push.conversationId, now - PUSH_FOCUS_MS)) return;
  const sent = push.sent ?? [];
  const tokens = livePushTokens(ctx).filter((token) => !sent.includes(token.token));
  if (tokens.length === 0) return;
  const titlePart = push.titlePart ?? { text: push.title };
  const bodyPart = push.bodyPart ?? (push.body ? { text: push.body } : { key: "newMessage" as const, args: {} });
  const titleL10n = socialPushL10n(titlePart);
  const data: SocialPushData = {
    kind: SOCIAL_PUSH_KIND,
    conversationId: push.conversationId,
    seq: push.seq,
    ...(titleL10n || socialPushL10n(bodyPart) ? { l10n: { title: titleL10n ?? { key: "", args: {} }, body: socialPushL10n(bodyPart) } } : {}),
  };
  const thread = socialThread(push.conversationId);
  const badge = readInbox(ctx).unread;
  // iOS groups by thread and sets the app badge; Android keeps one notification per conversation (its tag), which a read takes away.
  const messages = tokens.map((token) => ({
      to: token.token,
      title: renderSocialPush(titlePart, token.locale),
      body: renderSocialPush(bodyPart, token.locale) || renderSocialPush({ key: "newMessage", args: {} }, token.locale),
      data,
      sound: "default",
      priority: "high",
      ...(token.platform === "android" ? { tag: thread } : { threadId: thread, badge }),
  }));
  ctx.db.run(
    "INSERT INTO social_pushed (conversation_id, seq, at) VALUES (?, ?, ?) ON CONFLICT (conversation_id) DO UPDATE SET seq = MAX(seq, excluded.seq), at = excluded.at",
    push.conversationId,
    push.seq,
    now,
  );
  await logTestPushes(ctx, "message", messages, tokens.map((token) => token.locale));
  const result = await sendPushTickets(ctx, tokens, messages);
  console.log(JSON.stringify({ event: "social_push_sent", conversationId: push.conversationId, seq: push.seq, tokens: tokens.length, outcomes: result.outcomes, attempt: push.attempt ?? 0 }));
  const accepted = tokens.filter((_token, index) => result.outcomes[index] === "accepted").map((token) => token.token);
  const retry = !(result.replyLost && result.delivered) && result.outcomes.some((outcome) => outcome === "failed" || outcome === "misconfigured");
  const attempt = push.attempt ?? 0;
  const delay = PUSH_RETRY_MS[attempt];
  if (!retry || delay === undefined) return;
  const next: PushPayload = { ...push, sent: [...sent, ...accepted], attempt: attempt + 1 };
  const id = `${PUSH_JOB}:${push.conversationId}`;
  ctx.jobs.schedule(PUSH_JOB, now + delay, next, { id });
};

socialPushHooks.push(queuePush);

type FriendPushPayload = SocialFriendPushInput & { at: number; sent?: string[]; attempt?: number };

/** Test accounts log the worded pushes, so a run can check the language without a real phone. */
const logTestPushes = async (ctx: OwnerContext, kind: string, pushes: { title: string; body: string }[], locales: (string | null | undefined)[]): Promise<void> => {
  if (!(await testAccountEmail(ctx.env, ctx.ownerId))) return;
  console.log(JSON.stringify({ event: "social_push_worded", kind, pushes: pushes.map((push, index) => ({ locale: locales[index] ?? null, title: push.title, body: push.body })) }));
};

const queueFriendPush = (ctx: OwnerContext, input: SocialFriendPushInput): void => {
  const payload: FriendPushPayload = { ...input, at: ctx.now };
  ctx.jobs.schedule(FRIEND_PUSH_JOB, ctx.now, payload, { id: `${FRIEND_PUSH_JOB}:${input.event}:${input.personId}` });
};

/** Anyone with an exact handle can send a request, so these push only while nothing argues against it, and requests at most a few a day. */
const deliverFriendPush = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const push = raw as FriendPushPayload;
  if ((push.event !== "request" && push.event !== "accepted") || typeof push.personId !== "string") return;
  const now = Date.now();
  if (now - push.at > PUSH_STALE_MS) return;
  const me = ctx.db.one<{ notify: string; standing: string }>("SELECT notify, standing FROM social_me WHERE id = 1");
  if (!me || me.notify !== "all" || readOwnerState(ctx.db).purge) return;
  const contact = ctx.db.one<{ relation: string; blocked: number }>("SELECT relation, blocked FROM social_contacts WHERE person_id = ?", push.personId);
  if (!contact || contact.blocked || contact.relation !== (push.event === "request" ? "incoming" : "friend")) return;
  if (ctx.db.one("SELECT 1 AS x FROM social_focus WHERE at > ? LIMIT 1", now - PUSH_FOCUS_MS)) return;
  if (push.event === "request") {
    ctx.db.run("DELETE FROM social_friend_pushes WHERE at < ?", now - DAY);
    if (!push.attempt && (ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_friend_pushes")?.n ?? 0) >= FRIEND_PUSHES_PER_DAY) return;
    const standing = await d1(ctx.env).prepare("SELECT standing FROM social_moderation WHERE owner_id = ?").bind(push.ownerId).first<{ standing: string }>();
    if (standing?.standing === "limited" || standing?.standing === "suspended") return;
  }
  const sent = push.sent ?? [];
  const tokens = livePushTokens(ctx).filter((token) => !sent.includes(token.token));
  if (tokens.length === 0) return;
  if (push.event === "request" && !push.attempt) ctx.db.run("INSERT INTO social_friend_pushes (at) VALUES (?)", now);
  const args = { name: push.name, handle: push.handle };
  const title = { key: "friendsTitle" as const, args: {} };
  const body = { key: push.event === "request" ? ("friendRequest" as const) : ("friendAccepted" as const), args };
  const data: SocialFriendPushData = {
    kind: SOCIAL_FRIEND_PUSH_KIND,
    event: push.event,
    personId: push.personId,
    l10n: { title: socialPushL10n(title)!, body: socialPushL10n(body)! },
  };
  const messages = tokens.map((token) => ({
      to: token.token,
      title: renderSocialPush(title, token.locale),
      body: renderSocialPush(body, token.locale),
      data,
      sound: "default",
      priority: "high",
      ...(token.platform === "android" ? { tag: "stella-messages:friends" } : { threadId: "stella-messages:friends", badge: readInbox(ctx).unread }),
  }));
  await logTestPushes(ctx, push.event, messages, tokens.map((token) => token.locale));
  const result = await sendPushTickets(ctx, tokens, messages);
  console.log(JSON.stringify({ event: "social_friend_push_sent", kind: push.event, tokens: tokens.length, outcomes: result.outcomes, attempt: push.attempt ?? 0 }));
  const accepted = tokens.filter((_token, index) => result.outcomes[index] === "accepted").map((token) => token.token);
  const retry = !(result.replyLost && result.delivered) && result.outcomes.some((outcome) => outcome === "failed" || outcome === "misconfigured");
  const attempt = push.attempt ?? 0;
  const delay = PUSH_RETRY_MS[attempt];
  if (!retry || delay === undefined) return;
  const next: FriendPushPayload = { ...push, sent: [...sent, ...accepted], attempt: attempt + 1 };
  ctx.jobs.schedule(FRIEND_PUSH_JOB, now + delay, next, { id: `${FRIEND_PUSH_JOB}:${push.event}:${push.personId}` });
};

socialFriendPushHooks.push(queueFriendPush);

/** A conversation's notifications on the phones, grouped (iOS thread) and kept one per conversation (Android tag). */
const socialThread = (conversationId: string): string => ("stella-messages:" + conversationId).slice(0, 64);

const queueReadPush = (ctx: OwnerContext, conversationId: string): void => {
  if (!ctx.db.one("SELECT 1 AS x FROM social_pushed WHERE conversation_id = ?", conversationId)) return;
  ctx.jobs.schedule(READ_PUSH_JOB, ctx.now + READ_PUSH_DELAY_MS, { conversationId }, { id: READ_PUSH_JOB + ":" + conversationId });
};

/**
 * Read on any device: a silent push takes that conversation's notifications off every phone and sets the app badge to
 * what's still unread (iOS sets the badge even while the app isn't running; removing notifications needs the app woken).
 */
const deliverReadPush = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const conversationId = (raw as { conversationId?: unknown }).conversationId;
  if (typeof conversationId !== "string") return;
  const pushed = ctx.db.one<{ seq: number }>("SELECT seq FROM social_pushed WHERE conversation_id = ?", conversationId);
  if (!pushed) return;
  const inbox = ctx.db.one<{ last_read_seq: number }>("SELECT last_read_seq FROM social_inbox WHERE conversation_id = ?", conversationId);
  // Read up to the pushed message (or the conversation is gone): its notifications go.
  if (inbox && inbox.last_read_seq < pushed.seq) return;
  ctx.db.run("DELETE FROM social_pushed WHERE conversation_id = ?", conversationId);
  const tokens = livePushTokens(ctx);
  if (tokens.length === 0) return;
  const badge = readInbox(ctx).unread;
  const data = { kind: SOCIAL_READ_PUSH_KIND, conversationId, thread: socialThread(conversationId) };
  const messages = tokens.map((token) =>
    token.platform === "android"
      ? { to: token.token, data, priority: "high" }
      : { to: token.token, data, badge, _contentAvailable: true, priority: "normal" },
  );
  const result = await sendPushTickets(ctx, tokens, messages);
  console.log(JSON.stringify({ event: "social_read_push_sent", conversationId, tokens: tokens.length, outcomes: result.outcomes }));
};

socialReadHooks.push(queueReadPush);

export const socialSafetyJobs: Record<string, JobDef> = {
  [REPORT_MAIL_JOB]: { run: sendReportMail, maxAttempts: 8 },
  [STANDING_JOB]: { run: syncStanding, maxAttempts: 12 },
  [PUSH_JOB]: { run: deliverPush, maxAttempts: 1 },
  [FRIEND_PUSH_JOB]: { run: deliverFriendPush, maxAttempts: 1 },
  [READ_PUSH_JOB]: { run: deliverReadPush, maxAttempts: 2 },
};