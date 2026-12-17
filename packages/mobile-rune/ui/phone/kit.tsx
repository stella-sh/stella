/// <reference path="../../js/natives.d.ts" />
import { useEffect, useState, type ReactNode } from "react";
import type { InputProps } from "../../../desktop-rune/host/rune-jsx/props";
import { Icon, type IconData } from "../../../desktop-rune/ui/kit";
import { alpha, derive, font, fontSize, look, mix, radius, readableFill, readablePlaceholder, useTokens, type TextLook, type Tokens } from "../../../desktop-rune/ui/theme";
import { chromeGlass, GlassSheen } from "../../../desktop-rune/ui/shell/glass";
import { glyph } from "./icons";
import { phoneMenu, usePhoneMenuSource } from "./ask";
import { keyboardInset, type PhoneInsets } from "./insets";

// The phone's one kit: its colours (the theme's tokens under packages/mobile's names), its text
// styles, and every shared part its drawers, pages, sheets and onboarding are built from. Buttons
// are pills: PrimaryButton (50 tall, full width) and Button (compact, in cards and rows). One
// Segmented (short mode switches), one WordPicker (words with a dot: filters, Thinking), one boxed
// Field (a rounded rectangle, never a pill), one back control (BackButton, a round glass ‹) and one
// close (CloseButton, ×).

// ── Colours ─────────────────────────────────────────────────────────────────────────────────────

/** packages/mobile's `Colors`, from the same theme tokens. */
export type RnColors = {
  background: string;
  text: string;
  textMuted: string;
  textWeaker: string;
  textInteractive: string;
  border: string;
  borderStrong: string;
  accent: string;
  accentForeground: string;
  danger: string;
  ok: string;
  warning: string;
  surface: string;
  surfaceInset: string;
  /** A quiet fill over the page: the bottom bar's pill, a highlighted row, a secondary button. */
  pill: string;
  dark: boolean;
};

export function rnColors(t: Tokens): RnColors {
  return derive(t, "rn-colors", (t) => ({
    background: t.c.background,
    text: t.c.textStrong,
    textMuted: t.c.textWeak,
    textWeaker: t.c.textWeaker,
    textInteractive: t.c.textInteractive,
    border: t.c.border,
    borderStrong: t.c.borderStrong,
    accent: t.c.primary,
    accentForeground: t.c.primaryForeground,
    danger: t.c.destructive,
    ok: t.c.success,
    warning: t.c.warning,
    surface: t.c.overlaySurface,
    surfaceInset: t.c.surfaceInset,
    pill: alpha(t.c.textStrong, t.dark ? 0.12 : 0.07),
    dark: t.dark,
  }));
}

export const useRn = (): RnColors => rnColors(useTokens());

// ── Text ────────────────────────────────────────────────────────────────────────────────────────

/** A phone text style: Manrope at `size` (from the theme's fontSize scale) and `weight`, its letter spacing in points, its line height in points (else the font's own). */
export function rt(size: number, weight: number, spacing = 0, lineHeight?: number, family?: string): TextLook {
  return look(size, weight, { em: spacing / size, lh: (lineHeight ?? size * 1.366) / size, ...(family ? { family } : {}) });
}

/** The drawers' and pages' inset from the screen's sides (KIT.gutter). */
export const GUTTER = 24;
/** The drawers' title row: 18 pt under the status bar, 44 pt tall (SIDEBAR_BRAND_TOP / ROW). */
export const BRAND_TOP = 18;
export const BRAND_ROW = 44;

/** Every row's label (Account, Apps, chat settings): one size. */
const ROW_LABEL = rt(fontSize["2xl"], 600, -0.4);

export const TEXT = {
  /** The drawers' and their pages' titles ("Account", "Chat settings", "Appearance"): Mona Sans. */
  drawerTitle: rt(fontSize["4xl"], 600, -0.8, 38, font.display),
  pageTitle: rt(fontSize["4xl"], 600, -0.8, 38, font.display),
  sectionLabel: rt(fontSize.lg, 600),
  rowLabel: ROW_LABEL,
  navLabel: ROW_LABEL,
  navMeta: rt(fontSize.lg, 600, -0.2),
  toggleLabel: ROW_LABEL,
  rowSub: rt(fontSize.base, 500, 0, 18),
  hint: rt(fontSize.md, 500, 0, 20),
  note: rt(fontSize.md, 500, 0, 20),
  switcherTitle: rt(fontSize["3xl"], 700, -0.8, 30),
  switcherDetail: rt(fontSize.md, 600),
  choiceLabel: rt(fontSize.xl, 600, -0.3),
  choiceDetail: rt(fontSize.base, 500),
  textAction: rt(fontSize.lg, 600),
  identityPrimary: rt(fontSize.xl, 600, -0.3),
  identitySecondary: rt(fontSize.md, 500),
  monogram: rt(fontSize.lg, 700, -0.2),
  listSection: rt(fontSize.lg, 600),
  listTitle: rt(fontSize.xl, 600, -0.3, 23),
  listDetail: rt(fontSize.md, 500, 0, 20),
  listTrailing: rt(fontSize.lg, 600, -0.2),
  emptyMessage: rt(fontSize.xl, 500, -0.35, 23),
  topTitle: rt(fontSize["2xl"], 700, -0.6),
  stateTitle: ROW_LABEL,
  swatchName: rt(fontSize.sm, 600, -0.1),
  stepperValue: rt(fontSize.lg, 600),
  /** A small sans caps label over a group ("APPEARANCE", "OR USE EMAIL"). */
  capsLabel: rt(fontSize.xs, 600, 0.6),
} as const;

