import { Surface } from "../looks/seams";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { DropdownMenu, Icons, MenuItem, withStroke, type IconData } from "../kit";
import { useTokens } from "../theme";
import { chromeGlass, GlassSheen } from "./glass";
import { GroupIcon } from "./topbar/chrome";

const MAXIMIZE_STATE_SYNC_DELAY_MS = 50;
const BUTTON_SIZE = 32;

/** Crisp rounded window-frame icon matching the top-bar Liquid Glass window button. */
const WINDOW_MENU_ICON: IconData = {
  name: "shell/window-menu",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><line x1="3.5" y1="9.5" x2="20.5" y2="9.5"/></g>`,
};

/**
 * Single circular Liquid Glass window-controls button opening a menu for
 * Close / Expand / Minimize. Placed on the left on macOS and on the right on Windows & Linux.
 */
export function WindowControls({ align = "start" }: { align?: "start" | "end"; useWindowsIcons?: boolean }) {
  const t = useT();
  const tk = useTokens();
  const m = chromeGlass(tk).controls;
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
      sideOffset={-BUTTON_SIZE}
      replace
      minW={164}
      returnFocus={false}
      trigger={(trigger) => (
        <Surface slot="topbar.capsule" as="box" variant="window"
          id={trigger.id}
          role="button"
          label="Window controls"
          title="Window"
          titleSide="bottom"
          focusable
          noWindowDrag
          w={BUTTON_SIZE}
          h={BUTTON_SIZE}
          center
          shrink={false}
          radius={BUTTON_SIZE / 2}
          fx={m.fx}
          fill={m.fill}
          border={m.border}
          shadows={m.shadows}
          hoverGroup
          focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: BUTTON_SIZE / 2 }}
          onPress={trigger.toggle}
        >
          <GlassSheen radius={BUTTON_SIZE / 2} />
          <GroupIcon
            icon={WINDOW_MENU_ICON}
            size={15}
            color={open ? tk.c.textStrong : tk.c.textBase}
            hoverColor={tk.c.textStrong}
          />
        </Surface>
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
        {isMaximized ? t("shell.windowControls.restore") : "Expand"}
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
