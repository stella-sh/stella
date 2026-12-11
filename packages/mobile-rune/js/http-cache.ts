/// <reference path="./natives.d.ts" />
// The app's HTTP cache for its own fetches (js/polyfills.ts). The phone's native request layer is
// built with `reloadIgnoringLocalCacheData` (ios/StellaRune/JSRuntime.swift), so nothing below the JS
// ever kept a response: every GET downloaded its whole body again, whatever its Cache-Control, ETag
// or Last-Modified said (the model list, emotes, a reply's web pictures on every launch and mount).
// This keeps them as a browser's private cache would (RFC 9111):
//
// - a response still fresh (max-age / Expires) is answered from the phone with no request;
// - a stale one with a validator is asked for again with If-None-Match / If-Modified-Since, and a
//   304 answers with the kept body (its headers refreshed);
// - within `stale-while-revalidate` the kept body answers at once and the check runs behind it.
//
// Only GETs without a body, Range or the caller's own conditionals; never `no-store`, Set-Cookie,
// `Vary: *`, event streams or presigned URLs (a new signature each time: Drive files have their own
// caches by version). A request with Authorization is kept under the account it names (the token's
// `sub`, so a refreshed token still finds it), and every entry goes when the account does
// (ui/servers/account-files.ts). Bodies are files in the app's caches folder, bounded by size and
// count, least recently used first.

const MAX_BYTES = 24 * 1024 * 1024;
const MAX_ENTRIES = 600;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
/** An entry not used for this long goes when the index is read. */
const MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const SAVE_AFTER_MS = 1_500;
/** A last-used time is written again only once it is this stale. */
const TOUCH_AFTER_MS = 60_000;
const INDEX_VERSION = 1;

type Stored = {
  file: string;
  url: string;
  status: number;
  headers: Record<string, string>;
  /** The request's values of the headers the response varies on (Authorization as its account). */
  vary?: Record<string, string>;
  /** When it was received or last revalidated, and its Age then (s). */
  at: number;
  age: number;
  bytes: number;
  used: number;
};

type HeaderReader = { get(name: string): string | null };

export type HttpCachePlan = {
  key: string;
  /** A kept response for the request (its body read), to answer with or revalidate. */
  stored: Stored | null;
  body: Uint8Array | null;
  /** Answer with the kept response now; with `revalidate`, check it behind (stale-while-revalidate). */
  serve: boolean;
  revalidate: boolean;
  /** Headers that make the request conditional on the kept response. */
  conditional: Record<string, string> | null;
  vary: (names: string[]) => Record<string, string>;
};

const N = () => __native as any;
const folder = () => `${N().env.caches}/http-cache`;
const indexPath = () => `${folder()}/index.json`;

let index: Map<string, Stored> | null = null;
let total = 0;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const entries = (): Map<string, Stored> => {
  if (index) return index;
  index = new Map();
  total = 0;
  try {
    const parsed = JSON.parse(N().readText(indexPath()) ?? "{}") as { version?: number; entries?: [string, Stored][] };
    if (parsed.version === INDEX_VERSION && Array.isArray(parsed.entries)) {
      const now = Date.now();
      for (const [key, entry] of parsed.entries) {
        if (!entry || typeof entry.file !== "string" || now - entry.used > MAX_IDLE_MS) continue;
        index.set(key, entry);
        total += entry.bytes;
      }
    }
  } catch {}
  return index;
};

const write = (path: string, data: Uint8Array | string) => {
  const n = N();
  if (n.writeFileLater) n.writeFileLater(path, data);
  else n.writeFile(path, data);
};

const save = () => {
  saveTimer = null;
  write(indexPath(), JSON.stringify({ version: INDEX_VERSION, entries: [...entries()] }));
};
const saveSoon = () => {
  saveTimer ??= setTimeout(save, SAVE_AFTER_MS);
};

const drop = (key: string) => {
  const entry = entries().get(key);
  if (!entry) return;
  entries().delete(key);
  total -= entry.bytes;
  N().removeFile(`${folder()}/${entry.file}`);
};

