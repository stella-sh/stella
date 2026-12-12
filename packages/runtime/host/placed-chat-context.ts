import { readViewAction } from "@stella/contracts/backend/views";
import type { RuntimeChatPayload } from "@stella/contracts/protocol";
import {
  TURN_CONTEXT_DISPLAY_MAX_CHARS,
  TURN_CONTEXT_TEXT_MAX_CHARS,
  type CloudTurnContext,
} from "@stella/contracts/turn-plane/turn-start";
import { buildChatPromptMessages } from "../kernel/chat-prompt-context.js";

export class PlacedChatTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlacedChatTooLargeError";
  }
}

const formatChars = (chars: number) => chars.toLocaleString("en-US");

export const placedChatContext = (
  payload: Pick<RuntimeChatPayload, "chatContext" | "selectedText" | "messageMetadata">,
): CloudTurnContext | undefined => {
  const selectedText =
    (typeof payload.selectedText === "string" ? payload.selectedText : null) ??
    payload.chatContext?.selectedText ??
    null;
  const viewAction = readViewAction(payload.messageMetadata?.context);
  if (!payload.chatContext && !selectedText?.trim()) return viewAction ? { display: { viewAction } } : undefined;
  const built = buildChatPromptMessages({
    userPrompt: "",
    selectedText,
    chatContext: payload.chatContext ?? null,
  });
  const text = (built.promptMessages ?? [])
    .map((message) => message.text)
    .filter((part) => part.trim())
    .join("\n\n");
  const display: Record<string, unknown> = {
    ...(viewAction ? { viewAction } : {}),
    ...(built.appSelectionLabel ? { appSelectionLabel: built.appSelectionLabel } : {}),
    ...(built.appSelectionLabels?.length ? { appSelectionLabels: built.appSelectionLabels } : {}),
    ...(built.activityLabel ? { activityLabel: built.activityLabel } : {}),
    ...(built.quotedText ? { quotedText: built.quotedText } : {}),
    ...(built.pastedTexts?.length ? { pastedTexts: built.pastedTexts } : {}),
    ...(built.windowContextLabel ? { windowLabel: built.windowContextLabel } : {}),
    ...(built.browserUrl ? { browserUrl: built.browserUrl } : {}),
  };
  if (text.length > TURN_CONTEXT_TEXT_MAX_CHARS) {
    throw new PlacedChatTooLargeError(
      `The pasted or attached text is too long to send to where Stella runs (${formatChars(text.length)} characters; the limit is ${formatChars(TURN_CONTEXT_TEXT_MAX_CHARS)}). Attach it as a file instead.`,
    );
  }
  let shown = display;
  if (JSON.stringify(shown).length > TURN_CONTEXT_DISPLAY_MAX_CHARS) {
    const { windowLabel: _windowLabel, ...rest } = shown;
    shown = rest;
  }
  if (JSON.stringify(shown).length > TURN_CONTEXT_DISPLAY_MAX_CHARS) {
    shown = {
      ...shown,
      ...(built.pastedTexts?.length
        ? { pastedTexts: built.pastedTexts.map(({ lines, chars }) => ({ lines, chars })) }
        : {}),
      ...(built.quotedText ? { quotedText: built.quotedText.slice(0, 1_000) } : {}),
    };
  }
  const hasDisplay =
    Object.keys(shown).length > 0 &&
    JSON.stringify(shown).length <= TURN_CONTEXT_DISPLAY_MAX_CHARS;
  if (!text && !hasDisplay) return undefined;
  return {
    ...(text ? { text } : {}),
    ...(hasDisplay ? { display: shown } : {}),
  };
};
