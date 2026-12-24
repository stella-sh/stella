import { FILE_ENTRY_CANDIDATE } from "./schema.js";
import { parseChannelEnvelope } from "@stella/contracts/local-chat";
import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import { DESKTOP_HOSTED_SERVER_ID, UNKNOWN_SERVER } from "@stella/contracts/desktop/self-host";
import {
  type ReplyCounts,
  type ReplyRef,
} from "@stella/contracts/reply-refs";
import {
  DEFAULT_CONVERSATION_SETTING_KEY,
  MAX_EVENTS_PER_CONVERSATION,
  asFiniteNumber,
  asObject,
  asTrimmedString,
  eventTextFromPayload,
  generateLocalId,
  parseJsonRecord,
  requireConversationId,
  toJsonValueString,
  type CachedStatements,
  type LocalChatEventRecord,
  type SqliteConnection,
} from "./shared.js";
import { eventRoleForType, type Cursor } from "./view.js";
import type {
  LocalChatEventWindow,
  LocalChatEventWindowQuery,
} from "./event-window.js";

const isOtherComputersChat = (id: string): boolean => id.startsWith("local_p2p-");
const newLocalChatId = () => `local_${crypto.randomUUID()}`;

const SERVER_SETTING_KEY = "chat-server";
const OLDER_CHATS_SERVER_KEY = "chat-server-before";
const chatServerKey = (conversationId: string) => `chat-server:${conversationId}`;
const lastChatKey = (server: string) => `last-private-chat:${server}`;
// The chat open while signed out, whether it's the one signing in adds to the account, and the chat saving off opens.
const signedOutChatKey = (server: string) => `signed-out-chat:${server}`;
const joiningChatKey = (server: string) => `joining-chat:${server}`;
const privateChatKey = (server: string) => `private-chat:${server}`;
// Every private chat another one took the place of. Nothing opens them yet.
const earlierPrivateChatsKey = (server: string) => `earlier-private-chats:${server}`;

export const CUTOFF_SCAN_CEILING = 4000;

export const CHAT_MESSAGE_TYPES = [
  "user_message",
  "assistant_message",
] as const;
export const TOOL_EVENT_TYPES = [
  "tool_request",
  "tool_result",
  "agent-started",
  "agent-progress",
  "agent-completed",
  "agent-failed",
  "agent-canceled",
] as const;
export const TIMELINE_EVENT_TYPES = [
  ...CHAT_MESSAGE_TYPES,
  ...TOOL_EVENT_TYPES,
];
export const LIFECYCLE_EVENT_TYPES = [
  "agent-started",
  "agent-progress",
  "agent-completed",
  "agent-failed",
  "agent-canceled",
] as const;
export const NON_EVENT_TYPES = [
  "thread_message",
  "run_event",
  "memory",
] as const;
const NON_EVENT_TYPE_SET: ReadonlySet<string> = new Set(NON_EVENT_TYPES);

export const placeholders = (values: readonly unknown[]): string =>
  values.map(() => "?").join(", ");

export type EntryRow = {
  _id: string;
  timestamp: number;
  sequence: number;
  type: string;
  deviceId: string | null;
  requestId: string | null;
  targetDeviceId: string | null;
  payloadJson: string | null;
  channelEnvelopeJson: string | null;
};

export const ENTRY_SELECT = `
  entry.id AS _id,
  entry.created_at AS timestamp,
  entry.seq AS sequence,
  entry.type AS type,
  entry.device_id AS deviceId,
  entry.request_id AS requestId,
  entry.target_device_id AS targetDeviceId,
  entry.payload AS payloadJson,
  entry.channel_envelope AS channelEnvelopeJson
`;

export const computeChatVisibility = (
  type: string,
  payload: Record<string, unknown> | undefined,
): number => {
  if (type !== "user_message" && type !== "assistant_message") return 0;
  return isUiHiddenChatMessagePayload((payload as never) ?? null) ? 0 : 1;
};

export const computeSearchText = (
  type: string,
  payload: Record<string, unknown> | undefined,
): string | null => {
  if (type !== "user_message" && type !== "assistant_message") return null;
  const text = payload?.text;
  return typeof text === "string" ? text : null;
};

export const readReplyRefs = (
  payload: Record<string, unknown> | undefined,
): ReplyRef[] => {
  const metadata = asObject(payload?.metadata);
  const runtime = asObject(metadata?.runtime);
  const refs = runtime?.replyRefs;
  if (!Array.isArray(refs)) return [];
  const result: ReplyRef[] = [];
  for (const candidate of refs) {
    const ref = asObject(candidate);
    if (!ref) continue;
    if (
      ref.kind === "message" &&
      typeof ref.sequence === "number" &&
      Number.isSafeInteger(ref.sequence) &&
      typeof ref.id === "string"
    ) {
      result.push({
        kind: "message",
        sequence: ref.sequence,
        id: ref.id,
        role: ref.role === "assistant" ? "assistant" : "user",
        preview: typeof ref.preview === "string" ? ref.preview : "",
      });
    } else if (
      ref.kind === "agent" &&
      typeof ref.threadId === "string" &&
      ref.threadId.trim()
    ) {
      result.push({
        kind: "agent",
        threadId: ref.threadId.trim(),
        title: typeof ref.title === "string" ? ref.title : ref.threadId.trim(),
      });
    }
  }
  return result;
};

export const cursorKeyset = (
  op: ">" | ">=" | "<" | "<=",
  cursor: Cursor,
): { clause: string; params: unknown[] } => {
  if (typeof cursor.sequence === "number" && Number.isFinite(cursor.sequence)) {
    return { clause: `entry.seq ${op} ?`, params: [cursor.sequence] };
  }
  const outer = op === ">" || op === ">=" ? ">" : "<";
  return {
    clause: `(entry.created_at ${outer} ? OR (entry.created_at = ? AND entry.id ${op} ?))`,
    params: [cursor.timestamp, cursor.timestamp, cursor.id],
  };
};

const conversationTitle = (payloadJson: string | null): string => {
  const payload = parseJsonRecord(payloadJson);
  const rawText = typeof payload?.text === "string" ? payload.text : "";
  return rawText.replace(/\s+/g, " ").trim().slice(0, 240) || "New chat";
};

export class ChatLog {
  private readonly cached: CachedStatements;
  private readonly eventCountCache = new Map<string, number>();
  private cachedDataVersion: number | null = null;
  private localWriteGen = 0;

  constructor(
    private readonly db: SqliteConnection,
    private readonly tx: {
      immediate: (work: () => void) => void;
    },
  ) {
    this.cached = db.statements;
  }

  private syncCacheVersion(): number {
    const row = this.cached
      .prepare("PRAGMA data_version")
      .get() as { data_version?: number } | undefined;
    const version = typeof row?.data_version === "number" ? row.data_version : 0;
    if (this.cachedDataVersion !== version) {
      this.cachedDataVersion = version;
      this.eventCountCache.clear();
    }
    return version;
  }

