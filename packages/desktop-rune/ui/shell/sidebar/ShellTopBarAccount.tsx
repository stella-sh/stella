import { Fragment, useRef, useState } from "react";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { useT } from "@/shared/i18n";
import { preloadAuthDialog, preloadBillingScreen } from "@/shell/topbar/nav-surface-preloads";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCurrentUser } from "@/global/auth/hooks/use-current-user";
import { useNickname } from "@/global/auth/hooks/use-nickname";
import { openSignOutDialog } from "@/global/auth/SignOutDialog";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { Button, DropdownMenu, Icon, Icons, MenuItem, MenuSeparator } from "../../kit";
import { fixed, fontSize, look, useTokens } from "../../theme";
import { stellaMark } from "../../theme/brand";
import { useSettingsMenu, type SettingsDestination } from "../topbar/use-settings-menu";
import { useViewport } from "../../kit/viewport";

export function HintDot({ top = -3, right = -3, left, size = 6, ring }: { top?: number; right?: number; left?: number; size?: number; ring: string }) {
  const t = useTokens();
  return <box absolute={left === undefined ? { top, right } : { top, left }} w={size} h={size} radius={size / 2} fill={t.c.destructive} shadows={[{ spread: 1.5, color: ring }]} inert />;
}

export function SettingsMenuItems({ destinations, withPlan }: { destinations: SettingsDestination[]; withPlan: boolean }) {
  const t = useTokens();
  const tr = useT();
  return (
    <>
      {destinations.map(({ id, label, icon, onSelect, hint }, index) => (
        <Fragment key={id}>
          <MenuItem id={`settings-menu-${id}`} icon={icon} onSelect={onSelect} trailing={hint ? <HintDot ring={t.c.overlayTop} /> : undefined}>
            {label}
          </MenuItem>
          {index === 0 && withPlan ? (
            <MenuItem id="settings-menu-plan" icon={Icons.stella.CreditCard} onSelect={() => planUsageDialog.open()}>
              {tr("shell.accountMenu.planUsage")}
            </MenuItem>
          ) : null}
        </Fragment>
      ))}
    </>
  );
}

/** Compact sizing for the default bar: 28px tall, 6px sides, 16px glyph, like the icons beside it. */
const PILL_BUTTON = { size: "sm", padX: 6, iconSize: 16 } as const;

const AVATAR_DISC = 22;
const AVATAR_TEXT = look(fontSize.xs, 600, { lh: 1 });

/** The account's initial (a person glyph when it has no name or email) on a flat Stella-blue disc: the account control's face in the default top bar. */
function AccountInitial({ letter }: { letter: string }) {
  return (
    <box w={AVATAR_DISC} h={AVATAR_DISC} radius={AVATAR_DISC / 2} center shrink={false} fill={stellaMark.aurora[2]} inert>
      {letter ? (
        <text {...AVATAR_TEXT} color={fixed.white} nowrap>
          {letter}
        </text>
      ) : (
        <Icon icon={Icons.stella.User} size={13} color={fixed.white} />
      )}
    </box>
  );
}

/**
 * `align`: which edge of the button its menu lines up with ("start" when the button sits at the bar's start edge).
 * `avatar`: the default bar's account control: the account's initial on a disc (signed out: a compact Sign in).
 */
