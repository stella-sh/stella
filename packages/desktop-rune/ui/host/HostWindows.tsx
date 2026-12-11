// Electron main's windows as engine `<window>`s. The app root renders `<HostWindows>` and decides
// what an app window shows for its mode; web windows get a `<webview>` on the window's session,
// Chromium pages (in-app browser tabs in a WebContentsView, popups they open) are drawn from their
// frames where main placed them, and every window draws the message boxes main raises for it.

import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { EngineWindowContext } from "./engine-window";
import type { WindowSnapshot } from "../../host/platform/browser-window";
import { MessageBoxes } from "./MessageBoxes";
import { PopupMenus } from "./PopupMenus";
import { MediaWindow } from "./MediaWebView";
import { fixed } from "@/theme";

const noWindows: WindowSnapshot[] = [];
const noSubscribe = () => () => {};

export function useHostWindows(): WindowSnapshot[] {
  const host = stella.host;
  return useSyncExternalStore(host?.windows.subscribe ?? noSubscribe, host?.windows.snapshot ?? (() => noWindows));
}

export type HostWindowsProps = {
  /** What an app (`stella-app:`) window shows; `null` leaves the window empty. */
  renderApp(window: WindowSnapshot): ReactNode;
  /** Windows to leave out (for example ones the app draws itself). */
  skip?(window: WindowSnapshot): boolean;
  /** Extra `<window>` props for an app window (custom titlebar, traffic-light inset, chrome scheme). */
  chrome?(window: WindowSnapshot): WindowChrome | undefined;
};

export type WindowChrome = { titlebar?: number; titlebarControls?: boolean; trafficLights?: [number, number]; dark?: boolean; fontSmoothing?: "antialiased" | "subpixel-antialiased"; keys?: string[]; onKey?: (e: import("../../host/rune-jsx/props").KeyEvent) => void };

export function HostWindows({ renderApp, skip, chrome }: HostWindowsProps) {
  const windows = useHostWindows().filter((w) => !w.drawsNothing && !skip?.(w));
  return (
    <>
      <MediaWindow />
      {windows.map((w) => <HostWindowEntry key={w.id} window={w} renderApp={renderApp} chrome={chrome} />)}
    </>
  );
}

type EntryProps = { window: WindowSnapshot } & Pick<HostWindowsProps, "renderApp" | "chrome">;

const sameViews = (a: WindowSnapshot["views"], b: WindowSnapshot["views"]) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.contentsId !== y.contentsId ||
      x.url !== y.url ||
      x.visible !== y.visible ||
      x.browser !== y.browser ||
      x.bounds.x !== y.bounds.x ||
      x.bounds.y !== y.bounds.y ||
      x.bounds.width !== y.bounds.width ||
      x.bounds.height !== y.bounds.height
    ) return false;
  }
  return true;
};

/** Snapshots that differ at most in the window's own bounds, which its tree never reads: the
 *  engine owns a live window's size, and `HostWindow` takes bounds only to open it. */
const sameButBounds = (a: WindowSnapshot, b: WindowSnapshot) =>
  a === b ||
  (a.id === b.id &&
    a.engineId === b.engineId &&
    a.contentsId === b.contentsId &&
    a.kind === b.kind &&
    a.mode === b.mode &&
    a.url === b.url &&
    a.title === b.title &&
    a.visible === b.visible &&
    a.focusable === b.focusable &&
    a.alwaysOnTop === b.alwaysOnTop &&
    a.activate === b.activate &&
    a.opacity === b.opacity &&
    a.ignoreMouseEvents === b.ignoreMouseEvents &&
    a.forwardMouseEvents === b.forwardMouseEvents &&
    a.minWidth === b.minWidth &&
    a.minHeight === b.minHeight &&
    a.maxWidth === b.maxWidth &&
    a.maxHeight === b.maxHeight &&
    a.resizable === b.resizable &&
    a.frameless === b.frameless &&
    a.transparent === b.transparent &&
    a.backgroundColor === b.backgroundColor &&
    a.skipTaskbar === b.skipTaskbar &&
    a.windowKind === b.windowKind &&
    a.fullscreen === b.fullscreen &&
    a.reloadToken === b.reloadToken &&
    a.zoom === b.zoom &&
    a.parentId === b.parentId &&
    a.openerId === b.openerId &&
    a.frameName === b.frameName &&
    a.modal === b.modal &&
    a.browser === b.browser &&
    a.drawsNothing === b.drawsNothing &&
    sameViews(a.views, b.views));

