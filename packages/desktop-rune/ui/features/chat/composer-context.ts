import type { Dispatch, SetStateAction } from "react";
import type { ChatContext } from "@/shared/types/desktop";
import {
  EMAIL_SELECTION_SURFACE,
  VIEWER_SELECTION_SURFACE,
} from "@/features/workspace-display/file-viewer-store";

type ComposerContextState = {
  hasScreenshotContext: boolean;
  hasRecordingContext: boolean;
  hasFileContext: boolean;
  hasPastedTextContext: boolean;
  hasAppSelectionContext: boolean;
  hasViewerContext: boolean;
  hasEmailContext: boolean;
  hasActivityContext: boolean;
  hasWindowContext: boolean;
  hasVisibleWindowContext: boolean;
  hasSelectedTextContext: boolean;
  hasPendingCaptureContext: boolean;
  hasSubmittableContext: boolean;
  hasComposerContext: boolean;
};

type SetChatContext = Dispatch<SetStateAction<ChatContext | null>>;
type SetSelectedText = Dispatch<SetStateAction<string | null>>;

type DeriveComposerStateOptions = (
  | { message: string; hasMessage?: never }
  | { hasMessage: boolean; message?: never }
) & {
  chatContext?: ChatContext | null;
  selectedText?: string | null;
  conversationId?: string | null;
  requireConversationId?: boolean;
};

type ComposerPlaceholderOptions = {
  contextState: ComposerContextState;
};

const CHIP_LABEL_MAX_CHARS = 12;

export const truncateChipLabel = (
  text: string,
  max: number = CHIP_LABEL_MAX_CHARS,
): string => {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
};

type ComposerAppSelection = NonNullable<ChatContext["appSelection"]>;

export const getComposerAppSelections = (
  chatContext: ChatContext | null,
): ComposerAppSelection[] => {
  const list = chatContext?.appSelections;
  if (list && list.length > 0) return list;
  return chatContext?.appSelection ? [chatContext.appSelection] : [];
};

export const hasAttachedComposerChips = (
  chatContext: ChatContext | null,
  selectedText: string | null,
): boolean => {
  if (selectedText) return true;
  if (!chatContext) return false;
  if (chatContext.activity) return true;
  if (chatContext.window) return true;
  if (getComposerAppSelections(chatContext).length > 0) return true;
  if (chatContext.browserUrl) return true;
  if (chatContext.regionScreenshots && chatContext.regionScreenshots.length > 0)
    return true;
  if (chatContext.files && chatContext.files.length > 0) return true;
  if (chatContext.pastedTexts && chatContext.pastedTexts.length > 0) return true;
  if (chatContext.showCaptures && chatContext.showCaptures.length > 0) return true;
  if (chatContext.capturePending) return true;
  return false;
};

export const resolveComposerContextState = (
  chatContext: ChatContext | null,
  selectedText: string | null,
): ComposerContextState => {
  const hasVisibleWindowContext = Boolean(chatContext?.window);
  const windowContextEnabled = Boolean(
    chatContext?.window && chatContext.windowContextEnabled !== false,
  );
  const hasScreenshotContext = Boolean(
    chatContext?.regionScreenshots?.length ||
      chatContext?.showCaptures?.some((capture) => capture.status === "ready"),
  );
  const hasRecordingContext = Boolean(chatContext?.showCaptures?.length);
  const hasFileContext = Boolean(chatContext?.files?.length);
  const hasPastedTextContext = Boolean(chatContext?.pastedTexts?.length);
  const appSelections = getComposerAppSelections(chatContext);
  let hasAppSelectionContext = false;
  let hasEmailContext = false;
  let hasViewerContext = false;
  for (let i = 0; i < appSelections.length; i += 1) {
    const selection = appSelections[i]!;
    if (selection.surface === EMAIL_SELECTION_SURFACE) {
      hasEmailContext = true;
    } else if (selection.surface === VIEWER_SELECTION_SURFACE) {
      hasViewerContext = true;
    } else if (selection.snapshot) {
      hasAppSelectionContext = true;
    }
  }
  const hasActivityContext = Boolean(chatContext?.activity?.id);
  const hasWindowContext = windowContextEnabled;
  const hasSelectedTextContext = Boolean(selectedText);
  const hasPendingCaptureContext = Boolean(chatContext?.capturePending);
  const hasSubmittableContext = Boolean(
    hasScreenshotContext
      || hasFileContext
      || hasPastedTextContext
      || hasAppSelectionContext
      || hasActivityContext
      || hasWindowContext
      || hasSelectedTextContext,
  );

  return {
    hasScreenshotContext,
    hasRecordingContext,
    hasFileContext,
    hasPastedTextContext,
    hasAppSelectionContext,
    hasViewerContext,
    hasEmailContext,
    hasActivityContext,
    hasWindowContext,
    hasVisibleWindowContext,
    hasSelectedTextContext,
    hasPendingCaptureContext,
    hasSubmittableContext,
    hasComposerContext: Boolean(
      hasSubmittableContext ||
        hasPendingCaptureContext ||
        hasVisibleWindowContext ||
        hasViewerContext ||
        hasEmailContext,
    ),
  };
};

