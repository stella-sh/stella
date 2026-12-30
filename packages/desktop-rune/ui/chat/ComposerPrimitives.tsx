import { Surface } from "../looks/seams";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { DictationInk, useDictationInk } from "./DictationInk";
import { useT } from "@/shared/i18n";
import type { InputKeyEvent } from "../../host/rune-jsx/props";
import { Icon, Icons, withStroke, type IconData } from "../kit";
import { APP_TRACKING } from "../kit/compat";
import { chromeGlass, GlassSheen } from "../shell/glass";
import { alpha, derive, fontSize, mix, mixOklch, readablePlaceholder, useTokens } from "../theme";
import { rune } from "./engine";
import { onPhone } from "../shell/phone";

const BUTTON = 32;
/** The phone's composer controls: as large as the dictation bar's (DictationRecordingBar's 38 pt), so + / mic / send keep their size when dictation takes the composer. */
export const PHONE_BUTTON = 38;
const buttonSize = () => (onPhone() ? PHONE_BUTTON : BUTTON);
/**
 * On the phone a 38 pt control answers over 46 pt, past Apple's 44 pt minimum touch target (and
 * Android's 48 dp at its density): its press box reaches this far past the drawn circle on every
 * side, through the pill's padding and the gaps around it, without moving what is drawn.
 */
export const PHONE_HIT_PAD = 4;
/**
 * The phone's icons sized to its 38 pt buttons, the send arrow as the dictation bar's (19 at 2.8);
 * the desktop keeps desktop-ui's 16.
 */
const phoneIcons = () => (onPhone() ? { plus: 23, mic: 22, send: 19, voice: 21, stroke: 2, plusStroke: 2.3, sendStroke: 2.8 } : { plus: 16, mic: 16, send: 16, voice: 17, stroke: 1.75, plusStroke: 1.75, sendStroke: 1.75 });
const SPINNER: IconData = {
  name: "composer/spinner",
  view: 24,
  body: '<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><circle cx="12" cy="12" r="9" opacity="0.2"/><path d="M21 12a9 9 0 0 0-9-9"/></g>',
};

const primitiveLook = (t: ReturnType<typeof useTokens>) =>
  derive(t, "composer-primitives", (k) => ({
    addFill: mixOklch(k.c.foreground, 6, "transparent"),
    addHover: mixOklch(k.c.foreground, 10, "transparent"),
    ghostHover: mixOklch(k.c.foreground, 10, "transparent"),
    submitHover: mix(k.c.primary, 90, k.c.foreground),
  }));

type ButtonBase = {
  id?: string;
  title?: string;
  label?: string;
  disabled?: boolean;
  onPress?: () => void;
  onHover?: (inside: boolean) => void;
  onFocus?: (focused: boolean, keyboard: boolean) => void;
  /** On the phone, a tap here leaves the composer's keyboard as it was (Rune's `keepsKeyboard`). */
  keepsKeyboard?: boolean;
  children?: ReactNode;
};

function IconButton({ id, title, label, disabled, onPress, onHover, onFocus, keepsKeyboard, fill, hoverFill, hoverColor, disabledOpacity = 0.45, checked, children }: ButtonBase & { fill?: string; hoverFill?: string; hoverColor: string; disabledOpacity?: number; checked?: boolean }) {
  const tokens = useTokens();
  if (onPhone()) {
    return (
      <box
        role="button"
        focusable={!disabled}
        disabled={disabled}
        label={label ?? title}
        checked={checked}
        shrink={false}
        pad={PHONE_HIT_PAD}
        mx={-PHONE_HIT_PAD}
        my={-PHONE_HIT_PAD}
        opacity={disabled ? disabledOpacity : 1}
        motion={{ dur: 0.15, bounce: 0 }}
        onPress={disabled ? undefined : onPress}
        onFocus={onFocus}
        keepsKeyboard={keepsKeyboard}
      >
        <box id={id} w={buttonSize()} h={buttonSize()} center radius={buttonSize() / 2} fill={fill}>
          {children}
        </box>
      </box>
    );
  }
  return (
    <Surface slot="composer.control" as="box" variant="tool"
      id={id}
      role="button"
      focusable={!disabled}
      disabled={disabled}
      title={title}
      label={label ?? title}
      checked={checked}
      shrink={false}
      w={BUTTON}
      h={BUTTON}
      center
      radius={BUTTON / 2}
      fill={fill}
      hoverFill={disabled ? undefined : hoverFill}
      opacity={disabled ? disabledOpacity : 1}
      hoverGroup
      motion={{ dur: 0.15, bounce: 0 }}
      cursor={disabled ? "notAllowed" : "default"}
      focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
      onPress={disabled ? undefined : onPress}
      onHover={onHover}
      onFocus={onFocus}
    >
      <box hoverColor={disabled ? undefined : hoverColor} center>
        {children}
      </box>
    </Surface>
  );
}

/** Standalone circular Liquid Glass + button sitting outside to the left of the composer pill. */
export const COMPOSER_OUTER_ADD_SIZE = 40;
/** Legacy alias kept for call sites that reference inset size. */
export const COMPOSER_INSET_ADD_SIZE = 34;

