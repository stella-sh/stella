import * as Effect from "effect/Effect";
import { DurableObject } from "cloudflare:workers";
import {
  APP_SOURCE_RELEASES_PATH,
  type AppSourceReleaseFrame,
  type AppSourceReleaseTimes,
} from "@stella/contracts/backend/app-source";
import { LEGACY_UPSTREAM_BRANCH, RUNE_UPSTREAM_BRANCH } from "@stella/contracts/app-source-channel";
import { SOCKET_KEEPALIVE_PING, SOCKET_KEEPALIVE_PONG } from "@stella/contracts/backend/protocol";
import type { Env } from "./build-session/shared/env.js";
import { errorMessage, log } from "./build-session/shared/keys.js";

const UPSTREAM_REPO = "upstream";
const OBJECT_NAME = "upstream";
const RECORD_KEY = "published";
const MIN_CHECK_INTERVAL_MS = 2_000;
const STALE_RECORD_MS = 10 * 60_000;
const CHECK_FAILURE_BACKOFF_MS = 30_000;
const RELEASES_GET_CACHE_TTL_MS = 60_000;
const RELEASES_CACHE_NAME = "stella-app-source-releases-v1";
const RELEASES_CACHE_CONTROL_FULL = "public, max-age=60";
const RELEASES_CACHED_AT_HEADER = "x-stella-cached-at";
const RELEASE_TIMES_KEPT = 60;
const RELEASE_TRAILER = /^Stella-Release:\s*(\S+)\s*$/mu;
// A new version is told to connected desktops a few at a time. Each one fetches from the one upstream repo as soon as
// it hears, and an Artifacts repo shares its work across the fetches in flight and fails every request still running
// at 60 s: on a copy of production upstream, 16 desktops fetching #115 at once all finished in 30 s, 40 at once had 35
// fail with HTTP 500 at 61 s. Production told 60-84 desktops at once, so from Dec 15 every release failed 188-484
// fetches for 5-26 minutes, each failure retried by every desktop at once. The later 6-per-wave rollout hit the same limit on #154:
// 111 connected, successful pulls averaging 36 s in the second minute, then a cascade of 60 s failures.
// Keep at most eight newly notified sockets in a 60 s window, leaving room for launcher pulls, checkout
// sync, reconnects and retries. Installed desktops can fetch more than once per notice.
const ROLLOUT_WAVE = 2;
const ROLLOUT_INTERVAL_MS = 15_000;
const ROLLOUT_KEY = "rollout";

type Versions = { main: string | null; rune: string | null };
type Upstream = Versions & { release: Versions };
type PublishedRecord = { version: string | null; versions?: Versions; checkedAt: number; releases?: Record<string, string> };

type ReleasesSnapshot = { body: string; etag: string };
type TimedReleasesSnapshot = ReleasesSnapshot & { expiresAt: number };
// `told`: the rollout this desktop has been told (absent = connected before rollouts were tracked).
type SocketAttachment = { closed?: boolean; told?: number };
// `seq` counts version changes; `held` is the frame desktops that haven't been told yet still see, until `done`.
type Rollout = { seq: number; held: string | null; done: boolean };

const encoder = new TextEncoder();

const sleep = (ms: number) => Effect.runPromise(Effect.sleep(ms));

const versionsOf = (record: PublishedRecord): Versions =>
  record.versions ?? { main: record.version, rune: null };

const frame = (record: PublishedRecord) => {
  const versions = versionsOf(record);
  return JSON.stringify({ t: "published", version: versions.main, versions } satisfies AppSourceReleaseFrame);
};

const etagFor = async (body: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return `"${hex}"`;
};

