import { Surface } from "../looks/seams";
import { createContext, isValidElement, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { DismissLayer } from "./dismiss-layer";
import { OverlayFloor, useOverlayRaise } from "./overlay-floor";
import { MenuSwitchTargets, useMenuAnchor, useMenuTriggerPress } from "./menu-switch";
import { AppModeScope, derive, font, fontSize, layer, look, mix, type Tokens, useTokens } from "../theme";
import { MENU_GLASS_RADIUS, menuGlass, POPOVER_GLASS_RADIUS } from "./menu-glass";
import { Icon, Icons, type IconData } from "./icons";
import { DISABLED_OPACITY } from "./Button";
import { FIELD_RADIUS, fieldFocusRing, fieldLook } from "./TextField";

type Side = "top" | "bottom" | "left" | "right";
type Align = "start" | "center" | "end";

export type MenuTrigger = { id: string; open: boolean; toggle: () => void };

const MenuClose = createContext<() => void>(() => {});

/** Closes the menu the caller sits in (an item that opens a dialog, say). */
export const useMenuClose = () => useContext(MenuClose);

const MOTION_120 = { dur: 0.12 } as const;
const POPOVER_MODAL = { clickOutside: true, livePages: true } as const;
const MENU_LABEL_TEXT = look(fontSize["2xs"], 600, { em: 0.08 });
const SELECT_LABEL_TEXT = look(fontSize.sm, font.emphasisWeight, { lh: 1.5 });
const SELECT_TEXT = { md: look(fontSize.base, 500, { lh: 1.45 }), sm: look(fontSize.base, 500, { lh: 1.45 }) } as const;
const SELECT_H = { md: 32, sm: 28 } as const;
const POPOVER_TITLE_TEXT = look(fontSize.base, 600, { lh: 1.3, em: -0.01 });

/** desktop-ui's dropdown chrome (`[data-component="dropdown-menu-content"]`) as Liquid Glass (`menuGlass`). */
export function menuSurface(t: Tokens, replace = false) {
  return derive(t, replace ? "menu-surface:1" : "menu-surface:0", (t) => {
    const g = menuGlass(t);
    const fx = replace ? g.morphReplace : g.morph;
    return { radius: MENU_GLASS_RADIUS, border: g.border, fx, fill: g.fill, shadows: g.shadows, enter: fx ? undefined : g.enter } as const;
  });
}

/**
 * How a Radix menu takes focus as it opens (`MenuContent`'s `onEntryFocus`): the menu itself when
 * the pointer opened it, so arrows then reach the first or last item, and its first item when
 * Return or Space did. Call it in a component that mounts with the menu.
 */
export function useMenuEntryFocus() {
  const [byKeys] = useState(() => stella.pressedByKeys());
  return { focusable: true, tabIndex: -1, autoFocus: !byKeys } as const;
}

export type DropdownMenuProps = {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: (t: MenuTrigger) => ReactNode;
  side?: Side;
  align?: Align;
  sideOffset?: number;
  minW?: number;
  maxW?: number;
  maxH?: number;
  matchTriggerWidth?: boolean;
  /** `false`: closing leaves nothing focused (an `onCloseAutoFocus` that prevents the return to the trigger). */
  returnFocus?: boolean;
  /** Drop from this element instead of the trigger. */
  anchorTo?: string;
  /** Web pages under it stay live (a page's own menu, opened over it) rather than shown as a still. */
  livePages?: boolean;
  /** Unified replace-morph (`morphUnified: true`): standalone single button transforms in place into the menu. */
  replace?: boolean;
  /** The layer it draws at (a `layer` value) instead of `layer.menu`, or above the overlay it sits in. */
  layer?: number;
  children: ReactNode;
};

/** desktop-ui's `DropdownMenu` (Radix): a trigger and an anchored, modal menu that closes on choice, Escape or outside click. Radix lays menu content left to right unless a DirectionProvider says otherwise, and desktop-ui has none. */
export function DropdownMenu({ id, open, onOpenChange, trigger, side = "bottom", align = "start", sideOffset = 4, minW = 180, maxW, maxH, matchTriggerWidth, returnFocus, anchorTo, livePages, replace, layer: base, children }: DropdownMenuProps) {
  const triggerId = `${id}-trigger`;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const openRef = useRef(open);
  openRef.current = open;
  const close = useCallback(() => onOpenChangeRef.current(false), []);
  const openMenu = useCallback(() => onOpenChangeRef.current(true), []);
  const toggle = useCallback(() => onOpenChangeRef.current(!openRef.current), []);
  useMenuAnchor(triggerId);
  useMenuTriggerPress(triggerId, openMenu);
  return (
    <>
      {trigger({ id: triggerId, open, toggle })}
      {open ? (
        <MenuClose.Provider value={close}>
          <MenuPanel id={id} triggerId={anchorTo ?? triggerId} side={side} align={align} sideOffset={sideOffset} minW={minW} maxW={maxW} maxH={maxH} matchTriggerWidth={matchTriggerWidth} returnFocus={returnFocus} livePages={livePages} replace={replace} layer={base} close={close}>
            {children}
          </MenuPanel>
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

function MenuPanelGlass({ id, triggerId, side, align, sideOffset, minW, maxW, maxH, matchTriggerWidth, returnFocus, livePages, replace, layer: base = layer.menu, close, children }: MenuPanelProps) {
  const t = useTokens();
  const entry = useMenuEntryFocus();
  const raise = useOverlayRaise(base);
  return (
    <Surface slot="menu" as="col"
      id={`${id}-content`}
      role="menu"
      dir="ltr"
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
      {...menuSurface(t, replace)}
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

/** Concentric with the menu: its corner less the 7 pt padding. */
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
  // The dot's place is kept on every row, so the labels line up whichever one is picked.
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
  /** Leave out to let the select keep its own open state; pass it (with `onOpenChange`) to control it. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  placeholder?: string;
  label?: string;
  hideLabel?: boolean;
  /** 32 tall (`md`, default) or 28 (`sm`, in Settings rows and toolbars). */
  size?: "sm" | "md";
  w?: number | "full" | "fit";
  minW?: number;
  maxW?: number;
  radius?: number;
  /** A descendant rule's trigger height and fill (e.g. `.usage-filters [data-slot="select-trigger"]`). */
  trigger?: { h?: number; fill?: string; px?: number; pl?: number; pr?: number; hover?: string; color?: string; hoverColor?: string; border?: string; size?: number; weight?: number; tracking?: number };
};

/** Stella's one select: boxed like a text field (10 corner, 32 tall or 28 at `sm`), the chevron at the right, opening a radio menu at least as wide as itself. */
export function Select<T extends string = string>({ id, value, onValueChange, options, open: openProp, onOpenChange, disabled = false, placeholder, label, hideLabel, size = "md", w = "full", minW, maxW, radius: triggerRadius = FIELD_RADIUS, trigger: triggerStyle }: SelectProps<T>) {
  const t = useTokens();
  const c = t.c;
  const f = fieldLook(t);
  const sel = derive(t, "select", (t) => ({
    hover: mix(t.c.foreground, 4, t.c.background),
    focusRing: fieldFocusRing(t),
  }));
  // Uncontrolled unless the caller passes `open`: then it owns the state and hears every change.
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
            label={label ?? selected?.label}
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
  /** Draws the control that opens it; leave it out with `anchorTo`. */
  trigger?: (t: MenuTrigger) => ReactNode;
  /** Hang the popover from an element that already exists (a menu row) instead of a trigger of its own. */
  anchorTo?: string;
  side?: Side;
  align?: Align;
  sideOffset?: number;
  width?: number;
  maxH?: number;
  padded?: boolean;
  /** The panel's inner padding when neither default fits (overrides `padded`). */
  pad?: number;
  /** Accessible name of the panel. */
  label?: string;
  children: ReactNode;
};

/** desktop-ui's `Popover`: an anchored overlay-surface panel (200–320pt, or `width`), `padded` = `Popover.Body`. */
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
  // A popover hung from someone else's element (`anchorTo`, no trigger of its own) only takes its
  // place from it: presses on that element stay with whoever draws it (a dropdown, a button).
  useMenuTriggerPress(trigger ? triggerId : undefined, trigger ? openPopover : undefined);
  return (
    <>
      {trigger?.({ id: triggerId, open, toggle })}
      {open ? (
        <MenuClose.Provider value={close}>
          <AppModeScope>
            <PopoverGlass id={id} triggerId={triggerId} ownTrigger={!!trigger} side={side} align={align} sideOffset={sideOffset} width={width} maxH={maxH} padded={padded} pad={pad} label={label} close={close}>
              {children}
            </PopoverGlass>
          </AppModeScope>
        </MenuClose.Provider>
      ) : null}
    </>
  );
}

function PopoverGlass({ id, triggerId, ownTrigger, side, align, sideOffset, width, maxH, padded, pad, label, close, children }: { id: string; triggerId: string; ownTrigger: boolean; side: Side; align: Align; sideOffset: number; width?: number; maxH?: number; padded: boolean; pad?: number; label?: string; close: () => void; children: ReactNode }) {
  const g = menuGlass(useTokens());
  const raise = useOverlayRaise(layer.popover);
  return (
    <Surface slot="popover" as="col"
      id={`${id}-content`}
      role="dialog"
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

/**
 * Stella's one popover header: the title at the left (13/600) and at most one control at the right
 * (an `IconButton` ghost sm, or a `Button` ghost sm).
 */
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
