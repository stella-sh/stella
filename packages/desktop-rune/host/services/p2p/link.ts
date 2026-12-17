import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { P2pNodeEvent, P2pStatus, P2pTransport } from "@stella/contracts/p2p";
import { onEngineEvent, request } from "../../bridge";
import { pickRelay, relayUrl, STELLA_RELAYS, useRelayRoom } from "./relay";

export const p2pDataDir = () => join(process.env.STELLA_DATA_DIR || join(homedir(), ".stella"), "p2p");

export const computerName = () => {
  const name = (process.env.STELLA_P2P_NAME || hostname().replace(/\.local$/i, "")).trim();
  return name || "Computer";
};

const readJson = (path: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const settingsPath = () => join(p2pDataDir(), "settings.json");

export const localNetworkSetting = (): boolean => readJson(settingsPath())?.localNetwork === true;

export const saveLocalNetworkSetting = (on: boolean) => {
  mkdirSync(p2pDataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(settingsPath(), `${JSON.stringify({ ...readJson(settingsPath()), localNetwork: on }, null, 2)}\n`, { mode: 0o600 });
};

/** This computer's room on the Cloudflare relay: made once, and kept so paired phones find it again. */
const relayRoom = (): string => {
  const known = readJson(settingsPath())?.relayRoom;
  if (typeof known === "string" && /^[a-z0-9]{20,64}$/.test(known)) {
    useRelayRoom(known);
    return known;
  }
  const room = randomBytes(16).toString("hex");
  useRelayRoom(room);
  mkdirSync(p2pDataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(settingsPath(), `${JSON.stringify({ ...readJson(settingsPath()), relayRoom: room }, null, 2)}\n`, { mode: 0o600 });
  return room;
};

export const hasPairedPeers = (): boolean => {
  const path = join(p2pDataDir(), "peers.json");
  if (!existsSync(path)) return false;
  const peers = readJson(path);
  const count = (key: string) => (Array.isArray(peers?.[key]) ? (peers[key] as unknown[]).length : 0);
  return count("devices") + count("computers") > 0;
};

type FastPending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Listener = (event: P2pNodeEvent) => void;

const MAX_FAST_FRAME = 64 * 1024 * 1024;
const IPC_FILE = ".ipc.json";

let started: Promise<P2pStatus> | null = null;
let linkReady = false;
let retired = false;
let linkEpoch = 0;

let relay: string | null = null;

// The engine numbers peer changes from zero each time the link starts; the peer store needs one order
// across a relay move, so every number is raised past the last one seen before it.
let revBase = 0;
let revTop = 0;
const ordered = <T>(value: T): T => {
  const rev = (value as { rev?: unknown } | null)?.rev;
  if (typeof rev !== "number") return value;
  const raised = revBase + rev;
  revTop = Math.max(revTop, raised);
  return { ...value, rev: raised };
};

const eventListeners = new Set<Listener>();
let stopEngineEvents: (() => void) | null = null;

const dispatchNodeEvent = (event: P2pNodeEvent) => {
  if (retired || eventListeners.size === 0) return;
  if (eventListeners.size === 1) {
    const only = eventListeners.values().next().value!;
    try { only(event); } catch {}
    return;
  }
  for (const listener of [...eventListeners]) {
    try { listener(event); } catch {}
  }
};

const ensureEngineEventPump = () => {
  if (stopEngineEvents || retired) return;
  stopEngineEvents = onEngineEvent("p2p", (raw) => {
    const { t: _t, ...event } = raw;
    dispatchNodeEvent(ordered(event as P2pNodeEvent));
  });
};

// Direct authenticated loopback TCP channel to engine/src/p2p.rs for commands & replies.
// Credentials live in an owner-only (0600) file inside p2pDataDir (never in generic engine replies).
// Events always stay on the single FIFO fd5 stream (`to_host::push`), avoiding handoff reordering/loss.
// The channel says it is the host's (`role: "host"`), so the engine keeps it a place that side
// clients (probes, harnesses) can neither take nor fill. When it drops anyway (an engine hiccup;
// engines before `ready {clients}` also close it for any second client) commands go over stdio
// meanwhile, and it reopens with backoff: slower on such an engine, so that whatever took the
// socket over gets to finish before the host takes it back.
let fastSocket: Socket | null = null;
let fastReady = false;
let bulkSocket: { port: number; token: string } | null = null;
let fastDownReason = "the engine's device link socket hasn't answered yet";
const FAST_RETRY_MIN_MS = 100;
const FAST_RETRY_MAX_MS = 10_000;
const LEGACY_RETRY_MIN_MS = 5_000;
const LEGACY_RETRY_MAX_MS = 60_000;
let fastSideClients = true;
const FAST_STABLE_MS = 30_000;
let fastRetryMs = FAST_RETRY_MIN_MS;
let fastRetryTimer: ReturnType<typeof setTimeout> | null = null;
let fastUpSince = 0;
let fastDropLogged = false;
let fastNextRid = 1;
const fastPending = new Map<number, FastPending>();

const encodeFastFrame = (payload: unknown): Buffer => {
  const json = JSON.stringify(payload);
  const byteLen = Buffer.byteLength(json, "utf8");
  const frame = Buffer.allocUnsafe(4 + byteLen);
  frame.writeUInt32BE(byteLen, 0);
  frame.write(json, 4, byteLen, "utf8");
  return frame;
};

const rejectAllFastPending = (message: string) => {
  if (fastPending.size === 0) return;
  const err = new Error(message);
  for (const entry of fastPending.values()) entry.reject(err);
  fastPending.clear();
};

const readIpcCredentials = (): { port: number; token: string } | null => {
  const parsed = readJson(join(p2pDataDir(), IPC_FILE));
  if (!parsed) return null;
  const port = parsed.port;
  const token = parsed.token;
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (typeof token !== "string" || token.length < 32) return null;
  return { port, token };
};

const openFastChannel = (port: number, token: string, epoch: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    if (retired || epoch !== linkEpoch) return resolve(false);
    disposeFastSocket("The device link reconnected.");
    const sock = connect({ host: "127.0.0.1", port });
    sock.setNoDelay(true);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      sock.destroy();
      finish(false);
    }, 2_000);
    if (typeof timer.unref === "function") timer.unref();

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let readied = false;

    const handleFrame = (buf: Buffer) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.t === "ready") {
        if (fastSocket === sock && !retired && epoch === linkEpoch) {
          fastReady = true;
          readied = true;
          bulkSocket = msg.bulk === 1 ? { port, token } : null;
          fastSideClients = typeof msg.clients === "number";
          if (msg.bulk !== 1) fastDownReason = "this engine predates stella/bulk/1";
          fastUpSince = Date.now();
          finish(true);
        } else {
          sock.destroy();
          finish(false);
        }
        return;
      }
      if (msg.t === "refused") {
        fastDownReason = `the engine refused the channel (${typeof msg.error === "string" ? msg.error : "no reason given"})`;
        sock.destroy();
        finish(false);
        return;
      }
      if (msg.t === "reply" && typeof msg.rid === "number") {
        const entry = fastPending.get(msg.rid);
        if (!entry) return;
        fastPending.delete(msg.rid);
        if (msg.ok) entry.resolve(msg.value);
        else entry.reject(new Error(typeof msg.error === "string" ? msg.error : "engine p2p command failed"));
      }
    };

    const drain = () => {
      while (totalBytes >= 4) {
        let frameLen: number;
        const head = chunks[0]!;
        if (head.length >= 4) {
          frameLen = head.readUInt32BE(0);
        } else {
          const merged = Buffer.concat(chunks, totalBytes);
          chunks.length = 0;
          chunks.push(merged);
          frameLen = merged.readUInt32BE(0);
        }
        if (frameLen > MAX_FAST_FRAME) {
          sock.destroy();
          return;
        }
        const need = 4 + frameLen;
        if (totalBytes < need) return;

        let frameBuf: Buffer;
        if (chunks[0]!.length >= need) {
          const first = chunks[0]!;
          frameBuf = first.subarray(4, need);
          if (first.length === need) chunks.shift();
          else chunks[0] = first.subarray(need);
        } else {
          const merged = Buffer.concat(chunks, totalBytes);
          frameBuf = merged.subarray(4, need);
          chunks.length = 0;
          if (merged.length > need) chunks.push(merged.subarray(need));
        }
        totalBytes -= need;
        handleFrame(frameBuf);
      }
    };

    fastSocket = sock;
    sock.on("connect", () => {
      if (retired || epoch !== linkEpoch) {
        sock.destroy();
        finish(false);
        return;
      }
      sock.write(encodeFastFrame({ token, role: "host" }));
    });
    sock.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      totalBytes += chunk.length;
      drain();
    });
    const onDown = (error?: Error) => {
      if (fastSocket === sock) {
        fastSocket = null;
        fastReady = false;
        rejectAllFastPending("The device link channel closed.");
        if (readied && !retired && epoch === linkEpoch) {
          fastDownReason = "the engine's command channel dropped (reopening)";
          if (Date.now() - fastUpSince >= FAST_STABLE_MS) fastRetryMs = fastSideClients ? FAST_RETRY_MIN_MS : LEGACY_RETRY_MIN_MS;
          if (!fastDropLogged) {
            fastDropLogged = true;
            console.warn(`[p2p] the engine's command channel closed${error ? ` (${error.message})` : ""}; reopening it, commands use stdio meanwhile`);
          }
          scheduleFastReconnect(epoch);
        }
      }
      if (!readied && error) fastDownReason = `the engine's device link socket didn't answer (${error.message})`;
      finish(false);
    };
    sock.on("error", onDown);
    sock.on("close", () => onDown());
  });