export const ShellTopBarAccount = ({ onSignIn, align = "end", avatar = false }: { onSignIn?: () => void; align?: "start" | "end"; avatar?: boolean }) => {
  const sizing = avatar ? PILL_BUTTON : {};
  const t = useT();
  const tk = useTokens();
  const { user: accountUser, hasConnectedAccount } = useCurrentUser();
  const { user: sessionUser, isLoading: sessionIsLoading } = useAuthSessionState();
  const maxW = useViewport((w) => Math.min(240, w * 0.32));
  const { nickname } = useNickname();
  const sessionPaused = useAuthBootstrapState().status === "reauth_required";
  const selfHosted = useSelfHostedServer();
  const [open, setOpen] = useState(false);
  const pendingSignOutRef = useRef(false);
  const { destinations, connectHint, applyPendingPopover, popovers } = useSettingsMenu("shell-topbar-account");
  const user = { email: accountUser?.email ?? sessionUser?.email ?? undefined, name: accountUser?.name ?? sessionUser?.name ?? undefined };

  if (!hasConnectedAccount && sessionIsLoading) return null;

  if (!hasConnectedAccount) {
    return (
      <Button
        id="shell-topbar-account-signin"
        slot="topbar.button"
        about={{ id: "shell-topbar-account-signin" }}
        variant="ghost"
              {...sizing}
        icon={Icons.nav.CustomLogIn}
        noWindowDrag
        onHover={(inside) => inside && preloadAuthDialog()}
        onPress={() => {
          preloadAuthDialog();
          onSignIn?.();
        }}
      >
        {t("sidebar.signIn")}
      </Button>
    );
  }

  const accountName = (user.name ?? user.email ?? t("sidebar.account")).trim() || t("sidebar.account");
  // The bar reads "Account" in the person's language unless they named this account; the name or email stays in the tooltip.
  const displayLabel = nickname.trim() || t("sidebar.account");
  const pausedLabel = sessionPaused ? t("global.sessionPaused.accountLabel") : null;
  const initial = (nickname.trim() || user.name?.trim() || user.email?.trim() || "").charAt(0).toUpperCase();
  const nameTitle = displayLabel === accountName ? accountName : `${displayLabel} · ${accountName}`;

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) return;
    queueMicrotask(() => {
      if (applyPendingPopover()) return;
      if (!pendingSignOutRef.current) return;
      pendingSignOutRef.current = false;
      openSignOutDialog();
    });
  };

  return (
    <row id="shell-topbar-account" h="full" align="center" gap={8} shrink minW={0} maxW={maxW} noWindowDrag>
      <DropdownMenu
        id="shell-settings-menu"
        open={open}
        onOpenChange={onOpenChange}
        side="bottom"
        align={align}
        sideOffset={8}
        minW={212}
        returnFocus={false}
        trigger={(trigger) => (
          avatar ? (
            <box shrink={false}>
              <Button
                id={trigger.id}
                slot="topbar.button"
                about={{ id: trigger.id }}
                variant="ghost"
                size="sm"
                padX={3}
                leading={<AccountInitial letter={initial} />}
                label={pausedLabel ? `${displayLabel}, ${pausedLabel}` : displayLabel}
                title={pausedLabel ? `${nameTitle} · ${pausedLabel}` : nameTitle}
                expanded={open}
                selected={open}
                noWindowDrag
                onPress={trigger.toggle}
                onHover={(inside) => inside && preloadBillingScreen()}
              />
              {connectHint.active || pausedLabel ? <HintDot top={2} right={2} size={7} ring={tk.c.background} /> : null}
            </box>
          ) : (
          <box shrink minW={0}>
            <Button
              id={trigger.id}
              slot="topbar.button"
              about={{ id: trigger.id }}
              variant="ghost"
              {...sizing}
              icon={Icons.stella.Settings}
              label={pausedLabel ? `${displayLabel}, ${pausedLabel}` : displayLabel}
              title={pausedLabel ? `${nameTitle} · ${pausedLabel}` : nameTitle}
              maxW={maxW}
              expanded={open}
              selected={open}
              noWindowDrag
              onPress={trigger.toggle}
              onHover={(inside) => inside && preloadBillingScreen()}
            >
              {pausedLabel ? `${displayLabel} · ${pausedLabel}` : displayLabel}
            </Button>
            {connectHint.active ? <HintDot top={5} left={22} ring={tk.c.background} /> : null}
          </box>
          )
        )}
      >
        <SettingsMenuItems destinations={destinations} withPlan={!selfHosted} />
        <MenuSeparator />
        {sessionPaused ? (
          <MenuItem id="settings-menu-sign-in" icon={Icons.nav.CustomLogIn} onSelect={() => openSignInDialogFrom("top_bar")}>
            {t("common.signIn")}
          </MenuItem>
        ) : null}
        <MenuItem id="settings-menu-sign-out" icon={Icons.stella.LogOut} destructive onSelect={() => void (pendingSignOutRef.current = true)}>
          {t("common.signOut")}
        </MenuItem>
      </DropdownMenu>
      {popovers}
    </row>
  );
};
