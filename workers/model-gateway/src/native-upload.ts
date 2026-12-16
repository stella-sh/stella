import {
  IMAGE_REF_DATA_URL,
  isImageRef,
  imageRefKey,
} from "@stella/contracts/conversation-image-ref";
import {
  nativeCredentialBody,
  type NativeRelayRequest,
} from "@stella/model-catalog/native-relay";
import {
  BLANK_GIF,
  FETCH_TIMEOUT_MS,
  MAX_IMAGE_BYTES,
  conversationImagesPrefix,
  isStoredImageUrl,
  imageCacheKey,
  getCachedImage,
  putCachedImage,
  toBase64,
} from "./stored-images.js";

type StoredSource =
  | { url: string; object: boolean }
  | { ref: string; mime?: string };
export type Source = StoredSource | { inline: string };
export type Options = {
  fetch: typeof fetch;
  backendOrigin?: string;
  bucket?: R2Bucket;
  ownerId: string;
  signal: AbortSignal;
  traceId: string;
};

const openImage = async (source: StoredSource, options: Options) => {
  if ("ref" in source) {
    const key = imageRefKey(source.ref);
    if (
      !options.bucket ||
      key.includes("..") ||
      !key.startsWith(await conversationImagesPrefix(options.ownerId))
    ) {
      return null;
    }
    const object = await options.bucket.get(key);
    if (!object) return null;
    if (object.size <= MAX_IMAGE_BYTES)
      return { body: object.body, mime: source.mime };
    await object.body.cancel();
    return null;
  }
  const cacheKey = imageCacheKey(source.url, Date.now());
  const hit = cacheKey && getCachedImage(cacheKey);
  if (hit) return { cached: hit.data, mime: hit.mimeType };
  const response = await options.fetch(source.url, {
    signal: AbortSignal.any([
      options.signal,
      AbortSignal.timeout(FETCH_TIMEOUT_MS),
    ]),
  });
  if (
    !response.ok ||
    Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES
  ) {
    await response.body?.cancel();
    return null;
  }
  const mime =
    response.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
  return response.body && { body: response.body, mime, cacheKey };
};

// Use a fixed block divisible by three across arbitrary read boundaries. Never pad a non-final chunk.
async function* base64Chunks(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let total = 0;
  const block = new Uint8Array(24 * 1024);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      // Once bytes are on the wire we must abort, not send a truncated image as valid JSON.
      if (total > MAX_IMAGE_BYTES)
        throw new Error("Stored image exceeded the size limit");
      for (let offset = 0; offset < value.length; ) {
        const count = Math.min(block.length - used, value.length - offset);
        block.set(value.subarray(offset, offset + count), used);
        offset += count;
        used += count;
        if (used === block.length) {
          yield toBase64(block);
          used = 0;
        }
      }
    }
    if (used) yield toBase64(block.subarray(0, used));
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// The gateway has a single 128 MiB isolate for many simultaneous uploads. Serialize the
// compact request once with unguessable image slots, then fill them under fetch backpressure.
// The parsed request is private to the native lane and no longer used after validation.
// `open` can be called again to resend the request while `complete` is true: inline images are released once they
// are on the wire, never kept for a resend.
export type NativeUpload = {
  open(): string | ReadableStream<Uint8Array>;
  complete(): boolean;
};

/**
 * Puts a slot string in place of every stored or inlined image in `value` (in place), `key` being the name it sits
 * under. `root` is the request object itself, which is never an image block.
 */
export const markImages = (
  value: unknown,
  key: string,
  root: unknown,
  slot: (source: Source) => string,
  backendOrigin: string | undefined,
): unknown => {
  const options = { backendOrigin };
  const request = { requestJson: root };
  const replace = (value: unknown, key: string): unknown => {
    if (typeof value === "string") {
      // Already-inline screenshots need no fetch. Only splice strings whose entire
      // alphabet is safe inside JSON quotes, so arbitrary input cannot escape a slot.
      if (
        value.length > 32768 &&
        /^data:image\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=]+$/u.test(value)
      ) {
        return slot({ inline: value });
      }
      if (isImageRef(value)) return slot({ ref: value });
      const match = IMAGE_REF_DATA_URL.exec(value);
      if (match) return slot({ ref: match[2]!, mime: match[1] });
      if (
        (key === "url" || key === "image_url") &&
        isStoredImageUrl(value, options.backendOrigin)
      ) {
        return slot({ url: value, object: false });
      }
    } else if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (
        value !== request.requestJson &&
        record.type === "url" &&
        typeof record.url === "string" &&
        isStoredImageUrl(record.url, options.backendOrigin)
      ) {
        return slot({ url: record.url, object: true });
      }
      for (const name of Object.keys(record))
        record[name] = replace(record[name], name);
    }
    return value;
  };
  return replace(value, key);
};

