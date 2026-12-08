// The computer's side of the device link: a paired device reads this computer's chats the way the
// cloud serves them (the conversation protocol's frames, from this computer's journal of each chat),
// sends into them the way it starts a cloud turn, and moves files in chunks. Only private (`local_`)
// chats are reachable. While no one is signed in here, devices also reach this computer's own store
// (views, their data and storage) with the account backend's calls and live views.

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { PAGE_PREVIEW_SHAPES, type PagePreviewShape } from "@stella/contracts/page-preview";
import { serveJournalChannel, type JournalChannelSession, type JournalHubHead } from "@stella/contracts/conversation-channel";
import type { JournalRecord, ServerFrame } from "@stella/contracts/conversation-protocol";
import type { PiChatEventsPayload, PiChatRequest, PiJournalRequest } from "@stella/contracts/pi-chat";
import { NEEDS_ACCOUNT, type BackendError, type RpcResponse } from "@stella/contracts/backend/protocol";
import { CLIENT_MSG_ID_PATTERN } from "@stella/contracts/turn-plane/turn-start";
import {
  P2P_FILE_CHUNK,
  P2P_PROTOCOL_VERSION,
  isRemoteConversationId,
  peerTag,
  type P2pEvent,
  type P2pHello,
  type P2pLiveFrame,
  type P2pRequest,
  type P2pTransport,
  type P2pTurnCanceled,
  type P2pTurnStarted,
  type P2pTurnWithdrawn,
} from "@stella/contracts/p2p";

export type ComputerDeps = {
  name(): string;
  platform: string;
  /** Runs a chat request on this computer's runtime. */
  piChat(request: PiChatRequest | PiJournalRequest): Promise<unknown>;
  onPiChatEvents(listener: (payload: PiChatEventsPayload) => void): () => void;
  /** Fires when the runtime (re)starts. */
  onRuntimeReady(listener: () => void): () => void;
  conversationId(): Promise<string | null>;
  /** Whether an account is signed in here, from what this computer has stored. */
  signedIn(): boolean;
  /** Fires when someone may have signed in or out here. */
  onAccountChange(listener: () => void): () => void;
  /** A desktop App's call to its helper from a paired device (views-host `helperFetch`). */
  helperFetch?(params: Record<string, unknown>): Promise<unknown>;
  /** Where files devices sent end up, one folder per device; only whole files are ever here. */
  inboxDir: string;
  /** Where files still arriving are written (`<id>.part`), on the same disk as the inbox; nothing else is kept here, so whatever is left at start is an upload cut short. */
  stagingDir: string;
  /**
   * Which inbox files no turn has taken yet, kept across restarts (outside both folders): a file
   * that arrived whole but whose turn never started is collected, one a turn may have taken is kept.
   */
  ledgerFile: string;
  /** This computer's own store (services/local-owner), served while no one is signed in here. */
  owner?: {
    call(name: string, args: unknown): Promise<RpcResponse>;
    watch(view: string, args: unknown, send: (frame: P2pLiveFrame) => void): () => void;
    /**
     * Where a file of this computer's own Drive is on disk, by its Drive path (or that page's preview),
     * and which version that is; with `version`, null unless the path still holds that one.
     */
    driveFile(
      path: string,
      preview?: PagePreviewShape,
      version?: string,
    ): Promise<{ path: string; contentType: string; version: string } | null>;
  };
};

/** The computer went away from under the stream (its runtime restarted): the device opens it again. */
const CLOSE_RESTART = 1012;
const MAX_CHANNELS_PER_DEVICE = 16;
const MAX_LIVE_PER_DEVICE = 256;
/** Messages devices withdrew, remembered so a copy of one still on its way never runs. */
const MAX_WITHDRAWN = 1_024;
/** The longest turn id a device's stop may name (the chat's own ids are far shorter). */
const MAX_TURN_ID = 128;
const MAX_READ_HANDLES = 8;
const READ_HANDLE_IDLE_MS = 5_000;
const READABLE_CACHE_TTL_MS = 2_000;
const MAX_READABLE_CACHE = 64;
const MAX_UPLOADS_PER_DEVICE = 8;
const UPLOAD_IDLE_MS = 60_000;
const MAX_COMPLETED_UPLOADS = 256;

const writeAllAt = async (fh: FileHandle, data: Uint8Array, offset: number): Promise<void> => {
  let written = 0;
  while (written < data.length) {
    const { bytesWritten } = await fh.write(data, written, data.length - written, offset + written);
    if (bytesWritten <= 0) throw new Error("Short write to staging file.");
    written += bytesWritten;
  }
};

const reachable = (id: unknown): id is string =>
  typeof id === "string" && id.startsWith("local_") && !isRemoteConversationId(id);

const safeName = (name: string) => basename(name).replace(/[^\w.\- ()]+/g, "_").slice(0, 120) || "file";

type Channel = { device: string; ch: string; conversationId: string; session: JournalChannelSession };

/** Signed in here, this computer's data is the account's: a device reaches it through the account. */
const ACCOUNT_OWNS: BackendError = {
  code: "FORBIDDEN",
  message: "This computer keeps its data in its Stella account.",
  retryable: false,
  reason: NEEDS_ACCOUNT,
};

