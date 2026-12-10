import { lookMaterial, Surface, useLook } from "../looks/seams";
import { chromeGlass, COMPOSER_GLASS_ID, composerGroupGlass } from "../shell/glass";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { onPhone } from "../shell/phone";
import { PhoneComposer, type ComposerVariant } from "./PhoneComposer";
import type { ChatContext } from "@/shared/types/desktop";
import { useComposerModelPinned } from "@/features/chat/composer-model-pin-store";
import { useOptimisticStop } from "@/features/chat/hooks/use-optimistic-stop";
import { deriveComposerState, hasAttachedComposerChips } from "@/features/chat/composer-context";
import { attachPastedText, shouldAttachPastedText } from "@/features/chat/lib/paste-context";
import { PASTE_AS_ATTACHMENT_MIN_CHARS, PASTE_AS_ATTACHMENT_MIN_LINES } from "@stella/contracts/pasted-text";
import { findDelegatedModelMentions } from "@stella/contracts/model-mentions";
import { useDictation } from "@/features/dictation/hooks/use-dictation";
import type { VoiceSendTarget } from "@/features/dictation/services/voice-sends";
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
import { derive, fontSize, mixOklch, useTokens } from "../theme";
import { APP_TRACKING } from "../kit/compat";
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
/** The shell resizes on the timeline's growth spring, so the chat above glides in lockstep with it. */
const SHELL_SPRING = CHAT_GLIDE;
const LINE = fontSize.md * 1.5;
const PILL_INPUT_PAD_X = 4;
export const COMPOSER_NARROW_W = 600;
export const COMPOSER_PAD_TOP = 4;
export const COMPOSER_GAP = 8;
const COMPOSER_PAD_X = 24;

/** The extra inset `.composer-shell`'s `max-width: min(50rem, 100% - 48px)` puts inside the padded `.composer` column. */
const COMPOSER_SHELL_INSET = 24;
/**
 * The column's side padding where the shell is capped: the cap's `100% - 48px` is laid out as padding, not
 * worked out from a measured width, so the shell follows the window in the frame it resizes instead of a
 * bridge round trip later.
 */
export const COMPOSER_CAPPED_PAD_X = COMPOSER_PAD_X + COMPOSER_SHELL_INSET;
/** `.composer-shell` / `.composer-context-peek-anchor` max-width: `min(50rem, 100% - 48px)` of the padded `.composer` column. */
export const composerShellMaxW = (composerW: number, max = COMPOSER_MAX_W, padX = COMPOSER_CAPPED_PAD_X) => (composerW > 0 ? Math.min(max, composerW - padX * 2) : max);
const MENU_KEYS = ["ArrowUp", "ArrowDown", "Tab", "Escape", "Enter"];
const STOP_KEYS = ["Escape"];
const NO_KEYS: string[] = [];
const INPUT_MAX_H = 200;
const PASTE_AS_ATTACHMENT = { minChars: PASTE_AS_ATTACHMENT_MIN_CHARS, minLines: PASTE_AS_ATTACHMENT_MIN_LINES };

/**
 * Conservative upper bound on the drawn width of a single line of printable ASCII (0x20–0x7E) in
 * the default UI sans font. Returns `null` for any non-ASCII glyph, tab, control character, or
 * line separator so all non-trivial scripts/controls fall back to native engine `<text>` measurement.
 */
export function upperBoundPrintableAsciiLineWidth(text: string, size: number, start = 0, end = text.length): number | null {
  let units = 0;
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code > 126) return null;
    if (
      code === 77 || // M
      code === 87 || // W
      code === 109 || // m
      code === 119 || // w
      code === 64 || // @
      code === 37 || // %
      code === 35 || // #
      code === 38 || // &
      code === 81 || // Q
      code === 71 || // G
      code === 79 || // O
      code === 68 || // D
      code === 72 || // H
      code === 78 || // N
      code === 85 // U
    ) {
      units += 1.2;
    } else if (code >= 65 && code <= 90) {
      units += 0.95;
    } else {
      units += 0.85;
    }
  }
  return units * size + (end - start) * Math.abs(APP_TRACKING);
}

