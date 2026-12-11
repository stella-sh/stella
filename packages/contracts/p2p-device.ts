import { BackendClient, type BackendLiveTransport } from "./backend/client.js";
import { RPC_PATH_PREFIX, rpcErrorStatus, type RpcResponse } from "./backend/protocol.js";
import type { DriveFileUrl, DrivePagePreview } from "./backend/drive.js";
import { PAGE_PREVIEW_SHAPES, type PagePreviewShape } from "./page-preview.js";
import { HELPER_FETCH_LIMITS, type HelperFetchParams, type HelperFetchResult } from "./turn-plane/device-requests.js";
import {
  CHANNEL_CLOSED,
  CHANNEL_CONNECTING,
  CHANNEL_OPEN,
  type ConversationChannel,
  type ConversationChannelOpener,
} from "./conversation-channel.js";
import type { JournalRecord } from "./conversation-protocol.js";
import {
  P2P_FILE_CHUNK,
  P2P_PROTOCOL_VERSION,
  isMessageRecordOf,
  parseRemoteConversationId,
  peerTag,
  remoteConversationId,
  type P2pComputer,
  type P2pEvent,
  type P2pFileChunk,
  type P2pFilePut,
  type P2pHello,
  type P2pLiveFrame,
  type P2pPeers,
  type P2pRequest,
  type P2pTransport,
  type P2pTurnCanceled,
  type P2pTurnStart,
  type P2pTurnStarted,
  type P2pTurnStop,
  type P2pTurnWithdrawn,
} from "./p2p.js";

type RawPeers = {
  devices: (Omit<P2pPeers["devices"][number], "connected"> & { connected?: boolean })[];
  computers: (Omit<P2pComputer, "link"> & { link?: P2pComputer["link"] })[];
  rev?: number;
};

