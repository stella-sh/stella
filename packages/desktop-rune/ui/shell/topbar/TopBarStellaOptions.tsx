import { memo, useCallback, useState } from "react";
import { useT } from "@/shared/i18n";
import { IconButton } from "../../kit";
import { useMenuTriggerPress } from "../../kit/menu-switch";
import { Panel } from "./chrome";
import { STELLA_MARK_ICON, STELLA_OPTIONS_MENU_W, StellaOptionsMenuBody } from "../dock/StellaOptionsMenu";

/** The Stella mark at the top bar's start: Stella's own switches (desktop pet, live voice, read aloud). It moved here from the dock. */
export const TopBarStellaOptions = memo(function TopBarStellaOptions({ align = "start" }: { align?: "start" | "end" }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);
  useMenuTriggerPress("topbar-stella-options", toggle);
  return (
    <>
      <IconButton
        id="topbar-stella-options"
        slot="topbar.button"
        about={{ id: "topbar-stella-options" }}
        icon={STELLA_MARK_ICON}
        label={t("shell.dock.stella")}
        titleSide="bottom"
        noWindowDrag
        active={open}
        onPress={toggle}
      />
      <Panel id="topbar-stella-options-panel" anchor="topbar-stella-options" open={open} onClose={close} side="bottom" align={align} w={STELLA_OPTIONS_MENU_W} label={t("shell.dock.stella")}>
        <StellaOptionsMenuBody />
      </Panel>
    </>
  );
});