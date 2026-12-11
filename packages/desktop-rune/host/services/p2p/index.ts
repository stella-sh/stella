// The device link in the windowed app: this computer serves the devices paired to it, reaches the
// computers it paired to, and the UI gets both through `stella.host.p2p`. The link stays off at
// launch until there is something to serve or reach (a paired peer, a pairing the person starts, or
// local-network discovery turned on in Settings), so a plain launch never touches the network.

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PiChatEventsPayload, PiChatRequest, PiJournalRequest } from "@stella/contracts/pi-chat";
import { P2P_FILE_CHUNK, parseRemoteConversationId, peerTag, type P2pApi, type P2pDevice, type P2pFileChunk, type P2pPairing, type P2pPairResult, type P2pPeers, type P2pShortCode, type P2pStatus } from "@stella/contracts/p2p";
import { createComputerLink, createPeerStore, type ComputerLink, type PeerStore } from "@stella/contracts/p2p-device";
import { mainContext } from "../main-context";
import { connectedRunner } from "../stella-runner";
import type { DesktopApi } from "../desktop-api";
import { serveDevices } from "./computer";
import { addLocalOwnerRoute, localDriveFile, localOwnerApi, localOwnerBaseUrl } from "../local-owner";
import { bulkCarried, bulkLinkReason, bulkMissed, bulkStream, bulkToFile, isBulkMiss, openBulk, type BulkTicket } from "./bulk";
import { linkDrive } from "./link-drive";
import { activateFastLink, computerName, disposeFastLink, engineTransport, hasPairedPeers, linkStarted, localNetworkSetting, p2pDataDir, saveLocalNetworkSetting, startLink } from "./link";
import { createConfirmStore, createNearbyStore } from "./nearby";

const services = () => mainContext()?.services ?? {};

const runHere = async (request: PiChatRequest | PiJournalRequest) => {
  const timeoutMs = request.op === "submit" ||
    request.op === "journal.turn" ||
    request.op === "journal.head" ||
    request.op === "journal.withdraw"
      ? 30_000
      : 5_000;
  return await (await connectedRunner(timeoutMs)).piChat(request);
};

let store: PeerStore | null = null;
let chats: ComputerLink | null = null;
let nearby: ReturnType<typeof createNearbyStore> | null = null;
let confirms: ReturnType<typeof createConfirmStore> | null = null;
let stopServeDevices: (() => void) | null = null;
let stopTransportEvents: (() => void) | null = null;
const pairedListeners = new Set<(device: P2pDevice) => void>();
const acceptedListeners = new Set<(device: P2pDevice) => void>();
/** The last pairing dialog's owner: each new one is newer, across restarts of this process too. */
let lastPairingOwner = 0;
const shortEndedListeners = new Set<(reason: string) => void>();
const nearbyEndedListeners = new Set<(id: string, reason: string) => void>();
const localListeners = new Set<() => void>();
let localNetwork = false;

const readJson = (path: string): Record<string, string> => {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
};

const LOCAL_READ_IDLE_MS = 5_000;
const MAX_LOCAL_READ_HANDLES = 4;
const LOCAL_COPY_CONCURRENCY = 4;

type LocalReadEntry = { path: string; fh: FileHandle; size: number; refs: number; closing: boolean; closed: boolean; timer: ReturnType<typeof setTimeout> };
const localReadHandles = new Map<string, LocalReadEntry>();

const writeAllAt = async (fh: FileHandle, data: Uint8Array, offset: number): Promise<void> => {
  let written = 0;
  while (written < data.length) {
    const { bytesWritten } = await fh.write(data, written, data.length - written, offset + written);
    if (bytesWritten <= 0) throw new Error("Short write to local cache file.");
    written += bytesWritten;
  }
};

const closeLocalRead = (entry: LocalReadEntry) => {
  clearTimeout(entry.timer);
  if (localReadHandles.get(entry.path) === entry) localReadHandles.delete(entry.path);
  entry.closing = true;
  if (entry.refs === 0 && !entry.closed) {
    entry.closed = true;
    void entry.fh.close().catch(() => undefined);
  }
};

const closeAllLocalReads = () => {
  for (const entry of [...localReadHandles.values()]) closeLocalRead(entry);
};

