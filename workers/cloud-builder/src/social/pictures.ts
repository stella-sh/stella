import { imageHeaderInfo } from "../attachment-images.js";
import { readImageHeaderDimensions } from "../cloud-image-fit.js";
import { randomBase32, socialPictureKey, SOCIAL_PICTURE_PATH } from "./protocol.js";

/** The only types a browser may render from Messages bytes: raster formats with no script surface. */
export const SOCIAL_INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export const PICTURE_ID_PATTERN = /^[a-z2-7]{26}$/u;
export const PICTURE_MAX_SOURCE_BYTES = 10 * 1024 * 1024;
export const REPLACED_PICTURE_GRACE_MS = 15 * 60_000;
const PICTURE_EDGE = 512;
const PICTURE_KEEP_BYTES = 1024 * 1024;
const PICTURE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const EDGE_CACHE_CONTROL = "public, max-age=3600";

export type SniffedImage = { contentType: string; width: number; height: number };

/** The real type and the displayed size (EXIF orientation applied) of a png, jpeg, gif or webp, from its first bytes. */
export const sniffImage = (head: Uint8Array): SniffedImage | null => {
  const info = imageHeaderInfo(head);
  if (!info || !SOCIAL_INLINE_IMAGE_TYPES.has(info.mimeType)) return null;
  const size = readImageHeaderDimensions(head) ?? { width: info.width, height: info.height };
  if (!(size.width > 0 && size.height > 0)) return null;
  return { contentType: info.mimeType, width: size.width, height: size.height };
};

const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> => new Response(bytes).body as ReadableStream<Uint8Array>;

/** Scales a raster image down to fit `edge` × `edge` as webp; null when the Images binding can't. */
export const shrinkImage = async (
  env: Pick<Cloudflare.Env, "IMAGES">,
  bytes: Uint8Array,
  edge: number,
): Promise<{ bytes: Uint8Array; image: SniffedImage } | null> => {
  if (!env.IMAGES) return null;
  try {
    const result = await env.IMAGES.input(streamOf(bytes))
      .transform({ width: edge, height: edge, fit: "scale-down" })
      .output({ format: "image/webp", quality: 85 });
    const out = new Uint8Array(await result.response().arrayBuffer());
    const image = sniffImage(out);
    return image ? { bytes: out, image } : null;
  } catch {
    return null;
  }
};

export const newPictureId = (): string => randomBase32(26);

/**
 * Stores a picture (a profile picture, a group or team icon, and later an emote: anything shown by a
 * stable public URL) and returns its id. The id is the only secret: it is random, never reused, and
 * the bytes behind it never change, so the URL can be cached forever.
 */
export const storePicture = async (
  env: Pick<Cloudflare.Env, "DRIVE" | "IMAGES">,
  bytes: Uint8Array,
): Promise<{ pictureId: string; image: SniffedImage; bytes: number }> => {
  const bucket = env.DRIVE;
  if (!bucket) throw new Error("Picture storage isn't available.");
  const sniffed = sniffImage(bytes.subarray(0, 256 * 1024));
  if (!sniffed) throw new PictureRejected("A picture must be a PNG, JPEG, GIF or WebP image.");
  let body = bytes;
  let image = sniffed;
  const animatedGif = sniffed.contentType === "image/gif";
  const oversized = sniffed.width > PICTURE_EDGE || sniffed.height > PICTURE_EDGE || bytes.byteLength > PICTURE_KEEP_BYTES;
  if (oversized && !(animatedGif && bytes.byteLength <= PICTURE_KEEP_BYTES * 2)) {
    const shrunk = await shrinkImage(env, bytes, PICTURE_EDGE);
    if (shrunk) {
      body = shrunk.bytes;
      image = shrunk.image;
    } else if (bytes.byteLength > PICTURE_MAX_SOURCE_BYTES) {
      throw new PictureRejected("That picture is too big.");
    }
  }
  const pictureId = newPictureId();
  await bucket.put(socialPictureKey(pictureId), body, {
    httpMetadata: { contentType: image.contentType, cacheControl: PICTURE_CACHE_CONTROL },
  });
  return { pictureId, image, bytes: body.byteLength };
};

export class PictureRejected extends Error {}

export const deletePictures = async (env: Pick<Cloudflare.Env, "DRIVE">, pictureIds: readonly string[]): Promise<void> => {
  const keys = pictureIds.filter((id) => PICTURE_ID_PATTERN.test(id)).map(socialPictureKey);
  if (keys.length && env.DRIVE) await env.DRIVE.delete(keys);
};

export const pictureIdOfUrl = (url: string | null | undefined): string | null => {
  if (!url) return null;
  const at = url.lastIndexOf(SOCIAL_PICTURE_PATH);
  if (at < 0) return null;
  const id = url.slice(at + SOCIAL_PICTURE_PATH.length);
  return PICTURE_ID_PATTERN.test(id) ? id : null;
};

const PICTURE_HEADERS: Record<string, string> = {
  "cache-control": PICTURE_CACHE_CONTROL,
  "x-content-type-options": "nosniff",
  "content-disposition": "inline",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "cross-origin",
  "access-control-allow-origin": "*",
};

const notFound = (): Response =>
  new Response("Not found.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" } });

/** `GET /api/social/picture/:id`: public, immutable, never anything but a raster image. */
export const pictureResponse = async (
  request: Request,
  env: Pick<Cloudflare.Env, "DRIVE">,
  pictureId: string,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> => {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  if (!PICTURE_ID_PATTERN.test(pictureId) || !env.DRIVE) return notFound();
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const cacheKey = new Request(new URL(`${SOCIAL_PICTURE_PATH}${pictureId}`, request.url).toString(), { method: "GET" });
  const ifNoneMatch = request.headers.get("if-none-match");
  if (cache && request.method === "GET") {
    const hit = await cache.match(cacheKey).catch(() => undefined);
    if (hit) {
      const etag = hit.headers.get("etag");
      const fresh = new Headers(hit.headers);
      fresh.set("cache-control", PICTURE_CACHE_CONTROL);
      if (ifNoneMatch && etag && ifNoneMatch.split(",").some((tag) => tag.trim() === etag)) {
        return new Response(null, { status: 304, headers: { ...PICTURE_HEADERS, etag } });
      }
      return new Response(hit.body, { status: 200, headers: fresh });
    }
  }
  const object = await env.DRIVE.get(socialPictureKey(pictureId));
  if (!object) return notFound();
  const contentType = object.httpMetadata?.contentType ?? "";
  if (!SOCIAL_INLINE_IMAGE_TYPES.has(contentType)) {
    await object.body.cancel().catch(() => undefined);
    return notFound();
  }
  const headers = { ...PICTURE_HEADERS, "content-type": contentType, etag: object.httpEtag, "content-length": String(object.size) };
  if (ifNoneMatch && ifNoneMatch.split(",").some((tag) => tag.trim() === object.httpEtag)) {
    await object.body.cancel().catch(() => undefined);
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") {
    await object.body.cancel().catch(() => undefined);
    return new Response(null, { status: 200, headers });
  }
  const bytes = await object.arrayBuffer();
  if (cache) waitUntil(cache.put(cacheKey, new Response(bytes, { status: 200, headers: { ...headers, "cache-control": EDGE_CACHE_CONTROL } })).catch(() => undefined));
  return new Response(bytes, { status: 200, headers });
};