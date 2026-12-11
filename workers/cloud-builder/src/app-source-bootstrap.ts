import type { AppSourceRemote } from "@stella/contracts/backend/app-source";
import { errorMessage, log } from "./build-session/shared/keys.js";

export const APP_SOURCE_BOOTSTRAP_PATH = "/api/app-source/bootstrap";

const UPSTREAM_REPO = "upstream";
const TOKEN_TTL_SECONDS = 60 * 60;
// Short refresh cap so a revoked upstream token is never stranded for the full token lifetime,
// while single-flight + 5-minute reuse still collapses concurrent boots and owner `remotes` calls.
const MAX_CACHE_TTL_MS = 5 * 60_000;
const MIN_REMAINING_MS = 10 * 60_000;
const CACHE_NAME = "stella-app-source-bootstrap-v1";
const CACHED_AT_HEADER = "x-stella-cached-at";
const cacheKey = (host: string) => `https://app-source-bootstrap.internal/${host}/upstream`;

type CachedUpstream = {
  value: AppSourceRemote;
  cacheUntil: number;
};

type UpstreamCacheState = {
  memo: CachedUpstream | null;
  inflight: Promise<AppSourceRemote> | null;
};

// Scoped per Artifacts binding so isolates sharing code (or tests/env swaps) never cross-talk, while
// bootstrap requests and OwnerGate appSource.remotes/access calls share one cached read token.
const stateByArtifacts = new WeakMap<Artifacts, UpstreamCacheState>();

const stateFor = (artifacts: Artifacts): UpstreamCacheState => {
  let state = stateByArtifacts.get(artifacts);
  if (!state) {
    state = { memo: null, inflight: null };
    stateByArtifacts.set(artifacts, state);
  }
  return state;
};

const tokenValid = (value: AppSourceRemote | null, now = Date.now()) =>
  value !== null && value.expiresAt - MIN_REMAINING_MS > now;

const entryFresh = (entry: CachedUpstream | null, now = Date.now()): entry is CachedUpstream =>
  entry !== null && entry.cacheUntil > now && tokenValid(entry.value, now);

