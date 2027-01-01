import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { DictationToggle } from "@stella/contracts/desktop/desktop-types";
import {
  armBrowserMicrophone,
  disarmBrowserMicrophone,
  ensureDictationSuperFastWarm,
  DictationSession,
  isDictationSuperFastEnabled,
  warmDictationAudio,
  type DictationSessionState,
} from "@/features/dictation/services/dictation-session";
import {
  cachedDictationRoute,
  prewarmDictation,
  resolveDictationRoute,
  type DictationRoute,
} from "@/features/dictation/services/dictation-transcriber";
import {
  armNativeMicrophone,
  discardNativeCapture,
  nativeMicrophoneReady,
  reportDictationReady,
} from "@/features/dictation/services/native-microphone";
import { prewarmDictationSocket } from "@/features/dictation/services/dictation-stream";
import { dictationLocales, warmOnDeviceDictation } from "@/features/dictation/services/on-device-dictation";
import type { SpokenEstimate } from "@stella/contracts/dictation-estimate";
import {
  joinTranscriptOntoBase,
  type VoiceSendTarget,
} from "@/features/dictation/services/voice-sends";
import { HandsFreeEnd, handsFreeTarget } from "@/features/dictation/services/hands-free-dictation";
import { handsFreeMessage } from "@stella/contracts/dictation-hands-free";
import {
  DICTATION_KEY_SAVED_EVENT,
  requestDictationKey,
} from "@/chat/DictationKeyDialog";
import { isMicrophoneEnabled } from "@/features/voice/services/shared-microphone";
import { showToast } from "@/kit";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { dismissComposerNotice, presentComposerNotice } from "@/features/chat/composer-notice-store";
import { useDraftOwnerLeft } from "@/global/auth/hooks/use-draft-owner-left";
import { useT } from "@/shared/i18n";

export const DICTATION_TOGGLE_EVENT = "stella:dictation-toggle";
const DICTATION_RETRY_NOTICE_ID = "dictation-retry";

type DictationSurface = {
  isActive: () => boolean;
  canStart: () => boolean;
  hasFocus: () => boolean;
  toggle: (startId: string, request?: { handsFree?: boolean }) => void;
};

type DictationApi = NonNullable<Window["desktop"]>["dictation"];

export const DEFAULT_DICTATION_SCOPE = "window";

const dictationApiOf = (ref: RefObject<DictationApi | undefined>) =>
  ref.current ?? window.desktop?.dictation;

export type DictationToggleEventDetail = DictationToggle & { scope?: string };

const surfaces = new Map<string, Set<DictationSurface>>();
let surfaceCount = 0;

const surfaceForShortcut = (scope: string): DictationSurface | undefined => {
  const all = [...(surfaces.get(scope) ?? [])];
  const active = all.find((surface) => surface.isActive());
  if (active) return active;
  const usable = all.filter((surface) => surface.canStart());
  return usable.find((surface) => surface.hasFocus()) ?? usable.at(-1);
};

const onToggleEvent = (event: Event): void => {
  const detail = (event as CustomEvent<DictationToggleEventDetail | undefined>).detail;
  const startId = detail?.startId ?? crypto.randomUUID();
  const surface = surfaceForShortcut(detail?.scope ?? DEFAULT_DICTATION_SCOPE);
  if (surface) surface.toggle(startId, { handsFree: detail?.handsFree === true });
  else discardNativeCapture(startId);
};

const registerSurface = (scope: string, surface: DictationSurface): (() => void) => {
  if (surfaceCount === 0) window.addEventListener(DICTATION_TOGGLE_EVENT, onToggleEvent);
  surfaceCount += 1;
  let set = surfaces.get(scope);
  if (!set) surfaces.set(scope, (set = new Set()));
  set.add(surface);
  return () => {
    set.delete(surface);
    if (set.size === 0 && surfaces.get(scope) === set) surfaces.delete(scope);
    surfaceCount -= 1;
    if (surfaceCount === 0) window.removeEventListener(DICTATION_TOGGLE_EVENT, onToggleEvent);
  };
};

type Setter<T> = (next: T | ((prev: T) => T)) => void;

