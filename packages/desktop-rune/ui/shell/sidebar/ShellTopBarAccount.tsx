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
import { Button, DropdownMenu, Icons, MenuItem, MenuSeparator } from "../../kit";
import { useTokens } from "../../theme";
import { useSettingsMenu, type SettingsDestination } from "../topbar/use-settings-menu";
import { useViewport } from "../../kit/viewport";
import { TOPBAR_CAPSULE_PAD, TopBarCapsule, TopBarCircle } from "../topbar/capsule";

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

/** `compact`: the default top bar's round profile button at the start edge (menu opens toward the window's middle). */
export const ShellTopBarAccount = ({ onSignIn, compact = false }: { onSignIn?: () => void; compact?: boolean }) => {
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
    const signIn = (
      <Button
        id="shell-topbar-account-signin"
        slot="topbar.button"
        about={{ id: "shell-topbar-account-signin" }}
        variant="ghost"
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
    return compact ? (
      <TopBarCapsule variant="start" px={TOPBAR_CAPSULE_PAD}>
        {signIn}
      </TopBarCapsule>
    ) : (
      signIn
    );
  }

  const accountName = (user.name ?? user.email ?? t("sidebar.account")).trim() || t("sidebar.account");
  // The bar reads "Account" in the person's language unless they named this account; the name or email stays in the tooltip.
  const displayLabel = nickname.trim() || t("sidebar.account");
  const pausedLabel = sessionPaused ? t("global.sessionPaused.accountLabel") : null;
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

  const accountLabel = pausedLabel ? `${displayLabel}, ${pausedLabel}` : displayLabel;
  const accountTitle = pausedLabel ? `${nameTitle} · ${pausedLabel}` : nameTitle;

  return (
    <row id="shell-topbar-account" h="full" align="center" gap={8} shrink={!compact} minW={compact ? undefined : 0} maxW={compact ? undefined : maxW} noWindowDrag>
      <DropdownMenu
        id="shell-settings-menu"
        open={open}
        onOpenChange={onOpenChange}
        side="bottom"
        align={compact ? "start" : "end"}
        sideOffset={8}
        minW={212}
        returnFocus={false}
        trigger={(trigger) =>
          compact ? (
            <TopBarCircle
              id={trigger.id}
              icon={Icons.stella.User}
              iconSize={16}
              label={accountLabel}
              title={accountTitle}
              active={open}
              expanded={open}
              dot={connectHint.active || sessionPaused ? tk.c.destructive : undefined}
              onPress={trigger.toggle}
              onHover={(inside) => inside && preloadBillingScreen()}
            />
          ) : (
          <box shrink minW={0}>
            <Button
              id={trigger.id}
              slot="topbar.button"
              about={{ id: trigger.id }}
              variant="ghost"
              icon={Icons.stella.Settings}
              label={accountLabel}
              title={accountTitle}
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
        }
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
