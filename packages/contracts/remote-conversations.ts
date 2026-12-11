import type { BackendClient } from "./backend/client.js";
import { isRemoteConversationId, type P2pTurnCanceled, type P2pTurnStop } from "./p2p.js";
import type { ConversationChannelOpener } from "./conversation-channel.js";
import type { CloudTurnContext } from "./turn-plane/turn-start.js";
import type { PagePreviewShape } from "./page-preview.js";
import type { DriveFileUrl } from "./backend/drive.js";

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
  /**
   * Waits while the computer is away; `signal` withdraws a send that hasn't reached it yet.
   * `offered` fires each time the message goes out to the computer (from then on it may hold it).
   */
  startTurn(
    conversationId: string,
    turn: RemoteTurn,
    signal?: AbortSignal,
    offered?: () => void,
  ): Promise<{ accepted: true; replayed: boolean }>;
  /** Stops a turn on the computer once it can be reached; `gone` once that computer isn't paired anymore. */
  cancelTurn?(conversationId: string, stop: P2pTurnStop, signal?: AbortSignal): Promise<P2pTurnCanceled | { gone: true }>;
  /**
   * Withdraws a send startTurn offered whose answer never came: `withdrawn`, the computer never took
   * it and never will; `stopped`, it took it and stopped it; `finished`, it had already run. Waits
   * while the computer is away. Absent where the link can't ask.
   */
  withdrawTurn?(
    conversationId: string,
    clientMsgId: string,
    signal?: AbortSignal,
  ): Promise<{ state: "withdrawn" | "stopped" | "finished" }>;
  localCopy?(conversationId: string, path: string): Promise<string | null>;
  away?(conversationId: string): boolean;
  subscribe?(listener: () => void): () => void;
  drive?(conversationId: string): Pick<BackendClient, "call"> | null;
  /**
   * A file of the other computer's own Drive, read over the link into `write` a piece at a time:
   * its `drive.fileUrl` names that computer's own loopback, which this device can't reach. `pin`
   * reads exactly that version (or that page's `preview` at it), as `drive.fileUrl` /
   * `drive.pagePreview` named it; without it, the version the computer names now.
   */
  readDrive?(
    conversationId: string,
    drivePath: string,
    write: (bytes: Uint8Array) => void,
    pin?: { version: string; preview?: PagePreviewShape },
  ): Promise<void>;
  /**
   * A copy on this device of the other computer's Drive file `file` (as its `drive.fileUrl` named
   * it here), at exactly that version, for players that open a file rather than fetch its URL.
   * Absent where a player can open the URL itself.
   */
  driveFileCopy?(conversationId: string, file: DriveFileUrl): Promise<string>;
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
