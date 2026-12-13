import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { getNativeConnectorReadiness } from "../../connectors/connection-status.js";
import { scoreConnectorMatch } from "../../connectors/discovery.js";
import { buildNativeConnectorCatalog, type NativeConnectorCatalogEntry } from "../../connectors/native-integrations.js";
import type { ToolDefinition } from "../types.js";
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
  type ConnectorStatusAccount,
} from "./connector-status-def.js";
import { listConnectorAccounts } from "../../connectors/accounts.js";
import { finishBackendConnect } from "../../connectors/backend-accounts.js";
import { GOOGLE_WORKSPACE_ACCOUNTS } from "../../google-workspace/accounts.js";

export { CONNECTOR_STATUS_TOOL_NAME };

export type ConnectorConnectionRequester = (
  payload: {
    id: string;
    name: string;
    description?: string;
    iconUrl?: string;
    category?: string;
    reason?: string;
    conversationId?: string;
    addAccount?: boolean;
  },
  signal?: AbortSignal,
) => Promise<
  | { ok: true; status: "connected" | "already_connected" }
  | {
      ok: false;
      reason: "declined" | "cancelled" | "timeout" | "unsupported" | string;
    }
>;

export type ConnectorStatusToolOptions = {
  stellaDataDir: string;
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
  requestConnectorConnection?: ConnectorConnectionRequester;
};

const tokenize = (value: string): string[] => [
  ...new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .map((token) => token.trim())
      .filter((token) => token.length > 1),
  ),
];

