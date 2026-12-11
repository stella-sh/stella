import { Surface } from "../looks/seams";
import type { SurfaceAbout, SurfaceSlot } from "../looks/types";
import type { ReactNode } from "react";
import { derive, fontSize, look, mix, mixOklch, radius, type Shadow, type Tokens, useTokens } from "../theme";
import type { FxLayer } from "../../host/rune-jsx/props";
import type { BoxProps } from "../rune";
import { chromeGlass } from "./chrome-glass";
import { Icon, Icons, type IconData } from "./icons";
import { MarkInk } from "./mark-ink";

/**
 * Stella's one text button: a full pill. `secondary` (quiet neutral fill) is the default; `primary`
 * (the interactive colour) is at most one per surface; `ghost` has no fill at rest; `danger` looks
 * like secondary until hover turns it red; `destructive` (solid red) is only the confirm button of a
 * confirmation dialog.
 */
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "destructive";
export type ButtonSize = "sm" | "md" | "lg";

export type ButtonProps = {
  id?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  /** Working: a spinner takes the leading icon's place (or the label's, keeping the width) and presses are ignored. */
  busy?: boolean;
  icon?: IconData;
  /** A mark drawn where the icon goes when it isn't a catalog icon (a brand's logo, an avatar), at the icon's size. */
  leading?: ReactNode;
  iconRight?: IconData;
  title?: string;
  label?: string;
  expanded?: boolean;
  selected?: boolean;
  w?: number | "full";
  /** The widest it grows; a longer label truncates. */
  maxW?: number;
  /** Take focus when it appears (a dialog's one action). */
  autoFocus?: boolean;
  /** Chrome over the window's drag area (the top bar): presses stay with the button. */
  noWindowDrag?: boolean;
  /** The look seam it is drawn through (default `button`), for a place a look restyles on its own (`topbar.button`). */
  slot?: SurfaceSlot;
  about?: SurfaceAbout;
  onPress?: () => void;
  onHover?: (inside: boolean) => void;
  children?: ReactNode;
};

/** Heights 28 / 32 / 36; text 13 / 13 / 14 at 600; icons 14 / 16 / 16. */
export const BUTTON_SIZES = {
  sm: { h: 28, px: 12, gap: 6, text: look(fontSize.base, 600, { em: -0.01 }), icon: 14 },
  md: { h: 32, px: 14, gap: 6, text: look(fontSize.base, 600, { em: -0.01 }), icon: 16 },
  lg: { h: 36, px: 16, gap: 8, text: look(fontSize.md, 600, { em: -0.01 }), icon: 16 },
} as const;

/** One variant's colours: `fill`/`hover`/`press` the pill, `text` its label and icons, `hoverText` the label while hovered. */
export type ButtonLook = { fill?: string; hover?: string; press?: string; text: string; hoverText?: string; shadows?: Shadow[]; pressScale?: number };

export const DISABLED_OPACITY = 0.45;

/**
 * A filled control (primary, destructive) while disabled in light mode: a neutral grey fill with grey
 * ink, since 45% of a saturated fill reads as pale blue or pink on white. The ink keeps at least 3:1
 * against that fill (a disabled control stays legible). Dark mode keeps the 45% look.
 */
export function disabledFilledLook(t: Tokens) {
  return derive(t, "kit-disabled-filled", (t) => ({ fill: mix(t.c.foreground, 8, t.c.card), text: mix(t.c.foreground, 56, t.c.card) }));
}

export function buttonLook(t: Tokens, variant: ButtonVariant): ButtonLook {
  return derive(t, `kit-button:${variant}`, (t) => {
    const c = t.c;
    switch (variant) {
      case "primary":
        return { fill: c.interactive, hover: mix(c.foreground, 10, c.interactive), press: mix(c.foreground, 16, c.interactive), text: c.interactiveForeground, pressScale: 0.98 };
      case "destructive":
        return { fill: c.destructive, hover: mix(c.foreground, 10, c.destructive), press: mix(c.foreground, 16, c.destructive), text: c.destructiveForeground, pressScale: 0.98 };
      case "ghost":
        return { hover: c.ghostHover, press: c.ghostPress, text: c.textBase, hoverText: c.textStrong };
      case "danger":
        return { fill: c.buttonSecondaryBase, hover: mixOklch(c.destructive, t.dark ? 16 : 10, c.buttonSecondaryBase), press: mixOklch(c.destructive, t.dark ? 22 : 15, c.buttonSecondaryBase), text: c.textStrong, hoverText: c.destructive, pressScale: 0.98 };
      default:
        return { fill: c.buttonSecondaryBase, hover: c.buttonSecondaryHover, press: mix(c.foreground, t.dark ? 18 : 13, c.card), text: c.textStrong, pressScale: 0.98 };
    }
  });
}

const MOTION_150 = { dur: 0.15 } as const;
export const focusRingFor = (t: Tokens) => derive(t, "focus-ring:2:2", (tk) => ({ width: 2, offset: 2, color: tk.c.ring }));