const PLACEHOLDER = "app.chat.composer.placeholder";

const resolveComposerPlaceholderKey = ({
  contextState,
}: ComposerPlaceholderOptions): string => {
  const key = (() => {
    if (contextState.hasPendingCaptureContext) return "capturing";
    if (contextState.hasRecordingContext) return "recording";
    if (contextState.hasScreenshotContext) return "screenshot";
    if (contextState.hasFileContext) return "file";
    if (contextState.hasPastedTextContext) return "pastedText";
    if (contextState.hasAppSelectionContext) return "selectedArea";
    if (contextState.hasEmailContext) return "email";
    if (contextState.hasViewerContext) return "open";
    if (contextState.hasActivityContext) return "activity";
    if (contextState.hasWindowContext) return "window";
    if (contextState.hasSelectedTextContext) return "selection";
    return "default";
  })();
  return `${PLACEHOLDER}.${key}`;
};

export const deriveComposerState = ({
  message,
  hasMessage: hasMessageOption,
  chatContext = null,
  selectedText = null,
  conversationId = null,
  requireConversationId = false,
}: DeriveComposerStateOptions) => {
  const contextState = resolveComposerContextState(chatContext, selectedText);
  const trimmedMessage = hasMessageOption === undefined ? (message?.trim() ?? "") : "";
  const hasMessage = hasMessageOption ?? Boolean(trimmedMessage);
  const hasConversation = !requireConversationId || Boolean(conversationId);
  const canSubmit = Boolean(
    hasConversation && (hasMessage || contextState.hasSubmittableContext),
  );

  return {
    contextState,
    placeholderKey: resolveComposerPlaceholderKey({ contextState }),
    trimmedMessage,
    hasMessage,
    canSubmit,
  };
};

export const clearComposerWindowContext = (setChatContext: SetChatContext) => {
  setChatContext((prev) => (
    prev
      ? {
          ...prev,
          window: null,
          browserUrl: null,
          windowScreenshot: null,
          windowAxTree: null,
          capturePending: false,
          windowContextEnabled: undefined,
        }
      : prev
  ));
};

export const removeComposerAppSelectionContext = (
  index: number,
  setChatContext: SetChatContext,
) => {
  setChatContext((prev) => {
    if (!prev) return prev;
    const existing = getComposerAppSelections(prev);
    if (index < 0 || index >= existing.length) return prev;
    const appSelections = existing.filter((_, i) => i !== index);
    return {
      ...prev,
      appSelections,
      appSelection: appSelections[appSelections.length - 1] ?? null,
    };
  });
};

export const clearComposerActivityContext = (setChatContext: SetChatContext) => {
  setChatContext((prev) => (
    prev ? { ...prev, activity: null } : prev
  ));
};

export const clearComposerSelectedTextContext = (
  setSelectedText: SetSelectedText,
  setChatContext: SetChatContext,
) => {
  setSelectedText(null);
  setChatContext((prev) => (prev ? { ...prev, selectedText: null } : prev));
};

export const removeComposerScreenshotContext = (
  index: number,
  setChatContext: SetChatContext,
) => {
  window.desktop?.capture.removeScreenshot?.(index);
  setChatContext((prev) => {
    if (!prev) return prev;
    const next = [...(prev.regionScreenshots ?? [])];
    next.splice(index, 1);
    return { ...prev, regionScreenshots: next };
  });
};

export const removeComposerFileContext = (
  index: number,
  setChatContext: SetChatContext,
) => {
  setChatContext((prev) => {
    if (!prev) return prev;
    const next = [...(prev.files ?? [])];
    next.splice(index, 1);
    return { ...prev, files: next };
  });
};

export const removeComposerPastedTextContext = (
  index: number,
  setChatContext: SetChatContext,
) => {
  setChatContext((prev) => {
    if (!prev) return prev;
    const next = [...(prev.pastedTexts ?? [])];
    next.splice(index, 1);
    return { ...prev, pastedTexts: next };
  });
};
