import { backendClient } from "@/platform/backend/backend-client";
import { isExecutionDeviceSelectable } from "./device-remote-execution";

const WAIT_MS = 10 * 60_000;

let endWait: (() => void) | null = null;

export const cancelMoveWhenAllowed = (): void => endWait?.();

export const moveWhenAllowed = (deviceId: string, handlers: { onAllowed: () => void; onDeclined: () => void }): void => {
  cancelMoveWhenAllowed();
  let ended = false;
  let asked = false;
  let stop: () => void = () => undefined;
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(expiry);
    stop();
    if (endWait === end) endWait = null;
  };
  const expiry = setTimeout(end, WAIT_MS);
  endWait = end;
  stop = backendClient.watch("devices.list", {}, ({ devices }) => {
    if (ended) return;
    const device = devices.find((listed) => listed.deviceId === deviceId);
    if (!device) {
      end();
    } else if (isExecutionDeviceSelectable(device)) {
      end();
      handlers.onAllowed();
    } else if (device.remoteExecution === "asking") {
      asked = true;
    } else if (asked && device.remoteExecution === "declined") {
      end();
      handlers.onDeclined();
    }
  });
  if (ended) stop();
};