/** One of `HostWindows`' windows, rendered again only when its own snapshot changes in a way its
 *  tree reads: resizing a window (a new snapshot every step) renders no window's tree. */
const HostWindowEntry = memo(function HostWindowEntry({ window: w, renderApp, chrome }: EntryProps) {
  return (
    <HostWindow window={w} chrome={w.kind === "app" ? chrome?.(w) : undefined}>
      {w.browser ? <HostBrowserView contentsId={w.contentsId} w="full" h="full" /> : w.kind === "app" ? renderApp(w) : <HostWebView window={w} />}
    </HostWindow>
  );
}, (a: EntryProps, b: EntryProps) => a.renderApp === b.renderApp && a.chrome === b.chrome && sameButBounds(a.window, b.window));

export function HostWindow({ window: w, chrome, children }: { window: WindowSnapshot; chrome?: WindowChrome; children?: ReactNode }) {
  useEffect(() => {
    stella.host?.mounted(w.engineId);
    return () => stella.host?.unmounted(w.engineId);
  }, [w.engineId]);
  // Bounds only open the window: setBounds reaches the engine itself, and passing later bounds
  // would echo the window's own resizes back after newer ones.
  const [b] = useState(w.bounds);
  return (
    <window
      id={w.engineId}
      kind={w.windowKind}
      title={w.title || "Stella"}
      w={b.width}
      h={b.height}
      position={w.engineId === "main" ? undefined : [b.x, b.y]}
      minSize={w.minWidth || w.minHeight ? [w.minWidth ?? 0, w.minHeight ?? 0] : undefined}
      maxSize={w.maxWidth || w.maxHeight ? [w.maxWidth ?? 100000, w.maxHeight ?? 100000] : undefined}
      resizable={w.resizable}
      frameless={w.frameless}
      transparent={w.transparent}
      alwaysOnTop={w.alwaysOnTop}
      clickThrough={w.ignoreMouseEvents}
      forwardMouse={w.forwardMouseEvents}
      visible={w.visible}
      activate={w.activate}
      bg={w.transparent ? fixed.clear : w.backgroundColor}
      zoom={w.zoom === 1 ? undefined : w.zoom}
      {...chrome}
    >
      <EngineWindowContext.Provider value={w.engineId}>{children}</EngineWindowContext.Provider>
      {w.views.filter((v) => v.browser && v.visible && v.bounds.width > 0 && v.bounds.height > 0).map((v) => (
        <HostBrowserView
          key={v.contentsId}
          contentsId={v.contentsId}
          fixed
          absolute={{ left: v.bounds.x, top: v.bounds.y }}
          w={v.bounds.width}
          h={v.bounds.height}
        />
      ))}
      <MessageBoxes windowId={w.id} isMain={w.engineId === "main"} />
      <PopupMenus windowId={w.engineId} />
    </window>
  );
}

export function HostWebView({ window: w }: { window: WindowSnapshot }) {
  const web = stella.host?.web;
  if (!web || !w.url) return null;
  const id = web.elementId(w.contentsId);
  return (
    <webview
      id={id}
      w="full"
      h="full"
      url={w.url}
      protocols={web.schemes(w.contentsId)}
      onRequest={(r) => web.request(w.contentsId, r)}
      onNavigate={(e) => web.navigated(w.contentsId, e.url, (e as { mainFrame?: boolean }).mainFrame)}
      onTitle={(title) => web.titled(w.contentsId, title)}
      onLoad={(e) => web.loaded(w.contentsId, e.phase, e.url, e.kept)}
      onMessage={(m) => web.message(w.contentsId, m.data)}
    />
  );
}

type BrowserViewLayout = { w: number | "full"; h: number | "full"; fixed?: boolean; absolute?: { left: number; top: number } };

/** A Chromium page: its frames on a `<surface>`, with the user's pointer, wheel and keys sent back to it. */
export function HostBrowserView({ contentsId, ...layout }: { contentsId: number } & BrowserViewLayout) {
  const [src, setSrc] = useState<string | undefined>(undefined);
  useEffect(() => stella.host?.browser.frames(contentsId, setSrc), [contentsId]);
  const browser = stella.host?.browser;
  return (
    <surface
      src={src}
      fit="stretch"
      fill={fixed.white}
      focusable
      onPointer={(pointer) => browser?.surface(contentsId, { pointer })}
      onWheel={(wheel) => browser?.surface(contentsId, { wheel })}
      onKeyRaw={(key) => browser?.surface(contentsId, { key })}
      {...layout}
    />
  );
}
