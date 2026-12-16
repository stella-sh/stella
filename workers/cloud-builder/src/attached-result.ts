import { isImageRef } from "@stella/contracts/conversation-image-ref";
import {
  ATTACHED_TOOL_IMAGE_MAX_BYTES,
  ATTACHED_TOOL_MAX_IMAGES,
  ATTACHED_TOOL_RESPONSE_MAX_BYTES,
  AttachedToolProtocolError,
  parseAttachedToolResponse,
  parseSerializedAgentToolResult,
  type AttachedToolResponse,
  type SerializedAuthorizedImage,
} from "@stella/executor-cloud/attached-tool-protocol";
import { createBridgeLane, type BridgeLane } from "./bridge-lane.js";
import type { ConversationImages } from "./conversation-images.js";

export type AttachedResultStore = {
  images?: ConversationImages;
  storeDetails?: (json: ReadableStream<Uint8Array>) => Promise<unknown>;
};

// All the agent leases in an owner share this store. Admit bodies only after
// dispatch and response headers; neither commands nor their waits hold a slot.
const drains = new WeakMap<ConversationImages, BridgeLane>();
const INLINE_BYTES = 128 * 1024;
const MAX_ENVELOPE = 512 * 1024; // 30k output characters, escaped, plus identifiers and notices
const invalid = () => new AttachedToolProtocolError("frame");

// The executor writes one JSON.stringify frame. Find the two unbounded fields
// without interpreting quoted delimiters (including across transport chunks).
// Leave actual scalar, image and envelope validation to JSON.parse + protocol.
class FrameReader {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  chunk: Uint8Array = new Uint8Array();
  pos = 0;
  depth = 0;
  bytes = 0;
  delimiter = "";

  constructor(body: ReadableStream<Uint8Array>, readonly admit: () => Promise<void>) {
    this.reader = body.getReader();
  }

  async *until(depth: number, delimiters: string): AsyncGenerator<Uint8Array> {
    let quoted = false;
    let escaped = false;
    this.delimiter = "";
    for (;;) {
      if (this.pos === this.chunk.length) {
        const next = await this.reader.read();
        if (next.done) {
          if (depth === 3 || quoted || this.depth !== 0) throw invalid();
          return;
        }
        const small = this.bytes <= INLINE_BYTES;
        this.bytes += next.value.byteLength;
        if (small && this.bytes > INLINE_BYTES) await this.admit();
        // HTTP and socket transports may append one LF.
        if (this.bytes > ATTACHED_TOOL_RESPONSE_MAX_BYTES + 1 ||
            (this.bytes > ATTACHED_TOOL_RESPONSE_MAX_BYTES && next.value.at(-1) !== 10)) throw invalid();
        this.chunk = next.value;
        this.pos = 0;
      }
      const start = this.pos;
      while (this.pos < this.chunk.length) {
        const byte = this.chunk[this.pos++];
        if (quoted) {
          if (escaped) escaped = false;
          else if (byte === 92) escaped = true;
          else if (byte === 34) quoted = false;
          continue;
        }
        if (byte === 34) quoted = true;
        const before = this.depth;
        if (byte === 123 || byte === 91) this.depth++;
        if (byte === 125 || byte === 93) this.depth--;
        if (before === depth && delimiters.includes(String.fromCharCode(byte))) {
          this.delimiter = String.fromCharCode(byte);
          if (this.pos - 1 > start) yield this.chunk.subarray(start, this.pos - 1);
          return;
        }
      }
      if (this.pos > start) yield this.chunk.subarray(start);
    }
  }

  async text(depth: number, delimiters: string, limit: number): Promise<string> {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    let value = "";
    for await (const bytes of this.until(depth, delimiters)) {
      if ((limit -= bytes.byteLength) < 0) throw invalid();
      value += decoder.decode(bytes, { stream: true });
    }
    return value + decoder.decode();
  }

