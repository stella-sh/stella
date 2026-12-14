import {
  getNativeConnectorTools,
  isNativeConnectorEnabled,
  type NativeConnectorCatalogEntry,
} from "./native-integrations.js";
import { hasConnectorAccount } from "./accounts.js";
import { GOOGLE_WORKSPACE_ACCOUNTS } from "../google-workspace/accounts.js";

export type NativeConnectorAuthStatus = "connected" | "not_logged_in";

export const nativeConnectorAuthStatus = async (
  stellaDataDir: string,
  entry: NativeConnectorCatalogEntry,
): Promise<NativeConnectorAuthStatus> => {
  if (entry.provider === "google-workspace") {
    return (await hasConnectorAccount(stellaDataDir, GOOGLE_WORKSPACE_ACCOUNTS))
      ? "connected"
      : "not_logged_in";
  }
  return "not_logged_in";
};

export type NativeConnectorConnectionState = {
  enabled: boolean;
  authStatus: NativeConnectorAuthStatus;
  connected: boolean;
  accountVerified: boolean;
};

export type NativeConnectorReadiness = NativeConnectorConnectionState & {
  toolCount: number;
  executable: boolean;
};

export const getNativeConnectorConnectionState = async (
  stellaDataDir: string,
  entry: NativeConnectorCatalogEntry,
): Promise<NativeConnectorConnectionState> => {
  const [enabled, authStatus] = await Promise.all([
    isNativeConnectorEnabled(stellaDataDir, entry.id),
    nativeConnectorAuthStatus(stellaDataDir, entry),
  ]);
  return {
    enabled,
    authStatus,
    connected: enabled && authStatus === "connected",
    accountVerified: authStatus === "connected",
  };
};

export const getNativeConnectorReadiness = async (
  stellaDataDir: string,
  entry: NativeConnectorCatalogEntry,
): Promise<NativeConnectorReadiness> => {
  const state = await getNativeConnectorConnectionState(stellaDataDir, entry);
  const toolCount = getNativeConnectorTools(entry).length;
  return {
    ...state,
    toolCount,
    executable: state.connected && toolCount > 0,
  };
};
