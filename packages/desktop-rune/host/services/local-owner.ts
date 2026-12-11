// This computer's own owner store (`@stella/owner-store/local`), for when no one is signed in: Apps
// and Views, views' data and saved values, and what else the account's store would keep, on this
// computer's SQLite. The UI reaches it in process (`stella.host.localOwner`); the runtime over
// loopback HTTP with a private token (`@stella/contracts/local-owner`), as it reaches the cloud's
// backend; paired devices through the device link (services/p2p). One store, so this computer and
// every device show the same rows.

import { Database } from "bun:sqlite";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { RPC_PATH_PREFIX, LIVE_PATH, LIVE_SUBPROTOCOL, LIVE_TOKEN_SUBPROTOCOL_PREFIX, LIVE_MAX_FRAME_BYTES, rpcErrorStatus, SOCKET_KEEPALIVE_PING, SOCKET_KEEPALIVE_PONG, type LiveClientFrame, type LiveServerFrame, type RpcResponse } from "@stella/contracts/backend/protocol";
import { LOCAL_OWNER_DIR, LOCAL_OWNER_ENDPOINT_FILE, type LocalOwnerEndpoint } from "@stella/contracts/local-owner";
import { LocalOwnerStore, type LocalLiveFrame } from "@stella/owner-store/local";
import { localOwnerDomains } from "@stella/owner-store/local-domains";
import type { LocalImportClaim, LocalImportFile } from "@stella/owner-store/domains/local-imports";
import type { PagePreviewShape } from "@stella/contracts/page-preview";
import { localDriveBlobs, type LocalDriveServer, type PageDrawer } from "./local-drive-blobs";
import { localMemorySource } from "./local-memory-source";
import { getLocalModelPreferences, type LocalModelPreferencesSnapshot } from "@stella/node-shared/preferences/local-preferences";
import { localEngineSource, localModelOffer, selectionOf, watchLocalPreferences } from "./local-engine-source";
import { onStellaRunner } from "./stella-runner";
import { joinHardReset } from "../../main/bootstrap/hard-reset-participants";
import { localOwnerServerVault, type LocalOwnerLiveSocket, type LocalOwnerWatcher } from "../kernel/platform-vault";
import { currentHostScope } from "../kernel/host-scope";

export type LocalOwnerApi = {
  /** One backend call, as `POST /api/rpc/<name>` answers it. */
  call(name: string, args: unknown): Promise<RpcResponse>;
  /** A live view: its value now and on every change; returns the release. */
  watch(view: string, args: unknown, send: (frame: LocalLiveFrame) => void): () => void;
  /** A BackendClient's `fetch` answered here, without the network. */
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Which account took each item at a sign-in (`@stella/owner-store/domains/local-imports`); this computer's own, never a device's. */
  imports: {
    list(): Promise<LocalImportClaim[]>;
    /** False when another account took the item first. */
    claim(item: string, subject: string, mark: string): Promise<boolean>;
    /** `subject` takes every item no account has yet, at once; every claim. */
    reserve(subject: string): Promise<LocalImportClaim[]>;
    /** `subject`, signed in at `asOf`, takes every item no account has yet made by then; every claim and the `asOf` kept to. */
    reserveAsOf(subject: string, asOf: number): Promise<{ asOf: number; claims: LocalImportClaim[] }>;
    /** False unless `subject` took the item. */
    checkpoint(item: string, subject: string, mark: string): Promise<boolean>;
    driveFiles(): Promise<LocalImportFile[]>;
  };
  /**
   * A Drive file's content, read from disk as it is sent (never whole in memory); null when it's gone
   * or, with `version`, when it is no longer that version.
   */
  driveBlob(path: string, version?: string): Promise<Blob | null>;
};

const stellaDataDir = () => process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella");
const dataDir = () => join(stellaDataDir(), LOCAL_OWNER_DIR);

let store: LocalOwnerStore | null = null;
let drive: LocalDriveServer | null = null;
/** Set while Delete data removes the store's folder; calls and requests wait for it. */
let resetting: { done: Promise<void>; finish: () => void } | null = null;

/** The Drive's bytes, at URLs on the loopback server (started on first use, so they always resolve). */
/** A Drive page's preview, drawn in the hidden page the chat's page cards are drawn in. */
const drawPage: PageDrawer = async (page, shape) => {
  const { snapshotPage } = require("../../main/services/page-snapshot.ts") as typeof import("../../main/services/page-snapshot");
  return await snapshotPage({ kind: "html", html: page.html, drivePath: page.path }, shape);
};

