import { Switch } from "../../kit";
import { useEffect, useState } from "react";
import { SettingsCard, SettingsCardHeader } from "../parts";
import { SettingsCardTitle } from "../settings-card-targets";
import { useT } from "@/shared/i18n";
import { getDesktopApi } from "@/platform/desktop/api";

const TITLE_KEY = "settings.askNotifications.title";

/** Whether a question from Stella may show a banner here and reach the phone, kept on the account. */
export function AskNotificationsCard() {
  const t = useT();
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    const bridge = getDesktopApi()?.userAsk;
    if (!bridge?.notificationsGet) return;
    let live = true;
    void Promise.resolve(bridge.notificationsGet()).then(
      (status) => {
        if (live) setEnabled(status.enabled);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  if (enabled === null) return null;

  const change = (next: boolean) => {
    const bridge = getDesktopApi()?.userAsk;
    if (!bridge?.notificationsSet) return;
    const previous = enabled;
    setEnabled(next);
    bridge.notificationsSet({ enabled: next }).then(
      (status) => setEnabled(status.enabled),
      () => setEnabled(previous),
    );
  };

  return (
    <SettingsCard>
      <SettingsCardHeader>
        <SettingsCardTitle titleKey={TITLE_KEY} variant="row" />
        <Switch id="asknotificationscard-switch-1" label={t(TITLE_KEY)} checked={enabled} onCheckedChange={(next) => change(Boolean(next))} hideLabel />
      </SettingsCardHeader>
    </SettingsCard>
  );
}