const readLocalChunk = async (path: string, offset: number, length: number) => {
  let entry = localReadHandles.get(path);
  if (entry && !entry.closing) {
    localReadHandles.delete(path);
    localReadHandles.set(path, entry);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => closeLocalRead(entry!), LOCAL_READ_IDLE_MS);
    if (typeof entry.timer.unref === "function") entry.timer.unref();
    entry.refs += 1;
  } else {
    const fh = await open(path, "r");
    let size: number;
    try {
      size = (await fh.stat()).size;
    } catch (error) {
      await fh.close().catch(() => undefined);
      throw error;
    }
    while (localReadHandles.size >= MAX_LOCAL_READ_HANDLES) {
      const oldest = localReadHandles.values().next().value;
      if (!oldest) break;
      closeLocalRead(oldest);
    }
    entry = {
      path,
      fh,
      size,
      refs: 1,
      closing: false,
      closed: false,
      timer: setTimeout(() => closeLocalRead(entry!), LOCAL_READ_IDLE_MS),
    };
    if (typeof entry.timer.unref === "function") entry.timer.unref();
    localReadHandles.set(path, entry);
  }
  let done = false;
  try {
    const toRead = Math.max(0, Math.min(length, entry.size - offset));
    const chunk = Buffer.allocUnsafe(toRead);
    const { bytesRead } = toRead > 0 ? await entry.fh.read(chunk, 0, toRead, offset) : { bytesRead: 0 };
    done = offset + bytesRead >= entry.size;
    return { data: chunk.subarray(0, bytesRead).toString("base64"), size: entry.size };
  } finally {
    entry.refs = Math.max(0, entry.refs - 1);
    if (done || entry.closing) closeLocalRead(entry);
  }
};

/** Drive tickets (`file.open`) by computer, path and version, while a player's ranges keep coming. */
const driveTickets = new Map<string, { ticket: BulkTicket; at: number }>();
const DRIVE_TICKET_REUSE_MS = 60_000;

/** Local copies of files on paired computers, by computer, path and the file's revision there (size and change time). */
const copies = new Map<string, Promise<string | null>>();
/** The newest copy made of each computer's path, shown while that computer is offline. */
const lastCopies = new Map<string, Promise<string | null>>();

