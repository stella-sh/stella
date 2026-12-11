// Pop-up menus drawn in their window where the system has none (Linux): `menu.popup` and the web
// views' own menus (host/services/drawn-menus.ts). The open one drops from its point or element.

import { useState, useSyncExternalStore, type ReactNode } from "react";
import { DropdownMenu, MenuCheckboxItem, MenuItem, MenuLabel, MenuSeparator } from "../kit";
import { topModalRaise } from "../kit/overlay-floor";
import { layer, UserTheme } from "../theme";
import { drawnMenus, type DrawnMenu } from "../../host/services/drawn-menus";
import type { MenuItem as Item } from "../../host/bridge";

export function PopupMenus({ windowId }: { windowId: string }) {
  const menus = useSyncExternalStore(drawnMenus.subscribe, drawnMenus.pending);
  const menu = menus.find((m) => (m.window ?? "main") === windowId);
  return menu ? <UserTheme><PopupMenu key={menu.id} menu={menu} /></UserTheme> : null;
}

function PopupMenu({ menu }: { menu: DrawnMenu }) {
  const id = `drawn-menu-${menu.id}`;
  const pick = (picked: string | null) => drawnMenus.answer(menu.id, picked);
  const at = "anchor" in menu.at ? null : menu.at;
  // Drawn beside the app, not inside what it was opened from (a field in a dialog, a page in a
  // lightbox): it goes above everything on screen, as a system menu does.
  const [base] = useState(() => Math.max(layer.contextMenu, topModalRaise() + 3));
  return (
    <DropdownMenu
      id={id}
      open
      onOpenChange={(open) => { if (!open) pick(null); }}
      sideOffset={"anchor" in menu.at ? 4 : 0}
      minW={Math.max(180, menu.minWidth ?? 0)}
      maxH={480}
      returnFocus={menu.returnFocus ?? false}
      livePages={menu.page}
      layer={base}
      trigger={(t) => at
        ? <box id={t.id} fixed absolute={{ left: at.x, top: at.y }} w={1} h={1} />
        : null}
      anchorTo={"anchor" in menu.at ? menu.at.anchor : undefined}
    >
      {items(menu.items, pick, id)}
    </DropdownMenu>
  );
}

/** The menu's rows; a submenu's items follow its title, indented under it. */
function items(list: Item[], pick: (id: string) => void, key: string): ReactNode[] {
  const visible = list.filter((it) => it.visible !== false);
  return visible.flatMap((it, i): ReactNode[] => {
    const k = `${key}-${i}`;
    if (it.type === "separator") return i === 0 || i === visible.length - 1 ? [] : [<MenuSeparator key={k} />];
    if (it.submenu) return [<MenuLabel key={k}>{it.label ?? ""}</MenuLabel>, ...items(it.submenu, pick, k)];
    const disabled = it.enabled === false;
    const select = () => { if (it.id) pick(it.id); };
    return it.type === "checkbox" || it.type === "radio" || it.checked !== undefined
      ? [<MenuCheckboxItem key={k} id={k} checked={!!it.checked} disabled={disabled} onCheckedChange={select}>{it.label ?? ""}</MenuCheckboxItem>]
      : [<MenuItem key={k} id={k} disabled={disabled} onSelect={select}>{it.label ?? ""}</MenuItem>];
  });
}
