import { betterAuthKeys } from "./secret-rotation.js";

export const R2_PROXY_PATH_PREFIX = "/api/r2/";
export const R2_PROXY_MAX_PUT_BYTES = 100 * 1024 * 1024 - 1;

export class R2CopyPreconditionError extends Error {
  constructor(message = "R2 copy source changed before copy completed.") {
    super(message);
    this.name = "R2CopyPreconditionError";
  }
}

export type R2ProxyBucket = "drive" | "media" | "backup";

export type R2ProxySigner = {
  kind: "proxy";
  origin: string;
  alias: R2ProxyBucket;
  binding: R2Bucket;
  keys: string[];
};

const BINDINGS: Record<R2ProxyBucket, { binding: string; nameVar: string }> = {
  drive: { binding: "DRIVE", nameVar: "R2_DRIVE_BUCKET" },
  media: { binding: "MEDIA", nameVar: "R2_MEDIA_BUCKET" },
  backup: { binding: "BACKUP_BUCKET", nameVar: "R2_BACKUP_BUCKET" },
};

const read = (env: unknown, name: string): string => {
  const value = (env as Record<string, unknown>)[name];
  return typeof value === "string" ? value.trim() : "";
};

const encoder = new TextEncoder();

const base64url = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

const proxyKeys = (env: unknown): string[] => {
  const keys = betterAuthKeys(env);
  return keys ? [keys.current, ...(keys.previous ? [keys.previous] : [])] : [];
};

const MAX_PROXY_KEY_CACHE = 16;
const proxySigningKeyCache = new Map<string, Promise<CryptoKey>>();

