import { engine, type NativeMenuItem } from "./engine";

export type ContextMenuItem =
  | { id: string; label: string; enabled?: boolean; checked?: boolean; accelerator?: string; run?: () => void; submenu?: ContextMenuItem[] }
  | { separator: true };

function toNative(list: ContextMenuItem[]): NativeMenuItem[] {
  return list.map((it) =>
    "separator" in it
      ? { type: "separator" }
      : {
          id: it.id,
          label: it.label,
          enabled: it.enabled,
          checked: it.checked,
          accelerator: it.accelerator,
          ...(it.checked !== undefined ? { type: "checkbox" as const } : {}),
          ...(it.submenu ? { type: "submenu" as const, submenu: toNative(it.submenu) } : {}),
        },
  );
}

function handlerFor(list: ContextMenuItem[], id: string): (() => void) | undefined {
  for (const it of list) {
    if ("separator" in it) continue;
    if (it.id === id) return it.run;
    const sub = it.submenu && handlerFor(it.submenu, id);
    if (sub) return sub;
  }
  return undefined;
}

export async function showContextMenu(items: ContextMenuItem[], at: { x: number; y: number; window?: string } | { anchor: string; window?: string }): Promise<string | null> {
  const chosen = await engine.popupMenu(toNative(items), at);
  if (chosen) handlerFor(items, chosen)?.();
  return chosen;
}
