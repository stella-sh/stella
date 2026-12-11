import type { ReactNode } from "react";
import { font, fontSize, look, useTokens } from "../theme";
import { Button, IconButton, type ButtonVariant } from "./Button";
import { Icon, Icons, type IconData } from "./icons";

export type NoticeAction = { label: string; onPress: () => void; variant?: Extract<ButtonVariant, "primary" | "secondary" | "ghost">; busy?: boolean; disabled?: boolean; id?: string };

export type NoticeProps = {
  id?: string;
  icon?: IconData;
  iconColor?: string;
  /** 12 (`sm`) or 13 (`md`, default) text. */
  size?: "sm" | "md";
  /** The line itself: plain text, or text with an inline link. */
  children: ReactNode;
  /** Up to two small buttons (secondary unless said otherwise). */
  actions?: ReadonlyArray<NoticeAction>;
  /** Shows a × at the end. */
  onDismiss?: () => void;
  dismissLabel?: string;
  role?: "status" | "alert";
};

const TEXT = { sm: look(fontSize.sm, 500, { lh: 1.45 }), md: look(fontSize.base, font.sansWeight, { lh: 1.45 }) } as const;

/**
 * Stella's one inline notice: an optional icon, one line of text, up to two small buttons and an
 * optional ×. No box, rail or tint: it sits in the surface it belongs to.
 */
export function Notice({ id, icon, iconColor, size = "md", children, actions, onDismiss, dismissLabel = "Dismiss", role = "status" }: NoticeProps) {
  const t = useTokens();
  return (
    <row id={id} role={role} w="full" gap={8} align="center" minH={28}>
      {icon ? <Icon icon={icon} size={16} color={iconColor ?? t.c.textWeak} /> : null}
      {typeof children === "string" ? (
        <text {...TEXT[size]} color={t.c.textBase} grow={1} shrink minW={0}>
          {children}
        </text>
      ) : (
        <row grow={1} shrink minW={0} align="center">
          {children}
        </row>
      )}
      {actions?.slice(0, 2).map((a, i) => (
        <Button key={a.id ?? i} id={a.id} size="sm" variant={a.variant ?? "secondary"} busy={a.busy} disabled={a.disabled} onPress={a.onPress}>
          {a.label}
        </Button>
      ))}
      {onDismiss ? <IconButton id={id ? `${id}-dismiss` : undefined} icon={Icons.stella.X} label={dismissLabel} size="sm" onPress={onDismiss} /> : null}
    </row>
  );
}