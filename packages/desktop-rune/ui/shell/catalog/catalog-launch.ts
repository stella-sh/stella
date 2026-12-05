// The catalog App this window opens with (main/services/catalog-launch.ts): read synchronously as the
// window first draws, so a new install downloaded for an App skips setup from the first frame; read
// again when a `stella://app` link changes it.
import { useSyncExternalStore } from "react";
import type { CatalogLaunchState } from "@stella/contracts/catalog-apps";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { whenChatScopeSettled } from "../chat-scope-settled";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import { minimizedTray } from "../dock/minimized-tray-store";

let current: CatalogLaunchState | null | undefined;
const listeners = new Set<() => void>();
let stopChanged: (() => void) | null = null;

const read = (): CatalogLaunchState | null => {
  try {
    return window.desktop?.catalog?.current?.() ?? null;
  } catch {
    return null;
  }
};

const same = (a: CatalogLaunchState | null, b: CatalogLaunchState | null) =>
  a === b || (!!a && !!b && a.id === b.id && a.filePath === b.filePath && a.mode === b.mode && a.title === b.title);

const refresh = () => {
  const next = read();
  if (current !== undefined && same(current, next)) return;
  current = next;
  for (const listener of [...listeners]) listener();
};

const snapshot = (): CatalogLaunchState | null => {
  if (current === undefined) current = read();
  return current;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  stopChanged ??= window.desktop?.catalog?.onChanged?.(refresh) ?? null;
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopChanged?.();
      stopChanged = null;
    }
  };
};

export const useCatalogLaunch = (): CatalogLaunchState | null => useSyncExternalStore(subscribe, snapshot, () => null);

const OPEN_RETRY_MS = 200;
const OPEN_TRIES = 50;

/** Opens the App waiting for the panel (a new install's first launch, a `stella://app` link), once the panel can take it. */
export const openPendingCatalogApp = async (): Promise<void> => {
  // At launch the chat first settles whose chats it shows, which can close the panel's items.
  await whenChatScopeSettled();
  const app = await window.desktop?.catalog?.takeOpen?.().catch(() => null);
  if (!app) return;
  for (let tries = 0; tries < OPEN_TRIES; tries++) {
    try {
      openDisplayPayloadTab({ kind: "canvas-html", filePath: app.filePath, title: app.title, slug: app.id, createdAt: Date.now() });
      return;
    } catch {
      // The panel registers as the app's router mounts.
      await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS));
    }
  }
};
/**
 * The person sent Stella a message while the catalog App covers the chat: the App steps down to the
 * dock (one click brings it back) so they see the reply come in. Only this App; others stay as they are.
 */
export const revealChatOverCatalogApp = (): void => {
  const app = snapshot();
  const open = fileViewer.getSnapshot().fileId;
  if (!app || !open) return;
  const tab = displayTabs.getTabListSnapshot().tabs.find((entry) => entry.id === open);
  const payload = tab?.payload as { filePath?: unknown } | undefined;
  if (payload?.filePath === app.filePath) minimizedTray.minimizeViewer(open);
};