const driveOf = (): LocalDriveServer => (drive ??= localDriveBlobs(join(dataDir(), "drive"), () => localOwnerBaseUrl(), drawPage));

/** What this computer's preferences say reaches whichever store is open. */
const observePreferences = (preferences: LocalModelPreferencesSnapshot): void => {
  void store?.internal("memory.observe", { memoryEnabled: preferences.memoryEnabled });
  void store?.internal("engines.observe", { selection: selectionOf(preferences) });
};

let listening = false;
let runnerUnsub: (() => void) | null = null;

const storeOf = (): LocalOwnerStore => {
  if (store) return store;
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const db = new Database(join(dataDir(), "owner.sqlite"), { create: true, strict: false });
  const root = stellaDataDir();
  store = new LocalOwnerStore({ db, domains: localOwnerDomains({ drive: driveOf(), memory: localMemorySource(root), engines: localEngineSource(root) }) });
  if (listening) {
    // A store opened again after Delete data: the watchers below are already there.
    try {
      observePreferences(getLocalModelPreferences(root));
    } catch (error) {
      console.error("[local-owner] couldn't read this computer's preferences:", error);
    }
    refreshOffer(true);
    return store;
  }
  listening = true;
  watchLocalPreferences(root, observePreferences, () => refreshOffer(true));
  runnerUnsub = onStellaRunner((runner) => {
    refreshOffer(true);
    runner.onModelCatalogUpdated?.(() => refreshOffer(true));
  });
  return store;
};

/** How long what this computer can run is trusted before a picker opening looks again (Claude Code's and Gemini's sign-ins live outside Stella). */
const OFFER_FRESH_MS = 30_000;
const MODEL_VIEWS = new Set(["engines.get", "providers.get"]);
let offerAt = 0;
let offering = false;
let offerAgain = false;

/** Finds again what this computer can run, for its store's `engines.get` and `providers.get`. */
const refreshOffer = (force: boolean): void => {
  if (!store) return;
  if (offering) {
    offerAgain ||= force;
    return;
  }
  if (!force && Date.now() - offerAt < OFFER_FRESH_MS) return;
  offering = true;
  offerAt = Date.now();
  const owned = store;
  void localModelOffer(stellaDataDir())
    .then((offer) => owned.internal("engines.observeOffer", { offer }))
    .catch((error) => console.error("[local-owner] couldn't read what this computer can run:", error))
    .finally(() => {
      offering = false;
      if (offerAgain) {
        offerAgain = false;
        refreshOffer(true);
      }
    });
};

type Watcher = LocalOwnerWatcher;
/** Every live view open on the store (the UI's, the runtime's, paired devices'), kept in Kernel so swaps re-attach them cleanly. */
const watchers = localOwnerServerVault.watchers;

/** A live view of the store; a model picker opening finds again what this computer can run. */
const watchStore = (view: string, args: unknown, send: (frame: LocalLiveFrame) => void): (() => void) => {
  const watcher: Watcher = { view, args, send, release: () => undefined };
  watchers.add(watcher);
  // During Delete data it waits for the store opened after it (reopenLocalOwnerAfterReset).
  if (!resetting) watcher.release = storeOf().watch(view, args, send);
  if (MODEL_VIEWS.has(view)) refreshOffer(false);
  return () => {
    if (!watchers.delete(watcher)) return;
    watcher.release();
  };
};

/**
 * Delete data (Electron main's hard reset, which removes the `local-owner` folder): the store lets
 * go of its database and Drive before the folder goes. Calls wait for `reopenLocalOwnerAfterReset`.
 */
export const closeLocalOwnerForReset = (): void => {
  if (!resetting) {
    let finish = () => {};
    const done = new Promise<void>((resolve) => (finish = resolve));
    resetting = { done, finish };
  }
  for (const watcher of watchers) watcher.release();
  store?.close();
  store = null;
  drive = null;
};

/** After the reset: an empty store, the live views moved onto it, and the endpoint file written again. */
export const reopenLocalOwnerAfterReset = (): void => {
  const pending = resetting;
  resetting = null;
  try {
    if (endpoint) {
      mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
      writeEndpoint(endpoint);
    }
    if (watchers.size > 0) {
      const opened = storeOf();
      for (const watcher of watchers) watcher.release = opened.watch(watcher.view, watcher.args, watcher.send);
    }
  } finally {
    pending?.finish();
  }
};

