import { createContext, memo, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { AppModeScope, layer, mixOklch, derive, type Tokens, useTokens } from "../../theme";
import { menuGlass, POPOVER_GLASS_RADIUS } from "../../kit/menu-glass";
import { MenuCloseProvider } from "./menu-close";
import { notePhoneMoment, onPhone } from "../phone";
import { DismissLayer } from "../../kit/dismiss-layer";
import { MenuSwitchTargets, useMenuAnchor, useMenuTriggerPress } from "../../kit/menu-switch";
import { withStroke, type IconData } from "../../kit";
import { Surface } from "../../looks/seams";

/** Colours of top-bar capsule controls: muted at rest, concentric pill fills on hover/active. */
export function topbarLook(t: Tokens) {
  return derive(t, "topbar:controls", (t) => ({
    rest: t.c.textBase,
    strong: t.c.textStrong,
    hover: mixOklch(t.c.foreground, t.dark ? 8 : 5.5, "transparent"),
    open: mixOklch(t.c.foreground, t.dark ? 13 : 9.5, "transparent"),
    iconHover: mixOklch(t.c.foreground, 8, "transparent"),
  }));
}

type TopbarButtonProps = {
  id: string;
  label: string;
  title?: string;
  active?: boolean;
  icon?: boolean;
  roomy?: boolean;
  /** Overrides the button's width (icon buttons) and right padding (labelled buttons) for tight segments inside a shared capsule. */
  w?: number;
  pr?: number;
  /** Deepens the fill and shrinks a touch while pressed. */
  pressFeedback?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  onHover?: (inside: boolean) => void;
  children: (color: string) => ReactNode;
};

/** Concentric pill button inside the 32pt (`radius: 16`) top-bar capsules: 26pt tall, 3pt inset, `radius: 13`. */
export const TopbarButton = memo(function TopbarButton({ id, label, title, active = false, icon = true, roomy = false, w, pr, pressFeedback = false, disabled, onPress, onHover, children }: TopbarButtonProps) {
  const t = useTokens();
  const l = topbarLook(t);
  useMenuTriggerPress(id, disabled ? undefined : onPress);
  return (
    <Surface slot="topbar.button" as="row" about={{ id }}
      id={id}
      role="button"
      label={label}
      title={title}
      titleSide="bottom"
      focusable={!disabled}
      disabled={disabled}
      noWindowDrag
      h={26}
      w={icon ? (w ?? (roomy ? 34 : 26)) : undefined}
      px={icon ? 0 : 10}
      pr={icon || pr === undefined ? undefined : pr}
      gap={6}
      align="center"
      justify="center"
      radius={13}
      fill={active ? l.open : undefined}
      hover={active ? l.open : l.hover}
      press={pressFeedback ? l.open : undefined}
      pressScale={pressFeedback ? 0.92 : undefined}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: 13 }}
      motion={{ dur: 0.12 }}
      onPress={disabled ? undefined : onPress}
      onHover={onHover}
    >
      {children(active ? l.strong : l.rest)}
    </Surface>
  );
});

export type PanelProps = {
  id: string;
  anchor: string;
  open: boolean;
  onClose: () => void;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  gap?: number;
  w?: number;
  h?: number;
  maxH?: number;
  label?: string;
  onHover?: (inside: boolean) => void;
  modal?: boolean;
  /** Focus the panel itself on open rather than its first control (desktop-ui's `onOpenAutoFocus` focusing the content). */
  focusSelf?: boolean;
  /** Unified replace-morph (`morphUnified: true`): standalone single button transforms in place into the panel. */
  replace?: boolean;
  radius?: number;
  /** Laid first in the panel, outside its clip and under its switch targets and content: stand-ins (`absolute` from the panel's origin) for parts of the window its modal makes inert. */
  behind?: ReactNode;
  children: ReactNode;
};

/** True while an enclosing `<Panel>` is running its opening morph animation (~320 ms). */
const PanelOpeningContext = createContext(false);
export const usePanelOpening = (): boolean => useContext(PanelOpeningContext);

