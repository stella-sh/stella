import { applyShortcutRegistration } from "./shortcut-registration.js";
import { getRealtimeVoicePreferences, loadLocalPreferences, resolveRealtimeVoiceId, updateLocalPreferences, } from "@stella/node-shared/preferences/local-preferences";
import { DEFAULT_OPENAI_REALTIME_VOICE, DEFAULT_XAI_REALTIME_VOICE, buildXaiRealtimeClientSecretRequest, } from "@stella/contracts/realtime-voice-catalog";
import { getLocalLlmCredential } from "@stella/node-shared/storage/llm-credentials";
import { getLocalLlmOAuthApiKey } from "@stella/node-shared/storage/llm-oauth-credentials";
import { resolveLlmOAuthApiKeyInRuntime } from "../services/runtime-app-services.js";
import { requireMatchingCloudConversationId, requireRequestedCloudConversationId, } from "../cloud-conversation-mode.js";
import { randomUUID } from "node:crypto";
import { isVoiceSessionFailure } from "@stella/contracts/voice-failure";
import { isStandInActive, standInRefusedMessage } from "@stella/contracts/stand-in";
import { notify, subscribe } from "./define.js";
import { displayUpdate, voiceOrchestratorActivity, voicePreferencesChanged, voiceRuntimeState, voiceSessionError, voiceSessionErrorState } from "./events.js";
/** @typedef {import("@stella/contracts/desktop/desktop-types").RealtimeVoiceSession} RealtimeVoiceSession */
/** @typedef {import("@stella/contracts/protocol/index").RuntimeVoiceOrchestratorConfig} RuntimeVoiceOrchestratorConfig */
/** @typedef {import("@stella/contracts/desktop/desktop-types").ShortcutRegistrationResult} ShortcutRegistrationResult */
/** @typedef {import("@stella/contracts/voice-failure").VoiceProviderSessionRefusal} VoiceProviderSessionRefusal */
/** @typedef {import("@stella/contracts").VoiceRuntimeSnapshot} VoiceRuntimeSnapshot */
/** @typedef {import("@stella/contracts/voice-failure").VoiceSessionFailure} VoiceSessionFailure */
/** @typedef {import("@stella/contracts/desktop/desktop-types").VoiceTranscriptPayload} VoiceTranscriptPayload */
const ACCOUNT_SETUP_STATUSES = new Set([401, 402, 403, 429]);
const voiceSetupRefusal = (message) => ({
    failure: { message, action: /** @type {const} */ ("settings") },
});
const standInVoiceRefusal = () => isStandInActive(process.env)
    ? /** @type {VoiceProviderSessionRefusal} */ ({ failure: { message: standInRefusedMessage("voice"), action: null } })
    : null;