export function ComposerAddButton({
  children,
  insetGlass = false,
  outerGlass = false,
  ...props
}: ButtonBase & { insetGlass?: boolean; outerGlass?: boolean }) {
  const tokens = useTokens();
  const look = primitiveLook(tokens);
  const t = useT();
  const label = props.label ?? props.title ?? t("app.chat.composer.add");
  const disabled = props.disabled ?? !props.onPress;
  if (outerGlass || insetGlass) {
    const m = outerGlass ? chromeGlass(tokens).controls : chromeGlass(tokens).composerInset;
    const size = outerGlass ? COMPOSER_OUTER_ADD_SIZE : COMPOSER_INSET_ADD_SIZE;
    const r = size / 2;
    return (
      <Surface slot="composer.control" as="box" variant="add"
        id={props.id}
        role="button"
        focusable={!disabled}
        disabled={disabled}
        title={props.title}
        label={label}
        shrink={false}
        w={size}
        h={size}
        center
        radius={r}
        fx={m.fx}
        fill={m.fill}
        border={m.border}
        shadows={m.shadows}
        opacity={disabled ? 0.45 : 1}
        hoverGroup
        cursor={disabled ? "notAllowed" : "default"}
        focusRing={{ color: tokens.c.ring, width: 2, offset: 0, radius: r }}
        onPress={disabled ? undefined : props.onPress}
        onHover={props.onHover}
        onFocus={props.onFocus}
      >
        <GlassSheen radius={r} />
        <box hoverColor={disabled ? undefined : tokens.c.textStrong} center>
          {children ?? <Icon icon={withStroke(Icons.stella.Plus, 1.75)} size={16} color={tokens.c.textBase} />}
        </box>
      </Surface>
    );
  }
  return (
    <IconButton {...props} label={label} disabled={disabled} fill={look.addFill} hoverFill={look.addHover} hoverColor={tokens.c.textBase}>
      {children ?? <Icon icon={withStroke(Icons.stella.Plus, phoneIcons().plusStroke)} size={phoneIcons().plus} color={tokens.c.textWeak} />}
    </IconButton>
  );
}

export function ComposerMicButton({ isTranscribing, title, label, children, ...props }: ButtonBase & { isTranscribing?: boolean }) {
  const tokens = useTokens();
  const look = primitiveLook(tokens);
  const t = useT();
  const name = label ?? t(isTranscribing ? "app.chat.composer.transcribing" : "app.chat.composer.dictate");
  const color = isTranscribing ? tokens.c.textStrong : tokens.c.textBase;
  return (
    <IconButton {...props} title={title ?? name} label={name} hoverFill={look.ghostHover} hoverColor={tokens.c.textStrong} disabledOpacity={isTranscribing ? 1 : 0.45}>
      {children ?? (isTranscribing ? <Icon icon={SPINNER} size={16} color={color} spin={0.85} /> : <Icon icon={withStroke(Icons.stella.Mic, phoneIcons().stroke)} size={phoneIcons().mic} color={color} />)}
    </IconButton>
  );
}

export function ComposerRealtimeVoiceButton({ active = false, title, label, children, ...props }: ButtonBase & { active?: boolean }) {
  const tokens = useTokens();
  const look = primitiveLook(tokens);
  const t = useT();
  const name = label ?? t(active ? "app.chat.composer.voiceStop" : "app.chat.composer.voiceStart");
  return (
    <IconButton {...props} title={title ?? name} label={name} checked={active} fill={active ? look.ghostHover : undefined} hoverFill={look.ghostHover} hoverColor={tokens.c.textStrong}>
      {children ?? <Icon icon={withStroke(Icons.stella.AudioLines, phoneIcons().stroke)} size={phoneIcons().voice} color={active || onPhone() ? tokens.c.textStrong : tokens.c.textBase} />}
    </IconButton>
  );
}

