import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkpointConnectionOffThread } from "@stella/node-shared/storage/wal-checkpoints";
import {
  getDesktopDatabasePath,
  initializeDesktopDatabase,
} from "@stella/node-shared/storage/database-init";
import {
  SessionStore,
  projectLocalChatUpdateEvent,
} from "@stella/node-shared/storage/session-store";
import type {
  LocalChatActivityWindow,
  LocalChatAppendEventArgs,
  LocalChatEventRecord,
  LocalChatFilesWindow,
  LocalChatMessageRecord,
  LocalChatMessageWindow,
} from "@stella/node-shared/storage/shared";
import { SqliteConnection } from "@stella/node-shared/storage/shared";
import { compactCopyWaits, takeCompactCopy } from "@stella/node-shared/storage/compact-copy";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";
import { sleep } from "@stella/node-shared/shared/effect-timers";
import type {
  CloudConversationCacheLifecycleAuthority,
  CloudConversationCachePurgeResult,
  CloudConversationCacheReplaceResult,
  CloudConversationCacheSerializedSnapshot,
  CloudConversationCacheSnapshot,
} from "@stella/contracts/cloud-conversation-cache";
import type {
  LocalChatUpdatedPayload,
} from "@stella/contracts/local-chat";
import type {
  ConversationFocusRoot,
} from "@stella/contracts/reply-refs";
import {
  buildMobileSyncMessages,
  type LocalChatSyncMessageWithArtifacts,
} from "./local-chat-artifacts.js";
import { parseWelcomeMark } from "@stella/contracts/welcome-message";
import { CloudConversationCacheClient } from "./cloud-conversation-cache-client.js";
import type { PiChatRequest, PiJournalRequest } from "@stella/contracts/pi-chat";
import { CHAT_SERVERS_UNREAD_ENV } from "@stella/contracts/desktop/self-host";
import { currentServer, serverOfOlderContent } from "./content-server.js";

type LocalChatHistoryServiceOptions = {
  stellaAppDir: string;
  onUpdated?: (payload: LocalChatUpdatedPayload | null) => void;
};

const TAKE_COPY_TRIES = 10;
const TAKE_COPY_WAIT_MS = 20;

const openNodeSqliteDatabase = (dbPath: string): SqliteConnection =>
  new SqliteConnection(new DatabaseSync(dbPath));

export class LocalChatHistoryService {
  private db: SqliteConnection | null = null;
  private store: SessionStore | null = null;
  private cloudConversationCacheStore: CloudConversationCacheClient | null =
    null;
  private readonly stellaAppDir: string;
  private readonly onUpdated?: (
    payload: LocalChatUpdatedPayload | null,
  ) => void;
  private resetInProgress = false;
  /** This start is on another server than the last one, and each has its own last private chat. */
  switchedServer = false;
  /** The private chat of a start that couldn't tell which chats are this server's: a new one, until the next start. */
  private newChat: string | null = null;
  /** That chat was open with saving off, so it doesn't join an account. */
  private newChatPrivate = false;
  constructor(options: LocalChatHistoryServiceOptions) {
    this.stellaAppDir = options.stellaAppDir;
    this.onUpdated = options.onUpdated;
    this.open();
  }

  private open(): void {
    const dbPath = getDesktopDatabasePath(this.stellaAppDir);
    const db = openNodeSqliteDatabase(dbPath);
    initializeDesktopDatabase(db);
    checkpointConnectionOffThread(db, dbPath);
    this.db = db;
    this.store = new SessionStore(db);
    const server = currentServer();
    const older = serverOfOlderContent();
    this.newChat = null;
    // "0" also tells a runtime left over from an older version, which opens any chat, from this one's.
    if (older === server) delete process.env[CHAT_SERVERS_UNREAD_ENV];
    else process.env[CHAT_SERVERS_UNREAD_ENV] = "0";
    try {
      if (this.store.chat.startOnServer(server, older)) this.switchedServer = true;
    } catch (error) {
      console.warn("[local-chat] Couldn't tell which chats are this server's.", error);
      if (older === server) return;
      this.switchedServer = true;
      process.env[CHAT_SERVERS_UNREAD_ENV] = "1";
      this.setActiveConversationId((this.newChat = `local_${randomUUID()}`));
    }
  }

