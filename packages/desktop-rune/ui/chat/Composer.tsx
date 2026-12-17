import { lookMaterial, Surface, useLook } from "../looks/seams";
import { chromeGlass, COMPOSER_GLASS_ID, composerGroupGlass } from "../shell/glass";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { onPhone } from "../shell/phone";
import { PhoneComposer, type ComposerVariant } from "./PhoneComposer";
import type { ChatContext } from "@/shared/types/desktop";
import { useComposerModelPinned } from "@/features/chat/composer-model-pin-store";
import { useOptimisticStop } from "@/features/chat/hooks/use-optimistic-stop";
import { deriveComposerState, hasAttachedComposerChips } from "@/features/chat/composer-context";
import { attachPastedText, shouldAttachPastedText } from "@/features/chat/lib/paste-context";
import { PASTE_AS_ATTACHMENT_MIN_CHARS, PASTE_AS_ATTACHMENT_MIN_LINES } from "@stella/contracts/pasted-text";
import { findDelegatedModelMentions } from "@stella/contracts/model-mentions";
import { useDictation, useDictationInput } from "@/features/dictation/hooks/use-dictation";
import { joinTranscriptOntoBase, type VoiceSendTarget } from "@/features/dictation/services/voice-sends";
import type { SpokenEstimate } from "@stella/contracts/dictation-estimate";
import { useDictationPaste } from "@/features/dictation/hooks/use-dictation-paste";
import { DictationCancelButton, DictationRecordingBar } from "./DictationRecordingBar";
import { applyComposerModelMention, findComposerModelMentionTrigger, type ComposerModelMentionMenuHandle, type ComposerModelMentionOption, type ComposerModelMentionTrigger } from "@/app/chat/ComposerModelMentionMenu";
import { ComposerModelMentionMenu } from "./ComposerModelMentionMenu";
import { MiniModelPicker } from "./MiniModelPicker";
import { useUiState } from "@/context/ui-state";
import { useStellaModelsSignIn } from "@/global/auth/hooks/use-stella-models-sign-in";
import { platformCapabilities } from "@/platform/capabilities";
import { useRealtimeVoiceOffered } from "@/shared/lib/realtime-voice-visibility";
import { useT } from "@/shared/i18n";
import type { InputKeyEvent } from "../../host/rune-jsx/props";
import { APP_TRACKING, derive, fontSize, mixOklch, useTokens, radius } from "../theme";
import { ComposerContextRow } from "./ComposerContextRow";
import { ComposerLeadRow } from "./ComposerLeadRow";
import type { AssistantReplyPeekProps } from "./AssistantReplyPeek";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { ComposerMicButton, ComposerRealtimeVoiceButton, ComposerSubmitButton, ComposerTextarea } from "./ComposerPrimitives";
import { ScreenshotPreviewOverlay, useScreenshotPreview } from "./ScreenshotPreview";
import { BrowserAttachmentTray } from "./BrowserAttachmentTray";
import { panelSurface } from "./surfaces";
import { attachPathsToContext } from "./attach-paths";
import { rune } from "./engine";
import { useComputerModelKnown } from "../settings/model-preferences";
import { CHAT_GLIDE } from "./glide";
import { composerTabMemory } from "../shell/composer-tab-memory";
import { estimateTextWidth } from "@stella/views/format";

const MemoComposerMicButton = memo(ComposerMicButton);
const MemoComposerSubmitButton = memo(ComposerSubmitButton);
const NON_WHITESPACE_RE = /\S/;

type MentionMark = { start: number; end: number; color: string; bg: string; radius: number; pad: number; vpad: number };
const EMPTY_MARKS: MentionMark[] = [];

export const COMPOSER_MAX_W = 800;
export const MIN_COMPOSER_SHELL_HEIGHT = 46;
const EXPANDED_RADIUS = 20;
const SHELL_SPRING = CHAT_GLIDE;
const LINE = fontSize.md * 1.5;
const PILL_INPUT_PAD_X = 4;
export const COMPOSER_NARROW_W = 600;
export const COMPOSER_PAD_TOP = 4;
export const COMPOSER_GAP = 8;
const COMPOSER_PAD_X = 24;