export function ComposerSubmitButton({ animated = false, disabled, children, id, title, label, onPress, keepsKeyboard }: ButtonBase & { animated?: boolean }) {
  const tokens = useTokens();
  const look = primitiveLook(tokens);
  const t = useT();
  const canSubmit = !disabled;
  if (onPhone()) {
    // Nothing to send yet: a neutral grey disk with grey ink, as the phone kit's disabledPrimary
    // (packages/mobile-rune/ui/phone/kit.tsx), not the blue washed out; the ink keeps 3:1 on the grey.
    const phoneSendOff = { fill: alpha(tokens.c.textStrong, tokens.dark ? 0.12 : 0.08), ink: alpha(tokens.c.textStrong, tokens.dark ? 0.48 : 0.54) };
    return (
      <box
        role="button"
        focusable={canSubmit}
        disabled={disabled}
        label={label ?? title ?? t("app.chat.composer.send")}
        shrink={false}
        pad={PHONE_HIT_PAD}
        mx={-PHONE_HIT_PAD}
        my={-PHONE_HIT_PAD}
        scale={animated && !canSubmit ? 0.92 : 1}
        motion={animated ? { dur: 0.2, bounce: 0 } : { dur: 0.15, bounce: 0 }}
        onPress={canSubmit ? onPress : undefined}
        keepsKeyboard={keepsKeyboard}
      >
        <box id={id} w={PHONE_BUTTON} h={PHONE_BUTTON} center radius={PHONE_BUTTON / 2} fill={canSubmit ? tokens.c.primary : phoneSendOff.fill} motion={{ dur: 0.15, bounce: 0 }}>
          {children ?? <Icon icon={withStroke(Icons.stella.ArrowUp, phoneIcons().sendStroke)} size={phoneIcons().send} color={canSubmit ? tokens.c.primaryForeground : phoneSendOff.ink} />}
        </box>
      </box>
    );
  }
  return (
    <Surface slot="composer.control" as="box" variant="send"
      id={id}
      role="button"
      focusable={canSubmit}
      disabled={disabled}
      title={title}
      label={label ?? title ?? t("app.chat.composer.send")}
      shrink={false}
      w={BUTTON}
      h={BUTTON}
      center
      radius={BUTTON / 2}
      fill={tokens.c.primary}
      hoverFill={canSubmit && !animated ? look.submitHover : undefined}
      opacity={canSubmit ? 1 : 0.4}
      hoverOpacity={animated && canSubmit ? [1, 0.9] : undefined}
      hoverGroup={animated && canSubmit}
      scale={animated && !canSubmit ? 0.92 : 1}
      motion={animated ? { dur: 0.2, bounce: 0 } : { dur: 0.15, bounce: 0 }}
      cursor={canSubmit ? "default" : "notAllowed"}
      focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
      onPress={canSubmit ? onPress : undefined}
    >
      {children ?? <Icon icon={withStroke(Icons.stella.ArrowUp, phoneIcons().sendStroke)} size={phoneIcons().send} color={tokens.c.primaryForeground} />}
    </Surface>
  );
}

export type ComposerTextareaProps = {
  transcriptReader?: boolean;
  dictationPartial?: string;
  id: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  tone?: "default" | "orb";
  grow?: number;
  minH?: number;
  /** Lines the field keeps open even when its text takes fewer. */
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
  onInput?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onSelection?: (sel: { start: number; end: number }) => void;
  onPaste?: (p: { files: string[]; image: string | null; text: string }) => void;
  onKey?: (e: InputKeyEvent) => void;
  onFocus?: (focused: boolean, keyboard: boolean) => void;
  onLayout?: (r: { x: number; y: number; w: number; h: number }) => void;
  /** Overrides the 14/1.5 text (the phone composer sets packages/mobile's 16 pt). */
  text?: { size: number; lineHeight: number; tracking: number };
  onLines?: (e: { lines: number; height: number }) => void;
};

/** `.chat-composer-field.chat-composer-textarea`: 14/1.5, strong text, weaker placeholder, wraps. */
export function ComposerTextarea({ transcriptReader, dictationPartial = "", tone = "default", disabled, color, text, ...props }: ComposerTextareaProps) {
  const tokens = useTokens();
  const foreground = color ?? (tone === "orb" ? tokens.c.foreground : tokens.c.textStrong);
  const style = text ?? { size: fontSize.md, lineHeight: fontSize.md * 1.5, tracking: APP_TRACKING };
  const phone = onPhone();
  // Replacing a Rune input's value moves the caret to the end. Preserve an
  // edit in progress if another hypothesis lands between selection and typing.
  const selection = useRef<{ start: number; end: number; all: boolean } | null>(null);
  const trackSelection = !!dictationPartial;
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
    void rune().input.select(props.id, Math.min(range.start, props.value.length), range.all ? props.value.length : Math.min(range.end, props.value.length)).catch(() => {});
  }, [props.id, props.value, trackSelection]);
  const phoneInk = phone && !transcriptReader && !!dictationPartial && !!props.value;
  const ink = useDictationInk(transcriptReader ? "" : dictationPartial, props.value, phone);
  const marks = !phone && ink.length
    ? [...(props.marks ?? []), ...ink.map(({ start, end }) => ({ start, end, color: "transparent" }))]
    : props.marks;
  return (
    <>
      <input
        {...props}
        onSelection={trackSelection ? onSelection : props.onSelection}
        {...style}
        // Leave the real input mounted to preserve an open keyboard.
        {...(transcriptReader ? { absolute: { left: 0, top: 0 }, h: 1, minH: 0, pt: 0, pb: 0 } : {})}
        marks={marks}
        multiline
        spellcheck
        autocorrect
        autocapitalize="sentences"
        readOnly={disabled}
        color={phoneInk || transcriptReader ? "transparent" : foreground}
        placeholderColor={phone ? readablePlaceholder(tokens) : tokens.c.textWeaker}
        caretColor={transcriptReader ? "transparent" : tokens.c.textStrong}
        w="full"
        minW={0}
      />
      {phoneInk || ink.length > 0 ? (
        <DictationInk value={props.value} ink={ink} color={foreground} text={style} phone={phone} pt={props.pt} pb={props.pb} px={props.px} maxH={props.maxH} />
      ) : null}
    </>
  );
}