/** Tabular figures, for amounts and counts that change in place. */
export const TNUM = "'tnum' 1";

/** packages/mobile's pressed rows: dimmed and a touch smaller. */
export const PRESS = { pressScale: 0.985 } as const;

/** Apple's logo for "Continue with Apple" (inherits the label's colour). */
export const APPLE_LOGO: IconData = {
  name: "auth/apple-logo",
  view: 24,
  body: '<path fill="currentColor" d="M16.37 12.6c-.03-2.6 2.12-3.85 2.22-3.91-1.21-1.77-3.09-2.01-3.76-2.04-1.6-.16-3.12.94-3.93.94-.81 0-2.06-.92-3.39-.89-1.74.03-3.35 1.01-4.25 2.57-1.81 3.14-.46 7.8 1.3 10.35.86 1.25 1.89 2.65 3.24 2.6 1.3-.05 1.79-.84 3.36-.84 1.57 0 2.01.84 3.38.81 1.4-.02 2.29-1.27 3.14-2.53.99-1.45 1.4-2.86 1.42-2.93-.03-.01-2.72-1.04-2.73-4.13ZM13.79 4.97c.72-.87 1.2-2.07 1.07-3.27-1.03.04-2.28.69-3.02 1.55-.66.77-1.24 2-1.09 3.18 1.15.09 2.32-.58 3.04-1.46Z"/>',
};

/** Every disabled control: the same look at 45 %. */
export const DISABLED = 0.45;

// ── Haptics ─────────────────────────────────────────────────────────────────────────────────────

export type HapticKind = "light" | "medium" | "selection" | "success" | "error";
export const haptic = (kind: HapticKind): void => __native.post(JSON.stringify({ cmd: "haptic", kind }));
export const tapLight = (): void => haptic("light");
export const notifySuccess = (): void => haptic("success");
export const notifyError = (): void => haptic("error");

export const errorText = (error: unknown, fallback = "Something went wrong."): string =>
  error instanceof Error && error.message ? error.message : typeof error === "string" && error ? error : fallback;

// ── Small pieces ────────────────────────────────────────────────────────────────────────────────

/** iOS's small UIActivityIndicatorView. */
export function Spinner({ color, size = 20 }: { color: string; size?: number }) {
  return <Icon icon={glyph("activity")} size={size} color={color} spin={1} />;
}

/** A quiet paragraph, red for a problem. */
export function Note({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "danger" }) {
  const c = useRn();
  return (
    <text {...TEXT.note} color={tone === "danger" ? c.danger : c.textMuted}>
      {children}
    </text>
  );
}