const COMPOSER_SHELL_INSET = 24;
export const COMPOSER_CAPPED_PAD_X = COMPOSER_PAD_X + COMPOSER_SHELL_INSET;
export const composerShellMaxW = (composerW: number, max = COMPOSER_MAX_W, padX = COMPOSER_CAPPED_PAD_X) => (composerW > 0 ? Math.min(max, composerW - padX * 2) : max);
const MENU_KEYS = ["ArrowUp", "ArrowDown", "Tab", "Escape", "Enter"];
const STOP_KEYS = ["Escape"];
const NO_KEYS: string[] = [];
const INPUT_MAX_H = 200;
const PASTE_AS_ATTACHMENT = { minChars: PASTE_AS_ATTACHMENT_MIN_CHARS, minLines: PASTE_AS_ATTACHMENT_MIN_LINES };

const WIDE_ASCII_GLYPHS = "MWmw@%#&QGODHNU";
const PRINTABLE_ASCII_UNITS = (() => {
  const units = new Float64Array(128);
  for (let code = " ".charCodeAt(0); code <= "~".charCodeAt(0); code += 1) {
    const glyph = String.fromCharCode(code);
    units[code] = WIDE_ASCII_GLYPHS.includes(glyph) ? 1.2 : glyph >= "A" && glyph <= "Z" ? 0.95 : 0.85;
  }
  return units;
})();

export function upperBoundPrintableAsciiLineWidth(text: string, size: number, start = 0, end = text.length): number | null {
  let units = 0;
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      const unit = PRINTABLE_ASCII_UNITS[code];
      if (!unit) return null;
      units += unit;
    } else if (code >= 0x2000 && code <= 0x206f) {
      // General punctuation (curly quotes, en/em dashes, ellipsis)
      units += code === 0x2014 || code === 0x2026 ? 1.15 : 0.75;
    } else if (code >= 0x00a0 && code <= 0x024f) {
      // Latin-1 Supplement & Latin Extended
      units += 0.95;
    } else {
      // CJK, emoji, other scripts: conservative wide upper bound
      units += 1.25;
    }
  }
  return units * size + (end - start) * Math.abs(APP_TRACKING);
}

export const useMentionMarks = (message: string, tokens: ReturnType<typeof useTokens>): MentionMark[] => {
  const look = derive(tokens, "model-mention-inline", (k) => ({ color: k.c.primary, bg: mixOklch(k.c.primary, 14, "transparent") }));
  return useMemo(() => {
    if (!message || !message.includes("@")) return EMPTY_MARKS;
    const mentions = findDelegatedModelMentions(message);
    if (mentions.length === 0) return EMPTY_MARKS;
    return mentions.map((mention) => ({ start: mention.start, end: mention.end, color: look.color, bg: look.bg, radius: radius.xs, pad: 0, vpad: 0 }));
  }, [look.bg, look.color, message]);
};

export type { ComposerVariant };

type ComposerProps = {
  message: string;
  setMessage: Dispatch<SetStateAction<string>>;
  chatContext: ChatContext | null;
  setChatContext: Dispatch<SetStateAction<ChatContext | null>>;
  selectedText: string | null;
  setSelectedText: Dispatch<SetStateAction<string | null>>;
  isStreaming: boolean;
  canSubmit: boolean;
  focusRequestId?: number;
  conversationId: string | null;
  onSend: () => void;
  onSendVoice?: (spoken: SpokenEstimate) => VoiceSendTarget | null;
  onStop: () => void;
  isDragOver?: boolean;
  dropTextRef?: MutableRefObject<((text: string) => void) | null>;
  replyPeek?: AssistantReplyPeekProps | null;
  suggestionsActive?: boolean;
  /** The phone's only (PhoneComposer): `viewer` floats inside the phone's full-bleed viewer. */
  variant?: ComposerVariant;
  /** The phone's only: a placeholder override (inside the phone file viewer). */
  placeholderOverride?: string;
  /** The phone's only: hides the native text input overlay while its host bar fades out (immersive media). */
  inputHidden?: boolean;
  /** Writing to people, not Stella: no model choice, no @model suggestions, no live voice. */
  people?: { placeholder: string };
};

