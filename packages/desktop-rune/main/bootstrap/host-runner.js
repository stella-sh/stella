import { steadyNow } from "@stella/contracts/server-clock";
import { app } from "../../host/platform/index.ts";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveNativeHelperPath } from "../native-helper-path.js";
import { clearSupersededDeviceId as clearStoredSupersededDeviceId, deviceSignerForIdentity, forgetDeviceIdentity, getOrCreateDeviceIdentity, signDeviceInputWith, } from "@stella/node-shared/home/device";
import { serveConnectorTokenStoreRequest } from "@stella/node-shared/connectors/token-store-service";
import { createStellaHostRunner, } from "../stella-host-runner.js";
import { broadcastLocalChatUpdated, broadcastScheduleUpdated, getAllWindows, pendingRemoteExecutionRequest, } from "./context.js";
import { startOfficePreviewBridge } from "./office-preview-bridge.js";
import { showStellaNotification } from "../services/notification-service.js";
import { serveDeviceRequest } from "../services/device-request-service.js";
import { hasMacPermission, requestMacPermission } from "../utils/macos-permissions.js";
import { getMainLogger } from "../observability/main-logger.js";
import { deliverConnectorSignIn } from "../services/integration-flows.js";
import { deliverAppServiceProgress, resolveLlmOAuthApiKeyInRuntime, } from "../services/runtime-app-services.js";
import { getLocalLlmCredential, listLocalLlmCredentials, } from "@stella/node-shared/storage/llm-credentials";
import { getLocalLlmOAuthApiKey, listLocalLlmOAuthCredentials, } from "@stella/node-shared/storage/llm-oauth-credentials";
import { activeChatGptPlanType, getChatGptAccessToken, hasUsableChatGptProfile, } from "@stella/node-shared/storage/chatgpt-profiles";
import { t } from "../services/i18n-service.js";
import { displayUpdate, executionRemoteRequest, executionTargetSet, piChatEvents, planReadingsChanged, upkeepChoiceChanged } from "../api/events.js";
const CHAT_MOVES = new Set(["submission", "send_settled", "run_start", "message_start", "message_update", "message_end", "entry_appended"]);
export const loadStellaDeviceIdentity = async (context) => {
    const { state } = context;
    const stellaDataDirPath = state.stellaDataDirPath;
    if (!stellaDataDirPath) {
        throw new Error("Stella data directory is not initialized.");
    }
    const existingPromise = state.deviceIdentityPromise;
    if (existingPromise) {
        return await existingPromise;
    }
    const loadPromise = getOrCreateDeviceIdentity(stellaDataDirPath).then((identity) => {
        if (state.deviceIdentityPromise === loadPromise) {
            state.deviceId = identity.deviceId;
        }
        return identity;
    });
    state.deviceIdentityPromise = loadPromise;
    try {
        return await loadPromise;
    }
    catch (error) {
        if (state.deviceIdentityPromise === loadPromise) {
            state.deviceIdentityPromise = null;
        }
        throw error;
    }
};

export const forgetStellaDeviceIdentity = async (context, stellaDataDirPath) => {
    const { state } = context;
    await state.deviceIdentityPromise?.catch(() => undefined);
    await forgetDeviceIdentity(stellaDataDirPath);
    state.deviceIdentityPromise = null;
    state.deviceId = null;
};

export const loadStellaDeviceId = async (context) => {
    if (context.state.deviceId) {
        return context.state.deviceId;
    }
    const identity = await loadStellaDeviceIdentity(context);
    return identity.deviceId;
};

export const loadStellaDeviceSigner = async (context) => deviceSignerForIdentity(await loadStellaDeviceIdentity(context));