const localCopy = async (link: ComputerLink, conversationId: string, path: string): Promise<string | null> => {
  const target = link.resolve(conversationId);
  if (!target) return null;
  const computerId = target.computer.id;
  const pathKey = `${computerId}\0${path}`;
  if (!link.online(computerId)) return (await lastCopies.get(pathKey)) ?? null;
  // The file can change at the same path, so a copy is reused only for the revision the computer has now.
  let probe: P2pFileChunk;
  try {
    probe = await engineTransport.command<P2pFileChunk>("request", {
      id: computerId,
      body: { m: "file.read", path, offset: 0, length: 1 },
      timeoutMs: 60_000,
    });
  } catch {
    return null;
  }
  const revision = `${probe.size}\0${probe.mtimeMs ?? ""}`;
  const sameRevision = (chunk: P2pFileChunk) => chunk.size === probe.size && chunk.mtimeMs === probe.mtimeMs;
  const key = `${pathKey}\0${revision}`;
  const known = copies.get(key);
  if (known) return await known;
  const work = (async () => {
    const dir = join(p2pDataDir(), "cache", peerTag(computerId));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const pathTag = createHash("sha256").update(path).digest("hex").slice(0, 12);
    const name = `${pathTag}-${createHash("sha256").update(revision).digest("hex").slice(0, 8)}-${basename(path).replace(/[^\w.-]+/g, "_").slice(-80)}`;
    const copy = join(dir, name);
    // A newer revision's copy replaces the older ones of the same path, so edits don't pile up on disk.
    const finished = async () => {
      for (const entry of await readdir(dir).catch(() => [] as string[])) {
        if (entry !== name && entry.startsWith(`${pathTag}-`) && !entry.endsWith(".part") && !entry.endsWith(".bulk")) {
          await rm(join(dir, entry), { force: true }).catch(() => undefined);
        }
      }
      for (const other of copies.keys()) {
        if (other !== key && other.startsWith(`${pathKey}\0`)) copies.delete(other);
      }
      return copy;
    };
    if (await stat(copy).then((s) => s.isFile(), () => false)) return copy;
    const partial = `${copy}.${process.pid}.${randomUUID()}.part`;
    // Raw over `stella/bulk/1` when the link is direct and both sides speak it; else (or when that
    // breaks off) the chunked reads below, from the start.
    const linkReason = bulkLinkReason(store?.get().computers.find((c) => c.id === computerId));
    if (linkReason) bulkMissed(computerId, "copy", linkReason);
    else {
      const ticket = await openBulk(computerId, { path });
      if (isBulkMiss(ticket)) bulkMissed(computerId, "copy", ticket);
      else {
        // A path of its own: a bulk read the engine is still finishing after this side gave up on
        // it can never write into the chunked attempt's file.
        const bulkPartial = `${partial}.bulk`;
        try {
          await bulkToFile(computerId, ticket, bulkPartial);
          await rename(bulkPartial, copy);
          bulkCarried(computerId, "copy");
          return await finished();
        } catch (error) {
          bulkMissed(computerId, "copy", { code: "fetch-failed", detail: `bulk.fetch failed (${error instanceof Error ? error.message : String(error)}); copying in chunks from the start` });
          await rm(bulkPartial, { force: true }).catch(() => undefined);
        }
      }
    }
    const file = await open(partial, "w", 0o600);
    const readChunk = (offset: number, length = P2P_FILE_CHUNK) =>
      engineTransport.command<P2pFileChunk>("request", {
        id: computerId,
        body: { m: "file.read", path, offset, length },
        timeoutMs: 60_000,
      });
    try {
      const first = await readChunk(0, P2P_FILE_CHUNK);
      if (!sameRevision(first)) throw new Error("That file changed on the computer while it was being read.");
      const firstBytes = Buffer.from(first.data, "base64");
      const totalSize = first.size;
      if (firstBytes.length > 0) await writeAllAt(file, firstBytes, 0);
      if (first.done) {
        if (firstBytes.length < totalSize) throw new Error("Download ended before the file finished.");
      } else {
        if (firstBytes.length === 0) throw new Error("Download stalled.");
        let nextOffset = firstBytes.length;
        const progress: { shortReadAt: number | null } = { shortReadAt: null };
        const worker = async () => {
          while (progress.shortReadAt === null && nextOffset < totalSize) {
            const reqOffset = nextOffset;
            const reqLen = Math.min(P2P_FILE_CHUNK, totalSize - reqOffset);
            nextOffset += reqLen;
            const chunk = await readChunk(reqOffset, reqLen);
            if (!sameRevision(chunk)) throw new Error("That file changed on the computer while it was being read.");
            const bytes = Buffer.from(chunk.data, "base64");
            if (bytes.length === 0) throw new Error("Download stalled.");
            const toWrite = bytes.subarray(0, reqLen);
            await writeAllAt(file, toWrite, reqOffset);
            if (toWrite.length < reqLen) {
              if (chunk.done && reqOffset + toWrite.length < totalSize) {
                throw new Error("Download ended before the file finished.");
              }
              const at = reqOffset + toWrite.length;
              progress.shortReadAt = progress.shortReadAt === null ? at : Math.min(progress.shortReadAt, at);
              return;
            }
          }
        };
        const remainingChunks = Math.ceil(Math.max(0, totalSize - firstBytes.length) / P2P_FILE_CHUNK);
        const workers = Math.min(LOCAL_COPY_CONCURRENCY, Math.max(1, remainingChunks));
        await Promise.all(Array.from({ length: workers }, () => worker()));
        // If any peer returned short chunks, finish cleanly from the earliest short offset sequentially.
        if (progress.shortReadAt !== null) {
          let offset = progress.shortReadAt;
          while (offset < totalSize) {
            const reqLen = Math.min(P2P_FILE_CHUNK, totalSize - offset);
            const chunk = await readChunk(offset, reqLen);
            if (!sameRevision(chunk)) throw new Error("That file changed on the computer while it was being read.");
            const bytes = Buffer.from(chunk.data, "base64");
            if (bytes.length === 0) throw new Error("Download stalled.");
            const toWrite = bytes.subarray(0, reqLen);
            await writeAllAt(file, toWrite, offset);
            offset += toWrite.length;
            if (chunk.done && offset < totalSize) {
              throw new Error("Download ended before the file finished.");
            }
          }
        }
      }
    } catch (error) {
      await file.close().catch(() => undefined);
      await rm(partial, { force: true }).catch(() => undefined);
      throw error;
    }
    await file.close();
    await rename(partial, copy);
    return await finished();
  })().catch(() => {
    copies.delete(key);
    return null;
  });
  copies.set(key, work);
  const copied = await work;
  if (copied !== null) lastCopies.set(pathKey, work);
  return copied;
};