/**
 * An inbox file no turn owns yet. `arrived`: whole, waiting for its turn. `claiming`: offered to
 * a turn whose outcome isn't known here yet; the chat may hold it, so it stays until the chat says.
 */
type Owed =
  | { device: string; state: "arrived" }
  | { device: string; state: "claiming"; conversationId: string; clientMsgId: string };

export function serveDevices(transport: P2pTransport, deps: ComputerDeps) {
  let stopped = false;
  const channels = new Map<string, Channel>();
  /** Channels indexed by conversationId so journal fanout is O(matching channels) and O(0) when idle. */
  const channelsByConv = new Map<string, Set<Channel>>();
  /**
   * Files arriving, by device and upload id; each is written to `staging` until its last chunk,
   * then moved to `path` in the inbox. `attempt` is the device's link when it began: a file whose
   * link ended meanwhile is never published.
   */
  type UploadState = {
    device: string;
    path: string;
    staging: string;
    size: number;
    attempt: number;
    fh: FileHandle | null;
    timer: ReturnType<typeof setTimeout>;
  };
  const uploads = new Map<string, UploadState>();
  /** Per-upload serialization chain so concurrent chunks for one upload cannot interleave writes. */
  const uploadChains = new Map<string, Promise<unknown>>();
  /** Recently completed upload keys (bounded LRU) so replaying a finished upload cannot publish duplicates. */
  const completedUploads = new Set<string>();
  /** Monotonic grant generation per device (+ global bump on runtime restart) binding authorization & read handles. */
  const deviceGrantGen = new Map<string, number>();
  let globalGrantGen = 0;
  const grantGenOf = (device: string) => `${globalGrantGen}:${deviceGrantGen.get(device) ?? 0}`;
  const bumpGrantGen = (device?: string) => {
    if (device === undefined) globalGrantGen += 1;
    else deviceGrantGen.set(device, (deviceGrantGen.get(device) ?? 0) + 1);
  };
  /** Short-TTL LRU of open read FileHandles keyed by `${device}\0${path}` to avoid open/close per chunk. */
  type CachedReadHandle = {
    cacheKey: string;
    device: string;
    path: string;
    fh: FileHandle;
    size: number;
    refs: number;
    closing: boolean;
    closed: boolean;
    timer: ReturnType<typeof setTimeout>;
  };
  const readHandles = new Map<string, CachedReadHandle>();
  /** Short-TTL cache of verified readable() paths per device; cleared immediately on channel close or disconnect. */
  const readableCache = new Map<string, { device: string; real: string; expiresAt: number }>();
  const inboxRealCache = new Map<string, string>();

  const closeReadHandle = (entry: CachedReadHandle) => {
    clearTimeout(entry.timer);
    if (readHandles.get(entry.cacheKey) === entry) readHandles.delete(entry.cacheKey);
    entry.closing = true;
    if (entry.refs === 0 && !entry.closed) {
      entry.closed = true;
      void entry.fh.close().catch(() => undefined);
    }
  };

  const evictDeviceCaches = (device?: string) => {
    bumpGrantGen(device);
    for (const entry of [...readHandles.values()]) {
      if (device === undefined || entry.device === device) closeReadHandle(entry);
    }
    for (const [k, entry] of [...readableCache]) {
      if (device === undefined || entry.device === device) readableCache.delete(k);
    }
    if (device === undefined) inboxRealCache.clear();
    else inboxRealCache.delete(device);
  };

  const acquireReadHandle = async (device: string, path: string, expectedGen: string): Promise<CachedReadHandle> => {
    const cacheKey = `${device}\0${path}`;
    const existing = readHandles.get(cacheKey);
    if (existing && !existing.closing && grantGenOf(device) === expectedGen) {
      // Touch LRU order & refresh idle timer.
      readHandles.delete(cacheKey);
      readHandles.set(cacheKey, existing);
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => closeReadHandle(existing), READ_HANDLE_IDLE_MS);
      if (typeof existing.timer.unref === "function") existing.timer.unref();
      existing.refs += 1;
      return existing;
    }
    const fh = await open(path, "r");
    let size: number;
    try {
      size = (await fh.stat()).size;
    } catch (error) {
      await fh.close().catch(() => undefined);
      throw error;
    }
    if (stopped || grantGenOf(device) !== expectedGen) {
      await fh.close().catch(() => undefined);
      throw new Error("That file isn't shared with this device.");
    }
    while (readHandles.size >= MAX_READ_HANDLES) {
      const oldest = readHandles.values().next().value;
      if (!oldest) break;
      closeReadHandle(oldest);
    }
    const entry: CachedReadHandle = {
      cacheKey,
      device,
      path,
      fh,
      size,
      refs: 1,
      closing: false,
      closed: false,
      timer: setTimeout(() => closeReadHandle(entry), READ_HANDLE_IDLE_MS),
    };
    if (typeof entry.timer.unref === "function") entry.timer.unref();
    readHandles.set(cacheKey, entry);
    return entry;
  };

  const releaseReadHandle = (entry: CachedReadHandle, closeNow: boolean) => {
    entry.refs = Math.max(0, entry.refs - 1);
    if (closeNow || entry.closing) closeReadHandle(entry);
  };

  const closeUploadHandle = async (upload: UploadState) => {
    clearTimeout(upload.timer);
    const fh = upload.fh;
    upload.fh = null;
    if (fh) await fh.close().catch(() => undefined);
  };

  const expireUpload = (uploadKey: string, target: UploadState) => {
    if (uploads.get(uploadKey) !== target) return;
    uploads.delete(uploadKey);
    void closeUploadHandle(target).finally(() => removeFile(target.staging));
  };

  const rememberCompletedUpload = (uploadKey: string) => {
    completedUploads.delete(uploadKey);
    completedUploads.add(uploadKey);
    while (completedUploads.size > MAX_COMPLETED_UPLOADS) {
      const oldest = completedUploads.values().next().value;
      if (oldest === undefined) break;
      completedUploads.delete(oldest);
    }
  };
  /** The device's current link, counting up each time one ends (`attempt` above). */
  const attempts = new Map<string, number>();
  const attemptOf = (device: string) => attempts.get(device) ?? 0;
  /** Inbox files no turn has taken yet, by path (kept in `deps.ledgerFile`). */
  const owed = new Map<string, Owed>();
  /** Live views devices watch on this computer's store, by device and the device's id for each. */
  const lives = new Map<string, { device: string; id: string; stop: () => void }>();
  /** Messages a device withdrew, by chat and message id, oldest first. */
  const withdrawn = new Set<string>();
  const withdrawnKey = (conversationId: string, clientMsgId: string) => `${conversationId}\0${clientMsgId}`;

  const inboxOf = (device: string) => join(deps.inboxDir, peerTag(device));
  const key = (device: string, ch: string) => `${device}\0${ch}`;

  const emit = (device: string, body: P2pEvent) => {
    if (stopped) return;
    void transport.command("emit", { id: device, body }).catch(() => undefined);
  };

  const closeChannel = (channel: Channel, code?: number) => {
    channel.session.close();
    void deps
      .piChat({ op: "journal.watch", conversationId: channel.conversationId, watcher: key(channel.device, channel.ch), on: false })
      .catch(() => undefined);
    channels.delete(key(channel.device, channel.ch));
    const bucket = channelsByConv.get(channel.conversationId);
    if (bucket) {
      bucket.delete(channel);
      if (bucket.size === 0) channelsByConv.delete(channel.conversationId);
    }
    evictDeviceCaches(channel.device);
    if (code !== undefined) emit(channel.device, { t: "conv.closed", ch: channel.ch, code });
  };

  const channelsOf = (device: string) => [...channels.values()].filter((channel) => channel.device === device);

  const stopLive = (device: string, id: string) => {
    const live = lives.get(key(device, id));
    if (!live) return;
    lives.delete(key(device, id));
    live.stop();
  };
  const stopLives = (device?: string) => {
    for (const [liveKey, live] of [...lives]) {
      if (device !== undefined && live.device !== device) continue;
      lives.delete(liveKey);
      live.stop();
    }
  };

  /** Signed in here or not, failing closed: an error counts as signed in. */
  const signedIn = (): boolean => {
    try {
      return deps.signedIn();
    } catch {
      return true;
    }
  };
  const ownerOpen = (): boolean => Boolean(deps.owner) && !signedIn();

  /** Someone signed in here: the store's live views close, and their devices hear why. */
  const closeOwnerLives = () => {
    for (const [liveKey, live] of [...lives]) {
      lives.delete(liveKey);
      live.stop();
      emit(live.device, { t: "live", id: live.id, frame: { t: "error", error: ACCOUNT_OWNS } });
    }
  };

  const watchLive = (device: string, body: Extract<P2pRequest, { m: "live.sub" }>) => {
    if (typeof body.id !== "string" || !/^[\w-]{1,64}$/.test(body.id) || typeof body.view !== "string") throw new Error("Bad live view.");
    stopLive(device, body.id);
    const send = (frame: P2pLiveFrame) => emit(device, { t: "live", id: body.id, frame });
    if (!ownerOpen()) {
      send({ t: "error", error: ACCOUNT_OWNS });
      return null;
    }
    if ([...lives.values()].filter((live) => live.device === device).length >= MAX_LIVE_PER_DEVICE) throw new Error("Too many live views.");
    const entry = { device, id: body.id, stop: () => undefined as void };
    lives.set(key(device, body.id), entry);
    entry.stop = deps.owner!.watch(body.view, body.args ?? {}, (frame) => {
      if (lives.get(key(device, body.id)) !== entry) return;
      if (ownerOpen()) send(frame);
      else closeOwnerLives();
    });
    return null;
  };

  const removeFile = (path: string) => void rm(path, { force: true }).catch(() => undefined);

  /** Removes an inbox file this link published, with the folder of its own it was published in. */
  const removeInboxFile = async (path: string) => {
    await rm(path, { force: true }).catch(() => undefined);
    // Each upload has a folder of its own under the device's (`<device>/<upload>/<name>`).
    if (dirname(dirname(path)) !== deps.inboxDir) await rmdir(dirname(path)).catch(() => undefined);
  };

  let ledgerWrite: Promise<void> = Promise.resolve();
  /** Writes `owed` to the ledger, after every earlier write; resolves once this state is on disk. */
  const saveLedger = (): Promise<void> => {
    const files = Object.fromEntries(owed);
    ledgerWrite = ledgerWrite
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(deps.ledgerFile), { recursive: true, mode: 0o700 });
        const temp = `${deps.ledgerFile}.${process.pid}.tmp`;
        await writeFile(temp, JSON.stringify({ v: 1, files }), { mode: 0o600 });
        await rename(temp, deps.ledgerFile);
      });
    return ledgerWrite;
  };

  /** Lets go of files no turn will take; `remove` false when a chat (maybe) holds them. */
  const release = async (paths: Iterable<string>, remove: boolean) => {
    const gone = [...paths].filter((path) => owed.delete(path));
    if (!gone.length) return;
    await saveLedger().catch(() => undefined);
    if (remove) for (const path of gone) await removeInboxFile(path);
  };

  /**
   * Inbox files a turn being admitted right now names, by how many admissions name them. Their
   * claims belong to that admission's handler until it returns: recovery leaves them alone, since
   * "not journaled yet" is what an admission in flight looks like, not a turn that wasn't taken.
   */
  const admitting = new Map<string, number>();
  const hold = (paths: string[]) => {
    for (const path of paths) admitting.set(path, (admitting.get(path) ?? 0) + 1);
  };
  const letGo = (paths: string[]) => {
    for (const path of paths) {
      const left = (admitting.get(path) ?? 0) - 1;
      if (left > 0) admitting.set(path, left);
      else admitting.delete(path);
    }
  };

  /** A turn offered with these files: kept if the chat holds the message, else collected. */
  const settleClaim = async (paths: string[], conversationId: string, clientMsgId: string) => {
    const kept = (await deps.piChat({ op: "journaled", conversationId, requestId: clientMsgId })) as { journaled?: boolean };
    // The admission settling these holds them itself; another one naming them too (the same message
    // sent again) still may take them, so those stay claimed until it is done (startTurn).
    await release(paths.filter((path) => (admitting.get(path) ?? 0) <= 1), !kept.journaled);
  };

  /**
   * What the ledger says no turn took before this computer last stopped: files that only arrived
   * are collected (the device sends them again with its message), files offered to a turn stay
   * if that chat holds the message. Inbox files the ledger doesn't name are never touched.
   */
  const reconcile = async () => {
    const claims = new Map<string, string[]>();
    for (const [path, entry] of owed) {
      if (entry.state !== "claiming" || admitting.has(path)) continue;
      const claim = `${entry.conversationId}\0${entry.clientMsgId}`;
      claims.set(claim, [...(claims.get(claim) ?? []), path]);
    }
    for (const [claim, paths] of claims) {
      const [conversationId, clientMsgId] = claim.split("\0") as [string, string];
      // The runtime may not be up yet: these stay until it can say (onRuntimeReady tries again).
      const kept = (await deps
        .piChat({ op: "journaled", conversationId, requestId: clientMsgId })
        .catch(() => null)) as { journaled?: boolean } | null;
      if (!kept) continue;
      // Only claims still this message's and not taken up by an admission meanwhile (a device
      // sending the same message again names the same files) are settled from that answer.
      const settled = paths.filter((path) => {
        const entry = owed.get(path);
        return !admitting.has(path) && entry?.state === "claiming" && entry.conversationId === conversationId && entry.clientMsgId === clientMsgId;
      });
      await release(settled, !kept.journaled).catch(() => undefined);
    }
  };

  /** Uploads and turns wait for this: what the last run left owed is known first. */
  const ledgerReady = readFile(deps.ledgerFile, "utf8")
    .then((text) => JSON.parse(text) as { files?: Record<string, Owed> })
    .catch(() => ({ files: {} as Record<string, Owed> }))
    .then(async (saved) => {
      const stale: string[] = [];
      for (const [path, entry] of Object.entries(saved.files ?? {})) {
        if (!entry || typeof entry.device !== "string" || !path.startsWith(deps.inboxDir + sep)) continue;
        owed.set(path, entry);
        if (entry.state === "arrived") stale.push(path);
      }
      await release(stale, true);
    });
  void ledgerReady.then(reconcile).catch(() => undefined);

  /** What a device was sending when it went away, and what it sent that no turn took, goes: it sends again when it's back. */
  const dropUploads = (device: string) => {
    attempts.set(device, attemptOf(device) + 1);
    for (const [uploadKey, upload] of [...uploads]) {
      if (upload.device !== device) continue;
      uploads.delete(uploadKey);
      void closeUploadHandle(upload).finally(() => removeFile(upload.staging));
    }
    const prefix = `${device}:`;
    for (const doneKey of [...completedUploads]) {
      if (doneKey.startsWith(prefix)) completedUploads.delete(doneKey);
    }
    const unclaimed = [...owed].filter(([, entry]) => entry.device === device && entry.state === "arrived").map(([path]) => path);
    void release(unclaimed, true);
  };

  const readable = async (device: string, path: string, expectedGen: string): Promise<string | null> => {
    const cacheKey = `${device}\0${path}`;
    const now = Date.now();
    const cached = readableCache.get(cacheKey);
    if (cached && cached.expiresAt > now && grantGenOf(device) === expectedGen) return cached.real;
    if (cached) readableCache.delete(cacheKey);

    const real = await realpath(path).catch(() => null);
    if (!real || stopped || grantGenOf(device) !== expectedGen) return null;
    let inbox = inboxRealCache.get(device);
    if (!inbox) {
      inbox = await realpath(inboxOf(device)).catch(() => inboxOf(device));
      if (grantGenOf(device) !== expectedGen) return null;
      inboxRealCache.set(device, inbox);
    }
    let granted = real.startsWith(inbox + sep);
    if (!granted) {
      for (const conversationId of new Set(channelsOf(device).map((channel) => channel.conversationId))) {
        const files = (await deps.piChat({ op: "files", conversationId }).catch(() => null)) as { paths?: string[] } | null;
        if (stopped || grantGenOf(device) !== expectedGen) return null;
        for (const listed of files?.paths ?? []) {
          if (listed === path || (await realpath(listed).catch(() => null)) === real) {
            granted = true;
            break;
          }
        }
        if (granted) break;
      }
    }
    if (!granted || stopped || grantGenOf(device) !== expectedGen) return null;
    if (readableCache.size >= MAX_READABLE_CACHE) {
      const oldest = readableCache.keys().next().value;
      if (oldest !== undefined) readableCache.delete(oldest);
    }
    readableCache.set(cacheKey, { device, real, expiresAt: Date.now() + READABLE_CACHE_TTL_MS });
    return real;
  };

  const openChannel = (device: string, body: Extract<P2pRequest, { m: "conv.open" }>) => {
    if (typeof body.ch !== "string" || !/^[\w-]{1,64}$/.test(body.ch)) throw new Error("Bad channel.");
    if (!reachable(body.conversationId)) throw new Error("Only this computer's private chats are reachable.");
    const known = channels.get(key(device, body.ch));
    if (known) closeChannel(known);
    if (channelsOf(device).length >= MAX_CHANNELS_PER_DEVICE) throw new Error("Too many open chats.");
    const conversationId = body.conversationId;
    const watcher = key(device, body.ch);
    // The chat's journal changes reach this computer's host only while a device has it open.
    const watching = deps.piChat({ op: "journal.watch", conversationId, watcher, on: true });
    const session = serveJournalChannel(
      {
        head: async () => {
          await watching;
          return (await deps.piChat({ op: "journal.head", conversationId })) as JournalHubHead;
        },
        range: async (fromSeq, toSeq, limit) =>
          (await deps.piChat({ op: "journal.range", conversationId, fromSeq, toSeq, limit })) as JournalRecord[],
        cancel: async (turnId) => void (await deps.piChat({ op: "journal.cancel", conversationId, turnId })),
      },
      {
        conversationId,
        since: typeof body.since === "number" && Number.isSafeInteger(body.since) ? body.since : null,
        epoch: typeof body.epoch === "number" && Number.isSafeInteger(body.epoch) ? body.epoch : null,
      },
      (frame: ServerFrame) => emit(device, { t: "conv", ch: body.ch, frame: JSON.stringify(frame) }),
    );
    const channel: Channel = { device, ch: body.ch, conversationId, session };
    channels.set(key(device, body.ch), channel);
    let bucket = channelsByConv.get(conversationId);
    if (!bucket) channelsByConv.set(conversationId, (bucket = new Set()));
    bucket.add(channel);
    session.ready.catch(() => {
      if (channels.get(key(device, body.ch)) === channel) closeChannel(channel, CLOSE_RESTART);
    });
    return { ok: true };
  };

  const startTurn = async (device: string, body: Extract<P2pRequest, { m: "turn.start" }>): Promise<P2pTurnStarted> => {
    if (!reachable(body.conversationId)) throw new Error("Only this computer's private chats are reachable.");
    await ledgerReady;
    const named = (body.turn.attachments ?? []).map((file) => file.path);
    hold(named);
    try {
      return await admit(device, body);
    } finally {
      letGo(named);
      // A claim recovery skipped while this ran (an earlier offer of the same files) is settled now.
      if (named.some((path) => !admitting.has(path) && owed.get(path)?.state === "claiming")) void reconcile().catch(() => undefined);
    }
  };

  /** Hands one device turn to the chat; its files are held from recovery while this runs (startTurn). */
  const admit = async (device: string, body: Extract<P2pRequest, { m: "turn.start" }>): Promise<P2pTurnStarted> => {
    const turn = body.turn;
    const conversationId = body.conversationId;
    if (withdrawn.has(withdrawnKey(conversationId, turn.clientMsgId))) throw new Error("That message was withdrawn.");
    // The files this turn takes are the chat's once it holds the message (it reads them where
    // they are). Until it says, they're claimed by this message, on disk: a restart in between
    // asks the chat rather than guessing.
    const taken = (turn.attachments ?? [])
      .map((file) => file.path)
      .filter((path) => {
        const entry = owed.get(path);
        return entry?.device === device && entry.state === "arrived";
      });
    if (taken.length) {
      for (const path of taken) owed.set(path, { device, state: "claiming", conversationId, clientMsgId: turn.clientMsgId });
      try {
        await saveLedger();
      } catch (error) {
        for (const path of taken) owed.set(path, { device, state: "arrived" });
        throw error;
      }
    }
    const inbox = await realpath(inboxOf(device)).catch(() => inboxOf(device));
    const attachments = await Promise.all(
      (turn.attachments ?? []).map(async (file) => {
        const real = await realpath(file.path).catch(() => null);
        // A device names only the files it sent here itself.
        if (!real || !real.startsWith(inbox + sep)) throw new Error("That attachment didn't arrive here.");
        const mimeType = attachmentContentType({ declared: file.mimeType, name: file.name });
        return {
          url: real,
          path: real,
          name: file.name,
          mimeType,
          kind: mimeType.startsWith("image/") ? "image" : "file",
          size: (await stat(real)).size,
        };
      }),
    );
    const started = (await deps
      .piChat({
        op: "journal.turn",
        conversationId,
        clientMsgId: turn.clientMsgId,
        prompt: typeof turn.prompt === "string" ? turn.prompt : "",
        ...(attachments.length ? { attachments } : {}),
        ...(turn.context ? { context: turn.context } : {}),
        ...(turn.locale ? { locale: turn.locale } : {}),
        ...(turn.timezone ? { timezone: turn.timezone } : {}),
      })
      .catch(async (error: unknown) => {
        // Not taken: the files go unless the chat kept the message after all. When it can't say,
        // they stay claimed, and the ledger asks again once the runtime is back.
        await settleClaim(taken, conversationId, turn.clientMsgId).catch(() => undefined);
        throw error;
      })) as P2pTurnStarted;
    // Offered again: the chat already holds this message with the files it came with the first
    // time, so these copies go. Otherwise the chat holds them now.
    // A copy another admission of the same message names too stays claimed for recovery to settle.
    await release(taken.filter((path) => (admitting.get(path) ?? 0) <= 1), Boolean(started.replayed));
    // A withdrawal that came in while the chat was taking it is ordered by the chat itself
    // (journal.withdraw waits for this admission, then stops exactly the turn it started).
    return started;
  };

  /**
   * Remembers a message a device withdrew, here as well as in the chat: the chat's memory goes with
   * its runtime, and a copy of the message still on its way after a restart there must never run.
   */
  const rememberWithdrawn = (conversationId: string, clientMsgId: string) => {
    const entry = withdrawnKey(conversationId, clientMsgId);
    withdrawn.delete(entry);
    withdrawn.add(entry);
    while (withdrawn.size > MAX_WITHDRAWN) withdrawn.delete(withdrawn.values().next().value!);
  };

  /**
   * A message a device offered, withdrawn: the chat orders this against any admission of it still
   * in flight, then acts on exactly that message (never taken, taken off the queue, its turn
   * stopped, or its turn already over).
   */
  const withdrawMessage = async (conversationId: string, clientMsgId: string): Promise<P2pTurnWithdrawn> => {
    rememberWithdrawn(conversationId, clientMsgId);
    return (await deps.piChat({ op: "journal.withdraw", conversationId, clientMsgId })) as P2pTurnWithdrawn;
  };

  /**
   * A device's stop, answered once it is in effect: the turn stops (one already over stays over).
   * A stop by message withdraws it, so a copy of it still arriving never starts.
   */
  const cancelTurn = async (body: Extract<P2pRequest, { m: "turn.cancel" }>): Promise<P2pTurnCanceled> => {
    if (!reachable(body.conversationId)) throw new Error("Only this computer's private chats are reachable.");
    const clientMsgId = body.clientMsgId === undefined ? null : body.clientMsgId;
    const turnId = body.turnId === undefined ? null : body.turnId;
    if (clientMsgId !== null && (typeof clientMsgId !== "string" || !CLIENT_MSG_ID_PATTERN.test(clientMsgId))) throw new Error("Bad message id.");
    if (turnId !== null && (typeof turnId !== "string" || !turnId || turnId.length > MAX_TURN_ID)) throw new Error("Bad turn id.");
    if (clientMsgId === null && turnId === null) throw new Error("Bad stop.");
    if (clientMsgId !== null) await withdrawMessage(body.conversationId, clientMsgId);
    else await deps.piChat({ op: "journal.cancel", conversationId: body.conversationId, turnId: turnId! });
    return { stopped: true };
  };

  const handle = async (device: string, body: P2pRequest): Promise<unknown> => {
    // Devices from before the link's chats moved to conv.* and turn.* (version 1) show this as is.
    const method: unknown = (body as { m?: unknown } | null)?.m;
    if (method === "pi" || method === "localChat") {
      throw new Error("This computer's Stella is newer. Update Stella on this device to use it.");
    }
    switch (body?.m) {
      case "hello": {
        const hello: P2pHello = {
          v: P2P_PROTOCOL_VERSION,
          name: deps.name(),
          platform: deps.platform,
          conversationId: await deps.conversationId().catch(() => null),
          signedIn: signedIn(),
          ...(deps.owner ? { owner: true } : {}),
          stops: true,
        };
        return hello;
      }
      case "conv.open":
        return openChannel(device, body);
      case "conv.send": {
        const channel = channels.get(key(device, body.ch));
        if (!channel) throw new Error("That chat isn't open.");
        await channel.session.receive(typeof body.data === "string" ? body.data : "");
        return null;
      }
      case "conv.close": {
        const channel = channels.get(key(device, body.ch));
        if (channel) closeChannel(channel);
        return null;
      }
      case "turn.start":
        return await startTurn(device, body);
      case "turn.cancel":
        return await cancelTurn(body);
      case "turn.withdraw": {
        if (!reachable(body.conversationId)) throw new Error("Only this computer's private chats are reachable.");
        if (typeof body.clientMsgId !== "string" || !CLIENT_MSG_ID_PATTERN.test(body.clientMsgId)) throw new Error("Bad message id.");
        return await withdrawMessage(body.conversationId, body.clientMsgId);
      }
      case "file.read": {
        const readGen = grantGenOf(device);
        let path: string | null = null;
        let mimeType: string | null = null;
        let version: string | null = null;
        if ("drive" in body) {
          if (typeof body.drive !== "string" || !ownerOpen()) throw new Error("That file isn't in this computer's Drive.");
          const preview = PAGE_PREVIEW_SHAPES.find((shape) => shape === body.preview);
          if (body.preview !== undefined && !preview) throw new Error("That isn't a page preview.");
          // An unpinned read would take each chunk from whatever version is there by then.
          if (typeof body.version !== "string" || !body.version) {
            throw new Error("Update Stella on this device to read this computer's Drive.");
          }
          const file = await deps.owner!.driveFile(body.drive, preview, body.version);
          if (!file) {
            throw new Error("That version of the file isn't in this computer's Drive any more.");
          }
          path = file.path;
          mimeType = file.contentType;
          version = file.version;
        } else if (typeof body.path === "string") {
          path = await readable(device, body.path, readGen);
        }
        if (!path || stopped || grantGenOf(device) !== readGen) throw new Error("That file isn't shared with this device.");
        const length = Math.max(0, Math.min(P2P_FILE_CHUNK, Math.floor(body.length) || P2P_FILE_CHUNK));
        const offset = Math.max(0, Math.floor(body.offset) || 0);
        const handle = await acquireReadHandle(device, path, readGen);
        let done = false;
        try {
          const toRead = Math.min(length, Math.max(0, handle.size - offset));
          const chunk = Buffer.allocUnsafe(toRead);
          const { bytesRead } = toRead > 0 ? await handle.fh.read(chunk, 0, toRead, offset) : { bytesRead: 0 };
          done = offset + bytesRead >= handle.size;
          return {
            data: chunk.subarray(0, bytesRead).toString("base64"),
            size: handle.size,
            offset,
            done,
            mimeType: mimeType ?? attachmentContentType({ name: path }),
            ...(version ? { version } : {}),
          };
        } finally {
          releaseReadHandle(handle, done);
        }
      }
      case "file.put": {
        if (typeof body.upload !== "string" || !/^[\w-]{8,64}$/.test(body.upload)) throw new Error("Bad upload.");
        // Capture the device's link generation synchronously before any await so pre-disconnect
        // queued chunks can never attach to a post-reconnect link attempt.
        const startAttempt = attemptOf(device);
        const uploadKey = `${device}:${body.upload}`;
        const runChunk = async () => {
          await ledgerReady;
          if (stopped || startAttempt !== attemptOf(device)) throw new Error("That upload ended.");
          if (completedUploads.has(uploadKey)) throw new Error("Upload out of order.");
          const data = Buffer.from(typeof body.data === "string" ? body.data : "", "base64");
          if (data.length > P2P_FILE_CHUNK * 2) throw new Error("Upload chunk too large.");
          let upload = uploads.get(uploadKey);
          if (!upload) {
            if (body.offset !== 0) throw new Error("Upload out of order.");
            let activeForDevice = 0;
            for (const entry of uploads.values()) {
              if (entry.device === device) activeForDevice += 1;
            }
            if (activeForDevice >= MAX_UPLOADS_PER_DEVICE) throw new Error("Too many active uploads.");
            const id = randomUUID();
            await mkdir(deps.stagingDir, { recursive: true, mode: 0o700 });
            if (stopped || startAttempt !== attemptOf(device)) throw new Error("That upload ended.");
            const staging = join(deps.stagingDir, `${id}.part`);
            const fh = await open(staging, "w", 0o600);
            const created: UploadState = {
              device,
              path: "",
              staging,
              size: 0,
              attempt: startAttempt,
              fh,
              timer: setTimeout(() => expireUpload(uploadKey, created), UPLOAD_IDLE_MS),
            };
            if (typeof created.timer.unref === "function") created.timer.unref();
            if (stopped || startAttempt !== attemptOf(device)) {
              await closeUploadHandle(created);
              removeFile(staging);
              throw new Error("That upload ended.");
            }
            uploads.set(uploadKey, created);
            upload = created;
          } else {
            if (body.offset !== upload.size) throw new Error("Upload out of order.");
            clearTimeout(upload.timer);
            upload.timer = setTimeout(() => expireUpload(uploadKey, upload!), UPLOAD_IDLE_MS);
            if (typeof upload.timer.unref === "function") upload.timer.unref();
          }
          const current = upload;
          /** The device's link ended (or this upload was expired/dropped) while this chunk waited. */
          const abandoned = () => stopped || current.attempt !== attemptOf(device) || uploads.get(uploadKey) !== current;
          if (!current.fh) current.fh = await open(current.staging, "a");
          if (data.length > 0) await writeAllAt(current.fh, data, current.size);
          if (abandoned()) {
            await closeUploadHandle(current);
            removeFile(current.staging);
            throw new Error("That upload ended.");
          }
          current.size += data.length;
          if (!body.done) return { received: current.size };
          await closeUploadHandle(current);
          // Published under a folder of its own, made here and now (an existing one fails, never
          // replaced): two files of the same name never share a path, and a path a turn holds
          // always reads the bytes it held. The name the person gave it stays its name.
          await mkdir(inboxOf(device), { recursive: true, mode: 0o700 });
          let folder = "";
          for (let tries = 0; !folder; tries += 1) {
            const candidate = join(inboxOf(device), randomUUID());
            try {
              await mkdir(candidate, { mode: 0o700 });
              folder = candidate;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST" || tries >= 8) throw error;
            }
          }
          current.path = join(folder, safeName(body.name));
          // On the ledger before it's in the inbox: a restart from here on finds it and collects it.
          owed.set(current.path, { device, state: "arrived" });
          await saveLedger();
          if (abandoned()) {
            await release([current.path], true);
            removeFile(current.staging);
            throw new Error("That upload ended.");
          }
          uploads.delete(uploadKey);
          try {
            await rename(current.staging, current.path);
          } catch (error) {
            removeFile(current.staging);
            await release([current.path], true);
            throw error;
          }
          // The link may have ended during the move (and let go of the file before it was there):
          // its device sends the file again.
          if (stopped || current.attempt !== attemptOf(device)) {
            await release([current.path], true);
            await removeInboxFile(current.path);
            throw new Error("That upload ended.");
          }
          rememberCompletedUpload(uploadKey);
          return { path: current.path };
        };
        const prev = uploadChains.get(uploadKey) ?? Promise.resolve();
        const next = prev.catch(() => undefined).then(runChunk);
        uploadChains.set(uploadKey, next);
        try {
          return await next;
        } finally {
          if (uploadChains.get(uploadKey) === next) uploadChains.delete(uploadKey);
        }
      }
      case "rpc": {
        if (typeof body.name !== "string" || !body.name) throw new Error("Bad call.");
        if (!ownerOpen()) return { ok: false, error: ACCOUNT_OWNS } satisfies RpcResponse;
        return await deps.owner!.call(body.name, body.args ?? {});
      }
      case "helper.fetch": {
        if (!deps.helperFetch) throw new Error("This computer's Stella can't run Apps for other devices yet. Update Stella on it.");
        const params = (body as { params?: unknown }).params;
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Bad call.");
        return await deps.helperFetch(params as Record<string, unknown>);
      }
      case "live.sub":
        return watchLive(device, body);
      case "live.unsub":
        stopLive(device, typeof body.id === "string" ? body.id : "");
        return null;
      default:
        throw new Error("Unknown request.");
    }
  };

  const unsubscribe = [
    transport.on((event) => {
      if (stopped) return;
      if (event.kind === "request") {
        void handle(event.from, event.body as P2pRequest).then(
          (body) => (stopped ? undefined : transport.command("respond", { req: event.req, ok: true, body: body ?? null })),
          (error: unknown) =>
            stopped
              ? undefined
              : transport.command("respond", { req: event.req, ok: false, error: error instanceof Error ? error.message : String(error) }),
        ).catch(() => undefined);
      } else if (event.kind === "device" && (event.state === "disconnected" || event.state === "revoked")) {
        for (const channel of channelsOf(event.id)) closeChannel(channel);
        stopLives(event.id);
        dropUploads(event.id);
        evictDeviceCaches(event.id);
      }
    }),
    deps.onAccountChange(() => {
      if (!ownerOpen()) closeOwnerLives();
    }),
    deps.onPiChatEvents((payload) => {
      const targets = channelsByConv.get(payload.conversationId);
      if (!targets || targets.size === 0) return;
      for (const journal of payload.events) {
        if (journal.type !== "journal") continue;
        for (const channel of targets) {
          if (journal.records) channel.session.records(journal.records);
          if (journal.frame) channel.session.frame(journal.frame);
        }
      }
    }),
    deps.onRuntimeReady(() => {
      for (const channel of [...channels.values()]) closeChannel(channel, CLOSE_RESTART);
      evictDeviceCaches();
      void ledgerReady.then(reconcile).catch(() => undefined);
    }),
  ];

  // Uploads cut short before this computer last stopped: the staging folder holds nothing else. The
  // inbox is never swept: its files are whole, whatever they are named.
  void readdir(deps.stagingDir)
    .then((names) => {
      const arriving = new Set([...uploads.values()].map((upload) => upload.staging));
      for (const name of names) {
        const path = join(deps.stagingDir, name);
        if (!arriving.has(path)) removeFile(path);
      }
    })
    .catch(() => undefined);

  return () => {
    stopped = true;
    for (const off of unsubscribe) off();
    stopLives();
    evictDeviceCaches();
    for (const upload of uploads.values()) void closeUploadHandle(upload);
    uploads.clear();
    completedUploads.clear();
    for (const channel of [...channels.values()]) closeChannel(channel, CLOSE_RESTART);
  };
}
