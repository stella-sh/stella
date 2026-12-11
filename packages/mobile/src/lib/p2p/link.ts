// This phone's direct device link (crate stella-p2p through modules/stella-p2p): the computers it
// paired to, kept current from the link's events. No account and no Stella server: the phone
// reaches each computer by key over Iroh. The computers and their chats come from the shared device
// adapter (contracts/p2p-device), the same one desktop uses.

import { AppState, Platform } from "react-native";
import { useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Device from "expo-device";
import { Directory, File, Paths } from "expo-file-system";
import type { BackendClient } from "@stella/contracts/backend/client";
import type { DriveFileUrl } from "@stella/contracts/backend/drive";
import { P2P_CODE_PREFIX, peerTag, type P2pComputer, type P2pComputerPreview, type P2pNodeEvent, type P2pTransport } from "@stella/contracts/p2p";
import { createComputerLink, createPeerStore } from "@stella/contracts/p2p-device";
import { provideRemoteConversations } from "@stella/contracts/remote-conversations";
import {
  onStellaP2pEvent,
  startStellaP2p,
  stellaP2pAvailable,
  stellaP2pCommand,
} from "../../../modules/stella-p2p";
import { forgetDesktopChatOutboxComputer } from "../desktop-chat-outbox";

export { stellaP2pAvailable };

/** Set once this phone has paired, so the link comes up at launch only for people who use it;
 * everyone else's link stays off until they open Use your computer's Stella. */
const PAIRED_KEY = "stella-p2p-paired-v1";

const deviceName = () => (Device.deviceName || Device.modelName || (Platform.OS === "ios" ? "iPhone" : "Phone")).trim();

let started: Promise<void> | null = null;

/** Short codes go through Stella's pairing mailbox; a dev build can point at its own. */
const rendezvous = process.env.EXPO_PUBLIC_STELLA_P2P_RENDEZVOUS?.trim();

const startLink = (): Promise<void> =>
  (started ??= startStellaP2p({
    name: deviceName(),
    platform: Platform.OS,
    relay: "default",
    // A phone is never anyone's computer, so it never answers nearby devices.
    discoverable: false,
    // This app pairs only by QR code, link or typed code, so the link never looks around the local
    // network (no mDNS, no router port mapping) and iOS never asks for local network access.
    localNetwork: false,
    ...(rendezvous ? { rendezvous } : {}),
  }).catch((error: unknown) => {
    started = null;
    throw error;
  }));

export const p2pTransport: P2pTransport = {
  command: async <T>(name: string, args: Record<string, unknown> = {}) => {
    await startLink();
    return await stellaP2pCommand<T>(name, args);
  },
  on: (listener) => onStellaP2pEvent((event) => listener(event as P2pNodeEvent)),
};

const store = createPeerStore(p2pTransport);
let loaded = false;
store.subscribe(() => {
  loaded = true;
  void AsyncStorage.setItem(PAIRED_KEY, store.get().computers.length > 0 ? "1" : "0").catch(() => undefined);
});

const CHATS_KEY = "stella-p2p-chats-v1";

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return globalThis.btoa(binary);
};

/** A piece of a file on this phone, for the link to move to a computer. */
const readLocalChunk = async (uri: string, offset: number, length: number) => {
  const handle = new File(uri).open();
  try {
    const size = handle.size ?? 0;
    handle.offset = offset;
    return { data: toBase64(handle.readBytes(Math.max(0, Math.min(length, size - offset)))), size };
  } finally {
    handle.close();
  }
};

/** Each paired computer's chats, read and written through the same conversation client as the account's. */
export const computerLink = createComputerLink(p2pTransport, store, {
  remembered: {
    load: async () => {
      const raw = await AsyncStorage.getItem(CHATS_KEY).catch(() => null);
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
    },
    save: (chats) => void AsyncStorage.setItem(CHATS_KEY, JSON.stringify(chats)).catch(() => undefined),
  },
  readFile: readLocalChunk,
});

provideRemoteConversations({
  owns: computerLink.owns,
  channel: computerLink.channel,
  startTurn: computerLink.startTurn,
  withdrawTurn: computerLink.withdrawTurn,
  away: computerLink.away,
  subscribe: store.subscribe,
  drive: (conversationId) => computerLink.ownerFor(conversationId)?.client ?? null,
});

/** The store of the computer one of its chats is on (its Drive, memory and model), over the link. */
export const computerStore = (conversationId: string | null | undefined): BackendClient | null =>
  computerLink.ownerFor(conversationId)?.client ?? null;

const fromBase64 = (data: string): Uint8Array => {
  const binary = globalThis.atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
};

const tagOf = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193) >>> 0;
  return hash.toString(36);
};

const fetching = new Map<string, Promise<DriveFileUrl>>();

/** Where pinned copies of a computer's Drive files are kept (`computer-drive` held unpinned ones). */
const COMPUTER_DRIVE_CACHE = "computer-drive-pinned";
let unpinnedCacheGone = false;