export function SectionLabel({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  const c = useRn();
  return (
    <row align="center" justify="between" gap={10} minH={20} mb={4}>
      <text role="heading" {...TEXT.sectionLabel} color={c.textMuted}>
        {children}
      </text>
      {trailing}
    </row>
  );
}

/** A small sans caps label over a group of controls ("APPEARANCE", "OR USE EMAIL"). */
export function CapsLabel({ children, color }: { children: string; color?: string }) {
  const c = useRn();
  return (
    <text {...TEXT.capsLabel} textCase="upper" color={color ?? c.textMuted} maxLines={1}>
      {children}
    </text>
  );
}

export function Hairline({ space = 22 }: { space?: number }) {
  const c = useRn();
  return <box w="full" h={0.5} my={space} fill={c.border} opacity={0.8} />;
}

/** A usage bar's empty part. Its filled part is the text's colour, whatever is left. */
export const trackFill = (c: RnColors) => alpha(c.text, c.dark ? 0.14 : 0.09);

export function Dot({ size = 8 }: { size?: number }) {
  const c = useRn();
  return <box w={size} h={size} radius={radius.full} fill={c.accent} shrink={false} />;
}

// ── Buttons ─────────────────────────────────────────────────────────────────────────────────────

/** `apple`: Sign in with Apple's own button, black (white in dark), Apple's rule and the only one. */
/** "Continue with Apple": Apple's own colours, black (white in dark mode). The only non-token colours in the phone's buttons. */
export const appleColors = (dark: boolean) => (dark ? { fill: "#ffffff", press: "#e6e6e6", text: "#000000" } : { fill: "#000000", press: "#222222", text: "#ffffff" });

export type ButtonVariant = "primary" | "secondary" | "ghost" | "apple";
export type ButtonSize = "sm" | "md" | "lg";

const BUTTON_SIZES = {
  /** In a row or a list item. */
  sm: { h: 34, px: 14, gap: 6, icon: 14, text: rt(fontSize.md, 600, -0.1) },
  /** In a card. */
  md: { h: 44, px: 18, gap: 7, icon: 15, text: rt(fontSize.lg, 600, -0.2) },
  /** A page's or sheet's main action (PrimaryButton). */
  lg: { h: 50, px: 22, gap: 8, icon: 17, text: rt(fontSize.xl, 600, -0.2) },
} as const;

/**
 * A primary action that can't be taken yet: a neutral grey pill with grey ink, not the blue washed
 * out (which reads as a lighter blue button). The composers' send circles use it too. The ink keeps
 * at least 3:1 against the grey it sits on (light: #7d7d7d over #ededed, 3.5:1; dark stays above 3:1 even over a raised dark surface).
 */
export function disabledPrimary(t: Tokens) {
  return derive(t, "rn-disabled-primary", (t) => ({ fill: alpha(t.c.textStrong, t.dark ? 0.12 : 0.08), text: alpha(t.c.textStrong, t.dark ? 0.48 : 0.54) }));
}

function buttonColors(t: Tokens, variant: ButtonVariant, disabled = false) {
  const c = rnColors(t);
  if (variant === "primary" && disabled) {
    const d = disabledPrimary(t);
    return { fill: d.fill, press: undefined, text: d.text };
  }
  if (variant === "primary") {
    // The theme's accent, deepened just enough that its label reads (4.5:1): the default blue
    // #0a84ff takes white at only 3.6:1.
    const fill = derive(t, "rn-primary-fill", (t) => readableFill(rnColors(t).accent, rnColors(t).accentForeground));
    return { fill, press: mix(fill, 86, t.dark ? "#ffffff" : "#000000"), text: c.accentForeground };
  }
  if (variant === "apple") return appleColors(t.dark);
  if (variant === "secondary") return { fill: c.pill, press: alpha(c.text, t.dark ? 0.18 : 0.12), text: c.text };
  return { fill: undefined, press: c.pill, text: c.text };
}

/**
 * The phone's button: a pill. `primary` is the screen's one blue action, `secondary` a quiet grey
 * pill beside or under it, `ghost` text on nothing until pressed. Disabled is the same look at 45 %
 * (a disabled primary is a neutral grey pill instead: see disabledPrimary);
 * busy swaps the label's icon (or the label, without one) for a spinner, holding the width.
 */
export function Button({
  id,
  label,
  onPress,
  variant = "secondary",
  size = "md",
  icon,
  busy = false,
  disabled = false,
  grow = false,
  w,
  color,
  accessibilityLabel,
  selfAlign,
}: {
  id?: string;
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconData;
  busy?: boolean;
  disabled?: boolean;
  grow?: boolean;
  w?: "full";
  /** The label's colour when it isn't the variant's own (a red Delete in a confirmation). */
  color?: string;
  accessibilityLabel?: string;
  /** "start" for a lone button in a column (columns stretch their children). */
  selfAlign?: "start" | "center" | "end";
}) {
  const t = useTokens();
  const s = BUTTON_SIZES[size];
  const k = buttonColors(t, variant, disabled);
  const greyPrimary = variant === "primary" && disabled;
  const ink = greyPrimary ? k.text : (color ?? k.text);
  const off = disabled || busy;
  return (
    <row
      id={id}
      role="button"
      label={accessibilityLabel ?? label}
      focusable={!off}
      disabled={off}
      w={w}
      selfAlign={selfAlign}
      grow={grow ? 1 : undefined}
      minW={0}
      h={s.h}
      px={s.px}
      gap={s.gap}
      align="center"
      justify="center"
      shrink={false}
      radius={radius.full}
      fill={k.fill}
      pressFill={off ? undefined : k.press}
      opacity={disabled && !greyPrimary ? DISABLED : 1}
      pressScale={0.97}
      onPress={off ? undefined : onPress}
    >
      {busy && !icon ? (
        <Spinner color={ink} size={s.icon + 3} />
      ) : (
        <>
          {busy ? <Spinner color={ink} size={s.icon} /> : icon ? <Icon icon={icon} size={s.icon} color={ink} /> : null}
          <text {...s.text} color={ink} maxLines={1} textAlign="center">
            {label}
          </text>
        </>
      )}
    </row>
  );
}

/** A page's or sheet's main action: a full-width pill, 50 tall. `secondary` for the quiet one under it. */
export function PrimaryButton({ id, label, onPress, busy = false, disabled = false, variant = "primary", icon }: { id?: string; label: string; onPress: () => void; busy?: boolean; disabled?: boolean; variant?: "primary" | "secondary" | "ghost"; icon?: IconData }) {
  return <Button id={id} label={label} onPress={onPress} busy={busy} disabled={disabled} variant={variant} size="lg" w="full" icon={icon} />;
}

/** A row's or page's quiet action: plain words, no pill, with a finger's room around them. */
export function RowAction({ id, label, accessibilityLabel, icon, tone = "strong", busy = false, disabled = false, onPress }: { id?: string; label: string; accessibilityLabel?: string; icon?: IconData; tone?: "strong" | "muted"; busy?: boolean; disabled?: boolean; onPress: () => void }) {
  const c = useRn();
  const color = tone === "muted" ? c.textMuted : c.text;
  const off = disabled || busy;
  return (
    <row id={id} role="button" label={accessibilityLabel ?? label} focusable={!off} disabled={off} selfAlign="center" h={40} gap={5} align="center" shrink={false} opacity={off ? DISABLED : 1} pressScale={0.97} onPress={off ? undefined : onPress}>
      <text {...TEXT.textAction} color={color} maxLines={1}>
        {label}
      </text>
      {icon ? <Icon icon={icon} size={13} color={color} /> : null}
    </row>
  );
}

/** A short coloured action inside prose (a "Try again" in a sentence). Never a row's or page's action: those are Buttons. */
export function TextAction({ label, onPress, tone = "interactive", icon, disabled = false }: { label: string; onPress: () => void; tone?: "interactive" | "muted" | "danger"; icon?: IconData; disabled?: boolean }) {
  const c = useRn();
  const color = tone === "danger" ? c.danger : tone === "muted" ? c.textMuted : c.textInteractive;
  return (
    <row role="button" label={label} focusable={!disabled} disabled={disabled} selfAlign="start" minH={32} align="center" gap={5} opacity={disabled ? DISABLED : 1} pressScale={0.97} onPress={disabled ? undefined : onPress}>
      <text {...TEXT.textAction} color={color}>
        {label}
      </text>
      {icon ? <Icon icon={icon} size={13} color={color} /> : null}
    </row>
  );
}

/** A control that can be turned off (dimmed and inert). */
export function Dimmed({ off, children }: { off: boolean; children: ReactNode }) {
  return (
    <box selfAlign="start" opacity={off ? DISABLED : 1} inert={off}>
      {children}
    </box>
  );
}

// ── Glass circles: back and close ──────────────────────────────────────────────────────────────

/**
 * The phone's round glass controls: chromeGlass's, with the dark rim at native iOS 26 glass's
 * strength over a dark page: a ~1 pt sliver lit to about +33/255 at the top-left and bottom-right
 * grazing corners, fading out toward top-right and bottom-left (measured on `.glassEffect()` over
 * black). The desktop's lit rim is brighter than that; R7's 0.07 hid it altogether.
 */
const PHONE_DARK_RIM = 0.75;

export function phoneGlass(t: Tokens) {
  return derive(t, "rn-phone-glass", (t) => {
    const m = chromeGlass(t).controls;
    const glass = m.fx && "glass" in m.fx ? m.fx.glass : undefined;
    return { ...m, fx: glass && t.dark ? { ...m.fx, glass: { ...glass, rim: PHONE_DARK_RIM } } : m.fx };
  });
}

/** packages/mobile's GlassIconButton: a 44 pt round glass button. */
export function GlassCircle({ id, icon, label, onPress, iconSize = 19, opacity, children }: { id: string; icon?: IconData; label: string; onPress: () => void; iconSize?: number; opacity?: number; children?: ReactNode }) {
  const t = useTokens();
  const m = phoneGlass(t);
  return (
    <box id={id} role="button" label={label} focusable w={44} h={44} radius={radius.full} center shrink={false} fx={m.fx} fill={m.fill} border={m.border} pressScale={0.92} opacity={opacity} onPress={onPress}>
      <GlassSheen radius={22} />
      {icon ? <Icon icon={icon} size={iconSize} color={t.c.textStrong} /> : null}
      {children}
    </box>
  );
}

/** The phone's one back control: a round glass ‹. */
export function BackButton({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  return <GlassCircle id={id} icon={glyph("chevron-left")} iconSize={20} label={label} onPress={onPress} />;
}

/** The phone's one close control for sheets and covers: a round glass ×. */
export function CloseButton({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  return <GlassCircle id={id} icon={glyph("xmark")} iconSize={18} label={label} onPress={onPress} />;
}

// ── Segmented ───────────────────────────────────────────────────────────────────────────────────

export type SegmentedOption<T extends string> = { value: T; label: string };

const SEGMENTED_SIZES = {
  sm: { h: 32, text: rt(fontSize.base, 600, -0.1) },
  md: { h: 38, text: rt(fontSize.lg, 600, -0.2) },
} as const;

function segmentedLook(t: Tokens) {
  return derive(t, "rn-segmented", (t) => ({
    track: t.c.surfaceInset,
    thumb: t.dark ? mix(t.c.foreground, 14, t.c.card) : t.c.card,
    shadows: t.shadow.sm,
    text: t.c.textWeak,
    selected: t.c.textStrong,
  }));
}

/**
 * The phone's one segmented control (the desktop's Segmented at phone sizes): a grey track and the
 * chosen segment on a raised thumb that slides between them. `w="full"` shares the width evenly.
 * Disabled keeps its track and thumb and dims only the words.
 */
export function Segmented<T extends string>({
  id,
  label,
  options,
  value,
  onChange,
  disabled = false,
  size = "md",
  w = "full",
  role = "radiogroup",
}: {
  id: string;
  label: string;
  options: readonly SegmentedOption<T>[];
  value: T | null;
  onChange: (next: T) => void;
  disabled?: boolean;
  size?: "sm" | "md";
  w?: "full" | "fit";
  /** `tablist` when the segments switch what's shown below (tabs); `radiogroup` when they pick a value. */
  role?: "radiogroup" | "tablist";
}) {
  const t = useTokens();
  const s = SEGMENTED_SIZES[size];
  const l = segmentedLook(t);
  const stretch = w === "full";
  return (
    <row id={id} role={role} label={label} w={stretch ? "full" : undefined} selfAlign={stretch ? undefined : "start"} h={s.h} pad={2} gap={0} align="center" shrink={false} radius={radius.full} fill={l.track}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <box
            key={o.value}
            id={`${id}-${o.value}`}
            role={role === "tablist" ? "tab" : "radio"}
            label={o.label}
            selected={on}
            focusable={!disabled}
            disabled={disabled}
            grow={stretch ? 1 : undefined}
            basis={stretch ? 0 : undefined}
            px={stretch ? 4 : 14}
            h="full"
            center
            onPress={disabled || on ? undefined : () => onChange(o.value)}
          >
            {on ? <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius.full} fill={l.thumb} shadows={disabled ? undefined : l.shadows} matched={`${id}-thumb`} matchedInPlace motion={{ dur: 0.3, bounce: 0.14 }} inert /> : null}
            {/* Disabled: the words in the weaker grey at full strength (not dimmed again on top), so the setting still reads. */}
            <text {...s.text} color={disabled ? l.text : on ? l.selected : l.text} maxLines={1}>
              {o.label}
            </text>
          </box>
        );
      })}
    </row>
  );
}

