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

/**
 * Edits the configured commands under the credential authority's lock, the
 * same one a removal holds while it checks references and deletes
 * credentials, so an add never lands between that check and the delete.
 * Removal itself is `removeConnectorWithCredentials` (oauth.ts).
 */
export const updateConfiguredConnectorCommands = async (
  stellaAppDir: string,
  edit: (commands: ConnectorCommandConfig[]) => ConnectorCommandConfig[],
) => {
  // The credential store (its file mutex and timers) loads here, not at runtime boot.
  const { withConnectorCredentialAuthority } = await import("@stella/node-shared/connectors/token-store.js");
  return withConnectorCredentialAuthority(stellaAppDir, async () => {
    const next = edit(await listConfiguredConnectorCommands(stellaAppDir));
    await writeConfiguredEntries(getConfiguredCommandsPath(stellaAppDir), CONNECTOR_COMMANDS_FIELD, next);
    return next;
  });
};
