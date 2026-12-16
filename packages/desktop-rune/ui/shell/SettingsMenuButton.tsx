import { preloadSettingsScreen } from "@/shell/topbar/nav-surface-preloads";
import { usePostOnboardingHint } from "@/global/onboarding/post-onboarding-hints";
import { IconButton, Icons } from "../kit";
import { useMenuTriggerPress } from "../kit/menu-switch";
import { useT } from "@/shared/i18n";
import { useTokens } from "../theme";
import { AccountMenu } from "./account-menu/AccountMenu";
import { accountMenu, useAccountMenu } from "./account-menu/account-menu-store";

const TRIGGER = "shell-topbar-account-settings-trigger";

/** The account menu for someone who is signed out, beside Sign in. */
export function SettingsMenuButton() {
  const t = useTokens();
  const tr = useT();
  const { open } = useAccountMenu();
  const connectHint = usePostOnboardingHint("connect");
  useMenuTriggerPress(TRIGGER, accountMenu.open);

  return (
    <row noWindowDrag>
      <IconButton
        id={TRIGGER}
        slot="topbar.button"
        about={{ id: TRIGGER }}
        icon={Icons.stella.Settings}
        label={tr("sidebar.account")}
        titleSide="bottom"
        noWindowDrag
        active={open}
        dot={connectHint.active ? t.c.destructive : undefined}
        onPress={accountMenu.toggle}
        onHover={(inside) => inside && preloadSettingsScreen()}
      />
      <AccountMenu anchor={TRIGGER} />
    </row>
  );
}