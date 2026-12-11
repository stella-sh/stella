import { derive, font, fontSize, look, mix, radius, useTokens, type Shadow, type Tokens } from "../theme";
import { DISABLED_OPACITY, focusRingFor } from "./Button";

export type SwitchProps = {
  id: string;
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  label?: string;
  hideLabel?: boolean;
  description?: string;
  disabled?: boolean;
};

const SWITCH_KEYS = ["Space", "Enter"];
const LABEL_TEXT = look(fontSize.sm, font.sansWeight, { lh: 1.67 });
const DESC_TEXT = look(fontSize.sm, font.sansWeight);

/** iOS's switch, at desktop size: a 40×24 pill track and a round white knob that slides 16 across. */
export const SWITCH_SIZE = { w: 40, h: 24, inset: 2 } as const;
const KNOB = SWITCH_SIZE.h - SWITCH_SIZE.inset * 2;
const TRAVEL = SWITCH_SIZE.w - SWITCH_SIZE.h;
const KNOB_ABS = { left: SWITCH_SIZE.inset, top: SWITCH_SIZE.inset } as const;
const TRACK_MOTION = { dur: 0.22, bounce: 0.1 } as const;
const KNOB_MOTION = { dur: 0.25, bounce: 0.15 } as const;

/** The phone's switch colours (packages/mobile-rune phone kit Toggle): accent when on, a quiet grey track when off, a white knob in every theme. */
export function switchLook(t: Tokens) {
  return derive(t, "kit-switch", (t) => ({
    on: t.c.interactive,
    off: t.dark ? mix(t.c.foreground, 22, t.c.background) : mix(t.c.foreground, 11, t.c.background),
    offHover: t.dark ? mix(t.c.foreground, 28, t.c.background) : mix(t.c.foreground, 16, t.c.background),
    knob: "#ffffff",
    knobShadows: [
      { x: 0, y: 2, blur: 6, color: t.dark ? "#00000059" : "#00000026" },
      { x: 0, y: 1, blur: 1, color: t.dark ? "#00000033" : "#0000000f" },
    ] as Shadow[],
  }));
}

/** Stella's one switch: label, description and the iOS-style track, in one row; disabled only stops it. */
export function Switch({ id, checked, onCheckedChange, label, hideLabel, description, disabled = false }: SwitchProps) {
  const t = useTokens();
  const c = t.c;
  const toggle = disabled ? undefined : () => onCheckedChange?.(!checked);
  return (
    <row id={`${id}-row`} gap={8} align="center" opacity={disabled ? DISABLED_OPACITY : undefined}>
      {label && !hideLabel ? (
        <text {...LABEL_TEXT} color={c.foreground} onPress={toggle}>
          {label}
        </text>
      ) : null}
      {description ? (
        <text {...DESC_TEXT} color={c.mutedForeground} shrink>
          {description}
        </text>
      ) : null}
      <SwitchTrack id={id} label={label} checked={checked} disabled={disabled} onToggle={toggle} />
    </row>
  );
}

/** The switch itself, a 40×24 pill track with a sliding round knob, for a caller that lays out its own label. */
export function SwitchTrack({ id, label, checked, disabled = false, onToggle }: { id: string; label?: string; checked: boolean; disabled?: boolean; onToggle?: () => void }) {
  const t = useTokens();
  const l = switchLook(t);
  const toggle = disabled ? undefined : onToggle;
  return (
    <box
      id={id}
      role="switch"
      label={label}
      checked={checked}
      disabled={disabled}
      focusable={!disabled}
      keys={SWITCH_KEYS}
      onKey={toggle}
      focusRing={focusRingFor(t)}
      w={SWITCH_SIZE.w}
      h={SWITCH_SIZE.h}
      shrink={false}
      radius={radius.full}
      fill={checked ? l.on : l.off}
      hover={disabled || checked ? undefined : l.offHover}
      motion={TRACK_MOTION}
      onPress={toggle}
    >
      <box id={`${id}-thumb`} absolute={KNOB_ABS} w={KNOB} h={KNOB} radius={radius.full} fill={l.knob} shadows={l.knobShadows} x={checked ? TRAVEL : 0} motion={KNOB_MOTION} inert />
    </box>
  );
}
