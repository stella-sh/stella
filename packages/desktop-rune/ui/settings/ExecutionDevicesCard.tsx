import { Switch } from "../kit";
import { useConnectDialog } from "../global/integrations/ConnectDialog.styles";
import type { DeviceRemoteExecution } from "@stella/contracts/turn-plane/placement";
import {
  useExecutionDevicesController,
  type ExecutionDeviceRow,
} from "@/global/settings/hooks/use-execution-devices-controller";
import { useT } from "@/shared/i18n";

const CONSENT_KEYS: Record<DeviceRemoteExecution, string> = {
  enabled: "settings.executionDevices.state.enabled",
  unconfigured: "settings.executionDevices.state.notEnabled",
  asking: "settings.executionDevices.state.asking",
  declined: "settings.executionDevices.state.declined",
};

export function ExecutionDevicesCard() {
  const s = useConnectDialog();
  const t = useT();
  const { devices, error, pendingDeviceId, setRemoteExecution } =
    useExecutionDevicesController();

  if (devices === null) {
    return error === "load" ? (
      <text w="full" {...s.connectNote} {...s.connectNoteError}>
        {t("settings.executionDevices.errors.load")}
      </text>
    ) : (
      <col w="full" {...s.connectList} {...s.connectListLoading} aria-busy="true" />
    );
  }

  if (devices.length === 0) {
    return (
      <text w="full" {...s.connectNote}>{t("settings.executionDevices.empty")}</text>
    );
  }

  const label = (device: ExecutionDeviceRow) =>
    device.label?.trim().replace(/\.local$/i, "") ||
    t("settings.executionDevices.unnamed");

  return (
    <>
      <col w="full" {...s.connectList}>
        {devices.map((device) => (
          <row {...s.connectDevice} key={device.deviceId}>
            <row {...s.connectDeviceDot} {...(device.online ? s.connectDeviceDotDevicePresenceOnline : null)} />
            <col {...s.connectDeviceText}>
              <row {...s.connectDeviceName}>
                <text {...s.connectDeviceLabel}>{label(device)}</text>
                {device.isCurrent ? (
                  <text {...s.connectDeviceTag}>
                    {t("settings.executionDevices.thisComputer")}
                  </text>
                ) : null}
              </row>
              <text {...s.connectDeviceMeta}>
                {`${t(
                  device.online
                    ? "settings.executionDevices.online"
                    : "settings.executionDevices.offline",
                )} · ${t(CONSENT_KEYS[device.remoteExecution])}`}
              </text>
            </col>
            <Switch id={`execution-device-${device.deviceId}`} checked={device.remoteExecutionEnabled} disabled={pendingDeviceId !== null} label={label(device)} hideLabel onCheckedChange={(next) =>
                void setRemoteExecution(device.deviceId, next)
              } />
          </row>
        ))}
      </col>
      {error === "update" ? (
        <text w="full" {...s.connectNote} {...s.connectNoteError}>
          {t("settings.executionDevices.errors.update")}
        </text>
      ) : null}
    </>
  );
}
