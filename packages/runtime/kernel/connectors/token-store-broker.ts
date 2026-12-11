import type {
  ConnectorCredentialProcess,
  ConnectorRemoval,
  ConnectorTokenCommit,
  ConnectorTokenPayload,
} from "@stella/node-shared/connectors/token-store.js";
import { CONNECTOR_CREDENTIAL_AUTHORITY } from "@stella/node-shared/connectors/token-store-authority.js";
import type {
  ConnectorTokenStoreRequest,
  ConnectorTokenStoreResult,
} from "@stella/node-shared/connectors/token-store-service.js";

/** `revision` is absent only when the credential writer predates revisions. */
export type BrokeredConnectorToken = {
  payload: ConnectorTokenPayload | null;
  revision?: number;
};

export type BrokeredConnectorTokenSave = BrokeredConnectorToken & {
  committed: boolean;
};

export type BrokeredRefreshTurn = BrokeredConnectorToken &
  ({ admitted: true; lease: string } | { admitted: false });

export type ConnectorTokenStoreBroker = {
  load: (tokenKey: string) => Promise<BrokeredConnectorToken>;
  save: (
    tokenKey: string,
    payload: ConnectorTokenPayload,
    commit: ConnectorTokenCommit,
  ) => Promise<BrokeredConnectorTokenSave>;
  /** Forgets these keys outright (a sign-out or a discarded pending sign-in). */
  delete: (tokenKeys: string[]) => Promise<void>;
  /** Registers a pending reference for a connector being added; returns the claim id. */
  claim: (tokenKey: string, owner: ConnectorCredentialProcess) => Promise<string>;
  releaseClaim: (claimId: string) => Promise<void>;
  /** Admits one process at a time to exchange a key's refresh grant. */
  beginRefresh: (tokenKey: string, owner: ConnectorCredentialProcess) => Promise<BrokeredRefreshTurn>;
  endRefresh: (tokenKey: string, lease: string) => Promise<void>;
  /** Removes a connector and the credentials nothing else references, as one step. */
  removeConnector: (id: string) => Promise<ConnectorRemoval>;
};

/**
 * The credential writer this process talks to predates revisions, pending
 * references and refresh admission (a desktop not yet restarted after an
 * update). Nothing that needs them runs against it, a rotating refresh grant
 * included; it succeeds once the desktop and its worker run the same version.
 */
export class ConnectorCredentialUpgradeRequiredError extends Error {
  readonly kind = "credential_authority_upgrade_required" as const;
  readonly retryable = true;
  constructor(operation: string) {
    super(
      `Stella's desktop is still running an earlier version, so it can't safely ${operation} yet. Restart Stella to finish the update, then try again.`,
    );
    this.name = "ConnectorCredentialUpgradeRequiredError";
  }
}

type OkResult = Extract<ConnectorTokenStoreResult, { ok: true }>;

const AUTHORITY_PROBE_KEY = "__stella_credential_authority_probe__";

/**
 * A broker over `request` that negotiates the writer's authority: a response
 * without `authority` comes from a writer that predates it, and every
 * operation that needs a revision, a pending reference, refresh admission or
 * a combined removal then fails with a retryable upgrade error instead of
 * falling back to an unconditional write.
 */
