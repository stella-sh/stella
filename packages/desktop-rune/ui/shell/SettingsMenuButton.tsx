import { useState } from "react";
import { preloadSettingsScreen } from "@/shell/topbar/nav-surface-preloads";
import { useSettingsDialogOpen } from "@/shell/settings-dialog-store";
import { DropdownMenu, IconButton, Icons } from "../kit";
import { useT } from "@/shared/i18n";
import { useTokens } from "../theme";
import { useSettingsMenu } from "./topbar/use-settings-menu";
import { SettingsMenuItems } from "./sidebar/ShellTopBarAccount";
import { TopBarCircle } from "./topbar/capsule";

/** `round`: the default top bar's glass circle at the start edge (menu opens toward the window's middle). */
export function SettingsMenuButton({ id = "shell-topbar-account-settings", showActiveState = false, round = false }: { id?: string; showActiveState?: boolean; round?: boolean }) {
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
        align={round ? "start" : "end"}
        sideOffset={8}
        trigger={(trigger) =>
          round ? (
            <TopBarCircle
              id={trigger.id}
              icon={Icons.stella.Settings}
              iconSize={16}
              label={tr("settings.title")}
              active={(showActiveState && active) || menuOpen}
              expanded={menuOpen}
              dot={connectHint.active ? t.c.destructive : undefined}
              onPress={trigger.toggle}
              onHover={(inside) => inside && preloadSettingsScreen()}
            />
          ) : (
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
          )
        }
      >
        <SettingsMenuItems destinations={destinations} withPlan={false} />
      </DropdownMenu>
      {popovers}
    </row>
  );
}