/** Removes copies kept before reads were pinned to one version, once per launch. */
const dropUnpinnedCache = (): void => {
  if (unpinnedCacheGone) return;
  unpinnedCacheGone = true;
  try {
    const legacy = new Directory(Paths.cache, "computer-drive");
    if (legacy.exists) legacy.delete();
  } catch {
    // Only a cache: the OS clears it in time.
  }
};

/**
 * A file of a computer's own Drive, kept in this phone's cache: the computer's `drive.fileUrl` names
 * its own loopback, so the file comes over the link once per version and opens from here. Every
 * chunk is read at the version `drive.fileUrl` named, and only a copy of exactly its size takes that
 * version's place in the cache.
 */
export const computerDriveFile = (conversationId: string, path: string): Promise<DriveFileUrl> => {
  const owner = computerLink.ownerFor(conversationId);
  if (!owner) return Promise.reject(new Error("That computer isn't paired."));
  const key = `${owner.computerId}\n${path}`;
  const pending = fetching.get(key);
  if (pending) return pending;
  const request = (async (): Promise<DriveFileUrl> => {
    const file = await owner.client.call("drive.fileUrl", { path });
    if (!file.version) throw new Error("That computer can't read one version of a file at a time. Update Stella on it.");
    // Copies made before every chunk had to name its version may have joined two: they live under the
    // old folder, never read again.
    dropUnpinnedCache();
    const folder = new Directory(Paths.cache, COMPUTER_DRIVE_CACHE, tagOf(`${key}\n${file.version}`));
    const name = file.name.replace(/[/\\:]/g, "_") || "file";
    const target = new File(folder, name);
    if (!target.exists || target.size !== file.sizeBytes) {
      folder.create({ intermediates: true, idempotent: true });
      const part = new File(folder, `${name}.part`);
      part.create({ overwrite: true });
      const handle = part.open();
      let received = 0;
      try {
        while (received < file.sizeBytes) {
          const chunk = await computerLink.readDrive(owner.computerId, path, received, undefined, undefined, file.version);
          if (chunk.size !== file.sizeBytes) throw new Error("The file changed on the computer while it was being read.");
          const bytes = fromBase64(chunk.data);
          handle.writeBytes(bytes);
          received += bytes.length;
          if (chunk.done) break;
          if (bytes.length === 0) throw new Error("The file stopped coming.");
        }
      } finally {
        handle.close();
      }
      if (received !== file.sizeBytes || part.size !== file.sizeBytes) {
        part.delete();
        throw new Error("The file didn't arrive whole.");
      }
      if (target.exists) target.delete();
      part.moveSync(target);
    }
    return { ...file, url: target.uri, expiresAt: Number.MAX_SAFE_INTEGER };
  })().finally(() => fetching.delete(key));
  fetching.set(key, request);
  return request;
};

export const refreshComputers = (): Promise<void> => store.refresh();

let wired = false;
let booting: Promise<void> | null = null;

/** Starts the link and connects to every paired computer; safe to call again. */
export const bootDeviceLink = (): Promise<void> => {
  if (!stellaP2pAvailable) return Promise.resolve();
  if (!wired) {
    wired = true;
    // iOS suspends the app's sockets in the background; coming back, reconnect at once instead
    // of waiting out the link's backoff.
    AppState.addEventListener("change", (state) => {
      if (state === "active" && started) void p2pTransport.command("computer.retry", {}).catch(() => undefined);
    });
  }
  booting ??= startLink()
    .then(refreshComputers)
    .then(() => {
      for (const computer of store.get().computers) {
        void p2pTransport.command("computer.connect", { id: computer.id }).catch(() => undefined);
      }
    })
    .catch((error: unknown) => {
      booting = null;
      throw error;
    });
  return booting;
};

/** The computer whose chat this phone had open last, so a launch reopens it. */
const LAST_CHAT_KEY = "stella-p2p-last-computer-v1";

export const rememberComputerChat = (computerId: string): void => {
  void AsyncStorage.setItem(LAST_CHAT_KEY, computerId).catch(() => undefined);
};

/**
 * Starts the link when this phone has paired a computer before. Resolves with where a signed-out
 * launch lands: the last computer chat it had open, the computers list, or null when it never paired.
 */
export const resumeDeviceLinkIfPaired = async (): Promise<{ computerId: string | null } | null> => {
  if (!stellaP2pAvailable) return null;
  const [paired, last] = await Promise.all([
    AsyncStorage.getItem(PAIRED_KEY).catch(() => null),
    AsyncStorage.getItem(LAST_CHAT_KEY).catch(() => null),
  ]);
  if (paired !== "1") return null;
  void bootDeviceLink().catch(() => undefined);
  return { computerId: last || null };
};

const getComputers = () => store.get().computers;
export const getComputer = (id: string) => getComputers().find((c) => c.id === id) ?? null;

export const subscribeComputers = store.subscribe;

export const useComputers = (): { computers: P2pComputer[]; loaded: boolean } => {
  const list = useSyncExternalStore(subscribeComputers, getComputers, getComputers);
  return { computers: list, loaded };
};

