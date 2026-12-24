import { useEffect, useRef, useState } from "react";
import { useUiState } from "@/context/ui-state";
import { isAccountScope } from "@/features/cloud/cloud-conversation-cache";
import { useDraftOwnerLeft } from "@/global/auth/hooks/use-draft-owner-left";
import { type VoiceSessionState } from "@/features/voice/services/realtime-voice";
import { VoiceSessionManager } from "@/features/voice/hooks/use-realtime-voice";
import { playVoiceCue } from "@/features/voice/services/voice-cues";
import {
  acquireSharedMicrophone,
  type SharedMicrophoneLease,
} from "@/features/voice/services/shared-microphone";
import { computeAnalyserEnergy } from "@/features/voice/services/audio-energy";
import {
  providerBillsConnectedTime,
  resolveActiveProvider,
} from "@/features/voice/services/realtime/providers/provider-registry";
import type { RealtimeProviderKey } from "@/features/voice/services/realtime/providers/types";

type RuntimeVoiceState = {
  sessionState: VoiceSessionState;
  isConnected: boolean;
  isSpeaking: boolean;
  isUserSpeaking: boolean;
  micLevel: number;
  outputLevel: number;
};

const LEVEL_SAMPLE_MS = 33;
const DEFAULT_RUNTIME_STATE: RuntimeVoiceState = {
  sessionState: "idle",
  isConnected: false,
  isSpeaking: false,
  isUserSpeaking: false,
  micLevel: 0,
  outputLevel: 0,
};

let energyBuffer: Uint8Array | null = null;

const computeEnergy = (analyser: AnalyserNode | null): number => {
  const result = computeAnalyserEnergy(analyser, energyBuffer);
  energyBuffer = result.buffer;
  return result.energy;
};

const runtimeStateEquals = (a: RuntimeVoiceState, b: RuntimeVoiceState) =>
  a.sessionState === b.sessionState &&
  a.isConnected === b.isConnected &&
  a.isSpeaking === b.isSpeaking &&
  a.isUserSpeaking === b.isUserSpeaking &&
  Math.abs(a.micLevel - b.micLevel) < 0.01 &&
  Math.abs(a.outputLevel - b.outputLevel) < 0.01;

