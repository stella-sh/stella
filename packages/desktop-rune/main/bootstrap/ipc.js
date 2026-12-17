import { watch } from "node:fs";
import { getStellaInAppBrowserInitTokenPath } from "@stella/node-shared/tools/stella-browser-bridge-config";
import { HostHandoff } from "../services/app-source/host-handoff.js";
import { configureRuntimeAppServices } from "../services/runtime-app-services.js";
import { configureDriveFiles } from "../services/drive-files.js";
import { createAgentApi } from "../api/agent.js";
import { registerRuntimeAvailabilityBridge } from "../api/runtime-availability-bridge.js";
import { createBrowserApi } from "../api/browser.js";
import { createInAppBrowserApi } from "../api/in-app-browser.js";
import { createRemoteExecutionConsentApi } from "../api/remote-execution-consent.js";
import { createCaptureApi } from "../api/capture.js";
import { createCloudHomeSyncApi } from "../api/cloud-home-sync.js";
import { createMemorySyncApi } from "../api/memory-sync.js";
import { createMeetingCaptureApi } from "../api/meeting-capture.js";
import { createDisplayApi } from "../api/display.js";
import { createLocalChatApi } from "../api/local-chat.js";
import { createNativeIntegrationApi } from "../api/native-integration.js";
import { app, BrowserWindow, powerMonitor, shell } from "../../host/platform/index.ts";
import { hostDialogs, viewsHostVault } from "../../host/kernel/platform-vault.ts";
import { createSystemIdle } from "../../host/platform/system-idle.ts";
import { createUserOccupied } from "../../host/platform/user-occupied.ts";
import { mediaPage, voicePage } from "../../host/media/media-page.ts";
import { toggleRealtimeVoice, } from "../services/realtime-voice-control.js";
import { WakewordService } from "../services/wakeword-service.js";
import { EngineWakeWord, engineHasWakeWord } from "../services/engine-wake-word.js";
import { disposeWakeModelPrefetch } from "../services/wake-word-model.js";
import { loadLocalPreferences, } from "@stella/node-shared/preferences/local-preferences";
import { appSourceState, browserViewState } from "../api/events.js";
import { createAuxWindowsApi } from "../api/aux-windows.js";
import { createWakeWordApi } from "../api/wake-word.js";
import { composeDesktopApi } from "../api/index.ts";
import { installDesktopServices } from "../../host/services/desktop-api.ts";
import { createOfficePreviewApi } from "../api/office-preview.js";
import { createChatEvidenceApi } from "../api/chat-evidence.js";
import { createCloudConversationFileGrants } from "../services/cloud-conversation-file-grants.js";
import { createDeviceFileLocator } from "../services/device-file-locator.js";
import { createPeerDeviceFiles } from "../services/peer-device-files.js";
import { setDeviceMediaSource, setPeerMediaSource } from "../source/media-protocol.js";
import { createScheduleApi } from "../api/schedule.js";
import { createMusicApi } from "../api/music.js";
import { createThemeApi } from "../api/theme.js";
import { createWebsiteApi } from "../api/website.js";
import { createCatalogApi } from "../api/catalog.js";
import { createSharedViewsApi } from "../api/shared-views.js";
import { createSystemApi, setPreventComputerSleep, } from "../api/system.js";
import { createExternalOpenerApi } from "../api/external-opener.js";
import { createUiApi } from "../api/ui.js";
import { createChatAlertApi } from "../api/chat-alert.js";
import { createAnonymousCountsApi } from "../api/anonymous-counts.js";
import { createPlanReadingsApi } from "../api/plan-readings.js";
import { createUpkeepApi } from "../api/upkeep.js";
import { upkeepChoiceChanged } from "../api/events.js";
import { createUiStateKvApi } from "../api/ui-state.js";
import { createVoiceApi } from "../api/voice.js";
import { createDictationApi } from "../api/dictation.js";
import { createDriveKeepApi } from "../api/drive-keep.js";
import { createShowStellaApi } from "../api/show-stella.js";
import { createCompanionApi } from "../api/companion.js";
import { clearPendingRemoteExecutionRequest, getAllWindows, pendingRemoteExecutionRequest, } from "./context.js";
import { startStellaBrowserBridge, } from "./aux-runtime.js";
import { getBrowserBridgeNamespace } from "../services/stella-browser-bridge-namespace.js";
import { isBrowserBridgeEagerStartWorthwhile, isStellaBrowserBridgeBinaryInstalled, isStellaExtensionInstalled, } from "../services/stella-browser-bridge-service.js";
import { InAppBrowserService } from "../services/in-app-browser-service.js";
import { InAppBrowserCdpAdapter } from "../services/in-app-browser-cdp-adapter.js";
import { InAppBrowserBootstrapServer } from "../services/in-app-browser-bootstrap-server.js";
import { STELLA_BROWSER_EXTENSION_STORE_URL } from "@stella/contracts/browser-extension";
import { formatAgentMessage } from "@stella/contracts/agent-directory";
import { scheduleGlobalInputHooksAfterAppReady } from "./global-input-hooks.js";
import { randomUUID } from "crypto";
import { startOfficePreviewBridge } from "./office-preview-bridge.js";
import { loadStellaDeviceId, loadStellaDeviceSigner } from "./host-runner.js";
import { signDeviceInputWith } from "@stella/node-shared/home/device";
import path from "path";
import { BROWSER_BRIDGE_MISSING_ERROR } from "../utils/register-stella-native-messaging-host.js";
import { createAppSourceApi } from "../api/app-source.js";
import { createBackendLiveApi } from "../api/backend-live.js";
import { createSelfHostApi } from "../api/self-host.js";
import { AppSourceService } from "../services/app-source/app-source-service.js";
import { resolveInstallLayout } from "../services/app-source/release-updater.js";
import { resolveSourceAppDir } from "@stella/node-shared/shared/prebuilt-release";
import { noteRelaunchWindow, UpdateTransition } from "../services/app-source/update-transition.js";
import { t } from "../services/i18n-service.js";
import { buildAndUploadWebRenderer } from "../services/app-source/web-renderer.js";
import { assertHeadSigned, signCommit, signHead } from "../launcher-client.js";
import { getMainLogger } from "../observability/main-logger.js";
import { UpdateOutcomes } from "../observability/update-outcomes.js";
import { startupAppPainted } from "../observability/app-paint.js";
import { buildBrowserExtensionClientsState, readBrowserExtensionRouting, saveBrowserExtensionRouting, } from "../services/browser-extension-routing-store.js";
import { openDraftPreview } from "../../host/services/draft-preview.ts";
import { isInstalledProduct } from "../app-identity.js";
import { holdForRelaunch, isLauncherPresent, relaunchApp, reportLauncherLiveUpdate, reportPrepared, setLauncherTurnProbe, } from "../launcher-client.js";
const DEFAULT_STELLA_WEB_URL = "https://stella.sh";
const POST_READY_NATIVE_DELAY_MS = 4_000;
const EXTENSION_STATUS_SETTLE_MS = 30_000;
const BROWSER_BIND_RETRY_MS = [100, 250, 500, 1_000, 2_000, 4_000];
// Windows copies share a loopback port. Another Stella removes its token on
// shutdown; an unrelated listener won't, so also try on return to the app.
const watchBrowserPortRelease = (state) => {
    const retry = () => void state.startInAppBrowserBootstrapServer?.();
    const window = state.windowManager?.getFullWindow();
    window?.on("focus", retry);
    powerMonitor.on("resume", retry);
    const tokenPath = getStellaInAppBrowserInitTokenPath();
    let watcher;
    try {
        watcher = watch(path.dirname(tokenPath), { persistent: false }, (_, name) => {
            if (name === path.basename(tokenPath)) retry();
        });
        watcher.on("error", () => watcher.close());
    } catch { /* Focus and resume still work without filesystem notifications. */ }
    return () => {
        watcher?.close();
        window?.off("focus", retry);
        powerMonitor.off("resume", retry);
    };
};
const readStellaWebBaseUrl = () => {
    const raw = (process.env.STELLA_WEB_URL ??
        process.env.VITE_STELLA_WEB_URL ??
        DEFAULT_STELLA_WEB_URL).trim() || DEFAULT_STELLA_WEB_URL;
    try {
        return new URL(raw).origin;
    }
    catch {
        return DEFAULT_STELLA_WEB_URL;
    }
};
export const registerBootstrapIpcHandlers = (context, resetFlows) => {
    const { config, lifecycle, services, state } = context;
    configureRuntimeAppServices({
        getRunner: lifecycle.getRunner,
        onRunnerChanged: lifecycle.onRunnerChanged,
    });
    configureDriveFiles({
        getRunner: lifecycle.getRunner,
        onRunnerChanged: lifecycle.onRunnerChanged,
        stellaDataDir: () => state.stellaDataDirPath ?? config.stellaDataDirPath,
    });
    let stopWatchingBrowserPort = null;
    if (!state.inAppBrowserService) {
        state.inAppBrowserService = new InAppBrowserService({
            stellaDataDir: state.stellaDataDirPath ?? config.stellaDataDirPath,
            getWindow: () => state.windowManager?.getFullWindow() ?? null,
            ensureBrowserBridgeStarted: () => {
                if (stopWatchingBrowserPort) void state.startInAppBrowserBootstrapServer?.();
                startStellaBrowserBridge(context);
            },
            openExtensionStore: () => shell.openExternal(STELLA_BROWSER_EXTENSION_STORE_URL),
            getBrowserSetupStatus: () => ({
                bridgeBinaryInstalled: isStellaBrowserBridgeBinaryInstalled(),
                extensionInstalled: isStellaExtensionInstalled(),
            }),
            getBrowserBridgeStatus: () => state.stellaBrowserBridgeService?.getStatus?.(),
            getBrowserBridgeNamespace: () => getBrowserBridgeNamespace(),
            getExtensionStatus: async () => {
                const resource = state.stellaBrowserBridgeService;
                if (!resource?.getExtensionStatus)
                    return false;
                return await resource.getExtensionStatus();
            },
            reconnectExtension: async () => {
                if (stopWatchingBrowserPort) void state.startInAppBrowserBootstrapServer?.();
                const resource = state.stellaBrowserBridgeService;
                if (!resource) {
                    startStellaBrowserBridge(context);
                    return;
                }
                try {
                    await resource.reconnectExtension();
                }
                catch {
                    await resource.stop();
                    resource.start();
                }
            },
            openPreview: (name, { offscreen }) => openDraftPreview({
                name,
                stellaAppDir: state.stellaAppDir ?? config.stellaAppDir,
                offscreen,
            }),
            connectionTimeoutMs: 4 * 60 * 1000,
            connectionPollMs: 1000,
            automaticConnectionTimeoutMs: 15 * 1000,
            onStateChanged: (browserState) => {
                browserViewState.broadcast(getAllWindows(context), browserState);
            },
        });
    }
    if (!state.inAppBrowserCdpAdapter) {
        state.inAppBrowserCdpAdapter = new InAppBrowserCdpAdapter(state.inAppBrowserService);
    }
    const ensureInAppBrowserAgentRouting = async (capability) => {
        if (!capability) {
            await state.inAppBrowserCdpAdapter.start();
            return;
        }
        const resource = state.stellaBrowserBridgeService;
        if (!resource?.connectAgentCdp) {
            throw new Error("Browser bridge service is not running.");
        }
        const route = await state.inAppBrowserCdpAdapter.createOwnerCapability(capability.sessionId);
        return await resource.connectAgentCdp({
            ownerId: capability.sessionId,
            turnId: capability.turnId,
            ownerLeaseId: capability.ownerLeaseId,
            ownerLeaseIssuedAt: capability.ownerLeaseIssuedAt,
            ...(capability.recover ? { recover: true } : {}),
        }, route.cdpUrl);
    };
    let extensionStatusSettlesAt = 0;
    const ensureInAppBrowserReady = async (capability) => {
        if (!isStellaBrowserBridgeBinaryInstalled()) {
            throw new Error(BROWSER_BRIDGE_MISSING_ERROR);
        }
        await state.startInAppBrowserBootstrapServer?.();
        startStellaBrowserBridge(context);
        return await ensureInAppBrowserAgentRouting(capability);
    };
    let inAppBrowserBootstrapStartPromise = null;
    let browserBindAttempts = 0;
    state.startInAppBrowserBootstrapServer = () => {
        if (state.isQuitting || state.processRuntime.isShuttingDown()) {
            return Promise.resolve();
        }
        if (inAppBrowserBootstrapStartPromise) {
            return inAppBrowserBootstrapStartPromise;
        }
        if (!state.inAppBrowserBootstrapServer) {
            state.inAppBrowserBootstrapServer = new InAppBrowserBootstrapServer({
                token: randomUUID(),
                ensureReady: ensureInAppBrowserReady,
                log: (event, fields) => getMainLogger()?.warn(event, fields),
                getExtensionStatus: async () => {
                    if (!isStellaBrowserBridgeBinaryInstalled())
                        return false;
                    const resource = state.stellaBrowserBridgeService;
                    if (!resource || resource.getStatus?.().state !== "connected") {
                        extensionStatusSettlesAt = performance.now() + EXTENSION_STATUS_SETTLE_MS;
                        startStellaBrowserBridge(context);
                        return null;
                    }
                    const connected = await resource.getExtensionStatus();
                    if (!connected && performance.now() < extensionStatusSettlesAt)
                        return null;
                    return connected;
                },
            });
        }
        inAppBrowserBootstrapStartPromise = state.inAppBrowserBootstrapServer.start().then(() => {
            stopWatchingBrowserPort?.();
            stopWatchingBrowserPort = null;
        }).catch(async (error) => {
            if (process.platform !== "win32" || error?.code !== "EADDRINUSE") {
                inAppBrowserBootstrapStartPromise = null;
                stopWatchingBrowserPort?.();
                stopWatchingBrowserPort = null;
                console.error("[in-app-browser] Failed to start lazy initialization server:", error);
                return;
            }
            if (state.isQuitting || state.processRuntime.isShuttingDown()) return;
            // The failed bind has released its discovery lock. Share one bounded
            // retry chain, then only retry on an event, without another burst.
            stopWatchingBrowserPort ??= watchBrowserPortRelease(state);
            const delay = BROWSER_BIND_RETRY_MS[browserBindAttempts++];
            if (delay !== undefined) {
                if (!await state.processRuntime.wait(delay)) return;
                inAppBrowserBootstrapStartPromise = null;
                return state.startInAppBrowserBootstrapServer();
            }
            inAppBrowserBootstrapStartPromise = null;
            if (browserBindAttempts === BROWSER_BIND_RETRY_MS.length + 1) {
                getMainLogger()?.warn("browser-bootstrap.port-in-use", { port: error.port });
            }
        });
        return inAppBrowserBootstrapStartPromise;
    };
    const inAppBrowser = createInAppBrowserApi({
        service: state.inAppBrowserService,
        ensureAgentRouting: ensureInAppBrowserAgentRouting,
        extensionClients: {
            get: async () => {
                const resource = state.stellaBrowserBridgeService;
                if (resource?.getExtensionClients)
                    return await resource.getExtensionClients();
                return buildBrowserExtensionClientsState(readBrowserExtensionRouting(state.stellaDataDirPath ?? config.stellaDataDirPath), []);
            },
            setRouting: async (routing) => {
                const resource = state.stellaBrowserBridgeService;
                if (resource?.setExtensionRouting)
                    return await resource.setExtensionRouting(routing);
                const dataDir = state.stellaDataDirPath ?? config.stellaDataDirPath;
                saveBrowserExtensionRouting(dataDir, routing);
                return buildBrowserExtensionClientsState(readBrowserExtensionRouting(dataDir), []);
            },
        },
    });
    state.inAppBrowserHandlersDispose = () => {
        stopWatchingBrowserPort?.();
        inAppBrowser.dispose();
    };
    let postReadyNativeServicesScheduled = false;
    const schedulePostReadyNativeServices = () => {
        if (postReadyNativeServicesScheduled) {
            return;
        }
        postReadyNativeServicesScheduled = true;
        state.processRuntime.setManagedTimeout(() => {
            postReadyNativeServicesScheduled = false;
            if (!state.appReady || state.isQuitting) {
                return;
            }
            if (isBrowserBridgeEagerStartWorthwhile()) {
                startStellaBrowserBridge(context);
            }
            if (!state.officePreviewBridgeStop) {
                state.officePreviewBridgeStop = startOfficePreviewBridge(context);
            }
        }, POST_READY_NATIVE_DELAY_MS);
    };
    let wakewordEnabledForRuntime = false;
    let wakeWordDictates = loadLocalPreferences(state.stellaDataDirPath ?? config.stellaDataDirPath).wakeWordAction === "dictate";
    let voiceRuntimeOverlayClaimed = false;
    const syncVoiceRuntimeOverlay = () => {
        if (state.isQuitting || state.processRuntime.isShuttingDown()) {
            return;
        }
        const needed = (wakewordEnabledForRuntime && !wakeWordDictates) || services.uiStateService.state.isVoiceRtcActive;
        if (needed) {
            voiceRuntimeOverlayClaimed = true;
            void state.overlayController?.warmForStartup();
        }
        else if (voiceRuntimeOverlayClaimed) {
            voiceRuntimeOverlayClaimed = false;
            if (state.overlayController?.getWindow()) {
                state.overlayController.scheduleIdleDestroy();
            }
        }
    };
    const uiApi = createUiApi({
        uiState: services.uiStateService.state,
        windowManager: state.windowManager,
        updateUiState: (partial) => services.uiStateService.update(partial),
        broadcastUiState: () => services.uiStateService.broadcast(),
        setAppReady: (ready) => {
            state.appReady = ready;
            if (ready) {
                setPreventComputerSleep(loadLocalPreferences(config.stellaDataDirPath).preventComputerSleep);
                scheduleGlobalInputHooksAfterAppReady(context);
                schedulePostReadyNativeServices();
            }
        },
        onVoiceActivated: () => {
            syncVoiceRuntimeOverlay();
        },
        deactivateVoiceModes: () => services.uiStateService.deactivateVoiceModes(),
    });
    const uiStateKv = createUiStateKvApi({
        stellaDataDirPath: state.stellaDataDirPath ?? config.stellaDataDirPath,
        getAllWindows: () => getAllWindows(context),
    });
    state.uiStateKvStore = uiStateKv.store;
    state.uiStateKvDispose = uiStateKv.dispose;
    state.processRuntime.registerCleanup("will-quit", "ui-state-session", uiStateKv.closeSession);
    const captureApi = createCaptureApi({
        captureService: services.captureService,
        windowManager: state.windowManager,
    });
    const cloudHomeSyncApi = createCloudHomeSyncApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
    });
    const backendLive = createBackendLiveApi({
        getBackendUrl: () => services.authService.getBackendUrl(),
        getToken: (request) => services.authService.getBackendClientToken(request),
    });
    state.backendLiveDispose = backendLive.dispose;
    state.backendLiveSnapshot = backendLive.snapshotWatches;
    if (Array.isArray(state.handover?.backendLive?.watches) && state.handover.backendLive.watches.length > 0) {
        backendLive.restoreWatches(state.handover.backendLive.watches);
    }
    state.processRuntime.registerCleanup("before-quit", "backend-live", backendLive.dispose);
    const memorySyncApi = createMemorySyncApi({
        service: services.memorySync,
    });
    const meetingCaptureApi = createMeetingCaptureApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
        getController: () => state.meetingCaptureController,
        setController: (controller) => {
            state.meetingCaptureController = controller;
        },
    });
    const externalOpenerApi = createExternalOpenerApi();
    const systemApi = createSystemApi({
        onModelPreferencesChanged: () => void services.anonymousCounts?.modelChanged(),
        discardTelemetry: () => services.telemetry?.discardQueued(),
        getDeviceId: () => state.deviceId,
        loadDeviceId: () => loadStellaDeviceId(context),
        authService: services.authService,
        engineAccountAccess: services.engineAccountAccess,
        claudeLocalAccounts: services.claudeLocalAccounts,
        getStellaHostRunner: lifecycle.getRunner,
        onStellaHostRunnerChanged: lifecycle.onRunnerChanged,
        getStellaAppDir: lifecycle.getStellaDataDir,
        getStellaInstallDir: lifecycle.getStellaAppDir,
        externalLinkService: services.externalLinkService,
        ensurePrivilegedActionApproval: (action, message, detail, event) => services.securityPolicyService.ensureApproval(action, message, detail, event),
        hardResetLocalState: resetFlows.hardResetLocalState,
        listUserAsks: () => services.userAskService.listOpenAsks(),
        listActionCardResults: () => services.userAskService.listCardResults(),
        listActionCardRecords: () => services.userAskService.listCardRecords(),
        answerUserAsk: (payload) => services.userAskService.answer(payload),
        cancelUserAsk: (payload) => services.userAskService.cancel(payload),
        listStoredSecureValues: () => services.userAskService.listStoredSecureValues(),
        deleteStoredSecureValues: (payload) => services.userAskService.deleteStoredSecureValues(payload),
        renameStoredSecureValue: (payload) => services.userAskService.renameStoredSecureValue(payload),
        getUserAskNotifications: () => services.userAskService.getAskNotifications(),
        setUserAskNotifications: (enabled) => services.userAskService.setAskNotifications(enabled),
        getSavedValuesSync: () => services.userAskService.getSavedValuesSync(),
        setSavedValuesSync: (payload) => services.userAskService.setSavedValuesSync(payload),
        savedValuesSyncAction: (payload) => services.userAskService.savedValuesSyncAction(payload),
        respondConnectorConnect: (payload) => services.connectorConnectService.respond(payload),
        onPermissionGranted: (kind) => {
            if (kind === "accessibility") {
                scheduleGlobalInputHooksAfterAppReady(context);
            }
        },
        stopGlobalInputHooksForPermissionReset: () => {
            services.globalInputHook.stop();
            state.globalInputHooksStarted = false;
            state.globalInputHooksStartScheduled = false;
        },
        ensureGlobalInputHooksOnMac: () => {
            scheduleGlobalInputHooksAfterAppReady(context);
        },
    });
    const chatAlertApi = createChatAlertApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
        getFullWindow: () => state.windowManager?.getFullWindow() ?? null,
    });
    const anonymousCountsApi = createAnonymousCountsApi({
        counts: services.anonymousCounts,
        installSource: services.installSource,
        getStellaAppDir: () => state.appSourceService?.runningAppDir ?? lifecycle.getStellaAppDir(),
    });
    const scheduleApi = createScheduleApi({
        getStellaHostRunner: lifecycle.getRunner,
        onStellaHostRunnerChanged: lifecycle.onRunnerChanged,
    });
    const browserApi = createBrowserApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
    });
    const remoteExecutionConsentApi = createRemoteExecutionConsentApi({
        getStellaHostRunner: lifecycle.getRunner,
        getPendingRequest: () => pendingRemoteExecutionRequest(context),
        clearPendingRequest: () => clearPendingRemoteExecutionRequest(context),
    });
    const cloudFileGrants = createCloudConversationFileGrants({
        getBackendUrl: () => services.authService.getBackendUrl(),
        getAuthToken: () => services.authService.getAuthToken(),
    });
    const piLinkedFiles = async (conversationId) => (await lifecycle.getRunner()?.piChat({ op: "files", conversationId }))?.paths ?? [];
    const deviceFileLocator = createDeviceFileLocator({
        getBackendUrl: () => services.authService.getBackendUrl(),
        getAuthToken: () => services.authService.getAuthToken(),
    });
    const deviceFiles = {
        locator: deviceFileLocator,
        getDeviceId: () => state.deviceId,
    };
    const peerDeviceFiles = createPeerDeviceFiles({
        getBackendUrl: () => services.authService.getBackendUrl(),
        getAuthToken: () => services.authService.getAuthToken(),
        getDeviceId: () => state.deviceId,
        sign: async (message, hybrid) => await signDeviceInputWith(await loadStellaDeviceSigner(context), message, { hybrid }),
    });
    setPeerMediaSource(peerDeviceFiles, () => services.uiStateService.state.conversationId?.trim() || null);
    setDeviceMediaSource(deviceFiles);
    const officePreview = createOfficePreviewApi({
        cloudFileGrants,
        piLinkedFiles,
        deviceFiles,
        peerDeviceFiles,
        getActiveConversationId: () => services.uiStateService.state.conversationId?.trim() || null,
        getAuthToken: () => services.authService.getAuthToken(),
        getStellaAppDir: lifecycle.getStellaAppDir,
        getStellaDataDir: lifecycle.getStellaDataDir,
        localChatHistoryService: services.localChatHistoryService,
    });
    const chatEvidenceApi = createChatEvidenceApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
        peerDeviceFiles,
        getActiveConversationId: () => services.uiStateService.state.conversationId?.trim() || null,
    });
    const display = createDisplayApi({
        cloudFileGrants,
        piLinkedFiles,
        deviceFileLocator,
        peerDeviceFiles,
        getActiveConversationId: () => services.uiStateService.state.conversationId?.trim() || null,
        sharedViewTake: services.sharedViewTake,
        getDeviceId: () => state.deviceId,
        getAuthToken: () => services.authService.getAuthToken(),
        getStellaAppDir: lifecycle.getStellaAppDir,
        getStellaDataDir: lifecycle.getStellaDataDir,
        localChatHistoryService: services.localChatHistoryService,
    });
    const agentApi = createAgentApi({
        getStellaHostRunner: lifecycle.getRunner,
        onStellaHostRunnerChanged: lifecycle.onRunnerChanged,
        uiState: services.uiStateService.state,
    });
    registerRuntimeAvailabilityBridge({
        getStellaHostRunner: lifecycle.getRunner,
        onStellaHostRunnerChanged: lifecycle.onRunnerChanged,
    });
    const localChatApi = createLocalChatApi({
        localChatHistoryService: services.localChatHistoryService,
        getStellaHostRunner: lifecycle.getRunner,
    });
    const themeApi = createThemeApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
    });
    const musicApi = createMusicApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
    });
    const websiteApi = createWebsiteApi({
        getWebsiteBaseUrl: readStellaWebBaseUrl,
        askLinkInbox: services.askLinkInbox,
        appPartition: config.sessionPartition,
    });
    const nativeIntegrationApi = createNativeIntegrationApi({
        requestPreregisteredOAuth: (payload) => services.connectorCredentialService.requestPreregisteredOAuth({
            ...payload,
            presentation: "headless",
        }),
        getAuthToken: () => services.authService.getAuthToken(),
        getBackendUrl: () => services.authService.getBackendUrl(),
    });
    let isDictationActive = () => false;
    let startHandsFreeDictation = () => undefined;
    state.isDictationActive = () => isDictationActive();
    const isMeetingCaptureActive = async () => {
        const controller = state.meetingCaptureController;
        if (!controller) return false;
        try {
            const status = await controller.status();
            return Boolean(status && status.available && (status.recording === true || status.paused === true));
        }
        catch {
            return false;
        }
    };
    state.isMeetingCaptureActive = isMeetingCaptureActive;
    setLauncherTurnProbe(async () => (await state.stellaHostRunner?.replying?.()) === true);
    if (!state.appSourceService) {
        const stellaWindowFocused = () => BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isVisible() && window.isFocused());
        // A restart comes back exactly as Stella's window is now (or as a restart before it asked, while that one hasn't
        // shown its window yet): a window behind another app's returns right under that app's window, never on top of it.
        const relaunchKeepingWindow = async () => {
            const full = state.windowManager?.getFullWindow() ?? null;
            const focused = stellaWindowFocused();
            const carried = (!state.windowPresented && state.relaunchWindow) || state.windowManager?.pendingIntent(full) || null;
            const behind = !carried && !focused && full && !full.isDestroyed() && full.isVisible();
            const stacking = behind ? await full.getStacking(400).catch(() => null) : null;
            const shown = noteRelaunchWindow(app.getPath("userData"), full, focused, { carried, above: stacking?.above ?? null });
            getMainLogger()?.process("app-source.relaunch-window", { shown, ...(carried ? { carried } : {}), ...(stacking?.above ? { above: true } : {}) });
            relaunchApp({ quiet: shown === "focused" ? null : shown });
        };
        // What keeps an automatic restart from coming back exactly as Stella's window is now; null when nothing does. `focus`: the
        // restarted window would only take the focus (it goes in once nobody is at the computer); `moves`: it would come back
        // elsewhere (it waits a day, then goes in once nobody is at the computer).
        /** @returns {Promise<{ why: "focus" | "moves"; detail: string } | null>} */
        const restartWouldMoveWindow = async () => {
            const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed() && (window.isVisible() || window.isMinimized()));
            if (windows.length === 0)
                return null;
            // Wayland has no way to map a window without the compositor focusing and placing it (and X11 leaves it to the
            // window manager), so on Linux an open Stella window waits for the Update button, for being closed, or for nobody at the computer.
            if (process.platform === "linux")
                return { why: "focus", detail: "A Stella window is open, and on Linux a restarted window can't be kept from taking the focus, so this waits for Update, for Stella's window to close, or for nobody at the computer." };
            const full = state.windowManager?.getFullWindow() ?? null;
            if (!full || full.isDestroyed() || !(full.isVisible() || full.isMinimized()))
                return null;
            if (full.isFullScreen())
                return { why: "moves", detail: "Stella's window is in full screen; a restart would take over the screen to bring it back there." };
            const stacking = await full.getStacking().catch(() => null);
            if (stacking?.fullscreen)
                return { why: "moves", detail: "Stella's window is in full screen; a restart would take over the screen to bring it back there." };
            if (stacking?.onActiveDesktop === false)
                return { why: "moves", detail: "Stella's window is on another desktop; a restart would bring it back on this one." };
            return null;
        };
        const userOccupied = createUserOccupied((event, data) => getMainLogger()?.process(event, data), {
            // Stella's own microphone or camera use (voice, dictation, a meeting it records, Show Stella) isn't someone else's call.
            ownMediaOpen: () => Boolean(services.uiStateService.state.isVoiceRtcActive || mediaPage.isBusy || voicePage.isBusy || isDictationActive() || state.meetingsService?.isRecording() || state.showStella?.isActive()),
        });
        const updateTransition = state.updateTransition ?? new UpdateTransition({
            getWindow: () => state.windowManager?.getFullWindow() ?? null,
            relaunchHold: state.pendingUpdateHold,
            partition: config.sessionPartition,
            holdDir: app.getPath("userData"),
            holdLabel: () => t("desktop.update.holding"),
            onHold: holdForRelaunch,
            log: (event, data) => getMainLogger()?.process(event, data),
        });
        state.updateTransition = updateTransition;
        state.processRuntime.registerCleanup("before-quit", "update-hold", () => updateTransition.finishHold());
        const systemIdle = createSystemIdle((event, data) => getMainLogger()?.process(event, data));
        // Stella may run from an immutable release slot (#105): app-source works in the editable checkout behind it.
        const runningAppDir = state.stellaAppDir ?? config.stellaAppDir;
        const installLayout = resolveInstallLayout(runningAppDir, resolveSourceAppDir(runningAppDir));
        const appSourceService = new AppSourceService({
            stellaAppDir: installLayout.sourceAppDir,
            installLayout,
            applyRelease: (slotDir) => state.rendererSource?.applyRelease(slotDir),
            installed: process.env.STELLA_DRAFT_COPY !== "1" && (isInstalledProduct() || process.env.STELLA_APP_SOURCE_INSTALLED === "1"),
            initialState: state.handover?.appSource?.lastPublishedState,
            broadcast: (next) => {
                if (next.waiting.some((offer) => offer.kind === "draft" && !offer.stale) ||
                    next.remote.status === "ahead" ||
                    next.upstream.status === "ahead") {
                    updateTransition.prewarm();
                }
                appSourceState.broadcast(getAllWindows(context), next);
                state.updateOutcomes?.observe();
            },
            isAnyWindowVisible: () => BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isVisible() && !window.isMinimized()),
            applyRendererChanges: (paths, sourceDir) => state.rendererSource?.applyChanges(paths, sourceDir),
            handoff: new HostHandoff(),
            reportLive: reportLauncherLiveUpdate,
            live: {
                canActivateRuntime: async () => (await state.stellaHostRunner?.canActivateRuntime()) === true,
                activeRuntimeDir: () => state.stellaHostRunner?.activeRuntimeDir(),
                activateRuntime: async (targetDir, rollback, commit, sourceDir) => {
                    const runner = state.stellaHostRunner;
                    if (!runner) return { status: "busy" };
                    return runner.activateRuntime(targetDir, rollback, commit, sourceDir);
                },
            },
            userQuietFor: async () => {
                if (state.showStella?.isActive()) return 0;
                if (!stellaWindowFocused()) return null;
                return (await state.rendererSource?.quietFor()) ?? null;
            },
            systemIdle,
            userOccupied,
            restartWouldMoveWindow,
            recordingOpen: () => Boolean(state.showStella?.isActive()),
            voiceActive: () => Boolean(services.uiStateService.state.isVoiceRtcActive || mediaPage.isBusy || voicePage.isBusy),
            dictationActive: () => isDictationActive(),
            meetingCaptureActive: isMeetingCaptureActive,
            pendingDialogs: () => hostDialogs.pending.size > 0,
            replying: async () => (await state.stellaHostRunner?.replying?.()) === true,
            answering: async () => (await state.stellaHostRunner?.answering?.()) === true,
            working: async () => (await state.stellaHostRunner?.working?.()) === true,
            stellaFocused: () => Boolean(state.showStella?.isActive()) || stellaWindowFocused(),
            isUserAway: () => {
                if (state.showStella?.isActive()) return false;
                const window = state.windowManager?.getFullWindow() ?? null;
                return !window || window.isDestroyed() || !window.isVisible() || window.isMinimized();
            },
            coverRenderer: () => updateTransition.cover(),
            // The Mac launcher puts its hold in front of every app (orderFrontRegardless), so a background restart there
            // goes without one; the Windows launcher slips a background hold in at the window's own place.
            beforeRelaunch: () => (process.platform === "darwin" && !stellaWindowFocused() ? Promise.resolve(null) : updateTransition.holdForRelaunch()),
            launcherPreparesOnRelaunch: isLauncherPresent(),
            reportPrepared,
            relaunch: (options) => {
                state.keepRuntimeAcrossRelaunch = options?.keepRuntime === true;
                if (options?.retained) relaunchApp();
                else void relaunchKeepingWindow();
            },
            updateScratchDir: path.join(app.getPath("userData"), "update-merge"),
            dispatchAgentBrief: async (brief) => {
                const runner = lifecycle.getRunner();
                const conversationId = services.uiStateService.state.conversationId;
                if (!runner || !conversationId) {
                    throw new Error("Stella isn't ready to install this update yet.");
                }
                const { threadId } = await runner.createBackgroundAgent({
                    conversationId,
                    description: brief.description,
                    prompt: brief.prompt,
                    agentType: "general",
                });
                return { conversationId, threadId };
            },
            tellAgent: async (agentId, messageId, text) => {
                const runner = lifecycle.getRunner();
                if (!runner) return false;
                const outcome = await runner.messageAgent({
                    threadId: agentId,
                    messageId,
                    text: formatAgentMessage({ threadId: "stella", label: "Stella" }, text, { starter: true }),
                });
                return outcome !== "not_found" && outcome !== "refused";
            },
            getDeviceId: () => state.deviceId ?? null,
            modelResolve: async ({ system, user, signal }) => {
                const runner = lifecycle.getRunner();
                if (!runner) {
                    throw new Error("Stella isn't ready to merge this update yet.");
                }
                signal?.throwIfAborted();
                const requestId = crypto.randomUUID();
                const log = (event, data) => getMainLogger()?.process(event, { request: requestId.slice(0, 8), ...data });
                const startedAt = Date.now();
                let cancelledAt = 0;
                const cancel = () => {
                    cancelledAt = Date.now();
                    Promise.resolve()
                        .then(() => runner.cancelOneShotCompletion({ requestId }))
                        .then((result) => log("app-source.merge-model-cancel", { cancelled: Boolean(result?.cancelled), afterMs: cancelledAt - startedAt }), (error) => log("app-source.merge-model-cancel", { cancelled: false, afterMs: cancelledAt - startedAt, message: error instanceof Error ? error.message : String(error) }));
                };
                signal?.addEventListener("abort", cancel, { once: true });
                try {
                    const { text } = await runner.runOneShotCompletion({
                        agentType: "general",
                        systemPrompt: system,
                        userText: user,
                        maxOutputTokens: 32_000,
                        reasoningEffort: "medium",
                        requestId,
                    });
                    return text;
                }
                finally {
                    signal?.removeEventListener("abort", cancel);
                    if (cancelledAt)
                        log("app-source.merge-model-ended", { msAfterCancel: Date.now() - cancelledAt });
                }
            },
            agentRunning: async ({ conversationId, threadId }) => {
                const runner = lifecycle.getRunner();
                const inConversation = conversationId || services.uiStateService.state.conversationId;
                if (!runner || !inConversation) return null;
                const { agents } = await runner.piChat({ op: "agents", conversationId: inConversation });
                const agent = agents.find((entry) => entry.threadId === threadId);
                if (!agent) return conversationId ? false : null;
                return agent.status === "running" || agent.status === "waiting";
            },
            hasConnectedAccount: () => services.authService.getHostHasConnectedAccount(),
            getBackendUrl: () => services.authService.getBackendUrl(),
            getAuthToken: (request) => services.authService.getBackendToken(request),
            onAccountChange: (listener) => services.authService.onAccountChange(listener),
            log: (event, data) => getMainLogger()?.process(event, data),
            beforeAction: assertHeadSigned,
            beforeMove: signCommit,
            afterApply: signHead,
            onForkCurrent: (cwd) => buildAndUploadWebRenderer(cwd, {
                getBackendUrl: () => services.authService.getBackendUrl(),
                getAuthToken: () => services.authService.getAuthToken(),
                log: (event, data) => getMainLogger()?.process(event, data),
            }),
            onUpdateFailed: (version, cause) => state.updateOutcomes?.failed(version, cause),
            stellaDataDir: state.stellaDataDirPath ?? config.stellaDataDirPath,
        });
        state.appSourceService = appSourceService;
        state.processRuntime.registerCleanup("will-quit", "app-source", () => {
            appSourceService.dispose();
        });
        if (process.env.STELLA_DRAFT_COPY !== "1" && (isInstalledProduct() || process.env.STELLA_APP_SOURCE_INSTALLED === "1")) {
            const updateOutcomes = new UpdateOutcomes({
                stellaDataDirPath: state.stellaDataDirPath ?? config.stellaDataDirPath,
                stellaAppDir: installLayout.sourceAppDir,
                updateWait: () => appSourceService.updateWait(),
                settled: () => appSourceService.updateSettled(),
                allowed: () => services.anonymousCounts?.allowed() ?? false,
                record: (event) => services.anonymousCounts?.recordUpdateOutcome(event) ?? Promise.resolve(),
                log: (event, data) => getMainLogger()?.process(event, data),
            });
            state.updateOutcomes = updateOutcomes;
            updateOutcomes.start();
            state.processRuntime.registerCleanup("will-quit", "update-outcomes", () => updateOutcomes.stop());
        }
    }
    const selfHostApi = createSelfHostApi({
        service: services.selfHostService,
        appPartition: config.sessionPartition,
    });
    const appSourceApi = createAppSourceApi({
        getService: () => state.appSourceService ?? null,
        appPartition: config.sessionPartition,
    });
    const toggleRealtimeVoiceImpl = () => {
        toggleRealtimeVoice({
            uiStateService: services.uiStateService,
        });
    };
    let wakeword = null;
    let wakewordDisposed = false;
    let wakewordPausedForVoice = services.uiStateService.state.isVoiceRtcActive;
    let wakewordPausedForDictation = false;
    const syncWakewordPause = () => {
        wakeword?.setPaused(wakewordPausedForVoice || wakewordPausedForDictation);
    };
    const ensureWakeword = (threshold) => {
        if (wakewordDisposed) {
            return null;
        }
        if (!wakeword) {
            const effectiveThreshold = typeof threshold === "number"
                ? threshold
                : (lifecycle.getStellaDataDir() ? loadLocalPreferences(lifecycle.getStellaDataDir()).wakeWordThreshold : 0.6);
            const onWake = () => {
                if (services.uiStateService.state.isVoiceRtcActive)
                    return;
                if (wakeWordDictates) {
                    if (!isDictationActive())
                        startHandsFreeDictation();
                    return;
                }
                toggleRealtimeVoiceImpl();
            };
            const testMic = process.env.RUNE_TEST_MIC?.trim();
            if (!engineHasWakeWord() && testMic && testMic !== "real") {
                console.warn("[wakeword] this engine has no wake-word feature, and the helper never runs with a stand-in microphone");
                return null;
            }
            wakeword = engineHasWakeWord()
                ? new EngineWakeWord({ onWake })
                : new WakewordService({
                    threshold: effectiveThreshold,
                    onWake: (event) => {
                        console.log(`[wakeword] detected "${event.model}" (score=${event.score.toFixed(3)})`);
                        onWake();
                    },
                });
            syncWakewordPause();
        }
        return wakeword;
    };
    const voice = createVoiceApi({
        uiState: services.uiStateService.state,
        getAppReady: () => state.appReady,
        windowManager: state.windowManager,
        broadcastUiState: () => services.uiStateService.broadcast(),
        toggleRealtimeVoice: toggleRealtimeVoiceImpl,
        getStellaHostRunner: lifecycle.getRunner,
        onStellaHostRunnerChanged: lifecycle.onRunnerChanged,
        getOverlayController: () => state.overlayController ?? null,
        getActiveCloudConversationCacheAuthority: () => services.localChatHistoryService.getActiveCloudConversationCacheAuthority(),
        stellaAppDir: state.stellaAppDir,
        stellaDataDirPath: state.stellaDataDirPath,
    });
    const dictationTap = createDictationApi({
        windowManager: state.windowManager,
        stellaAppDir: config.stellaAppDir,
        getCompanionController: () => state.companionController ?? null,
        getStellaDataDir: lifecycle.getStellaDataDir,
        getUiState: (key) => state.uiStateKvStore?.get(key) ?? null,
        onDictationActiveChanged: (active) => {
            wakewordPausedForDictation = active;
            syncWakewordPause();
        },
    });
    isDictationActive = () => Boolean(dictationTap.isActive?.());
    startHandsFreeDictation = () => dictationTap.toggle({ handsFree: true });
    state.dictationDispose = dictationTap.dispose;
    state.prefetchLocalDictationModel = dictationTap.prefetchModel;
    services.globalInputHook.setDictationTapHandlers({ isEnabled: dictationTap.isEnabled, toggle: dictationTap.toggle });
    const showStella = createShowStellaApi({
        getStellaDataDir: lifecycle.getStellaDataDir,
        getOverlay: () => state.overlayController ?? null,
        getFullWindow: () => state.windowManager?.getFullWindow() ?? null,
        ensureFullWindow: () => state.windowManager?.ensureFullWindow() ?? null,
        showFullWindow: () => state.windowManager?.showWindow(),
        input: services.globalInputHook,
        captureService: services.captureService,
        isOverlay: (caller) => {
            const overlay = state.overlayController?.getWebContents();
            return Boolean(overlay && caller.sender === overlay);
        },
    });
    state.showStella = showStella.controller;
    app.on("will-quit", () => showStella.controller.dispose());
    const companionApi = createCompanionApi({
        getCompanionController: () => state.companionController ?? null,
        windowManager: state.windowManager,
    });
    services.uiStateService.onVoiceActiveChanged((active) => {
        wakewordPausedForVoice = active;
        syncWakewordPause();
        syncVoiceRuntimeOverlay();
    });
    syncWakewordPause();
    void startupAppPainted.then(() => {
        if (wakewordDisposed || state.isQuitting || state.processRuntime.isShuttingDown()) {
            return;
        }
        const stellaDataDir = lifecycle.getStellaDataDir();
        if (!stellaDataDir) {
            return;
        }
        const wakePrefs = loadLocalPreferences(stellaDataDir);
        wakeWordDictates = wakePrefs.wakeWordAction === "dictate";
        if (wakePrefs.wakeWordEnabled) {
            wakewordEnabledForRuntime = true;
            ensureWakeword(wakePrefs.wakeWordThreshold)?.setEnabled(true);
            syncVoiceRuntimeOverlay();
        }
    });
    const restartWakewordAfterResume = () => wakeword?.restart();
    powerMonitor.on("resume", restartWakewordAfterResume);
    const disposeWakeword = async () => {
        wakewordDisposed = true;
        wakewordEnabledForRuntime = false;
        voiceRuntimeOverlayClaimed = false;
        powerMonitor.removeListener("resume", restartWakewordAfterResume);
        wakeword?.dispose();
        await disposeWakeModelPrefetch();
        wakeword = null;
    };
    state.wakewordDispose = disposeWakeword;
    state.processRuntime.registerCleanup("will-quit", "wakeword-service", disposeWakeword);
    state.deviceRequestHandlers = {
        readFile: display.readFileForRequest,
        readThumbnail: display.readThumbnailForRequest,
        statPath: display.statForRequest,
        listFolder: display.listForRequest,
        renderOfficePreview: officePreview.renderForRequest,
        voiceConfig: voice.configForRequest,
        voiceExecuteTool: voice.executeToolForRequest,
        releaseSavedValue: (params) => services.userAskService.releaseSaved(params),
        helperFetch: (params) => viewsHostVault.facade.helperFetch(params),
        claudeLogin: services.claudeLocalAccounts
            ? {
                start: (params) => services.claudeLocalAccounts.startRemoteLogin(params),
                finish: (params) => services.claudeLocalAccounts.finishRemoteLogin(params),
                cancel: (params) => services.claudeLocalAccounts.cancelRemoteLogin(params),
            }
            : undefined,
    };
    installDesktopServices(composeDesktopApi({
        agent: agentApi,
        anonymousCounts: anonymousCountsApi,
        appSource: appSourceApi,
        auxWindows: createAuxWindowsApi({
            getOverlay: () => state.overlayController ?? null,
            getViewerWindows: () => state.viewerWindows ?? null,
        }),
        backendLive: backendLive.api,
        browser: browserApi,
        capture: captureApi,
        catalog: createCatalogApi({ catalogLaunch: services.catalogLaunch }),
        chatAlert: chatAlertApi,
        chatEvidence: chatEvidenceApi,
        cloudHomeSync: cloudHomeSyncApi,
        companion: companionApi,
        dictation: dictationTap.api,
        display: display.api,
        driveKeep: createDriveKeepApi({
            getStellaHostRunner: lifecycle.getRunner,
            onStellaHostRunnerChanged: lifecycle.onRunnerChanged,
        }),
        externalOpener: externalOpenerApi,
        inAppBrowser: inAppBrowser.api,
        localChat: localChatApi,
        meetingCapture: meetingCaptureApi,
        memorySync: memorySyncApi,
        nativeIntegration: nativeIntegrationApi,
        officePreview: officePreview.api,
        planReadings: createPlanReadingsApi({ getStellaDataDir: lifecycle.getStellaDataDir }),
        remoteExecutionConsent: remoteExecutionConsentApi,
        schedule: scheduleApi,
        selfHost: selfHostApi,
        sharedViews: createSharedViewsApi({ sharedViewTake: services.sharedViewTake }),
        showStella: showStella.api,
        system: systemApi,
        music: musicApi,
        theme: themeApi,
        ui: uiApi,
        uiState: uiStateKv.api,
        upkeep: createUpkeepApi({
            getStellaDataDir: lifecycle.getStellaDataDir,
            getRunner: lifecycle.getRunner,
            changed: () => upkeepChoiceChanged.broadcast(getAllWindows(context)),
        }),
        voice: voice.api,
        wakeWord: createWakeWordApi({
            getStellaDataDir: lifecycle.getStellaDataDir,
            onActionChanged: (action) => {
                wakeWordDictates = action === "dictate";
                syncVoiceRuntimeOverlay();
            },
            setListening: (enabled) => {
                wakewordEnabledForRuntime = Boolean(enabled);
                if (enabled) {
                    ensureWakeword()?.setEnabled(true);
                }
                else {
                    wakeword?.setEnabled(false);
                }
                syncVoiceRuntimeOverlay();
            },
        }),
        website: websiteApi,
    }));
};
