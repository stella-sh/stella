import openNext from "./.open-next/worker.js";
import { shortLinkResponse, shortLinkSource } from "./short-links.mjs";
import { recordDownload, siteEventResponse } from "./site-events.mjs";

const SHARED_CACHE_ONLY = /^s-maxage=\d+(, stale-while-revalidate=\d+)?$/;
const BROWSER_CACHE = "public, max-age=0, must-revalidate";
const IMAGE_CACHE =
  "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800";
const NON_CACHEABLE_CC = /(?:^|,)\s*(?:private|no-store|no-cache)\b/i;
const DIRECTIVE_TOKEN = /^[a-z0-9-]+$/i;
const DIGITS_ONLY = /^\d+$/;
const BYPASS_COOKIE =
  /(?:^|;\s*)(?:(?:__Secure-|__Host-)?(?:better-auth|session|auth|stella_session|token)|(?:__prerender_bypass|__next_preview_data)(?:\s*=|$|;))/i;
const BYPASS_REQUEST_HEADERS = [
  "Authorization",
  "RSC",
  "Next-Router-State-Tree",
  "Next-Router-Prefetch",
  "Next-Router-Segment-Prefetch",
  "Next-Action",
  "Next-Url",
  "Range",
  "x-prerender-revalidate",
  "x-prerender-revalidate-if-generated",
];
// Every Vary field permitted in caches.default is either handled by Cloudflare
// automatically (accept-encoding) or guaranteed absent on every cache-eligible
// request via BYPASS_REQUEST_HEADERS. Any other Vary dimension is unkeyed.
const ALLOWED_VARY_HEADERS = new Set([
  "accept-encoding",
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-url",
]);
const VALID_BUILD_ID = /^[A-Za-z0-9_-]{4,64}$/;
const TRACKING_PARAMS = new Set([
  "gclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "msclkid",
  "ttclid",
]);
const NO_EDGE_CACHE_EXACT = new Set(["/api", "/challenge", "/billing", "/crew", "/sign-in"]);
const NO_EDGE_CACHE_PREFIXES = [
  "/api/",
  "/download/",
  "/challenge/",
  "/auth/",
  "/billing/",
  "/crew/",
  "/sign-in/",
  "/canvas/",
  "/add-friend/",
  "/join/",
  "/chat-app/u/",
];
const CLIENT_CC_HEADER = "X-Stella-Client-CC";
const CLIENT_VARY_HEADER = "X-Stella-Client-Vary";
const MAX_STATIC_EDGE_TTL = 31536000;
const MAX_GONE_EDGE_TTL = 86400;

const TURNSTILE = "https://challenges.cloudflare.com";
const CLOUDFLARE_INSIGHTS_SCRIPT = "https://static.cloudflareinsights.com";
const CLOUDFLARE_INSIGHTS_CONNECT = "https://cloudflareinsights.com";
const GOOGLE_MAPS = {
  script: [
    "https://maps.googleapis.com",
    "https://*.googleapis.com",
    "https://*.gstatic.com",
    "https://*.google.com",
    "https://*.ggpht.com",
    "https://*.googleusercontent.com",
  ],
  connect: ["https://*.googleapis.com", "https://*.google.com", "https://*.gstatic.com"],
  frame: ["https://*.google.com"],
};
const DESKTOP_RENDERER = "stella-app:";
// The canvas host of a user's own renderer (/chat-app/u/<fork>/<id>/canvas-host.html, proxied from
// the backend) runs canvases under the canvas policy, as public/_headers gives the shared one; keep
// this equal to packages/contracts/canvas-host.ts (scripts/invariants checks it).
const CANVAS_HOST_POLICY =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://cdn.tailwindcss.com https://fonts.googleapis.com https://fonts.gstatic.com https://esm.sh; style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://cdn.tailwindcss.com https://fonts.googleapis.com https://fonts.gstatic.com https://esm.sh; font-src data: https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://cdn.tailwindcss.com https://fonts.googleapis.com https://fonts.gstatic.com https://esm.sh; img-src https: data: blob:; media-src https: data: blob:; connect-src https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://cdn.tailwindcss.com https://fonts.googleapis.com https://fonts.gstatic.com https://esm.sh; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

