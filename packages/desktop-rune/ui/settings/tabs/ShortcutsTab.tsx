import { SettingsCard, SettingsCardDesc, SettingsRow, SettingsTabContent } from "../parts";
import { Button, Keybind, showToast } from "../../kit";
import { useSettings } from "../settings.styles";
import { SettingsTabHeader } from "../AiryControls";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { getSettingsErrorMessage } from "@/global/settings/tabs/shared";
import { useRealtimeVoiceOffered } from "@/shared/lib/realtime-voice-visibility";
import { shortcutRecorderProps } from "../../shell/shortcut-recorder";

function formatShortcutForDisplay(shortcut: string, offLabel: string): string[] {
  if (!shortcut) return [offLabel];
  return shortcut
    .split("+")
    .filter(Boolean)
    .map((part) => {
      switch (part) {
        case "CommandOrControl":
          return window.desktop?.platform === "darwin" ? "⌘" : "Ctrl";
        case "Command":
        case "Meta":
          return window.desktop?.platform === "darwin" ? "⌘" : "Meta";
        case "Control":
        case "Ctrl":
          return "Ctrl";
        case "Alt":
          return window.desktop?.platform === "darwin" ? "⌥" : "Alt";
        case "Shift":
          return "Shift";
        case "Space":
          return "Space";
        default:
          return part.length === 1 ? part.toUpperCase() : part;
      }
    });
}

type ShortcutAction = "dictation" | "voice";