  private getStore(): SessionStore {
    if (this.resetInProgress) {
      throw new Error("Local chat history is resetting.");
    }
    if (!this.store) {
      this.open();
    }
    if (!this.store) {
      throw new Error("Local chat history store is unavailable.");
    }
    return this.store;
  }

  warmCloudConversationCache(): void {
    try {
      this.getCloudConversationCacheStore();
    } catch {}
  }

  private getCloudConversationCacheStore(): CloudConversationCacheClient {
    if (this.resetInProgress)
      throw new Error("Local cloud conversation cache is resetting.");
    if (!this.db) this.open();
    if (this.cloudConversationCacheStore?.hasFailed) {
      const failed = this.cloudConversationCacheStore;
      this.cloudConversationCacheStore = null;
      void failed.close().catch(() => undefined);
    }
    this.cloudConversationCacheStore ??= new CloudConversationCacheClient(
      getDesktopDatabasePath(this.stellaAppDir),
    );
    return this.cloudConversationCacheStore;
  }


  async close(): Promise<void> {
    const db = this.db;
    this.db = null;
    this.store = null;
    const cache = this.cloudConversationCacheStore;
    this.cloudConversationCacheStore = null;
    db?.close();
    await cache?.close();
  }

  async closeForReset(): Promise<void> {
    this.resetInProgress = true;
    await this.close();
  }

  async reopen(): Promise<void> {
    this.resetInProgress = true;
    await this.close();
    this.open();
    this.resetInProgress = false;
  }

  /**
   * No runtime is alive, so this window alone has the database open: it lets go for the moment the compact copy takes to
   * come in its place (compact-copy.ts). What the window asks for next opens it again.
   */
  async takeCompactCopy(): Promise<void> {
    const file = getDesktopDatabasePath(this.stellaAppDir);
    // A start that couldn't tell its chats apart keeps its new one in memory, and opening the database again forgets it.
    if (this.resetInProgress || this.newChat || process.env.STELLA_DB_RECLAIM === "0" || !compactCopyWaits(file)) return;
    const account = this.getActiveCloudConversationCacheAuthority();
    await this.swapInCompactCopy(file);
    // Unless the window has opened the cache again meanwhile, and with it an account.
    if (account && !this.resetInProgress && !this.cloudConversationCacheStore) {
      void this.activateCloudConversationCacheAuthority(account).catch(() => undefined);
    }
  }

  private async swapInCompactCopy(file: string): Promise<void> {
    for (let left = TAKE_COPY_TRIES; left > 0; left -= 1) {
      await this.close();
      const startedAt = performance.now();
      try {
        const how = takeCompactCopy(file, openNodeSqliteDatabase);
        if (how !== "busy") {
          getFileLogger()?.process("storage.maintenance.compact-copy", { work: "take", how, ms: Math.round(performance.now() - startedAt) });
          return;
        }
      } catch (error) {
        getFileLogger()?.warn("storage.maintenance.compact-copy-failed", { work: "take", error: error instanceof Error ? error.message : String(error) });
        return;
      }
      // Its checkpoint thread lets go a moment later.
      await sleep(TAKE_COPY_WAIT_MS);
    }
    getFileLogger()?.process("storage.maintenance.compact-copy", { work: "take", how: "busy" });
  }

  getOrCreateDefaultConversationId(): string {
    return this.newChat ?? this.getStore().chat.getOrCreateDefaultConversationId();
  }


  /** Notes the server a chat is written on. True for a copy to an account on another one, which isn't made. */
  keepsHere(request: PiChatRequest | PiJournalRequest): boolean {
    if (request.op === "importLocal") {
      const server = this.getStore().chat.serverOf(request.fromConversationId);
      if (server === null ? this.newChat !== null : server !== currentServer()) return true;
      const { id, joins } = this.signedOutChat();
      return !joins || id !== request.fromConversationId;
    }
    if (request.op === "submit" || request.op === "journal.turn") this.noteServer(request.conversationId);
    return false;
  }

