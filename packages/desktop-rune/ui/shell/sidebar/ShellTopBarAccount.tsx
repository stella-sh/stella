import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { useT } from "@/shared/i18n";
import { preloadAuthDialog, preloadBillingScreen } from "@/shell/topbar/nav-surface-preloads";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCurrentUser } from "@/global/auth/hooks/use-current-user";
import { useNickname } from "@/global/auth/hooks/use-nickname";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { usePostOnboardingHint } from "@/global/onboarding/post-onboarding-hints";
import { Button, IconButton, Icons } from "../../kit";
import { useMenuTriggerPress } from "../../kit/menu-switch";
import { useViewport } from "../../kit/viewport";
import { radius, useTokens } from "../../theme";
import { AccountMenu } from "../account-menu/AccountMenu";
import { accountMenu, useAccountMenu } from "../account-menu/account-menu-store";

const TRIGGER = "shell-settings-menu-trigger";

function HintDot({ ring }: { ring: string }) {
  const t = useTokens();
  return <box absolute={{ top: 5, left: 22 }} w={6} h={6} radius={radius.full} fill={t.c.destructive} shadows={[{ spread: 1.5, color: ring }]} inert />;
}

export const ShellTopBarAccount = ({ onSignIn, iconOnly = false }: { onSignIn?: () => void; iconOnly?: boolean }) => {
  const t = useT();
  const tk = useTokens();
  const { user: accountUser, hasConnectedAccount } = useCurrentUser();
  const { user: sessionUser, isLoading: sessionIsLoading } = useAuthSessionState();
  const maxW = useViewport((w) => Math.min(240, w * 0.32));
  const { nickname } = useNickname();
  const sessionPaused = useAuthBootstrapState().status === "reauth_required";
  const selfHosted = useSelfHostedServer();
  const connectHint = usePostOnboardingHint("connect");
  const { open } = useAccountMenu();
  useMenuTriggerPress(hasConnectedAccount ? TRIGGER : undefined, accountMenu.open);
  const user = { email: accountUser?.email ?? sessionUser?.email ?? undefined, name: accountUser?.name ?? sessionUser?.name ?? undefined };

  if (!hasConnectedAccount && sessionIsLoading) return null;

  if (!hasConnectedAccount) {
    return (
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
  }

  const accountName = (user.name ?? user.email ?? t("sidebar.account")).trim() || t("sidebar.account");
  // The bar reads "Account" in the person's language unless they named this account; the name or email stays in the tooltip.
  const displayLabel = nickname.trim() || t("sidebar.account");
  const pausedLabel = sessionPaused ? t("global.sessionPaused.accountLabel") : null;
  const nameTitle = displayLabel === accountName ? accountName : `${displayLabel} · ${accountName}`;

  return (
    <row id="shell-topbar-account" h="full" align="center" gap={8} shrink minW={0} maxW={maxW} noWindowDrag>
      <box shrink minW={0}>
        {iconOnly ? (
          <IconButton
            id={TRIGGER}
            slot="topbar.button"
            about={{ id: TRIGGER }}
            icon={Icons.stella.Settings}
            label={pausedLabel ? `${displayLabel}, ${pausedLabel}` : displayLabel}
            title={pausedLabel ? `${nameTitle} · ${pausedLabel}` : nameTitle}
            active={open}
            noWindowDrag
            onPress={accountMenu.toggle}
            onHover={(inside) => inside && !selfHosted && preloadBillingScreen()}
          />
        ) : <Button
          id={TRIGGER}
          slot="topbar.button"
          about={{ id: TRIGGER }}
          variant="ghost"
          icon={Icons.stella.Settings}
          label={pausedLabel ? `${displayLabel}, ${pausedLabel}` : displayLabel}
          title={pausedLabel ? `${nameTitle} · ${pausedLabel}` : nameTitle}
          maxW={maxW}
          expanded={open}
          selected={open}
          noWindowDrag
          onPress={accountMenu.toggle}
          onHover={(inside) => inside && !selfHosted && preloadBillingScreen()}
        >
          {pausedLabel ? `${displayLabel} · ${pausedLabel}` : displayLabel}
        </Button>}
        {connectHint.active ? <HintDot ring={tk.c.background} /> : null}
      </box>
      <AccountMenu anchor={TRIGGER} />
    </row>
  );
};