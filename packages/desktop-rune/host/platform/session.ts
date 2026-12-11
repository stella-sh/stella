// session / protocol / net. Custom schemes registered with protocol.handle answer the engine's
// WebViews (wry custom protocols call `fetchProtocol`) and net.fetch; cookies, permission and
// webRequest handlers are kept per session for the WebViews and the on-demand browser to apply.

import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromeUserAgent, chromiumFor, stopChromiumFor } from "./chromium";
import { attachHostScopeToEmitter, currentHostScope } from "../kernel/host-scope";

type ProtocolHandler = (request: Request) => Response | Promise<Response>;

export type Cookie = {
  name: string;
  value: string;
  domain?: string;
  hostOnly?: boolean;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  session?: boolean;
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
};

class Cookies extends EventEmitter {
  constructor() { super(); attachHostScopeToEmitter(this); }
  private readonly jar = new Map<string, Cookie & { url: string }>();
  private key(c: { url?: string; name: string; domain?: string; path?: string }) {
    const host = c.domain ?? (c.url ? new URL(c.url).hostname : "");
    return `${host}|${c.path ?? "/"}|${c.name}`;
  }
  async get(filter: { url?: string; name?: string; domain?: string; path?: string } = {}) {
    const host = filter.url ? new URL(filter.url).hostname : undefined;
    return [...this.jar.values()].filter((c) =>
      (!filter.name || c.name === filter.name) &&
      (!filter.domain || (c.domain ?? "").endsWith(filter.domain)) &&
      (!filter.path || c.path === filter.path) &&
      (!host || (c.domain ? host.endsWith(c.domain.replace(/^\./, "")) : new URL(c.url).hostname === host)),
    ).map(({ url: _url, ...cookie }) => cookie);
  }
  async set(details: Cookie & { url: string }) {
    const cookie = { path: "/", ...details };
    this.jar.set(this.key(cookie), cookie);
    this.emit("changed", {}, cookie, "explicit", false);
  }
  async remove(url: string, name: string) {
    for (const [k, c] of this.jar) {
      if (c.name === name && (c.url === url || new URL(c.url).hostname === new URL(url).hostname)) {
        this.jar.delete(k);
        this.emit("changed", {}, c, "explicit", true);
      }
    }
  }
  async flushStore() {}
}


/** The page a custom-scheme request came from, as Electron's `details.frame` gives it. */
export type RequestFrame = { origin: string; url: string };

/** An origin as Chromium reports it for a standard scheme (`stella-app://desktop`); WHATWG URL gives "null" for custom schemes. */
export const frameOrigin = (url: string | null | undefined): string => {
  try {
    const parsed = new URL(String(url ?? ""));
    if (!parsed.host || parsed.protocol === "data:" || parsed.protocol === "about:" || parsed.protocol === "blob:") return "null";
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "null";
  }
};

export const frameOf = (url: string | null | undefined): RequestFrame => ({ origin: frameOrigin(url), url: String(url ?? "") });

/** The host's own interface, as the origin `stella-app://desktop`. */
export const APP_FRAME: RequestFrame = frameOf("stella-app://desktop/");

const urlPattern = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");

/** The storages `clearStorageData` can clear, with CDP's names for them. */
const STORAGE_TYPES = {
  cookies: "cookies",
  filesystem: "file_systems",
  indexdb: "indexeddb",
  localstorage: "local_storage",
  shadercache: "shader_cache",
  websql: "websql",
  serviceworkers: "service_workers",
  cachestorage: "cache_storage",
} as const;
export type StorageType = keyof typeof STORAGE_TYPES;

let requestIds = 0;

/** A custom-scheme request about to reach its protocol handler, and the page it came from. */
export type BeforeRequestDetails = {
  id: number;
  url: string;
  method: string;
  resourceType: "other";
  referrer: string;
  timestamp: number;
  frame: RequestFrame | null;
};
export type BeforeRequestListener = (details: BeforeRequestDetails, callback: (response: { cancel?: boolean }) => void) => void;

