import {
  CONVERSATION_IMAGES_ROOT,
  IMAGE_REF_DATA_URL,
  IMAGE_REF_PREFIX,
  imageRefKey,
  isImageRef,
} from "@stella/contracts/conversation-image-ref";

const URL_IMAGE_PROVIDERS = new Set(["openai", "anthropic", "openrouter", "xai"]);

const URL_IMAGE_HOSTS = new Set(["api.openai.com", "api.anthropic.com", "openrouter.ai", "api.x.ai"]);

export const providerFetchesImageUrls = (provider: string): boolean => URL_IMAGE_PROVIDERS.has(provider);

export const hostFetchesImageUrls = (host: string): boolean => URL_IMAGE_HOSTS.has(host.toLowerCase());

const STORED_IMAGE_PATH = "/conversation-images/";
export const FETCH_TIMEOUT_MS = 20_000;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_INLINE_CONCURRENCY = 6;
const IMAGE_CACHE_MAX_ENTRIES = 64;
const IMAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const BLANK_GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export const mayCarryStoredImages = (text: string): boolean => text.includes("conversation-images");

export const isStoredImageUrl = (value: string, backendOrigin: string | undefined): boolean => {
  if (!value.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!url.pathname.includes(STORED_IMAGE_PATH)) return false;
  if (url.hostname.endsWith(".r2.cloudflarestorage.com")) return url.searchParams.has("X-Amz-Signature");
  if (!backendOrigin) return false;
  try {
    return url.origin === new URL(backendOrigin).origin && url.pathname.startsWith("/api/r2/");
  } catch {
    return false;
  }
};

/**
 * The cache answers only for the exact URL that was fetched: a stored image URL's credential is its presigned query
 * (signature and expiry), so a key without it would hand one account's cached image to anyone naming the same path
 * with a forged or expired signature. A presigned URL past its expiry is never answered from the cache either.
 */
export const imageCacheKey = (rawUrl: string, now: number): string | null => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const signedAt = url.searchParams.get("X-Amz-Date");
  const expires = Number(url.searchParams.get("X-Amz-Expires"));
  if (signedAt !== null) {
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(signedAt);
    if (!match || !Number.isFinite(expires) || expires <= 0) return null;
    const [, y, mo, d, h, mi, se] = match;
    const start = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se));
    if (!(now < start + expires * 1_000)) return null;
  }
  return url.toString();
};
type Inlined = { mimeType: string; data: string };
type CachedImage = Inlined & { approxBytes: number };

const imageCache = new Map<string, CachedImage>();
let imageCacheBytes = 0;

export const getCachedImage = (key: string): Inlined | null => {
  const hit = imageCache.get(key);
  if (!hit) return null;
  // Refresh LRU recency.
  imageCache.delete(key);
  imageCache.set(key, hit);
  return { mimeType: hit.mimeType, data: hit.data };
};

export const putCachedImage = (key: string, image: Inlined): void => {
  const approxBytes = image.data.length;
  if (approxBytes > IMAGE_CACHE_MAX_BYTES / 2) return;
  const existing = imageCache.get(key);
  if (existing) {
    imageCacheBytes -= existing.approxBytes;
    imageCache.delete(key);
  }
  while (
    imageCache.size >= IMAGE_CACHE_MAX_ENTRIES ||
    imageCacheBytes + approxBytes > IMAGE_CACHE_MAX_BYTES
  ) {
    const oldestKey = imageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = imageCache.get(oldestKey)!;
    imageCacheBytes -= oldest.approxBytes;
    imageCache.delete(oldestKey);
  }
  imageCache.set(key, { ...image, approxBytes });
  imageCacheBytes += approxBytes;
};

export const clearStoredImageCache = (): void => {
  imageCache.clear();
  imageCacheBytes = 0;
};

export const toBase64 = (bytes: Uint8Array): string => {
  const native = (bytes as Uint8Array & { toBase64?(): string }).toBase64;
  if (native) return native.call(bytes);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

/** Zero-allocation walk to check whether a request JSON contains any stored conversation image URLs. */
export const hasStoredImageRef = (
  value: unknown,
  backendOrigin?: string,
): boolean => {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasStoredImageRef(value[i], backendOrigin)) return true;
    }
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "url" && typeof record.url === "string" && isStoredImageUrl(record.url, backendOrigin)) {
    return true;
  }
  for (const key in record) {
    const item = record[key];
    if ((key === "url" || key === "image_url") && typeof item === "string" && isStoredImageUrl(item, backendOrigin)) {
      return true;
    }
    if (item && typeof item === "object" && hasStoredImageRef(item, backendOrigin)) {
      return true;
    }
  }
  return false;
};

