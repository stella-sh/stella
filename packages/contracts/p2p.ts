// Direct device link (no account, no Stella server): a device paired to a computer reads and
// drives that computer's chats over an Iroh QUIC link (Rust crate stella-p2p in
// packages/desktop-rune/p2p, the same on desktop and phone engines). A chat goes over it the way it
// goes over the cloud: the conversation protocol's frames from the computer's journal of it
// (`conv.*`), turns started like a cloud turn (`turn.start`) and files moved in chunks. This is the
// wire contract between the computer's service and a device's client, plus the shapes the UI sees.

import type { BackendClient } from "./backend/client.js";
import type { BackendError } from "./backend/protocol.js";
import type { CloudTurnContext } from "./turn-plane/turn-start.js";
import type { ConversationChannelOpener } from "./conversation-channel.js";
import type { ComputerTurn } from "./p2p-device.js";
import type { PagePreviewShape } from "./page-preview.js";
import type { HelperFetchParams, HelperFetchResult } from "./turn-plane/device-requests.js";

export const P2P_PROTOCOL_VERSION = 2;

/** QR codes carry `stella://p2p?c=<code>`; the code alone is `stella-p2p1.<…>`. */
export const P2P_CODE_PREFIX = "stella-p2p1.";
/**
 * A computer's chat as a device shows it: `local_p2p-<first 16 hex of the computer's id>-<rest
 * of its local_ id>`. It stays a private (`local_`) chat to the UI, and the device routes it to
 * that computer.
 */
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

/** Bytes of a file read or written per request. */
export const P2P_FILE_CHUNK = 512 * 1024;

/** A message sent into one of the computer's chats: a cloud turn's fields, its files already moved there with `file.put`. */
export type P2pTurnStart = {
  clientMsgId: string;
  prompt: string;
  attachments?: Array<{ path: string; name: string; mimeType?: string; size?: number }>;
  context?: CloudTurnContext;
  locale?: string;
  timezone?: string;
};

export type P2pTurnStarted = { accepted: true; replayed: boolean };
/**
 * What became of a message a device withdrew: `withdrawn`, the computer never took it and now never
 * will; `stopped`, it took it and stopped the turn holding it; `finished`, that turn had already ended.
 */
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
  // A file in the computer's own Drive (while no one is signed in there), by its Drive path; with
  // `preview`, the picture of that web page in that shape instead (what `drive.pagePreview` names).
  // `version` (what `drive.fileUrl` / `drive.pagePreview` returned) pins the read to that version: a
  // path that holds another one by now is refused, and every chunk echoes it, so one transfer never
  // mixes two versions. Computers refuse a Drive read without it (devices from before it was sent);
  // devices refuse a chunk without the echo (computers from before it was echoed).
  | { m: "file.read"; drive: string; preview?: PagePreviewShape; version?: string; offset: number; length: number }
  | { m: "file.put"; upload: string; name: string; mimeType?: string; offset: number; data: string; done: boolean }
  // The computer's own store, while no one is signed in there: the account backend's calls and live
  // views (`@stella/contracts/backend`), answered as its `/api/rpc` and live socket would.
  | { m: "rpc"; name: string; args: unknown }
  | { m: "live.sub"; id: string; view: string; args: unknown }
  | { m: "live.unsub"; id: string }
  | { m: "helper.fetch"; params: HelperFetchParams };

export type P2pHello = {
  v: number;
  name: string;
  platform: string;
  /** The computer's own chat (a `local_` id); null while it keeps its chats in the cloud. */
  conversationId: string | null;
  signedIn: boolean;
  /** It serves its own store (`rpc`, `live.*`); absent from computers from before it did. */
  owner?: boolean;
  /** It takes `turn.cancel`; absent from computers from before it did. */
  stops?: boolean;
};

/** `version`: the Drive version a `drive` read came from (absent only from computers from before it was echoed, whose Drive reads devices refuse). */
export type P2pFileChunk = { data: string; size: number; offset: number; done: boolean; mimeType?: string; version?: string };
export type P2pFilePut = { path: string } | { received: number };

/** What a computer pushes to a device: a frame of a conversation it opened, or that conversation's end. */
export type P2pEvent =
  | { t: "conv"; ch: string; frame: string }
  | { t: "conv.closed"; ch: string; code: number }
  | { t: "live"; id: string; frame: P2pLiveFrame };

/** A live view's value, or why it has none (`live.sub`). */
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
  /**
   * Set while this device and the computer speak different versions of the device link: which of
   * the two needs Stella updated. The computer counts as away until then, so sends wait for it.
   */
  update?: "computer" | "device";
};

export type P2pPeers = { devices: P2pDevice[]; computers: P2pComputer[] };

export type P2pPairing = { code: string; url: string; expiresAt: number };

/** A short code (`K7M-Q2X-49P`) for the live pairing offer, through Stella's pairing mailbox. */
export type P2pShortCode = P2pPairing & { short: string };

/** A computer on this network that takes nearby devices. */
export type P2pNearbyComputer = { id: string; name: string; platform: string; paired: boolean };

/**
 * A nearby device asking this computer to pair. `code` is null until the person allows the
 * request; then it is the six digits the device must type.
 */
export type P2pConfirmRequest = { request: number; code: string | null; device: { id: string; name: string; platform: string } };

/** Who a full pairing code names, as that computer answered before any pairing (`pair.preview`). */
export type P2pComputerPreview = { id: string; name: string; platform: string; paired: boolean };

