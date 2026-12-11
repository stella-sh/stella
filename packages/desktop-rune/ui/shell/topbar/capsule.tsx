import { Surface } from "../../looks/seams";
import type { IconData } from "../../kit";
import { radius, useTokens } from "../../theme";
import { chromeGlass, GlassSheen } from "../glass";
import { GroupIcon } from "./chrome";

export const TOPBAR_CIRCLE = 32;

/** A single round glass control in the top bar (the window menu in Looks' bars). */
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