/** `.model-mention-inline` in the field: primary text on a 14% primary wash over the font's content area, 3pt corners. */
const useMentionMarks = (message: string, tokens: ReturnType<typeof useTokens>): MentionMark[] => {
  const look = derive(tokens, "model-mention-inline", (k) => ({ color: k.c.primary, bg: mixOklch(k.c.primary, 14, "transparent") }));
  return useMemo(() => {
    if (!message || !message.includes("@")) return EMPTY_MARKS;
    const mentions = findDelegatedModelMentions(message);
    if (mentions.length === 0) return EMPTY_MARKS;
    return mentions.map((mention) => ({ start: mention.start, end: mention.end, color: look.color, bg: look.bg, radius: 3, pad: 0, vpad: 0 }));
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
  /** Send pressed on a dictation: the draft goes as a sent voice bubble at once (`voiceSends`). */
  onSendVoice?: (spoken: SpokenEstimate) => VoiceSendTarget | null;
  onStop: () => void;
  isDragOver?: boolean;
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

/** `.composer-shell`'s look: panel surface, primary-tinted border while focused, a glow ring on file drag. */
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

/**
 * How far before the pill field's right edge the composer already expands. The hidden copy's size
 * comes back a few frames after the text changed, while the field itself rewraps at once: measured
 * at the full width, the field showed the word that crossed the edge wrapped onto a hidden second
 * line (gone) for those frames before the composer grew. Two ems is more than a keystroke adds, so
 * typing expands while the field still has room for the next character.
 */
const PILL_EXPAND_EARLY = fontSize.md * 2;

/**
 * desktop-ui's `updateComposerTextareaExpansion`: the field expands once its text would take more
 * than one line in the pill layout, measured by a hidden copy a little narrower than the pill
 * field. Text that is plainly more than a line (a newline, a paste, a dictated transcript) expands
 * in the same render, without waiting for the measurement; text plainly shorter than a line (or
 * already expanded by another affordance) skips mounting the hidden copy altogether.
 */
function usePillExpansion(message: string, forceExpanded: boolean, allowAsciiFastPath: boolean) {
  // The field's width matters only while there is text to measure: an empty composer keeps it
  // aside, so a window resize doesn't render the composer on every step.
  const fieldW = useRef(0);
  const [pillFieldW, setPillFieldW] = useState(0);
  const [pillTextH, setPillTextH] = useState(0);
  const typing = message.length > 0;
  const typingRef = useRef(typing);
  typingRef.current = typing;
  if (typing && pillFieldW !== fieldW.current) setPillFieldW(fieldW.current);
  const measureW = Math.max(1, pillFieldW - PILL_INPUT_PAD_X * 2 - PILL_EXPAND_EARLY);
  const hasNewline = typing && message.includes("\n");
  const plainlyMultiline = typing && (hasNewline || (pillFieldW > 0 && estimateTextWidth(message, fontSize.md) > measureW * 1.25));
  const asciiUpperW = typing && !hasNewline && allowAsciiFastPath && pillFieldW > 0 ? upperBoundPrintableAsciiLineWidth(message, fontSize.md) : null;
  const plainlyShort = asciiUpperW !== null && asciiUpperW < measureW;
  // The hidden copy goes with the text, and its last height with it: kept from a long draft that
  // was sent or cleared, it expanded the composer on the next draft's first keystroke and shut it
  // again a frame later, when the copy measured the one letter.
  if ((!typing || plainlyShort) && pillTextH !== 0) setPillTextH(0);
  const notePillFieldW = useCallback((w: number) => {
    fieldW.current = w;
    if (typingRef.current) setPillFieldW((prev) => (Math.abs(prev - w) < 0.5 ? prev : w));
  }, []);
  const expanded = typing && pillFieldW > 0 && (plainlyMultiline || (!plainlyShort && pillTextH > LINE + 0.5));
  const needsMeasure = !forceExpanded && pillFieldW > 0 && typing && !plainlyMultiline && !plainlyShort;
  const onMeasureSize = useCallback((r: { h: number }) => setPillTextH((prev) => (Math.abs(prev - r.h) < 0.5 ? prev : r.h)), []);
  const measure = needsMeasure ? (
    <text absolute={{ left: 0, top: 0 }} w={measureW} size={fontSize.md} lineHeight={LINE} tracking={APP_TRACKING} hidden inert onSize={onMeasureSize}>
      {message.endsWith("\n") ? `${message} ` : message}
    </text>
  ) : null;
  return { expanded, measure, notePillFieldW };
}

/** How far ahead of the text the expanded field opens its next line (as `PILL_EXPAND_EARLY` for the pill). */
const WRAP_AHEAD = "MM";
const WRAP_AHEAD_UPPER_W = upperBoundPrintableAsciiLineWidth(WRAP_AHEAD, fontSize.md)!;
/** The expanded field's text inset (`px`) and the room above and below its lines (`pt`, `pb`). */
const FIELD_PAD_X = 16;
const FIELD_PAD_TOP = 10;
const FIELD_PAD_BOTTOM = 2;
const FIELD_MIN_H = 36;
const MAX_LINES = Math.floor((INPUT_MAX_H - FIELD_PAD_TOP - FIELD_PAD_BOTTOM) / LINE);

/**
 * Inspects explicit lines in `message` without allocating a split array.
 * Returns `{ lineCount, mightWrap }` where `mightWrap` is false only when every line is printable
 * ASCII (in the default UI font) and conservatively narrower than `textW`, or when `lineCount` has
 * already reached `MAX_LINES`.
 */
function analyzeExpandedLines(message: string, textW: number, allowAsciiFastPath: boolean): { lineCount: number; mightWrap: boolean } {
  let lineCount = 1;
  let lineStart = 0;
  let mightWrap = !allowAsciiFastPath;
  for (let i = 0; i < message.length; i += 1) {
    if (message.charCodeAt(i) !== 10) continue;
    if (!mightWrap) {
      const w = upperBoundPrintableAsciiLineWidth(message, fontSize.md, lineStart, i);
      if (w === null || w >= textW) mightWrap = true;
    }
    lineCount += 1;
    lineStart = i + 1;
    if (lineCount >= MAX_LINES) return { lineCount: MAX_LINES, mightWrap: false };
  }
  if (!mightWrap) {
    const w = upperBoundPrintableAsciiLineWidth(message, fontSize.md, lineStart, message.length);
    if (w === null || w + WRAP_AHEAD_UPPER_W >= textW) mightWrap = true;
  }
  return { lineCount, mightWrap };
}

/**
 * The expanded field's height, a line ahead of its text. The composer's bottom edge stays put, so
 * a new line can only open by the top edge rising, and a field that grew only once a word had
 * wrapped showed the word leaving the end of its line, then rising back in from under the bottom
 * of the field as the composer caught up: the line being typed dropped and climbed. A hidden copy
 * of the text with a couple of letters more says when the next word will wrap, and the field
 * opens that line while the word is still being typed: the composer's top glides up with the
 * text, and the wrap lands in a line that is already there, with nothing moving.
 */
function useWrapReserve(message: string, expanded: boolean, allowAsciiFastPath: boolean) {
  const [fieldW, setFieldW] = useState(0);
  const [measuredLines, setMeasuredLines] = useState(1);
  const active = expanded && message.length > 0;
  const textW = fieldW - FIELD_PAD_X * 2;
  const analysis = active && textW > 0 ? analyzeExpandedLines(message, textW, allowAsciiFastPath) : null;
  const needsMeasure = Boolean(analysis && analysis.lineCount < MAX_LINES && analysis.mightWrap);
  if (!needsMeasure && measuredLines !== 1) setMeasuredLines(1);
  const onMeasureSize = useCallback(
    (r: { h: number }) => {
      const clamped = Math.max(1, Math.min(MAX_LINES, Math.round(r.h / LINE)));
      setMeasuredLines((prev) => (prev === clamped ? prev : clamped));
    },
    [],
  );
  const measure = needsMeasure ? (
    <text absolute={{ left: 0, top: 0 }} w={textW} size={fontSize.md} lineHeight={LINE} tracking={APP_TRACKING} hidden inert onSize={onMeasureSize}>
      {`${message}${WRAP_AHEAD}`}
    </text>
  ) : null;
  // Lines, not a height: the field's own viewport has to hold the open line too, or the wrapped
  // word is drawn into a viewport still one line tall and wiped in as that viewport opens.
  // Retain at least `analysis.lineCount` while transitioning into native measurement so multiline
  // drafts never briefly collapse to 1 line before `onSize` reports back.
  const minLines = !analysis ? 1 : needsMeasure ? Math.max(analysis.lineCount, measuredLines) : analysis.lineCount;
  const noteFieldW = useCallback((w: number) => setFieldW((prev) => (Math.abs(prev - w) < 0.5 ? prev : w)), []);
  return { measure, minLines, noteFieldW };
}

type ModelPillState = { want: boolean; expanded: boolean; shown: boolean; waiting: boolean };

/**
 * Whether the composer draws its model pill. "Show in composer" adds the pill in the same commit
 * that opens the pill-shaped composer into its two rows, and the shell's content is laid out in
 * place while the shell springs open from its top: the new bottom row sits below the glass until
 * the shell catches up. A pill fading in at once was drawn there, under the composer, so a pill
 * that arrives with the opening waits for the shell (the mic and send buttons glide down to their
 * row meanwhile) and then fades in beside them. Anything else (switched on while already open, a
 * computer's chat saying which model it runs, switched off) lands at once.
 */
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

/** Isolates `useUiState()` to the realtime voice button so UI state updates outside chat never re-render the composer. */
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

// The controls move between the pill row and the expanded bottom row (a remount): `matched`
// carries each from where it was drawn on the shell's spring, so it never jumps a frame ahead.
// The model pill and the mic/send cluster are matched apart: "Show in composer" adds the pill in
// the same commit that expands the composer, and one matched row then sprang from the narrow
// mic + send frame to the wide pill + mic + send one, laying the buttons out past its clipped
// right edge so they slid in from the right (and, switched off, squashed in from the wide frame).
// Matched apart, mic and send keep their size and go straight down (or up), while the pill fades
// in where it lands (or drops with the bottom row); with the pill shown in both shapes it is
// carried along on its own id. Both are direct children of the row they sit in: nested under an
// unmatched wrapper, the cluster leaving the bottom row (`exit="none"`) was dropped with it
// before it could be matched, and faded in on the pill row instead of rising to it.
// While dictation owns the controls the cluster isn't there: matched from an empty row, the
// buttons would grow out of a zero-width frame, so they fade in where they land instead.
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
  // Send pressed mid-dictation: the message goes the moment the transcript lands (filled in and
  // cleared in one commit), so until then the composer already shows itself as sent, the empty
  // pill. Drawing the transcribing state instead held it in a two-row shape for those frames and
  // then snapped it to the pill as the send landed: an expand-then-collapse flicker.
  const sentFromDictation = dictation.isSendPending;
  const dictationShown = dictationInFlight && !sentFromDictation;
  const transcribingShown = dictation.isTranscribing && !sentFromDictation;
  const canSubmitWithDictation = canSubmit || dictationShown;
  useDictationPaste({ active: dictationInFlight, setMessage, setChatContext });
  const hasText = message.length > 0 && NON_WHITESPACE_RE.test(message);
  const dictationBelow = dictation.isRecordingVisible && !sentFromDictation;
  const dictationOwnsControls = dictationBelow && dictation.showControls;
  const modelPinned = useComposerModelPinned();
  // Another computer's chat shows the model that computer runs, once it has said which.
  const computerChat = useComputerModelKnown(conversationId);
  // Transcribing keeps the dictation's expanded shape until the text lands, so a long transcript
  // doesn't collapse the composer to the pill and grow it straight back a moment later.
  const wornLook = useLook();
  const allowAsciiFastPath = !wornLook?.fonts;
  const boxed = wornLook?.layout?.chat?.composer === "box";
  const forceExpanded = dictationBelow || transcribingShown || modelPinned || boxed;
  const pill = usePillExpansion(message, forceExpanded, allowAsciiFastPath);
  const isExpanded = pill.expanded || forceExpanded;
  const wrap = useWrapReserve(message, isExpanded, allowAsciiFastPath);
  const modelPillShown = useModelPillShown(modelPinned || computerChat, isExpanded);

  // Flush any debounced draft on unmount / hot-swap so unsent text survives UI reloads.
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

  const onInput = useCallback(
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
        value={message}
        placeholder={placeholder}
        disabled={!conversationId && !platformCapabilities.website}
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
          shadows={isDragOver ? look.dragRing : undefined}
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