export type P2pPairResult = { computer: P2pComputer; conversationId: string | null };

export type P2pStatus = { id: string; name: string; platform: string; relay: string | null; addrs: string[]; localNetwork?: boolean };

/** What the UI reaches (Rune: `stella.host.p2p`). */
export type P2pApi = {
  status(): Promise<P2pStatus>;
  peers(): P2pPeers;
  subscribe(listener: () => void): () => void;
  /**
   * A one-time code for this computer, good for 10 minutes; a new one withdraws the last. `owner`
   * (from `pairingOwner()`, one per dialog) keeps a dialog that closed from replacing or
   * withdrawing the code a newer one shows.
   */
  createPairing(owner?: number): Promise<P2pPairing>;
  cancelPairing(owner?: number): Promise<void>;
  /** A new owner for one pairing dialog's codes, newer than every one before. */
  pairingOwner?(): number;
  /** Fires when a device redeemed the code on screen; it isn't connected until `onPaired`. */
  onAccepted?(listener: (device: P2pDevice) => void): () => void;
  /** Fires when a device that paired with the code on screen saved this computer and connected. */
  onPaired(listener: (device: P2pDevice) => void): () => void;
  revokeDevice(id: string): Promise<void>;
  /** A short code for the code on screen (making one if none is), good for 5 minutes. */
  createShortCode(owner?: number): Promise<P2pShortCode>;
  /** Fires when the short code on screen stops working: a wrong guess spent it, or it expired. */
  onShortCodeEnded(listener: (reason: string) => void): () => void;
  /** Pairs this device to the computer whose code (full or short) this is; resolves with its chat. */
  pair(code: string): Promise<P2pPairResult>;
  /**
   * Finding and answering devices on this network (mDNS, router port mapping). Off until the person
   * turns it on in Settings, so opening Stella never asks for local network access.
   */
  localNetwork(): boolean;
  subscribeLocalNetwork(listener: () => void): () => void;
  setLocalNetwork(on: boolean): Promise<void>;
  /** Computers on this network, kept current while anyone watches (empty while localNetwork is off). */
  nearby(): P2pNearbyComputer[];
  watchNearby(listener: () => void): () => void;
  /** Asks a nearby computer to pair; it then shows six digits for `confirmNearby`. */
  askNearby(id: string): Promise<void>;
  confirmNearby(id: string, digits: string): Promise<P2pPairResult>;
  cancelNearby(id: string): void;
  /** Fires when the computer ended a request (`denied`, `failed`, `cancelled`). */
  onNearbyEnded(listener: (id: string, reason: string) => void): () => void;
  /** On the computer: the nearby device asking to pair right now. */
  confirming(): P2pConfirmRequest | null;
  subscribeConfirming(listener: () => void): () => void;
  /** Lets the asking device in: this computer then shows the six digits to type on it. */
  allowNearby(request: number): Promise<void>;
  denyNearby(request: number): Promise<void>;
  forgetComputer(id: string): Promise<void>;
  /** The computer's chat on this device, once it has said which it is. */
  conversationFor(computerId: string): Promise<string | null>;
  computerForConversation(conversationId: string | null | undefined): P2pComputer | null;
  retry(computerId?: string): void;
  /** Chats on paired computers, for the conversation client (the stream, sends, their files). */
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
  /** A copy on this device of a file the computer's chat links to (an image it made), or null. */
  localCopy(conversationId: string, path: string): Promise<string | null>;
  /** The store of the computer a chat is on (its views' data and saved values), and the chat's id there. */
  owner(conversationId: string | null | undefined): { client: BackendClient; conversationId: string } | null;
  /** The computer holding this chat can't be reached right now. */
  away(conversationId: string): boolean;
  /** A desktop App's call to its helper on the computer that holds the chat (`helper.fetch`). */
  helperFetch?(conversationId: string, params: HelperFetchParams): Promise<HelperFetchResult>;
  /** That computer's name, for "Needs …" when it is away. */
  computerName?(conversationId: string): string | null;
};

/** What the engine's device link sends to TS (crate stella-p2p's events). */
export type P2pNodeEvent =
  | { kind: "request"; req: number; from: string; body: unknown }
  | { kind: "event"; from: string; body: unknown }
  // `rev` orders peer changes against `peers` snapshots (engines from before it leave it out).
  | { kind: "device"; id: string; state: "accepted" | "paired" | "connected" | "disconnected" | "revoked" | "rejected"; device?: Omit<P2pDevice, "connected">; rev?: number }
  | ({ kind: "computer"; id: string; name?: string; rev?: number } & (P2pComputerState | { state: "paired" | "forgotten" }))
  | { kind: "pairing"; state: "used" | "expired" | "withdrawn" }
  | { kind: "pairing"; state: "short_ended"; reason: string }
  | ({ kind: "pairing"; state: "confirm" } & P2pConfirmRequest)
  | { kind: "pairing"; state: "confirm_done"; request: number; result: string }
  | ({ kind: "nearby"; state: "found" } & P2pNearbyComputer)
  | { kind: "nearby"; id: string; state: "lost" }
  | { kind: "nearby"; id: string; state: "ended"; reason: string };

/** The device link as the desktop engine and the phone engine expose it: `p2p.<name>` commands and their events. */
export type P2pTransport = {
  command<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  on(listener: (event: P2pNodeEvent) => void): () => void;
};