/** The store, once a Delete data under way has finished. */
const settledStore = async (): Promise<LocalOwnerStore> => {
  while (resetting) await resetting.done;
  return storeOf();
};

const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** A Drive upload's body; calls stay within MAX_BODY_BYTES. */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

const callNameOf = (pathname: string): string | null => {
  if (!pathname.startsWith(RPC_PATH_PREFIX)) return null;
  try {
    return decodeURIComponent(pathname.slice(RPC_PATH_PREFIX.length)) || null;
  } catch {
    return null;
  }
};

const rpcResponse = (body: RpcResponse) =>
  new Response(JSON.stringify(body), {
    status: body.ok ? 200 : rpcErrorStatus(body.error.code),
    headers: { "content-type": "application/json" },
  });

const answerRpc = async (name: string, bodyText: string): Promise<Response> => {
  let args: unknown = {};
  try {
    args = bodyText ? ((JSON.parse(bodyText) as { args?: unknown }).args ?? {}) : {};
  } catch {
    return rpcResponse({ ok: false, error: { code: "BAD_REQUEST", message: "The request isn't JSON.", retryable: false } });
  }
  return rpcResponse(await (await settledStore()).call(name, args, Buffer.byteLength(bodyText)));
};

export const localOwnerApi = (): LocalOwnerApi => ({
  call: async (name, args) => await (await settledStore()).call(name, args),
  watch: watchStore,
  async fetch(url, init) {
    const name = callNameOf(new URL(url).pathname);
    if (!name) return new Response("Not found", { status: 404 });
    const body = typeof init.body === "string" ? init.body : "";
    return await answerRpc(name, body);
  },
  imports: {
    list: async () => (await (await settledStore()).internal("imports.list", {})) as LocalImportClaim[],
    claim: async (item, subject, mark) => (await (await settledStore()).internal("imports.claim", { item, subject, mark })) === true,
    reserve: async (subject) => (await (await settledStore()).internal("imports.reserve", { subject })) as LocalImportClaim[],
    reserveAsOf: async (subject, asOf) =>
      (await (await settledStore()).internal("imports.reserveAsOf", { subject, asOf })) as { asOf: number; claims: LocalImportClaim[] },
    checkpoint: async (item, subject, mark) =>
      (await (await settledStore()).internal("imports.checkpoint", { item, subject, mark })) === true,
    driveFiles: async () => (await (await settledStore()).internal("imports.driveFiles", {})) as LocalImportFile[],
  },
  async driveBlob(path, version) {
    const file = await localDriveFile(path, undefined, version);
    return file ? Bun.file(file.path, { type: file.contentType }) : null;
  },
});

type LiveSocket = LocalOwnerLiveSocket;

let endpoint: LocalOwnerEndpoint | null = null;
let startedInGen = false;

/** Other requests the loopback server answers (no bearer token: each carries its own signature). */
type Route = (request: Request, url: URL) => Promise<Response> | null;
const routes: Route[] = [];

export const addLocalOwnerRoute = (route: Route): void => {
  routes.push(route);
};

/** Where the loopback server listens, starting it if it isn't yet. */
export const localOwnerBaseUrl = (): string => {
  startLocalOwner();
  return endpoint!.baseUrl;
};

/** Where a file of this computer's own Drive is on disk, by its Drive path; with `preview`, that page's preview. */
export const localDriveFile = async (
  path: string,
  preview?: PagePreviewShape,
  version?: string,
): Promise<{ path: string; contentType: string; version: string } | null> => {
  const owned = await settledStore();
  const answer = preview ? await owned.call("drive.pagePreview", { path, shape: preview }) : await owned.call("drive.fileUrl", { path });
  if (!answer.ok) return null;
  const value = answer.value as { url: string; version: string };
  if (version !== undefined && value.version !== version) return null;
  const file = driveOf().fileOf(value.url);
  return file ? { ...file, version: value.version } : null;
};