  async details(store: AttachedResultStore["storeDetails"]): Promise<unknown> {
    const parts = this.until(2, ",}");
    const frame = this;
    // Enqueue copies: stream consumers may transfer the backing buffer,
    // including the closing delimiter and the next field of this frame.
    const prefix: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await parts.next();
      if (next.done) {
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
        return JSON.parse(prefix.map((part) => decoder.decode(part, { stream: true })).join("") + decoder.decode());
      }
      prefix.push(next.value);
      size += next.value.byteLength;
      if (size > INLINE_BYTES && store) {
        let index = 0;
        const ref = await store(new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (index < prefix.length) return controller.enqueue(prefix[index++].slice());
            const part = await parts.next();
            if (part.done) {
              if (!frame.delimiter) throw invalid();
              controller.close();
            } else controller.enqueue(part.value.slice());
          },
        }));
        if (!this.delimiter) throw invalid();
        return ref;
      }
      if (size > 2 * 1024 * 1024) throw new Error("Large tool details require conversation storage.");
    }
  }
}

const readImage = async (json: string, images?: ConversationImages): Promise<SerializedAuthorizedImage | string> => {
  const [image] = parseSerializedAgentToolResult({
    outcome: { kind: "ok", text: "" }, authorizedImages: [JSON.parse(json)],
  }).authorizedImages;
  if (!images?.available) {
    return image.data.length <= INLINE_BYTES ? image : "The workspace image requires conversation storage.";
  }
  const block = await images.store({ type: "image", data: image.data, mimeType: image.mimeType });
  if (block.type !== "image" || !isImageRef(block.data)) {
    return block.type === "text" ? block.text : "The workspace image could not be saved.";
  }
  // V8 can otherwise retain the original multi-MiB JSON as a sliced string.
  const sourcePath = new TextDecoder().decode(new TextEncoder().encode(image.sourcePath));
  return { sourcePath, mimeType: block.mimeType as typeof image.mimeType, data: block.data };
};

export const readAttachedResult = async (
  body: ReadableStream<Uint8Array>, store: AttachedResultStore,
): Promise<AttachedToolResponse> => {
  let leave: (() => void) | undefined;
  const frame = new FrameReader(body, async () => {
    if (store.images) {
      let lane = drains.get(store.images);
      if (!lane) {
        lane = createBridgeLane({ parallel: 1, queued: 512, waitMs: 10 * 60_000 });
        drains.set(store.images, lane);
      }
      leave = await lane.enter();
    }
  });
  try {
    const notices: string[] = [];
    let envelope = "";
    let details: unknown;
    let images: SerializedAuthorizedImage[] | undefined;
    for (;;) {
      envelope += await frame.text(2, ":", MAX_ENVELOPE - envelope.length);
      if (!frame.delimiter) break;
      envelope += ":";
      if (envelope.endsWith('"details":')) {
        if (details !== undefined) throw invalid();
        details = await frame.details(store.storeDetails);
        envelope += "null" + frame.delimiter;
      } else if (envelope.endsWith('"authorizedImages":')) {
        if (images) throw invalid();
        await frame.text(2, "[", 0);
        if (!frame.delimiter) throw invalid();
        images = [];
        for (;;) {
          const json = await frame.text(3, ",]", ATTACHED_TOOL_IMAGE_MAX_BYTES + 32 * 1024);
          const index = images.length + notices.length;
          if (json || index || frame.delimiter !== "]") {
            if (index >= ATTACHED_TOOL_MAX_IMAGES) throw invalid();
            const image = await readImage(json, store.images);
            if (typeof image === "string") notices.push(`Image ${index + 1}: ${image}`);
            else images.push(image);
          }
          if (frame.delimiter === "]") break;
          if (!frame.delimiter) throw invalid();
        }
        envelope += "[]";
      }
    }
    const response = parseAttachedToolResponse(JSON.parse(envelope));
    if (response.status !== "completed") return response;
    if (!images || response.result.authorizedImages.length) throw invalid();
    const { outcome } = response.result;
    const note = notices.length ? "\n" + notices.join("\n") : "";
    return {
      ...response,
      result: {
        outcome: outcome.kind === "ok"
          ? { kind: "ok", text: outcome.text + note }
          : { kind: "error", message: outcome.message + note },
        authorizedImages: images,
        details: details ?? null,
      },
    };
  } finally {
    leave?.();
    await frame.reader.cancel().catch(() => undefined);
  }
};