interface UseDictationOptions {
  setMessage: Setter<string>;
  disabled?: boolean;
  onError?: (error: string) => void;
  onTranscriptCommitted?: () => void;
  onCommit?: () => void;
  onSendVoice?: (spoken: SpokenEstimate) => VoiceSendTarget | null;
  commitOnShortcutStop?: boolean;
  surfaceRef?: RefObject<HTMLElement | null>;
  scope?: string;
  api?: DictationApi;
}

// An edit before the live suffix need not interrupt recognition. Keep that
// suffix replaceable, including for the final and a sent voice bubble. Edits
// to or after it instead claim the whole field, even a deletion to empty.
export function useDictationInput(dictation: UseDictationResult, value: string, onEdit: (text: string) => void) {
  const { partial, takePartial } = dictation;
  const onInput = useCallback((next: string) => {
    if (next === value) return;
    if (next.endsWith(partial) && !next.startsWith(value)) {
      const base = next.slice(0, -partial.length);
      if (joinTranscriptOntoBase(base, partial) === next) {
        onEdit(base);
        return;
      }
    }
    takePartial();
    onEdit(next);
  }, [onEdit, partial, takePartial, value]);
  return partial ? onInput : onEdit;
}

interface UseDictationResult {
  setup: { size: number; language?: string; finish: (ready: boolean) => void } | null;
  partial: string;
  takePartial: () => void;
  prewarm: (intent?: { microphone?: boolean }) => void;
  arm: (event: { button: number }) => void;
  isRecording: boolean;
  isRecordingVisible: boolean;
  isTranscribing: boolean;
  isSendPending: boolean;
  showControls: boolean;
  state: DictationSessionState;
  toggle: () => void;
  cancel: () => void;
  commitAndSend: () => void;
  readLevel: () => number;
  elapsedMs: number;
  error: string | null;
}

