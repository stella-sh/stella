import { useEffect, useLayoutEffect, useRef } from "react";
import { DictationInk, useDictationInk } from "./DictationInk";
import { useT } from "@/shared/i18n";
import { platformCapabilities } from "@/platform/capabilities";
import type { InputKeyEvent } from "../../host/rune-jsx/props";
import { IconButton, Icons } from "../kit";
import { rune } from "./engine";
import { APP_TRACKING, fontSize, useTokens } from "../theme";

type ButtonBase = {
  id?: string;
  title?: string;
  label?: string;
  disabled?: boolean;
  onPress?: () => void;
  onHover?: (inside: boolean) => void;
  onFocus?: (focused: boolean, keyboard: boolean) => void;
};

export function ComposerAddButton({ id, title, label, disabled, onPress, onHover, onFocus }: ButtonBase) {
  const t = useT();
  return (
    <IconButton
      id={id}
      slot="composer.control"
      slotVariant="add"
      variant="subtle"
      size="lg"
      icon={Icons.stella.Plus}
      label={label ?? title ?? t("app.chat.composer.add")}
      title={title}
      disabled={disabled ?? !onPress}
      onPress={onPress}
      onHover={onHover}
      onFocus={onFocus}
    />
  );
}

export function ComposerMicButton({ isTranscribing, title, label, disabled, ...props }: ButtonBase & { isTranscribing?: boolean }) {
  const t = useT();
  const name = label ?? t(isTranscribing ? "app.chat.composer.transcribing" : "app.chat.composer.dictate");
  return <IconButton {...props} slot="composer.control" slotVariant="tool" size="lg" icon={Icons.stella.Mic} label={name} title={title ?? name} busy={isTranscribing} disabled={disabled && !isTranscribing} />;
}

export function ComposerRealtimeVoiceButton({ active = false, title, label, ...props }: ButtonBase & { active?: boolean }) {
  const t = useT();
  const name = label ?? t(active ? "app.chat.composer.voiceStop" : "app.chat.composer.voiceStart");
  return <IconButton {...props} slot="composer.control" slotVariant="tool" size="lg" icon={Icons.stella.AudioLines} label={name} title={title ?? name} active={active} />;
}

export function ComposerSubmitButton({ disabled, id, title, label, onPress }: ButtonBase & { animated?: boolean }) {
  const t = useT();
  return <IconButton id={id} slot="composer.control" slotVariant="send" variant="primary" size="lg" icon={Icons.stella.ArrowUp} label={label ?? title ?? t("app.chat.composer.send")} title={title} disabled={disabled} onPress={onPress} />;
}

export type ComposerTextareaProps = {
  /** Its accessible name; its placeholder otherwise. */
  label?: string;
  dictationPartial?: string;
  /** A dictation is writing into the field: it keeps the end, where the words land, in view until a hand scrolls away. */
  dictating?: boolean;
  id: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  tone?: "default" | "orb";
  grow?: number;
  minH?: number;
  minLines?: number;
  pt?: number;
  pb?: number;
  px?: number;
  py?: number;
  color?: string;
  maxH?: number;
  marks?: { start: number; end: number; bg?: string; color?: string; radius?: number; pad?: number }[];
  pasteAsEvent?: { minChars?: number; minLines?: number };
  keys?: string[];
  keysPass?: string[];
  onInput?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onEarlySubmit?: (value: string, sent: boolean, now?: string) => void;
  onSelection?: (sel: { start: number; end: number }) => void;
  onPaste?: (p: { files: string[]; image: string | null; text: string }) => void;
  onKey?: (e: InputKeyEvent) => void;
  onFocus?: (focused: boolean, keyboard: boolean) => void;
  onLayout?: (r: { x: number; y: number; w: number; h: number }) => void;
  onLines?: (e: { lines: number; height: number }) => void;
};

// The engine brings a field's caret into view for the person's own edits only, never for a value the host sets, and its
// multiline viewport can't be told to follow. So the composer scrolls in a box of its own, which can stick to its end.
// Browser and phone fields are the platform's, which scroll themselves.
const fieldScrollsItself = platformCapabilities.website;

export function ComposerTextarea({ dictationPartial = "", dictating = false, tone = "default", disabled, color, grow, minH, minLines, maxH, pt, pb, px, py, ...props }: ComposerTextareaProps) {
  const tokens = useTokens();
  const foreground = color ?? (tone === "orb" ? tokens.c.foreground : tokens.c.textStrong);
  const style = { size: fontSize.md, lineHeight: fontSize.md * 1.5, tracking: APP_TRACKING };
  const ink = useDictationInk(dictationPartial, props.value);
  const marks = ink.length
    ? [...(props.marks ?? []), ...ink.map(({ start, end }) => ({ start, end, color: "transparent" }))]
    : props.marks;
  // Replacing a Rune input's value moves the caret to the end. Preserve an
  // edit in progress if another hypothesis lands between selection and typing.
  const selection = useRef<{ start: number; end: number; all: boolean } | null>(null);
  const trackSelection = dictating && !fieldScrollsItself && !!dictationPartial;
  const onSelection = (range: { start: number; end: number }) => {
    const length = props.value.length;
    selection.current = range.start === length && range.end === length
      ? null
      : { ...range, all: range.start === 0 && range.end === length };
    props.onSelection?.(range);
  };
  useLayoutEffect(() => {
    if (!trackSelection) selection.current = null;
    const range = selection.current;
    if (!range) return;
    void rune().input.select(props.id, range.start, range.all ? props.value.length : range.end).catch(() => {});
  }, [props.id, props.value, trackSelection]);
  const scrollId = `scroll:${props.id}`;
  useEffect(() => {
    if (!dictating || fieldScrollsItself) return;
    // The engine pins a viewport landing at its end only once `stickBottom` has reached it.
    const frame = requestAnimationFrame(() => void rune().scroll.to(scrollId, "end"));
    return () => cancelAnimationFrame(frame);
  }, [dictating, scrollId]);
  const box = { grow, minH, maxH, pt, pb, px, py };
  const field = (
    <>
      <input
        {...props}
        onSelection={trackSelection ? onSelection : props.onSelection}
        {...(fieldScrollsItself ? { ...box, minLines } : { minLines: minLines ?? 1 })}
        label={props.label ?? props.placeholder}
        {...style}
        marks={marks}
        multiline
        spellcheck
        autocorrect
        autocapitalize="sentences"
        readOnly={disabled}
        color={foreground}
        placeholderColor={tokens.c.textWeaker}
        caretColor={tokens.c.textStrong}
        w="full"
        minW={0}
      />
      {ink.length > 0 ? (
        <DictationInk value={props.value} ink={ink} color={foreground} text={style} {...(fieldScrollsItself ? { pt, pb, px, maxH } : {})} />
      ) : null}
    </>
  );
  if (fieldScrollsItself) return field;
  return (
    <col {...box} w="full" minW={0}>
      <col id={scrollId} w="full" minH={0} shrink scrollY noScrollAnchor stickBottom={dictating}>
        <col w="full" shrink={false}>{field}</col>
      </col>
    </col>
  );
}
