import type {
  EventRecord,
  LocalChatLineageWindow,
  LocalChatMessageWindow,
  LocalModelUsagePage,
} from "@stella/contracts/local-chat";
import type {
  CloudConversationCacheAuthority,
  CloudConversationCacheLifecycleAuthority,
  CloudConversationCachePurgeResult,
  CloudConversationCacheReplaceInput,
  CloudConversationCacheReplaceResult,
  CloudConversationCacheSerializedSnapshot,
  CloudConversationCacheSnapshot,
} from "@stella/contracts/cloud-conversation-cache";
import type { ConversationFocusRoot } from "@stella/contracts/reply-refs";
import type { LocalChatHistoryService } from "../services/local-chat-history-service.js";
import { subscribe } from "./define.js";
import { localChatUpdated } from "./events.js";

const parseConversationFocusRoot = (
  value: unknown,
): ConversationFocusRoot | null => {
  if (!value || typeof value !== "object") return null;
  const record = value as { kind?: unknown; id?: unknown; threadId?: unknown };
  if (record.kind === "message" && typeof record.id === "string" && record.id) {
    return { kind: "message", id: record.id };
  }
  if (
    record.kind === "agent" &&
    typeof record.threadId === "string" &&
    record.threadId
  ) {
    return { kind: "agent", threadId: record.threadId };
  }
  return null;
};

type LocalChatApiOptions = {
  localChatHistoryService: LocalChatHistoryService;
  getStellaHostRunner?: () =>
    | { piChat(request: unknown): Promise<unknown> }
    | null
    | undefined;
};

export const createLocalChatApi = (options: LocalChatApiOptions) => {
  const client = options.localChatHistoryService;
  return {
    cloudConversationCache: {
      retainAccount: async (accountScope: string): Promise<CloudConversationCachePurgeResult> =>
        await client.retainCloudConversationCacheAccount({ accountScope }),
      activateAuthority: async (
        authority: CloudConversationCacheLifecycleAuthority,
      ): Promise<CloudConversationCachePurgeResult> =>
        await client.activateCloudConversationCacheAuthority(authority),
      read: async (
        authority: CloudConversationCacheAuthority,
      ): Promise<CloudConversationCacheSnapshot | null> =>
        await client.readCloudConversationCache(authority),
      readSerialized: async (
        authority: CloudConversationCacheAuthority,
      ): Promise<CloudConversationCacheSerializedSnapshot | null> =>
        await client.readCloudConversationCacheSerialized(authority),
      peek: async (
        authority: CloudConversationCacheAuthority,
      ): Promise<CloudConversationCacheSerializedSnapshot | null> =>
        await client.peekCloudConversationCache(authority),
      replace: async (
        input: CloudConversationCacheReplaceInput,
      ): Promise<CloudConversationCacheReplaceResult> =>
        await client.replaceCloudConversationCache(input),
      purgeConversation: async (
        authority: CloudConversationCacheAuthority,
      ): Promise<CloudConversationCachePurgeResult> =>
        await client.purgeCloudConversationCacheConversation(authority),
    },
    localChat: {
      getOrCreateDefaultConversationId: async (): Promise<string> =>
        await client.getOrCreateDefaultConversationId(),
      openLocalChat: async (payload: { requested: string | null; signedOut: boolean; signedOutAtStart: boolean; hadAccount: boolean }) =>
        client.openLocalChat(payload),
      signedOutChat: async () => client.signedOutChat(),
      leaveSignedOutChat: async (payload: { as: "copied" | "private" }) => client.leaveSignedOutChat(payload.as),
      listMessages: async (payload: {
        conversationId: string;
        maxVisibleMessages?: number;
      }): Promise<LocalChatMessageWindow> =>
        await client.listMessages({
          conversationId: payload?.conversationId ?? "",
          maxVisibleMessages: payload?.maxVisibleMessages,
        }),
      listMessagesBefore: async (payload: {
        conversationId: string;
        beforeTimestampMs: number;
        beforeId: string;
        maxVisibleMessages?: number;
      }): Promise<LocalChatMessageWindow> =>
        await client.listMessagesBefore({
          conversationId: payload?.conversationId ?? "",
          beforeTimestampMs:
            typeof payload?.beforeTimestampMs === "number"
              ? payload.beforeTimestampMs
              : Number.MAX_SAFE_INTEGER,
          beforeId: payload?.beforeId ?? "",
          maxVisibleMessages: payload?.maxVisibleMessages,
        }),
      listMessagesAfter: async (payload: {
        conversationId: string;
        afterTimestampMs: number;
        afterId: string;
        afterSequence?: number;
        maxVisibleMessages?: number;
      }): Promise<LocalChatMessageWindow> =>
        await client.listMessagesAfter({
          conversationId: payload?.conversationId ?? "",
          afterTimestampMs:
            typeof payload?.afterTimestampMs === "number"
              ? payload.afterTimestampMs
              : 0,
          afterId: payload?.afterId ?? "",
          afterSequence: payload?.afterSequence,
          maxVisibleMessages: payload?.maxVisibleMessages,
        }),
      listActivity: async (payload: {
        conversationId: string;
        limit?: number;
        beforeTimestampMs?: number;
        beforeId?: string;
      }): Promise<{ activities: EventRecord[] }> =>
        await client.listActivity({
          conversationId: payload?.conversationId ?? "",
          limit: payload?.limit,
          beforeTimestampMs:
            typeof payload?.beforeTimestampMs === "number"
              ? payload.beforeTimestampMs
              : undefined,
          beforeId: payload?.beforeId,
        }),
      listLineageMessages: async (payload: {
        conversationId: string;
        root: ConversationFocusRoot;
        beforeSequence?: number;
        limit?: number;
      }): Promise<LocalChatLineageWindow> => {
        const root = parseConversationFocusRoot(payload?.root);
        if (!root) {
          throw new Error("A focus root is required.");
        }
        return await client.listLineageMessages({
          conversationId: payload?.conversationId ?? "",
          root,
          ...(typeof payload?.beforeSequence === "number"
            ? { beforeSequence: payload.beforeSequence }
            : {}),
          ...(typeof payload?.limit === "number"
            ? { limit: payload.limit }
            : {}),
        });
      },
      listModelUsage: async (payload: {
        fromMs?: number;
        toMs?: number;
        conversationId?: string;
        threadId?: string;
        limit?: number;
      }): Promise<LocalModelUsagePage> => {
        const args = {
          fromMs: payload?.fromMs,
          toMs: payload?.toMs,
          conversationId: payload?.conversationId,
          threadId: payload?.threadId,
          limit: payload?.limit,
        };
        const runner = options.getStellaHostRunner?.();
        if (!runner) return { records: [], truncated: false };
        return (await runner.piChat({
          op: "usage",
          ...args,
        })) as LocalModelUsagePage;
      },
      listFiles: async (payload: {
        conversationId: string;
        limit?: number;
        beforeTimestampMs?: number;
        beforeId?: string;
      }): Promise<{ files: EventRecord[] }> =>
        await client.listFiles({
          conversationId: payload?.conversationId ?? "",
          limit: payload?.limit,
          beforeTimestampMs:
            typeof payload?.beforeTimestampMs === "number"
              ? payload.beforeTimestampMs
              : undefined,
          beforeId: payload?.beforeId,
        }),
      onUpdated: subscribe(localChatUpdated),
    },
  };
};
