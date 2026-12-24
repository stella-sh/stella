import { lookMaterial, Surface, useLook } from "../looks/seams";
import { chromeGlass, COMPOSER_GLASS_ID, composerGroupGlass } from "../shell/glass";
import { COMPOSER_COLUMN_PAD_BOTTOM, COMPOSER_DOCK_GAP, COMPOSER_DOCK_ROW_H } from "../shell/dock/composer-dock-metrics";
import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ChatContext } from "@/shared/types/desktop";
import { useComposerModelPinned } from "@/features/chat/composer-model-pin-store";
import { useChatScrollFlag, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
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
import { isWebsiteHost, platformCapabilities } from "@/platform/capabilities";
import { useRealtimeVoiceOffered } from "@/shared/lib/realtime-voice-visibility";
import { useT } from "@/shared/i18n";
import type { InputKeyEvent } from "../../host/rune-jsx/props";
import { alpha, APP_TRACKING, derive, fontSize, mixOklch, useTokens, radius } from "../theme";
import { ComposerContextRow } from "./ComposerContextRow";
import { ComposerLeadRow } from "./ComposerLeadRow";
import type { AssistantReplyPeekProps } from "./AssistantReplyPeek";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { ComposerMicButton, ComposerRealtimeVoiceButton, ComposerSubmitButton, ComposerTextarea } from "./ComposerPrimitives";
import { ChatWidthContext } from "../shell/workspace-stage/page-state";
import { useSidePaneSnap } from "../shell/workspace-stage/side-split";
import { ScreenshotPreviewOverlay, useScreenshotPreview } from "./ScreenshotPreview";
import { BrowserAttachmentTray } from "./BrowserAttachmentTray";
import { ComposerFilesLine } from "./ComposerFilesLine";
import { panelSurface } from "./surfaces";
import { attachPathsToContext } from "./attach-paths";
import { rune } from "./engine";
import { useComputerModelKnown } from "../settings/model-preferences";
import { CHAT_GLIDE } from "./glide";
import { sendLift, useSendLiftHolding } from "./send-lift";
import { composerTabMemory } from "../shell/composer-tab-memory";
import { passToWindowKeys } from "../shell/window-keys";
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
export const COMPOSER_PAD_TOP = 4;
export const COMPOSER_GAP = 8;
const COMPOSER_PAD_X = 24;

const COMPOSER_SHELL_INSET = 24;
export const COMPOSER_CAPPED_PAD_X = COMPOSER_PAD_X + COMPOSER_SHELL_INSET;
const COMPOSER_TIGHT_PAD_X = 8;
const COMPOSER_TIGHT_W = 480;
const COMPOSER_ROOMY_W = 640;
/** The composer's side inset: its full one while there is room, giving way evenly as the chat narrows, so a dragged edge never makes it jump. */
export const composerPadX = (composerW: number, padX = COMPOSER_CAPPED_PAD_X) => {
  if (composerW <= 0 || composerW >= COMPOSER_ROOMY_W || padX <= COMPOSER_TIGHT_PAD_X) return padX;
  const room = Math.max(0, (composerW - COMPOSER_TIGHT_W) / (COMPOSER_ROOMY_W - COMPOSER_TIGHT_W));
  return Math.round((COMPOSER_TIGHT_PAD_X + (padX - COMPOSER_TIGHT_PAD_X) * room) * 2) / 2;
};
export const composerShellMaxW = (composerW: number, max = COMPOSER_MAX_W, padX = COMPOSER_CAPPED_PAD_X) => (composerW > 0 ? Math.min(max, composerW - composerPadX(composerW, padX) * 2) : max);
// The dock row under the composer (see ComposerDock) has no surface of its own. With messages behind it, the
// composer's glass gives it one: a pill reaches down and holds the row, a rounded rectangle lets a pill of the same width
// out below itself. Only the glass moves; the row and what's in the composer stay where they are.
/** From the composer's lower edge to the row's. */
const DOCK_ROW_REACH = COMPOSER_COLUMN_PAD_BOTTOM + COMPOSER_DOCK_GAP + COMPOSER_DOCK_ROW_H;
const DOCK_HELD_REACH = DOCK_ROW_REACH + 5;
const DOCK_PILL_PAD = 3;
const DOCK_PILL_H = COMPOSER_DOCK_ROW_H + DOCK_PILL_PAD * 2;
/** While the pill is drawn the glass group bridges within this: less than its gap to the composer, so the two part. */
const DOCK_PILL_SPACING = 8;
/** Glass under the row is denser than the composer's own: its small labels stay clear of the text passing behind. */
const DOCK_VEIL = 0.86;
/** How much taller dictation makes the composer: its bar, and the bar with the expanded field when it starts from the pill. */
// The controls move into the bar, so it adds little more than its own rule and padding.
const DICTATION_BAR_GROWTH = 17;
const DICTATION_PILL_GROWTH = 47;
const DOCK_PILL_INNER_H = MIN_COMPOSER_SHELL_HEIGHT - DOCK_PILL_SPACING * 2;
const DOCK_PILL_INSET = { left: DOCK_PILL_SPACING, right: DOCK_PILL_SPACING } as const;
/** Where the pill is, from the composer's lower edge: around the row, or inside the composer's shape (as it holds the row, or on its own), where the joined glass shows nothing of it. */
const DOCK_PILL_AT = {
  out: { absolute: { left: 0, right: 0, top: COMPOSER_COLUMN_PAD_BOTTOM + COMPOSER_DOCK_GAP - DOCK_PILL_PAD }, h: DOCK_PILL_H },
  held: { absolute: { ...DOCK_PILL_INSET, top: DOCK_HELD_REACH - DOCK_PILL_SPACING - DOCK_PILL_INNER_H }, h: DOCK_PILL_INNER_H },
  away: { absolute: { ...DOCK_PILL_INSET, top: -DOCK_PILL_SPACING - DOCK_PILL_INNER_H }, h: DOCK_PILL_INNER_H },
} as const;

/**
 * The row's own pill: in the composer's glass group, it flows out of the composer's shape and back. A solid one has no shape to share and fades in place.
 * Its glass is there, unseen, from before it sets out (`near`): glass that mounts with the move has no size to grow from, so it
 * takes its full width at once while its left edge still travels, and reaches out past the composer's right side.
 */
const ComposerDockPill = memo(function ComposerDockPill({ at, near, drawn, snap }: { at: keyof typeof DOCK_PILL_AT; near: boolean; drawn: boolean; snap: boolean }) {
  const tokens = useTokens();
  const out = at === "out";
  const { solid } = tokens.material;
  const material = chromeGlass(tokens).composer;
  const glass = near || drawn ? composerGroupGlass(tokens, { spacing: DOCK_PILL_SPACING, veil: DOCK_VEIL }) : undefined;
  return (
    <box
      id="composer-dock-pill"
      {...DOCK_PILL_AT[solid ? "out" : at]}
      radius={DOCK_PILL_H / 2}
      opacity={solid && !out ? 0 : 1}
      inert
      fx={glass && !drawn ? { ...glass, opacity: 0 } : glass}
      fill={material.fill}
      border={material.border}
      shadows={out ? material.shadows : material.shadows?.map((shadow) => ({ ...shadow, color: alpha(shadow.color, 0) }))}
      motion={SHELL_SPRING}
      layout={SHELL_SPRING.dur}
      instant={snap}
    />
  );
});

/** Whether the row's pill is drawn: while it is out, and until it is back inside the composer's glass. */
function useDockPillDrawn(out: boolean): boolean {
  const [drawn, setDrawn] = useState(out);
  if (out && !drawn) setDrawn(true);
  useEffect(() => {
    if (out || !drawn) return;
    const timer = setTimeout(() => setDrawn(false), SHELL_SPRING.dur * 2000);
    return () => clearTimeout(timer);
  }, [drawn, out]);
  return out || drawn;
}

const MENU_KEYS = ["ArrowUp", "ArrowDown", "Tab", "Escape", "Enter"];
const STOP_KEYS = ["Escape"];
const NO_KEYS: string[] = [];
// The engine blurs a field on an Escape nothing took, within a moment of the key.
const ESCAPE_BLUR_MS = 250;
export const INPUT_MAX_H = 200;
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
  onEarlySend?: (text: string, sent: boolean, now?: string) => void;
  onSendVoice?: (spoken: SpokenEstimate) => VoiceSendTarget | null;
  onStop: () => void;
  isDragOver?: boolean;
  dropTextRef?: MutableRefObject<((text: string) => void) | null>;
  replyPeek?: AssistantReplyPeekProps | null;
  suggestionsActive?: boolean;
  /** The chat's scroll flags, when the dock row sits under the composer: with messages behind the row, the composer's glass goes under it too. */
  dockFlags?: ChatScrollFlagStore | null;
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
const FIELD_PAD_BOTTOM = 2;
const FIELD_MIN_H = 36;

// The + keeps a column of its own beside the text (no row of its own once the field grows), and the field shows half
// the text it used to before it scrolls. Text and + stand in the expanded field exactly where the pill has them.
const FIELD_MAX_H = INPUT_MAX_H / 2;
const COMPACT_PAD_TOP = 11.5;
const COMPACT_ROW_H = 44;
/** The +'s circle, from the row's top left. */
const ADD_LEFT = 8;
const ADD_TOP = 6;
const ADD_D = 32;

type FieldMetrics = { padX: number; maxLines: number };

function estimateExpandedLines(message: string, textW: number, maxLines: number): number {
  let lines = 0;
  let lineStart = 0;
  const wrapAdvance = WRAP_AHEAD_UPPER_W;
  for (let i = 0; i <= message.length; i += 1) {
    if (i < message.length && message.charCodeAt(i) !== 10) continue;
    const seg = message.slice(lineStart, i);
    const extra = i === message.length ? wrapAdvance : 0;
    const est = estimateTextWidth(seg, fontSize.md) + extra;
    lines += Math.max(1, Math.ceil(est / Math.max(1, textW)));
    if (lines >= maxLines) return maxLines;
    lineStart = i + 1;
  }
  return Math.max(1, Math.min(maxLines, lines));
}

function useWrapReserve(message: string, expanded: boolean, nativeLines: number, metrics: FieldMetrics) {
  const [fieldW, setFieldW] = useState(0);
  const active = expanded && message.length > 0;
  const textW = fieldW - metrics.padX;
  const estLines = active && textW > 0 ? estimateExpandedLines(message, textW, metrics.maxLines) : 1;
  const minLines = active ? Math.min(metrics.maxLines, Math.max(1, estLines, nativeLines)) : 1;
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
  snap: boolean;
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
  snap,
}: ComposerRightControlsProps) {
  return (
    <>
      {showModelPicker ? (
        <box key="model" shrink={false} matched={`${inputId}-model`} matchedInPlace motion={SHELL_SPRING} instant={snap} enter="fade" exit="fade">
          <MiniModelPicker />
        </box>
      ) : null}
      {dictationOwnsControls ? null : (
        <row key="buttons" shrink={false} align="center" gap={8} matched={`${inputId}-right`} matchedInPlace motion={SHELL_SPRING} instant={snap}>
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
  onEarlySend,
  onSendVoice,
  onStop,
  isDragOver = false,
  dropTextRef,
  replyPeek,
  suggestionsActive = true,
  dockFlags = null,
}: ComposerProps) {
  const t = useT();
  const tokens = useTokens();
  const voiceVisible = useRealtimeVoiceOffered();
  // A pane opening beside the chat moved it: the composer lands with it instead of springing after it.
  const snap = useSidePaneSnap();
  const inputId = `composer-input:${useId()}`;
  const modelMentionMenuRef = useRef<ComposerModelMentionMenuHandle | null>(null);
  const [modelMentionTrigger, setModelMentionTrigger] = useState<ComposerModelMentionTrigger | null>(null);
  const modelMentionTriggerRef = useRef<ComposerModelMentionTrigger | null>(null);
  modelMentionTriggerRef.current = modelMentionTrigger;
  const lookPadX = useLook()?.layout?.chat?.composerPadX;
  const [measuredPadX, setPadX] = useState(lookPadX ?? COMPOSER_CAPPED_PAD_X);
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
  const placeholder = t(placeholderKey);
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
  const fieldPadBottom = isExpanded ? FIELD_PAD_BOTTOM : COMPACT_PAD_TOP;
  const wrap = useWrapReserve(fieldValue, isExpanded, nativeLines, { padX: PILL_INPUT_PAD_X * 2, maxLines: Math.floor((FIELD_MAX_H - COMPACT_PAD_TOP - fieldPadBottom) / LINE) });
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
  useEffect(() => () => sendLift.dropField(inputId), [inputId]);
  const onEarlySubmit = useCallback((text: string, sent: boolean, now?: string) => {
    // Text that comes back goes into this field, which may not have been laid out or focused yet.
    sendLift.noteActive(inputId);
    onEarlySend?.(text, sent, now);
  }, [inputId, onEarlySend]);
  const passedEscape = useRef<{ event: InputKeyEvent; at: number } | null>(null);
  const onInputFocus = useCallback((isFocused: boolean) => {
    if (isFocused) sendLift.noteActive(inputId);
    if (isFocused) dictationRef.current.prewarm();
    else {
      composerTabMemory.flush();
      setModelMentionTrigger((prev) => (prev === null ? prev : null));
      const escape = passedEscape.current;
      passedEscape.current = null;
      if (!escape || performance.now() - escape.at > ESCAPE_BLUR_MS) return;
      // Nothing took this Escape: it closes what is open beside the chat, and the keyboard stays here.
      passToWindowKeys(escape.event);
      focusInput();
    }
  }, [focusInput]);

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
    if (event.key !== "Escape" || modelMentionTriggerRef.current) return;
    if (canStopRef.current && !dictationInFlightRef.current) requestStopRef.current();
    // A browser keeps the field focused and gives the window its Escape by itself.
    else if (!isWebsiteHost()) passedEscape.current = { event, at: performance.now() };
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

  const onDropText = useCallback(
    (text: string) => {
      if (shouldAttachPastedText(text)) attachPastedText(text, setChatContext);
      else void rune().input.paste(inputId, text).then((r) => {
        if (!r) return;
        caretRef.current = r.end;
        refreshModelMentionTrigger(r.value, r.end);
      });
      focusInput();
    },
    [focusInput, inputId, refreshModelMentionTrigger, setChatContext],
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
  const onColumnSize = useCallback((r: { w: number }) => setPadX(composerPadX(r.w, lookPadX)), [lookPadX]);
  const closeScreenshotPreview = useCallback(() => setPreviewScreenshotIndex(null), [setPreviewScreenshotIndex]);

  const look = composerShellLook(tokens);
  const mentionMarks = useMentionMarks(message, tokens);
  const shellMaxW = wornLook?.layout?.chat?.composerMaxW ?? COMPOSER_MAX_W;
  const besideW = useContext(ChatWidthContext);
  const useBesideW = besideW !== null && !wornLook?.layout;
  const padX = useBesideW ? composerPadX(besideW, lookPadX) : measuredPadX;
  const column = { gap: COMPOSER_GAP, pt: COMPOSER_PAD_TOP, pb: COMPOSER_COLUMN_PAD_BOTTOM, px: padX };
  const rounded = isExpanded || hasAttachedChips;
  const radius = rounded ? EXPANDED_RADIUS : MIN_COMPOSER_SHELL_HEIGHT / 2;
  const underDock = useChatScrollFlag(dockFlags, "isUnderDock", false);
  // With the glass under the row, the dictation bar fades in and out where it belongs on screen, against the shell's own travel: riding
  // the shell's moving edge it would cross the row's labels.
  const expandedWithoutBar = useRef(isExpanded);
  if (!dictationBelow) expandedWithoutBar.current = isExpanded;
  const barPresence = underDock ? { opacity: 0, y: -(expandedWithoutBar.current ? DICTATION_BAR_GROWTH : DICTATION_PILL_GROWTH), ...SHELL_SPRING } : undefined;
  const dockReach = underDock && !rounded ? DOCK_HELD_REACH : 0;
  const dockPillDrawn = useDockPillDrawn(underDock && rounded);
  const addTitle = t("app.chat.composer.add");
  const addMenu = <ComposerAddMenu title={addTitle} setChatContext={setChatContext} />;
  const dictationErrorTitle = dictation.error ? t("app.chat.composer.dictationError", { error: dictation.error }) : undefined;
  // Where the field's first line of text starts, for a sent message's lift out of it (send-lift.tsx).
  const liftHolding = useSendLiftHolding(inputId);
  const fieldPadX = PILL_INPUT_PAD_X;
  const fieldPadTop = COMPACT_PAD_TOP;
  const fieldInset = useRef({ x: fieldPadX, top: fieldPadTop });
  fieldInset.current = { x: fieldPadX, top: fieldPadTop };
  const onFieldLayout = useCallback(
    (r: { x: number; y: number; w: number; h: number }) => {
      const inset = fieldInset.current;
      sendLift.noteField(inputId, { x: r.x + inset.x, y: r.y + inset.top, w: Math.max(0, r.w - inset.x * 2), h: r.h });
    },
    [inputId],
  );
  const field = (
    <box key="field" grow={1} minW={0} selfAlign="start" onSize={onFieldSize} onLayout={onFieldLayout}>
      {pill.measure}
      {wrap.measure}
      <ComposerTextarea
        id={inputId}
        value={fieldValue}
        dictationPartial={dictation.partial}
        dictating={dictationInFlight}
        label={placeholder}
        placeholder={liftHolding ? "" : placeholder}
        minH={isExpanded ? FIELD_MIN_H : COMPACT_ROW_H}
        minLines={isExpanded ? wrap.minLines : undefined}
        pt={fieldPadTop}
        pb={fieldPadBottom}
        px={fieldPadX}
        maxH={FIELD_MAX_H}
        marks={mentionMarks}
        pasteAsEvent={PASTE_AS_ATTACHMENT}
        keys={modelMentionTrigger ? MENU_KEYS : canStop && !dictationInFlight ? STOP_KEYS : NO_KEYS}
        keysPass={STOP_KEYS}
        onKey={onKey}
        onInput={onInput}
        onSelection={onSelection}
        onSubmit={onInputSubmit}
        onEarlySubmit={onEarlySend && onEarlySubmit}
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
      snap={snap}
    />
  );

  return (
    <col w="full" shrink={false} align="center" justify="end" {...column} onSize={useBesideW ? undefined : onColumnSize}>
      <ComposerLeadRow replyPeek={replyPeek} maxW={shellMaxW} />
      <ComposerFilesLine chatContext={chatContext} conversationId={conversationId} />
      <row w="full" maxW={shellMaxW} align="end" gap={10}>
        <Surface slot="composer" as="col"
          id={COMPOSER_GLASS_ID}
          grow={1}
          minW={0}
          minH={MIN_COMPOSER_SHELL_HEIGHT + dockReach}
          pad={1}
          pb={1 + dockReach}
          mb={-dockReach}
          radius={radius}
          fx={composerGroupGlass(tokens, { spacing: dockPillDrawn ? DOCK_PILL_SPACING : undefined, veil: underDock ? DOCK_VEIL : undefined })}
          fill={chromeGlass(tokens).composer.fill}
          border={isDragOver ? look.dragBorder : chromeGlass(tokens).composer.border}
          shadows={isDragOver ? look.dragRing : chromeGlass(tokens).composer.shadows}
          motion={SHELL_SPRING}
          layout={SHELL_SPRING.dur}
          instant={snap}
        >
          {hasAttachedChips ? (
            <row w="full" wrap pt={8} px={14}>
              <ComposerContextRow chatContext={chatContext} selectedText={selectedText} setChatContext={setChatContext} setSelectedText={setSelectedText} onPreviewScreenshot={setPreviewScreenshotIndex} />
            </row>
          ) : null}
          <BrowserAttachmentTray />
          <col w="full" gap={isExpanded ? 2 : 0} role="form" label="chat-composer">
            <box absolute={{ left: 0, right: 0, top: 0, bottom: 0 }} a11yHidden noWindowDrag cursor="text" onPress={focusInput} />
            <row
              w="full"
              align="start"
              gap={8}
              minH={isExpanded ? undefined : COMPACT_ROW_H}
              pl={ADD_LEFT}
              pr={isExpanded ? FIELD_PAD_X - PILL_INPUT_PAD_X : 8}
            >
              {/* The + stands in its own column at the start of the first line, so the text never wraps under it. */}
              <box key="add" mt={ADD_TOP} shrink={false}>
                {addMenu}
              </box>
              {field}
              {isExpanded ? null : (
                <row key="controls" shrink={false} align="center" gap={8} minH={ADD_D} my={ADD_TOP} selfAlign="end">
                  {rightControls}
                </row>
              )}
            </row>
            {/* Under the text once it grows; while dictating they are in the bar's row, below. */}
            {isExpanded && !dictationBelow ? (
              <row w="full" align="center" justify="end" gap={8} px={8} pb={6} enter="none" exit="none">
                {rightControls}
              </row>
            ) : null}
            {/* `exit="none"`: fading out, the bar kept its room while the shell shrank, so it
                drew below the glass and the shell snapped shut when it went. */}
            {isExpanded && dictationBelow ? (
              <row w="full" align="center" gap={8} mt={4} pt={6 + 1} px={12} pb={8} borderSides={[1, 0, 0, 0]} border={look.dictationRule} enter={barPresence} exit={barPresence ?? "none"}>
                {dictationOwnsControls ? rightControls : null}
                <DictationRecordingBar
                  readLevel={dictation.readLevel}
                  elapsedMs={dictation.elapsedMs}
                  onCancel={dictation.cancel}
                  onConfirm={dictation.toggle}
                  onSend={dictation.commitAndSend}
                  showControls={dictation.showControls}
                />
                {dictationOwnsControls ? null : rightControls}
              </row>
            ) : null}
          </col>
        </Surface>
      </row>
      {/* At the composer's lower edge, taking no room: the edge that stays put as the composer grows. */}
      {dockFlags ? (
        <box w="full" maxW={shellMaxW} h={0} mt={-COMPOSER_GAP}>
          <ComposerDockPill at={!underDock ? "away" : rounded ? "out" : "held"} near={underDock || rounded} drawn={dockPillDrawn} snap={snap} />
        </box>
      ) : null}
      {previewScreenshot && previewScreenshotIndex !== null ? <ScreenshotPreviewOverlay screenshot={previewScreenshot} index={previewScreenshotIndex} onClose={closeScreenshotPreview} /> : null}
      {modelMentionTrigger && suggestionsActive ? (
        <ComposerModelMentionMenu ref={modelMentionMenuRef} trigger={modelMentionTrigger} anchorTo={`${inputId}-box`} onSelect={selectModelMention} onDismiss={dismissModelMention} />
      ) : null}
    </col>
  );
}

export const Composer = memo(ComposerImpl);
