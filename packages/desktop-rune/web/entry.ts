import "./globals";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { createStore, makeUseStore } from "../host/store";
import { installSheet } from "./dom/sheet";
import { pressedByKeys } from "./dom/host";
import { modalOpen } from "./dom/overlay";
import { onEngineEvent, startSelectionEvents, webEngine } from "./engine";
import { webViews } from "./views";
import { removeLaunchSplash } from "../ui/shell/launch-splash";
import { adoptStaticHome } from "./static-home/adopt";

installSheet();
const store = createStore({ dark: true, sidebarOpen: true, draft: "", activeChat: "", error: null, swaps: 0, lastSwapMs: null, preview: null });
(globalThis as Record<string, unknown>).stella = {
  store,
  useStore: makeUseStore(store),
  command: () => {},
  now: () => performance.timeOrigin + performance.now(),
  engine: webEngine,
  on: onEngineEvent,
  windowPortal: () => null,
  pressedByKeys,
  modalOpen,
  views: webViews,
};
startSelectionEvents();

if (document.getElementById("stella-static-home")) {
  removeLaunchSplash();
  adoptStaticHome();
}

const { Root } = await import("../ui/App");
const host = document.getElementById("root")!;
createRoot(host).render(createElement(Root));
requestAnimationFrame(() => {
  const launch = document.getElementById("stella-launch");
  if (launch) {
    launch.dataset.exiting = "true";
    setTimeout(() => launch.remove(), 240);
  }
  if (import.meta.env.VITE_STELLA_WEB_BUILD === "1") {
    setTimeout(() => {
      void import("@/platform/web-renderer-switch").then((m) => m.startWebRendererSwitch());
    }, 0);
  }
});