const edgeCache = async (): Promise<Cache | null> => {
  try {
    return typeof caches === "undefined" ? null : await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
};

const remainingEdgeMs = (response: Response, now: number): number => {
  let remaining = Number.POSITIVE_INFINITY;
  const cachedAtRaw = response.headers.get(CACHED_AT_HEADER);
  if (cachedAtRaw !== null) {
    const cachedAt = Number(cachedAtRaw);
    if (Number.isFinite(cachedAt) && cachedAt > 0) {
      remaining = Math.min(remaining, cachedAt + MAX_CACHE_TTL_MS - now);
    }
  }
  const ageRaw = response.headers.get("age");
  if (ageRaw !== null) {
    const ageSec = Number(ageRaw);
    if (Number.isFinite(ageSec) && ageSec >= 0) {
      remaining = Math.min(remaining, MAX_CACHE_TTL_MS - ageSec * 1000);
    }
  }
  if (!Number.isFinite(remaining)) return 0;
  return Math.max(0, Math.min(MAX_CACHE_TTL_MS, remaining));
};

const readEdge = async (cache: Cache | null, key: string, now = Date.now()): Promise<CachedUpstream | null> => {
  const hit = await cache?.match(key).catch(() => undefined);
  if (!hit) return null;
  const remaining = remainingEdgeMs(hit, now);
  if (remaining <= 0) return null;
  const value = (await hit.json().catch(() => null)) as AppSourceRemote | null;
  if (
    !value ||
    typeof value.remote !== "string" ||
    typeof value.token !== "string" ||
    typeof value.expiresAt !== "number" ||
    !tokenValid(value, now)
  ) {
    return null;
  }
  const cacheUntil = Math.min(now + remaining, value.expiresAt - MIN_REMAINING_MS);
  return cacheUntil > now ? { value, cacheUntil } : null;
};

const mint = async (artifacts: Artifacts): Promise<AppSourceRemote> => {
  const repo = await artifacts.get(UPSTREAM_REPO);
  try {
    const [info, token] = await Promise.all([
      repo.info(),
      repo.createToken("read", TOKEN_TTL_SECONDS),
    ]);
    return {
      remote: info.remote,
      token: token.plaintext,
      expiresAt: Date.parse(token.expiresAt),
    };
  } finally {
    (repo as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
  }
};

export type ReadUpstreamOptions = {
  waitUntil?: (promise: Promise<unknown>) => void;
  forceRefresh?: boolean;
};

export const evictUpstreamRemote = async (artifacts: Artifacts, host: string): Promise<void> => {
  const state = stateByArtifacts.get(artifacts);
  if (state) {
    state.memo = null;
    state.inflight = null;
  }
  const cache = await edgeCache();
  await cache?.delete(cacheKey(host || "default")).catch(() => {});
};

/**
 * Shared read-only upstream remote + token, cached in isolate memory and the edge Cache API for at
 * most MAX_CACHE_TTL_MS with single-flight coalescing so concurrent boots and owner `remotes` calls
 * fan out one mint without stranding revoked tokens for the full token lifetime.
 */
export const readUpstreamRemote = async (
  artifacts: Artifacts,
  host: string,
  options?: ReadUpstreamOptions | ((promise: Promise<unknown>) => void),
): Promise<AppSourceRemote> => {
  const waitUntil = typeof options === "function" ? options : options?.waitUntil;
  const forceRefresh = typeof options === "function" ? false : options?.forceRefresh === true;
  const state = stateFor(artifacts);
  const now = Date.now();
  if (!forceRefresh) {
    if (entryFresh(state.memo, now)) return state.memo.value;
    if (state.inflight) return state.inflight;
  } else {
    state.memo = null;
    state.inflight = null;
  }

  const key = cacheKey(host || "default");
  const pending = (async (): Promise<AppSourceRemote> => {
    const cache = await edgeCache();
    if (!forceRefresh) {
      const cached = await readEdge(cache, key, Date.now());
      if (entryFresh(cached)) {
        state.memo = cached;
        return cached.value;
      }
    }
    const minted = await mint(artifacts);
    const storedAt = Date.now();
    const ttlMs = Math.max(0, Math.min(MAX_CACHE_TTL_MS, minted.expiresAt - MIN_REMAINING_MS - storedAt));
    if (ttlMs > 0) {
      state.memo = { value: minted, cacheUntil: storedAt + ttlMs };
    } else {
      state.memo = null;
    }
    if (cache) {
      const maxAge = Math.floor(ttlMs / 1000);
      if (maxAge > 0) {
        const write = cache
          .put(
            key,
            new Response(JSON.stringify(minted), {
              headers: {
                "content-type": "application/json",
                "cache-control": `max-age=${maxAge}`,
                [CACHED_AT_HEADER]: String(storedAt),
              },
            }),
          )
          .catch(() => {});
        if (waitUntil) waitUntil(write);
        else await write;
      } else if (forceRefresh) {
        await cache.delete(key).catch(() => {});
      }
    }
    return minted;
  })().finally(() => {
    if (state.inflight === pending) state.inflight = null;
  });

  state.inflight = pending;
  return pending;
};

// A first install opens Stella from a prebuilt app bundle when one is offered (the launcher's
// two-stage install; scripts/build-app-bundle.mjs). APP_BUNDLE_MANIFEST_URL points at the
// published app-bundle.json; unset, launchers clone and install as before.
const bundleOffer = (manifest: string | undefined) => {
  const url = manifest?.trim();
  return url?.startsWith("https://") ? { bundle: { manifest: url } } : {};
};

// The app bundle of each branch after main (app-source-channel.ts): launchers that follow `rune` take
// `channels.rune.bundle`, and older ones only ever see `bundle`, main's.
const channelOffers = (runeManifest: string | undefined) => {
  const rune = bundleOffer(runeManifest);
  return "bundle" in rune ? { channels: { rune } } : {};
};

export const handleAppSourceBootstrap = async (
  request: Request,
  env: { ARTIFACTS: Artifacts; APP_BUNDLE_MANIFEST_URL?: string; APP_BUNDLE_MANIFEST_URL_RUNE?: string },
  ctx?: ExecutionContext,
): Promise<Response | null> => {
  const url = new URL(request.url);
  if (url.pathname !== APP_SOURCE_BOOTSTRAP_PATH) return null;
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { allow: "POST" } });
  }
  const cacheControl = request.headers.get("cache-control")?.toLowerCase() ?? "";
  const forceRefresh =
    url.searchParams.get("refresh") === "1" ||
    cacheControl.includes("no-cache") ||
    cacheControl.includes("no-store");
  try {
    const upstream = await readUpstreamRemote(env.ARTIFACTS, url.host, {
      ...(ctx ? { waitUntil: (promise) => ctx.waitUntil(promise) } : {}),
      forceRefresh,
    });
    return Response.json(
      { upstream, ...bundleOffer(env.APP_BUNDLE_MANIFEST_URL), ...channelOffers(env.APP_BUNDLE_MANIFEST_URL_RUNE) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    log("error", "app_source_bootstrap_failed", { message: errorMessage(error) });
    return Response.json(
      { error: "Stella's source is not available right now.", retryable: true },
      { status: 503, headers: { "retry-after": "30" } },
    );
  }
};