// ── WordPicker ──────────────────────────────────────────────────────────────────────────────────

const WORD_SIZES = {
  /** Inside a card (the onboarding demo's chapters). */
  sm: { text: rt(fontSize.lg, 600, -0.2), gap: 18 },
  md: { text: rt(fontSize.xl, 600, -0.3), gap: 22 },
} as const;
const WORD_DOT = 5;
/** Spread words never sit closer than this; past it the row scrolls sideways. */
const WORD_SPREAD_MIN_GAP = 10;

/**
 * The phone's word picker: the choices as words, the chosen one at full strength with a small
 * accent dot under it that slides to the next pick. For a value with more than three choices or
 * a filter (Files' types, Thinking); a short two- or three-way mode switch is a Segmented.
 * `spread` shares the row's width between the words; otherwise they sit side by side.
 */
export function WordPicker<T extends string>({
  id,
  label,
  options,
  value,
  onChange,
  spread = false,
  bleed = 0,
  size = "md",
  role = "radiogroup",
}: {
  id: string;
  label: string;
  options: readonly SegmentedOption<T>[];
  value: T | null;
  onChange: (next: T) => void;
  spread?: boolean;
  /** Spread only: how far the sideways scroll reaches past the row into its container's padding. */
  bleed?: number;
  size?: "sm" | "md";
  /** `tablist` when the words switch what's shown below (a filter); `radiogroup` when they pick a value. */
  role?: "radiogroup" | "tablist";
}) {
  const c = useRn();
  const s = WORD_SIZES[size];
  // Spread: the words share the row's width while they fit; when they don't (long words in German
  // on a narrow phone) they keep their spacing and the row scrolls sideways instead of running off.
  // Once they overflow they go back to the normal word gap, so the last word clearly peeks out.
  const [spreadW, setSpreadW] = useState(0);
  const [measured, setMeasured] = useState<{ w: number; gap: number } | null>(null);
  const gaps = Math.max(0, options.length - 1);
  const overflows = spread && spreadW > 0 && measured != null && measured.w - gaps * (measured.gap - WORD_SPREAD_MIN_GAP) > spreadW + 0.5;
  const gap = spread && !overflows ? WORD_SPREAD_MIN_GAP : s.gap;
  const words = (
    <row
      id={id}
      role={role}
      label={label}
      minW={spread && spreadW > 0 ? spreadW : undefined}
      justify={spread ? "between" : undefined}
      gap={gap}
      align="center"
      shrink={false}
      onSize={spread ? (r) => setMeasured((m) => (m && m.gap === gap && Math.abs(m.w - r.w) < 0.5 ? m : { w: r.w, gap })) : undefined}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <col
            key={o.value}
            id={`${id}-${o.value}`}
            role={role === "tablist" ? "tab" : "radio"}
            label={o.label}
            selected={on}
            focusable
            minH={44}
            minW={34}
            align="center"
            justify="center"
            gap={5}
            shrink={false}
            pressScale={on ? undefined : 0.96}
            onPress={on ? undefined : () => onChange(o.value)}
          >
            <text {...s.text} color={on ? c.text : c.textMuted} maxLines={1}>
              {o.label}
            </text>
            <box w={WORD_DOT} h={WORD_DOT}>
              {on ? <box w={WORD_DOT} h={WORD_DOT} radius={radius.full} fill={c.accent} matched={`${id}-dot`} matchedInPlace motion={{ dur: 0.3, bounce: 0.14 }} inert /> : null}
            </box>
          </col>
        );
      })}
    </row>
  );
  if (!spread) return words;
  return (
    <col w="full" shrink={false} onSize={(r) => setSpreadW((w) => (Math.abs(w - r.w) < 0.5 ? w : r.w))}>
      <row id={`${id}-scroll`} w={spreadW > 0 ? spreadW + 2 * bleed : "full"} mx={-bleed} pl={bleed} scrollX shrink={false}>
        {words}
        {bleed > 0 ? <box w={bleed} shrink={false} /> : null}
      </row>
    </col>
  );
}
// ── Fields ──────────────────────────────────────────────────────────────────────────────────────

