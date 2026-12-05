import * as bridge from "../../host/bridge";
import { command, currentGeneration, listen, now, onEngineEvent } from "../../host/kernel/bridge-io";
import { commitAsSwap, modalOpen, pressedByKeys, setElementStyler, setPressOnDown, windowPortal } from "../../host/reconciler";
import { createStore, makeUseStore } from "../../host/store";
import { installDom } from "../../host/dom";
import { fakeDesktop } from "./fake-desktop";
import { VIEW_H, VIEW_W } from "./fake-engine";

const g = globalThis as Record<string, any>;

installDom({
  url: "stella-app://desktop/index.html?window=full",
  appearance: { dark: true, reducedMotion: false },
  viewport: { width: VIEW_W, height: VIEW_H, devicePixelRatio: 1 },
});
g.desktop = fakeDesktop;

const store = createStore({ dark: true, sidebarOpen: false, draft: "", activeChat: "", error: null, swaps: 0, lastSwapMs: null, preview: null });
g.stella = {
  store,
  useStore: makeUseStore(store),
  command,
  now,
  engine: bridge.engineApi(bridge.request, bridge.command),
  on: onEngineEvent,
  windowPortal,
  pressedByKeys,
  modalOpen,
  setPressOnDown,
  setElementStyler,
  commitAsSwap,
  presented: () => true,
  commitGeneration: currentGeneration,
};

void listen();