/** The working spinner a busy control shows in its icon's place. */
export function ButtonSpinner({ size, color }: { size: number; color: string }) {
  return <Icon icon={Icons.stella.LoaderCircle} size={size} color={color} spin={0.9} />;
}

export function Button({ id, variant = "secondary", size = "md", disabled = false, busy = false, icon, leading, iconRight, title, label, expanded, selected, w, maxW, autoFocus, noWindowDrag, slot = "button", about, onPress, onHover, children }: ButtonProps) {
  const t = useTokens();
  const s = BUTTON_SIZES[size];
  const filled = variant === "primary" || variant === "destructive";
  const greyed = disabled && filled && !t.dark;
  const l = greyed ? { ...buttonLook(t, variant), ...disabledFilledLook(t) } : buttonLook(t, variant);
  const inert = disabled || busy;
  const hasText = children != null && children !== false;
  return (
    <Surface slot={slot} as="row" variant={variant} about={about}
      noWindowDrag={noWindowDrag}
      onHover={onHover}
      id={id}
      role="button"
      label={label ?? (typeof children === "string" ? children : title)}
      title={title}
      expanded={expanded}
      selected={selected}
      focusable={!disabled}
      autoFocus={autoFocus || undefined}
      disabled={disabled}
      focusRing={focusRingFor(t)}
      h={s.h}
      minW={s.h}
      w={w}
      maxW={maxW}
      px={hasText ? s.px : 0}
      gap={s.gap}
      align="center"
      justify="center"
      shrink={false}
      radius={radius.full}
      fill={l.fill}
      hover={inert ? undefined : l.hover}
      press={inert ? undefined : l.press}
      hoverColor={inert ? undefined : l.hoverText}
      pressScale={inert ? undefined : l.pressScale}
      opacity={disabled && !greyed ? DISABLED_OPACITY : undefined}
      motion={MOTION_150}
      onPress={inert ? undefined : onPress}
    >
      {busy && (icon || leading || !hasText) ? <ButtonSpinner size={s.icon} color={l.text} /> : icon ? <Icon icon={icon} size={s.icon} color={l.text} /> : leading ? <MarkInk.Provider value={filled ? l.text : null}>{leading}</MarkInk.Provider> : null}
      {hasText ? (
        <text {...s.text} color={l.text} opacity={busy && !icon && !leading ? 0 : undefined} truncate nowrap shrink={maxW !== undefined} minW={maxW !== undefined ? 0 : undefined}>
          {children}
        </text>
      ) : null}
      {iconRight ? <Icon icon={iconRight} size={s.icon} color={l.text} opacity={busy && !icon && !leading ? 0 : undefined} /> : null}
      {busy && !icon && !leading && hasText ? (
        <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} center inert>
          <ButtonSpinner size={s.icon} color={l.text} />
        </box>
      ) : null}
    </Surface>
  );
}

/**
 * Stella's one icon button: a circle. `ghost` (default) is bare until hover; `subtle` rests on a faint
 * fill; `glass` is chrome floating over content (top bar, rails, stage headers); `primary` is the
 * accent fill, for send and play only. `xl` is for media (play) controls.
 */
export type IconButtonVariant = "ghost" | "subtle" | "glass" | "primary";
export type IconButtonSize = "sm" | "md" | "lg" | "xl";

export const ICON_BUTTON_SIZES = {
  sm: { d: 28, icon: 16 },
  md: { d: 28, icon: 16 },
  lg: { d: 32, icon: 18 },
  xl: { d: 44, icon: 20 },
} as const;

export type IconButtonProps = {
  id?: string;
  icon: IconData;
  /** Its name, shown as the tooltip and read by assistive tech. */
  label: string;
  variant?: IconButtonVariant;
  size?: IconButtonSize;
  /** `xl` only: a larger media control (44 and up). */
  diameter?: number;
  active?: boolean;
  disabled?: boolean;
  busy?: boolean;
  expanded?: boolean;
  /** The icon's colour, for a control whose state shows in it (a recording dot). */
  color?: string;
  /** A tooltip that says more than the label (a shortcut); the label otherwise. */
  title?: string;
  titleSide?: "top" | "bottom" | "left" | "right";
  /** A small dot at the top right in this colour (something new behind it). */
  dot?: string;
  /** Chrome over the window's drag area (the top bar): presses stay with the button. */
  noWindowDrag?: boolean;
  /** The look seam it is drawn through, for a place a look restyles (`composer.control`, `topbar.button`). */
  slot?: SurfaceSlot;
  slotVariant?: string;
  about?: SurfaceAbout;
  onPress?: () => void;
  onHover?: (inside: boolean) => void;
  onFocus?: (focused: boolean, keyboard: boolean) => void;
  onContextMenu?: BoxProps["onContextMenu"];
  /** Pointer drags on it (a press-and-hold control arms on the drag's start). */
  onDrag?: BoxProps["onDrag"];
};

