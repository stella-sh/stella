import { Surface } from "../looks/seams";
import { createContext, isValidElement, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { DismissLayer } from "./dismiss-layer";
import { OverlayFloor, useOverlayRaise } from "./overlay-floor";
import { MenuSwitchTargets, useMenuAnchor, useMenuTriggerPress } from "./menu-switch";
import { AppModeScope, derive, font, fontSize, layer, look, mix, type Tokens, useTokens } from "../theme";
import { MENU_GLASS_RADIUS, menuGlass, POPOVER_GLASS_RADIUS } from "./menu-glass";
import { Icon, Icons, type IconData } from "./icons";
import { ButtonDragCarry, DISABLED_OPACITY } from "./Button";
import { FIELD_RADIUS, fieldFocusRing, fieldLook } from "./TextField";
import { useLocale } from "@/shared/i18n/I18nProvider";
import { localeDir } from "@stella/contracts/locales";

type Side = "top" | "bottom" | "left" | "right";
type Align = "start" | "center" | "end";

export type MenuTrigger = { id: string; open: boolean; toggle: () => void };

const MenuClose = createContext<() => void>(() => {});

export const useMenuClose = () => useContext(MenuClose);

const MOTION_120 = { dur: 0.12 } as const;
const POPOVER_MODAL = { clickOutside: true, livePages: true } as const;
const MENU_LABEL_TEXT = look(fontSize["2xs"], 600, { em: 0.08 });
const SELECT_LABEL_TEXT = look(fontSize.sm, font.emphasisWeight, { lh: 1.5 });
const SELECT_TEXT = { md: look(fontSize.base, 500, { lh: 1.45 }), sm: look(fontSize.base, 500, { lh: 1.45 }) } as const;
const SELECT_H = { md: 32, sm: 28 } as const;
const POPOVER_TITLE_TEXT = look(fontSize.base, 600, { lh: 1.3, em: -0.01 });

export function menuSurface(t: Tokens, opening: "grow" | "replace" | "at-once" = "grow") {
  return derive(t, `menu-surface:${opening}`, (t) => {
    const g = menuGlass(t);
    if (opening === "at-once") return { radius: MENU_GLASS_RADIUS, border: g.border, fx: g.fx, fill: g.fill, shadows: g.shadows } as const;
    const fx = opening === "replace" ? g.morphReplace : g.morph;
    return { radius: MENU_GLASS_RADIUS, border: g.border, fx, fill: g.fill, shadows: g.shadows, enter: fx ? undefined : g.enter } as const;
  });
}

export function useMenuEntryFocus() {
  const [byKeys] = useState(() => stella.pressedByKeys());
  return { focusable: true, tabIndex: -1, autoFocus: !byKeys } as const;
}

export type DropdownMenuProps = {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: (t: MenuTrigger) => ReactNode;
  /** A draggable trigger needs to distinguish a click from a drag before opening. */
  draggableTrigger?: boolean;
  side?: Side;
  align?: Align;
  sideOffset?: number;
  minW?: number;
  maxW?: number;
  maxH?: number;
  matchTriggerWidth?: boolean;
  returnFocus?: boolean;
  anchorTo?: string;
  /** Pages under the menu stay live, as under a Popover: the engine cuts the menu out of the page at once and the page keeps
   * drawing and resizing around it. `false` makes a page step aside for a snapshot while the menu is open. */
  livePages?: boolean;
  replace?: boolean;
  /** Shows whole on its first frame, as a right-click menu does, instead of growing out of its trigger. */
  atOnce?: boolean;
  layer?: number;
  children: ReactNode;
};

export function DropdownMenu({ id, open, onOpenChange, trigger, draggableTrigger, side = "bottom", align = "start", sideOffset = 4, minW = 180, maxW, maxH, matchTriggerWidth, returnFocus, anchorTo, livePages = true, replace, atOnce, layer: base, children }: DropdownMenuProps) {
  const triggerId = `${id}-trigger`;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const openRef = useRef(open);
  openRef.current = open;
  const close = useCallback(() => onOpenChangeRef.current(false), []);
  const openMenu = useCallback(() => onOpenChangeRef.current(true), []);
  const toggle = useCallback(() => onOpenChangeRef.current(!openRef.current), []);
  useMenuAnchor(triggerId);
  useMenuTriggerPress(draggableTrigger ? undefined : triggerId, openMenu);
  return (
    <>
      {trigger({ id: triggerId, open, toggle })}
      {open ? (
        <MenuClose.Provider value={close}>
          <ButtonDragCarry.Provider value={undefined}>
          <MenuPanel id={id} triggerId={anchorTo ?? triggerId} side={side} align={align} sideOffset={sideOffset} minW={minW} maxW={maxW} maxH={maxH} matchTriggerWidth={matchTriggerWidth} returnFocus={returnFocus} livePages={livePages} replace={replace} atOnce={atOnce} layer={base} close={close}>
            {children}
          </MenuPanel>
          </ButtonDragCarry.Provider>
        </MenuClose.Provider>
      ) : null}
    </>
  );
}

type MenuPanelProps = Omit<DropdownMenuProps, "open" | "onOpenChange" | "trigger"> & { triggerId: string; close: () => void };

function MenuPanel(props: MenuPanelProps) {
  return (
    <AppModeScope>
      <MenuPanelGlass {...props} />
    </AppModeScope>
  );
}

function MenuPanelGlass({ id, triggerId, side, align, sideOffset, minW, maxW, maxH, matchTriggerWidth, returnFocus, livePages, replace, atOnce, layer: base = layer.menu, close, children }: MenuPanelProps) {
  const t = useTokens();
  const entry = useMenuEntryFocus();
  const raise = useOverlayRaise(base);
  // Menus and Select lists read in the interface's direction: in Arabic and Hebrew items, checks and icons sit on the right.
  const dir = localeDir(useLocale());
  return (
    <Surface slot="menu" as="col"
      id={`${id}-content`}
      role="menu"
      dir={dir}
      anchor={{ to: triggerId, side, align, gap: sideOffset, fit: matchTriggerWidth }}
      raise={raise}
      modal={{ clickOutside: true, returnFocus, livePages }}
      onDismiss={close}
      focusGroup
      {...entry}
      minW={minW}
      maxW={maxW}
      maxH={maxH}
      pad={6 + 1}
      {...menuSurface(t, atOnce ? "at-once" : replace ? "replace" : "grow")}
    >
      <MenuSwitchTargets self={triggerId} close={close} />
      <col w="full" minH={0} shrink scrollY>
        <OverlayFloor.Provider value={raise}>
          <DismissLayer.Provider value={close}>{children}</DismissLayer.Provider>
        </OverlayFloor.Provider>
      </col>
    </Surface>
  );
}

type ItemLook = { text: string; icon: string; hi: string; hiText: string; hiIcon: string };

function itemLook(t: Tokens, destructive: boolean): ItemLook {
  const c = t.c;
  if (destructive) {
    return {
      text: c.textBase,
      icon: mix(c.textWeak, 60, c.destructive),
      hi: mix(c.destructive, 14, "transparent"),
      hiText: mix(c.textStrong, 30, c.destructive),
      hiIcon: mix(c.textStrong, 25, c.destructive),
    };
  }
  return { text: c.textBase, icon: c.textMuted, hi: menuGlass(t).pill, hiText: c.textStrong, hiIcon: c.textStrong };
}

const ITEM_RADIUS = MENU_GLASS_RADIUS - 7;

const ITEM_TEXT = look(fontSize.base, 500, { lh: 1.3 });

type ItemBase = { id?: string; label?: string; disabled?: boolean; keepOpen?: boolean; trailing?: ReactNode; centered?: boolean; strong?: boolean; children: ReactNode };

const isLayoutNode = (node: ReactNode) => isValidElement(node) && typeof node.type === "string" && node.type !== "text";

function ItemRow({ id, label, disabled, destructive = false, lead, trailing, role, checked, onSelect, keepOpen, centered, strong, children }: ItemBase & { destructive?: boolean; lead?: ReactNode; role: string; checked?: boolean; onSelect?: () => void }) {
  const t = useTokens();
  const close = useMenuClose();
  const l = derive(t, `menu-item:${destructive}`, (t) => itemLook(t, destructive));
  return (
    <Surface slot="menu.item" as="row" variant={destructive ? "destructive" : "default"}
      id={id}
      role={role}
      label={label ?? (typeof children === "string" ? children : undefined)}
      checked={checked}
      disabled={disabled}
      focusable={!disabled}
      w="full"
      gap={10}
      px={12}
      py={8}
      align="center"
      justify={centered ? "center" : undefined}
      radius={ITEM_RADIUS}
      hover={disabled ? undefined : l.hi}
      hoverColor={disabled ? undefined : l.hiText}
      opacity={disabled ? 0.55 : undefined}
      motion={MOTION_120}
      onPress={
        disabled
          ? undefined
          : () => {
              onSelect?.();
              if (!keepOpen) close();
            }
      }
    >
      {lead}
      {isLayoutNode(children) ? (
        <col grow={1} shrink minW={0}>
          {children}
        </col>
      ) : (
        <text {...ITEM_TEXT} weight={strong ? 600 : ITEM_TEXT.weight} color={disabled ? t.c.mutedForeground : strong ? t.c.textStrong : l.text} grow={centered ? undefined : 1} shrink truncate>
          {children}
        </text>
      )}
      {trailing}
    </Surface>
  );
}

export type MenuItemProps = ItemBase & { icon?: IconData; destructive?: boolean; onSelect?: () => void };

export function MenuItem({ icon, destructive, ...rest }: MenuItemProps) {
  const t = useTokens();
  const l = derive(t, `menu-item:${!!destructive}`, (t) => itemLook(t, !!destructive));
  const lead = icon ? (
    <box w={16} h={16} center shrink={false}>
      <Icon icon={icon} size={16} color={l.icon} />
    </box>
  ) : undefined;
  return <ItemRow {...rest} role="menuitem" destructive={destructive} lead={lead} />;
}

const MENU_CHECK: IconData = {
  name: "menu/check",
  view: 24,
  body: '<path d="M20 6 9 17l-5-5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>',
};

export function MenuCheckboxItem({ checked, onCheckedChange, ...rest }: ItemBase & { checked: boolean; onCheckedChange: (checked: boolean) => void }) {
  const t = useTokens();
  const lead = (
    <box w={16} h={16} center>
      {checked ? <Icon icon={MENU_CHECK} size={12} color={t.c.textStrong} /> : null}
    </box>
  );
  return <ItemRow {...rest} role="menuitemcheckbox" checked={checked} lead={lead} onSelect={() => onCheckedChange(!checked)} />;
}

export function MenuRadioItem({ checked, onSelect, ...rest }: ItemBase & { checked: boolean; onSelect: () => void }) {
  const t = useTokens();
  const lead = (
    <box w={16} h={16} center>
      {checked ? <box w={6} h={6} radius={3} fill={t.c.textBase} /> : null}
    </box>
  );
  return <ItemRow {...rest} role="menuitemradio" checked={checked} lead={lead} onSelect={onSelect} />;
}

export function MenuSeparator() {
  const t = useTokens();
  return <box h={1} mt={6} mb={6} ml={-2} mr={-2} fill={t.c.borderWeak} />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
  const t = useTokens();
  return (
    <text {...MENU_LABEL_TEXT} textCase="upper" color={t.c.textWeaker} px={10} pt={6} pb={4}>
      {children}
    </text>
  );
}

export type SelectOption<T extends string = string> = { value: T; label: string; disabled?: boolean };

export type SelectProps<T extends string = string> = {
  id: string;
  value: T;
  onValueChange?: (value: T) => void;
  options: ReadonlyArray<SelectOption<T>>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  placeholder?: string;
  label?: string;
  hideLabel?: boolean;
  size?: "sm" | "md";
  w?: number | "full" | "fit";
  minW?: number;
  maxW?: number;
  radius?: number;
  trigger?: { h?: number; fill?: string; px?: number; pl?: number; pr?: number; hover?: string; color?: string; hoverColor?: string; border?: string; size?: number; weight?: number; tracking?: number };
};

export function Select<T extends string = string>({ id, value, onValueChange, options, open: openProp, onOpenChange, disabled = false, placeholder, label, hideLabel, size = "md", w = "full", minW, maxW, radius: triggerRadius = FIELD_RADIUS, trigger: triggerStyle }: SelectProps<T>) {
  const t = useTokens();
  const c = t.c;
  const f = fieldLook(t);
  const sel = derive(t, "select", (t) => ({
    hover: mix(t.c.foreground, 4, t.c.background),
    focusRing: fieldFocusRing(t),
  }));
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpen = (next: boolean) => {
    if (openProp === undefined) setOwnOpen(next);
    onOpenChange?.(next);
  };
  const selected = options.find((o) => o.value === value);
  return (
    <col w={w} minW={minW} maxW={maxW} gap={4}>
      {label && !hideLabel ? (
        <text {...SELECT_LABEL_TEXT} color={c.mutedForeground}>
          {label}
        </text>
      ) : null}
      <DropdownMenu
        id={id}
        open={open && !disabled}
        onOpenChange={setOpen}
        matchTriggerWidth
        maxW={360}
        maxH={320}
        trigger={(trig) => (
          <row
            id={trig.id}
            role="button"
            label={label && selected ? `${selected.label}, ${label}` : (label ?? selected?.label)}
            expanded={trig.open}
            disabled={disabled}
            focusable={!disabled}
            focusRing={sel.focusRing}
            focusBorder={triggerStyle?.border ? undefined : f.focusEdge}
            w={w === "fit" ? "fit" : "full"}
            minW={w === "fit" ? minW : undefined}
            maxW={w === "fit" ? maxW : undefined}
            h={triggerStyle?.h ?? SELECT_H[size]}
            px={triggerStyle?.px ?? (size === "sm" ? 10 : 12)}
            pl={triggerStyle?.pl}
            pr={triggerStyle?.pr}
            gap={8}
            align="center"
            justify="between"
            radius={triggerRadius}
            border={triggerStyle?.border ?? (trig.open ? f.focusEdge : f.edge)}
            shadows={trig.open && !triggerStyle?.border ? f.focusHalo : undefined}
            hoverBorder={disabled || trig.open || triggerStyle?.border ? undefined : f.hoverEdge}
            fill={triggerStyle?.fill ?? f.fill}
            hoverColor={disabled ? undefined : triggerStyle?.hoverColor}
            hover={disabled ? undefined : (triggerStyle?.hover ?? sel.hover)}
            opacity={disabled ? DISABLED_OPACITY : undefined}
            motion={MOTION_120}
            onPress={disabled ? undefined : trig.toggle}
          >
            <text {...SELECT_TEXT[size]} {...(triggerStyle?.size !== undefined ? { size: triggerStyle.size, lineHeight: Math.round(triggerStyle.size * 1.5) } : null)} {...(triggerStyle?.weight !== undefined ? { weight: triggerStyle.weight } : null)} {...(triggerStyle?.tracking !== undefined ? { tracking: triggerStyle.tracking } : null)} color={triggerStyle?.color ?? (selected ? c.textStrong : c.textWeaker)} grow={1} shrink={w !== "fit"} truncate={w !== "fit"} nowrap>
              {selected?.label ?? placeholder ?? ""}
            </text>
            <Icon icon={Icons.stella.ChevronDown} size={14} color={c.textMuted} />
          </row>
        )}
      >
        {options.map((o) => (
          <MenuRadioItem key={o.value} id={`${id}-opt-${o.value}`} checked={o.value === value} disabled={o.disabled} onSelect={() => onValueChange?.(o.value)}>
            {o.label}
          </MenuRadioItem>
        ))}
      </DropdownMenu>
    </col>
  );
}

export type PopoverProps = {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: (t: MenuTrigger) => ReactNode;
  anchorTo?: string;
  side?: Side;
  align?: Align;
  sideOffset?: number;
  width?: number;
  maxH?: number;
  padded?: boolean;
  pad?: number;
  label?: string;
  children: ReactNode;
};

export function Popover({ id, open, onOpenChange, trigger, anchorTo, side = "bottom", align = "center", sideOffset = 4, width, maxH, padded = true, pad, label, children }: PopoverProps) {
  const triggerId = anchorTo ?? `${id}-trigger`;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const openRef = useRef(open);
  openRef.current = open;
  const close = useCallback(() => onOpenChangeRef.current(false), []);
  const openPopover = useCallback(() => onOpenChangeRef.current(true), []);
  const toggle = useCallback(() => onOpenChangeRef.current(!openRef.current), []);
  useMenuAnchor(triggerId);
  useMenuTriggerPress(trigger ? triggerId : undefined, trigger ? openPopover : undefined);
  return (
    <>
      {trigger?.({ id: triggerId, open, toggle })}
      {open ? (
        <MenuClose.Provider value={close}>
          <ButtonDragCarry.Provider value={undefined}>
          <AppModeScope>
            <PopoverGlass id={id} triggerId={triggerId} ownTrigger={!!trigger} side={side} align={align} sideOffset={sideOffset} width={width} maxH={maxH} padded={padded} pad={pad} label={label} close={close}>
              {children}
            </PopoverGlass>
          </AppModeScope>
          </ButtonDragCarry.Provider>
        </MenuClose.Provider>
      ) : null}
    </>
  );
}

function PopoverGlass({ id, triggerId, ownTrigger, side, align, sideOffset, width, maxH, padded, pad, label, close, children }: { id: string; triggerId: string; ownTrigger: boolean; side: Side; align: Align; sideOffset: number; width?: number; maxH?: number; padded: boolean; pad?: number; label?: string; close: () => void; children: ReactNode }) {
  const g = menuGlass(useTokens());
  const raise = useOverlayRaise(layer.popover);
  const dir = localeDir(useLocale());
  return (
    <Surface slot="popover" as="col"
      id={`${id}-content`}
      role="dialog"
      dir={dir}
      label={label}
      anchor={{ to: triggerId, side, align, gap: sideOffset }}
      raise={raise}
      modal={POPOVER_MODAL}
      onDismiss={close}
      w={width}
      minW={width ?? 200}
      maxW={width ?? 320}
      maxH={maxH}
      radius={POPOVER_GLASS_RADIUS}
      border={g.border}
      fx={g.morph}
      fill={g.fill}
      enter={g.morph ? undefined : g.enter}
      shadows={g.shadows}
      pad={pad ?? (padded ? 12 + 1 : 1)}
    >
      {/* Hung from another menu's trigger, a press on that trigger switches to its menu. */}
      <MenuSwitchTargets self={ownTrigger ? triggerId : id} close={close} />
      <OverlayFloor.Provider value={raise}>
        <DismissLayer.Provider value={close}>{children}</DismissLayer.Provider>
      </OverlayFloor.Provider>
    </Surface>
  );
}

export function PopoverHeader({ id, title, trailing }: { id?: string; title: string; trailing?: ReactNode }) {
  const t = useTokens();
  return (
    <row id={id} w="full" minH={28} gap={8} align="center" justify="between">
      <text {...POPOVER_TITLE_TEXT} color={t.c.textStrong} role="heading" grow={1} shrink minW={0} truncate>
        {title}
      </text>
      {trailing}
    </row>
  );
}