  openLocalChat(args: { requested: string | null; signedOut: boolean; signedOutAtStart: boolean; hadAccount: boolean }): { id: string; joins: boolean } {
    if (this.newChat) {
      if (args.signedOut && this.newChatPrivate) this.newChat = `local_${randomUUID()}`;
      this.newChatPrivate = !args.signedOut;
      const id = (!args.signedOut && args.requested?.startsWith("local_") && args.requested) || this.newChat;
      this.setActiveConversationId(id);
      return { id, joins: args.signedOut };
    }
    const server = currentServer();
    const { chat } = this.getStore();
    const id = chat.openLocalChat({
      server,
      signedOut: args.signedOut,
      requested: args.requested,
      older: () => (!args.hadAccount && !this.hasAccountChats() ? "joins" : args.signedOutAtStart ? "unknown" : null),
    });
    return { id, joins: args.signedOut && chat.signedOutChat(server).joins };
  }

  /** An account's chat was ever opened on this computer. When that can't be read, assume so. */
  private hasAccountChats(): boolean {
    try {
      return readdirSync(path.join(this.stellaAppDir, "agent")).some((name) => name.endsWith(".sqlite") && !name.startsWith("local_"));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  /** The chat open while signed out. `joins`: signing in adds it to the account. */
  signedOutChat(): { id: string | null; joins: boolean; empty: boolean } {
    const { id, joins } = this.newChat
      ? { id: this.newChatPrivate ? null : this.newChat, joins: !this.newChatPrivate }
      : this.getStore().chat.signedOutChat(currentServer());
    const empty =
      !id ||
      this.listMessages({ conversationId: id, maxVisibleMessages: 2 }).messages.every((message) =>
        Boolean(parseWelcomeMark((message.payload?.metadata as { welcome?: unknown } | undefined)?.welcome)),
      );
    return { id, joins, empty };
  }

  leaveSignedOutChat(as: "copied" | "private"): void {
    if (this.newChat) {
      if (as === "copied") this.newChat = `local_${randomUUID()}`;
      this.newChatPrivate = true;
      return;
    }
    // Nothing in it to keep: it goes on being the one for signed out, and saving off opens the chat it had.
    if (as === "private" && this.signedOutChat().empty) return;
    this.getStore().chat.leaveSignedOutChat(currentServer(), as);
  }

  private noteServer(conversationId: string): void {
    try {
      const { chat } = this.getStore();
      // While the chats can't be told apart, an older one may be another server's.
      if (this.newChat && conversationId.startsWith("local_") && chat.isKnown(conversationId)) return;
      chat.noteServer(conversationId, currentServer());
    } catch (error) {
      console.warn("[local-chat] Couldn't note the server a chat is written on.", error);
    }
  }

  setActiveConversationId(conversationId: string): { ok: true } {
    if (this.newChat) {
      this.newChat = conversationId;
      this.noteServer(conversationId);
      return { ok: true };
    }
    this.getStore().chat.setActiveDefaultConversationId(conversationId);
    return { ok: true };
  }





  listMessages(args: {
    conversationId: string;
    maxVisibleMessages?: number;
  }): LocalChatMessageWindow {
    return this.getStore().messageWindows.listMessages(args.conversationId, {
      maxVisibleMessages: args.maxVisibleMessages,
    });
  }

  listMessagesBefore(args: {
    conversationId: string;
    beforeTimestampMs: number;
    beforeId: string;
    maxVisibleMessages?: number;
  }): LocalChatMessageWindow {
    return this.getStore().messageWindows.listMessagesBefore(
      args.conversationId,
      {
        beforeTimestampMs: args.beforeTimestampMs,
        beforeId: args.beforeId,
        maxVisibleMessages: args.maxVisibleMessages,
      },
    );
  }

  listMessagesAfter(args: {
    conversationId: string;
    afterTimestampMs: number;
    afterId: string;
    afterSequence?: number;
    maxVisibleMessages?: number;
  }): LocalChatMessageWindow {
    const { messages, visibleMessageCount, nextCursor } =
      this.getStore().messageWindows.listMessagesAfter(args.conversationId, {
        afterTimestampMs: args.afterTimestampMs,
        afterId: args.afterId,
        afterSequence: args.afterSequence,
        maxVisibleMessages: args.maxVisibleMessages,
        includeSourceEvents: false,
      });
    return { messages, visibleMessageCount, nextCursor };
  }


  listActivity(args: {
    conversationId: string;
    limit?: number;
    beforeTimestampMs?: number;
    beforeId?: string;
  }): LocalChatActivityWindow {
    return this.getStore().chat.listActivity(args.conversationId, {
      limit: args.limit,
      beforeTimestampMs: args.beforeTimestampMs,
      beforeId: args.beforeId,
    }) as LocalChatActivityWindow;
  }


  listLineageMessages(args: {
    conversationId: string;
    root: ConversationFocusRoot;
    beforeSequence?: number;
    limit?: number;
  }): { messages: LocalChatMessageRecord[]; hasOlder: boolean } {
    const window = this.getStore().messageWindows.listLineageMessages(
      args.conversationId,
      {
        root: args.root,
        ...(typeof args.beforeSequence === "number"
          ? { beforeSequence: args.beforeSequence }
          : {}),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
      },
    );
    return { messages: window.messages, hasOlder: window.hasOlder };
  }




  listFiles(args: {
    conversationId: string;
    limit?: number;
    beforeTimestampMs?: number;
    beforeId?: string;
  }): LocalChatFilesWindow {
    return this.getStore().chat.listFiles(args.conversationId, {
      limit: args.limit,
      beforeTimestampMs: args.beforeTimestampMs,
      beforeId: args.beforeId,
    }) as LocalChatFilesWindow;
  }


  appendEvent(args: LocalChatAppendEventArgs): LocalChatEventRecord {
    const event = this.getStore().chat.appendEvent(args);
    this.onUpdated?.({
      conversationId: args.conversationId,
      event: projectLocalChatUpdateEvent(
        event,
      ) as unknown as LocalChatUpdatedPayload["event"],
    });
    return event;
  }

  hasEvent(args: {
    conversationId: string;
    eventId: string;
    type?: string;
  }): boolean {
    return this.getStore().chat.hasEvent(
      args.conversationId,
      args.eventId,
      args.type,
    );
  }

  hasEventId(args: { eventId: string; type?: string }): boolean {
    return this.getStore().chat.hasEventId(args.eventId, args.type);
  }


  listSyncMessages(args: {
    conversationId: string;
    maxMessages?: number;
    includeDeveloperArtifacts?: boolean;
  }): LocalChatSyncMessageWithArtifacts[] {
    const maxMessages = Math.max(1, Math.floor(args.maxMessages ?? 100));
    const { messages } = this.getStore().messageWindows.listMessages(
      args.conversationId,
      {
        maxVisibleMessages: maxMessages,
      },
    );
    return buildMobileSyncMessages(
      messages,
      maxMessages,
      {
        includeDeveloperArtifacts: args.includeDeveloperArtifacts === true,
      },
      undefined,
      messages,
    );
  }

  retainCloudConversationCacheAccount(
    payload: unknown,
  ): Promise<CloudConversationCachePurgeResult> {
    return this.getCloudConversationCacheStore().request(
      "retain",
      typeof payload === "string" ? { accountScope: payload } : payload,
    );
  }

  activateCloudConversationCacheAuthority(
    payload: unknown,
  ): Promise<CloudConversationCachePurgeResult> {
    return this.getCloudConversationCacheStore().request("activate", payload);
  }

  getActiveCloudConversationCacheAuthority(): CloudConversationCacheLifecycleAuthority | null {
    return this.cloudConversationCacheStore?.getActiveAuthority() ?? null;
  }

  readCloudConversationCache(
    payload: unknown,
  ): Promise<CloudConversationCacheSnapshot | null> {
    return this.getCloudConversationCacheStore().request("read", payload);
  }

  readCloudConversationCacheSerialized(
    payload: unknown,
  ): Promise<CloudConversationCacheSerializedSnapshot | null> {
    return this.getCloudConversationCacheStore().request(
      "read-serialized",
      payload,
    );
  }

  peekCloudConversationCache(
    payload: unknown,
  ): Promise<CloudConversationCacheSerializedSnapshot | null> {
    return this.getCloudConversationCacheStore().request("peek", payload);
  }

  replaceCloudConversationCache(
    payload: unknown,
  ): Promise<CloudConversationCacheReplaceResult> {
    return this.getCloudConversationCacheStore().request("replace", payload);
  }

  purgeCloudConversationCacheConversation(
    payload: unknown,
  ): Promise<CloudConversationCachePurgeResult> {
    return this.getCloudConversationCacheStore().request("purge", payload);
  }

  eraseCloudConversationCacheAgentThreads(
    threadPrefix: string,
  ): Promise<CloudConversationCachePurgeResult> {
    return this.getCloudConversationCacheStore().request("erase-agent-threads", { threadPrefix });
  }
}