/** Starts the link: this computer serves the devices paired to it and reaches the computers it paired to. */
export function startP2p(api: DesktopApi): void {
  if (store) return;
  activateFastLink();
  const transport = engineTransport;
  store = createPeerStore(transport);
  const chatsFile = join(p2pDataDir(), "chats.json");
  const drives = linkDrive(
    localOwnerBaseUrl,
    (computerId, path, offset, length, preview, version) => chats!.readDrive(computerId, path, offset, length, preview, version),
    async (computerId, path, version, size, start, end, warmOnly) => {
      // Where this answers null the chunked reads take over, so each reason is logged there (a
      // short range with no ticket open yet is not one: by design it goes as one request).
      try {
        const linkReason = bulkLinkReason(store?.get().computers.find((c) => c.id === computerId));
        if (linkReason) {
          bulkMissed(computerId, "Drive read", linkReason);
          return null;
        }
        // A player's range requests reuse one ticket (the computer keeps it while it is used).
        const key = `${computerId}\0${path}\0${version}`;
        const known = driveTickets.get(key);
        if (known && Date.now() - known.at < DRIVE_TICKET_REUSE_MS) {
          const stream = await bulkStream(computerId, known.ticket, start, end);
          if (!isBulkMiss(stream)) return stream;
          // Only a ticket the computer let go of gets a fresh one below (whose failure is then the
          // fallback); anything else on this side would fail a fresh ticket the same way.
          if (stream.code !== "refused" && stream.code !== "size") {
            bulkMissed(computerId, "Drive read", stream);
            return null;
          }
          driveTickets.delete(key);
        }
        if (warmOnly) return null;
        const ticket = await openBulk(computerId, { drive: path, version });
        if (isBulkMiss(ticket)) {
          bulkMissed(computerId, "Drive read", ticket);
          return null;
        }
        if (ticket.size !== size) {
          bulkMissed(computerId, "Drive read", { code: "size", detail: `the computer's file is ${ticket.size} bytes, not the ${size} its URL named` });
          return null;
        }
        driveTickets.delete(key);
        driveTickets.set(key, { ticket, at: Date.now() });
        while (driveTickets.size > 32) driveTickets.delete(driveTickets.keys().next().value!);
        const stream = await bulkStream(computerId, ticket, start, end);
        if (!isBulkMiss(stream)) return stream;
        bulkMissed(computerId, "Drive read", stream);
        return null;
      } catch (error) {
        bulkMissed(computerId, "Drive read", { code: "error", detail: `bulk failed unexpectedly (${error instanceof Error ? error.message : String(error)})` });
        return null;
      }
    },
  );  addLocalOwnerRoute(drives.handle);
  chats = createComputerLink(transport, store, {
    remembered: {
      load: () => readJson(chatsFile),
      save(saved) {
        try {
          mkdirSync(p2pDataDir(), { recursive: true, mode: 0o700 });
          writeFileSync(chatsFile, JSON.stringify(saved, null, 2), { mode: 0o600 });
        } catch {}
      },
    },
    readFile: readLocalChunk,
    driveUrl: drives.url,
    drivePreviewUrl: drives.previewUrl,
  });
  nearby = createNearbyStore(transport);
  confirms = createConfirmStore(transport);

  stopServeDevices = serveDevices(transport, {
    name: computerName,
    platform: process.platform,
    piChat: runHere,
    onPiChatEvents: (listener) => api.piChat.onEvents(listener as (payload: PiChatEventsPayload) => void),
    onRuntimeReady: (listener) => {
      let ready = true;
      return api.agent.onAvailability((snapshot) => {
        const now = Boolean(snapshot.connected && snapshot.ready);
        if (now && !ready) listener();
        ready = now;
      });
    },
    conversationId: async () => {
      const history = services().localChatHistoryService as { getOrCreateDefaultConversationId(): string | Promise<string> } | undefined;
      return history ? await history.getOrCreateDefaultConversationId() : null;
    },
    // From the stored session, not a token fetch: one that fails (offline, an expired session) mustn't
    // open this computer's signed-out store to devices.
    signedIn: () => {
      const auth = services().authService as { hasStoredAccount(): boolean } | undefined;
      return auth ? auth.hasStoredAccount() : true;
    },
    onAccountChange: (listener) => {
      const auth = services().authService as { onAccountChange(listener: () => void): () => void } | undefined;
      return auth?.onAccountChange(listener) ?? (() => undefined);
    },
    inboxDir: join(p2pDataDir(), "inbox"),
    stagingDir: join(p2pDataDir(), "incoming"),
    ledgerFile: join(p2pDataDir(), "inbox-owed.json"),
    owner: { ...localOwnerApi(), driveFile: localDriveFile },
  });

  stopTransportEvents = transport.on((event) => {
    if (event.kind === "device" && event.state === "paired" && event.device) {
      const device = { ...event.device, connected: false };
      for (const listener of pairedListeners) listener(device);
    } else if (event.kind === "device" && event.state === "accepted" && event.device) {
      const device = { ...event.device, connected: false };
      for (const listener of acceptedListeners) listener(device);
    } else if (event.kind === "pairing" && event.state === "short_ended") {
      for (const listener of shortEndedListeners) listener(event.reason);
    } else if (event.kind === "nearby" && event.state === "ended" && event.reason !== "paired") {
      for (const listener of nearbyEndedListeners) listener(event.id, event.reason);
    }
  });

  localNetwork = localNetworkSetting();
  if (localNetwork || hasPairedPeers()) {
    void startLink()
      .then(() => store!.refresh())
      .then(() => {
        for (const computer of store!.get().computers) void transport.command("computer.connect", { id: computer.id }).catch(() => undefined);
      })
      .catch((error: unknown) => console.error("[p2p] the device link didn't start:", error));
  } else {
    store.noneToLoad();
  }
}