/** desktop-ui's `PopoverContent` as Liquid Glass (`menuGlass`), in the app's own mode even when its trigger's capsule took the other; grows out of its anchor and back into it. */
export const Panel = memo(
  function Panel(props: PanelProps) {
    useMenuAnchor(props.anchor);
    if (!props.open) return null;
    return (
      <AppModeScope>
        <PanelGlass {...props} />
      </AppModeScope>
    );
  },
  (prev, next) => {
    // A closed panel only registers its anchor and renders null: skip re-renders while closed.
    if (!prev.open && !next.open) return prev.anchor === next.anchor;
    if (prev.open !== next.open) return false;
    return (
      prev.id === next.id &&
      prev.anchor === next.anchor &&
      prev.onClose === next.onClose &&
      prev.side === next.side &&
      prev.align === next.align &&
      prev.gap === next.gap &&
      prev.w === next.w &&
      prev.h === next.h &&
      prev.maxH === next.maxH &&
      prev.label === next.label &&
      prev.onHover === next.onHover &&
      prev.modal === next.modal &&
      prev.focusSelf === next.focusSelf &&
      prev.replace === next.replace &&
      prev.radius === next.radius &&
      prev.children === next.children
    );
  },
);

/** When to resume the animation inside a newly opened panel. */
const PANEL_OPENING_MS = 420;

function PanelGlass({ id, anchor, onClose, side = "bottom", align = "end", gap = 8, w, h, maxH, label, onHover, modal = true, focusSelf = false, replace = false, radius: r = POPOVER_GLASS_RADIUS, behind, children }: PanelProps) {
  const g = menuGlass(useTokens());
  const phone = onPhone();
  const fx = replace ? (phone && g.morphReplace ? g.pillMorph : g.morphReplace) : g.morph;
  // Keep row animation at rest during the morph. One direct child lets the
  // compositor combine clipping and fading; phone pills have no sibling
  // switch targets, so don't mount an extra measuring layer for them.
  const [opening, setOpening] = useState(Boolean(fx) && phone);
  useEffect(() => {
    if (!fx || !phone) return;
    const timer = window.setTimeout(() => setOpening(false), PANEL_OPENING_MS);
    return () => window.clearTimeout(timer);
  }, [fx, phone]);
  // Mounted while open: its opening and its closing are sheet moments on the phone's lag recorder.
  useLayoutEffect(() => {
    notePhoneMoment("sheet", 0.6);
    return () => notePhoneMoment("sheet", 0.6);
  }, []);
  return (
    <MenuCloseProvider value={onClose}>
      <Surface slot="popover" as="col"
        id={id}
        role="dialog"
        label={label}
        anchor={{ to: anchor, side, align, gap }}
        raise={layer.popover}
        modal={modal ? { clickOutside: true } : undefined}
        onDismiss={onClose}
        onHover={onHover}
        focusable={focusSelf || undefined}
        tabIndex={focusSelf ? -1 : undefined}
        autoFocus={focusSelf || undefined}
        noWindowDrag
        w={w}
        minW={w ?? 200}
        maxW={w ?? 320}
        h={h}
        maxH={maxH}
        radius={r}
        border={g.border}
        fx={fx}
        fill={g.fill}
        enter={fx ? undefined : g.enter}
        shadows={g.shadows}
        pad={1}
      >
        {behind}
        {modal && !(phone && replace) ? <MenuSwitchTargets self={anchor} close={onClose} /> : null}
        <col w="full" grow={1} minH={0} shrink clip={phone ? 0 : r - 1}>
          <PanelOpeningContext.Provider value={opening}>
            <DismissLayer.Provider value={onClose}>{children}</DismissLayer.Provider>
          </PanelOpeningContext.Provider>
        </col>
      </Surface>
    </MenuCloseProvider>
  );
}

/** A catalog icon whose colour follows its hover group (`:hover svg { color }`). */
export const GroupIcon = memo(function GroupIcon({ icon, size, strokeWidth, color, hoverColor, opacity }: { icon: IconData; size: number; strokeWidth?: number; color: string; hoverColor?: string; opacity?: number }) {
  const data = strokeWidth === undefined ? icon : withStroke(icon, strokeWidth);
  return <icon svg={data.body} name={data.name} view={data.view} size={size} color={color} hoverColor={hoverColor} opacity={opacity} motion={{ dur: 0.12 }} />;
});