export const composerShellLook = (t: ReturnType<typeof useTokens>) =>
  derive(t, "composer-shell", (k) =>
    lookMaterial(k, "composerShell", {
      ...panelSurface(k),
      focusBorder: mixOklch(k.c.primary, 18, k.c.border),
      dragBorder: mixOklch(k.c.primary, 42, k.c.border),
      dragRing: [
        { x: 0, y: 0, blur: 0, spread: 2, color: mixOklch(k.c.primary, 38, "transparent") },
        { x: 0, y: 0, blur: 0, spread: 6, color: mixOklch(k.c.primary, 10, "transparent") },
      ],
      dictationRule: mixOklch(k.c.border, 50, "transparent"),
    }),
  );

const PILL_EXPAND_EARLY = fontSize.md * 2;

function usePillExpansion(message: string, forceExpanded: boolean, allowAsciiFastPath: boolean, nativeLines: number) {
  const fieldW = useRef(0);
  const [pillFieldW, setPillFieldW] = useState(0);
  const typing = message.length > 0;
  const typingRef = useRef(typing);
  typingRef.current = typing;
  if (typing && pillFieldW !== fieldW.current) setPillFieldW(fieldW.current);
  const measureW = Math.max(1, pillFieldW - PILL_INPUT_PAD_X * 2 - PILL_EXPAND_EARLY);
  const hasNewline = typing && message.includes("\n");
  const estimatedW = typing && !hasNewline && pillFieldW > 0 ? estimateTextWidth(message, fontSize.md) : 0;
  const asciiUpperW = typing && !hasNewline && allowAsciiFastPath && pillFieldW > 0 ? upperBoundPrintableAsciiLineWidth(message, fontSize.md) : null;
  const plainlyShort = asciiUpperW !== null && asciiUpperW < measureW;
  const notePillFieldW = useCallback((w: number) => {
    fieldW.current = w;
    if (typingRef.current) setPillFieldW((prev) => (Math.abs(prev - w) < 0.5 ? prev : w));
  }, []);
  const expanded = !forceExpanded && typing && pillFieldW > 0 && (hasNewline || nativeLines > 1 || (!plainlyShort && estimatedW >= measureW));
  return { expanded, measure: null, notePillFieldW };
}

const WRAP_AHEAD = "MM";
const WRAP_AHEAD_UPPER_W = upperBoundPrintableAsciiLineWidth(WRAP_AHEAD, fontSize.md)!;
const FIELD_PAD_X = 16;
const FIELD_PAD_TOP = 10;
const FIELD_PAD_BOTTOM = 2;
const FIELD_MIN_H = 36;
const MAX_LINES = Math.floor((INPUT_MAX_H - FIELD_PAD_TOP - FIELD_PAD_BOTTOM) / LINE);

function estimateExpandedLines(message: string, textW: number): number {
  let lines = 0;
  let lineStart = 0;
  const wrapAdvance = WRAP_AHEAD_UPPER_W;
  for (let i = 0; i <= message.length; i += 1) {
    if (i < message.length && message.charCodeAt(i) !== 10) continue;
    const seg = message.slice(lineStart, i);
    const extra = i === message.length ? wrapAdvance : 0;
    const est = estimateTextWidth(seg, fontSize.md) + extra;
    lines += Math.max(1, Math.ceil(est / Math.max(1, textW)));
    if (lines >= MAX_LINES) return MAX_LINES;
    lineStart = i + 1;
  }
  return Math.max(1, Math.min(MAX_LINES, lines));
}

function useWrapReserve(message: string, expanded: boolean, nativeLines: number) {
  const [fieldW, setFieldW] = useState(0);
  const active = expanded && message.length > 0;
  const textW = fieldW - FIELD_PAD_X * 2;
  const estLines = active && textW > 0 ? estimateExpandedLines(message, textW) : 1;
  const minLines = active ? Math.min(MAX_LINES, Math.max(1, estLines, nativeLines)) : 1;
  const noteFieldW = useCallback((w: number) => setFieldW((prev) => (Math.abs(prev - w) < 0.5 ? prev : w)), []);
  return { measure: null, minLines, noteFieldW };
}

type ModelPillState = { want: boolean; expanded: boolean; shown: boolean; waiting: boolean };