export const inlineStoredImages = async <T>(
  json: T,
  options: {
    fetch: typeof fetch;
    backendOrigin?: string;
    /** Keeps an image's base64 out of the body: returns the marker that stands for it (inline-data.ts), or null. */
    register?: (key: string, base64: string) => Promise<string | null>;
  },
): Promise<{ json: T; inlined: number; failed: number }> => {
  const stored = (value: unknown): value is string =>
    typeof value === "string" && isStoredImageUrl(value, options.backendOrigin);

  // Phase 1: collect all unique stored image URLs in a single fast walk.
  const urls = new Set<string>();
  const collect = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) collect(value[i]);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.type === "url" && stored(record.url)) {
      urls.add(record.url);
      return;
    }
    for (const key in record) {
      const item = record[key];
      if ((key === "url" || key === "image_url") && stored(item)) {
        urls.add(item);
      } else if (item && typeof item === "object") {
        collect(item);
      }
    }
  };
  collect(json);
  if (urls.size === 0) return { json, inlined: 0, failed: 0 };

  const standIn = async (key: string, image: Inlined): Promise<Inlined> => {
    const marker = await options.register?.(key, image.data);
    return marker ? { mimeType: image.mimeType, data: marker } : image;
  };

  // Phase 2: resolve unique URLs in parallel (with isolate-level LRU cache for immutable R2 keys).
  let inlined = 0;
  let failed = 0;
  const resolved = new Map<string, Inlined>();
  const urlList = [...urls];
  let cursor = 0;
  const fetchOne = async (url: string): Promise<void> => {
    const cacheKey = imageCacheKey(url, Date.now());
    const cached = cacheKey === null ? null : getCachedImage(cacheKey);
    if (cached) {
      inlined += 1;
      resolved.set(url, await standIn(url, cached));
      return;
    }
    try {
      const response = await options.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw new Error("too large");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("too large");
      const mimeType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim() || "image/jpeg";
      const image = { mimeType, data: toBase64(bytes) };
      if (cacheKey !== null) putCachedImage(cacheKey, image);
      inlined += 1;
      resolved.set(url, await standIn(url, image));
    } catch {
      failed += 1;
      resolved.set(url, { mimeType: "image/gif", data: BLANK_GIF });
    }
  };
  const worker = async () => {
    while (cursor < urlList.length) {
      const idx = cursor++;
      await fetchOne(urlList[idx]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(IMAGE_INLINE_CONCURRENCY, urlList.length) }, worker),
  );

  // Phase 3: substitute resolved images synchronously in memory.
  const substitute = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      let changed = false;
      const out: unknown[] = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const next = substitute(item);
        if (next !== item) changed = true;
        out[i] = next;
      }
      return changed ? out : value;
    }
    if (!value || typeof value !== "object") return value;
    const record = value as Record<string, unknown>;
    if (record.type === "url" && stored(record.url)) {
      const image = resolved.get(record.url)!;
      return { type: "base64", media_type: image.mimeType, data: image.data };
    }
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      let next: unknown;
      if ((key === "url" || key === "image_url") && stored(item)) {
        const image = resolved.get(item)!;
        next = `data:${image.mimeType};base64,${image.data}`;
      } else {
        next = substitute(item);
      }
      if (next !== item) changed = true;
      out[key] = next;
    }
    return changed ? out : value;
  };
  const next = substitute(json) as T;
  return { json: next, inlined, failed };
};

/**
 * Conversation image references (`stella-r2-image:<key>`, see @stella/contracts/conversation-image-ref) that reach
 * the gateway still unresolved. The cloud swaps them for bytes before its own model calls, but a computer that takes a
 * chat back from the cloud imports the cloud's turns with the references in them and sends them on as they are,
 * inside `data:<mime>;base64,` URLs or bare image `data`. No provider can read them (Azure answers 400 "invalid
 * base64", OpenAI an empty reply), so every later request of that chat would fail. The gateway reads them from the
 * owner's own image folder and inlines the bytes; a reference outside that folder, or one no longer stored, becomes
 * a blank image so the request still goes through.
 */
const conversationImagePrefixes = new Map<string, Promise<string>>();
const MAX_CONVERSATION_PREFIX_CACHE = 256;

