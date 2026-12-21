import type { TSchema } from "@sinclair/typebox";
import {
  CONNECTOR_STATUS_SEARCH_TERMS,
  CONNECTOR_STATUS_TOOL_DESCRIPTION,
  CONNECTOR_STATUS_TOOL_LABEL,
  CONNECTOR_STATUS_TOOL_NAME,
  CONNECTOR_STATUS_TOOL_PARAMETERS,
  CONNECTOR_STATUS_TOOL_REPLAY,
  CONNECTOR_STATUS_TOOL_WORKING_TEXT,
  connectorAccountsText,
  connectorConnectedText,
  connectorNotConnectedText,
  findConnectorStatusAccount,
} from "@stella/runtime/kernel/tools/defs/connector-status-def.js";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import {
  resolveCloudConnectorEntry,
  type CloudConnectorCatalogEntry,
  type CloudConnectorDirectory,
} from "./cloud-connect-client.js";

export type CloudConnectorConnectionRequest = Readonly<{
  id: string;
  name: string;
  description?: string;
  iconUrl?: string;
  category?: string;
  reason?: string;
  addAccount?: boolean;
}>;

export type CloudConnectorConnectionOutcome =
  | Readonly<{ ok: true; status: "connected" | "already_connected" }>
  | Readonly<{
      ok: false;
      reason: "declined" | "cancelled" | "timeout" | "unsupported" | string;
    }>;

export type CloudConnectorConnectionRequester = (
  request: CloudConnectorConnectionRequest,
  signal?: AbortSignal,
) => Promise<CloudConnectorConnectionOutcome>;

export type CloudConnectorStatusToolOptions = Readonly<{
  directory: CloudConnectorDirectory;
  requestConnection?: CloudConnectorConnectionRequester;
  finishConnect?: (connectCode: string) => Promise<{ email: string }>;
}>;

const text = (value: string, details: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text" as const, text: value }],
  details,
  ...(isError ? { isError: true } : {}),
});

const diagnosticsFor = (
  entry: CloudConnectorCatalogEntry,
  connected: boolean,
) => ({
  id: entry.id,
  toolCount: entry.catalogToolCount,
  connected,
});