const disposeFastSocket = (reason: string) => {
  const sock = fastSocket;
  fastSocket = null;
  fastReady = false;
  if (sock) {
    try { sock.destroy(); } catch {}
  }
  rejectAllFastPending(reason);
};

const clearFastReconnect = () => {
  if (fastRetryTimer) clearTimeout(fastRetryTimer);
  fastRetryTimer = null;
};

const scheduleFastReconnect = (epoch: number) => {
  if (retired || epoch !== linkEpoch || fastRetryTimer) return;
  const wait = fastSideClients ? fastRetryMs : Math.max(LEGACY_RETRY_MIN_MS, fastRetryMs);
  fastRetryMs = Math.min(fastSideClients ? FAST_RETRY_MAX_MS : LEGACY_RETRY_MAX_MS, wait * 2);
  fastRetryTimer = setTimeout(() => {
    fastRetryTimer = null;
    if (retired || epoch !== linkEpoch || (fastSocket && fastReady)) return;
    const creds = readIpcCredentials();
    if (!creds) {
      fastDownReason = "the engine's device link socket is gone (no .ipc.json)";
      bulkSocket = null;
      return scheduleFastReconnect(epoch);
    }
    void openFastChannel(creds.port, creds.token, epoch).then((ok) => {
      if (retired || epoch !== linkEpoch) return;
      if (!ok) return scheduleFastReconnect(epoch);
      if (fastDropLogged) {
        fastDropLogged = false;
        console.warn("[p2p] the engine's command channel is back");
      }
    });
  }, wait);
  if (typeof fastRetryTimer.unref === "function") fastRetryTimer.unref();
};