const backendOrigins = (env) =>
  String(env?.CSP_BACKEND_ORIGINS ?? "")
    .split(/\s+/)
    .filter((value) => /^https:\/\/[a-z0-9.-]+$/i.test(value));

const policy = (directives) =>
  Object.entries(directives)
    .map(([name, sources]) => (sources.length ? `${name} ${sources.join(" ")}` : name))
    .join("; ");

const sitePolicy = (env, frameAncestors) => {
  const backends = backendOrigins(env);
  return policy({
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", CLOUDFLARE_INSIGHTS_SCRIPT, TURNSTILE],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", "https:"],
    "media-src": ["'self'", "blob:", "https:"],
    "font-src": ["'self'", "data:"],
    "connect-src": [
      "'self'",
      ...backends,
      ...backends.map((origin) => origin.replace(/^https:/, "wss:")),
      CLOUDFLARE_INSIGHTS_CONNECT,
      TURNSTILE,
    ],
    "frame-src": ["'self'", TURNSTILE],
    "worker-src": ["'self'", "blob:"],
    "manifest-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'", ...backends],
    "frame-ancestors": frameAncestors,
  });
};

const mapsEmbedPolicy = () =>
  policy({
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", "'unsafe-eval'", "blob:", ...GOOGLE_MAPS.script, CLOUDFLARE_INSIGHTS_SCRIPT],
    "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
    "img-src": ["'self'", "data:", "blob:", "https:"],
    "font-src": ["'self'", "data:", "https://fonts.gstatic.com"],
    "connect-src": ["'self'", "data:", "blob:", ...GOOGLE_MAPS.connect, CLOUDFLARE_INSIGHTS_CONNECT],
    "frame-src": [...GOOGLE_MAPS.frame],
    "worker-src": ["'self'", "blob:"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'self'", DESKTOP_RENDERER],
  });

const chatShellPolicy = () =>
  policy({
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", CLOUDFLARE_INSIGHTS_SCRIPT],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "https:"],
    "font-src": ["'self'", "data:"],
    "connect-src": ["'self'", CLOUDFLARE_INSIGHTS_CONNECT],
    "frame-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'self'"],
  });