/** Every boxed field's corners: a rounded rectangle, never a pill (buttons are the pills). */
export const FIELD_RADIUS = radius.xl;
const FIELD_INPUT = rt(fontSize.xl, 400, -0.2);

/**
 * A boxed field's frame: a 1 pt hairline at rest; focused, the hairline turns accent with a soft
 * 3 pt accent halo around it; with an error the hairline is tinted red (the message goes under the
 * field in red), never a pink fill. Spread it on the field's frame (or on a bare `<input>`).
 */
export function fieldFrame(t: Tokens, { focused = false, error = false, fill }: { focused?: boolean; error?: boolean; fill?: string } = {}) {
  const l = derive(t, "rn-field-frame", (t) => ({
    fill: t.dark ? alpha(t.c.foreground, 0.06) : t.c.background,
    border: t.c.border,
    focus: t.c.primary,
    focusHalo: [{ spread: 3, color: alpha(t.c.primary, t.dark ? 0.3 : 0.18) }],
    error: alpha(t.c.destructive, t.dark ? 0.6 : 0.5),
    errorFocus: alpha(t.c.destructive, t.dark ? 0.85 : 0.75),
    errorHalo: [{ spread: 3, color: alpha(t.c.destructive, t.dark ? 0.22 : 0.12) }],
  }));
  return {
    radius: FIELD_RADIUS,
    fill: fill ?? l.fill,
    borderWidth: 1,
    border: error ? (focused ? l.errorFocus : l.error) : focused ? l.focus : l.border,
    shadows: focused ? (error ? l.errorHalo : l.focusHalo) : undefined,
  };
}

