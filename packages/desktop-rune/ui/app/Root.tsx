import { useCallback, useEffect } from "react";
import { HostWindows } from "../host/HostWindows";
import { PopupMenus } from "../host/PopupMenus";
import type { WindowSnapshot } from "../../host/platform/browser-window";
import { SHELL_TOPBAR_HEIGHT } from "../shell/metrics";
import { useScopedWindowKeyProps, useWindowKeyProps } from "../shell/window-keys";
import { useMenuShortcuts } from "../shell/menu-shortcuts";
import { useWindowDarkMode } from "../theme";
import { useNativeFontSmoothingEnabled } from "@/shared/lib/native-font-smoothing";
import { useInterfacePreferences } from "@/shared/lib/interface-preferences";
import { engine } from "../kit/engine";
import { lazyScreen } from "../kit/lazy";
import { FullWindow } from "./FullWindow";

const AuxWindow = lazyScreen(
  () => import("./AuxWindow"),
  (module) => module.AuxWindow,
);

const renderApp = (w: WindowSnapshot) => (w.mode === "full" ? <FullWindow /> : <AuxWindow snapshot={w} />);

const isViewerWindow = (w: WindowSnapshot) => w.frameName?.startsWith("stella-viewer-") ?? false;

function useEngineReduceMotion() {
  const { reduceMotion } = useInterfacePreferences();
  useEffect(() => {
    engine.reduceMotion(reduceMotion);
  }, [reduceMotion]);
}

export function Root() {
  useEngineReduceMotion();
  useMenuShortcuts();
  const windowKeys = useWindowKeyProps();
  const auxKeys = useScopedWindowKeyProps();
  const dark = useWindowDarkMode();
  const fontSmoothing = useNativeFontSmoothingEnabled() ? ("antialiased" as const) : ("subpixel-antialiased" as const);
  const chrome = useCallback(
    (w: WindowSnapshot) =>
      w.mode === "full"
        ? { titlebar: SHELL_TOPBAR_HEIGHT, titlebarControls: false, dark, fontSmoothing, ...windowKeys }
        : { dark, fontSmoothing, ...auxKeys(w.id) },
    [auxKeys, dark, fontSmoothing, windowKeys],
  );
  if (!stella.host) {
    return (
      <window id="main" dark={dark} fontSmoothing={fontSmoothing} {...windowKeys}>
        <FullWindow />
        <PopupMenus windowId="main" />
      </window>
    );
  }
  return <HostWindows renderApp={renderApp} chrome={chrome} skip={isViewerWindow} />;
}
