import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Buffer } from "node:buffer";
import { Effect } from "effect";
import {
  base64EncodedLength,
  DURABLE_OBJECT_READ_IMAGE_CAPS,
} from "@stella/runtime/kernel/shared/image-caps.js";
import {
  sanitizeInlineImagePayload,
  UNPROCESSABLE_IMAGE_NOTE,
} from "@stella/runtime/kernel/shared/image-payload.js";
import {
  CONVERSATION_IMAGES_ROOT,
  IMAGE_REF_DATA_URL,
  IMAGE_REF_PREFIX,
  imageRef,
  imageRefKey,
  isImageRef,
  MISSING_IMAGE_NOTE,
} from "@stella/contracts/conversation-image-ref";
import { fitImageWithImagesBinding } from "./cloud-image-fit.js";
import { sha256BytesHex, sha256Hex } from "./hash.js";
import { copyR2Object, presignR2Url, r2Signer, type R2Signer } from "./r2-presign.js";
import { sweepR2Prefix } from "./build-session/shared/keys.js";

export { CONVERSATION_IMAGES_ROOT };

const URL_WINDOW_MS = 6 * 60 * 60_000;
const URL_LIFETIME_SECONDS = 12 * 60 * 60;

const R2_TIMEOUT_MS = 30_000;

export { MISSING_IMAGE_NOTE };

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export type ConversationImageScope = { ownerId: string; conversationId: string };

export type ConversationImagesEnv = Pick<
  Cloudflare.Env,
  "DRIVE" | "R2_DRIVE_BUCKET" | "R2_ACCESS_KEY_ID" | "R2_SECRET_ACCESS_KEY" | "R2_S3_ENDPOINT"
> & { IMAGES?: Cloudflare.Env["IMAGES"] };

const MAX_OWNER_PREFIX_CACHE = 256;
const ownerPrefixCache = new Map<string, Promise<string>>();

export const ownerConversationImagesPrefix = (ownerId: string): Promise<string> => {
  const hit = ownerPrefixCache.get(ownerId);
  if (hit) return hit;
  const promise = sha256Hex(ownerId)
    .then((hash) => `${CONVERSATION_IMAGES_ROOT}${hash}/`)
    .catch((error) => {
      ownerPrefixCache.delete(ownerId);
      throw error;
    });
  if (ownerPrefixCache.size >= MAX_OWNER_PREFIX_CACHE) {
    const oldest = ownerPrefixCache.keys().next().value;
    if (oldest !== undefined) ownerPrefixCache.delete(oldest);
  }
  ownerPrefixCache.set(ownerId, promise);
  return promise;
};

const DATA_URL_REF = IMAGE_REF_DATA_URL;
const MAX_KNOWN_KEYS = 512;
const MAX_ADOPTED_CACHE = 256;
const MAX_SIGNED_URL_CACHE = 512;

const withTimeout = <T>(work: Promise<T>, label: string): Promise<T> =>
  Effect.runPromise(
    Effect.tryPromise({ try: () => work, catch: (error) => error }).pipe(
      Effect.timeoutOrElse({
        duration: R2_TIMEOUT_MS,
        orElse: () => Effect.fail(new Error(`${label} timed out.`)),
      }),
    ),
  );

type Block = { type: string };
const refOf = (part: Block): string | undefined => {
  const data = (part as { data?: unknown }).data;
  return part.type === "image" && isImageRef(data) ? data : undefined;
};
const isInlineImage = (part: Block): boolean => {
  const { data, mimeType } = part as { data?: unknown; mimeType?: unknown };
  return part.type === "image" && typeof data === "string" && typeof mimeType === "string" && !isImageRef(data);
};

export class ConversationImages {
  readonly #env: ConversationImagesEnv;
  readonly #scope: () => ConversationImageScope | null;
  readonly #log: (event: string, fields: Record<string, unknown>) => void;
  #signer: R2Signer | null | undefined;
  #prefixes?: { scope: string; owner: string; conversation: string };
  readonly #knownKeys = new Set<string>();
  readonly #adopted = new Map<string, { key: string; mimeType: string }>();
  readonly #signedUrls = new Map<string, { window: number; url: string }>();

  constructor(options: {
    env: ConversationImagesEnv;
    scope: () => ConversationImageScope | null;
    log: (event: string, fields: Record<string, unknown>) => void;
  }) {
    this.#env = options.env;
    this.#scope = options.scope;
    this.#log = options.log;
  }

