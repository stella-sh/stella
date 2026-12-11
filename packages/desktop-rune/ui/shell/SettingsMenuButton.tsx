import { useState } from "react";
import { preloadSettingsScreen } from "@/shell/topbar/nav-surface-preloads";
import { useSettingsDialogOpen } from "@/shell/settings-dialog-store";
import { DropdownMenu, IconButton, Icons } from "../kit";
import { useT } from "@/shared/i18n";
import { useTokens } from "../theme";
import { useSettingsMenu } from "./topbar/use-settings-menu";
import { SettingsMenuItems } from "./sidebar/ShellTopBarAccount";

export function SettingsMenuButton({ id = "shell-topbar-account-settings", showActiveState = false, align = "end" }: { id?: string; showActiveState?: boolean; align?: "start" | "end" }) {
  const t = useTokens();
  const tr = useT();
  const settingsOpen = useSettingsDialogOpen();
  const [menuOpen, setMenuOpen] = useState(false);
  const { destinations, connectHint, applyPendingPopover, popovers } = useSettingsMenu(`${id}-trigger`);
  const active = settingsOpen || menuOpen;

  return (
    <row noWindowDrag>
      <DropdownMenu
        id={id}
        open={menuOpen}
        onOpenChange={(next) => {
          setMenuOpen(next);
          if (!next) queueMicrotask(applyPendingPopover);
        }}
        side="bottom"
        align={align}
        sideOffset={8}
        trigger={(trigger) => (
          <IconButton
            id={trigger.id}
            slot="topbar.button"
            about={{ id: trigger.id }}
            icon={Icons.stella.Settings}
            label={tr("settings.title")}
            titleSide="bottom"
            noWindowDrag
            active={(showActiveState && active) || menuOpen}
            dot={connectHint.active ? t.c.destructive : undefined}
            onPress={trigger.toggle}
            onHover={(inside) => inside && preloadSettingsScreen()}
          />
        )}
      >
        <SettingsMenuItems destinations={destinations} withPlan={false} />
      </DropdownMenu>
      {popovers}
    </row>
  );
}
