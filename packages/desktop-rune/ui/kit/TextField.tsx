import { useState, type ReactNode } from "react";
import type { InputProps } from "../../host/rune-jsx/props";
import { derive, font, fontSize, look, mix, radius, useTokens, type Shadow, type Tokens } from "../theme";
import { DISABLED_OPACITY } from "./Button";
import { Icon, type IconData } from "./icons";

export type TextFieldProps = {
  id: string;
  value?: string;
  placeholder?: string;
  label?: string;
  hideLabel?: boolean;
  description?: string;
  error?: string;
  variant?: "boxed" | "bare";
  icon?: IconData;
  trailing?: ReactNode;
  multiline?: boolean;
  rows?: number;
  width?: number;
  secure?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  onValueChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onEscape?: () => void;
  maxLength?: number;
  spellcheck?: boolean;
  /** A code, key or token: monospace, and typed as is (no autocorrect, capitals or spellcheck unless asked). */
  code?: boolean;
  /** The phone keyboard and whether the text is prose: see the `<input>` props of the same names. */
  inputMode?: InputProps["inputMode"];
  autocapitalize?: InputProps["autocapitalize"];
  autocorrect?: boolean;
  autofill?: InputProps["autofill"];
};

export const FIELD_TEXT = look(fontSize.base, font.sansWeight, { lh: 1.45 });
export const FIELD_H = 32;
/** Makes a one-line input itself 24 pt tall, the least a press target should be. */
const INPUT_PAD = Math.max(0, (24 - FIELD_TEXT.lineHeight) / 2);
const CODE_TEXT = { family: "mono", tracking: Math.round(fontSize.base * 0.14 * 1000) / 1000 } as const;
const META_TEXT = look(fontSize.sm, font.sansWeight, { lh: 1.5 });
const LABEL_TEXT = look(fontSize.sm, font.emphasisWeight, { lh: 1.5 });
const MOTION_120 = { dur: 0.12 } as const;
const ESCAPE = ["Escape"];

export const FIELD_RADIUS = radius.lg;

export function fieldLook(t: Tokens) {
  return derive(t, "kit-field", (t) => ({
    fill: t.c.background,
    edge: t.c.border,
    hoverEdge: t.c.borderStrong,
    focusEdge: t.c.interactive,
    focusHalo: t.shadow.fieldFocus,
    errorEdge: mix(t.c.destructive, t.dark ? 60 : 50, t.c.background),
    errorFocusEdge: t.c.destructive,
    errorHalo: [{ x: 0, y: 0, blur: 0, spread: 3, color: mix(t.c.destructive, t.dark ? 26 : 16, "transparent") }] as Shadow[],
  }));
}

export function fieldFocusRing(t: Tokens) {
  return derive(t, "kit-field-focus-ring", (t) => ({ width: 3, offset: 0, color: mix(t.c.ring, t.dark ? 30 : 20, "transparent") }));
}

export function fieldEdge(t: Tokens, state: { focused?: boolean; error?: boolean; disabled?: boolean }) {
  const f = fieldLook(t);
  if (state.error) return { border: state.focused ? f.errorFocusEdge : f.errorEdge, shadows: state.focused ? f.errorHalo : undefined, hoverBorder: undefined };
  if (state.focused) return { border: f.focusEdge, shadows: f.focusHalo, hoverBorder: undefined };
  return { border: f.edge, shadows: undefined, hoverBorder: state.disabled ? undefined : f.hoverEdge };
}

export function TextField({ id, value, placeholder, label, hideLabel, description, error, variant = "boxed", icon, trailing, multiline, rows, width, secure, readOnly, autoFocus, disabled, onValueChange, onSubmit, onEscape, maxLength, spellcheck, code, inputMode, autocapitalize, autocorrect, autofill }: TextFieldProps) {
  const t = useTokens();
  const c = t.c;
  const f = fieldLook(t);
  const [focused, setFocused] = useState(false);
  const edge = fieldEdge(t, { focused, error: !!error, disabled });
  const input = (
    <input
      id={id}
      value={value}
      placeholder={placeholder}
      placeholderColor={c.textWeaker}
      multiline={multiline}
      secure={secure}
      readOnly={readOnly || disabled}
      autoFocus={autoFocus}
      label={label ?? placeholder}
      {...FIELD_TEXT}
      {...(code ? CODE_TEXT : null)}
      spellcheck={spellcheck ?? (code ? false : undefined)}
      inputMode={inputMode}
      autocapitalize={autocapitalize ?? (code ? "none" : undefined)}
      autocorrect={autocorrect ?? (code ? false : undefined)}
      autofill={autofill}
      color={c.textStrong}
      w="full"
      grow={1}
      shrink
      minW={0}
      py={multiline || variant === "bare" ? undefined : INPUT_PAD}
      minH={multiline && rows ? rows * FIELD_TEXT.lineHeight : undefined}
      onFocus={setFocused}
      onInput={maxLength && onValueChange ? (next: string) => onValueChange(next.slice(0, maxLength)) : onValueChange}
      onSubmit={onSubmit}
      keys={onEscape ? ESCAPE : undefined}
      onKey={onEscape ? () => onEscape() : undefined}
    />
  );
  if (variant === "bare") return <col w={width ?? "full"} opacity={disabled ? DISABLED_OPACITY : undefined}>{input}</col>;
  return (
    <col w={width ?? "full"} gap={6} align="start" opacity={disabled ? DISABLED_OPACITY : undefined}>
      {label && !hideLabel ? (
        <text {...LABEL_TEXT} color={c.textWeak}>
          {label}
        </text>
      ) : null}
      <row
        id={`${id}-wrapper`}
        w="full"
        minH={FIELD_H}
        pl={icon ? 10 : 12}
        pr={12}
        py={multiline ? 6 : 0}
        gap={8}
        align={multiline ? "start" : "center"}
        radius={FIELD_RADIUS}
        fill={f.fill}
        border={edge.border}
        hoverBorder={edge.hoverBorder}
        shadows={edge.shadows}
        motion={MOTION_120}
      >
        {icon ? <Icon icon={icon} size={16} color={c.textMuted} /> : null}
        {input}
        {trailing}
      </row>
      {description ? (
        <text {...META_TEXT} color={c.textWeak}>
          {description}
        </text>
      ) : null}
      {error ? (
        <text {...LABEL_TEXT} color={c.destructive}>
          {error}
        </text>
      ) : null}
    </col>
  );
}