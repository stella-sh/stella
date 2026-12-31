import { localLanguageKey, localLanguageNames, selectedLocalLanguage, supportsLocalLanguages } from "@/features/dictation/services/local-languages";
import { invalidateDictationRoute, prewarmDictation } from "@/features/dictation/services/dictation-transcriber";
import { uiState } from "@/platform/ui-state";
import { SettingsRow, SettingsSelect } from "../parts";
import { Button, ConfirmDialog, Switch } from "../../kit";
import { useSettings } from "../settings.styles";
import { AiryWordPicker } from "../AiryControls";
import type { WakeWordAction } from "@stella/contracts/desktop/desktop-types";
import { HANDS_FREE_CLOSING_PHRASE } from "@stella/contracts/dictation-hands-free";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useMicrophoneRecovery } from "@/global/permissions/use-microphone-recovery";
import { useT } from "@/shared/i18n";
import {
  loadRealtimeVoiceVisible,
  useRealtimeVoiceOffered,
  useRealtimeVoiceVisible,
} from "@/shared/lib/realtime-voice-visibility";

export async function darwinMicrophoneIsDenied(): Promise<boolean> {
  if (window.desktop?.platform !== "darwin") return false;
  const status = await window.desktop.system.getPermissionStatus?.();
  return status?.microphoneStatus === "denied";
}

export function NativeAudioDesktopRows({
  micEnabled,
  afterWakeWord,
}: {
  micEnabled: boolean;
  afterWakeWord: ReactNode;
}) {
  return (
    <>
      <NativeMicrophoneRecoveryRow />
      <NativeWakeWordRow micEnabled={micEnabled} />
      {afterWakeWord}
      {micEnabled && supportsLocalLanguages ? <LocalLanguageRow /> : null}
      <NativeDictationSoundsRow />
    </>
  );
}

function LocalLanguageRow() {
  const s = useSettings();
  const t = useT();
  const [language, setLanguage] = useState(selectedLocalLanguage);
  const label = t("settings.audio.localLanguage");
  return (
    <SettingsRow>
      <col {...s.settingsRowInfo}>
        <text w="full" {...s.settingsRowLabel}>{label}</text>
      </col>
      <row {...s.settingsRowControl}>
        <SettingsSelect id="local-dictation-language" value={language} aria-label={label}
          options={[
            { value: "", label: t("settings.audio.appLanguage") },
            ...Object.entries(localLanguageNames).map(([value, label]) => ({ value, label }))
              .sort((a, b) => a.label.localeCompare(b.label)),
          ]}
          onValueChange={(value) => {
            if (value) uiState.setItem(localLanguageKey, value);
            else uiState.removeItem(localLanguageKey);
            setLanguage(value);
            invalidateDictationRoute();
            prewarmDictation();
          }} />
      </row>
    </SettingsRow>
  );
}

type MicrophonePermissionStatus =
  | "not-determined"
  | "granted"
  | "denied"
  | "restricted"
  | "unknown";

export function NativeMicrophoneRecoveryRow() {
  if (window.desktop?.platform !== "darwin") return null;
  return <MacMicrophoneRecoveryRow />;
}