export const createPeerStore = (transport: P2pTransport) => {
  let peers: P2pPeers = { devices: [], computers: [] };
  const listeners = new Set<() => void>();
  const updates = new Map<string, NonNullable<P2pComputer["update"]>>();
  const withUpdates = (computers: P2pComputer[]): P2pComputer[] =>
    computers.map(({ update: _update, ...computer }) => {
      const update = updates.get(computer.id);
      return update ? { ...computer, update } : computer;
    });
  let refreshing: Promise<void> | null = null;
  let again = false;
  let markLoaded = () => {};
  const loaded = new Promise<void>((done) => {
    markLoaded = done;
  });
  const emit = () => {
    for (const listener of listeners) listener();
  };

  const computerRevs = new Map<string, number>();
  const forgotten = new Map<string, number>();
  let seen = 0;
  let snapshotRev = -1;

  const apply = (raw: RawPeers) => {
    const rev = typeof raw.rev === "number" ? raw.rev : null;
    const newer = (changed: number | undefined) => rev !== null && changed !== undefined && changed > rev;
    const computers = raw.computers
      .filter((c) => !newer(forgotten.get(c.id)))
      .map((c): P2pComputer => {
        const fresh = { ...c, link: c.link ?? { state: "idle" as const } };
        const cached = newer(computerRevs.get(c.id)) ? peers.computers.find((k) => k.id === c.id) : undefined;
        return cached ? { ...fresh, name: cached.name, link: cached.link } : fresh;
      });
    peers = { devices: raw.devices.map((d) => ({ ...d, connected: Boolean(d.connected) })), computers: withUpdates(computers) };
    markLoaded();
    if (rev !== null) snapshotRev = Math.max(snapshotRev, rev);
    if (rev !== null && rev < seen) {
      again = true;
    } else if (rev !== null) {
      for (const [id, changed] of computerRevs) if (changed <= rev) computerRevs.delete(id);
      for (const [id, changed] of forgotten) if (changed <= rev) forgotten.delete(id);
    }
    emit();
  };

  const refresh = (): Promise<void> => {
    if (refreshing) {
      again = true;
      return refreshing;
    }
    refreshing = (async () => {
      do {
        again = false;
        try {
          apply(await transport.command<RawPeers>("peers"));
        } catch {}
      } while (again);
      refreshing = null;
    })();
    return refreshing;
  };

  const stopPeerTransport = transport.on((event) => {
    if (event.kind !== "computer" && event.kind !== "device") return;
    const rev = typeof event.rev === "number" ? event.rev : null;
    if (rev !== null && rev <= snapshotRev) return;
    if (rev !== null) seen = Math.max(seen, rev);
    if (event.kind === "computer") {
      const { kind: _kind, id, name, rev: _rev, ...link } = event;
      if (rev !== null) {
        if (rev <= (computerRevs.get(id) ?? -1)) return;
        computerRevs.set(id, rev);
        if (link.state === "forgotten") forgotten.set(id, rev);
      }
      const known = peers.computers.find((c) => c.id === id);
      if (known && link.state !== "paired" && link.state !== "forgotten") {
        peers = {
          ...peers,
          computers: peers.computers.map((c) => (c.id === id ? { ...c, ...(name ? { name } : {}), link: link as P2pComputer["link"] } : c)),
        };
        emit();
        return;
      }
    }
    void refresh();
  });

  return {
    refresh,
    get: () => peers,
    loaded: () => loaded,
    noneToLoad: () => markLoaded(),
    /** What subscribers derive from the peers changed without the peers changing (a computer answered on this link's version). */
    changed: () => emit(),
    /** Marks (or clears) a computer as being on another version of the device link. */
    setUpdate(id: string, update: P2pComputer["update"] | null) {
      if ((updates.get(id) ?? null) === (update ?? null)) return;
      if (update) updates.set(id, update);
      else updates.delete(id);
      peers = { ...peers, computers: withUpdates(peers.computers) };
      emit();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    dispose() {
      try { stopPeerTransport(); } catch {}
      listeners.clear();
    },
  };
};

export type PeerStore = ReturnType<typeof createPeerStore>;

export type LocalFileReader = (path: string, offset: number, length: number) => Promise<{ data: string; size: number }>;

export type ComputerTurnFile = { path: string; name: string; mimeType?: string };

export type ComputerTurn = Omit<P2pTurnStart, "attachments"> & { files?: ComputerTurnFile[] };

export type ComputerLinkOptions = {
  remembered: { load(): Record<string, string> | Promise<Record<string, string>>; save(chats: Record<string, string>): void };
  readFile?: LocalFileReader;
  driveUrl?: (computerId: string, file: DriveFileUrl) => string;
  drivePreviewUrl?: (computerId: string, preview: DrivePagePreview, shape: PagePreviewShape) => string;
};

export const P2P_LINK_SWAPPED_CODE = "P2P_LINK_SWAPPED";

function linkSwappedError(): Error & { code: string } {
  const err = new Error("The device link restarted for an update.") as Error & { code: string };
  err.code = P2P_LINK_SWAPPED_CODE;
  return err;
}

const CLOSE_AWAY = 1006;
const OPEN_TIMEOUT_MS = 15_000;
/** An older computer's stop goes through a stream of the chat; its newest records say which turn a message started. */
const LEGACY_LOOKUP_MS = 8_000;

const NOT_PAIRED = "That computer isn't paired with this device anymore.";

/** The computer unpaired this device (or never knew it): nothing waiting for it will ever go. */
const unpaired = (computer: P2pComputer) => computer.link.state === "revoked" || computer.link.state === "not_paired";

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done, fail) => {
    if (signal?.aborted) return fail(new Error("Stopped."));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      done();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      fail(new Error("Stopped."));
    };
    signal?.addEventListener("abort", stop, { once: true });
  });

