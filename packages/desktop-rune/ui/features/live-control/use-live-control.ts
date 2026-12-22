import { useEffect, useState } from "react";
import type { LiveState } from "@stella/contracts/desktop/live-control";
import type { DesktopApi } from "../../../host/services/desktop-api";

export type LiveControlApi = DesktopApi["liveControl"];

/** Opens Live control from Stella's own window. */
export const openLiveControl = (): void => {
  void window.desktop?.liveControl?.open().catch((error: unknown) => console.warn("[live-control]", error));
};
export const liveControlAvailable = (): boolean => (window.desktop?.platform === "darwin" || window.desktop?.platform === "win32") && Boolean(window.desktop.liveControl);

/** The running session as this window sees it. Null while it is off. */
export function useLiveControl(api: LiveControlApi | undefined): LiveState | null {
  const [state, setState] = useState<LiveState | null>(null);
  useEffect(() => {
    if (!api) return;
    let revision = -1;
    const take = (next: LiveState) => {
      if (next.revision < revision) return;
      revision = next.revision;
      setState(next.status === "off" ? null : next);
    };
    const off = api.onChanged(take);
    void api.status().then(take, () => undefined);
    return off;
  }, [api]);
  return state;
}