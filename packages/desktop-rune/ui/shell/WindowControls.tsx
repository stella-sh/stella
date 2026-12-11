import { useCallback, useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { DropdownMenu, IconButton, Icons, MenuItem, withStroke, type IconData } from "../kit";
import { TOPBAR_CIRCLE, TopBarCircle } from "./topbar/capsule";

const MAXIMIZE_STATE_SYNC_DELAY_MS = 50;

const WINDOW_MENU_ICON: IconData = {
  name: "shell/window-menu",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><line x1="3.5" y1="9.5" x2="20.5" y2="9.5"/></g>`,
};

/** `bare`: a plain top-bar icon button instead of the glass circle. */
export function WindowControls({ align = "start", bare = false }: { align?: "start" | "end"; useWindowsIcons?: boolean; bare?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);

  const updateMaximizedState = useCallback(() => {
    const promise = window.desktop?.window.isMaximized?.();
    if (!promise) return;
    void promise.then((maximized) => setIsMaximized(Boolean(maximized)));
  }, []);

  useEffect(() => updateMaximizedState(), [updateMaximizedState]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (next) updateMaximizedState();
    },
    [updateMaximizedState],
  );

  return (
    <DropdownMenu
      id="shell-topbar-window-controls"
      open={open}
      onOpenChange={handleOpenChange}
      side="bottom"
      align={align}
      sideOffset={bare ? 6 : -TOPBAR_CIRCLE}
      replace
      minW={164}
      returnFocus={false}
      trigger={(trigger) => bare ? (
        <IconButton
          id={trigger.id}
          slot="topbar.button"
          about={{ id: trigger.id }}
          icon={WINDOW_MENU_ICON}
          label={t("shell.windowControls.label")}
          title={t("shell.windowControls.title")}
          titleSide="bottom"
          noWindowDrag
          active={open}
          expanded={open}
          onPress={trigger.toggle}
        />
      ) : (
        <TopBarCircle
          id={trigger.id}
          icon={WINDOW_MENU_ICON}
          label={t("shell.windowControls.label")}
          title={t("shell.windowControls.title")}
          active={open}
          expanded={open}
          onPress={trigger.toggle}
        />
      )}
    >
      <MenuItem
        id="wc-close"
        icon={withStroke(Icons.stella.X, 1.75)}
        onSelect={() => window.desktop?.window.close?.()}
      >
        {t("common.close")}
      </MenuItem>
      <MenuItem
        id="wc-maximize"
        icon={withStroke(isMaximized ? Icons.stella.Square : Icons.stella.Maximize2, 1.75)}
        onSelect={() => {
          window.desktop?.window.maximize?.();
          window.setTimeout(updateMaximizedState, MAXIMIZE_STATE_SYNC_DELAY_MS);
        }}
      >
        {isMaximized ? t("shell.windowControls.restore") : t("shell.windowControls.expand")}
      </MenuItem>
      <MenuItem
        id="wc-minimize"
        icon={withStroke(Icons.stella.Minus, 1.75)}
        onSelect={() => window.desktop?.window.minimize?.()}
      >
        {t("shell.windowControls.minimize")}
      </MenuItem>
    </DropdownMenu>
  );
}
