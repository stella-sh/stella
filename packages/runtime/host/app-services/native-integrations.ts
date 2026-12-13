import {
  setNativeConnectorEnabled,
  getNativeConnectorCatalogEntry,
  getNativeConnectorTools,
  listNativeConnectors,
  type NativeConnectorCatalogEntry,
} from "../../kernel/connectors/native-integrations.js";
import { deleteConnectorAccessTokens } from "../../kernel/connectors/oauth.js";
import {
  hasConnectorAccount,
  listConnectorAccounts,
  recordConnectorAccount,
  removeConnectorAccount,
  setPrimaryConnectorAccount,
} from "../../kernel/connectors/accounts.js";
import {
  GOOGLE_WORKSPACE_ACCOUNTS,
  newGoogleWorkspacePendingTokenKey,
} from "../../kernel/google-workspace/accounts.js";
import { loadConfig } from "../../kernel/google-workspace/config.js";
import { SCOPES as GOOGLE_WORKSPACE_SCOPES } from "../../kernel/google-workspace/scopes.js";

type SignInOutcome =
  | { ok: true }
  | { ok: false; reason: "cancelled" | "timeout" | "unsupported" | string };

export type NativeCredentialFlowOptions = {
  requestPreregisteredOAuth?: (payload: {
    tokenKey: string;
    displayName: string;
    clientId: string;
    authorizationEndpoint: string;
    tokenEndpoint?: string;
    responseType?: "code" | "token";
    scopes?: string[];
    resourceUrl?: string;
    oauthResource?: string | null;
    callbackUrl?: string;
    callbackId?: string;
    callbackMode?: "local" | "external";
    scopeSeparator?: string;
    usesPkce?: boolean;
    authorizationRedirectParam?: string;
    authorizationParams?: Record<string, string>;
    tokenRedirectParam?: string;
    tokenAuth?: "body" | "basic";
    tokenExchange?: {
      type: "backend";
      provider: string;
    };
    description?: string;
  }) => Promise<SignInOutcome>;
  getAuthToken?: () => Promise<string | null>;
  getBackendUrl?: () => string | null;
  abortSignal?: AbortSignal;
};

const readId = (payload: unknown) => {
  const id =
    payload && typeof payload === "object"
      ? (payload as { id?: unknown }).id
      : undefined;
  if (typeof id !== "string" || !id.trim()) {
    throw new Error("Missing integration id.");
  }
  return id.trim();
};