class WebRequest {
  private listener: BeforeRequestListener | null = null;
  private listenerOwnerId: number | null = null;
  private filter: RegExp[] | null = null;
  /** Runs the session's `onBeforeRequest` listener for a custom-scheme request, as Chromium does before it reaches the protocol handler. */
  async allows(request: Request, frame: RequestFrame | null): Promise<boolean> {
    const listener = this.listener;
    if (!listener) return true;
    if (this.filter && !this.filter.some((re) => re.test(request.url))) return true;
    const details: BeforeRequestDetails = { id: ++requestIds, url: request.url, method: request.method, resourceType: "other", referrer: request.headers.get("referer") ?? "", timestamp: Date.now(), frame };
    const response = await new Promise<{ cancel?: boolean } | undefined>((resolve) => {
      try {
        listener(details, resolve);
      } catch {
        resolve({ cancel: true });
      }
    });
    return response?.cancel !== true;
  }
  /** One listener per session, as in Electron; `filter.urls` limits it to matching URLs. */
  onBeforeRequest(filter: { urls: string[] } | null, listener: BeforeRequestListener | null) {
    this.filter = filter?.urls.length ? filter.urls.map(urlPattern) : null;
    this.listener = listener;
    this.listenerOwnerId = listener ? (currentHostScope()?.id ?? null) : null;
  }
  /** Clears a listener still owned by a disposed host generation that the new generation didn't replace. */
  releaseGeneration(genId: number) {
    if (this.listenerOwnerId === genId) {
      this.listener = null;
      this.filter = null;
      this.listenerOwnerId = null;
    }
  }
}

export class Protocol {
  readonly handlers = new Map<string, ProtocolHandler>();
  private readonly owners = new Map<string, number>();
  handle(scheme: string, handler: ProtocolHandler) {
    const key = scheme.toLowerCase();
    this.handlers.set(key, handler);
    const scope = currentHostScope();
    if (scope) this.owners.set(key, scope.id);
    else this.owners.delete(key);
  }
  unhandle(scheme: string) {
    const key = scheme.toLowerCase();
    this.handlers.delete(key);
    this.owners.delete(key);
  }
  isProtocolHandled(scheme: string) { return this.handlers.has(scheme.toLowerCase()); }
  registerSchemesAsPrivileged(schemes: Array<{ scheme: string; privileges?: Record<string, boolean> }>) {
    for (const s of schemes) privilegedSchemes.set(s.scheme.toLowerCase(), s.privileges ?? {});
  }
  /** Drops any scheme handlers still owned by a disposed host generation. */
  releaseGeneration(genId: number) {
    for (const [scheme, owner] of [...this.owners]) {
      if (owner === genId) {
        this.handlers.delete(scheme);
        this.owners.delete(scheme);
      }
    }
  }
}

export const privilegedSchemes = new Map<string, Record<string, boolean>>();

const sessions = new Map<string, Session>();

const defaultStorageRoot = () => process.env.STELLA_RUNE_USER_DATA_DIR ?? path.join(os.tmpdir(), "stella-rune");

export class Session extends EventEmitter {
  readonly protocol = new Protocol();
  readonly cookies = new Cookies();
  readonly webRequest = new WebRequest();
  readonly extensions = { getAllExtensions: () => [], loadExtension: async () => { throw new Error("Extensions are not supported."); }, removeExtension() {} };
  private userAgent: string | null = null;
  private preloads: string[] = [];
  private proxy: unknown = null;

  constructor(readonly partition: string) {
    super();
    this.setMaxListeners(0);
    attachHostScopeToEmitter(this);
  }

  get storagePath() { return this.partition.startsWith("persist:") ? path.join(defaultStorageRoot(), "Partitions", this.partition.slice(8)) : null; }
  /** Where this session's pages keep their Chromium profile; null for an in-memory session. */
  get chromiumProfileDir() {
    if (this.partition.startsWith("path:")) return path.join(this.partition.slice(5), "RuneChromium");
    if (this.partition === "") return path.join(defaultStorageRoot(), "RuneChromium");
    return this.storagePath ? path.join(this.storagePath, "RuneChromium") : null;
  }