/**
 * The phone's boxed text field (sign-in email, pairing links and codes, pasted logins): a rounded
 * rectangle `h` tall with the text inset `px`, an optional trailing control inside it, and
 * fieldFrame's focus and error looks. `error` only tints the frame: show the message under it.
 */
export function Field({
  id,
  frameId,
  value,
  onChange,
  placeholder,
  label,
  secure = false,
  error = false,
  disabled = false,
  h = 50,
  px = 16,
  text = FIELD_INPUT,
  fill,
  trailing,
  onSubmit,
  onFocus,
  inputMode,
  autocapitalize = "none",
  autocorrect = false,
  autofill,
}: {
  id?: string;
  /** The frame's id (the input carries `id`). */
  frameId?: string;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  label?: string;
  secure?: boolean;
  error?: boolean;
  disabled?: boolean;
  h?: number;
  px?: number;
  text?: TextLook;
  fill?: string;
  trailing?: ReactNode;
  onSubmit?: () => void;
  onFocus?: (focused: boolean) => void;
  /** The keyboard: these fields hold addresses, codes, keys and links, typed as is unless said (`<input>`'s props). */
  inputMode?: InputProps["inputMode"];
  autocapitalize?: InputProps["autocapitalize"];
  autocorrect?: boolean;
  autofill?: InputProps["autofill"];
}) {
  const t = useTokens();
  const [focused, setFocused] = useState(false);
  return (
    <row id={frameId} w="full" h={h} pl={px} pr={trailing ? Math.max(6, px - 6) : px} gap={10} align="center" opacity={disabled ? DISABLED : 1} {...fieldFrame(t, { focused, error, fill })}>
      <input
        id={id}
        grow={1}
        minW={0}
        h="full"
        value={value}
        placeholder={placeholder}
        placeholderColor={readablePlaceholder(t)}
        label={label ?? placeholder}
        secure={secure}
        spellcheck={false}
        inputMode={inputMode}
        autocapitalize={autocapitalize}
        autocorrect={autocorrect}
        autofill={autofill}
        readOnly={disabled}
        {...text}
        color={t.c.textStrong}
        caretColor={t.c.primary}
        onFocus={(next) => {
          setFocused(next);
          onFocus?.(next);
        }}
        onInput={onChange}
        onSubmit={onSubmit ? () => onSubmit() : undefined}
      />
      {trailing ? <box center shrink={false}>{trailing}</box> : null}
    </row>
  );
}

const FIELD_TEXT = rt(fontSize.xl, 600);
/** The underlined text field (LineField). */
export function LineField({
  id,
  value,
  onChange,
  placeholder,
  label,
  secure = false,
  onSubmit,
  trailing,
  inputMode,
  autocapitalize = "none",
  autocorrect = false,
  autofill,
}: {
  id?: string;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  label?: string;
  secure?: boolean;
  onSubmit?: () => void;
  trailing?: ReactNode;
  /** The keyboard: these fields hold addresses, codes, keys and links, typed as is unless said (`<input>`'s props). */
  inputMode?: InputProps["inputMode"];
  autocapitalize?: InputProps["autocapitalize"];
  autocorrect?: boolean;
  autofill?: InputProps["autofill"];
}) {
  const t = useTokens();
  const c = rnColors(t);
  return (
    <row w="full" minH={50} align="center" gap={10} border={c.borderStrong} borderSides={[0, 0, 1, 0]}>
      <input
        id={id}
        grow={1}
        minW={0}
        py={12}
        value={value}
        placeholder={placeholder}
        placeholderColor={readablePlaceholder(t)}
        label={label ?? placeholder}
        secure={secure}
        spellcheck={false}
        inputMode={inputMode}
        autocapitalize={autocapitalize}
        autocorrect={autocorrect}
        autofill={autofill}
        {...FIELD_TEXT}
        color={c.text}
        caretColor={c.accent}
        onInput={onChange}
        onSubmit={onSubmit ? () => onSubmit() : undefined}
      />
      {trailing ? <box center>{trailing}</box> : null}
    </row>
  );
}

// ── Drawer pages and rows ───────────────────────────────────────────────────────────────────────

