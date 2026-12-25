import { withAttachmentPreamble } from "../chat-attachments.js";
import { LONG_TYPED_TEXT_PROMPT, typedTextInContext } from "../pasted-text.js";
import { TURN_PROMPT_MAX_CHARS, type CloudTurnContext } from "./turn-start.js";

const REFUSED_COUNT = /\battachments must (?:have|be) at most (\d+)\b/;

/** How many files a server takes with one message, when it just refused a message for having more. Older servers take 4. */
export const refusedAttachmentLimit = (error: unknown): number | null => {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const limit = Number(REFUSED_COUNT.exec(message)?.[1]);
  return Number.isSafeInteger(limit) && limit >= 0 ? limit : null;
};

type SentMessage = { prompt: string; attachments: string[]; context?: CloudTurnContext };

/**
 * The message for a server that takes only so many files with it: its text lists every file, so none is lost. A text too
 * long to hold the list as well goes along as a paste.
 */
export const withinAttachmentLimit = (
  { prompt, attachments, context }: { prompt: string; attachments: readonly string[]; context?: CloudTurnContext },
  limit: number,
): SentMessage => {
  const message = { attachments: attachments.slice(0, limit), ...(context ? { context } : {}) };
  if (attachments.length <= limit) return { ...message, prompt };
  const listed = withAttachmentPreamble(prompt, attachments);
  if (listed.length <= TURN_PROMPT_MAX_CHARS) return { ...message, prompt: listed };
  return { ...message, prompt: withAttachmentPreamble(LONG_TYPED_TEXT_PROMPT, attachments), context: typedTextInContext(prompt, context) };
};
