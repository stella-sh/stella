import {
  loadLocalPreferences,
  updateLocalPreferences,
} from "@stella/node-shared/preferences/local-preferences";
import { BrowserWindow } from "../../host/platform/index.ts";
import { subscribe } from "./define.js";
import { preferencesWakeWordChanged } from "./events.js";

export const createWakeWordApi = (options: {
  getStellaDataDir: () => string | null;
  /** Turns the running wake word listener on or off, if it has started. */
  setListening: (enabled: boolean) => void;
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
  },
});
