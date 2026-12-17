import { useState, type ReactNode } from "react";
import { focusRingFor, Icon, IconButton, Icons, type IconData } from "../../kit";
import { useT } from "@/shared/i18n";
import { fixed, fontSize, look, mix, radius, useTokens } from "../../theme";

export const ACCOUNT_MENU_WIDTH = 348;
export const MENU_ROW_H = 34;
/** A row's focus ring: 2 wide, 2 off its edge, as `focusRingFor` draws one. */
const RING_OUT = 4;
const RING = { left: -RING_OUT, top: -RING_OUT, right: -RING_OUT, bottom: -RING_OUT } as const;
/** The press area of a row with actions draws no ring of its own; the row draws one around everything. */
const NO_RING = { width: 0, color: fixed.clear } as const;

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

/** One line of the account menu or one of its pages. A selected row keeps its size, so switching moves nothing.
 * With `actions` (null for none), the row's own press area and its controls are siblings, so arrow keys visit the row
 * and then each control; `trailing` then sits in a second, unfocusable press area at the end. */
export function MenuRow({ id, leading, icon, name, children, selected, disabled, label, onPress, trailing, actions }: { id?: string; leading?: ReactNode; icon?: IconData; name?: string; children?: ReactNode; selected?: boolean; disabled?: boolean; label?: string; onPress?: () => void; trailing?: ReactNode; actions?: ReactNode }) {
  const k = useMenuInk();
  const [ring, setRing] = useState(false);
  const pressable = Boolean(onPress) && !disabled;
  const press = pressable ? onPress : undefined;
  const lead = (
    <box w={20} h={20} center shrink={false}>
      {leading ?? (icon ? <Icon icon={icon} size={16} color={k.t.c.textWeak} /> : null)}
    </box>
  );
  const body = children ?? <MenuText w={500} tone={disabled ? "weak" : "strong"} grow>{name}</MenuText>;
  const role = selected === undefined ? "button" : "menuitemradio";
  if (actions === undefined) {
    return (
      <row id={id} role={role} checked={selected} label={label ?? name} focusable={pressable} focusRing={focusRingFor(k.t)} w="full" h={MENU_ROW_H} px={10} gap={10} align="center" radius={radius.lg} fill={selected ? k.on : undefined} hoverFill={selected || !pressable ? undefined : k.hover} disabled={disabled} onPress={press} shrink={false}>
        {lead}
        {body}
        {trailing}
      </row>
    );
  }
  return (
    <row w="full" h={MENU_ROW_H} pr={10} align="center" radius={radius.lg} fill={selected ? k.on : undefined} hoverFill={selected || !pressable ? undefined : k.hover} shrink={false}>
      <row id={id} role={role} checked={selected} label={label ?? name} focusable={pressable} focusRing={NO_RING} onFocus={(focused: boolean, keyboard: boolean) => setRing(focused && keyboard)} h="full" grow={trailing ? undefined : 1} minW={0} pl={10} gap={10} align="center" disabled={disabled} onPress={press}>
        {lead}
        {body}
      </row>
      {actions}
      {trailing ? (
        <row h="full" grow={1} minW={0} pl={10} gap={10} align="center" justify="end" onPress={press}>
          {trailing}
        </row>
      ) : null}
      {ring ? <box absolute={RING} radius={radius.lg + RING_OUT} border={k.t.c.ring} borderWidth={2} inert /> : null}
    </row>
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
