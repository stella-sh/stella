// The phone's composer, kept whole from rune/mobile-p2p when master's desktop composer was
// redesigned (D14 keystroke perf, looks, outer glass): the two share their primitives (ComposerPrimitives,
// ComposerAddMenu, DictationRecordingBar, ComposerLeadRow, ComposerContextRow) and differ in layout.
import { phoneViewerMaterial } from "../shell/phone-viewer-material";
import { chromeGlass, COMPOSER_GLASS_ID, composerGroupGlass } from "../shell/glass";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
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
import { nativeMicrophoneSupported } from "@/features/dictation/services/native-microphone";
import { DictationCancelButton, DictationRecordingBar } from "./DictationRecordingBar";
import { applyComposerModelMention, findComposerModelMentionTrigger, type ComposerModelMentionMenuHandle, type ComposerModelMentionOption, type ComposerModelMentionTrigger } from "@/app/chat/ComposerModelMentionMenu";
import { ComposerModelMentionMenu } from "./ComposerModelMentionMenu";
import { MiniModelPicker } from "./MiniModelPicker";
import { useStellaModelsSignIn } from "@/global/auth/hooks/use-stella-models-sign-in";
import { platformCapabilities } from "@/platform/capabilities";
import { useRealtimeVoiceOffered } from "@/shared/lib/realtime-voice-visibility";
import { useT } from "@/shared/i18n";
import type { InputKeyEvent } from "../../host/rune-jsx/props";
import { derive, fontSize, mixOklch, useTokens } from "../theme";
import { Icon, Icons, withStroke } from "../kit";
import { APP_TRACKING } from "../kit/compat";
import { ComposerContextRow } from "./ComposerContextRow";
import { ComposerFilesLine } from "./ComposerFilesLine";
import { ComposerLeadRow } from "./ComposerLeadRow";
import type { AssistantReplyPeekProps } from "./AssistantReplyPeek";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { sendLift, SendLiftSources, useSendLiftHolding } from "./send-lift";
import { ComposerMicButton, ComposerRealtimeVoiceButton, ComposerSubmitButton, ComposerTextarea, PHONE_BUTTON, PHONE_HIT_PAD } from "./ComposerPrimitives";
import { ScreenshotPreviewOverlay, useScreenshotPreview } from "./ScreenshotPreview";
import { BrowserAttachmentTray } from "./BrowserAttachmentTray";
import { panelSurface } from "./surfaces";
import { attachPathsToContext } from "./attach-paths";
import { rune } from "./engine";
import { notePhoneComposerPill, notePhoneMoment, onPhone } from "../shell/phone";
import { useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { useRealtimeVoiceToggle } from "./realtime-voice-toggle";
import { useViewport } from "../kit/viewport";
import { useComputerModelKnown } from "../settings/model-preferences";

import { estimateTextWidth } from "@stella/views/format";
import { CHAT_GLIDE } from "./glide";

/** A mention mark's corner in the phone composer (tighter than any radius token). */
const MENTION_MARK_RADIUS = 3;
const MemoComposerMicButton = memo(ComposerMicButton);
const MemoComposerSubmitButton = memo(ComposerSubmitButton);

const COMPOSER_MAX_W = 800;
const MIN_COMPOSER_SHELL_HEIGHT = 46;
const PHONE_PILL_H = 62;
/** A press that only keeps the tap from reaching the chat under the composer. */
const NO_PRESS = () => {};
/** How far the phone's composer text follows a larger system text size. */
const PHONE_TEXT_SCALE = 1.6;
const EXPANDED_RADIUS = 20;
/** The shell resizes on the timeline's growth spring, so the chat above glides in lockstep with it. */
const SHELL_SPRING = CHAT_GLIDE;
const LINE = fontSize.md * 1.5;
/**
 * The phone's composer text: Manrope at the chat's 17 pt (chat-text.ts PHONE_TEXT, weight 400 as there), -0.2
 * tracking, on Manrope's own line height ((ascender 2132 + descender 600) / 2000 em = 23.22 pt at 17).
 * The field is a native text view, which lays its lines out at the font's own line (its text set
 * from Rune, a dictation's transcript among it, drops the fixed line height) while Rune's stand-in
 * for it (drawn while something covers the field, the viewer among them) keeps the line it is
 * given: any other line height drew the two copies a little apart, line by line, at each hand-off.
 */
const PHONE_FONT_SIZE = 17;
const PHONE_LINE = Math.round(((PHONE_FONT_SIZE * (2132 + 600)) / 2000) * 1000) / 1000;
const PHONE_TEXT = { size: PHONE_FONT_SIZE, tracking: -0.2, pillLine: PHONE_LINE, expandedLine: PHONE_LINE } as const;
const PHONE_PILL_TEXT = { size: PHONE_TEXT.size, lineHeight: PHONE_TEXT.pillLine, tracking: PHONE_TEXT.tracking } as const;
const DESKTOP_PILL_TEXT = { size: fontSize.md, lineHeight: LINE, tracking: APP_TRACKING } as const;
const PHONE_EXPANDED_TEXT = { size: PHONE_TEXT.size, lineHeight: PHONE_TEXT.expandedLine, tracking: PHONE_TEXT.tracking } as const;
/** The field's text in the pill: the desktop's 14/1.5, or the phone's 16/22. */
const pillText = () => (onPhone() ? PHONE_PILL_TEXT : DESKTOP_PILL_TEXT);
const MEASURE_ABS = { left: 0, top: 0 } as const;
const DICTATION_BORDER_SIDES: [number, number, number, number] = [1, 0, 0, 0];
const EMPTY_MARKS: { start: number; end: number; color: string; bg: string; radius: number; pad: number; vpad: number }[] = [];
const PILL_INPUT_PAD_X = 4;
/** How long after a dictation send's dictation ends its draft stays hidden if the send never clears it. */
const DICTATION_SEND_HOLD_MS = 1_500;
/** How long after the field loses focus a press on the mic still counts as made with the keyboard up
 * (binaries before `keepsKeyboard` end editing as the mic's tap lands, a moment before its press). */
const KEYBOARD_KEEP_MS = 400;
const COMPOSER_NARROW_W = 600;
const COMPOSER_PAD_TOP = 4;
const COMPOSER_GAP = 8;
const COMPOSER_PAD_X = 24;

/** The extra inset `.composer-shell`'s `max-width: min(50rem, 100% - 48px)` puts inside the padded `.composer` column. */
const COMPOSER_SHELL_INSET = 24;
/**
 * The column's side padding where the shell is capped: the cap's `100% - 48px` is laid out as padding, not
 * worked out from a measured width, so the shell follows the window in the frame it resizes instead of a
 * bridge round trip later.
 */
const COMPOSER_CAPPED_PAD_X = COMPOSER_PAD_X + COMPOSER_SHELL_INSET;
const MENU_KEYS = ["ArrowUp", "ArrowDown", "Tab", "Escape", "Enter"];
const STOP_KEYS = ["Escape"];
const NO_KEYS: string[] = [];
const INPUT_MAX_H = 200;
const PASTE_AS_ATTACHMENT = { minChars: PASTE_AS_ATTACHMENT_MIN_CHARS, minLines: PASTE_AS_ATTACHMENT_MIN_LINES };

/**
 * Conservative upper bound on the drawn width of a single line of printable ASCII (0x20–0x7E) in
 * the default UI sans font (ported from D14 Composer). Returns `null` for non-ASCII glyphs, tabs,
 * or control chars so they fall back to native engine `<text>` measurement.
 */
function upperBoundPrintableAsciiLineWidth(text: string, size: number, tracking: number, start = 0, end = text.length): number | null {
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
  return units * size + (end - start) * Math.abs(tracking);
}

/** `.model-mention-inline` in the field: primary text on a 14% primary wash over the font's content area, 3pt corners. */
const useMentionMarks = (message: string, tokens: ReturnType<typeof useTokens>) => {
  const look = derive(tokens, "model-mention-inline", (k) => ({ color: k.c.primary, bg: mixOklch(k.c.primary, 14, "transparent") }));
  return useMemo(() => {
    if (!message || !message.includes("@")) return EMPTY_MARKS;
    const mentions = findDelegatedModelMentions(message);
    if (mentions.length === 0) return EMPTY_MARKS;
    return mentions.map((mention) => ({ start: mention.start, end: mention.end, color: look.color, bg: look.bg, radius: MENTION_MARK_RADIUS, pad: 0, vpad: 0 }));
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
  /** Send pressed on a dictation: the draft goes as a sent voice bubble at once (`voiceSends`). */
  onSendVoice?: (spoken: SpokenEstimate) => VoiceSendTarget | null;
  onStop: () => void;
  isDragOver?: boolean;
  replyPeek?: AssistantReplyPeekProps | null;
  suggestionsActive?: boolean;
  /** `.chat-sidebar-composer` / `.chat-sidebar-form` (chat-sidebar.css); `sidebar-wide` is `.chat-panel-tab--wide`; `viewer` floats inside the phone full-bleed viewer. */
  variant?: ComposerVariant;
  /** Optional placeholder override (e.g. inside the phone file viewer). */
  placeholderOverride?: string;
  /** Hides the native text input overlay while its host bar fades out (e.g. phone immersive media mode). */
  inputHidden?: boolean;
};

export type ComposerVariant = "full" | "sidebar" | "sidebar-wide" | "viewer";

/** `.composer-shell`'s look: panel surface, primary-tinted border while focused, a glow ring on file drag. */
const composerShellLook = (t: ReturnType<typeof useTokens>) =>
  derive(t, "composer-shell", (k) => ({
    ...panelSurface(k),
    focusBorder: mixOklch(k.c.primary, 18, k.c.border),
    dragBorder: mixOklch(k.c.primary, 42, k.c.border),
    dragRing: [
      { x: 0, y: 0, blur: 0, spread: 2, color: mixOklch(k.c.primary, 38, "transparent") },
      { x: 0, y: 0, blur: 0, spread: 6, color: mixOklch(k.c.primary, 10, "transparent") },
    ],
    dictationRule: mixOklch(k.c.border, 50, "transparent"),
  }));

/**
 * desktop-ui's `updateComposerTextareaExpansion`: the field expands once its text would take more
 * than one line in the pill layout, measured by a hidden copy at the pill field's width.
 */
/**
 * How far before the pill field's right edge the composer already expands, in ems (master
 * 7c621aec7). The hidden copy's size comes back a few frames after the text changed, while the
 * field itself rewraps at once: measured at the full width, the phone's field showed the word that
 * crossed the edge wrapped onto a clipped second line for five frames before the composer grew.
 * Two ems is more than a keystroke adds, so typing expands while the field still has room for the
 * next character; text that is plainly more than a line (a newline, a paste) expands in the same
 * render, without waiting for the measurement.
 */
const PILL_EXPAND_EARLY_EM = 2;

function usePillExpansion(message: string, forceExpanded: boolean) {
  // The field's width matters only while there is text to measure: an empty composer keeps it
  // aside, so a window resize doesn't render the composer on every step.
  const fieldW = useRef(0);
  const [pillFieldW, setPillFieldW] = useState(0);
  const [pillTextH, setPillTextH] = useState(0);
  const typing = message.length > 0;
  const typingRef = useRef(typing);
  typingRef.current = typing;
  if (typing && pillFieldW !== fieldW.current) setPillFieldW(fieldW.current);
  const text = pillText();
  const maxTextSize = onPhone() ? text.size * PHONE_TEXT_SCALE : text.size;
  const measureW = Math.max(1, pillFieldW - PILL_INPUT_PAD_X * 2 - text.size * PILL_EXPAND_EARLY_EM);
  const hasNewline = typing && message.includes("\n");
  const plainlyMultiline = typing && (hasNewline || (pillFieldW > 0 && estimateTextWidth(message, text.size) > measureW * 1.25));
  const asciiUpperW = typing && !hasNewline && pillFieldW > 0 ? upperBoundPrintableAsciiLineWidth(message, maxTextSize, text.tracking) : null;
  const plainlyShort = asciiUpperW !== null && asciiUpperW < measureW;
  // The hidden copy goes with the text, and its last height with it: kept from a long draft that
  // was sent or cleared, it expanded the composer on the next draft's first keystroke and shut it
  // again a frame later, when the copy measured the one letter.
  if ((!typing || plainlyShort) && pillTextH !== 0) setPillTextH(0);
  const notePillFieldW = useCallback((w: number) => {
    fieldW.current = w;
    if (typingRef.current) setPillFieldW((prev) => (Math.abs(prev - w) < 0.5 ? prev : w));
  }, []);
  const overflows = typing && pillFieldW > 0 && (plainlyMultiline || (!plainlyShort && pillTextH > text.lineHeight + 0.5));
  // packages/mobile's composer, once expanded, stays expanded until its draft is empty
  // (`useEffect(() => { if (expanded && draftEmpty) setExpanded(false) })`), so deleting back
  // to one line doesn't fold it back into the pill mid-edit.
  const [held, setHeld] = useState(false);
  const phone = onPhone();
  const empty = message.length === 0;
  useEffect(() => {
    if (!phone) return;
    if (overflows) setHeld(true);
    else if (empty) setHeld(false);
  }, [phone, overflows, empty]);
  const expanded = phone ? !empty && (overflows || held) : overflows;
  const needsMeasure = !forceExpanded && !(phone && held) && pillFieldW > 0 && typing && !plainlyMultiline && !plainlyShort;
  const onMeasureSize = useCallback((r: { h: number }) => setPillTextH((prev) => (Math.abs(prev - r.h) < 0.5 ? prev : r.h)), []);
  const measure = needsMeasure ? (
    <text absolute={MEASURE_ABS} w={measureW} size={text.size} lineHeight={text.lineHeight} tracking={text.tracking} hidden inert onSize={onMeasureSize}>
      {message.endsWith("\n") ? `${message} ` : message}
    </text>
  ) : null;
  return { expanded, measure, notePillFieldW };
}

/** How far ahead of the text the expanded field opens its next line (as `PILL_EXPAND_EARLY_EM` for the pill). */
const WRAP_AHEAD = "MM";
/** The expanded field's text inset (`px`) and the room above and below its lines (`pt`, `pb`). */
const FIELD_PAD_X = 16;
const FIELD_PAD_TOP = 10;
/** The phone's expanded field opens a little more room above its first line. */
const PHONE_FIELD_PAD_TOP = 12;
const FIELD_PAD_BOTTOM = 2;
const FIELD_MIN_H = 36;
/**
 * While dictating on the phone the field shares its row with the + (PhoneAddMenu, the dictation bar's
 * control size), which sits right above the bar's ×: the field is a 54 pt row, its text inset
 * from the + as from the shell's edge.
 */
const DICTATION_FIELD = { padTop: 16, padBottom: 14, padX: 12, rowPl: 12 } as const;
/** Lifts the + so it centres on a one-line field and stays by the last line of a longer one. */
const dictationAddLift = (line: number) => Math.max(0, (DICTATION_FIELD.padTop + line + DICTATION_FIELD.padBottom - PHONE_BUTTON) / 2);
/** The expanded field's text: the desktop's 14/1.5, or the phone's 16/24. */
const expandedText = () => (onPhone() ? PHONE_EXPANDED_TEXT : DESKTOP_PILL_TEXT);

/**
 * Inspects explicit lines in `message` without allocating a split array (ported from D14 Composer).
 */
function analyzeExpandedLines(
  message: string,
  textW: number,
  maxLines: number,
  size: number,
  tracking: number,
): { lineCount: number; mightWrap: boolean } {
  let lineCount = 1;
  let lineStart = 0;
  let mightWrap = false;
  const wrapAheadW = upperBoundPrintableAsciiLineWidth(WRAP_AHEAD, size, tracking)!;
  for (let i = 0; i < message.length; i += 1) {
    if (message.charCodeAt(i) !== 10) continue;
    if (!mightWrap) {
      const w = upperBoundPrintableAsciiLineWidth(message, size, tracking, lineStart, i);
      if (w === null || w >= textW) mightWrap = true;
    }
    lineCount += 1;
    lineStart = i + 1;
    if (lineCount >= maxLines) return { lineCount: maxLines, mightWrap: false };
  }
  if (!mightWrap) {
    const w = upperBoundPrintableAsciiLineWidth(message, size, tracking, lineStart, message.length);
    if (w === null || w + wrapAheadW >= textW) mightWrap = true;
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
function useWrapReserve(message: string, expanded: boolean, padX: number) {
  const [fieldW, setFieldW] = useState(0);
  const [measuredLines, setMeasuredLines] = useState(1);
  const active = expanded && message.length > 0;
  const textW = fieldW - padX * 2;
  const text = expandedText();
  const maxTextSize = onPhone() ? text.size * PHONE_TEXT_SCALE : text.size;
  const maxLines = Math.floor((INPUT_MAX_H - FIELD_PAD_TOP - FIELD_PAD_BOTTOM) / text.lineHeight);
  const analysis = active && textW > 0 ? analyzeExpandedLines(message, textW, maxLines, maxTextSize, text.tracking) : null;
  const needsMeasure = Boolean(analysis && analysis.lineCount < maxLines && analysis.mightWrap);
  if (!needsMeasure && measuredLines !== 1) setMeasuredLines(1);
  const onMeasureSize = useCallback(
    (r: { h: number }) => {
      const clamped = Math.max(1, Math.min(maxLines, Math.round(r.h / text.lineHeight)));
      setMeasuredLines((prev) => (prev === clamped ? prev : clamped));
    },
    [maxLines, text.lineHeight],
  );
  const noteFieldW = useCallback((w: number) => setFieldW((prev) => (Math.abs(prev - w) < 0.5 ? prev : w)), []);
  const measure = needsMeasure ? (
    <text absolute={MEASURE_ABS} w={textW} size={text.size} lineHeight={text.lineHeight} tracking={text.tracking} hidden inert onSize={onMeasureSize}>
      {`${message}${WRAP_AHEAD}`}
    </text>
  ) : null;
  // Lines, not a height: the field's own viewport has to hold the open line too, or the wrapped
  // word is drawn into a viewport still one line tall and wiped in as that viewport opens.
  const minLines = analysis ? (needsMeasure ? Math.max(analysis.lineCount, measuredLines) : analysis.lineCount) : 1;
  return { measure, minLines, noteFieldW };
}

const ANDROID = (globalThis as { __native?: { env?: { platform?: string } } }).__native?.env?.platform === "android";

/** Past the display frame the commit came in, and before the canvas has drawn it. */
const LEAVING_MS = 6;

/**
 * Android's text field draws a frame ahead of the canvas: cleared with the commit a sent message leaves
 * in, it would stand empty for that frame. It lets the words go a frame later, as the bubble appears.
 */
function useLeavingText(value: string, lifting: boolean): string {
  const words = useRef(value);
  const [gone, setGone] = useState(true);
  const leaving = ANDROID && lifting && value === "" && !gone;
  useLayoutEffect(() => {
    if (value === "") return;
    words.current = value;
    setGone(false);
  }, [value]);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setGone(true), LEAVING_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  return leaving ? words.current : value;
}

// Store builds do not expose the native text view's scroll offset to JS. Its
// transparent ink overlay used to sit at the end even as the field scrolled.
// One viewport must own both gestures and paint. Rune follows new words until
// the reader moves away; tapping a word returns editing to the native field.
const LIVE_TAIL_H = Math.ceil(PHONE_LINE * 2) + DICTATION_FIELD.padBottom;
const EDIT_LINES = Math.floor((INPUT_MAX_H - LIVE_TAIL_H - DICTATION_FIELD.padTop - DICTATION_FIELD.padBottom) / PHONE_LINE);

function TranscriptReader({ id, value, edit, tail = false }: { id: string; value: string; edit: (start: number, end: number) => void; tail?: boolean }) {
  const tokens = useTokens();
  const scrollId = `${id}:${tail ? "live-tail" : "transcript"}`;
  useEffect(() => {
    const frame = requestAnimationFrame(() => void rune().scroll.to(scrollId, "end", { animate: false }));
    return () => cancelAnimationFrame(frame);
  }, [scrollId]);
  const runs = useMemo(() => Array.from(value.matchAll(/\s+|\S+/gu), (m) => ({ t: m[0], href: String(m.index) })), [value]);
  return (
    <col w="full" h={tail ? LIVE_TAIL_H : INPUT_MAX_H} pt={tail ? 0 : DICTATION_FIELD.padTop} pb={DICTATION_FIELD.padBottom} px={DICTATION_FIELD.padX}>
      <col id={scrollId} w="full" grow={1} minH={0} scrollY stickBottom noScrollAnchor keepsKeyboard>
        <text {...PHONE_EXPANDED_TEXT} color={tokens.c.textStrong} w="full" shrink={false} spans={runs} keepsKeyboard onLink={(link) => {
          const run = runs[Number(link.slice(1))];
          if (!run) return;
          const start = Number(run.href), end = start + run.t.length;
          edit(run.t.trim() ? start : end, end);
        }} />
      </col>
    </col>
  );
}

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
  suggestionsActive: suggestionsRequested = true,
  variant = "full",
  placeholderOverride,
  inputHidden = false,
}: ComposerProps) {
  const viewer = variant === "viewer";
  const sidebar = variant === "sidebar" || variant === "sidebar-wide";
  const overViewer = Boolean(useFileViewer().fileId) && variant === "full" && onPhone();
  const loneGlass = viewer || sidebar || overViewer;
  const suggestionsActive = suggestionsRequested && !sidebar && !viewer;
  const t = useT();
  const tokens = useTokens();
  const voiceVisible = useRealtimeVoiceOffered() && !sidebar;
  const inputId = `composer-input:${useId()}`;
  const modelMentionMenuRef = useRef<ComposerModelMentionMenuHandle | null>(null);
  const [modelMentionTrigger, setModelMentionTrigger] = useState<ComposerModelMentionTrigger | null>(null);
  const [narrow, setNarrow] = useState(false);
  const narrowWindow = useViewport((w) => w <= COMPOSER_NARROW_W);
  const caretRef = useRef<number | null>(null);
  const valueRef = useRef(message);
  valueRef.current = message;
  const { canStop, requestStop } = useOptimisticStop(isStreaming, onStop);
  const { screenshot: previewScreenshot, previewIndex: previewScreenshotIndex, setPreviewIndex: setPreviewScreenshotIndex } = useScreenshotPreview(chatContext);
  const modelPinned = useComposerModelPinned() && !sidebar;

  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const onSendVoiceRef = useRef(onSendVoice);
  onSendVoiceRef.current = onSendVoice;
  const focusInput = useCallback(() => void rune().focus(inputId), [inputId]);

  // packages/mobile's composer never takes the keyboard back after dictation.
  const dictation = useDictation({
    setMessage,
    onTranscriptCommitted: onPhone() ? undefined : focusInput,
    onCommit: () => onSendRef.current(),
    onSendVoice: (spoken) => onSendVoiceRef.current?.(spoken) ?? null,
  });

  // On the phone, dictating and sending leave the keyboard as it was, as Messages does: up stays
  // up, down stays down (a dictation sent with the keyboard down never opens it). The mic, send
  // and the dictation bar's controls are `keepsKeyboard`, so a tap on them doesn't end editing. Binaries from before that prop end editing on any tap outside the field, the mic's
  // included, so a press that comes with (or just after) the field losing focus takes the
  // keyboard straight back.
  const fieldFocus = useRef({ focused: false, blurredAt: 0 });
  const keepKeyboard = useCallback(
    (action: () => void) => () => {
      const f = fieldFocus.current;
      if (onPhone() && (f.focused || Date.now() - f.blurredAt < KEYBOARD_KEEP_MS)) focusInput();
      action();
    },
    [focusInput],
  );
  const toggleDictation = useMemo(() => keepKeyboard(dictation.toggle), [keepKeyboard, dictation.toggle]);
  // A tap to start editing is provisional until the first actual change.
  const beforeEdit = useRef<{ original: string; frozen: string } | null>(null);
  if (!dictation.isRecording && !dictation.isTranscribing) beforeEdit.current = null;
  const cancelDictation = useMemo(() => keepKeyboard(() => {
    const draft = beforeEdit.current;
    if (draft) setMessage((current) => current === draft.frozen ? draft.original : current);
    dictation.cancel();
  }), [keepKeyboard, dictation.cancel, setMessage]);

  const sendDictation = useMemo(() => keepKeyboard(dictation.commitAndSend), [keepKeyboard, dictation.commitAndSend]);

  const submitComposer = useCallback(() => {
    if (!canSubmit && !dictation.isRecording && !dictation.isTranscribing) return;
    if (onPhone()) notePhoneMoment("send", 1.5);
    if (dictation.isRecording || dictation.isTranscribing) {
      dictation.commitAndSend();
      return;
    }
    onSendRef.current();
  }, [canSubmit, dictation.commitAndSend, dictation.isRecording, dictation.isTranscribing]);
  const submitPress = useMemo(() => (onPhone() ? keepKeyboard(submitComposer) : submitComposer), [keepKeyboard, submitComposer]);

  const composerState = deriveComposerState({ message, chatContext, selectedText, conversationId, requireConversationId: !sidebar });
  // The phone says what packages/mobile's chat does ("Message Stella") where the desktop says "Do anything".
  const placeholder =
    placeholderOverride ??
    t(onPhone() && composerState.placeholderKey === "app.chat.composer.placeholder.default" ? "mobile.chat.composerPlaceholder" : composerState.placeholderKey);
  const dictationInFlight = dictation.isRecording || dictation.isTranscribing;
  // Send pressed mid-dictation: the message goes the moment the transcript lands (filled in and
  // cleared in one commit), so until then the composer already shows itself as sent, the empty
  // pill. Drawing the transcribing state instead held it in a two-row shape for those frames and
  // then snapped it to the pill as the send landed: an expand-then-collapse flicker.
  //
  // The transcript lands in the draft a render or more before the send clears it (the send runs
  // once dictation is idle), and drawn there it showed the text and opened the composer for those
  // frames. So a dictation send keeps the composer empty from the press until its draft is cleared
  // (or, if the send never clears it, for at most DICTATION_SEND_HOLD_MS after dictation ends).
  const [sendingDictation, setSendingDictation] = useState(false);
  if (dictation.isSendPending && !sendingDictation) setSendingDictation(true);
  if (sendingDictation && !dictation.isSendPending && message.length === 0) setSendingDictation(false);
  useEffect(() => {
    if (!sendingDictation || dictation.isSendPending) return;
    const timer = setTimeout(() => setSendingDictation(false), DICTATION_SEND_HOLD_MS);
    return () => clearTimeout(timer);
  }, [sendingDictation, dictation.isSendPending]);
  const sentFromDictation = sendingDictation || dictation.isSendPending;
  const dictationShown = dictationInFlight && !sentFromDictation;
  const transcribingShown = dictation.isTranscribing && !sentFromDictation;
  const canSubmitWithDictation = canSubmit || dictationShown;
  const hasText = message.trim().length > 0;
  const fieldValue = joinTranscriptOntoBase(message, dictation.partial);
  const dictationBelow = dictation.isRecordingVisible && !sentFromDictation;
  const dictationOwnsControls = dictationBelow && dictation.showControls;
  const pill = usePillExpansion(fieldValue, dictationBelow || transcribingShown || modelPinned);
  // Another computer's chat shows the model that computer runs, once it has said which.
  const computerChat = useComputerModelKnown(conversationId) && !sidebar;
  // Transcribing keeps the dictation's expanded shape until the text lands, so a long transcript
  // doesn't collapse the composer to the pill and grow it straight back a moment later. Sent from
  // dictation, it is the empty pill from the press on, whatever the transcript's length: the text
  // goes straight to the sent bubble and never opens the composer.
  const isExpanded = sentFromDictation ? modelPinned : pill.expanded || dictationBelow || transcribingShown || modelPinned;
  // The phone keeps its + while dictating: beside the field, over the dictation bar.
  const dictationField = onPhone() && isExpanded && dictationBelow;
  const fieldPadX = isExpanded ? (dictationField ? DICTATION_FIELD.padX : FIELD_PAD_X) : PILL_INPUT_PAD_X;

  // Updating a scrolling native field moves its caret and scrolls to the end.
  // Keep the correction in place and stream the replaceable suffix immediately
  // below it, within the same height budget. A tap can edit either part.
  const [editingTranscript, setEditingTranscript] = useState(false);
  const editing = editingTranscript && dictationShown;
  const liveTail = editing ? dictation.partial : "";
  const wrap = useWrapReserve(editing ? message : fieldValue, isExpanded, fieldPadX);
  const readTranscript = dictationField && !editing && !!dictation.partial &&
    wrap.minLines * PHONE_LINE > INPUT_MAX_H - DICTATION_FIELD.padTop - DICTATION_FIELD.padBottom;
  // A short draft has room to show new speech inline again.
  if (editingTranscript && (!dictationShown || wrap.minLines < 4)) setEditingTranscript(false);
  const editTranscript = (start: number, end: number) => {
    if (!dictation.isRecording) return;
    beforeEdit.current = { original: beforeEdit.current?.original ?? message, frozen: fieldValue };
    dictation.takePartial();
    setMessage(fieldValue);
    setEditingTranscript(true);
    requestAnimationFrame(() => {
      void rune().input.select(inputId, start, end).catch(() => {});
      focusInput();
    });
  };

  const focusedRequest = useRef(0);
  useEffect(() => {
    if (!focusRequestId || focusRequestId === focusedRequest.current || dictation.isRecording) return;
    focusedRequest.current = focusRequestId;
    focusInput();
  }, [dictation.isRecording, focusInput, focusRequestId]);

  useEffect(() => {
    if (!suggestionsActive || !message) setModelMentionTrigger(null);
  }, [message, suggestionsActive]);

  const refreshModelMentionTrigger = useCallback(
    (value: string, caret: number | null) => {
      if (!suggestionsActive) {
        setModelMentionTrigger(null);
        return;
      }
      setModelMentionTrigger(findComposerModelMentionTrigger(value, caret));
    },
    [suggestionsActive],
  );

  const askToSignInForStella = useStellaModelsSignIn();
  const selectModelMention = useCallback(
    (option: ComposerModelMentionOption) => {
      if (!modelMentionTrigger) return;
      const next = applyComposerModelMention(message, modelMentionTrigger, option.value);
      setMessage(next.value);
      setModelMentionTrigger(null);
      if (option.value === "stella" && askToSignInForStella(() => undefined)) return;
      void rune().focus(inputId);
      void rune().input.select(inputId, next.caret, next.caret);
    },
    [askToSignInForStella, inputId, message, modelMentionTrigger, setMessage],
  );

  const hasAttachedChips = hasAttachedComposerChips(chatContext, selectedText);
  const showRealtimeVoice = voiceVisible && Boolean(conversationId) && !hasText && !hasAttachedChips && !dictationShown;
  const realtimeVoice = useRealtimeVoiceToggle(conversationId);

  const onKeyRef = useRef<(event: InputKeyEvent) => void>(() => {});
  onKeyRef.current = (event: InputKeyEvent) => {
    if (modelMentionTrigger && modelMentionMenuRef.current?.handleKeyDown({ key: event.key, preventDefault: () => {} } as never) === true) return;
    if (event.key === "Escape" && canStop && !modelMentionTrigger && !dictationInFlight) requestStop();
  };
  const onKey = useCallback((event: InputKeyEvent) => onKeyRef.current(event), []);

  const onPasteRef = useRef<(paste: { files: string[]; image: string | null; text: string }) => void>(() => {});
  onPasteRef.current = (paste: { files: string[]; image: string | null; text: string }) => {
    const paths = [...paste.files, ...(paste.image ? [paste.image] : [])];
    if (paths.length > 0) {
      void attachPathsToContext(paths, setChatContext, { inline: paste.image ? [paste.image] : [], conversationId });
      return;
    }
    if (paste.text && shouldAttachPastedText(paste.text)) attachPastedText(paste.text, setChatContext);
  };
  const onPaste = useCallback((paste: { files: string[]; image: string | null; text: string }) => onPasteRef.current(paste), []);

  const onEdit = useCallback(
    (value: string) => {
      beforeEdit.current = null;
      if (readTranscript) setEditingTranscript(true);
      valueRef.current = value;
      setMessage(value);
      refreshModelMentionTrigger(value, caretRef.current ?? value.length);
    },
    [readTranscript, refreshModelMentionTrigger, setMessage],
  );
  const onInput = useDictationInput(dictation, fieldValue, onEdit);
  useDictationPaste({ active: dictationInFlight, appendText: (text) => onInput(fieldValue + text), setChatContext });
  const onSelection = useCallback(
    (sel: { start: number; end: number }) => {
      caretRef.current = sel.start;
      refreshModelMentionTrigger(valueRef.current, sel.start);
    },
    [refreshModelMentionTrigger],
  );
  const onSubmitRef = useRef<() => void>(() => {});
  onSubmitRef.current = () => {
    if (modelMentionTrigger) return;
    submitComposer();
  };
  const onSubmit = useCallback(() => onSubmitRef.current(), []);
  const onFieldFocus = useCallback(
    (isFocused: boolean) => {
      fieldFocus.current = { focused: isFocused, blurredAt: isFocused ? 0 : Date.now() };
      if (isFocused) sendLift.noteActive(inputId);
      if (isFocused) dictation.prewarm();
      else {
        setEditingTranscript(false);
        setModelMentionTrigger(null);
      }
    },
    [dictation.prewarm, inputId],
  );
  useEffect(() => {
    sendLift.addField(inputId);
    return () => sendLift.dropField(inputId);
  }, [inputId]);
  const onMicHover = useCallback((inside: boolean) => {
    if (inside) dictation.prewarm();
  }, [dictation.prewarm]);
  const onMicFocus = useCallback((isFocused: boolean) => {
    if (isFocused) dictation.prewarm();
  }, [dictation.prewarm]);
  const onFieldSize = useCallback(
    (r: { w: number }) => {
      if (isExpanded) wrap.noteFieldW(r.w);
      else pill.notePillFieldW(r.w);
    },
    [isExpanded, pill.notePillFieldW, wrap.noteFieldW],
  );
  const onOuterSize = useCallback((r: { w: number }) => {
    const next = r.w > 0 && r.w < COMPOSER_NARROW_W;
    setNarrow((prev) => (prev === next ? prev : next));
  }, []);

  const look = composerShellLook(tokens);
  const shell = overViewer ? phoneViewerMaterial(tokens, "composer") : chromeGlass(tokens).composer;
  const mentionMarks = useMentionMarks(message, tokens);
  const capped = !(viewer || variant === "sidebar" || (variant === "full" && narrow));
  const shellMaxW = capped ? COMPOSER_MAX_W : undefined;
  const phone = onPhone();
  const column = viewer
    ? { gap: 6, pt: 0, pb: 0, px: 8 }
    : sidebar
      ? { gap: 6, pt: 4, pb: 8, px: capped ? COMPOSER_CAPPED_PAD_X : narrowWindow ? 6 : 12 }
      : { gap: COMPOSER_GAP, pt: COMPOSER_PAD_TOP, pb: phone ? 10 : 4, px: capped ? COMPOSER_CAPPED_PAD_X : 8 };
  // packages/mobile's pill is 56 pt tall (formPill: minHeight 56, 11 pt above and below its 32 pt controls).
  const pillH = phone ? PHONE_PILL_H : MIN_COMPOSER_SHELL_HEIGHT;
  const radius = isExpanded || hasAttachedChips ? EXPANDED_RADIUS : pillH / 2;
  // The desktop's + is a raised glass droplet inside the pill; the phone's keeps the pill's own glass.
  const insetGlassAdd = !sidebar && !viewer && !phone;
  const addMenu = <ComposerAddMenu title={t("app.chat.composer.add")} setChatContext={setChatContext} conversationId={conversationId} insetGlass={insetGlassAdd} />;
  const hiddenFileInput = <ComposerAddMenu setChatContext={setChatContext} conversationId={conversationId} buttonHidden />;
  const onPillSize = useCallback(
    (r: { h: number }) => {
      notePhoneComposerPill(r.h + column.pb);
    },
    [column.pb],
  );
  const liftHolding = useSendLiftHolding(inputId);
  const shownValue = useLeavingText(fieldValue, liftHolding);
  const fieldPadTop = isExpanded ? (dictationField ? DICTATION_FIELD.padTop : phone ? PHONE_FIELD_PAD_TOP : FIELD_PAD_TOP) : sidebar ? 2 : phone ? 3 : 3.5;
  const field = (
    // `clip`: Rune's stand-in for the native text (drawn while something covers the field, as the
    // viewer does) lays out every line of the draft; clipped here it stays inside the field's box,
    // as the native view's text does, and never draws over the dictation bar or the toolbar.
    // What a sent bubble flies from stands outside that clip: the bubble is bigger than the words.
    <box key="field" grow={1} minW={0} w={isExpanded ? "full" : undefined} selfAlign={isExpanded ? "stretch" : "center"}>
      {inputHidden || dictationField || sentFromDictation ? null : <SendLiftSources field={inputId} text={fieldValue} x={fieldPadX} y={fieldPadTop} />}
      <box w="full" clip={0} onSize={onFieldSize} h={editing ? INPUT_MAX_H : undefined} align={editing ? "start" : undefined}>
      {pill.measure}
      {wrap.measure}
      {inputHidden ? null : (
        <ComposerTextarea
          id={inputId}
          value={sentFromDictation ? "" : editing ? message : shownValue}
          transcriptReader={readTranscript}
          dictationPartial={sentFromDictation || editing ? "" : dictation.partial}
          placeholder={liftHolding ? "" : placeholder}
          disabled={!conversationId && !platformCapabilities.website}
          text={phone ? (isExpanded ? PHONE_EXPANDED_TEXT : PHONE_PILL_TEXT) : undefined}
          minH={isExpanded ? FIELD_MIN_H : sidebar ? 26 : 28}
          minLines={isExpanded ? (editing ? Math.min(wrap.minLines, EDIT_LINES) : wrap.minLines) : undefined}
          pt={fieldPadTop}
          pb={isExpanded ? (dictationField ? DICTATION_FIELD.padBottom : FIELD_PAD_BOTTOM) : sidebar ? 2 : phone ? 3 : 3.5}
          px={fieldPadX}
          maxH={editing ? INPUT_MAX_H - LIVE_TAIL_H : INPUT_MAX_H}
          marks={mentionMarks}
          pasteAsEvent={PASTE_AS_ATTACHMENT}
          keys={modelMentionTrigger ? MENU_KEYS : canStop && !dictationInFlight ? STOP_KEYS : NO_KEYS}
          onKey={onKey}
          onInput={editing ? onEdit : onInput}
          onSelection={onSelection}
          onSubmit={onSubmit}
          onPaste={onPaste}
          onFocus={onFieldFocus}
        />
      )}
      {liveTail && !inputHidden ? (
        <box absolute={{ left: 0, right: 0, bottom: 0 }} h={LIVE_TAIL_H}>
          <TranscriptReader id={inputId} value={liveTail} tail edit={(start, end) => {
            const offset = fieldValue.length - liveTail.length;
            editTranscript(offset + start, offset + end);
          }} />
        </box>
      ) : null}
      {readTranscript && !inputHidden ? <TranscriptReader id={inputId} value={fieldValue} edit={editTranscript} /> : null}
      </box>
    </box>
  );
  // The controls move between the pill row and the expanded bottom row (a remount): `matched`
  // carries each from where it was drawn on the shell's spring, so it never jumps a frame ahead.
  // While dictation owns the controls this row is empty: matched from there, the buttons would
  // grow out of a zero-width frame, so they fade in where they land instead.
  // On the phone the send button goes as the field empties, which would stretch the row's match over
  // the mic alone, so there each control is carried by itself.
  const carried = (part: string, own: boolean) => (own && !dictationOwnsControls ? { matched: `${inputId}-${part}`, matchedInPlace: true, motion: SHELL_SPRING } : undefined);
  const rightControls = (
    // On the phone the mic and send sit a 44 pt pitch apart, so each one's 44 pt press box
    // (PHONE_HIT_PAD) ends where the other's starts and neither reaches the other's circle.
    <row key="right" shrink={false} align="center" gap={phone ? 2 * PHONE_HIT_PAD : 8} {...carried("right", !phone)}>
      {modelPinned || computerChat ? <MiniModelPicker /> : null}
      {dictationOwnsControls ? null : (
        <>
          <row align="center" gap={2} {...carried("mic", phone)}>
            {transcribingShown ? <DictationCancelButton onClick={cancelDictation} /> : null}
            {nativeMicrophoneSupported() ? (
              <MemoComposerMicButton
                isTranscribing={transcribingShown}
                disabled={transcribingShown}
                onPress={toggleDictation}
                keepsKeyboard={phone}
                onHover={onMicHover}
                onFocus={onMicFocus}
                title={dictation.error ? t("app.chat.composer.dictationError", { error: dictation.error }) : undefined}
              />
            ) : null}
            {showRealtimeVoice ? <ComposerRealtimeVoiceButton active={realtimeVoice.active} onPress={realtimeVoice.toggle} /> : null}
          </row>
          {/* packages/mobile's pill composer shows its send button only once there is something to send. */}
          {showRealtimeVoice || (onPhone() && !isExpanded && !canSubmitWithDictation) ? null : (
            <box {...carried("send", phone)}>
              <MemoComposerSubmitButton disabled={!canSubmitWithDictation} animated onPress={submitPress} keepsKeyboard={phone} />
            </box>
          )}
        </>
      )}
    </row>
  );

  return (
    <col w="full" shrink={false} align="center" justify="end" {...column} textScale={PHONE_TEXT_SCALE} onSize={onOuterSize}>
      <ComposerLeadRow replyPeek={replyPeek} maxW={shellMaxW} />
      <ComposerFilesLine chatContext={chatContext} conversationId={conversationId} />
      <row w="full" maxW={shellMaxW} align="end" gap={phone ? 8 : 10}>
      <col
        id={viewer ? "viewer-composer-glass" : sidebar ? undefined : COMPOSER_GLASS_ID}
        grow={1}
        minW={0}
        minH={pillH}
        pad={1}
        radius={radius}
        fx={loneGlass ? shell.fx : composerGroupGlass(tokens)}
        fill={shell.fill ?? (viewer || overViewer ? "transparent" : undefined)}
        border={isDragOver ? look.dragBorder : shell.border}
        shadows={isDragOver ? look.dragRing : overViewer ? shell.shadows : undefined}
        // The shell grows and shrinks on the chat's glide (glide.ts), the end-clearance row above
        // it on the same spring, so the messages move with its top edge. On the phone the field
        // is a native text view placed at its drawn box every frame (NativeFields), so it rides
        // the spring with the glass: its text stays put against the bottom while the top edge
        // rises over it.
        motion={SHELL_SPRING}
        layout={SHELL_SPRING.dur}
        onSize={phone && variant === "full" ? onPillSize : undefined}
        // On the phone a tap anywhere on the pill (its padding above and below the text, the room
        // between its controls) puts the caret in the field, as Messages' does; while dictation
        // holds the pill it only keeps the tap from reaching the chat under the glass.
        onPress={phone ? (inputHidden || dictationBelow ? NO_PRESS : focusInput) : undefined}
      >
        {hasAttachedChips ? (
          <row w="full" wrap pt={8} px={14}>
            <ComposerContextRow chatContext={chatContext} selectedText={selectedText} setChatContext={setChatContext} setSelectedText={setSelectedText} onPreviewScreenshot={setPreviewScreenshotIndex} />
          </row>
        ) : null}
        <BrowserAttachmentTray />
        {/* The controls move between the pill row and the expanded toolbar (a remount): `matched`
            carries each from where it was drawn on the shell's spring, so it never jumps a frame
            ahead of the glass or fades out under a shell that has already changed. */}
        <col w="full" gap={isExpanded ? 8 : 0} role="form" label="chat-composer">
          {/* While dictating, the + sits over the field row's left edge rather than in it: Rune's
              paint reuse leaves the groups in the row that holds an unfocused native field
              without a drawn rect, so a + inside that row is drawn but never takes a tap. */}
          <box key="field-row" w="full">
            <row
              w="full"
              align="center"
              gap={dictationField ? 0 : 8}
              minH={isExpanded ? undefined : pillH - 2}
              py={isExpanded ? 0 : phone ? 11 : insetGlassAdd ? 5 : 6}
              pl={dictationField ? DICTATION_FIELD.rowPl + PHONE_BUTTON : isExpanded ? 0 : insetGlassAdd ? 5 : sidebar ? 6 : 8}
              pr={isExpanded ? 0 : sidebar ? 6 : 8}
            >
              {isExpanded ? (dictationField ? null : hiddenFileInput) : (
                <box key="add" matched={`${inputId}-add`} matchedInPlace motion={SHELL_SPRING}>
                  {addMenu}
                </box>
              )}
              {field}
              {isExpanded ? null : hiddenFileInput}
              {isExpanded ? null : rightControls}
            </row>
            {editing && dictationField && dictation.partial ? (
              <box absolute={{ left: DICTATION_FIELD.rowPl, top: 6 }} w={PHONE_BUTTON} h={PHONE_BUTTON} center keepsKeyboard
                role="button" label={t("app.chat.column.scrollToBottom")} onPress={() => setEditingTranscript(false)}>
                <Icon icon={withStroke(Icons.stella.ChevronDown, 2.5)} size={18} color={tokens.c.primary} />
              </box>
            ) : null}
            {dictationField ? (
              <box key="add-dictation" absolute={{ left: DICTATION_FIELD.rowPl, bottom: dictationAddLift(PHONE_LINE) }}>
                {addMenu}
              </box>
            ) : null}
          </box>
          {/* packages/mobile's dictation takes the toolbar's place: no plus, its own controls in one row. */}
          {/* `enter="none"`: this row mounts as the composer expands, and Rune's default fade-in
              would carry the matched + and send buttons in it from nothing. */}
          {isExpanded && !(phone && dictationBelow) ? (
            <row w="full" align="center" justify="between" pt={2} px={8} pb={6} enter="none" exit="none">
              <row align="center" gap={4} matched={`${inputId}-add`} matchedInPlace motion={SHELL_SPRING}>
                {addMenu}
              </row>
              {rightControls}
            </row>
          ) : null}
          {isExpanded && dictationBelow ? (
            // `exit="none"`: fading out, the bar kept its room while the shell shrank, so it drew
            // below the glass and the shell snapped shut when it went.
            <row w="full" align="center" gap={8} pt={6 + 1} px={12} pb={8} borderSides={DICTATION_BORDER_SIDES} border={look.dictationRule} exit="none">
              <DictationRecordingBar
                readLevel={dictation.readLevel}
                elapsedMs={dictation.elapsedMs}
                onCancel={cancelDictation}
                onConfirm={toggleDictation}
                onSend={sendDictation}
                showControls={dictation.showControls}
              />
            </row>
          ) : null}
        </col>
      </col>
      </row>
      {previewScreenshot && previewScreenshotIndex !== null ? <ScreenshotPreviewOverlay screenshot={previewScreenshot} index={previewScreenshotIndex} onClose={() => setPreviewScreenshotIndex(null)} /> : null}
      {modelMentionTrigger && suggestionsActive ? (
        <ComposerModelMentionMenu ref={modelMentionMenuRef} trigger={modelMentionTrigger} anchorTo={`${inputId}-box`} onSelect={selectModelMention} onDismiss={() => setModelMentionTrigger(null)} />
      ) : null}
    </col>
  );
}

/**
 * The phone's composer (Mobile Rune): packages/mobile's 16 pt pill with 44 pt touch targets, a keyboard that stays up through sends and dictation, the native text field locked
 * to its capsule every frame, Live Voice, and the `viewer` variant floating in the full-bleed
 * viewer. `Composer` (./Composer) hands the phone here; the desktop keeps master's composer.
 */
export const PhoneComposer = memo(ComposerImpl);
