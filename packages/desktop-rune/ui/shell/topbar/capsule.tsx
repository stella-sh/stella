import type { ReactNode } from "react";
import { Surface } from "../../looks/seams";
import type { BoxProps } from "../../../host/rune-jsx/props";
import type { IconData } from "../../kit";
import { radius, useTokens } from "../../theme";
import { chromeGlass, GlassSheen } from "../glass";
import { GroupIcon } from "./chrome";

export const TOPBAR_CAPSULE_H = 32;
export const TOPBAR_CAPSULE_PAD = 3;
export const TOPBAR_CIRCLE = 32;

/** The glass pill top-bar controls sit in. */
export function TopBarCapsule({ children, variant, ...props }: BoxProps & { children: ReactNode; variant: "start" | "end" }) {
  const m = chromeGlass(useTokens()).controls;
  return (
    <Surface slot="topbar.capsule" as="row" variant={variant} h={TOPBAR_CAPSULE_H} radius={TOPBAR_CAPSULE_H / 2} align="center" windowDrag {...props} fx={m.fx} fill={m.fill} border={m.border} shadows={m.shadows}>
      <GlassSheen radius={TOPBAR_CAPSULE_H / 2} />
      {children}
    </Surface>
  );
}

/** A single round glass control in the top bar (window menu, account): the same height as the capsules. */
export function TopBarCircle({
  id,
  icon,
  iconSize = 15,
  label,
  title,
  active = false,
  expanded,
  dot,
  onPress,
  onHover,
}: {
  id: string;
  icon: IconData;
  iconSize?: number;
  label: string;
  title?: string;
  active?: boolean;
  expanded?: boolean;
  dot?: string;
  onPress?: () => void;
  onHover?: (inside: boolean) => void;
}) {
  const tk = useTokens();
  const m = chromeGlass(tk).controls;
  return (
    <Surface slot="topbar.capsule" as="box" variant="window" about={{ id }}
      id={id}
      role="button"
      label={label}
      title={title ?? label}
      titleSide="bottom"
      expanded={expanded}
      selected={active || undefined}
      focusable
      noWindowDrag
      w={TOPBAR_CIRCLE}
      h={TOPBAR_CIRCLE}
      center
      shrink={false}
      radius={TOPBAR_CIRCLE / 2}
      fx={m.fx}
      fill={m.fill}
      border={m.border}
      shadows={m.shadows}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: TOPBAR_CIRCLE / 2 }}
      onPress={onPress}
      onHover={onHover}
    >
      <GlassSheen radius={TOPBAR_CIRCLE / 2} />
      <GroupIcon icon={icon} size={iconSize} color={active ? tk.c.textStrong : tk.c.textBase} hoverColor={tk.c.textStrong} />
      {dot ? <box absolute={{ top: 4, right: 4 }} w={7} h={7} radius={radius.full} fill={dot} shadows={[{ spread: 1.5, color: tk.c.background }]} inert /> : null}
    </Surface>
  );
}