  get available(): boolean {
    return Boolean(this.#env.DRIVE && this.#scope());
  }

  #clearSessionCaches(): void {
    this.#knownKeys.clear();
    this.#adopted.clear();
    this.#signedUrls.clear();
  }

  #rememberKnownKey(key: string): void {
    if (this.#knownKeys.size >= MAX_KNOWN_KEYS && !this.#knownKeys.has(key)) {
      const oldest = this.#knownKeys.values().next().value;
      if (oldest !== undefined) this.#knownKeys.delete(oldest);
    }
    this.#knownKeys.add(key);
  }

  #rememberAdopted(cacheKey: string, value: { key: string; mimeType: string }): void {
    if (this.#adopted.size >= MAX_ADOPTED_CACHE && !this.#adopted.has(cacheKey)) {
      const oldest = this.#adopted.keys().next().value;
      if (oldest !== undefined) this.#adopted.delete(oldest);
    }
    this.#adopted.set(cacheKey, value);
    this.#rememberKnownKey(value.key);
  }

  async #prefix(): Promise<{ owner: string; conversation: string } | null> {
    const scope = this.#scope();
    if (!scope) return null;
    const id = `${scope.ownerId}\0${scope.conversationId}`;
    if (this.#prefixes?.scope !== id) {
      const owner = await ownerConversationImagesPrefix(scope.ownerId);
      this.#clearSessionCaches();
      this.#prefixes = { scope: id, owner, conversation: `${owner}${scope.conversationId}/` };
    }
    return this.#prefixes;
  }

  #signerOf(): R2Signer | null {
    if (this.#signer === undefined) this.#signer = r2Signer(this.#env, this.#env.R2_DRIVE_BUCKET);
    return this.#signer;
  }

  async #ownedKey(data: string): Promise<string | null> {
    const prefix = await this.#prefix();
    const key = imageRefKey(data);
    if (!prefix || !key.startsWith(prefix.owner) || key.includes("..")) return null;
    return key;
  }

  async store(block: ImageContent): Promise<ImageContent | TextContent> {
    if (isImageRef(block.data)) return block;
    const bucket = this.#env.DRIVE;
    const prefix = await this.#prefix();
    if (!bucket || !prefix) return block;
    const sanitized = sanitizeInlineImagePayload(block.data, block.mimeType);
    if (!sanitized) return { type: "text", text: UNPROCESSABLE_IMAGE_NOTE };
    let bytes: Uint8Array = Buffer.from(sanitized.data, "base64");
    let mimeType: string = sanitized.mediaType;
    const caps = DURABLE_OBJECT_READ_IMAGE_CAPS;
    if (this.#env.IMAGES) {
      const fitted = await fitImageWithImagesBinding(this.#env.IMAGES, bytes, mimeType, caps).catch(() => null);
      if (fitted) {
        bytes = fitted.bytes;
        mimeType = fitted.mimeType;
      } else if (base64EncodedLength(bytes.byteLength) > caps.maxBytes) {
        return { type: "text", text: UNPROCESSABLE_IMAGE_NOTE };
      }
    }
    return await this.storeFitted(bytes, mimeType);
  }

  async storeFitted(bytes: Uint8Array, mimeType: string): Promise<ImageContent> {
    const bucket = this.#env.DRIVE;
    const prefix = await this.#prefix();
    if (!bucket || !prefix) return { type: "image", mimeType, data: Buffer.from(bytes).toString("base64") };
    const key = `${prefix.conversation}${await sha256BytesHex(bytes)}.${EXTENSIONS[mimeType] ?? "bin"}`;
    if (this.#knownKeys.has(key)) {
      return { type: "image", mimeType, data: imageRef(key) };
    }
    try {
      if (!(await withTimeout(bucket.head(key), "Image lookup"))) {
        await withTimeout(bucket.put(key, bytes, { httpMetadata: { contentType: mimeType } }), "Image write");
      }
      this.#rememberKnownKey(key);
    } catch (error) {
      this.#log("conversation_image_store_failed", {
        bytes: bytes.byteLength,
        message: error instanceof Error ? error.message : String(error),
      });
      return { type: "image", mimeType, data: Buffer.from(bytes).toString("base64") };
    }
    return { type: "image", mimeType, data: imageRef(key) };
  }

  async storeContent<T extends Block>(content: readonly T[]): Promise<readonly T[]> {
    if (!this.available || !content.some((part) => part.type === "image" && refOf(part) === undefined)) {
      return content;
    }
    return await Promise.all(
      content.map((part) =>
        isInlineImage(part)
          ? (this.store(part as unknown as ImageContent) as unknown as Promise<T>)
          : part,
      ),
    );
  }

  async adopt(sourceKey: string, name: string): Promise<ImageContent | "missing" | null> {
    const bucket = this.#env.DRIVE;
    const prefix = await this.#prefix();
    if (!bucket || !prefix || !sourceKey.startsWith(prefix.owner)) return null;
    const cacheKey = `${sourceKey}\0${name}`;
    const cached = this.#adopted.get(cacheKey);
    if (cached) {
      return { type: "image", mimeType: cached.mimeType, data: imageRef(cached.key) };
    }
    try {
      const signer = this.#signerOf();
      if (signer && signer.kind !== "proxy") {
        const head = await withTimeout(bucket.head(sourceKey), "Image lookup");
        if (!head) return "missing";
        const mimeType = head.httpMetadata?.contentType ?? "";
        const extension = EXTENSIONS[mimeType];
        if (!extension) return null;
        const key = `${prefix.conversation}${name}.${extension}`;
        try {
          await withTimeout(copyR2Object(signer, { from: sourceKey, to: key }), "Image copy");
          this.#rememberAdopted(cacheKey, { key, mimeType });
          return { type: "image", mimeType, data: imageRef(key) };
        } catch {
          // Fall through to streaming copy via R2 binding.
        }
      }
      const object = await withTimeout(bucket.get(sourceKey), "Image read");
      if (!object) return "missing";
      const mimeType = object.httpMetadata?.contentType ?? "";
      const extension = EXTENSIONS[mimeType];
      if (!extension) {
        await object.body.cancel();
        return null;
      }
      const key = `${prefix.conversation}${name}.${extension}`;
      await withTimeout(bucket.put(key, object.body, { httpMetadata: { contentType: mimeType } }), "Image write");
      this.#rememberAdopted(cacheKey, { key, mimeType });
      return { type: "image", mimeType, data: imageRef(key) };
    } catch (error) {
      this.#log("conversation_image_adopt_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** Deletes these stored pictures of this chat; one stored for another chat of the account stays. */
  async forget(refs: readonly string[]): Promise<void> {
    const bucket = this.#env.DRIVE;
    const prefix = await this.#prefix();
    if (!bucket || !prefix) return;
    const keys = [...new Set(refs.filter(isImageRef).map(imageRefKey))].filter((key) => key.startsWith(prefix.conversation) && !key.includes(".."));
    for (const key of keys) this.#knownKeys.delete(key);
    for (let at = 0; at < keys.length; at += 1_000) await withTimeout(bucket.delete(keys.slice(at, at + 1_000)), "Image delete");
  }

  async purge(): Promise<{ deleted: number; done: boolean }> {
    const bucket = this.#env.DRIVE;
    const prefix = await this.#prefix();
    this.#clearSessionCaches();
    if (!bucket || !prefix) return { deleted: 0, done: true };
    return await sweepR2Prefix(bucket, prefix.conversation);
  }

  async signedUrl(data: string, now = Date.now()): Promise<string | null> {
    const key = await this.#ownedKey(data);
    const signer = this.#signerOf();
    if (!key || !signer) return null;
    const windowStart = Math.floor(now / URL_WINDOW_MS) * URL_WINDOW_MS;
    const cached = this.#signedUrls.get(key);
    if (cached && cached.window === windowStart) return cached.url;
    const url = await presignR2Url(signer, {
      method: "GET",
      key,
      expiresInSeconds: URL_LIFETIME_SECONDS,
      now: windowStart,
    });
    if (this.#signedUrls.size >= MAX_SIGNED_URL_CACHE && !this.#signedUrls.has(key)) {
      const oldest = this.#signedUrls.keys().next().value;
      if (oldest !== undefined) this.#signedUrls.delete(oldest);
    }
    this.#signedUrls.set(key, { window: windowStart, url });
    return url;
  }

  async bytesBase64(data: string): Promise<string | null> {
    const key = await this.#ownedKey(data);
    const bucket = this.#env.DRIVE;
    if (!key || !bucket) return null;
    const object = await withTimeout(bucket.get(key), "Image read").catch(() => null);
    if (!object) return null;
    return Buffer.from(await object.arrayBuffer()).toString("base64");
  }

  /**
   * One stored image with its type, for a computer importing this chat's cloud turns. "missing" when it is gone or not
   * this chat owner's; a storage failure throws, so the caller retries rather than losing the image for good.
   */
  async read(data: string): Promise<{ mimeType: string; data: string } | "missing"> {
    const key = await this.#ownedKey(data);
    const bucket = this.#env.DRIVE;
    if (!key || !bucket) return "missing";
    const object = await withTimeout(bucket.get(key), "Image read");
    if (!object) return "missing";
    const extension = key.slice(key.lastIndexOf(".") + 1);
    const mimeType =
      object.httpMetadata?.contentType?.split(";")[0]?.trim() ||
      Object.entries(EXTENSIONS).find(([, ext]) => ext === extension)?.[0] ||
      "image/png";
    return { mimeType, data: Buffer.from(await object.arrayBuffer()).toString("base64") };
  }

  async inline(block: ImageContent): Promise<ImageContent | TextContent> {
    if (!isImageRef(block.data)) return block;
    const data = await this.bytesBase64(block.data);
    return data === null ? { type: "text", text: MISSING_IMAGE_NOTE } : { ...block, data };
  }

  async inlineContent<T extends Block>(content: readonly T[]): Promise<readonly T[]> {
    if (!content.some((part) => refOf(part) !== undefined)) return content;
    const inFlight = new Map<string, Promise<string | null>>();
    const loadRef = (ref: string): Promise<string | null> => {
      let pending = inFlight.get(ref);
      if (!pending) {
        pending = this.bytesBase64(ref);
        inFlight.set(ref, pending);
      }
      return pending;
    };
    return await Promise.all(
      content.map(async (part) => {
        const ref = refOf(part);
        if (ref === undefined) return part;
        const data = await loadRef(ref);
        return (data === null
          ? { type: "text", text: MISSING_IMAGE_NOTE }
          : { ...(part as unknown as ImageContent), data }) as unknown as T;
      }),
    );
  }

  /**
   * A model request's JSON with its image references filled in. The text is searched, not parsed: nearly every agent's
   * transcript has references, and parsing and writing a megabyte again costs several times its size in memory at once.
   */
  async rewriteBody(text: string): Promise<string[]> {
    if (!text.includes(IMAGE_REF_PREFIX)) return [text];
    // Anthropic's form changes the object around the reference, not only the string.
    if (text.includes('"type":"base64"')) return [await this.#rewriteParsedBody(text)];
    const counts = { urls: 0, inlined: 0, missing: 0 };
    const parts = await this.#rewriteText(text, counts);
    this.#report(counts);
    return parts;
  }

  /**
   * The same for a request written a piece at a time, each piece whole JSON values (no string is cut), filled in as
   * the upload asks for them. Only the OpenAI form comes this way.
   */
  async *rewritePieces(pieces: Iterable<string>): AsyncGenerator<string> {
    const counts = { urls: 0, inlined: 0, missing: 0 };
    for (const piece of pieces) {
      if (!piece.includes(IMAGE_REF_PREFIX)) yield piece;
      else yield* await this.#rewriteText(piece, counts);
    }
    this.#report(counts);
  }

  #report(counts: { urls: number; inlined: number; missing: number }): void {
    if (counts.inlined > 0 || counts.missing > 0) this.#log("conversation_image_request_fallback", counts);
  }

  async #rewriteText(text: string, counts: { urls: number; inlined: number; missing: number }): Promise<string[]> {
    const found: Array<{ start: number; end: number; value: string }> = [];
    const bareRefs = new Set<string>();
    const urlRefs = new Set<string>();
    for (let at = text.indexOf(IMAGE_REF_PREFIX); at >= 0; ) {
      const start = quoteBefore(text, at);
      const end = quoteAfter(text, at);
      if (start < 0 || end < 0) return [text];
      const whole = text.startsWith(IMAGE_REF_PREFIX, start + 1) || text.startsWith("data:", start + 1);
      if (whole && text[end + 1] !== ":") {
        const value = JSON.parse(text.slice(start, end + 1)) as string;
        const match = DATA_URL_REF.exec(value);
        if (isImageRef(value)) bareRefs.add(value);
        else if (match) urlRefs.add(match[2]!);
        if (isImageRef(value) || match) found.push({ start, end, value });
      }
      at = text.indexOf(IMAGE_REF_PREFIX, end + 1);
    }
    if (found.length === 0) return [text];
    const images = await this.#resolveRefs(bareRefs, urlRefs);
    const parts: string[] = [];
    let done = 0;
    for (const { start, end, value } of found) {
      parts.push(text.slice(done, start), JSON.stringify(images.fill(value)));
      done = end + 1;
    }
    parts.push(text.slice(done));
    images.add(counts);
    // In pieces: the upload sends them in order, so the filled-in request is never one more whole copy.
    return parts;
  }

  async #rewriteParsedBody(text: string): Promise<string> {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return text;
    }
    const bareRefs = new Set<string>();
    const urlRefs = new Set<string>();
    const collect = (value: unknown): void => {
      if (typeof value === "string") {
        const str = value;
        if (isImageRef(value)) {
          bareRefs.add(value);
          return;
        }
        if (str.includes(IMAGE_REF_PREFIX)) {
          const match = DATA_URL_REF.exec(str);
          if (match) urlRefs.add(match[2]!);
        }
        return;
      }
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) collect(value[i]);
        return;
      }
      if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        if (record.type === "base64" && isImageRef(record.data)) {
          urlRefs.add(record.data);
          return;
        }
        for (const item of Object.values(record)) collect(item);
      }
    };
    collect(json);
    if (bareRefs.size === 0 && urlRefs.size === 0) return text;
    const images = await this.#resolveRefs(bareRefs, urlRefs);
    const apply = (value: unknown): unknown => {
      if (typeof value === "string") return images.fill(value);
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
      if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        if (record.type === "base64" && isImageRef(record.data)) {
          const resolved = images.source(record.data);
          if (!resolved) return { type: "base64", media_type: "image/gif", data: BLANK_GIF };
          return "url" in resolved ? { type: "url", url: resolved.url } : { ...record, data: resolved.base64 };
        }
        let changed = false;
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(record)) {
          const next = apply(item);
          if (next !== item) changed = true;
          out[key] = next;
        }
        return changed ? out : value;
      }
      return value;
    };
    const body = JSON.stringify(apply(json));
    images.report();
    return body;
  }

  async #resolveRefs(bareRefs: ReadonlySet<string>, urlRefs: ReadonlySet<string>) {
    const now = Date.now();
    const resolvedUrlOrBase64 = new Map<string, { url: string } | { base64: string } | null>();
    const resolvedBare = new Map<string, string | null>();
    const base64Promises = new Map<string, Promise<string | null>>();
    const loadBase64 = (ref: string): Promise<string | null> => {
      let pending = base64Promises.get(ref);
      if (!pending) {
        pending = this.bytesBase64(ref);
        base64Promises.set(ref, pending);
      }
      return pending;
    };

    await Promise.all([
      ...[...urlRefs].map(async (ref) => {
        const url = await this.signedUrl(ref, now);
        if (url) {
          resolvedUrlOrBase64.set(ref, { url });
          return;
        }
        const base64 = await loadBase64(ref);
        resolvedUrlOrBase64.set(ref, base64 !== null ? { base64 } : null);
      }),
      ...[...bareRefs].map(async (ref) => {
        resolvedBare.set(ref, await loadBase64(ref));
      }),
    ]);

    let urls = 0;
    let inlined = 0;
    let missing = 0;
    const source = (ref: string) => {
      const resolved = resolvedUrlOrBase64.get(ref);
      if (!resolved) missing += 1;
      else if ("url" in resolved) urls += 1;
      else inlined += 1;
      return resolved;
    };
    return {
      source,
      /** What a whole string becomes; one that is no reference stays as it is. */
      fill: (value: string): string => {
        if (isImageRef(value)) {
          inlined += 1;
          return resolvedBare.get(value) ?? BLANK_GIF;
        }
        const match = DATA_URL_REF.exec(String(value));
        if (!match) return value;
        const resolved = source(match[2]!);
        if (!resolved) return `data:image/gif;base64,${BLANK_GIF}`;
        return "url" in resolved ? resolved.url : `data:${match[1]};base64,${resolved.base64}`;
      },
      report: () => {
        if (inlined > 0 || missing > 0) this.#log("conversation_image_request_fallback", { urls, inlined, missing });
      },
      add: (counts: { urls: number; inlined: number; missing: number }) => {
        counts.urls += urls;
        counts.inlined += inlined;
        counts.missing += missing;
      },
    };
  }
}

const escaped = (text: string, at: number): boolean => {
  let slashes = 0;
  while (text[at - 1 - slashes] === "\\") slashes += 1;
  return slashes % 2 === 1;
};

/** The quotes of the JSON string that `at` is inside of. */
const quoteBefore = (text: string, at: number): number => {
  let quote = at > 0 ? text.lastIndexOf('"', at - 1) : -1;
  while (quote > 0 && escaped(text, quote)) quote = text.lastIndexOf('"', quote - 1);
  return quote;
};
const quoteAfter = (text: string, at: number): number => {
  let quote = text.indexOf('"', at);
  while (quote >= 0 && escaped(text, quote)) quote = text.indexOf('"', quote + 1);
  return quote;
};

const BLANK_GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
