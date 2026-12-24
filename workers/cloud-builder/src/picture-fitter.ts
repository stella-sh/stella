import { WorkerEntrypoint } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { isImageRef } from "@stella/contracts/conversation-image-ref";
import { base64EncodedLength } from "@stella/runtime/kernel/shared/image-caps.js";
import { sanitizeInlineImagePayload } from "@stella/runtime/kernel/shared/image-payload.js";
import type { Env } from "./build-session/shared/env.js";
import { readImageHeaderDimensions } from "./cloud-image-fit.js";
import { ConversationImages, type ConversationImageScope } from "./conversation-images.js";

const LARGEST_EDGE = 2000;
const SMALLEST_EDGE = 240;
const QUALITY = 70;
/** What a detailed photo takes at that quality, for the first try. */
const BYTES_PER_PIXEL = 0.16;
const TRIES = 3;

export type FitPictureArgs = {
  scope: ConversationImageScope;
  data: string;
  mimeType: string;
  /** The longest base64 the smaller picture may be. */
  longest: number;
  /** The most paid transformations it may take. */
  most: number;
};
export type FittedPicture = { data: string; mimeType: string; original: string };
export type FitPictureResult = { picture: FittedPicture | null; transformations: number };

/** The binding, for at most `most` transformations; reading a picture's size is free. */
const counted = (images: ImagesBinding, most: number) => {
  const count = { used: 0 };
  const binding = {
    info: (stream: ReadableStream<Uint8Array>) => images.info(stream),
    input: (stream: ReadableStream<Uint8Array>) => {
      if (count.used >= most) throw new Error("No transformations left for this picture.");
      count.used += 1;
      return images.input(stream);
    },
  } as unknown as ImagesBinding;
  return { count, binding };
};

/**
 * Stores one picture of a chat message and makes the smaller one its row holds. One call per picture, outside the
 * chat's object: that only waits, and never holds a decoded picture. No picture when either can't be done.
 */
export class PictureFitter extends WorkerEntrypoint<Env> {
  async fit({ scope, data, mimeType, longest, most }: FitPictureArgs): Promise<FitPictureResult> {
    if (!this.env.IMAGES) return { picture: null, transformations: 0 };
    const { count, binding } = counted(this.env.IMAGES, most);
    const fitted = async (): Promise<FittedPicture | null> => {
      const picture = sanitizeInlineImagePayload(data, mimeType);
      if (!picture) return null;
      const smaller = await smallerPicture(binding, Buffer.from(picture.data, "base64"), longest, Math.min(TRIES, most));
      if (!smaller) return null;
      const store = new ConversationImages({ env: { ...this.env, IMAGES: binding }, scope: () => scope, log: () => undefined });
      const stored = await store.store({ type: "image", data: picture.data, mimeType: picture.mediaType });
      if (stored.type !== "image" || !isImageRef(stored.data)) return null;
      return { data: smaller, mimeType: "image/jpeg", original: stored.data };
    };
    const picture = await fitted().catch(() => null);
    return { picture, transformations: count.used };
  }
}

const smallerPicture = async (images: ImagesBinding, bytes: Uint8Array, longest: number, tries: number): Promise<string | null> => {
  const stream = () => new Response(bytes).body as ReadableStream<Uint8Array>;
  let size = readImageHeaderDimensions(bytes);
  if (!size) {
    const info = await images.info(stream());
    if (!("width" in info)) return null;
    size = { width: info.width, height: info.height };
  }
  const long = Math.max(size.width, size.height);
  const shape = Math.min(size.width, size.height) / long;
  const room = Math.floor((longest * 3) / 4) - 4;
  const largest = Math.min(LARGEST_EDGE, long);
  let edge = Math.min(largest, Math.floor(Math.sqrt(room / BYTES_PER_PIXEL / shape)));
  let best: string | null = null;
  for (let tried = 0; tried < tries && edge >= SMALLEST_EDGE; tried += 1) {
    const result = await images
      .input(stream())
      .transform({ width: edge, height: edge, fit: "scale-down" })
      .output({ format: "image/jpeg", quality: QUALITY, background: "#ffffff" });
    const encoded = Buffer.from(await result.response().arrayBuffer());
    if (encoded.byteLength === 0) return null;
    const fits = encoded.byteLength <= room;
    if (fits) best = encoded.toString("base64");
    // A picture takes about as many bytes per pixel a little smaller or larger, so the next try aims at the room itself.
    if (fits && (edge === largest || encoded.byteLength > room * 0.75)) break;
    if (best && !fits) break;
    edge = Math.min(largest, Math.floor(edge * Math.sqrt((room * 0.9) / encoded.byteLength)));
  }
  return best;
};