export const activateFastLink = () => {
  retired = false;
  linkEpoch += 1;
};

export const disposeFastLink = () => {
  retired = true;
  linkEpoch += 1;
  clearFastReconnect();
  bulkSocket = null;
  fastRetryMs = FAST_RETRY_MIN_MS;
  fastSideClients = true;
  fastDropLogged = false;
  disposeFastSocket("The device link restarted for an update.");
  try { stopEngineEvents?.(); } catch {}
  stopEngineEvents = null;
  eventListeners.clear();
  started = null;
  linkReady = false;
};

const fastCommand = <T>(name: string, args: Record<string, unknown>, epoch: number): Promise<T> => {
  if (retired || epoch !== linkEpoch) {
    return Promise.reject(new Error("The device link stopped."));
  }
  const sock = fastSocket;
  if (!sock || !fastReady || sock.destroyed) {
    return request<T>(`p2p.${name}`, args);
  }
  const rid = fastNextRid++;
  return new Promise<T>((resolve, reject) => {
    fastPending.set(rid, { resolve: resolve as (v: unknown) => void, reject });
    try {
      sock.write(encodeFastFrame({ rid, cmd: name, args }));
    } catch (error) {
      fastPending.delete(rid);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
};

export const fastCredentials = (): { port: number; token: string } | { reason: string } => {
  if (!linkReady || retired) return { reason: "the device link isn't running" };
  const known = bulkSocket;
  if (!known) return { reason: fastDownReason };
  const creds = readIpcCredentials();
  if (creds && creds.port === known.port && creds.token === known.token) return creds;
  bulkSocket = null;
  fastDownReason = "the engine restarted its device link socket (reopening)";
  if (!fastRetryTimer) {
    disposeFastSocket("The device link reconnected.");
    scheduleFastReconnect(linkEpoch);
  }
  return { reason: fastDownReason };
};

export const linkStarted = () => started !== null && !retired;

export const engineTransport: P2pTransport = {
  command: <T>(name: string, args: Record<string, unknown> = {}) => {
    if (retired) return Promise.reject(new Error("The device link stopped."));
    const epoch = linkEpoch;
    const sent = linkReady ? fastCommand<T>(name, args, epoch) : startLink().then(() => fastCommand<T>(name, args, epoch));
    return name === "peers" ? sent.then(ordered) : sent;
  },
  on: (listener) => {
    if (retired) return () => {};
    ensureEngineEventPump();
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
      if (eventListeners.size === 0 && stopEngineEvents) {
        stopEngineEvents();
        stopEngineEvents = null;
      }
    };
  },
};

const settle = (opening: Promise<P2pStatus>, epoch: number): Promise<P2pStatus> =>
  opening
    .then(async (status) => {
      if (retired || epoch !== linkEpoch) {
        throw new Error("The device link stopped.");
      }
      const creds = readIpcCredentials();
      if (!creds) fastDownReason = "this engine has no loopback device link socket";
      if (creds && !(await openFastChannel(creds.port, creds.token, epoch)) && !retired && epoch === linkEpoch) {
        scheduleFastReconnect(epoch);
      }
      if (retired || epoch !== linkEpoch) throw new Error("The device link stopped.");
      linkReady = true;
      return status;
    })
    .catch((error: unknown) => {
      if (epoch === linkEpoch) {
        started = null;
        linkReady = false;
      }
      throw error;
    });

const openLink = async (epoch: number): Promise<P2pStatus> => {
  // Offline, the link waits on a Stella relay and the relay watch settles it once something answers.
  const room = relayRoom();
  relay ??= process.env.STELLA_P2P_RELAY || (await pickRelay()) || STELLA_RELAYS[0]!;
  if (retired || epoch !== linkEpoch) throw new Error("The device link stopped.");
  return await request<P2pStatus>("p2p.start", {
    dataDir: p2pDataDir(),
    name: computerName(),
    platform: process.platform,
    localNetwork: localNetworkSetting(),
    relay: relayUrl(relay, room),
    rendezvous: process.env.STELLA_P2P_RENDEZVOUS || "default",
  });
};

/** The relay the running link is on, or null before it runs. */
export const linkRelay = async (): Promise<string | null> => {
  if (!linkReady || retired) return null;
  return (await engineTransport.command<P2pStatus>("status")).relay ?? relay;
};

/** Restarts the link on another relay: paired devices stay paired and reconnect through the new one. */
export const moveLink = async (next: string): Promise<void> => {
  if (retired || !linkReady) return;
  linkEpoch += 1;
  const epoch = linkEpoch;
  linkReady = false;
  clearFastReconnect();
  bulkSocket = null;
  fastDownReason = "the device link is changing relays";
  disposeFastSocket("The device link is changing relays.");
  relay = next;
  const moved = request("p2p.stop").then(() => {
    revBase = revTop;
    return openLink(epoch);
  });
  await (started = settle(moved, epoch));
};

export const startLink = (): Promise<P2pStatus> => {
  if (retired) return Promise.reject(new Error("The device link stopped."));
  const epoch = linkEpoch;
  return (started ??= settle(openLink(epoch), epoch));
};

export { createPeerStore, type PeerStore } from "@stella/contracts/p2p-device";
