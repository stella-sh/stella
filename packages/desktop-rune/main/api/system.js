import { dockApi } from "./dock.js";
import { onServerClockMove } from "@stella/contracts/server-clock";
import { randomUUID } from "node:crypto";
import { app, BrowserWindow, dialog, powerSaveBlocker, shell } from "../../host/platform/index.ts";
import { spawn } from "node:child_process";
import { copyFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { createWriteStream, existsSync, watch } from "node:fs";
import { localDriveTarget, readyDriveFile } from "../services/drive-files.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchWithInactivity, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import os from "node:os";
import path from "node:path";
import { getMainLogger } from "../observability/main-logger.js";
import { restartApp } from "../launcher-client.js";
import { tokenSubject } from "../services/engine-account-access.js";
import { visibleDialogParent } from "../windows/dialog-parent.js";
import { noteAppPainted } from "../observability/app-paint.js";
import { resolveBundleFrames } from "../source/bundle-stacks.js";
import { rendererCacheDir } from "../source/renderer-protocol.js";
import { exportDesktopDebugLogs, getDesktopDebugPaths } from "../observability/desktop-debug-logging.js";
import { resolveLogPaths } from "@stella/node-shared/observability/log-paths";
import { readApprovalRules, removeApprovalRule } from "@stella/node-shared/preferences/approval-rules";
import { getLocalModelPreferences, getOnboardingCompleted, getPreventComputerSleep, getReadAloudEnabled, setReadAloudEnabled, getTelemetryState, noteTelemetryAccountHeld, setTelemetryEnabled, loadLocalPreferences, normalizeImageGenerationPreferences, normalizeCodexServiceTier, normalizeRealtimeVoicePreferences, setOnboardingCompleted, updateLocalModelPreferences, updateLocalModelPreferencesAt, updateLocalPreferences, } from "@stella/node-shared/preferences/local-preferences";
import { coerceAgentRuntimeEngine } from "@stella/contracts/agent-engine";
import { normalizeReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import { hasRealtimeVoiceSessionRouteChanged, } from "@stella/contracts/local-preferences";
import { deleteLocalLlmCredential, getLocalLlmCredential, listLocalLlmCredentials, saveLocalLlmCredential, } from "@stella/node-shared/storage/llm-credentials";
import { cleanupRetiredLocalLlmOAuthCredentials, deleteLocalLlmOAuthCredential, getLocalLlmOAuthApiKey, listLocalLlmOAuthCredentials, saveLocalLlmOAuthCredential, } from "@stella/node-shared/storage/llm-oauth-credentials";
import { callRuntimeAppService, resolveLlmOAuthApiKeyInRuntime, watchAppServiceProgress, } from "../services/runtime-app-services.js";
import { beginChatGptRegistration, chatGptProfileIdForClient, getChatGptAccessToken, listLocalChatGptModels, getChatGptHostId, listChatGptProfiles, removeChatGptProfile, saveChatGptRegistration, savedChatGptRegistration, setActiveChatGptProfile, signOutChatGptProfile, } from "@stella/node-shared/storage/chatgpt-profiles";
import { isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import { resolveNativeHelperPath } from "../native-helper-path.js";
import { launchPermissionSettings, openMacPermissionSettings } from "../utils/macos-permission-settings.js";
import { hasMacPermission, clearPermissionCache, getMicrophonePermissionStatus, requestMacPermission, resetMacMicrophonePermissions, resetMacPermission, } from "../utils/macos-permissions.js";
import { waitForConnectedRunner } from "./runtime-availability.js";
import { setGlobalShortcutsSuspended, } from "./global-shortcuts.js";
import { createRequire } from "node:module";
import { t } from "../services/i18n-service.js";
import { fromWindow, notify, notifyFromWindow, subscribe, syncCall } from "./define.js";
import {
  antigravitySignInProgress,
  authSessionInvalidated,
  browserSignInResult,
  chatgptProfilesChanged,
  claudeAccountsChanged,
  claudeAccountsInstallProgress,
  connectorConnectRequest,
  connectorConnectUpdate,
  preferencesLocalModelsChanged,
  preferencesModelsUpdated,
  preferencesReadAloudChanged,
  userAskCardRecord,
  userAskCardResult,
  userAskClosed,
  userAskOpened,
  userAskSecureValuesSyncChanged,
  userAskUpdated,
  voicePreferencesChanged,
} from "./events.js";
/** @typedef {import("@stella/contracts/auth-session").AccountHint} AccountHint */
/** @typedef {import("@stella/contracts/action-cards").ApprovalRule} ApprovalRule */
/** @typedef {import("@stella/contracts/auth-session").AccountSessionSummary} AccountSessionSummary */
/** @typedef {import("@stella/contracts/antigravity").AntigravityStatus} AntigravityStatus */
/** @typedef {import("@stella/contracts/auth-session").AuthSessionSnapshot} AuthSessionSnapshot */
/** @typedef {import("./define.js").Caller} Caller */
/** @typedef {import("@stella/contracts/chatgpt-siwc-types").ChatGptProfileSummary} ChatGptProfileSummary */
/** @typedef {import("@stella/contracts/chatgpt-siwc-types").ChatGptProfilesState} ChatGptProfilesState */
/** @typedef {import("@stella/contracts/claude-local-accounts").ClaudeCliInstallResult} ClaudeCliInstallResult */
/** @typedef {import("@stella/contracts/claude-local-accounts").ClaudeLocalAccountsState} ClaudeLocalAccountsState */
/** @typedef {import("@stella/contracts/claude-local-accounts").ClaudeLocalConfig} ClaudeLocalConfig */
/** @typedef {import("@stella/contracts/claude-local-accounts").ClaudeLocalLoginStart} ClaudeLocalLoginStart */
/** @typedef {import("@stella/contracts/desktop/desktop-types").DesktopTelemetryState} DesktopTelemetryState */
/** @typedef {import("@stella/contracts/desktop/desktop-types").FileResult} FileResult */
/** @typedef {import("@stella/contracts").LocalLlmCredentialSummary} LocalLlmCredentialSummary */
/** @typedef {import("@stella/contracts/desktop/desktop-types").LocalLlmOAuthProviderSummary} LocalLlmOAuthProviderSummary */
/** @typedef {import("@stella/contracts/desktop/desktop-types").LocalModelPreferences} LocalModelPreferences */
/** @typedef {import("@stella/contracts/desktop/desktop-types").LockedComputerUseStatus} LockedComputerUseStatus */
/** @typedef {import("@stella/contracts/desktop/desktop-types").OkErrorResult} OkErrorResult */
/** @typedef {import("@stella/contracts/desktop/desktop-types").OkResult} OkResult */
/** @typedef {import("@stella/contracts/desktop/desktop-types").PermissionStatus} PermissionStatus */
/** @typedef {import("@stella/contracts/desktop/desktop-types").PromptPresetSummary} PromptPresetSummary */
/** @typedef {import("@stella/contracts/desktop/desktop-types").ResettablePermissionKind} ResettablePermissionKind */
/** @typedef {import("@stella/contracts/model-catalog").RuntimeModelCatalogSnapshot} RuntimeModelCatalogSnapshot */
/** @typedef {import("@stella/contracts/saved-values").SavedValuesSyncAction} SavedValuesSyncAction */
/** @typedef {import("@stella/contracts/saved-values").SavedValuesSyncStatus} SavedValuesSyncStatus */
/** @typedef {import("@stella/contracts/auth-session").SignOutOptions} SignOutOptions */
/** @typedef {import("@stella/contracts/user-ask").UserAsk} UserAsk */
/** @typedef {import("@stella/contracts/user-ask").UserAskAnswer} UserAskAnswer */
/** @typedef {import("@stella/contracts/user-ask").UserAskStoredSecureValue} UserAskStoredSecureValue */
let _screenCapturePermissions;
const getScreenCapturePermissions = () => {
    if (_screenCapturePermissions !== undefined)
        return _screenCapturePermissions;
    try {
        const req = createRequire(import.meta.url);
        _screenCapturePermissions = req("mac-screen-capture-permissions");
    }
    catch {
        _screenCapturePermissions = null;
    }
    return _screenCapturePermissions;
};
const screenCapturePermissionsHasPrompted = (mod) => {
    if (!mod) {
        return false;
    }
    try {
        return mod.hasPromptedForPermission();
    }
    catch {
        return false;
    }
};
const openScreenCaptureSystemPreferences = async (mod) => mod ? launchPermissionSettings(() => mod.openSystemPreferences()) : false;
const permissionRequestsInFlight = new Map();
const asTrimmedString = (value) => typeof value === "string" ? value.trim() : "";
const sanitizeStringRecord = (value) => {
    const nextRecord = {};
    for (const [key, entryValue] of Object.entries(value && typeof value === "object"
        ? value
        : {})) {
        const trimmedKey = asTrimmedString(key);
        const trimmedValue = asTrimmedString(entryValue);
        if (!trimmedKey || !trimmedValue) {
            continue;
        }
        nextRecord[trimmedKey] = trimmedValue;
    }
    return nextRecord;
};
const sanitizeStringList = (value) => {
    if (!Array.isArray(value))
        return [];
    const seen = new Set();
    const out = [];
    for (const entry of value) {
        const trimmed = asTrimmedString(entry);
        if (!trimmed || seen.has(trimmed))
            continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
};
const sanitizeReasoningEfforts = (value) => {
    const nextRecord = {};
    for (const [key, entryValue] of Object.entries(value && typeof value === "object"
        ? value
        : {})) {
        const trimmedKey = asTrimmedString(key);
        if (!trimmedKey)
            continue;
        nextRecord[trimmedKey] = normalizeReasoningEffortLevel(entryValue);
    }
    return nextRecord;
};
const sanitizeReasoningEffort = (value) => normalizeReasoningEffortLevel(value);
export const setPreventComputerSleep = (enabled) => {
    powerSaveBlocker.lease("prevent-computer-sleep", "prevent-display-sleep", enabled === true);
};
const lockedComputerUseInstallerTimeoutMs = 120_000;
const resolveLockedComputerUseHome = (stellaAppDir) => {
    if (process.env.STELLA_DATA_DIR) {
        return path.resolve(process.env.STELLA_DATA_DIR);
    }
    if (stellaAppDir) {
        return path.resolve(stellaAppDir);
    }
    return path.join(os.homedir(), ".stella");
};
const readLockedComputerUseEnabled = (stellaAppDir) => {
    try {
        return loadLocalPreferences(resolveLockedComputerUseHome(stellaAppDir))
            .lockedComputerUseEnabled;
    }
    catch {
        return false;
    }
};
const writeLockedComputerUseEnabled = (stellaAppDir, enabled) => {
    updateLocalPreferences(resolveLockedComputerUseHome(stellaAppDir), {
        lockedComputerUseEnabled: enabled,
    });
};
const runProcessCapture = async (command, args, timeoutMs) => await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
    });
    const settle = (result) => {
        if (settled)
            return;
        settled = true;
        if (timer)
            clearTimeout(timer);
        resolve(result);
    };
    timer = setTimeout(() => {
        child.kill("SIGTERM");
        settle({
            status: 1,
            stdout: Buffer.concat(stdoutChunks).toString("utf8").trim(),
            stderr: Buffer.concat(stderrChunks).toString("utf8").trim() ||
                `${command} timed out after ${timeoutMs}ms`,
            timedOut: true,
        });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));
    child.once("error", (error) => {
        settle({
            status: 1,
            stdout: Buffer.concat(stdoutChunks).toString("utf8").trim(),
            stderr: error.message,
            error,
        });
    });
    child.once("exit", (status) => {
        settle({
            status: status ?? 1,
            stdout: Buffer.concat(stdoutChunks).toString("utf8").trim(),
            stderr: Buffer.concat(stderrChunks).toString("utf8").trim(),
        });
    });
});
const lockedComputerUseInstallerPaths = () => {
    const installerPath = resolveNativeHelperPath("locked_use_installer");
    if (!installerPath) {
        throw new Error('Native helper "locked_use_installer" was not found. Build desktop/native first.');
    }
    return {
        installerPath,
        resourceDir: path.dirname(installerPath),
    };
};
const lockedComputerUseAuthorizerPath = (resourceDir) => {
    const helperPath = path.join(resourceDir, "Stella.app", "Contents", "MacOS", "Stella");
    if (!existsSync(helperPath)) {
        throw new Error('Native helper "Stella.app" was not found. Build desktop/native first.');
    }
    return helperPath;
};
const runLockedComputerUseInstaller = async (action, options = {}) => {
    const { installerPath, resourceDir } = lockedComputerUseInstallerPaths();
    if (options.admin &&
        process.platform === "darwin" &&
        typeof process.getuid === "function" &&
        process.getuid() !== 0) {
        return await runProcessCapture(lockedComputerUseAuthorizerPath(resourceDir), [action, resourceDir], lockedComputerUseInstallerTimeoutMs);
    }
    return await runProcessCapture(installerPath, [action, resourceDir], lockedComputerUseInstallerTimeoutMs);
};
const getLockedComputerUseStatus = async (stellaAppDir) => {
    if (process.platform !== "darwin") {
        return {
            ok: true,
            enabled: false,
            installed: false,
            active: false,
            locked: false,
            suppressedUntilManualUnlock: false,
            message: t("desktop.lockedComputerUse.macOnly"),
            warnings: [],
        };
    }
    let installed = false;
    let message = "";
    try {
        const status = await runLockedComputerUseInstaller("status");
        message = [status.stdout, status.stderr].filter(Boolean).join("\n").trim();
        installed =
            /\binstalled\b/.test(message) && !/\bnot-installed\b/.test(message);
    }
    catch (error) {
        message = error instanceof Error ? error.message : String(error);
    }
    return {
        ok: true,
        enabled: readLockedComputerUseEnabled(stellaAppDir),
        installed,
        active: false,
        locked: false,
        suppressedUntilManualUnlock: false,
        message: message || t("desktop.lockedComputerUse.statusUnavailable"),
        warnings: [],
    };
};
const sanitizeOptionalHttpUrl = (value, fieldName) => {
    const normalized = asTrimmedString(value);
    if (!normalized) {
        return undefined;
    }
    let parsed;
    try {
        parsed = new URL(normalized);
    }
    catch {
        throw new Error(`Invalid ${fieldName}.`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`Invalid ${fieldName}.`);
    }
    return parsed.toString();
};
/**
 * The Save dialog's "Save as type" list on Windows for a file: its own type ("PNG file (*.png)"), then any file. Without
 * one the box is blank; with it, a name typed without an extension gets the file's. Other systems' dialogs stay as they were.
 * @param {string} fileName
 * @returns {Array<{ name: string; extensions: string[] }> | undefined}
 */