function useModelPillShown(want: boolean, expanded: boolean): boolean {
  const [state, setState] = useState<ModelPillState>({ want, expanded, shown: want, waiting: false });
  let next = state;
  if (state.want !== want || state.expanded !== expanded) {
    const arrivesWithOpening = want && !state.shown && expanded && !state.expanded;
    const waiting = want && expanded && (arrivesWithOpening || state.waiting);
    next = { want, expanded, shown: want && !waiting, waiting };
    setState(next);
  }
  useEffect(() => {
    if (!next.waiting) return;
    const timer = setTimeout(() => setState((s) => (s.waiting ? { ...s, waiting: false, shown: s.want } : s)), SHELL_SPRING.dur * 1000);
    return () => clearTimeout(timer);
  }, [next.waiting]);
  return next.shown;
}

const ComposerRealtimeVoiceSlot = memo(function ComposerRealtimeVoiceSlot({ onPress }: { onPress: () => void }) {
  const { state: uiState } = useUiState();
  return <ComposerRealtimeVoiceButton active={Boolean(uiState.isVoiceRtcActive)} onPress={onPress} />;
});

type ComposerRightControlsProps = {
  inputId: string;
  dictationOwnsControls: boolean;
  showModelPicker: boolean;
  transcribingShown: boolean;
  dictationEnabled: boolean;
  dictationErrorTitle: string | undefined;
  showRealtimeVoice: boolean;
  canSubmitWithDictation: boolean;
  onCancelDictation: () => void;
  onToggleDictation: () => void;
  onMicHover: (inside: boolean) => void;
  onMicFocus: (isFocused: boolean) => void;
  onToggleRealtimeVoice: () => void;
  onSubmit: () => void;
};

const ComposerRightControls = memo(function ComposerRightControls({
  inputId,
  dictationOwnsControls,
  showModelPicker,
  transcribingShown,
  dictationEnabled,
  dictationErrorTitle,
  showRealtimeVoice,
  canSubmitWithDictation,
  onCancelDictation,
  onToggleDictation,
  onMicHover,
  onMicFocus,
  onToggleRealtimeVoice,
  onSubmit,
}: ComposerRightControlsProps) {
  return (
    <>
      {showModelPicker ? (
        <box key="model" shrink={false} matched={`${inputId}-model`} matchedInPlace motion={SHELL_SPRING} enter="fade" exit="fade">
          <MiniModelPicker />
        </box>
      ) : null}
      {dictationOwnsControls ? null : (
        <row key="buttons" shrink={false} align="center" gap={8} matched={`${inputId}-right`} matchedInPlace motion={SHELL_SPRING}>
          <row align="center" gap={2}>
            {transcribingShown ? <DictationCancelButton onClick={onCancelDictation} /> : null}
            {dictationEnabled ? (
              <MemoComposerMicButton
                isTranscribing={transcribingShown}
                disabled={transcribingShown}
                onPress={onToggleDictation}
                onHover={onMicHover}
                onFocus={onMicFocus}
                title={dictationErrorTitle}
              />
            ) : null}
            {showRealtimeVoice ? <ComposerRealtimeVoiceSlot onPress={onToggleRealtimeVoice} /> : null}
          </row>
          {showRealtimeVoice ? null : <MemoComposerSubmitButton disabled={!canSubmitWithDictation} animated onPress={onSubmit} />}
        </row>
      )}
    </>
  );
});

