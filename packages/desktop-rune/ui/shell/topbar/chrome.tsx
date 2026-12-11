import { memo, type ReactNode } from "react";
import { AppModeScope, layer, useTokens } from "../../theme";
import { menuGlass, POPOVER_GLASS_RADIUS } from "../../kit/menu-glass";
import { MenuCloseProvider } from "./menu-close";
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
  /** Focus the panel itself on open rather than its first control (desktop-ui's `onOpenAutoFocus` focusing the content). */
  focusSelf?: boolean;
  /** Unified replace-morph (`morphUnified: true`): standalone single button transforms in place into the panel. */
  replace?: boolean;
  radius?: number;
  /** Laid first in the panel, outside its clip and under its switch targets and content: stand-ins (`absolute` from the panel's origin) for parts of the window its modal makes inert. */
  behind?: ReactNode;
  children: ReactNode;
};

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

function PanelGlass({ id, anchor, onClose, side = "bottom", align = "end", gap = 8, w, h, maxH, label, onHover, modal = true, focusSelf = false, replace = false, radius: r = POPOVER_GLASS_RADIUS, behind, children }: PanelProps) {
  const g = menuGlass(useTokens());
  const fx = replace ? g.morphReplace : g.morph;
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
        {modal ? <MenuSwitchTargets self={anchor} close={onClose} /> : null}
        <col w="full" grow={1} minH={0} shrink clip={r - 1}>
          <DismissLayer.Provider value={onClose}>{children}</DismissLayer.Provider>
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