const etagMatches = (ifNoneMatch: string | null, etag: string | null): boolean => {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = etag.replace(/^W\//u, "");
  return trimmed.split(",").some((part) => part.trim().replace(/^W\//u, "") === target);
};

const releasesResponse = (request: Request, snapshot: ReleasesSnapshot, maxAgeSeconds: number): Response => {
  const boundedMaxAge = Math.max(0, Math.min(Math.floor(RELEASES_GET_CACHE_TTL_MS / 1000), Math.floor(maxAgeSeconds)));
  const headers: Record<string, string> = {
    "cache-control": `public, max-age=${boundedMaxAge}`,
    etag: snapshot.etag,
  };
  if (etagMatches(request.headers.get("if-none-match"), snapshot.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(snapshot.body, {
    status: 200,
    headers: { ...headers, "content-type": "application/json" },
  });
};

const isSocketClosed = (socket: WebSocket): boolean => {
  if (socket.readyState !== WebSocket.OPEN) return true;
  try {
    const attachment = (
      socket as WebSocket & { deserializeAttachment?: () => unknown }
    ).deserializeAttachment?.() as SocketAttachment | null | undefined;
    return attachment?.closed === true;
  } catch {
    return false;
  }
};

const attachmentOf = (socket: WebSocket): SocketAttachment => {
  try {
    const value = (
      socket as WebSocket & { deserializeAttachment?: () => unknown }
    ).deserializeAttachment?.() as SocketAttachment | null | undefined;
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
};

const attach = (socket: WebSocket, value: SocketAttachment): void => {
  try {
    (
      socket as WebSocket & { serializeAttachment?: (value: unknown) => void }
    ).serializeAttachment?.(value);
  } catch {
  }
};

const markSocketClosed = (socket: WebSocket): void => {
  attach(socket, { ...attachmentOf(socket), closed: true });
};

export class AppReleaseChannel extends DurableObject<Env> {
  private checking: { promise: Promise<PublishedRecord>; read: { at: number | null } } | null = null;
  private loaded = false;
  private cachedRecord: PublishedRecord | null = null;
  private persistedCheckedAt = 0;
  private lastCheckedAt = 0;
  private lastCheckFailedAt = 0;
  private cachedFrame: string | null = null;
  private cachedReleases: ReleasesSnapshot | null = null;
  private rolloutRead = false;
  private rollout: Rollout | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(SOCKET_KEEPALIVE_PING, SOCKET_KEEPALIVE_PONG),
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return this.acceptDesktop();
    }
    if (request.method === "POST") {
      const record = await this.check(Date.now());
      return Response.json({ version: record.version, versions: versionsOf(record) }, { headers: { "cache-control": "no-store" } });
    }
    if (request.method === "GET") {
      const snapshot = await this.releasesSnapshot();
      return releasesResponse(request, snapshot, RELEASES_GET_CACHE_TTL_MS / 1000);
    }
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { allow: "GET, POST" } });
  }

  private async acceptDesktop(): Promise<Response> {
    let record = this.record();
    if (!record) record = await this.check().catch(() => null);
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    const rollout = this.rolloutState();
    if (rollout && !rollout.done && rollout.held) {
      // Mid-rollout (a reconnect after a deploy, a desktop starting): what it already had, and its turn in a wave.
      server.send(rollout.held);
      attach(server, { told: rollout.seq - 1 });
    } else {
      if (record) server.send(this.cachedFrame ?? frame(record));
      attach(server, { told: rollout?.seq ?? 0 });
    }
    const now = Date.now();
    if (
      !this.checking &&
      record &&
      now - this.lastCheckedAt > STALE_RECORD_MS &&
      now - this.lastCheckFailedAt >= CHECK_FAILURE_BACKOFF_MS
    ) {
      this.ctx.waitUntil(this.check().catch(() => {}));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private record(): PublishedRecord | null {
    if (!this.loaded) {
      const stored = this.ctx.storage.kv.get<PublishedRecord>(RECORD_KEY) ?? null;
      this.loaded = true;
      this.cachedRecord = stored;
      this.persistedCheckedAt = stored?.checkedAt ?? 0;
      this.lastCheckedAt = stored?.checkedAt ?? 0;
      this.cachedFrame = stored ? frame(stored) : null;
    }
    return this.cachedRecord;
  }

  private async releasesSnapshot(): Promise<ReleasesSnapshot> {
    const current = this.record();
    if (this.cachedReleases) return this.cachedReleases;
    const times: AppSourceReleaseTimes = { releases: current?.releases ?? {} };
    const body = JSON.stringify(times);
    const snapshot: ReleasesSnapshot = { body, etag: await etagFor(body) };
    this.cachedReleases = snapshot;
    return snapshot;
  }

  private check(notBefore?: number): Promise<PublishedRecord> {
    const running = this.checking;
    if (running) {
      const { at } = running.read;
      const fresh = notBefore === undefined || at === null || at > notBefore;
      return fresh
        ? running.promise
        : running.promise.catch(() => null).then(() => this.check(notBefore));
    }
    const read: { at: number | null } = { at: null };
    const promise = (async () => {
      const previous = this.record();
      const wait = previous ? this.lastCheckedAt + MIN_CHECK_INTERVAL_MS - Date.now() : 0;
      if (wait > 0) await sleep(wait);
      read.at = Date.now();
      let upstream: Upstream;
      try {
        upstream = await this.readUpstream();
      } catch (error) {
        this.lastCheckFailedAt = Date.now();
        log("error", "app_source_release_check_failed", { message: errorMessage(error) });
        throw error;
      }
      this.lastCheckFailedAt = 0;
      const versions: Versions = { main: upstream.main, rune: upstream.rune };
      const version = versions.main;
      const before = previous ? versionsOf(previous) : { main: null, rune: null };
      const previousFrame = previous ? (this.cachedFrame ?? frame(previous)) : null;
      let releases = previous?.releases ?? {};
      let releasesChanged = false;
      if (previous) {
        for (const branch of ["rune", "main"] as const) {
          const release = upstream.release[branch];
          if (versions[branch] === before[branch] || !release || releases[release]) continue;
          const at = new Date().toISOString();
          releases = Object.fromEntries([...Object.entries(releases), [release, at]].slice(-RELEASE_TIMES_KEPT));
          releasesChanged = true;
          log("info", "app_source_release_live", { release, branch, tip: versions[branch], at });
        }
      }
      const checkedAt = Date.now();
      const versionsChanged = versions.main !== before.main || versions.rune !== before.rune;
      const next: PublishedRecord = { version, versions, checkedAt, releases };
      this.cachedRecord = next;
      this.lastCheckedAt = checkedAt;

      const changed = !previous || versionsChanged || releasesChanged;
      if (changed) {
        this.cachedFrame = frame(next);
        if (!previous || releasesChanged) this.cachedReleases = null;
        this.ctx.storage.kv.put(RECORD_KEY, next);
        this.persistedCheckedAt = checkedAt;
      } else if (checkedAt - this.persistedCheckedAt >= STALE_RECORD_MS) {
        this.ctx.storage.kv.put(RECORD_KEY, next);
        this.persistedCheckedAt = checkedAt;
      }

      if (versionsChanged) {
        const rollout: Rollout = { seq: (this.rolloutState()?.seq ?? 0) + 1, held: previousFrame, done: false };
        this.saveRollout(rollout);
        const { told, waiting } = await this.tellWave();
        log("info", "app_source_release_published", {
          version,
          previous: previous?.version ?? null,
          sockets: told + waiting,
          told,
        });
      }
      return next;
    })().finally(() => {
      if (this.checking?.promise === promise) this.checking = null;
    });
    this.checking = { promise, read };
    return promise;
  }

  private async readUpstream(): Promise<Upstream> {
    let repo: ArtifactsRepo;
    try {
      repo = await this.env.ARTIFACTS.get(UPSTREAM_REPO);
    } catch (error) {
      if (error instanceof Error && (error as { code?: unknown }).code === "NOT_FOUND") {
        return { main: null, rune: null, release: { main: null, rune: null } };
      }
      throw error;
    }
    const tipOf = async (ref: string): Promise<{ hash: string | null; release: string | null }> => {
      try {
        const [tip] = await repo.log({ ref, limit: 1 });
        return { hash: tip?.hash ?? null, release: tip?.message.match(RELEASE_TRAILER)?.[1] ?? null };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "NOT_FOUND" || /not found|unknown ref|no such|does not exist/i.test(errorMessage(error))) {
          return { hash: null, release: null };
        }
        throw error;
      }
    };
    try {
      const [main, rune] = await Promise.all([tipOf(LEGACY_UPSTREAM_BRANCH), tipOf(RUNE_UPSTREAM_BRANCH)]);
      return { main: main.hash, rune: rune.hash, release: { main: main.release, rune: rune.release } };
    } finally {
      (repo as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
    }
  }

  private rolloutState(): Rollout | null {
    if (!this.rolloutRead) {
      this.rollout = this.ctx.storage.kv.get<Rollout>(ROLLOUT_KEY) ?? null;
      this.rolloutRead = true;
    }
    return this.rollout;
  }

  private saveRollout(rollout: Rollout) {
    this.rollout = rollout;
    this.rolloutRead = true;
    this.ctx.storage.kv.put(ROLLOUT_KEY, rollout);
  }

  /** Tells the next few desktops that haven't heard of the current version yet, and books the next wave. */
  private async tellWave(): Promise<{ told: number; waiting: number }> {
    const rollout = this.rolloutState();
    const record = this.record();
    if (!rollout || rollout.done || !record) return { told: 0, waiting: 0 };
    const payload = this.cachedFrame ?? frame(record);
    const waiting = this.ctx
      .getWebSockets()
      .filter((socket) => !isSocketClosed(socket) && (attachmentOf(socket).told ?? -1) < rollout.seq);
    // A different few first each time, so no desktop is always the last to hear.
    for (let i = waiting.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [waiting[i], waiting[j]] = [waiting[j]!, waiting[i]!];
    }
    const wave = waiting.slice(0, ROLLOUT_WAVE);
    let told = 0;
    for (const socket of wave) {
      attach(socket, { ...attachmentOf(socket), told: rollout.seq });
      try {
        socket.send(payload);
        told += 1;
      } catch {
      }
    }
    const left = waiting.length - wave.length;
    if (left > 0) {
      await this.ctx.storage.setAlarm(Date.now() + ROLLOUT_INTERVAL_MS);
    } else {
      this.saveRollout({ ...rollout, held: null, done: true });
      log("info", "app_source_release_rolled_out", { seq: rollout.seq });
    }
    return { told, waiting: left };
  }

  async alarm(): Promise<void> {
    await this.tellWave();
  }

  webSocketMessage(): void {
    // Desktops only send keepalives, which the platform answers.
  }

  webSocketClose(socket: WebSocket, code: number): void {
    markSocketClosed(socket);
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
    }
  }

  webSocketError(socket: WebSocket): void {
    markSocketClosed(socket);
    try {
      socket.close(1011, "error");
    } catch {
    }
  }
}

const RELEASES_GET_CACHE_MAX_HOSTS = 32;

// Values only, never a shared in-flight promise: another request can't await it once its own request has ended.
type WorkerReleasesState = {
  entries: Map<string, TimedReleasesSnapshot>;
  epoch: Map<string, number>;
};

const workerReleasesState = new WeakMap<object, WorkerReleasesState>();

const releasesStateFor = (ns: object): WorkerReleasesState => {
  let state = workerReleasesState.get(ns);
  if (!state) {
    state = { entries: new Map(), epoch: new Map() };
    workerReleasesState.set(ns, state);
  }
  return state;
};

const releasesCacheKey = (host: string) => `https://app-source-releases.internal/${host || "default"}/releases`;

const openReleasesCache = async (): Promise<Cache | null> => {
  try {
    return typeof caches === "undefined" ? null : await caches.open(RELEASES_CACHE_NAME);
  } catch {
    return null;
  }
};

const remainingEdgeReleaseMs = (response: Response, now: number): number => {
  let remaining = Number.POSITIVE_INFINITY;
  const cachedAtRaw = response.headers.get(RELEASES_CACHED_AT_HEADER);
  if (cachedAtRaw !== null) {
    const cachedAt = Number(cachedAtRaw);
    if (Number.isFinite(cachedAt) && cachedAt > 0) {
      remaining = Math.min(remaining, cachedAt + RELEASES_GET_CACHE_TTL_MS - now);
    }
  }
  const ageRaw = response.headers.get("age");
  if (ageRaw !== null) {
    const ageSec = Number(ageRaw);
    if (Number.isFinite(ageSec) && ageSec >= 0) {
      remaining = Math.min(remaining, RELEASES_GET_CACHE_TTL_MS - ageSec * 1000);
    }
  }
  if (!Number.isFinite(remaining)) return 0;
  return Math.max(0, Math.min(RELEASES_GET_CACHE_TTL_MS, remaining));
};

const storeReleasesEntry = (state: WorkerReleasesState, host: string, snapshot: TimedReleasesSnapshot): void => {
  if (!state.entries.has(host) && state.entries.size >= RELEASES_GET_CACHE_MAX_HOSTS) {
    state.entries.clear();
  }
  state.entries.set(host, snapshot);
};

const fetchReleasesSnapshot = async (
  env: Env,
  url: URL,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<TimedReleasesSnapshot | null> => {
  const host = url.host || "default";
  const state = releasesStateFor(env.APP_RELEASES);
  const now = Date.now();
  const cached = state.entries.get(host);
  if (cached && cached.expiresAt > now) {
    return cached;
  }
  if (cached) state.entries.delete(host);

  const key = releasesCacheKey(host);
  const gen = state.epoch.get(host) ?? 0;
  const cache = await openReleasesCache();
  const edgeHit = await cache?.match(key).catch(() => undefined);
  if (edgeHit && edgeHit.ok) {
    const hitNow = Date.now();
    const remainingMs = remainingEdgeReleaseMs(edgeHit, hitNow);
    if (remainingMs > 0) {
      const body = await edgeHit.text();
      const etag = edgeHit.headers.get("etag") ?? (await etagFor(body));
      const snapshot: TimedReleasesSnapshot = { body, etag, expiresAt: hitNow + remainingMs };
      if ((state.epoch.get(host) ?? 0) === gen) storeReleasesEntry(state, host, snapshot);
      return snapshot;
    }
    await edgeHit.body?.cancel().catch(() => {});
  }

  const channel = env.APP_RELEASES.get(env.APP_RELEASES.idFromName(OBJECT_NAME));
  const response = await channel.fetch(new Request(url.toString(), { method: "GET" }));
  if (!response.ok) return null;
  const body = await response.text();
  const etag = response.headers.get("etag") ?? (await etagFor(body));
  const storedAt = Date.now();
  const snapshot: TimedReleasesSnapshot = { body, etag, expiresAt: storedAt + RELEASES_GET_CACHE_TTL_MS };
  if ((state.epoch.get(host) ?? 0) === gen) {
    storeReleasesEntry(state, host, snapshot);
    if (cache) {
      const write = cache
        .put(
          key,
          new Response(body, {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cache-control": RELEASES_CACHE_CONTROL_FULL,
              etag,
              [RELEASES_CACHED_AT_HEADER]: String(storedAt),
            },
          }),
        )
        .catch(() => {});
      if (waitUntil) waitUntil(write);
      else await write;
    }
  }
  return snapshot;
};

export const handleAppSourceReleases = async (
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response | null> => {
  const url = new URL(request.url);
  if (url.pathname !== APP_SOURCE_RELEASES_PATH) return null;
  if (request.method !== "GET" && request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { allow: "GET, POST" } });
  }

  const isWebSocket = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (request.method === "GET" && !isWebSocket) {
    try {
      const snapshot = await fetchReleasesSnapshot(
        env,
        url,
        ctx ? (promise) => ctx.waitUntil(promise) : undefined,
      );
      if (snapshot) {
        const remainingMs = snapshot.expiresAt - Date.now();
        if (remainingMs > 0) {
          return releasesResponse(request, snapshot, Math.floor(remainingMs / 1000));
        }
      }
    } catch (error) {
      log("error", "app_source_releases_failed", { message: errorMessage(error) });
      return Response.json(
        { error: "Stella's release channel is not available right now.", retryable: true },
        { status: 503, headers: { "retry-after": "30" } },
      );
    }
  }

  const channel = env.APP_RELEASES.get(env.APP_RELEASES.idFromName(OBJECT_NAME));
  try {
    const response = await channel.fetch(request);
    if (request.method === "POST" && response.ok) {
      const host = url.host || "default";
      const state = releasesStateFor(env.APP_RELEASES);
      state.epoch.set(host, (state.epoch.get(host) ?? 0) + 1);
      state.entries.delete(host);
      const cache = await openReleasesCache();
      await cache?.delete(releasesCacheKey(host)).catch(() => {});
    }
    return response;
  } catch (error) {
    log("error", "app_source_releases_failed", { message: errorMessage(error) });
    return Response.json(
      { error: "Stella's release channel is not available right now.", retryable: true },
      { status: 503, headers: { "retry-after": "30" } },
    );
  }
};
