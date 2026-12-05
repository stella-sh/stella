import type { BackendClient } from "./backend/client.js";
import { isRemoteConversationId } from "./p2p.js";
import type { ConversationChannelOpener } from "./conversation-channel.js";
import type { CloudTurnContext } from "./turn-plane/turn-start.js";

export const REMOTE_ACCOUNT_SCOPE = "p2p";
export const REMOTE_OWNER_GENERATION = "p2p";

export type RemoteTurnFile = { path: string; name: string; mimeType?: string };

export type RemoteTurn = {
  clientMsgId: string;
  prompt: string;
  files: RemoteTurnFile[];
  context?: CloudTurnContext;
  locale?: string;
  timezone?: string;
};

export type RemoteConversations = {
  owns(conversationId: string | null | undefined): boolean;
  channel(conversationId: string): ConversationChannelOpener;
  startTurn(
    conversationId: string,
    turn: RemoteTurn,
    signal?: AbortSignal,
    onOffer?: () => void,
  ): Promise<{ accepted: true; replayed: boolean }>;
  withdrawTurn?(
    conversationId: string,
    clientMsgId: string,
    signal?: AbortSignal,
  ): Promise<{ state: "withdrawn" | "stopped" | "finished" }>;
  localCopy?(conversationId: string, path: string): Promise<string | null>;
  away?(conversationId: string): boolean;
  subscribe?(listener: () => void): () => void;
  drive?(conversationId: string): Pick<BackendClient, "call"> | null;
};

let provided: RemoteConversations | null = null;
const providedListeners = new Set<() => void>();

export const provideRemoteConversations = (remote: RemoteConversations | null): void => {
  provided = remote;
  for (const listener of providedListeners) listener();
};

export const onRemoteConversationsProvided = (listener: () => void): (() => void) => {
  providedListeners.add(listener);
  return () => void providedListeners.delete(listener);
};

export const remoteConversations = (): RemoteConversations | null => provided;

export const isRemoteConversation = (conversationId: string | null | undefined): boolean =>
  isRemoteConversationId(conversationId);

export const isRemoteConversationAway = (conversationId: string | null | undefined): boolean =>
  Boolean(conversationId && provided?.owns(conversationId) && provided.away?.(conversationId));

export const subscribeRemoteConversations = (listener: () => void): (() => void) =>
  provided?.subscribe?.(listener) ?? (() => {});
