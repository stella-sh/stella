/**
 * A stored conversation image. The cloud keeps image bytes in R2 and puts this reference where the base64 data
 * would be (an image block's `data`, or after `;base64,` in a data URL). Whatever sends the conversation to a model
 * replaces it with the bytes first: the cloud runtime for its own turns, the model gateway for anything else (a
 * computer that took the chat back from the cloud sends the references as they are).
 */
export const IMAGE_REF_PREFIX = "stella-r2-image:";

/** Every stored conversation image lives under `conversation-images/<sha256 hex of the owner id>/`. */
export const CONVERSATION_IMAGES_ROOT = "conversation-images/";

/** A data URL whose payload is a reference: `data:<mime>;base64,stella-r2-image:<key>`. */
export const IMAGE_REF_DATA_URL = /^data:([^;,]+);base64,(stella-r2-image:.+)$/su;

export const isImageRef = (data: unknown): data is string =>
  typeof data === "string" && data.startsWith(IMAGE_REF_PREFIX);

export const imageRef = (key: string): string => `${IMAGE_REF_PREFIX}${key}`;

export const imageRefKey = (data: string): string => data.slice(IMAGE_REF_PREFIX.length);
/**
 * A message too large for one stored row keeps a smaller picture in `data`, and names the stored one beside it
 * (`stella.original`). Whatever sends the message to a model uses that one.
 */
export const originalImageRef = (part: unknown): string | undefined => {
  const block = part as { type?: unknown; stella?: { original?: unknown } } | null;
  return block?.type === "image" && isImageRef(block.stella?.original) ? block.stella.original : undefined;
};

const STORED_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The message with every smaller picture named as its stored one, as cloud turns keep theirs. */
export const withOriginalImageRefs = <T>(message: T): T => {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content) || !content.some((part) => originalImageRef(part))) return message;
  return {
    ...message,
    content: content.map((part) => {
      const ref = originalImageRef(part);
      if (!ref) return part;
      const mimeType = STORED_TYPES[ref.slice(ref.lastIndexOf(".") + 1)];
      return { ...part, data: ref, ...(mimeType ? { mimeType } : {}) };
    }),
  };
};

/** Every stored picture a message or a record of the model's history names, wherever in it. */
export const picturesNamedIn = (record: unknown): string[] =>
  (typeof record === "string" ? record : JSON.stringify(record) ?? "").match(/stella-r2-image:conversation-images\/[\w./-]+/g) ?? [];

/** Stands in for a stored image whose bytes are gone (deleted with the chat's cloud copy, or never stored). */
export const MISSING_IMAGE_NOTE = "[Image unavailable: it is no longer in storage.]";

/**
 * `POST /conversations/:id/history/query` with `{ op: HISTORY_IMAGE_OP, ref }`: one stored image of the chat, for a
 * computer that takes the chat back from the cloud and needs the bytes behind the cloud's references.
 */
export const HISTORY_IMAGE_OP = "image";

export type HistoryImageResponse = { image: { mimeType: string; data: string } } | { missing: true };