export const createConnectorTokenStoreBroker = (
  request: (request: ConnectorTokenStoreRequest) => Promise<ConnectorTokenStoreResult>,
): ConnectorTokenStoreBroker => {
  const hasAuthority = (result: OkResult) =>
    typeof result.authority === "number" && result.authority >= CONNECTOR_CREDENTIAL_AUTHORITY;

  const call = async (payload: ConnectorTokenStoreRequest): Promise<OkResult> => {
    const result = await request(payload);
    if (!result || typeof result !== "object") throw new Error("token_store_invalid_response");
    if (!result.ok) throw new Error(result.reason || "token_store_failed");
    return result;
  };

  const writerHasAuthority = async () =>
    hasAuthority(await call({ operation: "load", tokenKey: AUTHORITY_PROBE_KEY }));

  /** For operations only an authority-capable writer understands. */
  const callWithAuthority = async (
    payload: ConnectorTokenStoreRequest,
    operation: string,
  ): Promise<OkResult> => {
    let result: OkResult;
    try {
      result = await call(payload);
    } catch (error) {
      if (!(await writerHasAuthority().catch(() => false))) {
        throw new ConnectorCredentialUpgradeRequiredError(operation);
      }
      throw error;
    }
    if (!hasAuthority(result)) throw new ConnectorCredentialUpgradeRequiredError(operation);
    return result;
  };

  const revisionOf = (result: OkResult) =>
    hasAuthority(result) && typeof result.revision === "number" ? result.revision : undefined;

  return {
    load: async (tokenKey) => {
      const result = await call({ operation: "load", tokenKey });
      return { payload: result.payload ?? null, revision: revisionOf(result) };
    },
    save: async (tokenKey, payload, commit) => {
      const conditional = commit.kind === "refresh";
      if (conditional && !(await writerHasAuthority())) {
        throw new ConnectorCredentialUpgradeRequiredError("commit a refreshed sign-in");
      }
      const result = await call(
        commit.kind === "refresh"
          ? {
              operation: "save",
              tokenKey,
              payload,
              commit: "refresh",
              expectedRevision: commit.expectedRevision,
              refreshLease: commit.lease,
            }
          : { operation: "save", tokenKey, payload, commit: "sign-in" },
      );
      if (conditional && (!hasAuthority(result) || typeof result.committed !== "boolean")) {
        throw new ConnectorCredentialUpgradeRequiredError("commit a refreshed sign-in");
      }
      const committed = conditional ? result.committed === true : result.committed !== false;
      return {
        committed,
        payload: committed ? payload : (result.payload ?? null),
        revision: revisionOf(result),
      };
    },
    delete: async (tokenKeys) => {
      await call({ operation: "delete", tokenKeys, intent: "forget" });
    },
    claim: async (tokenKey, owner) => {
      const result = await callWithAuthority(
        { operation: "claim", tokenKey, owner },
        "add a connector that shares a sign-in",
      );
      if (!result.claimId) throw new Error("token_store_invalid_response");
      return result.claimId;
    },
    releaseClaim: async (claimId) => {
      await callWithAuthority({ operation: "release-claim", claimId }, "finish adding a connector");
    },
    beginRefresh: async (tokenKey, owner) => {
      const result = await callWithAuthority(
        { operation: "refresh-begin", tokenKey, owner },
        "refresh a connector's sign-in",
      );
      const entry = { payload: result.payload ?? null, revision: revisionOf(result) };
      if (result.admitted === true && result.lease) {
        return { ...entry, admitted: true, lease: result.lease };
      }
      return { ...entry, admitted: false };
    },
    endRefresh: async (tokenKey, lease) => {
      await callWithAuthority({ operation: "refresh-end", tokenKey, lease }, "refresh a connector's sign-in");
    },
    removeConnector: async (id) => {
      const result = await callWithAuthority(
        { operation: "remove-connector", id },
        "remove a connector",
      );
      return {
        removedCommands: Array.isArray(result.removedCommands) ? result.removedCommands : [],
        removedApis: Array.isArray(result.removedApis) ? result.removedApis : [],
        deletedTokenKeys: Array.isArray(result.deletedTokenKeys) ? result.deletedTokenKeys : [],
      };
    },
  };
};

export type { ConnectorTokenStoreRequest, ConnectorTokenStoreResult };

let tokenStoreBroker: ConnectorTokenStoreBroker | null = null;

/**
 * Node-mode sidecar CLIs must not touch OS protected storage themselves:
 * macOS binds Electron Safe Storage access to the signed app identity and
 * otherwise presents a login-keychain password dialog that a background CLI
 * cannot service. The desktop installs an in-memory broker before reading any
 * connector credentials so encryption/decryption stays in the desktop host
 * and its configured stable protected-storage owner.
 */
export const setConnectorTokenStoreBroker = (
  broker: ConnectorTokenStoreBroker | null,
) => {
  tokenStoreBroker = broker;
};

export const getConnectorTokenStoreBroker = (): ConnectorTokenStoreBroker | null =>
  tokenStoreBroker;

export const hasConnectorTokenStoreBroker = (): boolean =>
  tokenStoreBroker !== null;

const directStores = new Map<string, ConnectorTokenStoreBroker>();

/**
 * The credential authority for `stellaAppDir`: the desktop's when a broker is
 * installed, otherwise this process serving the same requests itself.
 */
export const connectorCredentialStore = (stellaAppDir: string): ConnectorTokenStoreBroker => {
  if (tokenStoreBroker) return tokenStoreBroker;
  let direct = directStores.get(stellaAppDir);
  if (!direct) {
    // The store (its file mutex and timers) loads on first use, not at runtime boot.
    direct = createConnectorTokenStoreBroker(async (request) => {
      const { serveConnectorTokenStoreRequest } = await import(
        "@stella/node-shared/connectors/token-store-service.js"
      );
      return serveConnectorTokenStoreRequest(stellaAppDir, request);
    });
    directStores.set(stellaAppDir, direct);
  }
  return direct;
};
