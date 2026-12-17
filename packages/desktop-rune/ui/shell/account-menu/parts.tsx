import type { ReactNode } from "react";
import { focusRingFor, Icon, IconButton, Icons, type IconData } from "../../kit";
import { useT } from "@/shared/i18n";
import { fontSize, look, mix, radius, useTokens } from "../../theme";

export const ACCOUNT_MENU_WIDTH = 348;
export const MENU_ROW_H = 34;

export function useMenuInk() {
  const t = useTokens();
  const tint = (amount: number) => mix(t.c.foreground, amount, "transparent");
  return { t, line: tint(8), track: tint(10), hover: tint(5), on: tint(t.dark ? 10 : 7), pill: tint(t.dark ? 10 : 6), quiet: tint(t.dark ? 34 : 28) };
}

type Tone = "strong" | "base" | "weak" | "weaker";

export function MenuText({ children, size = "base", w = 400, tone = "base", grow, title }: { children: ReactNode; size?: "xs" | "sm" | "base" | "md"; w?: number; tone?: Tone; grow?: boolean; title?: string }) {
  const t = useTokens();
  const color = { strong: t.c.textStrong, base: t.c.textBase, weak: t.c.textWeak, weaker: t.c.textWeaker }[tone];
  return (
    <text {...look(fontSize[size], w, { lh: 1.35 })} color={color} grow={grow ? 1 : undefined} shrink={Boolean(grow)} minW={0} truncate={grow || undefined} title={title} features="'tnum' 1">
      {children}
    </text>
  );
}

export function MenuLine() {
  const { line } = useMenuInk();
  return (
    <col w="full" px={10} py={8} shrink={false}>
      <box w="full" h={1} fill={line} />
    </col>
  );
}

export function SelectedDot({ on }: { on: boolean }) {
  const t = useTokens();
  return (
    <box w={8} h={8} center shrink={false}>
      {on ? <box w={7} h={7} radius={radius.full} fill={t.c.primary} /> : null}
    </box>
  );
}

/** Inset of a MenuAction's text from its edge: a line of actions starts this far left of the text it lines up with. */
export const ACTION_INSET = 6;

export function MenuAction({ id, children, label, icon, disabled, onPress }: { id?: string; children: string; label?: string; icon?: ReactNode; disabled?: boolean; onPress: () => void }) {
  const k = useMenuInk();
  return (
    <row id={id} role="button" label={label ?? children} focusable focusRing={focusRingFor(k.t)} h={26} px={ACTION_INSET} gap={6} align="center" justify="center" radius={radius.md} hoverFill={k.hover} opacity={disabled ? 0.5 : 1} disabled={disabled} onPress={onPress} shrink={false}>
      {icon}
      <MenuText w={500} tone="base">{children}</MenuText>
    </row>
  );
}

/** One line of the account menu or one of its pages. A selected row keeps its size, so switching moves nothing. */
/** Where a row's text starts: its padding, the icon column and the gap after it. */
export const TEXT_COLUMN = 40;

/** One line of the account menu or one of its pages, with an optional second line of actions under its text. A selected row keeps its size, so switching moves nothing. */
export function MenuRow({ id, leading, icon, name, children, selected, disabled, label, onPress, trailing, below }: { id?: string; leading?: ReactNode; icon?: IconData; name?: string; children?: ReactNode; selected?: boolean; disabled?: boolean; label?: string; onPress?: () => void; trailing?: ReactNode; below?: ReactNode }) {
  const k = useMenuInk();
  const pressable = Boolean(onPress) && !disabled;
  const line = (
    <row id={id} role={selected === undefined ? "button" : "menuitemradio"} checked={selected} label={label ?? name} focusable={pressable} focusRing={focusRingFor(k.t)} w="full" h={MENU_ROW_H} px={10} gap={10} align="center" radius={radius.lg} fill={selected && !below ? k.on : undefined} hoverFill={selected || !pressable ? undefined : k.hover} disabled={disabled} onPress={pressable ? onPress : undefined} shrink={false}>
      <box w={20} h={20} center shrink={false}>
        {leading ?? (icon ? <Icon icon={icon} size={16} color={k.t.c.textWeak} /> : null)}
      </box>
      {children ?? <MenuText w={500} tone={disabled ? "weak" : "strong"} grow>{name}</MenuText>}
      {trailing}
    </row>
  );
  if (!below) return line;
  return (
    <col w="full" radius={radius.lg} fill={selected ? k.on : undefined} shrink={false}>
      {line}
      <row w="full" pl={TEXT_COLUMN - ACTION_INSET} pr={10} pb={6} mt={-4} gap={2} align="center">
        {below}
      </row>
    </col>
  );
}

export function MenuPageHeader({ title, onBack }: { title: string; onBack: () => void }) {
  const t = useT();
  return (
    <row w="full" h={30} px={4} gap={4} align="center" shrink={false}>
      <IconButton id="account-menu-back" icon={Icons.stella.ChevronLeft} label={t("common.back")} size="sm" onPress={onBack} />
      <MenuText size="md" w={650} tone="strong" grow>{title}</MenuText>
    </row>
  );
}

export function MenuHeading({ children }: { children: string }) {
  return (
    <row w="full" px={10} pt={8} pb={4} shrink={false}>
      <MenuText size="sm" tone="weak">{children}</MenuText>
    </row>
  );
}