const engineListensForWakeWord = (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("wake-word");

export function VoiceRuntimeRoot() {
  const { state } = useUiState();
  const [bootConversationId, setBootConversationId] = useState<string | null>(
    state.conversationId,
  );
  const [wakeWordEnabled, setWakeWordEnabled] = useState(false);
  const [voiceProvider, setVoiceProvider] =
    useState<RealtimeProviderKey | null>(null);
  const [voiceRouteRevision, setVoiceRouteRevision] = useState(0);
  const managerRouteRevisionRef = useRef(0);
  const sessionShouldRun =
    state.isVoiceRtcActive ||
    (wakeWordEnabled &&
      voiceProvider !== null &&
      !providerBillsConnectedTime(voiceProvider));
  const analyserRef = useRef<AnalyserNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const conversationIdRef = useRef<string>(state.conversationId ?? "voice-rtc");
  const inputActiveRef = useRef<boolean>(state.isVoiceRtcActive);
  const endingRef = useRef(false);
  const [accountChanges, setAccountChanges] = useState(0);
  const managerRef = useRef<VoiceSessionManager | null>(null);
  const warmMicLeaseRef = useRef<SharedMicrophoneLease | null>(null);
  const publishedStateRef = useRef<RuntimeVoiceState>(DEFAULT_RUNTIME_STATE);
  const levelTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const speakingRef = useRef(false);
  const userSpeakingRef = useRef(false);
  const sessionStateRef = useRef<VoiceSessionState>("idle");
  const lastVoiceErrorToastRef = useRef<string | null>(null);
  const resolvedConversationId = state.conversationId ?? bootConversationId;

  const publishRuntimeState = (patch: Partial<RuntimeVoiceState>) => {
    const next: RuntimeVoiceState = {
      ...publishedStateRef.current,
      ...patch,
    };
    if (runtimeStateEquals(publishedStateRef.current, next)) {
      return;
    }
    publishedStateRef.current = next;
    window.desktop?.voice.pushRuntimeState(next);
  };

  useEffect(() => {
    if (!state.conversationId || state.conversationId === bootConversationId) {
      return;
    }

    const timer = window.setTimeout(() => {
      setBootConversationId(state.conversationId);
    }, 0);

    return () => {
      window.clearTimeout(timer);
    };
  }, [bootConversationId, state.conversationId]);

  useEffect(() => {
    if (!sessionShouldRun || state.conversationId || bootConversationId) {
      return;
    }

    const getDefaultConversationId =
      window.desktop?.localChat.getOrCreateDefaultConversationId;
    if (!getDefaultConversationId) {
      const timer = window.setTimeout(() => {
        setBootConversationId("voice-rtc");
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }

    let cancelled = false;
    void getDefaultConversationId()
      .then((conversationId) => {
        if (!cancelled) {
          setBootConversationId(conversationId);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBootConversationId("voice-rtc");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bootConversationId, state.conversationId, sessionShouldRun]);

  useEffect(() => {
    const wasActive = inputActiveRef.current;
    inputActiveRef.current = state.isVoiceRtcActive;
    if (wasActive !== state.isVoiceRtcActive) {
      playVoiceCue(state.isVoiceRtcActive ? "start" : "end");
    }
  }, [state.isVoiceRtcActive]);

  useEffect(() => {
    let cancelled = false;

    if (!wakeWordEnabled || engineListensForWakeWord) {
      warmMicLeaseRef.current?.release();
      warmMicLeaseRef.current = null;
      return;
    }

    void acquireSharedMicrophone()
      .then((lease) => {
        if (cancelled || !wakeWordEnabled) {
          lease.release();
          return;
        }
        warmMicLeaseRef.current?.release();
        warmMicLeaseRef.current = lease;
      })
      .catch((error) => {
        console.debug(
          "[voice-runtime] Failed to warm microphone for wake word:",
          (error as Error).message,
        );
      });

    return () => {
      cancelled = true;
    };
  }, [wakeWordEnabled]);

  useEffect(() => {
    let cancelled = false;
    void window.desktop?.system
      ?.getWakeWordEnabled?.()
      .then((enabled) => {
        if (!cancelled) setWakeWordEnabled(enabled);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void resolveActiveProvider().then((provider) => {
      if (!cancelled) setVoiceProvider(provider);
    });
    const unsubscribe = window.desktop?.voice.onPreferencesChanged?.(
      (preferences) => {
        setVoiceRouteRevision((revision) => revision + 1);
        setVoiceProvider(preferences.provider);
      },
    );
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(
    () => window.desktop?.system?.onWakeWordEnabledChanged?.(setWakeWordEnabled),
    [],
  );

  const stopLevelSampling = () => {
    if (levelTimerRef.current) {
      clearInterval(levelTimerRef.current);
      levelTimerRef.current = null;
    }
  };

  const syncLevelSampling = () => {
    const shouldSample =
      managerRef.current !== null &&
      sessionStateRef.current === "connected" &&
      inputActiveRef.current;
    if (!shouldSample) {
      stopLevelSampling();
      return;
    }
    if (levelTimerRef.current) return;
    levelTimerRef.current = setInterval(() => {
      const manager = managerRef.current;
      if (!manager || sessionStateRef.current !== "connected" || !inputActiveRef.current) {
        stopLevelSampling();
        return;
      }
      analyserRef.current = manager.getAnalyser();
      outputAnalyserRef.current = manager.getOutputAnalyser();

      publishRuntimeState({
        sessionState: sessionStateRef.current,
        isConnected: true,
        isSpeaking: speakingRef.current,
        isUserSpeaking: userSpeakingRef.current,
        micLevel: computeEnergy(analyserRef.current),
        outputLevel: computeEnergy(outputAnalyserRef.current),
      });
    }, LEVEL_SAMPLE_MS);
  };

  const stopRuntimeSession = () => {
    stopLevelSampling();
    managerRef.current?.stop();
    managerRef.current = null;
    speakingRef.current = false;
    userSpeakingRef.current = false;
    sessionStateRef.current = "idle";
    analyserRef.current = null;
    outputAnalyserRef.current = null;
    publishedStateRef.current = DEFAULT_RUNTIME_STATE;
    window.desktop?.voice.pushRuntimeState(DEFAULT_RUNTIME_STATE);
  };

  // Its account left: the call ends here and now, before another chat opens, and nothing of it is written any more.
  useDraftOwnerLeft((left) => {
    if (!isAccountScope(left)) return;
    endingRef.current = inputActiveRef.current;
    conversationIdRef.current = "";
    stopRuntimeSession();
    setAccountChanges((changes) => changes + 1);
    if (endingRef.current) void window.desktop?.ui.setState({ isVoiceRtcActive: false }).catch(() => undefined);
  });

  useEffect(() => {
    if (!state.isVoiceRtcActive) endingRef.current = false;
    if (!sessionShouldRun) {
      stopRuntimeSession();
      return;
    }

    if (!resolvedConversationId || managerRef.current || endingRef.current) {
      return;
    }

    conversationIdRef.current = resolvedConversationId;
    publishRuntimeState(DEFAULT_RUNTIME_STATE);

    const manager = new VoiceSessionManager({
      conversationIdRef,
      inputActiveRef,
      analyserRef,
      outputAnalyserRef,
      onStateChange: (sessionState, failure) => {
        sessionStateRef.current = sessionState;
        if (sessionState === "error") {
          const message = failure?.message ?? "";
          window.desktop?.voice.reportSessionErrorState?.(message);
          if (
            failure &&
            (failure.action || inputActiveRef.current) &&
            message.trim() &&
            lastVoiceErrorToastRef.current !== message
          ) {
            lastVoiceErrorToastRef.current = message;
            window.desktop?.voice.reportSessionError(failure);
          }
        } else {
          lastVoiceErrorToastRef.current = null;
          if (sessionState === "connected") {
            window.desktop?.voice.reportSessionErrorState?.("");
          }
        }
        publishRuntimeState({
          sessionState,
          isConnected: sessionState === "connected",
          micLevel:
            sessionState === "connected" && inputActiveRef.current
              ? publishedStateRef.current.micLevel
              : 0,
          outputLevel:
            sessionState === "connected" && inputActiveRef.current
              ? publishedStateRef.current.outputLevel
              : 0,
        });
        syncLevelSampling();
      },
      onSpeakingChange: (isSpeaking) => {
        speakingRef.current = isSpeaking;
        publishRuntimeState({ isSpeaking });
      },
      onUserSpeakingChange: (isUserSpeaking) => {
        userSpeakingRef.current = isUserSpeaking;
        publishRuntimeState({ isUserSpeaking });
      },
      onActiveVoiceEnded: () => {
        void window.desktop?.ui
          .setState({ isVoiceRtcActive: false })
          .catch(() => undefined);
      },
    });

    managerRef.current = manager;
    managerRouteRevisionRef.current = voiceRouteRevision;
    manager.start();
    syncLevelSampling();
  }, [accountChanges, resolvedConversationId, sessionShouldRun, state.isVoiceRtcActive]);

  useEffect(() => {
    if (voiceRouteRevision <= managerRouteRevisionRef.current) return;
    managerRouteRevisionRef.current = voiceRouteRevision;
    managerRef.current?.restart();
  }, [voiceRouteRevision]);

  useEffect(() => {
    return () => {
      warmMicLeaseRef.current?.release();
      warmMicLeaseRef.current = null;
      stopRuntimeSession();
    };
  }, []);

  useEffect(() => {
    if (!resolvedConversationId) {
      return;
    }

    conversationIdRef.current = resolvedConversationId;
    managerRef.current?.updateSession(
      resolvedConversationId,
      state.isVoiceRtcActive,
    );
    syncLevelSampling();
    if (!state.isVoiceRtcActive) {
      publishRuntimeState({ micLevel: 0, outputLevel: 0 });
    }
  }, [resolvedConversationId, state.isVoiceRtcActive]);

  return null;
}
