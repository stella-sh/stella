import { steadyNow } from "@stella/contracts/server-clock";
import { BrowserWindow } from "../../host/platform/index.ts";
import { OverlayWindowController } from "../windows/overlay-window.js";
import { WindowManager } from "../windows/window-manager.js";
import { BootstrapLifecycleBindings } from "./lifecycle-bindings.js";
import { ProcessRuntime } from "../process-runtime.js";
import { createBootstrapServices } from "./bootstrap-services.js";
import { registerBootstrapProcessCleanups } from "./cleanup.js";
import { browserBridgeStatus, localChatUpdated, scheduleUpdated } from "../api/events.js";
export const getAllWindows = (context) => {
    return context.state.windowManager
        ? context.state.windowManager.getAllWindows()
        : BrowserWindow.getAllWindows();
};
export const forEachWindow = (context, callback) => {
    for (const window of getAllWindows(context)) {
        if (!window.isDestroyed()) {
            callback(window);
        }
    }
};
const PENDING_REMOTE_EXECUTION_REQUEST_TTL_MS = 2 * 60_000;
export const pendingRemoteExecutionRequest = (context) => {
    const pending = context.state.pendingRemoteExecutionRequest;
    if (!pending)
        return null;
    if (steadyNow() - pending.receivedAt > PENDING_REMOTE_EXECUTION_REQUEST_TTL_MS) {
        context.state.pendingRemoteExecutionRequest = null;
        return null;
    }
    return pending.request;
};
export const clearPendingRemoteExecutionRequest = (context) => {
    context.state.pendingRemoteExecutionRequest = null;
};
export const broadcastLocalChatUpdated = (context, payload) => {
    localChatUpdated.broadcast(getAllWindows(context), payload ?? null);
};
export const broadcastScheduleUpdated = (context) => {
    scheduleUpdated.broadcast(getAllWindows(context));
};
export const broadcastStellaBrowserBridgeStatus = (context, status) => {
    browserBridgeStatus.broadcast(getAllWindows(context), status);
};
export const createBaseBootstrapContext = (config) => {
    const processRuntime = new ProcessRuntime();
    const state = {
        appReady: false,
        appSourceService: null,
        updateOutcomes: null,
        updateTransition: null,
        pendingUpdateHold: null,
        relaunchWindow: null,
        startupRaise: false,
        windowPresented: false,
        pendingRemoteExecutionRequest: null,
        keepRuntimeAcrossRelaunch: false,
        deferredStartupSequence: null,
        startHostRunner: null,
        deviceId: null,
        deviceIdentityPromise: null,
        deviceSignerPromise: null,
        isQuitting: false,
        localChatUpdateUnsubscribe: null,
        piChatEventsUnsubscribe: null,
        chatMovedAt: 0,
        upkeepChoiceUnsubscribe: null,
        planReadingsUnsubscribe: null,
        overlayController: null,
        companionController: null,
        viewerWindows: null,
        meetingCaptureController: null,
        meetingsService: null,
        showStella: null,
        processRuntime,
        scheduleUpdateUnsubscribe: null,
        globalInputHooksStarted: false,
        globalInputHooksStartScheduled: false,
        stellaAppDir: null,
        stellaDataDirPath: null,
        stellaWorkspacePath: null,
        stellaHostRunner: null,
        rendererSource: null,
        stellaBrowserBridgeService: null,
        inAppBrowserService: null,
        inAppBrowserCdpAdapter: null,
        inAppBrowserBootstrapServer: null,
        startInAppBrowserBootstrapServer: null,
        inAppBrowserHandlersDispose: null,
        officePreviewBridgeStop: null,
        deviceRequestHandlers: null,
        uiStateKvStore: null,
        windowManager: null,
        trayController: null,
    };
    const lifecycle = new BootstrapLifecycleBindings(state);
    const context = { config, lifecycle, state };
    context.services = createBootstrapServices({
        config,
        lifecycle,
        state,
        getAllWindows: () => getAllWindows(context),
        loadDeviceId: async () => (await import("./host-runner.js")).loadStellaDeviceId(context),
        isBrowserExtensionConnected: async () => {
            (await import("./aux-runtime.js")).startStellaBrowserBridge(context);
            const bridge = state.stellaBrowserBridgeService;
            if (bridge?.getStatus?.().state !== "connected")
                return false;
            return await bridge.getExtensionStatus().catch(() => false);
        },
    });
    registerBootstrapProcessCleanups(context);
    return context;
};
