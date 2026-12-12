import { messageFailure } from "./log-fields.js";
import { DurableObject } from "cloudflare:workers";
import {
  SOCIAL_LIMITS,
  socialMessagePreviewText,
  type SocialAttachment,
  type SocialMessagePreview,
  type SocialPerson,
  type SocialRole,
  type SocialSystemEvent,
} from "@stella/contracts/backend/social";
import { ownerGateStub } from "../rpc-release.js";
import { firstLink } from "./link-preview.js";
import { deletePictures, pictureIdOfUrl, REPLACED_PICTURE_GRACE_MS } from "./pictures.js";
import { HubCalls, type CallHost, type HubCallInput, type RealtimeEnv } from "./calls/hub-calls.js";
import {
  HubError,
  MAIN_CHANNEL,
  conversationIdOf,
  hubKindOf,
  newChannelId,
  socialAttachmentKey,
  type HubActivity,
  type HubChannel,
  type HubDelivery,
  type HubLinkPreview,
  type HubPerson,
  type HubIdentity,
  type HubKind,
  type HubMemberState,
  type HubMessage,
  type HubResult,
  type HubRecent,
  HUB_RECENT_SEQS,
  type HubSummary,
  type HubStorage,
  nameReadsStella,
  stellaAsked,
  SOCIAL_NO_THUMB_SUFFIX,
  SOCIAL_THUMB_SUFFIX,
} from "./protocol.js";

const MESSAGE_BATCH = 100;
const PEOPLE_BATCH = 200;
/**
 * Members who don't have a channel open get its head (newest seq and preview) instead of a full delivery: one payload per
 * channel, sent in parallel waves. A quiet channel's first message goes at once; later ones within HEAD_COALESCE_MS ride the next pass.
 */
const HEAD_COALESCE_MS = 3_000;
/** Members per relay (SocialHeadRelay): each relay is its own invocation with its own outgoing-call allowance. */
const HEAD_RELAY_SIZE = 48;
/** Members per alarm run; a bigger audience continues in the next run, right away. */
const HEAD_BUDGET = 4_096;
const DELIVERY_PASS = 64;
const DELIVERY_PARALLEL = 16;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 30 * 60_000;
const CONTEXT_AROUND = 5;
const MENTION_PATTERN = /(^|[^\w@])@([a-z0-9_]{3,20})\b/giu;
const EVERYONE_PATTERN = /(^|[^\w@])@everyone\b/iu;
const SEARCH_SCAN_MAX = 2_000;

export const ftsQuery = (query: string): string | null => {
  const words = query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (words.length === 0) return null;
  return words.slice(0, 12).map((word, index, list) => `"${word}"${index === list.length - 1 ? "*" : ""}`).join(" ");
};

type SqlValue = string | number | null;

type MemberRow = {
  person_id: string;
  owner_id: string;
  handle: string;
  name: string;
  avatar_url: string | null;
  role: SocialRole;
  state: HubMemberState;
  joined_at: number;
  left_at: number | null;
  profile_rev: number;
  want_rev: number;
  delivered_rev: number;
  next_at: number | null;
  attempts: number;
  focus_channel: string | null;
  focus_until: number;
  gone: number;
  active_at: number;
  away_at: number;
  status: string;
  show_active: number;
};

type MessageRow = {
  channel_id: string;
  seq: number;
  id: string;
  rev: number;
  author_id: string | null;
  via: string | null;
  text: string;
  attachments: string;
  reply_to: number | null;
  mentions: string;
  system: string | null;
  created_at: number;
  edited_at: number | null;
  deleted: number;
  client_id: string | null;
  pinned_at: number | null;
  link_preview: string | null;
  emotes: string | null;
  /** In a direct conversation, the member who had blocked the author when it was sent: it never reaches them. */
  hidden_from: string | null;
};

