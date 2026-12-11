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

/**
 * What a sent message shows besides its text: its attached images and files, and the context
 * chips. A typed send and a dictation's bubble (`voiceSends`) both build it here, so a dictation
 * shows its attachments from the frame it appears, as a typed send does.
 */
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
 * The context a message goes out with, prepared once at Send: a ready Show Stella capture becomes
 * its contact sheet and summary. Preparing it again changes nothing, so every route can.
 */
export const prepareSentContext = (chatContext: ChatContext | null | undefined): ChatContext | null =>
  expandShowCaptures(chatContext);

/** What a sent message's bubble shows besides its text, as the route it goes by draws it. */
export type SentMessageShown = {
  attachments: ReturnType<typeof toDisplayAttachments>;
  metadata?: MessageMetadata;
};

/** What a send route's own bubble will show for a message: a dictation's bubble shows the same. */
export type SendPreview = (sent: {
  text: string;
  selectedText: string | null;
  chatContext: ChatContext | null;
}) => SentMessageShown;

/** The bubble of a message sent by this computer's chat (`useStreamingChatCore`). */
export const localSentMessageShown = (
  chatContext: ChatContext | null,
  selectedText: string | null | undefined,
  base: MessageMetadata | undefined,
  isLocalStorage: boolean,
): SentMessageShown => {
  const content = sentMessageContent(chatContext, selectedText, base, isLocalStorage);
  return {
    attachments: toDisplayAttachments(content.attachments),
    ...(content.metadata ? { metadata: content.metadata } : {}),
  };
};
