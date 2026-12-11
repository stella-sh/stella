import { app, BrowserWindow, shell, systemPreferences } from "../../host/platform/index.ts";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getDictationSoundEffectsEnabled, loadLocalPreferences, updateLocalPreferences, } from "@stella/node-shared/preferences/local-preferences";
import { runNativeHelper } from "../native-helper.js";
import { hasOpenRouterDictationKey, transcribeWithOpenRouter, } from "../services/dictation-openrouter.js";
import { applyShortcutRegistration, } from "./shortcut-registration.js";
import { OnDeviceDictation, SYSTEM_DICTATION_SETTINGS_URL, } from "../services/on-device-dictation.js";
import { LocalDictation } from "../services/local-dictation.js";
import { MicrophoneCapture } from "../../host/services/microphone-capture.ts";
import { fromWindow, notify, notifyFromWindow, subscribe } from "./define.js";
import { dictationCaptureAudio, dictationCaptureEvent, dictationToggle } from "./events.js";
/** @typedef {import("./define.js").Caller} Caller */
/** @typedef {import("@stella/contracts/desktop/desktop-types").OnDeviceDictationStatus} OnDeviceDictationStatus */
/** @typedef {import("@stella/contracts/desktop/desktop-types").OnDeviceTranscript} OnDeviceTranscript */
/** @typedef {import("@stella/contracts/desktop/desktop-types").ShortcutRegistrationResult} ShortcutRegistrationResult */
const DEFAULT_DICTATION_SHORTCUT = "Alt";
const DEFAULT_NON_MAC_DICTATION_SHORTCUT = "Control+M";
const LEGACY_DEFAULT_DICTATION_SHORTCUT = "Control+M";
const TAP_DICTATION_SHORTCUT = "Alt";
const DICTATION_SOUND_VOLUME_BY_SOUND = {
    startRecording: "0.2",
    stopRecording: "0.45",
    cancel: "0.35",
};
const DICTATION_START_SOUND_MUTE_DELAY_MS = 220;
const DICTATION_LIVE_MUTE_FALLBACK_MS = 1_500;
const SHORTCUT_CAPTURE_UNCLAIMED_MS = 6_000;
const ARMED_CAPTURE_UNCLAIMED_MS = 1_500;
const MIC_ENABLED_KEY = "stella-mic-enabled";
const PREFERRED_MIC_KEY = "stella-preferred-mic-id";
const DICTATION_SUPER_FAST_KEY = "stella-dictation-super-fast";
const DICTATION_BRIDGE_TIMEOUT_MS = 2_000;
const OUTPUT_MUTE_FILE = "dictation-output-mute.json";
const dictationBridgeIsSupported = () => process.platform === "darwin" || process.platform === "win32";
const isUsableWindow = (window) => Boolean(window && !window.isDestroyed());
const soundPath = (stellaAppDir, sound) => path.join(stellaAppDir, "packages", "desktop", "resources", "audio", `${sound}.mp3`);
const playDictationSound = (stellaAppDir, sound) => {
    if (process.platform !== "darwin")
        return;
    execFile("/usr/bin/afplay", ["-v", DICTATION_SOUND_VOLUME_BY_SOUND[sound], soundPath(stellaAppDir, sound)], (error) => {
        if (error) {
            console.debug("[dictation] sound failed:", error.message);
        }
    });
};
export const createDictationApi = (options) => {
    const { windowManager } = options;
    let currentShortcut = "";
    let mutedOutputVolume = null;
    let mutedOutputPreviousMuted = null;
    let outputMutePromise = null;
    let outputMuteActive = false;
    let outputMuteDelayTimer = null;
    const activeDictationSources = new Set();
    const uiState = (key) => options.getUiState?.(key) ?? null;
    const capture = new MicrophoneCapture(() => {
        if (uiState(MIC_ENABLED_KEY) === "false" ||
            uiState(PREFERRED_MIC_KEY) ||
            uiState(DICTATION_SUPER_FAST_KEY) === "true") {
            return false;
        }
        return systemPreferences.getMediaAccessStatus("microphone") === "granted";
    });
    let captureReady = false;
    let dictationActive = false;
    const outputMuteFile = () => {
        const stellaDataDir = options.getStellaDataDir();
        return stellaDataDir ? path.join(stellaDataDir, OUTPUT_MUTE_FILE) : null;
    };
    const saveOutputMute = (previousVolume, previousMuted) => {
        const file = outputMuteFile();
        if (!file)
            return;
        try {
            writeFileSync(`${file}.tmp`, JSON.stringify({ previousVolume, previousMuted }), "utf8");
            renameSync(`${file}.tmp`, file);
        }
        catch (error) {
            console.debug("[dictation] saving the output mute failed:", error.message);
        }
    };
    const clearOutputMute = () => {
        const file = outputMuteFile();
        if (file)
            rmSync(file, { force: true });
    };
    const runOutputRestore = (previousVolume, previousMuted) => {
        const args = ["restore-output", String(previousVolume)];
        if (typeof previousMuted === "boolean") {
            args.push(previousMuted ? "true" : "false");
        }
        return runNativeHelper("dictation_bridge", args, {
            timeout: DICTATION_BRIDGE_TIMEOUT_MS,
            maxBuffer: 64 * 1024,
            onError: (error) => {
                console.debug("[dictation] output restore failed:", error.message);
            },
        });
    };
    const restoreOutputLeftMuted = () => {
        const file = outputMuteFile();
        if (!file || !dictationBridgeIsSupported())
            return;
        let saved;
        try {
            saved = JSON.parse(readFileSync(file, "utf8"));
        }
        catch {
            return;
        }
        if (typeof saved?.previousVolume !== "number") {
            clearOutputMute();
            return;
        }
        console.warn("[dictation] restoring the output volume a previous session left muted");
        void runOutputRestore(saved.previousVolume, saved.previousMuted)
            .then((raw) => {
            if (raw !== null && raw !== undefined)
                clearOutputMute();
        })
            .catch((error) => {
            console.debug("[dictation] output restore failed:", error);
        });
    };
    const areDictationSoundsEnabled = () => {
        const stellaDataDir = options.getStellaDataDir();
        return stellaDataDir ? getDictationSoundEffectsEnabled(stellaDataDir) : true;
    };
    let lastDictationSound = { sound: "", at: 0 };
    const playEnabledDictationSound = (sound) => {
        if (!areDictationSoundsEnabled())
            return;
        const now = Date.now();
        if (lastDictationSound.sound === sound && now - lastDictationSound.at < 400)
            return;
        lastDictationSound = { sound, at: now };
        playDictationSound(options.stellaAppDir, sound);
    };
    const muteOutputForDictation = () => {
        if (!dictationBridgeIsSupported())
            return;
        if (outputMuteDelayTimer) {
            clearTimeout(outputMuteDelayTimer);
            outputMuteDelayTimer = null;
        }
        if (mutedOutputVolume !== null) {
            outputMuteActive = true;
            return;
        }
        outputMuteActive = true;
        if (outputMutePromise)
            return;
        outputMutePromise = runNativeHelper("dictation_bridge", ["mute-output"], {
            timeout: DICTATION_BRIDGE_TIMEOUT_MS,
            maxBuffer: 64 * 1024,
            onError: (error) => {
                console.debug("[dictation] output mute failed:", error.message);
            },
        })
            .then((raw) => {
            if (!raw)
                return;
            const result = JSON.parse(raw);
            if (result.ok === true && typeof result.previousVolume === "number") {
                mutedOutputVolume = result.previousVolume;
                mutedOutputPreviousMuted =
                    typeof result.previousMuted === "boolean"
                        ? result.previousMuted
                        : null;
                saveOutputMute(mutedOutputVolume, mutedOutputPreviousMuted);
                if (!outputMuteActive) {
                    restoreOutputAfterDictation();
                }
            }
        })
            .catch((error) => {
            console.debug("[dictation] output mute failed:", error);
        })
            .finally(() => {
            outputMutePromise = null;
        });
    };
    const muteOutputForDictationAfter = (delayMs) => {
        if (!dictationBridgeIsSupported())
            return;
        outputMuteActive = true;
        if (mutedOutputVolume !== null || outputMutePromise)
            return;
        if (outputMuteDelayTimer) {
            clearTimeout(outputMuteDelayTimer);
        }
        outputMuteDelayTimer = setTimeout(() => {
            outputMuteDelayTimer = null;
            if (!outputMuteActive)
                return;
            muteOutputForDictation();
        }, delayMs);
    };
    const restoreOutputAfterDictation = () => {
        if (!dictationBridgeIsSupported())
            return;
        if (outputMuteDelayTimer) {
            clearTimeout(outputMuteDelayTimer);
            outputMuteDelayTimer = null;
        }
        outputMuteActive = false;
        const previousVolume = mutedOutputVolume;
        const previousMuted = mutedOutputPreviousMuted;
        mutedOutputVolume = null;
        mutedOutputPreviousMuted = null;
        if (typeof previousVolume !== "number")
            return;
        runOutputRestore(previousVolume, previousMuted)
            .then((raw) => {
            if (raw !== null && raw !== undefined)
                clearOutputMute();
        })
            .catch((error) => {
            console.debug("[dictation] output restore failed:", error);
        });
    };
    const setDictationSourceActive = (source, active) => {
        const previous = dictationActive;
        if (active) {
            activeDictationSources.add(source);
        }
        else {
            activeDictationSources.delete(source);
        }
        dictationActive = activeDictationSources.size > 0;
        if (dictationActive !== previous) {
            if (dictationActive) {
                muteOutputForDictationAfter(DICTATION_LIVE_MUTE_FALLBACK_MS);
            }
            else {
                restoreOutputAfterDictation();
            }
            options.onDictationActiveChanged?.(dictationActive);
        }
    };
    const isRendererRecording = (window) => isUsableWindow(window) &&
        activeDictationSources.has(`renderer:${window.webContents.id}`);
    const pickFocusedStellaWindow = () => {
        const focused = BrowserWindow.getFocusedWindow();
        if (!isUsableWindow(focused))
            return null;
        if (focused === windowManager.getFullWindow())
            return focused;
        return null;
    };
    const toggleDictation = (/** @type {{ handsFree?: boolean }} */ request = {}) => {
        const handsFree = request.handsFree === true;
        const target = pickFocusedStellaWindow();
        const startId = randomUUID();
        /** @type {import("@stella/contracts/desktop/desktop-types").DictationToggle} */
        const payload = handsFree ? { startId, action: "start", handsFree: true } : { startId };
        const openOrPlayStop = (window) => {
            if (isRendererRecording(window)) {
                if (!handsFree)
                    playEnabledDictationSound("stopRecording");
            }
            else if (captureReady)
                capture.open(startId, SHORTCUT_CAPTURE_UNCLAIMED_MS);
        };
        if (target) {
            if (handsFree && isRendererRecording(target))
                return;
            openOrPlayStop(target);
            dictationToggle.send(target.webContents, payload);
            return;
        }
        const companion = options.getCompanionController();
        if (!companion)
            return;
        openOrPlayStop(companion.getPanelWindow());
        void companion
            .show({ focus: true })
            .then((shown) => {
            if (!shown) {
                capture.discard(startId);
                return;
            }
            companion.sendToPanel(dictationToggle, {
                ...payload,
                source: "companion",
            });
        })
            .catch((error) => {
            capture.discard(startId);
            console.warn("[dictation] companion summon failed:", error);
        });
    };
    /** @returns {import("@stella/contracts/desktop/desktop-types").ShortcutRegistrationResult} */
    const applyDictationShortcutRegistration = (requestedShortcut) => {
        if (currentShortcut && currentShortcut !== TAP_DICTATION_SHORTCUT) {
            applyShortcutRegistration({
                label: "Dictation",
                displayLabelKey: "desktop.shortcuts.dictation",
                requestedShortcut: "",
                currentShortcut,
                callback: toggleDictation,
                onActiveShortcutChange: (shortcut) => {
                    currentShortcut = shortcut;
                },
            });
        }
        if (requestedShortcut === TAP_DICTATION_SHORTCUT) {
            currentShortcut = requestedShortcut;
            return {
                ok: true,
                requestedShortcut,
                activeShortcut: requestedShortcut,
            };
        }
        return applyShortcutRegistration({
            label: "Dictation",
            displayLabelKey: "desktop.shortcuts.dictation",
            requestedShortcut,
            currentShortcut: currentShortcut === TAP_DICTATION_SHORTCUT ? "" : currentShortcut,
            callback: toggleDictation,
            onActiveShortcutChange: (shortcut) => {
                currentShortcut = shortcut;
            },
        });
    };
    const loadConfiguredShortcut = () => {
        const platformDefault = process.platform === "darwin"
            ? DEFAULT_DICTATION_SHORTCUT
            : DEFAULT_NON_MAC_DICTATION_SHORTCUT;
        const stellaDataDir = options.getStellaDataDir();
        if (!stellaDataDir)
            return platformDefault;
        const shortcut = loadLocalPreferences(stellaDataDir).dictationShortcut;
        if (process.platform !== "darwin" && shortcut === TAP_DICTATION_SHORTCUT) {
            return DEFAULT_NON_MAC_DICTATION_SHORTCUT;
        }
        return shortcut === LEGACY_DEFAULT_DICTATION_SHORTCUT
            ? platformDefault
            : shortcut;
    };
    const saveConfiguredShortcut = (shortcut) => {
        const stellaDataDir = options.getStellaDataDir();
        if (!stellaDataDir)
            return;
        updateLocalPreferences(stellaDataDir, { dictationShortcut: shortcut });
    };
    restoreOutputLeftMuted();
    const initial = applyDictationShortcutRegistration(loadConfiguredShortcut());
    if (!initial.ok) {
        console.warn("[dictation]", initial.error);
    }

    let openRouterTranscription = null;


    const onDevice = process.platform === "darwin" ? new OnDeviceDictation() : new LocalDictation();
    const watchedSenders = new Set();
    const watchSender = (sender) => {
        if (watchedSenders.has(sender.id))
            return;
        watchedSenders.add(sender.id);
        const id = sender.id;
        sender.once("destroyed", () => {
            watchedSenders.delete(id);
            onDevice.cancelOwnedBy(id);
        });
        sender.on("render-process-gone", () => onDevice.cancelOwnedBy(id));
        sender.on("did-start-navigation", (details) => {
            if (details.isMainFrame && !details.isSameDocument)
                onDevice.cancelOwnedBy(id);
        });
    };
    const stringList = (value) => Array.isArray(value) ? value.filter((item) => typeof item === "string").slice(0, 8) : [];




    app.on("browser-window-focus", () => onDevice.invalidate());
    app.once("will-quit", () => void onDevice.dispose());
    app.once("will-quit", () => capture.dispose());
    let captureOwner = null;
    const watchedCaptureSenders = new WeakSet();
    const watchCaptureSender = (sender) => {
        if (watchedCaptureSenders.has(sender))
            return;
        watchedCaptureSenders.add(sender);
        const senderId = sender.id;
        const discardOwned = () => {
            if (captureOwner?.senderId === senderId)
                capture.discard(captureOwner.captureId);
        };
        sender.once("destroyed", discardOwned);
        sender.on("render-process-gone", discardOwned);
        sender.on("did-start-navigation", (details) => {
            if (details.isMainFrame && !details.isSameDocument)
                discardOwned();
        });
    };



    const dictationSenders = new WeakSet();

    return {
        isEnabled: () => dictationBridgeIsSupported() &&
            process.platform === "darwin" &&
            currentShortcut === TAP_DICTATION_SHORTCUT,
        toggle: toggleDictation,
        isActive: () => dictationActive || Boolean(openRouterTranscription),
        dispose: async () => {
            if (onDevice instanceof LocalDictation)
                await onDevice.dispose();
        },
        prefetchModel: () => {
            if (onDevice instanceof LocalDictation)
                onDevice.prefetchModel();
        },
        api: {
            dictation: {
                /** @type {(payload: { requestId: string; wav: ArrayBuffer }) => { text: string } | Promise<{ text: string }>} */
                transcribeWithOpenRouter: async (payload) => {
                    const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
                    const wav = /** @type {unknown} */ (payload?.wav);
                    if (!requestId || (!(wav instanceof ArrayBuffer) && !(wav instanceof Uint8Array))) {
                        throw new Error("Dictation audio was empty.");
                    }
                    if (openRouterTranscription) {
                        throw new Error("Dictation is already transcribing a recording.");
                    }
                    const controller = new AbortController();
                    openRouterTranscription = { requestId, controller };
                    try {
                        return await transcribeWithOpenRouter(options.getStellaDataDir(), wav, controller.signal);
                    }
                    finally {
                        if (openRouterTranscription?.requestId === requestId)
                            openRouterTranscription = null;
                    }
                },
                openSystemDictationSettings: notify(
                    /** @type {() => unknown} */ (() => {
                        if (process.platform !== "darwin")
                            return;
                        onDevice.invalidate();
                        void shell.openExternal(SYSTEM_DICTATION_SETTINGS_URL);
                    }),
                ),
                onToggle: subscribe(dictationToggle),
                onCaptureAudio: subscribe(dictationCaptureAudio),
                onCaptureEvent: subscribe(dictationCaptureEvent),
                /** @type {(shortcut: string) => ShortcutRegistrationResult | Promise<ShortcutRegistrationResult>} */
                setShortcut: (shortcut) => {
                    const result = applyDictationShortcutRegistration(shortcut);
                    if (!result.ok) {
                        console.warn("[dictation]", result.error);
                    }
                    else {
                        saveConfiguredShortcut(result.activeShortcut);
                    }
                    return result;
                },
                /** @type {() => string | Promise<string>} */
                getShortcut: () => currentShortcut,
                /** @type {() => boolean | Promise<boolean>} */
                hasOpenRouterKey: () => {
                    return hasOpenRouterDictationKey(options.getStellaDataDir());
                },
                cancelOpenRouter: notify(
                    /** @type {(payload: { requestId: string }) => unknown} */ ((payload) => {
                        if (openRouterTranscription && openRouterTranscription.requestId === payload?.requestId) {
                            openRouterTranscription.controller.abort();
                            openRouterTranscription = null;
                        }
                    }),
                ),
                /** @type {(payload: { locales: string[] }) => OnDeviceDictationStatus | Promise<OnDeviceDictationStatus>} */
                onDeviceStatus: (payload) => onDevice.status(stringList(payload?.locales)),
                onDeviceStart: fromWindow(
                    /** @type {(caller: Caller, payload: { sessionId: string; locales: string[] }) => { ok: true } | Promise<{ ok: true }>} */ ((caller, payload) => {
                        const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
                        if (!sessionId)
                            throw new Error("Dictation session is missing.");
                        watchSender(caller.sender);
                        onDevice.start(caller.sender.id, sessionId, stringList(payload?.locales));
                        return { ok: /** @type {const} */ (true) };
                    }),
                ),
                onDeviceAudio: notifyFromWindow(
                    /** @type {(caller: Caller, payload: { sessionId: string; pcm: ArrayBuffer }) => unknown} */ ((caller, payload) => {
                        const pcm = /** @type {unknown} */ (payload?.pcm);
                        if (typeof payload?.sessionId !== "string" || !(pcm instanceof ArrayBuffer || pcm instanceof Uint8Array))
                            return;
                        onDevice.push(caller.sender.id, payload.sessionId, pcm);
                    }),
                ),
                onDeviceFinish: fromWindow(
                    /** @type {(caller: Caller, payload: { sessionId: string }) => OnDeviceTranscript | Promise<OnDeviceTranscript>} */ ((caller, payload) => onDevice.finish(caller.sender.id, String(payload?.sessionId ?? ""))),
                ),
                onDeviceCancel: notify(
                    /** @type {(payload: { sessionId: string }) => unknown} */ ((payload) => {
                        if (typeof payload?.sessionId === "string")
                            onDevice.cancel(payload.sessionId);
                    }),
                ),
                onDevicePeek: fromWindow(
                    /** @type {(caller: Caller, payload: { sessionId: string; pcm: ArrayBuffer }) => { text: string } | null | Promise<{ text: string } | null>} */ ((caller, payload) => {
                        const pcm = /** @type {unknown} */ (payload?.pcm);
                        if (typeof payload?.sessionId !== "string" || !(pcm instanceof ArrayBuffer || pcm instanceof Uint8Array))
                            return null;
                        return onDevice.peek(caller.sender.id, payload.sessionId, pcm);
                    }),
                ),
                /** @type {(payload: { wav: ArrayBuffer; locales: string[] }) => OnDeviceTranscript | Promise<OnDeviceTranscript>} */
                onDeviceTranscribeFile: (payload) => {
                    const wav = /** @type {unknown} */ (payload?.wav);
                    if (!(wav instanceof ArrayBuffer) && !(wav instanceof Uint8Array))
                        throw new Error("Dictation audio was empty.");
                    return onDevice.transcribeWav(wav, stringList(payload?.locales));
                },
                /** @type {(payload: { ready: boolean }) => { native: boolean } | Promise<{ native: boolean }>} */
                captureReady: (payload) => {
                    captureReady = payload?.ready === true;
                    return { native: captureReady && capture.prepare() };
                },
                captureWarm: notify(
                    /** @type {() => unknown} */ (() => {
                        if (captureReady)
                            capture.warm();
                    }),
                ),
                onDeviceWarm: notify(
                    /** @type {() => unknown} */ (() => {
                        if (onDevice instanceof LocalDictation)
                            onDevice.warm();
                    }),
                ),
                captureArm: notify(
                    /** @type {(payload: { captureId: string }) => unknown} */ ((payload) => {
                        if (typeof payload?.captureId === "string" && payload.captureId)
                            capture.open(payload.captureId, ARMED_CAPTURE_UNCLAIMED_MS);
                    }),
                ),
                captureOpen: fromWindow(
                    /** @type {(caller: Caller, payload: { captureId: string }) => { ok: boolean } | Promise<{ ok: boolean }>} */ ((caller, payload) => {
                        const captureId = typeof payload?.captureId === "string" ? payload.captureId : "";
                        if (!captureId || !capture.open(captureId, ARMED_CAPTURE_UNCLAIMED_MS))
                            return { ok: false };
                        const sender = caller.sender;
                        const ok = capture.claim(captureId, {
                            audio: (pcm) => dictationCaptureAudio.send(sender, { captureId, pcm }),
                            event: (message) => dictationCaptureEvent.send(sender, { captureId, ...message }),
                        });
                        if (ok) {
                            captureOwner = { senderId: sender.id, captureId };
                            watchCaptureSender(sender);
                        }
                        return { ok };
                    }),
                ),
                captureClose: notify(
                    /** @type {(payload: { captureId: string; discard?: boolean }) => unknown} */ ((payload) => {
                        if (typeof payload?.captureId !== "string")
                            return;
                        if (payload.discard === true)
                            capture.discard(payload.captureId);
                        else
                            capture.close(payload.captureId);
                    }),
                ),
                /** @type {() => boolean | Promise<boolean>} */
                getSoundEffectsEnabled: () => areDictationSoundsEnabled(),
                /** @type {(enabled: boolean) => { enabled: boolean } | Promise<{ enabled: boolean }>} */
                setSoundEffectsEnabled: (enabled) => {
                    const nextEnabled = enabled === true;
                    const stellaDataDir = options.getStellaDataDir();
                    if (stellaDataDir) {
                        updateLocalPreferences(stellaDataDir, { dictationSoundEffectsEnabled: nextEnabled });
                    }
                    return { enabled: nextEnabled };
                },
                activeChanged: notifyFromWindow(
                    /** @type {(caller: Caller, payload: { active: boolean }) => unknown} */ ((caller, payload) => {
                        const sender = caller.sender;
                        const source = `renderer:${sender.id}`;
                        setDictationSourceActive(source, payload?.active === true);
                        if (payload?.active === true && !dictationSenders.has(sender)) {
                            dictationSenders.add(sender);
                            sender.once("destroyed", () => setDictationSourceActive(source, false));
                        }
                    }),
                ),
                playSound: notify(
                    /** @type {(payload: { sound: "startRecording" | "stopRecording" | "cancel" }) => unknown} */ ((payload) => {
                        if (payload?.sound !== "startRecording" &&
                            payload?.sound !== "stopRecording" &&
                            payload?.sound !== "cancel") {
                            return;
                        }
                        playEnabledDictationSound(payload.sound);
                        if (payload.sound === "startRecording" && dictationActive)
                            muteOutputForDictationAfter(DICTATION_START_SOUND_MUTE_DELAY_MS);
                    }),
                ),
            },
        },
    };
};
