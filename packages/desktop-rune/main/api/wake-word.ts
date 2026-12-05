import {
  loadLocalPreferences,
  updateLocalPreferences,
  type WakeWordAction,
} from "@stella/node-shared/preferences/local-preferences";
import { BrowserWindow } from "../../host/platform/index.ts";
import { subscribe } from "./define.js";
import { preferencesWakeWordActionChanged, preferencesWakeWordChanged } from "./events.js";

export const createWakeWordApi = (options: {
  getStellaDataDir: () => string | null;
  setListening: (enabled: boolean) => void;
  onActionChanged: (action: WakeWordAction) => void;
}) => ({
  system: {
    getWakeWordEnabled: (): boolean => {
      const root = options.getStellaDataDir();
      if (!root) return false;
      return loadLocalPreferences(root).wakeWordEnabled;
    },
    setWakeWordEnabled: (enabled: boolean): { enabled: boolean } => {
      const next = enabled === true;
      const root = options.getStellaDataDir();
      if (root) {
        updateLocalPreferences(root, { wakeWordEnabled: next });
      }
      options.setListening(next);
      preferencesWakeWordChanged.broadcast(BrowserWindow.getAllWindows(), next);
      return { enabled: next };
    },
    onWakeWordEnabledChanged: subscribe(preferencesWakeWordChanged),
    getWakeWordAction: (): WakeWordAction => {
      const root = options.getStellaDataDir();
      if (!root) return "voice";
      return loadLocalPreferences(root).wakeWordAction;
    },
    setWakeWordAction: (action: WakeWordAction): { action: WakeWordAction } => {
      const next: WakeWordAction = action === "dictate" ? "dictate" : "voice";
      const root = options.getStellaDataDir();
      if (root) {
        updateLocalPreferences(root, { wakeWordAction: next });
      }
      options.onActionChanged(next);
      preferencesWakeWordActionChanged.broadcast(BrowserWindow.getAllWindows(), next);
      return { action: next };
    },
    onWakeWordActionChanged: subscribe(preferencesWakeWordActionChanged),
  },
});