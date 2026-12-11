import { openMacPermissionSettings } from "../utils/macos-permission-settings.js";
import { hasMacPermission, requestMacPermission, } from "../utils/macos-permissions.js";
import { notify, subscribe } from "./define.js";
import { captureRegionFailed, chatContextUpdated } from "./events.js";
/** @typedef {import("@stella/contracts/desktop/desktop-types").CapturedScreenshot} CapturedScreenshot */
/** @typedef {import("@stella/contracts").ChatContext} ChatContext */
/** @typedef {import("@stella/contracts/desktop/desktop-types").IpcPoint} IpcPoint */
/** @typedef {import("@stella/contracts/desktop/desktop-types").IpcRect} IpcRect */
/** @typedef {import("@stella/contracts/desktop/desktop-types").RegionCaptureResult} RegionCaptureResult */
export const createCaptureApi = (options) => {
    const ensureScreenCapturePermission = async () => {
        if (process.platform !== "darwin") {
            return true;
        }
        if (hasMacPermission("screen", false)) {
            return true;
        }
        const result = await requestMacPermission("screen");
        if (result.granted) {
            return true;
        }
        await openMacPermissionSettings("screen");
        return false;
    };
    return {
        capture: {
            onContext: subscribe(chatContextUpdated),
            onRegionCaptureFailed: subscribe(captureRegionFailed),
            /** @type {() => ChatContext | null | Promise<ChatContext | null>} */
            getContext: () => options.captureService.getChatContextSnapshot(),
            setContext: notify(
                /** @type {(context: ChatContext | null) => unknown} */ ((context) => {
                    options.captureService.setPendingChatContext(context ?? null);
                    options.captureService.broadcastChatContext();
                }),
            ),
            removeScreenshot: notify(
                /** @type {(index: number) => unknown} */ ((index) => {
                    options.captureService.removeScreenshot(index);
                    options.captureService.broadcastChatContext();
                }),
            ),
            submitRegionSelection: notify(
                /** @type {(selection: IpcRect) => unknown} */ ((selection) => {
                    void options.captureService.finalizeRegionCapture(selection);
                }),
            ),
            commitPreparedRegionCapture: notify(
                /** @type {(result: RegionCaptureResult | null) => unknown} */ ((result) => {
                    options.captureService.commitPreparedRegionCapture(result);
                }),
            ),
            cancelRegion: notify(
                /** @type {() => unknown} */ (() => {
                    options.captureService.cancelRegionCapture();
                }),
            ),
            /** @type {(selection: IpcRect) => { screenshot: CapturedScreenshot | null; window: null } | null | Promise<{ screenshot: CapturedScreenshot | null; window: null } | null>} */
            prepareRegionSelection: async (selection) => {
                if (!(await ensureScreenCapturePermission())) {
                    return null;
                }
                return options.captureService.prepareRegionSelection(selection);
            },
            /** @type {(point: IpcPoint) => { bounds: IpcRect; thumbnail: string; result: RegionCaptureResult } | null | Promise<{ bounds: IpcRect; thumbnail: string; result: RegionCaptureResult } | null>} */
            getWindowCapture: async (point) => {
                if (!(await ensureScreenCapturePermission())) {
                    return null;
                }
                return options.captureService.getRegionWindowCapture(point);
            },
            submitRegionClick: notify(
                /** @type {(point: IpcPoint) => unknown} */ (async (point) => {
                    await options.captureService.handleRegionClick(point);
                }),
            ),
            /** @type {(point?: IpcPoint) => CapturedScreenshot | null | Promise<CapturedScreenshot | null>} */
            screenshot: async (point) => {
                if (!(await ensureScreenCapturePermission())) {
                    return null;
                }
                return options.captureService.captureScreenshot(point);
            },
            /** @type {() => { ok: true } | { cancelled: true } | Promise<{ ok: true } | { cancelled: true }>} */
            beginRegionCapture: async () => {
                if (!(await ensureScreenCapturePermission())) {
                    return { cancelled: /** @type {const} */ (true) };
                }
                // Stella stays on screen: the always-on-top overlay takes the selection, and only
                // focus (which the overlay took) goes back to Stella afterwards.
                const wm = options.windowManager;
                const wasFocused = wm.isWindowFocused();
                const result = await options.captureService.startRegionCapture();
                options.captureService.commitRegionCaptureResult(result);
                if (result !== null || wasFocused) {
                    wm.showWindow();
                }
                return result === null
                    ? { cancelled: /** @type {const} */ (true) }
                    : { ok: /** @type {const} */ (true) };
            },
        },
    };
};