// macOS attributes TCC (Accessibility) checks to the "responsible process",
// which is inherited at spawn time. The detached runtime worker outlives the
// host process that spawned it, so any desktop_automation daemon spawned
// from the worker's process tree loses Stella's TCC attribution after an app
// restart and fails AXIsProcessTrusted() even though the user granted
// Accessibility to Stella. Spawning the daemon from the live desktop host
// keeps it under the single "Stella" identity. The worker side lives in
// kernel/computer-use/mac/daemon.ts; it records the
// returned hostPid so a daemon whose spawning host has exited is restarted
// by the next live host.
const spawnAutomationDaemonFromHost = async (params) => {
    if (process.platform === "win32") {
        return { ok: false, reason: "unsupported_platform" };
    }
    const daemonSocketPath = typeof params?.daemonSocketPath === "string" ? params.daemonSocketPath : "";
    const pidPath = typeof params?.pidPath === "string" ? params.pidPath : "";
    const logPath = typeof params?.logPath === "string" ? params.logPath : "";
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
    const stateDir = typeof params?.stateDir === "string" ? params.stateDir : "";
    if (!daemonSocketPath ||
        !pidPath ||
        !logPath ||
        !sessionId ||
        !stateDir ||
        !path.isAbsolute(daemonSocketPath) ||
        !path.isAbsolute(pidPath) ||
        !path.isAbsolute(logPath)) {
        return { ok: false, reason: "invalid_params" };
    }
    const helperPath = resolveNativeHelperPath("desktop_automation");
    if (!helperPath) {
        return { ok: false, reason: "helper_not_found" };
    }
    const extraEnv = Object.fromEntries(Object.entries(params?.env && typeof params.env === "object" ? params.env : {}).filter(([key, value]) => key.startsWith("STELLA_COMPUTER_") && typeof value === "string"));
    let logFd;
    try {
        mkdirSync(path.dirname(logPath), { recursive: true });
        logFd = openSync(logPath, "a");
    }
    catch (error) {
        return { ok: false, reason: `log_open_failed: ${error?.message ?? error}` };
    }
    try {
        const child = spawn(helperPath, ["daemon", "--socket-path", daemonSocketPath, "--pid-file", pidPath], {
            detached: true,
            stdio: ["ignore", logFd, logFd],
            env: {
                ...process.env,
                ...extraEnv,
                STELLA_COMPUTER_SESSION: sessionId,
                STELLA_COMPUTER_STATE_DIR: stateDir,
                STELLA_PARENT_PID: String(process.pid),
            },
        });
        await new Promise((resolve, reject) => {
            child.once("spawn", resolve);
            child.once("error", reject);
        });
        child.unref();
        getMainLogger()?.process?.("computer-use.automation-daemon.spawned", {
            pid: child.pid,
            sessionId,
        });
        return { ok: true, pid: child.pid ?? -1, hostPid: process.pid };
    }
    catch (error) {
        return { ok: false, reason: `spawn_failed: ${error?.message ?? error}` };
    }
    finally {
        closeSync(logFd);
    }
};
export const createHostRunnerHandlers = (context, options) => ({
    getActiveConversationId: () => context.services.uiStateService.state.conversationId?.trim() || null,
    getDeviceIdentity: async () => {
        const identity = await options.loadDeviceIdentity();
        return {
            deviceId: identity.deviceId,
            publicKey: identity.publicKey,
            ...(identity.supersededDeviceId
                ? { supersededDeviceId: identity.supersededDeviceId }
                : {}),
        };
    },
    clearSupersededDeviceId: async () => {
        await options.clearSupersededDeviceId();
    },
    signDeviceInput: async (input, signOptions) => await signDeviceInputWith(await options.loadDeviceSigner(), input, signOptions),
    requestLinkedFileCopyPermission: () => context.services.authService.canCopyLinkedFiles(),
    requestRuntimeAuthRefresh: async () => await context.services.authService.refreshRuntimeAuth(),
    getChallengeToken: async () => await context.services.authService.getChallengeToken(),
    getScheduleScriptAuth: async () => await context.services.authService.getScheduleScriptAuth(),
    askUser: (payload) => context.services.userAskService.askUser(payload),
    requestSecureInput: (payload) => context.services.userAskService.requestSecureInput(payload),
    useSecureValue: (payload) => context.services.userAskService.useSecureValue(payload),
    revealSecureValueForFill: (payload) => context.services.userAskService.revealSecureValueForFill(payload),
    getSecureValueFingerprints: () => context.services.userAskService.getSecureValueFingerprints(),
    cancelUserAsk: (payload) => context.services.userAskService.withdraw(payload),
    requestLlmCredentials: async (request) => {
        const stellaDataDir = context.state.stellaDataDirPath;
        if (!stellaDataDir) {
            return { ok: false, reason: "stella_data_dir_unavailable" };
        }
        if (request.operation === "list") {
            return {
                ok: true,
                apiKeyProviders: listLocalLlmCredentials(stellaDataDir).map(({ provider }) => provider),
                oauthProviders: [
                    ...listLocalLlmOAuthCredentials(stellaDataDir).map(({ provider }) => provider),
                    ...(hasUsableChatGptProfile(stellaDataDir) ? ["chatgpt"] : []),
                ],
                chatGptPlanType: await activeChatGptPlanType(stellaDataDir).catch(() => undefined),
            };
        }
        if (request.operation === "claude-config") {
            const accounts = context.services.claudeLocalAccounts;
            if (request.rejectedConfigDir !== undefined) {
                await accounts.noteRejected(request.rejectedConfigDir ?? null);
            }
            const retried = request.retryRefused === true && accounts.retryRefused();
            const config = await accounts.configForTurn({
                recheck: request.recheck === true || retried,
                cached: request.cached === true && !retried,
            });
            return { ok: true, ...config };
        }
        const forceRefresh = request.forceRefresh === true;
        const value = request.kind === "api-key"
            ? getLocalLlmCredential(stellaDataDir, request.provider)
            : request.provider === "chatgpt"
                ? await getChatGptAccessToken(stellaDataDir, { forceRefresh, refusedFingerprint: request.refusedFingerprint })
                : await getLocalLlmOAuthApiKey(stellaDataDir, request.provider, {
                    forceRefresh,
                    resolve: resolveLlmOAuthApiKeyInRuntime,
                });
        return { ok: true, value };
    },
    requestConnectorTokenStore: async (request) => {
        const stellaDataDir = context.state.stellaDataDirPath;
        if (!stellaDataDir) {
            return { ok: false, reason: "stella_data_dir_unavailable" };
        }
        return await serveConnectorTokenStoreRequest(stellaDataDir, request);
    },
    requestConnectorCredential: (payload) => payload.preregisteredOAuth
        ? context.services.connectorCredentialService.requestPreregisteredOAuth({
            tokenKey: payload.tokenKey,
            displayName: payload.displayName,
            description: payload.description,
            conversationId: payload.conversationId,
            agentId: payload.agentId,
            toolCallId: payload.toolCallId,
            ...payload.preregisteredOAuth,
        })
        : context.services.connectorCredentialService.requestCredential(payload),
    requestConnectorConnection: (payload) => context.services.connectorConnectService.requestConnection(payload),
    cancelConnectorConnection: async (payload) => context.services.connectorConnectService.cancelByOfferId(payload.offerId),
    requestBrowserExtensionConnect: (payload) => context.services.connectorConnectService.requestBrowserExtensionConnect(payload),
    displayUpdate: (payload) => {
        displayUpdate.broadcast(getAllWindows(context), payload);
    },
    showNotification: ({ title, body }) => {
        showStellaNotification(context, {
            title,
            body,
            silent: true,
        });
    },
    requestDesktopPermission: async (kind) => {
        if (kind !== "accessibility-status") return requestMacPermission(kind);
        const granted = hasMacPermission("accessibility");
        return { granted, alreadyGranted: granted };
    },
    notifyRemoteExecutionRequest: (payload) => {
        const fresh = !pendingRemoteExecutionRequest(context);
        context.state.pendingRemoteExecutionRequest = {
            request: payload,
            receivedAt: steadyNow(),
        };
        executionRemoteRequest.broadcast(getAllWindows(context), payload);
        const windowManager = context.state.windowManager;
        if (fresh && !(windowManager?.isWindowVisible() && windowManager.isWindowFocused())) {
            showStellaNotification(context, {
                title: t("desktop.remoteExecution.notificationTitle"),
                body: payload?.requesterLabel
                    ? t("desktop.remoteExecution.notificationBodyNamed", { device: payload.requesterLabel })
                    : t("desktop.remoteExecution.notificationBody"),
            });
        }
    },
    setExecutionTarget: (payload) => {
        executionTargetSet.broadcast(getAllWindows(context), payload);
    },
    serveDeviceRequest: (request) => serveDeviceRequest(context.state.deviceRequestHandlers ?? null, request),
    spawnAutomationDaemon: (params) => spawnAutomationDaemonFromHost(params),
    openExternal: async (url) => {
        context.services.externalLinkService.openSafeExternalUrl(url);
    },
    showWindow: async () => {
        context.state.windowManager?.showWindow();
    },
    focusWindow: async () => {
        context.state.windowManager?.getFullWindow()?.focus();
    },
    appServiceProgress: async (payload) => {
        deliverAppServiceProgress(payload);
    },
    requestConnectorSignIn: (request) => deliverConnectorSignIn(request),
    waitForConnectorOAuthCallback: (request) => context.services.connectorCredentialService.waitForRuntimeOAuthCallback(request),
});
const clearHostRunnerSubscriptions = (context) => {
    const { state } = context;
    state.localChatUpdateUnsubscribe?.();
    state.localChatUpdateUnsubscribe = null;
    state.piChatEventsUnsubscribe?.();
    state.piChatEventsUnsubscribe = null;
    state.scheduleUpdateUnsubscribe?.();
    state.scheduleUpdateUnsubscribe = null;
    state.upkeepChoiceUnsubscribe?.();
    state.upkeepChoiceUnsubscribe = null;
};
/**
 * From the store the window writes to, not from its file: the file follows a moment later, and what the window told the
 * main process before there was a runner is lost.
 */
