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