/** Whether any non-transferable paired-computer wire transfer (upload or turn RPC) is currently in flight. */
export function hasActiveWireSends(): boolean {
  return (chats?.activeWireTransferCount() ?? 0) > 0;
}

/** Releases all P2P listeners, streams, and waiters cleanly before a host swap. */
export function stopP2p(): void {
  try { chats?.dispose({ reason: "swap" }); } catch {}
  try { store?.dispose(); } catch {}
  try { nearby?.dispose(); } catch {}
  try { confirms?.dispose(); } catch {}
  try { stopServeDevices?.(); } catch {}
  stopServeDevices = null;
  try { stopTransportEvents?.(); } catch {}
  stopTransportEvents = null;
  closeAllLocalReads();
  disposeFastLink();
  pairedListeners.clear();
  acceptedListeners.clear();
  shortEndedListeners.clear();
  nearbyEndedListeners.clear();
  localListeners.clear();
  copies.clear();
  lastCopies.clear();
  driveTickets.clear();
  store = null;
  chats = null;
  nearby = null;
  confirms = null;
}

const waitFor = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<null>((done) => setTimeout(() => done(null), ms))]);

const NO_PEERS: P2pPeers = { devices: [], computers: [] };

const listen = <A extends unknown[]>(set: Set<(...args: A) => void>, listener: (...args: A) => void) => {
  set.add(listener);
  return () => void set.delete(listener);
};

/** The person typed a short code (`K7M-Q2X-49P`, any case, dashes optional) rather than a full one. */
const isShortCode = (code: string) => /^[0-9a-z]{9}$/i.test(code.trim().replace(/[\s-]/g, ""));