const savedCloudSyncEnabled = ({ stellaDataDirPath, uiStateKvStore }) => {
    if (uiStateKvStore)
        return uiStateKvStore.get("stella:chat-storage-mode") !== "local";
    if (!stellaDataDirPath)
        return true;
    try {
        const saved = JSON.parse(readFileSync(path.join(stellaDataDirPath, "ui-state.json"), "utf8"));
        return saved?.["stella:chat-storage-mode"] !== "local";
    }
    catch {
        return true;
    }
};
const connectHostRunner = async (context) => {
    const { lifecycle, services, state } = context;
    const runner = lifecycle.getRunner();
    if (!runner) {
        throw new Error("Host runner did not initialize.");
    }
    services.authService.adoptStoredSession();
    getMainLogger()?.process("startup.host-runner.account", {
        connected: services.authService.getHostHasConnectedAccount(),
        cachedToken: Boolean(services.authService.getCachedAuthToken()),
        cloudSync: savedCloudSyncEnabled(state),
        handover: Boolean(state.handover),
    });
    runner.setBackendUrl(services.authService.getBackendUrl());
    runner.setCloudSyncEnabled(savedCloudSyncEnabled(state));
    runner.setHasConnectedAccount(services.authService.getHostHasConnectedAccount());
    const cachedAuthToken = services.authService.getCachedAuthToken();
    if (cachedAuthToken) {
        runner.setAuthToken(cachedAuthToken);
    }
    void services.authService
        .getAuthToken()
        .then((token) => {
            if (token && lifecycle.getRunner() === runner) {
                runner.setAuthToken(token);
            }
        })
        .catch(() => undefined);
    state.localChatUpdateUnsubscribe = runner.onLocalChatUpdated((payload) => {
        broadcastLocalChatUpdated(context, payload);
    });
    state.scheduleUpdateUnsubscribe = runner.onScheduleUpdated(() => {
        broadcastScheduleUpdated(context);
    });
    state.piChatEventsUnsubscribe = runner.onPiChatEvents((payload) => {
        // A message sent or received in Stella's chat: an automatic update waits until the chat has been quiet a moment.
        if (payload?.conversationId === context.services.uiStateService?.state.conversationId && payload.events?.some((event) => CHAT_MOVES.has(event.type))) {
            state.chatMovedAt = Date.now();
        }
        piChatEvents.broadcast(getAllWindows(context), payload);
    });
    state.upkeepChoiceUnsubscribe = runner.onUpkeepChoiceChanged(() => {
        upkeepChoiceChanged.broadcast(getAllWindows(context));
    });
    state.planReadingsUnsubscribe = runner.onPlanReadingsChanged(() => {
        planReadingsChanged.broadcast(getAllWindows(context));
        context.services.planReadingsSync.schedule();
    });
    const logger = getMainLogger();
    const connectBeganAt = Math.round(process.uptime() * 1000);
    logger?.process("startup.host-runner.connect", { elapsedMs: connectBeganAt });
    await runner.start();
    const skipWarmupDelay = Boolean(state.handover?.runtimeDetached);
    if (!skipWarmupDelay && context.config.startupRuntimeWarmupDelayMs > 0) {
        logger?.process("startup.host-runner.worker-warmup-delayed", {
            delayMs: context.config.startupRuntimeWarmupDelayMs,
            elapsedMs: Math.round(process.uptime() * 1000),
        });
        const completed = await state.processRuntime.wait(context.config.startupRuntimeWarmupDelayMs);
        if (!completed || state.isQuitting) {
            return;
        }
    }
    await runner.ensureWorkerStarted();
    const workerStartedAt = Math.round(process.uptime() * 1000);
    logger?.process("startup.host-runner.worker-spawned", {
        elapsedMs: workerStartedAt,
        sinceConnectMs: workerStartedAt - connectBeganAt,
    });
    const health = await runner.host.health();
    state.deviceId = health.deviceId;
    const readyAt = Math.round(process.uptime() * 1000);
    logger?.process("startup.host-runner.ready", {
        elapsedMs: readyAt,
        sinceConnectMs: readyAt - connectBeganAt,
    });
};
export const initializeStellaHostRunner = async (context) => {
    const { lifecycle, services, state } = context;
    const stellaAppDir = state.stellaAppDir;
    const stellaDataDirPath = state.stellaDataDirPath;
    if (!stellaAppDir || !stellaDataDirPath || !state.stellaWorkspacePath) {
        throw new Error("Stella root is not initialized.");
    }
    await services.securityPolicyService.loadPolicy();
    const loadDeviceIdentity = async () => await loadStellaDeviceIdentity(context);
    const loadDeviceSigner = async () => await loadStellaDeviceSigner(context);
    const clearSupersededDeviceId = async () => {
        await clearStoredSupersededDeviceId(stellaDataDirPath);
        delete (await loadDeviceIdentity()).supersededDeviceId;
    };
    clearHostRunnerSubscriptions(context);
    context.state.officePreviewBridgeStop?.();
    context.state.officePreviewBridgeStop = null;
    await lifecycle.getRunner()?.stop();
    lifecycle.setRunner(createStellaHostRunner({
        initializeParams: {
            clientName: "stella-electron-host",
            clientVersion: app.getVersion(),
            isDev: context.config.isDeveloperInstance,
            platform: process.platform,
            stellaAppDir,
            stellaDataDirPath,
            stellaWorkspacePath: state.stellaWorkspacePath,
        },
        ...(state.handover ? { keepsChangedRuntime: true } : {}),
        hostHandlers: createHostRunnerHandlers(context, {
            loadDeviceIdentity,
            loadDeviceSigner,
            clearSupersededDeviceId,
        }),
        localChatServers: services.localChatHistoryService,
        beforeRuntimeStarts: () => services.localChatHistoryService.takeCompactCopy(),
        onAccountLeft: () => state.restartRuntimeForAccount?.(),
        accountNote: () => services.authService.readAccountHint(),
        onAuthTokenChanged: (token) => {
            services.engineAccountAccess.noteAuthToken(token);
            services.memorySync.noteAuthToken(token);
            services.userAskService.noteAuthToken(token);
        },
    }));
    await connectHostRunner(context);
    if (state.appReady && !state.officePreviewBridgeStop) {
        state.officePreviewBridgeStop = startOfficePreviewBridge(context);
    }
};
