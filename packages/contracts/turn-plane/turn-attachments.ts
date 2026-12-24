import { withAttachmentPreamble } from "../chat-attachments.js";

const REFUSED_COUNT = /\battachments must (?:have|be) at most (\d+)\b/;

/** How many files a server takes with one message, when it just refused a message for having more. Older servers take 4. */
export const refusedAttachmentLimit = (error: unknown): number | null => {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const limit = Number(REFUSED_COUNT.exec(message)?.[1]);
  return Number.isSafeInteger(limit) && limit >= 0 ? limit : null;
};

/** The message for a server that takes only so many files with it: its text lists every file, so none is lost. */
export const withinAttachmentLimit = (
  message: { prompt: string; attachments: readonly string[] },
  limit: number,
): { prompt: string; attachments: string[] } => ({
  prompt: message.attachments.length > limit ? withAttachmentPreamble(message.prompt, message.attachments) : message.prompt,
  attachments: message.attachments.slice(0, limit),
});
