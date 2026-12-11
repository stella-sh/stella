import { useT } from "@/shared/i18n";
import type { InputKeyEvent } from "../../host/rune-jsx/props";
import { IconButton, Icons } from "../kit";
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

/** The composer's + (kit IconButton subtle, through the looks' `composer.control` seam). */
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

/** Send: the composer's one primary control. */
export function ComposerSubmitButton({ disabled, id, title, label, onPress }: ButtonBase & { animated?: boolean }) {
  const t = useT();
  return <IconButton id={id} slot="composer.control" slotVariant="send" variant="primary" size="lg" icon={Icons.stella.ArrowUp} label={label ?? title ?? t("app.chat.composer.send")} title={title} disabled={disabled} onPress={onPress} />;
}

export type ComposerTextareaProps = {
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
};

/** `.chat-composer-field.chat-composer-textarea`: 14/1.5, strong text, weaker placeholder, wraps. */
export function ComposerTextarea({ tone = "default", disabled, color, ...props }: ComposerTextareaProps) {
  const tokens = useTokens();
  return (
    <input
      {...props}
      multiline
      spellcheck
      readOnly={disabled}
      size={fontSize.md}
      lineHeight={fontSize.md * 1.5}
      tracking={APP_TRACKING}
      color={color ?? (tone === "orb" ? tokens.c.foreground : tokens.c.textStrong)}
      placeholderColor={tokens.c.textWeaker}
      caretColor={tokens.c.textStrong}
      w="full"
      minW={0}
    />
  );
}
