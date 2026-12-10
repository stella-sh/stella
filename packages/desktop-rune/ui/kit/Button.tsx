import { Surface } from "../looks/seams";
import type { ReactNode } from "react";
import { derive, font, fontSize, look, mix, radius, type Tokens, useTokens } from "../theme";
import { Icon, type IconData } from "./icons";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "destructive";
export type ButtonSize = "small" | "normal" | "large" | "sm" | "md" | "lg";

export type ButtonProps = {
  id?: string;
  /** Working: pressing does nothing and it reads dimmed (master's shows a spinner). */
  busy?: boolean;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  icon?: IconData;
  iconRight?: IconData;
  title?: string;
  label?: string;
  w?: number | "full";
  onPress?: () => void;
  children?: ReactNode;
};

const SIZES = {
  small: { h: 22, px: 8, gap: 4, text: look(fontSize.sm, font.emphasisWeight), icon: 12 },
  normal: { h: 24, px: 6, gap: 6, text: look(fontSize.sm, font.emphasisWeight), icon: 14 },
  large: { h: 32, px: 12, gap: 8, text: look(fontSize.md, font.emphasisWeight), icon: 16 },
  // master's names (its kit was redesigned; Stella Messages is written against it)
  sm: { h: 28, px: 12, gap: 6, text: look(fontSize.base, 600, { em: -0.01 }), icon: 14 },
  md: { h: 32, px: 14, gap: 6, text: look(fontSize.base, 600, { em: -0.01 }), icon: 16 },
  lg: { h: 36, px: 16, gap: 8, text: look(fontSize.md, 600, { em: -0.01 }), icon: 16 },
} as const;

type Look = { fill?: string; hover?: string; press?: string; border?: string; text: string; opacity?: number; shadows?: Tokens["shadow"]["sm"]; pressScale?: number };

function looks(t: Tokens, variant: ButtonVariant, disabled: boolean): Look {
  const c = t.c;
  switch (variant) {
    case "primary":
      return disabled
        ? { fill: c.primary, border: c.border, text: c.primaryForeground, opacity: 0.5 }
        : { fill: c.primary, hover: c.primaryHover, press: c.primaryPress, border: c.border, text: c.primaryForeground };
    case "destructive":
      return disabled
        ? { fill: c.destructive, text: c.destructiveForeground, opacity: 0.5 }
        : { fill: c.destructive, hover: mix(c.foreground, 10, c.destructive), press: mix(c.foreground, 16, c.destructive), text: c.destructiveForeground, pressScale: 0.98 };
    case "danger":
      return disabled
        ? { fill: c.muted, text: c.mutedForeground, shadows: t.shadow.xsBorder }
        : { fill: c.buttonSecondaryBase, hover: mix(c.destructive, t.dark ? 16 : 10, c.buttonSecondaryBase), press: mix(c.destructive, t.dark ? 22 : 15, c.buttonSecondaryBase), text: c.destructive, shadows: t.shadow.xsBorder, pressScale: 0.98 };
    case "ghost":
      return disabled
        ? { text: c.mutedForeground, opacity: 0.7 }
        : { hover: c.ghostHover, press: c.ghostPress, text: c.foreground };
    default:
      return disabled
        ? { fill: c.muted, text: c.mutedForeground, shadows: t.shadow.xsBorder }
        : { fill: c.buttonSecondaryBase, hover: c.buttonSecondaryHover, press: c.buttonSecondaryBase, text: c.secondaryForeground, shadows: t.shadow.xsBorder, pressScale: 0.99 };
  }
}

const MOTION_150 = { dur: 0.15 } as const;
const PILL_TEXT_LG = look(fontSize.sm, 500, { em: 0 });
const PILL_TEXT_SM = look(fontSize.xs, 500, { em: 0 });
export const DISABLED_OPACITY = 0.5;
export const focusRingFor = (t: Tokens) => derive(t, "focus-ring:2:2", (tk) => ({ width: 2, offset: 2, color: tk.c.ring }));

/** desktop-ui's `Button` (`[data-component="button"]`): primary, secondary (default) and ghost; small, normal, large. */
export function Button({ id, variant = "secondary", size = "normal", disabled: disabledProp = false, busy = false, icon, iconRight, title, label, w, onPress, children }: ButtonProps) {
  const disabled = disabledProp || busy;
  const t = useTokens();
  const s = SIZES[size];
  const l = derive(t, `button:${variant}:${disabled}`, (t) => looks(t, variant, disabled));
  return (
    <Surface slot="button" as="row" variant={variant}
      id={id}
      role="button"
      label={label ?? (typeof children === "string" ? children : title)}
      title={title}
      focusable={!disabled}
      disabled={disabled}
      focusRing={focusRingFor(t)}
      h={s.h}
      w={w}
      px={s.px + 1}
      gap={s.gap}
      align="center"
      justify="center"
      radius={radius.md}
      fill={l.fill}
      hover={l.hover}
      press={l.press}
      border={l.border}
      shadows={l.shadows}
      pressScale={l.pressScale}
      opacity={l.opacity}
      motion={MOTION_150}
      onPress={disabled ? undefined : onPress}
    >
      {icon ? <Icon icon={icon} size={s.icon} color={l.text} /> : null}
      {children != null ? (
        <text {...s.text} color={l.text} truncate>
          {children}
        </text>
      ) : null}
      {iconRight ? <Icon icon={iconRight} size={s.icon} color={l.text} /> : null}
    </Surface>
  );
}

