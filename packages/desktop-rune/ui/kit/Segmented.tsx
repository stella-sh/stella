import { derive, fontSize, look, mix, radius, useTokens, type Tokens } from "../theme";
import { DISABLED_OPACITY, focusRingFor } from "./Button";
import { Icon, type IconData } from "./icons";

export type SegmentedItem<T extends string = string> = { value: T; label: string; icon?: IconData; disabled?: boolean; title?: string };
export type SegmentedSize = "sm" | "md";

export type SegmentedProps<T extends string = string> = {
  id: string;
  value: T;
  onValueChange?: (value: T) => void;
  items: ReadonlyArray<SegmentedItem<T>>;
  size?: SegmentedSize;
  /** What the control picks, for assistive tech. */
  label?: string;
  /** `full` stretches the track and shares its width evenly between the segments. */
  w?: number | "full";
  disabled?: boolean;
  /** `tablist` when the segments switch views (tabs); `radiogroup` (default) when they pick a value. */
  role?: "radiogroup" | "tablist";
};

const SIZES = {
  sm: { h: 24, px: 10, text: look(fontSize.sm, 600, { em: -0.005 }), icon: 14 },
  md: { h: 28, px: 12, text: look(fontSize.base, 600, { em: -0.01 }), icon: 14 },
} as const;
const INSET = 2;
const THUMB_MOTION = { dur: 0.3, bounce: 0.14 } as const;
const MOTION_120 = { dur: 0.12 } as const;
const FILL_ABS = { left: 0, right: 0, top: 0, bottom: 0 } as const;

function segmentedLook(t: Tokens) {
  return derive(t, "kit-segmented", (t) => {
    const c = t.c;
    return {
      track: c.surfaceInset,
      thumb: t.dark ? mix(c.foreground, 14, c.card) : c.card,
      thumbShadows: t.shadow.sm,
      hover: mix(c.foreground, t.dark ? 6 : 4, "transparent"),
      text: c.textWeak,
      hoverText: c.textBase,
      selectedText: c.textStrong,
    };
  });
}

/**
 * Stella's one segmented control: a grey track with the chosen segment on a raised thumb that slides
 * between them. For a few words picked in place (System / On / Off, Apps | Views); arrow keys move.
 */
export function Segmented<T extends string = string>({ id, value, onValueChange, items, size = "md", label, w, disabled = false, role = "radiogroup" }: SegmentedProps<T>) {
  const t = useTokens();
  const s = SIZES[size];
  const l = segmentedLook(t);
  const inner = s.h - INSET * 2;
  const stretch = w !== undefined;
  return (
    <row id={id} role={role} label={label} focusGroup h={s.h} w={w ?? "fit"} pad={INSET} gap={0} align="center" shrink={false} radius={radius.full} fill={l.track}>
      {items.map((it) => {
        const on = it.value === value;
        const off = disabled || !!it.disabled;
        return (
          <row
            key={it.value}
            id={`${id}-${it.value}`}
            role={role === "tablist" ? "tab" : "radio"}
            label={it.label}
            title={it.title}
            checked={role === "tablist" ? undefined : on}
            selected={role === "tablist" ? on : undefined}
            disabled={off}
            focusable={!off}
            focusRing={focusRingFor(t)}
            h={inner}
            px={s.px}
            gap={6}
            grow={stretch ? 1 : undefined}
            basis={stretch ? 0 : undefined}
            align="center"
            justify="center"
            radius={radius.full}
            hoverGroup
            hoverColor={off || on ? undefined : l.hoverText}
            opacity={off ? DISABLED_OPACITY : undefined}
            onPress={off || on ? undefined : () => onValueChange?.(it.value)}
          >
            {on ? (
              <box key="thumb" absolute={FILL_ABS} radius={radius.full} fill={l.thumb} shadows={l.thumbShadows} matched={`${id}-thumb`} matchedInPlace motion={THUMB_MOTION} inert />
            ) : (
              <box key="hover" absolute={FILL_ABS} radius={radius.full} fill={off ? undefined : l.hover} hoverOpacity={[0, 1]} motion={MOTION_120} inert />
            )}
            {it.icon ? <Icon icon={it.icon} size={s.icon} color={on ? l.selectedText : l.text} /> : null}
            <text {...s.text} color={on ? l.selectedText : l.text} nowrap motion={MOTION_120}>
              {it.label}
            </text>
          </row>
        );
      })}
    </row>
  );
}