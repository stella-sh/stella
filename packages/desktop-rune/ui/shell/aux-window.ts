import { createContext, useContext } from "react";
import type { WindowSnapshot } from "../../host/platform/browser-window";
import type { DesktopApi } from "../../host/services/desktop-api";

/** The window an aux tree (companion, overlay) draws into, and that window's own desktop API (`window.desktop`). */
export type AuxWindow = { snapshot: WindowSnapshot; api: DesktopApi | null };

const Context = createContext<AuxWindow | null>(null);
export const AuxWindowProvider = Context.Provider;

export function useAuxWindow(): AuxWindow {
  const value = useContext(Context);
  if (!value) throw new Error("useAuxWindow outside an aux window");
  return value;
}