export function p2pApi(): P2pApi {
  const live = () => {
    if (!store || !chats) throw new Error("The device link isn't running.");
    return { store, chats };
  };
  const finishPairing = async (id: string): Promise<P2pPairResult> => {
    const { store, chats } = live();
    await store.refresh();
    await waitFor(chats.untilOnline(id), 15_000);
    const computer = store.get().computers.find((c) => c.id === id);
    if (!computer) throw new Error("Pairing didn't finish.");
    const hello = await chats.hello(computer).catch(() => null);
    return { computer, conversationId: hello?.conversationId ? chats.conversationFor(computer.id) : null };
  };
  return {
    status: () => engineTransport.command<P2pStatus>("status"),
    peers: () => store?.get() ?? NO_PEERS,
    subscribe: (listener) => store?.subscribe(listener) ?? (() => {}),
    createPairing: (owner) => engineTransport.command<P2pPairing>("pairing.create", owner === undefined ? {} : { owner }),
    cancelPairing: (owner) => engineTransport.command<void>("pairing.cancel", owner === undefined ? {} : { owner }),
    pairingOwner: () => (lastPairingOwner = Math.max(Date.now(), lastPairingOwner + 1)),
    onAccepted: (listener) => listen(acceptedListeners, listener),
    onPaired(listener) {
      pairedListeners.add(listener);
      return () => pairedListeners.delete(listener);
    },
    // The engine writes the list without the device before it lets go of it: a failed write
    // throws here (the device stays paired, and trying again writes it again).
    revokeDevice: async (id) => {
      try {
        await engineTransport.command("device.revoke", { id });
      } finally {
        await store?.refresh();
      }
    },
    createShortCode: (owner) => engineTransport.command<P2pShortCode>("pairing.short", owner === undefined ? {} : { owner }),
    onShortCodeEnded: (listener) => listen(shortEndedListeners, listener),
    async pair(code) {
      const short = isShortCode(code);
      const paired = await engineTransport.command<{ id: string }>(short ? "pair.short" : "pair", { code: code.trim() });
      return await finishPairing(paired.id);
    },
    localNetwork: () => localNetwork,
    subscribeLocalNetwork: (listener) => listen(localListeners, listener),
    async setLocalNetwork(on) {
      if (on === localNetwork) return;
      saveLocalNetworkSetting(on);
      localNetwork = on;
      for (const listener of localListeners) listener();
      // Turning it on starts the link if it wasn't running (it reads the setting); off only has
      // something to stop when the link runs.
      if (on || linkStarted()) await engineTransport.command("local.set", { on }).catch((error: unknown) => console.error("[p2p] local network:", error));
    },
    nearby: () => nearby?.get() ?? [],
    watchNearby: (listener) => nearby?.watch(listener) ?? (() => {}),
    askNearby: async (id) => {
      await engineTransport.command("pair.nearby", { id });
    },
    async confirmNearby(id, digits) {
      const paired = await engineTransport.command<{ id: string }>("pair.nearby.confirm", { id, code: digits });
      return await finishPairing(paired.id);
    },
    cancelNearby(id) {
      void engineTransport.command("pair.nearby.cancel", { id }).catch(() => undefined);
    },
    onNearbyEnded: (listener) => listen(nearbyEndedListeners, listener),
    confirming: () => confirms?.get() ?? null,
    subscribeConfirming: (listener) => confirms?.subscribe(listener) ?? (() => {}),
    allowNearby: async (request) => {
      await engineTransport.command("pairing.allow", { request });
    },
    denyNearby: async (request) => {
      await engineTransport.command("pairing.deny", { request });
    },
    async forgetComputer(id) {
      const { store, chats } = live();
      try {
        // Throws when the list without it couldn't be written: it stays paired, here and on disk.
        await engineTransport.command("computer.forget", { id });
        await chats.forget(id);
      } finally {
        await store.refresh();
      }
    },
    async conversationFor(computerId) {
      const { store, chats } = live();
      const known = chats.conversationFor(computerId);
      if (known) return known;
      const computer = store.get().computers.find((c) => c.id === computerId);
      if (computer?.link.state === "online") await chats.hello(computer).catch(() => null);
      return chats.conversationFor(computerId);
    },
    computerForConversation(conversationId) {
      const parsed = parseRemoteConversationId(conversationId);
      return parsed ? (store?.get().computers.find((c) => peerTag(c.id) === parsed.tag) ?? null) : null;
    },
    conversations: {
      owns: (conversationId) => chats?.owns(conversationId) ?? false,
      channel: (conversationId) => live().chats.channel(conversationId),
      startTurn: (conversationId, turn, signal, onOffer) => live().chats.startTurn(conversationId, turn, signal, onOffer),
      withdrawTurn: (conversationId, clientMsgId, signal) => live().chats.withdrawTurn(conversationId, clientMsgId, signal),
      localCopy: (conversationId, path) => (chats ? localCopy(chats, conversationId, path) : Promise.resolve(null)),
      owner: (conversationId) => chats?.ownerFor(conversationId) ?? null,
      away: (conversationId) => chats?.away(conversationId) ?? false,
    },
    retry(computerId) {
      void engineTransport.command("computer.retry", computerId ? { id: computerId } : {}).catch(() => undefined);
    },
  };
}
