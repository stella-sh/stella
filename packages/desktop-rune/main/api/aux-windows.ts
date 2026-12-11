// The overlay (region capture, window highlights) and the viewer windows pulled out of Stella.
// Their controllers come up with the app shell; until then, and once they're gone, calls do nothing.

import type { IpcPoint } from "@stella/contracts/desktop/desktop-types";
import type {
  ViewerWindowAct,
  ViewerWindowMove,
  ViewerWindowTicket,
} from "@stella/contracts/desktop/viewer-window";
import type { OverlayWindowController } from "../windows/overlay-window.js";
import type { ViewerWindowController } from "../windows/viewer-windows.js";
import { fromWindow, notify, notifyFromWindow, subscribe } from "./define.js";
import {
  overlayEndRegionCapture,
  overlayStartRegionCapture,
  overlayWindowHighlight,
  viewerWindowClosed,
} from "./events.js";

type AuxWindowsApiOptions = {
  getOverlay: () => OverlayWindowController | null;
  getViewerWindows: () => ViewerWindowController | null;
};

export const createAuxWindowsApi = (options: AuxWindowsApiOptions) => {
  const overlay = () => {
    const controller = options.getOverlay();
    return controller?.isLive() ? controller : null;
  };
  return {
    overlay: {
      setInteractive: notify((interactive: boolean) => {
        overlay()?.handleOverlaySetInteractive(interactive);
      }),
      hideWindowHighlight: notify(() => {
        overlay()?.handleOverlayHideWindowHighlight();
      }),
      previewWindowHighlightAtPoint: notify((point: IpcPoint) => {
        overlay()?.handleOverlayPreviewWindowHighlightAtPoint(point);
      }),
      onWindowHighlight: subscribe(overlayWindowHighlight),
      onStartRegionCapture: subscribe(overlayStartRegionCapture),
      onEndRegionCapture: subscribe(overlayEndRegionCapture),
    },
    viewerWindow: {
      prepare: fromWindow(
        (caller, request: { background: string }): ViewerWindowTicket | null =>
          options.getViewerWindows()?.prepare(caller, request) ?? null,
      ),
      move: notifyFromWindow((caller, move: ViewerWindowMove) => {
        options.getViewerWindows()?.move(caller, move);
      }),
      act: notifyFromWindow((caller, act: ViewerWindowAct) => {
        options.getViewerWindows()?.act(caller, act);
      }),
      onClosed: subscribe(viewerWindowClosed),
    },
  };
};
