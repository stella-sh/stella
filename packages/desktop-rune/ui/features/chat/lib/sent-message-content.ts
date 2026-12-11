import type { ChatContext } from "@/shared/types/desktop";
import type { MessageMetadata } from "@/features/chat/lib/event-transforms";
import { getComposerAppSelections } from "../composer-context";
import { toPastedTextDescriptor } from "./paste-context";
import { expandShowCaptures } from "@/features/show-stella/use-show-stella";
import {
  buildAllLocalAttachments,
  toDisplayAttachments,
  type LocalAttachment,
} from "../streaming/message-context";

const QUOTED_TEXT_PREVIEW_MAX_CHARS = 4_000;

export const buildContextMessageMetadata = (
  chatContext: ChatContext | null,
  selectedText: string | null | undefined,
  base?: MessageMetadata,
): MessageMetadata | undefined => {
  const appSelectionLabels = getComposerAppSelections(chatContext)
    .map((selection) => selection.label?.trim() ?? "")
    .filter((label) => label.length > 0);
  const appSelectionLabel =
    appSelectionLabels.length > 0 ? appSelectionLabels.join(", ") : undefined;
  const activityLabel = chatContext?.activity?.label?.trim();
  const pastedTexts = (chatContext?.pastedTexts ?? [])
    .map((text) => text?.trim() ?? "")
    .filter((text) => text.length > 0)
    .map(toPastedTextDescriptor);
  const quotedSource =
    selectedText?.trim() || chatContext?.selectedText?.trim() || "";
  const quotedText = quotedSource
    ? quotedSource.slice(0, QUOTED_TEXT_PREVIEW_MAX_CHARS)
    : undefined;
  if (
    !appSelectionLabel &&
    !activityLabel &&
    pastedTexts.length === 0 &&
    !quotedText
  ) {
    return base;
  }

  return {
    ...(base ?? {}),
    context: {
      ...(base?.context ?? {}),
      ...(appSelectionLabel ? { appSelectionLabel } : {}),
      ...(appSelectionLabels.length > 0 ? { appSelectionLabels } : {}),
      ...(activityLabel ? { activityLabel } : {}),
      ...(pastedTexts.length > 0 ? { pastedTexts } : {}),
      ...(quotedText ? { quotedText } : {}),
    },
  };
};

export const sentMessageContent = (
  chatContext: ChatContext | null,
  selectedText: string | null | undefined,
  base: MessageMetadata | undefined,
  isLocalStorage: boolean,
): { attachments: LocalAttachment[]; metadata: MessageMetadata | undefined } => ({
  attachments:
    isLocalStorage && (chatContext?.regionScreenshots?.length || chatContext?.files?.length)
      ? buildAllLocalAttachments(chatContext)
      : [],
  metadata: buildContextMessageMetadata(chatContext, selectedText, base),
});

/**
 * The images and files a sent message's bubble shows: every one picked, whichever storage the chat
 * uses. A cloud chat sends them up from its context rather than as attachment refs, but its bubble
 * shows the picked previews from the first frame and keeps them once the stored message replaces it.
 */
export const shownSentAttachments = (
  chatContext: ChatContext | null,
): ReturnType<typeof toDisplayAttachments> =>
  chatContext?.regionScreenshots?.length || chatContext?.files?.length
    ? toDisplayAttachments(buildAllLocalAttachments(chatContext))
    : [];

export const prepareSentContext = (chatContext: ChatContext | null | undefined): ChatContext | null =>
  expandShowCaptures(chatContext);

export type SentMessageShown = {
  attachments: ReturnType<typeof toDisplayAttachments>;
  metadata?: MessageMetadata;
};

export type SendPreview = (sent: {
  text: string;
  selectedText: string | null;
  chatContext: ChatContext | null;
}) => SentMessageShown;

export const localSentMessageShown = (
  chatContext: ChatContext | null,
  selectedText: string | null | undefined,
  base: MessageMetadata | undefined,
  isLocalStorage: boolean,
): SentMessageShown => {
  const content = sentMessageContent(chatContext, selectedText, base, isLocalStorage);
  return {
    attachments: shownSentAttachments(chatContext),
    ...(content.metadata ? { metadata: content.metadata } : {}),
  };
};
