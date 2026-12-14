import path from "node:path";
import { readPrivateJsonValueSync, writePrivateFile } from "@stella/node-shared/shared/private-fs.js";

import {
  GOOGLE_WORKSPACE_TOOL_ALLOWLIST,
  type GoogleWorkspaceToolName,
} from "../google-workspace/tool-allowlist.js";
import { GOOGLE_WORKSPACE_TOOL_METADATA } from "../google-workspace/google-workspace-tool-metadata.js";
import { getConnectorStateRoot } from "./state.js";
import type { ConnectorToolInfo } from "./types.js";

export type NativeConnectorCatalogEntry = {
  id: string;
  name: string;
  category: string;
  auth: readonly string[];
  availability: "ready";
  provider: "google-workspace";
  localExecution: "production-ready";
  toolPrefix: string;
  description: string;
  iconUrl?: string;
  connectable: boolean;
};

type NativeConnectorStateEntry = {
  enabled: boolean;
  enabledAt?: number;
  provider?: NativeConnectorCatalogEntry["provider"];
  updatedAt: number;
};

type NativeConnectorStateFile = {
  version: 1;
  integrations: Record<string, NativeConnectorStateEntry>;
};

const STATE_FILE = "native-integrations.json";

const GOOGLE_WORKSPACE_CONNECTOR_CATALOG: NativeConnectorCatalogEntry[] = [
  {
    id: "gmail",
    name: "Gmail",
    category: "email",
    auth: ["OAUTH2"],
    availability: "ready",
    provider: "google-workspace",
    localExecution: "production-ready",
    toolPrefix: "gmail.",
    connectable: true,
    description: "Search, read, label, draft, and send Gmail messages.",
  },
  {
    id: "googlecalendar",
    name: "Google Calendar",
    category: "scheduling & booking",
    auth: ["OAUTH2"],
    availability: "ready",
    provider: "google-workspace",
    localExecution: "production-ready",
    toolPrefix: "calendar.",
    connectable: true,
    description:
      "List calendars, create events, update events, and find free time.",
  },
  {
    id: "googledocs",
    name: "Google Docs",
    category: "documents",
    auth: ["OAUTH2"],
    availability: "ready",
    provider: "google-workspace",
    localExecution: "production-ready",
    toolPrefix: "docs.",
    connectable: true,
    description: "Create, read, edit, comment on, and format Google Docs.",
  },
  {
    id: "googledrive",
    name: "Google Drive",
    category: "file management & storage",
    auth: ["OAUTH2"],
    availability: "ready",
    provider: "google-workspace",
    localExecution: "production-ready",
    toolPrefix: "drive.",
    connectable: true,
    description:
      "Search Drive, create folders, download files, and rename files.",
  },
];

export const buildNativeConnectorCatalog = () => [...GOOGLE_WORKSPACE_CONNECTOR_CATALOG];

const statePath = (stellaAppDir: string) =>
  path.join(getConnectorStateRoot(stellaAppDir), STATE_FILE);

const readState = async (
  stellaAppDir: string,
): Promise<NativeConnectorStateFile> => {
  try {
    const parsed = readPrivateJsonValueSync(statePath(stellaAppDir)) as NativeConnectorStateFile | undefined;
    if (parsed?.version === 1 && parsed.integrations) return parsed;
  } catch {
  }
  return { version: 1, integrations: {} };
};

const writeState = async (
  stellaAppDir: string,
  state: NativeConnectorStateFile,
) => {
  const filePath = statePath(stellaAppDir);
  await writePrivateFile(filePath, `${JSON.stringify(state, null, 2)}\n`);
};

export const getNativeConnectorCatalogEntry = (id: string) =>
  GOOGLE_WORKSPACE_CONNECTOR_CATALOG.find((entry) => entry.id === id);

export const getNativeConnectorTools = (
  entry: NativeConnectorCatalogEntry,
): ConnectorToolInfo[] => {
  return GOOGLE_WORKSPACE_TOOL_ALLOWLIST.filter((toolName) =>
    toolName.startsWith(entry.toolPrefix),
  ).map((toolName) => {
    const meta =
      GOOGLE_WORKSPACE_TOOL_METADATA[toolName as GoogleWorkspaceToolName];
    return {
      name: toolName,
      title: toolName,
      description: meta?.description,
      inputSchema: meta?.parameters,
    };
  });
};

// Older releases shared an enabled bit between server and local integrations.
// Only the IDs in the filtered server cache were routed remotely. Never grant
// those IDs access to a different local Workspace account on upgrade.
const needsLocalEnable = (stellaAppDir: string, id: string, stored?: NativeConnectorStateEntry) => {
  if (!stored?.enabled || stored.provider === "google-workspace") return false;
  const cache = readPrivateJsonValueSync(
    path.join(getConnectorStateRoot(stellaAppDir), "catalog-cache.json"),
  ) as { entries?: { id?: unknown }[] } | undefined;
  return Array.isArray(cache?.entries) && cache.entries.some((row) => row?.id === id);
};

const describeConnector = (
  stellaAppDir: string,
  entry: NativeConnectorCatalogEntry,
  stored?: NativeConnectorStateEntry,
) => {
  const toolCount = getNativeConnectorTools(entry).length;
  const needsReconnect = needsLocalEnable(stellaAppDir, entry.id, stored);
  return {
    ...entry,
    enabled: stored?.enabled === true && !needsReconnect,
    needsReconnect,
    enabledAt: stored?.enabledAt,
    oauthSetupStatus: "ready" as const,
    oauthSetupMessage: "Ready to connect.",
    toolCount,
    actionCount: toolCount,
    catalogToolCount: toolCount,
  };
};

export const listNativeConnectors = async (stellaAppDir: string) => {
  const state = await readState(stellaAppDir);
  return GOOGLE_WORKSPACE_CONNECTOR_CATALOG.map((entry) =>
    describeConnector(stellaAppDir, entry, state.integrations[entry.id]),
  );
};

export const isNativeConnectorEnabled = async (stellaAppDir: string, id: string) => {
  const state = await readState(stellaAppDir);
  const stored = state.integrations[id];
  return stored?.enabled === true && !needsLocalEnable(stellaAppDir, id, stored);
};

export const setNativeConnectorEnabled = async (stellaAppDir: string, id: string, enabled: boolean) => {
  const entry = getNativeConnectorCatalogEntry(id);
  if (!entry) throw new Error(`Unknown native integration: ${id}`);
  const state = await readState(stellaAppDir);
  const now = Date.now();
  state.integrations[id] = {
    ...state.integrations[id],
    enabled,
    provider: entry.provider,
    ...(enabled ? { enabledAt: state.integrations[id]?.enabledAt ?? now } : {}),
    updatedAt: now,
  };
  await writeState(stellaAppDir, state);
  return describeConnector(stellaAppDir, entry, state.integrations[id]);
};
