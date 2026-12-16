import { Switch } from "../../kit";
import { SettingsCard, SettingsCardDesc, SettingsRow } from "../parts";
import { SettingsCardTitle } from "../settings-card-targets";
import { useSettings } from "../settings.styles";
import { useExecutionDevicesController } from "@/global/settings/hooks/use-execution-devices-controller";
import { useT } from "@/shared/i18n";

export function ComputersCard() {
  const s = useSettings();
  const t = useT();
  const { devices, error, pendingDeviceId, setRemoteExecution } = useExecutionDevicesController();

  return (
    <SettingsCard>
      <SettingsCardTitle titleKey="settings.executionDevices.title" />
      <SettingsCardDesc>{t("settings.executionDevices.description")}</SettingsCardDesc>
      {devices?.length === 0 ? <SettingsCardDesc>{t("settings.executionDevices.empty")}</SettingsCardDesc> : null}
      {devices?.map((device) => {
        const name = device.label?.trim().replace(/\.local$/iu, "") || t("settings.executionDevices.unnamed");
        const details = [
          device.isCurrent ? t("settings.executionDevices.thisComputer") : null,
          t(device.online ? "settings.executionDevices.online" : "settings.executionDevices.offline"),
          device.remoteExecution === "asking" ? t("settings.executionDevices.asking") : null,
        ].filter(Boolean);
        return (
          <SettingsRow key={device.deviceId}>
            <col {...s.settingsRowInfo}>
              <text w="full" {...s.settingsRowLabel} truncate>{name}</text>
              <text w="full" {...s.settingsRowSublabel}>{details.join(" · ")}</text>
            </col>
            <row {...s.settingsRowControl}>
              <Switch id={`settings-computer-${device.deviceId}`} label={name} hideLabel checked={device.remoteExecutionEnabled} disabled={pendingDeviceId !== null} onCheckedChange={(next) => void setRemoteExecution(device.deviceId, next)} />
            </row>
          </SettingsRow>
        );
      })}
      {error ? (
        <SettingsCardDesc error role="alert">
          {t(error === "update" ? "settings.executionDevices.errors.update" : "settings.executionDevices.errors.load")}
        </SettingsCardDesc>
      ) : null}
    </SettingsCard>
  );
}