  setUserAgent(ua: string) { this.userAgent = ua; }
  getUserAgent() { return this.userAgent ?? chromeUserAgent(); }
  /**
   * With an origin, clears that origin's storages through the profile's Chromium (starting it if
   * needed; it stops again when idle). Without one, stops the profile's Chromium and deletes the
   * profile, cache included. In-memory sessions keep nothing on disk.
   */
  async clearStorageData(options: { origin?: string; storages?: StorageType[] } = {}) {
    const profileDir = this.chromiumProfileDir;
    if (!profileDir) return;
    if (!options.origin) {
      await stopChromiumFor(profileDir);
      await rm(profileDir, { recursive: true, force: true });
      return;
    }
    const storageTypes = options.storages?.length ? options.storages.map((s) => STORAGE_TYPES[s]).join(",") : "all";
    const chromium = await chromiumFor(profileDir);
    chromium.retainPage();
    try {
      await chromium.send("Storage.clearDataForOrigin", { origin: options.origin, storageTypes });
    } finally {
      chromium.releasePage();
    }
  }

  async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const scheme = new URL(request.url).protocol.slice(0, -1).toLowerCase();
    const handler = this.protocol.handlers.get(scheme) ?? defaultSession().protocol.handlers.get(scheme);
    if (handler) return await handler(request);
    return await fetch(request);
  }

  static fromPartition(partition: string, _options?: unknown) {
    return sessionFor(partition);
  }

  static fromPath(p: string) {
    return sessionFor(`path:${p}`);
  }

  static get defaultSession() {
    return defaultSession();
  }
}

export function sessionFor(partition?: string): Session {
  const key = partition ?? "";
  let s = sessions.get(key);
  if (!s) sessions.set(key, (s = new Session(key)));
  return s;
}

export const defaultSession = () => sessionFor("");

/** Drops protocol/webRequest handlers still owned by a disposed host generation across all sessions. */
export function releaseSessionGeneration(genId: number): void {
  for (const s of sessions.values()) {
    s.protocol.releaseGeneration(genId);
    s.webRequest.releaseGeneration(genId);
  }
}

/**
 * Answers a request to a custom scheme (stella-app, stella-media, canvas, ...) from `frame`, the
 * page that made it: the serving session's `webRequest.onBeforeRequest` judges it first, as in
 * Chromium, so a scheme that only its own pages may read (stella-media) refuses other pages.
 */
export async function fetchProtocol(partition: string, request: Request, frame: RequestFrame): Promise<Response | null> {
  return await fetchProtocolIn(sessionFor(partition), request, frame);
}

export async function fetchProtocolIn(session: Session, request: Request, frame: RequestFrame): Promise<Response | null> {
  const scheme = new URL(request.url).protocol.slice(0, -1).toLowerCase();
  const owner = session.protocol.handlers.has(scheme) ? session : defaultSession();
  const handler = owner.protocol.handlers.get(scheme);
  if (!handler) return null;
  if (!(await owner.webRequest.allows(request, frame))) return new Response("Blocked", { status: 403, headers: { "content-type": "text/plain" } });
  return await handler(request);
}

export const session = {
  get defaultSession() { return defaultSession(); },
  fromPartition: (partition: string, options?: unknown) => Session.fromPartition(partition, options),
  fromPath: (p: string) => Session.fromPath(p),
};

export const protocol = new Proxy({} as Protocol, {
  get(_t, prop) {
    const p = defaultSession().protocol;
    const v = Reflect.get(p, prop, p);
    return typeof v === "function" ? v.bind(p) : v;
  },
});

export const net = {
  fetch: (input: string | Request, init?: RequestInit) => defaultSession().fetch(input, init),
  get online() { return true; },
  request() { throw new Error("net.request is not available; use net.fetch."); },
};
