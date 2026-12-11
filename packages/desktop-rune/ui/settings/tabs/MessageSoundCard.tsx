import { IconButton, Icons, Switch } from "../../kit";
import { SettingsCard, SettingsCardDesc, SettingsCardHeader, SettingsRow, SettingsSelect } from "../parts";
import { useSettings } from "../settings.styles";
import { useState } from "react";
import { MESSAGE_SOUNDS, type MessageSound } from "@stella/contracts/message-sound";
import { SettingsCardTitle } from "../settings-card-targets";
import {
  playMessageSound,
  saveMessageSoundPreferences,
  useMessageSoundPreferences,
} from "@/features/chat-alerts/message-sound";
import { useT } from "@/shared/i18n";
import { getSettingsErrorMessage } from "@/global/settings/tabs/shared";

const TITLE_KEY = "settings.messageSound.title";

export function MessageSoundCard() {
  const s = useSettings();
  const t = useT();
  const preferences = useMessageSoundPreferences();
  const [error, setError] = useState<string | null>(null);

  const save = (patch: { enabled?: boolean; sound?: MessageSound }) => {
    setError(null);
    saveMessageSoundPreferences(patch).catch((cause: unknown) => {
      setError(getSettingsErrorMessage(cause, t("settings.errors.saveMessageSound")));
    });
  };

  const options = MESSAGE_SOUNDS.map((sound) => ({
    value: sound,
    label: t(`settings.messageSound.sounds.${sound}`),
  }));

  return (
    <SettingsCard>
      <SettingsCardHeader>
        <SettingsCardTitle titleKey={TITLE_KEY} variant="row" />
        <Switch id="messagesoundcard-switch-2" label={t(TITLE_KEY)} checked={preferences.enabled} onCheckedChange={(next) => save({ enabled: Boolean(next) })} hideLabel />
      </SettingsCardHeader>
      <SettingsCardDesc>{t("settings.messageSound.description")}</SettingsCardDesc>
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>{t("settings.messageSound.sound")}</text>
        </col>
        <row {...s.settingsRowControl}>
          <IconButton id="settings-message-sound-preview" icon={Icons.stella.Play} label={t("settings.messageSound.preview")} size="sm" onPress={() => void playMessageSound(preferences.sound)} />
          <SettingsSelect value={preferences.sound} aria-label={t("settings.messageSound.sound")} disabled={!preferences.enabled} options={options} onValueChange={(sound) => {
              save({ sound });
              void playMessageSound(sound);
            }} />
        </row>
      </SettingsRow>
      {error ? (
        <SettingsCardDesc error role="alert">
          {error}
        </SettingsCardDesc>
      ) : null}
    </SettingsCard>
  );
}