/** `a, b=1, c="x"` → { a: true, b: "1", c: "x" } (names lowercased). */
const directives = (value: string | null | undefined): Map<string, string | true> => {
  const out = new Map<string, string | true>();
  if (!value) return out;
  for (const part of value.split(",")) {
    const eq = part.indexOf("=");
    const name = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (!name) continue;
    out.set(name, eq < 0 ? true : part.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1"));
  }
  return out;
};
const seconds = (v: string | true | undefined): number | null => {
  if (typeof v !== "string" || !/^\d+$/.test(v)) return null;
  return Number(v);
};

const hex = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += (bytes[i]! + 256).toString(16).slice(1);
  return s;
};
const digest = (text: string) => hex(N().digest("SHA-256", new TextEncoder().encode(text)));

/** Whose request it is: the account a bearer token names, not the token, so a refreshed token keeps the cache. */
let lastAuth: [string, string] | null = null;
const subjectOf = (auth: string | null): string => {
  if (!auth) return "";
  if (lastAuth?.[0] === auth) return lastAuth[1];
  let subject: string | null = null;
  const jwt = /^Bearer\s+[\w-]+\.([\w-]+)\.[\w-]*$/i.exec(auth.trim());
  if (jwt) {
    try {
      const b64 = jwt[1]!.replace(/-/g, "+").replace(/_/g, "/");
      const claims = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4))) as { sub?: unknown; iss?: unknown };
      if (typeof claims.sub === "string" && claims.sub) subject = `sub:${String(claims.iss ?? "")}:${claims.sub}`;
    } catch {}
  }
  subject ??= `auth:${digest(auth).slice(0, 32)}`;
  lastAuth = [auth, subject];
  return subject;
};

const headerValue = (headers: HeaderReader, name: string): string =>
  name === "authorization" ? subjectOf(headers.get("authorization")) : (headers.get(name) ?? "");

/** Query parameters of presigned URLs (S3/R2, CloudFront, GCS): each signing is a new URL for the same bytes. */
const PRESIGNED = /[?&](x-amz-signature|x-amz-credential|x-goog-signature|signature|key-pair-id)=/i;

const lifetimeOf = (headers: Record<string, string>): number => {
  const cc = directives(headers["cache-control"]);
  if (cc.has("no-cache")) return 0;
  const maxAge = seconds(cc.get("max-age"));
  if (maxAge !== null) return maxAge;
  const expires = headers.expires ? Date.parse(headers.expires) : NaN;
  if (!Number.isFinite(expires)) return 0;
  const date = headers.date ? Date.parse(headers.date) : NaN;
  return Math.max(0, (expires - (Number.isFinite(date) ? date : Date.now())) / 1000);
};

const readBody = (entry: Stored): Uint8Array | null => {
  try {
    const bytes = N().readFile(`${folder()}/${entry.file}`) as Uint8Array | null;
    return bytes && bytes.byteLength === entry.bytes ? bytes : null;
  } catch {
    return null;
  }
};

/**
 * How the cache takes part in a request, or null when it doesn't (not a plain GET, or the caller
 * asked it not to). `cache` is the request's `cache` mode.
 */
export function httpCachePlan(method: string, url: string, headers: HeaderReader, cache: string): HttpCachePlan | null {
  if (method !== "GET" || !/^https?:/i.test(url) || PRESIGNED.test(url)) return null;
  if (cache === "no-store" || cache === "reload") return null;
  if (headers.get("range") || headers.get("if-none-match") || headers.get("if-modified-since") || headers.get("if-match")) return null;
  const requestCc = directives(headers.get("cache-control"));
  if (requestCc.has("no-store")) return null;
  const key = `${url}\n${subjectOf(headers.get("authorization"))}`;
  const vary = (names: string[]) => Object.fromEntries(names.map((name) => [name, headerValue(headers, name)]));
  const plan: HttpCachePlan = { key, stored: null, body: null, serve: false, revalidate: false, conditional: null, vary };
  const stored = entries().get(key);
  if (!stored) return plan;
  if (stored.vary && Object.entries(stored.vary).some(([name, value]) => headerValue(headers, name) !== value)) return plan;
  const now = Date.now();
  const age = stored.age + Math.max(0, now - stored.at) / 1000;
  const lifetime = lifetimeOf(stored.headers);
  const mustCheck =
    cache === "no-cache" || requestCc.has("no-cache") || seconds(requestCc.get("max-age")) === 0 || /no-cache/i.test(headers.get("pragma") ?? "");
  const anyKept = cache === "force-cache" || cache === "only-if-cached";
  const fresh = anyKept || (!mustCheck && age < lifetime);
  const swr = seconds(directives(stored.headers["cache-control"]).get("stale-while-revalidate")) ?? 0;
  const staleOk = !fresh && !mustCheck && cache === "default" && age < lifetime + swr;
  const etag = stored.headers.etag;
  const lastModified = stored.headers["last-modified"];
  if (!fresh && !staleOk && !etag && !lastModified) return plan;
  const body = readBody(stored);
  if (!body) {
    drop(key);
    saveSoon();
    return plan;
  }
  plan.stored = stored;
  plan.body = body;
  plan.serve = fresh || staleOk;
  plan.revalidate = staleOk;
  if (!fresh && (etag || lastModified)) plan.conditional = { ...(etag ? { "if-none-match": etag } : {}), ...(lastModified ? { "if-modified-since": lastModified } : {}) };
  if (plan.serve && now - stored.used > TOUCH_AFTER_MS) {
    stored.used = now;
    saveSoon();
  }
  return plan;
}