export const useComputer = (id: string | null | undefined): P2pComputer | null => {
  const list = useSyncExternalStore(subscribeComputers, getComputers, getComputers);
  return id ? (list.find((c) => c.id === id) ?? null) : null;
};

export const retryComputer = (id?: string) => {
  void p2pTransport.command("computer.retry", id ? { id } : {}).catch(() => undefined);
};

/** A short code a computer shows to be typed by hand: 9 Crockford base32 symbols, dashes optional. */
const SHORT_CODE = /^[0-9A-HJKMNP-TV-Z]{9}$/;

export type PairInput = { kind: "code"; code: string } | { kind: "short"; code: string };

/** A pairing code as scanned, pasted or typed: `stella://p2p?c=…`, `stella-p2p1.…`, or `K7M-Q2X-49P`. */
export const parsePairInput = (raw: string): PairInput | null => {
  const text = raw.trim();
  if (!text) return null;
  const compact = text.replace(/\s+/g, "");
  if (compact.startsWith(P2P_CODE_PREFIX)) return { kind: "code", code: compact };
  if (/^stella:\/\/p2p\b/i.test(compact)) {
    const query = compact.slice(compact.indexOf("?") + 1);
    const param = query
      .split("&")
      .map((pair) => pair.split("="))
      .find(([key]) => key === "c")?.[1];
    let code = "";
    try {
      code = param ? decodeURIComponent(param) : "";
    } catch {
      code = param ?? "";
    }
    return code.startsWith(P2P_CODE_PREFIX) ? { kind: "code", code } : null;
  }
  // Crockford: O reads as 0, I and L as 1.
  const short = compact.replace(/-/g, "").toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
  return SHORT_CODE.test(short) ? { kind: "short", code: `${short.slice(0, 3)}-${short.slice(3, 6)}-${short.slice(6)}` } : null;
};

/** The computer id a full code names (`stella-p2p1.<base64url JSON with h>`), read without asking it. */
const codeHost = (code: string): string | null => {
  try {
    const body = code.slice(P2P_CODE_PREFIX.length).replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(globalThis.atob(body.padEnd(Math.ceil(body.length / 4) * 4, "="))) as { h?: unknown };
    return typeof parsed.h === "string" && /^[0-9a-f]{64}$/i.test(parsed.h) ? parsed.h.toLowerCase() : null;
  } catch {
    return null;
  }
};

/**
 * Who a full code names before pairing with it: the name that computer gives itself over a
 * connection that proves it holds the code's key. Without an answer, just the id the code names.
 */
export const previewComputer = async (code: string): Promise<{ id: string | null; name: string | null }> => {
  try {
    await bootDeviceLink();
    const preview = await p2pTransport.command<P2pComputerPreview>("pair.preview", { code });
    return { id: preview.id, name: preview.name };
  } catch {
    return { id: codeHost(code), name: null };
  }
};

/** Pairs with the computer whose code this is and waits for it to come online (or 15 s). */
export const pairWithComputer = async (input: PairInput): Promise<P2pComputer> => {
  await bootDeviceLink();
  const paired = await p2pTransport.command<{ id: string }>(input.kind === "short" ? "pair.short" : "pair", {
    code: input.code,
  });
  await refreshComputers();
  await AsyncStorage.setItem(PAIRED_KEY, "1").catch(() => undefined);
  await new Promise<void>((done) => {
    const isOnline = () => getComputer(paired.id)?.link.state === "online";
    if (isOnline()) return done();
    const timer = setTimeout(finish, 15_000);
    const unsubscribe = subscribeComputers(() => {
      if (isOnline()) finish();
    });
    function finish() {
      clearTimeout(timer);
      unsubscribe();
      done();
    }
  });
  const computer = getComputer(paired.id);
  if (!computer) throw new Error("Pairing didn't finish.");
  return computer;
};

export const forgetComputer = async (id: string): Promise<void> => {
  await p2pTransport.command("computer.forget", { id });
  await computerLink.forget(id);
  await forgetDesktopChatOutboxComputer(peerTag(id)).catch(() => undefined);
  if ((await AsyncStorage.getItem(LAST_CHAT_KEY).catch(() => null)) === id) {
    await AsyncStorage.removeItem(LAST_CHAT_KEY).catch(() => undefined);
  }
  await refreshComputers();
};

/** The computer's own chat as this phone names it; asks the computer when it's online and hasn't said yet. */
export const computerConversation = async (computerId: string): Promise<{ conversationId: string | null; signedIn: boolean }> => {
  const computer = getComputer(computerId);
  if (computer?.link.state === "online") {
    const hello = await computerLink.hello(computer).catch(() => null);
    if (hello) return { conversationId: hello.conversationId ? computerLink.conversationFor(computerId) : null, signedIn: hello.signedIn };
  }
  await computerLink.remembered;
  return { conversationId: computerLink.conversationFor(computerId), signedIn: false };
};
