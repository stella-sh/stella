import {
  configuredApiConnectorsPath,
  configuredCommandsPath,
  connectorStateRoot,
  CONNECTOR_APIS_FIELD,
  CONNECTOR_COMMANDS_FIELD,
  readConfiguredEntries,
  writeConfiguredEntries,
} from "@stella/node-shared/connectors/connector-config.js";

import type { ApiConnectorConfig, ConnectorCommandConfig } from "./types.js";

export const getConnectorStateRoot = connectorStateRoot;

export const getConfiguredCommandsPath = configuredCommandsPath;

export const getConfiguredApiConnectorsPath = configuredApiConnectorsPath;

export const listConfiguredConnectorCommands = async (
  stellaAppDir: string,
): Promise<ConnectorCommandConfig[]> =>
  readConfiguredEntries<ConnectorCommandConfig>(
    getConfiguredCommandsPath(stellaAppDir),
    CONNECTOR_COMMANDS_FIELD,
  );

export const listConfiguredApiConnectors = async (
  stellaAppDir: string,
): Promise<ApiConnectorConfig[]> =>
  readConfiguredEntries<ApiConnectorConfig>(
    getConfiguredApiConnectorsPath(stellaAppDir),
    CONNECTOR_APIS_FIELD,
  );

export const updateConfiguredConnectorCommands = async (
  stellaAppDir: string,
  edit: (commands: ConnectorCommandConfig[]) => ConnectorCommandConfig[],
) => {
  const { withConnectorCredentialAuthority } = await import("@stella/node-shared/connectors/token-store.js");
  return withConnectorCredentialAuthority(stellaAppDir, async () => {
    const next = edit(await listConfiguredConnectorCommands(stellaAppDir));
    await writeConfiguredEntries(getConfiguredCommandsPath(stellaAppDir), CONNECTOR_COMMANDS_FIELD, next);
    return next;
  });
};