/** Whether a response to a planned request should be kept (its body then goes to `httpCacheStore`). */
export function httpCacheStorable(status: number, headers: Record<string, string>): boolean {
  if (status !== 200) return false;
  const cc = directives(headers["cache-control"]);
  if (cc.has("no-store") || headers["set-cookie"] !== undefined) return false;
  if ((headers.vary ?? "").split(",").some((v) => v.trim() === "*")) return false;
  if (/^text\/event-stream/i.test(headers["content-type"] ?? "")) return false;
  const length = Number(headers["content-length"]);
  if (Number.isFinite(length) && length > MAX_ENTRY_BYTES) return false;
  return lifetimeOf(headers) > 0 || !!headers.etag || !!headers["last-modified"];
}

/** Keeps a whole 200 response for the plan's request. */
export function httpCacheStore(plan: HttpCachePlan, url: string, status: number, headers: Record<string, string>, body: Uint8Array): void {
  if (body.byteLength > MAX_ENTRY_BYTES) return;
  const map = entries();
  drop(plan.key);
  const varyNames = (headers.vary ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  const file = `${digest(plan.key).slice(0, 40)}.bin`;
  const now = Date.now();
  write(`${folder()}/${file}`, body);
  map.set(plan.key, {
    file,
    url,
    status,
    headers,
    ...(varyNames.length ? { vary: plan.vary(varyNames) } : {}),
    at: now,
    age: seconds(headers.age) ?? 0,
    bytes: body.byteLength,
    used: now,
  });
  total += body.byteLength;
  if (total > MAX_BYTES || map.size > MAX_ENTRIES) {
    const oldest = [...map.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [key] of oldest) {
      if (total <= MAX_BYTES * 0.9 && map.size <= MAX_ENTRIES * 0.9) break;
      if (key !== plan.key) drop(key);
    }
  }
  saveSoon();
}

/** A 304 for the plan's conditional request: the kept response, its headers refreshed from the 304's. */
export function httpCacheRevalidated(plan: HttpCachePlan, headers: Record<string, string>): { status: number; headers: Record<string, string>; body: Uint8Array } | null {
  const stored = plan.stored;
  if (!stored || !plan.body || entries().get(plan.key) !== stored) return null;
  const merged = { ...stored.headers };
  for (const [name, value] of Object.entries(headers)) {
    if (name === "content-length" || name === "content-encoding" || name === "transfer-encoding" || name === "content-range") continue;
    merged[name] = value;
  }
  const now = Date.now();
  stored.headers = merged;
  stored.at = now;
  stored.age = seconds(headers.age) ?? 0;
  stored.used = now;
  saveSoon();
  return { status: stored.status, headers: merged, body: plan.body };
}

/** A successful unsafe request to a URL makes what is kept for it stale (RFC 9111 §4.4). */
export function httpCacheInvalidate(url: string): void {
  if (!index || index.size === 0) return;
  let dropped = false;
  for (const [key, entry] of index) {
    if (entry.url === url) {
      drop(key);
      dropped = true;
    }
  }
  if (dropped) saveSoon();
}

/** Everything kept goes (the account went). */
export function forgetHttpCache(): void {
  for (const key of [...entries().keys()]) drop(key);
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  save();
}