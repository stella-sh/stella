import type { BackendClient } from "./backend/client.js";
import type { BackendError } from "./backend/protocol.js";
import type { CloudTurnContext } from "./turn-plane/turn-start.js";
import type { ConversationChannelOpener } from "./conversation-channel.js";
import type { ComputerTurn } from "./p2p-device.js";
import type { PagePreviewShape } from "./page-preview.js";
import type { HelperFetchParams, HelperFetchResult } from "./turn-plane/device-requests.js";

export const P2P_PROTOCOL_VERSION = 2;

export const P2P_CODE_PREFIX = "stella-p2p1.";
const REMOTE_PREFIX = "local_p2p-";
const REMOTE_ID = /^local_p2p-([0-9a-f]{16})-(.+)$/;

export const peerTag = (computerId: string): string => computerId.slice(0, 16).toLowerCase();

export const remoteConversationId = (computerId: string, conversationId: string): string =>
  `${REMOTE_PREFIX}${peerTag(computerId)}-${conversationId.replace(/^local_/, "")}`;

export const parseRemoteConversationId = (id: string | null | undefined): { tag: string; conversationId: string } | null => {
  const match = typeof id === "string" ? REMOTE_ID.exec(id) : null;
  return match ? { tag: match[1]!, conversationId: `local_${match[2]}` } : null;
};

export const isRemoteConversationId = (id: string | null | undefined): boolean => typeof id === "string" && id.startsWith(REMOTE_PREFIX);

export const P2P_FILE_CHUNK = 512 * 1024;

export type P2pTurnStart = {
  clientMsgId: string;
  prompt: string;
  attachments?: Array<{ path: string; name: string; mimeType?: string; size?: number }>;
  context?: CloudTurnContext;
  locale?: string;
  timezone?: string;
};

export type P2pTurnStarted = { accepted: true; replayed: boolean };
export type P2pTurnWithdrawn = { state: "withdrawn" | "stopped" | "finished" };

/**
 * A stop for one turn of a computer's chat: the turn by its id, or by the message that started it
 * (`clientMsgId`) when the device never learned the turn (the link dropped while it was offered).
 * Stopping a message the computer hasn't taken yet also withdraws it: it never runs.
 */
export type P2pTurnStop = { turnId?: string; clientMsgId?: string };

/** The computer took the stop (a turn already over, or never started, counts as stopped). */
export type P2pTurnCanceled = { stopped: true };

/** Whether a journal record is the message `clientMsgId` sent (its turn is that message's turn). */
export const isMessageRecordOf = (
  record: { kind: string; role?: string; clientMsgId?: string; turnId: string },
  clientMsgId: string,
): boolean =>
  record.kind === "message" &&
  record.role === "user" &&
  (record.clientMsgId === clientMsgId || record.turnId.endsWith(`:${clientMsgId}`));

export type P2pRequest =
  | { m: "hello"; v?: number }
  | { m: "conv.open"; ch: string; conversationId: string; since: number | null; epoch: number | null }
  | { m: "conv.send"; ch: string; data: string }
  | { m: "conv.close"; ch: string }
  | { m: "turn.start"; conversationId: string; turn: P2pTurnStart }
  // Only to computers whose hello says `stops`; it is answered once the stop is in effect there.
  | ({ m: "turn.cancel"; conversationId: string } & P2pTurnStop)
  // A message offered with turn.start whose answer the device never heard, stopped by the person.
  | { m: "turn.withdraw"; conversationId: string; clientMsgId: string }
  | { m: "file.read"; path: string; offset: number; length: number }
  | { m: "file.read"; drive: string; preview?: PagePreviewShape; version?: string; offset: number; length: number }
  | { m: "file.open"; path: string }
  | { m: "file.open"; drive: string; version: string }
  | { m: "file.put"; upload: string; name: string; mimeType?: string; offset: number; data: string; done: boolean }
  | { m: "rpc"; name: string; args: unknown }
  | { m: "live.sub"; id: string; view: string; args: unknown }
  | { m: "live.unsub"; id: string }
  | { m: "helper.fetch"; params: HelperFetchParams };

export type P2pHello = {
  v: number;
  name: string;
  platform: string;
  conversationId: string | null;
  signedIn: boolean;
  owner?: boolean;
  /** It takes `turn.cancel`; absent from computers from before it did. */
  stops?: boolean;
};

export type P2pFileChunk = { data: string; size: number; offset: number; done: boolean; mimeType?: string; version?: string; mtimeMs?: number };
export type P2pFilePut = { path: string } | { received: number };
export type P2pFileTicket = { ticket: string; size: number; mimeType?: string; version?: string };

export type P2pEvent =
  | { t: "conv"; ch: string; frame: string }
  | { t: "conv.closed"; ch: string; code: number }
  | { t: "live"; id: string; frame: P2pLiveFrame };

export type P2pLiveFrame = { t: "value"; value: unknown } | { t: "error"; error: BackendError };

export type P2pDevice = {
  id: string;
  name: string;
  platform: string;
  pairedAt: number;
  lastSeenAt?: number;
  connected: boolean;
};

export type P2pComputerState =
  | { state: "idle" | "connecting" }
  | { state: "online"; path?: { kind: "direct" | "relay" } | null }
  | { state: "offline"; since?: number; reason?: string }
  | { state: "revoked" | "not_paired" };

