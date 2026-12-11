import type {
  CloudConnectorConnectDecision,
  CloudConnectorConnectDecisionResult,
  CloudConnectorConnectRequest,
} from "../cloud-connector-connect.js";

export const X_OAUTH_CALLBACK_PATH = "/api/x/oauth_callback";
export const X_FINISH_CONNECT_PATH = "/api/x/finish";
export const GOOGLE_OAUTH_CALLBACK_PATH = "/api/google/oauth_callback";
export const FINISH_CONNECT_PATH = "/api/native-integrations/finish-connect";

const CONNECT_CLAIM_HOST = "connect";
const CONNECT_CODE_PATTERN = /^[0-9A-Za-z]{4}(-?[0-9A-Za-z]{4}){2}$/u;

export const connectClaimLink = (code: string): string =>
  `stella://${CONNECT_CLAIM_HOST}?code=${encodeURIComponent(code)}`;

export const parseConnectClaimLink = (raw: string): string | null => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const scheme = url.protocol.replace(/:$/u, "").toLowerCase();
  if (scheme !== "stella" && scheme !== "stella-mobile") return null;
  const host = url.hostname || url.pathname.replace(/^\/+/u, "").split("/")[0];
  if (host?.toLowerCase() !== CONNECT_CLAIM_HOST) return null;
  const code = (url.searchParams.get("code") ?? "").trim();
  return CONNECT_CODE_PATTERN.test(code) ? code : null;
};

export type IntegrationConnector = {
  type: "composio" | "stella";
  toolkit: string;
  actionNamespace?: string;
  provider?: string;
};

export type IntegrationCatalogEntry = {
  id: string;
  name: string;
  provider: string;
  category: string;
  auth: string[];
  catalogToolCount: number;
  description: string;
  sourceUrl?: string;
  iconUrl?: string;
  status: string;
  enabled: boolean;
  updatedAt: number;
  connector?: IntegrationConnector;
};

export type IntegrationAction = {
  name: string;
  title?: string;
  description?: string;
  annotations?: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    source: "composio_tool_tags";
  };
  revision: string;
  inputSchema: Record<string, unknown>;
};

export type IntegrationActionsPage = {
  id: string;
  actionCount: number;
  updatedAt: number;
  actions: IntegrationAction[];
  nextCursor: string | null;
};

export type XConnection = {
  xUserId: string;
  username: string;
  name?: string;
  scopes: string[];
  updatedAt: number;
  accessTokenExpiresAt?: number;
};

export type IntegrationAccount = {
  id: string;
  email?: string;
  label: string;
  primary: boolean;
  connected: boolean;
};

export type IntegrationConnection = {
  id: string;
  connected: boolean;
  multiAccount?: boolean;
  accounts?: IntegrationAccount[];
};

export const integrationSupportsMultipleAccounts = (id: string): boolean => {
  const normalized = id.trim().toLowerCase();
  return normalized === "gmail" || (normalized.startsWith("google") && normalized !== "googleads");
};

export type GoogleConnectionProvider = "stella" | "composio";

export type GoogleProviderState = {
  provider: GoogleConnectionProvider;
  composioConnected: string[];
};

export const isGoogleIntegration = (id: string): boolean => {
  const normalized = id.trim().toLowerCase();
  return normalized === "gmail" || (normalized.startsWith("google") && normalized !== "googleads");
};

export type IntegrationCalls = {
  "integrations.catalog": {
    args: Record<string, never>;
    result: { integrations: IntegrationCatalogEntry[] };
  };
  "integrations.actions": {
    args: { id: string; action?: string; query?: string; cursor?: string; limit?: number };
    result: IntegrationActionsPage;
  };
  "integrations.connections": {
    args: Record<string, never>;
    result: { connections: IntegrationConnection[] };
  };
  "integrations.status": {
    args: { id: string };
    result: { connected: boolean; accounts?: IntegrationAccount[] };
  };
  "integrations.connectLink": {
    args: { id: string; addAccount?: boolean };
    result: { url: string };
  };
  "integrations.run": {
    args: {
      id: string;
      action: string;
      input: Record<string, unknown>;
      /**
       * One id per intended effect: a repeat within `INTEGRATION_REQUEST_ID_HORIZON_MS` of its last try replays
       * the recorded outcome (or `IntegrationRunAlreadyCompleted`) instead of acting again.
       */
      requestId: string;
      account?: string;
    };
    result: unknown;
  };
  "integrations.finishConnect": {
    args: { connectCode: string };
    result: { email: string };
  };
  "integrations.googleProvider": {
    args: Record<string, never>;
    result: GoogleProviderState;
  };
  "integrations.setGoogleProvider": {
    args: { provider: GoogleConnectionProvider };
    result: GoogleProviderState;
  };
  "integrations.setPrimaryAccount": {
    args: { id: string; account: string };
    result: { accounts: IntegrationAccount[] };
  };
  "integrations.removeAccount": {
    args: { id: string; account: string };
    result: { accounts: IntegrationAccount[] };
  };
  "connect.decide": {
    args: {
      requestId: string;
      expectedRevision: number;
      decisionRequestId: string;
      decision: CloudConnectorConnectDecision;
    };
    result: CloudConnectorConnectDecisionResult;
  };
  "x.connectUrl": {
    args: Record<string, never>;
    result: { url: string; expiresAt: number };
  };
  "x.finishConnect": {
    args: { connectCode: string };
    result: { username: string };
  };
  "slack.redeemInstallClaim": {
    args: { code: string };
    result: { teamId: string; installer: string } | null;
  };
  "x.connections": {
    args: Record<string, never>;
    result: { connections: XConnection[] };
  };
  "x.request": {
    args: {
      method?: string;
      path: string;
      query?: Record<string, unknown>;
      body?: unknown;
    };
    result: { status: number; payload: unknown };
  };
};

export type IntegrationViews = {
  "connect.pending": {
    args: Record<string, never>;
    result: CloudConnectorConnectRequest[];
  };
};

/**
 * How long an integration request id is honoured after its last try. Within it a repeat never acts twice:
 * it replays the result, reports that the request already completed, or refuses while the outcome is unknown.
 */
export const INTEGRATION_REQUEST_ID_HORIZON_MS = 30 * 24 * 60 * 60_000;

/** The answer to a repeat of a request that already completed once its full result is no longer kept. */
export type IntegrationRunAlreadyCompleted = {
  status: "already_completed";
  resultAvailable: false;
  message: string;
};