export const nativeUpload = (
  request: NativeRelayRequest,
  options: Options,
): NativeUpload => {
  const nonce = crypto.randomUUID();
  const sources: Source[] = [];
  const slot = (source: Source) => `${nonce}:${sources.push(source) - 1}`;
  markImages(
    request.requestJson,
    "",
    request.requestJson,
    slot,
    options.backendOrigin,
  );
  const inline = sources.flatMap((source, index) =>
    "inline" in source ? [index] : [],
  );
  const open = () => {
    const text = nativeCredentialBody(request);
    if (!sources.length) return text;
    return streamUpload(
      text,
      new RegExp(`"${nonce}:(\\d+)"`, "gu"),
      sources,
      options,
    );
  };
  return {
    open,
    complete: () => inline.every((index) => sources[index] !== undefined),
  };
};

const streamUpload = (
  text: string,
  pattern: RegExp,
  sources: Source[],
  options: Options,
) => {
  async function* pieces() {
    let offset = 0;
    let failed = 0;
    let stored = 0;
    for (const match of text.matchAll(pattern)) {
      yield text.slice(offset, match.index);
      offset = match.index! + match[0].length;
      const index = Number(match[1]);
      const source = sources[index]!;
      if ("inline" in source) delete sources[index]; // Do not pin already-uploaded inline screenshots.
      if (!("inline" in source)) stored++;
      const filled = yield* slotChunks(source, options);
      if (!filled) failed++;
    }
    yield text.slice(offset);
    if (stored) {
      console.log(
        `[model-gateway] trace=${options.traceId} native=chatgpt stored_images_inlined=${stored - failed} failed=${failed}`,
      );
    }
  }
  return piecesStream(pieces());
};

/** The JSON text for one slot: the inline data as it was, or a stored image read and encoded on the way. False when a stored image could not be read (a blank one goes instead). */
export async function* slotChunks(
  source: Source,
  options: Options,
): AsyncGenerator<string, boolean> {
  if ("inline" in source) {
    yield '"';
    for (let i = 0; i < source.inline.length; i += 32768)
      yield source.inline.slice(i, i + 32768);
    yield '"';
    return true;
  }
  const image = await openImage(source, options).catch(() => null);
  options.signal.throwIfAborted();
  const mime = image ? image.mime : "image/gif";
  const object = "object" in source && source.object;
  if (object)
    yield `{"type":"base64","media_type":${JSON.stringify(mime)},"data":"`;
  else if ("ref" in source && !source.mime) yield '"';
  else yield JSON.stringify(`data:${mime};base64,`).slice(0, -1);
  if (!image) yield BLANK_GIF;
  else if (image.cached !== undefined) yield image.cached;
  else {
    // Preserve hits for small, frequently repeated screenshots. Never accumulate
    // an entire large image just to populate the isolate's shared bounded cache.
    let cache = image.cacheKey ? "" : null;
    for await (const chunk of base64Chunks(image.body)) {
      if (cache !== null)
        cache =
          cache.length + chunk.length <= 512 * 1024 ? cache + chunk : null;
      yield chunk;
    }
    if (cache !== null && image.cacheKey)
      putCachedImage(image.cacheKey, { mimeType: image.mime, data: cache });
  }
  yield object ? '"}' : '"';
  return image !== null;
}

/** Bytes for fetch from text pieces, pulled one at a time so nothing is read ahead of the upload. */
export const piecesStream = (
  chunks: AsyncGenerator<string | Uint8Array, unknown>,
): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else
        controller.enqueue(
          typeof next.value === "string"
            ? encoder.encode(next.value)
            : next.value,
        );
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
};
