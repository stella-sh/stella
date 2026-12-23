import { Button } from "../../kit";
import { useSelfHost } from "./self-host.styles";
import { useState } from "react";
import { useT } from "@/shared/i18n";
import { settingsPlace } from "@/global/settings/settings-place";
import { selfHostDialogs, useDesktopServerState } from "@/global/self-host/self-host-store";

export function SelfHostPairScreen() {
  const s = useSelfHost();
  const t = useT();
  const state = useDesktopServerState();
  const [switching, setSwitching] = useState(false);
  return (
    <row {...s.selfHostScreen}>
      <col {...s.selfHostScreenCard}>
        <text role="heading" {...s.selfHostScreenTitle}>
          {t("selfHost.screen.title", { name: state?.name ?? t("selfHost.screen.yourServer") })}
        </text>
        <text w="full" {...s.selfHostDialogText}>{t("selfHost.screen.body", {
          place: settingsPlace(t, "settings.tabs.account", "selfHost.settings.title", "selfHost.settings.connectDevice"),
        })}</text>
        <row {...s.selfHostDialogActions} align="start">
          {state?.canSwitch ? (
            <col {...s.selfHostScreenSwitch}>
              <Button size="sm" disabled={switching} onPress={() => {
                  setSwitching(true);
                  void window.desktop?.selfHost?.useDefault().then((result) => {
                    if (!result.ok) setSwitching(false);
                  });
                }}>{t("selfHost.settings.useHosted")}</Button>
              <text {...s.selfHostDialogMeta} textAlign="start">{t("selfHost.settings.switchMemory")}</text>
            </col>
          ) : null}
          <Button size="sm" onPress={() => selfHostDialogs.openConnect()}>{t("selfHost.screen.paste")}</Button>
        </row>
      </col>
    </row>
  );
}