type IconLook = { fill?: string; fx?: FxLayer; border?: string; shadows?: Shadow[]; hover?: string; press?: string; activeFill?: string; icon: string; hoverIcon?: string; activeIcon: string; pressScale?: number };

export function iconButtonLook(t: Tokens, variant: IconButtonVariant): IconLook {
  return derive(t, `kit-icon-button:${variant}`, (t) => {
    const c = t.c;
    switch (variant) {
      case "subtle":
        return { fill: c.buttonSecondaryBase, hover: c.buttonSecondaryHover, press: mix(c.foreground, t.dark ? 18 : 13, c.card), activeFill: c.buttonSecondaryHover, icon: c.textBase, hoverIcon: c.textStrong, activeIcon: c.textStrong, pressScale: 0.96 };
      case "glass": {
        const g = chromeGlass(t).controls;
        const hover = mixOklch(c.foreground, t.dark ? 8 : 5.5, "transparent");
        return { fill: g.fill, fx: g.fx, border: g.border, shadows: g.shadows, hover, press: mixOklch(c.foreground, t.dark ? 13 : 9.5, "transparent"), activeFill: mixOklch(c.foreground, t.dark ? 13 : 9.5, "transparent"), icon: c.textBase, hoverIcon: c.textStrong, activeIcon: c.textStrong, pressScale: 0.94 };
      }
      case "primary":
        return { fill: c.interactive, hover: mix(c.foreground, 10, c.interactive), press: mix(c.foreground, 16, c.interactive), activeFill: c.interactive, icon: c.interactiveForeground, activeIcon: c.interactiveForeground, pressScale: 0.94 };
      default:
        return { hover: c.ghostHover, press: c.ghostPress, activeFill: c.ghostHover, icon: c.textMuted, hoverIcon: c.textStrong, activeIcon: c.textStrong, pressScale: 0.94 };
    }
  });
}

export function IconButton({ id, icon, label, variant = "ghost", size = "md", diameter, active = false, disabled = false, busy = false, expanded, color, title, titleSide, dot, noWindowDrag, slot, slotVariant, about, onPress, onHover, onFocus, onContextMenu, onDrag }: IconButtonProps) {
  const t = useTokens();
  const s = ICON_BUTTON_SIZES[size];
  const d = size === "xl" && diameter ? Math.max(diameter, s.d) : s.d;
  const iconSize = size === "xl" && diameter ? Math.round(d * 0.45) : s.icon;
  const greyed = disabled && variant === "primary" && !t.dark;
  const grey = greyed ? disabledFilledLook(t) : null;
  const base = iconButtonLook(t, variant);
  const l = grey ? { ...base, fill: grey.fill, activeFill: grey.fill, icon: grey.text, activeIcon: grey.text } : base;
  const inert = disabled || busy;
  const tint = color ?? (active ? l.activeIcon : l.icon);
  const glass = variant === "glass" && l.fx;
  const dotSize = Math.max(6, Math.round(d * 0.2));
  // Drawn through a look seam only where one is named, so a look restyles that place's control.
  const Root = (slot ? Surface : "box") as typeof Surface;
  const seam = slot ? { slot, as: "box" as const, variant: slotVariant ?? variant, about } : ({} as { slot: SurfaceSlot });
  return (
    <Root
      {...seam}
      id={id}
      role="button"
      label={label}
      title={title ?? label}
      titleSide={titleSide}
      noWindowDrag={noWindowDrag}
      expanded={expanded}
      selected={active || undefined}
      focusable={!disabled}
      disabled={disabled}
      focusRing={focusRingFor(t)}
      w={d}
      h={d}
      center
      shrink={false}
      radius={radius.full}
      fx={glass ? l.fx : undefined}
      fill={active ? l.activeFill : glass ? undefined : l.fill}
      border={l.border}
      shadows={l.shadows}
      hover={inert ? undefined : l.hover}
      press={inert ? undefined : l.press}
      hoverColor={inert || color ? undefined : l.hoverIcon}
      pressScale={inert ? undefined : l.pressScale}
      opacity={disabled && !greyed && !glass ? DISABLED_OPACITY : undefined}
      motion={MOTION_150}
      onPress={inert ? undefined : onPress}
      onHover={onHover}
      onFocus={onFocus}
      onContextMenu={onContextMenu}
      onDrag={inert ? undefined : onDrag}
    >
      {busy ? <ButtonSpinner size={iconSize} color={tint} /> : <Icon icon={icon} size={iconSize} color={tint} opacity={disabled && glass ? DISABLED_OPACITY : undefined} />}
      {dot ? <box absolute={{ top: Math.round(d * 0.14), right: Math.round(d * 0.14) }} w={dotSize} h={dotSize} radius={radius.full} fill={dot} shadows={[{ spread: 1.5, color: t.c.background }]} inert /> : null}
    </Root>
  );
}