  static conversationKind(conversationId: string): "chat" | "derived" {
    return conversationId.startsWith("local_") ||
      (conversationId.length === 26 &&
        /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]+$/.test(conversationId))
      ? "chat"
      : "derived";
  }

  ensureConversation(conversationId: string, updatedAt: number): void {
    this.cached
      .prepare(
        `INSERT INTO conversation (id, kind, title, status, next_seq, created_at, updated_at)
         VALUES (?, ?, '', 'active', 1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           updated_at = CASE
             WHEN excluded.updated_at > updated_at THEN excluded.updated_at
             ELSE updated_at
           END`,
      )
      .run(
        conversationId,
        ChatLog.conversationKind(conversationId),
        updatedAt,
        updatedAt,
      );
  }

  claimSeq(conversationId: string): number {
    const row = this.cached
      .prepare(
        `UPDATE conversation SET next_seq = next_seq + 1
         WHERE id = ?
         RETURNING next_seq - 1 AS seq`,
      )
      .get(conversationId) as { seq?: number } | undefined;
    if (typeof row?.seq !== "number") {
      throw new Error(`Conversation ${conversationId} does not exist.`);
    }
    return row.seq;
  }

  private claimSeqEnsuringConversation(
    conversationId: string,
    updatedAt: number,
  ): number {
    const row = this.cached
      .prepare(
        `UPDATE conversation SET
           next_seq = next_seq + 1,
           kind = ?,
           updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
         WHERE id = ?
         RETURNING next_seq - 1 AS seq`,
      )
      .get(
        ChatLog.conversationKind(conversationId),
        updatedAt,
        updatedAt,
        conversationId,
      ) as { seq?: number } | undefined;
    if (typeof row?.seq === "number") return row.seq;
    this.ensureConversation(conversationId, updatedAt);
    return this.claimSeq(conversationId);
  }

  private touchConversation(conversationId: string, updatedAt: number): void {
    const row = this.cached
      .prepare(
        `UPDATE conversation SET
           kind = ?,
           updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
         WHERE id = ?
         RETURNING 1 AS touched`,
      )
      .get(
        ChatLog.conversationKind(conversationId),
        updatedAt,
        updatedAt,
        conversationId,
      );
    if (!row) this.ensureConversation(conversationId, updatedAt);
  }

  conversationExists(conversationId: string): boolean {
    return Boolean(
      this.cached
        .prepare("SELECT 1 FROM conversation WHERE id = ? LIMIT 1")
        .get(conversationId),
    );
  }

  createConversation(): string {
    const created = generateLocalId();
    const createdAt = Date.now();
    this.tx.immediate(() => {
      this.ensureConversation(created, createdAt);
    });
    return created;
  }

  getSetting(key: string): string | null {
    const row = this.cached
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value?: unknown } | undefined;
    return typeof row?.value === "string" && row.value.length > 0
      ? row.value
      : null;
  }

  setSetting(key: string, value: string): void {
    this.cached
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, Date.now());
  }

  getOrCreateDefaultConversationId(): string {
    const stored = this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY);
    const existing = stored && !isOtherComputersChat(stored) ? stored : null;
    if (existing) {
      // A local chat needs nothing written: no write transaction (a launch reads this as its UI takes the first key).
      if (!existing.startsWith("local_"))
        this.tx.immediate(() => this.ensureConversation(existing, Date.now()));
      return existing;
    }
    const created = generateLocalId();
    const createdAt = Date.now();
    this.tx.immediate(() => {
      this.ensureConversation(created, createdAt);
      this.setSetting(DEFAULT_CONVERSATION_SETTING_KEY, created);
    });
    return created;
  }

  createNewDefaultConversationId(): string {
    let resolvedConversationId = "";
    this.tx.immediate(() => {
      const activeConversationId = this.getSetting(
        DEFAULT_CONVERSATION_SETTING_KEY,
      );
      const reusable = this.cached
        .prepare(
          `SELECT candidate.id
           FROM conversation AS candidate
           WHERE candidate.status = 'active'
             AND candidate.kind = 'chat'
             AND NOT EXISTS (
               SELECT 1 FROM entry
               WHERE entry.conversation_id = candidate.id
                 AND entry.visible = 1
                 AND entry.payload IS NOT NULL
             )
           ORDER BY
             CASE WHEN candidate.id = ? THEN 0 ELSE 1 END,
             candidate.updated_at DESC,
             candidate.id DESC
           LIMIT 1`,
        )
        .get(activeConversationId ?? "") as { id?: unknown } | undefined;
      if (typeof reusable?.id === "string" && reusable.id) {
        resolvedConversationId = reusable.id;
        if (reusable.id !== activeConversationId) {
          this.setSetting(DEFAULT_CONVERSATION_SETTING_KEY, reusable.id);
        }
        return;
      }
      const created = generateLocalId();
      const createdAt = Date.now();
      this.ensureConversation(created, createdAt);
      this.setSetting(DEFAULT_CONVERSATION_SETTING_KEY, created);
      resolvedConversationId = created;
    });
    return resolvedConversationId;
  }

  setActiveDefaultConversationId(conversationId: string): void {
    conversationId = requireConversationId(conversationId);
    if (isOtherComputersChat(conversationId)) return;
    // Re-selecting the active local chat (every launch does) changes nothing: skip the write and its commit's sync.
    if (
      conversationId.startsWith("local_") &&
      this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY) === conversationId
    )
      return;
    const now = Date.now();
    this.tx.immediate(() => {
      if (!conversationId.startsWith("local_"))
        this.ensureConversation(conversationId, now);
      this.setSetting(DEFAULT_CONVERSATION_SETTING_KEY, conversationId);
    });
  }

  /**
   * Opens the chat for this computer without an account. Signed out with saving on, that is one of its own, and only it
   * joins the account at sign-in: a chat written in while saving was off never does.
   * `older` is about the chat open since before the two were told apart: nobody was ever signed in here ("joins"), or it
   * was open signed out and may be either ("unknown", so it stays open but never joins).
   */
  openLocalChat(args: { server: string; signedOut: boolean; requested: string | null; older: () => "joins" | "unknown" | null }): string {
    const { server, signedOut } = args;
    const local = (id: string | null) => (id?.startsWith("local_") && !isOtherComputersChat(id) ? id : null);
    const open = local(this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY));
    const signedOutChat = this.getSetting(signedOutChatKey(server));
    const privateChat = this.getSetting(privateChatKey(server));
    if (!signedOut) {
      const id = [local(args.requested), privateChat, open].find((candidate) => candidate && candidate !== signedOutChat) ?? newLocalChatId();
      if (id !== privateChat) this.tx.immediate(() => this.setPrivateChat(server, id));
      this.setActiveDefaultConversationId(id);
      return id;
    }
    if (signedOutChat) {
      this.setActiveDefaultConversationId(signedOutChat);
      return signedOutChat;
    }
    const older = privateChat || !open ? null : args.older();
    const id = older && open ? open : newLocalChatId();
    this.tx.immediate(() => {
      this.setSetting(signedOutChatKey(server), id);
      if (older !== "unknown") this.setSetting(joiningChatKey(server), id);
      if (!privateChat && open && !older) this.setSetting(privateChatKey(server), open);
      this.setSetting(DEFAULT_CONVERSATION_SETTING_KEY, id);
    });
    return id;
  }

  private setPrivateChat(server: string, id: string): void {
    const before = this.getSetting(privateChatKey(server));
    if (before && before !== id) {
      const earlier = JSON.parse(this.getSetting(earlierPrivateChatsKey(server)) ?? "[]") as string[];
      this.setSetting(earlierPrivateChatsKey(server), JSON.stringify([...new Set([...earlier, before])]));
    }
    this.setSetting(privateChatKey(server), id);
  }

  signedOutChat(server: string): { id: string | null; joins: boolean } {
    const id = this.getSetting(signedOutChatKey(server));
    return { id, joins: id !== null && this.getSetting(joiningChatKey(server)) === id };
  }

  /** The chat written signed out is done with: it is in the account now, or ("private") it is the one saving off opens. */
  leaveSignedOutChat(server: string, as: "copied" | "private"): void {
    const id = this.getSetting(signedOutChatKey(server));
    if (!id) return;
    this.tx.immediate(() => {
      this.cached.prepare("DELETE FROM settings WHERE key IN (?, ?)").run(signedOutChatKey(server), joiningChatKey(server));
      const next = as === "private" ? id : (this.getSetting(privateChatKey(server)) ?? newLocalChatId());
      this.setPrivateChat(server, next);
      if (this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY) === id) this.setSetting(DEFAULT_CONVERSATION_SETTING_KEY, next);
    });
  }

  /** A local chat nothing opens any more: not the open, signed-out or private one, nor an earlier private one. `to`, where it was copied, is on its server. */
  isLeftOver(id: string, to?: string): boolean {
    if (isOtherComputersChat(id) || !this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY)?.startsWith("local_")) return false;
    const [server, toServer] = [this.serverOf(id), to ? this.serverOf(to) : null];
    if (server && toServer && server !== toServer) return false;
    const held = this.cached
      .prepare("SELECT 1 FROM settings WHERE key NOT LIKE 'chat-server:%' AND instr(value, ?) > 0 LIMIT 1")
      .get(id);
    return !held;
  }

  /** On another server than last time, that server's last private chat opens (or a new one). The one left behind stays. */
  startOnServer(server: string, before: string): boolean {
    const noted = this.getSetting(SERVER_SETTING_KEY);
    if (noted === server) return false;
    const last = noted ?? before;
    const open = this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY);
    this.tx.immediate(() => {
      this.setSetting(SERVER_SETTING_KEY, server);
      if (!noted) this.setSetting(OLDER_CHATS_SERVER_KEY, before);
      if (last !== server) {
        this.cached
          .prepare(
            `INSERT INTO settings (key, value, updated_at)
             SELECT ? || id, ?, ? FROM conversation WHERE substr(id, 1, 6) = 'local_'
             ON CONFLICT(key) DO NOTHING`,
          )
          .run(chatServerKey(""), last, Date.now());
        if (open?.startsWith("local_")) {
          if (!this.getSetting(chatServerKey(open))) this.setSetting(chatServerKey(open), last);
          this.setSetting(lastChatKey(last), open);
        }
        // An account's chat that was open is left behind too.
        if (open || noted) {
          const next = [server, UNKNOWN_SERVER].map((from) => this.getSetting(lastChatKey(from))).find((id) => id && this.opensHere(id, server));
          this.setSetting(DEFAULT_CONVERSATION_SETTING_KEY, next ?? `local_${crypto.randomUUID()}`);
        }
      }
    });
    return this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY) !== open;
  }

  /** It is the private chat, or was before another one took its place. */
  isPrivate(conversationId: string): boolean {
    return Boolean(
      this.cached
        .prepare(
          `SELECT 1 FROM settings
            WHERE (substr(key, 1, 13) = 'private-chat:' OR substr(key, 1, 22) = 'earlier-private-chats:') AND instr(value, ?) > 0 LIMIT 1`,
        )
        .get(conversationId),
    );
  }

  serverOf(conversationId: string): string | null {
    return this.getSetting(chatServerKey(conversationId));
  }

  noteServer(conversationId: string, server: string): void {
    if (this.serverOf(conversationId) !== server && this.opensHere(conversationId, server)) {
      this.setSetting(chatServerKey(conversationId), server);
    }
  }

  /** Where the chats from before servers were noted were written. */
  serverOfOlderChats(): string | null {
    return this.getSetting(OLDER_CHATS_SERVER_KEY);
  }

  /** Written in, or open, before this moment. */
  isKnown(conversationId: string): boolean {
    return (
      this.getSetting(DEFAULT_CONVERSATION_SETTING_KEY) === conversationId ||
      Boolean(this.cached.prepare("SELECT 1 FROM conversation WHERE id = ?").get(conversationId))
    );
  }

  /** A chat nobody can tell the server of also opens on an own server, where its messages go only there. */
  opensHere(conversationId: string, server: string): boolean {
    const noted = this.serverOf(conversationId) ?? server;
    return noted === server || (noted === UNKNOWN_SERVER && server !== DESKTOP_HOSTED_SERVER_ID);
  }

  listConversationSummaries(
    args: {
      limit?: number;
      cursor?: { updatedAt?: number; conversationId?: string } | null;
    } = {},
  ): {
    conversations: Array<{
      conversationId: string;
      title: string;
      latestMessageId?: string;
      latestMessageAt?: number;
      createdAt: number;
      updatedAt: number;
    }>;
    hasMore: boolean;
    nextCursor?: { updatedAt: number; conversationId: string };
  } {
    const requestedLimit = asFiniteNumber(args.limit);
    const limit = Math.min(100, Math.max(1, Math.floor(requestedLimit ?? 50)));
    const cursorUpdatedAt = asFiniteNumber(args.cursor?.updatedAt);
    const cursorConversationId = asTrimmedString(args.cursor?.conversationId);
    const hasCursor = cursorUpdatedAt !== null && Boolean(cursorConversationId);
    const rows = this.cached
      .prepare(
        `WITH page AS (
           SELECT id, created_at, updated_at
           FROM conversation
           WHERE status = 'active' AND kind = 'chat'
             ${hasCursor ? "AND (updated_at < ? OR (updated_at = ? AND id < ?))" : ""}
           ORDER BY updated_at DESC, id DESC
           LIMIT ?
         )
         SELECT
           page.id AS conversationId,
           page.created_at AS createdAt,
           page.updated_at AS updatedAt,
           latest.id AS latestMessageId,
           latest.created_at AS latestMessageAt,
           latest.payload AS payloadJson
         FROM page
         LEFT JOIN entry AS latest ON latest.rowid = (
           SELECT candidate.rowid
           FROM entry AS candidate
           WHERE candidate.conversation_id = page.id
             AND candidate.visible = 1
             AND candidate.search_text IS NOT NULL
             AND trim(candidate.search_text) <> ''
           ORDER BY candidate.seq DESC
           LIMIT 1
         )
         ORDER BY page.updated_at DESC, page.id DESC`,
      )
      .all(
        ...(hasCursor
          ? [cursorUpdatedAt, cursorUpdatedAt, cursorConversationId, limit + 1]
          : [limit + 1]),
      ) as Array<{
      conversationId: string;
      createdAt: number;
      updatedAt: number;
      latestMessageId: string | null;
      latestMessageAt: number | null;
      payloadJson: string | null;
    }>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const conversations = pageRows.map((row) => {
      return {
        conversationId: row.conversationId,
        title: conversationTitle(row.payloadJson),
        ...(row.latestMessageId
          ? { latestMessageId: row.latestMessageId }
          : {}),
        ...(typeof row.latestMessageAt === "number"
          ? { latestMessageAt: row.latestMessageAt }
          : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
    const last = conversations.at(-1);
    return {
      conversations,
      hasMore,
      ...(hasMore && last
        ? {
            nextCursor: {
              updatedAt: last.updatedAt,
              conversationId: last.conversationId,
            },
          }
        : {}),
    };
  }

  getConversationSummary(conversationId: string): {
    conversationId: string;
    title: string;
    updatedAt: number;
  } | null {
    const row = this.cached
      .prepare(
        `SELECT
           conversation.id AS conversationId,
           conversation.updated_at AS updatedAt,
           latest.payload AS payloadJson
         FROM conversation
         LEFT JOIN entry AS latest ON latest.rowid = (
           SELECT candidate.rowid
           FROM entry AS candidate
           WHERE candidate.conversation_id = conversation.id
             AND candidate.visible = 1
             AND candidate.search_text IS NOT NULL
             AND trim(candidate.search_text) <> ''
           ORDER BY candidate.seq DESC
           LIMIT 1
         )
         WHERE conversation.id = ?
           AND conversation.kind = 'chat'
           AND conversation.status = 'active'
         LIMIT 1`,
      )
      .get(conversationId) as
      | {
          conversationId: string;
          updatedAt: number;
          payloadJson: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      conversationId: row.conversationId,
      title: conversationTitle(row.payloadJson),
      updatedAt: row.updatedAt,
    };
  }

  deleteConversation(conversationId: string): boolean {
    conversationId = requireConversationId(conversationId);
    const exists = this.conversationExists(conversationId);
    if (!exists) return false;
    this.tx.immediate(() => {
      this.cached
        .prepare("DELETE FROM settings WHERE key = ? AND value = ?")
        .run(DEFAULT_CONVERSATION_SETTING_KEY, conversationId);
      this.cached.prepare("DELETE FROM settings WHERE key = ?").run(chatServerKey(conversationId));
      this.cached
        .prepare("DELETE FROM conversation WHERE id = ?")
        .run(conversationId);
    });
    this.localWriteGen += 1;
    this.eventCountCache.delete(conversationId);
    return true;
  }

  resolveCursorSequence(conversationId: string, cursor: Cursor): Cursor;
  resolveCursorSequence(
    conversationId: string,
    cursor: Cursor | null,
  ): Cursor | null;
  resolveCursorSequence(
    conversationId: string,
    cursor: Cursor | null,
  ): Cursor | null {
    if (!cursor) return cursor;
    if (typeof cursor.sequence === "number") return cursor;
    if (typeof cursor.id !== "string" || cursor.id.length === 0) return cursor;
    const row = this.cached
      .prepare(
        "SELECT seq AS sequence FROM entry WHERE conversation_id = ? AND id = ? LIMIT 1",
      )
      .get(conversationId, cursor.id) as { sequence?: number } | undefined;
    return typeof row?.sequence === "number"
      ? { ...cursor, sequence: row.sequence }
      : cursor;
  }

  getEventCursor(conversationId: string, eventIdInput: string): Cursor | null {
    conversationId = requireConversationId(conversationId);
    const eventId = asTrimmedString(eventIdInput);
    if (!eventId) return null;
    const row = this.cached
      .prepare(
        `SELECT id AS _id, created_at AS timestamp, seq AS sequence
         FROM entry WHERE conversation_id = ? AND id = ? LIMIT 1`,
      )
      .get(conversationId, eventId) as
      | { _id: string; timestamp: number; sequence: number }
      | undefined;
    if (!row) return null;
    return { id: row._id, timestamp: row.timestamp, sequence: row.sequence };
  }

  private lastVisibleUserSeq(
    conversationId: string,
    atOrBeforeSeq?: number,
  ): number | null {
    const row = this.cached
      .prepare(
        `SELECT seq FROM entry
         WHERE conversation_id = ? AND type = 'user_message' AND visible = 1
           ${typeof atOrBeforeSeq === "number" ? "AND seq <= ?" : ""}
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(
        ...(typeof atOrBeforeSeq === "number"
          ? [conversationId, atOrBeforeSeq]
          : [conversationId]),
      ) as { seq?: number } | undefined;
    return typeof row?.seq === "number" ? row.seq : null;
  }

  private reassignTurns(conversationId: string, fromSeq: number): void {
    this.cached
      .prepare(
        `UPDATE entry SET turn_seq = (
           SELECT turn_source.seq FROM entry AS turn_source
           WHERE turn_source.conversation_id = entry.conversation_id
             AND turn_source.type = 'user_message'
             AND turn_source.visible = 1
             AND turn_source.seq <= entry.seq
           ORDER BY turn_source.seq DESC LIMIT 1
         )
         WHERE conversation_id = ? AND seq >= ?`,
      )
      .run(conversationId, fromSeq);
  }

  upsertEvent(args: {
    conversationId: string;
    eventId: string;
    type: string;
    timestamp: number;
    deviceId?: string;
    requestId?: string;
    targetDeviceId?: string;
    runId?: string;
    agentType?: string;
    payload?: Record<string, unknown>;
    channelEnvelope?: Record<string, unknown>;
    ensureConversation?: boolean;
    knownNew?: boolean;
  }): Cursor {
    const visible = computeChatVisibility(args.type, args.payload);
    const searchText = computeSearchText(args.type, args.payload);
    const payloadJson = toJsonValueString(args.payload ?? null);
    const envelopeJson = toJsonValueString(args.channelEnvelope ?? null);
    const existing = args.knownNew
      ? undefined
      : (this.cached
          .prepare(
            `SELECT conversation_id AS conversationId, seq, visible, type
             FROM entry WHERE id = ? LIMIT 1`,
          )
          .get(args.eventId) as
          | { conversationId: string; seq: number; visible: number; type: string }
          | undefined);
    if (existing && existing.conversationId !== args.conversationId) {
      if (existing.type === "assistant_message") {
        this.cached
          .prepare(
            "DELETE FROM entry_ref WHERE conversation_id = ? AND entry_seq = ?",
          )
          .run(existing.conversationId, existing.seq);
      }
      this.cached.prepare("DELETE FROM entry WHERE id = ?").run(args.eventId);
      this.eventCountCache.delete(existing.conversationId);
    }
    if (existing && existing.conversationId === args.conversationId) {
      if (args.ensureConversation) {
        this.touchConversation(args.conversationId, args.timestamp);
      }
      this.cached
        .prepare(
          `UPDATE entry SET
             type = ?, role = ?, visible = ?,
             device_id = ?, request_id = ?, target_device_id = ?,
             run_id = COALESCE(?, run_id),
             agent_type = COALESCE(?, agent_type),
             payload = ?, channel_envelope = ?, search_text = ?,
             created_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          args.type,
          eventRoleForType(args.type),
          visible,
          args.deviceId ?? null,
          args.requestId ?? null,
          args.targetDeviceId ?? null,
          args.runId ?? null,
          args.agentType ?? null,
          payloadJson,
          envelopeJson,
          searchText,
          args.timestamp,
          args.timestamp,
          args.eventId,
        );
      if (args.type === "user_message" && existing.visible !== visible) {
        this.reassignTurns(args.conversationId, existing.seq);
      }
      if (
        existing.type === "assistant_message" ||
        args.type === "assistant_message"
      ) {
        this.syncEntryRefs(
          args.conversationId,
          existing.seq,
          args.type,
          args.payload,
          existing.type === "assistant_message",
        );
      }
      this.localWriteGen += 1;
      if (
        NON_EVENT_TYPE_SET.has(existing.type) !==
        NON_EVENT_TYPE_SET.has(args.type)
      ) {
        this.eventCountCache.delete(args.conversationId);
      }
      return {
        id: args.eventId,
        timestamp: args.timestamp,
        sequence: existing.seq,
      };
    }
    const seq = args.ensureConversation
      ? this.claimSeqEnsuringConversation(args.conversationId, args.timestamp)
      : this.claimSeq(args.conversationId);
    const turnSeq =
      args.type === "user_message" && visible === 1
        ? seq
        : this.lastVisibleUserSeq(args.conversationId);
    this.cached
      .prepare(
        `INSERT INTO entry (
           conversation_id, seq, id, type, role, visible, turn_seq,
           device_id, request_id, target_device_id, run_id, agent_type,
           payload, channel_envelope, search_text, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        args.conversationId,
        seq,
        args.eventId,
        args.type,
        eventRoleForType(args.type),
        visible,
        turnSeq,
        args.deviceId ?? null,
        args.requestId ?? null,
        args.targetDeviceId ?? null,
        args.runId ?? null,
        args.agentType ?? null,
        payloadJson,
        envelopeJson,
        searchText,
        args.timestamp,
        args.timestamp,
      );
    if (args.type === "assistant_message") {
      this.insertEntryRefs(args.conversationId, seq, args.payload);
    }
    this.localWriteGen += 1;
    this.eventCountCache.delete(args.conversationId);
    return { id: args.eventId, timestamp: args.timestamp, sequence: seq };
  }

  appendEvent(args: {
    conversationId: string;
    type: string;
    payload?: unknown;
    deviceId?: string;
    requestId?: string;
    targetDeviceId?: string;
    channelEnvelope?: unknown;
    timestamp?: number;
    eventId?: string;
  }): LocalChatEventRecord {
    const conversationId = requireConversationId(args.conversationId);
    const type = asTrimmedString(args.type);
    if (!type) {
      throw new Error("type is required.");
    }
    const timestamp = asFiniteNumber(args.timestamp) ?? Date.now();
    const explicitEventId = asTrimmedString(args.eventId);
    const knownNew = !explicitEventId;
    const eventId = explicitEventId || `local-${generateLocalId()}`;
    const payload = asObject(args.payload) ?? undefined;
    const channelEnvelope =
      parseChannelEnvelope(args.channelEnvelope) ?? undefined;
    const deviceId = asTrimmedString(args.deviceId) || undefined;
    const requestId = asTrimmedString(args.requestId) || undefined;
    const targetDeviceId = asTrimmedString(args.targetDeviceId) || undefined;
    const prevCachedCount = knownNew
      ? this.eventCountCache.get(conversationId)
      : undefined;
    let cursor: Cursor | null = null;
    this.tx.immediate(() => {
      cursor = this.upsertEvent({
        conversationId,
        eventId,
        type,
        timestamp,
        deviceId,
        requestId,
        targetDeviceId,
        payload,
        channelEnvelope,
        ensureConversation: true,
        knownNew,
      });
    });
    if (prevCachedCount !== undefined) {
      this.eventCountCache.set(
        conversationId,
        prevCachedCount + (NON_EVENT_TYPE_SET.has(type) ? 0 : 1),
      );
    }
    return {
      _id: eventId,
      timestamp,
      ...(cursor && typeof (cursor as Cursor).sequence === "number"
        ? { sequence: (cursor as Cursor).sequence }
        : {}),
      type,
      ...(deviceId ? { deviceId } : {}),
      ...(requestId ? { requestId } : {}),
      ...(targetDeviceId ? { targetDeviceId } : {}),
      ...(payload ? { payload } : {}),
      ...(channelEnvelope ? { channelEnvelope } : {}),
    };
  }

  mergeEventPayload(args: {
    conversationId: string;
    eventId: string;
    patch: Record<string, unknown>;
  }): LocalChatEventRecord | null {
    const conversationId = requireConversationId(args.conversationId);
    const eventId = asTrimmedString(args.eventId);
    if (!eventId) return null;
    let updatedRecord: LocalChatEventRecord | null = null;
    this.tx.immediate(() => {
      updatedRecord = null;
      const existingRow = this.cached
        .prepare(
          `SELECT ${ENTRY_SELECT} FROM entry
           WHERE entry.id = ? AND entry.conversation_id = ?`,
        )
        .get(eventId, conversationId) as EntryRow | undefined;
      if (!existingRow) {
        return;
      }
      const existingPayload = parseJsonRecord(existingRow.payloadJson) ?? {};
      const mergedPayload = { ...existingPayload, ...args.patch };
      const visible = computeChatVisibility(existingRow.type, mergedPayload);
      const searchText = computeSearchText(existingRow.type, mergedPayload);
      this.cached
        .prepare(
          `UPDATE entry SET payload = ?, visible = ?, search_text = ?, updated_at = ?
           WHERE id = ? AND conversation_id = ?`,
        )
        .run(
          toJsonValueString(mergedPayload),
          visible,
          searchText,
          Date.now(),
          eventId,
          conversationId,
        );
      updatedRecord = {
        ...this.deserializeEventRow(existingRow),
        payload: mergedPayload,
      };
    });
    return updatedRecord;
  }

  reactToUserMessage(args: {
    conversationId: string;
    emoji: string;
    at?: number;
  } & ({ sequence: number } | { eventId: string })): LocalChatEventRecord | null {
    const conversationId = requireConversationId(args.conversationId);
    const row = this.cached
      .prepare(
        `SELECT id FROM entry
         WHERE conversation_id = ? AND ${"eventId" in args ? "id" : "seq"} = ?
           AND type = 'user_message' AND visible = 1
         LIMIT 1`,
      )
      .get(conversationId, "eventId" in args ? args.eventId : args.sequence) as { id: string } | undefined;
    if (!row) return null;
    return this.mergeEventPayload({
      conversationId,
      eventId: row.id,
      patch: { reaction: { emoji: args.emoji, at: args.at ?? Date.now() } },
    });
  }

  hideEvents(
    conversationId: string,
    ids: readonly string[],
    idPrefixes: readonly string[],
  ): number {
    conversationId = requireConversationId(conversationId);
    let hidden = 0;
    this.tx.immediate(() => {
      hidden = 0;
      for (const id of ids) {
        hidden += Number(
          (this.cached
            .prepare("UPDATE entry SET visible = 0 WHERE conversation_id = ? AND id = ? AND visible = 1")
            .run(conversationId, id) as { changes: number }).changes,
        );
      }
      for (const prefix of idPrefixes) {
        hidden += Number(
          (this.cached
            .prepare(
              "UPDATE entry SET visible = 0 WHERE conversation_id = ? AND substr(id, 1, ?) = ? AND visible = 1",
            )
            .run(conversationId, prefix.length, prefix) as { changes: number }).changes,
        );
      }
    });
    return hidden;
  }

  hasEvent(
    conversationId: string,
    eventIdInput: string,
    typeInput?: string,
  ): boolean {
    conversationId = requireConversationId(conversationId);
    const eventId = asTrimmedString(eventIdInput);
    if (!eventId) return false;
    const type = asTrimmedString(typeInput);
    const row = this.cached
      .prepare(
        type
          ? `SELECT 1 AS present FROM entry
             WHERE conversation_id = ? AND id = ? AND type = ? LIMIT 1`
          : `SELECT 1 AS present FROM entry
             WHERE conversation_id = ? AND id = ? LIMIT 1`,
      )
      .get(
        ...(type ? [conversationId, eventId, type] : [conversationId, eventId]),
      );
    return Boolean(row);
  }

  hasEventId(eventIdInput: string, typeInput?: string): boolean {
    const eventId = asTrimmedString(eventIdInput);
    if (!eventId) return false;
    const type = asTrimmedString(typeInput);
    const statement = this.cached.prepare(
      type
        ? "SELECT 1 AS present FROM entry WHERE id = ? AND type = ? LIMIT 1"
        : "SELECT 1 AS present FROM entry WHERE id = ? LIMIT 1",
    );
    return Boolean(
      type ? statement.get(eventId, type) : statement.get(eventId),
    );
  }

  deserializeEventRow(row: EntryRow): LocalChatEventRecord {
    const envelope = row.channelEnvelopeJson
      ? parseChannelEnvelope(parseJsonRecord(row.channelEnvelopeJson))
      : undefined;
    const payload = parseJsonRecord(row.payloadJson);
    return {
      _id: row._id,
      timestamp: row.timestamp,
      ...(typeof row.sequence === "number" ? { sequence: row.sequence } : {}),
      type: row.type,
      ...(row.deviceId ? { deviceId: row.deviceId } : {}),
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(row.targetDeviceId ? { targetDeviceId: row.targetDeviceId } : {}),
      ...(payload ? { payload } : {}),
      ...(envelope ? { channelEnvelope: envelope } : {}),
    };
  }

  listEvents(conversationId: string, maxItems = 200): LocalChatEventRecord[] {
    conversationId = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(maxItems));
    const rows = this.cached
      .prepare(
        `SELECT * FROM (
           SELECT ${ENTRY_SELECT} FROM entry
           WHERE entry.conversation_id = ?
             AND entry.type NOT IN (${placeholders(NON_EVENT_TYPES)})
           ORDER BY entry.seq DESC
           LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(conversationId, ...NON_EVENT_TYPES, normalizedLimit) as EntryRow[];
    return rows.map((row) => this.deserializeEventRow(row));
  }

  openEventWindow(
    conversationId: string,
    maxItems: number,
  ): LocalChatEventWindow {
    conversationId = requireConversationId(conversationId);
    const windowOffset = Math.max(1, Math.floor(maxItems)) - 1;
    let cachedMinSeq: number | null = null;
    let cachedGen = -1;
    let cachedVersion = -1;
    const resolveMinSeq = (): number => {
      const version = this.syncCacheVersion();
      if (
        cachedMinSeq !== null &&
        cachedGen === this.localWriteGen &&
        cachedVersion === version
      ) {
        return cachedMinSeq;
      }
      const floorRow = this.cached
        .prepare(
          `SELECT seq FROM entry
           WHERE conversation_id = ?
             AND type NOT IN (${placeholders(NON_EVENT_TYPES)})
           ORDER BY seq DESC
           LIMIT 1 OFFSET ?`,
        )
        .get(conversationId, ...NON_EVENT_TYPES, windowOffset) as
        | { seq?: number }
        | undefined;
      cachedMinSeq = typeof floorRow?.seq === "number" ? floorRow.seq : 0;
      cachedGen = this.localWriteGen;
      cachedVersion = version;
      return cachedMinSeq;
    };
    return {
      query: (query: LocalChatEventWindowQuery) => {
        if (query.types.length === 0) return [];
        const minSeq = resolveMinSeq();
        const clauses = [
          "entry.conversation_id = ?",
          `entry.type IN (${placeholders(query.types)})`,
          "entry.seq >= ?",
        ];
        const params: unknown[] = [conversationId, ...query.types, minSeq];
        if (query.beforeTimestamp !== undefined) {
          clauses.push("entry.created_at < ?");
          params.push(query.beforeTimestamp);
        }
        if (query.payloadKey !== undefined) {
          clauses.push("instr(entry.payload, ?) > 0");
          params.push(JSON.stringify(query.payloadKey));
        }
        const limit =
          query.limit !== undefined && query.limit >= 0
            ? Math.floor(query.limit)
            : -1;
        const rows = this.cached
          .prepare(
            `SELECT * FROM (
               SELECT ${ENTRY_SELECT} FROM entry
               WHERE ${clauses.join(" AND ")}
               ORDER BY entry.seq DESC
               LIMIT ?
             ) ORDER BY sequence ASC`,
          )
          .all(...params, limit) as EntryRow[];
        return rows.map((row) => this.deserializeEventRow(row));
      },
    };
  }

  listEventsBefore(
    conversationId: string,
    opts: { beforeTimestampMs: number; beforeId?: string; limit?: number },
  ): LocalChatEventRecord[] {
    conversationId = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(opts.limit ?? 50));
    const before = this.resolveCursorSequence(conversationId, {
      timestamp: Math.floor(opts.beforeTimestampMs),
      id: opts.beforeId ?? "",
    });
    const keyset = cursorKeyset("<", before);
    const rows = this.cached
      .prepare(
        `SELECT * FROM (
           SELECT ${ENTRY_SELECT} FROM entry
           WHERE entry.conversation_id = ?
             AND entry.type NOT IN (${placeholders(NON_EVENT_TYPES)})
             AND ${keyset.clause}
           ORDER BY entry.seq DESC
           LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(
        conversationId,
        ...NON_EVENT_TYPES,
        ...keyset.params,
        normalizedLimit,
      ) as EntryRow[];
    return rows.map((row) => this.deserializeEventRow(row));
  }

  listLifecycleEventsByIds(eventIdsInput: string[]): LocalChatEventRecord[] {
    const eventIds = [
      ...new Set(eventIdsInput.map(asTrimmedString).filter(Boolean)),
    ].slice(0, 500);
    if (eventIds.length === 0) return [];
    const rows = this.cached
      .prepare(
        `SELECT ${ENTRY_SELECT} FROM entry
         WHERE entry.id IN (SELECT value FROM json_each(?))
           AND entry.type IN (${placeholders(LIFECYCLE_EVENT_TYPES)})
         ORDER BY entry.created_at ASC, entry.id ASC`,
      )
      .all(JSON.stringify(eventIds), ...LIFECYCLE_EVENT_TYPES) as EntryRow[];
    return rows.map((row) => this.deserializeEventRow(row));
  }

  listRecentActivitySince(args: {
    sinceMs: number;
    limit?: number;
  }): Array<LocalChatEventRecord & { conversationId: string }> {
    const sinceMs = Number.isFinite(args.sinceMs)
      ? Math.max(0, Math.floor(args.sinceMs))
      : 0;
    const normalizedLimit = Math.max(
      1,
      Math.min(Math.floor(args.limit ?? 80), 500),
    );
    const rows = this.cached
      .prepare(
        `SELECT * FROM (
           SELECT entry.conversation_id AS conversationId, ${ENTRY_SELECT}
           FROM entry
           WHERE entry.created_at >= ?
             AND entry.type IN (${placeholders([...CHAT_MESSAGE_TYPES, ...LIFECYCLE_EVENT_TYPES, "tool_result"])})
           ORDER BY entry.created_at DESC, entry.id DESC
           LIMIT ?
         ) ORDER BY timestamp ASC, _id ASC`,
      )
      .all(
        sinceMs,
        ...CHAT_MESSAGE_TYPES,
        ...LIFECYCLE_EVENT_TYPES,
        "tool_result",
        normalizedLimit,
      ) as Array<EntryRow & { conversationId: string }>;
    return rows.map((row) => ({
      conversationId: row.conversationId,
      ...this.deserializeEventRow(row),
    }));
  }

  listActivity(
    conversationId: string,
    args: {
      limit?: number;
      beforeTimestampMs?: number;
      beforeId?: string;
    } = {},
  ): { activities: LocalChatEventRecord[] } {
    conversationId = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(args.limit ?? 500));
    const clauses = [
      "entry.conversation_id = ?",
      `entry.type IN (${placeholders(LIFECYCLE_EVENT_TYPES)})`,
    ];
    const params: unknown[] = [conversationId, ...LIFECYCLE_EVENT_TYPES];
    if (typeof args.beforeTimestampMs === "number") {
      const before = this.resolveCursorSequence(conversationId, {
        timestamp: Math.floor(args.beforeTimestampMs),
        id: args.beforeId ?? "",
      });
      const keyset = cursorKeyset("<", before);
      clauses.push(keyset.clause);
      params.push(...keyset.params);
    }
    params.push(normalizedLimit);
    const rows = this.cached
      .prepare(
        `SELECT * FROM (
           SELECT ${ENTRY_SELECT} FROM entry
           WHERE ${clauses.join(" AND ")}
           ORDER BY entry.seq DESC
           LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(...params) as EntryRow[];
    return { activities: rows.map((row) => this.deserializeEventRow(row)) };
  }

  listFiles(
    conversationId: string,
    args: {
      limit?: number;
      beforeTimestampMs?: number;
      beforeId?: string;
    } = {},
  ): { files: LocalChatEventRecord[] } {
    conversationId = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(args.limit ?? 500));
    const clauses = [
      "entry.conversation_id = ?",
      FILE_ENTRY_CANDIDATE,
      "(json_extract(entry.payload, '$.text') LIKE '%](%' OR json_extract(entry.payload, '$.result') LIKE '%](%')",
    ];
    const params: unknown[] = [conversationId];
    if (typeof args.beforeTimestampMs === "number") {
      const before = this.resolveCursorSequence(conversationId, {
        timestamp: Math.floor(args.beforeTimestampMs),
        id: args.beforeId ?? "",
      });
      const keyset = cursorKeyset("<", before);
      clauses.push(keyset.clause);
      params.push(...keyset.params);
    }
    params.push(normalizedLimit);
    const rows = this.cached
      .prepare(
        `SELECT * FROM (
           SELECT ${ENTRY_SELECT} FROM entry
           WHERE ${clauses.join(" AND ")}
           ORDER BY entry.seq DESC
           LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(...params) as EntryRow[];
    return { files: rows.map((row) => this.deserializeEventRow(row)) };
  }

  getEventCount(conversationId: string): number {
    conversationId = requireConversationId(conversationId);
    this.syncCacheVersion();
    const cached = this.eventCountCache.get(conversationId);
    if (cached !== undefined) return cached;
    const row = this.cached
      .prepare(
        `SELECT COUNT(*) AS count FROM entry
         WHERE conversation_id = ?
           AND type NOT IN (${placeholders(NON_EVENT_TYPES)})`,
      )
      .get(conversationId, ...NON_EVENT_TYPES) as
      | { count?: number }
      | undefined;
    const count = typeof row?.count === "number" ? row.count : 0;
    this.eventCountCache.set(conversationId, count);
    return count;
  }

  listSyncMessages(
    conversationId: string,
    maxMessages = MAX_EVENTS_PER_CONVERSATION,
  ): Array<{
    localMessageId: string;
    role: "user" | "assistant";
    text: string;
    timestamp: number;
    deviceId?: string;
  }> {
    conversationId = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(maxMessages));
    const messages: Array<{
      localMessageId: string;
      role: "user" | "assistant";
      text: string;
      timestamp: number;
      deviceId?: string;
    }> = [];
    const firstPageStmt = this.cached.prepare(
      `SELECT entry.id AS _id, entry.seq AS seq, entry.created_at AS timestamp, entry.type AS type,
              entry.device_id AS deviceId, entry.payload AS payloadJson
       FROM entry
       WHERE entry.conversation_id = ?
         AND entry.type IN (${placeholders(CHAT_MESSAGE_TYPES)})
         AND entry.visible = 1
       ORDER BY entry.seq DESC
       LIMIT ?`,
    );
    const nextPageStmt = this.cached.prepare(
      `SELECT entry.id AS _id, entry.seq AS seq, entry.created_at AS timestamp, entry.type AS type,
              entry.device_id AS deviceId, entry.payload AS payloadJson
       FROM entry
       WHERE entry.conversation_id = ?
         AND entry.type IN (${placeholders(CHAT_MESSAGE_TYPES)})
         AND entry.visible = 1
         AND entry.seq < ?
       ORDER BY entry.seq DESC
       LIMIT ?`,
    );
    let scanned = 0;
    let beforeSeq: number | null = null;
    let pageSize = Math.min(
      CUTOFF_SCAN_CEILING,
      Math.max(normalizedLimit + 16, Math.min(normalizedLimit * 2, 256)),
    );
    while (messages.length < normalizedLimit && scanned < CUTOFF_SCAN_CEILING) {
      const fetchLimit = Math.min(pageSize, CUTOFF_SCAN_CEILING - scanned);
      const rows = (
        beforeSeq === null
          ? firstPageStmt.all(conversationId, ...CHAT_MESSAGE_TYPES, fetchLimit)
          : nextPageStmt.all(
              conversationId,
              ...CHAT_MESSAGE_TYPES,
              beforeSeq,
              fetchLimit,
            )
      ) as Array<{
        _id: string;
        seq: number;
        timestamp: number;
        type: string;
        deviceId: string | null;
        payloadJson: string | null;
      }>;
      if (rows.length === 0) break;
      scanned += rows.length;
      for (const row of rows) {
        const payload = parseJsonRecord(row.payloadJson);
        const text = eventTextFromPayload(payload);
        if (!text) continue;
        const role = row.type === "user_message" ? "user" : "assistant";
        messages.push({
          localMessageId: row._id,
          role,
          text,
          timestamp: row.timestamp,
          ...(role === "user" && row.deviceId ? { deviceId: row.deviceId } : {}),
        });
        if (messages.length >= normalizedLimit) break;
      }
      if (rows.length < fetchLimit) break;
      beforeSeq = rows[rows.length - 1]!.seq;
      pageSize = Math.min(CUTOFF_SCAN_CEILING - scanned, pageSize * 2);
    }
    return messages.reverse();
  }

  listMessagesAfterSeq(
    conversationId: string,
    afterSeq: number,
    limit: number,
  ): {
    messages: Array<{
      id: string;
      seq: number;
      role: "user" | "assistant";
      text: string;
      timestamp: number;
      writer?: string;
    }>;
    throughSeq: number;
    complete: boolean;
  } {
    conversationId = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(limit));
    const rows = this.cached
      .prepare(
        `SELECT entry.id AS id, entry.seq AS seq, entry.created_at AS timestamp,
                entry.type AS type, entry.payload AS payloadJson
         FROM entry
         WHERE entry.conversation_id = ?
           AND entry.seq > ?
           AND entry.type IN (${placeholders(CHAT_MESSAGE_TYPES)})
           AND entry.visible = 1
         ORDER BY entry.seq ASC
         LIMIT ?`,
      )
      .all(
        conversationId,
        afterSeq,
        ...CHAT_MESSAGE_TYPES,
        normalizedLimit,
      ) as Array<{
      id: string;
      seq: number;
      timestamp: number;
      type: string;
      payloadJson: string | null;
    }>;
    const messages: Array<{
      id: string;
      seq: number;
      role: "user" | "assistant";
      text: string;
      timestamp: number;
      writer?: string;
    }> = [];
    for (const row of rows) {
      const payload = parseJsonRecord(row.payloadJson);
      const text = eventTextFromPayload(payload);
      if (!text) continue;
      const metadata = payload?.metadata;
      const writer =
        metadata && typeof metadata === "object" && typeof (metadata as { writer?: unknown }).writer === "string"
          ? (metadata as { writer: string }).writer
          : undefined;
      messages.push({
        id: row.id,
        seq: row.seq,
        role: row.type === "user_message" ? "user" : "assistant",
        text,
        timestamp: row.timestamp,
        ...(writer ? { writer } : {}),
      });
    }
    return {
      messages,
      throughSeq: rows.at(-1)?.seq ?? afterSeq,
      complete: rows.length < normalizedLimit,
    };
  }

  private insertEntryRefs(
    conversationId: string,
    entrySeq: number,
    payload: Record<string, unknown> | undefined,
  ): void {
    const refs = readReplyRefs(payload);
    if (refs.length === 0) return;
    const insert = this.cached.prepare(
      `INSERT OR IGNORE INTO entry_ref (
         conversation_id, entry_seq, target_kind, target_key
       ) VALUES (?, ?, ?, ?)`,
    );
    for (const ref of refs) {
      insert.run(
        conversationId,
        entrySeq,
        ref.kind,
        ref.kind === "message" ? String(ref.sequence) : ref.threadId,
      );
    }
  }

  private syncEntryRefs(
    conversationId: string,
    entrySeq: number,
    type: string,
    payload: Record<string, unknown> | undefined,
    deleteExisting = true,
  ): void {
    if (deleteExisting) {
      this.cached
        .prepare(
          "DELETE FROM entry_ref WHERE conversation_id = ? AND entry_seq = ?",
        )
        .run(conversationId, entrySeq);
    }
    if (type !== "assistant_message") return;
    this.insertEntryRefs(conversationId, entrySeq, payload);
  }


  listReplyCounts(conversationId: string): ReplyCounts {
    conversationId = requireConversationId(conversationId);
    const rows = this.cached
      .prepare(
        `SELECT target_kind AS kind, target_key AS key, COUNT(*) AS count
         FROM entry_ref
         WHERE conversation_id = ?
         GROUP BY target_kind, target_key`,
      )
      .all(conversationId) as Array<{
      kind: string;
      key: string;
      count: number;
    }>;
    const counts: ReplyCounts = { messages: {}, agents: {} };
    const messageSeqs: number[] = [];
    const countBySeq = new Map<number, number>();
    for (const row of rows) {
      if (row.kind === "agent") {
        counts.agents[row.key] = row.count;
        continue;
      }
      const seq = Number.parseInt(row.key, 10);
      if (!Number.isSafeInteger(seq)) continue;
      messageSeqs.push(seq);
      countBySeq.set(seq, row.count);
    }
    if (messageSeqs.length > 0) {
      const idRows = this.cached
        .prepare(
          `SELECT id, seq FROM entry
           WHERE conversation_id = ? AND seq IN (SELECT value FROM json_each(?))`,
        )
        .all(conversationId, JSON.stringify(messageSeqs)) as Array<{
        id: string;
        seq: number;
      }>;
      for (const row of idRows) {
        counts.messages[row.id] = countBySeq.get(row.seq) ?? 0;
      }
    }
    return counts;
  }
}
