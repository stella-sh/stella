import { createContext, memo, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { AppModeScope, layer, useTokens } from "../../theme";
import { menuGlass, POPOVER_GLASS_RADIUS } from "../../kit/menu-glass";
import { MenuCloseProvider } from "./menu-close";
import { notePhoneMoment, onPhone } from "../phone";
import { DismissLayer } from "../../kit/dismiss-layer";
import { MenuSwitchTargets, useMenuAnchor } from "../../kit/menu-switch";
import { withStroke, type IconData } from "../../kit";
import { Surface } from "../../looks/seams";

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
  focusSelf?: boolean;
  replace?: boolean;
  radius?: number;
  behind?: ReactNode;
  children: ReactNode;
};

/** True while an enclosing `<Panel>` is running its opening morph animation (~320 ms). */
const PanelOpeningContext = createContext(false);
export const usePanelOpening = (): boolean => useContext(PanelOpeningContext);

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

export const GroupIcon = memo(function GroupIcon({ icon, size, strokeWidth, color, hoverColor, opacity }: { icon: IconData; size: number; strokeWidth?: number; color: string; hoverColor?: string; opacity?: number }) {
  const data = strokeWidth === undefined ? icon : withStroke(icon, strokeWidth);
  return <icon svg={data.body} name={data.name} view={data.view} size={size} color={color} hoverColor={hoverColor} opacity={opacity} motion={{ dur: 0.12 }} />;
});
