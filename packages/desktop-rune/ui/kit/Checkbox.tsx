import { derive, font, fontSize, look, mix, radius, useTokens } from "../theme";
import { DISABLED_OPACITY, focusRingFor } from "./Button";

export type CheckboxProps = {
  id?: string;
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** Shown to the right of the box (pressing it toggles too) unless `hideLabel`; always read by assistive tech. */
  label?: string;
  hideLabel?: boolean;
  disabled?: boolean;
  title?: string;
};

const CHECK = '<path d="M3.5 8.25l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
const KEYS = ["Space"];
const MOTION_120 = { dur: 0.12 } as const;
const LABEL_TEXT = look(fontSize.base, font.sansWeight, { lh: 1.45 });

/** Stella's one checkbox: 16 square, 4 corner; an edge at rest, the interactive fill and a white check when on. */
export function Checkbox({ id, checked, onCheckedChange, label, hideLabel, disabled = false, title }: CheckboxProps) {
  const t = useTokens();
  const c = t.c;
  const l = derive(t, "kit-checkbox", (t) => ({ edge: mix(t.c.foreground, t.dark ? 34 : 28, t.c.background), hoverEdge: mix(t.c.foreground, t.dark ? 52 : 45, t.c.background) }));
  const toggle = disabled ? undefined : () => onCheckedChange?.(!checked);
  const box = (
    <box
      id={id}
      role="checkbox"
      label={label}
      title={hideLabel || !label ? title : undefined}
      checked={checked}
      disabled={disabled}
      focusable={!disabled}
      keys={KEYS}
      onKey={toggle}
      onPress={toggle}
      focusRing={focusRingFor(t)}
      w={16}
      h={16}
      shrink={false}
      center
      radius={radius.xs}
      fill={checked ? c.interactive : c.background}
      border={checked ? c.interactive : l.edge}
      hoverBorder={disabled || checked ? undefined : l.hoverEdge}
      opacity={disabled && (!label || hideLabel) ? DISABLED_OPACITY : undefined}
      motion={MOTION_120}
    >
      {checked ? <icon svg={CHECK} name="kit/checkbox-check" view={16} size={16} color={c.interactiveForeground} /> : null}
    </box>
  );
  if (!label || hideLabel) return box;
  return (
    <row gap={8} align="center" title={title} opacity={disabled ? DISABLED_OPACITY : undefined}>
      {box}
      <text {...LABEL_TEXT} color={t.c.textBase} onPress={toggle} shrink>
        {label}
      </text>
    </row>
  );
}