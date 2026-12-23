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
import { CloudConversationCacheClient } from "./cloud-conversation-cache-client.js";
import type { PiChatRequest, PiJournalRequest } from "@stella/contracts/pi-chat";
import { parseWelcomeMark } from "@stella/contracts/welcome-message";
import { currentServer, serverOfOlderContent, UNKNOWN_SERVER } from "./content-server.js";

type LocalChatHistoryServiceOptions = {
  stellaAppDir: string;
  onUpdated?: (payload: LocalChatUpdatedPayload | null) => void;
};

const openNodeSqliteDatabase = (dbPath: string): SqliteConnection =>
  new SqliteConnection(new DatabaseSync(dbPath));

const chatServerKey = (conversationId: string) => `chat-server:${conversationId}`;
const isWritten = (message: LocalChatMessageRecord): boolean =>
  !parseWelcomeMark((message.payload?.metadata as { welcome?: unknown } | undefined)?.welcome);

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

  getOrCreateDefaultConversationId(): string {
    return this.getStore().chat.getOrCreateDefaultConversationId();
  }


  /** Notes the server a private chat is written on. True for a copy to an account on another one, which isn't made. */
  keepsHere(request: PiChatRequest | PiJournalRequest): boolean {
    if (request.op === "importLocal") {
      return (this.chatServer(request.fromConversationId) ?? serverOfOlderContent()) !== currentServer();
    }
    if ((request.op !== "submit" && request.op !== "journal.turn") || !request.conversationId.startsWith("local_")) return false;
    try {
      const id = request.conversationId;
      const noted = this.chatServer(id);
      const written = noted !== null || this.listMessages({ conversationId: id, maxVisibleMessages: 2 }).messages.some(isWritten);
      const server = !written || (noted ?? serverOfOlderContent()) === currentServer() ? currentServer() : UNKNOWN_SERVER;
      if (server !== noted) this.getStore().chat.setSetting(chatServerKey(id), server);
    } catch (error) {
      console.warn("[local-chat] Couldn't note the server a chat is written on.", error);
    }
    return false;
  }

  private chatServer(conversationId: string): string | null {
    return this.getStore().chat.getSetting(chatServerKey(conversationId));
  }

  setActiveConversationId(conversationId: string): { ok: true } {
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