/** A drawer page's scrolling column under the status bar, in from the gutters (SettingsScroll inDrawer). */
export function DrawerPage({ id, insets, enter, hidden, children }: { id: string; insets: PhoneInsets; enter?: "left" | "right"; hidden?: boolean; children: ReactNode }) {
  const bg = useTokens().c.background;
  // What scrolls under the home indicator fades into the drawer's colour over HOME_FADE points
  // above it, instead of a row (a half-shown button) cut off at the screen's edge.
  const fade = insets.bottom + HOME_FADE;
  return (
    <col
      hidden={hidden}
      absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
      enter={enter ? { opacity: 0, x: enter === "right" ? 25 : -25, dur: 0.24, bounce: 0 } : undefined}
      exit={{ opacity: 0, dur: 0.12, bounce: 0 }}
      // The scroll ends above the keyboard (not its padding: that scrolls), so a field can be scrolled into view over it.
      keyboard={keyboardInset(0, insets.keyboard > 0)}
    >
      <col id={id} w="full" grow={1} minH={0} scrollY pt={insets.top + BRAND_TOP} px={GUTTER} pb={32 + insets.bottom}>
        {children}
      </col>
      {insets.bottom > 0 ? <box absolute={{ left: 0, right: 0, bottom: 0 }} h={fade} inert gradient={{ angle: 180, stops: [[0, alpha(bg, 0)], [HOME_FADE / fade, bg], [1, bg]] }} /> : null}
    </col>
  );
}

/** The fade above the home indicator at a drawer page's foot. */
const HOME_FADE = 12;

/**
 * packages/mobile's sidebar Rise: each block fades in and slides 14 + 7·i pt from the side as the
 * drawer opens, later blocks a little later, and leaves the same way as it closes. `fromClosed`:
 * the drawer's first opening mounts it already open, so it enters from the closed pose. The fade
 * is the drawer's background over the block fading out, the same picture on the drawer's solid
 * background, so the block never draws into a layer of its own each frame.
 */
export function Rise({ i, open, fromClosed, children }: { i: number; open: boolean; fromClosed: boolean; children: ReactNode }) {
  const dur = 0.42 + Math.min(i * 0.06, 0.3);
  const dx = 14 + i * 7;
  const bg = useTokens().c.background;
  const [entered, setEntered] = useState(!fromClosed);
  useEffect(() => {
    if (!entered) setEntered(true);
  }, [entered]);
  const shown = open && entered;
  return (
    <col w="full" x={open ? 0 : dx} motion={{ dur, bounce: 0 }} enter={fromClosed ? { x: dx, dur, bounce: 0 } : undefined}>
      {children}
      <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={bg} opacity={shown ? 0 : 1} motion={{ dur, bounce: 0 }} inert />
    </col>
  );
}

/** A drawer page's header: the round glass back control, then the page's big title. */
export function PanelPageHeader({ backLabel, onBack, title, mark }: { backLabel: string; onBack: () => void; title: string; mark?: ReactNode }) {
  const c = useRn();
  return (
    <col mb={22}>
      <row h={BRAND_ROW} align="center">
        <BackButton id="phone-drawer-page-back" label={backLabel} onPress={onBack} />
      </row>
      <row align="center" gap={12} mt={14}>
        {mark}
        <text role="heading" {...TEXT.pageTitle} color={c.text} maxLines={2} shrink>
          {title}
        </text>
      </row>
    </col>
  );
}

/** A drawer's big title row ("Account", "Chat settings"). */
export function DrawerTitle({ children }: { children: string }) {
  const c = useRn();
  return (
    <row h={BRAND_ROW} align="center">
      <text role="heading" {...TEXT.drawerTitle} color={c.text} maxLines={1}>
        {children}
      </text>
    </row>
  );
}

/**
 * A row that opens something: its label, an optional quiet value, then a chevron, or an outward
 * arrow for a link that leaves the app. Every row that navigates says so.
 */
export function NavRow({
  id,
  label,
  trailing,
  trailingDot,
  attention = false,
  external = false,
  chevron = true,
  onPress,
}: {
  id?: string;
  label: string;
  trailing?: string;
  trailingDot?: ReactNode;
  attention?: boolean;
  external?: boolean;
  /** Off for a row that acts in place (it opens nothing). */
  chevron?: boolean;
  onPress: () => void;
}) {
  const c = useRn();
  return (
    <row id={id} role="button" label={trailing ? `${label}, ${trailing}` : label} focusable minH={50} align="center" gap={12} {...PRESS} onPress={onPress}>
      <row grow={1} minW={0} align="center" gap={8}>
        <text {...TEXT.navLabel} color={c.text} maxLines={1} shrink>
          {label}
        </text>
        {attention ? <Dot size={6} /> : null}
      </row>
      {trailing || trailingDot ? (
        <row align="center" gap={7} shrink maxW="46%">
          {trailingDot}
          {trailing ? (
            <text {...TEXT.navMeta} color={c.textMuted} maxLines={1} shrink>
              {trailing}
            </text>
          ) : null}
        </row>
      ) : null}
      {external ? <Icon icon={glyph("arrow-up-right")} size={15} color={c.textWeaker} /> : chevron ? <Icon icon={glyph("chevron-right")} size={15} color={c.textWeaker} /> : null}
    </row>
  );
}

/** iOS's switch knob: white in every theme, with its two soft shadows. */
const KNOB = "#ffffff";
const KNOB_SHADOWS = [{ x: 0, y: 3, blur: 8, color: alpha("#000000", 0.15) }, { x: 0, y: 1, blur: 1, color: alpha("#000000", 0.06) }];

