import { agentHasCapability } from "@stella/contracts/agent-runtime";
import { wrapSystemReminder } from "@stella/contracts/system-reminders";

import { loadHomeAgentsWithMetadata } from "../agents/agents.js";
import { getNativeConnectorConnectionState } from "../connectors/connection-status.js";
import {
  getConnectorKeywordIndex,
  matchConnectorsInMessage,
} from "../connectors/keyword-index.js";
import type { NativeConnectorCatalogEntry } from "../connectors/native-integrations.js";
import { createRuntimeLogger } from "../debug.js";
import type { RuntimeStore } from "../storage/runtime-store.js";

export const createExtensionRuntimeApi = (options: {
  stellaDataDir: string;
  stellaAppDir: string;
  store: RuntimeStore;
}) => ({
  loadHomeAgents(metadataDir: string | URL) {
    return loadHomeAgentsWithMetadata(options.stellaDataDir, metadataDir);
  },
  agentHasCapability,
  wrapSystemReminder,
  createLogger: createRuntimeLogger,
  connectors: {
    async match(prompt: string): Promise<NativeConnectorCatalogEntry[]> {
      const index = getConnectorKeywordIndex();
      return matchConnectorsInMessage(index, prompt);
    },
    getConnectionState(entry: NativeConnectorCatalogEntry) {
      return getNativeConnectorConnectionState(options.stellaDataDir, entry);
    },
  },
});

export type ExtensionRuntimeApi = ReturnType<typeof createExtensionRuntimeApi>;
