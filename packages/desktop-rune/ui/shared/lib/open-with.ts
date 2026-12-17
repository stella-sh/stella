import type { MenuAction, MenuItem } from "@/chat/context-menu";
import { showOpenPathError } from "@/features/chat/lib/open-local-path";
import { translateNow as t } from "@/shared/i18n";
import type { ExternalOpeners } from "@stella/contracts/desktop/external-openers";

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 128;
/** A menu opens within this, with the chooser alone while the system is still listing apps. */
const MENU_WAIT_MS = 180;
const cache = new Map<string, { at: number; openers: Promise<ExternalOpeners> }>();

const NONE: ExternalOpeners = { apps: [], choose: false };

const cacheKey = (filePath: string): string => {
  const base = filePath.split(/[\\/]/).pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? `ext:${base.slice(dot + 1).toLowerCase()}` : `path:${filePath}`;
};

/** The apps on this computer that open a file, its default app first. */
export const openersFor = (filePath: string): Promise<ExternalOpeners> => {
  const list = window.desktop?.system?.listExternalOpeners;
  if (!list) return Promise.resolve(NONE);
  const key = cacheKey(filePath);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at <= CACHE_TTL_MS) return hit.openers;
  const openers = list(filePath).catch(() => {
    cache.delete(key);
    return NONE;
  });
  cache.delete(key);
  cache.set(key, { at: Date.now(), openers });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return openers;
};

/** Opens a file in one of `openersFor`'s apps, or (null) in one the person picks. */
export const openWith = async (filePath: string, appId: string | null): Promise<void> => {
  const result = await window.desktop?.system?.openWithExternal?.(filePath, appId).catch(() => null);
  if (result && !result.ok && result.error) showOpenPathError(result.error);
};

/** "Open with" for a file's menu: its apps and the system's chooser, or null where there is neither. */
export const openWithMenuItem = async (filePath: string): Promise<MenuItem | null> => {
  const slow = new Promise<ExternalOpeners>((resolve) => window.setTimeout(() => resolve({ apps: [], choose: window.desktop?.platform !== "linux" }), MENU_WAIT_MS));
  const { apps, choose } = await Promise.race([openersFor(filePath), slow]);
  const items: MenuItem[] = apps.map((app): MenuAction => ({ label: app.label, run: () => openWith(filePath, app.id) }));
  if (choose) {
    if (items.length > 0) items.push("separator");
    items.push({ label: t("contextMenu.openWithOther"), run: () => openWith(filePath, null) });
  }
  return items.length > 0 ? { label: t("contextMenu.openWith"), items } : null;
};