const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-realtime-2.1";
const DEFAULT_XAI_REALTIME_MODEL = "grok-voice-think-fast-1.0";
/** @type {import("@stella/contracts").VoiceRuntimeSnapshot} */
const DEFAULT_RUNTIME_STATE = {
    sessionState: "idle",
    isConnected: false,
    isSpeaking: false,
    isUserSpeaking: false,
    micLevel: 0,
    outputLevel: 0,
};
export const createVoiceApi = (options) => {
    let currentVoiceRtcShortcut = "";
    let runtimeState = DEFAULT_RUNTIME_STATE;
    const ts = () => {
        const d = new Date();
        return `${d.toLocaleTimeString("en-US", { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
    };
    const emitVoiceOrchestratorActivity = (activity) => {
        voiceOrchestratorActivity.broadcast(options.windowManager.getAllWindows(), activity);
    };
    const emitVoiceDisplayPayload = (payload) => {
        displayUpdate.broadcast(options.windowManager.getAllWindows(), payload);
    };
    const asRecord = (value) => value && typeof value === "object" && !Array.isArray(value)
        ? value
        : null;
    const errorMessage = (value) => value instanceof Error ? value.message : String(value ?? "Unknown error");
    const requireCurrentVoiceConversation = (value) => requireMatchingCloudConversationId(value, options.uiState.conversationId);
    const resolveVoiceConversation = (remote, value) => remote
        ? requireRequestedCloudConversationId(value, options.getActiveCloudConversationCacheAuthority?.() ?? null)
        : requireCurrentVoiceConversation(value);
    const CLOUD_VOICE_APPEND_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
    const withTranscriptIdentity = (payload) => {
        const eventId = typeof payload?.eventId === "string" &&
            CLOUD_VOICE_APPEND_ID_PATTERN.test(payload.eventId.trim())
            ? payload.eventId.trim()
            : `voice:${randomUUID()}`;
        const timestamp = typeof payload?.timestamp === "number" &&
            Number.isFinite(payload.timestamp) &&
            payload.timestamp >= 0
            ? payload.timestamp
            : Date.now();
        return { ...payload, eventId, timestamp };
    };
    const htmlDisplayPayloadFromVoiceTool = (payload, result) => {
        if (payload.name !== "html" || result.error)
            return null;
        const details = asRecord(result.details);
        const filePath = typeof details?.filePath === "string" && details.filePath.trim()
            ? details.filePath.trim()
            : "";
        if (!filePath)
            return null;
        return {
            kind: "canvas-html",
            filePath,
            ...(typeof details?.title === "string" && details.title.trim()
                ? { title: details.title.trim() }
                : {}),
            ...(typeof details?.slug === "string" && details.slug.trim()
                ? { slug: details.slug.trim() }
                : {}),
            ...(typeof details?.createdAt === "number" &&
                Number.isFinite(details.createdAt)
                ? { createdAt: details.createdAt }
                : {}),
        };
    };
    const broadcastRuntimeState = () => {
        voiceRuntimeState.broadcast(options.windowManager.getAllWindows(), runtimeState);
    };
    const emitVoiceSessionErrorToast = (failure) => {
        if (!isVoiceSessionFailure(failure) || !failure.message.trim())
            return;
        const target = options.windowManager.getFullWindow();
        if (target && !target.isDestroyed()) {
            voiceSessionError.send(target.webContents, {
                message: failure.message.trim(),
                action: failure.action,
            });
        }
    };

    let lastVoiceSessionError = "";

    const toggleVoiceRtc = () => {
        if (!options.getAppReady())
            return;
        options.toggleRealtimeVoice();
    };

    const loadConfiguredShortcut = () => {
        return loadLocalPreferences(options.stellaAppDir).voiceRtcShortcut;
    };
    const saveConfiguredShortcut = (shortcut) => {
        updateLocalPreferences(options.stellaAppDir, { voiceRtcShortcut: shortcut });
    };
    const initialVoiceRtcShortcut = applyShortcutRegistration({
        label: "Voice realtime",
        requestedShortcut: loadConfiguredShortcut(),
        currentShortcut: currentVoiceRtcShortcut,
        callback: toggleVoiceRtc,
    });
    currentVoiceRtcShortcut = initialVoiceRtcShortcut.activeShortcut;
    if (!initialVoiceRtcShortcut.ok) {
        console.warn("[voice]", initialVoiceRtcShortcut.error);
    }



    const voiceConfig = async (remote, payload) => {
        const conversationId = resolveVoiceConversation(remote, payload?.conversationId);
        const stellaHostRunner = options.getStellaHostRunner();
        if (!stellaHostRunner) {
            throw new Error("Stella runtime not initialized");
        }
        return await stellaHostRunner.getVoiceOrchestratorConfig({
            ...payload,
            conversationId,
        });
    };

    const executeVoiceTool = async (remote, payload) => {
        const conversationId = resolveVoiceConversation(remote, payload?.conversationId);
        const currentPayload = { ...payload, conversationId };
        const stellaHostRunner = options.getStellaHostRunner();
        if (!stellaHostRunner) {
            throw new Error("Stella runtime not initialized");
        }
        const result = await stellaHostRunner.executeVoiceTool(currentPayload);
        const displayPayload = htmlDisplayPayloadFromVoiceTool(currentPayload, result);
        if (displayPayload) {
            emitVoiceDisplayPayload(displayPayload);
        }
        return result;
    };

    return {
        configForRequest: (payload) => voiceConfig(true, payload),
        executeToolForRequest: (payload) => executeVoiceTool(true, payload),
        api: {
            voice: {
                onOrchestratorActivity: subscribe(voiceOrchestratorActivity),
                onPreferencesChanged: subscribe(voicePreferencesChanged),
                onRuntimeState: subscribe(voiceRuntimeState),
                onSessionError: subscribe(voiceSessionError),
                onSessionErrorState: subscribe(voiceSessionErrorState),
                reportSessionError: notify(
                    /** @type {(failure: VoiceSessionFailure) => unknown} */ ((failure) => {
                        emitVoiceSessionErrorToast(failure);
                    }),
                ),
                reportSessionErrorState: notify(
                    /** @type {(message: string) => unknown} */ ((message) => {
                        lastVoiceSessionError = typeof message === "string" ? message.trim() : "";
                        voiceSessionErrorState.broadcast(options.windowManager.getAllWindows(), lastVoiceSessionError);
                    }),
                ),
                /** @type {() => string | Promise<string>} */
                getSessionErrorState: () => lastVoiceSessionError,
                toggleRtc: notify(
                    /** @type {() => unknown} */ (() => {
                        toggleVoiceRtc();
                    }),
                ),
                /** @type {(shortcut: string) => ShortcutRegistrationResult | Promise<ShortcutRegistrationResult>} */
                setRtcShortcut: (shortcut) => {
                    const result = applyShortcutRegistration({
                        label: "Voice realtime",
                        requestedShortcut: shortcut,
                        currentShortcut: currentVoiceRtcShortcut,
                        callback: toggleVoiceRtc,
                    });
                    currentVoiceRtcShortcut = result.activeShortcut;
                    if (!result.ok) {
                        console.warn("[voice]", result.error);
                    }
                    else {
                        saveConfiguredShortcut(result.activeShortcut);
                    }
                    return result;
                },
                /** @type {() => string | Promise<string>} */
                getRtcShortcut: () => currentVoiceRtcShortcut,
                /** @type {(payload: { instructions?: string }) => | Extract<RealtimeVoiceSession, { provider: "openai" }> | VoiceProviderSessionRefusal | Promise<| Extract<RealtimeVoiceSession, { provider: "openai" }> | VoiceProviderSessionRefusal>} */
                createOpenAISession: async (payload) => {
                    const standIn = standInVoiceRefusal();
                    if (standIn)
                        return standIn;
                    const preferences = getRealtimeVoicePreferences(options.stellaAppDir);
                    if (preferences.provider !== "openai") {
                        throw new Error("OpenAI is not selected for voice.");
                    }
                    const apiKey = getLocalLlmCredential(options.stellaAppDir, "openai")?.trim() ||
                        (await getLocalLlmOAuthApiKey(options.stellaAppDir, "openai", {
                            resolve: resolveLlmOAuthApiKeyInRuntime,
                        }))?.trim();
                    if (!apiKey) {
                        return voiceSetupRefusal("Add an OpenAI key in Models to use it for voice.");
                    }
                    const model = preferences.model?.startsWith("openai/")
                        ? preferences.model.slice("openai/".length)
                        : preferences.model || DEFAULT_OPENAI_REALTIME_MODEL;
                    const voice = resolveRealtimeVoiceId(preferences, "openai", DEFAULT_OPENAI_REALTIME_VOICE);
                    const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${apiKey}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            session: {
                                type: "realtime",
                                model,
                                instructions: typeof payload?.instructions === "string"
                                    ? payload.instructions
                                    : undefined,
                                audio: {
                                    output: {
                                        voice,
                                    },
                                },
                            },
                        }),
                    });
                    if (!response.ok) {
                        const message = `Failed to create OpenAI voice session: ${response.status} ${await response.text()}`;
                        if (ACCOUNT_SETUP_STATUSES.has(response.status))
                            return voiceSetupRefusal(message);
                        throw new Error(message);
                    }
                    const data = (await response.json());
                    const clientSecret = typeof data.value === "string"
                        ? data.value
                        : typeof data.client_secret?.value === "string"
                            ? data.client_secret.value
                            : null;
                    if (!clientSecret) {
                        throw new Error("OpenAI voice session response did not include a client secret.");
                    }
                    return {
                        provider: /** @type {const} */ ("openai"),
                        clientSecret,
                        model: typeof data.session?.model === "string" ? data.session.model : model,
                        voice,
                        expiresAt: typeof data.expires_at === "number"
                            ? data.expires_at
                            : typeof data.client_secret?.expires_at === "number"
                                ? data.client_secret.expires_at
                                : undefined,
                        sessionId: typeof data.session?.id === "string" ? data.session.id : undefined,
                    };
                },
                /** @type {(_payload: { instructions?: string }) => | Extract<RealtimeVoiceSession, { provider: "xai" }> | VoiceProviderSessionRefusal | Promise<| Extract<RealtimeVoiceSession, { provider: "xai" }> | VoiceProviderSessionRefusal>} */
                createXaiSession: async (_payload) => {
                    const standIn = standInVoiceRefusal();
                    if (standIn)
                        return standIn;
                    const preferences = getRealtimeVoicePreferences(options.stellaAppDir);
                    if (preferences.provider !== "xai") {
                        throw new Error("xAI is not selected for voice.");
                    }
                    const apiKey = getLocalLlmCredential(options.stellaAppDir, "xai")?.trim() ||
                        (await getLocalLlmOAuthApiKey(options.stellaAppDir, "xai", {
                            resolve: resolveLlmOAuthApiKeyInRuntime,
                        }))?.trim();
                    if (!apiKey) {
                        return voiceSetupRefusal("Add an xAI key in Models to use it for voice.");
                    }
                    const model = preferences.model?.startsWith("xai/")
                        ? preferences.model.slice("xai/".length)
                        : preferences.model || DEFAULT_XAI_REALTIME_MODEL;
                    const voice = resolveRealtimeVoiceId(preferences, "xai", DEFAULT_XAI_REALTIME_VOICE);
                    // The browser WebSocket cannot attach an Authorization header, so it
                    // must use an ephemeral token. Voice/instructions/tools are configured
                    // after connection via session.update; xAI rejects them on this
                    // client-secret endpoint.
                    let clientSecret = null;
                    let expiresAt;
                    const response = await fetch("https://api.x.ai/v1/realtime/client_secrets", {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${apiKey}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify(buildXaiRealtimeClientSecretRequest()),
                    });
                    if (!response.ok) {
                        const message = `Failed to create xAI voice session: ${response.status} ${await response.text()}`;
                        if (ACCOUNT_SETUP_STATUSES.has(response.status))
                            return voiceSetupRefusal(message);
                        throw new Error(message);
                    }
                    const data = (await response.json());
                    if (typeof data.value === "string") {
                        clientSecret = data.value;
                    }
                    else if (typeof data.client_secret?.value === "string") {
                        clientSecret = data.client_secret.value;
                    }
                    if (typeof data.expires_at === "number") {
                        expiresAt = data.expires_at;
                    }
                    else if (typeof data.client_secret?.expires_at === "number") {
                        expiresAt = data.client_secret.expires_at;
                    }
                    if (!clientSecret) {
                        throw new Error("xAI voice session response did not include a client secret.");
                    }
                    return {
                        provider: /** @type {const} */ ("xai"),
                        clientSecret,
                        model,
                        voice,
                        expiresAt,
                    };
                },
                persistTranscript: notify(
                    /** @type {(payload: VoiceTranscriptPayload) => unknown} */ ((payload) => {
                        let conversationId;
                        try {
                            conversationId = resolveVoiceConversation(false, payload?.conversationId);
                        }
                        catch (error) {
                            console.warn("[voice] Rejected stale transcript:", errorMessage(error));
                            return;
                        }
                        const currentPayload = withTranscriptIdentity({ ...payload, conversationId });
                        console.log(`[${ts()}] [Voice RTC] ${currentPayload.role.toUpperCase()}: ${currentPayload.text}`);
                        const stellaHostRunner = options.getStellaHostRunner();
                        if (!stellaHostRunner) {
                            return;
                        }
                        stellaHostRunner.persistVoiceTranscript(currentPayload).catch((err) => {
                            console.debug("[voice] transcript persistence failed (best-effort):", err.message);
                        });
                    }),
                ),
                /** @type {(payload: { requestId: string; conversationId: string; message: string; }) => string | Promise<string>} */
                orchestratorChat: async (payload) => {
                    if (!options.uiState.isVoiceRtcActive) {
                        throw new Error("Voice mode is no longer active.");
                    }
                    const conversationId = requireCurrentVoiceConversation(payload?.conversationId);
                    const requestId = typeof payload?.requestId === "string" && payload.requestId.trim()
                        ? payload.requestId.trim()
                        : `voice:${randomUUID()}`;
                    console.log(`[${ts()}] [Voice] orchestratorChat request:`, payload.message);
                    const stellaHostRunner = options.getStellaHostRunner();
                    if (!stellaHostRunner) {
                        throw new Error("Stella runtime not initialized");
                    }
                    return await stellaHostRunner.handleVoiceChat({ ...payload, requestId, conversationId }, {
                        onStatus: (event) => {
                            emitVoiceOrchestratorActivity({
                                requestId,
                                kind: "status",
                                statusText: event?.statusText ?? event?.text,
                            });
                        },
                        onToolStart: (event) => {
                            emitVoiceOrchestratorActivity({
                                requestId,
                                kind: "tool-start",
                                toolName: event?.toolName,
                                toolCallId: event?.toolCallId,
                            });
                        },
                        onToolEnd: (event) => {
                            emitVoiceOrchestratorActivity({
                                requestId,
                                kind: "tool-end",
                                toolName: event?.toolName,
                                toolCallId: event?.toolCallId,
                                isError: Boolean(event?.error),
                            });
                        },
                        onRunFinished: (event) => {
                            if (event.outcome === "error") {
                                console.error(`[${ts()}] [Voice] orchestratorChat error:`, event.error ?? event.reason);
                            }
                        },
                    });
                },
                /** @type {(payload: { conversationId: string }) => RuntimeVoiceOrchestratorConfig | Promise<RuntimeVoiceOrchestratorConfig>} */
                getOrchestratorConfig: async (payload) => await voiceConfig(false, payload),
                /** @type {() => VoiceRuntimeSnapshot | Promise<VoiceRuntimeSnapshot>} */
                getRuntimeState: () => runtimeState,
                pushRuntimeState: notify(
                    /** @type {(nextState: VoiceRuntimeSnapshot) => unknown} */ ((nextState) => {
                        runtimeState = {
                            sessionState: nextState?.sessionState ?? /** @type {const} */ ("idle"),
                            isConnected: Boolean(nextState?.isConnected),
                            isSpeaking: Boolean(nextState?.isSpeaking),
                            isUserSpeaking: Boolean(nextState?.isUserSpeaking),
                            micLevel: Number.isFinite(nextState?.micLevel)
                                ? Math.max(0, Number(nextState.micLevel))
                                : 0,
                            outputLevel: Number.isFinite(nextState?.outputLevel)
                                ? Math.max(0, Number(nextState.outputLevel))
                                : 0,
                        };
                        broadcastRuntimeState();
                    }),
                ),
            },
        },
    };
};