/** packages/mobile's GlassToggle: an iOS switch, 51 × 31. */
export function Toggle({ id, value, label, onChange, disabled = false }: { id?: string; value: boolean; label: string; onChange: (next: boolean) => void; disabled?: boolean }) {
  const t = useTokens();
  const c = rnColors(t);
  const off = t.dark ? mix(t.c.foreground, 22, t.c.background) : mix(t.c.foreground, 9, t.c.background);
  return (
    <box
      id={id}
      role="switch"
      label={label}
      checked={value}
      focusable={!disabled}
      disabled={disabled}
      w={51}
      h={31}
      radius={radius.full}
      shrink={false}
      fill={value ? c.accent : off}
      opacity={disabled ? DISABLED : 1}
      motion={{ dur: 0.25, bounce: 0.1 }}
      onPress={disabled ? undefined : () => onChange(!value)}
    >
      <box absolute={{ left: 2, top: 2 }} w={27} h={27} radius={radius.full} fill={KNOB} x={value ? 20 : 0} motion={{ dur: 0.28, bounce: 0.15 }} shadows={KNOB_SHADOWS} />
    </box>
  );
}

/** A setting's row: its label, an optional quiet line under it, and a control at the end (a Toggle, a Button). */
export function SettingsRow({ label, sub, subLines, labelLines, children }: { label: string; sub?: string; subLines?: number; labelLines?: number; children?: ReactNode }) {
  const c = useRn();
  return (
    <row minH={54} py={6} align="center" gap={12}>
      <col grow={1} minW={0} gap={3}>
        <text {...TEXT.rowLabel} color={c.text} maxLines={labelLines}>
          {label}
        </text>
        {sub ? (
          <text {...TEXT.rowSub} color={c.textMuted} maxLines={subLines}>
            {sub}
          </text>
        ) : null}
      </col>
      {children}
    </row>
  );
}

/** A quiet label that turns full strength with a dot when chosen (a model in a list). */
export function ChoiceRow({ id, label, detail, selected = false, disabled = false, leading, trailing, onPress }: { id?: string; label: string; detail?: string; selected?: boolean; disabled?: boolean; leading?: ReactNode; trailing?: ReactNode; onPress: () => void }) {
  const c = useRn();
  return (
    <row id={id} role="radio" label={label} selected={selected} focusable={!disabled} minH={46} py={4} align="center" gap={12} opacity={disabled ? DISABLED : 1} fadeThrough pressScale={0.98} onPress={disabled ? undefined : onPress}>
      {leading ? (
        <box w={24} center>
          {leading}
        </box>
      ) : null}
      <col grow={1} minW={0}>
        <row align="center" gap={8}>
          <text {...TEXT.choiceLabel} color={selected ? c.text : c.textMuted} maxLines={1} shrink>
            {label}
          </text>
          {selected ? <Dot size={6} /> : null}
        </row>
        {detail ? (
          <text {...TEXT.choiceDetail} color={c.textWeaker} mt={1} maxLines={1}>
            {detail}
          </text>
        ) : null}
      </col>
      {trailing}
    </row>
  );
}

// ── Native menus ────────────────────────────────────────────────────────────────────────────────

export const SWITCHER_HEIGHT = 56;

/**
 * A switch row that opens a native menu (NativeMenu `plain`): a glyph, a title, an optional
 * status line, then ⌃⌄, or a spinner while busy.
 */
export function Switcher({
  id,
  mark,
  title,
  detail,
  detailTone = "muted",
  busy = false,
  disabled = false,
  label,
  onPress,
}: {
  id: string;
  mark: ReactNode;
  title: string;
  detail?: string;
  detailTone?: "muted" | "ok" | "warning";
  busy?: boolean;
  disabled?: boolean;
  label: string;
  onPress: () => void;
}) {
  const c = useRn();
  const off = disabled || busy;
  // NativeMenu's label: gone into its menu while it's out, back at once as it closes (an eased
  // return left a blank where the menu had just been).
  const out = usePhoneMenuSource(id);
  return (
    <row id={id} hidden={out} motion={out ? undefined : { dur: 0 }} role="button" label={label} focusable={!off} minH={SWITCHER_HEIGHT} w="full" align="center" gap={12} pressScale={0.98} onPress={off ? undefined : onPress}>
      <box w={28} h={28} center shrink={false}>
        {mark}
      </box>
      <col grow={1} minW={0}>
        <text {...TEXT.switcherTitle} color={c.text} maxLines={1}>
          {title}
        </text>
        {detail ? (
          <row align="center" gap={6}>
            {detailTone !== "muted" ? <box w={6} h={6} radius={radius.full} fill={detailTone === "ok" ? c.ok : c.warning} /> : null}
            <text {...TEXT.switcherDetail} color={c.textMuted} maxLines={1} shrink>
              {detail}
            </text>
          </row>
        ) : null}
      </col>
      {busy ? <Spinner color={c.textMuted} /> : <Icon icon={glyph("chevrons-up-down")} size={15} color={c.textMuted} />}
    </row>
  );
}

/** packages/mobile's NativeMenu items: the chosen one checked, an SF Symbol, a rule above. */
export type MenuChoice = { id: string; label: string; selected?: boolean; icon?: string; destructive?: boolean; separatorBefore?: boolean; run: () => void };

/** The Liquid Glass menu NativeMenu opens from the element drawn with `anchor` (its `id`). */
export async function openMenu(anchor: string, choices: MenuChoice[], cancel: string): Promise<void> {
  const picked = await phoneMenu(anchor, choices, cancel);
  if (picked) choices.find((choice) => choice.id === picked)?.run();
}