const saveFiltersFor = (fileName) => {
    if (process.platform !== "win32") return undefined;
    const all = { name: `${t("desktop.fileDialog.allFiles")} (*.*)`, extensions: ["*"] };
    const dot = fileName.lastIndexOf(".");
    const extension = dot > 0 ? fileName.slice(dot + 1) : "";
    if (!/^[\p{L}\p{N}_-]{1,16}$/u.test(extension)) return [all];
    return [{ name: `${t("desktop.fileDialog.typeFile", { type: extension.toUpperCase() })} (*.${extension})`, extensions: [extension] }, all];
};
const LOCAL_PREFERENCES_FILE = "preferences.json";
const readModelPreferencesStamp = (stellaAppDir) => {
    try {
        return JSON.stringify(getLocalModelPreferences(stellaAppDir));
    }
    catch {
        return null;
    }
};
const watchLocalModelPreferences = (stellaAppDir, onChanged) => {
    let stamp = readModelPreferencesStamp(stellaAppDir);
    let timer = null;
    const check = () => {
        timer = null;
        const next = readModelPreferencesStamp(stellaAppDir);
        if (next === null || next === stamp)
            return;
        stamp = next;
        try {
            onChanged?.();
        }
        catch {}
        preferencesLocalModelsChanged.broadcast(BrowserWindow.getAllWindows());
    };
    try {
        watch(stellaAppDir, { persistent: false }, (_event, name) => {
            if (name !== LOCAL_PREFERENCES_FILE)
                return;
            if (timer)
                clearTimeout(timer);
            timer = setTimeout(check, 50);
        });
    }
    catch (error) {
        getMainLogger()?.error("preferences.watch_failed", { error: String(error) });
    }
};
// The files this computer's model sign-ins live in. Something other than this app's own sign-in flow can change them
// (a login arriving from another computer, another process), so the runtime and the window follow the files.
const SIGN_IN_FILES = new Set(["llm_credentials.json", "llm_oauth_credentials.json", "chatgpt_profiles.json"]);
const readSignInStamps = (stellaAppDir, revisit) => {
    const read = (stamp) => {
        try {
            return JSON.stringify(stamp());
        }
        catch {
            return null;
        }
    };
    return {
        credentials: read(() => ({
            apiKeys: listLocalLlmCredentials(stellaAppDir).map(({ provider }) => provider).sort(),
            oauth: listLocalLlmOAuthCredentials(stellaAppDir).map(({ provider }) => provider).sort(),
        })),
        chatGptProfiles: read(() => listChatGptProfiles(stellaAppDir, revisit).profiles),
    };
};
const watchSignInFiles = (stellaAppDir, onChanged) => {
    // Expiry and clock corrections change availability without changing the file.
    let expiryTimer = null;
    const snapshot = () => {
        let next = Infinity;
        const stamps = readSignInStamps(stellaAppDir, (delay) => { next = Math.min(next, delay); });
        clearTimeout(expiryTimer);
        if (Number.isFinite(next)) {
            expiryTimer = setTimeout(check, Math.min(next, 2_147_483_647));
            expiryTimer.unref();
        }
        return stamps;
    };
    let stamps;
    let timer = null;
    const check = () => {
        timer = null;
        const next = snapshot();
        const credentials = next.credentials !== null && next.credentials !== stamps.credentials;
        const chatGptProfiles = next.chatGptProfiles !== null && next.chatGptProfiles !== stamps.chatGptProfiles;
        stamps = {
            credentials: next.credentials ?? stamps.credentials,
            chatGptProfiles: next.chatGptProfiles ?? stamps.chatGptProfiles,
        };
        if (credentials || chatGptProfiles)
            onChanged({ credentials, chatGptProfiles });
    };
    stamps = snapshot();
    onServerClockMove(() => queueMicrotask(check));
    try {
        watch(stellaAppDir, { persistent: false }, (_event, name) => {
            if (!name || !SIGN_IN_FILES.has(name))
                return;
            if (timer)
                clearTimeout(timer);
            timer = setTimeout(check, 100);
        });
    }
    catch (error) {
        getMainLogger()?.error("sign_in_files.watch_failed", { error: String(error) });
    }
};
export const createSystemApi = (options) => {
    const activeOAuthLogins = new Map();
    /** @type {string | null} */
    let signedOutAccount = null;
    const refreshLocalLlmCredentials = () => {
        options.getStellaHostRunner()?.refreshLocalLlmCredentials?.();
    };
    const stellaAppDir = options.getStellaAppDir();
    if (stellaAppDir) {
        cleanupRetiredLocalLlmOAuthCredentials(stellaAppDir);
        watchLocalModelPreferences(stellaAppDir, options.onModelPreferencesChanged);
    }































    const antigravityStatus = async () => await callRuntimeAppService("antigravityStatus");
    let antigravityLogin = null;
    const cancelAntigravityLogin = (loginId) => {
        void callRuntimeAppService("cancelAntigravitySignIn", { loginId }).catch(() => undefined);
    };



    const claudeAccounts = options.claudeLocalAccounts;




    let activeChatGptSignIn = null;
    const chatGptAppDir = () => {
        const dir = options.getStellaAppDir();
        if (!dir) {
            throw new Error("Local Stella root is unavailable.");
        }
        return dir;
    };
    const chatGptProfilesChanged = () => {
        refreshLocalLlmCredentials();
        chatgptProfilesChanged.broadcast(BrowserWindow.getAllWindows());
    };
    if (stellaAppDir) {
        watchSignInFiles(stellaAppDir, (changed) => {
            if (changed.chatGptProfiles)
                chatGptProfilesChanged();
            else
                refreshLocalLlmCredentials();
        });
    }







    let lastAccessibilityStatus = false;



    const requestMacPermissionOrSettings = async (macKind) => {
        clearPermissionCache();
        const result = await requestMacPermission(macKind, "user");
        clearPermissionCache();
        let openedSettings = false;
        if (macKind === "screen" && !result.granted) {
            const scp = getScreenCapturePermissions();
            openedSettings =
                (screenCapturePermissionsHasPrompted(scp) && (await openScreenCaptureSystemPreferences(scp))) ||
                    (await openMacPermissionSettings("screen")).opened;
        }
        if (result.granted && !result.alreadyGranted) {
            options.onPermissionGranted?.(macKind);
        }
        return { ...result, openedSettings };
    };
    const modelPreferencesPatchOf = (payload) => {
        const nextDefaultModels = sanitizeStringRecord(payload?.defaultModels);
        const nextOverrides = sanitizeStringRecord(payload?.modelOverrides);
        const nextAssistantPropagatedAgents = sanitizeStringList(payload?.assistantPropagatedAgents);
        const nextReasoningEfforts = sanitizeReasoningEfforts(payload?.reasoningEfforts);
        const nextStellaConversationModelOverrides = sanitizeStringRecord(payload?.stellaConversationModelOverrides);
        const nextStellaConversationReasoningEfforts = sanitizeReasoningEfforts(payload?.stellaConversationReasoningEfforts);
        const agentRuntimeEngine = coerceAgentRuntimeEngine(payload?.agentRuntimeEngine);
        const parsedConcurrency = Number(payload?.maxAgentConcurrency);
        const maxAgentConcurrency = Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1
            ? Math.min(24, Math.floor(parsedConcurrency))
            : 24;
        const patch = {};
        if (payload?.defaultModels !== undefined) {
            patch.defaultModels = nextDefaultModels;
        }
        if (payload?.modelOverrides !== undefined) {
            patch.modelOverrides = nextOverrides;
        }
        if (payload?.assistantPropagatedAgents !== undefined) {
            patch.assistantPropagatedAgents = nextAssistantPropagatedAgents;
        }
        if (payload?.reasoningEfforts !== undefined) {
            patch.reasoningEfforts = nextReasoningEfforts;
        }
        if (payload?.stellaConversationModelOverrides !== undefined) {
            patch.stellaConversationModelOverrides =
                nextStellaConversationModelOverrides;
        }
        if (payload?.stellaConversationReasoningEfforts !== undefined) {
            patch.stellaConversationReasoningEfforts =
                nextStellaConversationReasoningEfforts;
        }
        if (payload?.agentRuntimeEngine !== undefined) {
            patch.agentRuntimeEngine = agentRuntimeEngine;
        }
        if (payload?.codexModel !== undefined) {
            patch.codexModel =
                typeof payload.codexModel === "string"
                    ? payload.codexModel.trim()
                    : "";
        }
        if (payload?.codexModelExplicit !== undefined) {
            patch.codexModelExplicit = payload.codexModelExplicit === true;
        }
        if (payload?.codexReasoningEffort !== undefined) {
            patch.codexReasoningEffort = sanitizeReasoningEffort(payload.codexReasoningEffort);
        }
        if (payload?.codexServiceTier !== undefined) {
            patch.codexServiceTier = normalizeCodexServiceTier(payload.codexServiceTier);
        }
        if (payload?.claudeCodeModel !== undefined) {
            patch.claudeCodeModel =
                typeof payload.claudeCodeModel === "string"
                    ? payload.claudeCodeModel.trim()
                    : "";
        }
        if (payload?.claudeCodeReasoningEffort !== undefined) {
            patch.claudeCodeReasoningEffort = sanitizeReasoningEffort(payload.claudeCodeReasoningEffort);
        }
        if (payload?.claudeCodeFastMode !== undefined) {
            patch.claudeCodeFastMode =
                payload.claudeCodeFastMode === true;
        }
        if (payload?.maxAgentConcurrency !== undefined) {
            patch.maxAgentConcurrency = maxAgentConcurrency;
        }
        if (payload?.imageGeneration !== undefined) {
            patch.imageGeneration = normalizeImageGenerationPreferences(payload.imageGeneration);
        }
        if (payload?.realtimeVoice !== undefined) {
            patch.realtimeVoice = normalizeRealtimeVoicePreferences(payload.realtimeVoice);
        }
        if (payload?.memoryEnabled !== undefined) {
            patch.memoryEnabled = payload.memoryEnabled === true;
        }
        if (payload?.memoryChoice !== undefined) {
            patch.memoryChoice =
                typeof payload.memoryChoice === "boolean" ? payload.memoryChoice : null;
        }
        return patch;
    };
    const savedModelPreferences = (stellaAppDir, payload, save) => {
        const previousRealtimeVoice = payload?.realtimeVoice !== undefined
            ? getLocalModelPreferences(stellaAppDir).realtimeVoice
            : null;
        const result = save(modelPreferencesPatchOf(payload));
        const saved = result.preferences;
        if (result.applied &&
            previousRealtimeVoice &&
            hasRealtimeVoiceSessionRouteChanged(previousRealtimeVoice, saved.realtimeVoice)) {
            for (const window of BrowserWindow.getAllWindows()) {
                if (window.isDestroyed() || window.webContents.isDestroyed())
                    continue;
                try {
                    voicePreferencesChanged.send(window.webContents, saved.realtimeVoice);
                }
                catch {}
            }
        }
        return result;
    };
    return {
        system: {
            ...dockApi(options),
            onAntigravitySignInProgress: subscribe(antigravitySignInProgress),
            onAuthSessionInvalidated: subscribe(authSessionInvalidated),
            onBrowserSignInResult: subscribe(browserSignInResult),
            onChatGptProfilesChanged: subscribe(chatgptProfilesChanged),
            onClaudeLocalAccountsChanged: subscribe(claudeAccountsChanged),
            onClaudeCliInstallProgress: subscribe(claudeAccountsInstallProgress),
            onConnectorConnectRequest: subscribe(connectorConnectRequest),
            onConnectorConnectUpdate: subscribe(connectorConnectUpdate),
            onLocalModelPreferencesChanged: subscribe(preferencesLocalModelsChanged),
            onLlmModelsUpdated: subscribe(preferencesModelsUpdated),
            onReadAloudEnabledChanged: subscribe(preferencesReadAloudChanged),
            /** @type {() => LockedComputerUseStatus | Promise<LockedComputerUseStatus>} */
            getLockedComputerUseStatus: async () => {
                return await getLockedComputerUseStatus(options.getStellaAppDir());
            },
            /** @type {(enabled: boolean) => LockedComputerUseStatus | Promise<LockedComputerUseStatus>} */
            setLockedComputerUseEnabled: async (enabled) => {
                if (process.platform !== "darwin") {
                    throw new Error(t("desktop.lockedComputerUse.macOnly"));
                }
                const nextEnabled = enabled === true;
                const stellaAppDir = options.getStellaAppDir();
                const currentStatus = await getLockedComputerUseStatus(stellaAppDir);
                if (!nextEnabled) {
                    writeLockedComputerUseEnabled(stellaAppDir, false);
                    return {
                        ...currentStatus,
                        enabled: false,
                    };
                }
                if (nextEnabled && currentStatus.installed) {
                    writeLockedComputerUseEnabled(stellaAppDir, true);
                    return {
                        ...currentStatus,
                        enabled: true,
                    };
                }
                const installerResult = await runLockedComputerUseInstaller("install", {
                    admin: true,
                });
                if (installerResult.status !== 0) {
                    throw new Error(installerResult.stderr ||
                        installerResult.stdout ||
                        t("desktop.lockedComputerUse.enableFailed"));
                }
                const status = await getLockedComputerUseStatus(stellaAppDir);
                if (!status.installed) {
                    throw new Error(installerResult.stderr ||
                        installerResult.stdout ||
                        t("desktop.lockedComputerUse.installIncomplete"));
                }
                writeLockedComputerUseEnabled(stellaAppDir, nextEnabled);
                return {
                    ...status,
                    enabled: true,
                    message: installerResult.stdout ||
                        installerResult.stderr ||
                        status.message ||
                        "OK",
                };
            },
            /** @type {() => { canceled: boolean } | Promise<{ canceled: boolean }>} */
            cancelChatGptCloudConnect: () => {
                return { canceled: options.engineAccountAccess.cancelChatGptCloudConnect() };
            },
            /** @type {() => string | null | Promise<string | null>} */
            getDeviceId: async () => {
                return options.getDeviceId() ?? await options.loadDeviceId();
            },
            /** @type {() => OkResult | Promise<OkResult>} */
            restart: () => {
                // Let the reply reach the renderer before Stella goes down.
                setTimeout(() => {
                    restartApp();
                }, 50);
                return { ok: true };
            },
            /** @type {(config: { backendUrl: string }) => { deviceId: string | null } | Promise<{ deviceId: string | null }>} */
            configurePiRuntime: (config) => {
                const backendUrl = sanitizeOptionalHttpUrl(config?.backendUrl, "backendUrl");
                if (backendUrl) {
                    options.authService.configurePiRuntime({ backendUrl });
                }
                return { deviceId: options.getDeviceId() };
            },
            /** What getAuthSession({ allowCached: true }) would answer without a network check, or null when only the network can answer. */
            peekAuthSession: syncCall(() => options.authService.peekAuthSessionSnapshot()),
            /** @type {(payload?: { allowCached?: boolean }) => AuthSessionSnapshot | Promise<AuthSessionSnapshot>} */
            getAuthSession: async (payload) => {
                return await options.authService.getAuthSessionSnapshot({
                    allowCached: payload?.allowCached === true,
                });
            },
            /**
             * Opens the sign-in page in the person's own browser; it hands the session back on `stella://sign-in`.
             * @type {() => Promise<import("@stella/contracts/desktop/browser-sign-in").BrowserSignInResult>} */
            startBrowserSignIn: async () => {
                return await options.authService.browserSignIn.start();
            },
            /**
             * The code (or whole link) the browser showed, typed in when the link didn't reach Stella.
             * @type {(payload: { input: string }) => Promise<import("@stella/contracts/desktop/browser-sign-in").BrowserSignInResult>} */
            finishBrowserSignIn: async (payload) => {
                return await options.authService.browserSignIn.finishWithInput(typeof payload?.input === "string" ? payload.input.slice(0, 2_000) : "");
            },
            /** Something is under way that a sign-out pauses. @type {() => Promise<boolean>} */
            isWorking: async () => {
                return await options.isWorking();
            },
            /** @type {(payload?: SignOutOptions) => OkResult | Promise<OkResult>} */
            signOutAuth: async (payload) => {
                const forgetAccount = payload?.forgetAccount === true;
                const account = tokenSubject(options.authService.getCachedAuthToken()) ?? options.authService.readAccountHint()?.userId ?? null;
                await options.pauseAccountWork(account).catch((/** @type {unknown} */ error) => console.warn("[auth] Couldn't pause what runs for the account.", error));
                let removing = false;
                try {
                    const result = await options.authService.signOut({ forgetAccount });
                    removing = forgetAccount;
                    if (forgetAccount) {
                        signedOutAccount = account;
                        await options.noteAccountChats(account).catch((/** @type {unknown} */ error) => console.warn("[auth] Couldn't note the account's chats for removal.", error));
                    }
                    return result;
                } finally {
                    // `removeAccountChats` starts it when the chats go too, once no window is on one of them.
                    void Promise.resolve(options.startRuntime({ afterRemoval: removing })).catch((/** @type {unknown} */ error) => console.error("[auth] Couldn't start Stella's runtime after signing out.", error));
                }
            },
            /**
             * Takes the chats of `account`, or of the one `signOutAuth` just forgot, off this computer. `removed`: none of them is left.
             * @type {(account?: string) => Promise<{ removed: boolean; stayed: Record<string, number> }>} */
            removeAccountChats: async (account) => {
                const leaving = typeof account === "string" && account ? account : signedOutAccount;
                // Signed in again already: they stay.
                if (leaving && tokenSubject(options.authService.getCachedAuthToken()) === leaving) return { removed: true, stayed: {} };
                return await options.removeAccountChats(leaving);
            },
            /** @type {() => AccountHint | null | Promise<AccountHint | null>} */
            getAccountHint: async () => {
                return options.authService.readAccountHint();
            },
            /** @type {() => OkResult | Promise<OkResult>} */
            forgetAccountHint: async () => {
                return options.authService.forgetAccountHint();
            },
            /** @type {() => { ok: true; scheduled?: boolean } | Promise<{ ok: true; scheduled?: boolean }>} */
            deleteAuthUser: async () => {
                return await options.authService.deleteUser();
            },
            /** @type {(sessionToken: string) => OkResult | Promise<OkResult>} */
            applyAuthSessionToken: async (sessionToken) => {
                const payload = { sessionToken };
                return await options.authService.applySessionToken(typeof payload?.sessionToken === "string" ? payload.sessionToken : "");
            },
            /** @type {(payload?: { forceRefresh?: boolean }) => string | null | Promise<string | null>} */
            getAuthToken: async (payload) => {
                return await options.authService
                    .getAuthToken({ forceRefresh: payload?.forceRefresh === true })
                    .catch(() => null);
            },
            /** @type {() => OkResult | Promise<OkResult>} */
            revokeAuthSessions: async () => {
                return await options.authService.revokeSessions();
            },
            /** @type {() => AccountSessionSummary[] | Promise<AccountSessionSummary[]>} */
            listAuthSessions: async () => {
                return await options.authService.listSessions();
            },
            /** @type {(sessionIdArg: string) => OkResult | Promise<OkResult>} */
            revokeAuthSession: async (sessionIdArg) => {
                const payload = { sessionId: sessionIdArg };
                const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
                if (!sessionId)
                    throw new Error("A session id is required.");
                return await options.authService.revokeSessionById(sessionId);
            },
            /** @type {(payload: { enabled: boolean }) => OkResult | Promise<OkResult>} */
            setCloudSyncEnabled: (payload) => {
                options
                    .getStellaHostRunner()
                    ?.setCloudSyncEnabled(Boolean(payload?.enabled));
                return { ok: true };
            },
            /** @type {(payload: { requestId: string; action: "accept" | "decline" | "cancel" }) => OkErrorResult | Promise<OkErrorResult>} */
            respondConnectorConnect: (payload) => {
                if (payload.action !== "accept" &&
                    payload.action !== "decline" &&
                    payload.action !== "cancel") {
                    throw new Error("Invalid connector connect action.");
                }
                return options.respondConnectorConnect(payload);
            },
            openExternal: notifyFromWindow(
                /** @type {(caller: Caller, url: string) => unknown} */ ((caller, url) => {
                    const safeUrl = options.externalLinkService.normalizeExternalHttpUrl(url);
                    if (!safeUrl) {
                        console.debug("[system] rejected invalid URL for shell:openExternal");
                        return;
                    }
                    if (!options.externalLinkService.consumeExternalOpenBudget(caller.sender.id)) {
                        console.debug("[system] shell:openExternal rate limited");
                        return;
                    }
                    void shell.openExternal(safeUrl);
                }),
            ),
            showItemInFolder: notify(
                /** @type {(filePath: string) => unknown} */ ((filePath) => {
                    if (typeof filePath === "string" && filePath.trim()) {
                        const trimmed = localDriveTarget(filePath.trim());
                        // A cloud-world path has nothing to reveal on this machine, and
                        // Finder answers one by surfacing an unrelated window. This
                        // channel is fire-and-forget, so the only honest reply is to do
                        // nothing and say why in the log.
                        if (isCloudWorkspacePath(trimmed)) {
                            console.debug("[system] shell:showItemInFolder ignored a cloud workspace path");
                            return;
                        }
                        // A Stella Drive file kept online only comes down meanwhile, so opening it from there works; one
                        // another computer made a moment ago is brought here first, so there is something to show.
                        if (existsSync(trimmed)) {
                            shell.showItemInFolder(trimmed);
                            void readyDriveFile(trimmed);
                        }
                        else {
                            void readyDriveFile(trimmed).finally(() => shell.showItemInFolder(trimmed));
                        }
                    }
                }),
            ),
            reportError: notify(
                /** @type {(payload: { message?: string; stack?: string; source?: string; kind?: string; }) => unknown} */ ((payload) => {
                    const inSource = (text) => typeof text === "string"
                        ? resolveBundleFrames(text, rendererCacheDir()).catch(() => text)
                        : text;
                    void Promise.all([inSource(payload?.source), inSource(payload?.stack)]).then(([source, stack]) => {
                        getMainLogger()?.error("renderer.error", {
                            kind: payload?.kind,
                            source,
                            errorMessage: payload?.message,
                            ...(stack ? { stack } : {}),
                        });
                    });
                }),
            ),
            reportTiming: notifyFromWindow(
                /** @type {(caller: Caller, payload: { phase: string; elapsedMs: number; durationMs?: number; outcome?: "hit" | "miss" | "success" | "unavailable"; generation?: number; }) => unknown} */ ((caller, payload) => {
                    const phase = typeof payload?.phase === "string" ? payload.phase : "";
                    const elapsedMs = Number(payload?.elapsedMs);
                    if (phase === "app.first-paint") {
                        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > 600000) {
                            return;
                        }
                        getMainLogger()?.process("renderer.app-paint", {
                            navMs: Math.round(elapsedMs),
                            url: caller.sender.getURL().split("?")[0]?.split("/").pop(),
                        });
                        noteAppPainted(caller.sender);
                        return;
                    }
                    const durationMs = payload?.durationMs === undefined ? undefined : Number(payload.durationMs);
                    const outcome = payload?.outcome;
                    if (!/^cloud\.[a-z0-9.-]{1,72}$/.test(phase) ||
                        !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > 600000 ||
                        (durationMs !== undefined && (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 600000)) ||
                        (outcome !== undefined && !["hit", "miss", "success", "unavailable"].includes(outcome))) {
                        return;
                    }
                    const generation = Number.isSafeInteger(payload?.generation) && payload.generation >= 0 ? payload.generation : undefined;
                    getMainLogger()?.process("renderer.cloud_readiness", {
                        phase,
                        elapsedMs: Math.round(elapsedMs),
                        ...(durationMs === undefined ? {} : { durationMs: Math.round(durationMs) }),
                        ...(outcome === undefined ? {} : { outcome }),
                        ...(generation === undefined ? {} : { generation }),
                    });
                }),
            ),
            /** @type {() => FileResult | Promise<FileResult>} */
            openLogs: async () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return { ok: false, error: "no-root" };
                const logDir = getDesktopDebugPaths()?.root ?? resolveLogPaths(stellaAppDir).logDir;
                const opened = await shell.openPath(logDir);
                // shell.openPath returns "" on success, or an error string.
                return opened
                    ? { ok: false, error: opened, path: logDir }
                    : { ok: true, path: logDir };
            },
            /** @type {() => FileResult | Promise<FileResult>} */
            exportLogs: async () => {
                try {
                    const output = await exportDesktopDebugLogs();
                    return { ok: true, path: output };
                }
                catch (error) {
                    getMainLogger()?.error("diagnostics.export-failed", { error });
                    return { ok: false, error: error instanceof Error ? error.message : String(error) };
                }
            },
            saveFileAs: fromWindow(
                /** @type {(caller: Caller, sourcePathArg: string, defaultNameArg?: string) => { ok: boolean; path?: string; canceled?: boolean; error?: string } | Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>} */ (async (caller, sourcePathArg, defaultNameArg) => {
                    const payload = { sourcePath: sourcePathArg, defaultName: defaultNameArg };
                    const sourcePath = typeof payload?.sourcePath === "string"
                        ? localDriveTarget(payload.sourcePath.trim())
                        : "";
                    if (!sourcePath) {
                        return { ok: false, error: t("desktop.files.missingSource") };
                    }
                    try {
                        const sourceStat = await stat(sourcePath).catch(async (caught) => {
                            if (caught?.code !== "ENOENT" || (await readyDriveFile(sourcePath)) !== null) throw caught;
                            return await stat(sourcePath);
                        });
                        if (!sourceStat.isFile()) {
                            return { ok: false, error: t("desktop.files.onlyFiles") };
                        }
                        const defaultName = typeof payload.defaultName === "string" && payload.defaultName.trim()
                            ? path.basename(payload.defaultName.trim())
                            : path.basename(sourcePath);
                        const owner = visibleDialogParent(caller.sender);
                        const saveOptions = {
                            defaultPath: defaultName,
                            filters: saveFiltersFor(defaultName),
                        };
                        const result = owner
                            ? await dialog.showSaveDialog(owner, saveOptions)
                            : await dialog.showSaveDialog(saveOptions);
                        if (result.canceled || !result.filePath) {
                            return { ok: false, canceled: true };
                        }
                        const notReady = await readyDriveFile(sourcePath);
                        if (notReady) {
                            return { ok: false, error: notReady };
                        }
                        await copyFile(sourcePath, result.filePath);
                        return { ok: true, path: result.filePath };
                    }
                    catch (error) {
                        return {
                            ok: false,
                            error: error instanceof Error ? error.message : String(error),
                        };
                    }
                }),
            ),
            saveUrlAs: fromWindow(
                /** @type {(caller: Caller, urlArg: string, defaultNameArg: string) => Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>} */ (async (caller, urlArg, defaultNameArg) => {
                    let url;
                    try {
                        url = new URL(typeof urlArg === "string" ? urlArg : "");
                    }
                    catch {
                        return { ok: false, error: t("desktop.files.missingLink") };
                    }
                    if (url.protocol !== "https:" && url.protocol !== "http:") {
                        return { ok: false, error: t("desktop.files.onlyWebLinks") };
                    }
                    const defaultName = typeof defaultNameArg === "string" && defaultNameArg.trim()
                        ? path.basename(defaultNameArg.trim())
                        : path.basename(decodeURIComponent(url.pathname)) || "download";
                    const owner = visibleDialogParent(caller.sender);
                    const saveOptions = { defaultPath: defaultName, filters: saveFiltersFor(defaultName) };
                    const result = owner
                        ? await dialog.showSaveDialog(owner, saveOptions)
                        : await dialog.showSaveDialog(saveOptions);
                    if (result.canceled || !result.filePath) {
                        return { ok: false, canceled: true };
                    }
                    const target = result.filePath;
                    const partial = `${target}.${randomUUID().slice(0, 8)}.part`;
                    try {
                        const response = await fetchWithInactivity(fetch, url.href, {}, {
                            label: "Download",
                            idleMs: REQUEST_BUDGET_MS.transferIdle,
                        });
                        if (!response.ok || !response.body) {
                            await response.body?.cancel().catch(() => undefined);
                            return { ok: false, error: t("desktop.files.downloadFailed", { status: response.status }) };
                        }
                        await pipeline(Readable.fromWeb(/** @type {import("node:stream/web").ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (response.body))), createWriteStream(partial));
                        await rename(partial, target);
                        return { ok: true, path: target };
                    }
                    catch (error) {
                        await unlink(partial).catch(() => undefined);
                        getMainLogger()?.warn("system.save-url-failed", { error: error instanceof Error ? error.message : String(error) });
                        return {
                            ok: false,
                            error: error instanceof Error ? error.message : String(error),
                        };
                    }
                }),
            ),
            /** @type {() => boolean | Promise<boolean>} */
            getPreventComputerSleep: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return false;
                return getPreventComputerSleep(stellaAppDir);
            },
            /** @type {(enabled: boolean) => { enabled: boolean } | Promise<{ enabled: boolean }>} */
            setPreventComputerSleep: (enabled) => {
                const nextEnabled = enabled === true;
                const stellaAppDir = options.getStellaAppDir();
                if (stellaAppDir) {
                    updateLocalPreferences(stellaAppDir, { preventComputerSleep: nextEnabled });
                }
                setPreventComputerSleep(nextEnabled);
                return { enabled: nextEnabled };
            },
            /** @type {() => DesktopTelemetryState | Promise<DesktopTelemetryState>} */
            getTelemetryEnabled: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return { enabled: true, accountOffPending: false };
                return getTelemetryState(stellaAppDir);
            },
            noteTelemetryAccountHeld: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (stellaAppDir)
                    noteTelemetryAccountHeld(stellaAppDir);
            },
            /** @type {(enabled: boolean, setOptions?: { accountOffPending?: boolean; mirrorAccount?: boolean }) => DesktopTelemetryState | Promise<DesktopTelemetryState>} */
            setTelemetryEnabled: async (enabled, setOptions) => {
                const nextEnabled = enabled === true;
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return { enabled: nextEnabled, accountOffPending: false };
                const state = setTelemetryEnabled(stellaAppDir, nextEnabled, {
                    accountOffPending: setOptions?.accountOffPending === true,
                    mirrorAccount: setOptions?.mirrorAccount === true,
                });
                if (!state.enabled) {
                    await Promise.resolve(options.discardTelemetry?.()).catch(() => undefined);
                    const telemetryDir = path.join(stellaAppDir, "telemetry");
                    const spoolNames = await readdir(telemetryDir).catch(() => []);
                    await Promise.all(spoolNames
                        .filter((name) => name.endsWith(".jsonl"))
                        .map((name) => unlink(path.join(telemetryDir, name)).catch(() => undefined)));
                }
                return state;
            },
            /** @type {() => boolean | Promise<boolean>} */
            getReadAloudEnabled: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return false;
                return getReadAloudEnabled(stellaAppDir);
            },
            /** @type {() => boolean | Promise<boolean>} */
            getOnboardingCompleted: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return false;
                return getOnboardingCompleted(stellaAppDir);
            },
            /** @type {(completed: boolean) => { completed: boolean } | Promise<{ completed: boolean }>} */
            setOnboardingCompleted: (completed) => {
                const nextCompleted = completed === true;
                const stellaAppDir = options.getStellaAppDir();
                if (stellaAppDir) {
                    setOnboardingCompleted(stellaAppDir, nextCompleted);
                }
                return { completed: nextCompleted };
            },
            /** @type {(enabled: boolean) => { enabled: boolean } | Promise<{ enabled: boolean }>} */
            setReadAloudEnabled: (enabled) => {
                const nextEnabled = enabled === true;
                const stellaAppDir = options.getStellaAppDir();
                if (stellaAppDir) {
                    setReadAloudEnabled(stellaAppDir, nextEnabled);
                }
                preferencesReadAloudChanged.broadcast(BrowserWindow.getAllWindows(), nextEnabled);
                return { enabled: nextEnabled };
            },
            /** @type {(suspended: boolean) => { supported: boolean; suspended: boolean } | Promise<{ supported: boolean; suspended: boolean }>} */
            setGlobalShortcutsSuspended: (suspended) => {
                return setGlobalShortcutsSuspended(suspended === true);
            },
            /** @type {(agentId: string) => { presets: PromptPresetSummary[]; selectedId: string } | Promise<{ presets: PromptPresetSummary[]; selectedId: string }>} */
            listPromptPresets: async (agentId) => {
                return await callRuntimeAppService("listPromptPresets", { agentId });
            },
            /** @type {(agentId: string, presetId: string) => (PromptPresetSummary & { content: string }) | null | Promise<(PromptPresetSummary & { content: string }) | null>} */
            readPromptPreset: async (agentId, presetId) => {
                return await callRuntimeAppService("readPromptPreset", { agentId, presetId });
            },
            /** @type {(payload: { agentId: string; id?: string; name: string; content: string; select?: boolean; }) => { ok: true; preset: PromptPresetSummary } | { ok: false; error: string } | Promise<{ ok: true; preset: PromptPresetSummary } | { ok: false; error: string }>} */
            savePromptPreset: async (payload) => {
                return await callRuntimeAppService("savePromptPreset", {
                    agentId: payload?.agentId,
                    id: payload?.id,
                    name: payload?.name,
                    content: payload?.content,
                    select: payload?.select === true,
                });
            },
            /** @type {(agentId: string, presetId: string) => { ok: boolean; selectedId: string } | Promise<{ ok: boolean; selectedId: string }>} */
            deletePromptPreset: async (agentId, presetId) => {
                return await callRuntimeAppService("deletePromptPreset", { agentId, presetId });
            },
            /** @type {(agentId: string, presetId: string) => { ok: boolean; selectedId: string } | Promise<{ ok: boolean; selectedId: string }>} */
            selectPromptPreset: async (agentId, presetId) => {
                return await callRuntimeAppService("selectPromptPreset", { agentId, presetId });
            },
            /** @type {() => { ok: boolean; movedEntries: string[]; trashDir?: string | null; error?: string; } | Promise<{ ok: boolean; movedEntries: string[]; trashDir?: string | null; error?: string; }>} */
            resetCustomizations: async () => {
                return await callRuntimeAppService("resetCustomizations");
            },
            /** @type {() => LocalModelPreferences | null | Promise<LocalModelPreferences | null>} */
            getLocalModelPreferences: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir) {
                    return null;
                }
                return getLocalModelPreferences(stellaAppDir);
            },
            /** @type {() => { source: "account" | "catalog"; models: Array<{ id: string; name: string }>; } | Promise<{ source: "account" | "catalog"; models: Array<{ id: string; name: string }>; }>} */
            listChatGptModels: async () => {
                const stellaAppDir = options.getStellaAppDir();
                const catalog = async () => ({
                    source: /** @type {const} */ ("catalog"),
                    models: await callRuntimeAppService("listChatGptCatalogModels"),
                });
                if (!stellaAppDir) {
                    return catalog();
                }
                const accessToken = await getChatGptAccessToken(stellaAppDir);
                if (!accessToken) {
                    return catalog();
                }
                return { source: /** @type {const} */ ("account"), models: await listLocalChatGptModels(stellaAppDir, accessToken) };
            },
            /** @type {() => { models: Array<{ id: string; displayName: string; description?: string; source: "alias" | "anthropic"; }>; } | Promise<{ models: Array<{ id: string; displayName: string; description?: string; source: "alias" | "anthropic"; }>; }>} */
            listClaudeCodeModels: async () => {
                const stellaAppDir = options.getStellaAppDir();
                const apiKey = stellaAppDir
                    ? getLocalLlmCredential(stellaAppDir, "anthropic")
                    : null;
                return await callRuntimeAppService("listClaudeCodeModels", apiKey ? { apiKey } : {});
            },
            /** @type {(payload?: { forceRefresh?: boolean; discoverLocalModels?: boolean; providers?: string[] }) => RuntimeModelCatalogSnapshot | Promise<RuntimeModelCatalogSnapshot>} */
            listLlmModels: async (payload) => {
                const runner = await waitForConnectedRunner(options.getStellaHostRunner, {
                    timeoutMs: 10_000,
                    unavailableMessage: t("desktop.runtime.modelCatalogNotReady"),
                    onRunnerChanged: options.onStellaHostRunnerChanged,
                });
                const request = Boolean(payload) && typeof payload === "object" ? payload : {};
                return await runner.listModels({
                    forceRefresh: request.forceRefresh === true,
                    discoverLocalModels: request.discoverLocalModels === true,
                    providers: Array.isArray(request.providers)
                        ? request.providers.filter((provider) => typeof provider === "string")
                        : [],
                });
            },
            /** @type {(payload: Partial<LocalModelPreferences>) => LocalModelPreferences | null | Promise<LocalModelPreferences | null>} */
            setLocalModelPreferences: (payload) => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return null;
                return savedModelPreferences(stellaAppDir, payload, (patch) => ({
                    applied: true,
                    preferences: updateLocalModelPreferences(stellaAppDir, patch),
                })).preferences;
            },
            /** Saves `payload` only while the preferences are still at `revision`; `changedAt` dates a choice made elsewhere.
             * @type {(payload: Partial<LocalModelPreferences>, revision: number, changedAt?: number) => { applied: boolean; preferences: LocalModelPreferences } | null | Promise<{ applied: boolean; preferences: LocalModelPreferences } | null>} */
            setLocalModelPreferencesAt: (payload, revision, changedAt) => {
                if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
                    throw new Error("Invalid model preferences revision.");
                }
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir)
                    return null;
                const at = typeof changedAt === "number" && Number.isFinite(changedAt) && changedAt > 0 ? changedAt : undefined;
                return savedModelPreferences(stellaAppDir, payload, (patch) => updateLocalModelPreferencesAt(stellaAppDir, revision, patch, at));
            },
            /** @type {() => LocalLlmCredentialSummary[] | Promise<LocalLlmCredentialSummary[]>} */
            listLlmCredentials: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir) {
                    return [];
                }
                return listLocalLlmCredentials(stellaAppDir);
            },
            /** @type {() => LocalLlmOAuthProviderSummary[] | Promise<LocalLlmOAuthProviderSummary[]>} */
            listLlmOAuthProviders: async () => {
                return await callRuntimeAppService("listLlmOAuthProviders");
            },
            /** @type {() => LocalLlmCredentialSummary[] | Promise<LocalLlmCredentialSummary[]>} */
            listLlmOAuthCredentials: () => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir) {
                    return [];
                }
                return listLocalLlmOAuthCredentials(stellaAppDir);
            },
            loginLlmOAuthCredential: fromWindow(
                /** @type {(caller: Caller, provider: string) => LocalLlmCredentialSummary | Promise<LocalLlmCredentialSummary>} */ (async (caller, provider) => {
                    const payload = { provider };
                    const stellaAppDir = options.getStellaAppDir();
                    if (!stellaAppDir) {
                        throw new Error("Local Stella root is unavailable.");
                    }
                    const providerId = asTrimmedString(payload?.provider).toLowerCase();
                    const loginKey = `${caller.sender.id}:${providerId}`;
                    const previous = activeOAuthLogins.get(loginKey);
                    if (previous) {
                        void callRuntimeAppService("cancelLlmOAuthSignIn", { loginId: previous }).catch(() => undefined);
                    }
                    const loginId = randomUUID();
                    activeOAuthLogins.set(loginKey, loginId);
                    const cancel = () => {
                        void callRuntimeAppService("cancelLlmOAuthSignIn", { loginId }).catch(() => undefined);
                    };
                    caller.sender.once("destroyed", cancel);
                    const stopWatching = watchAppServiceProgress(loginId, (notice) => {
                        if (notice.type === "auth_url") {
                            void shell.openExternal(notice.url);
                        }
                        else if (notice.type === "device_code") {
                            void shell.openExternal(notice.verificationUri);
                            if (providerId !== "xai")
                                return;
                            void dialog.showMessageBox({
                                type: "info",
                                message: t("desktop.oauth.xaiCodeMessage"),
                                detail: notice.userCode,
                                buttons: [t("desktop.common.continue")],
                            });
                        }
                    });
                    try {
                        const result = await callRuntimeAppService("signInLlmOAuth", { loginId, provider: providerId });
                        if (activeOAuthLogins.get(loginKey) !== loginId) {
                            throw new Error("OAuth login was canceled.");
                        }
                        const savedCredential = saveLocalLlmOAuthCredential(stellaAppDir, result);
                        refreshLocalLlmCredentials();
                        return savedCredential;
                    }
                    finally {
                        stopWatching();
                        caller.sender.removeListener("destroyed", cancel);
                        if (activeOAuthLogins.get(loginKey) === loginId) {
                            activeOAuthLogins.delete(loginKey);
                        }
                    }
                }),
            ),
            /** @type {() => AntigravityStatus | Promise<AntigravityStatus>} */
            antigravityStatus: async () => {
                return await antigravityStatus();
            },
            signInAntigravity: fromWindow(
                /** @type {(caller: Caller) => AntigravityStatus | Promise<AntigravityStatus>} */ (async (caller) => {
                    if (antigravityLogin) cancelAntigravityLogin(antigravityLogin);
                    const loginId = randomUUID();
                    antigravityLogin = loginId;
                    const sender = caller.sender;
                    const report = (progress) => {
                        antigravitySignInProgress.send(sender, progress);
                    };
                    const cancel = () => cancelAntigravityLogin(loginId);
                    sender.once("destroyed", cancel);
                    const stopWatching = watchAppServiceProgress(loginId, (notice) => {
                        if (notice.type !== "auth_url") return;
                        void shell.openExternal(notice.url);
                        report({ phase: "code", loginId, url: notice.url });
                    });
                    try {
                        report({ phase: "preparing" });
                        await callRuntimeAppService("signInAntigravity", { loginId });
                        return await antigravityStatus();
                    }
                    finally {
                        stopWatching();
                        sender.removeListener("destroyed", cancel);
                        if (antigravityLogin === loginId) antigravityLogin = null;
                    }
                }),
            ),
            /** @type {(loginId: string, code: string) => void | Promise<void>} */
            answerAntigravitySignIn: async (loginId, code) => {
                const payload = { loginId, code };
                await callRuntimeAppService("answerAntigravitySignIn", {
                    loginId: asTrimmedString(payload?.loginId),
                    code: typeof payload?.code === "string" ? payload.code : "",
                });
            },
            /** @type {() => { canceled: boolean } | Promise<{ canceled: boolean }>} */
            cancelAntigravitySignIn: () => {
                if (!antigravityLogin) return { canceled: false };
                cancelAntigravityLogin(antigravityLogin);
                return { canceled: true };
            },
            /** @type {() => AntigravityStatus | Promise<AntigravityStatus>} */
            signOutAntigravity: async () => {
                await callRuntimeAppService("signOutAntigravity");
                return await antigravityStatus();
            },
            /** @type {() => ClaudeLocalAccountsState | Promise<ClaudeLocalAccountsState>} */
            listClaudeLocalAccounts: async () => {
                return await claudeAccounts.list();
            },
            startClaudeLocalLogin: fromWindow(
                /** @type {(caller: Caller, request?: { configId?: string; email?: string; }) => ClaudeLocalLoginStart | Promise<ClaudeLocalLoginStart>} */ (async (caller, request) => {
                    const payload = { configId: request?.configId, email: request?.email, };
                    const configId = asTrimmedString(payload?.configId);
                    const email = asTrimmedString(payload?.email);
                    const started = await claudeAccounts.startLogin({
                        ...(configId ? { configId } : {}),
                        ...(email ? { email } : {}),
                    });
                    caller.sender.once("destroyed", () => claudeAccounts.cancelLogin(started.loginId));
                    return started;
                }),
            ),
            /** @type {(loginId: string) => ClaudeLocalConfig | Promise<ClaudeLocalConfig>} */
            waitClaudeLocalLogin: async (loginId) => {
                const payload = { loginId };
                return await claudeAccounts.waitLogin(asTrimmedString(payload?.loginId));
            },
            /** @type {(loginId: string, code: string) => ClaudeLocalConfig | Promise<ClaudeLocalConfig>} */
            finishClaudeLocalLogin: async (loginId, code) => {
                const payload = { loginId, code };
                return await claudeAccounts.finishLogin(asTrimmedString(payload?.loginId), typeof payload?.code === "string" ? payload.code : "");
            },
            /** @type {(loginId: string) => { canceled: boolean } | Promise<{ canceled: boolean }>} */
            cancelClaudeLocalLogin: (loginId) => {
                const payload = { loginId };
                return claudeAccounts.cancelLogin(asTrimmedString(payload?.loginId));
            },
            installClaudeCli: fromWindow(
                /** @type {(caller: Caller) => ClaudeCliInstallResult | Promise<ClaudeCliInstallResult>} */ (async (caller) => {
                    const sender = caller.sender;
                    return await claudeAccounts.installCli((progress) => {
                        claudeAccountsInstallProgress.send(sender, progress);
                    });
                }),
            ),
            /** @type {(configId: string) => { ok: true } | Promise<{ ok: true }>} */
            chooseClaudeLocalConfig: async (configId) => {
                return await claudeAccounts.choose(asTrimmedString(configId));
            },
            /** @type {(configId: string) => { ok: true } | Promise<{ ok: true }>} */
            signOutClaudeLocalConfig: async (configId) => {
                const payload = { configId };
                return await claudeAccounts.signOut(asTrimmedString(payload?.configId));
            },
            /** @type {() => ChatGptProfilesState | Promise<ChatGptProfilesState>} */
            listChatGptProfiles: () => {
                const dir = options.getStellaAppDir();
                return dir ? listChatGptProfiles(dir) : { profiles: [] };
            },
            signInChatGpt: fromWindow(
                /** @type {(caller: Caller, request?: { profileId?: string; sharedClientId?: string; enablePlanUsage?: boolean; }) => ChatGptProfileSummary | Promise<ChatGptProfileSummary>} */ (async (caller, request) => {
                    const payload = { profileId: request?.profileId, sharedClientId: request?.sharedClientId, enablePlanUsage: request?.enablePlanUsage, };
                    const dir = chatGptAppDir();
                    const sharedClientId = asTrimmedString(payload?.sharedClientId);
                    const profileId = asTrimmedString(payload?.profileId) ||
                        (sharedClientId ? chatGptProfileIdForClient(dir, sharedClientId) ?? "" : "");
                    const shared = !profileId && sharedClientId
                        ? { clientId: sharedClientId, email: options.engineAccountAccess.chatGptRegistration(sharedClientId)?.email }
                        : null;
                    if (activeChatGptSignIn) {
                        void callRuntimeAppService("cancelLlmOAuthSignIn", { loginId: activeChatGptSignIn }).catch(() => undefined);
                    }
                    const loginId = randomUUID();
                    activeChatGptSignIn = loginId;
                    const cancel = () => {
                        void callRuntimeAppService("cancelLlmOAuthSignIn", { loginId }).catch(() => undefined);
                    };
                    caller.sender.once("destroyed", cancel);
                    const stopWatching = watchAppServiceProgress(loginId, (notice) => {
                        if (notice.type === "auth_url") {
                            void shell.openExternal(notice.url);
                        }
                        else if (notice.type === "registration") {
                            void beginChatGptRegistration(dir, notice.clientId).then(() => chatGptProfilesChanged(), (error) => {
                                console.warn("[chatgpt] Couldn't save the pending registration.", error);
                            });
                        }
                    });
                    try {
                        const saved = profileId
                            ? savedChatGptRegistration(dir, profileId)
                            : shared
                                ? { clientId: shared.clientId, ...(shared.email ? { email: shared.email } : {}) }
                                : undefined;
                        const registration = await callRuntimeAppService("signInChatGpt", {
                            loginId,
                            hostId: await getChatGptHostId(dir),
                            ...(saved ? { saved } : {}),
                            reconsent: payload?.enablePlanUsage === true,
                        });
                        const savedProfile = await saveChatGptRegistration(dir, registration);
                        chatGptProfilesChanged();
                        void options.engineAccountAccess.shareChatGptRegistration({
                            clientId: registration.clientId,
                            ...(registration.email ? { email: registration.email } : {}),
                            ...(registration.name ? { name: registration.name } : {}),
                        });
                        return savedProfile;
                    }
                    finally {
                        stopWatching();
                        caller.sender.removeListener("destroyed", cancel);
                        if (activeChatGptSignIn === loginId) {
                            activeChatGptSignIn = null;
                        }
                    }
                }),
            ),
            /** @type {() => { canceled: boolean } | Promise<{ canceled: boolean }>} */
            cancelChatGptSignIn: () => {
                const current = activeChatGptSignIn;
                if (!current)
                    return { canceled: false };
                activeChatGptSignIn = null;
                void callRuntimeAppService("cancelLlmOAuthSignIn", { loginId: current }).catch(() => undefined);
                return { canceled: true };
            },
            /** @type {(profileId: string) => { ok: true } | Promise<{ ok: true }>} */
            setActiveChatGptProfile: async (profileId) => {
                const payload = { profileId };
                await setActiveChatGptProfile(chatGptAppDir(), asTrimmedString(payload?.profileId));
                chatGptProfilesChanged();
                return { ok: /** @type {const} */ (true) };
            },
            /** @type {(profileId: string) => { revoked: boolean } | Promise<{ revoked: boolean }>} */
            signOutChatGptProfile: async (profileId) => {
                const payload = { profileId };
                const result = await signOutChatGptProfile(chatGptAppDir(), asTrimmedString(payload?.profileId));
                chatGptProfilesChanged();
                return result;
            },
            /** @type {(profileId: string) => { revoked: boolean } | Promise<{ revoked: boolean }>} */
            removeChatGptProfile: async (profileId) => {
                const payload = { profileId };
                const result = await removeChatGptProfile(chatGptAppDir(), asTrimmedString(payload?.profileId));
                chatGptProfilesChanged();
                return result;
            },
            connectChatGptCloud: fromWindow(
                /** @type {(caller: Caller, request?: { accountId?: string; clientId?: string; enablePlanUsage?: boolean; }) => { accountId: string; planUsage: boolean } | Promise<{ accountId: string; planUsage: boolean }>} */ (async (caller, request) => {
                    const payload = { accountId: request?.accountId, clientId: request?.clientId, enablePlanUsage: request?.enablePlanUsage, };
                    const engineAccounts = options.engineAccountAccess;
                    const cancelOnSenderDestroyed = () => engineAccounts.cancelChatGptCloudConnect();
                    caller.sender.once("destroyed", cancelOnSenderDestroyed);
                    try {
                        const accountId = asTrimmedString(payload?.accountId);
                        const clientId = asTrimmedString(payload?.clientId);
                        return await engineAccounts.connectChatGptCloud((url) => void shell.openExternal(url), {
                            ...(accountId ? { accountId } : {}),
                            ...(clientId ? { clientId } : {}),
                            ...(payload?.enablePlanUsage === true ? { enablePlanUsage: true } : {}),
                        });
                    }
                    finally {
                        caller.sender.removeListener("destroyed", cancelOnSenderDestroyed);
                    }
                }),
            ),
            cancelLlmOAuthCredential: fromWindow(
                /** @type {(caller: Caller, provider: string) => { canceled: boolean } | Promise<{ canceled: boolean }>} */ ((caller, provider) => {
                    const payload = { provider };
                    const providerId = asTrimmedString(payload?.provider).toLowerCase();
                    const key = `${caller.sender.id}:${providerId}`;
                    const loginId = activeOAuthLogins.get(key);
                    if (!loginId)
                        return { canceled: false };
                    activeOAuthLogins.delete(key);
                    void callRuntimeAppService("cancelLlmOAuthSignIn", { loginId }).catch(() => undefined);
                    return { canceled: true };
                }),
            ),
            /** @type {(providerArg: string) => { connected: boolean; needsReauth: boolean } | Promise<{ connected: boolean; needsReauth: boolean }>} */
            validateLlmOAuthCredential: async (providerArg) => {
                const payload = { provider: providerArg };
                const stellaAppDir = options.getStellaAppDir();
                const provider = asTrimmedString(payload?.provider).toLowerCase();
                if (!stellaAppDir || !provider) {
                    return { connected: false, needsReauth: false };
                }
                if (!listLocalLlmOAuthCredentials(stellaAppDir).some((entry) => entry.provider === provider)) {
                    return { connected: false, needsReauth: false };
                }
                const dropCredential = () => {
                    deleteLocalLlmOAuthCredential(stellaAppDir, provider);
                    refreshLocalLlmCredentials();
                };
                try {
                    const key = await getLocalLlmOAuthApiKey(stellaAppDir, provider, {
                        resolve: resolveLlmOAuthApiKeyInRuntime,
                    });
                    if (key)
                        return { connected: true, needsReauth: false };
                    dropCredential();
                    return { connected: false, needsReauth: true };
                }
                catch {
                    dropCredential();
                    return { connected: false, needsReauth: true };
                }
            },
            /** @type {(provider: string) => { removed: boolean } | Promise<{ removed: boolean }>} */
            deleteLlmOAuthCredential: (provider) => {
                const payload = { provider };
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir) {
                    return { removed: false };
                }
                const result = deleteLocalLlmOAuthCredential(stellaAppDir, asTrimmedString(payload?.provider));
                if (result.removed) {
                    refreshLocalLlmCredentials();
                }
                return result;
            },
            /** @type {(payload: { provider: string; label: string; plaintext: string }) => LocalLlmCredentialSummary | Promise<LocalLlmCredentialSummary>} */
            saveLlmCredential: (payload) => {
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir) {
                    throw new Error("Local Stella root is unavailable.");
                }
                const result = saveLocalLlmCredential(stellaAppDir, {
                    provider: asTrimmedString(payload?.provider),
                    label: asTrimmedString(payload?.label),
                    plaintext: asTrimmedString(payload?.plaintext),
                });
                refreshLocalLlmCredentials();
                return result;
            },
            /** @type {(provider: string) => { removed: boolean } | Promise<{ removed: boolean }>} */
            deleteLlmCredential: (provider) => {
                const payload = { provider };
                const stellaAppDir = options.getStellaAppDir();
                if (!stellaAppDir) {
                    return { removed: false };
                }
                const result = deleteLocalLlmCredential(stellaAppDir, asTrimmedString(payload?.provider));
                if (result.removed) {
                    refreshLocalLlmCredentials();
                }
                return result;
            },
            /** @type {() => PermissionStatus | Promise<PermissionStatus>} */
            getPermissionStatus: () => {
                const microphoneStatus = getMicrophonePermissionStatus();
                const microphoneGranted = microphoneStatus === "granted";
                if (process.platform !== "darwin") {
                    return {
                        accessibility: true,
                        screen: true,
                        microphone: microphoneGranted,
                        microphoneStatus,
                    };
                }
                const accessibility = hasMacPermission("accessibility", false);
                if (accessibility && !lastAccessibilityStatus) {
                    options.onPermissionGranted?.("accessibility");
                    try {
                        options.ensureGlobalInputHooksOnMac?.();
                    }
                    catch {}
                }
                lastAccessibilityStatus = accessibility;
                return {
                    accessibility,
                    screen: hasMacPermission("screen", false),
                    microphone: microphoneGranted,
                    microphoneStatus,
                };
            },
            /** @type {() => OkResult | Promise<OkResult>} */
            resetMicrophonePermission: async () => {
                if (process.platform !== "darwin") {
                    return { ok: false };
                }
                return { ok: await resetMacMicrophonePermissions() };
            },
            resetPermission: fromWindow(
                /** @type {(caller: Caller, kindArg: ResettablePermissionKind) => OkResult | Promise<OkResult>} */ (async (caller, kindArg) => {
                    const payload = { kind: kindArg };
                    if (process.platform !== "darwin") {
                        return { ok: false };
                    }
                    const kind = /** @type {"accessibility" | "screen" | "microphone"} */ (asTrimmedString(payload?.kind));
                    if (!["accessibility", "screen", "microphone"].includes(kind)) {
                        return { ok: false };
                    }
                    if (kind !== "accessibility") {
                        const approved = await options.ensurePrivilegedActionApproval("permissions.reset", t(kind === "screen" ? "desktop.permissions.resetScreen" : "desktop.permissions.resetMicrophone"), t("desktop.permissions.resetDetail"), caller);
                        if (!approved) {
                            return { ok: false };
                        }
                    }
                    if (kind === "accessibility") {
                        options.stopGlobalInputHooksForPermissionReset?.();
                    }
                    const ok = await resetMacPermission(kind);
                    if (ok && kind === "accessibility") {
                        setTimeout(() => {
                            app.quit();
                        }, 50);
                    }
                    return { ok };
                }),
            ),
            /** @type {(kindArg: string) => void | Promise<void>} */
            openPermissionSettings: async (kindArg) => {
                const payload = { kind: kindArg };
                const kind = asTrimmedString(payload?.kind);
                if (kind === "microphone" && process.platform === "win32") {
                    await shell.openExternal("ms-settings:privacy-microphone");
                    return;
                }
                if (process.platform !== "darwin") {
                    return;
                }
                await openMacPermissionSettings(kind);
            },
            /** @type {(kindArg: string) => { granted: boolean; alreadyGranted: boolean; openedSettings?: boolean } | Promise<{ granted: boolean; alreadyGranted: boolean; openedSettings?: boolean }>} */
            requestPermission: async (kindArg) => {
                const payload = { kind: kindArg };
                const kind = asTrimmedString(payload?.kind);
                if (kind === "microphone") {
                    return { granted: true, alreadyGranted: true };
                }
                if (process.platform !== "darwin") {
                    return { granted: true, alreadyGranted: true };
                }
                const macKind = kind;
                if (!["accessibility", "screen"].includes(macKind)) {
                    return { granted: false, alreadyGranted: false };
                }
                const pending = permissionRequestsInFlight.get(macKind);
                if (pending) {
                    return pending;
                }
                const request = requestMacPermissionOrSettings(macKind).finally(() => {
                    permissionRequestsInFlight.delete(macKind);
                });
                permissionRequestsInFlight.set(macKind, request);
                return request;
            },
        },
        ui: {
            /** @type {() => OkResult | Promise<OkResult>} */
            hardReset: async () => {
                return options.hardResetLocalState();
            },
        },
        userAsk: {
            onOpened: subscribe(userAskOpened),
            onUpdated: subscribe(userAskUpdated),
            onClosed: subscribe(userAskClosed),
            onCardResult: subscribe(userAskCardResult),
            onCardRecord: subscribe(userAskCardRecord),
            /** @type {() => readonly { conversationId: string; record: import("@stella/contracts/action-cards").ActionCardRecord }[]} */
            cardRecords: () => {
                return options.listActionCardRecords?.() ?? [];
            },
            /** @type {() => readonly { cardId: string; result: import("@stella/contracts/action-cards").ActionCardResult }[]} */
            cardResults: () => {
                return options.listActionCardResults?.() ?? [];
            },
            onSecureValuesSyncChanged: subscribe(userAskSecureValuesSyncChanged),
            /** @type {() => readonly UserAsk[] | Promise<readonly UserAsk[]>} */
            list: () => {
                return options.listUserAsks();
            },
            /** @type {(payload: UserAskAnswer) => { ok: boolean; late?: boolean; error?: string } | Promise<{ ok: boolean; late?: boolean; error?: string }>} */
            answer: async (payload) => {
                return await options.answerUserAsk(payload);
            },
            /** @type {(payload: { askId: string; revision?: number; reason?: string }) => OkErrorResult | Promise<OkErrorResult>} */
            cancel: (payload) => {
                return options.cancelUserAsk(payload);
            },
            /** @type {() => readonly UserAskStoredSecureValue[] | Promise<readonly UserAskStoredSecureValue[]>} */
            secureValuesList: () => {
                return options.listStoredSecureValues();
            },
            /** @type {(payload: { id?: string; all?: boolean }) => { ok: boolean; deleted: number } | Promise<{ ok: boolean; deleted: number }>} */
            secureValuesDelete: (payload) => {
                return options.deleteStoredSecureValues(payload);
            },
            /** @type {(payload: { id: string; label: string }) => OkErrorResult | Promise<OkErrorResult>} */
            secureValuesRename: (payload) => {
                return options.renameStoredSecureValue(payload);
            },
            /** @type {() => readonly ApprovalRule[]} */
            approvalRulesList: () => {
                return readApprovalRules(options.getStellaAppDir()).slice().sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt));
            },
            /** @type {(payload: { id: string }) => { ok: boolean }} */
            approvalRulesRemove: (payload) => {
                const dir = options.getStellaAppDir();
                const id = asTrimmedString(payload?.id);
                return { ok: Boolean(dir && id) && removeApprovalRule(dir, id) };
            },
            /** @type {() => { enabled: boolean }} */
            notificationsGet: () => {
                return options.getUserAskNotifications();
            },
            /** @type {(payload: { enabled: boolean }) => Promise<{ enabled: boolean }>} */
            notificationsSet: async (payload) => {
                return await options.setUserAskNotifications(payload?.enabled !== false);
            },
            /** @type {() => SavedValuesSyncStatus | Promise<SavedValuesSyncStatus>} */
            secureValuesSyncGet: () => {
                return options.getSavedValuesSync();
            },
            /** @type {(payload: { enabled: boolean }) => SavedValuesSyncStatus | Promise<SavedValuesSyncStatus>} */
            secureValuesSyncSet: (payload) => {
                return options.setSavedValuesSync({ enabled: payload?.enabled !== false });
            },
            /** @type {(payload: SavedValuesSyncAction) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>} */
            secureValuesSyncAction: (payload) => {
                return options.savedValuesSyncAction(payload);
            },
        },
    };
};