const resolveEntry = (
  catalog: readonly NativeConnectorCatalogEntry[],
  query: string,
): {
  entry: NativeConnectorCatalogEntry | null;
  suggestions: NativeConnectorCatalogEntry[];
} => {
  const normalized = query.trim().toLowerCase();
  const exact = catalog.find(
    (entry) =>
      entry.id === normalized || entry.name.trim().toLowerCase() === normalized,
  );
  if (exact) return { entry: exact, suggestions: [] };
  const tokens = tokenize(query);
  const ranked = catalog
    .map((entry) => ({ entry, score: scoreConnectorMatch(tokens, entry) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score);
  if (ranked.length > 0 && ranked[0]!.score >= 20) {
    return { entry: ranked[0]!.entry, suggestions: [] };
  }
  return {
    entry: null,
    suggestions: ranked.slice(0, 3).map(({ entry }) => entry),
  };
};

const connectorAccounts = async (
  options: ConnectorStatusToolOptions,
  entry: NativeConnectorCatalogEntry,
): Promise<{ multiAccount: boolean; accounts: ConnectorStatusAccount[] }> => {
  if (entry.provider === "google-workspace") {
    const accounts = await listConnectorAccounts(
      options.stellaDataDir,
      GOOGLE_WORKSPACE_ACCOUNTS,
    ).catch(() => []);
    return { multiAccount: true, accounts };
  }
  return { multiAccount: false, accounts: [] };
};

export const createConnectorStatusTool = (
  options: ConnectorStatusToolOptions,
): ToolDefinition => ({
  name: CONNECTOR_STATUS_TOOL_NAME,
  replay: CONNECTOR_STATUS_TOOL_REPLAY,
  label: CONNECTOR_STATUS_TOOL_LABEL,
  workingText: CONNECTOR_STATUS_TOOL_WORKING_TEXT,
  agentTypes: [AGENT_IDS.ORCHESTRATOR],
  awaitsUser: true,
  demoted: { searchTerms: CONNECTOR_STATUS_SEARCH_TERMS },
  description: CONNECTOR_STATUS_TOOL_DESCRIPTION,
  parameters: CONNECTOR_STATUS_TOOL_PARAMETERS,
  execute: async (args, context, extras) => {
    const connectCode =
      typeof args.connect_code === "string" ? args.connect_code.trim() : "";
    if (connectCode) {
      const auth = options.getCloudBackendAuth?.();
      if (!auth) return { error: "Sign in to Stella to use a Google connect code." };
      try {
        const { email } = await finishBackendConnect(auth, connectCode);
        return {
          result: `${email} is connected to Google for this user's cloud tasks.`,
        };
      } catch (error) {
        return {
          error: error instanceof Error && error.message ? error.message : "That code didn't work.",
        };
      }
    }
    const query =
      typeof args.connector === "string" ? args.connector.trim() : "";
    if (!query) {
      return { error: "connector is required (id or name)." };
    }
    const reason =
      typeof args.reason === "string" && args.reason.trim()
        ? args.reason.trim()
        : undefined;
    const requestedAccount =
      typeof args.account === "string" && args.account.trim()
        ? args.account.trim()
        : undefined;

    const { entry, suggestions } = resolveEntry(buildNativeConnectorCatalog(), query);
    if (!entry) {
      const hint =
        suggestions.length > 0
          ? ` Closest matches: ${suggestions
              .map((candidate) => `${candidate.name} (\`${candidate.id}\`)`)
              .join(", ")}.`
          : "";
      return {
        error: `No native connector matched "${query}".${hint} If no connector fits, proceed via the browser/computer fallback.`,
      };
    }

    const state = await getNativeConnectorReadiness(
      options.stellaDataDir,
      entry,
    );
    const toolCount = state.toolCount;
    const executable = state.executable;
    const { multiAccount, accounts } = await connectorAccounts(options, entry);
    const addAccount = args.add_account === true && multiAccount;
    const diagnostics = {
      id: entry.id,
      catalogSource: "bundled",
      provider: entry.provider,
      enabled: state.enabled,
      providerStatus: state.authStatus,
      accountVerified: state.accountVerified,
      toolCount,
      executable,
      ...(multiAccount ? { accounts } : {}),
    };
    if (executable && requestedAccount && !addAccount && accounts.length > 0) {
      if (!findConnectorStatusAccount(accounts, requestedAccount)) {
        return {
          result: `${entry.name} has no connected account ${requestedAccount}.${connectorAccountsText(accounts)} To add it, call connector_status again with add_account: true (only if the user wants it connected).`,
          details: { ...diagnostics, status: "account_not_connected" },
        };
      }
    }
    if (executable && !addAccount) {
      return {
        result: `${connectorConnectedText(entry.name, entry.id)}${connectorAccountsText(accounts)}`,
        details: { ...diagnostics, status: "executable" },
      };
    }

    if (toolCount === 0) {
      return {
        result: connectorNotConnectedText(entry.name, "it has no tools it can run"),
        details: { ...diagnostics, status: "not_executable" },
      };
    }

    if (!entry.connectable || !options.requestConnectorConnection) {
      return {
        result: connectorNotConnectedText(entry.name, "it can't be connected from here"),
        details: {
          ...diagnostics,
          status: "not_connected",
          reason: "flow_unavailable",
        },
      };
    }

    const outcome = await options.requestConnectorConnection(
      {
        id: entry.id,
        name: entry.name,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.iconUrl ? { iconUrl: entry.iconUrl } : {}),
        ...(entry.category ? { category: entry.category } : {}),
        ...(reason ? { reason } : {}),
        ...(context?.conversationId
          ? { conversationId: context.conversationId }
          : {}),
        ...(addAccount ? { addAccount: true } : {}),
      },
      extras?.signal,
    );

    if (outcome.ok) {
      const updated = await connectorAccounts(options, entry).catch(() => ({
        accounts: [] as ConnectorStatusAccount[],
      }));
      return {
        result: `${connectorConnectedText(entry.name, entry.id)} The user approved the card.${connectorAccountsText(updated.accounts)}`,
        details: { id: entry.id, status: "connected", accounts: updated.accounts },
      };
    }
    if (outcome.reason === "declined") {
      return {
        result: connectorNotConnectedText(entry.name, "the user declined"),
        details: { id: entry.id, status: "declined" },
      };
    }
    if (outcome.reason === "cancelled" && extras?.signal?.aborted) {
      return {
        result: connectorNotConnectedText(entry.name, "the turn was canceled"),
        details: {
          id: entry.id,
          status: "not_connected",
          reason: "turn_cancelled",
        },
      };
    }
    if (outcome.reason === "cancelled" || outcome.reason === "timeout") {
      return {
        result: connectorNotConnectedText(
          entry.name,
          outcome.reason === "timeout" ? "the card went unanswered" : "the user dismissed the card",
        ),
        details: {
          id: entry.id,
          status: "not_connected",
          reason: outcome.reason === "timeout" ? "timeout" : "dismissed",
        },
      };
    }
    return {
      error: connectorNotConnectedText(entry.name, `the connect flow failed (${outcome.reason})`),
      details: {
        id: entry.id,
        status: "not_connected",
        reason: outcome.reason,
      },
    };
  },
});
