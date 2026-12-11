// Host services for the windowed app: main's services on the platform (host/platform), then the
// browser globals and `window.desktop` (the desktop services' API) of its main window, kept in step with that window
// (focus, visibility, size, OS appearance).

import { installDom, type DomHost } from "../dom";
import { hostWindows, openWindowFrom, type BrowserWindow } from "../platform/browser-window";
import { engine } from "../platform/engine";
import { clipboard, nativeTheme, shell } from "../platform/native";
import { nativeImage } from "../platform/native-image";
import { primaryDisplaySync } from "../platform/screen";
import { UiEventListeners } from "../platform/ui-events";
import { installQuitHandling } from "./quit";
import { bootMain, type MainBootOptions } from "./main-boot";
import { scopeDisposerMethod, scopeSubscriptions } from "./ui-scope";
import { bootMark } from "./boot-trace";
import { desktopApiFor, firstAppWindow, uiStateSnapshot, type DesktopApi } from "./desktop-api";

export type RuneServices = { api: DesktopApi; window: BrowserWindow; dom: DomHost };

const viewportOf = (win: BrowserWindow) => {
  const bounds = win.getBounds();
  return { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y, devicePixelRatio: primaryDisplaySync().scaleFactor };
};

export async function bootRuneServices(options: MainBootOptions): Promise<RuneServices> {
  scopeDisposerMethod(UiEventListeners.prototype, "on");
  await bootMain(options);
  installQuitHandling();
  bootMark("main-ready");
  const win = await firstAppWindow();
  bootMark("first-window");
  if (engine()) hostWindows.bindMain(win);
  const contents = win.webContents;
  const api = desktopApiFor(contents);

  const dom = installDom({
    url: contents.getURL(),
    appearance: { dark: nativeTheme.shouldUseDarkColors, reducedMotion: nativeTheme.prefersReducedMotion },
    viewport: viewportOf(win),
    uiState: {
      snapshot: () => uiStateSnapshot(contents),
      apply: (changes) => api.uiState.apply(changes),
      clear: () => api.uiState.clear(),
      onChanged: (listener) => api.uiState.onChanged(listener),
    },
    clipboard: {
      readText: async () => (await engine()?.clipboard.readText().catch(() => null)) ?? clipboard.readText(),
      writeText: async (text) => clipboard.writeText(text),
      readImagePng: async () => {
        const png = await engine()?.clipboard.readImage().catch(() => null);
        return png ? new Uint8Array(png) : null;
      },
      writeImagePng: async (png) => clipboard.writeImage(nativeImage.createFromBuffer(Buffer.from(png))),
    },
    openExternal: (url) => void shell.openExternal(url),
    open: (url, target, features) => { openWindowFrom(win, url, target, features); return null; },
    reload: () => contents.reload(),
  });

  const g = globalThis as Record<string, unknown>;
  (await import("./local-owner")).startLocalOwner();
  if (engine()) (await import("./p2p")).startP2p(api);
  // What the UI subscribes to belongs to its generation, whatever host code routes the call (ui-scope.ts).
  g.desktop = scopeSubscriptions(api);
  Object.defineProperty(g, "__stellaUiState", { configurable: true, get: () => uiStateSnapshot(contents) });

  nativeTheme.on("updated", () => dom.setAppearance({ dark: nativeTheme.shouldUseDarkColors, reducedMotion: nativeTheme.prefersReducedMotion }));
  win.on("focus", () => dom.setFocused(true));
  win.on("blur", () => dom.setFocused(false));
  dom.setFocused(win.isFocused());
  win.on("show", () => dom.setVisible(true));
  win.on("hide", () => dom.setVisible(false));
  win.on("minimize", () => dom.setVisible(false));
  win.on("restore", () => dom.setVisible(true));
  win.on("resize", () => dom.setViewport(viewportOf(win)));
  win.on("move", () => dom.setViewport(viewportOf(win)));

  bootMark("dom");
  return { api, window: win, dom };
}
