import { app, BrowserWindow } from "../../host/platform/index.ts";
import { restartApp } from "../launcher-client.js";
import { isShellRecoverySurface } from "../windows/shell-window-factory.js";
import { fromWindow, notify, notifyFromWindow, subscribe, syncCall } from "./define.js";
import { uiStateUpdated } from "./events.js";
/** @typedef {import("./define.js").Caller} Caller */
/** @typedef {import("@stella/contracts/desktop/ui").UiState} UiState */
export const createUiApi = (options) => {
    return {
        ui: {
            onState: subscribe(uiStateUpdated),
            setAppReady: notify(
                /** @type {(ready: boolean) => unknown} */ ((ready) => {
                    options.setAppReady(!!ready);
                }),
            ),
            /** @type {() => UiState | Promise<UiState>} */
            getState: () => options.uiState,
            peekState: syncCall(/** @type {() => UiState} */ (() => options.uiState)),
            /** @type {(partial: Partial<UiState>) => UiState | Promise<UiState>} */
            setState: (partial) => {
                const { isVoiceRtcActive, ...rest } = partial;
                if (isVoiceRtcActive !== undefined) {
                    if (isVoiceRtcActive) {
                        options.uiState.isVoiceRtcActive = true;
                        options.onVoiceActivated?.();
                    }
                    else {
                        options.deactivateVoiceModes();
                    }
                }
                if (Object.keys(rest).length > 0) {
                    options.updateUiState(rest);
                }
                if (isVoiceRtcActive !== undefined) {
                    if (isVoiceRtcActive) {
                        options.broadcastUiState();
                    }
                }
                return options.uiState;
            },
            reload: notify(
                /** @type {() => unknown} */ (() => {
                    options.windowManager.reloadFullWindow();
                }),
            ),
            quit: notify(
                /** @type {() => unknown} */ (() => {
                    app.quit();
                }),
            ),
            relaunch: notify(
                /** @type {() => unknown} */ (() => {
                    restartApp();
                }),
            ),
        },
        window: {
            minimize: notifyFromWindow(
                /** @type {(caller: Caller) => unknown} */ ((caller) => {
                    const win = BrowserWindow.fromWebContents(caller.sender);
                    win?.minimize();
                }),
            ),
            maximize: notifyFromWindow(
                /** @type {(caller: Caller) => unknown} */ ((caller) => {
                    const win = BrowserWindow.fromWebContents(caller.sender);
                    if (win?.isMaximized()) {
                        win.unmaximize();
                    }
                    else {
                        win?.maximize();
                    }
                }),
            ),
            close: notifyFromWindow(
                /** @type {(caller: Caller) => unknown} */ ((caller) => {
                    const win = BrowserWindow.fromWebContents(caller.sender);
                    if (!win)
                        return;
                    win.close();
                }),
            ),
            isMaximized: fromWindow(
                /** @type {(caller: Caller) => boolean | Promise<boolean>} */ ((caller) => {
                    const win = BrowserWindow.fromWebContents(caller.sender);
                    return win?.isMaximized() ?? false;
                }),
            ),
            show: notify(
                /** @type {(_target?: "full") => unknown} */ ((_target) => {
                    options.windowManager.showWindow();
                }),
            ),
        },
    };
};
