import { SettingsCard, SettingsRow } from "../../settings/parts";
import { Button, ConfirmDialog, showToast } from "../../kit";
import { useSettings } from "../../settings/settings.styles";
import { SettingsCardTitle } from "../../settings/settings-card-targets";
import { useState } from "react";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useT } from "@/shared/i18n";
import { useCloudBrowserActions } from "@/features/cloud/use-cloud-browser-interactions";

function CloudBrowserDataCardImpl() {
  const s = useSettings();
  const t = useT();
  const { resetProfile } = useCloudBrowserActions();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const reset = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await resetProfile();
      setConfirming(false);
      showToast({
        title: t("cloudBrowser.settings.resetComplete"),
        variant: "success",
      });
    } catch {
      showToast({
        title: t("cloudBrowser.settings.resetFailed"),
        variant: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsCard>
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <SettingsCardTitle titleKey="cloudBrowser.settings.title" variant="row" />
            <text w="full" {...s.settingsRowSublabel}>
              {t("cloudBrowser.settings.description")}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            <Button variant="danger" size="sm" disabled={busy} onPress={() => setConfirming(true)}>{busy
                ? t("cloudBrowser.settings.resetting")
                : t("cloudBrowser.settings.reset")}</Button>
          </row>
        </SettingsRow>
      </SettingsCard>

      <ConfirmDialog id="cloud-browser-data-reset" open={confirming} onOpenChange={setConfirming} title={t("cloudBrowser.settings.confirmTitle")} body={t("cloudBrowser.settings.confirmBody")} confirmLabel={t("cloudBrowser.settings.reset")} onConfirm={reset} />
    </>
  );
}

export function CloudBrowserDataCard() {
  const { isAuthenticated } = useAuthState();
  return isAuthenticated ? <CloudBrowserDataCardImpl /> : null;
}