export const createCloudConnectorStatusTool = (
  options: CloudConnectorStatusToolOptions,
): CloudCodeSourceAgentTool => ({
  name: CONNECTOR_STATUS_TOOL_NAME,
  replay: CONNECTOR_STATUS_TOOL_REPLAY,
  label: CONNECTOR_STATUS_TOOL_LABEL,
  workingText: CONNECTOR_STATUS_TOOL_WORKING_TEXT,
  description: `${CONNECTOR_STATUS_TOOL_DESCRIPTION} Stella Cloud also supports Google Sheets and Google Tasks.`,
  parameters: CONNECTOR_STATUS_TOOL_PARAMETERS as unknown as TSchema,
  demoted: { searchTerms: [...CONNECTOR_STATUS_SEARCH_TERMS, "sheets", "tasks"] },
  execute: async (_toolCallId, params, signal) => {
    const args = params as {
      connector?: unknown;
      reason?: unknown;
      account?: unknown;
      add_account?: unknown;
      connect_code?: unknown;
    };
    const connectCode = typeof args.connect_code === "string" ? args.connect_code.trim() : "";
    if (connectCode) {
      if (!options.finishConnect) {
        return text("Connect codes can't be redeemed here.", {}, true);
      }
      try {
        const { email } = await options.finishConnect(connectCode);
        const gmail = await options.directory
          .connection("gmail", { refresh: true })
          .catch(() => undefined);
        return text(
          `${email} is now connected to Google for this user. Its Google tools work now: await tools.$search({ query: "Gmail" }).${connectorAccountsText(gmail?.accounts ?? [])}`,
          { status: "connected", account: email, ...(gmail?.accounts ? { accounts: gmail.accounts } : {}) },
        );
      } catch (error) {
        return text(
          error instanceof Error && error.message ? error.message : "That code didn't work.",
          { status: "not_connected", reason: "connect_code_rejected" },
          true,
        );
      }
    }
    const requestedAccount =
      typeof args.account === "string" && args.account.trim()
        ? args.account.trim()
        : undefined;
    const query =
      typeof args.connector === "string" ? args.connector.trim() : "";
    if (!query) {
      return text("connector is required (id or name).", {}, true);
    }
    const reason =
      typeof args.reason === "string" && args.reason.trim()
        ? args.reason.trim()
        : undefined;

    const catalog = await options.directory.catalog();
    const { entry, suggestions } = resolveCloudConnectorEntry(catalog, query);
    if (!entry) {
      const hint =
        suggestions.length > 0
          ? ` Closest matches: ${suggestions
              .map((candidate) => `${candidate.name} (\`${candidate.id}\`)`)
              .join(", ")}.`
          : "";
      return text(
        `No Google connector matched "${query}".${hint} If no connector fits, proceed via the browser/computer fallback.`,
        {},
        true,
      );
    }

    const connection = await options.directory.connection(entry.id, {
      refresh: true,
    });
    const connected = connection?.connected === true;
    const accounts = connection?.accounts ?? [];
    const addAccount =
      args.add_account === true && connection?.multiAccount === true;
    const diagnostics = {
      ...diagnosticsFor(entry, connected),
      ...(connection?.multiAccount ? { accounts } : {}),
    };
    if (connected && requestedAccount && !addAccount) {
      const match = findConnectorStatusAccount(accounts, requestedAccount);
      if (!match) {
        return text(
          `${entry.name} has no connected account ${requestedAccount}.${connectorAccountsText(accounts)} To add it, call connector_status again with add_account: true (only if the user wants it connected).`,
          { ...diagnostics, status: "account_not_connected" },
        );
      }
    }
    if (connected && !addAccount) {
      return text(
        `${connectorConnectedText(entry.name, entry.id)}${connectorAccountsText(accounts)}`,
        { ...diagnostics, status: "executable" },
      );
    }

    if (entry.catalogToolCount === 0) {
      return text(
        connectorNotConnectedText(entry.name, "it has no tools it can run"),
        { ...diagnostics, status: "not_executable" },
      );
    }

    if (!options.requestConnection) {
      return text(
        connectorNotConnectedText(entry.name, "it can't be connected from here"),
        { ...diagnostics, status: "not_connected", reason: "flow_unavailable" },
      );
    }

    const outcome = await options.requestConnection(
      {
        id: entry.id,
        name: entry.name,
        description: entry.description,
        ...(entry.iconUrl ? { iconUrl: entry.iconUrl } : {}),
        category: entry.category,
        ...(reason ? { reason } : {}),
        ...(addAccount ? { addAccount: true } : {}),
      },
      signal,
    );

    if (outcome.ok) {
      const updated = await options.directory
        .connection(entry.id, { refresh: true })
        .catch(() => undefined);
      return text(
        `${connectorConnectedText(entry.name, entry.id)} The user approved the card.${connectorAccountsText(updated?.accounts ?? [])}`,
        { id: entry.id, status: "connected", ...(updated?.accounts ? { accounts: updated.accounts } : {}) },
      );
    }
    if (outcome.reason === "declined") {
      return text(
        connectorNotConnectedText(entry.name, "the user declined"),
        { id: entry.id, status: "declined" },
      );
    }
    if (outcome.reason === "cancelled" && signal?.aborted) {
      return text(
        connectorNotConnectedText(entry.name, "the turn was canceled"),
        { id: entry.id, status: "not_connected", reason: "turn_cancelled" },
      );
    }
    if (outcome.reason === "unclaimed") {
      return text(
        `${connectorNotConnectedText(entry.name, "the user signed in to Google, but the connect code on the page they landed on hasn't reached Stella")} Ask them to paste that code into this chat, then call connector_status with connect_code set to it.`,
        { id: entry.id, status: "not_connected", reason: "unclaimed" },
      );
    }
    if (outcome.reason === "unfinished") {
      return text(
        `${connectorNotConnectedText(entry.name, "the user opened Google sign-in but it hasn't reached Stella yet")} If they finished signing in, the page they landed on shows a connect code: ask them to paste it into this chat, then call connector_status with connect_code set to it.`,
        { id: entry.id, status: "not_connected", reason: "unfinished" },
      );
    }
    if (outcome.reason === "cancelled" || outcome.reason === "timeout") {
      return text(
        connectorNotConnectedText(
          entry.name,
          outcome.reason === "timeout" ? "the card went unanswered" : "the user dismissed the card",
        ),
        {
          id: entry.id,
          status: "not_connected",
          reason: outcome.reason === "timeout" ? "timeout" : "dismissed",
        },
      );
    }
    return text(
      connectorNotConnectedText(entry.name, `the connect flow failed (${outcome.reason})`),
      { id: entry.id, status: "not_connected", reason: outcome.reason },
      true,
    );
  },
});
