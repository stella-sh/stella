import { uiState } from "../ui-state";
import { getDesktopApi } from "./api";

const DEVICE_ID_KEY = "Stella.deviceId";

let cachedDeviceId: string | null = null;

/** This computer's id without asking the host: undefined until it has been read once. */
export const peekDeviceId = (): string | undefined => cachedDeviceId ?? uiState.getItem(DEVICE_ID_KEY) ?? undefined;

export const writeLocalDeviceId = (deviceId: string) => {
  cachedDeviceId = deviceId;
  uiState.setItem(DEVICE_ID_KEY, deviceId);
};

export const getOrCreateDeviceId = async () => {
  if (cachedDeviceId) {
    return cachedDeviceId;
  }

  const api = getDesktopApi();
  if (!api?.system?.getDeviceId) {
    throw new Error("Stella device identity is unavailable.");
  }

  const fromHost = await api.system.getDeviceId();
  if (!fromHost) {
    throw new Error("Stella device identity is unavailable.");
  }

  writeLocalDeviceId(fromHost);
  return fromHost;
};

export const getDeviceIdOrNull = async (): Promise<string | null> => {
  try {
    return await getOrCreateDeviceId();
  } catch {
    return null;
  }
};