const googleWorkspaceConfigured = async (options: NativeCredentialFlowOptions) => {
  const backendUrl = options.getBackendUrl?.()?.trim().replace(/\/+$/u, "");
  if (!backendUrl) return false;
  const authToken = await options.getAuthToken?.();
  if (!authToken) return false;
  const response = await fetch(`${backendUrl}/api/native-oauth/providers`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${authToken}`,
    },
    signal: options.abortSignal
      ? AbortSignal.any([options.abortSignal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!response?.ok) return false;
  const payload = (await response.json().catch(() => null)) as {
    providers?: Array<{ id?: unknown }>;
  } | null;
  return payload?.providers?.some((provider) => provider.id === "google-workspace") ?? false;
};

const ensureNativeCredential = async (
  options: NativeCredentialFlowOptions,
  stellaAppDir: string,
  id: string,
  flow: { addAccount?: boolean } = {},
) => {
  const entry = getNativeConnectorCatalogEntry(id);
  if (entry?.provider === "google-workspace") {
    if (
      !flow.addAccount &&
      (await hasConnectorAccount(stellaAppDir, GOOGLE_WORKSPACE_ACCOUNTS))
    ) {
      return;
    }
    if (!options.requestPreregisteredOAuth) {
      throw new Error("Google Workspace connection is unavailable.");
    }
    const config = loadConfig();
    if (!(await googleWorkspaceConfigured(options))) {
      throw new Error("Google Workspace secure connection is not ready yet.");
    }
    const pendingTokenKey = newGoogleWorkspacePendingTokenKey();
    const connected = await options.requestPreregisteredOAuth({
      tokenKey: pendingTokenKey,
      displayName: "Google Workspace",
      clientId: config.clientId,
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: GOOGLE_WORKSPACE_SCOPES,
      authorizationParams: { prompt: "select_account consent" },
      tokenExchange: {
        type: "backend",
        provider: "google-workspace",
      },
      description:
        "Stella needs to open Google in your browser so you can sign in and approve Workspace access.",
    });
    if (!connected.ok) {
      await deleteConnectorAccessTokens(stellaAppDir, [pendingTokenKey]).catch(
        () => undefined,
      );
      throw new Error(
        `Could not connect Google Workspace: ${connected.reason}`,
      );
    }
    await recordConnectorAccount(
      stellaAppDir,
      GOOGLE_WORKSPACE_ACCOUNTS,
      pendingTokenKey,
    );
    return;
  }

  throw new Error(`Unknown native integration: ${id}`);
};

const readAccountArg = (payload: unknown) => {
  const account =
    payload && typeof payload === "object"
      ? (payload as { account?: unknown }).account
      : undefined;
  if (typeof account !== "string" || !account.trim()) {
    throw new Error("Missing account.");
  }
  return account.trim();
};

const listWithAccounts = async <T extends NativeConnectorCatalogEntry>(
  stellaAppDir: string,
  entries: T[],
) => {
  const accounts = await listConnectorAccounts(stellaAppDir, GOOGLE_WORKSPACE_ACCOUNTS);
  const connected = accounts.map(({ id, email, label, primary }) => ({
    id, ...(email ? { email } : {}), label, primary, connected: true,
  }));
  return entries.map((entry) => ({ ...entry, multiAccount: true, accounts: connected }));
};

export const listNativeIntegrationsWithAccounts = async (stellaAppDir: string) =>
  listWithAccounts(stellaAppDir, await listNativeConnectors(stellaAppDir));

export const changeNativeIntegrationAccountAndList = async (
  stellaAppDir: string,
  payload: unknown,
  change: "primary" | "remove",
) => {
  const id = readId(payload);
  const account = readAccountArg(payload);
  if (!getNativeConnectorCatalogEntry(id)) throw new Error(`Unknown native integration: ${id}`);
  const update = change === "primary" ? setPrimaryConnectorAccount : removeConnectorAccount;
  await update(stellaAppDir, GOOGLE_WORKSPACE_ACCOUNTS, account);
  return await refreshedEntry(stellaAppDir, id);
};

const refreshedEntry = async (
  stellaAppDir: string,
  id: string,
) => {
  const list = await listNativeIntegrationsWithAccounts(stellaAppDir);
  const entry = list.find((candidate) => candidate.id === id);
  if (!entry) throw new Error("Unknown integration.");
  return entry;
};

export const addNativeIntegrationAccount = async (
  options: NativeCredentialFlowOptions,
  stellaAppDir: string,
  payload: unknown,
) => {
  const id = readId(payload);
  await ensureNativeCredential(options, stellaAppDir, id, { addAccount: true });
  return await refreshedEntry(stellaAppDir, id);
};

export const enableNativeIntegration = async (
  options: NativeCredentialFlowOptions,
  stellaAppDir: string,
  payload: unknown,
) => {
  const id = readId(payload);
  await ensureNativeCredential(options, stellaAppDir, id);
  const enabled = await setNativeConnectorEnabled(stellaAppDir, id, true);
  return (await listWithAccounts(stellaAppDir, [enabled]))[0]!;
};

export const disableNativeIntegration = async (
  options: NativeCredentialFlowOptions & {
    disconnectGoogleWorkspace?: () => Promise<unknown>;
  },
  stellaAppDir: string,
  payload: unknown,
) => {
  const id = readId(payload);
  const result = await setNativeConnectorEnabled(stellaAppDir, id, false);
  if (options.disconnectGoogleWorkspace) {
    const remaining = await listNativeConnectors(stellaAppDir);
    const stillEnabledGoogle = remaining.some(
      (connector) => connector.provider === "google-workspace" && connector.enabled,
    );
    if (!stillEnabledGoogle) await options.disconnectGoogleWorkspace();
  }
  return (await listWithAccounts(stellaAppDir, [result]))[0]!;
};

const isCanonicalConnectorConnectable = (entry: NativeConnectorCatalogEntry | undefined) =>
  Boolean(
    entry &&
      entry.connectable &&
      getNativeConnectorTools(entry).length > 0,
  );

const connectorIdentityFingerprint = (entry: NativeConnectorCatalogEntry, primary?: string) => {
  return JSON.stringify({
    id: entry.id,
    primary,
    provider: entry.provider,
    localExecution: entry.localExecution ?? null,
    toolPrefix: entry.toolPrefix ?? null,
    tools: getNativeConnectorTools(entry).map((tool) => tool.name),
    connectable: entry.connectable,
    auth: [...entry.auth],
  });
};

const primaryForOffer = async (stellaAppDir: string, addAccount: boolean) => {
  if (addAccount) return undefined;
  const accounts = await listConnectorAccounts(stellaAppDir, GOOGLE_WORKSPACE_ACCOUNTS);
  return accounts.find((account) => account.primary)?.email;
};

export const describeConnectorOffer = async (
  stellaAppDir: string,
  id: string,
  addAccount: boolean,
) => {
  const entry = getNativeConnectorCatalogEntry(id);
  if (!entry || !isCanonicalConnectorConnectable(entry)) {
    return { ok: false as const, reason: "connector_unavailable" };
  }
  const primary = await primaryForOffer(stellaAppDir, addAccount);
  return {
    ok: true as const,
    entry: {
      id: entry.id,
      name: primary ? `${entry.name} (${primary})` : entry.name,
      description: entry.description,
      iconUrl: entry.iconUrl,
      category: entry.category,
    },
    fingerprint: connectorIdentityFingerprint(entry, primary),
  };
};

export const connectConnectorOffer = async (
  options: NativeCredentialFlowOptions,
  stellaAppDir: string,
  request: { id: string; name: string; fingerprint?: string; addAccount?: boolean },
) => {
  const entry = getNativeConnectorCatalogEntry(request.id);
  if (!entry || !isCanonicalConnectorConnectable(entry)) {
    throw new Error(
      `${request.name} is no longer available in Connectors.`,
    );
  }
  const primary = await primaryForOffer(stellaAppDir, request.addAccount === true);
  if (!request.fingerprint || connectorIdentityFingerprint(entry, primary) !== request.fingerprint) {
    throw new Error(
      `${request.name} connector changed while the card was open. Retry the connection.`,
    );
  }
  await ensureNativeCredential(options, stellaAppDir, entry.id, {
    addAccount: request.addAccount === true,
  });
  await setNativeConnectorEnabled(stellaAppDir, entry.id, true);
};