const chatAppPolicy = () =>
  policy({
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://js.stripe.com", TURNSTILE, CLOUDFLARE_INSIGHTS_SCRIPT],
    "worker-src": ["'self'", "blob:"],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", "http:", "https:"],
    "media-src": ["'self'", "blob:", "data:", "https:"],
    "font-src": ["'self'", "data:"],
    "connect-src": ["'self'", "http:", "https:", "ws:", "wss:"],
    "frame-src": ["'self'", "http:", "https:"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'self'"],
  });

const MAPS_EMBED_HEADERS = { "Content-Security-Policy": mapsEmbedPolicy() };
const CHAT_SHELL_HEADERS = {
  "Content-Security-Policy": chatShellPolicy(),
  "X-Frame-Options": "SAMEORIGIN",
};
const CANVAS_HOST_HEADERS = {
  "Content-Security-Policy": CANVAS_HOST_POLICY,
  "X-Frame-Options": "SAMEORIGIN",
};
const CHAT_APP_HEADERS = {
  "Content-Security-Policy": chatAppPolicy(),
  "X-Frame-Options": "SAMEORIGIN",
};
const sitePolicyCache = new Map();

const sitePolicyHeaders = (env, deny) => {
  const key = String(env?.CSP_BACKEND_ORIGINS ?? "");
  let entry = sitePolicyCache.get(key);
  if (!entry) {
    if (sitePolicyCache.size >= 8) sitePolicyCache.clear();
    entry = {
      self: {
        "Content-Security-Policy": sitePolicy(env, ["'self'"]),
        "X-Frame-Options": "SAMEORIGIN",
      },
      deny: {
        "Content-Security-Policy": sitePolicy(env, ["'none'"]),
        "X-Frame-Options": "DENY",
      },
    };
    sitePolicyCache.set(key, entry);
  }
  return deny ? entry.deny : entry.self;
};

const securityHeaders = (pathname, env) => {
  if (pathname === "/maps/embed" || pathname.startsWith("/maps/embed/")) {
    return MAPS_EMBED_HEADERS;
  }
  if (pathname === "/chat" || pathname === "/chat/") {
    return CHAT_SHELL_HEADERS;
  }
  if (pathname.startsWith("/chat-app/") && pathname.endsWith("/canvas-host.html")) {
    return CANVAS_HOST_HEADERS;
  }
  if (pathname === "/chat-app" || pathname.startsWith("/chat-app/")) {
    return CHAT_APP_HEADERS;
  }
  if (pathname === "/challenge" || pathname.startsWith("/challenge/")) {
    return sitePolicyHeaders(env, true);
  }
  return sitePolicyHeaders(env, false);
};

const withHeaders = (response, changes, removals = []) => {
  const headers = new Headers(response.headers);
  for (const name of removals) headers.delete(name);
  for (const [name, value] of Object.entries(changes)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const stripWeak = (tag) => (tag.startsWith("W/") ? tag.slice(2) : tag);

const etagMatches = (ifNoneMatch, etag) => {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = stripWeak(etag.trim());
  for (const part of trimmed.split(",")) {
    if (stripWeak(part.trim()) === target) return true;
  }
  return false;
};

const notModifiedResponse = (headers) => {
  const h = new Headers(headers);
  h.delete("Content-Length");
  h.delete("Content-Encoding");
  return new Response(null, { status: 304, headers: h });
};

const fnv1a = (text) => {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

let resolvedBuildId = null;
let buildIdPromise = null;

const getBuildId = async (env) => {
  if (resolvedBuildId) return resolvedBuildId;
  if (!env?.ASSETS) return null;
  if (!buildIdPromise) {
    buildIdPromise = env.ASSETS.fetch("http://assets.local/BUILD_ID")
      .then(async (res) => {
        if (!res.ok) {
          await res.body?.cancel();
          return null;
        }
        const id = (await res.text()).trim();
        if (VALID_BUILD_ID.test(id)) {
          resolvedBuildId = id;
          return id;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        buildIdPromise = null;
      });
  }
  return buildIdPromise;
};

const isExcludedEdgePath = (pathname) => {
  if (NO_EDGE_CACHE_EXACT.has(pathname)) return true;
  for (const prefix of NO_EDGE_CACHE_PREFIXES) {
    if (pathname.startsWith(prefix)) return true;
  }
  return false;
};

const hasOnlyTrackingParams = (searchParams) => {
  for (const name of searchParams.keys()) {
    const lower = name.toLowerCase();
    if (!lower.startsWith("utm_") && !TRACKING_PARAMS.has(lower)) return false;
  }
  return true;
};

const edgeCacheKey = (request, url, buildId, env) => {
  if (!buildId) return null;
  const { pathname } = url;
  if (isExcludedEdgePath(pathname)) return null;
  const h = request.headers;
  for (const name of BYPASS_REQUEST_HEADERS) {
    if (h.has(name)) return null;
  }
  const cookie = h.get("Cookie");
  if (cookie && BYPASS_COOKIE.test(cookie)) return null;
  if (url.search && !hasOnlyTrackingParams(url.searchParams)) return null;
  const envTag = fnv1a(`${env?.NOINDEX === "1" ? "1" : "0"}|${String(env?.CSP_BACKEND_ORIGINS ?? "")}`);
  return new Request(`${url.origin}${pathname}?_eb=${buildId}&_ev=${envTag}`, { method: "GET" });
};

const isCacheableVary = (vary) => {
  if (!vary) return true;
  for (const part of vary.split(",")) {
    const field = part.trim().toLowerCase();
    if (!field) continue;
    if (!ALLOWED_VARY_HEADERS.has(field)) return false;
  }
  return true;
};

const parseNonNegativeSeconds = (val) => {
  if (val === null || !DIGITS_ONLY.test(val)) return null;
  const n = Number(val);
  return Number.isSafeInteger(n) ? n : null;
};

const parseOriginCacheTtl = (raw, maxTtl) => {
  if (!raw) return 0;
  let hasPublic = false;
  let hasSMaxAge = false;
  let sMaxAge = null;
  let hasMaxAge = false;
  let maxAge = null;

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const name = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    const val = eq === -1 ? null : trimmed.slice(eq + 1).trim();
    if (!DIRECTIVE_TOKEN.test(name)) continue;

    if (name === "private" || name === "no-store" || name === "no-cache") {
      return 0;
    }
    if (name === "public") {
      hasPublic = true;
    } else if (name === "s-maxage") {
      hasSMaxAge = true;
      const parsed = parseNonNegativeSeconds(val);
      const effective = parsed === null ? 0 : parsed;
      sMaxAge = sMaxAge === null ? effective : Math.min(sMaxAge, effective);
    } else if (name === "max-age") {
      hasMaxAge = true;
      const parsed = parseNonNegativeSeconds(val);
      const effective = parsed === null ? 0 : parsed;
      maxAge = maxAge === null ? effective : Math.min(maxAge, effective);
    }
  }

  // RFC 9111: s-maxage overrides max-age for shared caches; never fall back to max-age
  // when s-maxage is present with 0 or an invalid value.
  if (hasSMaxAge) {
    return sMaxAge !== null && sMaxAge > 0 ? Math.min(sMaxAge, maxTtl) : 0;
  }
  if (hasPublic && hasMaxAge && maxAge !== null && maxAge > 0) {
    return Math.min(maxAge, maxTtl);
  }
  return 0;
};

const edgeCacheTtl = (status, rawCacheControl, headers) => {
  if (status !== 200 && status !== 410) return 0;
  if (headers.has("Set-Cookie")) return 0;
  if (!isCacheableVary(headers.get("Vary"))) return 0;
  const ceiling = status === 410 ? MAX_GONE_EDGE_TTL : MAX_STATIC_EDGE_TTL;
  return parseOriginCacheTtl(rawCacheControl, ceiling);
};

const responseFromEdgeHit = async (request, hit) => {
  const headers = new Headers(hit.headers);
  const clientCC = headers.get(CLIENT_CC_HEADER);
  if (clientCC !== null) {
    headers.set("Cache-Control", clientCC);
    headers.delete(CLIENT_CC_HEADER);
  }
  const clientVary = headers.get(CLIENT_VARY_HEADER);
  if (clientVary !== null) {
    headers.set("Vary", clientVary);
    headers.delete(CLIENT_VARY_HEADER);
  }
  if (hit.status === 200 && etagMatches(request.headers.get("If-None-Match"), headers.get("ETag"))) {
    await hit.body?.cancel();
    return notModifiedResponse(headers);
  }
  if (request.method === "HEAD") {
    await hit.body?.cancel();
    return new Response(null, {
      status: hit.status,
      statusText: hit.statusText,
      headers,
    });
  }
  return new Response(hit.body, {
    status: hit.status,
    statusText: hit.statusText,
    headers,
  });
};

const imageCacheKey = (request, parsedUrl) => {
  const accept = request.headers.get("Accept") ?? "";
  const format = accept.includes("image/avif")
    ? "avif"
    : accept.includes("image/webp")
      ? "webp"
      : "original";
  const url = new URL(parsedUrl.toString());
  url.searchParams.set("_format", format);
  return new Request(url.toString(), { method: "GET" });
};

const optimizedImage = async (request, env, ctx, parsedUrl) => {
  const cache = caches.default;
  const key = imageCacheKey(request, parsedUrl);
  try {
    const hit = await cache.match(key);
    if (hit) {
      if (request.method === "HEAD") {
        await hit.body?.cancel();
        return new Response(null, {
          status: hit.status,
          statusText: hit.statusText,
          headers: hit.headers,
        });
      }
      return hit;
    }
  } catch {
  }
  const response = await openNext.fetch(request, env, ctx);
  if (response.status !== 200) return response;
  const cc = response.headers.get("Cache-Control");
  if (cc && NON_CACHEABLE_CC.test(cc)) return response;
  const cacheable = cc ? response : withHeaders(response, { "Cache-Control": IMAGE_CACHE });
  if (request.method === "GET") {
    ctx.waitUntil(cache.put(key, cacheable.clone()).catch(() => {}));
  }
  return cacheable;
};

const handle = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const isRead = request.method === "GET" || request.method === "HEAD";
    const shortLink = isRead ? shortLinkSource(pathname) : null;
    if (shortLink) return shortLinkResponse(request, env, shortLink);
    if (pathname === "/api/site-event") return siteEventResponse(request, env, url);
    if (isRead && pathname === "/_next/image") {
      return optimizedImage(request, env, ctx, url);
    }

    const cache = typeof caches !== "undefined" ? caches.default : null;
    let cacheKey = null;
    if (isRead && cache) {
      const buildId = await getBuildId(env);
      cacheKey = edgeCacheKey(request, url, buildId, env);
      if (cacheKey) {
        try {
          const hit = await cache.match(cacheKey);
          if (hit) return responseFromEdgeHit(request, hit);
        } catch {
        }
      }
    }

    const response = await openNext.fetch(request, env, ctx);
    if (response.status === 101) return response;
    if (pathname.startsWith("/download/")) recordDownload(request, env, response, url);

    const rawCacheControl = response.headers.get("Cache-Control");
    const headers = new Headers(response.headers);
    headers.delete("X-Powered-By");
    const sec = securityHeaders(pathname, env);
    for (const [name, value] of Object.entries(sec)) headers.set(name, value);
    if (pathname.startsWith("/api/") && !rawCacheControl) {
      headers.set("Cache-Control", "no-store");
    } else if (isRead && (!rawCacheControl || SHARED_CACHE_ONLY.test(rawCacheControl))) {
      headers.set("Cache-Control", BROWSER_CACHE);
    }
    if (pathname.startsWith("/chat-app/") && !headers.has("X-Content-Type-Options")) {
      headers.set("X-Content-Type-Options", "nosniff");
    }
    if (!headers.has("Referrer-Policy")) {
      headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    }

    const finalCC = headers.get("Cache-Control") ?? "";
    const notModified =
      isRead &&
      response.status === 200 &&
      !finalCC.includes("no-store") &&
      etagMatches(request.headers.get("If-None-Match"), headers.get("ETag"));
    const ttl =
      cache && cacheKey && request.method === "GET"
        ? edgeCacheTtl(response.status, rawCacheControl, headers)
        : 0;

    if (ttl > 0) {
      const storedHeaders = new Headers(headers);
      const clientCC = storedHeaders.get("Cache-Control");
      if (clientCC !== null) storedHeaders.set(CLIENT_CC_HEADER, clientCC);
      storedHeaders.set("Cache-Control", `public, max-age=${ttl}`);
      const clientVary = storedHeaders.get("Vary");
      if (clientVary !== null) {
        storedHeaders.set(CLIENT_VARY_HEADER, clientVary);
        storedHeaders.delete("Vary");
      }
      if (notModified) {
        const toStore = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: storedHeaders,
        });
        ctx.waitUntil(cache.put(cacheKey, toStore).catch(() => {}));
        return notModifiedResponse(headers);
      }
      const finalResponse = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
      const cloned = finalResponse.clone();
      const toStore = new Response(cloned.body, {
        status: response.status,
        statusText: response.statusText,
        headers: storedHeaders,
      });
      ctx.waitUntil(cache.put(cacheKey, toStore).catch(() => {}));
      return finalResponse;
    }

    if (notModified) {
      await response.body?.cancel();
      return notModifiedResponse(headers);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};

const worker = {
  async fetch(request, env, ctx) {
    const response = await handle.fetch(request, env, ctx);
    if (env?.NOINDEX !== "1" || response.status === 101) return response;
    return withHeaders(response, { "X-Robots-Tag": "noindex, nofollow" });
  },
};

export default worker;