export type P2pComputer = {
  id: string;
  name: string;
  platform: string;
  pairedAt: number;
  lastSeenAt?: number;
  link: P2pComputerState;
  update?: "computer" | "device";
};

export type P2pPeers = { devices: P2pDevice[]; computers: P2pComputer[] };

export type P2pPairing = { code: string; url: string; expiresAt: number };

export type P2pShortCode = P2pPairing & { short: string };

export type P2pNearbyComputer = { id: string; name: string; platform: string; paired: boolean };

export type P2pConfirmRequest = { request: number; code: string | null; device: { id: string; name: string; platform: string } };

export type P2pPairResult = { computer: P2pComputer; conversationId: string | null };

export type P2pStatus = { id: string; name: string; platform: string; relay: string | null; addrs: string[]; localNetwork?: boolean };

export type P2pApi = {
  status(): Promise<P2pStatus>;
  peers(): P2pPeers;
  subscribe(listener: () => void): () => void;
  createPairing(owner?: number): Promise<P2pPairing>;
  cancelPairing(owner?: number): Promise<void>;
  pairingOwner?(): number;
  onAccepted?(listener: (device: P2pDevice) => void): () => void;
  onPaired(listener: (device: P2pDevice) => void): () => void;
  revokeDevice(id: string): Promise<void>;
  createShortCode(owner?: number): Promise<P2pShortCode>;
  onShortCodeEnded(listener: (reason: string) => void): () => void;
  pair(code: string): Promise<P2pPairResult>;
  localNetwork(): boolean;
  subscribeLocalNetwork(listener: () => void): () => void;
  setLocalNetwork(on: boolean): Promise<void>;
  nearby(): P2pNearbyComputer[];
  watchNearby(listener: () => void): () => void;
  askNearby(id: string): Promise<void>;
  confirmNearby(id: string, digits: string): Promise<P2pPairResult>;
  cancelNearby(id: string): void;
  onNearbyEnded(listener: (id: string, reason: string) => void): () => void;
  confirming(): P2pConfirmRequest | null;
  subscribeConfirming(listener: () => void): () => void;
  allowNearby(request: number): Promise<void>;
  denyNearby(request: number): Promise<void>;
  forgetComputer(id: string): Promise<void>;
  conversationFor(computerId: string): Promise<string | null>;
  computerForConversation(conversationId: string | null | undefined): P2pComputer | null;
  retry(computerId?: string): void;
  conversations: P2pConversations;
};

export type P2pConversations = {
  owns(conversationId: string | null | undefined): boolean;
  channel(conversationId: string): ConversationChannelOpener;
  /**
   * Waits while the computer is away; `signal` withdraws a send that hasn't reached it yet.
   * `offered` fires each time the message goes out to the computer (from then on it may hold it).
   */
  startTurn(conversationId: string, turn: ComputerTurn, signal?: AbortSignal, offered?: () => void): Promise<P2pTurnStarted>;
  /**
   * Stops a turn there, waiting while the computer is away; settles once the computer took the
   * stop, or with `gone` once the computer isn't paired anymore (nothing there can be stopped).
   */
  cancelTurn(conversationId: string, stop: P2pTurnStop, signal?: AbortSignal): Promise<P2pTurnCanceled | { gone: true }>;
  /** Withdraws a message startTurn offered whose answer never came: what became of it, once the computer says. */
  withdrawTurn(conversationId: string, clientMsgId: string, signal?: AbortSignal): Promise<P2pTurnWithdrawn>;
  localCopy(conversationId: string, path: string): Promise<string | null>;
  owner(conversationId: string | null | undefined): { client: BackendClient; conversationId: string } | null;
  away(conversationId: string): boolean;
  /** A desktop App's call to its helper on the computer that holds the chat (`helper.fetch`). */
  helperFetch?(conversationId: string, params: HelperFetchParams): Promise<HelperFetchResult>;
  /** That computer's name, for "Needs …" when it is away. */
  computerName?(conversationId: string): string | null;
};

export type P2pNodeEvent =
  | { kind: "request"; req: number; from: string; body: unknown }
  | { kind: "event"; from: string; body: unknown }
  | { kind: "device"; id: string; state: "accepted" | "paired" | "connected" | "disconnected" | "revoked" | "rejected"; device?: Omit<P2pDevice, "connected">; rev?: number }
  | ({ kind: "computer"; id: string; name?: string; rev?: number } & (P2pComputerState | { state: "paired" | "forgotten" }))
  | { kind: "pairing"; state: "used" | "expired" | "withdrawn" }
  | { kind: "pairing"; state: "short_ended"; reason: string }
  | ({ kind: "pairing"; state: "confirm" } & P2pConfirmRequest)
  | { kind: "pairing"; state: "confirm_done"; request: number; result: string }
  | ({ kind: "nearby"; state: "found" } & P2pNearbyComputer)
  | { kind: "nearby"; id: string; state: "lost" }
  | { kind: "nearby"; id: string; state: "ended"; reason: string };

export type P2pTransport = {
  command<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  on(listener: (event: P2pNodeEvent) => void): () => void;
};