type ChannelRow = { channel_id: string; name: string; created_at: number; deleted: number; last_seq: number; rev: number; private: number; topic: string };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS replaced_pictures (picture_id TEXT PRIMARY KEY, due_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS members (
     person_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, handle TEXT NOT NULL, name TEXT NOT NULL, avatar_url TEXT,
     role TEXT NOT NULL, state TEXT NOT NULL, joined_at INTEGER NOT NULL, left_at INTEGER,
     profile_rev INTEGER NOT NULL DEFAULT 0, want_rev INTEGER NOT NULL DEFAULT 0, delivered_rev INTEGER NOT NULL DEFAULT 0,
     next_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, focus_channel TEXT, focus_until INTEGER NOT NULL DEFAULT 0,
     gone INTEGER NOT NULL DEFAULT 0, active_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT '',
     show_active INTEGER NOT NULL DEFAULT 1)`,
  `CREATE INDEX IF NOT EXISTS members_next ON members (next_at) WHERE next_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS members_joined ON members (state, joined_at, person_id)`,
  `CREATE TABLE IF NOT EXISTS bans (person_id TEXT PRIMARY KEY, at INTEGER NOT NULL, by TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS channels (
     channel_id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
     deleted INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0,
     private INTEGER NOT NULL DEFAULT 0, topic TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS channel_members (channel_id TEXT NOT NULL, person_id TEXT NOT NULL, joined_at INTEGER NOT NULL,
     PRIMARY KEY (channel_id, person_id))`,
  `CREATE INDEX IF NOT EXISTS channel_members_person ON channel_members (person_id)`,
  `CREATE TABLE IF NOT EXISTS activity (channel_id TEXT NOT NULL, person_id TEXT NOT NULL, kind TEXT NOT NULL, until INTEGER NOT NULL,
     PRIMARY KEY (channel_id, person_id, kind))`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, channel_id UNINDEXED, seq UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')`,
  `CREATE TABLE IF NOT EXISTS messages (
     channel_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, author_id TEXT, via TEXT,
     text TEXT NOT NULL, attachments TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, mentions TEXT NOT NULL DEFAULT '[]',
     system TEXT, created_at INTEGER NOT NULL, edited_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, client_id TEXT,
     pinned_at INTEGER, link_preview TEXT,
     PRIMARY KEY (channel_id, seq))`,
  `CREATE INDEX IF NOT EXISTS messages_pinned ON messages (channel_id, pinned_at) WHERE pinned_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS messages_created ON messages (created_at)`,
  `CREATE INDEX IF NOT EXISTS messages_rev ON messages (rev)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS messages_client ON messages (author_id, client_id) WHERE client_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS reactions (
     channel_id TEXT NOT NULL, seq INTEGER NOT NULL, emoji TEXT NOT NULL, person_id TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (channel_id, seq, emoji, person_id))`,
  `CREATE TABLE IF NOT EXISTS reaction_emotes (
     channel_id TEXT NOT NULL, seq INTEGER NOT NULL, emoji TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
     PRIMARY KEY (channel_id, seq, emoji))`,
  `CREATE TABLE IF NOT EXISTS attachments (
     attachment_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL, r2_key TEXT NOT NULL,
     name TEXT NOT NULL, content_type TEXT NOT NULL, bytes INTEGER NOT NULL)`,
];

const hasColumn = (sql: SqlStorage, table: string, column: string): boolean =>
  sql.exec("SELECT 1 AS x FROM pragma_table_info(?) WHERE name = ?", table, column).toArray().length > 0;

/** Append-only. Hubs made before versioning ran step 1 and may already have later columns, so steps tolerate that. */
const SCHEMA_STEPS: Array<(sql: SqlStorage) => void> = [
  (sql) => {
    for (const statement of SCHEMA) sql.exec(statement);
  },
  (sql) => {
    if (!hasColumn(sql, "messages", "emotes")) sql.exec("ALTER TABLE messages ADD COLUMN emotes TEXT");
  },
  (sql) => {
    if (!hasColumn(sql, "members", "away_at")) sql.exec("ALTER TABLE members ADD COLUMN away_at INTEGER NOT NULL DEFAULT 0");
  },
  (sql) => {
    if (!hasColumn(sql, "messages", "hidden_from")) sql.exec("ALTER TABLE messages ADD COLUMN hidden_from TEXT");
  },
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS reaction_emotes (
       channel_id TEXT NOT NULL, seq INTEGER NOT NULL, emoji TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
       PRIMARY KEY (channel_id, seq, emoji))`);
  },
  (sql) => {
    // cursor: the last person reached by a pass still going; again: the head moved during that pass.
    sql.exec(`CREATE TABLE IF NOT EXISTS heads (
       channel_id TEXT PRIMARY KEY, due_at INTEGER, sent_at INTEGER NOT NULL DEFAULT 0, sent_json TEXT,
       cursor TEXT NOT NULL DEFAULT '', again INTEGER NOT NULL DEFAULT 0)`);
  },
  (sql) => {
    // Only user attachments count. Preview thumbnails and link unfurls are not sent files.
    sql.exec("ALTER TABLE attachments ADD COLUMN sender_id TEXT");
    sql.exec("CREATE INDEX attachments_message ON attachments(channel_id, seq)");
    sql.exec("CREATE INDEX attachments_sender ON attachments(sender_id)");
    sql.exec(`UPDATE attachments AS a SET sender_id = (
      SELECT m.author_id FROM messages m WHERE m.channel_id = a.channel_id AND m.seq = a.seq
        AND EXISTS (SELECT 1 FROM json_each(m.attachments) WHERE json_extract(value, '$.id') = a.attachment_id))`);
    sql.exec("CREATE TABLE sent_storage (person_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, version INTEGER NOT NULL, due_at INTEGER)");
    sql.exec("CREATE INDEX sent_storage_due ON sent_storage(due_at)");
    sql.exec(`INSERT INTO sent_storage SELECT sender_id, SUM(bytes), 1, 0 FROM attachments WHERE sender_id IS NOT NULL GROUP BY sender_id`);
    sql.exec("CREATE TABLE attachment_trash (r2_key TEXT PRIMARY KEY, due_at INTEGER NOT NULL)");
    sql.exec("CREATE INDEX attachment_trash_due ON attachment_trash(due_at)");
    sql.exec(`CREATE TRIGGER sent_insert AFTER INSERT ON attachments WHEN NEW.sender_id IS NOT NULL BEGIN
      INSERT INTO sent_storage (person_id, bytes, version) VALUES (NEW.sender_id, NEW.bytes, 1)
        ON CONFLICT(person_id) DO UPDATE SET bytes = bytes + NEW.bytes, version = version + 1;
    END`);
    sql.exec(`CREATE TRIGGER sent_delete AFTER DELETE ON attachments BEGIN
      UPDATE sent_storage SET bytes = bytes - OLD.bytes, version = version + 1, due_at = 0 WHERE person_id = OLD.sender_id;
      INSERT OR IGNORE INTO attachment_trash SELECT OLD.r2_key, 0 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE k = 'erase_due');
    END`);
    sql.exec(`DELETE FROM attachments WHERE channel_id IN (SELECT channel_id FROM channels WHERE deleted = 1)
      OR EXISTS (SELECT 1 FROM meta WHERE k = 'deleted' AND v = '1')`);
  },
];

const previewEmotes = (text: string, emotes: Record<string, string>): { emotes?: Record<string, string> } => {
  const used = Object.fromEntries(Object.entries(emotes).filter(([name]) => text.includes(`:${name}:`)));
  return Object.keys(used).length ? { emotes: used } : {};
};

const fail = (code: HubError["code"], message: string): never => {
  throw new HubError(code, message);
};

const parseJson = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

const ROLE_RANK: Record<SocialRole, number> = { member: 0, admin: 1, owner: 2 };

export type HubPostInput = {
  author: HubIdentity;
  channelId: string;
  clientId: string;
  text: string;
  attachments: Array<SocialAttachment & { key: string }>;
  replyToSeq?: number;
  via?: "stella";
  emotes?: Record<string, string>;
  /** Answer whether any member's name reads as "Stella" (the gate asks when the text names her without @). */
  askStellaNamed?: boolean;
};

const MENTIONS_PER_MESSAGE = 10;

export class SocialHub extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;
  private readonly inflight = new Set<string>();
  private readonly calls: HubCalls;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
    this.calls = new HubCalls(this.callHost());
  }

  /** Brings this hub's tables to SCHEMA_STEPS.length; each step runs once, in order, recorded in meta.schema. */
  private migrate(): void {
    this.sql.exec(SCHEMA[0]!);
    const done = Number(this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'schema'").toArray()[0]?.v ?? "0");
    if (done >= SCHEMA_STEPS.length) return;
    this.ctx.storage.transactionSync(() => {
      for (let step = done; step < SCHEMA_STEPS.length; step += 1) SCHEMA_STEPS[step]!(this.sql);
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('schema', ?)", String(SCHEMA_STEPS.length));
    });
  }

  /** Calls (social/calls/hub-calls.ts) reach the hub only through these. */
  private callHost(): CallHost {
    return {
      sql: this.sql,
      env: this.env as unknown as RealtimeEnv,
      hubId: () => this.hubId(),
      kind: () => this.kind(),
      conversationId: (channelId) => conversationIdOf(this.hubId(), channelId),
      requireInChannel: (personId, channelId) => {
        const member = this.activeMember(personId);
        if (!this.inChannel(member.person_id, this.channel(channelId))) fail("FORBIDDEN", "You're not in this channel.");
      },
      audience: (channelId) => {
        const now = Date.now();
        return this.all<{ person_id: string; owner_id: string; focus_channel: string | null; focus_until: number }>(
          `SELECT person_id, owner_id, focus_channel, focus_until FROM members
             WHERE state = 'active' AND gone = 0 AND person_id IN (${this.channelAudience(channelId)})`,
        ).map((row) => ({
          personId: row.person_id,
          ownerId: row.owner_id,
          focused: this.kind() !== "community" || (row.focus_channel === channelId && row.focus_until > now),
        }));
      },
      person: (personId) => {
        const row = this.member(personId);
        return row ? { id: row.person_id, handle: row.handle, name: row.name, avatarUrl: row.avatar_url } : null;
      },
      title: (channelId) =>
        this.kind() === "community"
          ? (this.one<{ name: string }>("SELECT name FROM channels WHERE channel_id = ?", channelId)?.name ?? "")
          : this.kind() === "group"
            ? (this.meta("title") ?? "")
            : "",
      appendSystem: (channelId, event, now, hiddenFrom) => {
        this.ctx.storage.transactionSync(() => {
          const rev = this.nextRev();
          const seq = this.appendSystem(channelId, event, now, rev);
          if (hiddenFrom && seq) this.run("UPDATE messages SET hidden_from = ? WHERE channel_id = ? AND seq = ?", hiddenFrom, channelId, seq);
          this.flag(rev, now, { channelId });
        });
      },
      touch: (channelId, now) => {
        const rev = this.nextRev();
        this.run("UPDATE channels SET rev = ? WHERE channel_id = ?", rev, channelId);
        this.flag(rev, now, { channelId });
      },
      canRing: async (ownerId, personId) => {
        const answer = await ownerGateStub(this.env.OWNER_GATES, ownerId).socialInternal("social.canRing", { personId });
        if (!answer.ok) throw new HubError("UNAVAILABLE", "Couldn't reach this person. Try calling again.");
        return "value" in answer && answer.value === true;
      },
      push: async (ownerId, payload) => {
        await ownerGateStub(this.env.OWNER_GATES, ownerId).socialInternal("social.hubCall", payload);
      },
      defer: (work) => this.ctx.waitUntil(work),
      closedTo: (personId) => this.kind() === "dm" && this.closedBy().some((id) => id !== personId),
      hiddenFrom: (personId) => (this.kind() === "dm" ? (this.hiddenBy().find((id) => id !== personId) ?? null) : null),
    };
  }

  /** Calls: join, signal, update, leave, decline, state (social/calls/hub-calls.ts). */
  async call(input: HubCallInput): Promise<HubResult<unknown>> {
    return await this.guard(() => this.calls.handle(input));
  }

  private all<T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]): T[] {
    return this.sql.exec<T>(query, ...params).toArray();
  }

  private one<T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]): T | null {
    return this.all<T>(query, ...params)[0] ?? null;
  }

  private run(query: string, ...params: SqlValue[]): void {
    this.sql.exec(query, ...params);
  }

  private meta(key: string): string | null {
    return this.one<{ v: string }>("SELECT v FROM meta WHERE k = ?", key)?.v ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.run("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", key, value);
  }

  private hubId(): string {
    return this.meta("id") ?? fail("NOT_FOUND", "This conversation doesn't exist.");
  }

  private kind(): HubKind {
    return hubKindOf(this.hubId());
  }

  private nextRev(): number {
    const rev = Number(this.meta("rev") ?? "0") + 1;
    this.setMeta("rev", String(rev));
    return rev;
  }

  private currentRev(): number {
    return Number(this.meta("rev") ?? "0");
  }

  private deleted(): boolean {
    return this.meta("deleted") === "1";
  }

  private async guard<T>(run: () => T | Promise<T>): Promise<HubResult<T>> {
    try {
      const value = await run();
      await this.armAlarm();
      return { ok: true, value };
    } catch (error) {
      await this.armAlarm().catch(() => undefined);
      if (error instanceof HubError) return { ok: false, code: error.code, message: error.message, reason: error.reason };
      console.error(JSON.stringify({ event: "social_hub_failed", ...messageFailure(error) }));
      return { ok: false, code: "INTERNAL", message: "Messages hit an error. Try again." };
    }
  }

  private member(personId: string): MemberRow | null {
    return this.one<MemberRow>("SELECT * FROM members WHERE person_id = ?", personId);
  }

  private activeMember(personId: string): MemberRow {
    if (this.deleted()) fail("NOT_FOUND", "This conversation no longer exists.");
    const row = this.member(personId);
    if (!row || row.state !== "active") fail("FORBIDDEN", "You're not in this conversation.");
    return row!;
  }

  private requireRole(personId: string, role: SocialRole): MemberRow {
    const row = this.activeMember(personId);
    if (ROLE_RANK[row.role] < ROLE_RANK[role]) {
      fail("FORBIDDEN", role === "owner" ? "Only the owner can do that." : "Only admins can do that.");
    }
    return row;
  }

  private activeCount(): number {
    return this.one<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE state = 'active'")?.n ?? 0;
  }

  private channel(channelId: string): ChannelRow {
    const row = this.one<ChannelRow>("SELECT * FROM channels WHERE channel_id = ?", channelId);
    if (!row || row.deleted) fail("NOT_FOUND", "This channel doesn't exist.");
    return row!;
  }

  private upsertMember(identity: HubIdentity, role: SocialRole, now: number, rev: number): void {
    this.run(
      `INSERT INTO members (person_id, owner_id, handle, name, avatar_url, role, state, joined_at, profile_rev)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET owner_id = excluded.owner_id, handle = excluded.handle, name = excluded.name,
         avatar_url = excluded.avatar_url, role = excluded.role, state = 'active', joined_at = excluded.joined_at,
         left_at = NULL, profile_rev = excluded.profile_rev, gone = 0`,
      identity.id,
      identity.ownerId,
      identity.handle,
      identity.name,
      identity.avatarUrl,
      role,
      now,
      rev,
    );
  }

  private appendSystem(channelId: string, event: SocialSystemEvent, now: number, rev: number): number {
    const channel = this.one<ChannelRow>("SELECT * FROM channels WHERE channel_id = ?", channelId);
    if (!channel) return 0;
    const seq = channel.last_seq + 1;
    this.run(
      `INSERT INTO messages (channel_id, seq, id, rev, author_id, text, system, created_at)
       VALUES (?, ?, ?, ?, NULL, '', ?, ?)`,
      channelId,
      seq,
      `m_${crypto.randomUUID().replaceAll("-", "")}`,
      rev,
      JSON.stringify(event),
      now,
    );
    this.run("UPDATE channels SET last_seq = ?, rev = ? WHERE channel_id = ?", seq, rev, channelId);
    return seq;
  }

  private systemChannel(): string {
    if (this.kind() !== "community") return MAIN_CHANNEL;
    return this.meta("general") ?? MAIN_CHANNEL;
  }

  private flag(rev: number, now: number, options: { channelId?: string; mentions?: readonly string[]; persons?: readonly string[] } = {}): void {
    const community = this.kind() === "community";
    if (!community || options.channelId === undefined) {
      this.run("UPDATE members SET want_rev = ?, next_at = ? WHERE state = 'active' AND gone = 0", rev, now);
    } else {
      this.run(
        `UPDATE members SET want_rev = ?, next_at = ?
         WHERE state = 'active' AND gone = 0 AND person_id IN (${this.channelAudience(options.channelId)})
           AND ((focus_channel = ? AND focus_until > ?) OR person_id IN (SELECT value FROM json_each(?)))`,
        rev,
        now,
        options.channelId,
        now,
        JSON.stringify(options.mentions ?? []),
      );
      this.run(
        `INSERT INTO heads (channel_id, due_at) VALUES (?, ?) ON CONFLICT (channel_id) DO UPDATE SET
           again = CASE WHEN heads.cursor <> '' THEN 1 ELSE heads.again END,
           due_at = CASE WHEN heads.cursor <> '' OR heads.due_at IS NOT NULL THEN heads.due_at ELSE MAX(?, heads.sent_at + ?) END`,
        options.channelId,
        now,
        now,
        HEAD_COALESCE_MS,
      );
    }
    for (const personId of options.persons ?? []) {
      this.run("UPDATE members SET want_rev = ?, next_at = ? WHERE person_id = ? AND gone = 0", rev, now, personId);
    }
  }

  private async armAlarm(): Promise<void> {
    const delivery =
      this.one<{ at: number | null }>(
        "SELECT MIN(at) AS at FROM (SELECT MIN(next_at) AS at FROM members WHERE next_at IS NOT NULL UNION ALL SELECT MIN(due_at) FROM replaced_pictures UNION ALL SELECT MIN(until) FROM activity UNION ALL SELECT MIN(due_at) FROM heads UNION ALL SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'erase_due')",
      )?.at ?? null;
    const calls = this.calls.nextAt();
    const files = this.one<{ at: number | null }>("SELECT MIN(at) AS at FROM (SELECT MIN(due_at) AS at FROM sent_storage UNION ALL SELECT MIN(due_at) FROM attachment_trash)")?.at;
    const next = Math.min(delivery ?? Infinity, calls ?? Infinity, files ?? Infinity);
    if (!Number.isFinite(next)) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > next) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  private messageOf(row: MessageRow, reactions: Map<string, Array<{ emoji: string; people: string[]; emote?: { name: string; url: string } }>>, attachments: SocialAttachment[]): HubMessage {
    let replyTo: SocialMessagePreview | null = null;
    if (row.reply_to !== null) {
      const target = this.one<MessageRow>("SELECT * FROM messages WHERE channel_id = ? AND seq = ?", row.channel_id, row.reply_to);
      if (target) replyTo = this.previewOf(target);
    }
    return {
      id: row.id,
      seq: row.seq,
      channelId: row.channel_id,
      rev: row.rev,
      authorId: row.author_id,
      ...(row.via === "stella" ? { via: "stella" as const } : {}),
      text: row.deleted ? "" : row.text,
      attachments: row.deleted ? [] : attachments,
      replyTo,
      reactions: row.deleted ? [] : this.reactionsOf(row, reactions.get(`${row.channel_id}:${row.seq}`) ?? []),
      mentions: parseJson<string[]>(row.mentions, []),
      system: parseJson<SocialSystemEvent | null>(row.system, null),
      createdAt: row.created_at,
      editedAt: row.edited_at,
      deleted: row.deleted === 1,
      pinned: row.pinned_at !== null && row.deleted === 0,
      linkPreview: row.deleted ? null : parseJson<HubLinkPreview | null>(row.link_preview, null),
      emotes: row.deleted ? {} : parseJson<Record<string, string>>(row.emotes, {}),
    };
  }

  /** A legacy `:name:` reaction draws from the message's own emotes, as it did before reactions carried theirs. */
  private reactionsOf(row: MessageRow, list: Array<{ emoji: string; people: string[]; emote?: { name: string; url: string } }>) {
    if (!row.emotes || !list.some((reaction) => !reaction.emote && reaction.emoji.startsWith(":"))) return list;
    const inline = parseJson<Record<string, string>>(row.emotes, {});
    return list.map((reaction) => {
      const name = reaction.emote ? undefined : /^:([a-z0-9_]{2,32}):$/u.exec(reaction.emoji)?.[1];
      return name && inline[name] ? { ...reaction, emote: { name, url: inline[name]! } } : reaction;
    });
  }

  private namesIn(event: SocialSystemEvent): Record<string, string> {
    const ids = [
      ..."actorId" in event ? [event.actorId] : [],
      ..."targetIds" in event ? event.targetIds : [],
      ..."targetId" in event ? [event.targetId] : [],
    ];
    if (ids.length === 0) return {};
    return Object.fromEntries(
      this.all<{ person_id: string; name: string }>("SELECT person_id, name FROM members WHERE person_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)).map(
        (row) => [row.person_id, row.name],
      ),
    );
  }

  private systemText(event: SocialSystemEvent): string {
    const name = (id: string) => this.member(id)?.name ?? "Someone";
    switch (event.event) {
      case "created":
        return `${name(event.actorId)} started this`;
      case "joined":
        return `${name(event.actorId)} joined`;
      case "added":
        return `${name(event.actorId)} added ${event.targetIds.map(name).join(", ")}`;
      case "left":
        return `${name(event.actorId)} left`;
      case "removed":
        return `${name(event.actorId)} removed ${name(event.targetId)}`;
      case "renamed":
        return `${name(event.actorId)} renamed this to ${event.title}`;
      case "pinned":
        return `${name(event.actorId)} pinned a message`;
      case "call_started":
        return `${name(event.actorId)} started a call`;
      case "call_ended": {
        if (event.durationMs <= 0) return "Missed call";
        const minutes = Math.round(event.durationMs / 60_000);
        return minutes < 1 ? "Call ended" : minutes < 60 ? `Call ended · ${minutes} min` : `Call ended · ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
      }
    }
  }

  private previewOf(row: MessageRow): SocialMessagePreview {
    const system = parseJson<SocialSystemEvent | null>(row.system, null);
    const author = row.author_id ? this.member(row.author_id) : null;
    const attachments = parseJson<SocialAttachment[]>(row.attachments, []);
    return {
      seq: row.seq,
      at: row.created_at,
      authorId: row.author_id,
      authorName: system ? "" : (author?.name ?? "Deleted account"),
      authorHandle: system ? null : (author?.handle ?? null),
      text: system ? this.systemText(system) : socialMessagePreviewText({ text: row.text, attachments, deleted: row.deleted === 1 }),
      ...(system ? { system, names: this.namesIn(system) } : {}),
      ...(!system && row.deleted !== 1 && !row.text.trim() && attachments.length
        ? { attachments: { count: attachments.length, image: attachments[0]!.contentType.startsWith("image/"), name: attachments[0]!.name } }
        : {}),
      ...(!system && row.deleted !== 1 && row.emotes ? previewEmotes(row.text, parseJson<Record<string, string>>(row.emotes, {})) : {}),
    };
  }

  /** `viewer` gets the clientId back on their own messages. */
  private render(rows: MessageRow[], viewer?: string): HubMessage[] {
    if (rows.length === 0) return [];
    const seqsByChannel = new Map<string, number[]>();
    for (const row of rows) seqsByChannel.set(row.channel_id, [...(seqsByChannel.get(row.channel_id) ?? []), row.seq]);
    const reactions = new Map<string, Array<{ emoji: string; people: string[]; emote?: { name: string; url: string } }>>();
    const found = [...seqsByChannel].flatMap(([channelId, seqs]) =>
      this.all<{ channel_id: string; seq: number; emoji: string; people: string; first: number }>(
        `SELECT channel_id, seq, emoji, json_group_array(person_id) AS people, MIN(at) AS first FROM reactions
          WHERE channel_id = ? AND seq IN (SELECT value FROM json_each(?))
          GROUP BY channel_id, seq, emoji`,
        channelId,
        JSON.stringify(seqs),
      ),
    );
    const drawn = new Map<string, { name: string; url: string }>(
      [...seqsByChannel].flatMap(([channelId, seqs]) =>
        this.all<{ channel_id: string; seq: number; emoji: string; name: string; url: string }>(
          "SELECT channel_id, seq, emoji, name, url FROM reaction_emotes WHERE channel_id = ? AND seq IN (SELECT value FROM json_each(?))",
          channelId,
          JSON.stringify(seqs),
        ).map((row) => [`${row.channel_id}:${row.seq}:${row.emoji}`, { name: row.name, url: row.url }] as const),
      ),
    );
    for (const reaction of found.sort((a, b) => a.first - b.first)) {
      const key = `${reaction.channel_id}:${reaction.seq}`;
      const list = reactions.get(key) ?? [];
      const emote = drawn.get(`${key}:${reaction.emoji}`);
      list.push({ emoji: reaction.emoji, people: parseJson<string[]>(reaction.people, []), ...(emote ? { emote } : {}) });
      reactions.set(key, list);
    }
    return rows.map((row) => {
      const message = this.messageOf(row, reactions, parseJson<SocialAttachment[]>(row.attachments, []));
      return viewer && row.author_id === viewer && row.client_id ? { ...message, clientId: row.client_id } : message;
    });
  }

  private personOf(row: MemberRow): HubPerson {
    return {
      id: row.person_id,
      handle: row.handle,
      name: row.name,
      avatarUrl: row.avatar_url,
      ...(row.show_active ? { activeAt: row.active_at, awayAt: row.away_at } : { showActive: false }),
      ...(row.status ? { status: row.status } : {}),
    };
  }

  private general(): string {
    return this.kind() === "community" ? (this.meta("general") ?? MAIN_CHANNEL) : MAIN_CHANNEL;
  }

  private inChannel(personId: string, channel: ChannelRow): boolean {
    if (this.kind() !== "community" || channel.channel_id === this.general()) return true;
    return this.one("SELECT 1 AS x FROM channel_members WHERE channel_id = ? AND person_id = ?", channel.channel_id, personId) !== null;
  }

  private canReadChannel(personId: string, channel: ChannelRow): boolean {
    return !channel.private || this.inChannel(personId, channel);
  }

  private channelAudience(channelId: string): string {
    return this.kind() !== "community" || channelId === this.general()
      ? "SELECT person_id FROM members WHERE state = 'active'"
      : `SELECT person_id FROM channel_members WHERE channel_id = '${channelId.replace(/[^a-z2-7]/gu, "")}'`;
  }

  private channelInfo(channel: ChannelRow, personId: string): HubChannel {
    let last = channel.last_seq
      ? this.one<MessageRow>("SELECT * FROM messages WHERE channel_id = ? AND seq = ?", channel.channel_id, channel.last_seq)
      : null;
    if (last?.hidden_from === personId) {
      last = this.one<MessageRow>(
        "SELECT * FROM messages WHERE channel_id = ? AND (hidden_from IS NULL OR hidden_from <> ?) ORDER BY seq DESC LIMIT 1",
        channel.channel_id,
        personId,
      );
    }
    return {
      id: channel.channel_id,
      name: channel.name,
      lastSeq: channel.last_seq,
      lastAt: last?.created_at ?? channel.created_at,
      last: last ? this.previewOf(last) : null,
      topic: channel.topic,
      private: channel.private === 1,
      joined: this.inChannel(personId, channel),
      general: channel.channel_id === this.general(),
      call: this.calls.summary(channel.channel_id, personId),
      recent: this.recentOf(channel.channel_id),
    };
  }

  private recentOf(channelId: string): HubRecent {
    return this.all<{ seq: number; author_id: string | null; system: string | null }>(
      "SELECT seq, author_id, system FROM messages WHERE channel_id = ? ORDER BY seq DESC LIMIT ?",
      channelId,
      HUB_RECENT_SEQS,
    ).map((row) => ({ seq: row.seq, author: row.system ? null : row.author_id }));
  }

  private summaryFor(personId: string): HubSummary {
    const hubId = this.hubId();
    const kind = hubKindOf(hubId);
    const me = this.member(personId);
    const channels: HubChannel[] = this.all<ChannelRow>("SELECT * FROM channels WHERE deleted = 0 ORDER BY created_at, channel_id")
      .map((channel) => this.channelInfo(channel, personId))
      .filter((channel) => channel.joined);
    return {
      hubId,
      kind,
      title: this.meta("title") ?? "",
      pictureUrl: this.meta("picture") || null,
      memberCount: this.activeCount(),
      createdAt: Number(this.meta("created_at") ?? "0"),
      deleted: this.deleted(),
      open: kind === "dm" ? this.meta("open") === "1" : !this.deleted(),
      peerIds: kind === "dm" ? this.all<{ person_id: string }>("SELECT person_id FROM members ORDER BY person_id").map((row) => row.person_id) : [],
      me: me ? { role: me.role, state: me.state, joinedAt: me.joined_at } : null,
      channels,
    };
  }

  private visibleUntil(member: MemberRow): number {
    return member.state === "active" ? Number.MAX_SAFE_INTEGER : (member.left_at ?? 0);
  }

  private reader(personId: string): MemberRow {
    const member = this.member(personId);
    if (!member || member.state === "banned" || (member.state !== "active" && this.kind() === "community")) {
      fail("FORBIDDEN", "You're not in this conversation.");
    }
    if (this.deleted()) fail("NOT_FOUND", "This conversation no longer exists.");
    return member!;
  }

  async init(input: {
    hubId: string;
    creator: HubIdentity;
    members: HubIdentity[];
    title?: string;
    generalName?: string;
  }): Promise<HubResult<HubSummary>> {
    return await this.guard(() => {
      const existing = this.meta("id");
      const kind = hubKindOf(input.hubId);
      const now = Date.now();
      if (existing) {
        if (existing !== input.hubId) fail("CONFLICT", "This conversation id is taken.");
        if (kind !== "dm") {
          if (this.member(input.creator.id)?.role !== "owner") fail("CONFLICT", "This conversation already exists.");
          return this.summaryFor(input.creator.id);
        }
        if (this.deleted()) fail("NOT_FOUND", "This conversation no longer exists.");
        const rev = this.nextRev();
        for (const identity of [input.creator, ...input.members]) {
          const row = this.member(identity.id);
          if (!row) this.upsertMember(identity, "member", now, rev);
          else this.run("UPDATE members SET state = 'active', left_at = NULL, gone = 0 WHERE person_id = ?", identity.id);
        }
        if (kind === "dm") this.setClosed(input.creator.id, false);
        this.flag(rev, now);
        return this.summaryFor(input.creator.id);
      }
      const max = kind === "community" ? SOCIAL_LIMITS.communityMaxMembers : SOCIAL_LIMITS.groupMaxMembers;
      if (kind === "dm" && input.members.length !== 1) fail("BAD_REQUEST", "A direct conversation has two people.");
      if (1 + input.members.length > max) fail("BAD_REQUEST", `A group can have at most ${max} people.`);
      this.ctx.storage.transactionSync(() => {
        this.setMeta("id", input.hubId);
        this.setMeta("created_at", String(now));
        this.setMeta("title", (input.title ?? "").slice(0, SOCIAL_LIMITS.titleMaxChars));
        this.setMeta("open", "1");
        const rev = this.nextRev();
        const creatorRole: SocialRole = kind === "dm" ? "member" : "owner";
        this.upsertMember(input.creator, creatorRole, now, rev);
        for (const identity of input.members) {
          if (identity.id !== input.creator.id) this.upsertMember(identity, "member", now, rev);
        }
        const channelId = kind === "community" ? newChannelId() : MAIN_CHANNEL;
        this.run(
          "INSERT INTO channels (channel_id, name, created_at, rev) VALUES (?, ?, ?, ?)",
          channelId,
          kind === "community" ? (input.generalName ?? "general") : "",
          now,
          rev,
        );
        if (kind === "community") this.setMeta("general", channelId);
        if (kind !== "dm") {
          this.appendSystem(channelId, { event: "created", actorId: input.creator.id }, now, rev);
          if (input.members.length > 0) {
            this.appendSystem(channelId, { event: "added", actorId: input.creator.id, targetIds: input.members.map((m) => m.id) }, now, rev);
          }
        }
        this.flag(rev, now);
      });
      return this.summaryFor(input.creator.id);
    });
  }

  async summary(input: { personId: string }): Promise<HubResult<HubSummary>> {
    return await this.guard(() => {
      this.hubId();
      return this.summaryFor(input.personId);
    });
  }

  /** People who closed this direct conversation (blocked, unfriended without a shared team, or left); "*" is a closure from before closures were per person. */
  private closedBy(): string[] {
    const raw = this.meta("closed_by");
    if (raw === null) return this.meta("open") === "0" ? ["*"] : [];
    return JSON.parse(raw) as string[];
  }

  private setClosed(personId: string, closed: boolean): boolean {
    const before = this.closedBy();
    const after = closed ? [...new Set([...before, personId])] : before.filter((id) => id !== personId && id !== "*");
    if (after.length === before.length && after.every((id, index) => id === before[index])) return false;
    this.setMeta("closed_by", JSON.stringify(after));
    this.setMeta("open", after.length === 0 ? "1" : "0");
    return true;
  }

  private hiddenBy(): string[] {
    return parseJson<string[]>(this.meta("hidden_by"), []);
  }

  private seenBy(rows: MessageRow[], personId: string): MessageRow[] {
    return rows.filter((row) => row.hidden_from !== personId);
  }

  /** A block in a direct conversation: the other person can still post, and what they post never reaches the blocker. */
  async hide(input: { hubId: string; personId: string; on: boolean }): Promise<HubResult<null>> {
    return await this.guard(() => {
      if (hubKindOf(input.hubId) !== "dm") return null;
      const before = this.hiddenBy();
      const after = input.on ? [...new Set([...before, input.personId])] : before.filter((id) => id !== input.personId);
      if (after.length !== before.length) this.setMeta("hidden_by", JSON.stringify(after));
      return null;
    });
  }

  async setOpen(input: { open: boolean; personId?: string }): Promise<HubResult<null>> {
    return await this.guard(() => {
      if (this.kind() !== "dm") return null;
      const changed = input.personId
        ? this.setClosed(input.personId, !input.open)
        : input.open
          ? this.closedBy().reduce((any, id) => this.setClosed(id, false) || any, false)
          : this.setClosed("*", true);
      if (changed) this.flag(this.nextRev(), Date.now());
      // A closed direct conversation (a block, or no longer friends) can't keep a call going.
      if (changed && !input.open) this.ctx.waitUntil(this.calls.drop(null));
      return null;
    });
  }

  private audienceNamesStella(channelId: string): boolean {
    return this.all<{ name: string }>(`SELECT name FROM members WHERE state = 'active' AND person_id IN (${this.channelAudience(channelId)})`)
      .some((member) => nameReadsStella(member.name));
  }

  /** Revalidate an already queued mention at the source, never against a lagging owner copy. */
  async currentMention(input: { personId: string; channelId: string; seq: number }): Promise<HubResult<string | null>> {
    return await this.guard(() => {
      if (this.deleted() || this.member(input.personId)?.state !== "active") return null;
      const channel = this.one<ChannelRow>("SELECT * FROM channels WHERE channel_id = ? AND deleted = 0", input.channelId);
      if (!channel || !this.inChannel(input.personId, channel)) return null;
      const row = this.one<{ text: string }>(
        "SELECT text FROM messages WHERE channel_id = ? AND seq = ? AND author_id = ? AND deleted = 0 AND via IS NULL AND system IS NULL",
        input.channelId, input.seq, input.personId,
      );
      const asked = row && stellaAsked(row.text);
      return row && (asked === "handle" || (asked === "word" && !this.audienceNamesStella(input.channelId))) ? row.text : null;
    });
  }

  /** A lost acknowledgement must be recoverable even when that last file filled its sender's Drive. */
  async postReceipt(input: { personId: string; channelId: string; clientId: string }): Promise<HubResult<{ id: string; seq: number; createdAt: number } | null>> {
    return this.guard(() => {
      this.activeMember(input.personId);
      return this.one<{ id: string; seq: number; createdAt: number }>(
        "SELECT id, seq, created_at AS createdAt FROM messages WHERE author_id = ? AND channel_id = ? AND client_id = ?",
        input.personId, input.channelId, input.clientId,
      );
    });
  }

  async post(input: HubPostInput): Promise<HubResult<{ message: HubMessage; repeated: boolean; storage?: HubStorage; stellaNamed?: boolean }>> {
    return await this.guard(() => {
      const author = this.activeMember(input.author.id);
      const kind = this.kind();
      if (kind === "dm") {
        if (this.closedBy().some((id) => id !== author.person_id)) fail("FORBIDDEN", "You can only message friends and people on your teams.");
        this.setClosed(author.person_id, false);
      }
      const repeat = this.one<MessageRow>(
        "SELECT * FROM messages WHERE author_id = ? AND client_id = ?",
        input.author.id,
        input.clientId,
      );
      if (repeat && repeat.channel_id !== input.channelId) fail("CONFLICT", "This message id was already used in another conversation.");
      if (repeat) return { message: this.render([repeat], author.person_id)[0]!, repeated: true, storage: this.sentStorage(author.person_id) };
      const attachmentIds = input.attachments.map((attachment) => attachment.id);
      if (new Set(attachmentIds).size !== attachmentIds.length) fail("BAD_REQUEST", "The same file is attached twice.");
      if (attachmentIds.length && this.one("SELECT 1 AS x FROM attachments WHERE attachment_id IN (SELECT value FROM json_each(?))", JSON.stringify(attachmentIds))) {
        fail("CONFLICT", "One of these files went out in another message. Attach it again to send it here.");
      }
      const channel = this.channel(input.channelId);
      if (!this.inChannel(author.person_id, channel)) fail("FORBIDDEN", "Join this channel to post in it.");
      const text = input.text;
      if (text.length > SOCIAL_LIMITS.messageMaxChars) fail("BAD_REQUEST", `Messages are limited to ${SOCIAL_LIMITS.messageMaxChars} characters.`);
      if (input.attachments.length > SOCIAL_LIMITS.attachmentsPerMessage) fail("BAD_REQUEST", "Too many attachments.");
      if (!text.trim() && input.attachments.length === 0) fail("BAD_REQUEST", "A message needs text or an attachment.");
      if (input.replyToSeq !== undefined && !this.one("SELECT 1 AS x FROM messages WHERE channel_id = ? AND seq = ?", channel.channel_id, input.replyToSeq)) {
        fail("BAD_REQUEST", "The message you replied to doesn't exist.");
      }
      const handles = new Set<string>();
      for (const match of text.matchAll(MENTION_PATTERN)) handles.add(match[2]!.toLowerCase());
      const audience = this.channelAudience(channel.channel_id);
      const everyone =
        kind === "community" && ROLE_RANK[author.role] >= ROLE_RANK.admin && EVERYONE_PATTERN.test(text);
      const named = everyone
        ? this.all<{ person_id: string }>(`SELECT person_id FROM members WHERE state = 'active' AND person_id <> ? AND person_id IN (${audience})`, author.person_id).map((row) => row.person_id)
        : handles.size
          ? this.all<{ person_id: string }>(
              `SELECT person_id FROM members WHERE state = 'active' AND lower(handle) IN (SELECT value FROM json_each(?)) AND person_id <> ? AND person_id IN (${audience})`,
              JSON.stringify([...handles]),
              author.person_id,
            ).map((row) => row.person_id)
          : [];
      const mentions = everyone || named.length <= MENTIONS_PER_MESSAGE || (kind === "community" && ROLE_RANK[author.role] >= ROLE_RANK.admin) ? named : [];
      const stellaNamed = input.askStellaNamed ? this.audienceNamesStella(channel.channel_id) : undefined;
      const now = Date.now();
      let row!: MessageRow;
      this.ctx.storage.transactionSync(() => {
        const rev = this.nextRev();
        const seq = channel.last_seq + 1;
        if (
          author.handle !== input.author.handle ||
          author.name !== input.author.name ||
          author.avatar_url !== input.author.avatarUrl
        ) {
          this.run(
            "UPDATE members SET handle = ?, name = ?, avatar_url = ?, profile_rev = ? WHERE person_id = ?",
            input.author.handle,
            input.author.name,
            input.author.avatarUrl,
            rev,
            author.person_id,
          );
        }
        const attachments: SocialAttachment[] = input.attachments.map(({ key: _key, ...attachment }) => attachment);
        this.run(
          `INSERT INTO messages (channel_id, seq, id, rev, author_id, via, text, attachments, reply_to, mentions, created_at, client_id, emotes, hidden_from)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          channel.channel_id,
          seq,
          `m_${crypto.randomUUID().replaceAll("-", "")}`,
          rev,
          author.person_id,
          input.via ?? null,
          text,
          JSON.stringify(attachments),
          input.replyToSeq ?? null,
          JSON.stringify(mentions),
          now,
          input.clientId,
          input.emotes && Object.keys(input.emotes).length ? JSON.stringify(input.emotes) : null,
          kind === "dm" ? (this.hiddenBy().find((id) => id !== author.person_id) ?? null) : null,
        );
        for (const attachment of input.attachments) {
          this.run(
            `INSERT OR REPLACE INTO attachments (attachment_id, channel_id, seq, r2_key, name, content_type, bytes, sender_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            attachment.id,
            channel.channel_id,
            seq,
            attachment.key,
            attachment.name,
            attachment.contentType,
            attachment.bytes,
            author.person_id,
          );
        }
        this.run("UPDATE channels SET last_seq = ?, rev = ? WHERE channel_id = ?", seq, rev, channel.channel_id);
        if (text.trim()) this.run("INSERT INTO messages_fts (text, channel_id, seq) VALUES (?, ?, ?)", text, channel.channel_id, seq);
        this.run("DELETE FROM activity WHERE channel_id = ? AND person_id = ? AND (kind = 'typing' OR ? = 'stella')", channel.channel_id, author.person_id, input.via ?? "");
        this.flag(rev, now, { channelId: channel.channel_id, mentions });
        row = this.one<MessageRow>("SELECT * FROM messages WHERE channel_id = ? AND seq = ?", channel.channel_id, seq)!;
      });
      return { message: this.render([row], author.person_id)[0]!, repeated: false, ...(input.attachments.length ? { storage: this.sentStorage(author.person_id) } : {}), ...(stellaNamed !== undefined ? { stellaNamed } : {}) };
    });
  }

  private changeMessage(channelId: string, seq: number, change: (row: MessageRow, rev: number) => void): void {
    const row = this.one<MessageRow>("SELECT * FROM messages WHERE channel_id = ? AND seq = ?", channelId, seq);
    if (!row) fail("NOT_FOUND", "That message doesn't exist.");
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const rev = this.nextRev();
      change(row!, rev);
      this.run("UPDATE messages SET rev = ? WHERE channel_id = ? AND seq = ?", rev, channelId, seq);
      this.run("UPDATE channels SET rev = ? WHERE channel_id = ?", rev, channelId);
      this.flag(rev, now, { channelId });
    });
  }

  async edit(input: { personId: string; channelId: string; seq: number; text: string; emotes?: Record<string, string> }): Promise<HubResult<null>> {
    return await this.guard(() => {
      this.activeMember(input.personId);
      this.channel(input.channelId);
      if (input.text.length > SOCIAL_LIMITS.messageMaxChars) fail("BAD_REQUEST", `Messages are limited to ${SOCIAL_LIMITS.messageMaxChars} characters.`);
      this.changeMessage(input.channelId, input.seq, (row) => {
        if (row.author_id !== input.personId || row.system) fail("FORBIDDEN", "You can only edit your own messages.");
        if (row.deleted) fail("CONFLICT", "That message was deleted.");
        if (!input.text.trim() && parseJson<unknown[]>(row.attachments, []).length === 0) fail("BAD_REQUEST", "A message needs text or an attachment.");
        this.keyLegacyEmoteReactions(row);
        const preview = parseJson<HubLinkPreview | null>(row.link_preview, null);
        if (preview && preview.url !== firstLink(input.text)) {
          // An edit that takes out a link also takes out its old title, description and picture.
          this.run("UPDATE messages SET link_preview = NULL WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
          if (preview.imageAttachmentId) {
            this.run("DELETE FROM attachments WHERE attachment_id = ?", preview.imageAttachmentId);
          }
        }
        const emotes = input.emotes ?? {};
        this.run(
          "UPDATE messages SET text = ?, edited_at = ?, emotes = ? WHERE channel_id = ? AND seq = ?",
          input.text,
          Date.now(),
          Object.keys(emotes).length ? JSON.stringify(emotes) : null,
          row.channel_id,
          row.seq,
        );
        this.run("DELETE FROM messages_fts WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
        if (input.text.trim()) this.run("INSERT INTO messages_fts (text, channel_id, seq) VALUES (?, ?, ?)", input.text, row.channel_id, row.seq);
      });
      return null;
    });
  }

  async remove(input: { personId: string; channelId: string; seq: number; moderator: boolean }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const actor = input.moderator ? this.activeMember(input.personId) : this.reader(input.personId);
      this.channel(input.channelId);
      this.changeMessage(input.channelId, input.seq, (row) => {
        if (input.moderator) {
          const kind = this.kind();
          const allowed = kind === "community" ? ROLE_RANK[actor.role] >= ROLE_RANK.admin : kind === "group" && actor.role === "owner";
          if (!allowed) fail("FORBIDDEN", "Only admins can remove messages.");
        } else if (row.author_id !== input.personId) {
          fail("FORBIDDEN", "You can only delete your own messages.");
        }
        if (row.system) fail("FORBIDDEN", "That message can't be removed.");
        this.run(
          "UPDATE messages SET deleted = 1, text = '', attachments = '[]', emotes = NULL, edited_at = ? WHERE channel_id = ? AND seq = ?",
          Date.now(),
          row.channel_id,
          row.seq,
        );
        this.run("DELETE FROM reactions WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
        this.run("DELETE FROM reaction_emotes WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
        this.run("DELETE FROM messages_fts WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
        this.run("UPDATE messages SET pinned_at = NULL, link_preview = NULL WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
        this.run("DELETE FROM attachments WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
      });
      return null;
    });
  }

  /**
   * Before reactions carried their own pictures, an emote reaction was `:name:` drawn from the message's map. When the
   * map is about to change (an edit), those reactions take their picture with them, keyed by it like new ones.
   */
  private keyLegacyEmoteReactions(row: MessageRow) {
    const inline = parseJson<Record<string, string>>(row.emotes, {});
    for (const { emoji } of this.all<{ emoji: string }>("SELECT DISTINCT emoji FROM reactions WHERE channel_id = ? AND seq = ? AND emoji LIKE ':%'", row.channel_id, row.seq)) {
      const name = /^:([a-z0-9_]{2,32}):$/u.exec(emoji)?.[1];
      const url = name ? inline[name] : undefined;
      const pictureId = url ? pictureIdOfUrl(url) : null;
      if (!name || !url || !pictureId) continue;
      const key = `emote:${pictureId}`;
      this.run("INSERT OR IGNORE INTO reactions (channel_id, seq, emoji, person_id, at) SELECT channel_id, seq, ?, person_id, at FROM reactions WHERE channel_id = ? AND seq = ? AND emoji = ?", key, row.channel_id, row.seq, emoji);
      this.run("DELETE FROM reactions WHERE channel_id = ? AND seq = ? AND emoji = ?", row.channel_id, row.seq, emoji);
      this.run("INSERT OR IGNORE INTO reaction_emotes (channel_id, seq, emoji, name, url) VALUES (?, ?, ?, ?, ?)", row.channel_id, row.seq, key, name, url);
    }
  }

  async react(input: { personId: string; channelId: string; seq: number; emoji: string; on: boolean; emote?: { key: string; name: string; url: string } }): Promise<HubResult<null>> {
    return await this.guard(() => {
      this.activeMember(input.personId);
      if (!this.canReadChannel(input.personId, this.channel(input.channelId))) fail("FORBIDDEN", "This channel is private.");
      // Your own `:name:` joins an older `:name:` chip on this message if there is one; otherwise it is keyed by its picture.
      if (input.on && input.emote && !this.one("SELECT 1 AS x FROM reactions WHERE channel_id = ? AND seq = ? AND emoji = ?", input.channelId, input.seq, input.emoji)) input.emoji = input.emote.key;
      const exists = this.one("SELECT 1 AS x FROM reactions WHERE channel_id = ? AND seq = ? AND emoji = ? AND person_id = ?", input.channelId, input.seq, input.emoji, input.personId);
      if (Boolean(exists) === input.on) return null;
      this.changeMessage(input.channelId, input.seq, (row) => {
        if (row.deleted || row.system) fail("CONFLICT", "You can't react to that message.");
        if (input.on) {
          const distinct = this.all<{ emoji: string }>("SELECT DISTINCT emoji FROM reactions WHERE channel_id = ? AND seq = ?", row.channel_id, row.seq);
          if (!distinct.some((entry) => entry.emoji === input.emoji) && distinct.length >= SOCIAL_LIMITS.distinctReactionsPerMessage) {
            fail("BAD_REQUEST", "That message has as many different reactions as it can hold.");
          }
          const held = distinct.some((entry) => entry.emoji === input.emoji);
          if (input.emoji.startsWith("emote:")) {
            if (!held && input.emote?.key !== input.emoji) fail("BAD_REQUEST", "That emote isn't available here.");
            if (!held) this.run("INSERT OR REPLACE INTO reaction_emotes (channel_id, seq, emoji, name, url) VALUES (?, ?, ?, ?, ?)", row.channel_id, row.seq, input.emoji, input.emote!.name, input.emote!.url);
          } else if (input.emoji.startsWith(":") && !held) {
            fail("BAD_REQUEST", "That emote isn't available here.");
          }
          this.run("INSERT OR IGNORE INTO reactions (channel_id, seq, emoji, person_id, at) VALUES (?, ?, ?, ?, ?)", row.channel_id, row.seq, input.emoji, input.personId, Date.now());
        } else {
          this.run("DELETE FROM reactions WHERE channel_id = ? AND seq = ? AND emoji = ? AND person_id = ?", row.channel_id, row.seq, input.emoji, input.personId);
          if (!this.one("SELECT 1 AS x FROM reactions WHERE channel_id = ? AND seq = ? AND emoji = ?", row.channel_id, row.seq, input.emoji)) {
            this.run("DELETE FROM reaction_emotes WHERE channel_id = ? AND seq = ? AND emoji = ?", row.channel_id, row.seq, input.emoji);
          }
        }
      });
      return null;
    });
  }

  async read(input: { personId: string; channelId: string; beforeSeq?: number; afterSeq?: number; aroundSeq?: number; limit: number; focusUntil?: number }): Promise<
    HubResult<{ messages: HubMessage[]; people: HubPerson[]; hasOlder: boolean; hasNewer: boolean; summary: HubSummary; rev: number; activity: HubActivity[]; channel: HubChannel }>
  > {
    return await this.guard(() => {
      const member = this.reader(input.personId);
      const channel = this.channel(input.channelId);
      if (!this.canReadChannel(member.person_id, channel)) fail("FORBIDDEN", "This channel is private.");
      if (input.focusUntil !== undefined && member.state === "active") {
        this.run("UPDATE members SET focus_channel = ?, focus_until = ? WHERE person_id = ?", channel.channel_id, input.focusUntil, member.person_id);
      }
      const until = this.visibleUntil(member);
      const limit = Math.max(1, Math.min(input.limit, SOCIAL_LIMITS.historyPageMax));
      let rows: MessageRow[];
      if (input.aroundSeq !== undefined) {
        const half = Math.max(CONTEXT_AROUND, Math.floor(limit / 2));
        rows = this.all<MessageRow>(
          "SELECT * FROM messages WHERE channel_id = ? AND seq BETWEEN ? AND ? AND created_at <= ? ORDER BY seq",
          input.channelId,
          input.aroundSeq - half,
          input.aroundSeq + half,
          until,
        );
      } else if (input.afterSeq !== undefined) {
        rows = this.all<MessageRow>(
          "SELECT * FROM messages WHERE channel_id = ? AND seq > ? AND created_at <= ? ORDER BY seq LIMIT ?",
          input.channelId,
          input.afterSeq,
          until,
          limit,
        );
      } else {
        rows = this.all<MessageRow>(
          "SELECT * FROM messages WHERE channel_id = ? AND seq < ? AND created_at <= ? ORDER BY seq DESC LIMIT ?",
          input.channelId,
          input.beforeSeq ?? Number.MAX_SAFE_INTEGER,
          until,
          limit,
        ).reverse();
      }
      const first = rows[0]?.seq ?? input.beforeSeq ?? 1;
      const lastSeen = rows.at(-1)?.seq ?? input.afterSeq ?? channel.last_seq;
      const messages = this.render(this.seenBy(rows, member.person_id), member.person_id);
      return {
        messages,
        people: this.peopleFor(messages),
        hasOlder: first > 1,
        hasNewer: lastSeen < channel.last_seq,
        summary: this.summaryFor(input.personId),
        rev: this.currentRev(),
        activity: this.activityOf(channel.channel_id),
        channel: this.channelInfo(channel, member.person_id),
      };
    });
  }

  private activityOf(channelId: string): HubActivity[] {
    return this.all<{ person_id: string; kind: string; until: number }>(
      "SELECT person_id, kind, until FROM activity WHERE channel_id = ? AND until > ?",
      channelId,
      Date.now(),
    ).map((row) => ({ personId: row.person_id, kind: row.kind === "stella" ? "stella" : "typing", until: row.until }));
  }

  private peopleFor(messages: HubMessage[], extra: string[] = []): HubPerson[] {
    const ids = new Set<string>(extra);
    for (const message of messages) {
      if (message.authorId) ids.add(message.authorId);
      if (message.replyTo?.authorId) ids.add(message.replyTo.authorId);
      for (const id of message.mentions) ids.add(id);
      const system = message.system;
      if (system) {
        if ("actorId" in system) ids.add(system.actorId);
        if (system.event === "added") for (const id of system.targetIds) ids.add(id);
        if (system.event === "removed") ids.add(system.targetId);
      }
    }
    if (ids.size === 0) return [];
    return this.all<MemberRow>("SELECT * FROM members WHERE person_id IN (SELECT value FROM json_each(?))", JSON.stringify([...ids])).map((row) =>
      this.personOf(row),
    );
  }

  /** `clearsUntil`: a clear that arrives after a newer focus (calls can land out of order) leaves that newer focus alone. */
  async focus(input: { personId: string; channelId: string | null; until: number; clearsUntil?: number }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const member = this.member(input.personId);
      if (!member || member.state !== "active") return null;
      if (input.channelId === null && input.clearsUntil !== undefined && member.focus_until > input.clearsUntil) return null;
      if (input.channelId !== null) {
        const channel = this.one<ChannelRow>("SELECT * FROM channels WHERE channel_id = ? AND deleted = 0", input.channelId);
        if (!channel || !this.canReadChannel(input.personId, channel)) return null;
      }
      this.run("UPDATE members SET focus_channel = ?, focus_until = ? WHERE person_id = ?", input.channelId, input.until, input.personId);
      return null;
    });
  }

  async members(input: { personId: string; channelId?: string; cursor?: string; limit: number }): Promise<HubResult<{ members: Array<HubPerson & { role: SocialRole; joinedAt: number }>; cursor: string | null }>> {
    return await this.guard(() => {
      this.activeMember(input.personId);
      const channel = input.channelId ? this.channel(input.channelId) : null;
      if (channel && !this.canReadChannel(input.personId, channel)) fail("FORBIDDEN", "This channel is private.");
      const audience = channel ? this.channelAudience(channel.channel_id) : "SELECT person_id FROM members";
      const [at, id] = (input.cursor ?? "").split("|");
      const limit = Math.max(1, Math.min(input.limit, SOCIAL_LIMITS.membersPageMax));
      const rows = this.all<MemberRow>(
        `SELECT * FROM members WHERE state = 'active' AND person_id IN (${audience}) AND (joined_at > ? OR (joined_at = ? AND person_id > ?))
          ORDER BY joined_at, person_id LIMIT ?`,
        Number(at || "-1"),
        Number(at || "-1"),
        id ?? "",
        limit + 1,
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        members: page.map((row) => ({ ...this.personOf(row), role: row.role, joinedAt: row.joined_at })),
        cursor: rows.length > limit && last ? `${last.joined_at}|${last.person_id}` : null,
      };
    });
  }

  async addMembers(input: { personId: string; members: HubIdentity[] }): Promise<HubResult<HubSummary>> {
    return await this.guard(() => {
      if (this.kind() !== "group") fail("BAD_REQUEST", "People can only be added to groups.");
      this.activeMember(input.personId);
      const fresh = input.members.filter((identity) => this.member(identity.id)?.state !== "active");
      if (fresh.length === 0) return this.summaryFor(input.personId);
      if (this.activeCount() + fresh.length > SOCIAL_LIMITS.groupMaxMembers) {
        fail("BAD_REQUEST", `A group can have at most ${SOCIAL_LIMITS.groupMaxMembers} people.`);
      }
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        const rev = this.nextRev();
        for (const identity of fresh) this.upsertMember(identity, "member", now, rev);
        this.appendSystem(MAIN_CHANNEL, { event: "added", actorId: input.personId, targetIds: fresh.map((m) => m.id) }, now, rev);
        this.flag(rev, now);
      });
      return this.summaryFor(input.personId);
    });
  }

  private departMember(personId: string, state: HubMemberState, event: SocialSystemEvent | null): void {
    const member = this.member(personId);
    if (!member || member.state !== "active") return;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const rev = this.nextRev();
      this.run("UPDATE members SET state = ?, left_at = ?, focus_channel = NULL, focus_until = 0 WHERE person_id = ?", state, now, personId);
      this.run("DELETE FROM channel_members WHERE person_id = ?", personId);
      this.run("DELETE FROM activity WHERE person_id = ?", personId);
      if (member.role === "owner") this.passOwnership(rev);
      if (event) this.appendSystem(this.systemChannel(), event, now, rev);
      if (this.kind() === "dm") this.setClosed(personId, true);
      this.flag(rev, now, { persons: [personId] });
    });
    this.ctx.waitUntil(this.calls.drop(personId));
  }

  private passOwnership(_rev: number): void {
    if (this.kind() === "dm") return;
    const heir =
      (this.kind() === "community"
        ? this.one<{ person_id: string }>("SELECT person_id FROM members WHERE state = 'active' AND role = 'admin' ORDER BY joined_at, person_id LIMIT 1")
        : null) ?? this.one<{ person_id: string }>("SELECT person_id FROM members WHERE state = 'active' ORDER BY joined_at, person_id LIMIT 1");
    if (heir) this.run("UPDATE members SET role = 'owner' WHERE person_id = ?", heir.person_id);
  }

  async leave(input: { personId: string }): Promise<HubResult<null>> {
    return await this.guard(() => {
      this.hubId();
      if (!this.member(input.personId)) fail("NOT_FOUND", "You're not in this conversation.");
      this.departMember(input.personId, "left", this.kind() === "dm" ? null : { event: "left", actorId: input.personId });
      // A team nobody is on any more can't be read by anyone (a team's history is for its members), so it goes, files and all.
      if (this.kind() === "community" && this.activeCount() === 0 && !this.deleted()) {
        this.wipe();
        this.ctx.waitUntil(this.eraseNow());
      }
      return null;
    });
  }

  async removeMember(input: { personId: string; targetId: string; ban: boolean }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const kind = this.kind();
      if (kind === "dm") fail("BAD_REQUEST", "No one can be removed from a direct conversation.");
      const actor = this.activeMember(input.personId);
      if (input.targetId === input.personId) fail("BAD_REQUEST", "Leave instead.");
      const target = this.member(input.targetId);
      if (kind === "group") {
        if (actor.role !== "owner") fail("FORBIDDEN", "Only the group's owner can remove people.");
      } else {
        if (ROLE_RANK[actor.role] < ROLE_RANK.admin) fail("FORBIDDEN", "Only admins can remove people.");
        if (target && ROLE_RANK[target.role] >= ROLE_RANK[actor.role]) fail("FORBIDDEN", "You can't remove someone with the same role or higher.");
      }
      if (input.ban && kind === "community") {
        this.run("INSERT OR REPLACE INTO bans (person_id, at, by) VALUES (?, ?, ?)", input.targetId, Date.now(), input.personId);
      }
      if (!target || target.state !== "active") {
        if (target && input.ban) this.run("UPDATE members SET state = 'banned' WHERE person_id = ?", input.targetId);
        return null;
      }
      this.departMember(input.targetId, input.ban && kind === "community" ? "banned" : "removed", {
        event: "removed",
        actorId: input.personId,
        targetId: input.targetId,
      });
      return null;
    });
  }

  async unban(input: { personId: string; targetId: string }): Promise<HubResult<null>> {
    return await this.guard(() => {
      this.requireRole(input.personId, "admin");
      this.run("DELETE FROM bans WHERE person_id = ?", input.targetId);
      this.run("UPDATE members SET state = 'removed' WHERE person_id = ? AND state = 'banned'", input.targetId);
      return null;
    });
  }

  async bans(input: { personId: string }): Promise<HubResult<{ bans: Array<{ id: string; at: number; person: HubPerson | null }> }>> {
    return await this.guard(() => {
      if (this.kind() !== "community") fail("BAD_REQUEST", "Only teams have bans.");
      this.requireRole(input.personId, "admin");
      const rows = this.all<MemberRow & { ban_id: string; ban_at: number }>(
        "SELECT members.*, bans.person_id AS ban_id, bans.at AS ban_at FROM bans LEFT JOIN members ON members.person_id = bans.person_id ORDER BY bans.at DESC LIMIT 500",
      );
      return { bans: rows.map((row) => ({ id: row.ban_id, at: row.ban_at, person: row.person_id ? this.personOf(row) : null })) };
    });
  }

  async setRole(input: { personId: string; targetId: string; role: Exclude<SocialRole, "owner"> }): Promise<HubResult<null>> {
    return await this.guard(() => {
      if (this.kind() !== "community") fail("BAD_REQUEST", "Roles exist only in communities.");
      this.requireRole(input.personId, "owner");
      const target = this.activeMember(input.targetId);
      if (target.role === "owner") fail("FORBIDDEN", "The owner's role can't change.");
      if (target.role === input.role) return null;
      const now = Date.now();
      const rev = this.nextRev();
      this.run("UPDATE members SET role = ? WHERE person_id = ?", input.role, input.targetId);
      this.flag(rev, now, { persons: [input.targetId] });
      return null;
    });
  }

  async join(input: { member: HubIdentity; byPersonId?: string }): Promise<HubResult<HubSummary>> {
    return await this.guard(() => {
      const kind = this.kind();
      if (kind !== "community" && kind !== "group") fail("BAD_REQUEST", "Only teams and groups can be joined.");
      if (input.byPersonId !== undefined) {
        if (kind !== "community") fail("BAD_REQUEST", "Add people to a group instead.");
        this.requireRole(input.byPersonId, "admin");
      }
      if (this.deleted()) fail("NOT_FOUND", "This community no longer exists.");
      if (this.one("SELECT 1 AS x FROM bans WHERE person_id = ?", input.member.id)) fail("FORBIDDEN", "You can't join this community.");
      const current = this.member(input.member.id);
      if (current?.state === "active") return this.summaryFor(input.member.id);
      if (kind === "group" && current?.state === "removed") fail("FORBIDDEN", "You can't join this group.");
      const cap = kind === "group" ? SOCIAL_LIMITS.groupMaxMembers : SOCIAL_LIMITS.communityMaxMembers;
      if (this.activeCount() >= cap) fail("CONFLICT", kind === "group" ? "This group is full." : "This community is full.");
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        const rev = this.nextRev();
        this.upsertMember(input.member, "member", now, rev);
        this.appendSystem(
          this.systemChannel(),
          input.byPersonId ? { event: "added", actorId: input.byPersonId, targetIds: [input.member.id] } : { event: "joined", actorId: input.member.id },
          now,
          rev,
        );
        this.flag(rev, now, { channelId: this.systemChannel(), persons: [input.member.id] });
      });
      return this.summaryFor(input.member.id);
    });
  }

  async update(input: { personId: string; title?: string; pictureUrl?: string | null }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const kind = this.kind();
      if (kind === "dm") fail("BAD_REQUEST", "Direct conversations have no title.");
      if (kind === "community") this.requireRole(input.personId, "admin");
      else this.activeMember(input.personId);
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        const rev = this.nextRev();
        if (input.title !== undefined && input.title !== (this.meta("title") ?? "")) {
          this.setMeta("title", input.title.slice(0, SOCIAL_LIMITS.titleMaxChars));
          if (kind === "group") this.appendSystem(MAIN_CHANNEL, { event: "renamed", actorId: input.personId, title: input.title }, now, rev);
        }
        if (input.pictureUrl !== undefined) {
          const replaced = pictureIdOfUrl(this.meta("picture"));
          this.setMeta("picture", input.pictureUrl ?? "");
          if (replaced && replaced !== pictureIdOfUrl(input.pictureUrl)) {
            this.run("INSERT OR REPLACE INTO replaced_pictures (picture_id, due_at) VALUES (?, ?)", replaced, now + REPLACED_PICTURE_GRACE_MS);
          }
        }
        this.flag(rev, now);
      });
      return null;
    });
  }

  async createChannel(input: { personId: string; name: string; topic: string; private: boolean; channelId?: string }): Promise<HubResult<{ channelId: string }>> {
    return await this.guard(() => {
      if (this.kind() !== "community") fail("BAD_REQUEST", "Only communities have channels.");
      this.requireRole(input.personId, "admin");
      if (input.channelId && this.one("SELECT 1 AS x FROM channels WHERE channel_id = ?", input.channelId)) return { channelId: input.channelId };
      const live = this.all<{ name: string }>("SELECT name FROM channels WHERE deleted = 0");
      if (live.length >= SOCIAL_LIMITS.communityMaxChannels) fail("BAD_REQUEST", `A community can have at most ${SOCIAL_LIMITS.communityMaxChannels} channels.`);
      if (live.some((row) => row.name === input.name)) fail("CONFLICT", `#${input.name} already exists.`);
      const channelId = input.channelId ?? newChannelId();
      const now = Date.now();
      const rev = this.nextRev();
      this.run(
        "INSERT INTO channels (channel_id, name, created_at, rev, private, topic) VALUES (?, ?, ?, ?, ?, ?)",
        channelId,
        input.name,
        now,
        rev,
        input.private ? 1 : 0,
        input.topic,
      );
      this.run("INSERT INTO channel_members (channel_id, person_id, joined_at) VALUES (?, ?, ?)", channelId, input.personId, now);
      this.flag(rev, now);
      return { channelId };
    });
  }

  async updateChannel(input: { personId: string; channelId: string; name?: string; topic?: string }): Promise<HubResult<null>> {
    return await this.guard(() => {
      this.requireRole(input.personId, "admin");
      this.channel(input.channelId);
      if (input.name !== undefined && this.one("SELECT 1 AS x FROM channels WHERE deleted = 0 AND name = ? AND channel_id <> ?", input.name, input.channelId)) {
        fail("CONFLICT", `#${input.name} already exists.`);
      }
      const now = Date.now();
      const rev = this.nextRev();
      if (input.name !== undefined) this.run("UPDATE channels SET name = ? WHERE channel_id = ?", input.name, input.channelId);
      if (input.topic !== undefined) this.run("UPDATE channels SET topic = ? WHERE channel_id = ?", input.topic, input.channelId);
      this.flag(rev, now);
      return null;
    });
  }

  async deleteChannel(input: { personId: string; channelId: string }): Promise<HubResult<null>> {
    return await this.guard(() => {
      this.requireRole(input.personId, "admin");
      this.channel(input.channelId);
      if (input.channelId === this.general()) fail("BAD_REQUEST", "The team's general channel can't be deleted.");
      const now = Date.now();
      const rev = this.nextRev();
      this.run("UPDATE channels SET deleted = 1 WHERE channel_id = ?", input.channelId);
      this.run("DELETE FROM attachments WHERE channel_id = ?", input.channelId);
      this.flag(rev, now);
      this.ctx.waitUntil(this.calls.drop(null, input.channelId));
      return null;
    });
  }

  private async dropReplacedPictures(all: boolean): Promise<void> {
    const due = this.all<{ picture_id: string }>("SELECT picture_id FROM replaced_pictures WHERE ? OR due_at <= ? LIMIT 500", all ? 1 : 0, Date.now()).map((row) => row.picture_id);
    if (!due.length) return;
    try {
      await deletePictures(this.env, due);
    } catch (error) {
      this.run("UPDATE replaced_pictures SET due_at = ? WHERE picture_id IN (SELECT value FROM json_each(?))", Date.now() + 5 * 60_000, JSON.stringify(due));
      throw error;
    }
    this.run("DELETE FROM replaced_pictures WHERE picture_id IN (SELECT value FROM json_each(?))", JSON.stringify(due));
  }

  private async eraseFiles(): Promise<void> {
    const bucket = this.env.DRIVE;
    if (!bucket) return;
    const current = pictureIdOfUrl(this.meta("picture"));
    if (current) {
      await deletePictures(this.env, [current]);
      this.setMeta("picture", "");
    }
    await this.dropReplacedPictures(true);
    const prefix = socialAttachmentKey(this.hubId(), "");
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
      if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }

  async destroy(input: { personId: string | null }): Promise<HubResult<null>> {
    return await this.guard(async () => {
      if (input.personId !== null) {
        if (this.kind() !== "community") fail("BAD_REQUEST", "Only communities can be deleted.");
        this.requireRole(input.personId, "owner");
      }
      if (this.deleted()) return null;
      await this.calls.drop(null).catch(() => undefined);
      this.wipe();
      await this.eraseNow();
      return null;
    });
  }

  /** Deletes the conversation for good: its text, reactions and file records now, its files through eraseNow (retried by the alarm until done). */
  private wipe(): void {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const rev = this.nextRev();
      this.setMeta("deleted", "1");
      this.setMeta("erase_due", String(now));
      this.run("UPDATE members SET want_rev = ?, next_at = ? WHERE gone = 0 AND state = 'active'", rev, now);
      this.run("DELETE FROM reactions");
      this.run("DELETE FROM reaction_emotes");
      this.run("DELETE FROM attachments");
      this.run("DELETE FROM messages_fts");
      this.run("UPDATE messages SET text = '', attachments = '[]', emotes = NULL, link_preview = NULL, deleted = 1");
    });
  }

  private async eraseNow(): Promise<void> {
    try {
      await this.eraseFiles();
      this.run("DELETE FROM meta WHERE k = 'erase_due'");
    } catch (error) {
      this.setMeta("erase_due", String(Date.now() + 10 * 60_000));
      console.error(JSON.stringify({ event: "social_hub_erase_failed", ...messageFailure(error) }));
    }
  }

  async updateProfile(input: { person: SocialPerson }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const member = this.member(input.person.id);
      if (!member) return null;
      const now = Date.now();
      const rev = this.nextRev();
      this.run(
        "UPDATE members SET handle = ?, name = ?, avatar_url = ?, profile_rev = ? WHERE person_id = ?",
        input.person.handle,
        input.person.name,
        input.person.avatarUrl,
        rev,
        input.person.id,
      );
      if (this.kind() !== "community") this.flag(rev, now);
      return null;
    });
  }

  async forget(input: { personId: string }): Promise<HubResult<null>> {
    return await this.guard(() => {
      if (!this.meta("id")) return null;
      const member = this.member(input.personId);
      if (!member) return null;
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        const rev = this.nextRev();
        if (member.state === "active") {
          this.run("UPDATE members SET state = 'left', left_at = ? WHERE person_id = ?", now, input.personId);
          if (member.role === "owner") this.passOwnership(rev);
          if (this.kind() !== "dm") this.appendSystem(this.systemChannel(), { event: "left", actorId: input.personId }, now, rev);
        }
        this.run("DELETE FROM attachments WHERE sender_id = ?", input.personId);
        this.run("DELETE FROM sent_storage WHERE person_id = ?", input.personId);
        this.run("UPDATE messages SET author_id = NULL, attachments = '[]', rev = ? WHERE author_id = ?", rev, input.personId);
        this.run("DELETE FROM reactions WHERE person_id = ?", input.personId);
        this.run("DELETE FROM members WHERE person_id = ?", input.personId);
        this.run("DELETE FROM bans WHERE person_id = ?", input.personId);
        if (this.kind() === "dm") this.setClosed(input.personId, true);
        this.flag(rev, now);
      });
      this.ctx.waitUntil(this.kind() === "dm" ? this.calls.drop(null) : this.calls.drop(input.personId));
      if (this.activeCount() === 0 && !this.deleted()) {
        this.wipe();
        this.ctx.waitUntil(this.eraseNow());
      }
      return null;
    });
  }

  private sentStorage(personId: string): HubStorage {
    const row = this.one<{ bytes: number; version: number }>("SELECT bytes, version FROM sent_storage WHERE person_id = ?", personId);
    return { personId, hubId: this.hubId(), bytes: row?.bytes ?? 0, version: row?.version ?? 0 };
  }

  /** Only the sender's own gate asks, including after leaving a group or a lost post acknowledgement. */
  async storageFor(input: { personId: string }): Promise<HubResult<HubStorage>> {
    return this.guard(() => this.sentStorage(input.personId));
  }

  /** Versioned totals, not deltas: a retry, a newer post or a concurrent moderator removal cannot double-charge. */
  private async flushStorage(now: number): Promise<void> {
    const due = this.all<{ person_id: string; owner_id: string | null }>(
      `SELECT s.person_id, m.owner_id FROM sent_storage s LEFT JOIN members m ON m.person_id = s.person_id
         WHERE s.due_at <= ? ORDER BY s.due_at LIMIT 24`, now,
    );
    await Promise.all(due.map(async (row) => {
      const usage = this.sentStorage(row.person_id);
      const delivered = !row.owner_id || await ownerGateStub(this.env.OWNER_GATES, row.owner_id)
        .socialInternal("social.hubStorage", usage).then((r) => r.ok, () => false);
      this.run("UPDATE sent_storage SET due_at = ? WHERE person_id = ? AND version = ?", delivered ? null : now + 30_000, row.person_id, usage.version);
    }));
    const keys = this.all<{ r2_key: string }>("SELECT r2_key FROM attachment_trash WHERE due_at <= ? ORDER BY due_at LIMIT 300", now).map((row) => row.r2_key);
    if (!keys.length) return;
    try {
      if (!this.env.DRIVE) throw new Error("Drive unavailable");
      await this.env.DRIVE.delete(keys.flatMap((key) => [key, `${key}${SOCIAL_THUMB_SUFFIX}`, `${key}${SOCIAL_NO_THUMB_SUFFIX}`]));
      this.run("DELETE FROM attachment_trash WHERE r2_key IN (SELECT value FROM json_each(?))", JSON.stringify(keys));
    } catch {
      this.run("UPDATE attachment_trash SET due_at = ? WHERE r2_key IN (SELECT value FROM json_each(?))", now + 60_000, JSON.stringify(keys));
    }
  }
  /** Whether a file is in a message here, whoever can see it now (for its sender's cleanup, not for reading it). */
  async holdsAttachment(input: { attachmentId: string }): Promise<HubResult<boolean>> {
    return await this.guard(() => this.one<{ n: number }>("SELECT 1 AS n FROM attachments WHERE attachment_id = ?", input.attachmentId) !== null);
  }

  async attachment(input: { personId: string; attachmentId: string }): Promise<HubResult<{ key: string; name: string; contentType: string; bytes: number }>> {
    return await this.guard(() => {
      const member = this.reader(input.personId);
      const row = this.one<{ r2_key: string; name: string; content_type: string; bytes: number; created_at: number; channel_id: string }>(
        `SELECT a.r2_key, a.name, a.content_type, a.bytes, a.channel_id, m.created_at FROM attachments a
           JOIN messages m ON m.channel_id = a.channel_id AND m.seq = a.seq WHERE a.attachment_id = ? AND m.deleted = 0 AND (m.hidden_from IS NULL OR m.hidden_from <> ?)`,
        input.attachmentId,
        member.person_id,
      );
      const channel = row ? this.one<ChannelRow>("SELECT * FROM channels WHERE channel_id = ? AND deleted = 0", row.channel_id) : null;
      if (!row || !channel || !this.canReadChannel(member.person_id, channel) || row.created_at > this.visibleUntil(member)) fail("NOT_FOUND", "That file isn't in this conversation.");
      return { key: row!.r2_key, name: row!.name, contentType: row!.content_type, bytes: row!.bytes };
    });
  }

  async snapshot(input: { personId: string; channelId: string; seq: number }): Promise<
    HubResult<{ messages: HubMessage[]; people: SocialPerson[]; authorOwnerId: string | null; authorId: string | null; title: string }>
  > {
    return await this.guard(() => {
      const member = this.reader(input.personId);
      if (!this.canReadChannel(member.person_id, this.channel(input.channelId))) fail("NOT_FOUND", "That message doesn't exist.");
      const rows = this.all<MessageRow>(
        "SELECT * FROM messages WHERE channel_id = ? AND seq BETWEEN ? AND ? AND created_at <= ? ORDER BY seq",
        input.channelId,
        input.seq - CONTEXT_AROUND,
        input.seq + CONTEXT_AROUND,
        this.visibleUntil(member),
      ).filter((row) => row.hidden_from !== member.person_id);
      const target = rows.find((row) => row.seq === input.seq);
      if (!target) fail("NOT_FOUND", "That message doesn't exist.");
      const author = target!.author_id ? this.member(target!.author_id) : null;
      const messages = this.render(rows);
      return { messages, people: this.peopleFor(messages), authorOwnerId: author?.owner_id ?? null, authorId: target!.author_id, title: this.meta("title") ?? "" };
    });
  }

  /** The person's current place in this hub, for checks the gate must not answer from its cache. */
  async standing(input: { personId: string }): Promise<HubResult<{ state: HubMemberState | null; role: SocialRole | null; banned: boolean; full: boolean }>> {
    return await this.guard(() => {
      if (this.deleted()) fail("NOT_FOUND", "This conversation no longer exists.");
      const row = this.member(input.personId);
      return {
        state: row?.state ?? null,
        role: row?.state === "active" ? row.role : null,
        banned: this.one("SELECT 1 AS x FROM bans WHERE person_id = ?", input.personId) !== null,
        full: this.activeCount() >= (this.kind() === "group" ? SOCIAL_LIMITS.groupMaxMembers : SOCIAL_LIMITS.communityMaxMembers),
      };
    });
  }

  async ownerOf(): Promise<HubResult<{ ownerId: string | null; personId: string | null; title: string; memberCount: number; deleted: boolean }>> {
    return await this.guard(() => {
      this.hubId();
      const owner = this.one<MemberRow>("SELECT * FROM members WHERE role = 'owner' AND state = 'active' LIMIT 1");
      return { ownerId: owner?.owner_id ?? null, personId: owner?.person_id ?? null, title: this.meta("title") ?? "", memberCount: this.activeCount(), deleted: this.deleted() };
    });
  }

  async activity(input: { personId: string; channelId: string; kind: "typing" | "stella"; until: number }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const member = this.activeMember(input.personId);
      const channel = this.channel(input.channelId);
      if (!this.inChannel(member.person_id, channel)) return null;
      const now = Date.now();
      if (input.until > now) {
        this.run(
          "INSERT OR REPLACE INTO activity (channel_id, person_id, kind, until) VALUES (?, ?, ?, ?)",
          channel.channel_id,
          member.person_id,
          input.kind,
          input.until,
        );
      } else {
        this.run("DELETE FROM activity WHERE channel_id = ? AND person_id = ? AND kind = ?", channel.channel_id, member.person_id, input.kind);
      }
      this.run("DELETE FROM activity WHERE until <= ?", now);
      this.ctx.waitUntil(this.fanActivity(channel.channel_id, input.kind === "stella" ? member.person_id : null));
      this.ctx.waitUntil(this.armAlarm());
      return null;
    });
  }

  /** Typing and Stella markers end on time even when no one sends anything, so watchers see them go. */
  private async expireActivity(now: number): Promise<void> {
    const expired = this.all<{ channel_id: string; person_id: string; kind: string }>("SELECT channel_id, person_id, kind FROM activity WHERE until <= ?", now);
    if (expired.length === 0) return;
    this.run("DELETE FROM activity WHERE until <= ?", now);
    const channels = new Map<string, string | null>();
    for (const row of expired) channels.set(row.channel_id, row.kind === "stella" ? row.person_id : (channels.get(row.channel_id) ?? null));
    await Promise.all([...channels].map(([channelId, stellaPerson]) => this.fanActivity(channelId, stellaPerson).catch(() => undefined)));
  }

  private async fanActivity(channelId: string, alsoPersonId: string | null): Promise<void> {
    const hubId = this.hubId();
    const now = Date.now();
    const targets =
      this.kind() === "community"
        ? this.all<{ person_id: string; owner_id: string }>(
            "SELECT person_id, owner_id FROM members WHERE state = 'active' AND gone = 0 AND ((focus_channel = ? AND focus_until > ?) OR person_id = ?)",
            channelId,
            now,
            alsoPersonId ?? "",
          )
        : this.all<{ person_id: string; owner_id: string }>("SELECT person_id, owner_id FROM members WHERE state = 'active' AND gone = 0");
    const activity = this.activityOf(channelId);
    await Promise.all(
      targets.map((target) =>
        ownerGateStub(this.env.OWNER_GATES, target.owner_id)
          .socialInternal("social.hubActivity", { hubId, channelId, personId: target.person_id, activity })
          .catch(() => undefined),
      ),
    );
  }

  /** Stored only: members see it with their next delivery or members page, so presence never fans out on its own. */
  async presence(input: { personId: string; activeAt: number; awayAt?: number; status: string; showActive: boolean }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const member = this.member(input.personId);
      if (!member) return null;
      const profileChanged = member.status !== input.status || (member.show_active === 1) !== input.showActive;
      this.run(
        "UPDATE members SET active_at = MAX(active_at, ?), away_at = MAX(away_at, ?), status = ?, show_active = ? WHERE person_id = ?",
        input.activeAt,
        input.awayAt ?? 0,
        input.status,
        input.showActive ? 1 : 0,
        input.personId,
      );
      if (profileChanged && this.kind() === "group") {
        const rev = this.nextRev();
        this.run("UPDATE members SET profile_rev = ? WHERE person_id = ?", rev, input.personId);
        this.flag(rev, Date.now());
      }
      return null;
    });
  }

  async setLinkPreview(input: {
    personId: string;
    channelId: string;
    seq: number;
    preview: HubLinkPreview;
    image: (SocialAttachment & { key: string }) | null;
  }): Promise<HubResult<null>> {
    return await this.guard(() => {
      this.channel(input.channelId);
      this.changeMessage(input.channelId, input.seq, (row) => {
        if (row.author_id !== input.personId || row.deleted) fail("FORBIDDEN", "That message can't get a preview.");
        // A queued fetch can complete after the author has removed or suppressed the link.
        if (firstLink(row.text) !== input.preview.url) fail("CONFLICT", "The link changed.");
        if (input.image) {
          this.run(
            `INSERT OR REPLACE INTO attachments (attachment_id, channel_id, seq, r2_key, name, content_type, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            input.image.id,
            row.channel_id,
            row.seq,
            input.image.key,
            input.image.name,
            input.image.contentType,
            input.image.bytes,
          );
        }
        this.run(
          "UPDATE messages SET link_preview = ? WHERE channel_id = ? AND seq = ?",
          JSON.stringify({ ...input.preview, imageAttachmentId: input.image?.id ?? null }),
          row.channel_id,
          row.seq,
        );
      });
      return null;
    });
  }

  async pin(input: { personId: string; channelId: string; seq: number; on: boolean }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const actor = this.activeMember(input.personId);
      const channel = this.channel(input.channelId);
      if (!this.inChannel(actor.person_id, channel)) fail("FORBIDDEN", "Join this channel first.");
      if (this.kind() === "community" && ROLE_RANK[actor.role] < ROLE_RANK.admin) fail("FORBIDDEN", "Only admins can pin messages in a team.");
      const row = this.one<MessageRow>("SELECT * FROM messages WHERE channel_id = ? AND seq = ?", input.channelId, input.seq);
      if (!row || row.deleted || row.system) fail("NOT_FOUND", "That message can't be pinned.");
      if ((row!.pinned_at !== null) === input.on) return null;
      if (input.on) {
        const count = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL", input.channelId)?.n ?? 0;
        if (count >= SOCIAL_LIMITS.pinsPerConversationMax) fail("BAD_REQUEST", `A conversation can have at most ${SOCIAL_LIMITS.pinsPerConversationMax} pins.`);
      }
      const now = Date.now();
      this.changeMessage(input.channelId, input.seq, (target, rev) => {
        this.run("UPDATE messages SET pinned_at = ? WHERE channel_id = ? AND seq = ?", input.on ? now : null, target.channel_id, target.seq);
        if (input.on) this.appendSystem(target.channel_id, { event: "pinned", actorId: actor.person_id, seq: target.seq }, now, rev);
      });
      return null;
    });
  }

  async pins(input: { personId: string; channelId: string }): Promise<HubResult<{ messages: HubMessage[]; people: HubPerson[] }>> {
    return await this.guard(() => {
      const member = this.reader(input.personId);
      const channel = this.channel(input.channelId);
      if (!this.canReadChannel(member.person_id, channel)) fail("FORBIDDEN", "This channel is private.");
      const rows = this.all<MessageRow>(
        "SELECT * FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL AND deleted = 0 AND created_at <= ? ORDER BY pinned_at DESC",
        input.channelId,
        this.visibleUntil(member),
      );
      const messages = this.render(this.seenBy(rows, member.person_id));
      return { messages, people: this.peopleFor(messages) };
    });
  }

  async search(input: { personId: string; query: string; channelId?: string; fromPersonId?: string; beforeAt?: number; limit: number }): Promise<
    HubResult<{ hits: HubMessage[]; people: HubPerson[]; title: string; channels: Record<string, string> }>
  > {
    return await this.guard(() => {
      const member = this.reader(input.personId);
      const match = ftsQuery(input.query);
      if (!match) return { hits: [], people: [], title: this.meta("title") ?? "", channels: {} };
      const readable = this.all<ChannelRow>("SELECT * FROM channels WHERE deleted = 0").filter(
        (channel) => (input.channelId === undefined || channel.channel_id === input.channelId) && this.canReadChannel(member.person_id, channel),
      );
      const limit = Math.max(1, Math.min(input.limit, SOCIAL_LIMITS.searchPageMax));
      const rows = this.all<MessageRow>(
        `SELECT m.* FROM messages m JOIN (
           SELECT channel_id, seq FROM messages_fts WHERE messages_fts MATCH ? LIMIT ?
         ) f ON f.channel_id = m.channel_id AND f.seq = m.seq
         WHERE m.deleted = 0 AND m.channel_id IN (SELECT value FROM json_each(?)) AND m.created_at < ? AND m.created_at <= ?
           AND (? = '' OR m.author_id = ?)
         ORDER BY m.created_at DESC LIMIT ?`,
        match,
        SEARCH_SCAN_MAX,
        JSON.stringify(readable.map((channel) => channel.channel_id)),
        input.beforeAt ?? Number.MAX_SAFE_INTEGER,
        this.visibleUntil(member),
        input.fromPersonId ?? "",
        input.fromPersonId ?? "",
        limit,
      );
      const hits = this.render(this.seenBy(rows, member.person_id));
      return {
        hits,
        people: this.peopleFor(hits),
        title: this.meta("title") ?? "",
        channels: Object.fromEntries(readable.map((channel) => [channel.channel_id, channel.name])),
      };
    });
  }

  async browseChannels(input: { personId: string }): Promise<HubResult<HubChannel[]>> {
    return await this.guard(() => {
      const member = this.activeMember(input.personId);
      if (this.kind() !== "community") fail("BAD_REQUEST", "Only teams have channels.");
      return this.all<ChannelRow>("SELECT * FROM channels WHERE deleted = 0 ORDER BY created_at, channel_id")
        .filter((channel) => this.canReadChannel(member.person_id, channel))
        .map((channel) => this.channelInfo(channel, member.person_id));
    });
  }

  async joinChannel(input: { personId: string; channelId: string }): Promise<HubResult<HubSummary>> {
    return await this.guard(() => {
      const member = this.activeMember(input.personId);
      const channel = this.channel(input.channelId);
      if (this.kind() !== "community") fail("BAD_REQUEST", "Only team channels can be joined.");
      if (this.inChannel(member.person_id, channel)) return this.summaryFor(member.person_id);
      if (channel.private) fail("FORBIDDEN", "This channel is private: someone in it has to add you.");
      const now = Date.now();
      const rev = this.nextRev();
      this.run("INSERT OR IGNORE INTO channel_members (channel_id, person_id, joined_at) VALUES (?, ?, ?)", channel.channel_id, member.person_id, now);
      this.flag(rev, now, { persons: [member.person_id] });
      return this.summaryFor(member.person_id);
    });
  }

  async leaveChannel(input: { personId: string; channelId: string }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const member = this.activeMember(input.personId);
      const channel = this.channel(input.channelId);
      if (channel.channel_id === this.general()) fail("BAD_REQUEST", "Everyone in the team is in this channel; leave the team instead.");
      const now = Date.now();
      const rev = this.nextRev();
      this.run("DELETE FROM channel_members WHERE channel_id = ? AND person_id = ?", channel.channel_id, member.person_id);
      this.run("UPDATE members SET focus_channel = NULL WHERE person_id = ? AND focus_channel = ?", member.person_id, channel.channel_id);
      this.flag(rev, now, { persons: [member.person_id] });
      this.ctx.waitUntil(this.calls.drop(member.person_id, channel.channel_id));
      return null;
    });
  }

  async addChannelMembers(input: { personId: string; channelId: string; targetIds: string[] }): Promise<HubResult<null>> {
    return await this.guard(() => {
      const actor = this.activeMember(input.personId);
      const channel = this.channel(input.channelId);
      if (channel.channel_id === this.general()) return null;
      if (!this.inChannel(actor.person_id, channel) && ROLE_RANK[actor.role] < ROLE_RANK.admin) fail("FORBIDDEN", "Join this channel first.");
      const now = Date.now();
      const rev = this.nextRev();
      const added: string[] = [];
      for (const targetId of input.targetIds) {
        if (this.member(targetId)?.state !== "active") fail("BAD_REQUEST", "Only people in the team can be added to its channels.");
        if (this.inChannel(targetId, channel)) continue;
        this.run("INSERT OR IGNORE INTO channel_members (channel_id, person_id, joined_at) VALUES (?, ?, ?)", channel.channel_id, targetId, now);
        added.push(targetId);
      }
      if (added.length) {
        this.appendSystem(channel.channel_id, { event: "added", actorId: actor.person_id, targetIds: added }, now, rev);
        this.flag(rev, now, { channelId: channel.channel_id, persons: added });
      }
      return null;
    });
  }

  async hasMember(input: { personId: string }): Promise<boolean> {
    return this.meta("deleted") !== "1" && this.member(input.personId)?.state === "active";
  }
  override async alarm(): Promise<void> {
    await this.dropReplacedPictures(false).catch(() => undefined);
    const now = Date.now();
    const eraseDue = this.meta("erase_due");
    if (eraseDue !== null && Number(eraseDue) <= now) await this.eraseNow();
    await this.flushStorage(now);
    await this.expireActivity(now);
    await this.calls.alarm(now).catch((error: unknown) =>
      console.error(JSON.stringify({ event: "social_call_alarm_failed", ...messageFailure(error) })),
    );
    const due = this.all<{ person_id: string }>(
      "SELECT person_id FROM members WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT ?",
      now,
      DELIVERY_PASS + this.inflight.size,
    )
      .map((row) => row.person_id)
      .filter((id) => !this.inflight.has(id))
      .slice(0, DELIVERY_PASS);
    for (let index = 0; index < due.length; index += DELIVERY_PARALLEL) {
      await Promise.all(due.slice(index, index + DELIVERY_PARALLEL).map((personId) => this.deliver(personId)));
    }
    await this.sendHeads(now).catch((error: unknown) =>
      console.error(JSON.stringify({ event: "social_heads_failed", ...messageFailure(error) })),
    );
    await this.armAlarm();
  }

  /** A relay's report: a head that landed covers everything owed to a member with no delivery pending; one that didn't falls back to a full delivery. */
  async headsDone(input: { channelId: string; rev: number; reached: string[]; missed: string[]; ms: number }): Promise<void> {
    const reached = input.reached.filter((personId) => !this.inflight.has(personId));
    if (reached.length) {
      this.run(
        "UPDATE members SET delivered_rev = MAX(delivered_rev, ?) WHERE next_at IS NULL AND person_id IN (SELECT value FROM json_each(?))",
        input.rev,
        JSON.stringify(reached),
      );
    }
    this.headsMissed(input.missed);
    if (input.ms > 5_000) console.log(JSON.stringify({ event: "social_heads_slow", members: input.reached.length + input.missed.length, missed: input.missed.length, ms: input.ms }));
    if (input.missed.length) await this.armAlarm();
  }

  private headsMissed(personIds: string[]): void {
    if (!personIds.length) return;
    const at = Date.now() + RETRY_BASE_MS;
    this.run("UPDATE members SET next_at = COALESCE(MIN(next_at, ?), ?) WHERE person_id IN (SELECT value FROM json_each(?))", at, at, JSON.stringify(personIds));
  }

  private async sendHeads(now: number): Promise<void> {
    let budget = HEAD_BUDGET;
    const due = this.all<{ channel_id: string; sent_json: string | null; cursor: string; again: number }>(
      "SELECT channel_id, sent_json, cursor, again FROM heads WHERE due_at IS NOT NULL AND due_at <= ? ORDER BY due_at LIMIT 8",
      now,
    );
    const hubId = this.hubId();
    for (const head of due) {
      if (budget <= 0) break;
      const channel = this.one<ChannelRow>("SELECT * FROM channels WHERE channel_id = ?", head.channel_id);
      if (!channel || channel.deleted || this.deleted()) {
        this.run("DELETE FROM heads WHERE channel_id = ?", head.channel_id);
        continue;
      }
      const last = channel.last_seq ? this.one<MessageRow>("SELECT * FROM messages WHERE channel_id = ? AND seq = ?", channel.channel_id, channel.last_seq) : null;
      const preview = last ? this.previewOf(last) : null;
      const json = JSON.stringify({ seq: channel.last_seq, preview });
      if (!head.cursor && json === head.sent_json) {
        this.run("UPDATE heads SET due_at = NULL, again = 0 WHERE channel_id = ?", head.channel_id);
        continue;
      }
      const rev = this.currentRev();
      const rows = this.all<{ person_id: string; owner_id: string }>(
        `SELECT person_id, owner_id FROM members
         WHERE state = 'active' AND gone = 0 AND person_id IN (${this.channelAudience(channel.channel_id)}) AND person_id > ?
           AND next_at IS NULL AND NOT (focus_channel = ? AND focus_until > ?)
         ORDER BY person_id LIMIT ?`,
        head.cursor,
        channel.channel_id,
        now,
        budget,
      );
      const finished = rows.length < budget;
      budget -= rows.length;
      const payload = { hubId, channelId: channel.channel_id, lastSeq: channel.last_seq, lastAt: last?.created_at ?? channel.created_at, last: preview, recent: this.recentOf(channel.channel_id) };
      const hidden = rows.filter((row) => row.person_id === last?.hidden_from).map((row) => row.person_id);
      if (hidden.length) this.run("UPDATE members SET next_at = ? WHERE person_id IN (SELECT value FROM json_each(?))", now, JSON.stringify(hidden));
      const targets = rows
        .filter((row) => row.person_id !== last?.author_id && row.person_id !== last?.hidden_from)
        .map((row) => ({ personId: row.person_id, ownerId: row.owner_id }));
      const started = Date.now();
      const slices: (typeof targets)[] = [];
      for (let index = 0; index < targets.length; index += HEAD_RELAY_SIZE) slices.push(targets.slice(index, index + HEAD_RELAY_SIZE));
      await Promise.all(
        slices.map(async (slice) => {
          try {
            await this.ctx.exports.SocialHeadRelay.send({ hubId, channelId: channel.channel_id, rev, payload, targets: slice });
          } catch {
            this.headsMissed(slice.map((target) => target.personId));
          }
        }),
      );
      if (targets.length >= 200) console.log(JSON.stringify({ event: "social_heads_sent", members: targets.length, relays: slices.length, launchMs: Date.now() - started, lagMs: started - now }));
      if (!finished) {
        this.run("UPDATE heads SET cursor = ?, due_at = ? WHERE channel_id = ?", rows.at(-1)!.person_id, Date.now(), head.channel_id);
      } else {
        this.run(
          "UPDATE heads SET cursor = '', sent_at = ?, sent_json = ?, due_at = CASE WHEN again = 1 THEN ? ELSE NULL END, again = 0 WHERE channel_id = ?",
          now,
          json,
          now + HEAD_COALESCE_MS,
          head.channel_id,
        );
      }
    }
  }

  private buildDelivery(member: MemberRow, now: number): { delivery: HubDelivery; cut: number; more: boolean } {
    const hubId = this.hubId();
    const kind = hubKindOf(hubId);
    const rev = this.currentRev();
    const summary = this.summaryFor(member.person_id);
    if (member.state !== "active" || this.deleted()) {
      return { delivery: { hubId, personId: member.person_id, rev, summary, messages: [], people: [], focused: [] }, cut: rev, more: false };
    }
    const focused = kind === "community" ? (member.focus_until > now && member.focus_channel ? [member.focus_channel] : []) : [MAIN_CHANNEL];
    const rows = this.all<MessageRow>(
      `SELECT * FROM messages WHERE rev > ? AND rev <= ?
         AND (channel_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(messages.mentions) WHERE value = ?))
       ORDER BY rev LIMIT ?`,
      member.delivered_rev,
      rev,
      JSON.stringify(focused),
      member.person_id,
      MESSAGE_BATCH,
    );
    const more = rows.length === MESSAGE_BATCH;
    const cut = more ? rows.at(-1)!.rev : rev;
    const messages = this.render(this.seenBy(rows, member.person_id), member.person_id);
    const changed = this.all<{ person_id: string }>(
      "SELECT person_id FROM members WHERE profile_rev > ? AND profile_rev <= ? LIMIT ?",
      member.delivered_rev,
      cut,
      PEOPLE_BATCH,
    ).map((row) => row.person_id);
    const everyone =
      kind === "community" ? [] : this.all<{ person_id: string }>("SELECT person_id FROM members").map((row) => row.person_id);
    return {
      delivery: {
        hubId,
        personId: member.person_id,
        rev: cut,
        summary,
        messages,
        people: this.peopleFor(messages, [...changed, ...everyone]),
        focused,
      },
      cut,
      more,
    };
  }

  private async deliver(personId: string): Promise<void> {
    const member = this.member(personId);
    if (!member || member.gone) return;
    const now = Date.now();
    this.inflight.add(personId);
    this.run("UPDATE members SET next_at = NULL WHERE person_id = ?", personId);
    try {
      const { delivery, cut, more } = this.buildDelivery(member, now);
      const response = (await ownerGateStub(this.env.OWNER_GATES, member.owner_id).socialInternal("social.hubDeliver", delivery)) as
        | { ok: true; value: { gone?: boolean } | null }
        | { ok: false; error: { message: string } };
      if (!response.ok) throw new Error(response.error.message);
      if (response.value?.gone) {
        this.run("UPDATE members SET gone = 1, next_at = NULL WHERE person_id = ?", personId);
        return;
      }
      this.run(
        `UPDATE members SET delivered_rev = MAX(delivered_rev, ?), attempts = 0,
           next_at = CASE WHEN ? THEN ? ELSE next_at END WHERE person_id = ?`,
        cut,
        more ? 1 : 0,
        Date.now(),
        personId,
      );
    } catch (error) {
      const attempts = member.attempts + 1;
      const backoff = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts, 20));
      const at = Date.now() + backoff;
      this.run("UPDATE members SET attempts = ?, next_at = COALESCE(MIN(next_at, ?), ?) WHERE person_id = ?", attempts, at, at, personId);
      console.error(
        JSON.stringify({ event: "social_delivery_failed", attempts, ...messageFailure(error) }),
      );
    } finally {
      this.inflight.delete(personId);
    }
  }
}