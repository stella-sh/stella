import { app } from "../../host/platform/index.ts";
import path from "node:path";
import { DESKTOP_DIR, RUNNING_APP_DIR, SOURCE_APP_DIR } from "../app-paths.js";
import { isInstalledProduct } from "../app-identity.js";
import { isPrebuiltReleaseDir } from "@stella/node-shared/shared/prebuilt-release";
import { AuthService, launcherServerId } from "../services/auth-service.js";
import { noteContentServer } from "../services/content-server.js";
import { SelfHostService } from "../services/self-host-service.js";
import { redeemConnectClaim } from "../services/connect-claim-service.js";
import { isLauncherPresent, relaunchApp } from "../launcher-client.js";
import { CaptureService } from "../services/capture-service.js";
import { createComposerAttachmentsStore } from "../services/composer-attachments-store.js";
import { MouseHookManager } from "../input/mouse-hook.js";
import { UserAskService } from "../services/user-ask-service.js";
import { ConnectorCredentialService } from "../services/connector-credential-service.js";
import { ConnectorConnectService } from "../services/connector-connect-service.js";
import { EngineAccountAccess } from "../services/engine-account-access.js";
import { MemorySyncService } from "../services/memory-sync/memory-sync-service.js";
import { ClaudeLocalAccounts } from "../services/claude-local-accounts.js";
import { ANTIGRAVITY_CLI_UPDATER, CLAUDE_CLI_UPDATER, CliUpdater } from "../services/cli-updater.js";
import { ExternalLinkService } from "../services/external-link-service.js";
import { readConfiguredCanvasShareBaseUrl } from "../services/canvas-share-service.js";
import { isCanvasShareUrl } from "@stella/contracts/canvas-share";
import { LocalChatHistoryService } from "../services/local-chat-history-service.js";
import { SecurityPolicyService } from "../services/security-policy-service.js";
import { UiStateService } from "../services/ui-state-service.js";
import { keepChatsOf } from "@stella/node-shared/storage/forget-chats";
import { endSignedOutPeriod, noteAccountChange, openSignedOutPeriod } from "@stella/node-shared/storage/account-change";
import { RENDERER_ORIGIN } from "@stella/node-shared/renderer/origin.js";
import { getOnboardingCompleted, loadLocalPreferences } from "@stella/node-shared/preferences/local-preferences";
import { startupAppPainted } from "../observability/app-paint.js";
import { initMainProcessTelemetry } from "../observability/main-telemetry.js";
import { TelemetryEligibility } from "../observability/telemetry-eligibility.js";
import { noteTelemetryOptIn } from "../observability/telemetry-opt-in.js";
import { AnonymousCounts } from "../observability/anonymous-counts.js";
import { InstallSource } from "../services/install-source.js";
import { recoverWindowsDownloadCarry } from "../services/download-carry.js";
import { getMainLogger } from "../observability/main-logger.js";
import { authSessionInvalidated, browserSignInResult, claudeAccountsChanged, displayOpenShareLink, localChatUpdated, memorySyncStatus, selfHostPairLink, telemetryOptInChanged, websiteAsk, catalogAppChanged, sharedViewPending, } from "../api/events.js";
import { readPlanReadings } from "../api/plan-readings.js";
import { PlanReadingsSync } from "../services/plan-readings-sync.js";
import { AskLinkInbox } from "../services/ask-link.js";
import { CatalogLaunch } from "../services/catalog-launch.js";
import { SharedViewTake } from "../services/shared-view-take.js";
export const createBootstrapServices = (options) => {
    const { config, lifecycle, state } = options;
    const uiStateService = new UiStateService();
    const externalLinkService = new ExternalLinkService();
    const localChatHistoryService = new LocalChatHistoryService({
        stellaAppDir: config.stellaDataDirPath,
        onUpdated: (payload) => {
            localChatUpdated.broadcast(options.getAllWindows(), payload ?? null);
        },
    });
    externalLinkService.trustRendererOrigin(RENDERER_ORIGIN);
    externalLinkService.setCanvasShareHandler((url) => {
        const baseUrl = readConfiguredCanvasShareBaseUrl();
        if (!baseUrl || !isCanvasShareUrl(url, baseUrl))
            return false;
        const windows = options.getAllWindows().filter((window) => !window.isDestroyed());
        if (windows.length === 0)
            return false;
        displayOpenShareLink.broadcast(windows, { url });
        return true;
    });
    const securityPolicyService = new SecurityPolicyService({
        windowManagerTarget: lifecycle,
    });
    let connectorCredentialService = null;
    let selfHostService = null;
    const askLinkInbox = new AskLinkInbox();
    // The catalog App this computer opens with (stella.sh/apps): decided before the window first draws.
    const isNewInstallAtBoot = !getOnboardingCompleted(config.stellaDataDirPath);
    const downloadsFolder = () => {
        try {
            return app.getPath("downloads");
        }
        catch {
            return null;
        }
    };
    const catalogLaunch = new CatalogLaunch({
        stellaDataDirPath: config.stellaDataDirPath,
        runningCatalogDir: path.join(RUNNING_APP_DIR, "packages", "desktop-rune", "catalog"),
        installed: isPrebuiltReleaseDir(RUNNING_APP_DIR) ||
            (process.env.STELLA_DRAFT_COPY !== "1" && (isInstalledProduct() || process.env.STELLA_APP_SOURCE_INSTALLED === "1")),
        legacyCatalogDirs: [path.join(SOURCE_APP_DIR, "packages", "desktop-rune", "catalog")],
        isNewInstall: isNewInstallAtBoot,
        onChange: () => catalogAppChanged.broadcast(options.getAllWindows()),
        log: (message) => console.log(`[catalog] ${message}`),
    });
    // Windows drops the address a download was made from before the launcher can hand it over; a carrying download's
    // name brings it back (download-carry.ts). The catalog App takes it first, then the install source looks.
    const recoveredDownload = recoverWindowsDownloadCarry({
        isNewInstall: isNewInstallAtBoot,
        stellaDataDirPath: config.stellaDataDirPath,
        downloadsFolder,
        log: (message) => console.log(`[install-source] ${message}`),
    })
        .catch(() => ({ urls: [], pending: false }))
        .then((download) => {
        catalogLaunch.adoptDownload(download.urls);
        return download;
    });
    const sharedViewTake = new SharedViewTake({
        stellaDataDirPath: config.stellaDataDirPath,
        shareBaseUrl: () => readConfiguredCanvasShareBaseUrl() ?? "https://stellashare.app",
        onPending: () => sharedViewPending.broadcast(options.getAllWindows()),
        log: (message) => console.log(`[shared-views] ${message}`),
    });
    const focusFullWindow = () => {
        const full = state.windowManager?.getFullWindow();
        if (full && !full.isDestroyed()) {
            if (full.isMinimized())
                full.restore();
            full.show();
            full.focus();
        }
    };
    const authService = new AuthService({
        authProtocol: config.authProtocol,
        projectDir: DESKTOP_DIR,
        sessionPartition: config.sessionPartition,
        runnerTarget: lifecycle,
        onAuthCallback: (url) => {
            if (connectorCredentialService?.handleExternalOAuthCallback(url)) {
                return;
            }
            console.warn("[security] Rejected unhandled protocol callback URL.");
        },
        onPairingLink: (url) => {
            selfHostService?.receiveLink(url);
        },
        onAccountSignedOut: (userId) => openSignedOutPeriod(state.stellaDataDirPath ?? config.stellaDataDirPath, userId),
        onAccountRemembered: (userId) => {
            noteAccountChange(state.stellaDataDirPath ?? config.stellaDataDirPath, userId);
            endSignedOutPeriod(state.stellaDataDirPath ?? config.stellaDataDirPath, userId);
            void keepChatsOf(state.stellaDataDirPath ?? config.stellaDataDirPath, userId).catch((error) => console.warn("[auth] Couldn't keep the chats of the account that signed in again.", error));
        },
        onAskLink: (text) => {
            const full = state.windowManager?.getFullWindow();
            if (full && !full.isDestroyed()) {
                if (full.isMinimized()) full.restore();
                full.show();
                full.focus();
            }
            askLinkInbox.receive(text, () => websiteAsk.broadcast(options.getAllWindows()));
        },
        onAppLink: (catalogApp) => {
            focusFullWindow();
            catalogLaunch.openLink(catalogApp);
        },
        // A shared View or App's "Open in Stella": the View itself; the request the link also carries only when it can't be had.
        onShareLink: (share, askText) => {
            focusFullWindow();
            void sharedViewTake.openLink(share).then((taken) => {
                if (!taken && askText) askLinkInbox.receive(askText, () => websiteAsk.broadcast(options.getAllWindows()));
            });
        },
        onConnectClaim: (code) => {
            void redeemConnectClaim({
                getBackendUrl: () => authService.getBackendUrl(),
                getAuthToken: () => authService.getAuthToken(),
                focusApp: () => {
                    const full = state.windowManager?.getFullWindow();
                    if (full && !full.isDestroyed()) {
                        if (full.isMinimized()) full.restore();
                        full.show();
                        full.focus();
                    }
                },
            }, code);
        },
        // Stella opened again (a second instance, or the launcher's "focus" when it is reopened)
        // shows the window wherever it is: minimized, or hidden in the tray after its close button
        // on Windows, where focus() alone does nothing.
        onSecondInstanceFocus: (activation) => {
            const windowManager = state.windowManager;
            if (!windowManager) {
                activation?.onRestored?.("none");
                return;
            }
            void windowManager.restorePrimary({ activationToken: activation?.activationToken })
                .then((outcome) => activation?.onRestored?.(outcome));
        },
        onSessionInvalidated: () => {
            authSessionInvalidated.broadcast(options.getAllWindows());
        },
        onBrowserSignInResult: (result) => {
            const full = state.windowManager?.getFullWindow();
            if (full && !full.isDestroyed()) {
                if (full.isMinimized()) full.restore();
                full.show();
                full.focus();
            }
            browserSignInResult.broadcast(options.getAllWindows(), result);
        },
    });
    void app.whenReady().then(() => authService.keepLastFrame());
    selfHostService = new SelfHostService({
        getBackendUrl: () => authService.getBackendUrl(),
        getAuthToken: () => authService.getAuthToken(),
        applySessionToken: (token) => authService.applySessionToken(token),
        relaunch: () => relaunchApp(),
        canRelaunchThroughLauncher: () => isLauncherPresent(),
        onPairingLink: (link) => {
            const full = state.windowManager?.getFullWindow();
            if (full && !full.isDestroyed()) {
                if (full.isMinimized()) full.restore();
                full.show();
                full.focus();
            }
            selfHostPairLink.broadcast(options.getAllWindows(), { link });
        },
    });
    noteTelemetryOptIn(config.stellaDataDirPath);
    const telemetry = initMainProcessTelemetry({
        stellaDataDirPath: config.stellaDataDirPath,
        environment: config.telemetryEnvironment,
        getAuthToken: () => authService.getAuthToken(),
        hasAccount: () => authService.hasStoredAccount(),
    });
    const telemetryEligibility = new TelemetryEligibility({
        stellaDataDirPath: config.stellaDataDirPath,
        hasAccount: () => authService.hasStoredAccount(),
    });
    const anonymousCounts = new AnonymousCounts({
        eligibility: telemetryEligibility,
        onCouldSendChanged: () => telemetryOptInChanged.broadcast(options.getAllWindows()),
        stellaDataDirPath: config.stellaDataDirPath,
        environment: config.telemetryEnvironment,
        isSignedIn: async () => await authService.getAuthToken().then(Boolean, () => true),
        hasAccount: () => authService.getHostHasConnectedAccount(),
        isSelfHosted: () => Boolean(launcherServerId()),
        getStellaAppDir: () => state.appSourceService?.runningAppDir ?? state.stellaAppDir ?? config.stellaAppDir,
    });
    anonymousCounts.start();
    authService.onAccountChange(() => {
        void anonymousCounts.accountChanged();
        void telemetry.flush();
    });
    const installSource = new InstallSource({
        stellaDataDirPath: config.stellaDataDirPath,
        isNewInstall: () => isNewInstallAtBoot,
        downloadsFolder,
        onGuideFound: (guideId) => void anonymousCounts.recordInstallSource(guideId),
        catalogApp: () => catalogLaunch.current(),
        recoveredDownload: () => recoveredDownload,
        takeShared: (share, ref) => sharedViewTake.openLink(share, ref),
    });
    void installSource.guide();
    const userAskService = new UserAskService({
        getAllWindows: () => options.getAllWindows(),
        getStellaAppDir: () => lifecycle.getStellaDataDir(),
        getDeviceId: () => state.deviceId,
        getRunner: () => lifecycle.getRunner(),
        getInAppBrowserService: () => state.inAppBrowserService,
        getBackendUrl: () => authService.getBackendUrl(),
        getAuthToken: (request) => authService.getBackendToken(request),
        notificationContext: { state },
        log: (event, data) => getMainLogger()?.process(event, data),
    });
    void startupAppPainted.then(() => userAskService.startMirror());
    const engineAccountAccess = new EngineAccountAccess({
        getBackendUrl: () => authService.getBackendUrl(),
        getAuthToken: (request) => authService.getBackendToken(request),
    });
    const claudeCliUpdater = new CliUpdater(config.stellaDataDirPath, CLAUDE_CLI_UPDATER);
    const antigravityCliUpdater = new CliUpdater(config.stellaDataDirPath, ANTIGRAVITY_CLI_UPDATER);
    const claudeLocalAccounts = new ClaudeLocalAccounts({
        stellaDataDir: config.stellaDataDirPath,
        engineAccounts: engineAccountAccess,
        loadDeviceId: async () => (await options.loadDeviceId?.()) ?? null,
        onChanged: () => {
            claudeAccountsChanged.broadcast(options.getAllWindows());
        },
        onCliFound: () => claudeCliUpdater.noteCliFound(),
        takeOverSessions: async (login) => {
            await lifecycle.getRunner()?.takeOverClaudeSessions(login);
        },
        backgroundChecks: () => authService.hasStoredAccount() ||
            loadLocalPreferences(config.stellaDataDirPath).agentRuntimeEngine === "claude_code_local",
    });
    const planReadingsSync = new PlanReadingsSync({
        engineAccounts: engineAccountAccess,
        loadDeviceId: async () => (await options.loadDeviceId?.()) ?? null,
        read: () => readPlanReadings(config.stellaDataDirPath),
    });
    noteContentServer(config.stellaDataDirPath);
    const memorySync = new MemorySyncService({
        stellaDataDir: config.stellaDataDirPath,
        getBackendUrl: () => authService.getBackendUrl(),
        getAuthToken: () => authService.getAuthToken(),
        hasConnectedAccount: () => authService.getHostHasConnectedAccount(),
        signedOut: () => !authService.hasStoredAccount(),
        memoryEnabled: () => loadLocalPreferences(config.stellaDataDirPath).memoryEnabled,
        // A merge is one model call on the route merge agents used (the general agent's), at low effort: it leaves no
        // conversation, report or agent behind.
        completeMerge: async ({ requestId, systemPrompt, userText, maxOutputTokens, signal }) => {
            const runner = lifecycle.getRunner();
            if (!runner) {
                throw new Error("Stella isn't ready to merge memory yet.");
            }
            signal.throwIfAborted();
            const cancel = () => {
                void Promise.resolve()
                    .then(() => runner.cancelOneShotCompletion({ requestId }))
                    .catch(() => undefined);
            };
            signal.addEventListener("abort", cancel, { once: true });
            try {
                const { text } = await runner.runOneShotCompletion({
                    agentType: "general",
                    systemPrompt,
                    userText,
                    maxOutputTokens,
                    reasoningEffort: "low",
                    requestId,
                });
                return text;
            }
            finally {
                signal.removeEventListener("abort", cancel);
            }
        },
        stopAgent: async (threadId) => {
            const runner = lifecycle.getRunner();
            if (!runner) return false;
            const outcome = await runner.stopAgent(threadId);
            return outcome !== "refused";
        },
        eraseAgentThreads: async (threadPrefix) => {
            const runner = lifecycle.getRunner();
            if (!runner) throw new Error("Stella isn't ready to erase yet. Try again in a moment.");
            await runner.eraseAgentThreads(threadPrefix);
            await localChatHistoryService.eraseCloudConversationCacheAgentThreads(threadPrefix);
        },
        broadcast: (status) => {
            memorySyncStatus.broadcast(options.getAllWindows(), status);
        },
        log: (event, data) => getMainLogger()?.process(event, data),
    });
    void startupAppPainted.then(() => memorySync.migrateSignedOutLayout());
    app.on("browser-window-focus", () => {
        void startupAppPainted.then(() => {
            claudeLocalAccounts.noteWindowFocus();
            memorySync.noteWindowFocus();
        });
    });
    connectorCredentialService = new ConnectorCredentialService({
        getUserAskService: () => userAskService,
        getActiveConversationId: () => uiStateService.state.conversationId?.trim() || null,
        getStellaAppDir: () => lifecycle.getStellaDataDir(),
        getAuthToken: () => authService.getAuthToken(),
        getBackendUrl: () => authService.getBackendUrl(),
    });
    const connectorConnectService = new ConnectorConnectService({
        windowManagerTarget: lifecycle,
        getStellaAppDir: () => lifecycle.getStellaDataDir(),
        connectorCredentialService,
        isBrowserExtensionConnected: options.isBrowserExtensionConnected,
        getAuthToken: () => authService.getAuthToken(),
        getBackendUrl: () => authService.getBackendUrl(),
    });
    const composerAttachments = createComposerAttachmentsStore(config.stellaDataDirPath, (message) => getMainLogger()?.process("capture.attachments", { message }));
    const captureService = new CaptureService({
        window: {
            getAllWindows: () => options.getAllWindows(),
        },
        overlay: {
            startRegionCapture: () => state.overlayController?.startRegionCapture(),
            endRegionCapture: () => state.overlayController?.endRegionCapture(),
            suspendRegionCaptureForScreenshot: () => state.overlayController?.suspendRegionCaptureForScreenshot(),
            restoreRegionCaptureAfterScreenshot: () => state.overlayController?.restoreRegionCaptureAfterScreenshot(),
            getOverlayBounds: () => state.overlayController?.getWindow()?.getBounds() ?? null,
        },
        updateUiState: (partial) => uiStateService.update(partial),
        attachments: composerAttachments,
    });
    void captureService.restoreAttachments();
    const globalInputHook = new MouseHookManager();
    return {
        authService,
        askLinkInbox,
        catalogLaunch,
        sharedViewTake,
        selfHostService,
        captureService,
        globalInputHook,
        userAskService,
        connectorCredentialService,
        connectorConnectService,
        engineAccountAccess,
        claudeLocalAccounts,
        planReadingsSync,
        claudeCliUpdater,
        antigravityCliUpdater,
        memorySync,
        externalLinkService,
        localChatHistoryService,
        securityPolicyService,
        telemetry,
        anonymousCounts,
        installSource,
        uiStateService,
    };
};