let channelCounter = 0;
const channelId = () => `c${Date.now().toString(36)}${(channelCounter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export function createComputerLink(transport: P2pTransport, store: PeerStore, options: ComputerLinkOptions) {
  let disposed = false;
  let disposeReason: "swap" | "stop" | null = null;
  const linkDisposed = new AbortController();
  let activeWireTransfers = 0;
  const chats = new Map<string, string>();
  const remembered = Promise.resolve()
    .then(() => options.remembered.load())
    .then((saved) => {
      for (const [computerId, conversationId] of Object.entries(saved)) if (!chats.has(computerId)) chats.set(computerId, conversationId);
    })
    .catch(() => undefined);
  const onlineWaiters = new Map<string, Set<{ done(): void; fail(error: Error): void }>>();
  /** Open streams, by computer and channel. */
  const streams = new Map<
    string,
    { computerId: string; deliver(body: Extract<P2pEvent, { ch: string }>): void; drop(notifyPeer?: boolean): void }
  >();
  const streamKey = (computerId: string, ch: string) => `${computerId}\0${ch}`;
  const lives = new Map<string, { computerId: string; id: string; view: string; args: unknown; handlers: LiveHandlers }>();
  const owners = new Map<string, BackendClient>();

  const computer = (id: string) => store.get().computers.find((c) => c.id === id) ?? null;
  const compatible = new Set<string>();
  /** Of those, the ones that take `turn.cancel` (their hello says `stops`). */
  const takesStops = new Set<string>();
  let peersLoaded = false;
  void store.loaded().then(() => {
    peersLoaded = true;
    settleUnpaired();
  });
  /** Paired no more: unpaired by the computer, or forgotten here (once the list is read). */
  const gone = (id: string) => {
    const known = computer(id);
    return known ? unpaired(known) : peersLoaded;
  };
  /** On the link and on the same version of it: what sends, streams and calls wait for. */
  const online = (id: string) => computer(id)?.link.state === "online" && compatible.has(id);

  /** Settles once the computer can take requests; fails when `signal` stops it or the computer is paired no more. */
  const untilOnline = (id: string, signal?: AbortSignal): Promise<void> => {
    if (disposed) return Promise.reject(disposeReason === "swap" ? linkSwappedError() : new Error("The device link stopped."));
    if (online(id)) return Promise.resolve();
    return new Promise<void>((done, fail) => {
      if (gone(id)) return fail(new Error(NOT_PAIRED));
      let waiters = onlineWaiters.get(id);
      if (!waiters) onlineWaiters.set(id, (waiters = new Set()));
      const waiter = {
        done() {
          signal?.removeEventListener("abort", stop);
          done();
        },
        fail(error: Error) {
          signal?.removeEventListener("abort", stop);
          fail(error);
        },
      };
      const stop = () => {
        waiters!.delete(waiter);
        fail(new Error("The send was stopped."));
      };
      if (signal?.aborted) return stop();
      waiters.add(waiter);
      signal?.addEventListener("abort", stop, { once: true });
    });
  };

  /** Waits for computers that unpaired this device (or were forgotten) end: they never come back. */
  const settleUnpaired = () => {
    for (const [id, waiters] of [...onlineWaiters]) {
      if (!gone(id)) continue;
      onlineWaiters.delete(id);
      for (const waiter of waiters) waiter.fail(new Error(NOT_PAIRED));
    }
  };

  const request = <T>(computerId: string, body: P2pRequest, timeoutMs = 60_000) =>
    transport.command<T>("request", { id: computerId, body, timeoutMs });

  const resolve = (conversationId: string | null | undefined): { computer: P2pComputer; conversationId: string } | null => {
    const parsed = parseRemoteConversationId(conversationId);
    if (!parsed) return null;
    const found = store.get().computers.find((c) => peerTag(c.id) === parsed.tag);
    return found ? { computer: found, conversationId: parsed.conversationId } : null;
  };

  const usable = (id: string) => {
    if (compatible.has(id)) return;
    compatible.add(id);
    store.changed();
    // A computer back on the link takes this device's live views again; their values stay meanwhile.
    for (const live of lives.values()) if (live.computerId === id) subscribeLive(live);
    const waiters = onlineWaiters.get(id);
    onlineWaiters.delete(id);
    for (const waiter of waiters ?? []) waiter.done();
  };

  const hello = async (target: P2pComputer): Promise<P2pHello> => {
    const result = await request<P2pHello>(target.id, { m: "hello", v: P2P_PROTOCOL_VERSION }, 15_000);
    const version = typeof result.v === "number" ? result.v : 1;
    if (result.stops === true) takesStops.add(target.id);
    else takesStops.delete(target.id);
    if (version === P2P_PROTOCOL_VERSION) {
      store.setUpdate(target.id, null);
      if (computer(target.id)?.link.state === "online") usable(target.id);
    } else {
      compatible.delete(target.id);
      store.setUpdate(target.id, version < P2P_PROTOCOL_VERSION ? "computer" : "device");
    }
    await remembered;
    if (result.conversationId && chats.get(target.id) !== result.conversationId) {
      chats.set(target.id, result.conversationId);
      options.remembered.save(Object.fromEntries(chats));
    }
    return result;
  };

  const channel = (conversationId: string): ConversationChannelOpener => (opening) => {
    const parsed = parseRemoteConversationId(conversationId);
    const ch = channelId();
    let readyState = CHANNEL_CONNECTING;
    let opened = false;
    let boundTarget: { computer: P2pComputer; conversationId: string } | null = null;
    const early: string[] = [];
    const ended = new AbortController();
    const socket: ConversationChannel = {
      get readyState() {
        return readyState;
      },
      send(data) {
        if (readyState !== CHANNEL_OPEN || !boundTarget) return;
        void request(boundTarget.computer.id, { m: "conv.send", ch, data }, 30_000).catch(() => end(CLOSE_AWAY));
      },
      close() {
        if (readyState === CHANNEL_CLOSED) return;
        if (opened && boundTarget) void request(boundTarget.computer.id, { m: "conv.close", ch }, 10_000).catch(() => undefined);
        end(1000);
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    const end = (code: number) => {
      if (readyState === CHANNEL_CLOSED) return;
      readyState = CHANNEL_CLOSED;
      ended.abort();
      if (boundTarget) streams.delete(streamKey(boundTarget.computer.id, ch));
      socket.onclose?.({ code });
    };
    if (!parsed || disposed) {
      queueMicrotask(() => end(CLOSE_AWAY));
      return socket;
    }
    void (async () => {
      await waitStoreLoaded(ended.signal);
      if (readyState === CHANNEL_CLOSED || disposed) return;
      const target = resolve(conversationId);
      if (!target) {
        end(CLOSE_AWAY);
        return;
      }
      boundTarget = target;
      const computerId = target.computer.id;
      streams.set(streamKey(computerId, ch), {
        computerId,
        deliver(body) {
          if (body.t === "conv.closed") {
            end(body.code === 1000 ? CLOSE_AWAY : body.code);
          } else if (readyState === CHANNEL_OPEN) {
            socket.onmessage?.({ data: body.frame });
          } else {
            early.push(body.frame);
          }
        },
        drop(notifyPeer = false) {
          if (notifyPeer && opened && boundTarget) {
            void request(boundTarget.computer.id, { m: "conv.close", ch }, 5_000).catch(() => undefined);
          }
          end(CLOSE_AWAY);
        },
      });
      await untilOnline(computerId, ended.signal);
      if (readyState === CHANNEL_CLOSED) return;
      await request(
        computerId,
        { m: "conv.open", ch, conversationId: target.conversationId, since: opening.since, epoch: opening.epoch },
        OPEN_TIMEOUT_MS,
      );
      opened = true;
      if (readyState === CHANNEL_CLOSED) {
        void request(computerId, { m: "conv.close", ch }, 10_000).catch(() => undefined);
        return;
      }
      readyState = CHANNEL_OPEN;
      socket.onopen?.();
      for (const frame of early.splice(0)) {
        if (readyState !== CHANNEL_OPEN) break;
        socket.onmessage?.({ data: frame });
      }
    })().catch(() => {
      if (readyState === CHANNEL_CLOSED) return;
      socket.onerror?.();
      end(CLOSE_AWAY);
    });
    return socket;
  };

  const stoppedSend = (signal: AbortSignal | undefined) => {
    if (signal?.aborted) throw new Error("The send was stopped.");
  };

  const upload = async (computerId: string, file: ComputerTurnFile, signal?: AbortSignal): Promise<string> => {
    if (!options.readFile) throw new Error("This device can't send files.");
    const id = channelId();
    for (let offset = 0; ; ) {
      stoppedSend(signal);
      const chunk = await options.readFile(file.path, offset, P2P_FILE_CHUNK);
      stoppedSend(signal);
      const bytes = base64Bytes(chunk.data);
      const done = offset + bytes >= chunk.size;
      const result = await request<P2pFilePut>(computerId, {
        m: "file.put",
        upload: id,
        name: file.name,
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        offset,
        data: chunk.data,
        done,
      });
      offset += bytes;
      if ("path" in result) return result.path;
      if (bytes === 0) throw new Error("Upload stalled.");
    }
  };

  const waitStoreLoaded = (signal?: AbortSignal): Promise<void> => {
    if (disposed) {
      return Promise.reject(disposeReason === "swap" ? linkSwappedError() : new Error("The device link stopped."));
    }
    return new Promise<void>((done, fail) => {
      if (signal?.aborted) return fail(new Error("The send was stopped."));
      const onAbort = () => {
        cleanup();
        fail(new Error("The send was stopped."));
      };
      const onDispose = () => {
        cleanup();
        fail(disposeReason === "swap" ? linkSwappedError() : new Error("The device link stopped."));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        linkDisposed.signal.removeEventListener("abort", onDispose);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      linkDisposed.signal.addEventListener("abort", onDispose, { once: true });
      void store.loaded().then(
        () => {
          cleanup();
          if (disposed) fail(disposeReason === "swap" ? linkSwappedError() : new Error("The device link stopped."));
          else done();
        },
        (error) => {
          cleanup();
          fail(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  };

  const startTurn = async (
    conversationId: string,
    turn: ComputerTurn,
    signal?: AbortSignal,
    offered?: () => void,
  ): Promise<P2pTurnStarted> => {
    await waitStoreLoaded(signal);
    for (;;) {
      if (disposed) throw disposeReason === "swap" ? linkSwappedError() : new Error("The device link stopped.");
      const target = resolve(conversationId);
      if (!target) throw new Error(NOT_PAIRED);
      await untilOnline(target.computer.id, signal);
      activeWireTransfers += 1;
      try {
        stoppedSend(signal);
        // One file at a time: each streams from disk a chunk at a time, and several large videos
        // sent together would hold that many chunks and reads in flight at once.
        const attachments: { path: string; name: string; mimeType?: string }[] = [];
        for (const file of turn.files ?? []) {
          attachments.push({
            path: await upload(target.computer.id, file, signal),
            name: file.name,
            ...(file.mimeType ? { mimeType: file.mimeType } : {}),
          });
        }
        const { files: _files, ...fields } = turn;
        stoppedSend(signal);
        offered?.();
        return await request<P2pTurnStarted>(
          target.computer.id,
          { m: "turn.start", conversationId: target.conversationId, turn: { ...fields, ...(attachments.length ? { attachments } : {}) } },
          120_000,
        );
      } catch (error) {
        if (disposed || signal?.aborted || online(target.computer.id)) throw error;
      } finally {
        activeWireTransfers = Math.max(0, activeWireTransfers - 1);
      }
    }
  };

  const withdrawTurn = async (conversationId: string, clientMsgId: string, signal?: AbortSignal): Promise<P2pTurnWithdrawn> => {
    await waitStoreLoaded(signal);
    for (;;) {
      if (disposed) throw disposeReason === "swap" ? linkSwappedError() : new Error("The device link stopped.");
      const target = resolve(conversationId);
      if (!target) throw new Error("That computer isn't paired with this device anymore.");
      await untilOnline(target.computer.id, signal);
      activeWireTransfers += 1;
      try {
        stoppedSend(signal);
        return await request<P2pTurnWithdrawn>(
          target.computer.id,
          { m: "turn.withdraw", conversationId: target.conversationId, clientMsgId },
          60_000,
        );
      } catch (error) {
        if (disposed || signal?.aborted || online(target.computer.id)) throw error;
      } finally {
        activeWireTransfers = Math.max(0, activeWireTransfers - 1);
      }
    }
  };

  /**
   * The stop for a computer from before `turn.cancel`: sent on a stream of the chat of its own, whose
   * `conv.send` is answered once the computer ran the stop. A stop by message finds that message's
   * turn among the chat's newest records first; none there means it never started.
   */
  const legacyCancel = async (computerId: string, conversationId: string, stop: P2pTurnStop): Promise<void> => {
    const ch = channelId();
    let lookup: ((turnId: string | null) => void) | null = null;
    let headSeq: number | null = null;
    const found = new Promise<string | null>((done) => {
      lookup = done;
      setTimeout(() => done(null), LEGACY_LOOKUP_MS);
    });
    streams.set(streamKey(computerId, ch), {
      computerId,
      deliver(body) {
        if (body.t !== "conv" || !stop.clientMsgId) return;
        let frame: { type?: string; headSeq?: number } & Partial<JournalRecord>;
        try {
          frame = JSON.parse(body.frame) as typeof frame;
        } catch {
          return;
        }
        if (frame.type === "ready") {
          headSeq = typeof frame.headSeq === "number" ? frame.headSeq : null;
          if (headSeq !== null && headSeq < 0) lookup?.(null);
        } else if (frame.type === "record" && typeof frame.turnId === "string" && typeof frame.kind === "string") {
          if (isMessageRecordOf(frame as { kind: string; turnId: string }, stop.clientMsgId)) lookup?.(frame.turnId);
          else if (headSeq !== null && typeof frame.seq === "number" && frame.seq >= headSeq) lookup?.(null);
        }
      },
      drop: () => lookup?.(null),
    });
    try {
      await request(computerId, { m: "conv.open", ch, conversationId, since: null, epoch: null }, OPEN_TIMEOUT_MS);
      const turnId = stop.turnId ?? (await found);
      if (!turnId) return;
      await request(computerId, { m: "conv.send", ch, data: JSON.stringify({ type: "cancel", turnId }) }, 30_000);
    } finally {
      streams.delete(streamKey(computerId, ch));
      void request(computerId, { m: "conv.close", ch }, 10_000).catch(() => undefined);
    }
  };

  /**
   * Stops a turn in a computer's chat. A computer that is away gets the stop when it's back; it
   * settles only once the computer took it (or the computer is paired no more), and the computer
   * takes the same stop any number of times.
   */
  const cancelTurn = async (
    conversationId: string,
    stop: P2pTurnStop,
    signal?: AbortSignal,
  ): Promise<P2pTurnCanceled | { gone: true }> => {
    await Promise.race([
      store.loaded(),
      new Promise<void>((_done, fail) => {
        if (signal?.aborted) fail(new Error("Stopped."));
        signal?.addEventListener("abort", () => fail(new Error("Stopped.")), { once: true });
      }),
    ]);
    for (let attempt = 0; ; attempt += 1) {
      const target = resolve(conversationId);
      if (!target || gone(target.computer.id)) return { gone: true };
      const computerId = target.computer.id;
      try {
        await untilOnline(computerId, signal);
      } catch (error) {
        // Settled only when the computer is paired no more. A link that stopped or restarted for an
        // update (`P2P_LINK_SWAPPED`, which the host replays onto the next link) fails, so the saved
        // stop stays and goes again.
        if (signal?.aborted || disposed || !gone(computerId)) throw error;
        return { gone: true };
      }
      try {
        if (takesStops.has(computerId)) {
          await request(computerId, { m: "turn.cancel", conversationId: target.conversationId, ...stop }, 30_000);
        } else {
          await legacyCancel(computerId, target.conversationId, stop);
        }
        return { stopped: true };
      } catch (error) {
        if (signal?.aborted) throw error;
        // Answered with an error while still there: it's asked again a little later. A link that
        // dropped waits for the computer to be back instead.
        if (online(computerId)) await pause(Math.min(30_000, 1_000 * 2 ** attempt), signal);
      }
    }
  };

  const download = async (
    conversationId: string,
    path: string,
    write: (offset: number, data: string) => Promise<void>,
  ): Promise<{ size: number; mimeType?: string }> => {
    const target = resolve(conversationId);
    if (!target || !online(target.computer.id)) throw new Error("That computer is away.");
    for (let offset = 0; ; ) {
      const chunk = await request<P2pFileChunk>(target.computer.id, { m: "file.read", path, offset, length: P2P_FILE_CHUNK });
      await write(offset, chunk.data);
      const bytes = base64Bytes(chunk.data);
      offset += bytes;
      if (chunk.done) return { size: chunk.size, ...(chunk.mimeType ? { mimeType: chunk.mimeType } : {}) };
      if (bytes === 0) throw new Error("Download stalled.");
    }
  };

  const readDrive = async (
    computerId: string,
    path: string,
    offset: number,
    length = P2P_FILE_CHUNK,
    preview: PagePreviewShape | undefined,
    version: string,
  ): Promise<P2pFileChunk> => {
    if (!version) throw new Error("That file has no version to read it at. Update Stella on that computer.");
    if (!online(computerId)) throw new Error("That computer is away.");
    const chunk = await request<P2pFileChunk>(computerId, {
      m: "file.read",
      drive: path,
      ...(preview ? { preview } : {}),
      ...(version ? { version } : {}),
      offset,
      length: Math.min(length, P2P_FILE_CHUNK),
    });
    if (chunk.version === undefined) {
      throw new Error("That computer can't read one version of a file at a time. Update Stella on that computer.");
    }
    if (chunk.version !== version) throw new Error("That file changed on the computer while it was being read.");
    return chunk;
  };

  const helperFetch = async (conversationId: string, params: HelperFetchParams): Promise<HelperFetchResult> => {
    const target = resolve(conversationId);
    if (!target) throw new Error("That computer isn't paired with this device anymore.");
    if (!online(target.computer.id)) throw Object.assign(new Error("That computer is away."), { code: "device_offline" });
    return await request<HelperFetchResult>(target.computer.id, { m: "helper.fetch", params }, HELPER_FETCH_LIMITS.timeoutMs + 15_000);
  };

  const subscribeLive = (live: { computerId: string; id: string; view: string; args: unknown }) =>
    void request(live.computerId, { m: "live.sub", id: live.id, view: live.view, args: live.args }, 15_000).catch(() => undefined);

  const readableDriveUrl = (computerId: string, name: string, args: unknown, body: RpcResponse): RpcResponse => {
    if (!body.ok) return body;
    if (name === "drive.fileUrl" && options.driveUrl) {
      const file = body.value as DriveFileUrl;
      return { ok: true, value: { ...file, url: options.driveUrl(computerId, file) } };
    }
    if (name === "drive.pagePreview" && options.drivePreviewUrl) {
      const wanted = (args as { shape?: unknown } | null)?.shape;
      const shape = PAGE_PREVIEW_SHAPES.find((entry) => entry === wanted) ?? "card";
      const preview = body.value as DrivePagePreview;
      return { ok: true, value: { ...preview, url: options.drivePreviewUrl(computerId, preview, shape) } };
    }
    return body;
  };

  const ownerBackend = (computerId: string): BackendClient => {
    const known = owners.get(computerId);
    if (known) return known;
    const away = (): Response => rpcAnswer({ ok: false, error: { code: "UNAVAILABLE", message: "That computer is away.", retryable: true } });
    const liveTransport: BackendLiveTransport = {
      watch(view, args, handlers) {
        const id = channelId();
        const live = { computerId, id, view, args, handlers };
        lives.set(streamKey(computerId, id), live);
        if (online(computerId)) subscribeLive(live);
        return () => {
          if (!lives.delete(streamKey(computerId, id)) || !online(computerId)) return;
          void request(computerId, { m: "live.unsub", id }, 10_000).catch(() => undefined);
        };
      },
      reconnect() {
        if (!online(computerId)) return;
        for (const live of lives.values()) if (live.computerId === computerId) subscribeLive(live);
      },
      nudge: () => undefined,
    };
    const client = new BackendClient({
      baseUrl: `http://p2p-${peerTag(computerId)}.invalid`,
      getToken: async () => null,
      liveTransport,
      async fetch(input, init) {
        const at = input.indexOf(RPC_PATH_PREFIX);
        const name = at < 0 ? "" : decodeURIComponent(input.slice(at + RPC_PATH_PREFIX.length));
        if (!name) return new Response("Not found", { status: 404 });
        if (!online(computerId)) return away();
        const args = typeof init.body === "string" ? ((JSON.parse(init.body) as { args?: unknown }).args ?? {}) : {};
        const signal = init.signal;
        if (signal?.aborted) throw signal.reason ?? new Error("The call was stopped.");
        const answer = request<RpcResponse>(computerId, { m: "rpc", name, args }, 60_000)
          .then((body) => readableDriveUrl(computerId, name, args, body))
          .then(rpcAnswer, away);
        if (!signal) return await answer;
        return await new Promise<Response>((done, fail) => {
          const stop = () => fail(signal.reason ?? new Error("The call was stopped."));
          signal.addEventListener("abort", stop, { once: true });
          void answer.then((response) => {
            signal.removeEventListener("abort", stop);
            done(response);
          });
        });
      },
    });
    owners.set(computerId, client);
    return client;
  };

  const check = async (id: string) => {
    for (let attempt = 0; wasOnline.has(id) && !compatible.has(id); attempt += 1) {
      const target = computer(id);
      if (!target || target.update) return;
      try {
        await hello(target);
        return;
      } catch {
        await new Promise((done) => setTimeout(done, Math.min(30_000, 2_000 * 2 ** attempt)));
      }
    }
  };

  const wasOnline = new Set<string>();
  const stopStore = store.subscribe(() => {
    if (disposed) return;
    for (const known of store.get().computers) {
      const isOnline = known.link.state === "online";
      if (isOnline && !wasOnline.has(known.id)) {
        wasOnline.add(known.id);
        void check(known.id);
      } else if (!isOnline && wasOnline.has(known.id)) {
        wasOnline.delete(known.id);
        compatible.delete(known.id);
        takesStops.delete(known.id);
        // Updating restarts it: the next time it's back, it's asked again.
        store.setUpdate(known.id, null);
        for (const stream of [...streams.values()]) if (stream.computerId === known.id) stream.drop();
      }
    }
    settleUnpaired();
  });

  const stopTransport = transport.on((event) => {
    if (disposed || event.kind !== "event") return;
    const body = event.body as P2pEvent;
    if ((body?.t === "conv" || body?.t === "conv.closed") && typeof body.ch === "string") {
      streams.get(streamKey(event.from, body.ch))?.deliver(body);
    } else if (body?.t === "live" && typeof body.id === "string") {
      const live = lives.get(streamKey(event.from, body.id));
      const frame = body.frame as P2pLiveFrame | undefined;
      if (!live || !frame) return;
      if (frame.t === "value") live.handlers.onValue(frame.value);
      else if (frame.t === "error") live.handlers.onError(frame.error);
    }
  });

  const dispose = (opts: { reason?: "swap" | "stop" } = {}) => {
    if (disposed) return;
    disposed = true;
    disposeReason = opts.reason ?? "stop";
    try { stopStore(); } catch {}
    try { stopTransport(); } catch {}
    linkDisposed.abort(disposeReason);
    const notifyPeer = disposeReason === "swap";
    for (const stream of [...streams.values()]) {
      try { stream.drop(notifyPeer); } catch {}
    }
    streams.clear();
    const err = disposeReason === "swap" ? linkSwappedError() : new Error("The device link stopped.");
    for (const waiters of onlineWaiters.values()) {
      for (const waiter of [...waiters]) waiter.fail(err);
    }
    onlineWaiters.clear();
    for (const client of owners.values()) {
      try { client.dispose(); } catch {}
    }
    owners.clear();
    lives.clear();
    wasOnline.clear();
    compatible.clear();
  };

  return {
    store,
    remembered,
    online,
    untilOnline,
    hello,
    resolve,
    owns: (conversationId: string | null | undefined) => resolve(conversationId) !== null,
    away: (conversationId: string) => {
      const target = resolve(conversationId);
      return target !== null && !online(target.computer.id);
    },
    channel,
    startTurn,
    cancelTurn,
    withdrawTurn,
    download,
    readDrive,
    helperFetch,
    ownerBackend,
    activeWireTransferCount: () => activeWireTransfers,
    dispose,
    ownerFor(conversationId: string | null | undefined): { client: BackendClient; computerId: string; conversationId: string } | null {
      const target = resolve(conversationId);
      return target ? { client: ownerBackend(target.computer.id), computerId: target.computer.id, conversationId: target.conversationId } : null;
    },
    conversationFor: (computerId: string) => {
      const id = chats.get(computerId);
      return id ? remoteConversationId(computerId, id) : null;
    },
    async forget(computerId: string) {
      owners.get(computerId)?.dispose();
      owners.delete(computerId);
      for (const [liveKey, live] of [...lives]) if (live.computerId === computerId) lives.delete(liveKey);
      await remembered;
      if (!chats.delete(computerId)) return;
      options.remembered.save(Object.fromEntries(chats));
    },
  };
}

export type ComputerLink = ReturnType<typeof createComputerLink>;

type LiveHandlers = Parameters<BackendLiveTransport["watch"]>[2];

const rpcAnswer = (body: RpcResponse): Response =>
  new Response(JSON.stringify(body), {
    status: body.ok ? 200 : rpcErrorStatus(body.error.code),
    headers: { "content-type": "application/json" },
  });

const base64Bytes = (data: string): number => {
  if (!data) return 0;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length * 3) / 4 - padding;
};