export const conversationImagesPrefix = (ownerId: string): Promise<string> => {
  const hit = conversationImagePrefixes.get(ownerId);
  if (hit) return hit;
  const promise = crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(ownerId))
    .then((digest) => {
      const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${CONVERSATION_IMAGES_ROOT}${hex}/`;
    });
  if (conversationImagePrefixes.size >= MAX_CONVERSATION_PREFIX_CACHE) {
    const oldest = conversationImagePrefixes.keys().next().value;
    if (oldest !== undefined) conversationImagePrefixes.delete(oldest);
  }
  conversationImagePrefixes.set(ownerId, promise);
  return promise;
};

export const mayCarryConversationImageRefs = (text: string): boolean => text.includes(IMAGE_REF_PREFIX);

/** Zero-allocation walk: does the request hold any conversation image reference? */
export const hasConversationImageRef = (value: unknown): boolean => {
  if (typeof value === "string") return value.includes(IMAGE_REF_PREFIX) && (isImageRef(value) || IMAGE_REF_DATA_URL.test(value));
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasConversationImageRef(value[i])) return true;
    }
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (hasConversationImageRef(record[key])) return true;
  }
  return false;
};

const MIME_KEYS = ["media_type", "mimeType", "mime_type"] as const;

export const resolveConversationImageRefs = async <T>(
  json: T,
  options: {
    bucket: R2Bucket | undefined;
    ownerId: string;
    /** Keeps an image's base64 out of the body: returns the marker that stands for it (inline-data.ts), or null. */
    register?: (key: string, base64: string) => Promise<string | null>;
  },
): Promise<{ json: T; resolved: number; missing: number }> => {
  const refs = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.startsWith(IMAGE_REF_PREFIX)) refs.add(value);
      else if (value.includes(IMAGE_REF_PREFIX)) {
        const match = IMAGE_REF_DATA_URL.exec(value);
        if (match) refs.add(match[2]!);
      }
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) collect(value[i]);
      return;
    }
    for (const item of Object.values(value as Record<string, unknown>)) collect(item);
  };
  collect(json);
  if (refs.size === 0) return { json, resolved: 0, missing: 0 };

  const prefix = await conversationImagesPrefix(options.ownerId);
  const loaded = new Map<string, Inlined | null>();
  const refList = [...refs];
  let cursor = 0;
  const loadOne = async (ref: string): Promise<void> => {
    const key = imageRefKey(ref);
    if (!options.bucket || !key.startsWith(prefix) || key.includes("..")) {
      loaded.set(ref, null);
      return;
    }
    try {
      const object = await options.bucket.get(key);
      if (!object) {
        loaded.set(ref, null);
        return;
      }
      if (object.size > MAX_IMAGE_BYTES) {
        await object.body.cancel();
        loaded.set(ref, null);
        return;
      }
      const bytes = new Uint8Array(await object.arrayBuffer());
      const mimeType = object.httpMetadata?.contentType?.split(";")[0]?.trim() || "";
      const data = toBase64(bytes);
      loaded.set(ref, { mimeType, data: (await options.register?.(ref, data)) ?? data });
    } catch {
      loaded.set(ref, null);
    }
  };
  const worker = async () => {
    while (cursor < refList.length) {
      const idx = cursor++;
      await loadOne(refList[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMAGE_INLINE_CONCURRENCY, refList.length) }, worker));

  let resolved = 0;
  let missing = 0;
  const apply = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (value.startsWith(IMAGE_REF_PREFIX)) {
        const image = loaded.get(value);
        if (image) resolved += 1;
        else missing += 1;
        return image?.data ?? BLANK_GIF;
      }
      if (!value.includes(IMAGE_REF_PREFIX)) return value;
      const match = IMAGE_REF_DATA_URL.exec(value);
      if (!match) return value;
      const image = loaded.get(match[2]!);
      if (!image) {
        missing += 1;
        return `data:image/gif;base64,${BLANK_GIF}`;
      }
      resolved += 1;
      return `data:${match[1]};base64,${image.data}`;
    }
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      let changed = false;
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const next = apply(item);
        if (next !== item) changed = true;
        out[i] = next;
      }
      return changed ? out : value;
    }
    const record = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      const next = apply(item);
      if (next !== item) changed = true;
      out[key] = next;
    }
    if (!changed) return value;
    // A bare reference sits beside its declared type (Anthropic `media_type`, Gemini `mimeType`); a blank stand-in
    // is a GIF, so the declared type has to follow it.
    if (isImageRef(record.data) && !loaded.get(record.data)) {
      for (const key of MIME_KEYS) {
        if (typeof record[key] === "string") out[key] = "image/gif";
      }
    }
    return out;
  };
  const next = apply(json) as T;
  return { json: next, resolved, missing };
};