function ComposerImpl({
  message,
  setMessage,
  chatContext,
  setChatContext,
  selectedText,
  setSelectedText,
  isStreaming,
  canSubmit,
  focusRequestId,
  conversationId,
  onSend,
  onSendVoice,
  onStop,
  isDragOver = false,
  dropTextRef,
  replyPeek,
  suggestionsActive: suggestionsWanted = true,
  people,
}: ComposerProps) {
  const suggestionsActive = suggestionsWanted && !people;
  const t = useT();
  const tokens = useTokens();
  const voiceVisible = useRealtimeVoiceOffered();
  const inputId = `composer-input:${useId()}`;
  const modelMentionMenuRef = useRef<ComposerModelMentionMenuHandle | null>(null);
  const [modelMentionTrigger, setModelMentionTrigger] = useState<ComposerModelMentionTrigger | null>(null);
  const modelMentionTriggerRef = useRef<ComposerModelMentionTrigger | null>(null);
  modelMentionTriggerRef.current = modelMentionTrigger;
  const [narrow, setNarrow] = useState(false);
  const caretRef = useRef<number | null>(null);
  const valueRef = useRef(message);
  valueRef.current = message;
  const { canStop, requestStop } = useOptimisticStop(isStreaming, onStop);
  const { screenshot: previewScreenshot, previewIndex: previewScreenshotIndex, setPreviewIndex: setPreviewScreenshotIndex } = useScreenshotPreview(chatContext);

  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const onSendVoiceRef = useRef(onSendVoice);
  onSendVoiceRef.current = onSendVoice;
  const canSubmitRef = useRef(canSubmit);
  canSubmitRef.current = canSubmit;
  const focusInput = useCallback(() => void rune().focus(inputId), [inputId]);

  const dictation = useDictation({
    setMessage,
    onTranscriptCommitted: focusInput,
    onCommit: () => onSendRef.current(),
    onSendVoice: (spoken) => onSendVoiceRef.current?.(spoken) ?? null,
  });
  const dictationRef = useRef(dictation);
  dictationRef.current = dictation;

  const submitComposer = useCallback(() => {
    const d = dictationRef.current;
    if (!canSubmitRef.current && !d.isRecording && !d.isTranscribing) return;
    if (d.isRecording || d.isTranscribing) {
      d.commitAndSend();
      return;
    }
    onSendRef.current();
  }, []);

  const placeholderKey = useMemo(
    () => deriveComposerState({ hasMessage: false, chatContext, selectedText, conversationId, requireConversationId: true }).placeholderKey,
    [chatContext, conversationId, selectedText],
  );
  const placeholder = people ? people.placeholder : t(placeholderKey);
  const dictationInFlight = dictation.isRecording || dictation.isTranscribing;
  const sentFromDictation = dictation.isSendPending;
  const dictationShown = dictationInFlight && !sentFromDictation;
  const transcribingShown = dictation.isTranscribing && !sentFromDictation;
  const canSubmitWithDictation = canSubmit || dictationShown;
  useDictationPaste({ active: dictationInFlight, setMessage, setChatContext });
  const hasText = message.length > 0 && NON_WHITESPACE_RE.test(message);
  const fieldValue = joinTranscriptOntoBase(message, dictation.partial);
  const dictationBelow = dictation.isRecordingVisible && !sentFromDictation;
  const dictationOwnsControls = dictationBelow && dictation.showControls;
  const modelPinned = useComposerModelPinned();
  const computerChat = useComputerModelKnown(conversationId);
  const wornLook = useLook();
  const allowAsciiFastPath = !wornLook?.fonts;
  const boxed = wornLook?.layout?.chat?.composer === "box";
  const [nativeLines, setNativeLines] = useState(1);
  if (fieldValue.length === 0 && nativeLines !== 1) setNativeLines(1);
  const onInputLines = useCallback((e: { lines: number }) => setNativeLines((prev) => (prev === e.lines ? prev : e.lines)), []);
  const forceExpanded = dictationBelow || transcribingShown || modelPinned || boxed;
  const pill = usePillExpansion(fieldValue, forceExpanded, allowAsciiFastPath, nativeLines);
  const isExpanded = pill.expanded || forceExpanded;
  const wrap = useWrapReserve(fieldValue, isExpanded, nativeLines);
  const modelPillShown = useModelPillShown(modelPinned || computerChat, isExpanded);

  useEffect(() => () => composerTabMemory.flush(), []);

  useEffect(() => {
    if (!focusRequestId || dictation.isRecording) return;
    focusInput();
  }, [dictation.isRecording, focusInput, focusRequestId]);

  useEffect(() => {
    if (!suggestionsActive || !message) {
      setModelMentionTrigger((prev) => (prev === null ? prev : null));
    }
  }, [message, suggestionsActive]);

  const refreshModelMentionTrigger = useCallback(
    (value: string, caret: number | null) => {
      if (!suggestionsActive || !value || !value.includes("@")) {
        setModelMentionTrigger((prev) => (prev === null ? prev : null));
        return;
      }
      const next = findComposerModelMentionTrigger(value, caret);
      setModelMentionTrigger((prev) => {
        if (prev === next) return prev;
        if (prev && next && prev.start === next.start && prev.end === next.end && prev.query === next.query) return prev;
        return next;
      });
    },
    [suggestionsActive],
  );

  const dismissModelMention = useCallback(() => setModelMentionTrigger(null), []);
  const askToSignInForStella = useStellaModelsSignIn();
  const selectModelMention = useCallback(
    (option: ComposerModelMentionOption) => {
      const trigger = modelMentionTriggerRef.current;
      if (!trigger) return;
      const next = applyComposerModelMention(valueRef.current, trigger, option.value);
      valueRef.current = next.value;
      caretRef.current = next.caret;
      setMessage(next.value);
      setModelMentionTrigger(null);
      if (option.value === "stella" && askToSignInForStella(() => undefined)) return;
      void rune().focus(inputId);
      void rune().input.select(inputId, next.caret, next.caret);
    },
    [askToSignInForStella, inputId, setMessage],
  );

  const hasAttachedChips = useMemo(() => hasAttachedComposerChips(chatContext, selectedText), [chatContext, selectedText]);
  const showRealtimeVoice = voiceVisible && Boolean(conversationId) && !hasText && !hasAttachedChips && !dictationShown;
  const toggleRealtimeVoice = useCallback(() => {
    window.desktop?.voice?.toggleRtc?.();
  }, []);

  const onMicHover = useCallback((inside: boolean) => {
    if (inside) dictationRef.current.prewarm({ microphone: true });
  }, []);
  const onMicFocus = useCallback((isFocused: boolean) => {
    if (isFocused) dictationRef.current.prewarm({ microphone: true });
  }, []);
  const onInputFocus = useCallback((isFocused: boolean) => {
    if (isFocused) dictationRef.current.prewarm();
    else {
      composerTabMemory.flush();
      setModelMentionTrigger((prev) => (prev === null ? prev : null));
    }
  }, []);

  const onEdit = useCallback(
    (value: string) => {
      const prevValue = valueRef.current;
      const prevCaret = caretRef.current;
      const nextCaret =
        prevCaret === null || prevCaret === prevValue.length
          ? value.length
          : Math.max(0, Math.min(value.length, prevCaret + (value.length - prevValue.length)));
      valueRef.current = value;
      caretRef.current = nextCaret;
      setMessage(value);
      refreshModelMentionTrigger(value, nextCaret);
    },
    [refreshModelMentionTrigger, setMessage],
  );

  const onInput = useDictationInput(message, fieldValue, onEdit);
  const onSelection = useCallback(
    (sel: { start: number; end: number }) => {
      caretRef.current = sel.start;
      refreshModelMentionTrigger(valueRef.current, sel.start);
    },
    [refreshModelMentionTrigger],
  );

  const onInputSubmit = useCallback(() => {
    if (modelMentionTriggerRef.current) return;
    submitComposer();
  }, [submitComposer]);

  const canStopRef = useRef(canStop);
  canStopRef.current = canStop;
  const requestStopRef = useRef(requestStop);
  requestStopRef.current = requestStop;
  const dictationInFlightRef = useRef(dictationInFlight);
  dictationInFlightRef.current = dictationInFlight;

  const onKey = useCallback((event: InputKeyEvent) => {
    if (modelMentionTriggerRef.current && modelMentionMenuRef.current?.handleKeyDown({ key: event.key, preventDefault: () => {} } as never) === true) return;
    if (event.key === "Escape" && canStopRef.current && !modelMentionTriggerRef.current && !dictationInFlightRef.current) requestStopRef.current();
  }, []);

  const onPaste = useCallback(
    (paste: { files: string[]; image: string | null; text: string }) => {
      const paths = [...paste.files, ...(paste.image ? [paste.image] : [])];
      if (paths.length > 0) {
        void attachPathsToContext(paths, setChatContext, { inline: paste.image ? [paste.image] : [] });
        return;
      }
      if (paste.text && shouldAttachPastedText(paste.text)) attachPastedText(paste.text, setChatContext);
    },
    [setChatContext],
  );

  const inputDisabled = !conversationId && !platformCapabilities.website;
  const onDropText = useCallback(
    (text: string) => {
      if (inputDisabled) return;
      if (shouldAttachPastedText(text)) attachPastedText(text, setChatContext);
      else void rune().input.paste(inputId, text).then((r) => {
        if (!r) return;
        caretRef.current = r.end;
        refreshModelMentionTrigger(r.value, r.end);
      });
      focusInput();
    },
    [focusInput, inputDisabled, inputId, refreshModelMentionTrigger, setChatContext],
  );
  useEffect(() => {
    if (!dropTextRef) return;
    dropTextRef.current = onDropText;
    return () => {
      if (dropTextRef.current === onDropText) dropTextRef.current = null;
    };
  }, [dropTextRef, onDropText]);

  const isExpandedRef = useRef(isExpanded);
  isExpandedRef.current = isExpanded;
  const onFieldSize = useCallback(
    (r: { w: number }) => (isExpandedRef.current ? wrap.noteFieldW(r.w) : pill.notePillFieldW(r.w)),
    [pill.notePillFieldW, wrap.noteFieldW],
  );
  const onColumnSize = useCallback((r: { w: number }) => setNarrow(r.w > 0 && r.w < COMPOSER_NARROW_W), []);
  const closeScreenshotPreview = useCallback(() => setPreviewScreenshotIndex(null), [setPreviewScreenshotIndex]);

  const look = composerShellLook(tokens);
  const mentionMarks = useMentionMarks(message, tokens);
  const capped = !narrow;
  const shellMaxW = capped ? (wornLook?.layout?.chat?.composerMaxW ?? COMPOSER_MAX_W) : undefined;
  const column = { gap: COMPOSER_GAP, pt: COMPOSER_PAD_TOP, pb: 4, px: capped ? (wornLook?.layout?.chat?.composerPadX ?? COMPOSER_CAPPED_PAD_X) : 8 };
  const radius = isExpanded || hasAttachedChips ? EXPANDED_RADIUS : MIN_COMPOSER_SHELL_HEIGHT / 2;
  const addTitle = t("app.chat.composer.add");
  const addMenu = <ComposerAddMenu title={addTitle} setChatContext={setChatContext} />;
  const hiddenFileInput = <ComposerAddMenu setChatContext={setChatContext} buttonHidden />;
  const dictationErrorTitle = dictation.error ? t("app.chat.composer.dictationError", { error: dictation.error }) : undefined;
  const field = (
    <box key="field" grow={1} minW={0} w={isExpanded ? "full" : undefined} selfAlign={isExpanded ? "stretch" : "center"} onSize={onFieldSize}>
      {pill.measure}
      {wrap.measure}
      <ComposerTextarea
        id={inputId}
        value={fieldValue}
        dictationPartial={dictation.partial}
        placeholder={placeholder}
        disabled={inputDisabled}
        minH={isExpanded ? FIELD_MIN_H : 28}
        minLines={isExpanded ? wrap.minLines : undefined}
        pt={isExpanded ? FIELD_PAD_TOP : 3.5}
        pb={isExpanded ? FIELD_PAD_BOTTOM : 3.5}
        px={isExpanded ? FIELD_PAD_X : PILL_INPUT_PAD_X}
        maxH={INPUT_MAX_H}
        marks={mentionMarks}
        pasteAsEvent={PASTE_AS_ATTACHMENT}
        keys={modelMentionTrigger ? MENU_KEYS : canStop && !dictationInFlight ? STOP_KEYS : NO_KEYS}
        onKey={onKey}
        onInput={onInput}
        onSelection={onSelection}
        onSubmit={onInputSubmit}
        onPaste={onPaste}
        onFocus={onInputFocus}
        onLines={onInputLines}
      />
    </box>
  );
  const rightControls = (
    <ComposerRightControls
      inputId={inputId}
      dictationOwnsControls={dictationOwnsControls}
      showModelPicker={modelPillShown}
      transcribingShown={transcribingShown}
      dictationEnabled={platformCapabilities.dictation}
      dictationErrorTitle={dictationErrorTitle}
      showRealtimeVoice={showRealtimeVoice}
      canSubmitWithDictation={canSubmitWithDictation}
      onCancelDictation={dictation.cancel}
      onToggleDictation={dictation.toggle}
      onMicHover={onMicHover}
      onMicFocus={onMicFocus}
      onToggleRealtimeVoice={toggleRealtimeVoice}
      onSubmit={submitComposer}
    />
  );

  return (
    <col w="full" shrink={false} align="center" justify="end" {...column} onSize={onColumnSize}>
      <ComposerLeadRow replyPeek={replyPeek} maxW={shellMaxW} />
      <row w="full" maxW={shellMaxW} align="end" gap={10}>
        <Surface slot="composer" as="col"
          id={COMPOSER_GLASS_ID}
          grow={1}
          minW={0}
          minH={MIN_COMPOSER_SHELL_HEIGHT}
          pad={1}
          radius={radius}
          fx={composerGroupGlass(tokens)}
          fill={chromeGlass(tokens).composer.fill}
          border={isDragOver ? look.dragBorder : chromeGlass(tokens).composer.border}
          shadows={isDragOver ? look.dragRing : chromeGlass(tokens).composer.shadows}
          motion={SHELL_SPRING}
          layout={SHELL_SPRING.dur}
        >
          {hasAttachedChips ? (
            <row w="full" wrap pt={8} px={14}>
              <ComposerContextRow chatContext={chatContext} selectedText={selectedText} setChatContext={setChatContext} setSelectedText={setSelectedText} onPreviewScreenshot={setPreviewScreenshotIndex} />
            </row>
          ) : null}
          <BrowserAttachmentTray />
          <col w="full" gap={isExpanded ? 8 : 0} role="form" label="chat-composer">
            <row
              w="full"
              align="center"
              gap={8}
              minH={isExpanded ? undefined : 44}
              py={isExpanded ? 0 : 5}
              px={isExpanded ? 0 : 8}
            >
              {isExpanded ? hiddenFileInput : (
                <box key="add" matched={`${inputId}-add`} matchedInPlace motion={SHELL_SPRING}>
                  {addMenu}
                </box>
              )}
              {field}
              {isExpanded ? null : hiddenFileInput}
              {isExpanded ? null : rightControls}
            </row>
            {/* `enter="none"`: this row mounts as the composer expands, and Rune's default fade-in
                would carry the matched + and send buttons in it from nothing. The spacer pushes the
                right controls (siblings here, see ComposerRightControls) to the end. */}
            {isExpanded ? (
              <row w="full" align="center" gap={8} pt={2} px={8} pb={6} enter="none" exit="none">
                <row align="center" gap={4} matched={`${inputId}-add`} matchedInPlace motion={SHELL_SPRING}>
                  {addMenu}
                </row>
                <box key="gap" grow={1} />
                {rightControls}
              </row>
            ) : null}
            {/* `exit="none"`: fading out, the bar kept its room while the shell shrank, so it
                drew below the glass and the shell snapped shut when it went. */}
            {isExpanded && dictationBelow ? (
              <row w="full" align="center" gap={8} pt={6 + 1} px={12} pb={8} borderSides={[1, 0, 0, 0]} border={look.dictationRule} exit="none">
                <DictationRecordingBar
                  readLevel={dictation.readLevel}
                  elapsedMs={dictation.elapsedMs}
                  onCancel={dictation.cancel}
                  onConfirm={dictation.toggle}
                  onSend={dictation.commitAndSend}
                  showControls={dictation.showControls}
                />
              </row>
            ) : null}
          </col>
        </Surface>
      </row>
      {previewScreenshot && previewScreenshotIndex !== null ? <ScreenshotPreviewOverlay screenshot={previewScreenshot} index={previewScreenshotIndex} onClose={closeScreenshotPreview} /> : null}
      {modelMentionTrigger && suggestionsActive ? (
        <ComposerModelMentionMenu ref={modelMentionMenuRef} trigger={modelMentionTrigger} anchorTo={`${inputId}-box`} onSelect={selectModelMention} onDismiss={dismissModelMention} />
      ) : null}
    </col>
  );
}

/** The chat composer: master's on the desktop, the phone's own (`PhoneComposer`) on a phone. */
export const Composer = memo(function Composer(props: ComposerProps) {
  return onPhone() ? <PhoneComposer {...props} /> : <ComposerImpl {...props} />;
});