export const useDictation = ({
  setMessage,
  disabled = false,
  onError,
  onTranscriptCommitted,
  onCommit,
  onSendVoice,
  commitOnShortcutStop = false,
  surfaceRef,
  scope = DEFAULT_DICTATION_SCOPE,
  api,
}: UseDictationOptions): UseDictationResult => {
  const t = useT();
  const [state, setState] = useState<DictationSessionState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetup] = useState<UseDictationResult["setup"]>(null);
  const [partial, setPartial] = useState("");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [showControls, setShowControls] = useState(false);
  const [showRecordingBar, setShowRecordingBar] = useState(false);

  const sessionRef = useRef<DictationSession | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  const setMessageRef = useRef(setMessage);
  const onErrorRef = useRef(onError);
  const onTranscriptCommittedRef = useRef(onTranscriptCommitted);
  const onCommitRef = useRef(onCommit);
  const onSendVoiceRef = useRef(onSendVoice);
  onSendVoiceRef.current = onSendVoice;
  const handedOffRef = useRef(new WeakSet<DictationSession>());
  const handsFreeRef = useRef(new WeakMap<DictationSession, HandsFreeEnd>());
  const commitAndSendRef = useRef<() => void>(() => undefined);
  const commitOnShortcutStopRef = useRef(commitOnShortcutStop);
  const stateRef = useRef<DictationSessionState>("idle");
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const sendAfterCommitRef = useRef(false);
  const [sendPending, setSendPending] = useState(false);
  const warmedRef = useRef(false);
  const awaitingKeyRef = useRef(false);
  const startHandsFreeRef = useRef(false);
  const pendingStartRef = useRef<{ stopRequested: boolean } | null>(null);
  const armedRef = useRef<string | null>(null);

  setMessageRef.current = setMessage;
  onErrorRef.current = onError;
  onTranscriptCommittedRef.current = onTranscriptCommitted;
  onCommitRef.current = onCommit;
  commitOnShortcutStopRef.current = commitOnShortcutStop;

  const fireCommitIfPending = useCallback(() => {
    if (!sendAfterCommitRef.current) return;
    sendAfterCommitRef.current = false;
    setSendPending(false);
    onCommitRef.current?.();
  }, []);

  stateRef.current = state;

  useEffect(() => {
    if (disabled) return;
    prewarmDictation();
    window.addEventListener("focus", prewarmDictation);
    return () => window.removeEventListener("focus", prewarmDictation);
  }, [disabled]);

  useEffect(() => {
    if (state !== "listening") return;
    const startedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const elapsed = performance.now() - startedAt;
      const wholeSec = Math.floor(elapsed / 1000);
      setElapsedMs((prev) => (prev === wholeSec * 1000 ? prev : wholeSec * 1000));
      const nextTickMs = Math.max(50, (wholeSec + 1) * 1000 - elapsed);
      timer = setTimeout(schedule, nextTickMs);
    };
    timer = setTimeout(schedule, 1000);
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [state]);

  const takePartial = useCallback(() => {
    setPartial("");
    sessionRef.current?.continueAfterEdit();
  }, []);

  const stop = useCallback(async () => {
    if (pendingStartRef.current) pendingStartRef.current.stopRequested = true;
    const session = sessionRef.current;
    if (!session) return;
    try {
      await session.stop();
    } catch (err) {
      console.debug("[dictation] stop failed:", (err as Error).message);
    }
  }, []);

  const cancel = useCallback(() => {
    sendAfterCommitRef.current = false;
    setSendPending(false);
    if (pendingStartRef.current) pendingStartRef.current.stopRequested = true;
    const session = sessionRef.current;
    if (!session) return;
    handsFreeRef.current.get(session)?.stop();
    setShowControls(false);
    setShowRecordingBar(false);
    void session.cancel().catch((err: Error) => {
      console.debug("[dictation] cancel failed:", err.message);
    });
  }, []);

  // What was said for the last account's message box arrives in nobody's.
  const ownersLeftRef = useRef(0);
  useDraftOwnerLeft(() => {
    ownersLeftRef.current += 1;
    dismissComposerNotice(DICTATION_RETRY_NOTICE_ID);
    cancel();
  });

  useEffect(() => {
    if (state !== "transcribing") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancel, state]);

  const showNeedsKey = useCallback(() => {
    if (requestDictationKey()) {
      awaitingKeyRef.current = true;
      return;
    }
    const message = t("features.dictation.keyDialog.openStella");
    setError(message);
    onErrorRef.current?.(message);
    showToast({ title: t("features.dictation.keyDialog.title"), description: message });
  }, [t]);

  const offerRetry = useCallback(
    (retry: () => Promise<string>, handsFree: boolean) => {
      presentComposerNotice({
        id: DICTATION_RETRY_NOTICE_ID,
        conversationId: null,
        kind: "provider",
        title: t("features.dictation.failedTitle"),
        description: t("features.dictation.failedBody"),
        action: {
          label: t("features.dictation.voiceBubble.retry"),
          onClick: () => {
            const ownersLeft = ownersLeftRef.current;
            void retry().then(
              (transcript) => {
                if (ownersLeftRef.current !== ownersLeft) return;
                const text = handsFree ? handsFreeMessage(transcript) : transcript.trim();
                if (!text) return;
                setMessageRef.current((current) => joinTranscriptOntoBase(current, text));
                onTranscriptCommittedRef.current?.();
              },
              (err: Error) => {
                console.warn("[dictation] retry failed:", err.message);
                if (ownersLeftRef.current === ownersLeft) offerRetry(retry, handsFree);
              },
            );
          },
        },
      });
    },
    [t],
  );

  const start = useCallback(
    async (source: "button" | "shortcut", captureId: string, options: { handsFree?: boolean } = {}) => {
      if (sessionRef.current || pendingStartRef.current || disabled) {
        discardNativeCapture(captureId);
        return;
      }
      const cached = cachedDictationRoute();
      let route: Promise<DictationRoute>;
      if (cached === "needs-key") {
        const pending = { stopRequested: false };
        pendingStartRef.current = pending;
        setState("starting");
        dictationApiOf(apiRef)?.activeChanged({ active: true });
        const resolved = await resolveDictationRoute().catch(() => "needs-key" as const);
        pendingStartRef.current = null;
        if (pending.stopRequested || resolved === "needs-key") {
          discardNativeCapture(captureId);
          setState("idle");
          dictationApiOf(apiRef)?.activeChanged({ active: false });
          fireCommitIfPending();
          if (!pending.stopRequested) showNeedsKey();
          return;
        }
        route = Promise.resolve(resolved);
      } else {
        route = cached ? Promise.resolve(cached) : resolveDictationRoute();
      }
      if (cached === null || cached === "on-device" || cached === "needs-key") {
        const pending = { stopRequested: false };
        pendingStartRef.current = pending;
        const resolved = await route.catch(() => "needs-key" as const);
        if (resolved === "on-device" && !pending.stopRequested) {
          const status = await window.desktop?.dictation?.onDeviceStatus({ locales: dictationLocales() }).catch(() => null);
          if (status?.available && status.setup && !pending.stopRequested) {
            // A shortcut may already have armed capture. Never keep that audio
            // or leave a live mic behind the download prompt.
            discardNativeCapture(captureId);
            disarmBrowserMicrophone();
            setState("idle");
            dictationApiOf(apiRef)?.activeChanged({ active: false });
            const size = status.setup.totalBytes;
            const ready = await new Promise<boolean>((finish) => setSetup({ size, language: status.engine === "tinyasr" ? status.locale : undefined, finish }));
            setSetup(null);
            if (!ready) pending.stopRequested = true;
            else void reportDictationReady(true);
            captureId = crypto.randomUUID();
          }
        }
        pendingStartRef.current = null;
        if (pending.stopRequested || disabledRef.current) {
          discardNativeCapture(captureId);
          return;
        }
      }
      if (!warmedRef.current) {
        warmedRef.current = true;
        if (isDictationSuperFastEnabled()) {
          void ensureDictationSuperFastWarm().catch(() => undefined);
        }
      }
      const session = new DictationSession({ handsFree: options.handsFree });
      sessionRef.current = session;
      const handsFree = options.handsFree
        ? new HandsFreeEnd(session, {
            send: () => {
              if (sessionRef.current === session) commitAndSendRef.current();
            },
            silence: () => {
              if (sessionRef.current !== session) return;
              dictationApiOf(apiRef)?.playSound({ sound: "stopRecording" });
              void stop();
            },
            nothingSaid: () => {
              if (sessionRef.current === session) cancel();
            },
          })
        : null;
      if (handsFree) handsFreeRef.current.set(session, handsFree);
      startHandsFreeRef.current = handsFree !== null;
      let handsFreeHeard = false;
      setError(null);
      setElapsedMs(0);
      setShowControls(source === "button" || handsFree !== null);
      setShowRecordingBar(true);

      try {
        await session.start({
          onNeedsKey: showNeedsKey,
          onPartialTranscript: setPartial,
          onStateChange: (next, errMessage) => {
            setState(next);
            if (next === "listening") {
              dictationApiOf(apiRef)?.playSound({ sound: "startRecording" });
              handsFree?.start();
            } else if (next !== "starting") {
              handsFree?.stop();
            }
            dictationApiOf(apiRef)?.activeChanged({
              active: next !== "idle" && next !== "error",
            });
            if (next === "error" && errMessage) {
              console.warn(
                "[dictation] session entered error state:",
                errMessage,
              );
              setError(errMessage);
              const normalized = errMessage.toLowerCase();
              const needsSignIn =
                /\b401\b|\b403\b|unauthor|unauthenticated|sign[\s-]?in|not signed in/.test(
                  normalized,
                );
              if (needsSignIn) {
                presentComposerNotice({
                  conversationId: null,
                  kind: "sign-in",
                  title: t("features.dictation.signInTitle"),
                  description: t("features.dictation.signInBody"),
                  action: SIGN_IN_TOAST_ACTION,
                });
              } else {
                const retry = session.retranscriber();
                if (retry) offerRetry(retry, handsFree !== null);
                else {
                  showToast({
                    title: t("features.dictation.failedTitle"),
                    description: t("features.dictation.failedBody"),
                    variant: "error",
                  });
                }
              }
              onErrorRef.current?.(errMessage);
            }
            if (next === "idle" || next === "error") {
              setPartial("");
              sessionRef.current = null;
              setShowControls(false);
              setShowRecordingBar(false);
              if (next === "error" || (handsFree && !handsFreeHeard)) {
                sendAfterCommitRef.current = false;
                setSendPending(false);
              } else {
                fireCommitIfPending();
              }
            }
          },
          onFinalTranscript: (transcript) => {
            const text = handsFree ? handsFreeMessage(transcript) : transcript;
            if (text) {
              handsFreeHeard = true;
              setMessageRef.current((current) =>
                joinTranscriptOntoBase(current, text),
              );
            }
            onTranscriptCommittedRef.current?.();
          },
        }, { route, captureId });
      } catch (err) {
        if (handedOffRef.current.has(session)) return;
        const errMessage = (err as Error).message;
        setError(errMessage);
        onErrorRef.current?.(errMessage);
        dictationApiOf(apiRef)?.activeChanged({ active: false });
        setPartial("");
        sessionRef.current = null;
        setShowControls(false);
        setShowRecordingBar(false);
      }
    },
    [cancel, disabled, fireCommitIfPending, offerRetry, showNeedsKey, stop, t],
  );

  useEffect(() => {
    const onKeySaved = () => {
      if (!awaitingKeyRef.current) return;
      awaitingKeyRef.current = false;
      void start("button", crypto.randomUUID(), { handsFree: startHandsFreeRef.current });
    };
    window.addEventListener(DICTATION_KEY_SAVED_EVENT, onKeySaved);
    return () => window.removeEventListener(DICTATION_KEY_SAVED_EVENT, onKeySaved);
  }, [start]);

  const toggle = useCallback(() => {
    const current = stateRef.current;
    if (current === "listening" || current === "starting") {
      sendAfterCommitRef.current = false;
      setSendPending(false);
      dictationApiOf(apiRef)?.playSound({ sound: "stopRecording" });
      void stop();
    } else if (current === "transcribing") {
      return;
    } else {
      sendAfterCommitRef.current = false;
      setSendPending(false);
      const captureId = armedRef.current ?? crypto.randomUUID();
      armedRef.current = null;
      void start("button", captureId);
    }
  }, [start, stop]);

  const arm = useCallback((event: { button: number }) => {
    const route = cachedDictationRoute();
    if (
      event.button !== 0 ||
      disabledRef.current ||
      sessionRef.current ||
      pendingStartRef.current ||
      stateRef.current === "transcribing" ||
      route === null ||
      (route === "on-device" && !nativeMicrophoneReady()) ||
      route === "needs-key"
    ) {
      return;
    }
    const captureId = crypto.randomUUID();
    const native = nativeMicrophoneReady();
    armedRef.current = captureId;
    if (native) armNativeMicrophone(captureId);
    else if (isMicrophoneEnabled()) armBrowserMicrophone();
    const settle = () => {
      window.removeEventListener("pointerup", settle, true);
      window.removeEventListener("pointercancel", settle, true);
      setTimeout(() => {
        if (armedRef.current !== captureId) return;
        armedRef.current = null;
        if (native) discardNativeCapture(captureId);
        else disarmBrowserMicrophone();
      }, 0);
    };
    window.addEventListener("pointerup", settle, true);
    window.addEventListener("pointercancel", settle, true);
  }, []);

  const handOffToVoiceBubble = useCallback((): boolean => {
    const session = sessionRef.current;
    const current = stateRef.current;
    if (!session || pendingStartRef.current) return false;
    if (current !== "starting" && current !== "listening" && current !== "transcribing") return false;
    const sent = onSendVoiceRef.current?.(session.spoken());
    if (!sent) return false;
    const handsFree = handsFreeRef.current.get(session);
    handsFree?.stop();
    const target = handsFree ? handsFreeTarget(sent) : sent;
    handedOffRef.current.add(session);
    let settled = false;
    session.handOff({
      onFinalTranscript: (transcript) => {
        settled = true;
        target.deliver(transcript);
      },
      onStateChange: (next, errMessage) => {
        if (settled) return;
        if (next === "idle") {
          settled = true;
          target.deliver("");
        } else if (next === "error") {
          settled = true;
          console.warn("[dictation] sent dictation failed:", errMessage);
          const retry = session.retranscriber();
          target.fail(errMessage ?? "", retry);
          if (!retry) {
            showToast({
              title: t("features.dictation.failedTitle"),
              description: t("features.dictation.failedBody"),
              variant: "error",
            });
          }
        }
      },
    });
    if (current !== "transcribing") {
      dictationApiOf(apiRef)?.playSound({ sound: "stopRecording" });
      void session.stop().catch((err: Error) => {
        console.debug("[dictation] stop failed:", err.message);
      });
    }
    dictationApiOf(apiRef)?.activeChanged({ active: false });
    setPartial("");
    sessionRef.current = null;
    sendAfterCommitRef.current = false;
    setSendPending(false);
    setShowControls(false);
    setShowRecordingBar(false);
    setState("idle");
    return true;
  }, [t]);

  const commitAndSend = useCallback(() => {
    const current = stateRef.current;
    if (handOffToVoiceBubble()) return;
    if (current === "listening" || current === "starting") {
      sendAfterCommitRef.current = true;
      setSendPending(true);
      void stop();
      return;
    }
    if (current === "transcribing") {
      sendAfterCommitRef.current = true;
      setSendPending(true);
      return;
    }
    onCommitRef.current?.();
  }, [handOffToVoiceBubble, stop]);
  commitAndSendRef.current = commitAndSend;

  useEffect(
    () =>
      registerSurface(scope, {
        isActive: () => {
          const current = stateRef.current;
          return current === "starting" || current === "listening" || current === "transcribing";
        },
        canStart: () => {
          if (disabled) return false;
          if (!surfaceRef) return true;
          const element = surfaceRef.current;
          return Boolean(element?.checkVisibility() && !element.closest("[inert]"));
        },
        hasFocus: () => surfaceRef?.current?.contains(document.activeElement) === true,
        toggle: (startId, request) => {
          const current = stateRef.current;
          if (request?.handsFree) {
            if (current === "idle" || current === "error") {
              sendAfterCommitRef.current = false;
              setSendPending(false);
              void start("shortcut", startId, { handsFree: true });
            } else {
              discardNativeCapture(startId);
            }
            return;
          }
          const session = sessionRef.current;
          if (session && handsFreeRef.current.has(session) && (current === "starting" || current === "listening")) {
            discardNativeCapture(startId);
            commitAndSendRef.current();
            return;
          }
          if (current === "starting" || current === "listening") {
            discardNativeCapture(startId);
            sendAfterCommitRef.current = commitOnShortcutStopRef.current;
            setSendPending(sendAfterCommitRef.current);
            void stop();
          } else if (current === "transcribing") {
            discardNativeCapture(startId);
            if (commitOnShortcutStopRef.current) {
              sendAfterCommitRef.current = true;
              setSendPending(true);
            }
          } else {
            sendAfterCommitRef.current = false;
            setSendPending(false);
            void start("shortcut", startId);
          }
        },
      }),
    [disabled, scope, start, stop, surfaceRef],
  );

  useEffect(() => {
    return () => {
      if (pendingStartRef.current) pendingStartRef.current.stopRequested = true;
      const session = sessionRef.current;
      if (session) {
        handsFreeRef.current.get(session)?.stop();
        dictationApiOf(apiRef)?.activeChanged({ active: false });
        void session.cancel().catch(() => undefined);
        sessionRef.current = null;
      }
    };
  }, []);

  const readLevel = useCallback(
    () => sessionRef.current?.readLevel() ?? 0,
    [],
  );

  const prewarm = useCallback((intent: { microphone?: boolean } = {}) => {
    const route = cachedDictationRoute();
    if (route === "streaming") prewarmDictationSocket();
    else if (route === null && intent.microphone) {
      void resolveDictationRoute().then((resolved) => {
        if (resolved === "on-device" && cachedDictationRoute() === "on-device") warmOnDeviceDictation();
      }, () => undefined);
    } else prewarmDictation();
    if (route === "on-device" && intent.microphone) warmOnDeviceDictation();
    if (!disabledRef.current && route !== null && route !== "needs-key" && (route !== "on-device" || nativeMicrophoneReady())) {
      warmDictationAudio(intent);
    }
  }, []);

  return {
    setup,
    arm,
    takePartial,
    partial: sendPending ? "" : partial,
    isRecording: state === "listening",
    isRecordingVisible: state === "listening" && showRecordingBar,
    isTranscribing: state === "transcribing",
    isSendPending: sendPending && (state === "starting" || state === "listening" || state === "transcribing"),
    showControls,
    state,
    toggle,
    prewarm,
    cancel,
    commitAndSend,
    readLevel,
    elapsedMs,
    error,
  };
};