const proxySigningKey = (secret: string): Promise<CryptoKey> => {
  const hit = proxySigningKeyCache.get(secret);
  if (hit) return hit;
  const promise = crypto.subtle
    .importKey(
      "raw",
      encoder.encode(`stella-r2-proxy-v1:${secret}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    .catch((error) => {
      proxySigningKeyCache.delete(secret);
      throw error;
    });
  if (proxySigningKeyCache.size >= MAX_PROXY_KEY_CACHE) {
    const oldest = proxySigningKeyCache.keys().next().value;
    if (oldest !== undefined) proxySigningKeyCache.delete(oldest);
  }
  proxySigningKeyCache.set(secret, promise);
  return promise;
};

const sign = async (secret: string, payload: string): Promise<string> => {
  const key = await proxySigningKey(secret);
  return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
};

const payloadOf = (alias: string, key: string, method: string, expires: number, disposition: string): string =>
  [alias, key, method, String(expires), disposition].join("\n");

export const r2ProxySigner = (env: unknown, bucketName: string | undefined): R2ProxySigner | null => {
  const origin = read(env, "CLOUD_BUILDER_PUBLIC_URL").replace(/\/+$/u, "");
  const keys = proxyKeys(env);
  if (!origin || keys.length === 0) return null;
  const name = bucketName?.trim() ?? "";
  for (const [alias, { binding, nameVar }] of Object.entries(BINDINGS) as Array<
    [R2ProxyBucket, (typeof BINDINGS)[R2ProxyBucket]]
  >) {
    if (name !== alias && name !== read(env, nameVar)) continue;
    const bucket = (env as Record<string, unknown>)[binding] as R2Bucket | undefined;
    if (!bucket) return null;
    return { kind: "proxy", origin, alias, binding: bucket, keys };
  }
  return null;
};

const encodeKey = (key: string): string => key.split("/").map((segment) => encodeURIComponent(segment)).join("/");

export const presignR2ProxyUrl = async (
  signer: R2ProxySigner,
  args: { method: "GET" | "PUT"; key: string; expiresInSeconds: number; now?: number; contentDisposition?: string },
): Promise<string> => {
  const expires = Math.floor((args.now ?? Date.now()) / 1000) + args.expiresInSeconds;
  const disposition = args.contentDisposition ?? "";
  const url = new URL(`${signer.origin}${R2_PROXY_PATH_PREFIX}${signer.alias}/${encodeKey(args.key)}`);
  url.searchParams.set("m", args.method);
  url.searchParams.set("e", String(expires));
  if (disposition) url.searchParams.set("d", disposition);
  url.searchParams.set("s", await sign(signer.keys[0]!, payloadOf(signer.alias, args.key, args.method, expires, disposition)));
  return url.toString();
};

const stripWeakAndQuotes = (etag: string): string =>
  etag.trim().replace(/^W\//i, "").replace(/^"|"$/g, "");

type ParsedEntityTag = { weak: boolean; opaque: string };

const parseEntityTag = (raw: string): ParsedEntityTag | null => {
  const trimmed = raw.trim();
  const weak = trimmed.startsWith("W/") || trimmed.startsWith("w/");
  const rest = weak ? trimmed.slice(2) : trimmed;
  if (rest.length < 2 || !rest.startsWith('"') || !rest.endsWith('"')) return null;
  return { weak, opaque: rest.slice(1, -1) };
};

/** Parse an HTTP entity-tag list (`*` or comma-separated quoted tags, tolerating commas inside quotes). */
const parseEntityTagList = (header: string): { wildcard: boolean; tags: ParsedEntityTag[] } => {
  const trimmed = header.trim();
  if (trimmed === "*") return { wildcard: true, tags: [] };
  const tags: ParsedEntityTag[] = [];
  let inQuotes = false;
  let start = 0;
  for (let i = 0; i <= trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '"') inQuotes = !inQuotes;
    if ((ch === "," && !inQuotes) || i === trimmed.length) {
      const parsed = parseEntityTag(trimmed.slice(start, i));
      if (parsed) tags.push(parsed);
      start = i + 1;
    }
  }
  return { wildcard: false, tags };
};

const strongEtagMatch = (candidate: ParsedEntityTag, target: ParsedEntityTag): boolean =>
  !candidate.weak && !target.weak && candidate.opaque === target.opaque;

const weakEtagMatch = (candidate: ParsedEntityTag, target: ParsedEntityTag): boolean =>
  candidate.opaque === target.opaque;

const objectTargetTag = (object: Pick<R2Object, "httpEtag" | "etag">): ParsedEntityTag =>
  parseEntityTag(object.httpEtag) ?? { weak: false, opaque: stripWeakAndQuotes(object.etag) };

const objectLastModifiedMs = (object: Pick<R2Object, "uploaded">): number | null =>
  object.uploaded instanceof Date && Number.isFinite(object.uploaded.getTime())
    ? Math.floor(object.uploaded.getTime() / 1000) * 1000
    : null;

/**
 * Evaluate RFC 9110 §13.2.2 conditional request headers in exact precedence for GET/HEAD:
 * 1. If-Match (strong comparison) -> 412
 * 2. If-Unmodified-Since (only when If-Match is absent) -> 412
 * 3. If-None-Match (weak comparison) -> 304
 * 4. If-Modified-Since (only when If-None-Match is absent) -> 304
 */
const evaluatePreconditions = (
  headers: Headers,
  object: Pick<R2Object, "httpEtag" | "etag" | "uploaded">,
): 412 | 304 | null => {
  const target = objectTargetTag(object);
  const lastModifiedMs = objectLastModifiedMs(object);

  const ifMatch = headers.get("if-match");
  if (ifMatch !== null) {
    const list = parseEntityTagList(ifMatch);
    const matched = list.wildcard || list.tags.some((tag) => strongEtagMatch(tag, target));
    if (!matched) return 412;
  } else {
    const ifUnmodifiedSince = headers.get("if-unmodified-since");
    if (ifUnmodifiedSince !== null && lastModifiedMs !== null) {
      const parsed = Date.parse(ifUnmodifiedSince);
      if (Number.isFinite(parsed) && lastModifiedMs > parsed) return 412;
    }
  }

  const ifNoneMatch = headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    const list = parseEntityTagList(ifNoneMatch);
    const matched = list.wildcard || list.tags.some((tag) => weakEtagMatch(tag, target));
    if (matched) return 304;
  } else {
    const ifModifiedSince = headers.get("if-modified-since");
    if (ifModifiedSince !== null && lastModifiedMs !== null) {
      const parsed = Date.parse(ifModifiedSince);
      if (Number.isFinite(parsed) && lastModifiedMs <= parsed) return 304;
    }
  }

  return null;
};

/**
 * Evaluate RFC 9110 §13.1.5 If-Range against the served representation:
 * - Weak entity-tags never satisfy If-Range (returns false -> full 200).
 * - Strong entity-tag must match via strong comparison.
 * - HTTP-date must match the representation's exact Last-Modified second.
 */
const ifRangeMatches = (
  header: string,
  object: Pick<R2Object, "httpEtag" | "etag" | "uploaded">,
): boolean => {
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) return false;
  if (trimmed.startsWith('"')) {
    const parsed = parseEntityTag(trimmed);
    return parsed !== null && strongEtagMatch(parsed, objectTargetTag(object));
  }
  const lastModifiedMs = objectLastModifiedMs(object);
  if (lastModifiedMs === null) return false;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed === lastModifiedMs;
};

export const copyR2ProxyObject = async (
  signer: R2ProxySigner,
  args: { from: string; to: string; ifSourceEtagMatches?: string; contentType?: string },
): Promise<void> => {
  const source = args.ifSourceEtagMatches
    ? await signer.binding.get(args.from, {
        onlyIf: { etagMatches: stripWeakAndQuotes(args.ifSourceEtagMatches) },
      })
    : await signer.binding.get(args.from);
  if (!source) throw new Error("R2 copy source is missing.");
  const sourceBody = "body" in source ? (source as R2ObjectBody).body : null;
  if (!sourceBody) {
    throw new R2CopyPreconditionError();
  }
  const httpMetadata =
    args.contentType !== undefined
      ? { ...source.httpMetadata, contentType: args.contentType }
      : source.httpMetadata;
  const stored = await signer.binding.put(args.to, sourceBody, {
    httpMetadata,
    customMetadata: source.customMetadata,
  });
  if (args.ifSourceEtagMatches && stored && stored.size !== source.size) {
    throw new R2CopyPreconditionError();
  }
};

const constantTimeEqual = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
};

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, PUT, OPTIONS",
  "access-control-allow-headers": "content-type, range, if-none-match, if-modified-since, if-match, if-unmodified-since, if-range",
  "access-control-expose-headers": "content-length, content-range, content-type, etag, accept-ranges, last-modified",
  "access-control-max-age": "7200",
};

const problem = (status: number, message: string): Response =>
  new Response(message, { status, headers: { ...CORS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

const objectHeaders = (object: R2Object, disposition: string): Headers => {
  const headers = new Headers(CORS);
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  if (object.uploaded instanceof Date) headers.set("last-modified", object.uploaded.toUTCString());
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, no-cache");
  headers.set("x-content-type-options", "nosniff");
  if (disposition) headers.set("content-disposition", disposition);
  return headers;
};

const rangeOf = (
  range: R2Range | undefined,
  size: number,
): { offset: number; length: number } | null => {
  if (!range) return null;
  if ("suffix" in range && range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = "offset" in range && range.offset !== undefined ? range.offset : 0;
  const length = "length" in range && range.length !== undefined ? range.length : size - offset;
  return { offset, length: Math.min(length, size - offset) };
};

export const handleR2ProxyRoute = async (request: Request, env: unknown): Promise<Response | null> => {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(R2_PROXY_PATH_PREFIX)) return null;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const rest = url.pathname.slice(R2_PROXY_PATH_PREFIX.length);
  const slash = rest.indexOf("/");
  const alias = slash > 0 ? rest.slice(0, slash) : "";
  let key: string;
  try {
    key = rest
      .slice(slash + 1)
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    return problem(400, "Bad key.");
  }
  if (!(alias in BINDINGS) || !key) return problem(404, "Not found.");
  const method = url.searchParams.get("m") ?? "";
  const expires = Number(url.searchParams.get("e"));
  const disposition = url.searchParams.get("d") ?? "";
  const signature = url.searchParams.get("s") ?? "";
  const verb = request.method === "HEAD" ? "GET" : request.method;
  if (verb !== method || (method !== "GET" && method !== "PUT")) return problem(405, "Method not allowed.");
  if (!Number.isSafeInteger(expires) || expires * 1000 < Date.now()) return problem(403, "This link expired.");
  const signer = r2ProxySigner(env, alias);
  if (!signer) return problem(503, "File storage is unavailable.");
  const payload = payloadOf(alias, key, method, expires, disposition);
  let valid = false;
  for (const secret of signer.keys) {
    if (constantTimeEqual(await sign(secret, payload), signature)) {
      valid = true;
      break;
    }
  }
  if (!valid) return problem(403, "Invalid link.");

  if (method === "PUT") {
    const length = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 0) return problem(411, "Content-Length is required.");
    if (length > R2_PROXY_MAX_PUT_BYTES) return problem(413, "File too large for this server's storage link.");
    const contentType = request.headers.get("content-type") ?? undefined;
    const stored = await signer.binding.put(key, request.body ?? new Uint8Array(0), {
      ...(contentType ? { httpMetadata: { contentType } } : {}),
    });
    const headers = new Headers(CORS);
    if (stored) headers.set("etag", stored.httpEtag);
    return new Response(null, { status: 200, headers });
  }

  const respondBody = async (
    object: R2ObjectBody,
    useRange: boolean,
  ): Promise<Response> => {
    const headers = objectHeaders(object, disposition);
    const range = useRange ? rangeOf(object.range, object.size) : null;
    if (range) {
      if (range.offset < 0 || range.offset >= object.size || range.length <= 0) {
        await object.body.cancel().catch(() => undefined);
        headers.set("content-range", `bytes */${object.size}`);
        return new Response(null, { status: 416, headers });
      }
      headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
      headers.set("content-length", String(range.length));
      return new Response(object.body, { status: 206, headers });
    }
    headers.set("content-length", String(object.size));
    return new Response(object.body, { status: 200, headers });
  };

  if (request.method === "HEAD") {
    const head = await signer.binding.head(key);
    if (!head) return problem(404, "Not found.");
    const headers = objectHeaders(head, disposition);
    const precondition = evaluatePreconditions(request.headers, head);
    if (precondition !== null) return new Response(null, { status: precondition, headers });
    headers.set("content-length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const hasRange = request.headers.has("range");
  const ifRange = request.headers.get("if-range");
  const hasIfMatch = request.headers.has("if-match");
  const hasIfUnmodifiedSince = request.headers.has("if-unmodified-since");
  const hasIfNoneMatch = request.headers.has("if-none-match");
  const hasIfModifiedSince = request.headers.has("if-modified-since");
  const hasAnyPrecondition = hasIfMatch || hasIfUnmodifiedSince || hasIfNoneMatch || hasIfModifiedSince;

  // Fast 1-op path when no conditional headers or If-Range are present.
  if (!hasAnyPrecondition && !(hasRange && ifRange !== null)) {
    const object = await signer.binding.get(key, hasRange ? { range: request.headers } : undefined);
    if (!object) return problem(404, "Not found.");
    return await respondBody(object, hasRange);
  }

  // Fast 1-op path for pure If-None-Match cache revalidation without If-Range or competing preconditions.
  if (hasIfNoneMatch && !hasIfMatch && !hasIfUnmodifiedSince && !hasIfModifiedSince && !(hasRange && ifRange !== null)) {
    const object = await signer.binding.get(key, {
      ...(hasRange ? { range: request.headers } : {}),
      onlyIf: request.headers,
    });
    if (!object) return problem(404, "Not found.");
    if (!("body" in object) || !object.body) {
      return new Response(null, { status: 304, headers: objectHeaders(object, disposition) });
    }
    return await respondBody(object as R2ObjectBody, hasRange);
  }

  // Full RFC 9110 evaluation (mixed preconditions, If-Match / If-Unmodified-Since, or Range + If-Range):
  // inspect metadata first, evaluate exact precedence, then pin GET to the verified ETag so two
  // revisions can never be spliced across a Range + If-Range download resume.
  let meta = await signer.binding.head(key);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!meta) return problem(404, "Not found.");
    const precondition = evaluatePreconditions(request.headers, meta);
    if (precondition !== null) {
      return new Response(null, { status: precondition, headers: objectHeaders(meta, disposition) });
    }
    const useRange = hasRange && (ifRange === null || ifRangeMatches(ifRange, meta));
    const pinnedEtag = stripWeakAndQuotes(meta.etag);
    const object = await signer.binding.get(key, {
      ...(useRange ? { range: request.headers } : {}),
      onlyIf: { etagMatches: pinnedEtag },
    });
    if (!object) return problem(404, "Not found.");
    if ("body" in object && object.body) {
      return await respondBody(object as R2ObjectBody, useRange);
    }
    // Object rotated between HEAD and pinned GET: re-evaluate all preconditions and If-Range against
    // the new revision returned by R2 so we never return a 206 spliced from a different revision.
    meta = object;
  }
  // If the object rotated twice concurrently, re-evaluate preconditions once more and serve un-ranged 200
  // (never splicing ranges across a rotating object).
  if (!meta) return problem(404, "Not found.");
  const finalPrecondition = evaluatePreconditions(request.headers, meta);
  if (finalPrecondition !== null) {
    return new Response(null, { status: finalPrecondition, headers: objectHeaders(meta, disposition) });
  }
  const fallback = await signer.binding.get(key);
  if (!fallback) return problem(404, "Not found.");
  return await respondBody(fallback, false);
};
