import path from "node:path";

import { readPrivateJsonFileSync, writePrivateFile } from "../shared/private-fs.js";

export type ConnectorConfigEntry = {
  id: string;
  auth?: { tokenKey?: string };
  env?: Record<string, string>;
};

export const CONNECTOR_COMMANDS_FIELD = "commands";
export const CONNECTOR_APIS_FIELD = "apis";

export const connectorStateRoot = (stellaAppDir: string) =>
  path.join(stellaAppDir, "connectors");

export const configuredCommandsPath = (stellaAppDir: string) =>
  path.join(connectorStateRoot(stellaAppDir), "commands.json");

export const configuredApiConnectorsPath = (stellaAppDir: string) =>
  path.join(connectorStateRoot(stellaAppDir), "api-connectors.json");

export class ConnectorConfigUnreadableError extends Error {
  readonly kind = "connector_config_unreadable" as const;
  constructor(
    readonly file: string,
    detail: string,
  ) {
    super(
      `The connector configuration ${path.basename(file)} could not be read (${detail}), so nothing was removed and no credential was deleted.`,
    );
    this.name = "ConnectorConfigUnreadableError";
  }
}

export const readConfiguredEntries = <T>(filePath: string, field: string): T[] => {
  let read: ReturnType<typeof readPrivateJsonFileSync>;
  try {
    read = readPrivateJsonFileSync(filePath);
  } catch {
    return [];
  }
  const value = read.kind === "ok" ? read.value : read.kind === "damaged" ? read.recovered : undefined;
  const entries = (value as Record<string, unknown> | null | undefined)?.[field];
  return Array.isArray(entries) ? (entries as T[]) : [];
};

export const readConfiguredEntriesStrict = <T>(filePath: string, field: string): T[] => {
  let read: ReturnType<typeof readPrivateJsonFileSync>;
  try {
    read = readPrivateJsonFileSync(filePath);
  } catch (error) {
    throw new ConnectorConfigUnreadableError(
      filePath,
      (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error)),
    );
  }
  if (read.kind === "missing") return [];
  if (read.kind === "damaged") throw new ConnectorConfigUnreadableError(filePath, read.error);
  const value = read.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConnectorConfigUnreadableError(filePath, "not a JSON object");
  }
  const entries = (value as Record<string, unknown>)[field];
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) {
    throw new ConnectorConfigUnreadableError(filePath, `"${field}" is not a list`);
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || typeof (entry as { id?: unknown }).id !== "string") {
      throw new ConnectorConfigUnreadableError(filePath, "an entry has no id");
    }
  }
  return entries as T[];
};

export const writeConfiguredEntries = async <T>(
  filePath: string,
  field: string,
  entries: T[],
): Promise<void> => {
  await writePrivateFile(filePath, `${JSON.stringify({ [field]: entries }, null, 2)}\n`);
};

const SECRET_PLACEHOLDER = /\$\{([a-zA-Z0-9_.-]+)\}/gu;

export const referencedTokenKeys = (
  commands: readonly ConnectorConfigEntry[],
  apis: readonly ConnectorConfigEntry[],
): Set<string> => {
  const keys = new Set<string>();
  for (const entry of [...commands, ...apis]) {
    if (entry.auth?.tokenKey) keys.add(entry.auth.tokenKey);
  }
  for (const command of commands) {
    for (const value of Object.values(command.env ?? {})) {
      if (typeof value !== "string") continue;
      for (const match of value.matchAll(SECRET_PLACEHOLDER)) keys.add(match[1]!);
    }
  }
  return keys;
};