function MacMicrophoneRecoveryRow() {
  const s = useSettings();
  const t = useT();
  const microphoneRecovery = useMicrophoneRecovery();
  const [confirmReset, setConfirmReset] = useState(false);
  const [microphoneStatus, setMicrophoneStatus] =
    useState<MicrophonePermissionStatus>("unknown");

  useEffect(() => {
    let cancelled = false;
    void window.desktop?.system.getPermissionStatus?.().then((result) => {
      if (!cancelled && result) setMicrophoneStatus(result.microphoneStatus);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const microphoneDenied = microphoneStatus === "denied";

  return (
    <SettingsRow>
      <col {...s.settingsRowInfo}>
        <text w="full" {...s.settingsRowLabel}>
          {microphoneDenied
            ? t("settings.audio.recovery.recoverLabel")
            : t("settings.audio.recovery.manageLabel")}
        </text>
        <text w="full" {...s.settingsRowSublabel}>
          {microphoneDenied
            ? t("settings.audio.recovery.recoverDescription")
            : t("settings.audio.recovery.manageDescription")}
        </text>
      </col>
      <row {...s.settingsRowControl} {...s.settingsRowControlStacked}>
        <Button size="sm" disabled={microphoneRecovery.isResetting} onPress={() => void microphoneRecovery.openSettings()}>
          {t("settings.audio.recovery.openSettings")}
        </Button>
        <Button variant="danger" size="sm" disabled={microphoneRecovery.isResetting} onPress={() => setConfirmReset(true)}>
          {microphoneRecovery.isResetting
            ? t("settings.audio.recovery.closing")
            : t("settings.audio.recovery.reset")}
        </Button>
      </row>
      <ConfirmDialog id="settings-microphone-reset-confirm" open={confirmReset} onOpenChange={setConfirmReset} title={t("settings.audio.recovery.confirmTitle")} body={t("settings.audio.recovery.confirmBody")} confirmLabel={t("settings.permissions.resetConfirm.resetAndRestart")} onConfirm={microphoneRecovery.resetAndRestart} />
    </SettingsRow>
  );
}

export function NativeWakeWordRow({ micEnabled }: { micEnabled: boolean }) {
  const s = useSettings();
  const t = useT();
  const voiceVisible = useRealtimeVoiceVisible();
  const voiceOffered = useRealtimeVoiceOffered();
  const [wakeWordEnabled, setWakeWordEnabled] = useState(false);
  const [wakeWordAction, setWakeWordAction] = useState<WakeWordAction>("voice");

  useEffect(() => {
    let cancelled = false;
    void window.desktop?.system
      ?.getWakeWordAction?.()
      .then((action) => {
        if (!cancelled && action) setWakeWordAction(action);
      })
      .catch(() => undefined);
    const off = window.desktop?.system?.onWakeWordActionChanged?.((action) => setWakeWordAction(action));
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);

  const handleWakeWordAction = useCallback((next: WakeWordAction) => {
    const previous = wakeWordAction;
    setWakeWordAction(next);
    void window.desktop?.system?.setWakeWordAction?.(next).catch(() => setWakeWordAction(previous));
  }, [wakeWordAction]);

  useEffect(() => {
    if (voiceVisible) return;
    let cancelled = false;
    void loadRealtimeVoiceVisible()
      .then(async (visible) => {
        if (cancelled || visible) return;
        const enabled = await window.desktop?.system?.getWakeWordEnabled?.();
        if (cancelled || !enabled) return;
        const action = await window.desktop?.system?.getWakeWordAction?.();
        if (cancelled || action === "dictate") return;
        await window.desktop?.system?.setWakeWordEnabled?.(false);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [voiceVisible]);

  useEffect(() => {
    let cancelled = false;
    void window.desktop?.system
      ?.getWakeWordEnabled?.()
      .then((enabled) => {
        if (cancelled) return;
        const nextEnabled = micEnabled && enabled;
        setWakeWordEnabled(nextEnabled);
        if (enabled && !nextEnabled) {
          void window.desktop?.system?.setWakeWordEnabled?.(false);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [micEnabled]);

  useEffect(() => {
    if (micEnabled || !wakeWordEnabled) return;
    setWakeWordEnabled(false);
    void window.desktop?.system?.setWakeWordEnabled?.(false);
  }, [micEnabled, wakeWordEnabled]);

  const handleWakeWordToggle = useCallback((checked: boolean) => {
    if (checked && !voiceOffered && wakeWordAction !== "dictate") handleWakeWordAction("dictate");
    setWakeWordEnabled(checked);
    void window.desktop?.system?.setWakeWordEnabled?.(checked).catch(() => {
      setWakeWordEnabled(!checked);
    });
  }, [voiceOffered, wakeWordAction, handleWakeWordAction]);

  if (!micEnabled) return null;

  const dictates = wakeWordAction === "dictate";
  const showActionPicker = wakeWordEnabled && (voiceOffered || !dictates);
  const describeDictate = showActionPicker ? dictates : dictates || !voiceOffered;
  const sendsDescription = t("settings.audio.wakeWord.action.dictateDescription", { phrase: HANDS_FREE_CLOSING_PHRASE });
  return (
    <>
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            {t("settings.audio.wakeWord.label")}
          </text>
          <text w="full" {...s.settingsRowSublabel}>
            {describeDictate
              ? showActionPicker
                ? t("settings.audio.wakeWord.descriptionDictate")
                : `${t("settings.audio.wakeWord.descriptionDictate")} ${sendsDescription}`
              : t("settings.audio.wakeWord.description")}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <Switch id="nativeaudiodesktopsettings-switch-1" checked={wakeWordEnabled} onCheckedChange={handleWakeWordToggle} label={t("settings.audio.wakeWord.label")} hideLabel />
        </row>
      </SettingsRow>
      {showActionPicker ? (
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>
              {t("settings.audio.wakeWord.action.label")}
            </text>
            {dictates ? (
              <text w="full" {...s.settingsRowSublabel}>
                {sendsDescription}
              </text>
            ) : null}
          </col>
          <row {...s.settingsRowControl}>
            <AiryWordPicker
              value={wakeWordAction}
              ariaLabel={t("settings.audio.wakeWord.action.label")}
              onChange={handleWakeWordAction}
              options={[
                { value: "voice", label: t("settings.audio.wakeWord.action.voice") },
                { value: "dictate", label: t("settings.audio.wakeWord.action.dictate") },
              ]}
            />
          </row>
        </SettingsRow>
      ) : null}
    </>
  );
}

export function NativeDictationSoundsRow() {
  const s = useSettings();
  const t = useT();
  const [dictationSoundEffects, setDictationSoundEffects] = useState(true);
  const [savingDictationSoundEffects, setSavingDictationSoundEffects] =
    useState(false);

  useEffect(() => {
    let cancelled = false;
    void window.desktop?.dictation
      ?.getSoundEffectsEnabled?.()
      .then((enabled) => {
        if (!cancelled) setDictationSoundEffects(enabled !== false);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const handleDictationSoundEffectsToggle = useCallback(
    (checked: boolean) => {
      const previous = dictationSoundEffects;
      setDictationSoundEffects(checked);
      setSavingDictationSoundEffects(true);
      void window.desktop?.dictation
        ?.setSoundEffectsEnabled?.(checked)
        .then((result) => {
          setDictationSoundEffects(result.enabled);
        })
        .catch(() => {
          setDictationSoundEffects(previous);
        })
        .finally(() => {
          setSavingDictationSoundEffects(false);
        });
    },
    [dictationSoundEffects],
  );

  return (
    <SettingsRow>
      <col {...s.settingsRowInfo}>
        <text w="full" {...s.settingsRowLabel}>
          {t("settings.audio.dictationSounds.label")}
        </text>
        <text w="full" {...s.settingsRowSublabel}>
          {t("settings.audio.dictationSounds.description")}
        </text>
      </col>
      <row {...s.settingsRowControl}>
        <Switch id="nativeaudiodesktopsettings-switch-2" checked={dictationSoundEffects} disabled={savingDictationSoundEffects} onCheckedChange={(checked) =>
            handleDictationSoundEffectsToggle(Boolean(checked))
          } label={t("settings.audio.dictationSounds.label")} hideLabel />
      </row>
    </SettingsRow>
  );
}