const sameToken = (given: string | null | undefined, token: string) => {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

const writeEndpoint = (value: LocalOwnerEndpoint) => {
  const file = join(dataDir(), LOCAL_OWNER_ENDPOINT_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
};

/** Detaches this generation from the persistent Kernel loopback server and closes SQLite cleanly for swap. */
export function disposeLocalOwnerForSwap(): void {
  localOwnerServerVault.setBackend(null, null);
  for (const watcher of watchers) {
    try { watcher.release(); } catch {}
    watcher.release = () => undefined;
  }
  runnerUnsub?.();
  runnerUnsub = null;
  routes.length = 0;
  try { store?.close(); } catch {}
  store = null;
  drive = null;
  startedInGen = false;
  listening = false;
}

/** Serves the store on loopback for this computer's runtime, reusing the Kernel server across host swaps. */
export function startLocalOwner(): void {
  if (startedInGen && endpoint) return;
  startedInGen = true;
  joinHardReset({ closeForReset: closeLocalOwnerForReset, reopen: reopenLocalOwnerAfterReset });
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const existingEndpoint = localOwnerServerVault.endpoint;
  const token = existingEndpoint?.token ?? randomBytes(32).toString("base64url");
  const sendFrame = (socket: ServerWebSocket<LiveSocket>, frame: LiveServerFrame) => {
    if (socket.readyState === 1) socket.send(JSON.stringify(frame));
  };
  const info = localOwnerServerVault.ensureServer({
    token,
    maxRequestBodySize: MAX_UPLOAD_BYTES,
    maxPayloadLength: LIVE_MAX_FRAME_BYTES,
  });
  endpoint = { baseUrl: info.baseUrl, token: info.token, pid: info.pid };

  localOwnerServerVault.setBackend(
    {
      async handleFetch(request, server, url) {
        while (resetting) await resetting.done;
        const driveAnswer = driveOf().handle(request, url);
        if (driveAnswer) return await driveAnswer;
        for (const route of routes) {
          const answer = route(request, url);
          if (answer) return await answer;
        }
        if (url.pathname === LIVE_PATH) {
          const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((part) => part.trim());
          const credential = offered.find((part) => part.startsWith(LIVE_TOKEN_SUBPROTOCOL_PREFIX));
          if (!offered.includes(LIVE_SUBPROTOCOL) || !sameToken(credential?.slice(LIVE_TOKEN_SUBPROTOCOL_PREFIX.length), info.token)) {
            return new Response("Unauthorized", { status: 401 });
          }
          const upgraded = server.upgrade(request, {
            data: { watches: new Map() },
            headers: { "sec-websocket-protocol": LIVE_SUBPROTOCOL },
          });
          return upgraded ? undefined : new Response("Upgrade required", { status: 426 });
        }
        const name = callNameOf(url.pathname);
        if (!name || request.method !== "POST") return new Response("Not found", { status: 404 });
        const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!sameToken(bearer, info.token)) {
          return rpcResponse({ ok: false, error: { code: "UNAUTHENTICATED", message: "This computer's store needs its token.", retryable: false } });
        }
        if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
          return rpcResponse({ ok: false, error: { code: "BAD_REQUEST", message: "The request is too large.", retryable: false } });
        }
        return await answerRpc(name, await request.text());
      },
      handleWsMessage(socket, message) {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        if (text === SOCKET_KEEPALIVE_PING) {
          if (socket.readyState === 1) socket.send(SOCKET_KEEPALIVE_PONG);
          return;
        }
        let frame: LiveClientFrame;
        try {
          frame = JSON.parse(text) as LiveClientFrame;
        } catch {
          socket.close(4400, "bad_frame");
          return;
        }
        const watches = socket.data.watches;
        if (frame.t === "ping") sendFrame(socket, { t: "pong" });
        else if (frame.t === "sub" && typeof frame.id === "string" && typeof frame.view === "string") {
          watches.get(frame.id)?.();
          const id = frame.id;
          watches.set(
            id,
            watchStore(frame.view, frame.args, (live) =>
              sendFrame(socket, live.t === "value" ? { t: "value", id, value: live.value } : { t: "error", id, error: live.error }),
            ),
          );
        } else if (frame.t === "unsub") {
          watches.get(String(frame.id))?.();
          watches.delete(String(frame.id));
        }
      },
      handleWsClose(socket) {
        for (const stop of socket.data.watches.values()) stop();
        socket.data.watches.clear();
      },
      api: localOwnerApi,
    },
    currentHostScope(),
  );

  // Re-attach any watchers that survived a host swap onto this generation's SQLite store.
  if (watchers.size > 0 && !resetting) {
    const opened = storeOf();
    for (const watcher of watchers) {
      watcher.release = opened.watch(watcher.view, watcher.args, watcher.send);
    }
  }

  if (!existingEndpoint) {
    try {
      writeEndpoint(endpoint);
    } catch (error) {
      console.error("[local-owner] couldn't say where this computer's store is:", error);
    }
  }
}
