import { isImageRef } from "@stella/contracts/conversation-image-ref";

/** From here on the image budget (`stella/image-budget.ts`) alone decides: what it keeps fits. */
const ROOMY_WINDOW = 128_000;
/** The share of a smaller window that pictures may take. */
const PICTURE_SHARE = 0.5;
/** Stored pictures are at most 2,000 px on their long edge, and a model counts about a token per 750 pixels. */
const MOST_PICTURE_TOKENS = 5_400;
/** Base64 characters per token, at about 0.16 bytes a pixel. */
const CHARS_PER_TOKEN = 160;

type Part = { type: string; data?: unknown };

const tokensOf = ({ data }: Part): number =>
  isImageRef(data) ? MOST_PICTURE_TOKENS : Math.min(MOST_PICTURE_TOKENS, Math.ceil(String(data).length / CHARS_PER_TOKEN));

/**
 * A message brought into a model with a small window keeps its text and its first pictures that have room there; a note
 * says how many are missing. Unknown windows (0) and roomy ones change nothing.
 */
export const withPictureRoom = <T extends { role: string; content?: unknown }>(message: T, window: number): T => {
  if (message.role !== "user" || !Array.isArray(message.content) || window <= 0 || window >= ROOMY_WINDOW) return message;
  let left = window * PICTURE_SHARE;
  let missing = 0;
  const content = (message.content as Part[]).filter((part) => {
    if (part.type !== "image") return true;
    left -= tokensOf(part);
    if (left >= 0) return true;
    missing += 1;
    return false;
  });
  if (missing === 0) return message;
  const note = `[${missing} more ${missing === 1 ? "picture is" : "pictures are"} in this message, but this model has no room for ${missing === 1 ? "it" : "them"}. Say so if it matters to the answer.]`;
  return { ...message, content: [...content, { type: "text", text: note }] };
};