export function ShortcutsTab() {
  const s = useSettings();
  const t = useT();
  const voiceVisible = useRealtimeVoiceOffered();
  const actionLabel = useCallback(
    (action: ShortcutAction) => t(`settings.shortcuts.actions.${action}`),
    [t],
  );
  const [shortcuts, setShortcuts] = useState<Record<ShortcutAction, string>>({
    dictation: "Alt",
    voice: "CommandOrControl+Shift+D",
  });
  const [loaded, setLoaded] = useState(false);
  const [savingShortcut, setSavingShortcut] = useState<ShortcutAction | null>(
    null,
  );
  const [capturingShortcut, setCapturingShortcut] =
    useState<ShortcutAction | null>(null);
  const [shortcutError, setShortcutError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [dictationShortcut, voiceShortcut] = await Promise.all([
          window.desktop?.dictation?.getShortcut?.() ??
            Promise.resolve("Alt"),
          window.desktop?.voice?.getRtcShortcut?.() ??
            Promise.resolve("CommandOrControl+Shift+D"),
        ]);
        if (cancelled) return;
        setShortcuts({
          dictation: dictationShortcut,
          voice: voiceShortcut,
        });
        setShortcutError(null);
      } catch (error) {
        if (!cancelled) {
          setShortcutError(
            getSettingsErrorMessage(error, t("settings.shortcuts.errors.load")),
          );
        }
      } finally {
        if (!cancelled) setLoaded(true);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const saveShortcut = useCallback(
    async (action: ShortcutAction, shortcut: string) => {
      const setShortcut =
        action === "dictation"
          ? window.desktop?.dictation?.setShortcut
          : window.desktop?.voice?.setRtcShortcut;
      if (!setShortcut) {
        setShortcutError(t("settings.shortcuts.errors.unavailable"));
        return;
      }

      setSavingShortcut(action);
      setShortcutError(null);
      try {
        const result = await setShortcut(shortcut);
        setShortcuts((current) => ({
          ...current,
          [action]: result.activeShortcut,
        }));
        if (!result.ok) {
          const message =
            result.error ?? t("settings.shortcuts.errors.unavailableShortcut");
          setShortcutError(message);
          showToast({
            title: t("settings.shortcuts.toasts.unavailableTitle"),
            description: message,
            variant: "error",
          });
          return;
        }
        showToast({
          title: shortcut
            ? t("settings.shortcuts.toasts.updatedTitle", {
                action: actionLabel(action),
              })
            : t("settings.shortcuts.toasts.clearedTitle", {
                action: actionLabel(action),
              }),
          description: shortcut
            ? t("settings.shortcuts.toasts.updatedDescription", {
                keys: formatShortcutForDisplay(
                  shortcut,
                  t("settings.shortcuts.off"),
                ).join(" + "),
                target: t(`settings.shortcuts.targets.${action}`),
              })
            : t("settings.shortcuts.toasts.clearedDescription", {
                action: actionLabel(action),
              }),
        });
      } catch (error) {
        const message = getSettingsErrorMessage(
          error,
          t("settings.shortcuts.errors.update"),
        );
        setShortcutError(message);
        showToast({
          title: t("settings.shortcuts.toasts.failedTitle"),
          description: message,
          variant: "error",
        });
      } finally {
        setSavingShortcut(null);
        setCapturingShortcut(null);
      }
    },
    [actionLabel, t],
  );

  const setShortcutCaptureSuspended = useCallback(
    (suspended: boolean) =>
      window.desktop?.system?.setGlobalShortcutsSuspended?.(suspended) ??
      Promise.resolve({ supported: false, suspended: false }),
    [],
  );

  // The shortcuts being replaced mustn't fire while their keys are pressed here.
  useEffect(() => {
    if (!capturingShortcut) return;
    void setShortcutCaptureSuspended(true);
    return () => {
      void setShortcutCaptureSuspended(false);
    };
  }, [capturingShortcut, setShortcutCaptureSuspended]);

  const recordShortcut = (accelerator: string) => {
    const action = capturingShortcut;
    if (!action) return;
    setCapturingShortcut(null);
    void setShortcutCaptureSuspended(false).finally(() => {
      void saveShortcut(action, accelerator);
    });
  };

  const renderShortcutRow = (action: ShortcutAction, description: string) => (
    <SettingsRow>
      <col {...s.settingsRowInfo}>
        <text w="full" {...s.settingsRowLabel}>{actionLabel(action)}</text>
        <text w="full" {...s.settingsRowSublabel}>{description}</text>
      </col>
      <row {...s.settingsRowControl}>
        <Keybind keys={formatShortcutForDisplay(
            shortcuts[action],
            t("settings.shortcuts.off"),
          )} />
        {capturingShortcut === action ? (
          <row {...shortcutRecorderProps(recordShortcut, () => setCapturingShortcut(null), {
            // A lone ⌥ tap is dictation's default on macOS; elsewhere the host turns it into Ctrl+M.
            modifierTap: action === "dictation" && window.desktop?.platform === "darwin" ? "Alt" : undefined,
          })}>
            <Button size="sm" disabled>{t("settings.shortcuts.capturing")}</Button>
          </row>
        ) : (
          <Button size="sm" disabled={
              !loaded || savingShortcut !== null || capturingShortcut !== null
            } onPress={() => setCapturingShortcut(action)}>{t("settings.shortcuts.change")}</Button>
        )}
        <Button size="sm" disabled={
            !loaded ||
            savingShortcut !== null ||
            capturingShortcut !== null ||
            !shortcuts[action]
          } onPress={() => void saveShortcut(action, "")}>
          {t("settings.shortcuts.clear")}
        </Button>
      </row>
    </SettingsRow>
  );

  return (
    <SettingsTabContent>
      <SettingsTabHeader titleKey="settings.shortcuts.title" cardKey="settings.shortcuts.title" />
      <SettingsCard>
        {shortcutError ? (
          <SettingsCardDesc error role="alert">
            {shortcutError}
          </SettingsCardDesc>
        ) : null}
        {renderShortcutRow(
          "dictation",
          t("settings.shortcuts.dictation.description"),
        )}
        {voiceVisible
          ? renderShortcutRow(
              "voice",
              t("settings.shortcuts.voiceAgent.description"),
            )
          : null}
      </SettingsCard>
    </SettingsTabContent>
  );
}