export type IconButtonProps = {
  id?: string;
  icon: IconData;
  label: string;
  /** Points, or master's named sizes (sm/md 28, lg 32, xl `diameter`). */
  size?: number | "sm" | "md" | "lg" | "xl";
  diameter?: number;
  variant?: "ghost" | "primary" | "secondary";
  title?: string;
  titleSide?: string;
  expanded?: boolean;
  iconSize?: number;
  round?: boolean;
  active?: boolean;
  disabled?: boolean;
  color?: string;
  onPress?: () => void;
};

/** The square ghost icon button desktop-ui repeats across surfaces (dialog close, toolbars): muted, foreground on hover. */
export function IconButton({ id, icon, label, size: sizeIn = 24, diameter, variant = "ghost", iconSize: iconSizeIn, round: roundIn = false, active = false, disabled = false, color: colorIn, onPress }: IconButtonProps) {
  const named = typeof sizeIn === "string";
  const size = typeof sizeIn === "number" ? sizeIn : sizeIn === "xl" ? Math.max(diameter ?? 36, 36) : sizeIn === "lg" ? 32 : 28;
  const iconSize = iconSizeIn ?? (named ? (sizeIn === "xl" ? Math.round(size * 0.45) : sizeIn === "lg" ? 18 : 16) : 16);
  const round = roundIn || named;
  const t = useTokens();
  const c = t.c;
  const primary = variant === "primary";
  const color = colorIn ?? (primary ? c.primaryForeground : undefined);
  return (
    <box
      id={id}
      role="button"
      label={label}
      title={label}
      focusable={!disabled}
      disabled={disabled}
      focusRing={focusRingFor(t)}
      w={size}
      h={size}
      center
      radius={round ? size / 2 : radius.sm}
      fill={primary ? c.primary : variant === "secondary" ? c.buttonSecondaryBase : active ? c.ghostHover : undefined}
      hover={disabled ? undefined : primary ? c.primaryHover : c.ghostHover}
      press={disabled ? undefined : primary ? c.primaryPress : c.ghostPress}
      hoverColor={disabled ? undefined : c.foreground}
      opacity={disabled ? 0.5 : undefined}
      onPress={disabled ? undefined : onPress}
    >
      <Icon icon={icon} size={iconSize} color={color ?? (active ? c.foreground : c.mutedForeground)} />
    </box>
  );
}

export type PillProps = {
  id?: string;
  large?: boolean;
  active?: boolean;
  tone?: "default" | "primary" | "danger";
  disabled?: boolean;
  icon?: IconData;
  gap?: number;
  textColor?: string;
  iconColor?: string;
  title?: string;
  onPress?: () => void;
  children?: ReactNode;
};

/** desktop-ui's `.pill-btn` (and `--lg`, `--active`, `--primary`, `--danger`). */
export function Pill({ id, large = false, active = false, tone = "default", disabled = false, icon, gap = 0, textColor, iconColor, title, onPress, children }: PillProps) {
  const t = useTokens();
  const c = t.c;
  const p = derive(t, `pill:${tone}:${active}`, () => {
    if (active) return { fill: c.selectFill, border: c.selectBorder, text: c.selectText, hover: c.selectFill, hoverText: c.selectText, press: c.selectFill, hoverBorder: c.selectBorder };
    if (tone === "primary") {
      const h = mix(c.foreground, 10, c.interactive);
      return { fill: c.interactive, border: c.interactive, text: c.interactiveForeground, hover: h, hoverText: c.interactiveForeground, press: mix(c.foreground, 16, c.interactive), hoverBorder: h };
    }
    if (tone === "danger") return { border: c.border, text: c.textWeak, hover: mix(c.destructive, 8, "transparent"), hoverText: c.destructive, press: c.ghostPress, hoverBorder: c.destructive };
    return { border: c.border, text: c.textWeak, hover: c.ghostHover, hoverText: c.textBase, press: c.ghostPress, hoverBorder: c.border };
  });
  const text = large ? PILL_TEXT_LG : PILL_TEXT_SM;
  return (
    <Surface slot="pill" as="row" variant={active ? "active" : tone}
      id={id}
      role="button"
      title={title}
      focusable={!disabled}
      disabled={disabled}
      selected={active}
      focusRing={focusRingFor(t)}
      minH={large ? 32 : 24}
      px={(large ? 16 : 12) + 1}
      py={(large ? 6 : 5) + 1}
      gap={gap}
      align="center"
      justify="center"
      radius={radius.full}
      fill={p.fill}
      border={p.border}
      hover={disabled ? undefined : p.hover}
      press={disabled ? undefined : p.press}
      hoverBorder={disabled ? undefined : p.hoverBorder}
      hoverColor={disabled ? undefined : p.hoverText}
      opacity={disabled ? 0.45 : undefined}
      motion={MOTION_150}
      onPress={disabled ? undefined : onPress}
    >
      {icon ? <Icon icon={icon} size={14} color={iconColor ?? p.text} /> : null}
      {children != null ? (
        <text {...text} color={textColor ?? p.text}>
          {children}
        </text>
      ) : null}
    </Surface>
  );
}
